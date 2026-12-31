"""Render selected faces like the graft, without touching either input."""

from __future__ import annotations

import hashlib
from collections import OrderedDict
from pathlib import Path
from string import ascii_letters, digits
from threading import Lock
from typing import Any

from fontTools.ttLib import TTFont, newTable

from fontalloy_core.normalize import AdvanceGrid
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
_PROGRAMS = ("fpgm", "prep", "cvt ")
_LAYOUT = ("GSUB", "GPOS", "GDEF", "kern", "kerx", "mort", "morx", "trak")


def has_hints(font: TTFont) -> bool:
    return (
        "prep" in font
        or bool(getattr(font.get("maxp"), "maxSizeOfInstructions", 0))
        or any(name in font for name in _STRIKES)
    )


def raster_settings(font: TTFont) -> dict[str, Any]:
    return {
        "raster_profile": raster_profile(font),
        "upem": font["head"].unitsPerEm,
        "hinted": has_hints(font),
        "has_layout": any(tag in font for tag in _LAYOUT),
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


# FreeType measures stem widths and alignment zones from the face's cmap.
# Keep these reference codepoints available even on a one-character page.
# See FreeType 2.14.3 src/autofit/afscript.h (HANI) and afblue.dat (CJK
# top and bottom). Each subsetter skips characters absent from the source.
_HAN_REFERENCES = (
    0x4E2A, 0x4E3A, 0x4E3B, 0x4E9B, 0x4EBA, 0x4ED6, 0x4EE5, 0x4EEC,
    0x4F60, 0x4F86, 0x500B, 0x5011, 0x519B, 0x5230, 0x540C, 0x548C,
    0x56D7, 0x56E0, 0x5730, 0x5927, 0x5B83, 0x5BF9, 0x5C0D, 0x5C31,
    0x5DF2, 0x5E2D, 0x60F3, 0x610F, 0x613F, 0x6211, 0x65E2, 0x65F6,
    0x661F, 0x662F, 0x6642, 0x666F, 0x6703, 0x6709, 0x6765, 0x6C11,
    0x70BA, 0x7167, 0x73B0, 0x73FE, 0x7406, 0x751F, 0x7528, 0x7530,
    0x7576, 0x770B, 0x7740, 0x7F6E, 0x8005, 0x80FD, 0x81EA, 0x8230,
    0x8457, 0x88E1, 0x8981, 0x8AAA, 0x8BF4, 0x8ECD, 0x8FC7, 0x8FD8,
    0x8FD9, 0x8FDB, 0x9019, 0x9032, 0x904E, 0x9053, 0x9084, 0x90A3,
    0x914D, 0x91CC, 0x958B, 0x96F7, 0x9732, 0x9762, 0x987E, 0x9F4A,
)


def autohint_context(chars: list[int]) -> list[int]:
    """Extend a display subset by at most 142 reference characters.

    The caller masks these out of CSS's unicode-range. They inform the
    rasterizer without changing coverage, winning glyphs or the saved font.
    """
    points = set(chars)
    if any(cp <= 0x024F or 0x1E00 <= cp <= 0x1EFF for cp in chars):
        points.update(map(ord, ascii_letters + digits))
    if any(
        0x2E80 <= cp <= 0xD7FF or 0xF900 <= cp <= 0xFAFF
        or 0xFE30 <= cp <= 0xFE4F or 0xFF00 <= cp <= 0xFFEF
        or 0x20000 <= cp <= 0x3FFFF
        for cp in chars
    ):
        points.update(_HAN_REFERENCES)
    return sorted(points)


PreviewSize = tuple[int, float, AdvanceGrid | None]
PreviewSource = tuple[str, int, int, int]


class PreviewBases:
    """Keep only stamped face references from this service's selected slots."""

    def __init__(self) -> None:
        self._sources: OrderedDict[str, PreviewSource] = OrderedDict()
        self._lock = Lock()

    def bind(self, source: PreviewSource) -> str:
        key = hashlib.sha256(repr(source).encode()).hexdigest()
        with self._lock:
            self._sources[key] = source
            self._sources.move_to_end(key)
            if len(self._sources) > 128:
                self._sources.popitem(last=False)
        return key

    def resolve(self, key: str) -> PreviewSource:
        with self._lock:
            if key not in self._sources:
                raise ValueError("unknown preview base")
            self._sources.move_to_end(key)
            return self._sources[key]


def parse_size(em: str, scale: str, chars: list[int], grid: str = "") -> PreviewSize | None:
    if not em and not scale and not grid:
        return None
    upem, k = int(em), float(scale)
    if not chars or not 16 <= upem <= 16384 or not 0 < k <= 65535:
        raise ValueError
    advances = None
    if grid:
        if len(grid) > 13:
            raise ValueError
        narrow, wide, full_quotes = map(int, grid.split("."))
        if not (0 < narrow <= 65535 and 0 < wide <= 65535 and full_quotes in (0, 1)):
            raise ValueError
        if grid != f"{narrow}.{wide}.{full_quotes}":
            raise ValueError
        advances = AdvanceGrid(narrow, wide, bool(full_quotes))
    return upem, k, advances


def _preview_source(job: dict[str, Any]) -> TTFont:
    # The default TrueType outlines already live in glyf. Do not instance
    # a whole variable CJK font every time the user turns the page.
    font = TTFont(
        job["path"], fontNumber=job["index"], lazy=True,
        recalcBBoxes=bool(job["chars"]), recalcTimestamp=False,
    )
    if not job["chars"] or "CFF2" not in font or "fvar" not in font:
        return font
    font.close()
    from fontalloy_core.load import load_face
    from fontalloy_core.recipe import FontRef

    return load_face(
        FontRef(path=Path(job["path"]), face=job["index"]), role="preview"
    ).font


def _use_base_program(font: TTFont, source: PreviewSource) -> None:
    # Even an unhinted glyph runs under the container's size program
    # (including scan conversion). Never borrow a base glyph's instructions.
    path, index, mtime_ns, size = source
    stat = Path(path).stat()
    if (stat.st_mtime_ns, stat.st_size) != (mtime_ns, size):
        raise ValueError("preview base changed")
    with TTFont(path, fontNumber=index, lazy=True) as base:
        if base["head"].unitsPerEm != font["head"].unitsPerEm:
            raise ValueError("preview em does not match base")
        # Windows browsers use this limit to decide how to rasterize
        # small text, even when the visible glyph has no instructions.
        # A TrueType base can carry glyph programs without a prep table.
        font["maxp"].maxSizeOfInstructions = getattr(base["maxp"], "maxSizeOfInstructions", 0)
        if "prep" not in base:
            return
        for tag in _PROGRAMS:
            if tag in base:
                font[tag] = base[tag]
        for limit in (
            "maxZones", "maxTwilightPoints", "maxStorage", "maxFunctionDefs",
            "maxInstructionDefs", "maxStackElements",
        ):
            setattr(font["maxp"], limit, getattr(base["maxp"], limit))


def write_preview(job: dict[str, Any]) -> None:
    """Apply the output's raster settings to the paired preview only."""
    with _preview_source(job) as source:
        font = source
        if job.get("size"):
            from fontalloy_core.graft import normalized_preview

            em, scale, grid = job["size"]
            font = normalized_preview(source, job["chars"], em, scale, AdvanceGrid(*grid) if grid else None)
            if "glyf" in source and "fvar" in source:
                # fontTools marks overlapping contours when producing the
                # static instance. FreeType uses those bits for grayscale
                # coverage. Only touch the small, newly grafted table.
                from fontTools.varLib.instancer import setMacOverlapFlags

                setMacOverlapFlags(font["glyf"])
        elif job["chars"]:
            from fontTools.subset import Subsetter
            from fontalloy_core.graft import convert_cff_to_glyf

            # Full CJK CFF conversion takes tens of seconds. Limit the work
            # to the requested page or text, preserving component closure.
            subset = Subsetter()
            variable_base = "glyf" in font and "fvar" in font
            if variable_base:
                subset.options.layout_features = ["*"]
            subset.populate(unicodes=job["chars"])
            subset.subset(font)
            if variable_base:
                # Keep the base's own layout, instructions and size program.
                # Freeze just this page, never a whole variable CJK font.
                from fontalloy_core.load import instantiate_static

                instantiate_static(font, None, "preview", Path(job["path"]))
                font.flavor = None
                font.save(job["out"])
                return
            convert_cff_to_glyf(font, lambda: None)
        else:
            # A same-em donor can reuse its outlines, but its layout tables
            # would reshape or position glyphs that the output grafts alone.
            for tag in _LAYOUT:
                if tag in font:
                    del font[tag]
            if "glyf" in font and has_hints(font):
                font["glyf"].removeHinting()
        font.flavor = None
        font.recalcTimestamp = False
        for tag in (*_STRIKES, *_PROGRAMS, "cvar", "hdmx", "LTSH", "VDMX", "DSIG", "gasp"):
            if tag in font:
                del font[tag]
        # Removing the donor's instructions leaves its old limit behind.
        font["maxp"].maxSizeOfInstructions = 0
        if job.get("base"):
            _use_base_program(font, job["base"])
        rounding, ranges = parse_profile(job["profile"])
        font["head"].flags = (font["head"].flags & ~8) | rounding
        if ranges:
            font["gasp"] = newTable("gasp")
            font["gasp"].gaspRange = ranges
        font.save(job["out"])


# Concurrent normal and heading requests must not stack CJK working sets.
_lock = Lock()


def write_web_face(job: dict[str, Any]) -> None:
    """Extract one TTC member or losslessly pack a catalog face for CSS.

    Copy encoded tables without decompiling the outlines. WOFF compresses
    each table independently, keeping hinting and layout programs intact.
    """
    with TTFont(
        job["path"], fontNumber=job["index"], lazy=True,
        recalcBBoxes=False, recalcTimestamp=False,
    ) as font:
        font.flavor = "woff" if job["woff"] else None
        suffix = font.flavor or ("otf" if font.sfntVersion == "OTTO" else "ttf")
        font.save(Path(job["out"]) / f"face.{suffix}", reorderTables=False)


def prepare_web_face(path: Path, index: int, folder: Path, *, woff: bool) -> Path | None:
    """The service only handles paths. A failed worker cannot publish partial data."""
    with _lock:
        result = run_worker({
            "command": "web-face", "path": str(path), "index": index,
            "woff": woff, "out": str(folder),
        })
    if result.returncode != 0:
        return None
    for suffix in ("woff",) if woff else ("ttf", "otf"):
        target = folder / f"face.{suffix}"
        if target.is_file():
            return target
    return None


def prepare_preview(
    path: Path, index: int, profile: str, chars: list[int], out: Path,
    *, size: PreviewSize | None = None, base: PreviewSource | None = None,
) -> bool:
    with _lock:
        result = run_worker({
            "command": "preview-raster",
            "path": str(path), "index": index, "profile": profile,
            "chars": chars, "size": size, "base": base, "out": str(out),
        })
    return result.returncode == 0 and out.is_file()
