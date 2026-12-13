"""Project binding (CTL-PROJ-04): run/export inheritance, dataset rules
(A1 import conflict, A2 auto-create, A3 start validation) and the Guided
project_id filters (A10)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ts_backend.exports import service as exports_svc
from ts_backend.history import service as hist
from ts_backend.projects import service as projects
from ts_backend.storage import db
from ts_backend.training import jobs as jobs_mod
from ts_backend.training.presets import effective_preset

MODEL = {
    "id": "TestOrg/tiny-test",
    "display_name": "tiny-test",
    "params_b": 0.5,
    "license": "apache-2.0",
    "gated": False,
    "template": "qwen",
    "size_bytes": 1000,
    "weights_bytes": 900,
    "est_4bit_gb": 2.32,
    "revision": "abc",
    "files": [],
}


@pytest.fixture()
def data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def _stub_start(monkeypatch: pytest.MonkeyPatch, data_dir: Path) -> dict:
    spawned: dict = {}
    monkeypatch.setattr(jobs_mod, "get_model", lambda repo_id: MODEL)
    monkeypatch.setattr(jobs_mod, "collect_hardware", lambda: {"machine_sense": {"tier": "low"}})
    monkeypatch.setattr(jobs_mod, "preflight", lambda *args, **kwargs: [])
    monkeypatch.setattr(jobs_mod, "_spawn", lambda job, args: spawned.update(job=job, args=args))
    monkeypatch.setattr(jobs_mod.model_download, "models_dir", lambda: Path(data_dir) / "models")
    return spawned


def _insert_run(
    data_dir: Path,
    *,
    project_id: int | None = None,
    stem: str = "quiz",
    status: str = "completed",
    repo_id: str = "Qwen/Qwen2.5-0.5B-Instruct",
) -> int:
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, "
            "output_dir, log_path, started_at, project_id) "
            "VALUES (?, ?, ?, 'low', '4bit', '{}', '', '', '2026-01-01T00:00:00+00:00', ?)",
            (status, repo_id, stem, project_id),
        )
        run_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    output_dir = data_dir / "runs" / str(run_id) / "output"
    output_dir.mkdir(parents=True, exist_ok=True)
    (output_dir / "adapter_config.json").write_text("{}", encoding="utf-8")
    (output_dir / "adapter_model.safetensors").write_bytes(b"fake-adapter-weights")
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET output_dir = ? WHERE id = ?", (str(output_dir), run_id))
        conn.commit()
    finally:
        conn.close()
    return run_id


# --------------------------------------------------------------------------- #
# CTL-PROJ-04: start/resume/export binding + A3 validation
# --------------------------------------------------------------------------- #

def test_CTL_PROJ_04_start_binds_active_project_and_sets_dataset(data_dir: Path, monkeypatch) -> None:
    _stub_start(monkeypatch, data_dir)
    project = projects.create_project("Quiz", goal="answer")
    projects.set_active_project(project["id"])

    result = jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low"})
    assert result["project_id"] == project["id"]
    assert projects.get_project(project["id"])["dataset_stem"] == "tiny"


def test_CTL_PROJ_04_start_without_active_project_stays_unassigned(data_dir: Path, monkeypatch) -> None:
    _stub_start(monkeypatch, data_dir)
    result = jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low"})
    assert result["project_id"] is None


def test_CTL_PROJ_04_start_dataset_mismatch_refused(data_dir: Path, monkeypatch) -> None:
    _stub_start(monkeypatch, data_dir)
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    projects.set_active_project(project["id"])
    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low"})
    assert exc.value.code == "project_dataset_mismatch"
    assert "This project uses quiz" in exc.value.message
    assert "tiny" not in exc.value.message.split("uses quiz")[1]


def test_CTL_PROJ_04_explicit_project_wins_and_validates(data_dir: Path, monkeypatch) -> None:
    _stub_start(monkeypatch, data_dir)
    active = projects.create_project("Active", goal="answer", dataset_stem="quiz")
    projects.set_active_project(active["id"])
    other = projects.create_project("Other", goal="style", dataset_stem="tiny")

    result = jobs_mod.start_job(
        {"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "project_id": other["id"]}
    )
    assert result["project_id"] == other["id"]

    archived = projects.create_project("Old", goal="answer", dataset_stem="tiny")
    projects.set_archived(archived["id"], True)
    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.start_job(
            {"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "project_id": archived["id"]}
        )
    assert exc.value.code == "project_archived"

    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.start_job(
            {"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "project_id": True}
        )
    assert exc.value.code == "project_not_found"


def test_CTL_PROJ_04_resume_inherits_project(data_dir: Path, monkeypatch) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="tiny")
    preset_json = json.dumps(effective_preset("low"))
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, "
            "output_dir, log_path, project_id) VALUES ('paused', ?, 'tiny', 'low', '4bit', ?, ?, ?, ?)",
            (
                MODEL["id"],
                preset_json,
                str(data_dir / "runs" / "7" / "output"),
                str(data_dir / "runs" / "7" / "train.log"),
                project["id"],
            ),
        )
        paused_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    checkpoint = data_dir / "runs" / "7" / "output" / "checkpoint-10"
    checkpoint.mkdir(parents=True, exist_ok=True)
    (checkpoint / "trainer_state.json").write_text("{}", encoding="utf-8")
    (data_dir / "runs" / "7" / "train.log").write_text("log\n", encoding="utf-8")

    monkeypatch.setattr(jobs_mod, "get_model", lambda repo_id: MODEL)
    monkeypatch.setattr(jobs_mod, "preflight", lambda *args, **kwargs: [])
    monkeypatch.setattr(jobs_mod, "_spawn", lambda job, args: None)
    monkeypatch.setattr(jobs_mod.model_download, "models_dir", lambda: Path(data_dir) / "models")

    resumed = jobs_mod.resume_job(paused_id)
    assert resumed["project_id"] == project["id"]
    assert resumed["resume_of"] == paused_id


def test_CTL_PROJ_04_export_stamps_run_project(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    run_id = _insert_run(data_dir, project_id=project["id"])
    record = exports_svc.start_export(run_id, "adapter", "binding-key-1")
    assert record["project_id"] == project["id"]
    fetched = exports_svc.get_export(int(record["id"]))
    assert fetched is not None and fetched["project_id"] == project["id"]


# --------------------------------------------------------------------------- #
# A1/A2: dataset import rules
# --------------------------------------------------------------------------- #

def test_A2_import_without_active_project_auto_creates(data_dir: Path) -> None:
    binding = projects.apply_imported_dataset("quiz-night")
    assert binding["action"] == "created"
    assert binding["project"]["name"] == "quiz-night"
    assert binding["project"]["dataset_stem"] == "quiz-night"
    assert projects.get_active_project()["id"] == binding["project"]["id"]


def test_A2_auto_create_dedupes_against_existing_names(data_dir: Path) -> None:
    projects.create_project("quiz-night", goal="answer")
    binding = projects.apply_imported_dataset("quiz-night")
    assert binding["project"]["name"] == "quiz-night (2)"


def test_A1_empty_active_project_replaces_dataset_silently(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer")
    projects.set_active_project(project["id"])
    binding = projects.apply_imported_dataset("drill")
    assert binding["action"] == "set"
    assert binding["project"]["id"] == project["id"]
    assert binding["project"]["dataset_stem"] == "drill"


def test_A1_project_with_runs_conflicts_without_repointing(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    projects.set_active_project(project["id"])
    _insert_run(data_dir, project_id=project["id"], stem="quiz")

    binding = projects.apply_imported_dataset("drill")
    assert binding["action"] == "conflict"
    assert binding["conflict"]["existing_dataset_stem"] == "quiz"
    assert binding["conflict"]["imported_stem"] == "drill"
    assert projects.get_project(project["id"])["dataset_stem"] == "quiz"

    same = projects.apply_imported_dataset("quiz")
    assert same["action"] == "set"
    assert same["project"]["dataset_stem"] == "quiz"


def test_A1_import_rejects_unsafe_stem(data_dir: Path) -> None:
    with pytest.raises(projects.ProjectError) as exc:
        projects.apply_imported_dataset("../evil")
    assert exc.value.code == "invalid_dataset_stem"


# --------------------------------------------------------------------------- #
# A10: project_id filters on the Guided routes' services
# --------------------------------------------------------------------------- #

def test_A10_jobs_and_library_filter_by_project(data_dir: Path) -> None:
    quiz = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    drill = projects.create_project("Drill", goal="style", dataset_stem="drill")
    quiz_run = _insert_run(data_dir, project_id=quiz["id"], stem="quiz")
    _insert_run(data_dir, project_id=drill["id"], stem="drill")
    _insert_run(data_dir, stem="orphan")

    jobs = jobs_mod.list_jobs(project_id=quiz["id"])
    assert [j["id"] for j in jobs] == [quiz_run]
    assert len(jobs_mod.list_jobs()) == 3

    items = exports_svc.library_items(project_id=quiz["id"])
    assert [i["run_id"] for i in items] == [quiz_run]
    assert items[0]["project_name"] == "Quiz"
    all_items = exports_svc.library_items()
    orphan = next(i for i in all_items if i["dataset_stem"] == "orphan")
    assert orphan["project_id"] is None and orphan["project_name"] is None


def test_A10_history_runs_filter_by_project(data_dir: Path) -> None:
    quiz = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    run_id = _insert_run(data_dir, project_id=quiz["id"], stem="quiz")
    _insert_run(data_dir, stem="other")
    result = hist.run_history(project_id=quiz["id"])
    assert [item["id"] for item in result["items"]] == [run_id]
    with pytest.raises(hist.HistoryError) as exc:
        hist.run_history(project_id=True)  # type: ignore[arg-type]
    assert exc.value.code == "invalid_filter"
