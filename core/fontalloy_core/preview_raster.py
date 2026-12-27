"""Render selected faces like the graft, without touching either input."""

from __future__ import annotations

from pathlib import Path
from threading import Lock
from typing import Any

from fontTools.ttLib import TTFont, newTable

from fontalloy_core.quota import run_worker


# Keep the URL parameter a bounded list of display settings. A client
# cannot supply a table, name a file or choose the worker's destination.
def parse_profile(profile: str) -> tuple[int, dict[int, int]]:
    mode, _, smoothing = profile.partition("-")
    if mode not in ("integer", "fractional") or len(profile) > 512:
        raise ValueError
    rounding = 8 if mode == "integer" else 0
    if smoothing == "none":
        return rounding, {}
    ranges = {}
    last = -1
    for pair in smoothing.split("-"):
        end, flags = map(int, pair.split("."))
        if not last < end <= 65535 or not 0 <= flags <= 15 or pair != f"{end}.{flags}":
            raise ValueError
        ranges[end] = flags
        last = end
    if last != 65535:
        raise ValueError
    return rounding, ranges


def raster_profile(font: TTFont) -> str:
    # head.flags bit 3 changes rounding at fractional sizes, including
    # the character grid. Retain all the donor's other header flags.
    mode = "integer" if font["head"].flags & 8 else "fractional"
    if "gasp" in font:
        try:
            ranges = font["gasp"].gaspRange
            values = "-".join(f"{end}.{flags}" for end, flags in sorted(ranges.items()))
            profile = f"{mode}-{values}"
            parse_profile(profile)
            return profile
        except MemoryError:
            raise
        except Exception:
            pass  # An unreadable optional table must not cost a usable face.
    return f"{mode}-none"


_STRIKES = ("EBLC", "EBDT", "EBSC", "CBLC", "CBDT", "sbix")


def has_hints(font: TTFont) -> bool:
    return bool(getattr(font.get("maxp"), "maxSizeOfInstructions", 0)) or any(
        name in font for name in _STRIKES
    )


def raster_settings(font: TTFont) -> dict[str, Any]:
    return {
        "raster_profile": raster_profile(font),
        "hinted": has_hints(font),
        "cubic": "CFF " in font or "CFF2" in font,
    }


def parse_chars(chars: str) -> list[int]:
    """At most two 1024-cell pages per request."""
    if not chars:
        return []
    parts = chars.split(".")
    if len(parts) > 2048:
        raise ValueError
    points = [int(part, 16) for part in parts]
    for part, cp in zip(parts, points):
        if not 0 <= cp <= 0x10FFFF or part != f"{cp:X}":
            raise ValueError
    return points


def _preview_source(job: dict[str, Any]) -> TTFont:
    if job["chars"]:
        from fontalloy_core.load import load_face
        from fontalloy_core.recipe import FontRef

        return load_face(
            FontRef(path=Path(job["path"]), face=job["index"]), role="preview"
        ).font
    return TTFont(
        job["path"], fontNumber=job["index"], lazy=True,
        recalcBBoxes=False, recalcTimestamp=False,
    )


def write_preview(job: dict[str, Any]) -> None:
    """Worker only. Keep contours and advances in the original em.

    The renderer already applies the scale and advance of the chosen
    output slot. The graft also drops glyph instructions and bitmap
    strikes and uses the base font's smoothing at each pixel size.
    """
    with _preview_source(job) as font:
        font.flavor = None
        font.recalcTimestamp = False
        if job["chars"]:
            from fontTools.subset import Subsetter
            from fontalloy_core.graft import convert_cff_to_glyf

            # Full CJK CFF conversion takes tens of seconds. Limit the work
            # to the requested page or text, preserving component closure.
            subset = Subsetter()
            subset.populate(unicodes=job["chars"])
            subset.subset(font)
            convert_cff_to_glyf(font, lambda: None)
        elif "glyf" in font and has_hints(font):
            font["glyf"].removeHinting()
        for tag in (*_STRIKES, "hdmx", "LTSH", "VDMX", "DSIG", "gasp"):
            if tag in font:
                del font[tag]
        rounding, ranges = parse_profile(job["profile"])
        font["head"].flags = (font["head"].flags & ~8) | rounding
        if ranges:
            font["gasp"] = newTable("gasp")
            font["gasp"].gaspRange = ranges
        font.save(job["out"])


# Concurrent normal and heading requests must not stack CJK working sets.
_lock = Lock()


def prepare_preview(path: Path, index: int, profile: str, chars: list[int], out: Path) -> bool:
    with _lock:
        result = run_worker({
            "command": "preview-raster",
            "path": str(path), "index": index, "profile": profile,
            "chars": chars, "out": str(out),
        })
    return result.returncode == 0 and out.is_file()
