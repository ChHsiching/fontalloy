"""Family documents: the picker's catalog model, core-side (issue #38).

This module is the successor of the frontend's variant/face-set model
(``gui/src/catalog/variantAxes.ts`` + ``gui/src/catalog/faceSet.ts``):
one document per catalog family, carrying the display names from the
REAL name tables, the cuts with their face lists, and per-family
readiness — everything a picker needs to render the catalog without the
page touching font bytes (spec #25).

The model is a faithful port, not a redesign:

- **Cut structure** (:func:`variant_cuts`): a family's manifest entries
  collapse by their non-weight axis vector (weight is data, never a
  chip), the canonical member of each bucket prefers the Regular
  weight, the default cut is the one matching the family's implicit
  axis defaults, and every label is the release artifact's own stem
  (:func:`data_cut_label`) until the name tables take over.
- **Face partition** (:func:`face_matches_variant`): the variant-token
  semantics — nf/cn/hw/mono/vf/gb/tc/screen/plus ride the file's own
  words after the family-name strip, weight words stay one-directional,
  and a variant naming no axis matches only the faces carrying no
  discriminator. Only single-cut families may fall back to the full
  file set when no name matches.
- **Representative** (:func:`pick_variant_representative`): the cut's
  plainest Regular-named face (shortest name among the Regulars), the
  identity every surface reads.

Face metadata comes from the synced faces on disk — identity through
:func:`fontalloy_core.load.scan_families`, coverage and the placeholder
flag through :func:`fontalloy_core.placeholder.face_coverage` (honest
codepoints only; placeholder mappings are neither coverage nor the
latin/cjk markers).

The P0 memory rule (spec #25 aftermath, the 8 GB incident): the SERVE
NEVER PARSES. Every scan — the document computation itself, and the
preview derivation — runs in the quota'd worker child
(:mod:`fontalloy_core.quota`), ONCE per family, as the sync lands it.
The child writes the family's document as a small JSON file under
``<catalog dir>/docs/`` keyed by the release tag plus the family's
face checksums; the serve parent only ever READS that cache (JSON,
never font bytes), and a request handler never triggers a parse at
all — not even lazily. A family whose computation breaches the
worker's memory quota gets a clear per-family error in the served
document and stays uncached until the serve restarts or the release
changes; the machine is never dragged.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.parse
import uuid
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fontTools.ttLib import TTFont

from fontalloy_core.catalog import Catalog, CatalogEntry
from fontalloy_core.catalog_release import CatalogRelease, load_catalog_release
from fontalloy_core.errors import FontAlloyError
from fontalloy_core.load import FaceInfo, resolve_slot_faces, scan_families
from fontalloy_core.matrix import preview_slot_index
from fontalloy_core.placeholder import face_coverage
from fontalloy_core.preview import ensure_preview, preview_cache_dir
from fontalloy_core.preview_pack import PreviewPack
from fontalloy_core.quota import classify, run_worker
from fontalloy_core.release import METADATA_NAME
from fontalloy_core.systemfonts import _CJK_MARKERS, _LATIN_MARKERS

#: How long the builder thread idles between passes (a pass costs one
#: status snapshot plus cache checks; a family that just landed is
#: picked up within the idle window).
_IDLE_SECONDS = 0.25

#: The GIL slot every in-flight request handler needs while a family's
#: faces are being parsed.
YIELD_SECONDS = 0.002

#: Test seam: when set, the per-family sleep lasts this many seconds
#: instead (deterministic slow builds for the responsiveness tests).
DOCS_DELAY_ENV = "FONTALLOY_FAMILY_DOCS_DELAY"

#: Per-family readiness when the catalog lifecycle is not active (no
#: sync configured: a local-fonts-only serve — the cut structure still
#: renders, the faces never land).
UNSYNCED = "unsynced"

#: Per-family readiness when the sync is configured but its release
#: document does not carry the family (a manifest ahead of the release).
ABSENT = "absent"

#: Per-family readiness when the sync is DONE but the family's picker
#: document has not landed yet (or landed without faces): the quota'd
#: worker is still computing it. A "done" sync never surfaces as a
#: pickable row whose pick would fail — the r31v2 owner hit (Q2
#: ruling: a row the user can click and fail is a defect, and failure
#: copy is not the cure; not-offering it is).
INDEXING = "indexing"

# --- the variant-token semantics (the faceSet.ts port) -----------------------


def _cut_words(file: str, family: str) -> str:
    """The file's own words after the family prefix (dash- and
    underscore-tolerant), or the whole stem when the file does not carry
    the family name — without the strip the family's own words would
    read as cut axes (every MapleMono face "is" a Mono cut)."""
    stem = re.sub(r"\.[^.]+$", "", file).lower()
    fam_key = re.sub(r"[-_\s]", "", family).lower()
    if fam_key == "":
        return stem
    raw = key = 0
    while raw < len(stem) and key < len(fam_key):
        if stem[raw] in "-_ " or stem[raw].isspace():
            raw += 1
            continue
        if stem[raw] == fam_key[key]:
            raw += 1
            key += 1
            continue
        return stem  # the file does not carry the family prefix
    return stem[raw:] if key == len(fam_key) else stem


def face_matches_variant(file: str, variant: str, family: str = "") -> bool:
    """Whether ONE face file belongs to the variant's cut.

    Each axis the variant names rides the file's own words IFF it rides
    the variant's: nf (BizinGothicNF vs BizinGothic), cn (NF vs NF-CN),
    hw and mono (SourceHanSansHWSC / NotoSansMonoCJKsc), variable
    (``[``/VF/wght), gb, tc, screen, plus. A variant naming NO axis
    (Standard / Regular / Nerd Font) is the residual plain cut: it
    matches the faces carrying NO discriminator, so a family's plain cut
    never pools its siblings' cuts, in either direction. Weight words
    (light, medium) stay one-directional: a variant asking for them
    narrows, a variant not asking passes every weight.
    """
    v = variant.lower()
    wants_nf = re.search(r"nf|nerd ?font", v) is not None
    wants_cn = "cn" in v
    wants_hw = "hw" in v
    wants_mono = "mono" in v
    wants_variable = re.search(r"variable|vf|\[|wght", v) is not None
    wants_gb = "gb" in v
    wants_tc = "tc" in v
    wants_screen = "screen" in v
    wants_plus = "plus" in v
    n = _cut_words(file, family)
    return (
        wants_nf == (re.search(r"nerd ?font|nf", n) is not None)
        and wants_cn == ("cn" in n)
        and wants_hw == ("hw" in n)
        and wants_mono == ("mono" in n)
        and wants_variable == (re.search(r"\[|vf|wght", n) is not None)
        and wants_gb == ("gb" in n)
        and wants_tc == ("tc" in n)
        and wants_screen == ("screen" in n)
        and wants_plus == ("plus" in n)
        and ("light" not in v or "light" in n)
        and ("medium" not in v or "medium" in n)
    )


def variant_face_files(
    files: list[str] | tuple[str, ...], variant: str | None, family: str = "",
    *, only_cut: bool,
) -> list[str]:
    """An absent edition must never borrow another edition's faces.

    Single-cut releases can use names unrelated to the variant token.
    A single *file* in a multi-cut release does not imply a single cut.
    """
    if variant is None:
        return list(files)
    matches = [f for f in files if face_matches_variant(f, variant, family)]
    if only_cut and not matches:
        return list(files)
    if variant.casefold() == "nerd font" and family.casefold().endswith("mono"):
        # A renamed Mono family can share its archive with Sans and Serif.
        # In LiterationMonoNerdFont, Mono belongs to the family name.
        # The compact icon edition instead has Mono AFTER NerdFont.
        mono = [f for f in files if re.search(r"mononerdfont[-_.]", f, re.I)]
        if mono and set(mono).isdisjoint(matches):
            return mono
    return matches


def pick_variant_representative(
    files: list[str] | tuple[str, ...], variant: str | None, family: str = "",
    *, only_cut: bool,
) -> str | None:
    """The cut's plainest Regular-named face — among the Regulars, the
    SHORTEST file name, so an artifact's sub-face suffixes never outrank
    the cut's own plain Regular. With no Regular-named face the set's
    plainest face is the pick."""
    chosen = variant_face_files(files, variant, family, only_cut=only_cut)
    if not chosen:
        return None
    regulars = [f for f in chosen if re.search(r"regular", f, re.IGNORECASE)]
    pool = regulars if regulars else chosen
    return min(pool, key=len)


# --- the cut model (the variantAxes.ts port) ---------------------------------


#: The axes a cut's identity spans (weight and typographic style are
#: data, never chip identity).
CUT_AXES = ("icons", "ligature", "cjk_width", "region", "charset", "rendering")

#: The implicit per-axis defaults a family's cuts disagree against.
_IMPLICIT_DEFAULTS = {
    "icons": "plain",
    "ligature": "liga",
    "cjk_width": "prop",
    "charset": "full",
    "rendering": "print",
}

#: Variant strings that are weight names (anything else is axis data and
#: collapses to Regular so it cannot leak in as a phantom cut axis).
WEIGHT_NAMES = frozenset(
    {
        "Thin",
        "ExtraLight",
        "Light",
        "Regular",
        "Medium",
        "SemiBold",
        "Bold",
        "ExtraBold",
        "Black",
    }
)


def entry_weight(entry: CatalogEntry) -> str:
    """The weight an entry effectively carries (axes first, then a
    weight-named variant, else Regular)."""
    recorded = entry.axes.get("weight")
    if recorded is not None:
        return recorded
    return entry.variant if entry.variant in WEIGHT_NAMES else "Regular"


def _effective_axis(entry: CatalogEntry, axis: str) -> str | None:
    if axis == "weight":
        return entry_weight(entry)
    value = entry.axes.get(axis)
    if value is not None:
        return value
    return _IMPLICIT_DEFAULTS.get(axis)  # region/style carry none


def data_cut_label(file: str, variant: str) -> str:
    """The cut's DATA label: the release artifact's OWN stem — the file
    name without its extension, the catalog's leading index numbering,
    and a trailing version (``14_SourceHanSansHWSC.zip`` →
    ``SourceHanSansHWSC``). Never a translated token, never an invented
    word: it shows until the cut's face is scanned and its name-table
    name takes over."""
    stem = re.sub(r"^\d+_", "", re.sub(r"\.[^.]+$", "", file))
    stem = re.sub(r"[-_]v?\d+(\.\d+)+([-_].*)?$", "", stem)
    return stem or variant


@dataclass(frozen=True)
class Cut:
    """One selectable cut of a family (one chip on its row)."""

    entry: CatalogEntry  # the canonical entry picking this cut resolves to
    default: bool


def variant_cuts(entries: list[CatalogEntry]) -> list[Cut]:
    """The cuts of one family: entries collapsed by their non-weight
    axis vector (canonical member preferring Regular), default first."""
    if not entries:
        return []
    buckets: dict[str, list[CatalogEntry]] = {}
    for entry in entries:
        key = "|".join(_effective_axis(entry, axis) or "" for axis in CUT_AXES)
        buckets.setdefault(key, []).append(entry)
    canonical = [
        next((m for m in members if entry_weight(m) == "Regular"), members[0])
        for members in buckets.values()
    ]

    def values(axis: str) -> list[str]:
        seen: list[str] = []
        for entry in canonical:
            value = _effective_axis(entry, axis)
            if value is not None and value not in seen:
                seen.append(value)
        return seen

    contrasting = [axis for axis in CUT_AXES if len(values(axis)) > 1]
    default_vector = {
        axis: (
            _IMPLICIT_DEFAULTS[axis]
            if _IMPLICIT_DEFAULTS.get(axis) in values(axis)
            else values(axis)[0]
        )
        for axis in contrasting
    }
    default_entry = next(
        (
            entry
            for entry in canonical
            if all(
                _effective_axis(entry, axis) == wanted
                for axis, wanted in default_vector.items()
            )
        ),
        canonical[0],
    )
    cuts = [Cut(entry=entry, default=entry is default_entry) for entry in canonical]
    cuts.sort(key=lambda cut: not cut.default)  # stable: default first
    return cuts


# --- the face scan ------------------------------------------------------------


@dataclass(frozen=True)
class FaceScan:
    """One face's scanned metadata: identity plus honest coverage.

    Placeholder mappings count as neither coverage nor the latin/cjk
    markers — a font faking a CJK plane off one box glyph is not a CJK
    font, which is the entire point of the detection.

    Ticket #36: the coverage travels as COMPRESSED RUN-LENGTH
    INTERVALS beside the counts — the frontend's counters and missing
    view are view-model arithmetic over these runs, never a page-side
    cmap parse (the compressed shape a full CJK face collapses into a
    few hundred entries, the precedence document's own discipline).
    """

    info: FaceInfo
    codepoints: int
    placeholders: int
    latin: bool
    cjk: bool
    #: Ticket #34: the face's glyph count (maxp numGlyphs) — the local
    #: load outcome's 字形 figure, summed over the registered faces.
    glyphs: int
    #: Sorted, disjoint, maximal [start, end] runs of the honest
    #: (placeholder-filtered) coverage.
    intervals: tuple[tuple[int, int], ...] = ()
    #: The suspected-placeholder codepoints, same run shape (the
    #: grid's placeholder-styled cells — usually one run).
    placeholder_intervals: tuple[tuple[int, int], ...] = ()
    # None identifies a cached document from before raster metadata.
    raster_profile: str | None = None
    hinted: bool = False
    cubic: bool = False
    upem: int | None = None
    has_layout: bool | None = None

    @property
    def placeholder(self) -> bool:
        return self.placeholders > 0


def runs_of(points: frozenset[int]) -> tuple[tuple[int, int], ...]:
    """Sorted, disjoint, maximal runs of a codepoint set.

    The compression every face document's coverage intervals use —
    a 30,000-codepoint contiguous CJK plane is ONE entry.
    """
    runs: list[tuple[int, int]] = []
    for codepoint in sorted(points):
        if runs and codepoint == runs[-1][1] + 1:
            runs[-1] = (runs[-1][0], codepoint)
        else:
            runs.append((codepoint, codepoint))
    return tuple(runs)


#: Test-only seam (the memory-safety suite): when set, the scan of one
#: file allocates and holds this many MiB for
#: :data:`TEST_HOLD_ENV` seconds — the artificial "expensive face"
#: standing in for a big CJK face's decompiled outlines without the
#: fixture carrying one. Production never sets either variable.
TEST_ALLOCATE_ENV = "FONTALLOY_TEST_SCAN_ALLOCATE_MB"
TEST_HOLD_ENV = "FONTALLOY_TEST_SCAN_HOLD_SECONDS"


def _test_allocation_hold() -> bytearray | None:
    """The seam's payload: allocated, held, and returned to the caller
    so its scope is the scan's scope."""
    raw = os.environ.get(TEST_ALLOCATE_ENV)
    if not raw:
        return None
    payload = bytearray(int(raw) * 1024 * 1024)
    hold = os.environ.get(TEST_HOLD_ENV)
    if hold:
        time.sleep(float(hold))
    return payload


def scan_file_faces(path: Path) -> list[FaceScan]:
    """Scan every face of one font file: identity through the load
    machinery, coverage through the placeholder detection module.

    Raises :class:`~fontalloy_core.errors.BuildError` when the file is
    missing or unreadable (the caller treats it as a skipped face).
    """
    hold = _test_allocation_hold()  # the memory-safety seam (tests only)
    try:
        return [
            FaceScan(
                info=face,
                **_coverage_summary(path, face.face_index),
            )
            for family in scan_families([path])
            for face in family.faces
        ]
    finally:
        del hold  # released with the scan (pyright: the seam's scope)


def _text_and_slots(candidates: list[FaceInfo]) -> tuple[FaceInfo, list[FaceInfo]]:
    winners, _ = resolve_slot_faces(candidates)
    text = winners[preview_slot_index([(face.weight, face.italic) for face in winners])]
    return text, winners


def text_scan(scans: list[FaceScan]) -> FaceScan:
    """Use the text slot of the representative file's first family."""
    if len(scans) == 1:
        return scans[0]
    family = min(scans, key=lambda scan: scan.info.face_index).info.family
    candidates = [
        scan.info for scan in sorted(scans, key=lambda scan: scan.placeholder)
        if scan.info.family == family
    ]
    text, _ = _text_and_slots(candidates)
    return next(scan for scan in scans if scan.info == text)


def _coverage_summary(path: Path, face_index: int) -> dict[str, Any]:
    """The honest coverage numbers of one face of ``path``."""
    from fontalloy_core.preview_raster import raster_settings

    font = TTFont(path, fontNumber=face_index)
    try:
        coverage = face_coverage(font)
        maxp = font.get("maxp")
        return {
            "codepoints": len(coverage.codepoints),
            "placeholders": len(coverage.placeholders),
            "latin": any(marker in coverage.codepoints for marker in _LATIN_MARKERS),
            "cjk": any(marker in coverage.codepoints for marker in _CJK_MARKERS),
            "glyphs": int(maxp.numGlyphs) if maxp is not None else 0,
            **raster_settings(font),
            "intervals": runs_of(coverage.codepoints),
            "placeholder_intervals": runs_of(coverage.placeholders),
        }
    finally:
        font.close()


def _yield_between_families() -> None:
    """Hand the GIL to request handlers between two families."""
    delay = os.environ.get(DOCS_DELAY_ENV)
    time.sleep(float(delay) if delay else YIELD_SECONDS)




# --- the document computation (the worker child's side) -----------------------

#: The on-disk document cache's schema version — a bump invalidates
#: every cached document wholesale.
DOCS_CACHE_SCHEMA = 1

#: The directory under the catalog cache directory where per-family
#: documents land (one small JSON per family, written by the worker).
DOCS_DIR_NAME = "docs"


def docs_cache_path(docs_dir: Path, family: str) -> Path:
    """One family's document-cache file (the family name, quoted into
    a bare filename — family names carry spaces and non-ASCII)."""
    return docs_dir / (urllib.parse.quote(family, safe="") + ".json")


def docs_key(tag: str, entry: Any) -> dict[str, Any]:
    """The release-side identity a cached document is keyed by: the
    release tag plus the family's archive and face checksums. Bytes
    pinned by a different tag or checksum are a different document."""
    return {
        "tag": tag,
        "zip": entry.zip,
        "sha256": entry.sha256,
        "faces": [[listed.file, listed.sha256] for listed in entry.files],
    }


def stub_document(
    family: str,
    entries: list[CatalogEntry],
    release_zip: str,
    release_sha: str | None,
    files: list[str],
) -> dict[str, Any]:
    """The unscanned shape: full cut structure, no face metadata."""
    cuts: list[dict[str, Any]] = []
    if entries:
        choices = variant_cuts(entries)
        for cut in choices:
            cuts.append(
                {
                    "variant": cut.entry.variant,
                    "def": cut.default,
                    "label": data_cut_label(cut.entry.file, cut.entry.variant),
                    "file": cut.entry.file,
                    "version": cut.entry.version,
                    "sha256": cut.entry.sha256,
                    "axes": dict(cut.entry.axes),
                    "upstream_url": cut.entry.upstream_url,
                    "display_name": None,
                    "representative": pick_variant_representative(
                        files, cut.entry.variant, family, only_cut=len(choices) == 1
                    ),
                    "faces": [],
                }
            )
    else:
        cuts.append(
            {
                "variant": "",
                "def": True,
                "label": data_cut_label(release_zip, ""),
                "file": release_zip,
                "version": None,
                "sha256": release_sha,
                "axes": {},
                "upstream_url": None,
                "display_name": None,
                "representative": pick_variant_representative(files, "", family, only_cut=True),
                "faces": [],
            }
        )
    return {
        "family": family,
        "readiness": "pending",
        "error": None,
        "scanned": False,
        "display_name": None,
        "display_names": [],
        "preview": None,
        "cuts": cuts,
    }


def _manifest_entries(
    manifest_path: str | Path | None, family: str
) -> list[CatalogEntry]:
    """The manifest's entries of one family ([] when there is no
    manifest — a release-only serve renders one default cut)."""
    if manifest_path is None:
        return []
    from fontalloy_core.catalog import load_manifest

    return [
        entry
        for entry in load_manifest(manifest_path).entries
        if entry.family == family
    ]


def build_family_document(
    *,
    spec: dict[str, Any],
    tag: str,
    manifest_path: str | None,
    preview_dir: str | None,
) -> dict[str, Any]:
    """Compute one release family's picker document — the WORKER side.

    Everything fontTools-related in a family document happens here, in
    the quota'd child: the face scans (identity, coverage intervals,
    placeholder flags), the cut assembly, and the preview subset. The
    result is the family's document-cache body (schema, key, document,
    preview); the serve parent serves it without ever parsing a face.

    ``MemoryError`` — the OS refusing an allocation past the worker's
    quota — propagates: the worker converts it into the family's error
    entry, and no partial document is ever cached. Unreadable faces
    keep the old honest behavior: skipped and stated in the document.
    """
    family = spec["family"]
    faces_dir = Path(spec["faces_dir"])
    files = [name for name, _sha in spec["files"]]
    shas = {name: sha for name, sha in spec["files"]}
    entries = _manifest_entries(manifest_path, family)

    scans: dict[str, list[FaceScan]] = {}
    skipped: list[str] = []
    for name in files:
        try:
            faces = scan_file_faces(faces_dir / name)
        except MemoryError:
            raise  # the quota breach is the family's error, never a skip
        except Exception:  # unreadable face: skipped, stated, never fatal
            skipped.append(name)
            continue
        if faces:
            scans[name] = faces
        else:
            skipped.append(name)

    document = stub_document(family, entries, spec["zip"], spec["sha256"], files)
    document["scanned"] = True
    document["skipped"] = skipped
    cut_names: list[str] = []
    for cut in document["cuts"]:
        variant = cut["variant"]
        for file in variant_face_files(files, variant, family, only_cut=len(document["cuts"]) == 1):
            for scan in scans.get(file, ()):
                cut["faces"].append(_face_entry(family, file, shas[file], scan))
        representative = cut["representative"]
        if representative is not None:
            faces = scans.get(representative, [])
            if faces:
                chosen = text_scan(faces).info
                cut["representative_index"] = chosen.face_index
                if chosen.family:
                    cut["display_name"] = chosen.family
                    cut_names.append(chosen.family)
    names = sorted(set(cut_names))
    document["display_names"] = names
    default_cut = next((c for c in document["cuts"] if c["def"]), None)
    document["display_name"] = default_cut["display_name"] if default_cut else None

    preview: dict[str, Any] | None = None
    if preview_dir is not None:
        preview = _derive_preview(
            document, family, faces_dir, shas, Path(preview_dir)
        )
    return {
        "schema": DOCS_CACHE_SCHEMA,
        "key": spec["key"],
        "document": document,
        "preview": preview,
    }


def _face_entry(family: str, file: str, sha256: str, scan: FaceScan) -> dict[str, Any]:
    """One face's document entry (the served shape, verbatim)."""
    return {
        "file": file,
        "face_index": scan.info.face_index,
        "sha256": sha256,
        "href": f"/catalog/faces/{family}/{file}",
        "family": scan.info.family,
        "subfamily": scan.info.subfamily,
        "weight": scan.info.weight,
        "italic": scan.info.italic,
        "style_consistent": scan.info.style_consistent,
        "width_class": scan.info.width_class,
        "variable": scan.info.variable,
        "glyphs": scan.glyphs,
        "raster_profile": scan.raster_profile,
        "has_layout": scan.has_layout,
        "hinted": scan.hinted,
        "cubic": scan.cubic,
        "upem": scan.upem,
        "coverage": {
            "codepoints": scan.codepoints,
            "placeholders": scan.placeholders,
            "latin": scan.latin,
            "cjk": scan.cjk,
            "intervals": [[start, end] for start, end in scan.intervals],
            "placeholder_intervals": [
                [start, end] for start, end in scan.placeholder_intervals
            ],
        },
        "placeholder": scan.placeholder,
    }


def _preview_href(family: str, etag: str) -> str:
    return f"/catalog/families/{urllib.parse.quote(family, safe='')}/preview?v={etag}"


def _preview_cut(document: dict[str, Any]) -> dict[str, Any] | None:
    choices = [cut for cut in document["cuts"] if cut["representative"]]
    return next((cut for cut in choices if cut["def"]), choices[0] if choices else None)


def _derive_preview(
    document: dict[str, Any],
    family: str,
    faces_dir: Path,
    shas: dict[str, str],
    preview_dir: Path,
) -> dict[str, Any] | None:
    """Derive the family's preview subset after a scan (best-effort:
    a subsetting failure leaves the document intact, preview-less)."""
    names = document["display_names"]
    if not names:
        return None
    cut = _preview_cut(document)
    if cut is None or cut["representative"] not in shas:
        return None
    representative = cut["representative"]
    face_index = cut.get("representative_index", 0)
    source = faces_dir / representative
    if not source.is_file():
        return None
    try:
        path, etag = ensure_preview(
            source, shas[representative], names, preview_dir, face_index=face_index
        )
    except Exception:
        return None  # a failed derivation costs a missing preview, never an error
    document["preview"] = _preview_href(family, etag)
    return {"path": str(path), "etag": etag, "face_index": face_index}


# --- FaceScan JSON (the local-font worker bridge) ------------------------------


def face_scan_to_json(scan: FaceScan) -> dict[str, Any]:
    """One face's scan as JSON (the local-font worker command's wire
    shape — the serve parent reconstructs :class:`FaceScan` objects
    from these rows without ever opening the file)."""
    return {
        "path": str(scan.info.path),
        "face_index": scan.info.face_index,
        "family": scan.info.family,
        "subfamily": scan.info.subfamily,
        "weight": scan.info.weight,
        "italic": scan.info.italic,
        "variable": scan.info.variable,
        "style_consistent": scan.info.style_consistent,
        "width_class": scan.info.width_class,
        "codepoints": scan.codepoints,
        "placeholders": scan.placeholders,
        "latin": scan.latin,
        "cjk": scan.cjk,
        "glyphs": scan.glyphs,
        "raster_profile": scan.raster_profile,
        "has_layout": scan.has_layout,
        "hinted": scan.hinted,
        "cubic": scan.cubic,
        "upem": scan.upem,
        "intervals": [[start, end] for start, end in scan.intervals],
        "placeholder_intervals": [
            [start, end] for start, end in scan.placeholder_intervals
        ],
    }


def face_scan_from_json(row: dict[str, Any]) -> FaceScan:
    """The reconstruction side of :func:`face_scan_to_json`."""
    return FaceScan(
        info=FaceInfo(
            path=Path(row["path"]),
            face_index=int(row["face_index"]),
            family=row["family"],
            subfamily=row["subfamily"],
            weight=int(row["weight"]),
            italic=bool(row["italic"]),
            variable=bool(row["variable"]),
            style_consistent=bool(row["style_consistent"]),
            width_class=int(row.get("width_class", 5)),
        ),
        codepoints=int(row["codepoints"]),
        placeholders=int(row["placeholders"]),
        latin=bool(row["latin"]),
        cjk=bool(row["cjk"]),
        glyphs=int(row["glyphs"]),
        raster_profile=row.get("raster_profile"),
        has_layout=row.get("has_layout"),
        hinted=bool(row.get("hinted")),
        cubic=bool(row.get("cubic")),
        upem=row.get("upem"),
        intervals=tuple((int(a), int(b)) for a, b in row["intervals"]),
        placeholder_intervals=tuple(
            (int(a), int(b)) for a, b in row["placeholder_intervals"]
        ),
    )


# --- the family-document service ----------------------------------------------


@dataclass
class _Built:
    """One family's cached document plus its cache key and preview."""

    key: dict[str, Any]  # the release-side identity (JSON-shaped)
    document: dict[str, Any]
    preview_path: Path | None = None
    preview_etag: str | None = None


def _served_document(
    document: dict[str, Any], key: dict[str, Any], directory: Path, entries: list[CatalogEntry]
) -> dict[str, Any]:
    """Bind cached scans to this cache root and the current manifest.

    Older caches may have been scanned before the manifest arrived.
    Repartition their scans without opening a font or guessing a glob in
    the renderer. Keep every scanned face visible to metadata clients.
    """
    family = document["family"]
    pins = dict(key["faces"])
    files = list(pins)
    scanned = {
        (face["file"], face["face_index"]): face
        for cut in document["cuts"] for face in cut["faces"]
    }
    if entries:
        cuts = stub_document(family, entries, key["zip"], key["sha256"], files)["cuts"]
        # A manifest change can split a former cut without changing
        # the release hashes. Rescan only if the old partition omitted
        # files that are now needed. Known unreadable files stay skipped.
        available = {name for name, _ in scanned} | set(document.get("skipped", []))
        for cut in cuts:
            names = set(variant_face_files(files, cut["variant"], family, only_cut=len(cuts) == 1))
            if not names <= available:
                raise ValueError("cached scans do not cover the current cuts")
            cut["faces"] = [face for (name, _), face in scanned.items() if name in names]
    else:
        cuts = [dict(cut) for cut in document["cuts"]]
    root = directory.absolute() / Path(key["zip"]).stem
    for cut in cuts:
        faces = cut["faces"]
        if not faces:
            continue
        # TTC members are grouped alphabetically during scanning. Use
        # the first member's family, as the offline name subset does.
        representative = min(
            (face for face in faces if face["file"] == cut["representative"]),
            key=lambda face: face["face_index"],
            default=faces[0],
        )
        cut["display_name"] = representative["family"]
        # A single release cut can include Propo, Mono, and other
        # name-table families. They are not extra weights of this pick.
        candidates = [
            FaceInfo(
                root / face["file"], face["face_index"], face["family"],
                face["subfamily"], face["weight"], face["italic"], face["variable"],
                face.get("style_consistent", True), face.get("width_class", 5),
            )
            for face in sorted(faces, key=lambda f: f["placeholder"])
            if face["family"] == representative["family"]
        ]
        text, winners = _text_and_slots(candidates)
        cut["representative"] = text.path.name
        cut["representative_index"] = text.face_index
        selected = {(face.path.name, face.face_index) for face in winners}
        cut["faces"] = []
        for face in faces:
            name, index = face["file"], face["face_index"]
            path = root / name
            href = f"/catalog/faces/{urllib.parse.quote(family, safe='')}/{urllib.parse.quote(name, safe='')}"
            # Rebind older cached documents too. An immutable URL must
            # change when a release reuses the same archive filenames.
            query = {"index": str(index)} if path.suffix.lower() in (".ttc", ".otc") else {}
            query["v"] = pins[name]
            href += "?" + urllib.parse.urlencode(query)
            cut["faces"].append({
                **face, "path": str(path), "href": href, "selected": (name, index) in selected,
            })
    return {
        **document, "cuts": cuts,
        "display_names": sorted({cut["display_name"] for cut in cuts if cut["display_name"]}),
        "display_name": next((cut["display_name"] for cut in cuts if cut["def"]), None),
    }


class FamilyDocuments:
    """The picker-facing catalog model behind ``GET /catalog/families``.

    Constructed by the serve for every configuration — an unconfigured
    serve reports an empty list, a manifest-only serve renders the cut
    structure with :data:`UNSYNCED` readiness and nothing to scan — and
    started once at serve startup when a catalog directory exists. The
    builder thread polls the sync's status (never the other way
    around), and for every family the sync has landed it ensures the
    family's document cache: a hit is a JSON read, a miss is ONE
    quota'd worker child computing the batch's documents and writing
    them to disk. :meth:`documents` is always a snapshot read; the
    serve process never parses a font face.
    """

    def __init__(self, catalog: Catalog | None, sync: Any, catalog_dir: Path | None):
        self._catalog = catalog
        self._pack = PreviewPack.beside(catalog)
        self._sync = sync
        self._dir = catalog_dir
        self._lock = threading.Lock()
        self._built: dict[str, _Built] = {}
        # Keep failures for this service and release key only (ADR-0007).
        # A deterministic failure must not spawn a worker on every pass.
        self._errors: dict[str, tuple[dict[str, Any], str]] = {}
        self._release: CatalogRelease | None = None
        self._release_stamp: tuple[int, int] | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._manifest_families: dict[str, list[CatalogEntry]] = {}
        if catalog is not None:
            for entry in catalog.entries:
                self._manifest_families.setdefault(entry.family, []).append(entry)

    # -- lifecycle -----------------------------------------------------------

    def start(self) -> None:
        """Start the background builder (a no-op with no catalog dir)."""
        if self._dir is None:
            return
        if self._thread is not None and self._thread.is_alive():
            return
        self._thread = threading.Thread(
            target=self._run, name="fontalloy-family-docs", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)

    def _run(self) -> None:
        """Build every family the sync lands, one pass at a time."""
        while not self._stop.is_set():
            if not self._pass():
                self._stop.wait(_IDLE_SECONDS)

    def _pass(self) -> bool:
        """One sweep over the release's synced-but-unbuilt families.

        Returns True when any family was settled (built, errored, or
        cache-loaded — so the loop re-sweeps immediately while families
        remain). Families with sticky errors are skipped; a family
        whose cached preview artifact vanished is recomputed (the
        child regenerates it), and a computation that cannot derive a
        preview settles preview-less instead of looping.
        """
        release = self._release_document()
        if release is None:
            return False
        progress = self._progress()
        pending: list[tuple[Any, dict[str, Any]]] = []
        settled = False
        for family in release.families:
            state = progress.get(family.family)
            if state is None or state.get("state") != "done":
                continue
            key = docs_key(release.tag, family)
            with self._lock:
                failure = self._errors.get(family.family)
                if failure is not None and failure[0] == key:
                    continue
                built = self._built.get(family.family)
            # A missing subset is evicted by preview_source on access.
            # No need to stat every preview four times a second at idle.
            if built is not None and built.key == key:
                continue
            if self._load_cached(family.family, key):
                settled = True
                continue
            pending.append((family, key))
        if pending:
            self._compute(release, pending)
            settled = True
        if settled:
            _yield_between_families()
        return settled

    def _load_cached(
        self, family: str, key: dict[str, Any], *, attempt: str | None = None
    ) -> bool:
        """Load one family's disk-cached document, or record its cached
        error, when the cache answers for exactly this key. Returns
        True when the family is settled either way."""
        if self._dir is None:
            return False
        try:
            body = json.loads(
                docs_cache_path(self._dir / DOCS_DIR_NAME, family).read_text(
                    encoding="utf-8"
                )
            )
        except (OSError, ValueError):
            return False
        if not isinstance(body, dict) or body.get("schema") != DOCS_CACHE_SCHEMA:
            return False
        if body.get("key") != key:
            return False
        error = body.get("error")
        if isinstance(error, str):
            # Only the worker that just ran can report an error. Old
            # result files are not successful document cache entries.
            if attempt is None or body.get("attempt") != attempt:
                return False
            with self._lock:
                self._errors[family] = (key, error)
            return True
        document = body.get("document")
        if not isinstance(document, dict):
            return False
        try:
            document = _served_document(
                document, key, self._dir, self._manifest_families.get(family, [])
            )
        except (KeyError, TypeError, ValueError):
            return False
        preview = body.get("preview")
        preview_path = None
        if preview is not None:
            if not isinstance(preview, dict) or not isinstance(preview.get("path"), str):
                return False
            # Previous releases always subset member zero. Rebuild only
            # the affected collections, leaving valid previews warm.
            cut = _preview_cut(document)
            if cut and cut.get("representative_index", 0) != preview.get("face_index", 0):
                return False
            # Existing entries store absolute paths. A relocated catalog
            # must use its own subset, and a deleted one must be rebuilt.
            preview_path = preview_cache_dir(self._dir) / Path(preview["path"]).name
            if not preview_path.is_file() or not preview.get("etag"):
                return False
        self._apply_preview_pack(document)
        if preview is not None:
            document["preview"] = _preview_href(family, preview["etag"])
        built = _Built(
            key=key,
            document=document,
            preview_path=preview_path,
            preview_etag=preview.get("etag") if preview else None,
        )
        with self._lock:
            self._built[family] = built
            self._errors.pop(family, None)
        return True

    def _compute(
        self, release: CatalogRelease, pending: list[tuple[Any, dict[str, Any]]]
    ) -> None:
        """Compute the pending families' documents in ONE quota'd
        worker child, then settle every family from what the child
        wrote (documents, or per-family errors)."""
        assert self._dir is not None
        attempt = uuid.uuid4().hex
        job = {
            "command": "family-documents",
            "attempt": attempt,
            "tag": release.tag,
            "manifest": (
                str(self._catalog.manifest_path)
                if self._catalog is not None
                else None
            ),
            "preview_dir": str(preview_cache_dir(self._dir)),
            "docs_dir": str(self._dir / DOCS_DIR_NAME),
            "families": [
                {
                    "family": family.family,
                    "zip": family.zip,
                    "sha256": family.sha256,
                    "faces_dir": str(self._dir / Path(family.zip).stem),
                    "files": [[listed.file, listed.sha256] for listed in family.files],
                    "key": key,
                }
                for family, key in pending
            ],
        }
        try:
            outcome = run_worker(job, stop=self._stop)
        except FontAlloyError as exc:
            outcome = None
            spawn_error = str(exc)
        if self._stop.is_set():
            return
        missing = [
            (family, key)
            for family, key in pending
            if not self._load_cached(family.family, key, attempt=attempt)
        ]
        if not missing:
            return
        # The child died before finishing the batch. Attribute the
        # failure to the first unsettled family (the one in flight);
        # the rest retry on the next pass, the offender sticks.
        first, key = missing[0]
        if outcome is None:
            error = spawn_error
        else:
            failure = classify(outcome, f"family {first.family!r} document")
            error = str(failure) if failure else (
                f"family {first.family!r}: the worker produced no document cache entry"
            )
        with self._lock:
            self._errors[first.family] = (key, error)

    # -- the polled surface ----------------------------------------------------

    def documents(self) -> dict[str, Any]:
        """The whole-catalog snapshot ``GET /catalog/families`` serves.

        Never scans, never blocks on the builder, never parses: the
        documents come from the in-process cache the builder filled
        from the on-disk JSON; families still being computed render
        their cut structure with empty face lists, and ``scanning``
        says a computation is in flight (the system-fonts ready-flag
        pattern — the frontend polls).
        """
        release = self._release_document()
        progress = self._progress()
        sync_configured = self._sync.status_document()["configured"]
        with self._lock:
            built = dict(self._built)
            errors = dict(self._errors)
        families: list[dict[str, Any]] = []
        scanning = False
        for family in self._family_order(release):
            state = progress.get(family)
            if not sync_configured:
                readiness, error = UNSYNCED, None
            elif state is not None:
                readiness, error = state.get("state"), state.get("error")
            elif release is None or self._in_release(release, family):
                readiness, error = "pending", None
            else:
                readiness, error = ABSENT, None
            entry = built.get(family)
            failure = errors.get(family)
            key = self._current_key(family, release) if entry or failure else None
            scan_error = failure[1] if failure and failure[0] == key else None
            if entry is not None and key == entry.key:
                document = dict(entry.document)
            else:
                document = self._stub_document(family, release)
            if (
                state is not None
                and state.get("state") == "done"
                and not scan_error
                and not document["scanned"]
            ):
                scanning = True
            # The honest readiness: a "done" sync whose document has no
            # usable faces is still being indexed by the worker — serve
            # INDEXING so the picker disables the row with its tag
            # instead of offering a pick that cannot resolve.
            if readiness == "done" and scan_error:
                readiness = "failed"
            elif readiness == "done" and document["scanned"] and not any(
                cut.get("faces") for cut in document["cuts"]
            ):
                readiness, error = "failed", "No usable faces in this family"
            elif readiness == "done" and not document["scanned"]:
                readiness = INDEXING
            document["readiness"] = readiness
            document["error"] = scan_error or error
            families.append(document)
        return {"scanning": scanning, "families": families}

    # -- byte sources (the serve's face and preview endpoints) ------------------

    def preview_scans(self, paths: list[Path]) -> dict[str, list[FaceScan]]:
        """Reuse worker results only for the exact files verified on this request."""
        if self._dir is None:
            return {}
        verified: dict[str, dict[Path, str]] = {}
        for path in dict.fromkeys(paths):
            source = self._sync.verify_source(path)
            if source is not None:
                family, digest = source
                verified.setdefault(family, {})[path] = digest
        scans: dict[str, list[FaceScan]] = {}
        for family, files in verified.items():
            with self._lock:
                entry = self._built.get(family)
            if entry is None:
                continue
            seen = set()
            for cut in entry.document["cuts"]:
                for face in cut["faces"]:
                    path = Path(face["path"])
                    key = (path, face["face_index"])
                    if key in seen or files.get(path) != face["sha256"]:
                        continue
                    seen.add(key)
                    # Older documents omitted these fields. Only coverage
                    # and style are used in a preview, never the glyph count.
                    scan = face_scan_from_json({
                        "glyphs": 0, "style_consistent": True, **face, **face["coverage"],
                    })
                    scans.setdefault(str(path), []).append(scan)
        return scans

    def face_source(self, family: str, file: str) -> tuple[Path, str] | None:
        """One release-listed face's path and pinned sha256, or None.

        Only files the release document lists for the family are
        servable — the endpoint is a byte source for faces the picker
        sees, never a general file reader.
        """
        release = self._release_document()
        if release is None or self._dir is None:
            return None
        for entry in release.families:
            if entry.family != family:
                continue
            for listed in entry.files:
                if listed.file != file:
                    continue
                path = self._dir / Path(entry.zip).stem / file
                self._sync.verify_source(path)
                if path.is_file():
                    return path, listed.sha256
            return None
        return None

    def preview_source(
        self, family: str, *, version: str | None = None
    ) -> tuple[Path | bytes, str] | None:
        """The family's preview subset (path + ETag), or None.

        READ-ONLY by the P0 memory rule: the preview was derived in
        the quota'd child when the family's document was computed; a
        request may load the cached JSON, never trigger a parse. A
        family the builder has not settled yet, or whose cached
        artifact vanished (the entry is dropped and regenerated by the
        next builder pass), answers None — the endpoint's usual miss,
        never a lazy computation.
        """
        # A picker may request a bundled subset after a download has
        # completed. Keep that exact URL usable until the row updates.
        if version and self._pack and self._pack.families.get(family, {}).get("sha256") == version:
            return self._packed_preview(family)
        release = self._release_document()
        state = self._progress().get(family)
        if (
            release is None or not self._in_release(release, family)
            or state is None or state.get("state") != "done"
        ):
            return self._packed_preview(family)
        key = self._current_key(family, release)
        if key is None:
            return None
        with self._lock:
            built = self._built.get(family)
        if built is None or built.key != key:
            self._load_cached(family, key)  # a JSON read, never a parse
            with self._lock:
                built = self._built.get(family)
        if built is None or built.key != key or built.preview_path is None:
            return self._packed_preview(family)
        if not built.preview_path.is_file():
            with self._lock:
                self._built.pop(family, None)  # the next pass regenerates
            return self._packed_preview(family)
        return built.preview_path, built.preview_etag or ""

    def _packed_preview(self, family: str) -> tuple[bytes, str] | None:
        try:
            return self._pack.subset(family) if self._pack else None
        except (KeyError, OSError, ValueError, zipfile.BadZipFile):
            return None

    # -- internals ----------------------------------------------------------------

    def _progress(self) -> dict[str, dict[str, Any]]:
        """The sync's per-family progress, snapshotted."""
        return {
            entry["family"]: entry
            for entry in self._sync.status_document()["families"]
        }

    def _release_document(self) -> CatalogRelease | None:
        """The cached release document, reloaded when the file changes.

        A failing reload keeps the previous copy (a torn write mid-sync
        must not blank the model); a missing document means no release.
        """
        if self._dir is None:
            return None
        if self._sync.upstream is not None:
            return self._sync.upstream
        document = self._dir / METADATA_NAME
        try:
            stat = document.stat()
            stamp = (stat.st_mtime_ns, stat.st_size)
        except OSError:
            with self._lock:
                self._release, self._release_stamp = None, None
            return None
        with self._lock:
            if stamp == self._release_stamp:
                return self._release
        try:
            release = load_catalog_release(document)
        except FontAlloyError:
            with self._lock:
                return self._release  # keep the last good copy
        with self._lock:
            self._release, self._release_stamp = release, stamp
            return release

    def _release_entry(
        self, release: CatalogRelease | None, family: str
    ) -> Any | None:
        if release is None:
            return None
        for entry in release.families:
            if entry.family == family:
                return entry
        return None

    def _in_release(self, release: CatalogRelease | None, family: str) -> bool:
        return self._release_entry(release, family) is not None

    def _family_order(self, release: CatalogRelease | None) -> list[str]:
        """Manifest families in manifest order, then release-only ones."""
        families = list(self._manifest_families)
        if release is not None:
            known = set(families)
            families.extend(
                sorted(
                    entry.family
                    for entry in release.families
                    if entry.family not in known
                )
            )
        return families

    def _current_key(
        self, family: str, release: CatalogRelease | None
    ) -> dict[str, Any] | None:
        """The release-side identity a document of ``family`` must
        match (JSON-shaped, comparable against the disk cache's key)."""
        entry = self._release_entry(release, family)
        if entry is None or release is None:
            return None
        return docs_key(release.tag, entry)

    def _release_files(self, release: CatalogRelease | None, family: str) -> list[str]:
        entry = self._release_entry(release, family)
        if entry is None:
            return []
        return [listed.file for listed in entry.files]

    def _stub_document(
        self, family: str, release: CatalogRelease | None
    ) -> dict[str, Any]:
        """The unscanned shape: full cut structure, no face metadata."""
        entry = self._release_entry(release, family)
        doc = stub_document(
            family,
            self._manifest_families.get(family, []),
            entry.zip if entry is not None else "",
            entry.sha256 if entry is not None else None,
            self._release_files(release, family),
        )
        self._apply_preview_pack(doc)
        return doc

    def _apply_preview_pack(self, doc: dict[str, Any]) -> None:
        family = doc["family"]
        if self._pack is None or family not in self._pack.families:
            return
        metadata = self._pack.families[family]["cuts"]
        for cut in doc["cuts"]:
            info = metadata.get(cut["variant"])
            if info is None:
                continue
            cut["has_cjk"] = info["cjk"]
            if not cut["display_name"]:
                cut["display_name"] = info["name"]
            if cut["def"]:
                doc["display_name"] = cut["display_name"]
        doc["display_names"] = sorted({
            cut["display_name"] for cut in doc["cuts"] if cut["display_name"]
        })
        doc["preview"] = _preview_href(family, self._pack.families[family]["sha256"])
