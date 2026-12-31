"""Capacity pressure must never change a chosen character or its default layout."""

from __future__ import annotations

import json

import pytest
from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.ttLib import TTFont

from conftest import _box_glyph, _build_font_object, _composite_glyph, synth_cff_font, synth_font
from fontalloy_core import build, graft
from fontalloy_core.errors import BuildError


def _recipe(tmp_path, font):
    font.save(tmp_path / "base.ttf")
    synth_font(tmp_path / "han.ttf", family="Han", codepoints=(0x6C38,), advance=1000)
    recipe = tmp_path / "recipe.yaml"
    recipe.write_text("base: base.ttf\ndonors: [han.ttf]\n", encoding="utf-8")
    return recipe


def _add(font, name, glyph, advance=600):
    order = list(font.getGlyphOrder())
    font["glyf"][name] = glyph
    font["hmtx"][name] = (advance, 40)
    font.setGlyphOrder([*order, name])


def _with_layout():
    font = _build_font_object("Latin", (0x41, 0x42, 0x43))
    _add(font, "AB", _box_glyph(40, 0, 910, 510), 1200)
    _add(font, "A.alt", _box_glyph(40, 0, 405, 700))
    _add(font, "unused", _box_glyph(10, 0, 600, 300))
    addOpenTypeFeaturesFromString(font, """
        feature liga { sub uni0041 uni0042 by AB; } liga;
        feature ss01 { sub uni0041 by A.alt; } ss01;
        feature kern { pos uni0041 uni0042 -55; } kern;
    """)
    return font


def _features(font, tag):
    return {r.FeatureTag for r in font[tag].table.FeatureList.FeatureRecord}


@pytest.mark.parametrize("limit", [8, 7, 6])
def test_overflow_keeps_mapped_ink_and_default_layout(tmp_path, monkeypatch, limit):
    monkeypatch.setattr(graft, "MAX_GLYPHS", limit)
    recipe = _recipe(tmp_path, _with_layout())
    result = build(recipe, tmp_path / "out.ttf")
    [row] = json.loads(result.report_path.read_bytes())["weights"]
    with TTFont(result.font_path) as font:
        assert len(font.getGlyphOrder()) == limit
        assert ("unused" in font.getGlyphOrder()) == (limit == 8)
        assert set(font.getBestCmap()) == {0x41, 0x42, 0x43, 0x6C38}
        assert font["hmtx"][font.getBestCmap()[0x6C38]] == (1000, 40)
        assert font["hmtx"]["AB"] == (1200, 40)
        assert font["glyf"]["uni0041"].yMax == 400
        assert font["glyf"][".notdef"].yMax == 700
        assert _features(font, "GPOS") == {"kern"}
        assert _features(font, "GSUB") == ({"liga", "ss01"} if limit > 6 else {"liga"})
        assert ("A.alt" in font.getGlyphOrder()) == (limit > 6)
    if limit == 6:
        assert row["omitted_features"] == ["ss01"]
        assert "ss01" in result.report_html_path.read_text(encoding="utf-8")
    else:
        assert "omitted_features" not in row


@pytest.mark.parametrize("different", [None, "metrics", "outline", "instructions"])
def test_only_exact_private_component_duplicates_can_share(tmp_path, monkeypatch, different):
    monkeypatch.setattr(graft, "MAX_GLYPHS", 6)
    font = _build_font_object("Composite", (0x41, 0x42, 0x43))
    for i in (0, 1):
        part = f"piece{i}"
        box = _box_glyph(30, 0, 405, 501 if i and different == "outline" else 500)
        if i and different == "instructions":
            box.program.fromBytecode([0x00])
        _add(font, part, box, 601 if i and different == "metrics" else 600)
        font["glyf"][f"uni004{1 + i}"] = _composite_glyph(
            part, 20 + i, 80, font["glyf"].glyphs
        )
    recipe = _recipe(tmp_path, font)
    out = tmp_path / "out.ttf"
    if different:
        with pytest.raises(BuildError, match="OpenType limit"):
            build(recipe, out)
        assert not out.exists()
        return
    build(recipe, out)
    with TTFont(out) as result:
        assert len(result.getGlyphOrder()) == 6
        for cp in (0x41, 0x42):
            name = result.getBestCmap()[cp]
            assert result["glyf"][name].isComposite()
            before = font["glyf"][name].getCoordinates(font["glyf"])
            after = result["glyf"][name].getCoordinates(result["glyf"])
            assert before == after
        assert 0x6C38 in result.getBestCmap()


def test_script_required_substitution_cannot_be_discarded(tmp_path, monkeypatch):
    monkeypatch.setattr(graft, "MAX_GLYPHS", 6)
    font = _with_layout()
    table = font["GSUB"].table
    language = table.ScriptList.ScriptRecord[0].Script.DefaultLangSys
    records = table.FeatureList.FeatureRecord
    language.ReqFeatureIndex = next(
        i for i, record in enumerate(records) if record.FeatureTag == "ss01"
    )
    language.FeatureIndex.remove(language.ReqFeatureIndex)
    recipe = _recipe(tmp_path, font)
    with pytest.raises(BuildError, match="OpenType limit"):
        build(recipe, tmp_path / "out.ttf")


def test_cff_base_can_release_the_glyph_replaced_by_a_rule(tmp_path, monkeypatch):
    monkeypatch.setattr(graft, "MAX_GLYPHS", 4)
    synth_cff_font(tmp_path / "base.otf", family="Cubic")
    synth_font(tmp_path / "donor.ttf", family="Wider", codepoints=(0x4E2D, 0x6C38), advance=1000)
    recipe = tmp_path / "recipe.yaml"
    recipe.write_text(
        "base: base.otf\ndonors: [donor.ttf]\n"
        "rules:\n  - codepoint: 0x4E2D\n    fonts: [donor-0]\n",
        encoding="utf-8",
    )
    result = build(recipe, tmp_path / "out.ttf")
    with TTFont(result.font_path) as font:
        cmap = font.getBestCmap()
        assert len(font.getGlyphOrder()) == 4
        assert set(cmap) == {0x4E2D, 0x56FD, 0x6C38}
        assert font["hmtx"][cmap[0x4E2D]][0] == 1000
        assert font["hmtx"][cmap[0x56FD]][0] == 600
        assert font["glyf"][cmap[0x56FD]].yMax == 500


def test_too_many_required_glyphs_never_replace_a_valid_file(tmp_path, monkeypatch):
    recipe = _recipe(tmp_path, _with_layout())
    out = tmp_path / "out.ttf"
    result = build(recipe, out)
    before = {p: p.read_bytes() for p in (out, result.report_path, result.report_html_path)}
    for limit in (5, 4):  # Default ligature, then a directly mapped character.
        monkeypatch.setattr(graft, "MAX_GLYPHS", limit)
        with pytest.raises(BuildError, match="OpenType limit"):
            build(recipe, out)
        assert all(path.read_bytes() == prior for path, prior in before.items())
