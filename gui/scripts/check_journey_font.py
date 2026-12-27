"""Check every face in the two real-font journeys, without using the merger."""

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


def check(target: Path, fonts: Path, medium_pair: bool) -> None:
    pattern = "Medium*" if medium_pair else "*"
    sources = {}
    for path in (fonts / "JetBrainsMono").glob(f"JetBrainsMonoNerdFont-{pattern}.ttf"):
        with TTFont(path, lazy=True) as font:
            sources[style(font)] = path
    assert len(sources) == (2 if medium_pair else 16), sources
    cjk = fonts / "MapleMono-NF-CN" / "MapleMono-NF-CN-Regular.ttf"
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
                for cp in (0x4E2D, 0x56FD, 0x6587, 0x6C49, 0x3001, 0x3042):
                    assert ink(font, cp) == ink(donor, cp), (postscript, hex(cp), "CJK")
    print(json.dumps(expected))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("target", type=Path)
    parser.add_argument("fonts", type=Path)
    parser.add_argument("--medium-pair", action="store_true")
    args = parser.parse_args()
    check(args.target, args.fonts, args.medium_pair)
