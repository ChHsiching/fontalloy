"""Generate the manifest-bound upstream file list. No font bytes enter Git."""

import argparse
from pathlib import Path

from fontalloy_core.catalog import load_manifest
from fontalloy_core.upstream import build_index


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--manifest", type=Path, default=Path("assets/fonts.manifest.json")
    )
    parser.add_argument("--fonts-dir", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    catalog = load_manifest(args.manifest)
    build_index(catalog, args.fonts_dir or args.manifest.parent / "fonts", args.out)


if __name__ == "__main__":
    main()
