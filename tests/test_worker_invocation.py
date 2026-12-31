"""The worker invocation contract (ADR-0008).

Source runs spawn ``python -m fontalloy_core.font_worker``; frozen runs
re-enter the packaged exe through the ``--fontalloy-worker`` sentinel;
the packaged ENTRY dispatches the sentinel before Click parses anything
(and never advertises it). The incident this pins: the frozen spawn kept
the source argv form, Click answered ``No such option: -m``, every
family document died at spawn, and every catalog pick failed with
「目录中尚无该字体的可用字面」 while every source-mode suite stayed green.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from fontalloy_core import quota

REPO_ROOT = Path(__file__).resolve().parents[1]
ENTRY = REPO_ROOT / "gui" / "scripts" / "sidecar_entry.py"

FAKE_EXECUTABLE = "/fake/fontalloy-or-python"


def test_worker_setup_failure_becomes_a_verdict(monkeypatch):
    def fail(*args):
        raise subprocess.SubprocessError("Exception occurred in preexec_fn.")

    monkeypatch.setattr(quota, "_spawn_and_wait", fail)
    with pytest.raises(quota.WorkerError, match="preexec_fn"):
        quota.run_worker({"command": "scan-local-files", "paths": []})


def test_macos_budget_counts_resident_bytes_and_keeps_a_tighter_limit(monkeypatch):
    mib = 1024**2
    mapped = 400 * 1024 * mib
    calls = []
    api = SimpleNamespace(
        RLIMIT_AS=5,
        RLIM_INFINITY=-1,
        getrlimit=lambda key: (-1, -1),
        setrlimit=lambda key, limits: calls.append((key, limits)),
    )
    monkeypatch.setitem(sys.modules, "resource", api)
    monkeypatch.setattr(quota, "_darwin_memory_use", lambda: (mapped, 64 * mib))
    quota.limit_darwin_worker(256)
    assert calls == [(5, (mapped + 192 * mib,) * 2)]
    tighter = mapped + 90 * mib
    api.getrlimit = lambda key: (tighter, tighter)
    quota.limit_darwin_worker(256)
    assert calls[-1] == (5, (tighter, tighter))
    with pytest.raises(MemoryError):
        quota.limit_darwin_worker(32)
    assert len(calls) == 2


def _capture_spawn(monkeypatch, *, frozen: bool) -> list[list[str]]:
    calls: list[list[str]] = []

    def fake_spawn(argv, limit_mb, timeout, stop):  # noqa: ANN001
        calls.append(list(argv))
        return quota.WorkerOutcome(returncode=0, stderr_tail="")

    monkeypatch.setattr(quota, "_spawn_and_wait", fake_spawn)
    monkeypatch.setattr(sys, "executable", FAKE_EXECUTABLE)
    monkeypatch.setattr(sys, "frozen", frozen, raising=False)
    return calls


def test_source_run_spawns_python_dash_m(monkeypatch, tmp_path):
    calls = _capture_spawn(monkeypatch, frozen=False)
    quota.run_worker({"command": "scan-local-files", "paths": [], "out": str(tmp_path / "o")})
    (argv,) = calls
    assert argv[0] == FAKE_EXECUTABLE
    assert argv[1:3] == ["-m", quota.WORKER_MODULE]
    assert Path(argv[3]).name.startswith("fontalloy-worker-")


def test_frozen_run_spawns_sentinel(monkeypatch, tmp_path):
    calls = _capture_spawn(monkeypatch, frozen=True)
    quota.run_worker({"command": "scan-local-files", "paths": [], "out": str(tmp_path / "o")})
    (argv,) = calls
    assert argv[0] == FAKE_EXECUTABLE
    assert argv[1] == quota.WORKER_SENTINEL
    assert "-m" not in argv
    assert Path(argv[2]).name.startswith("fontalloy-worker-")


def test_entry_sentinel_constant_matches_quota():
    text = ENTRY.read_text(encoding="utf-8")
    assert f'WORKER_SENTINEL = "{quota.WORKER_SENTINEL}"' in text


def test_entry_dispatches_worker_sentinel_before_click(tmp_path):
    job = tmp_path / "job.json"
    job.write_text(json.dumps({"command": "bogus"}), encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, str(ENTRY), quota.WORKER_SENTINEL, str(job)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    # The worker's own usage error (exit 2, "unknown command") — NOT
    # Click's boxed option rejection.
    assert proc.returncode == 2, (proc.returncode, proc.stderr)
    assert "unknown command" in proc.stderr, proc.stderr
    assert "No such option" not in proc.stderr, proc.stderr


def test_entry_sentinel_hidden_from_help():
    proc = subprocess.run(
        [sys.executable, str(ENTRY), "--help"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    assert proc.returncode == 0, (proc.returncode, proc.stderr)
    assert quota.WORKER_SENTINEL not in proc.stdout
    assert quota.WORKER_SENTINEL not in proc.stderr


def test_worker_stderr_tail_and_timeout():
    outcome = quota._spawn_and_wait(
        [sys.executable, "-c", "import sys; sys.stderr.write('X'*10000+'done'); sys.exit(5)"],
        512, 10, None,
    )
    assert outcome.returncode == 5
    assert outcome.stderr_tail == "X" * 1996 + "done"
    with pytest.raises(quota.WorkerError, match="time budget"):
        quota._spawn_and_wait(
            [sys.executable, "-c", "import time; time.sleep(60)"], 512, 0.2, None
        )


def test_stopped_service_does_not_spawn_worker(tmp_path, monkeypatch):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    stop = threading.Event()
    stop.set()

    def unexpected(*args, **kwargs):
        pytest.fail("a cancelled job spawned a worker")

    monkeypatch.setattr(subprocess, "Popen", unexpected)
    with pytest.raises(quota.WorkerError, match="cancelled"):
        quota.run_worker({"command": "scan-local-files", "paths": []}, stop=stop)
    assert not list(tmp_path.glob("*.json"))


@pytest.fixture
def slow_worker(monkeypatch):
    # Only the child workload is replaced. Use the real quota, service
    # thread, process handles and temporary job and result files.
    started = threading.Event()
    children = []
    spawn = subprocess.Popen

    def slow_scan(argv, **kwargs):
        assert quota.WORKER_MODULE in argv
        process = spawn([sys.executable, "-c", "import time; time.sleep(60)"], **kwargs)
        children.append(process)
        started.set()
        return process

    monkeypatch.setattr(subprocess, "Popen", slow_scan)
    try:
        yield started, children
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)


def test_service_shutdown_reaps_active_local_request(tmp_path, monkeypatch, slow_worker):
    from http.client import HTTPConnection

    from fontalloy_core.serve import ServeOptions, make_serve_server

    started, children = slow_worker
    font = tmp_path / "font.ttf"
    font.write_bytes(b"scan me")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    with make_serve_server(ServeOptions(system_font_dirs=())) as server:
        listener = threading.Thread(target=server.handle_request)
        listener.start()
        client = HTTPConnection("127.0.0.1", server.state.port, timeout=10)
        try:
            client.request("POST", "/local-fonts", json.dumps({"paths": [str(font)]}))
            assert started.wait(10)
            server.state.cleanup()
            assert len(children) == 1
            assert children[0].poll() is not None, "local scan outlived the service"
            assert not list(tmp_path.glob("*.json"))
        finally:
            client.close()
            listener.join(timeout=5)
            server.state.cleanup()


@pytest.mark.parametrize("system", [True, False], ids=["system", "configured"])
def test_service_shutdown_reaps_slow_scan_and_preserves_cache(
    tmp_path, monkeypatch, system, slow_worker,
):
    from fontalloy_core.serve import ServeOptions, ServeState

    (tmp_path / "font.ttf").write_bytes(b"scan me")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    state = ServeState(ServeOptions(
        system_font_dirs=(tmp_path,) if system else (),
        font_dirs=() if system else (tmp_path,),
        system_cache_dir=tmp_path,
        fonts_cache_dir=tmp_path,
    ), port=0, recipe_root=tmp_path)
    cache = state._system_cache_file if system else state._fonts_cache_file
    cache.write_bytes(b"previous cache")
    started, children = slow_worker
    read = state.system_fonts_document if system else state.fonts_document
    try:
        read()
        assert started.wait(10)
        state.cleanup()
        assert state.stop.is_set()
        assert len(children) == 1
        assert children[0].poll() is not None, "the font scan outlived the service"
        assert cache.read_bytes() == b"previous cache"
        assert list(tmp_path.glob("*.json")) == [cache], "temporary scan files leaked"
        read()
        assert len(children) == 1
    finally:
        state.stop.set()
        for thread in (state._system_thread, state._fonts_thread):
            if thread is not None:
                thread.join(timeout=5)
        state.cleanup()
