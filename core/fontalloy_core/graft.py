"""Pipeline stages 3 and 5: extract donor glyphs, graft, rebuild cmap.

The base font is the container (ADR-0001): donor glyphs move in per the
effective table, glyph by glyph — never a whole-table merge. The verified
route (see the fontTools research note) is direct ``glyf`` surgery:

- Every grafted glyph gets a per-donor namespace prefix (``d0.name``) so
  it can never silently attach to a base glyph of the same name; private
  copies are always taken, even when the base has no such name.
- Composite (compound) glyphs bring their components along: the closure
  walks ``glyf`` components recursively, and each component reference is
  re-pointed at the prefixed private copy. In the binary, components
  reference glyph indices, so pre-save renaming is safe.
- Normalization (ADR-0003, issue #8) rides the same surgery: each donor
  glyph scales by the donor's planned factor about the shared baseline
  (zero vertical displacement — coordinates and composite offsets scale,
  component 2x2 matrices do not, exactly what ``scale_upem`` does
  font-wide), the advance re-grids per UAX #11 (Fullwidth/Wide two
  cells, everything else one), and the side bearing rides the same
  scale. CFF donors carry the scale through the cu2qu pen chain.
- Donor hinting never survives the graft: per-glyph instructions are
  stripped (a scaled outline with unscaled hinting would misrender, and
  ADR-0003 drops donor hinting outright). No other donor table is read,
  so donor kern/GPOS/GDEF cannot enter the container — the base keeps
  its own.
- The cmap is rebuilt from the effective table, never merged table-wise:
  a format 4 subtable (Windows Unicode BMP) plus a format 12 subtable
  (Windows UCS-4) whenever an astral codepoint is present — mirroring
  what fontTools' own fontBuilder emits.
- After the graft, ``usWinAscent``/``usWinDescent`` grow — only ever
  grow, and only over the grafted ink — to prevent clipping (the base's
  own glyphs keep their shipped clipping behavior). hhea and the
  OS/2 typo metrics are never touched here: line height fully inherits
  the base font.
- Glyph names only survive save/load through a ``post`` format 2.0
  table written in the same save: the base's post values are kept and
  the format upgraded, so the grafted names persist in the output and
  provenance stays readable from the built font.

An empty graft preserves a TrueType base unless false coverage needs
removing. A CFF base keeps its layout tables and glyph order while its
outlines become quadratic for the requested TrueType container.
"""

from __future__ import annotations

import copy
import struct
from collections.abc import Callable, Mapping, Sequence

from fontTools.fontBuilder import FontBuilder, buildCmapSubTable
from fontTools.misc.fixedTools import otRound
from fontTools.pens.basePen import DecomposingPen
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.transformPen import TransformPen
from fontTools.misc.transform import Transform
from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables._g_l_y_f import USE_MY_METRICS

from fontalloy_core.capacity import compact_base
from fontalloy_core.errors import BuildCancelled, BuildError
from fontalloy_core.normalize import AdvanceGrid, NormalizationPlan
from fontalloy_core.precedence import VIA_DEFAULT, EffectiveEntry

#: Prefix separating the donor index from the donor's own glyph name.
_DONOR_SEPARATOR = "."

#: Round 19: how many table entries / glyph copies the graft loop
#: processes between cancellation checks — fine-grained enough that a
#: cancel lands within a fraction of a wide graft, cheap enough that the
#: predicate call never measures against the per-glyph work.
_CANCEL_CADENCE = 2000
MAX_GLYPHS = 0xFFFF  # OpenType maxp.numGlyphs is a uint16.


def graft_effective_glyphs(
    base: TTFont,
    donors: Mapping[str, TTFont],
    effective_table: Sequence[EffectiveEntry],
    plan: NormalizationPlan,
    *,
    cancelled: Callable[[], bool] | None = None,
) -> tuple[str, ...]:
    """Graft in place and report optional features omitted for capacity.

    ``donors`` maps donor ids (``"donor-<index>"``) to loaded fonts, in
    join order. Base-won codepoints keep the base font's own glyphs and
    cmap mappings; donor-won codepoints map to freshly grafted glyphs,
    each normalized onto the base's metrics per ``plan`` (ADR-0003).

    ``cancelled`` (round 19) is the cooperative-cancel predicate: both
    long loops (the closure walk over the effective table, the glyph
    copies) consult it every ``_CANCEL_CADENCE`` items and raise
    :class:`~fontalloy_core.errors.BuildCancelled` the moment it flips —
    the graft is where a wide CJK build spends its seconds.
    """
    return _graft(
        base, donors, effective_table, plan.scale_for,
        None if plan.uses_donor_advances() else plan.advance_for, cancelled,
    )


def _graft(
    base: TTFont,
    donors: Mapping[str, TTFont],
    effective_table: Sequence[EffectiveEntry],
    scale_for: Callable[[str], float],
    advance_for: Callable[[int], int] | None,
    cancelled: Callable[[], bool] | None = None,
) -> tuple[str, ...]:
    """Both a visible subset and an exported font must split width aliases alike."""

    def _check_cancelled() -> None:
        if cancelled is not None and cancelled():
            raise BuildCancelled()

    base_cmap = base.getBestCmap()
    order = list(base.getGlyphOrder())
    reserved = set(order)
    donor_cmaps = {key: font.getBestCmap() for key, font in donors.items()}
    # Map donor names to unique names in the output. A previous merge may
    # already have used the same namespace. Components share this mapping.
    closure: dict[str, dict[str, str]] = {key: {} for key in donors}
    mapping: dict[int, str] = {}
    advances: dict[str, int] = {}
    aliases: dict[tuple[str, int], str] = {}
    for index, entry in enumerate(effective_table, 1):
        if index % _CANCEL_CADENCE == 0:
            _check_cancelled()
        cp, key = entry.codepoint, entry.winner
        if key == "base":
            mapping[cp] = base_cmap[cp]
            continue
        name = donor_cmaps[key].get(cp)
        if name is None:
            raise BuildError(f"donor glyph lookup failed at codepoint {cp:#x}")
        names = closure[key]
        _collect_with_components(donors[key], key, name, names, reserved)
        target = names[name]
        if advance_for is not None:
            advance = advance_for(cp)
            if advances.setdefault(target, advance) != advance:
                # Two codepoints may share ink but occupy different cells.
                alias = (target, advance)
                if alias not in aliases:
                    aliases[alias] = _unique_name(target, reserved)
                target = aliases[alias]
        mapping[cp] = target

    omitted: tuple[str, ...] = ()
    if len(reserved) > MAX_GLYPHS:
        added = len(reserved) - len(order)
        winners = set(order).intersection(mapping.values())
        if len(winners | {order[0]}) + added <= MAX_GLYPHS:
            omitted = compact_base(base, winners, MAX_GLYPHS - added, _check_cancelled)
            order = list(base.getGlyphOrder())
        if len(order) + added > MAX_GLYPHS:
            raise BuildError(
                f"this face requires {len(order) + added} glyphs, exceeding the OpenType "
                f"limit of {MAX_GLYPHS}. Choose a smaller source font."
            )
    if "glyf" not in base:
        convert_cff_to_glyf(base, _check_cancelled)
    if not any(closure.values()):
        if mapping != base_cmap:
            _rebuild_cmap(base, mapping)
        return omitted

    # Force metrics to load against the original glyph order.
    vertical = base.get("vmtx")
    grafted: list[str] = []
    for key, names in closure.items():
        if not names:
            continue
        donor = donors[key]
        scale = scale_for(key)
        for name, target in names.items():
            grafted.append(target)
            if len(grafted) % _CANCEL_CADENCE == 0:
                _check_cancelled()
            _copy_glyph(base, donor, names, name, target, scale, advances.get(target))
    for (source, advance), target in aliases.items():
        grafted.append(target)
        base["glyf"][target] = copy.deepcopy(base["glyf"][source])
        base["hmtx"][target] = (advance, base["hmtx"][source][1])
    if vertical is not None:
        # Horizontal donors need a complete vertical table as well. Follow
        # the container's default vertical cell, keeping base entries intact.
        default = vertical[order[0]]
        for target in grafted:
            vertical[target] = default
    base.setGlyphOrder(order + grafted)
    _rebuild_cmap(base, mapping)
    _grow_win_metrics(base, grafted)
    _persist_glyph_names(base)
    return omitted


def _unique_name(name: str, reserved: set[str]) -> str:
    candidate = name
    suffix = 0
    while candidate in reserved:
        suffix += 1
        candidate = f"{name}.{suffix}"
    reserved.add(candidate)
    return candidate


def _collect_with_components(
    donor: TTFont, key: str, name: str, names: dict[str, str], reserved: set[str]
) -> None:
    if name in names:
        return
    names[name] = _unique_name(_prefixed(key, name), reserved)
    if "glyf" in donor:
        table = donor["glyf"]
        # getComponentNames can read the compact component list without
        # expanding tens of thousands of source outlines.
        for component in table.glyphs[name].getComponentNames(table):
            _collect_with_components(donor, key, component, names, reserved)


def _copy_glyph(
    base: TTFont,
    donor: TTFont,
    names: dict[str, str],
    name: str,
    out_name: str,
    scale: float,
    advance: int | None,
) -> None:
    """Scale a private outline and preserve the donor for other slots."""
    donor_advance, donor_lsb = donor["hmtx"][name]
    if "glyf" in donor:
        table = donor["glyf"]
        glyph = copy.deepcopy(table.glyphs[name])
        glyph.expand(table)
        for component in getattr(glyph, "components", ()):
            component.glyphName = names[component.glyphName]
            if advance is not None:
                component.flags &= ~USE_MY_METRICS
        _scale_glyf_glyph(glyph, scale)
        glyph.removeHinting()
        lsb = otRound(donor_lsb * scale)
    elif "CFF " in donor or "CFF2" in donor:
        glyph = _convert_cff_glyph(donor, name, scale)
        lsb = glyph.xMin
    else:
        raise BuildError(f"donor glyph {name!r} has no graftable outlines (neither glyf nor CFF)")
    if advance is None:
        advance = otRound(donor_advance * scale)
    base["glyf"][out_name] = glyph
    base["hmtx"][out_name] = (advance, lsb)


def normalized_preview(
    donor: TTFont, chars: Sequence[int], upem: int, k: float,
    grid: AdvanceGrid | None = None,
) -> TTFont:
    """Graft the visible glyphs into an empty face in the output em.

    CSS box widths and native text advances round differently. The subset
    needs both the saved outlines and the saved hmtx to wrap at the same point.
    """
    cmap = donor.getBestCmap()
    entries = [EffectiveEntry(cp, "donor-0", VIA_DEFAULT, "fill") for cp in chars if cp in cmap]
    builder = FontBuilder(upem)
    builder.setupGlyphOrder([".notdef"])
    builder.setupCharacterMap({})
    builder.setupGlyf({".notdef": TTGlyphPen(None).glyph()}, calcGlyphBounds=False)
    builder.setupHorizontalMetrics({".notdef": (upem, 0)})
    units = upem / donor["head"].unitsPerEm
    _graft(
        builder.font, {"donor-0": donor}, entries, lambda _: units * k,
        grid.advance_for if grid else None,
    )
    ascent = otRound(donor["hhea"].ascent * units)
    descent = otRound(donor["hhea"].descent * units)
    builder.setupHorizontalHeader(ascent=ascent, descent=descent)
    builder.setupNameTable({"familyName": "FontAlloy Preview", "styleName": "Regular"})
    builder.setupOS2(sTypoAscender=ascent, sTypoDescender=descent,
                     usWinAscent=max(0, ascent), usWinDescent=max(0, -descent))
    builder.setupPost(keepGlyphNames=False)
    _grow_win_metrics(builder.font, builder.font.getGlyphOrder()[1:])
    return builder.font


def _scale_glyf_glyph(glyph, scale: float) -> None:
    """Scale one TrueType glyph by ``scale`` about the origin, in place.

    Exactly what ``fontTools.ttLib.scaleUpem`` does font-wide: simple
    glyphs scale their coordinates, composites scale their component
    offsets (the referenced glyphs scale individually — the same closure
    — so the assembled ink scales once), and component 2x2 matrices stay
    untouched. No translation: zero vertical displacement (ADR-0003).
    """
    if glyph.isComposite():
        for component in glyph.components:
            # Point-attached components have point indices instead of offsets.
            if hasattr(component, "x"):
                component.x = otRound(component.x * scale)
                component.y = otRound(component.y * scale)
    elif getattr(glyph, "coordinates", None) is not None:
        glyph.coordinates.scale((scale, scale))
        glyph.coordinates.toInt()
    for attr in ("xMin", "yMin", "xMax", "yMax"):
        value = getattr(glyph, attr, None)
        if value is not None:
            setattr(glyph, attr, otRound(value * scale))


def convert_cff_to_glyf(base: TTFont, check_cancelled: Callable[[], None]) -> None:
    """Convert a full build base or a preview subset in its original em."""
    if "CFF " not in base and "CFF2" not in base:
        raise BuildError("base font has no supported outlines (neither glyf nor CFF)")
    glyphs = {}
    metrics = base["hmtx"]
    for index, name in enumerate(base.getGlyphOrder()):
        if index % _CANCEL_CADENCE == 0:
            check_cancelled()
        glyphs[name] = _convert_cff_glyph(base, name, 1.0)
        metrics[name] = (metrics[name][0], glyphs[name].xMin)
    for tag in ("CFF ", "CFF2", "VORG"):
        if tag in base:
            del base[tag]
    base.sfntVersion = "\x00\x01\x00\x00"
    builder = FontBuilder(font=base)
    builder.isTTF = True
    builder.setupMaxp()
    builder.setupGlyf(glyphs, calcGlyphBounds=False)
    _persist_glyph_names(base)


class _CFFTransformPen(DecomposingPen, TransformPen):
    """Draw legacy endchar accents from the source before scaling.

    The output may lack the components or already have unrelated glyphs
    with the same names. Only their actual contours can travel with us.
    """

    skipMissingComponents = False


def _convert_cff_glyph(donor: TTFont, name: str, scale: float):
    """Draw a CFF glyph into scaled quadratic TrueType outlines
    (OTF in, TTF out); the stage-4 scale rides the pen chain."""
    max_err = donor["head"].unitsPerEm / 1000  # ~1 unit at 1000 upem
    pen = TTGlyphPen(None)
    source = donor.getGlyphSet()
    source[name].draw(
        _CFFTransformPen(
            source,
            Cu2QuPen(pen, max_err, reverse_direction=True),
            Transform().scale(scale, scale),
        )
    )
    glyph = pen.glyph()
    # CFF ink is already positioned relative to the pen origin. TrueType
    # places its origin at xMin - lsb, where xMin includes off-curve control
    # points. Reusing the CFF ink bearing would translate a curved glyph.
    glyph.recalcBounds(None)
    return glyph


def _grow_win_metrics(base: TTFont, grafted_names: Sequence[str]) -> None:
    """Grow usWinAscent/usWinDescent to cover the grafted ink (only ever
    grow — ADR-0003: prevent clipping, change nothing else).

    Only what normalization added is considered: the base font's own
    glyphs keep whatever clipping behavior they shipped with — that is
    part of the inherited line-height contract (a Nerd-Font base's tall
    PUA icons routinely exceed its own win metrics by design, and the
    anchor build must be zero table changes). hhea and the OS/2 typo
    metrics are never touched here.
    """
    os2 = base.get("OS/2")
    if os2 is None:
        return
    glyf = base["glyf"]
    y_max, y_min = 0, 0
    for name in grafted_names:
        glyph = glyf[name]  # glyph access expands lazy glyph data
        if glyph.numberOfContours == 0:
            continue  # empty outlines carry no ink
        glyph.recalcBounds(glyf)
        if glyph.yMax > y_max:
            y_max = glyph.yMax
        if glyph.yMin < y_min:
            y_min = glyph.yMin
    os2.usWinAscent = max(os2.usWinAscent, y_max)
    os2.usWinDescent = max(os2.usWinDescent, -y_min)


def _rebuild_cmap(font: TTFont, mapping: dict[int, str]) -> None:
    """Replace the cmap with the effective mapping (format 4 + format 12)."""
    subtables = []
    if max(mapping, default=0) > 0xFFFF:
        # UCS-4 subtable carries the complete mapping; the BMP subtable
        # carries its subset (getBestCmap prefers the UCS-4 one).
        subtables.append(buildCmapSubTable(dict(mapping), 12, 3, 10))
        bmp = {cp: glyph for cp, glyph in mapping.items() if cp < 0x10000}
    else:
        bmp = dict(mapping)

    windows = buildCmapSubTable(bmp, 4, 3, 1)
    try:
        windows.compile(font)  # The length field of format 4 is 16 bits.
    except struct.error:
        # Use the full-repertoire encoding IDs for format 12, even if
        # every codepoint happens to fit into the BMP.
        subtables = [
            buildCmapSubTable(dict(mapping), 12, 3, 10),
            buildCmapSubTable(dict(mapping), 12, 0, 4),
        ]
    else:
        subtables.append(windows)
        subtables.append(buildCmapSubTable(bmp, 4, 0, 3))

    cmap = newTable("cmap")
    cmap.tableVersion = 0
    cmap.tables = subtables
    font["cmap"] = cmap


#: post-table defaults for a base font that shipped without a post table.
_POST_DEFAULTS = {
    "italicAngle": 0.0,
    "underlinePosition": 0,
    "underlineThickness": 0,
    "isFixedPitch": 0,
    "minMemType42": 0,
    "maxMemType42": 0,
    "minMemType1": 0,
    "maxMemType1": 0,
}


def _persist_glyph_names(font: TTFont) -> None:
    """Upgrade post to format 2.0 so glyph names survive the save.

    The base font's own post values (italic angle, underline metrics)
    pass through; only the format changes, because names round-trip
    through post 2.0 and nothing else. Without it, getGlyphOrder()
    after a reload falls back to cmap-derived names and the grafted
    namespace is lost.
    """
    if "post" in font:
        post = font["post"]
    else:
        post = newTable("post")
        for key, value in _POST_DEFAULTS.items():
            setattr(post, key, value)
        font["post"] = post
    # Format 2 reserves the first 258 indices for standard names. The
    # remaining indices can run out before the glyph count itself does.
    order = font.getGlyphOrder()
    if len(order) > 65536 - 258:
        from fontTools.ttLib.standardGlyphOrder import standardGlyphOrder

        if len(set(order).difference(standardGlyphOrder)) > 65536 - 258:
            post.formatType = 3.0
            return
    post.formatType = 2.0
    post.extraNames = []
    post.mapping = {}


def _prefixed(donor_id: str, name: str) -> str:
    """A grafted glyph's name: ``donor-0`` + ``uni4E2D`` → ``d0.uni4E2D``."""
    index = donor_id.split("-", 1)[1]
    return f"d{index}{_DONOR_SEPARATOR}{name}"
