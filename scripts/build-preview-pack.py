"""Build the offline picker preview pack from the fetched, pinned catalog."""

import argparse
from pathlib import Path

from fontalloy_core.catalog import load_manifest
from fontalloy_core.preview_pack import PACK_NAME, PreviewPack, build_preview_pack


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=Path("assets/fonts.manifest.json"))
    parser.add_argument("--fonts-dir", type=Path)
    parser.add_argument("--out", type=Path, default=Path("dist") / PACK_NAME)
    parser.add_argument("--tag", default="font-catalog-v1")
    args = parser.parse_args()
    catalog = load_manifest(args.manifest)
    fonts = args.fonts_dir or args.manifest.parent / "fonts"
    build_preview_pack(catalog, fonts, args.out, args.tag)
    pack = PreviewPack(args.manifest, args.out)
    for family in pack.families:
        pack.subset(family)
    print(f"{args.out}: {len(pack.families)} families, {args.out.stat().st_size} bytes")


if __name__ == "__main__":
    main()
