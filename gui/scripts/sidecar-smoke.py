"""Smoke-test the frozen sidecar binary end to end.

Three rounds against the binary the GUI actually bundles:

1. ``serve`` + one merge over the HTTP contract (the round trip the
   Tauri shell and the e2e suite perform);
2. the quota worker's sentinel re-entry (ADR-0008): the exe runs a real
   ``scan-local-files`` job when invoked as ``<exe> --fontalloy-worker``;
3. the catalog path through the FROZEN worker (the seam whose absence
   shipped the r31v2 incident): a one-family release served from a local
   origin, synced by ``serve --catalog-release-origin``, whose family
   document must land with non-empty cut faces — computed by the quota'd
   child, which only works if the frozen spawn form is correct.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
from functools import partial
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path

from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.ttLib.tables.ttProgram import Program

sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/
from e2e_fonts import synth_cff_donor, synth_font  # noqa: E402

BINARY = Path(sys.argv[1])


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def kill_tree(child: subprocess.Popen) -> None:
    """A onefile PyInstaller binary is a bootloader with a child: a
    plain terminate() kills only the bootloader and leaks the real
    server (which then holds the exe file itself). Kill the TREE."""
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/pid", str(child.pid), "/T", "/F"],
            capture_output=True,
        )
    else:
        child.terminate()
    try:
        child.wait(timeout=10)
    except subprocess.TimeoutExpired:
        child.kill()


def wait_line(child: subprocess.Popen) -> str:
    line = child.stdout.readline().strip()
    assert line.startswith("http://127.0.0.1:"), f"bad startup line: {line!r}"
    return line


def check_raster_preview(service: str, root: Path, latin: str) -> None:
    """Exercise subsetting and conversion inside the frozen worker."""
    source = root / "preview.otf"
    synth_cff_donor(source, codepoints=(0x4E2D, 0x56FD))

    def post(endpoint: str, payload: dict) -> dict:
        request = urllib.request.Request(
            service + endpoint, data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)

    scan = post("/local-fonts", {"paths": [str(source)]})
    href = scan["families"][0]["cuts"][0]["faces"][0]["href"]

    def preview_url(base: str, em: int, scale: float) -> str:
        plan = post("/precedence-resolve", {
            "picks": {"base": base, "donors": [str(source)]}, "preview": {},
        })
        donor = plan["preview"]["faces"]["donor-0"]
        assert donor["subset"] and donor["target_em"] == em
        return service + href + f'&graft={donor["graft"]}&chars=4E2D&em={em}&scale={scale}'

    with urllib.request.urlopen(preview_url(latin, 1000, 1), timeout=60) as response:
        with TTFont(io.BytesIO(response.read())) as font:
            assert "glyf" in font and set(font.getBestCmap()) == {0x4E2D}
            glyph = font["glyf"][font.getBestCmap()[0x4E2D]]
            height = glyph.yMax - glyph.yMin
    scaled = root / "scaled.ttf"
    with TTFont(latin) as font:
        scale_upem(font, 2048)
        font["prep"] = newTable("prep")
        font["prep"].program = Program()
        font["prep"].program.fromAssembly(["PUSHW[ ] 1 273 SCANCTRL[ ] SCANTYPE[ ]"])
        font["maxp"].maxStackElements = 2
        program = font.getTableData("prep")
        font.save(scaled)
    url = preview_url(str(scaled), 2048, 1.125) + "&grid=1229.1844.0"
    with urllib.request.urlopen(url, timeout=60) as response:
        with TTFont(io.BytesIO(response.read())) as font:
            assert font["head"].unitsPerEm == 2048
            assert font.getTableData("prep") == program
            assert font["hmtx"][font.getBestCmap()[0x4E2D]][0] == 1844
            glyph = font["glyf"][font.getBestCmap()[0x4E2D]]
            assert glyph.yMax - glyph.yMin == round(height * 2.048 * 1.125)
    assert source.read_bytes()[:4] == b"OTTO"
    print("SMOKE RASTER OK: the frozen worker converted CFF and preserved the base size program")


def build(service: str, recipe: dict) -> tuple[dict, bytes, dict]:
    request = urllib.request.Request(
        f"{service}/builds", data=json.dumps(recipe).encode(),
        headers={"Content-Type": "application/json"},
    )
    submitted = json.load(urllib.request.urlopen(request, timeout=30))
    endpoint = f"{service}/builds/{submitted['id']}"
    for _ in range(300):
        doc = json.load(urllib.request.urlopen(endpoint, timeout=30))
        if doc["status"] in ("done", "failed"):
            break
        time.sleep(0.1)
    assert doc["status"] == "done", doc
    with urllib.request.urlopen(endpoint + "/font", timeout=30) as response:
        data = response.read()
    report = json.load(urllib.request.urlopen(endpoint + "/report", timeout=30))
    return doc, data, report


def check_output_member(service: str, root: Path, latin: str) -> None:
    """The frozen worker must return the second output despite a shared base face."""
    bold = root / "bold.ttf"
    synth_font(bold, family="SmokeBold", codepoints=(0x4E2D,), weight=700, style="Bold")
    doc, ttc, report = build(service, {
        "base": latin, "donors": [str(bold)], "output": {"format": "ttc"},
    })
    assert [slot["base_face"] for slot in report["weights"]] == [0, 0]
    assert doc["font"]["preview_index"] == 0
    url = f"{service}/builds/{doc['id']}/faces/1"
    prepared = json.load(urllib.request.urlopen(url, data=b"", timeout=60))
    with urllib.request.urlopen(url + "/font", timeout=30) as response:
        data = response.read()
    assert hashlib.sha256(data).hexdigest() == prepared["sha256"]
    with TTFont(io.BytesIO(data)) as face, TTFont(io.BytesIO(ttc), fontNumber=1) as source:
        assert face["OS/2"].usWeightClass == 700
        assert {0x41, 0x4E2D} <= set(face.getBestCmap())
        assert face.reader["glyf"] == source.reader["glyf"]
        assert face.reader["hmtx"] == source.reader["hmtx"]
    print("SMOKE MEMBER OK: single weight copied from the second output slot")


with tempfile.TemporaryDirectory(prefix="sidecar-smoke-") as tmp:
    root = Path(tmp)
    fonts = root / "fonts"
    fonts.mkdir()
    synth_font(fonts / "base.ttf", family="SmokeBase", codepoints=tuple(range(0x41, 0x5B)))
    synth_font(fonts / "donor.ttf", family="SmokeDonor", codepoints=(0x4E2D, 0x56FD))
    work = root / "work"
    dist = Path(__file__).resolve().parents[2] / "dist"
    pack = dist / "catalog-previews.zip"
    index = json.loads((dist.parent / "assets" / "catalog-index.json").read_bytes())
    archive_bytes = sum(index["sizes"].values())

    # -- 1. the merge round trip ------------------------------------------
    # Inherit stderr so request-handler tracebacks reach the CI log.
    # A pipe with no reader can also stall the service on a busy run.
    child = subprocess.Popen(
        [
            str(BINARY),
            "serve",
            "--port",
            "0",
            "--allow-origin",
            "http://tauri.localhost",
            "--font-dir",
            str(fonts),
            "--bundled-catalog",
            "--catalog-dir", str(root / "first-run"),
            "--upstream-catalog",
            "--catalog-scope", "choose",
            "--work-dir",
            str(work),
        ],
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    try:
        base = wait_line(child)
        health = json.load(urllib.request.urlopen(f"{base}/health"))
        assert health["service"] == "fontalloy", health
        catalog = json.load(urllib.request.urlopen(f"{base}/catalog/families"))
        families = catalog["families"]
        assert families, "bundled manifest is empty"
        status = json.load(urllib.request.urlopen(f"{base}/catalog/status", timeout=10))
        assert status["scope"] is None and not status["families"]
        assert status["archive_bytes"] == archive_bytes
        assert status["installed_bytes"] == archive_bytes + index["face_bytes"]
        assert not list((root / "first-run").glob("*.sources"))
        print("SMOKE SCOPE OK: packaged sizes available without downloading any fonts")
        if pack.is_file():
            assert all(f["preview"] for f in families), "missing bundled previews"
            sample = next(f for f in families if f["family"] == "MapleMono")
            assert len(sample["cuts"]) >= 2
            preview = urllib.request.urlopen(base + sample["preview"]).read()
            assert preview[:4] in (b"\x00\x01\x00\x00", b"OTTO")
            print(f"SMOKE OFFLINE OK: {len(families)} name previews without a catalog download")
        picks = {
            "base": str(fonts / "base.ttf"),
            "donors": [{"path": str(fonts / "donor.ttf")}],
        }
        # Exercise the measurement worker in its packaged process. A
        # regular merge can succeed even if the frozen preview path fails.
        grid = {"mode": "grid", "width_factor": 1.5}
        preview_request = urllib.request.Request(
            f"{base}/precedence-resolve",
            data=json.dumps({
                "picks": picks,
                "preview": {"normalization": grid, "samples": {"700": "A\u4e2d"}},
            }).encode(),
            headers={"Content-Type": "application/json"},
        )
        resolved = json.load(urllib.request.urlopen(preview_request, timeout=60))
        han = next(r for r in resolved["runs"] if r["start"] <= 0x4E2D <= r["end"])
        assert han["winner"] == "donor-0"
        assert resolved["preview"]["weight"] == 400
        check_raster_preview(base, root, picks["base"])
        doc, font_bytes, report = build(base, {
            **picks, "normalization": grid,
            "output": {"format": "ttf", "family": "ChHsich"},
        })
        assert font_bytes[:4] == b"\x00\x01\x00\x00", font_bytes[:4]
        with TTFont(io.BytesIO(font_bytes)) as saved:
            cmap = saved.getBestCmap()
            latin = saved["hmtx"][cmap[0x41]][0]
            advance = saved["hmtx"][cmap[0x4E2D]][0]
            assert saved["OS/2"].usWeightClass == 400
            assert advance == 1.5 * latin
            assert han["advance_em"] == advance / saved["head"].unitsPerEm
            glyph = saved["glyf"][cmap[0x4E2D]]
            assert glyph.yMin == 0
            assert glyph.yMax == round(300 * resolved["preview"]["faces"]["donor-0"]["scale"])
            print("SMOKE PREVIEW OK: frozen worker and saved outlines agree on scale and advance")
        assert report["summary"] == {
            "codepoints_total": 28,
            "from_base": 26,
            "from_donors": 2,
            "output_codepoints": 28,
        }, report["summary"]
        print(f"SMOKE 1 OK: {BINARY.name} served {doc['font']['filename']} "
              f"({doc['font']['size']} bytes) + report")
        check_output_member(base, root, picks["base"])
    finally:
        kill_tree(child)

    # -- 2. the sentinel worker re-entry ----------------------------------
    job = root / "worker-job.json"
    out = root / "worker-out.json"
    job.write_text(
        json.dumps({"command": "scan-local-files", "paths": [str(fonts / "base.ttf")], "out": str(out)}),
        encoding="utf-8",
    )
    proc = subprocess.run(
        [str(BINARY), "--fontalloy-worker", str(job)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=300,
    )
    assert proc.returncode == 0, (proc.returncode, proc.stderr[-2000:])
    verdict = json.loads(out.read_text(encoding="utf-8"))
    scanned = verdict["files"][str(fonts / "base.ttf")]
    assert not scanned["error"] and scanned["scans"], verdict
    print(f"SMOKE 2 OK: sentinel worker scanned {(fonts / 'base.ttf').name} "
          f"({len(scanned['scans'])} faces)")

    if sys.platform == "darwin":
        # The macOS worker installs its own hard cap after exec. A successful
        # scan above alone cannot distinguish that from an unbounded worker.
        blocked = subprocess.run(
            [str(BINARY), "--fontalloy-worker", str(job)],
            env={
                **os.environ,
                "FONTALLOY_WORKER_MAX_RSS_MB": "256",
                "FONTALLOY_TEST_SCAN_ALLOCATE_MB": "512",
            },
            capture_output=True,
            timeout=60,
        )
        assert blocked.returncode == 42, (blocked.returncode, blocked.stderr[-2000:])
        assert b"memory quota exceeded" in blocked.stderr, blocked.stderr[-2000:]
        print("SMOKE QUOTA OK: macOS rejected a 512 MiB scan under a 256 MiB cap")

    # -- 3. the catalog document through the frozen worker ----------------
    origin_dir = root / "origin"
    origin_dir.mkdir()
    cat = root / "cat"
    cat.mkdir()
    face = origin_dir / "SmokeCatalog-Regular.ttf"
    synth_font(face, family="SmokeCatalog", codepoints=tuple(range(0x41, 0x5B)))
    zip_path = origin_dir / "SmokeCatalog.zip"
    with zipfile.ZipFile(zip_path, "w") as bundle:
        bundle.write(face, arcname=face.name)
    handler = partial(SimpleHTTPRequestHandler, directory=str(origin_dir))
    httpd = HTTPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    # The release document must exist BEFORE the serve's first fetch.
    (origin_dir / "catalog-release.json").write_text(
        json.dumps(
            {
                "schema": "fontalloy/catalog-release@v1",
                "tag": "smoke-catalog-v1",
                "origins": [{"id": "smoke", "base_url": f"http://127.0.0.1:{port}"}],
                "families": [
                    {
                        "family": "SmokeCatalog",
                        "zip": zip_path.name,
                        "sha256": sha256_file(zip_path),
                        "files": [{"file": face.name, "sha256": sha256_file(face)}],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    child = subprocess.Popen(
        [
            str(BINARY),
            "serve",
            "--port",
            "0",
            "--allow-origin",
            "http://tauri.localhost",
            "--font-dir",
            str(cat),
            "--catalog-dir",
            str(cat),
            "--catalog-release-origin",
            f"http://127.0.0.1:{port}",
        ],
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    try:
        base = wait_line(child)
        doc = None
        for _ in range(600):  # sync + the quota'd document computation
            try:
                doc = json.load(urllib.request.urlopen(f"{base}/catalog/families", timeout=5))
            except Exception:
                doc = None
            if doc:
                entry = next(
                    (f for f in doc.get("families", []) if f.get("family") == "SmokeCatalog"),
                    None,
                )
                if entry and any(c.get("faces") for c in entry.get("cuts", [])):
                    break
            time.sleep(0.3)
        assert doc is not None, "no /catalog/families answer in 180s"
        entry = next(
            (f for f in doc.get("families", []) if f.get("family") == "SmokeCatalog"),
            None,
        )
        assert entry is not None, doc
        faces = [len(c.get("faces", [])) for c in entry.get("cuts", [])]
        assert any(n > 0 for n in faces), f"zero-faced stub served: {entry}"
        sample = next(cut["faces"][0] for cut in entry["cuts"] if cut["faces"])
        href = sample["href"]
        url = base + href + ("&" if "?" in href else "?") + "webfont=woff"
        with urllib.request.urlopen(url, timeout=60) as response:
            assert response.headers["Content-Type"] == "font/woff"
            with TTFont(io.BytesIO(response.read())) as packed, TTFont(face) as original:
                assert packed.reader["glyf"] == original.reader["glyf"]
                assert packed.getBestCmap() == original.getBestCmap()
        err = entry.get("error")
        assert not err, f"family carried a worker error: {err}"
        print(f"SMOKE 3 OK: catalog family document landed with faces {faces} "
              "through the frozen quota worker")
    finally:
        kill_tree(child)
        httpd.shutdown()
