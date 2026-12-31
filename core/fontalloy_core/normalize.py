"""Pipeline stage 4: normalize donor glyphs onto the base's metrics.

ADR-0003 — transform only, never reshape; the round-20 correction
(issue #8 follow-up): the ``auto`` school (the default) keeps the
grid's advance discipline but never lets the Han ink leave the
Noto-school optical zone:

- **upem unified**: every donor scales by s0 = U/u (the base's upem over
  the donor's) so all grafted geometry lives in the base's units;
- **the scale** k = min(k_target, 0.95*(typoAsc + |typoDesc|)/H_ink) where
  the target is the grid term width_factor*A/U under the grid school
  (CJK advance = width_factor × the Latin advance — the terminal-grid
  school, 2× by default; the recipe's ``width_factor`` knob expresses
  the prototype's 两倍 / 1.8 倍 / 1.5 倍 English-width settings), the
  optical term ratio * capHeight / H_ink (Han ink ~= 1.23x cap height,
  the Noto native pairing) when the recipe turns that knob, or — under
  ``auto`` (the default, the interface's 自动) — the SMALLER of the two:
  the terminal grid when its scale already keeps the Han ink inside
  the optical zone, the optical ratio when the grid term would
  overshoot it. The measured defect this closes: JetBrainsMono × LXGW
  WenKai Mono under the bare grid term put the output's Han ink at
  1.515 × the Latin cap height (k = 1.2 over a 0.921em H_ink) —
  visibly taller than the Latin, outside the ~1.05–1.3 zone the
  Noto/Source Han pairing establishes (Noto Sans SC's own numbers: Han
  ink p90 906 over its Latin cap 733 = 1.236); ``auto`` lands that
  pair at 1.23 exactly;
- **H_ink** is the 90th-percentile ink height over the donor's coverage
  of the U+4E00-9FFF common Han block — a percentile, never the header
  extremes; a donor with no Han there has no H_ink, hence no k (its
  glyphs carry the upem scale alone), and optical mode is an error;
- **zero vertical displacement**: the scale is about the shared baseline
  (dy = 0) — the CJK ideographic em box keeps its [-0.12em, +0.88em]
  convention, no top alignment, no centering;
- **advances follow the width factor**: Fullwidth/Wide glyphs take
  ``width_factor`` cells (UAX #11's two by default), everything else
  takes one (Python's ``unicodedata.east_asian_width``, no vendored
  data). An ambiguous codepoint the base font already covers stays with
  the base — a corollary of absence-never-overrides, enforced by the
  precedence resolver, not here. Fullwidth quotes/dashes/ellipsis are a
  recipe option (``quote_dash_width``) for locale conventions: under
  ``fullwidth`` the option rewrites the effective table so the set
  takes the first donor's fullwidth glyphs *and* the wide advance
  (:func:`apply_quote_dash_policy` — an effective override, because the
  base typically covers the set and the resolver alone would keep the
  base's halfwidth forms); under ``halfwidth`` (the default) the base's
  own forms and advances pass through untouched;
- **line height inherits the base**: this module never touches hhea or
  the OS/2 typo metrics; only usWinAscent/usWinDescent grow afterwards,
  and only to prevent clipping (never to shrink).

The plan this module produces is applied by the graft (stage 5) — the
same glyph-level surgery, now carrying a scale and an advance target.
"""

from __future__ import annotations

import math
import unicodedata
from collections.abc import Mapping
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from functools import cached_property
from typing import NamedTuple

from fontTools.misc.fixedTools import otRound
from fontTools.pens.boundsPen import BoundsPen
from fontTools.ttLib import TTFont

from fontalloy_core.errors import BuildError
from fontalloy_core.placeholder import face_coverage, glyf_shape_key
from fontalloy_core.precedence import (
    VIA_DEFAULT,
    VIA_POLICY,
    EffectiveEntry,
    Resolution,
    default_font_order,
)

#: Normalization schools. ``plain`` (the DEFAULT, the owner's round-26
#: ruling) is NO normalization at all: donor glyphs keep their own
#: size (the upem unit conversion aside) and their own advances —
#: WYSIWYG with the preview, which renders the source fonts as they
#: are. The harmonization schools are opt-in: ``auto`` takes the
#: smaller of the grid and the optical terms — the grid school's
#: advance discipline with the Han ink never leaving the Noto-school
#: optical zone; ``grid`` asks for the bare terminal-grid scale (CJK
#: ink fills the em the advance bought, the Maple Mono CN / Sarasa
#: convention); ``optical`` anchors the Han ink at ``optical_ratio`` ×
#: the base's cap height whatever the advance says.
PLAIN = "plain"
AUTO = "auto"
GRID = "grid"
OPTICAL = "optical"
MODES = (PLAIN, AUTO, GRID, OPTICAL)

#: Fullwidth quote/dash width policies.
HALFWIDTH = "halfwidth"
FULLWIDTH = "fullwidth"
QUOTE_DASH_POLICIES = (HALFWIDTH, FULLWIDTH)

#: The optical school's default Han-ink-to-cap-height ratio (the Noto
#: native pairing; the recipe's adjustable knob).
DEFAULT_OPTICAL_RATIO = 1.23

#: The grid school's default CJK width factor (two Latin cells per wide
#: glyph, the UAX #11 terminal convention; the recipe's ``width_factor``
#: knob carries the prototype's 1.8 / 1.5 compacter settings).
DEFAULT_WIDTH_FACTOR = 2.0

#: The width factor's bounds: positive, never wider than the two-cell
#: wide convention (UAX #11 grid discipline).
WIDTH_FACTOR_MAX = 2.0

#: The U+4E00-9FFF block: the common Han characters H_ink is measured
#: over (never the CJK-extension extremes).
HAN_COMMON_FIRST = 0x4E00
HAN_COMMON_LAST = 0x9FFF

#: Which percentile of the Han ink heights H_ink is (never the maximum).
INK_PERCENTILE = 90

#: The quote/dash codepoints the fullwidth policy covers: dashes
#: U+2010-U+2015, quotes U+2018-U+201F, and the horizontal ellipsis
#: U+2026 — the ambiguous set CJK fonts conventionally draw fullwidth.
#: (The quotes range once stopped short at U+201D — range ends are
#: exclusive — silently leaving U+201E/U+201F halfwidth.)
QUOTE_DASH_CODEPOINTS = frozenset(
    [*range(0x2010, 0x2016), *range(0x2018, 0x2020), 0x2026]
)

#: East Asian Width classes that occupy two terminal cells.
_WIDE_CLASSES = frozenset(("F", "W"))


@dataclass(frozen=True)
class NormalizationOptions:
    """The recipe's normalization switches (issue #8).

    ``mode`` picks the school: ``plain`` (the default — donor glyphs
    verbatim: unit conversion only, the donor's own advances; the
    preview shows exactly what lands in the output), ``auto`` (the
    grid term capped by the optical ratio, so the Han ink stays inside
    the Noto-school zone while the advances keep the grid discipline),
    ``grid`` (the bare terminal grid at ``width_factor`` Latin cells per
    wide glyph, ink filling the em), or ``optical`` (Han ink pinned at
    ``optical_ratio`` times the base's cap height). ``width_factor``
    is the grid school's CJK advance factor (2 by default — the UAX #11
    two-cell convention; 1.8/1.5 for the compacter settings, capped by
    the same ink guard). ``quote_dash_width`` decides whether the
    ambiguous quotes, dashes, and ellipsis a donor supplies land on
    the wide advance (``fullwidth``, the CJK locale convention) or one cell
    (``halfwidth``, the UAX #11 default).
    """

    mode: str = PLAIN
    optical_ratio: float = DEFAULT_OPTICAL_RATIO
    quote_dash_width: str = HALFWIDTH
    width_factor: float = DEFAULT_WIDTH_FACTOR


@dataclass(frozen=True)
class DonorScale:
    """How one donor lands on the base font's metrics."""

    donor_id: str
    upem_scale: float  # s0 = U/u
    han_ink_height: float | None  # H_ink in donor units (None: no Han)
    k: float | None  # None when H_ink is unmeasurable
    scale: float  # s0 * (k or 1) — the per-glyph transform factor


class AdvanceGrid(NamedTuple):
    """The two output advances, in base units, and the punctuation policy."""

    narrow: int
    wide: int
    full_quotes: bool

    def advance_for(self, codepoint: int) -> int:
        if self.full_quotes and codepoint in QUOTE_DASH_CODEPOINTS:
            return self.wide
        if unicodedata.east_asian_width(chr(codepoint)) in _WIDE_CLASSES:
            return self.wide
        return self.narrow


@dataclass(frozen=True)
class NormalizationPlan:
    """Everything the graft needs to land donors on the base's metrics."""

    latin_advance: int  # A: the base font's single-cell advance
    cap_height: float  # the base's cap height (the optical knob's anchor)
    typo_span: float  # typoAsc + |typoDesc| of the base
    options: NormalizationOptions
    donor_scales: Mapping[str, DonorScale]

    def scale_for(self, donor_id: str) -> float:
        """The outline scale applied to every glyph from ``donor_id``."""
        return self.donor_scales[donor_id].scale

    def uses_donor_advances(self) -> bool:
        """Plain mode: every donor glyph keeps the donor's own advance.

        The graft asks this before ``advance_for``; in plain mode the
        base's Latin advance never rewrites a donor-supplied width.
        """
        return self.options.mode == PLAIN

    @cached_property
    def advances(self) -> AdvanceGrid:
        return AdvanceGrid(
            self.latin_advance,
            otRound(self.options.width_factor * self.latin_advance),
            self.options.quote_dash_width == FULLWIDTH,
        )

    def advance_for(self, codepoint: int) -> int:
        """The output advance for a donor-supplied ``codepoint``.

        Fullwidth/Wide take ``width_factor`` cells (rounded to whole
        base units); everything else takes one. The fullwidth policy
        additionally widens the quotes, dashes, and ellipsis UAX #11
        leaves ambiguous — to the same wide advance. (Not consulted in
        plain mode — the donor's own advance lands scaled by s0.)
        """
        return self.advances.advance_for(codepoint)


def apply_quote_dash_policy(
    resolution: Resolution,
    coverages: Mapping[str, AbstractSet[int]],
    options: NormalizationOptions,
) -> Resolution:
    """Rewrite the effective table under the quote/dash width policy.

    The defect this closes: a Latin base covers the quote/dash set with
    halfwidth forms, and absence-never-overrides hands those codepoints
    to the base through the global default — so ``advance_for``'s wide
    advance never fired for them (a donor glyph never supplied them)
    and ``quote_dash_width: fullwidth`` was a no-op on the merged font.

    Under ``fullwidth``, every quote/dash codepoint the global default
    gave the base is effectively overridden to the first donor (join
    order) that holds it: the donor's fullwidth glyph lands through the
    graft at ``advance_for``'s wide advance (two U+2014 em dashes join
    into one continuous fullwidth line because each becomes a full
    cell). A codepoint no donor holds keeps the base form — absence
    never overrides, and the report's provenance states the base keep.
    A codepoint a declared rule decided is never rewritten: explicit
    rules outrank the policy at every granularity. Under ``halfwidth``
    (the default) the resolution returns unchanged.

    The rewritten entries carry ``kind="override"`` and
    ``via=VIA_POLICY``, so the report's fill/override accounting and
    provenance reflect exactly what the merged font now contains.
    """
    if options.quote_dash_width != FULLWIDTH:
        return resolution
    donor_order = [
        font_id for font_id in default_font_order(coverages) if font_id != "base"
    ]
    table = []
    for entry in resolution.effective_table:
        if (
            entry.winner == "base"
            and entry.via == VIA_DEFAULT
            and entry.codepoint in QUOTE_DASH_CODEPOINTS
        ):
            supplier = next(
                (
                    donor_id
                    for donor_id in donor_order
                    if entry.codepoint in coverages[donor_id]
                ),
                None,
            )
            if supplier is not None:
                table.append(
                    EffectiveEntry(
                        codepoint=entry.codepoint,
                        winner=supplier,
                        via=VIA_POLICY,
                        kind="override",
                    )
                )
                continue
        table.append(entry)
    return Resolution(
        effective_table=tuple(table), conflicts=resolution.conflicts
    )


@dataclass(frozen=True)
class DonorMetrics:
    upem: int
    han_ink_height: float | None


@dataclass(frozen=True)
class BaseMetrics:
    upem: int
    advance: int
    cap_height: float
    typo_span: float

    def plan(
        self, donors: Mapping[str, DonorMetrics], options: NormalizationOptions,
    ) -> NormalizationPlan:
        """The scale depends on the settings; the font measurements do not."""
        return NormalizationPlan(
            latin_advance=self.advance,
            cap_height=self.cap_height,
            typo_span=self.typo_span,
            options=options,
            donor_scales={
                key: _donor_scale(key, donor, self, options)
                for key, donor in donors.items()
            },
        )


def measure_base(base: TTFont) -> BaseMetrics:
    return BaseMetrics(
        base["head"].unitsPerEm, latin_advance(base), _cap_height(base), _typo_span(base),
    )


def measure_donor(donor: TTFont, *, plain: bool = False) -> DonorMetrics:
    return DonorMetrics(
        donor["head"].unitsPerEm, None if plain else _han_ink_height(donor),
    )


def plan_normalization(
    base: TTFont,
    donors: Mapping[str, TTFont],
    options: NormalizationOptions,
    *,
    measured: dict[TTFont, DonorMetrics] | None = None,
) -> NormalizationPlan:
    """Measure each donor once per build, even across borrowed slots."""
    if measured is None:
        measured = {}
    for font in donors.values():
        if font not in measured:
            measured[font] = measure_donor(font, plain=options.mode == PLAIN)
    return measure_base(base).plan(
        {key: measured[font] for key, font in donors.items()}, options,
    )


def _donor_scale(
    donor_id: str,
    donor: DonorMetrics,
    base: BaseMetrics,
    options: NormalizationOptions,
) -> DonorScale:
    """Scale one donor by s0 = U/u and (when measurable) by k."""
    s0 = base.upem / donor.upem
    if options.mode == PLAIN:
        # Round 26 (owner ruling): direct combination — the donor's
        # glyphs land verbatim, unit conversion only. No k, no guard,
        # no school; a donor without Han glyphs is as fine as any.
        return DonorScale(
            donor_id=donor_id, upem_scale=s0, han_ink_height=None,
            k=1.0, scale=s0,
        )
    han_ink = donor.han_ink_height

    if han_ink is None:
        if options.mode == OPTICAL:
            raise BuildError(
                f"donor {donor_id} has no glyphs in the common Han block "
                f"U+{HAN_COMMON_FIRST:04X}-U+{HAN_COMMON_LAST:04X}, so its Han "
                "ink height cannot be measured and the optical school "
                "cannot apply (the grid school would leave it at the upem "
                "scale alone)"
            )
        # auto and grid agree here: no H_ink, no optical term to compare,
        # so the glyphs carry the upem scale alone.
        return DonorScale(
            donor_id=donor_id, upem_scale=s0, han_ink_height=None,
            k=None, scale=s0,
        )

    # H_ink measured in donor units; the guard and the targets are all
    # in base units, so bring the ink across first.
    han_ink_in_base = han_ink * s0
    guard = 0.95 * base.typo_span / han_ink_in_base
    grid_term = options.width_factor * base.advance / base.upem
    optical_term = options.optical_ratio * base.cap_height / han_ink_in_base
    if options.mode == OPTICAL:
        target = optical_term
    elif options.mode == AUTO:
        # The smaller school: the grid's scale unless it would push the
        # Han ink past the optical zone's anchor (ratio x cap height).
        target = min(grid_term, optical_term)
    else:
        target = grid_term
    k = min(target, guard)
    return DonorScale(
        donor_id=donor_id,
        upem_scale=s0,
        han_ink_height=han_ink,
        k=k,
        scale=s0 * k,
    )


def latin_advance(base: TTFont) -> int:
    """A: the base font's single-cell advance.

    The most frequent advance over the base's covered printable ASCII
    (0x21-0x7E); ties resolve to the smaller advance. A monospaced base
    has exactly one such advance (JetBrains Mono: 600 at 1000 upem). A
    base covering no ASCII at all falls back to half an em.

    Public because the verification report measures the same
    representative advance on the built font (issue #12).
    """
    cmap = base.getBestCmap()
    counts: dict[int, int] = {}
    for codepoint in range(0x21, 0x7F):
        name = cmap.get(codepoint)
        if name is not None:
            advance = base["hmtx"][name][0]
            counts[advance] = counts.get(advance, 0) + 1
    if not counts:
        return base["head"].unitsPerEm // 2
    return max(counts.items(), key=lambda item: (item[1], -item[0]))[0]


def _cap_height(base: TTFont) -> float:
    """The base's cap height: OS/2 sCapHeight when set, else the ink
    height of 'H', else the 0.7em fallback."""
    os2 = base.get("OS/2")
    if os2 is not None and getattr(os2, "sCapHeight", 0):
        return float(os2.sCapHeight)
    name = base.getBestCmap().get(0x48)
    if name is not None and "glyf" in base:
        glyph = base["glyf"][name]
        y_max = getattr(glyph, "yMax", None)
        y_min = getattr(glyph, "yMin", None)
        if y_max is not None and y_min is not None:
            return float(y_max - y_min)
    elif name is not None and ("CFF " in base or "CFF2" in base):
        glyphs = base.getGlyphSet()
        pen = BoundsPen(glyphs)
        glyphs[name].draw(pen)
        if pen.bounds is not None:
            return float(pen.bounds[3] - pen.bounds[1])
    return 0.7 * base["head"].unitsPerEm


def _typo_span(base: TTFont) -> float:
    """typoAsc + |typoDesc| — the line box the ink must fit inside.

    OS/2 typo metrics, falling back to hhea when a font has no OS/2.
    """
    os2 = base.get("OS/2")
    if os2 is not None and (os2.sTypoAscender or os2.sTypoDescender):
        return float(os2.sTypoAscender + abs(os2.sTypoDescender))
    hhea = base["hhea"]
    return float(hhea.ascent + abs(hhea.descent))


def _han_ink_height(donor: TTFont) -> float | None:
    """H_ink: the 90th-percentile ink height over the donor's coverage
    of the common Han block (donor units, None when there is no sample).
    """
    cmap = donor.getBestCmap()
    glyf = donor.get("glyf")
    glyph_set = donor.getGlyphSet() if glyf is None else None
    heights: list[int] = []
    for codepoint in face_coverage(donor).codepoints:
        if not HAN_COMMON_FIRST <= codepoint <= HAN_COMMON_LAST:
            continue
        name = cmap[codepoint]
        if glyf is not None:
            # The compact record already carries the bounding box, including
            # for composites. Expanding every outline here dominated previews.
            contours, _, y_min, _, y_max, _ = glyf_shape_key(glyf, name)
            if not contours:
                continue
            height = y_max - y_min
        else:
            assert glyph_set is not None
            pen = BoundsPen(glyph_set)
            glyph_set[name].draw(pen)
            if pen.bounds is None:
                continue
            height = otRound(pen.bounds[3] - pen.bounds[1])
        if height > 0:
            heights.append(height)
    if not heights:
        return None
    return _percentile(heights, INK_PERCENTILE)


def _percentile(values: list[int], percent: float) -> float:
    """Linear-interpolation percentile (the numpy 'linear' method)."""
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    rank = (len(ordered) - 1) * percent / 100.0
    low = math.floor(rank)
    high = math.ceil(rank)
    if low == high:
        return float(ordered[low])
    weight = rank - low
    return ordered[low] + (ordered[high] - ordered[low]) * weight
