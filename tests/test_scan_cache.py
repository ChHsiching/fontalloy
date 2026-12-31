"""Exercise error recovery and the process boundary of live font scans."""

from conftest import synth_font
from fontalloy_core.errors import WorkerError
from fontalloy_core.local_fonts import LocalFonts
from fontalloy_core.precedence_api import resolve_document


def test_worker_failure_does_not_poison_a_valid_file(tmp_path, monkeypatch):
    path = synth_font(tmp_path / "base.ttf", family="Base", codepoints=(0x41,))
    cache = LocalFonts()
    body = {"paths": [str(path)]}

    def fail(job):
        raise WorkerError("worker interrupted")

    with monkeypatch.context() as scoped:
        scoped.setattr("fontalloy_core.quota.run_worker", fail)
        first = cache.scan_document(body)
        assert "worker interrupted" in first["skipped"][0]["error"]
    assert cache.scan_document(body)["families"][0]["family"] == "Base"


def test_replacing_a_bad_file_in_place_can_be_retried(tmp_path):
    path = tmp_path / "font.ttf"
    path.write_bytes(b"bad")
    cache = LocalFonts()
    body = {"paths": [str(path)]}
    assert cache.scan_document(body)["skipped"]
    synth_font(path, family="Repaired", codepoints=(0x41,))
    assert cache.scan_document(body)["families"][0]["family"] == "Repaired"


def test_preview_reuses_an_upload_scan_without_decoding_again(tmp_path, monkeypatch):
    path = synth_font(tmp_path / "base.ttf", family="One", codepoints=(0x41,))
    cache = LocalFonts()
    cache.scan_document({"paths": [str(path)]})

    def fail(*args, **kwargs):
        raise AssertionError("the same file should not be parsed again")

    monkeypatch.setattr("fontalloy_core.quota.run_worker", fail)
    monkeypatch.setattr("fontalloy_core.load.TTFont", fail)
    result = resolve_document(
        {"picks": {"base": str(path)}, "preview": {}}, root=tmp_path, scans=cache,
    )
    assert result["runs"][0]["start"] == 0x41
