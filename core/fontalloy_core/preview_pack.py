"""Installer name subsets, tied to a particular catalog manifest (ADR-0010)."""

from __future__ import annotations

import hashlib
import json
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from fontalloy_core.assets import sha256_of
from fontalloy_core.atomic import atomic_target
from fontalloy_core.catalog import Catalog, CatalogEntry, manifest_id
from fontalloy_core.errors import ReleaseError
from fontalloy_core.preview import ensure_preview
from fontalloy_core.release import FIXED_ZIP_TIMESTAMP, _family_faces

PACK_NAME = "catalog-previews.zip"
SCHEMA = "fontalloy/catalog-previews@v1"


def _json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, ensure_ascii=False).encode("utf-8")


class PreviewPack:
    """The service reads just a small index and the requested name subset."""

    def __init__(self, manifest: Path, archive: Path | None = None):
        self.archive = archive or manifest.with_name(PACK_NAME)
        with zipfile.ZipFile(self.archive) as bundle:
            index = json.loads(bundle.read("index.json"))
        if index["schema"] != SCHEMA or index["manifest"] != manifest_id(manifest):
            raise ValueError("the catalog preview pack belongs to a different manifest")
        self.tag: str = index["tag"]
        self.families: dict[str, Any] = index["families"]

    def subset(self, family: str) -> tuple[bytes, str] | None:
        if family not in self.families:
            return None
        digest = self.families[family]["sha256"]
        with zipfile.ZipFile(self.archive) as bundle:
            data = bundle.read(f"{digest}.ttf")
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"corrupt preview subset for {family}")
        return data, digest

    @classmethod
    def beside(cls, catalog: Catalog | None) -> PreviewPack | None:
        if catalog is None:
            return None
        try:
            return cls(catalog.manifest_path)
        except (OSError, KeyError, TypeError, ValueError, zipfile.BadZipFile):
            return None


def build_preview_pack(catalog: Catalog, fonts_dir: Path, output: Path, tag: str) -> None:
    """Generate at release packaging time, never in the service or renderer."""
    from fontalloy_core.family_docs import scan_file_faces, stub_document, text_scan

    groups: dict[str, list[CatalogEntry]] = {}
    for entry in catalog.entries:
        groups.setdefault(entry.family, []).append(entry)
    families: dict[str, Any] = {}
    subsets: dict[str, Path] = {}
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for family, entries in sorted(groups.items()):
            paths = {p.name: p for p in _family_faces(family, entries, fonts_dir)}
            doc = stub_document(family, entries, "", None, sorted(paths))
            cuts = {}
            for cut in doc["cuts"]:
                if cut["representative"] is None:
                    raise ReleaseError(f"{family} has no file for edition {cut['variant']!r}")
                source = paths[cut["representative"]]
                face = text_scan(scan_file_faces(source))
                cut["representative_index"] = face.info.face_index
                cuts[cut["variant"]] = {
                    "name": face.info.family, "cjk": face.cjk, "latin": face.latin,
                }
            representative = paths[doc["cuts"][0]["representative"]]
            names = sorted({cut["name"] for cut in cuts.values() if cut["name"]})
            if not names:
                raise ReleaseError(f"{family} has no display names for the preview pack")
            try:
                subset, _ = ensure_preview(
                    representative, sha256_of(representative), names, Path(tmp),
                    face_index=doc["cuts"][0]["representative_index"],
                )
            except Exception as exc:
                raise ReleaseError(f"cannot generate a name preview for {family}: {exc}") from exc
            digest = sha256_of(subset)
            subsets[f"{digest}.ttf"] = subset
            families[family] = {"sha256": digest, "cuts": cuts}

        index = {
            "schema": SCHEMA, "tag": tag, "manifest": manifest_id(catalog.manifest_path),
            "families": families,
        }
        with atomic_target(output) as stage, zipfile.ZipFile(stage, "w") as bundle:
            for name, data in [("index.json", _json(index))] + [
                (name, path.read_bytes()) for name, path in sorted(subsets.items())
            ]:
                info = zipfile.ZipInfo(name, date_time=FIXED_ZIP_TIMESTAMP)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.create_system = 3
                info.external_attr = 0o644 << 16
                bundle.writestr(info, data)
