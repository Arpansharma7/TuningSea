"""Control-chain ratchet (Phase 0 audit artifact).

The generator in ``app/scripts/control_chain.py`` traces every UI control to a
backend handler. These tests pin the current inventory so a future change
cannot silently add a dead control, an unallowlisted route, or a missing file
in ``npm run check``. Known drift is listed explicitly by finding ID; fixing a
finding means updating the expectation in the same commit.
"""

from __future__ import annotations

import sys
from collections import Counter
from pathlib import Path

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP / "scripts"))

import control_chain as cc  # noqa: E402

KNOWN_PRELOAD_UNUSED = {"spikeTraining"}  # TD-10 / AUDIT-09
KNOWN_ORPHAN_HANDLERS = {"guided-goto-runs"}  # AUDIT-05
KNOWN_UNRENDERED_IDS = {"adv-train-panel"}  # AUDIT-04
KNOWN_API_NEVER_CALLED = {
    # Real-projects CRUD has backend + bridge but no UI consumer yet (AUDIT-07).
    "archiveProject",
    "createProject",
    "deleteProject",
    "projectItem",
    "projects",
    "renameProject",
    "setActiveProject",
    "setProjectDataset",
    # Small dead bridge surface (AUDIT-08).
    "exportItem",
    "hasToken",
    "historyBest",
}
KNOWN_MAIN_DIRECT = {
    "POST /v1/system/hf-token (write_hf_token)",
    "POST /v1/system/shutdown (shutdown)",
}


def _names(items: list[str]) -> set[str]:
    return {item.split(" (")[0] for item in items}


def test_preload_block_bodied_and_local_helpers_parse() -> None:
    preload = cc.parse_preload()
    history_runs = preload["historyRuns"]
    assert history_runs.kind == "request"
    assert history_runs.method == "GET"
    assert [(v.path, v.keys) for v in history_runs.variants] == [("/v1/system/history/runs", None)]
    assert preload["pathForFile"].kind == "local"
    assert preload["onEvent"].channel == "ts:event"


def test_render_routes_and_api_members_parse() -> None:
    routes, cases, nav = cc.parse_render_routes()
    assert routes == ["projects", "guided", "data", "models", "runs", "evaluation", "library", "settings"]
    assert set(cases) == set(routes) - {"projects"}  # projects is the default branch
    assert set(nav) == set(routes)

    api_map, members = cc.parse_api()
    assert api_map["onEvent"] == "onEvent"
    assert api_map["hasToken"] == "hasToken"
    assert api_map["bridge"] is None
    assert {"historyRuns", "projects", "createProject"} <= members


def test_control_chain_statuses_have_no_broken_links() -> None:
    chains, _reverse = cc.build_chains()
    counts = Counter(c.status for c in chains)
    assert counts["works"] > 0
    assert counts["works-local"] > 0
    for broken in (
        "dead-no-handler",
        "broken-api-missing",
        "broken-preload-missing",
        "broken-main-channel",
        "blocked-by-allowlist",
        "blocked-by-query-rules",
        "broken-no-backend-route",
        "unresolved-dynamic",
    ):
        assert counts[broken] == 0, (broken, [c.action for c in chains if c.status == broken])


def test_control_chain_reverse_ratchet() -> None:
    _chains, reverse = cc.build_chains()
    findings = cc.reverse_findings(reverse)

    assert findings["backend_routes_not_allowlisted"] == []
    assert set(findings["backend_routes_main_direct"]) == KNOWN_MAIN_DIRECT
    assert findings["allowlist_routes_no_preload"] == []
    assert set(findings["preload_helpers_unused_by_api"]) == KNOWN_PRELOAD_UNUSED
    assert findings["api_calls_with_no_api_function"] == []
    assert findings["preload_channels_main_missing"] == []
    assert findings["nav_routes_not_in_routes_list"] == []
    assert findings["routes_without_render_case"] == []
    assert findings["ui_files_missing_from_npm_check"] == []
    assert findings["npm_check_entries_missing_files"] == []
    assert set(findings["api_functions_never_called"]) == KNOWN_API_NEVER_CALLED
    assert _names(findings["handlers_without_emitter"]) == KNOWN_ORPHAN_HANDLERS
    assert _names(findings["ids_queried_but_never_rendered"]) == KNOWN_UNRENDERED_IDS


def test_every_emitted_action_resolves_or_is_classified() -> None:
    chains, _reverse = cc.build_chains()
    by_action = {c.action: c for c in chains}
    # Spot-check the template-literal families that are easiest to mis-parse.
    assert by_action["eval-score-"].status == "works"
    assert {h.action for h in by_action["eval-score-"].handlers} == {
        "eval-score-validation",
        "eval-score-held_out",
    }
    assert by_action["library-export:adapter:"].status == "works"
    assert by_action["route:runs"].status == "works"
