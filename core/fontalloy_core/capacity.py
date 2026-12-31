"""Recover space in a full OpenType face without losing any winning character."""

from __future__ import annotations

from collections.abc import Callable

from fontTools.ttLib import TTFont


def _share_components(font: TTFont) -> None:
    """Use one copy of identical, unencoded TrueType parts in composites.

    Keep separate glyphs wherever layout still references them. Subsetting
    will discard a duplicate only if its last reference has gone away.
    """
    if "glyf" not in font:
        return
    table = font["glyf"]
    parents = {
        name: glyph.getComponentNames(table)
        for name, glyph in table.glyphs.items() if glyph.isComposite()
    }
    private = {part for parts in parents.values() for part in parts}
    private.difference_update(font.getBestCmap().values())
    metrics = [font[tag] for tag in ("hmtx", "vmtx") if tag in font]
    canonical = {}
    aliases = {}
    for name in font.getGlyphOrder():
        if name not in private or name in parents:
            continue
        # Include instructions and both advances and bearings. An identical
        # outline alone is insufficient, particularly with USE_MY_METRICS.
        data = table.glyphs[name].compile(table, recalcBBoxes=False)
        key = (data, *(metric[name] for metric in metrics))
        first = canonical.setdefault(key, name)
        if name != first:
            aliases[name] = first
    for name, parts in parents.items():
        if any(part in aliases for part in parts):
            for part in table[name].components:
                part.glyphName = aliases.get(part.glyphName, part.glyphName)


def _optional_features(font: TTFont, winners: set[str]) -> tuple[set[str], set[str], int]:
    """Find opt-in alternates and a lower bound on the full layout size."""
    tags: set[str] = set()
    optional: set[str] = set()
    protected: set[str] = set()
    direct = winners.copy()
    for tag in ("GSUB", "GPOS"):
        if tag not in font:
            continue
        table = font[tag].table
        if not table.FeatureList:
            continue
        records = table.FeatureList.FeatureRecord
        tags.update(record.FeatureTag for record in records)
        if tag == "GPOS":
            protected.update(record.FeatureTag for record in records)
            continue
        if table.ScriptList:
            for record in table.ScriptList.ScriptRecord:
                script = record.Script
                for lang in [script.DefaultLangSys, *(r.LangSys for r in script.LangSysRecord)]:
                    if lang and lang.ReqFeatureIndex != 0xFFFF:
                        protected.add(records[lang.ReqFeatureIndex].FeatureTag)
        for record in records:
            feature = record.FeatureTag
            if feature in {"salt", "aalt", "NWID", "WWID"} or (
                feature[:2] in {"ss", "cv"} and feature[2:].isdigit()
            ):
                optional.add(feature)
            for index in record.Feature.LookupListIndex:
                for lookup in table.LookupList.Lookup[index].SubTable:
                    sub = getattr(lookup, "ExtSubTable", lookup)
                    # Private alternate selectors can expose thousands of
                    # extra forms. Keep private ligatures and contextual rules.
                    if feature.isupper() and hasattr(sub, "alternates"):
                        optional.add(feature)
                    for source, targets in getattr(sub, "alternates", {}).items():
                        if source in winners:
                            direct.update(targets)
                    for source, target in getattr(sub, "mapping", {}).items():
                        if source in winners and isinstance(target, str):
                            direct.add(target)
    return tags, optional - protected, len(direct)


def compact_base(
    font: TTFont, winners: set[str], available: int, check_cancelled: Callable[[], None]
) -> tuple[str, ...]:
    """Fit the base to the remaining budget. Return omitted feature tags.

    Only called on overflow. First retain all layout unless even its
    directly reachable substitutions exceed the budget. Never remove a
    mapped winner, default shaping, required features or positioning.
    """
    from fontTools.subset import Options, Subsetter

    check_cancelled()
    _share_components(font)
    tags, optional, minimum = _optional_features(font, winners)
    options = Options()
    optional.difference_update(options.layout_features)
    options.glyph_names = options.legacy_kern = options.notdef_outline = True
    options.name_IDs = options.name_languages = ["*"]
    options.name_legacy = True
    options.drop_tables += ["PfEd"]  # FontForge editor data is indexed by old glyph IDs.
    for omit in (False, True):
        if not omit and optional and minimum > available:
            continue
        check_cancelled()
        options.layout_features = sorted(tags - optional) if omit else ["*"]
        subset = Subsetter(options=options)
        subset.populate(glyphs=winners)
        subset.subset(font)
        check_cancelled()
        if len(font.getGlyphOrder()) <= available or not optional:
            return tuple(sorted(optional)) if omit else ()
    return ()
