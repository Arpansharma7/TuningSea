"""Real projects (CTL-PROJ-01 create/rename, CTL-PROJ-03 delete safety,
CTL-PROJ-05 archive/active) plus diagnostics privacy for project text (A6)."""

from __future__ import annotations

import json
import sqlite3
import unicodedata
import zipfile
from pathlib import Path

import pytest

from ts_backend.history import diagnostics
from ts_backend.projects import service as projects
from ts_backend.storage import db
from ts_backend.system import settings as settings_mod
from ts_backend.system import storage_ops


@pytest.fixture()
def data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def _run(
    data_dir: Path,
    *,
    project_id: int | None = None,
    stem: str = "quiz",
    status: str = "completed",
    checkpoint_bytes: int = 0,
    adapter_bytes: int = 0,
    started_at: str = "2026-01-01T00:00:00+00:00",
) -> int:
    output_dir = data_dir / "runs" / "placeholder" / "output"
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, "
            "output_dir, log_path, started_at, project_id) "
            "VALUES (?, 'Qwen/Qwen2.5-0.5B-Instruct', ?, 'low', '4bit', '{}', '', '', ?, ?)",
            (status, stem, started_at, project_id),
        )
        run_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    output_dir = data_dir / "runs" / str(run_id) / "output"
    output_dir.mkdir(parents=True, exist_ok=True)
    log_path = data_dir / "runs" / str(run_id) / "train.log"
    log_path.write_text("log\n", encoding="utf-8")
    if checkpoint_bytes:
        checkpoint = output_dir / "checkpoint-10"
        checkpoint.mkdir(parents=True, exist_ok=True)
        (checkpoint / "weights.bin").write_bytes(b"c" * checkpoint_bytes)
    if adapter_bytes:
        (output_dir / "adapter_config.json").write_text("{}", encoding="utf-8")
        (output_dir / "adapter_model.safetensors").write_bytes(b"a" * adapter_bytes)
    conn = db.connect()
    try:
        conn.execute(
            "UPDATE runs SET output_dir = ?, log_path = ? WHERE id = ?",
            (str(output_dir), str(log_path), run_id),
        )
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at) "
            "VALUES (?, 'validation', '{}', '2026-01-01T00:00:00+00:00')",
            (run_id,),
        )
        conn.commit()
    finally:
        conn.close()
    return run_id


def _export(data_dir: Path, run_id: int, project_id: int, *, status: str = "completed", size: int = 50) -> int:
    dest = data_dir / "exports" / f"export-{run_id}"
    dest.mkdir(parents=True, exist_ok=True)
    (dest / "adapter_model.safetensors").write_bytes(b"e" * size)
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO exports(run_id, kind, status, dest_path, size_bytes, created_at, project_id) "
            "VALUES (?, 'adapter', ?, ?, ?, '2026-01-01T00:00:00+00:00', ?)",
            (run_id, status, str(dest), size, project_id),
        )
        conn.commit()
        return int(cursor.lastrowid)
    finally:
        conn.close()


def _count(sql: str, params: tuple = ()) -> int:
    conn = db.connect()
    try:
        return int(conn.execute(sql, params).fetchone()[0])
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# CTL-PROJ-01: create / validate / uniqueness / rename
# --------------------------------------------------------------------------- #

def test_CTL_PROJ_01_create_trims_and_normalizes(data_dir: Path) -> None:
    created = projects.create_project("  café quiz  ", goal="answer")
    assert created["name"] == "café quiz"
    assert created["goal"] == "answer"
    assert created["archived"] is False
    assert created["dataset_stem"] is None
    decomposed = unicodedata.normalize("NFD", "café night")
    other = projects.create_project(decomposed, goal="style")
    assert other["name"] == unicodedata.normalize("NFC", decomposed)


@pytest.mark.parametrize(
    "bad_name",
    ["", "   ", "x" * 61, "a/b", "a\\b", "a<b", 'a"b', "con", "CON.txt", "name.", ".hidden", "a\x01b", None, 42],
)
def test_CTL_PROJ_01_rejects_unsafe_names(data_dir: Path, bad_name: object) -> None:
    with pytest.raises(projects.ProjectError) as exc:
        projects.create_project(bad_name, goal="answer")  # type: ignore[arg-type]
    assert exc.value.code == "invalid_name"


def test_CTL_PROJ_01_rejects_unknown_goal_and_bad_stem(data_dir: Path) -> None:
    with pytest.raises(projects.ProjectError) as exc:
        projects.create_project("Quiz", goal="bogus")
    assert exc.value.code == "invalid_goal"
    with pytest.raises(projects.ProjectError) as exc:
        projects.create_project("Quiz", goal="answer", dataset_stem="../evil")
    assert exc.value.code == "invalid_dataset_stem"


def test_CTL_PROJ_01_name_unique_casefold_and_nfc(data_dir: Path) -> None:
    projects.create_project("Quiz Night", goal="answer")
    with pytest.raises(projects.ProjectError) as exc:
        projects.create_project("quiz night", goal="style")
    assert exc.value.code == "name_taken"
    composed = "café"
    decomposed = unicodedata.normalize("NFD", composed)
    projects.create_project(composed, goal="answer")
    with pytest.raises(projects.ProjectError) as exc:
        projects.create_project(decomposed.upper(), goal="answer")
    assert exc.value.code == "name_taken"


def test_CTL_PROJ_01_rename_rules(data_dir: Path) -> None:
    first = projects.create_project("First", goal="answer")
    second = projects.create_project("Second", goal="style")
    renamed = projects.rename_project(second["id"], "  second!  ")
    assert renamed["name"] == "second!"
    # Renaming to its own name with different case is allowed.
    assert projects.rename_project(second["id"], "SECOND!")["name"] == "SECOND!"
    with pytest.raises(projects.ProjectError) as exc:
        projects.rename_project(second["id"], "first")
    assert exc.value.code == "name_taken"
    with pytest.raises(projects.ProjectError) as exc:
        projects.rename_project(999_999, "Nope")
    assert exc.value.code == "project_not_found"
    with pytest.raises(projects.ProjectError) as exc:
        projects.rename_project(True, "Nope")  # type: ignore[arg-type]
    assert exc.value.code == "project_not_found"
    assert projects.get_project(first["id"])["name"] == "First"


# --------------------------------------------------------------------------- #
# CTL-PROJ-05: archive / active setting
# --------------------------------------------------------------------------- #

def test_CTL_PROJ_05_archive_unarchive_and_active(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer")
    projects.set_active_project(project["id"])
    assert settings_mod.get_settings()["active_project_id"] == project["id"]
    assert projects.get_active_project()["id"] == project["id"]

    archived = projects.set_archived(project["id"], True)
    assert archived["archived"] is True
    assert settings_mod.get_settings()["active_project_id"] is None
    assert [p["id"] for p in projects.list_projects()["projects"]] == []
    assert [p["id"] for p in projects.list_projects(archived="1")["projects"]] == [project["id"]]

    with pytest.raises(projects.ProjectError) as exc:
        projects.set_active_project(project["id"])
    assert exc.value.code == "project_archived"

    projects.set_archived(project["id"], False)
    assert [p["id"] for p in projects.list_projects()["projects"]] == [project["id"]]
    projects.set_active_project(project["id"])
    projects.set_active_project(None)
    assert settings_mod.get_settings()["active_project_id"] is None


def test_CTL_PROJ_05_set_dataset_stem_validates(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer")
    updated = projects.set_dataset_stem(project["id"], "quiz")
    assert updated["dataset_stem"] == "quiz"
    with pytest.raises(projects.ProjectError) as exc:
        projects.set_dataset_stem(project["id"], "a/b")
    assert exc.value.code == "invalid_dataset_stem"


# --------------------------------------------------------------------------- #
# CTL-PROJ-03: delete preview + modes + safety
# --------------------------------------------------------------------------- #

def test_CTL_PROJ_03_delete_preview_counts_and_sizes(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    run_id = _run(data_dir, project_id=project["id"], checkpoint_bytes=100, adapter_bytes=40)
    _export(data_dir, run_id, project["id"], size=50)

    detail = projects.project_detail(project["id"])
    preview = detail["delete_preview"]
    assert preview["run_count"] == 1
    assert preview["export_count"] == 1
    assert preview["checkpoint_bytes"] == 100
    assert preview["adapter_bytes"] == 42  # "{}" config (2) + 40 weights
    assert preview["export_bytes"] == 50
    assert preview["active_run"] is False
    assert preview["unsafe_paths"] == 0
    assert detail["run_count"] == 1
    assert detail["exports"][0]["run_id"] == run_id


def test_CTL_PROJ_03_list_only_delete_keeps_rows_and_files(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    run_id = _run(data_dir, project_id=project["id"])
    export_id = _export(data_dir, run_id, project["id"])
    projects.set_active_project(project["id"])
    dataset_file = data_dir / "datasets" / "quiz-train.jsonl"
    dataset_file.parent.mkdir(parents=True, exist_ok=True)
    dataset_file.write_text("{}\n", encoding="utf-8")

    result = projects.delete_project(project["id"], mode="list_only")
    assert result["deleted"] is True and result["mode"] == "list_only"
    assert _count("SELECT COUNT(*) FROM projects WHERE id = ?", (project["id"],)) == 0
    assert _count("SELECT COUNT(*) FROM runs WHERE id = ? AND project_id IS NULL", (run_id,)) == 1
    assert _count("SELECT COUNT(*) FROM exports WHERE id = ? AND project_id IS NULL", (export_id,)) == 1
    assert (data_dir / "runs" / str(run_id) / "output").exists()
    assert (data_dir / "exports" / f"export-{run_id}").exists()
    assert dataset_file.exists()
    assert settings_mod.get_settings()["active_project_id"] is None


def test_CTL_PROJ_03_files_delete_removes_exactly_previewed_work(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    run_id = _run(data_dir, project_id=project["id"], checkpoint_bytes=10)
    _export(data_dir, run_id, project["id"])
    dataset_file = data_dir / "datasets" / "quiz-train.jsonl"
    dataset_file.parent.mkdir(parents=True, exist_ok=True)
    dataset_file.write_text("{}\n", encoding="utf-8")

    result = projects.delete_project(project["id"], mode="files")
    assert result["deleted"] is True and result["partial"] is False
    assert result["freed_bytes"] > 0
    assert not (data_dir / "runs" / str(run_id)).exists()
    assert not (data_dir / "exports" / f"export-{run_id}").exists()
    assert _count("SELECT COUNT(*) FROM runs WHERE id = ?", (run_id,)) == 0
    assert _count("SELECT COUNT(*) FROM exports WHERE run_id = ?", (run_id,)) == 0
    assert _count("SELECT COUNT(*) FROM evaluation_scores WHERE run_id = ?", (run_id,)) == 0
    assert _count("SELECT COUNT(*) FROM projects WHERE id = ?", (project["id"],)) == 0
    assert dataset_file.exists()  # datasets are never deleted with a project


def test_CTL_PROJ_03_active_run_or_export_blocks_both_modes(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    run_id = _run(data_dir, project_id=project["id"], status="running")
    for mode in ("list_only", "files"):
        with pytest.raises(projects.ProjectError) as exc:
            projects.delete_project(project["id"], mode=mode)
        assert exc.value.code == "project_active"
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET status = 'completed' WHERE id = ?", (run_id,))
        conn.commit()
    finally:
        conn.close()
    _export(data_dir, run_id, project["id"], status="running")
    with pytest.raises(projects.ProjectError) as exc:
        projects.delete_project(project["id"], mode="list_only")
    assert exc.value.code == "project_active"
    assert _count("SELECT COUNT(*) FROM projects WHERE id = ?", (project["id"],)) == 1


def test_CTL_PROJ_03_tampered_path_refuses_files_delete(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    run_id = _run(data_dir, project_id=project["id"])
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET output_dir = '/outside/the/roots/output' WHERE id = ?", (run_id,))
        conn.commit()
    finally:
        conn.close()

    detail = projects.project_detail(project["id"])
    assert detail["delete_preview"]["unsafe_paths"] >= 1
    with pytest.raises(projects.ProjectError) as exc:
        projects.delete_project(project["id"], mode="files")
    assert exc.value.code == "corrupt_project_paths"
    # Nothing removed: rows (and the list-only path) still intact.
    assert _count("SELECT COUNT(*) FROM runs WHERE id = ?", (run_id,)) == 1
    assert _count("SELECT COUNT(*) FROM projects WHERE id = ?", (project["id"],)) == 1


def test_CTL_PROJ_03_partial_file_failure_keeps_unremoved_rows(
    data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = projects.create_project("Quiz", goal="answer", dataset_stem="quiz")
    first = _run(data_dir, project_id=project["id"], started_at="2026-01-01T00:00:00+00:00")
    second = _run(data_dir, project_id=project["id"], started_at="2026-01-02T00:00:00+00:00")
    real_remove = storage_ops._remove_tree

    def flaky_remove(path: Path) -> int:
        if str(second) in path.parts:  # exact path segment, not a substring
            raise OSError("simulated failure")
        return real_remove(path)

    monkeypatch.setattr(storage_ops, "_remove_tree", flaky_remove)
    result = projects.delete_project(project["id"], mode="files")
    assert result["deleted"] is False and result["partial"] is True
    assert [item["id"] for item in result["remaining_items"]] == [second]
    # Removed run's rows are gone; the unremoved run and the project stay.
    assert _count("SELECT COUNT(*) FROM runs WHERE id = ?", (first,)) == 0
    assert _count("SELECT COUNT(*) FROM runs WHERE id = ?", (second,)) == 1
    assert _count("SELECT COUNT(*) FROM projects WHERE id = ?", (project["id"],)) == 1
    assert not (data_dir / "runs" / str(first)).exists()
    assert (data_dir / "runs" / str(second)).exists()


def test_CTL_PROJ_03_delete_rejects_unknown_mode_and_project(data_dir: Path) -> None:
    project = projects.create_project("Quiz", goal="answer")
    with pytest.raises(projects.ProjectError) as exc:
        projects.delete_project(project["id"], mode="explode")
    assert exc.value.code == "invalid_mode"
    with pytest.raises(projects.ProjectError) as exc:
        projects.delete_project(999_999, mode="list_only")
    assert exc.value.code == "project_not_found"


# --------------------------------------------------------------------------- #
# A6: project names/goals never enter diagnostics (counts only) or logs
# --------------------------------------------------------------------------- #

def test_CTL_PROJ_06_diagnostics_bundle_has_counts_but_no_project_text(data_dir: Path) -> None:
    marker = "DistinctiveProjectMarker42"
    project = projects.create_project(marker, goal="answer")
    _run(data_dir, project_id=project["id"])

    bundle = diagnostics.build_diagnostics_bundle()
    with zipfile.ZipFile(bundle["path"]) as archive:
        texts = {name: archive.read(name).decode("utf-8") for name in archive.namelist()}
    joined = "\n".join(texts.values())
    assert marker not in joined
    summary = json.loads(texts["summary.json"])
    assert summary["counts"]["projects"]["total"] == 1
    assert summary["counts"]["projects"]["archived"] == 0
    # run summaries carry no project name either
    assert marker not in json.dumps(summary["runs"])


def test_projects_summary_returns_real_projects(data_dir: Path) -> None:
    from ts_backend.history import service as hist

    quiz = projects.create_project("quiz", goal="answer", dataset_stem="quiz")
    drill = projects.create_project("drill", goal="style", dataset_stem="drill")
    _run(data_dir, project_id=drill["id"], stem="drill", status="failed", started_at="2026-01-03T00:00:00+00:00")
    _run(data_dir, project_id=quiz["id"], stem="quiz", status="paused", started_at="2026-01-04T00:00:00+00:00")

    summaries = hist.projects_summary()
    by_stem = {p["dataset_stem"]: p for p in summaries}
    assert set(by_stem) == {"quiz", "drill"}
    assert by_stem["drill"]["name"] == "drill"
    assert by_stem["drill"]["id"] == drill["id"]
    assert by_stem["drill"]["goal"] == "style"
    assert by_stem["drill"]["run_count"] == 1
    assert by_stem["quiz"]["latest_status"] == "paused"
    # Unassigned runs do not invent projects.
    _run(data_dir, stem="orphan", started_at="2026-01-05T00:00:00+00:00")
    assert "orphan" not in {p["dataset_stem"] for p in hist.projects_summary()}
    assert sqlite3.connect(data_dir / "ts_backend.db").execute("SELECT 1").fetchone() == (1,)
