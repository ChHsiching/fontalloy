"""Check every face in real-font tests, without using the merger."""

import argparse
import json
from pathlib import Path

from fontTools.ttLib import TTCollection, TTFont


def style(font: TTFont) -> tuple[int, bool]:
    os2 = font["OS/2"]
    return os2.usWeightClass, bool(os2.fsSelection & 1)


def ink(font: TTFont, cp: int) -> tuple:
    name = font.getBestCmap()[cp]
    glyf = font["glyf"]
    coords, ends, flags = glyf[name].getCoordinates(glyf)
    assert coords, f"empty outline for U+{cp:04X}"
    return tuple(coords), tuple(ends), bytes(f & 1 for f in flags), font["hmtx"][name]


def check_regular(target: Path, fonts: Path) -> None:
    """Compare the actual desktop file to the two pinned Regular faces."""
    with (
        TTFont(fonts / "JetBrainsMonoNerdFont-Regular.ttf") as base,
        TTFont(fonts / "MapleMonoCN-Regular.ttf") as donor,
        TTFont(target) as saved,
    ):
        assert style(saved) == style(base) == style(donor) == (400, False)
        assert saved["name"].getDebugName(1) == "ChHsich"
        assert saved["head"].unitsPerEm == base["head"].unitsPerEm == donor["head"].unitsPerEm
        for name in ("ascent", "descent", "lineGap"):
            assert getattr(saved["hhea"], name) == getattr(base["hhea"], name)
        latin, han, merged = (font.getBestCmap() for font in (base, donor, saved))
        assert merged.keys() == latin.keys() | han.keys()
        for cp, name in merged.items():
            font = base if cp in latin else donor
            source = (latin if cp in latin else han)[cp]
            assert saved["hmtx"][name] == font["hmtx"][source], hex(cp)
            if font["glyf"][source].numberOfContours == 0:
                assert saved["glyf"][name].numberOfContours == 0, hex(cp)
            else:
                assert ink(saved, cp) == ink(font, cp), hex(cp)
        print(f"Matched {len(merged):,} mappings, outlines and advances in {target.name}")


def check(target: Path, fonts: Path, medium_pair: bool, subset: bool) -> None:
    pattern = "Medium*" if medium_pair else "*"
    sources = {}
    family_dir = fonts if subset else fonts / "JetBrainsMono"
    for path in family_dir.glob(f"JetBrainsMonoNerdFont-{pattern}.ttf"):
        with TTFont(path, lazy=True) as font:
            sources[style(font)] = path
    assert len(sources) == (2 if medium_pair else 16), sources
    if subset:
        cjk = fonts / "CjkSubset-Regular.ttf"
        ideographs = (0x4E00, 0x4E2D, 0x4EBA)
    else:
        cjk = fonts / "MapleMono-NF-CN" / "MapleMono-NF-CN-Regular.ttf"
        ideographs = (0x4E2D, 0x56FD, 0x6587, 0x6C49, 0x3001, 0x3042)
    expected = sorted(set(sources) | {(400, False)})
    seen = set()
    with TTCollection(target, lazy=True) as merged, TTFont(cjk, lazy=True) as donor:
        assert [style(f) for f in merged.fonts] == expected, "wrong weight or italic matrix"
        for font, (weight, italic) in zip(merged.fonts, expected):
            names = font["name"]
            family = names.getDebugName(16) or names.getDebugName(1)
            assert family == "ChHsich", family
            if (weight, italic) == (400, False):
                assert names.getDebugName(1) == family and names.getDebugName(2) == "Regular"
            if weight == 500:
                assert names.getDebugName(1) == "ChHsich Medium"
            postscript = names.getDebugName(6)
            assert postscript and postscript not in seen, postscript
            seen.add(postscript)
            assert bool(font["head"].macStyle & 2) == italic
            # The GUI fixture has only Medium and Medium Italic on the English
            # side. Its extra Regular output uses Medium for the Latin ink.
            base_key = (500, italic) if medium_pair else (weight, italic)
            with TTFont(sources[base_key], lazy=True) as base:
                assert font["head"].unitsPerEm == base["head"].unitsPerEm == donor["head"].unitsPerEm
                for name in ("ascent", "descent", "lineGap"):
                    assert getattr(font["hhea"], name) == getattr(base["hhea"], name)
                for cp in map(ord, "HjRg01"):
                    assert ink(font, cp) == ink(base, cp), (postscript, hex(cp), "Latin")
                for cp in ideographs:
                    assert ink(font, cp) == ink(donor, cp), (postscript, hex(cp), "CJK")
    print(json.dumps(expected))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("target", type=Path)
    parser.add_argument("fonts", type=Path)
    parser.add_argument("--medium-pair", action="store_true")
    parser.add_argument("--subset", action="store_true")
    parser.add_argument("--regular", action="store_true", help="Check the desktop TTF against both Regular files")
    args = parser.parse_args()
    if args.regular:
        if args.medium_pair or args.subset:
            parser.error("--regular requires the complete pair of Regular fonts")
        check_regular(args.target, args.fonts)
    else:
        check(args.target, args.fonts, args.medium_pair, args.subset)
