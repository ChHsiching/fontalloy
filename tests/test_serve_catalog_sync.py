"""Seam 2 tests: the serve-side catalog sync lifecycle (issue #26).

The serve owns the catalog (spec #25): at startup — and on
``POST /catalog/sync`` — it loads the catalog release document, fills
the configured cache directory with every family (streaming sha256-
verified downloads through the ordered origin list, zip AND 7z
extraction with per-face parse validation), writes complete markers
only after full validation, and heals corrupt or partial families on
later runs. Launch passes trust those markers by STAT alone (release
tag plus the sizes the marker recorded); hashing happens on download,
on the explicit sync's repair pass, and wherever a launch check finds
a marker or size anomaly. ``TestFastPath`` pins that split with a
counting seam around the sync's hash calls — the suite's one
in-process exception, because a subprocess serve cannot expose them.
Everything else is asserted the way the frontends see it: the real
``fontalloy`` executable as a subprocess, real HTTP, and the on-disk
outcomes — never the sync service's internals.

The origins are local directories addressed via ``file://`` URLs (the
offline-suite convention of the assets suites); the faces inside the
family archives are real synthetic fonts, because extraction
parse-validates every face.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import threading
import time
import zipfile
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import py7zr
import pytest

from conftest import fontalloy_exe, synth_font  # noqa: F401
from fontalloy_core.assets import sha256_of as _real_sha256_of
from fontalloy_core.catalog_sync import CatalogSync
from test_cli_serve import running_service

RELEASE_SCHEMA = "fontalloy/catalog-release@v1"
TAG = "font-catalog-v1"

#: Stretch the sync's per-family yield so a run observably spans
#: seconds — the responsiveness test needs /health and /catalog/status
#: to answer INSIDE a run, deterministically (the system-fonts suite's
#: delay-seam trick).
SYNC_DELAY_ENV = "FONTALLOY_CATALOG_SYNC_DELAY"


def _sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


@dataclass
class FamilySpec:
    """One family of the fixture release: its archive name and faces."""

    family: str
    archive: str  # bare filename, ".zip" or ".7z"
    faces: dict[str, bytes] = field(default_factory=dict)


@dataclass
class CatalogSite:
    """A local catalog-release origin addressed via file:// URLs."""

    origin_dir: Path
    families: list[FamilySpec]
    origins: list[dict[str, str]] = field(default_factory=list)

    @property
    def release_origin(self) -> str:
        """The base URL serving the release DOCUMENT (the primary —
        family archives fall back through the whole ordered list)."""
        for origin in self.origins:
            if origin["id"] == "primary":
                return origin["base_url"]
        raise AssertionError("the site's document was written without a primary origin")

    def spec(self, family: str) -> FamilySpec:
        for spec in self.families:
            if spec.family == family:
                return spec
        raise KeyError(family)

    def withhold(self) -> None:
        """Remove every family archive (the doc stays): all origins fail."""
        for spec in self.families:
            (self.origin_dir / spec.archive).unlink()


def build_site(
    root: Path,
    *,
    families: list[tuple[str, str]],
    extra_origins: list[Path] = (),
) -> CatalogSite:
    """Build a catalog-release origin with real font faces in archives.

    ``families`` pairs (family name, archive suffix) — ".zip" and ".7z"
    both exercised. ``extra_origins`` prepend EMPTY directories before
    the serving origin (dead-first and stale-first fallback orders are
    built by the caller writing bytes into them).
    """
    origin_dir = root / "origin"
    origin_dir.mkdir(parents=True)
    staging = root / "staging"
    staging.mkdir()

    specs: list[FamilySpec] = []
    for family, suffix in families:
        spec = FamilySpec(family=family, archive=f"{family}{suffix}")
        for weight, style in ((400, "Regular"), (700, "Bold")):
            face_path = staging / f"{family}-{style}.ttf"
            synth_font(
                face_path,
                family=family,
                # Bold covers one codepoint further out, so a restored
                # face is distinguishable from a stale one by bytes.
                codepoints=(0x41 + (weight == 700), 0x4E2D),
                weight=weight,
            )
            spec.faces[face_path.name] = face_path.read_bytes()
        # A non-font member: extraction must skip it (the assets rule).
        (staging / "readme.md").write_text(
            "not a font; extraction must skip this", encoding="utf-8"
        )
        archive_path = origin_dir / spec.archive
        if suffix == ".7z":
            with py7zr.SevenZipFile(archive_path, "w") as sz:
                sz.writeall(staging, family)
        else:
            with zipfile.ZipFile(archive_path, "w") as zf:
                for name, payload in spec.faces.items():
                    zf.writestr(f"{family}/{name}", payload)
                zf.writestr(
                    f"{family}/readme.md",
                    (staging / "readme.md").read_text(encoding="utf-8"),
                )
        specs.append(spec)
        # staging is reused per family; drop the per-family members.
        for member in staging.iterdir():
            member.unlink()

    origins: list[dict[str, str]] = [
        {"id": f"extra-{index}", "base_url": directory.as_uri()}
        for index, directory in enumerate(extra_origins)
    ]
    origins.append({"id": "primary", "base_url": origin_dir.as_uri()})

    document = {
        "schema": RELEASE_SCHEMA,
        "tag": TAG,
        "origins": origins,
        "families": [
            {
                "family": spec.family,
                "zip": spec.archive,
                "sha256": _sha256_bytes((origin_dir / spec.archive).read_bytes()),
                "files": [
                    {"file": name, "sha256": _sha256_bytes(payload)}
                    for name, payload in sorted(spec.faces.items())
                ],
            }
            for spec in specs
        ],
    }
    (origin_dir / "catalog-release.json").write_text(
        json.dumps(document, indent=1) + "\n", encoding="utf-8"
    )
    return CatalogSite(origin_dir=origin_dir, families=specs, origins=origins)


def sync_args(release_origin: str, catalog_dir: Path, work_dir: Path) -> list[str]:
    """Serve arguments activating the catalog sync for one origin."""
    return [
        "--port",
        "0",
        "--catalog-release-origin",
        release_origin,
        "--catalog-dir",
        str(catalog_dir),
        "--work-dir",
        str(work_dir),
    ]


def wait_for_terminal(client, timeout: float = 60.0) -> dict[str, Any]:
    """Poll /catalog/status until the state machine settles."""
    deadline = time.monotonic() + timeout
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        last = client.get("/catalog/status").json()
        if last["state"] in ("ready", "unavailable"):
            return last
        time.sleep(0.02)
    raise TimeoutError(f"catalog sync never settled: {last}")


def wait_for_family(client, family: str, timeout: float = 30.0) -> dict[str, Any]:
    """On-demand fetches and repairs can run while the catalog is ready."""
    deadline = time.monotonic() + timeout
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        last = client.get("/catalog/status").json()
        entry = next(
            (f for f in last["families"] if f["family"] == family), None
        )
        if entry and entry["state"] in ("done", "failed"):
            assert entry["state"] == "done", entry
            return last
        time.sleep(0.02)
    raise AssertionError(f"{family} never fetched: {last}")


@pytest.fixture
def work_dir(tmp_path: Path) -> Path:
    work = tmp_path / "work"
    work.mkdir()
    return work


@pytest.fixture
def catalog_dir(tmp_path: Path) -> Path:
    return tmp_path / "catalog"


@pytest.fixture
def site(tmp_path: Path) -> CatalogSite:
    """Three families: two zip, one 7z — both archive formats synced."""
    return build_site(
        tmp_path,
        families=[("FakeCode", ".zip"), ("FakeBright", ".7z"), ("FakeMono", ".zip")],
    )


@pytest.fixture
def plain_service(fontalloy_exe, work_dir, tmp_path) -> Iterator[Any]:
    """A serve with no catalog sync configured (local-fonts-only)."""
    with running_service(
        fontalloy_exe, ["--port", "0", "--work-dir", str(work_dir)], cwd=tmp_path
    ) as (client, _):
        yield client


class TestStatusContract:
    """GET /catalog/status — the state machine any frontend polls."""

    def test_unconfigured_serve_reports_a_quiescent_catalog(self, plain_service):
        response = plain_service.get("/catalog/status")
        assert response.status == 200
        doc = response.json()
        assert doc == {
            "state": "ready",
            "configured": False,
            "error": None,
            "tag": None,
            "catalog_dir": None,
            "families": [],
        }

    def test_a_half_configured_sync_is_unavailable_with_a_clear_error(
        self, fontalloy_exe, work_dir, tmp_path
    ):
        """The origin and the cache directory activate the sync together;
        naming only one is a configuration error the picker can show."""
        site = build_site(tmp_path / "site", families=[("FakeCode", ".zip")])
        with running_service(
            fontalloy_exe,
            [
                "--port",
                "0",
                "--catalog-release-origin",
                site.release_origin,
                "--work-dir",
                str(work_dir),
            ],
            cwd=tmp_path,
        ) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "unavailable"
            assert "--catalog-dir" in doc["error"]
            assert doc["families"] == []
            # The pipeline keys describe the sync pipeline itself: a
            # serve without one reports none of them (the document
            # shape of a half-configured serve is unchanged).
            assert "document" not in doc
            assert "warm" not in doc
            assert "materializer" not in doc

    def test_catalog_status_rejects_non_get(self, plain_service):
        response = plain_service.request("PUT", "/catalog/status")
        assert response.status == 405
        assert "GET" in response.headers.get("Allow", "")

    def test_catalog_sync_rejects_non_post(self, plain_service):
        response = plain_service.get("/catalog/sync")
        assert response.status == 405
        assert "POST" in response.headers.get("Allow", "")

    def test_pipeline_keys_report_phase_and_warmth(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        """The pipeline keys (``document``, ``warm``) ride the status
        document only while the sync is configured. A COLD run — empty
        cache — is classified not-warm; once the document is parsed the
        families list is authoritative (``loaded``). A WARM relaunch
        over the same cache — the same stat-only completeness check the
        walk performs — reports ``warm: true``, offline fallback
        included: the classification reads the cache, not the network.
        """
        args = sync_args(site.release_origin, catalog_dir, work_dir)
        os.environ[SYNC_DELAY_ENV] = "0.3"  # an observably in-flight run
        try:
            with running_service(
                fontalloy_exe, args, cwd=tmp_path
            ) as (client, _):
                saw_bootstrapping = False
                saw_preset = False
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline:
                    doc = client.get("/catalog/status").json()
                    if doc["state"] == "bootstrapping":
                        saw_bootstrapping = True
                        if doc["families"]:
                            # The document parsed and preset the whole
                            # family list (a cold run has no cache to
                            # preset from, so a non-empty list means
                            # the fresh document landed).
                            assert doc["document"] == "loaded"
                            assert doc["warm"] is False
                            saw_preset = True
                            break
                assert saw_bootstrapping, "the sync settled before any poll saw it run"
                assert saw_preset, "no in-flight sample carried the family list"
                doc = wait_for_terminal(client)
                assert doc["state"] == "ready", doc.get("error")
                assert doc["document"] == "loaded"
                assert doc["warm"] is False
        finally:
            os.environ.pop(SYNC_DELAY_ENV, None)

        # The warm relaunch: same cache dir, complete families — the
        # stat walk passes for every one of them, so the run is warm.
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            assert doc["document"] == "loaded"
            assert doc["warm"] is True

        # Offline (origin gone) the cached document carries the run —
        # and the warmth classification reads that same cache: a fully
        # synced catalog is warm with no network at all.
        shutil.rmtree(site.origin_dir)
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            assert doc["document"] == "loaded"
            assert doc["warm"] is True


class TestStartupSync:
    def test_independent_serves_share_a_cold_family(self, tmp_path, catalog_dir, monkeypatch):
        """Two windows may start before either window has an archive."""
        from fontalloy_core import catalog_sync

        site = build_site(tmp_path, families=[("FakeCode", ".zip")])
        syncs = [CatalogSync(site.release_origin, catalog_dir) for _ in range(2)]
        fetched = []
        first_started = threading.Event()
        release_first = threading.Event()
        fetch = catalog_sync.fetch_from_origins

        def paused_fetch(*args, **kwargs):
            fetched.append(args[1])
            first_started.set()
            assert release_first.wait(10)
            return fetch(*args, **kwargs)

        monkeypatch.setattr(catalog_sync, "fetch_from_origins", paused_fetch)
        syncs[0].start()
        assert first_started.wait(10)
        syncs[1].start()
        try:
            deadline = time.monotonic() + 5
            while not syncs[1].status_document()["families"] and time.monotonic() < deadline:
                time.sleep(0.01)
            assert syncs[1].status_document()["families"]
        finally:
            release_first.set()
        for service in syncs:
            service._thread.join(10)
            assert service.status_document()["state"] == "ready", service.status_document()
        assert fetched == [site.spec("FakeCode").archive]
        assert not list(catalog_dir.glob("*.part"))
        assert not list(catalog_dir.glob(".unpack-*"))

    def test_startup_sync_downloads_extracts_and_marks_complete(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        with running_service(
            fontalloy_exe,
            sync_args(site.release_origin, catalog_dir, work_dir),
            cwd=tmp_path,
        ) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            assert doc["configured"] is True
            assert doc["error"] is None
            assert doc["tag"] == TAG
            progress = {entry["family"]: entry for entry in doc["families"]}
            assert set(progress) == {"FakeCode", "FakeBright", "FakeMono"}
            for entry in progress.values():
                assert entry["state"] == "done"
                assert entry["error"] is None

        # On-disk outcomes: verified archives, extracted faces, markers.
        for spec in site.families:
            archive = catalog_dir / spec.archive
            assert archive.is_file(), archive
            assert _sha256_bytes(archive.read_bytes()) == _sha256_bytes(
                (site.origin_dir / spec.archive).read_bytes()
            )
            extracted = catalog_dir / spec.family
            for name, payload in spec.faces.items():
                assert (extracted / name).read_bytes() == payload
            assert not (extracted / "readme.md").exists()
            # The marker pins the release tag and the verified byte
            # sizes — everything the stat-only launch check needs.
            marker = catalog_dir / (spec.archive + ".complete")
            claim = json.loads(marker.read_text(encoding="utf-8"))
            assert claim["tag"] == TAG
            assert claim["archive"] == (site.origin_dir / spec.archive).stat().st_size
            assert claim["faces"] == {
                name: len(payload) for name, payload in spec.faces.items()
            }
        assert list(catalog_dir.glob("*.part")) == []

    def test_health_and_status_answer_while_the_sync_runs(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        """The sync runs on its own thread; request handlers never wait
        on it (the round-25 starvation lesson). With the per-family
        yield stretched, the run spans seconds — /health and
        /catalog/status must answer well inside it, and the state
        machine must be observably ``bootstrapping`` mid-run.
        """
        os.environ[SYNC_DELAY_ENV] = "0.3"  # 3 families -> a >=0.9s run
        try:
            with running_service(
                fontalloy_exe,
                sync_args(site.release_origin, catalog_dir, work_dir),
                cwd=tmp_path,
            ) as (client, _):
                saw_bootstrapping = False
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline:
                    started = time.monotonic()
                    doc = client.get("/catalog/status").json()
                    elapsed = time.monotonic() - started
                    assert elapsed < 1.0, (
                        f"/catalog/status took {elapsed:.2f}s mid-sync"
                    )
                    if doc["state"] == "bootstrapping":
                        saw_bootstrapping = True
                        started = time.monotonic()
                        health = client.get("/health").json()
                        elapsed = time.monotonic() - started
                        assert health["service"] == "fontalloy"
                        assert elapsed < 1.0, f"/health took {elapsed:.2f}s mid-sync"
                    if doc["state"] in ("ready", "unavailable"):
                        break
                assert saw_bootstrapping, "the sync settled before any poll saw it run"
                doc = wait_for_terminal(client)
                assert doc["state"] == "ready", doc.get("error")
        finally:
            os.environ.pop(SYNC_DELAY_ENV, None)

    def test_post_sync_rechecks_and_repairs_corrupt_families(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        with running_service(
            fontalloy_exe,
            sync_args(site.release_origin, catalog_dir, work_dir),
            cwd=tmp_path,
        ) as (client, _):
            wait_for_terminal(client)

            # A corrupted face with the serve still running: the on-demand
            # sync must re-extract it from the verified archive.
            face = catalog_dir / "FakeCode" / "FakeCode-Regular.ttf"
            face.write_bytes(b"corrupted mid-run")
            response = client.post("/catalog/sync", {})
            assert response.status == 202
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            assert face.read_bytes() == site.spec("FakeCode").faces[
                "FakeCode-Regular.ttf"
            ]


class TestHealing:
    """Interrupted and corrupt states heal on a later run or at use."""

    @pytest.mark.parametrize("action", ["serve", "preview", "build"])
    def test_a_changed_face_is_blocked_and_repaired_at_use(
        self, action, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        with running_service(
            fontalloy_exe, sync_args(site.release_origin, catalog_dir, work_dir), cwd=tmp_path
        ) as (client, _):
            assert wait_for_terminal(client)["state"] == "ready"
            face = catalog_dir / "FakeCode" / "FakeCode-Regular.ttf"
            original = face.read_bytes()
            if action == "serve":
                face.write_bytes(b"!" * len(original))
                future = time.time() + 5
                os.utime(face, (future, future))
            else:
                face.write_bytes(b"broken")
            picks = {"base": str(face), "donors": []}
            if action == "serve":
                response = client.get("/catalog/faces/FakeCode/FakeCode-Regular.ttf")
                assert response.status == 409
            elif action == "preview":
                response = client.post("/precedence-resolve", {"picks": picks, "rules": []})
                assert response.status in (400, 409)
            else:
                response = client.post("/builds", picks)
                assert response.status in (400, 409)
            assert "repair" in response.json()["error"]
            # ADR-0011 publishes the family marker after replacing the faces.
            # The file can already look correct while reads still return 409.
            wait_for_family(client, "FakeCode", timeout=10)
            assert face.read_bytes() == original
            response = client.get("/catalog/faces/FakeCode/FakeCode-Regular.ttf")
            assert response.status == 200
            assert response.data == original

    def test_a_killed_download_leaves_no_false_complete_and_heals(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        args = sync_args(site.release_origin, catalog_dir, work_dir)
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            wait_for_terminal(client)

        # Simulate the kill mid-download: the archive, its extraction,
        # and its marker are gone (none were written), and a garbage
        # .part temp is all the run left behind.
        (catalog_dir / "FakeCode.zip").unlink()
        shutil.rmtree(catalog_dir / "FakeCode")
        (catalog_dir / "FakeCode.zip.complete").unlink()
        (catalog_dir / "FakeCode.zip.part").write_bytes(b"partial garbage")
        # The invariant the kill must leave: nothing falsely complete.
        assert not (catalog_dir / "FakeCode.zip.complete").exists()

        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            # The stray temp is cleaned, and the family is whole again —
            # the partial bytes never became the archive.
            assert not (catalog_dir / "FakeCode.zip.part").exists()
            assert _sha256_bytes((catalog_dir / "FakeCode.zip").read_bytes()) == (
                _sha256_bytes((site.origin_dir / "FakeCode.zip").read_bytes())
            )
            for name, payload in site.spec("FakeCode").faces.items():
                assert (catalog_dir / "FakeCode" / name).read_bytes() == payload

    def test_a_corrupt_extracted_face_is_rebuilt_on_restart(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        args = sync_args(site.release_origin, catalog_dir, work_dir)
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            wait_for_terminal(client)

        face = catalog_dir / "FakeBright" / "FakeBright-Regular.ttf"
        face.write_bytes(b"truncated face bytes")

        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            assert face.read_bytes() == site.spec("FakeBright").faces[
                "FakeBright-Regular.ttf"
            ]

    def test_a_corrupt_archive_is_refetched_on_restart(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        """A corrupted archive with its marker still present: the garbage
        bytes cannot match the size the marker recorded, the stat check
        flags the anomaly at launch, and the family is re-fetched from
        the origins (same-size bit-rot is the explicit sync's job, not
        the launch's — the ticket #26 follow-up ruling).
        """
        args = sync_args(site.release_origin, catalog_dir, work_dir)
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            wait_for_terminal(client)

        (catalog_dir / "FakeMono.zip").write_bytes(b"garbage zip bytes")

        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            assert _sha256_bytes((catalog_dir / "FakeMono.zip").read_bytes()) == (
                _sha256_bytes((site.origin_dir / "FakeMono.zip").read_bytes())
            )
            for name, payload in site.spec("FakeMono").faces.items():
                assert (catalog_dir / "FakeMono" / name).read_bytes() == payload


class TestOrigins:
    def test_dead_then_stale_origins_fall_through_in_order(
        self, fontalloy_exe, catalog_dir, work_dir, tmp_path
    ):
        dead = tmp_path / "dead"
        dead.mkdir()
        stale = tmp_path / "stale"
        stale.mkdir()
        site = build_site(
            tmp_path / "site",
            families=[("FakeCode", ".zip")],
            extra_origins=[dead, stale],
        )
        # The stale origin serves WRONG bytes (a mirror lagging behind).
        (stale / "FakeCode.zip").write_bytes(b"stale mirror bytes")

        with running_service(
            fontalloy_exe,
            sync_args(site.release_origin, catalog_dir, work_dir),
            cwd=tmp_path,
        ) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
        # The landed archive is the primary's, not the stale mirror's.
        assert _sha256_bytes((catalog_dir / "FakeCode.zip").read_bytes()) == (
            _sha256_bytes((site.origin_dir / "FakeCode.zip").read_bytes())
        )

    def test_unavailable_names_the_failure_then_a_restart_retries(
        self, fontalloy_exe, catalog_dir, work_dir, tmp_path
    ):
        """Every origin fails (the doc is served, the archives are
        withheld): the state machine lands ``unavailable`` with an
        error string naming the family — and a restart after the origin
        heals retries the family to ``ready`` (the ADR-0005 promise).
        """
        site = build_site(tmp_path / "site", families=[("FakeCode", ".zip")])
        backup = tmp_path / "backup"
        backup.mkdir()
        shutil.copy(site.origin_dir / "FakeCode.zip", backup / "FakeCode.zip")
        site.withhold()

        args = sync_args(site.release_origin, catalog_dir, work_dir)
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "unavailable"
            assert "FakeCode" in doc["error"]
            assert "every origin failed" in doc["error"]
            progress = {entry["family"]: entry for entry in doc["families"]}
            assert progress["FakeCode"]["state"] == "failed"
            assert progress["FakeCode"]["error"]

        # The origin heals (the release publishes the archive); the next
        # launch retries the missing family to whole.
        shutil.copy(backup / "FakeCode.zip", site.origin_dir / "FakeCode.zip")
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready", doc.get("error")
            for name, payload in site.spec("FakeCode").faces.items():
                assert (catalog_dir / "FakeCode" / name).read_bytes() == payload

    def test_offline_launch_uses_the_cached_document(
        self, fontalloy_exe, site, catalog_dir, work_dir, tmp_path
    ):
        """A synced catalog keeps working offline: with the origin gone
        entirely, the cached release document plus the complete families
        land ``ready`` with no error.
        """
        args = sync_args(site.release_origin, catalog_dir, work_dir)
        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            wait_for_terminal(client)

        shutil.rmtree(site.origin_dir)

        with running_service(fontalloy_exe, args, cwd=tmp_path) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "ready"
            assert doc["error"] is None

    def test_a_missing_release_document_with_no_cache_is_unavailable(
        self, fontalloy_exe, catalog_dir, work_dir, tmp_path
    ):
        nowhere = (tmp_path / "nowhere").as_uri()
        with running_service(
            fontalloy_exe, sync_args(nowhere, catalog_dir, work_dir), cwd=tmp_path
        ) as (client, _):
            doc = wait_for_terminal(client)
            assert doc["state"] == "unavailable"
            assert "catalog-release" in doc["error"]
            assert doc["families"] == []


class TestFastPath:
    """The launch/repair hashing split (the ticket #26 follow-up).

    The suite's only in-process tests: the zero-hash assertions need a
    counting seam around the sync's ``sha256_of`` calls, which a
    subprocess serve cannot expose. The site fixtures, the cache
    directories, and the sync lifecycle driven through
    ``request_sync`` are the real ones.
    """

    @pytest.fixture
    def hash_counter(self, monkeypatch) -> list[str]:
        """Every path the sync hashes, via a counting wrapper that
        still delegates to the real sha256."""
        calls: list[str] = []

        def counting(path: Path) -> str:
            calls.append(str(path))
            return _real_sha256_of(path)

        monkeypatch.setattr("fontalloy_core.catalog_sync.sha256_of", counting)
        return calls

    @staticmethod
    def _launch(
        site: CatalogSite, catalog_dir: Path, *, verify_hashes: bool
    ) -> dict[str, Any]:
        """One sync pass, driven exactly as the serve drives it and
        run to its terminal state."""
        sync = CatalogSync(site.release_origin, catalog_dir)
        sync.request_sync(verify_hashes=verify_hashes)
        thread = sync._thread
        assert thread is not None
        thread.join(timeout=60)
        doc = sync.status_document()
        assert doc["state"] in ("ready", "unavailable"), doc
        return doc

    def test_warm_listing_precedes_the_first_face_stat(self, site, catalog_dir, monkeypatch):
        assert self._launch(site, catalog_dir, verify_hashes=False)["state"] == "ready"
        service = CatalogSync(site.release_origin, catalog_dir)
        snapshots = []
        check = service._family_complete

        def observe(*args, **kwargs):
            snapshots.append(service.status_document())
            return check(*args, **kwargs)

        monkeypatch.setattr(service, "_family_complete", observe)
        service.start()
        service._thread.join(30)
        assert snapshots and snapshots[0]["warm"]
        assert all(item["state"] == "done" for item in snapshots[0]["families"])

    @pytest.mark.parametrize("scope", ["full", "on-demand"])
    def test_origin_change_repairs_missing_bytes_on_first_launch(
        self, scope, site, catalog_dir, monkeypatch
    ):
        """A warm listing is immediate. Only missing bytes need the refreshed origin."""
        assert self._launch(site, catalog_dir, verify_hashes=False)["state"] == "ready"
        missing = site.spec("FakeCode")
        (catalog_dir / missing.archive).unlink()
        (catalog_dir / (missing.archive + ".complete")).unlink()
        cached = catalog_dir / "catalog-release.json"
        doc = json.loads(cached.read_text(encoding="utf-8"))
        doc["origins"][0]["base_url"] = (site.origin_dir / "retired").as_uri()
        cached.write_text(json.dumps(doc), encoding="utf-8")

        service = CatalogSync(site.release_origin, catalog_dir, scope_mode=scope)
        started = threading.Event()
        resume = threading.Event()
        fetch = service._download_document

        def delayed(url, temp):
            started.set()
            assert resume.wait(10)
            fetch(url, temp)

        monkeypatch.setattr(service, "_download_document", delayed)
        service.start()
        try:
            assert started.wait(10)
            status = service.status_document()
            assert status["document"] == "loaded"
            states = {r["family"]: r["state"] for r in status["families"]}
            assert states["FakeMono"] == "done"
            intact = next((catalog_dir / "FakeMono").glob("*.ttf"))
            assert service.verify_source(intact)[0] == "FakeMono"
            if scope == "on-demand":
                assert service.request_family_fetch(missing.family) == 202
        finally:
            resume.set()
        service._thread.join(30)
        queue = service._queue_thread
        if queue is not None:
            queue.join(30)
        status = service.status_document()
        assert status["state"] == "ready", status
        assert all(item["state"] == "done" for item in status["families"]), status
        expected = (site.origin_dir / missing.archive).read_bytes()
        assert (catalog_dir / missing.archive).read_bytes() == expected

    def test_a_same_content_relaunch_hashes_nothing(
        self, tmp_path, catalog_dir, hash_counter
    ):
        """The warm launch is stat-only: with the catalog intact, a
        relaunch must not read one byte for hashing — the ~10 GB
        full-disk-read storm the follow-up exists to kill."""
        site = build_site(tmp_path, families=[("FakeCode", ".zip")])
        first = self._launch(site, catalog_dir, verify_hashes=False)
        assert first["state"] == "ready", first["error"]
        assert hash_counter  # the cold pass verifies bytes by hash

        hash_counter.clear()
        relaunch = self._launch(site, catalog_dir, verify_hashes=False)
        assert relaunch["state"] == "ready", relaunch["error"]
        assert hash_counter == []

    def test_a_size_mutated_face_reverifies_on_the_next_start(
        self, tmp_path, catalog_dir, hash_counter
    ):
        site = build_site(tmp_path, families=[("FakeCode", ".zip")])
        first = self._launch(site, catalog_dir, verify_hashes=False)
        assert first["state"] == "ready", first["error"]

        face = catalog_dir / "FakeCode" / "FakeCode-Regular.ttf"
        original = face.read_bytes()
        face.write_bytes(original[:-6])  # a truncation changes the size

        hash_counter.clear()
        doc = self._launch(site, catalog_dir, verify_hashes=False)
        assert doc["state"] == "ready", doc["error"]
        assert face.read_bytes() == original  # the face was rebuilt
        assert hash_counter  # the anomaly re-verified bytes by hash

    def test_explicit_sync_rehashes_everything(self, site, catalog_dir, hash_counter):
        """The POST /catalog/sync repair pass trusts no marker: every
        family's archive and every listed face is hashed again — this
        is also the path that catches same-size bit-rot."""
        first = self._launch(site, catalog_dir, verify_hashes=False)
        assert first["state"] == "ready", first["error"]

        hash_counter.clear()
        doc = self._launch(site, catalog_dir, verify_hashes=True)
        assert doc["state"] == "ready", doc["error"]
        # Three families, each re-hashed whole: archive + both faces.
        assert len(hash_counter) == 3 * (1 + 2)
