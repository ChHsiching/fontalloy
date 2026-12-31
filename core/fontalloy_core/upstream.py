"""Build and read the small local index for direct, verified upstream downloads.

Only the manifest supplies URLs and source hashes. The generated index lists
unpacked face pins and sizes, so the desktop can publish the catalog offline
and validate a download without parsing any fonts in the service.
"""

from __future__ import annotations

import hashlib
import json
import tempfile
from pathlib import Path

from fontalloy_core.assets import (
    extract_font_faces,
    sha256_of,
    validate_face_parses,
)
from fontalloy_core.atomic import atomic_target
from fontalloy_core.catalog import Catalog, font_suffixes, manifest_id
from fontalloy_core.catalog_release import (
    CatalogRelease,
    ReleaseFamily,
    ReleaseFile,
    UpstreamSource,
)
from fontalloy_core.errors import ReleaseError

INDEX_NAME = "catalog-index.json"
SCHEMA = "fontalloy/upstream-index@v1"


def build_index(catalog: Catalog, fetched: Path, output: Path | None = None) -> None:
    """Packaging only. Re-extract from verified sources, ignoring stale files."""
    sizes: dict[str, int] = {}
    pins: dict[str, dict[str, str]] = {}
    face_bytes = 0
    for entry in catalog.entries:
        source = fetched / entry.file
        if (
            not entry.sha256
            or not source.is_file()
            or sha256_of(source) != entry.sha256
        ):
            raise ReleaseError(f"{entry.file}: missing or incorrect source sha256")
        sizes[entry.file] = source.stat().st_size
        files = pins.setdefault(entry.family, {})
        with tempfile.TemporaryDirectory(prefix="fontalloy-index-") as tmp:
            if source.suffix.lower() in font_suffixes():
                faces = [source]
            else:
                if not extract_font_faces(source, Path(tmp)):
                    raise ReleaseError(f"{source.name}: no faces in archive")
                faces = sorted(Path(tmp).iterdir())
            for face in faces:
                digest = sha256_of(face)
                if face.name in files:
                    if files[face.name] != digest:
                        raise ReleaseError(
                            f"{entry.family}: conflicting files named {face.name}"
                        )
                    continue
                validate_face_parses(face)
                files[face.name] = digest
                face_bytes += face.stat().st_size

    index = {
        "schema": SCHEMA,
        "manifest": manifest_id(catalog.manifest_path),
        "sizes": sizes,
        "face_bytes": face_bytes,
        "files": pins,
    }
    target = output or catalog.manifest_path.with_name(INDEX_NAME)
    with atomic_target(target) as temp:
        temp.write_bytes(
            (
                json.dumps(index, ensure_ascii=False, sort_keys=True, indent=1) + "\n"
            ).encode()
        )


def _bare(name: str) -> bool:
    return (
        bool(name)
        and Path(name).name == name
        and "/" not in name
        and "\\" not in name
        and name != ".."
    )


def upstream_catalog(catalog: Catalog | None) -> CatalogRelease:
    """Bind trusted checkout or packaged metadata to one immutable family list."""
    if catalog is None:
        raise ReleaseError("upstream downloads require a manifest")
    path = catalog.manifest_path.with_name(INDEX_NAME)
    try:
        index = json.loads(path.read_bytes())
        if index["schema"] != SCHEMA or index["manifest"] != manifest_id(
            catalog.manifest_path
        ):
            raise ReleaseError(f"{INDEX_NAME} belongs to a different manifest")
        groups: dict[str, list[UpstreamSource]] = {}
        total = 0
        for entry in catalog.entries:
            size = index["sizes"][entry.file]
            if (
                not _bare(entry.family)
                or not _bare(entry.file)
                or not entry.sha256
                or type(size) is not int
                or size <= 0
            ):
                raise ReleaseError(f"invalid source pin for {entry.file}")
            groups.setdefault(entry.family, []).append(
                UpstreamSource(entry.file, entry.upstream_url, entry.sha256, size)
            )
            total += size
        families = []
        for name, sources in groups.items():
            pins = index["files"][name]
            files = tuple(ReleaseFile(file, digest) for file, digest in pins.items())
            if not files or any(
                not _bare(face.file)
                or Path(face.file).suffix.lower() not in font_suffixes()
                or len(face.sha256) != 64
                or bytes.fromhex(face.sha256).hex() != face.sha256
                for face in files
            ):
                raise ReleaseError(f"invalid face pins for {name}")
            # Pin markers per family so updating one source does not
            # invalidate an unrelated family's already verified files.
            identity = json.dumps(
                [sorted((s.file, s.sha256) for s in sources), pins], sort_keys=True
            ).encode()
            families.append(
                ReleaseFamily(
                    name,
                    f"{name}.sources",
                    hashlib.sha256(identity).hexdigest(),
                    files,
                    tuple(sources),
                )
            )
        face_bytes = index["face_bytes"]
        if type(face_bytes) is not int or face_bytes <= 0:
            raise ReleaseError("invalid face size estimate")
        return CatalogRelease(
            path, SCHEMA, (), tuple(families), total, total + face_bytes
        )
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise ReleaseError(f"cannot read {INDEX_NAME}: {exc}") from None
