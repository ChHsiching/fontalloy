"""Stage the same verified font pair for the browser and packaged desktop suites."""

import argparse
import shutil
import tempfile
from fnmatch import fnmatchcase
from pathlib import Path
from zipfile import ZipFile

from fontalloy_core.assets import download_verified
from fontalloy_core.catalog import load_manifest

MANIFEST = Path(__file__).resolve().parents[2] / "assets" / "fonts.manifest.json"


def stage(dest: Path, archives: Path | None) -> None:
    entries = {e.file: e for e in load_manifest(MANIFEST).entries}
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for name, pattern, count in (
            ("JetBrainsMono.zip", "JetBrainsMonoNerdFont-*.ttf", 16),
            ("MapleMono-NF-CN.zip", "MapleMono-NF-CN-Regular.ttf", 1),
        ):
            entry = entries[name]
            if not entry.sha256:
                raise ValueError(f"missing checksum for {name}")
            origin = (archives.resolve() / name).as_uri() if archives else entry.upstream_url
            path = Path(tmp) / name
            download_verified(origin, path, entry.sha256, describe=name)
            with ZipFile(path) as archive:
                files = {Path(f).name: f for f in archive.namelist() if fnmatchcase(Path(f).name, pattern)}
                if len(files) != count:
                    raise ValueError(f"expected {count} faces matching {pattern}, got {len(files)}")
                for basename, member in files.items():
                    target = "MapleMonoCN-Regular.ttf" if basename == "MapleMono-NF-CN-Regular.ttf" else basename
                    with archive.open(member) as src, (dest / target).open("wb") as dst:
                        shutil.copyfileobj(src, dst)
                    print(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dest", type=Path)
    parser.add_argument("--archives", type=Path, help="Read the pinned ZIPs from disk for offline runs")
    args = parser.parse_args()
    stage(args.dest, args.archives)
