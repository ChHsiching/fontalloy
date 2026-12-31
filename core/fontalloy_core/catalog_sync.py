"""Serve-side catalog sync: the catalog lifecycle the frontends poll.

After the scope choice the service uses either the bundled upstream
index (ADR-0012) or an explicitly configured release document. Full
mode schedules every family. On-demand mode uses the same per-family
operations only when requested. The status endpoint reports progress.

============== =====================================================
state          meaning
============== =====================================================
bootstrapping  a sync run is in flight (startup or on demand)
ready          the run finished and every family is complete
unavailable    the run finished (or could not start) with an error
============== =====================================================

Downloads go through the streaming, checksum-verifying assets code.
The default source uses each original URL in the manifest. A custom
release instead downloads a single archive through its ordered origins.
Both paths extract fonts without opening them with fontTools (ADR-0007).

On-disk layout inside the cache directory:

- ``<family>.sources/``        verified upstream downloads
- ``<family>/``                extracted and verified faces
- ``<family>.sources.complete`` completion marker
- ``catalog-release.json``, ``<family>.zip`` and ``<family>.zip.complete``
  are used only for a custom release origin.

The marker is written ONLY after the archive's sha256 and every
listed face's sha256 have been verified, so a run killed mid-download
leaves at worst a ``.part`` temp file — never a falsely-complete
family. The marker records the release tag plus the
byte sizes that verification pinned (the archive's and every listed
face's), which is all a relaunch needs to trust the family. The
install path opens no face with fontTools (the P0 memory rule): the
pinned checksums ARE the verification — an unparsable-but-hash-valid
face is a release-builder defect, caught at packaging by
:func:`fontalloy_core.assets.validate_face_parses`.

Launch checks are STAT-ONLY (the ticket #26 follow-up: re-hashing a
~10 GB catalog at every GUI launch was a full-disk-read storm on the
owner's workstation). At startup a family counts as complete iff the
marker exists, its tag matches the release tag, the archive is
present at its recorded size, and every listed face is present at its
recorded size — no byte is hashed. Bytes are sha256-verified on
download, on the explicit ``POST /catalog/sync`` repair pass (which
re-hashes everything), and whenever a launch check finds an anomaly:
a missing or stale marker, a missing file, or a size mismatch —
partial writes and truncations always change a size (the round-27
failure mode). Same-size bit-rot is deliberately out of launch-time
scope: it is caught by the explicit sync's re-hash, not by the stat
pass.

The sync runs on its own daemon thread, never inside a request handler
(the round-25 starvation lesson): the state lock is held only for
snapshot-sized mutations, and the loop yields between families, so
``/health`` and ``/catalog/status`` answer while a sync is in flight.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from filelock import FileLock

from fontalloy_core.atomic import atomic_target
from fontalloy_core.assets import (
    InterruptedDownload,
    download_verified,
    extract_font_faces,
    sha256_of,
)
from fontalloy_core.catalog import font_suffixes
from fontalloy_core.catalog_release import (
    CatalogRelease,
    ReleaseFamily,
    load_catalog_release,
)
from fontalloy_core.errors import AssetsError, BuildError, FontAlloyError
from fontalloy_core.origins import fetch_from_origins
from fontalloy_core.release import METADATA_NAME

#: The overall states of the sync state machine.
BOOTSTRAPPING = "bootstrapping"
READY = "ready"
UNAVAILABLE = "unavailable"

#: The per-family progress states the status document reports.
PENDING = "pending"
QUEUED = "queued"
DOWNLOADING = "downloading"
EXTRACTING = "extracting"
VERIFYING = "verifying"
DONE = "done"
FAILED = "failed"

#: Catalog scope modes (ADR-0010): full downloads every family at sync
#: time; on-demand downloads nothing up front — a family's bytes arrive
#: only per explicit fetch (POST /catalog/families/<family>/fetch).
#: "choose" is a serve-side WAITING mode (nothing downloads until POST
#: /catalog/scope decides) and is never persisted.
SCOPE_FULL = "full"
SCOPE_ON_DEMAND = "on-demand"
SCOPE_CHOOSE = "choose"
_PERSISTED_SCOPES = (SCOPE_FULL, SCOPE_ON_DEMAND)
SCOPE_FILE = "scope.json"

#: The release-document phase inside the status document (only while
#: the sync is configured): ``fetching`` until a document — fresh from
#: the origin or the offline cache fallback — has been parsed, then
#: ``loaded``. The families list is authoritative only once loaded; an
#: empty list before that means "the manifest is not known yet", never
#: "known and empty".
FETCHING = "fetching"
LOADED = "loaded"

#: Complete-marker suffix: ``<archive>.complete``, written only after
#: the archive, every listed face, and every parse have been verified.
#: The marker's JSON body records the release tag and the verified
#: byte sizes (the archive's and every face's) that the stat-only
#: launch check compares against.
COMPLETE_SUFFIX = ".complete"

#: Temp-suffix of in-flight downloads. A run killed mid-download or
#: mid-document-fetch leaves these behind; the next run sweeps them
#: before doing anything else, so a partial artifact never counts.
PART_SUFFIX = ".part"

#: How long the sync thread sleeps between families — the GIL slot
#: every in-flight request handler needs while the catalog is being
#: hashed, downloaded, and extracted. Tests stretch this via
#: :data:`SYNC_DELAY_ENV` to make a run observably slow.
SYNC_YIELD_SECONDS = 0.002

#: Test seam: when set, the per-family sleep lasts this many seconds
#: instead (deterministic slow syncs for the responsiveness tests).
SYNC_DELAY_ENV = "FONTALLOY_CATALOG_SYNC_DELAY"

#: Bound each blocking operation, not the duration of a font download.
_CHUNK = 1 << 20
_TIMEOUT_SECONDS = 12
# Delay a second attempt without blocking healthy families in a full sync.
_RETRY_DELAYS = (1.0, 4.0)


@dataclass
class _FamilyProgress:
    """One family's progress inside the status document."""

    family: str
    state: str = PENDING
    error: str | None = None
    #: Byte progress while DOWNLOADING (the per-family download UI):
    #: bytes of the archive landed and the origin's Content-Length, or
    #: None when the origin sends none (the UI shows MiB instead of %).
    downloaded: int | None = None
    total: int | None = None

    def document(self) -> dict[str, Any]:
        doc: dict[str, Any] = {
            "family": self.family,
            "state": self.state,
            "error": self.error,
        }
        if self.state == DOWNLOADING and self.downloaded is not None:
            doc["downloaded"] = self.downloaded
            if self.total is not None:
                doc["total"] = self.total
        return doc


def _yield_between_families() -> None:
    """Hand the GIL to request handlers between two families."""
    delay = os.environ.get(SYNC_DELAY_ENV)
    time.sleep(float(delay) if delay else SYNC_YIELD_SECONDS)


def _marker_claim(marker: Path, tag: str, sha256: str | None = None) -> tuple[int, dict[str, int]] | None:
    """Parse a complete marker's claim: the release tag it was written
    under plus the byte sizes its verification pinned (the archive's
    and every listed face's). ``None`` when the marker is missing,
    unreadable, malformed, or was written under a different tag — every
    such case is an anomaly the caller repairs. A marker from a run
    before sizes were recorded carries only the bare tag string; it
    parses as malformed and the repair rewrites it in the recorded-
    sizes form (a one-time re-verification after the upgrade).
    """
    try:
        claim = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(claim, dict) or claim.get("tag") != tag:
        return None
    # The public release tag may be reused for revised catalog bytes.
    if sha256 is not None and claim.get("sha256", sha256) != sha256:
        return None
    archive_size = claim.get("archive")
    faces = claim.get("faces")
    if not isinstance(archive_size, int) or not isinstance(faces, dict):
        return None
    if not all(isinstance(size, int) for size in faces.values()):
        return None
    return archive_size, {str(name): size for name, size in faces.items()}


class _FetchCancelled(Exception):
    """A user cancellation is neither a bad mirror nor a failed download."""


class CatalogSync:
    """The catalog lifecycle service behind ``/catalog/status``.

    Constructed by the serve for every configuration — unconfigured
    serves report a quiescent ``ready`` catalog (a local-fonts-only
    setup has nothing to bootstrap and no error to show) — and started
    once at serve startup when fully configured. ``request_sync``
    re-runs the whole lifecycle on demand; it is a no-op while a run is
    in flight.
    """

    def __init__(
        self,
        release_origin: str | None,
        catalog_dir: Path | None,
        scope_mode: str = SCOPE_FULL,
        *,
        upstream: CatalogRelease | None = None,
    ):
        self.upstream = upstream
        self._origin = release_origin
        self._dir = catalog_dir
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        config_error = self._config_error()
        if config_error is not None:
            self._state = UNAVAILABLE
            self._error: str | None = config_error
        elif self._active:
            self._state = BOOTSTRAPPING
            self._error = None
        else:
            self._state = READY
            self._error = None
        self._tag: str | None = None
        self._families: dict[str, _FamilyProgress] = {}
        self._verify_hashes = True
        # The status document's pipeline keys (emitted only while
        # ``_active`` — an unconfigured serve reports the quiescent
        # shape of before, byte for byte). ``warm`` starts False in the
        # constructor on purpose: the sync thread recomputes it from the
        # CACHED release document before the network fetch, and a
        # sample taken between thread start and that computation sees
        # the honest not-warm answer rather than a missing key.
        self._document_phase = FETCHING
        self._warm = False
        # The fetched-layout materializer's last progress snapshot
        # (reported through :meth:`report_materializer` by the serve's
        # materializer thread). None until a report lands; the key is
        # omitted from the status document while None.
        self._materializer: dict[str, Any] | None = None
        # ADR-0010 scope: the persisted choice (None = undecided — a
        # "choose" serve waits on the event until a scope lands; the
        # status document carries scope=null for the choice screen).
        self._scope = (
            SCOPE_ON_DEMAND if scope_mode == SCOPE_ON_DEMAND else self._read_scope()
        )
        if scope_mode == SCOPE_FULL and self._scope is None:
            self._scope = SCOPE_FULL
        self._scope_wait = scope_mode == SCOPE_CHOOSE and self._scope is None
        self._scope_event = threading.Event()
        if not self._scope_wait:
            self._scope_event.set()
        # The release document this run settled on (single-family
        # on-demand fetches resolve against it).
        self._release: CatalogRelease | None = None
        self._sources: dict[Path, tuple[ReleaseFamily, str]] = {}
        self._repairs: set[str] = set()
        # A cached listing is usable before its download origins have refreshed.
        # Keep only user intent in the queue until the current release is known.
        self._origins_ready = threading.Event()
        self._origins_ready.set()
        self._queue: dict[str, bool] = {}
        self._current: tuple[str, threading.Event] | None = None
        self._queue_thread: threading.Thread | None = None
        self._stop_full = threading.Event()

    # -- configuration -----------------------------------------------------

    @property
    def _active(self) -> bool:
        """A pinned manifest or an explicit release origin supplies the catalog."""
        return self._dir is not None and (self.upstream is not None or self._origin is not None)

    def _config_error(self) -> str | None:
        if self.upstream is not None:
            if self._origin is not None:
                raise ValueError("choose a single catalog source")
            return None if self._dir is not None else "--catalog-dir is missing"
        if (self._origin is None) != (self._dir is None):
            missing = (
                "--catalog-dir"
                if self._dir is None
                else "--catalog-release-origin"
            )
            return (
                f"catalog sync is half-configured: {missing} is missing "
                "(the release-document origin and the cache directory "
                "activate the sync together)"
            )
        return None

    # -- the polled surface -------------------------------------------------

    def status_document(self) -> dict[str, Any]:
        """A lock-held-copy snapshot of the state machine — the document
        ``GET /catalog/status`` serves. Never blocks on the sync thread.

        The pipeline keys (``document``, ``warm``) ride along only while
        the sync is configured, and ``materializer`` only once the
        materializer thread has reported: an unconfigured or
        half-configured serve answers with exactly the document shape of
        before this key existed.
        """
        with self._lock:
            document = {
                "state": self._state,
                "configured": self._active,
                "error": self._error,
                "tag": self._tag,
                "catalog_dir": str(self._dir) if self._dir is not None else None,
                "families": [
                    progress.document() for progress in self._families.values()
                ],
            }
            if self._active:
                document["document"] = self._document_phase
                document["warm"] = self._warm
                document["scope"] = self._scope
                if self.upstream is not None:
                    document["archive_bytes"] = self.upstream.archive_bytes
                    document["installed_bytes"] = self.upstream.installed_bytes
            if self._materializer is not None:
                # The materializer runs on its OWN configuration gate
                # (manifest origin + catalog dir), not the family sync's
                # — a manifest-origin serve without a release origin
                # still surfaces its entry-sweep progress.
                document["materializer"] = dict(self._materializer)
            return document

    def report_materializer(self, snapshot: dict[str, Any]) -> None:
        """The materializer thread's latest progress snapshot, replaced
        whole under the lock (the status endpoint's snapshot discipline
        — never a live reference into another thread's dict)."""
        with self._lock:
            self._materializer = dict(snapshot)

    # -- the scope knob (ADR-0010) ----------------------------------------

    def _read_scope(self) -> str | None:
        """The persisted catalog scope (None = no choice recorded)."""
        if self._dir is None:
            return None
        try:
            body = json.loads((self._dir / SCOPE_FILE).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        mode = body.get("mode") if isinstance(body, dict) else None
        return mode if mode in _PERSISTED_SCOPES else None

    def wait_for_scope(self, stop: threading.Event | None = None) -> str | None:
        """Block until a scope choice lands (ADR-0010), then return its
        mode. Polls ``stop`` so a shutdown stays responsive; None means
        the stop fired first. Bulk work parked on this (the fetched
        layout's materializer) must not download a byte before the
        user picks."""
        while not self._scope_event.wait(timeout=0.5):
            if stop is not None and stop.is_set():
                return None
        with self._lock:
            return self._scope or SCOPE_FULL

    def set_scope(self, mode: str) -> str | None:
        """Record and activate the scope choice. Returns an error
        string on a bad mode, None on success. Starting the full sync
        after a "full" choice is the CALLER's visible next step (the
        serve handler re-requests it)."""
        if mode not in _PERSISTED_SCOPES:
            return f"unknown catalog scope {mode!r} (want full or on-demand)"
        if not self._active or self._dir is None:
            return "catalog sync is not configured"
        # In "choose" mode the sync blocks before _load_release ever
        # creates the directory — the choice itself is its first writer.
        self._dir.mkdir(parents=True, exist_ok=True)
        target = self._dir / SCOPE_FILE
        with atomic_target(target) as temp:
            temp.write_text(json.dumps({"mode": mode}), encoding="utf-8")
        with self._lock:
            self._scope = mode
            if mode == SCOPE_ON_DEMAND:
                self._stop_full.set()
            else:
                self._stop_full.clear()
            self._scope_wait = False
        self._scope_event.set()
        return None

    def verify_source(self, path: Path) -> tuple[str, str] | None:
        """Return (family, file digest) for a verified catalog path.

        A modified file of equal length also gets a digest check. A
        persistent failure must not create a download loop. An explicit
        user retry can rearm the repair.
        """
        with self._lock:
            source = self._sources.get(path.absolute())
            release = self._release
        if source is None or release is None or self._dir is None:
            return
        family, digest = source
        marker = self._dir / (family.zip + COMPLETE_SUFFIX)
        claim = _marker_claim(marker, release.tag, family.sha256)
        if claim is not None:
            try:
                info = path.stat()
                if info.st_size == claim[1].get(path.name) and (
                    info.st_mtime_ns <= marker.stat().st_mtime_ns or sha256_of(path) == digest
                ):
                    return family.family, digest
            except OSError:
                pass
        self.request_family_fetch(family.family, repair=True)
        raise BuildError(f"catalog family {family.family} needs repair. Retry after it finishes.")

    def request_family_fetch(self, family: str, *, repair: bool = False) -> int:
        """Enqueue in click order and publish acceptance before returning."""
        with self._lock:
            release = self._release
            if release is None:
                return 404
            target = next((f for f in release.families if f.family == family), None)
            if target is None:
                return 404
            if family in self._queue or (self._current and self._current[0] == family):
                return 409
            if repair:
                if family in self._repairs:
                    return 409
                self._repairs.add(family)
            else:
                self._repairs.discard(family)
            self._queue[family] = repair
            self._families[family] = _FamilyProgress(family, QUEUED)
            if self._queue_thread is None:
                self._queue_thread = threading.Thread(
                    target=self._drain_queue, name="fontalloy-catalog-fetch", daemon=True
                )
                self._queue_thread.start()
            return 202

    def cancel_family_fetch(self, family: str) -> int:
        """Queued work can be removed immediately. Active work stops at the next chunk."""
        with self._lock:
            if self._queue.pop(family, None) is not None:
                self._families[family] = _FamilyProgress(family)
            elif self._current and self._current[0] == family:
                self._current[1].set()
            else:
                return 404 if family not in self._families else 409
            return 202

    def _drain_queue(self) -> None:
        while True:
            self._origins_ready.wait()
            with self._lock:
                if not self._origins_ready.is_set():
                    continue
                if not self._queue:
                    self._queue_thread = None
                    return
                family = next(iter(self._queue))
                repair = self._queue.pop(family)
                release = self._release
                assert release is not None
                target = next((f for f in release.families if f.family == family), None)
                if target is None:  # Removed by the refresh.
                    continue
                cancel = threading.Event()
                self._current = (family, cancel)
            try:
                _yield_between_families()
                for attempt in range(2):
                    try:
                        self._sync_family(release, target, verify_hashes=repair, cancel=cancel)
                        break
                    except InterruptedDownload:
                        if attempt:
                            raise
                        if cancel.wait(_RETRY_DELAYS[0]):
                            raise _FetchCancelled from None
            except _FetchCancelled:
                self._mark_family(family, PENDING)
            except Exception as exc:
                self._mark_family(family, FAILED, error=str(exc))
            finally:
                with self._lock:
                    self._current = None

    # -- service lifecycle ----------------------------------------------------

    def start(self) -> None:
        """Start the startup sync — the stat-only fast path.

        A warm catalog hashes nothing: every intact family is confirmed
        by its marker, the release tag, and file sizes alone. Hashing
        happens only where a launch check finds an anomaly.
        """
        self.request_sync(verify_hashes=False)

    def request_sync(self, *, verify_hashes: bool = True) -> None:
        """Run a full sync pass (re-check and repair) on a daemon thread.

        Idempotent: while a run is in flight the call is a no-op, so
        ``POST /catalog/sync`` never piles runs onto each other.

        With ``verify_hashes`` (the default — the ``POST /catalog/sync``
        repair pass) every family is re-verified by sha256 against the
        release document, whatever the marker claims — the repair path
        that also catches same-size bit-rot. Without it (the startup
        pass) intact families are confirmed by stat alone.
        """
        if not self._active:
            return
        with self._lock:
            if self._state == BOOTSTRAPPING and self._thread is not None and self._thread.is_alive():
                return
            self._verify_hashes = verify_hashes
            self._origins_ready.clear()
            self._state = BOOTSTRAPPING
            if verify_hashes:
                self._repairs.clear()
            self._thread = threading.Thread(
                target=self._run, name="fontalloy-catalog-sync", daemon=True
            )
            self._thread.start()

    def _run(self) -> None:
        """The sync thread's entry: one pass, and a crash must land
        ``unavailable`` with its message — a dead thread pinning
        ``bootstrapping`` forever is the silent hang the restart tests
        caught (a NameError in the refetch path left every family done
        but the state never settled)."""
        try:
            self._run_pass()
        except Exception as exc:  # noqa: BLE001 - the thread fails loudly
            with self._lock:
                self._state = UNAVAILABLE
                self._error = f"catalog sync crashed: {exc!r}"
                self._origins_ready.set()

    def _run_pass(self) -> None:
        """One full sync pass: document, then every family, then the
        terminal state. Any error lands ``unavailable`` with its string
        — a failing family never aborts the others.

        ADR-0011: publish cached families immediately on this background
        thread. Refresh metadata before starting downloads. The origins
        can move independently of the tag and the archive hashes.
        """
        assert self._dir is not None
        with self._lock:
            verify_hashes = self._verify_hashes
            self._state = BOOTSTRAPPING
            self._error = None
            self._document_phase = FETCHING
        if self._scope_wait:
            # ADR-0010 "choose": no byte moves until the user picks a
            # scope — the status document carries scope=null for the
            # first-run choice screen.
            self._scope_event.wait()
        cached = None
        if self.upstream is None:
            try:
                cached = load_catalog_release(self._dir / METADATA_NAME)
            except (FontAlloyError, OSError):
                pass
            if cached is not None:
                self._publish_listing(cached)

        try:
            # The packaged manifest is complete before a network connection.
            # Do not read an older installation's custom release origins.
            release = self.upstream or self._load_release()
        except FontAlloyError as exc:
            with self._lock:
                self._state = UNAVAILABLE
                self._error = str(exc)
                self._origins_ready.set()
            return
        if cached is None or cached.tag != release.tag or cached.families != release.families:
            self._publish_listing(release)
        with self._lock:
            self._release = release
            self._origins_ready.set()
            if self._scope == SCOPE_ON_DEMAND:
                self._state = READY
                return
        failures = self._walk(release, verify_hashes)
        with self._lock:
            if failures:
                self._state = UNAVAILABLE
                self._error = (
                    f"{len(failures)} of {len(release.families)} catalog "
                    "families failed — " + "; ".join(failures)
                )
            else:
                self._state = READY
                self._error = None

    def _walk(self, release: CatalogRelease, verify_hashes: bool) -> list[str]:
        """Repair every family the streamed preset did not already
        settle. Families the preset marked done are SKIPPED (the
        stat-only completeness check already passed — running it again
        was the second of the two sweeps every launch paid). An explicit
        sync (``verify_hashes=True``) re-walks everything, as before."""
        failures: list[str] = []
        pending = deque((family, 0, 0.0) for family in release.families)
        while pending:
            family, attempt, due = pending.popleft()
            if self._stop_full.wait(max(0.0, due - time.monotonic())):
                break
            with self._lock:
                prior = self._families.get(family.family)
            if (
                not verify_hashes
                and prior is not None
                and prior.state == DONE
                and self._family_complete(
                    release, family, self._dir / (family.zip + COMPLETE_SUFFIX),
                    verify_hashes=False,
                )
            ):
                continue
            try:
                self._sync_family(
                    release, family, verify_hashes=verify_hashes, cancel=self._stop_full
                )
            except _FetchCancelled:
                self._mark_family(family.family, PENDING)
                break
            except FontAlloyError as exc:
                if isinstance(exc, InterruptedDownload) and attempt < len(_RETRY_DELAYS):
                    # A short outage can affect many consecutive families.
                    # Return to them after the others, keeping verified sources.
                    self._mark_family(family.family, PENDING)
                    due = time.monotonic() + _RETRY_DELAYS[attempt]
                    pending.append((family, attempt + 1, due))
                else:
                    self._mark_family(family.family, FAILED, error=str(exc))
                    failures.append(f"{family.family}: {exc}")
            except Exception as exc:  # a broken family must not kill the run
                message = f"unexpected sync failure: {exc!r}"
                self._mark_family(family.family, FAILED, error=message)
                failures.append(f"{family.family}: {message}")
            _yield_between_families()
        return failures

    # -- the preset + warm classification --------------------------------

    def _publish_listing(self, release: CatalogRelease) -> None:
        """Publish marker claims before any stat walk or archive download."""
        assert self._dir is not None
        done = set()
        for family in release.families:
            marker = self._dir / (family.zip + COMPLETE_SUFFIX)
            claim = _marker_claim(marker, release.tag, family.sha256)
            if claim and all(face.file in claim[1] for face in family.files):
                done.add(family.family)
        with self._lock:
            self._release = release
            self._tag = release.tag
            self._sources = {
                self._dir.absolute() / Path(family.zip).stem / face.file: (family, face.sha256)
                for family in release.families for face in family.files
            }
            self._families = {}
            for entry in release.families:
                name = entry.family
                state = DONE if name in done else PENDING
                if name in self._queue:
                    state = QUEUED
                self._families[name] = _FamilyProgress(name, state)
            self._warm = len(done) == len(release.families)
            self._document_phase = LOADED

    # -- the release document ------------------------------------------------

    def _load_release(self) -> CatalogRelease:
        """Fetch and validate the release document, caching it.

        The fresh document is parsed BEFORE it replaces the cached copy,
        so a truncated fetch or a wrong-schema document never poisons a
        good cache; when the fetch fails outright (offline launch) the
        cached copy carries the run — the app keeps working offline
        once the catalog is synced.
        """
        assert self._origin is not None and self._dir is not None
        self._dir.mkdir(parents=True, exist_ok=True)
        # Stray temp files from a killed run never count as artifacts.
        document = self._dir / METADATA_NAME
        url = f"{str(self._origin).rstrip('/')}/{METADATA_NAME}"
        try:
            with atomic_target(document) as temp:
                self._download_document(url, temp)
                release = load_catalog_release(temp)
            return release
        except (FontAlloyError, urllib.error.URLError, OSError) as exc:
            if document.is_file():
                # The cached document of a previous run (offline launch).
                return load_catalog_release(document)
            if isinstance(exc, FontAlloyError):
                raise
            raise AssetsError(
                f"catalog release document could not be fetched from "
                f"{url}: {exc}"
            ) from None

    @staticmethod
    def _download_document(url: str, temp: Path) -> None:
        """Stream the release document to ``temp`` (never buffered whole)."""
        with urllib.request.urlopen(url, timeout=_TIMEOUT_SECONDS) as response:
            # file:// responses carry no HTTP status; only http(s) is checked.
            if response.status not in (None, 200):
                raise AssetsError(
                    f"catalog release document origin returned HTTP "
                    f"{response.status} for {url}"
                )
            with temp.open("wb") as out:
                while chunk := response.read(_CHUNK):
                    out.write(chunk)

    # -- one family ------------------------------------------------------------

    def _sync_family(
        self,
        release: CatalogRelease,
        family: ReleaseFamily,
        *,
        verify_hashes: bool,
        cancel: threading.Event | None = None,
    ) -> None:
        # A desktop window and a CLI serve can share the same cache. Check
        # the marker *under* the family lock so only one pays for a cold
        # download, while unrelated families remain independent.
        assert self._dir is not None
        locks = self._dir / ".locks"
        locks.mkdir(parents=True, exist_ok=True)
        with FileLock(locks / f"{family.zip}.lock"):
            try:
                self._sync_locked(release, family, verify_hashes=verify_hashes, cancel=cancel)
            except (AssetsError, OSError):
                # A disconnect can end the request before its next progress
                # callback. An accepted cancellation still wins in that case.
                if cancel is not None and cancel.is_set():
                    raise _FetchCancelled from None
                raise

    def _sync_locked(
        self, release: CatalogRelease, family: ReleaseFamily, *, verify_hashes: bool,
        cancel: threading.Event | None = None,
    ) -> None:
        """Make one family whole: verify, repair, and only then mark.

        The launch fast path (``verify_hashes`` off) trusts the marker's
        stat-level claim — matching tag, archive at its recorded size,
        every face at its recorded size — and skips the family when it
        all holds; no byte is hashed. The repair pass
        (``verify_hashes`` on, the explicit sync) re-hashes the archive
        and every listed face against the document instead. Anything
        short of a passing check runs the full repair: fetch the
        archive through the ordered origin list (skipped when the local
        archive still verifies), re-extract from scratch, verify every
        listed face's checksum, and write the marker last.
        """
        def check_cancelled() -> None:
            if cancel is not None and cancel.is_set():
                raise _FetchCancelled

        def progress(done: int, total: int | None) -> None:
            check_cancelled()
            self._mark_family(family.family, DOWNLOADING, downloaded=done, total=total)

        check_cancelled()
        archive = self._dir / family.zip
        extracted = self._dir / Path(family.zip).stem
        marker = self._dir / (family.zip + COMPLETE_SUFFIX)

        # A crash may leave this family's partial archive. Never sweep a
        # different writer's live temp files.
        archive.with_name(archive.name + PART_SUFFIX).unlink(missing_ok=True)
        self._mark_family(family.family, VERIFYING)
        if self._family_complete(
            release, family, marker, verify_hashes=verify_hashes
        ):
            self._mark_family(family.family, DONE)
            return

        self._mark_family(family.family, DOWNLOADING)
        if family.sources:
            archive.mkdir(exist_ok=True)
            archive_size = sum(source.size for source in family.sources)
            offset = 0
            for source in family.sources:
                check_cancelled()
                target = archive / source.file
                if not target.is_file() or sha256_of(target) != source.sha256:
                    download_verified(
                        source.url, target, source.sha256, describe=source.file,
                        timeout=_TIMEOUT_SECONDS,
                        on_chunk=lambda done, _, start=offset: progress(start + done, archive_size),
                    )
                if target.stat().st_size != source.size:
                    raise AssetsError(f"incorrect catalog size for {source.file}")
                offset += source.size
                progress(offset, archive_size)
        else:
            if not (archive.is_file() and sha256_of(archive) == family.sha256):
                fetch_from_origins(
                    release.origins, family.zip, family.sha256, self._dir, on_chunk=progress,
                )
            archive_size = archive.stat().st_size

        check_cancelled()
        self._mark_family(family.family, EXTRACTING)
        # Do not remove a working layout until the replacement has been
        # extracted and validated. Readers only see complete files.
        with tempfile.TemporaryDirectory(dir=self._dir, prefix=".unpack-") as staging:
            staged = Path(staging)
            if family.sources:
                for source in family.sources:
                    check_cancelled()
                    target = archive / source.file
                    if target.suffix.lower() in font_suffixes():
                        shutil.copyfile(target, staged / source.file)
                    else:
                        extract_font_faces(target, staged)
            else:
                extract_font_faces(archive, staged)
            self._mark_family(family.family, VERIFYING)
            sizes = {}
            for listed in family.files:
                check_cancelled()
                face = staged / listed.file
                if not face.is_file():
                    raise AssetsError(
                        f"{family.zip}: extraction produced no {listed.file} "
                        f"(the release document lists it)"
                    )
                actual = sha256_of(face)
                if actual != listed.sha256:
                    raise AssetsError(
                        f"{family.zip}: extracted face {listed.file} hashes "
                        f"{actual}, the release document pins {listed.sha256}"
                    )
                sizes[listed.file] = face.stat().st_size
            check_cancelled()
            extracted.mkdir(exist_ok=True)
            marker.unlink(missing_ok=True)
            for file in sizes:
                (staged / file).replace(extracted / file)
            with atomic_target(marker) as temp:
                temp.write_text(json.dumps({
                    "tag": release.tag,
                    "sha256": family.sha256,
                    "archive": archive_size,
                    "faces": sizes,
                }), encoding="utf-8")
        self._mark_family(family.family, DONE)

    def _family_complete(
        self,
        release: CatalogRelease,
        family: ReleaseFamily,
        marker: Path,
        *,
        verify_hashes: bool,
    ) -> bool:
        """Whether the marker's completeness claim still holds.

        The marker must exist and name the current release tag; past
        that the two checks diverge. The launch check
        (``verify_hashes`` off) is stat-only: the archive and every
        listed face must be present at the byte size the marker
        recorded when the family was verified — partial writes and
        truncations always change a size, so nothing short of same-size
        bit-rot slips through, and that is the explicit sync's job, not
        the launch's. The repair check (``verify_hashes`` on) hashes
        the archive and every listed face against the release document
        — a stale marker can never canonize corrupt bytes into a
        complete family.
        """
        claim = _marker_claim(marker, release.tag, family.sha256)
        if claim is None:
            return False
        archive_size, face_sizes = claim
        archive = self._dir / family.zip
        extracted = self._dir / Path(family.zip).stem
        try:
            if family.sources:
                if sum(source.size for source in family.sources) != archive_size:
                    return False
                for source in family.sources:
                    path = archive / source.file
                    if path.stat().st_size != source.size or (
                        verify_hashes and sha256_of(path) != source.sha256
                    ):
                        return False
            elif archive.stat().st_size != archive_size or (
                verify_hashes and sha256_of(archive) != family.sha256
            ):
                return False
            for listed in family.files:
                face = extracted / listed.file
                recorded = face_sizes.get(listed.file)
                if (
                    recorded is None
                    or face.stat().st_size != recorded
                    or (verify_hashes and sha256_of(face) != listed.sha256)
                ):
                    return False
        except OSError:
            return False
        return True

    def _mark_family(
        self,
        family: str,
        state: str,
        *,
        error: str | None = None,
        downloaded: int | None = None,
        total: int | None = None,
    ) -> None:
        with self._lock:
            progress = self._families.get(family)
            if progress is not None:
                progress.state = state
                progress.error = error
                progress.downloaded = downloaded
                progress.total = total
