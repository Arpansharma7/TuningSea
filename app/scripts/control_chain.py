#!/usr/bin/env python3
"""Control-chain inventory generator (Phase 0 end-to-end logic audit).

For every interactive control in ``app/ui`` this script traces the full chain

    DOM control -> data-action / listener -> app.js handler -> TS.api.* ->
    preload named helper -> main.cjs IPC_ROUTES (+ per-route query rules) ->
    FastAPI route -> handler function

and classifies the control (works / local-only / coming-soon / dead / broken
link), plus the reverse views (backend routes with no UI, allowlist entries
no preload uses, preload helpers no api.js calls, api functions no module
calls, element ids referenced but never rendered).

It is the single source of the control matrix in the audit report: run it to
regenerate, never edit a matrix by hand.

Usage (from ``app/``):
    python scripts/control_chain.py                 # markdown to stdout
    python scripts/control_chain.py --format csv    # csv to stdout
    python scripts/control_chain.py --out out/x.md  # write a file
    python scripts/control_chain.py --json out/x.json

Invariants guarded by ``tests/python/test_control_chain.py`` (the ratchet):
every emitted control has a handler, every handler has an emitter, every
``api.*`` call exists, every preload helper is allowlisted, every allowlisted
route exists in the backend, every backend route is allowlisted or fetched by
main directly, and the reverse lists stay empty except for the explicitly
documented known-drift entries keyed by finding ID.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

APP = Path(__file__).resolve().parents[1]
UI = APP / "ui"

# --------------------------------------------------------------------------- #
# data model
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class Emission:
    """One place a control is emitted into the DOM."""

    action: str  # literal action, family prefix ('x:'), route:x, #id, coming-soon
    file: str  # ui-relative path
    line: int
    kind: str  # button | button-family | data-action | route | coming-soon | info | special | shell
    detail: str = ""  # button label / raw snippet


@dataclass(frozen=True)
class Handler:
    """One dispatch branch in app.js (or a special listener)."""

    action: str  # exact action or family prefix ending in ':'
    file: str
    line: int
    is_prefix: bool


@dataclass
class Chain:
    """Resolved chain for one control."""

    action: str
    emissions: list[Emission] = field(default_factory=list)
    handlers: list[Handler] = field(default_factory=list)
    module_calls: list[str] = field(default_factory=list)  # TS.<mod>.<fn>
    api_calls: list[str] = field(default_factory=list)
    preload: list[str] = field(default_factory=list)  # helper names
    routes: list[str] = field(default_factory=list)  # 'GET /v1/...'
    backend: list[str] = field(default_factory=list)  # 'GET /v1/... -> fn'
    status: str = ""
    note: str = ""

    @property
    def handler(self) -> Handler | None:
        return self.handlers[0] if self.handlers else None


@dataclass(frozen=True)
class PathVariant:
    path: str  # no query, ${...} placeholders removed
    keys: tuple[str, ...] | None  # None = dynamic query (built at runtime)


@dataclass(frozen=True)
class PreloadCall:
    helper: str
    kind: str  # 'request' | 'channel'
    method: str
    variants: tuple[PathVariant, ...]  # for kind='request'
    channel: str  # for kind='channel'


# --------------------------------------------------------------------------- #
# small parsing utilities
# --------------------------------------------------------------------------- #


def _line_of(text: str, idx: int) -> int:
    return text.count("\n", 0, idx) + 1


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def split_call_args(text: str, open_pos: int) -> list[str] | None:
    """Split the argument list of a call whose '(' is at ``open_pos``.

    Handles nested calls, single/double quotes and backtick templates with
    ``${...}`` expressions (which may themselves contain braces/quotes).
    """
    args: list[str] = []
    depth = 0
    start = open_pos + 1
    i = open_pos
    quote: str | None = None
    template_expr_depth = 0
    while i < len(text):
        ch = text[i]
        if quote is not None:
            if ch == "\\":
                i += 2
                continue
            if quote == "`" and ch == "$" and i + 1 < len(text) and text[i + 1] == "{":
                template_expr_depth += 1
                i += 2
                continue
            if quote == "`" and template_expr_depth and ch == "}":
                template_expr_depth -= 1
                i += 1
                continue
            if template_expr_depth == 0 and ch == quote:
                quote = None
            i += 1
            continue
        if ch in "'\"`":
            quote = ch
            i += 1
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if depth == 0:
                args.append(text[start:i].strip())
                return args
        elif ch == "," and depth == 1:
            args.append(text[start:i].strip())
            start = i + 1
        i += 1
    return None


def strip_quotes(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] in "'\"" and value[-1] == value[0]:
        return value[1:-1]
    if len(value) >= 2 and value[0] == "`" and value[-1] == "`":
        return value[1:-1]
    return value


def family_of(action_expr: str) -> tuple[str, bool]:
    """Turn a raw h.button second argument into (action, is_family).

    ``'train-start'``                    -> ('train-start', False)
    ``storage-delete-run:${job.id}``     -> ('storage-delete-run:', True)
    ``eval-score-${split}``              -> ('eval-score-', True)
    """
    raw = strip_quotes(action_expr)
    if "${" not in raw:
        return raw, False
    return raw.split("${", 1)[0], True


def _strip_strings(line: str) -> str:
    return re.sub(r"'[^']*'|\"[^\"]*\"|`[^`]*`", "", line)


# --------------------------------------------------------------------------- #
# emitters (ui/*.js + index.html)
# --------------------------------------------------------------------------- #


def parse_emissions() -> list[Emission]:
    emissions: list[Emission] = []

    html = _read(UI / "index.html")
    for m in re.finditer(r'data-route="([a-z-]+)"', html):
        emissions.append(Emission(f"route:{m.group(1)}", "ui/index.html", _line_of(html, m.start()), "route"))
    # Static controls declared in the markup emit actions too (e.g. the boot
    # screen's retry button); their handlers live in the delegated switch.
    for m in re.finditer(r'data-action="([^"]+)"', html):
        emissions.append(Emission(m.group(1), "ui/index.html", _line_of(html, m.start()), "data-action"))
    for special, kind in (("theme-toggle", "special"), ("modal", "special"), ("toast", "shell"), ("view", "shell")):
        needle = f'id="{special}"'
        if needle in html:
            emissions.append(Emission(f"#{special}", "ui/index.html", _line_of(html, html.index(needle)), kind))

    for path in sorted(UI.glob("*.js")):
        rel = f"ui/{path.name}"
        text = _read(path)

        for m in re.finditer(r'data-action="([^"]+)"', text):
            raw_action = m.group(1)
            if raw_action.startswith("${"):
                continue  # helper definition template, e.g. data-action="${esc(action)}"
            if "${" in raw_action:
                action, _is_family = family_of(raw_action)
                emissions.append(
                    Emission(action, rel, _line_of(text, m.start()), "data-action-family", raw_action)
                )
            elif re.fullmatch(r"[A-Za-z0-9_:-]+", raw_action):
                emissions.append(Emission(raw_action, rel, _line_of(text, m.start()), "data-action"))

        for m in re.finditer(r'data-route="([a-z-]+)"', text):
            emissions.append(Emission(f"route:{m.group(1)}", rel, _line_of(text, m.start()), "route"))

        for m in re.finditer(r"h\.button\(", text):
            args = split_call_args(text, m.end() - 1)
            if not args or len(args) < 2:
                continue
            second = args[1].strip()
            label = strip_quotes(args[0])
            if re.fullmatch(r"[A-Za-z_$][\w$]*", second):
                # parameterised action: resolve through call sites of the
                # enclosing function, e.g. promptFormHtml('eval-ask-guided')
                enc = _enclosing_function(text, m.start())
                if enc:
                    found = False
                    for cm in re.finditer(re.escape(enc) + r"\(\s*'([A-Za-z0-9_:-]+)'", text):
                        found = True
                        emissions.append(
                            Emission(cm.group(1), rel, _line_of(text, m.start()), "button", f"{label} (via {enc})")
                        )
                    if not found:
                        # Object-literal call sites, e.g. submitAction: 'project-create-confirm'
                        for cm in re.finditer(re.escape(second) + r"\s*:\s*'([A-Za-z0-9_:-]+)'", text):
                            found = True
                            emissions.append(
                                Emission(cm.group(1), rel, _line_of(text, m.start()), "button", f"{label} (via {enc})")
                            )
                    if found:
                        continue
                emissions.append(Emission(f"DYNAMIC:{second}", rel, _line_of(text, m.start()), "button", label))
                continue
            action, is_family = family_of(second)
            emissions.append(
                Emission(action, rel, _line_of(text, m.start()), "button-family" if is_family else "button", label)
            )

        for m in re.finditer(r"h\.comingSoonButton\(", text):
            args = split_call_args(text, m.end() - 1)
            label = strip_quotes(args[0]) if args else ""
            emissions.append(Emission(f"coming-soon:{label}", rel, _line_of(text, m.start()), "coming-soon", label))

        for m in re.finditer(r"h\.info\(", text):
            args = split_call_args(text, m.end() - 1)
            label = strip_quotes(args[0]) if args else ""
            emissions.append(Emission(f"info:{label}", rel, _line_of(text, m.start()), "info", label))

        # element ids rendered into the DOM (inputs/panels the UI queries)
        for m in re.finditer(r'\bid="([A-Za-z][\w-]*)"', text):
            emissions.append(Emission(f"id:{m.group(1)}", rel, _line_of(text, m.start()), "element-id"))

    for m in re.finditer(r'\bid="([A-Za-z][\w-]*)"', html):
        emissions.append(Emission(f"id:{m.group(1)}", "ui/index.html", _line_of(html, m.start()), "element-id"))

    # special controls rendered from templates (dispatched by id in app.js)
    for ident in ("dropzone", "data-file", "model-quant"):
        needle = f'id="{ident}"'
        for path in sorted(UI.glob("*.js")):
            text = _read(path)
            if needle in text:
                emissions.append(
                    Emission(f"#{ident}", f"ui/{path.name}", _line_of(text, text.index(needle)), "special")
                )
                break

    return emissions


def _enclosing_function(text: str, pos: int) -> str | None:
    best: tuple[int, str] | None = None
    for m in re.finditer(r"(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(", text):
        if m.start() < pos:
            best = (m.start(), m.group(1))
    return best[1] if best else None


# --------------------------------------------------------------------------- #
# handlers (app.js central dispatch + special listeners)
# --------------------------------------------------------------------------- #


def parse_handlers() -> tuple[dict[str, Handler], dict[str, Handler]]:
    """Return (exact handlers, prefix handlers) keyed by action."""
    text = _read(UI / "app.js")
    exact: dict[str, Handler] = {}
    prefix: dict[str, Handler] = {}
    for m in re.finditer(r"action\s*===\s*'([A-Za-z0-9_:-]+)'", text):
        exact.setdefault(m.group(1), Handler(m.group(1), "ui/app.js", _line_of(text, m.start()), False))
    for m in re.finditer(r"action\.startsWith\('([A-Za-z0-9_:-]+)'\)", text):
        prefix.setdefault(m.group(1), Handler(m.group(1), "ui/app.js", _line_of(text, m.start()), True))
    # route navigation fallback: `e.target.closest('[data-route]')`
    if "closest('[data-route]')" in text:
        line = _line_of(text, text.index("closest('[data-route]')"))
        exact.setdefault("route:*", Handler("route:*", "ui/app.js", line, False))
    # special non-action listeners handled in app.js
    for ident, needle in (
        ("#theme-toggle", "closest('#theme-toggle')"),
        ("#dropzone", "closest('#dropzone')"),
        ("#data-file", "e.target.id !== 'data-file'"),
        ("#model-quant", "e.target.id === 'model-quant'"),
    ):
        if needle in text:
            exact.setdefault(ident, Handler(ident, "ui/app.js", _line_of(text, text.index(needle)), False))
    # settings.js modal Escape/cancel handler
    settings = _read(UI / "settings.js")
    if "addEventListener('cancel'" in settings:
        line = _line_of(settings, settings.index("addEventListener('cancel'"))
        exact.setdefault("#modal", Handler("#modal", "ui/settings.js", line, False))
    return exact, prefix


def handler_block(handler: Handler) -> str:
    """Return the source of the if-block that starts at the handler line."""
    lines = _read(UI / Path(handler.file).name).splitlines()
    start = handler.line - 1
    if start >= len(lines) or "if (" not in lines[start]:
        return ""
    first = lines[start]
    if _strip_strings(first).count("{") <= _strip_strings(first).count("}"):
        return first  # one-liner block
    out = [first]
    for line in lines[start + 1 :]:
        out.append(line)
        if line == "    }":
            break
    return "\n".join(out)


# --------------------------------------------------------------------------- #
# api.js / preload.cjs / main.cjs / app.py
# --------------------------------------------------------------------------- #


def parse_api() -> tuple[dict[str, str | None], set[str]]:
    """Return (api function -> preload helper or None if local, all members)."""
    text = _read(UI / "api.js")
    start = text.index("const api = {")
    end = text.index("\n  };", start)
    body = text[start:end]
    mapping: dict[str, str | None] = {}
    members: set[str] = set()
    # Member starts are the lines indented by four spaces inside the object.
    # Segmenting on those starts handles both one-line and multi-line bodies.
    starts = list(re.finditer(r"^    ([A-Za-z_$][\w$]*)\s*(?:\(|,)", body, re.M))
    for i, m in enumerate(starts):
        name = m.group(1)
        seg_end = starts[i + 1].start() if i + 1 < len(starts) else len(body)
        segment = body[m.start() : seg_end]
        members.add(name)
        dm = re.search(r"desktop\.([A-Za-z_$][\w$]*)", segment)
        mapping[name] = dm.group(1) if dm else None
    return mapping, members


def parse_api_usage() -> dict[str, list[tuple[str, int]]]:
    usage: dict[str, list[tuple[str, int]]] = {}
    for path in sorted(UI.glob("*.js")):
        text = _read(path)
        if path.name == "api.js":
            # Local helpers (bridge/ok/available) are used as bare calls inside
            # api.js itself; count those so the reverse view doesn't flag them.
            for m in re.finditer(r"(?<![\w$.])(bridge|ok|available)\(", text):
                usage.setdefault(m.group(1), []).append((f"ui/{path.name}", _line_of(text, m.start())))
            continue
        for pat in (r"\bapi\.([A-Za-z_$][\w$]*)\(", r"\bwindow\.TS\.api\.([A-Za-z_$][\w$]*)\("):
            for m in re.finditer(pat, text):
                usage.setdefault(m.group(1), []).append((f"ui/{path.name}", _line_of(text, m.start())))
        # indirect dispatch: history.js apiMethod('historyRuns')
        for m in re.finditer(r"apiMethod\(\s*'([A-Za-z_$][\w$]*)'\s*\)", text):
            usage.setdefault(m.group(1), []).append((f"ui/{path.name}", _line_of(text, m.start())))
    return usage


def parse_preload() -> dict[str, PreloadCall]:
    text = _read(APP / "preload.cjs")
    calls: dict[str, PreloadCall] = {}
    # Segment the exposed object on its two-space-indented entries. This
    # handles expression-bodied helpers and block-bodied helpers such as
    # historyRuns (which builds its query string before returning invoke()).
    starts = list(re.finditer(r"^  ([A-Za-z_$][\w$]*)\s*:", text, re.M))
    for i, m in enumerate(starts):
        helper = m.group(1)
        seg_end = starts[i + 1].start() if i + 1 < len(starts) else len(text)
        segment = text[m.start() : seg_end]
        invoke = re.search(r"ipcRenderer\.invoke\(", segment)
        if invoke:
            args = split_call_args(segment, invoke.end() - 1)
            if not args:
                continue
            invoke_args = ", ".join(args)
            if "'ts:request'" in invoke_args or '"ts:request"' in invoke_args:
                method = re.search(r"method:\s*'([A-Z]+)'", invoke_args)
                if not method:
                    continue
                variants: list[PathVariant] = []
                for pm in re.finditer(r"['`](/v1/[^'`]+)['`]", invoke_args):
                    raw = pm.group(1)
                    path_part, _, query = raw.partition("?")
                    path_part = re.sub(r"\$\{[^}]*\}", "", path_part)
                    if not query:
                        # A trailing ${suffix} means the query is built at runtime.
                        variants.append(PathVariant(path_part, None if "${suffix}" in raw else ()))
                        continue
                    keys: list[str] = []
                    dynamic = False
                    for pair in query.split("&"):
                        key = pair.split("=", 1)[0]
                        if "${" in key:
                            dynamic = True
                            break
                        keys.append(key)
                    variants.append(PathVariant(path_part, None if dynamic else tuple(keys)))
                if variants:
                    calls[helper] = PreloadCall(helper, "request", method.group(1), tuple(variants), "")
            else:
                channel = re.search(r"'(ts:[^']+)'", invoke_args)
                if channel:
                    calls[helper] = PreloadCall(helper, "channel", "", (), channel.group(1))
            continue
        on_listener = re.search(r"ipcRenderer\.on\('([^']+)'", segment)
        if on_listener:
            calls[helper] = PreloadCall(helper, "channel", "", (), on_listener.group(1))
        elif "webUtils." in segment:
            calls[helper] = PreloadCall(helper, "local", "", (), "")
    return calls


@dataclass(frozen=True)
class MainRoutes:
    allowlist: dict[str, tuple[str, str]]  # 'GET /v1/..' -> (method, path)
    id_query_routes: dict[str, str]  # 'GET /v1/..' -> query key
    history_keys: tuple[str, ...]
    main_channels: dict[str, int]  # channel -> line
    direct_fetch_paths: tuple[str, ...]  # backend paths main fetches itself
    text: str


def parse_main() -> MainRoutes:
    text = _read(APP / "main.cjs")
    allowlist: dict[str, tuple[str, str]] = {}
    for m in re.finditer(r"\[\s*'([A-Z]+)\s+([^']+)'\s*,", text):
        allowlist[f"{m.group(1)} {m.group(2)}"] = (m.group(1), m.group(2))
    id_query: dict[str, str] = {}
    iq = re.search(r"ID_QUERY_ROUTES\s*=\s*new Map\(\[(.*?)\]\)", text, re.S)
    if iq:
        for m in re.finditer(r"\[\s*'([A-Z]+ [^']+)'\s*,\s*'([^']+)'\s*\]", iq.group(1)):
            id_query[m.group(1)] = m.group(2)
    hist = re.search(r"HISTORY_QUERY_KEYS\s*=\s*new Set\(\[(.*?)\]\)", text, re.S)
    history_keys = tuple(re.findall(r"'([^']+)'", hist.group(1))) if hist else ()
    channels = {m.group(1): _line_of(text, m.start()) for m in re.finditer(r"ipcMain\.handle\('([^']+)'", text)}
    direct = tuple(sorted(set(re.findall(r"127\.0\.0\.1:\$\{backendPort\}(/v1/[A-Za-z0-9/_-]+)", text))))
    return MainRoutes(allowlist, id_query, history_keys, channels, direct, text)


@dataclass(frozen=True)
class BackendRoute:
    method: str
    path: str
    fn: str
    line: int


def parse_backend() -> list[BackendRoute]:
    text = _read(APP / "ts_backend" / "app.py")
    routes: list[BackendRoute] = []
    for m in re.finditer(r'@app\.(get|post|put|delete)\("([^"]+)"', text):
        fn = re.search(r"def\s+([A-Za-z_]\w*)", text[m.end() : m.end() + 400])
        routes.append(
            BackendRoute(m.group(1).upper(), m.group(2), fn.group(1) if fn else "?", _line_of(text, m.start()))
        )
    return routes


def parse_render_routes() -> tuple[list[str], dict[str, int], dict[str, int]]:
    """app.js `routes` list, render() switch cases, nav data-route values."""
    text = _read(UI / "app.js")
    rm = re.search(r"const routes\s*=\s*\[(.*?)\]", text, re.S)
    routes = re.findall(r"'([^']+)'", rm.group(1)) if rm else []
    cases = {m.group(1): _line_of(text, m.start()) for m in re.finditer(r"case\s+'([^']+)'\s*:", text)}
    nav: dict[str, int] = {}
    for path in [UI / "index.html", *sorted(UI.glob("*.js"))]:
        t = _read(path)
        for m in re.finditer(r'data-route="([a-z-]+)"', t):
            nav.setdefault(m.group(1), _line_of(t, m.start()))
    return routes, cases, nav


def parse_check_list() -> tuple[set[str], set[str]]:
    """package.json `check` script coverage vs actual ui/*.js files."""
    pkg = json.loads(_read(APP / "package.json"))
    check = pkg.get("scripts", {}).get("check", "")
    listed = set(re.findall(r"ui/([a-z-]+\.js)", check))
    actual = {p.name for p in UI.glob("*.js")}
    return listed, actual


def parse_id_references() -> dict[str, list[tuple[str, int]]]:
    """Element ids the code queries (h.$('#x'), closest('#x'), e.target.id)."""
    refs: dict[str, list[tuple[str, int]]] = {}
    for path in [UI / "app.js", *sorted(UI.glob("*.js"))]:
        text = _read(path)
        rel = f"ui/{path.name}"
        for pat in (
            r"h\.\$\(['\"]#([\w-]+)['\"]",
            r"closest\(['\"]#([\w-]+)['\"]",
            r"e\.target\.id\s*===\s*['\"]([\w-]+)['\"]",
            r"e\.target\.id\s*!==\s*['\"]([\w-]+)['\"]",
            r"querySelector\(['\"]#([\w-]+)['\"]",
        ):
            for m in re.finditer(pat, text):
                refs.setdefault(m.group(1), []).append((rel, _line_of(text, m.start())))
    return refs


# --------------------------------------------------------------------------- #
# chain resolution
# --------------------------------------------------------------------------- #

_JS_RESERVED = {"if", "while", "for", "switch", "catch", "function", "return", "typeof", "new", "await", "void"}


@dataclass
class _Resolver:
    module_calls: list[str] = field(default_factory=list)
    api_calls: list[str] = field(default_factory=list)
    seen: set[str] = field(default_factory=set)

    def resolve_ts_call(self, mod: str, fn: str, depth: int = 0) -> None:
        call = f"TS.{mod}.{fn}"
        self.module_calls.append(call)
        self._resolve_in_file(UI / f"{mod}.js", fn, depth)

    def _resolve_in_file(self, mod_path: Path, fn: str, depth: int) -> None:
        if depth > 5:
            return
        key = f"{mod_path.name}:{fn}"
        if key in self.seen:
            return
        self.seen.add(key)
        if not mod_path.exists():
            return
        text = _read(mod_path)
        dm = re.search(rf"(?:async\s+)?function\s+{re.escape(fn)}\s*\(", text)
        if not dm:
            return
        body = _function_body(text, dm.start())
        for am in re.finditer(r"\bapi\.([A-Za-z_$][\w$]*)\(", body):
            self.api_calls.append(am.group(1))
        # cross-module: window.TS.<m>.<f>(
        for m in re.finditer(r"\bwindow\.(?:TS\.)?([a-z]+)\.([A-Za-z_$][\w$]*)\(", body):
            self.resolve_ts_call(m.group(1), m.group(2), depth + 1)
        # same-module sibling: bare f( where function f exists in this file
        defined = set(re.findall(r"(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(", text))
        for m in re.finditer(r"(?<![\w$.])([A-Za-z_$][\w$]*)\(", body):
            name = m.group(1)
            if name in _JS_RESERVED or name in defined and name == fn:
                continue
            if name in defined:
                self._resolve_in_file(mod_path, name, depth + 1)


def _function_body(text: str, start: int) -> str:
    lines = text[start:].splitlines()
    out = [lines[0]] if lines else []
    for line in lines[1:]:
        out.append(line)
        if line == "  }":
            break
    return "\n".join(out)


def find_handlers(action: str, is_family: bool, exact: dict[str, Handler], prefix: dict[str, Handler]) -> list[Handler]:
    if not is_family:
        if action in exact:
            return [exact[action]]
        return [h for p, h in prefix.items() if action.startswith(p)]
    # family from a template literal: 'eval-score-', 'library-export:adapter:'
    out: list[Handler] = []
    for p, h in prefix.items():
        if action.startswith(p) or p.startswith(action):
            out.append(h)
    for k, h in exact.items():
        if k.startswith(action):
            out.append(h)
    # stable, de-duplicated by action (two exact actions can share one line/block)
    seen: set[tuple[str, str, int]] = set()
    uniq: list[Handler] = []
    for h in out:
        key = (h.action, h.file, h.line)
        if key not in seen:
            seen.add(key)
            uniq.append(h)
    return uniq


def build_chains() -> tuple[list[Chain], dict[str, object]]:
    emissions = parse_emissions()
    exact, prefix = parse_handlers()
    api_map, api_members = parse_api()
    api_usage = parse_api_usage()
    preload = parse_preload()
    main = parse_main()
    backend = parse_backend()
    backend_by_route = {f"{r.method} {r.path}": r for r in backend}

    by_action: dict[str, list[Emission]] = {}
    for e in emissions:
        if e.kind == "element-id":
            continue  # inventoried separately
        by_action.setdefault(e.action, []).append(e)

    chains: list[Chain] = []
    handled: set[str] = set()

    for action in sorted(by_action):
        emitted = by_action[action]
        is_family = any("family" in e.kind for e in emitted)
        chain = Chain(action=action, emissions=emitted)
        if action.startswith("route:"):
            chain.handlers = [exact["route:*"]] if "route:*" in exact else []
            chain.status = "works" if chain.handlers else "dead-no-handler"
            chains.append(chain)
            continue
        if action.startswith("coming-soon:"):
            chain.status = "coming-soon"
            chains.append(chain)
            continue
        if action.startswith("info:"):
            chain.status = "css-tooltip"
            chains.append(chain)
            continue
        if action.startswith("DYNAMIC:"):
            chain.status = "unresolved-dynamic"
            chain.note = "second argument is a variable with no literal call sites"
            chains.append(chain)
            continue
        if action.startswith("#") or action in ("#view", "#toast"):
            chain.handlers = [exact[action]] if action in exact else []
            chain.status = "works" if chain.handlers else "dead-no-handler"
            if action in ("#view", "#toast"):
                chain.status = "shell"
            chains.append(chain)
            continue

        chain.handlers = find_handlers(action, is_family, exact, prefix)
        if not chain.handlers:
            chain.status = "dead-no-handler"
            chains.append(chain)
            continue
        for h in chain.handlers:
            handled.add(h.action)

        resolver = _Resolver()
        for h in chain.handlers:
            block = handler_block(h)
            for m in re.finditer(r"\bwindow\.(?:TS\.)?([a-z]+)\.([A-Za-z_$][\w$]*)\(", block):
                resolver.resolve_ts_call(m.group(1), m.group(2))
            for am in re.finditer(r"\bapi\.([A-Za-z_$][\w$]*)\(", block):
                resolver.api_calls.append(am.group(1))
        chain.module_calls = sorted(set(resolver.module_calls))
        chain.api_calls = sorted(set(resolver.api_calls))

        if not chain.api_calls:
            chain.status = "works-local"
            chains.append(chain)
            continue

        worst = "works"
        note_parts: list[str] = []
        seen_helpers: set[str] = set()
        for name in chain.api_calls:
            if name not in api_members:
                worst = _worsen(worst, "broken-api-missing")
                note_parts.append(f"api.{name} not defined in api.js")
                continue
            helper = api_map.get(name)
            if helper is None:
                continue  # local api helper (ok/available/bridge): no bridge hop
            if helper in seen_helpers:
                continue
            seen_helpers.add(helper)
            chain.preload.append(helper)
            pc = preload.get(helper)
            if pc is None:
                worst = _worsen(worst, "broken-preload-missing")
                note_parts.append(f"preload helper {helper} missing")
                continue
            if pc.kind == "channel":
                if pc.channel not in main.main_channels and f"'{pc.channel}'" not in main.text:
                    worst = _worsen(worst, "broken-main-channel")
                    note_parts.append(f"main has no handler for {pc.channel}")
                continue
            for variant in pc.variants:
                route_key = f"{pc.method} {variant.path}"
                if route_key not in chain.routes:
                    chain.routes.append(route_key)
                if route_key not in main.allowlist:
                    worst = _worsen(worst, "blocked-by-allowlist")
                    note_parts.append(f"{route_key} not in IPC_ROUTES")
                    continue
                qerr = _query_rule_error(main, route_key, variant.keys)
                if qerr:
                    worst = _worsen(worst, "blocked-by-query-rules")
                    note_parts.append(qerr)
                br = backend_by_route.get(route_key)
                if br is None:
                    worst = _worsen(worst, "broken-no-backend-route")
                    note_parts.append(f"backend has no {route_key}")
                    continue
                entry = f"{route_key} -> {br.fn}"
                if entry not in chain.backend:
                    chain.backend.append(entry)
        chain.status = worst
        chain.note = "; ".join(dict.fromkeys(note_parts))
        chains.append(chain)

    # handlers with no emitter
    orphan_handlers: list[tuple[str, str, int]] = []
    for key, h in sorted({**exact, **prefix}.items()):
        if key in ("route:*", "#theme-toggle", "#dropzone", "#data-file", "#model-quant", "#modal"):
            continue  # specials are emitted as ids/routes elsewhere
        if key in handled:
            continue
        covered = any(
            e.action == key
            or (key.endswith(":") and e.action.startswith(key))
            or (e.action.endswith(":") and key.startswith(e.action))
            for e in emissions
        )
        if not covered:
            orphan_handlers.append((key, h.file, h.line))

    reverse = {
        "backend_routes": backend,
        "allowlist": main.allowlist,
        "id_query_routes": main.id_query_routes,
        "history_keys": main.history_keys,
        "main_channels": main.main_channels,
        "direct_fetch_paths": main.direct_fetch_paths,
        "preload": preload,
        "api_map": api_map,
        "api_members": api_members,
        "api_usage": api_usage,
        "orphan_handlers": orphan_handlers,
        "main_text": main.text,
        "emissions": emissions,
        "render_routes": parse_render_routes(),
        "check_list": parse_check_list(),
        "id_refs": parse_id_references(),
    }
    return chains, reverse


def _worsen(current: str, candidate: str) -> str:
    order = [
        "works",
        "works-local",
        "css-tooltip",
        "coming-soon",
        "shell",
        "dead-no-handler",
        "broken-api-missing",
        "broken-preload-missing",
        "broken-main-channel",
        "blocked-by-allowlist",
        "blocked-by-query-rules",
        "broken-no-backend-route",
        "unresolved-dynamic",
    ]
    return candidate if order.index(candidate) > order.index(current) else current


def _query_rule_error(main: MainRoutes, route_key: str, keys: tuple[str, ...] | None) -> str:
    if keys is None:
        # query built at runtime: the route must accept some query string
        if (
            route_key in ("GET /v1/system/history/runs", "GET /v1/system/projects")
            or route_key in main.id_query_routes
        ):
            return ""
        return f"{route_key} allows no query string but preload builds one at runtime"
    if not keys:
        return ""
    if route_key == "GET /v1/system/projects":
        if tuple(keys) != ("archived",):
            return "GET /v1/system/projects only allows query 'archived=<0|1|all>'"
        return ""
    if route_key == "GET /v1/system/history/runs":
        bad = [k for k in keys if k not in main.history_keys]
        if bad:
            return f"query keys {bad} not allowed on {route_key} (allowed: {list(main.history_keys)})"
        return ""
    id_key = main.id_query_routes.get(route_key)
    if id_key:
        if len(keys) != 1 or keys[0] != id_key:
            return f"{route_key} only allows query '{id_key}=<id>'"
        return ""
    return f"{route_key} allows no query string but preload sends {list(keys)}"


# --------------------------------------------------------------------------- #
# reverse views
# --------------------------------------------------------------------------- #


def reverse_findings(reverse: dict[str, object]) -> dict[str, list[str]]:
    backend: list[BackendRoute] = reverse["backend_routes"]  # type: ignore[assignment]
    allowlist: dict[str, tuple[str, str]] = reverse["allowlist"]  # type: ignore[assignment]
    preload: dict[str, PreloadCall] = reverse["preload"]  # type: ignore[assignment]
    api_map: dict[str, str | None] = reverse["api_map"]  # type: ignore[assignment]
    api_usage: dict[str, list[tuple[str, int]]] = reverse["api_usage"]  # type: ignore[assignment]
    direct: tuple[str, ...] = reverse["direct_fetch_paths"]  # type: ignore[assignment]
    main_text: str = reverse["main_text"] if "main_text" in reverse else ""  # type: ignore[assignment]

    out: dict[str, list[str]] = {}
    out["backend_routes_not_allowlisted"] = [
        f"{r.method} {r.path} ({r.fn})"
        for r in backend
        if f"{r.method} {r.path}" not in allowlist and r.path not in direct
    ]
    out["backend_routes_main_direct"] = [
        f"{r.method} {r.path} ({r.fn})" for r in backend if f"{r.method} {r.path}" not in allowlist and r.path in direct
    ]
    preload_routes = {
        f"{c.method} {v.path}" for c in preload.values() if c.kind == "request" for v in c.variants
    }
    out["allowlist_routes_no_preload"] = sorted(k for k in allowlist if k not in preload_routes)
    used_helpers = {v for v in api_map.values() if v}
    out["preload_helpers_unused_by_api"] = sorted(h for h in preload if h not in used_helpers)
    out["api_functions_never_called"] = sorted(n for n in api_map if n not in api_usage)
    out["api_calls_with_no_api_function"] = sorted(n for n in api_usage if n not in api_map)
    out["preload_channels_main_missing"] = sorted(
        c.channel
        for c in preload.values()
        if c.kind == "channel" and c.channel not in reverse["main_channels"] and f"'{c.channel}'" not in main_text  # type: ignore[operator]
    )
    orphan: list[tuple[str, str, int]] = reverse["orphan_handlers"]  # type: ignore[assignment]
    out["handlers_without_emitter"] = [f"{k} ({f}:{ln})" for k, f, ln in orphan]

    # render routes vs nav vs switch cases
    routes, cases, nav = reverse["render_routes"]  # type: ignore[misc]
    out["nav_routes_not_in_routes_list"] = sorted(r for r in nav if r not in routes)
    out["routes_without_render_case"] = sorted(r for r in routes if r not in cases and r != "projects")

    # package.json check coverage
    listed, actual = reverse["check_list"]  # type: ignore[misc]
    out["ui_files_missing_from_npm_check"] = sorted(actual - listed)
    out["npm_check_entries_missing_files"] = sorted(listed - actual)

    # element ids queried but never rendered
    id_refs: dict[str, list[tuple[str, int]]] = reverse["id_refs"]  # type: ignore[assignment]
    emitted_ids = {e.action[3:] for e in reverse["emissions"] if e.kind == "element-id"}  # type: ignore[union-attr]
    out["ids_queried_but_never_rendered"] = sorted(
        f"{i} ({', '.join(f'{f}:{ln}' for f, ln in refs[:2])})" for i, refs in id_refs.items() if i not in emitted_ids
    )
    return out


# --------------------------------------------------------------------------- #
# rendering
# --------------------------------------------------------------------------- #

STATUS_ORDER = [
    "dead-no-handler",
    "broken-api-missing",
    "broken-preload-missing",
    "broken-main-channel",
    "blocked-by-allowlist",
    "blocked-by-query-rules",
    "broken-no-backend-route",
    "unresolved-dynamic",
    "works",
    "works-local",
    "coming-soon",
    "css-tooltip",
    "shell",
]


def render_markdown(chains: list[Chain], reverse: dict[str, object]) -> str:
    lines: list[str] = []
    counts: dict[str, int] = {}
    for c in chains:
        counts[c.status] = counts.get(c.status, 0) + 1
    lines.append("# Control chain matrix (generated by `app/scripts/control_chain.py`)")
    lines.append("")
    lines.append(f"Total controls: **{len(chains)}**")
    lines.append("")
    lines.append("| Status | Count |")
    lines.append("|---|---|")
    for status in sorted(counts, key=lambda s: STATUS_ORDER.index(s) if s in STATUS_ORDER else 99):
        lines.append(f"| {status} | {counts[status]} |")
    lines.append("")
    lines.append("| Control | Status | Emitted | Handler | API | Preload | Route | Backend | Note |")
    lines.append("|---|---|---|---|---|---|---|---|---|")
    ordered = sorted(
        chains,
        key=lambda c: (
            STATUS_ORDER.index(c.status) if c.status in STATUS_ORDER else 99,
            c.action,
        ),
    )
    for c in ordered:
        emitted = "; ".join(f"{e.file}:{e.line}" for e in c.emissions[:3])
        handler = "; ".join(f"{h.file}:{h.line}" for h in c.handlers) or "—"
        lines.append(
            "| `{a}` | {s} | {em} | {hd} | {api} | {pre} | {route} | {back} | {note} |".format(
                a=c.action,
                s=c.status,
                em=emitted or "—",
                hd=handler,
                api=", ".join(f"`{n}`" for n in c.api_calls) or "—",
                pre=", ".join(c.preload) or "—",
                route=", ".join(c.routes) or "—",
                back=", ".join(c.backend) or "—",
                note=c.note or "",
            )
        )
    lines.append("")
    lines.append("## Reverse views")
    lines.append("")
    for key, items in reverse_findings(reverse).items():
        lines.append(f"### {key} ({len(items)})")
        lines.append("")
        for item in items:
            lines.append(f"- {item}")
        lines.append("")
    return "\n".join(lines)


def render_csv(chains: list[Chain]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["action", "status", "emitted", "handler", "api", "preload", "route", "backend", "note"])
    for c in sorted(chains, key=lambda c: (STATUS_ORDER.index(c.status) if c.status in STATUS_ORDER else 99, c.action)):
        writer.writerow(
            [
                c.action,
                c.status,
                "; ".join(f"{e.file}:{e.line}" for e in c.emissions),
                "; ".join(f"{h.file}:{h.line}" for h in c.handlers),
                " ".join(c.api_calls),
                " ".join(c.preload),
                " ".join(c.routes),
                " ".join(c.backend),
                c.note,
            ]
        )
    return buf.getvalue()


def _chain_json(c: Chain) -> dict[str, object]:
    return {
        "action": c.action,
        "status": c.status,
        "emitted": [f"{e.file}:{e.line}" for e in c.emissions],
        "handlers": [f"{h.file}:{h.line}" for h in c.handlers],
        "api": c.api_calls,
        "preload": c.preload,
        "routes": c.routes,
        "backend": c.backend,
        "note": c.note,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate the UI control-chain inventory matrix.")
    parser.add_argument("--format", choices=("md", "csv", "json"), default="md")
    parser.add_argument("--out", type=Path, default=None, help="write output to this file instead of stdout")
    parser.add_argument("--json", type=Path, default=None, help="also dump machine-readable chains to this path")
    args = parser.parse_args(argv)

    chains, reverse = build_chains()
    if args.format == "md":
        text = render_markdown(chains, reverse)
    elif args.format == "csv":
        text = render_csv(chains)
    else:
        text = json.dumps([_chain_json(c) for c in chains], indent=2)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text + "\n")
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps(
                {
                    "chains": [_chain_json(c) for c in chains],
                    "reverse": {k: list(v) for k, v in reverse_findings(reverse).items()},
                },
                indent=2,
            ),
            encoding="utf-8",
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
