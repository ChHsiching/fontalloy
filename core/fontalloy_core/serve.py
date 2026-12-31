"""``fontalloy serve``: the core as a localhost HTTP service (issue #11).

The localhost contract both frontends consume (ADR-0002): the WebApp in
the browser and the Tauri GUI's webview talk to this service over plain
HTTP, and the GUI bundles it as a binary sidecar. Everything here is the
Python standard library — ``http.server`` with a threading server —
because the sidecar bundle (PyInstaller/shiv) must stay lean: a heavy
framework would be a liability the service gains nothing from. The
builds themselves run on one worker thread (fontTools pipelines are
CPU- and memory-bound; serial builds keep them predictable), submitted
concurrently and queued, never lost.

Security posture, per the spec: the server binds 127.0.0.1 ONLY — the
address is hard-coded, there is no ``--host`` flag, and no other
interface is ever listened on. CORS allows only the origins passed via
``--allow-origin`` (the WebApp origin in production; the Tauri webview
origins for the GUI-spawned instance). Requests from other origins get
no CORS headers and their preflights are rejected, so a browser can
neither read responses nor submit builds — CORS is browser mediation,
not access control, and the loopback bind is the real boundary.

Endpoint map (all bodies JSON, all responses carry CORS headers only
for allowed origins):

=============  ======  ==================================================
path           method  response
=============  ======  ==================================================
``/health``    GET     service identity + the bound 127.0.0.1 address
``/catalog``   GET     the manifest's families (grouped per family)
``/catalog/status`` GET  the catalog sync state machine (issue #26)
``/catalog/sync``   POST re-run the catalog sync (re-check + repair)
``/catalog/families`` GET  per-family picker documents (issue #38)
``/catalog/faces/fam/file`` GET  one face's bytes, streamed + cached
``/catalog/families/fam/preview`` GET  the family's preview subset
``/catalog/stars`` GET  launch-cached GitHub stars (offline-tolerant)
``/fonts``     GET     local font directories, scanned into families
                      (a cached snapshot with a ``ready`` flag; see
                      :mod:`fontalloy_core.fonts_scan`)
``/local-fonts`` POST  scan absolute font paths into family docs (31)
``/local-fonts/upload`` POST  one uploaded font file, scanned (36)
``/local-fonts/face`` GET  one scanned local face's extracted bytes
``/builds``    GET     every retained build, newest last
``/builds``    POST    submit a merge (recipe-shaped JSON) -> 202 + id
``/builds/id`` GET     one build's status/stage/artifact document
``/builds/id/cancel`` POST  stop a queued/running build (idempotent)
``/builds/id/font``   GET  the output font (ttf/ttc/woff2 bytes)
``/builds/id/report`` GET  the verification report JSON
``/precedence-resolve`` POST  the effective table for picks+rules (28)
=============  ======  ==================================================

Progress transport is polling: ``GET /builds/{id}`` reports the stage
the pipeline entered (``loading`` … ``reporting``, then ``done``) plus
a ``facts`` object — the quantitative readout the pipeline already
knows at that point (file count/sizes, slot count, rule and codepoint
counts, format and an estimated size, the check count), refreshed
mid-stage as numbers resolve (round 13, owner item 5). A stage without
facts carries ``null``; consumers degrade to stage names alone.
Polling over a stateless endpoint is the lean choice for a stdlib
threaded server — an SSE stream would pin one thread per watcher and
complicate graceful shutdown — and stage granularity fits builds that
take seconds, not sub-seconds. The GUI (#16) and WebApp (#22) poll at
250ms–1s.

Lifecycle: each build writes its artifacts into a scratch directory the
service owns; only the ``keep-builds`` newest finished builds are
retained (older artifacts are deleted with their registry entries).
SIGINT/SIGTERM (SIGBREAK on Windows) stop the accept loop and the
worker — the running build aborts at its next stage boundary, queued
builds never start, and every scratch directory the service created is
removed before exit.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import queue
import re
import shutil
import signal
import sys
import tempfile
import threading
import urllib.parse
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from fontalloy_core.build import build_recipe
from fontalloy_core.catalog import Catalog, load_manifest
from fontalloy_core.catalog_materialize import materialize_with_refresh
from fontalloy_core.catalog_sync import SCOPE_FULL, CatalogSync
from fontalloy_core.upstream import upstream_catalog
from fontalloy_core.errors import BuildCancelled, FontAlloyError
from fontalloy_core.family_docs import FamilyDocuments
from fontalloy_core.fonts_scan import (
    FontsScanResult,
    fingerprints_of,
    load_cache as load_fonts_cache,
    scan_font_dirs,
)
from fontalloy_core.load import aggregate_families
from fontalloy_core.local_fonts import FONT_SUFFIXES, LocalFonts
from fontalloy_core.matrix import preview_slot_index
from fontalloy_core.precedence_api import resolve_document
from fontalloy_core.preview_raster import PreviewBases
from fontalloy_core.quota import WorkerRequests
from fontalloy_core.recipe import Recipe, parse_recipe
from fontalloy_core.stars import StarsCache
from fontalloy_core.systemfonts import (
    ScanResult,
    face_etag,
    face_href,
    group_system_families,
    load_cache,
    scan_system_fonts,
    system_font_dirs,
)
from fontalloy_core.report import file_sha256

#: The interface the service binds — and the only one it ever binds.
BIND_ADDRESS = "127.0.0.1"

#: Set by the GUI shell (issue #16) to arm the stdin watchdog: the
#: sidecar parent owns the service's stdin pipe, and when that pipe
#: closes — the app exited, with or without a chance to kill the child
#: process tree — the service stops itself gracefully instead of being
#: orphaned on a loopback port. Off by default: an interactive
#: ``fontalloy serve`` keeps the terminal's stdin untouched.
STDIN_WATCH_ENV = "FONTALLOY_SERVE_STDIN_WATCH"

#: Recipe submissions are small (paths and rules, never font bytes).
MAX_BODY_BYTES = 10 * 1024 * 1024

#: Ticket #36: the upload ceiling — one font FILE, never a font
#: COLLECTION of collections. A real worst-case family face is a few
#: hundred MB; 1 GiB covers every legitimate single upload while
#: keeping a runaway body from filling the disk.
MAX_UPLOAD_BYTES = 1024 * 1024 * 1024

#: Output-format content types for artifact downloads.
FONT_CONTENT_TYPES = {
    "ttf": "font/ttf",
    "otf": "font/otf",
    "ttc": "font/collection",
    "woff": "font/woff",
    "woff2": "font/woff2",
}

#: Font file suffixes the local-font enumeration considers (the
#: local-fonts scan module owns the set; the /fonts enumeration shares
#: it — one definition of "a font file").
_FONT_SUFFIXES = FONT_SUFFIXES

#: Disk artifacts stream in these chunks (a face is never buffered
#: whole inside a handler — the renderer-side byte-pinning lesson,
#: server-side).
_STREAM_CHUNK = 1 << 20


@dataclass(frozen=True)
class ServeOptions:
    """Everything the service is configured with at startup.

    ``port`` 0 means an OS-assigned ephemeral port — the Tauri sidecar
    pattern: the GUI spawns ``serve --port 0`` and reads the bound URL
    from stdout. ``manifest`` may not exist (an empty catalog is a
    valid local-fonts-only setup); a manifest that exists but does not
    validate fails startup loudly. ``work_dir`` is where build scratch
    lives; the default is a fresh system temp directory the service
    removes on exit, while a caller-provided directory is left in place
    (only the service's own scratch inside it is removed).
    """

    port: int = 0
    allow_origins: tuple[str, ...] = ()
    manifest: Path | None = None
    font_dirs: tuple[Path, ...] = ()
    work_dir: Path | None = None
    keep_builds: int = 10
    # Round 24 (owner item 3): the system font directories to enumerate
    # (None = the platform's standard set). The serve CLI flag of the
    # same name is also the e2e seam — a fixture directory stands in
    # for C:\Windows\Fonts.
    system_font_dirs: tuple[Path, ...] | None = None
    # Round 25: where the scan persists its result (None = no disk
    # cache; the scan re-runs per process). The GUI passes its app-data
    # directory so a steady-state launch stat-walks instead of parsing.
    system_cache_dir: Path | None = None
    # Spec #25 review P1-1: where the /fonts scan persists its result
    # (same contract as system_cache_dir — a steady-state launch
    # stat-walks the font directories and parses nothing).
    fonts_cache_dir: Path | None = None
    # Issue #26 (spec #25): the catalog lifecycle the serve owns. The
    # release document's origin — the base URL serving
    # catalog-release.json (the catalog release tag's download address
    # in production, a file:// directory in the offline suite) — and
    # the cache directory the families land in (the desktop appData
    # font dir; a CLI-specified directory elsewhere). Both together
    # activate the sync service behind /catalog/status; neither means a
    # local-fonts-only serve with a quiescent catalog.
    catalog_release_origin: str | None = None
    catalog_dir: Path | None = None
    # Ticket #43: base URL serving the per-ENTRY artifacts the fetched
    # layout needs (manifest.json + entry/<file> + licenses/<name> —
    # the same release tag the sync downloads family archives from,
    # dev-catalog in dev builds, the GitHub release in production).
    # With --catalog-dir a post-bind thread materializes
    # <catalog_dir>/fonts/ + fonts.manifest.json so the resolver's
    # fetched-layout verification holds for the desktop client's
    # split layout. None (everywhere but the client) changes nothing.
    catalog_manifest_origin: str | None = None
    # ADR-0010 scope: "full" (default — the sync downloads every
    # family), "on-demand" (preset the listing only; families arrive
    # per explicit fetch), or "choose" (the desktop client's first-run
    # choice screen: nothing downloads until POST /catalog/scope).
    catalog_scope: str = SCOPE_FULL
    upstream_catalog: bool = False


class _BuildAborted(Exception):
    """Raised inside the pipeline when shutdown interrupts a build."""


class _LogRing(logging.Handler):
    """A bounded in-memory sink for library log records.

    fontTools logs warnings on every table it finds odd (a synthetic or
    vintage ``head`` timestamp, for one). A long-lived service must not
    write those to stderr unconditionally: a consumer that spawns serve
    without draining its stderr pipe would fill the 64 KB buffer and
    wedge the build worker mid-write. Installing this handler on the
    root logger reroutes every library record into a small ring (the
    implicit ``lastResort`` stderr handler never fires once a root
    handler exists), keeping the service immune to undrained pipes.
    """

    def __init__(self, capacity: int = 256):
        super().__init__(level=logging.WARNING)
        self.records: deque[str] = deque(maxlen=capacity)

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self.records.append(
                f"{record.name}: {record.getMessage()}"
            )
        except Exception:
            # A logging failure must never take the service down.
            pass


def _now() -> str:
    """A UTC timestamp for status documents (never in built artifacts)."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


@dataclass
class BuildJob:
    """One submitted merge and everything observable about it."""

    id: str
    recipe: Recipe
    submitted_at: str = field(default_factory=_now)
    status: str = "queued"  # queued | running | done | failed | cancelled
    stage: str | None = None
    #: Round 13 (owner item 5): the live facts of the CURRENT stage —
    #: the quantitative readout (file count/sizes, slot count, rule
    #: count, …) the pipeline already knows. Replaced on every stage
    #: entry (None clears it), refreshed in place mid-stage.
    facts: dict[str, Any] | None = None
    started_at: str | None = None
    finished_at: str | None = None
    error: str | None = None
    build_dir: Path | None = None
    font_size: int | None = None
    font_sha256: str | None = None
    face_count: int = 0
    preview_index: int | None = None
    # Explicit single-face copies share the job's scratch lifetime.
    face_copies: dict[int, tuple[Path, str]] = field(default_factory=dict)
    copy_lock: threading.Lock = field(default_factory=threading.Lock)
    #: Round 19: the cooperative-cancel flag. The cancel endpoint sets
    #: it; the pipeline consults it at stage boundaries and inside the
    #: long loops, so a running build stops within a fraction of a wide
    #: graft and the worker moves on to the next queued build.
    cancel: threading.Event = field(default_factory=threading.Event)

    @property
    def format(self) -> str:
        return self.recipe.output.format

    @property
    def family(self) -> str:
        return self.recipe.output.family

    @property
    def font_path(self) -> Path | None:
        if self.build_dir is None:
            return None
        return self.build_dir / f"{self.family}.{self.format}"

    @property
    def report_path(self) -> Path | None:
        if self.build_dir is None:
            return None
        return self.build_dir / f"{self.family}.report.json"


class ServeState:
    """The shared state behind the HTTP handler and the build worker.

    One lock guards the registry; builds run on the single worker
    thread, so mutations are rare and short. Font paths inside a
    submitted recipe resolve against ``recipe_root`` (the serve process
    working directory) — the GUI and WebApp send absolute paths.
    """

    def __init__(self, options: ServeOptions, port: int, recipe_root: Path):
        self.options = options
        self.port = port
        self.recipe_root = recipe_root
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.worker_requests = WorkerRequests(self.stop)
        self.jobs: dict[str, BuildJob] = {}
        self._queue: queue.Queue[BuildJob] = queue.Queue()
        self.catalog: Catalog | None = self._load_catalog(options.manifest)
        # Ticket #43: the materialized client manifest lands AFTER boot
        # (the thread downloads it); catalog_document stats the file
        # per request and reloads on mtime change.
        try:
            self._catalog_mtime = (
                Path(options.manifest).stat().st_mtime
                if options.manifest is not None
                else None
            )
        except OSError:
            self._catalog_mtime = None

        created_root = options.work_dir
        if created_root is None:
            created_root = Path(tempfile.mkdtemp(prefix="fontalloy-serve-"))
        else:
            created_root.mkdir(parents=True, exist_ok=True)
        self.build_root = created_root
        self._owns_root = options.work_dir is None
        self._created_dirs: set[Path] = set()
        self._system_result: ScanResult | None = None
        self._system_ready = False
        self._system_dirs = tuple(
            options.system_font_dirs
            if options.system_font_dirs is not None
            else system_font_dirs()
        )
        self._system_cache_file = (
            options.system_cache_dir / "system-fonts-cache.json"
            if options.system_cache_dir is not None
            else None
        )
        # Round 25 (owner items 1+2, the wedge): the scan runs on a
        # daemon thread, NEVER inside a request handler — the thread
        # yields the GIL between files, so /health and every other
        # endpoint stay live while a real machine's font directory is
        # being parsed, and the disk cache makes steady-state launches
        # a stat walk only. Round 26 correction: the thread starts
        # LAZILY, at the first /system-fonts touch — a serve nobody
        # asks about system fonts (tests, /fonts-only consumers) never
        # scans the machine at all; spawning it at boot made every
        # fixture serve parse the real font directory.
        self._system_thread: threading.Thread | None = None
        # Spec #25 review P1-1: the /fonts enumeration gets the same
        # treatment — a background scan thread (started LAZILY at the
        # first /fonts touch, exactly like the system-font scan: a
        # serve nobody asks never scans), a disk-backed fingerprint
        # cache, and a ready flag. Handlers serve the snapshot and
        # never run fontTools inline; a cheap per-request stat walk
        # arms a rescan when the directories drift (a downloader added
        # fonts). No configured directories means nothing to scan: the
        # enumeration is trivially ready and empty.
        self._fonts_result: FontsScanResult | None = None
        self._fonts_ready = not options.font_dirs
        self._fonts_thread: threading.Thread | None = None
        self._fonts_wake: threading.Event | None = None
        self._fonts_cache_file = (
            options.fonts_cache_dir / "fonts-scan-cache.json"
            if options.fonts_cache_dir is not None
            else None
        )
        # Issue #26: the catalog sync service polled at /catalog/status.
        # Unlike the system-fonts scan it starts EAGERLY at serve
        # startup when configured — filling the catalog is the point of
        # a launch — on its own daemon thread, never in a handler.
        self.catalog_sync = CatalogSync(
            options.catalog_release_origin,
            options.catalog_dir,
            scope_mode=options.catalog_scope,
            upstream=upstream_catalog(self.catalog) if options.upstream_catalog else None,
        )
        # Issue #38: the picker-facing catalog model (family documents,
        # face/preview byte sources) and the launch-cached stars. The
        # documents build on their own thread as the sync lands
        # families; both are snapshot-only from request handlers.
        self.family_docs = FamilyDocuments(
            self.catalog, self.catalog_sync, options.catalog_dir
        )
        self.stars = StarsCache(self.catalog)
        # Issue #31: the on-demand local-font index behind POST
        # /local-fonts (paths in, family documents with server-side TTC
        # expansion out) and the GET /local-fonts/face byte source. The
        # scan runs inside the POST, bounded per file and yielding
        # between files; later scans of unchanged paths are cache reads.
        self.local_fonts = LocalFonts()
        self.preview_bases = PreviewBases()
        # Ticket #36: the serve-owned scratch dir uploaded font FILES
        # land in (POST /local-fonts/upload — the browser fallback's
        # byte-free flow). Created lazily; removed with every other
        # scratch directory at shutdown.
        self._upload_dir: Path | None = None

    def upload_scratch(self) -> Path:
        """The scratch directory uploads stream into (created once)."""
        with self.lock:
            if self._upload_dir is None:
                directory = self.build_root / "uploads"
                directory.mkdir(parents=True, exist_ok=True)
                self._created_dirs.add(directory)
                self._upload_dir = directory
            return self._upload_dir

    # -- startup -----------------------------------------------------------

    @staticmethod
    def _load_catalog(manifest: Path | None) -> Catalog | None:
        """The catalog, or None when no manifest is configured/found.

        A missing manifest file is an empty catalog (serve must start
        for local-fonts-only setups). A BROKEN one degrades to
        manifest-less too (r31v4): a restart over a half-materialized
        directory — manifest present, a license still missing — raised
        out of startup and killed the serve, leaving the app staring
        at a dead service forever; the materializer's refresh heals
        the layout and the next mtime change reloads the catalog.
        """
        if manifest is None or not Path(manifest).is_file():
            return None
        try:
            return load_manifest(manifest)
        except FontAlloyError as exc:
            print(
                f"manifest catalog unusable, serving without it: {exc}",
                file=sys.stderr,
                flush=True,
            )
            return None

    # -- submission --------------------------------------------------------

    def verify_inputs(self, recipe: Recipe) -> None:
        if self.options.catalog_dir is None:
            return
        for ref in (recipe.base, *recipe.donors):
            for path in ref.paths or ((ref.path,) if ref.path is not None else ()):
                self.catalog_sync.verify_source(path)

    def submit(self, data: object) -> BuildJob:
        """Validate a recipe submission and queue it as a build.

        Raises :class:`~fontalloy_core.errors.RecipeError` for a body
        that is not the recipe schema (the caller maps that to a 400
        response) — validation is synchronous so malformed submissions
        never occupy the queue.
        """
        recipe = parse_recipe(data, self.recipe_root)
        self.verify_inputs(recipe)
        job = BuildJob(id=uuid.uuid4().hex, recipe=recipe)
        with self.lock:
            self.jobs[job.id] = job
        self._queue.put(job)
        return job

    def precedence_resolve(self, data: object) -> dict[str, Any]:
        """Resolve one precedence request (ticket #28) to its document.

        Synchronous by measurement (see
        :mod:`fontalloy_core.precedence_api`): the walk is the same one
        the build pipeline's resolving stage performs, and at
        visible-universe scale it answers in a few seconds while the
        threaded server keeps every other endpoint live. Raises
        :class:`~fontalloy_core.errors.FontAlloyError` for a malformed
        request or an unresolvable font reference (the caller maps that
        to a 400 response).
        """
        return resolve_document(
            data,
            root=self.recipe_root,
            manifest=self.options.manifest,
            scans=self.local_fonts,
            catalog=self.family_docs,
            preview_bases=self.preview_bases,
        )

    def queue_position(self, job: BuildJob) -> int | None:
        """1-based position among the queued builds, None once running."""
        with self.lock:
            position = 0
            for candidate in self.jobs.values():
                if candidate.status != "queued":
                    continue
                position += 1
                if candidate.id == job.id:
                    return position
        return None

    # -- cancellation ------------------------------------------------------

    def cancel_job(self, job: BuildJob) -> bool:
        """Stop a build (round 19): arm its flag, and when it has not
        started yet, retire it on the spot.

        Idempotent and settle-safe: a job already done, failed, or
        cancelled is a no-op (returns False); a queued job lands
        ``cancelled`` immediately — the worker later dequeues it and
        skips it before any scratch exists; a running job keeps its
        status until the pipeline's next cancellation point (stage
        boundary or loop cadence) raises, at which point the worker
        lands ``cancelled`` and frees itself for the next queued build.
        Returns True when this call actually moved the job towards
        cancellation.
        """
        with self.lock:
            if job.status in ("done", "failed", "cancelled"):
                return False
            job.cancel.set()
            if job.status == "queued":
                job.status = "cancelled"
                job.finished_at = _now()
                return True
            return True

    # -- worker side -------------------------------------------------------

    def next_job(self, timeout: float) -> BuildJob | None:
        """The next queued build, or None on timeout/stop."""
        if self.stop.is_set():
            return None
        try:
            return self._queue.get(timeout=timeout)
        except queue.Empty:
            return None

    def scratch_for(self, job: BuildJob) -> Path:
        """The private scratch directory one build writes into."""
        build_dir = self.build_root / f"build-{job.id}"
        build_dir.mkdir(parents=True, exist_ok=True)
        with self.lock:
            self._created_dirs.add(build_dir)
        return build_dir

    def mark(self, job: BuildJob, **fields: Any) -> None:
        with self.lock:
            for name, value in fields.items():
                setattr(job, name, value)

    def progress_of(self, job: BuildJob):
        """The stage callback handed to the build pipeline.

        Carries the stage's live ``facts`` (round 13, owner item 5) onto
        the job — a stage entry without facts clears the previous
        stage's, so the document's ``facts`` always describes the
        document's ``stage``. Doubles as the cooperative shutdown point:
        a build between stages aborts the moment shutdown is requested,
        so no half-written artifact outlives the service.
        """

        def progress(stage: str, facts: dict[str, Any] | None = None) -> None:
            if self.stop.is_set():
                raise _BuildAborted()
            self.mark(job, stage=stage, facts=facts)

        return progress

    def prune(self) -> None:
        """Keep only the newest finished builds (and their artifacts)."""
        with self.lock:
            finished = [
                candidate
                for candidate in self.jobs.values()
                if candidate.status in ("done", "failed", "cancelled")
            ]
            surplus = finished[: max(len(finished) - self.options.keep_builds, 0)]
            for candidate in surplus:
                self.jobs.pop(candidate.id, None)
        for candidate in surplus:
            self._remove_dir(candidate.build_dir)

    def drop_scratch(self, job: BuildJob) -> None:
        """Remove one job's scratch directory (a cancelled build keeps
        no half-written artifact) and forget it."""
        with self.lock:
            build_dir = job.build_dir
            job.build_dir = None
            if build_dir is not None:
                self._created_dirs.discard(build_dir)
        self._remove_dir(build_dir)

    def cleanup(self) -> None:
        """Stop background scans before removing the service's scratch files."""
        self.stop.set()
        with self.lock:
            scans = (self._system_thread, self._fonts_thread)
            dirs = list(self._created_dirs)
            self._created_dirs.clear()
        self.worker_requests.drain()
        for scan in scans:
            if scan is not None:
                scan.join(timeout=5)
        for path in dirs:
            self._remove_dir(path)
        if self._owns_root:
            shutil.rmtree(self.build_root, ignore_errors=True)

    @staticmethod
    def _remove_dir(path: Path | None) -> None:
        if path is not None:
            shutil.rmtree(path, ignore_errors=True)

    # -- documents ---------------------------------------------------------

    def job_document(self, job: BuildJob) -> dict[str, Any]:
        """The status/stage/artifact document of one build."""
        with self.lock:
            snapshot = {
                field: getattr(job, field)
                for field in (
                    "status",
                    "stage",
                    "facts",
                    "started_at",
                    "finished_at",
                    "error",
                    "font_size",
                    "font_sha256",
                )
            }
            font_path, report_path = job.font_path, job.report_path
        document: dict[str, Any] = {
            "id": job.id,
            "format": job.format,
            "submitted_at": job.submitted_at,
            "queue_position": self.queue_position(job),
            "href": f"/builds/{job.id}",
            "font": None,
            "report": None,
            **snapshot,
        }
        if snapshot["status"] == "done" and font_path is not None:
            document["font"] = {
                "filename": font_path.name,
                "size": snapshot["font_size"],
                "sha256": snapshot["font_sha256"],
            }
            if job.preview_index is not None:
                document["font"]["preview_index"] = job.preview_index
            if report_path is not None:
                document["report"] = {"filename": report_path.name}
        document.pop("font_size")
        document.pop("font_sha256")
        return document

    def _refresh_manifest_catalog(self) -> None:
        """Ticket #43: pick up a (re)materialized manifest without a
        restart — one stat per /catalog request (the launch-check
        discipline), reload only when the file's mtime moved."""
        path = self.options.manifest
        if path is None:
            return
        try:
            mtime = Path(path).stat().st_mtime
        except OSError:
            return
        if mtime != self._catalog_mtime:
            self._catalog_mtime = mtime
            self.catalog = self._load_catalog(path)

    def catalog_document(self) -> dict[str, Any]:
        """The manifest's families, grouped one entry per family."""
        self._refresh_manifest_catalog()
        families: list[dict[str, Any]] = []
        if self.catalog is not None:
            grouped: dict[str, list[dict[str, Any]]] = {}
            for entry in self.catalog.entries:
                grouped.setdefault(entry.family, []).append(
                    {
                        "variant": entry.variant,
                        "version": entry.version,
                        "file": entry.file,
                        "sha256": entry.sha256,
                        "license_spdx": entry.license_spdx,
                        "rfn": entry.rfn,
                        "rfn_names": list(entry.rfn_names),
                    }
                )
            families = [
                {"family": name, "variants": variants}
                for name, variants in grouped.items()
            ]
        return {
            "manifest": str(self.catalog.manifest_path)
            if self.catalog is not None
            else None,
            "families": families,
        }

    def _ensure_system_scan_started(self) -> None:
        """Start the scan thread at most once, at the first touch."""
        if not self.stop.is_set() and self._system_thread is None and self._system_dirs:
            self._system_thread = threading.Thread(
                target=self._scan_system_fonts, name="system-fonts", daemon=True
            )
            self._system_thread.start()

    def _scan_system_fonts(self) -> None:
        """The background scan (daemon thread; see __init__)."""
        previous = (
            load_cache(self._system_cache_file)
            if self._system_cache_file is not None
            else None
        )
        result = scan_system_fonts(
            self._system_dirs,
            previous=previous,
            cache_file=self._system_cache_file,
            stop=self.stop,
        )
        if self.stop.is_set():
            return
        with self.lock:
            self._system_result = result
            self._system_ready = True

    def system_fonts_document(self) -> dict[str, Any]:
        """The enumeration snapshot: ``ready`` false until it lands.

        Never scans, never blocks on the scanning thread — an
        in-flight scan means ``{"ready": false, faces: []}`` and the
        GUI retries. Ticket #34: the document GROUPS the scan
        (``families``, representative first, flags riding actual
        coverage — the semantics the frontend used to compute
        page-side) and every face carries its byte-source ``href``.
        """
        with self.lock:
            self._ensure_system_scan_started()
            ready = self._system_ready
            result = self._system_result
        faces = result.faces if result else ()

        def _face_doc(face: Any) -> dict[str, Any]:
            assert result is not None
            return {
                "path": str(face.path),
                "file": face.file,
                "face": face.face,
                "family": face.family,
                "subfamily": face.subfamily,
                "weight": face.weight,
                "italic": face.italic,
                "latin": face.latin,
                "cjk": face.cjk,
                # Ticket #36: the counters' data, same compressed shape
                # as the family-document faces' coverage intervals.
                "intervals": [
                    [start, end] for start, end in face.intervals
                ],
                "href": face_href(face.path, face.face, result.fingerprints[str(face.path)]),
            }

        return {
            "dirs": [str(directory) for directory in self._system_dirs],
            "ready": ready,
            "faces": [_face_doc(face) for face in faces],
            "families": [
                {
                    "family": family.family,
                    "latin": family.latin,
                    "cjk": family.cjk,
                    "representative": _face_doc(family.representative),
                    "faces": [_face_doc(face) for face in family.faces],
                }
                for family in group_system_families(faces)
            ],
        }

    def system_face_source(
        self, raw_path: object, face_index: object
    ) -> tuple[Path, str, int] | None:
        """One scanned system face's (path, ETag, file face count).

        Ticket #34's byte-source gate: the path must be one the scan
        itself recorded and the index one of that file's faces — the
        endpoint is a byte source for faces the enumeration showed,
        never a general file reader. The ETag is the scan's own
        fingerprint of the file plus the face index, so cache truth
        and scan truth are one string.
        """
        if not isinstance(raw_path, str):
            return None
        if isinstance(face_index, bool) or not isinstance(face_index, int):
            return None
        if face_index < 0 or not Path(raw_path).is_absolute():
            return None
        wanted = Path(raw_path)
        with self.lock:
            if self._system_result is None:
                return None
            indices = [
                face.face
                for face in self._system_result.faces
                if face.path == wanted
            ]
            fingerprint = self._system_result.fingerprints.get(str(wanted))
        if not indices or face_index not in indices:
            return None
        if fingerprint is None:
            return None
        try:
            stat = wanted.stat()
        except OSError:
            return None
        if fingerprint != (stat.st_size, stat.st_mtime_ns):
            return None
        return wanted, face_etag(fingerprint, face_index), len(indices)

    def _ensure_fonts_scan_started(self) -> None:
        """Start the scan thread at most once, at the first touch."""
        if not self.stop.is_set() and self._fonts_thread is None and self.options.font_dirs:
            self._fonts_wake = threading.Event()
            self._fonts_wake.set()  # the first scan runs immediately
            self._fonts_thread = threading.Thread(
                target=self._fonts_scan_loop, name="fonts-scan", daemon=True
            )
            self._fonts_thread.start()

    def _fonts_scan_loop(self) -> None:
        """Scan, then park until drift or shutdown wakes the thread."""
        while not self.stop.is_set():
            if self._fonts_wake is not None:
                self._fonts_wake.clear()
            self._scan_fonts_once()
            while not self.stop.wait(0.2):
                if self._fonts_wake is not None and self._fonts_wake.is_set():
                    break

    def _scan_fonts_once(self) -> None:
        """One incremental pass (daemon thread; loads the disk cache)."""
        previous = (
            load_fonts_cache(self._fonts_cache_file)
            if self._fonts_cache_file is not None
            else None
        )
        result = scan_font_dirs(
            self.options.font_dirs,
            previous=previous,
            cache_file=self._fonts_cache_file,
            stop=self.stop,
        )
        if self.stop.is_set():
            return
        with self.lock:
            self._fonts_result = result
            self._fonts_ready = True

    def fonts_document(self) -> dict[str, Any]:
        """The configured local directories, scanned into families.

        Snapshot-only (spec #25 review P1-1): the scan runs on the
        background thread this starts at the first touch, backed by the
        disk fingerprint cache, and a request serves the last landed
        result — ``ready`` false with empty families until the first
        scan lands. The handler itself never parses: all it does
        beyond reading the snapshot is a stat walk of the directories
        that arms a background rescan when the fingerprints drift, so a
        downloader adding fonts while the service runs lands on a
        subsequent request. Files fontTools cannot read are skipped
        and reported, not fatal: a stray file in a user directory must
        not take the enumeration down.

        The scan descends ONE level into subdirectories (round 14): the
        layouts a real consumer points ``--font-dir`` at nest their font
        files there — the fetched catalog extracts each archive's faces
        into ``<fonts>/<archive stem>/`` (and the materializer's
        ``fonts/`` layout likewise). A flat ``glob("*")`` lists none of
        those faces, so the GUI's weight-slot selection had no face data
        for family picks. The descent is bounded at one level exactly
        like the dev catalog's scan of the same layouts; deeper trees
        are not wandered. (An earlier revision mentioned a
        ``catalog/families`` shell layout — that was the deleted
        frontend storage layer, dead since 8849488 and removed from
        real catalogs in the r31v3 cleanup.)
        """
        with self.lock:
            self._ensure_fonts_scan_started()
            ready = self._fonts_ready
            result = self._fonts_result
        if result is not None and fingerprints_of(self.options.font_dirs) != (
            result.fingerprints
        ):
            # Drift: the directories changed since the scan — wake the
            # background thread (never parse here).
            if self._fonts_wake is not None:
                self._fonts_wake.set()
        faces = result.faces if result is not None else ()
        skipped = result.skipped if result is not None else ()
        return {
            "directories": [str(path) for path in self.options.font_dirs],
            "ready": ready,
            "families": [
                {
                    "name": family.name,
                    "faces": [_face_document(face) for face in family.faces],
                }
                for family in aggregate_families(faces)
            ],
            "skipped": [path.name for path in skipped],
        }


def _face_document(face: Any) -> dict[str, Any]:
    return {
        "path": str(face.path),
        "face_index": face.face_index,
        "family": face.family,
        "subfamily": face.subfamily,
        "weight": face.weight,
        "italic": face.italic,
        "variable": face.variable,
    }


def _path_segment(raw: str) -> str:
    """One decoded path-segment capture.

    ``urlparse().path`` keeps the request's percent-encoding, and the
    route regexes match that still-encoded text — a family or file name
    with a space or any non-ASCII byte arrives as ``%20``/``%XX`` and
    would miss the release lookup (a silent 404). Decoding happens AFTER
    the segment boundary match, and the decoded strings only ever
    compare against the release document's own names (never join a
    path), so encoded traversal shapes gain nothing.
    """
    return urllib.parse.unquote(raw)


class _BuildWorker(threading.Thread):
    """Runs the queued builds, one at a time, until stopped."""

    def __init__(self, state: ServeState):
        super().__init__(name="fontalloy-build-worker", daemon=True)
        self._state = state

    def run(self) -> None:
        state = self._state
        while not state.stop.is_set():
            job = state.next_job(timeout=0.2)
            if job is None:
                continue
            self._run_job(job)

    def _run_job(self, job: BuildJob) -> None:
        state = self._state
        # Round 19: a job cancelled while queued never starts — no
        # running transition, no scratch, nothing for the worker to do
        # but move on to the next queued build.
        with state.lock:
            if job.status == "cancelled":
                return
            # Claim the job in the same critical section as the cancellation
            # check. Verifying the selected files is part of loading them.
            job.status = "running"
            job.started_at = _now()
            job.stage = "loading"
        try:
            state.verify_inputs(job.recipe)
            job.build_dir = state.scratch_for(job)
            result = build_recipe(
                job.recipe,
                job.font_path,
                report_path=job.report_path,
                # Catalog-family references in submissions resolve
                # against the serve process's configured manifest.
                manifest=state.options.manifest,
                progress=state.progress_of(job),
                # Round 19: the cooperative-cancel seam. The predicate
                # reads the job's own flag (never the service-wide stop,
                # which the progress callback owns).
                cancelled=job.cancel.is_set,
            )
            face_count = len(result.report.faces)
            # This is an output slot. Several slots can share a base face.
            preview_index = preview_slot_index([
                (slot.weight, slot.italic) for slot in result.report.weights
            ]) if face_count > 1 else None
            del result  # The idle worker must not retain the full provenance table.
            # Artifact facts are computed once at completion — polling a
            # done build must not re-hash the font on every request.
            font_path = job.font_path
            state.mark(
                job,
                status="done",
                stage="done",
                finished_at=_now(),
                font_size=font_path.stat().st_size,
                face_count=face_count,
                preview_index=preview_index,
                font_sha256=file_sha256(font_path),
            )
        except _BuildAborted:
            # Shutdown interrupted the build: nothing is recorded — the
            # process is exiting and the scratch is removed on the way out.
            return
        except BuildCancelled:
            # Round 19: the consumer cancelled the build. It lands as
            # its own outcome — never failed, no error text — with no
            # artifact: the scratch (and any half-written bytes in it)
            # goes away and the worker is free for the next queued job.
            state.drop_scratch(job)
            state.mark(
                job,
                status="cancelled",
                finished_at=_now(),
                facts=None,
            )
        except FontAlloyError as exc:
            state.mark(
                job, status="failed", error=str(exc), finished_at=_now()
            )
        except Exception as exc:  # a broken build must never kill the worker
            state.mark(
                job,
                status="failed",
                error=f"unexpected build failure: {exc!r}",
                finished_at=_now(),
            )
        finally:
            state.prune()


class _ServeHTTPServer(ThreadingHTTPServer):
    """A threading HTTP server pinned to the loopback interface."""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, options: ServeOptions, state: ServeState):
        # BIND_ADDRESS is the whole security posture: the socket can
        # only ever exist on 127.0.0.1 — no flag can widen it.
        super().__init__((BIND_ADDRESS, options.port), _ServeHandler)
        self.state = state
        self.state.port = self.server_address[1]


class _MethodRejected(Exception):
    """The handler has sent 405 and must not run the endpoint."""


class _ServeHandler(BaseHTTPRequestHandler):
    """Routing, CORS, and JSON bodies for the serve contract."""

    protocol_version = "HTTP/1.1"
    server_version = "fontalloy-serve"
    timeout = 60  # reap idle keep-alive connections

    @property
    def state(self) -> ServeState:
        return self.server.state  # type: ignore[attr-defined]

    # -- plumbing ----------------------------------------------------------

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        """Stay quiet on stderr — stdout carries only the ready URL."""

    def handle_one_request(self) -> None:
        try:
            super().handle_one_request()
        except _MethodRejected:
            # A rejected request can still have an unread body.
            self.close_connection = True
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            # Closing a preview can interrupt a font stream or a status poll.
            self.close_connection = True

    def _cors_headers(self) -> dict[str, str]:
        origin = self.headers.get("Origin")
        if origin is not None and origin in self.state.options.allow_origins:
            return {
                "Access-Control-Allow-Origin": origin,
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type",
                "Access-Control-Max-Age": "600",
                "Vary": "Origin",
            }
        return {}

    def _send(
        self,
        status: int,
        body: bytes = b"",
        content_type: str = "application/json; charset=utf-8",
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        for name, value in {**self._cors_headers(), **(extra_headers or {})}.items():
            self.send_header(name, value)
        if status != 204:
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if status != 204 and body:
            self.wfile.write(body)

    def _send_json(self, document: Any, status: int = 200, **kwargs: Any) -> None:
        self._send(
            status,
            json.dumps(document, ensure_ascii=False).encode("utf-8"),
            **kwargs,
        )

    def _send_error(self, status: int, message: str, **kwargs: Any) -> None:
        self._send_json({"error": message}, status=status, **kwargs)

    # -- methods -----------------------------------------------------------

    def do_OPTIONS(self) -> None:  # noqa: N802
        origin = self.headers.get("Origin")
        if origin is not None and origin not in self.state.options.allow_origins:
            # A disallowed origin's preflight is rejected outright — the
            # browser never sends the actual cross-origin request.
            self._send_error(403, f"origin {origin!r} is not allowed")
            return
        self._send(204)

    def do_GET(self) -> None:  # noqa: N802
        self._route("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._route("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._route("PUT")

    def do_DELETE(self) -> None:  # noqa: N802
        self._route("DELETE")

    def do_PATCH(self) -> None:  # noqa: N802
        self._route("PATCH")

    # -- routing -----------------------------------------------------------

    def _route(self, method: str) -> None:
        path = urllib.parse.urlparse(self.path).path
        state = self.state

        if path == "/health":
            self._require_methods(method, ("GET",))
            self._send_json(_health_document(state))
        elif path == "/catalog":
            self._require_methods(method, ("GET",))
            self._send_json(state.catalog_document())
        elif path == "/catalog/status":
            self._require_methods(method, ("GET",))
            self._send_json(state.catalog_sync.status_document())
        elif path == "/catalog/scope":
            self._require_methods(method, ("POST",))
            self._set_catalog_scope()
        elif path == "/catalog/sync":
            self._require_methods(method, ("POST",))
            # The handler only arms the sync thread; the run itself is
            # polled through /catalog/status (a handler must never wait
            # on catalog work — the round-25 starvation lesson).
            state.catalog_sync.request_sync()
            self._send_json(state.catalog_sync.status_document(), status=202)
        elif path == "/catalog/families":
            self._require_methods(method, ("GET",))
            self._send_json(state.family_docs.documents())
        elif path == "/catalog/stars":
            self._require_methods(method, ("GET",))
            self._send_json(state.stars.document())
        elif path == "/fonts":
            self._require_methods(method, ("GET",))
            self._send_json(state.fonts_document())
        elif path == "/local-fonts":
            self._require_methods(method, ("POST",))
            self._local_scan()
        elif path == "/local-fonts/upload":
            self._require_methods(method, ("POST",))
            self._local_upload()
        elif path == "/local-fonts/face":
            self._require_methods(method, ("GET",))
            self._local_face()
        elif path == "/system-fonts":
            self._require_methods(method, ("GET",))
            self._send_json(state.system_fonts_document())
        elif path == "/system-fonts/file":
            self._require_methods(method, ("GET",))
            self._system_face()
        elif path == "/precedence-resolve":
            self._require_methods(method, ("POST",))
            self._precedence_resolve()
        elif path == "/builds":
            self._require_methods(method, ("GET", "POST"))
            if method == "POST":
                self._submit_build()
            else:
                self._send_json(
                    {
                        "builds": [
                            state.job_document(job) for job in self._jobs()
                        ]
                    }
                )
        else:
            preview = re.fullmatch(r"/catalog/families/([^/]+)/preview", path)
            face = re.fullmatch(r"/catalog/faces/([^/]+)/([^/]+)", path)
            detail = re.fullmatch(r"/builds/([^/]+)", path)
            cancel = re.fullmatch(r"/builds/([^/]+)/cancel", path)
            artifact = re.fullmatch(r"/builds/([^/]+)/(font|report)", path)
            copy = re.fullmatch(r"/builds/([^/]+)/faces/([0-9]{1,5})(/font)?", path)
            fetch = re.fullmatch(r"/catalog/families/([^/]+)/(fetch|cancel)", path)
            if fetch is not None:
                self._require_methods(method, ("POST",))
                self._fetch_catalog_family(
                    _path_segment(fetch.group(1)), cancel=fetch.group(2) == "cancel"
                )
            elif preview is not None:
                self._require_methods(method, ("GET",))
                self._catalog_preview(_path_segment(preview.group(1)))
            elif face is not None:
                self._require_methods(method, ("GET",))
                self._catalog_face(
                    _path_segment(face.group(1)), _path_segment(face.group(2))
                )
            elif detail is not None:
                self._require_methods(method, ("GET",))
                self._build_detail(detail.group(1))
            elif cancel is not None:
                self._require_methods(method, ("POST",))
                self._cancel_build(cancel.group(1))
            elif copy is not None:
                download = copy.group(3) is not None
                self._require_methods(method, ("GET" if download else "POST",))
                self._build_face(copy.group(1), int(copy.group(2)), download=download)
            elif artifact is not None:
                self._require_methods(method, ("GET",))
                self._build_artifact(artifact.group(1), artifact.group(2))
            else:
                self._send_error(404, f"no such endpoint: {path}")

    def _require_methods(self, method: str, allowed: tuple[str, ...]) -> None:
        if method not in allowed:
            self._send_error(
                405,
                f"method {method} is not allowed here "
                f"(allows: {', '.join(allowed)})",
                extra_headers={"Allow": ", ".join(allowed), "Connection": "close"},
            )
            raise _MethodRejected

    def _content_length(self) -> int | None:
        """The request's Content-Length, or None when it is not a length.

        Spec #25 review P2-5: ``int(header)`` on a garbage value used to
        raise inside the handler (a crashed thread, a connection closed
        without a response). The helper treats a missing header as 0 and
        anything non-numeric or negative as None — the caller answers a
        400 in the JSON error shape, never reads the body, and closes
        the connection (the stream cannot be resynced against a bogus
        length).
        """
        raw = self.headers.get("Content-Length")
        if raw is None:
            return 0
        try:
            length = int(raw.strip())
        except ValueError:
            return None
        return length if length >= 0 else None

    def _reject_malformed_length(self) -> None:
        """The 400 for a Content-Length that is not a number."""
        self._send_error(
            400,
            "the Content-Length header is not a valid length: "
            f"{self.headers.get('Content-Length')!r}",
            extra_headers={"Connection": "close"},
        )

    def _jobs(self) -> list[BuildJob]:
        with self.state.lock:
            return list(self.state.jobs.values())

    def _find_job(self, build_id: str) -> BuildJob | None:
        with self.state.lock:
            return self.state.jobs.get(build_id)

    def _submit_build(self) -> None:
        length = self._content_length()
        if length is None:
            self._reject_malformed_length()
            return
        if length > MAX_BODY_BYTES:
            self._send_error(413, "submission body exceeds the size limit")
            return
        raw = self.rfile.read(length) if length else b""
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._send_error(400, f"submission is not valid JSON: {exc}")
            return
        try:
            job = self.state.submit(data)
        except FontAlloyError as exc:  # recipe schema violations -> RecipeError
            self._send_error(400, str(exc))
            return
        document = self.state.job_document(job)
        self._send_json(
            {"id": job.id, "status": document["status"], "href": document["href"]},
            status=202,
            extra_headers={"Location": document["href"]},
        )

    def _precedence_resolve(self) -> None:
        """``POST /precedence-resolve`` (ticket #28): the effective table.

        A malformed body, an invalid rule set, or an unresolvable font
        reference is a synchronous 400 — the resolve never queues, so
        there is nothing to poll and no partial state to clean up.
        """
        length = self._content_length()
        if length is None:
            self._reject_malformed_length()
            return
        if length > MAX_BODY_BYTES:
            self._send_error(413, "submission body exceeds the size limit")
            return
        raw = self.rfile.read(length) if length else b""
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._send_error(400, f"submission is not valid JSON: {exc}")
            return
        try:
            with self.state.worker_requests.track():
                document = self.state.precedence_resolve(data)
        except FontAlloyError as exc:
            self._send_error(400, str(exc))
            return
        self._send_json(document)

    def _system_face(self) -> None:
        """``GET /system-fonts/file?path=…&index=N`` (ticket #34): one
        scanned system face's bytes by URL — the byte source the
        enumeration's own ``href`` fields point at.

        A plain font streams its exact disk bytes; a collection face
        serves its EXTRACTED standalone sfnt (the same server-side
        surgery the local-font face endpoint performs), so the page
        never receives the collection blob. Only (path, index) pairs
        the scan recorded are servable; the index is required.
        """
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        target = query.get("path", [None])[0]
        index = query.get("index", [None])[0]
        if target is None or index is None:
            self._send_error(400, "the file endpoint needs ?path= and ?index=")
            return
        try:
            face_index = int(index)
        except ValueError:
            self._send_error(400, f"index must be an integer: {index!r}")
            return
        source = self.state.system_face_source(target, face_index)
        if source is None or ("v" in query and query["v"] != [source[1]]):
            self._send_error(
                404, f"not a scanned system font face: {target}#{index}"
            )
            return
        self._scanned_face(*source, face_index, query)

    def _local_scan(self) -> None:
        """``POST /local-fonts`` (ticket #31): paths in, family documents
        out — the same document shape as ``GET /catalog/families``, TTCs
        expanded server-side, one face per (weight, style) slot, side-cut
        drops stated. A malformed body or a rejected path (relative,
        missing, not a font) is a synchronous 400 naming every offender;
        a readable-but-invalid font file is never fatal — it rides the
        response's ``skipped`` list while its siblings still scan."""
        length = self._content_length()
        if length is None:
            self._reject_malformed_length()
            return
        if length > MAX_BODY_BYTES:
            self._send_error(413, "submission body exceeds the size limit")
            return
        raw = self.rfile.read(length) if length else b""
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._send_error(400, f"submission is not valid JSON: {exc}")
            return
        try:
            with self.state.worker_requests.track():
                document = self.state.local_fonts.scan_document(data)
        except FontAlloyError as exc:
            self._send_error(400, str(exc))
            return
        self._send_json(document)

    def _local_upload(self) -> None:
        """``POST /local-fonts/upload?filename=…`` (ticket #36): the
        browser fallback's byte-free font load.

        The plain-browser file input has no absolute paths to hand the
        path-based scan, so the page UPLOADS the File object itself:
        the raw request body (any content type) streams into a
        serve-owned scratch file in bounded chunks — never buffered
        whole in the handler — and the SAME scan pipeline that serves
        ``POST /local-fonts`` answers with family documents whose face
        ``href`` points at the scratch copy. The filename rides the
        query string and must be a bare font-suffixed name (no path
        separators — the scratch directory decides where the bytes
        land, never the client).
        """
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        raw_name = query.get("filename", [None])[0]
        if raw_name is None or not raw_name.strip():
            self._send_error(
                400, "the upload endpoint needs a non-empty ?filename="
            )
            return
        name = raw_name.strip()
        if "/" in name or "\\" in name or name in (".", ".."):
            self._send_error(
                400,
                f"the upload filename must be a bare file name: {raw_name!r}",
            )
            return
        if Path(name).suffix.lower() not in _FONT_SUFFIXES:
            self._send_error(
                400,
                f"the upload filename is not a font file (expected one of "
                f"{', '.join(sorted(_FONT_SUFFIXES))}): {name}",
            )
            return
        length = self._content_length()
        if length is None:
            self._reject_malformed_length()
            return
        if length <= 0:
            self._send_error(400, "the upload body is empty")
            return
        if length > MAX_UPLOAD_BYTES:
            self._send_error(413, "the uploaded file exceeds the size limit")
            return
        target = self.state.upload_scratch() / f"{uuid.uuid4().hex}-{name}"
        try:
            with open(target, "wb") as stream:
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(_STREAM_CHUNK, remaining))
                    if not chunk:
                        break  # a truncated body: the scan below reports it
                    stream.write(chunk)
                    remaining -= len(chunk)
        except OSError as exc:
            self._remove_quietly(target)
            self._send_error(500, f"the upload could not be stored: {exc}")
            return
        try:
            with self.state.worker_requests.track():
                document = self.state.local_fonts.scan_document({"paths": [str(target)]})
        except FontAlloyError as exc:
            self._remove_quietly(target)
            self._send_error(400, str(exc))
            return
        self._send_json(document)

    @staticmethod
    def _remove_quietly(path: Path) -> None:
        """Best-effort scratch cleanup on a rejected upload."""
        try:
            path.unlink()
        except OSError:
            pass

    def _local_face(self) -> None:
        """``GET /local-fonts/face?path=…&index=N`` (ticket #31): one
        scanned local face's bytes by URL.

        Only (path, face index) pairs a scan kept are servable, and only
        while the file's (mtime, size) identity still matches the scan —
        the same never-a-general-file-reader posture as the catalog and
        system-font byte sources. A plain font streams its exact disk
        bytes; a collection face serves its EXTRACTED standalone sfnt
        (the server-side successor of the frontend's ttc.ts surgery),
        so the page never receives the collection blob. The ETag is the
        scan's own identity (mtime, size, face). New clients receive it
        in the URL too, so immutable caching survives in-place rebuilds."""
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        target = query.get("path", [None])[0]
        index = query.get("index", [None])[0]
        if target is None or index is None:
            self._send_error(400, "the face endpoint needs ?path= and ?index=")
            return
        try:
            face_index = int(index)
        except ValueError:
            self._send_error(400, f"index must be an integer: {index!r}")
            return
        source = self.state.local_fonts.face_source(target, face_index)
        if source is None or ("v" in query and query["v"] != [source[1]]):
            self._send_error(
                404, f"not a scanned local font face: {target}#{index}"
            )
            return
        self._scanned_face(*source, face_index, query)

    def _scanned_face(
        self, path: Path, etag: str, face_count: int, face_index: int,
        query: dict[str, list[str]],
    ) -> None:
        if "graft" in query:
            self._graft_preview(path, face_index, etag, query)
            return
        if face_count == 1 and path.suffix.lower() not in (".ttc", ".otc"):
            # A plain font file: the exact bytes off disk, streamed.
            self._send_font_file(
                path,
                FONT_CONTENT_TYPES.get(
                    path.suffix.lower().lstrip("."), "application/octet-stream"
                ),
                etag=etag,
            )
            return
        self._web_face(path, face_index, etag, woff=query.get("webfont") == ["woff"])

    def _web_face(self, path: Path, index: int, etag: str, *, woff: bool) -> None:
        """Stream one browser face from a disposable, quota-limited worker."""
        from fontalloy_core.preview_raster import prepare_web_face

        headers = self._font_headers(f"{etag}-woff" if woff else etag)
        if headers is None:
            return
        with (
            self.state.worker_requests.track(),
            tempfile.TemporaryDirectory(prefix="fontalloy-web-face-") as folder,
        ):
            try:
                target = prepare_web_face(path, index, Path(folder), woff=woff)
            except FontAlloyError:
                target = None
            if target is None:
                self._send_error(404, f"face is no longer readable: {path.name}")
                return
            self._write_streamed(target, FONT_CONTENT_TYPES[target.suffix[1:]], headers)

    def _graft_preview(
        self, path: Path, index: int, etag: str, query: dict[str, list[str]]
    ) -> None:
        """Only reached after the ordinary source and face checks."""
        from fontalloy_core.preview_raster import (
            autohint_context, parse_chars, parse_profile, parse_size, prepare_preview,
        )

        graft = query["graft"][0]
        profile, separator, token = graft.partition("~")
        selection = query.get("chars", [""])[0]
        try:
            parse_profile(profile)
            base = self.state.preview_bases.resolve(token) if separator else None
            chars = parse_chars(selection)
            size = parse_size(
                query.get("em", [""])[0], query.get("scale", [""])[0], chars,
                query.get("grid", [""])[0],
            )
        except ValueError:
            self._send_error(400, "invalid preview raster settings")
            return
        if query.get("context") == ["autohint"]:
            chars = autohint_context(chars)
        key = hashlib.sha256(f"{graft}:{chars}:{size}".encode()).hexdigest()
        with (
            self.state.worker_requests.track(),
            tempfile.TemporaryDirectory(prefix="fontalloy-preview-") as folder,
        ):
            target = Path(folder) / "preview.sfnt"
            try:
                ready = prepare_preview(path, index, profile, chars, target, size=size, base=base)
            except FontAlloyError:
                ready = False
            if not ready:
                self._send_error(422, f"cannot prepare preview for {path.name}")
                return
            self._send_font_file(target, "font/ttf", etag=f"{etag}-graft-{key}")

    def _build_detail(self, build_id: str) -> None:
        job = self._find_job(build_id)
        if job is None:
            self._send_error(404, f"no such build: {build_id}")
            return
        self._send_json(self.state.job_document(job))

    def _cancel_build(self, build_id: str) -> None:
        """``POST /builds/{id}/cancel`` (round 19): really stop a build.

        Idempotent; a settled build is a 200 no-op, an unknown id is a
        404. The response is the job document — its ``status`` says
        where the cancellation stands (``cancelled`` once it landed).
        """
        job = self._find_job(build_id)
        if job is None:
            self._send_error(404, f"no such build: {build_id}")
            return
        self.state.cancel_job(job)
        self._send_json(self.state.job_document(job))

    def _build_face(self, build_id: str, index: int, *, download: bool) -> None:
        """Prepare or stream one actual output member, never a new merge.

        Only the finished TTC's slot order is meaningful here. Two weights
        may share a base index and still have different Chinese glyphs.
        """
        from fontalloy_core.preview_raster import prepare_web_face

        if not download and not self._drain_action_body():
            return
        job = self._find_job(build_id)
        if job is None or job.format != "ttc" or index >= job.face_count:
            self._send_error(404, "no such output face")
            return
        path = job.font_path
        if job.status != "done" or path is None or not path.is_file():
            self._send_error(404, "the output collection is unavailable")
            return
        with job.copy_lock:
            copy = job.face_copies.get(index)
            if copy is not None:
                # Browser downloads cannot rely on the native save check.
                # Recreate a missing or altered derivative only on POST.
                try:
                    valid = file_sha256(copy[0]) == copy[1]
                except OSError:
                    valid = False
                if not valid:
                    del job.face_copies[index]
                    if download:
                        self._send_error(409, "the prepared output face changed")
                        return
                    copy = None
            if copy is None and not download:
                try:
                    if file_sha256(path) != job.font_sha256:
                        self._send_error(409, "the output collection changed")
                        return
                    with (
                        self.state.worker_requests.track(),
                        tempfile.TemporaryDirectory(dir=path.parent) as folder,
                    ):
                        face = prepare_web_face(path, index, Path(folder), woff=False)
                        if face is None:
                            self._send_error(409, "could not prepare this output face")
                            return
                        target = path.with_suffix(f".face-{index}{face.suffix}")
                        copy = (target, file_sha256(face))
                        face.replace(target)
                        job.face_copies[index] = copy
                except (FontAlloyError, OSError):
                    self._send_error(409, "could not prepare this output face")
                    return
        if copy is None:
            self._send_error(404, "this output face has not been prepared")
            return
        target, digest = copy
        fmt = target.suffix[1:]
        if download:
            self._write_streamed(target, FONT_CONTENT_TYPES[fmt], {
                "Content-Disposition": f'attachment; filename="face-{index}.{fmt}"',
            })
        else:
            self._send_json({"sha256": digest, "format": fmt})

    def _build_artifact(self, build_id: str, kind: str) -> None:
        job = self._find_job(build_id)
        if job is None:
            self._send_error(404, f"no such build: {build_id}")
            return
        with self.state.lock:
            status = job.status
        if status != "done":
            self._send_error(409, f"build is not finished (status: {status})")
            return
        path = job.font_path if kind == "font" else job.report_path
        assert path is not None  # a done job always has scratch paths
        if kind == "font":
            content_type = FONT_CONTENT_TYPES.get(job.format, "application/octet-stream")
            extra = {
                "Content-Disposition": f'attachment; filename="{path.name}"'
            }
        else:
            content_type = "application/json; charset=utf-8"
            extra = {}
        # Spec #25 review P2-6: the artifact streams off disk in bounded
        # chunks — never read_bytes() whole inside the handler, exactly
        # like every other disk artifact the serve emits.
        self._write_streamed(path, content_type, extra)

    def _catalog_face(self, family: str, file: str) -> None:
        """``GET /catalog/faces/{family}/{file}``: one release-listed
        face's bytes (issue #38).

        Only files the release document lists are servable — the byte
        source behind the picker's face cards, never a general file
        reader (unlisted names and traversal shapes are plain 404s).
        The ETag is the face's release-pinned sha256, so the cache
        truth and the checksum truth are one string.
        """
        try:
            source = self.state.family_docs.face_source(family, file)
        except FontAlloyError as exc:
            self._send_error(409, str(exc))
            return
        if source is None:
            self._send_error(404, f"not a release-listed face: {family}/{file}")
            return
        path, sha256 = source
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        if "v" in query and query["v"] != [sha256]:
            self._send_error(404, f"outdated catalog face: {family}/{file}")
            return
        if path.suffix.lower() in (".ttc", ".otc") and "index" in query:
            try:
                index = int(query["index"][0])
                if index < 0:
                    raise ValueError
            except ValueError:
                self._send_error(404, f"unknown collection face: {family}/{file}")
                return
            self._scanned_face(path, f"{sha256}-{index}", 1, index, query)
            return
        if "graft" in query:
            self._graft_preview(path, 0, sha256, query)
            return
        if query.get("webfont") == ["woff"] and path.suffix.lower() in (".ttf", ".otf"):
            self._web_face(path, 0, sha256, woff=True)
            return
        self._send_font_file(
            path,
            FONT_CONTENT_TYPES.get(
                path.suffix.lower().lstrip("."), "application/octet-stream"
            ),
            etag=sha256,
        )

    def _set_catalog_scope(self) -> None:
        """POST /catalog/scope — the first-run/settings choice
        (ADR-0010). A "full" choice re-arms the sync right here (the
        download becomes visible in /catalog/status immediately); the
        reply carries the fresh status snapshot."""
        length = self._content_length()
        if length is None:
            self._reject_malformed_length()
            return
        raw = self.rfile.read(length) if length else b""
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._send_error(400, f"scope body is not valid JSON: {exc}")
            return
        mode = data.get("mode") if isinstance(data, dict) else None
        if not isinstance(mode, str):
            self._send_error(
                400, 'scope body must carry {"mode": "full" | "on-demand"}'
            )
            return
        error = self.state.catalog_sync.set_scope(mode)
        if error is not None:
            self._send_error(400, error)
            return
        if mode == "full":
            self.state.catalog_sync.request_sync(verify_hashes=False)
        self._send_json(self.state.catalog_sync.status_document())

    def _drain_action_body(self) -> bool:
        """Drain a bodyless action so keep-alive requests start on a clean boundary."""
        length = self._content_length()
        if length is None:
            self._reject_malformed_length()
            return False
        if length > MAX_BODY_BYTES:
            self._send_error(413, "action body exceeds the size limit")
            return False
        if length:
            self.rfile.read(length)
        return True

    def _fetch_catalog_family(self, family: str, *, cancel: bool = False) -> None:
        """POST /catalog/families/<family>/fetch — one family's bytes on
        demand (ADR-0010); the status feed streams the states. The
        request carries no body; anything a client insists on sending
        is drained anyway — an unread body poisons the connection's
        next request (the keep-alive contract)."""
        if not self._drain_action_body():
            return
        sync = self.state.catalog_sync
        status = sync.cancel_family_fetch(family) if cancel else sync.request_family_fetch(family)
        if status == 202:
            self._send_json({"family": family, "accepted": True}, status=202)
        elif status == 404:
            self._send_error(404, f"no such catalog family: {family}")
        else:
            self._send_error(409, f"{family} is not fetching" if cancel else f"{family} is already fetching")

    def _catalog_preview(self, family: str) -> None:
        """``GET /catalog/families/{family}/preview``: the family's tiny
        name-subset font (issue #38) — the artifact a picker row loads
        as its own FontFace. Served from the disk cache; the ETag is
        the subset's cache key (source checksum + names), so a name
        change means new bytes AND a new ETag."""
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        version = query.get("v", [None])[0]
        source = self.state.family_docs.preview_source(family, version=version)
        if source is None or ("v" in query and query["v"] != [source[1]]):
            self._send_error(404, f"no preview subset for family: {family}")
            return
        path, etag = source
        if isinstance(path, bytes):
            self._send_font_bytes(path, "font/ttf", etag=etag)
        else:
            self._send_font_file(path, "font/ttf", etag=etag or None)

    def _send_font_file(
        self, path: Path, content_type: str, etag: str | None = None
    ) -> None:
        """Stream one immutable disk artifact in bounded chunks — a face
        is never buffered whole inside a handler (:data:`_STREAM_CHUNK`).

        Cache truth rides the headers: ``immutable`` (the bytes behind
        an ETag never change — the release checksums and the preview
        cache keys pin them) and the ETag itself, so a matching
        ``If-None-Match`` revalidates to a 304 without reading the file.
        """
        headers = self._font_headers(etag)
        if headers is not None:
            self._write_streamed(path, content_type, headers)

    def _font_headers(self, etag: str | None) -> dict[str, str] | None:
        """Handle revalidation before starting a worker or opening a large file."""
        headers = {"Cache-Control": "public, max-age=31536000, immutable"}
        if etag is not None:
            headers["ETag"] = f'"{etag}"'
        if etag is not None and self.headers.get("If-None-Match") == f'"{etag}"':
            # 304 carries the same cache truth, none of the bytes.
            self.send_response(304)
            for name, value in {**self._cors_headers(), **headers}.items():
                self.send_header(name, value)
            self.end_headers()
            return None
        return headers

    def _write_streamed(
        self,
        path: Path,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        """200 + one disk file streamed in :data:`_STREAM_CHUNK` pieces.

        The shared tail every disk artifact download uses (a serve's own
        byte discipline: whatever its size, the handler holds one chunk
        at a time). A file that no longer stats is the endpoint's usual
        "no longer available" 404.
        """
        try:
            size = path.stat().st_size
        except OSError:
            self._send_error(404, f"artifact is no longer available: {path.name}")
            return
        self.send_response(200)
        for name, value in {**self._cors_headers(), **(extra_headers or {})}.items():
            self.send_header(name, value)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with open(path, "rb") as stream:
            while chunk := stream.read(_STREAM_CHUNK):
                self.wfile.write(chunk)

    def _send_font_bytes(
        self, payload: bytes, content_type: str, etag: str | None = None
    ) -> None:
        """Serve a bundled name subset with the same cache policy as a disk file."""
        headers = self._font_headers(etag)
        if headers is not None:
            self._send(200, payload, content_type, extra_headers=headers)


def _health_document(state: ServeState) -> dict[str, Any]:
    import fontalloy_core

    return {
        "service": "fontalloy",
        "version": fontalloy_core.__version__,
        "address": BIND_ADDRESS,
        "port": state.port,
    }


# Windows can allocate ports in the registered range when binding port 0.
# Browser fetch (and Node's fetch) rejects these even on loopback.
# https://fetch.spec.whatwg.org/#port-blocking (non-privileged ports)
_FETCH_BLOCKED_PORTS = frozenset({
    1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
    6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
})


def make_serve_server(options: ServeOptions) -> _ServeHTTPServer:
    """Bind the service on 127.0.0.1 and return the ready server.

    The socket exists from this call onward; the caller prints the
    bound URL, starts the worker and the accept loop, and eventually
    shuts down through :func:`run_serve`'s lifecycle.
    """
    state = ServeState(options, port=options.port, recipe_root=Path.cwd())
    for _ in range(16):
        server = _ServeHTTPServer(options, state)
        if options.port or (state.port >= 1024 and state.port not in _FETCH_BLOCKED_PORTS):
            return server
        server.server_close()
    raise OSError("could not allocate a browser-accessible loopback port")


def _watch_stdin(stop: threading.Event) -> None:
    """Set ``stop`` once stdin reaches EOF (the supervising parent died).

    Read errors are NOT a shutdown signal — a console detached under a
    supervised run must not take the service down; only a clean pipe
    close is.
    """
    try:
        while sys.stdin.buffer.read(1):
            pass
    except Exception:
        return
    stop.set()


def run_serve(options: ServeOptions) -> None:
    """Run the serve HTTP service until SIGINT/SIGTERM (SIGBREAK).

    Prints the bound URL (``http://127.0.0.1:<port>``) on stdout as the
    single machine-readable startup line, then blocks. On a shutdown
    signal the accept loop stops, the worker aborts its build at the
    next stage boundary (queued builds never start), and every scratch
    directory the service created is removed before returning.
    """
    server = make_serve_server(options)
    state = server.state
    worker = _BuildWorker(state)
    serve_thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.2},
        daemon=True,
    )
    # Library log records go to the bounded ring, never to stderr — an
    # undrained stderr pipe (a consumer that spawns but never reads it)
    # must not be able to wedge a build mid-pipeline.
    logging.getLogger().addHandler(_LogRing())

    def _stop(signum: int, frame: Any) -> None:
        state.stop.set()

    handled = [signal.SIGINT, signal.SIGTERM]
    if hasattr(signal, "SIGBREAK"):  # the Windows sidecar is stopped via Ctrl-Break
        handled.append(signal.SIGBREAK)
    for sig in handled:
        try:
            signal.signal(sig, _stop)
        except (ValueError, OSError):
            pass  # not the main thread; the embedder owns lifecycle

    if os.environ.get(STDIN_WATCH_ENV, "") not in ("", "0"):
        threading.Thread(
            target=_watch_stdin,
            args=(state.stop,),
            name="fontalloy-stdin-watch",
            daemon=True,
        ).start()

    worker.start()
    serve_thread.start()
    # The catalog lifecycle starts with the service (issue #26): the
    # sync runs on its own daemon thread, so the ready line below may
    # print while families are still downloading — /catalog/status is
    # the progress truth from the first moment. The family documents
    # (issue #38) build behind the sync on their own thread (a handler
    # never scans a face), and the stars sweep runs once per launch.
    state.catalog_sync.start()
    state.family_docs.start()
    state.stars.start()
    # Ticket #43: the fetched-layout materializer — same daemon-thread
    # discipline as the sync (post-bind, yields between artifacts). On
    # a warm catalog it is a stat walk; on first run it downloads the
    # per-entry artifacts while /catalog/status and every other
    # endpoint stay live. ADR-0010 (r31v4): NOTHING bulk-downloads
    # before the user picks — the layout rides the FULL choice, and an
    # on-demand catalog fetches per family instead (the owner hit 19 GB
    # of entry artifacts arriving before any choice was made).
    if options.catalog_manifest_origin and options.catalog_dir:

        def _materializer_on_scope() -> None:
            scope = state.catalog_sync.wait_for_scope(state.stop)
            if scope != SCOPE_FULL:
                return
            materialize_with_refresh(
                options.catalog_manifest_origin,
                Path(options.catalog_dir),
                state.stop,
                state.catalog_sync.report_materializer,
            )

        threading.Thread(
            target=_materializer_on_scope,
            name="fontalloy-catalog-materializer",
            daemon=True,
        ).start()
    print(f"http://{BIND_ADDRESS}:{state.port}", flush=True)
    try:
        # A timed wait, not a plain block: on Windows an unbounded
        # Event.wait() never wakes to run the signal handler (the lock
        # acquire is not interruptible there), so the loop keeps the
        # shutdown path real on every platform.
        while not state.stop.wait(timeout=0.5):
            pass
    finally:
        server.shutdown()
        serve_thread.join(timeout=5)
        server.server_close()
        state.stop.set()  # aborts a running build at its next stage boundary
        state.family_docs.stop()
        worker.join(timeout=30)
        state.cleanup()
