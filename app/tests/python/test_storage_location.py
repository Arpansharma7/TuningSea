"""Storage-location contracts (CTL-STORAGE-02..):

- the pointer file chooses the managed root (default C: otherwise);
- TS_DATA_DIR (tests) always wins over the pointer;
- keep_all_checkpoints / storage_location_chosen are real bool settings;
- HF/torch caches and subprocess env follow the chosen root.
"""

from __future__ import annotations

import pytest

from ts_backend.storage import db
from ts_backend.system import settings as settings_mod
from ts_backend.system.hardware import _model_cache_dir, collect_disk
from ts_backend.system.subprocess_env import runner_env


def test_pointer_file_chooses_managed_root(tmp_path, monkeypatch):
    monkeypatch.delenv("TS_DATA_DIR", raising=False)
    chosen = tmp_path / "other-drive" / "TuningSeaData"
    pointer = tmp_path / "pointer" / "storage-location.json"
    monkeypatch.setenv("TS_STORAGE_POINTER", str(pointer))

    assert db.resolve_data_dir() == db.default_data_dir()  # no pointer yet
    db.write_pointer(chosen, str(chosen))
    assert db.read_pointer()["managed_root"] == str(chosen)
    assert db.resolve_data_dir() == chosen


def test_ts_data_dir_wins_over_pointer(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_STORAGE_POINTER", str(tmp_path / "storage-location.json"))
    db.write_pointer(tmp_path / "chosen")
    env_root = tmp_path / "env-root"
    monkeypatch.setenv("TS_DATA_DIR", str(env_root))
    assert db.resolve_data_dir() == env_root


def test_pointer_mirror_skipped_under_ts_data_dir(tmp_path, monkeypatch):
    # conftest sets TS_DATA_DIR; update_settings must not write a pointer
    # into the real default folder during tests.
    db.initialize(app_version="0.1.0")
    pointer = tmp_path / "should-not-exist.json"
    monkeypatch.setenv("TS_STORAGE_POINTER", str(pointer))
    settings_mod.update_settings({"mode": "advanced"})
    assert not pointer.exists()


def test_bool_settings_default_false_and_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    current = settings_mod.get_settings()
    assert current["keep_all_checkpoints"] is False
    assert current["storage_location_chosen"] is False

    updated = settings_mod.update_settings({"keep_all_checkpoints": True, "storage_location_chosen": "true"})
    assert updated["keep_all_checkpoints"] is True
    assert updated["storage_location_chosen"] is True

    with pytest.raises(ValueError, match="keep_all_checkpoints"):
        settings_mod.update_settings({"keep_all_checkpoints": "yes"})
    with pytest.raises(ValueError, match="storage_location_chosen"):
        settings_mod.update_settings({"storage_location_chosen": 1})


def test_cache_env_follows_data_root(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    for key in ("HF_HOME", "HF_HUB_CACHE", "TORCH_HOME", "XDG_CACHE_HOME"):
        monkeypatch.delenv(key, raising=False)
    values = db.apply_cache_env()
    assert values["HF_HOME"] == str(tmp_path / "cache" / "huggingface")
    assert values["TORCH_HOME"] == str(tmp_path / "cache" / "torch")

    # An explicit user value is respected unless forced (post-move path).
    monkeypatch.setenv("HF_HOME", str(tmp_path / "custom-hf"))
    db.apply_cache_env()
    assert db.os.environ["HF_HOME"] == str(tmp_path / "custom-hf")
    db.apply_cache_env(force=True)
    assert db.os.environ["HF_HOME"] == str(tmp_path / "cache" / "huggingface")


def test_runner_env_pins_caches_temp_and_root(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("TS_TOKEN", "secret")
    monkeypatch.setenv("HF_HOME", "C:\\Users\\someone\\.cache\\huggingface")
    env = runner_env([str(tmp_path / "site")])
    assert "TS_TOKEN" not in env
    assert env["TS_DATA_DIR"] == str(tmp_path)
    assert env["HF_HOME"] == str(tmp_path / "cache" / "huggingface")
    assert env["HF_DATASETS_CACHE"] == str(tmp_path / "cache" / "huggingface" / "datasets")
    assert env["TEMP"] == str(tmp_path / "cache" / "tmp")


def test_hardware_model_cache_report_follows_root(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("HF_HOME", raising=False)
    assert _model_cache_dir() == tmp_path / "cache" / "huggingface"
    disk = collect_disk(str(tmp_path))
    assert disk["model_cache"]["path"] == str(tmp_path / "cache" / "huggingface")
    assert disk["app_data"]["path"] == str(tmp_path)
