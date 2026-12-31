"""First-run sync consumes the pinned upstream assets, without a hosted catalog."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from fontalloy_core.assets import sha256_of
from fontalloy_core.catalog import load_manifest
from fontalloy_core.catalog_sync import CatalogSync
from fontalloy_core.errors import BuildError, ReleaseError
from fontalloy_core.upstream import build_index, upstream_catalog
from test_cli_release import make_catalog
from test_cli_serve import running_service


def _fixture(root: Path):
    manifest = make_catalog(root)
    catalog = load_manifest(manifest)
    build_index(catalog, root / "origin")
    return upstream_catalog(catalog)


def _settled(sync, name: str, state: str):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        doc = sync.status_document()
        if any(f["family"] == name and f["state"] == state for f in doc["families"]):
            return
        time.sleep(0.02)
    pytest.fail(str(sync.status_document()))


def test_manifest_choice_downloads_only_the_selected_family(tmp_path, monkeypatch):
    release = _fixture(tmp_path)
    cache = tmp_path / "cache"
    sync = CatalogSync(None, cache, scope_mode="choose", upstream=release)
    sync.start()
    status = sync.status_document()
    assert status["scope"] is None and not status["families"]
    origin = tmp_path / "origin"
    assert status["archive_bytes"] == sum(p.stat().st_size for p in origin.iterdir())
    assert status["installed_bytes"] > status["archive_bytes"]
    assert not list(cache.rglob("*.ttf"))
    assert sync.set_scope("on-demand") is None
    _settled(sync, "FakeCode", "pending")
    assert not (cache / "catalog-release.json").exists()
    assert sync.request_family_fetch("LXGWTest") == 202
    _settled(sync, "LXGWTest", "done")
    assert not list(cache.glob("FakeCode*"))
    for path in origin.glob("*.ttf"):
        face = cache / "LXGWTest" / path.name
        assert face.read_bytes() == path.read_bytes()
        assert sync.verify_source(face) == ("LXGWTest", sha256_of(path))
    # Warm starts need neither the network nor a tree hash.
    origin.rename(tmp_path / "unreachable")
    monkeypatch.setattr(
        "fontalloy_core.catalog_sync.sha256_of",
        lambda _: pytest.fail("hashed at launch"),
    )
    again = CatalogSync(None, cache, scope_mode="choose", upstream=release)
    again.start()
    _settled(again, "LXGWTest", "done")
    assert again.status_document()["scope"] == "on-demand"


def test_partial_family_reuses_good_sources_and_repairs_on_use(tmp_path):
    release = _fixture(tmp_path)
    cache = tmp_path / "cache"
    light = tmp_path / "origin/LXGWTest-Light.ttf"
    regular = tmp_path / "origin/LXGWTest-Regular.ttf"
    original = regular.read_bytes()
    regular.write_bytes(b"wrong bytes")
    sync = CatalogSync(None, cache, upstream=release)
    sync.start()
    _settled(sync, "LXGWTest", "failed")
    failures = [f for f in sync.status_document()["families"] if f["state"] == "failed"]
    assert len(failures) == 1 and "sha256 mismatch" in failures[0]["error"]
    assert not list(cache.glob("LXGWTest*.complete"))
    assert not list(cache.rglob("*.part"))
    assert (cache / "FakeCode/FakeCodeNerdFont-Regular.ttf").is_file()
    light.unlink()
    regular.write_bytes(original)
    assert sync.request_family_fetch("LXGWTest") == 202
    _settled(sync, "LXGWTest", "done")
    face = cache / "LXGWTest" / regular.name
    assert face.read_bytes() == original
    regular.unlink()
    face.write_bytes(b"truncated")
    with pytest.raises(BuildError):
        sync.verify_source(face)
    _settled(sync, "LXGWTest", "done")
    assert face.read_bytes() == original


def test_index_is_bound_to_the_manifest_and_verified_sources(tmp_path):
    _fixture(tmp_path)
    path = tmp_path / "catalog.json"
    doc = json.loads(path.read_bytes())
    doc["families"][0]["sha256"] = "0" * 64
    path.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(ReleaseError, match="manifest"):
        upstream_catalog(load_manifest(path))
    with pytest.raises(ReleaseError, match="sha256"):
        build_index(load_manifest(path), tmp_path / "origin")


def test_bundled_index_points_to_author_assets():
    manifest = Path(__file__).resolve().parents[1] / "assets" / "fonts.manifest.json"
    catalog = load_manifest(manifest)
    index = upstream_catalog(catalog)
    references = [source for family in index.families for source in family.sources]
    assert len(references) == len(catalog.entries)
    assert {source.url for source in references} == {
        entry.upstream_url for entry in catalog.entries
    }
    assert all(
        source.url.startswith(
            ("https://github.com/", "https://raw.githubusercontent.com/")
        )
        and "/chhsiching/fontalloy/" not in source.url.lower()
        for source in references
    )
    assert {f.family for f in index.families} == {
        entry.family for entry in catalog.entries
    }
    assert index.archive_bytes == sum(source.size for source in references)
    assert index.installed_bytes > index.archive_bytes


@pytest.mark.parametrize("file", ["missing.txt", "../font.ttf", "not-a-font.part"])
def test_invalid_index_cannot_advertise_non_font_files(tmp_path, file):
    release = _fixture(tmp_path)
    index = tmp_path / "catalog-index.json"
    doc = json.loads(index.read_bytes())
    doc["files"][release.families[0].family] = {file: "a" * 64}
    index.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(ReleaseError, match="face pins"):
        upstream_catalog(load_manifest(tmp_path / "catalog.json"))


def test_upstream_cli_serves_scanned_faces_from_an_empty_cache(tmp_path, fontalloy_exe):
    _fixture(tmp_path)
    cache = tmp_path / "cache"
    args = [
        "--port",
        "0",
        "--manifest",
        str(tmp_path / "catalog.json"),
        "--catalog-dir",
        str(cache),
        "--upstream-catalog",
        "--catalog-scope",
        "choose",
    ]
    with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
        assert client.get("/catalog/status").json()["scope"] is None
        assert client.post("/catalog/scope", {"mode": "full"}).status in (200, 202)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            families = client.get("/catalog/families").json()["families"]
            if len(families) == 2 and all(f["scanned"] for f in families):
                break
            time.sleep(0.1)
        else:
            pytest.fail(str(client.get("/catalog/status").json()))
        for family in families:
            face = family["cuts"][0]["faces"][0]
            assert client.get(face["href"]).data == Path(face["path"]).read_bytes()
        assert len(list(cache.glob("*.complete"))) == 2
        assert not (cache / "catalog-release.json").exists()
