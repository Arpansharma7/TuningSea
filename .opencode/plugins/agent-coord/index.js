// Agent-coordination plugin for OpenCode.
//
// Enforces the single repo-write lock (scripts/agent_coord.py) inside a
// session: mutating tools are refused unless THIS session holds the
// lock, and the plugin exposes claim_task / release_task / board_status
// / set_next tools wrapping that CLI. Read-only tools are always
// allowed. The git hooks in scripts/githooks are the backstop for
// anything that bypasses this plugin (plain terminals, other tools).
//
// API notes (checked against the current OpenCode V2 plugin docs,
// https://opencode.ai/docs/build/plugins/server -- do not guess):
// - V2 discovers local plugin directories under `.opencode/plugins/`
//   (the V1 directory was `.opencode/plugin/`); this file therefore
//   lives in `.opencode/plugins/agent-coord/`.
// - V1's `"tool.execute.before"` hook is, in V2,
//   `ctx.tool.hook("execute.before", ...)`, where the event carries
//   `event.tool` and `event.input`. Throwing from the hook blocks the
//   tool call.
// - V2 custom tools are registered with `ctx.tool.transform(editor)`,
//   `editor.add({ name, description, input: <JSON Schema>, execute })`;
//   `execute(input, context)` receives the session id as
//   `context.sessionID`.
// - Session events arrive via `ctx.event.subscribe(...)` and are used
//   only for throttled heartbeats of sessions this instance has seen
//   claim. Auto-release on end-of-session events proved unreliable in
//   live testing (fresh claims were released instantly by spurious
//   events, for three different sessions), so release is explicit
//   (release_task / CLI). Liveness is a session-scoped LEASE that expires
//   15 min after the last heartbeat; the shared server pid is diagnostic
//   only -- see AGENTS.md.
// - Session identity is per-event `context.sessionID`. Nothing is written
//   to a process-global env var: in a shared server that would let one
//   session write as another. A mutating event with no resolvable session
//   id is blocked.
// - A minimal V1 `server()` entry is included for older OpenCode 1.x
//   (loaded from `.opencode/plugin/`; UNTESTED — V2 is the supported
//   path, see AGENTS.md); V1 gets the guard hook only, no
//   custom tools, because V1 tools need the `@opencode-ai/plugin`
//   `tool()` helper which this dependency-free file deliberately does
//   not import. V1/V2 selection is handled by OpenCode itself.
//
// No dependencies: node built-ins only, so the plugin loads without an
// install step. `scripts/agent_coord.py` is invoked as a subprocess
// (list-form arguments, never a shell string).

import { execFile } from "node:child_process";
import { join } from "node:path";

const READ_ONLY_TOOLS = new Set([
  "read", "grep", "glob", "search", "webfetch", "websearch", "question",
  "skill", "task", "subagent", "list",
  // This plugin's own tools (claiming must be possible before holding).
  "claim_task", "release_task", "board_status", "set_next", "coord_doctor",
]);

// Strict classification is ALWAYS on (fail closed): there is deliberately
// no environment opt-out a session/server launch could flip (G1).

// Pure-coordination allowlist for a single bash segment pre-claim. Privileged
// state changes (steal/bypass/prune) and lease renewal (check --renew) are
// classified mutating, so the guard requires the lock first (G3).
const COORD_SUBCOMMANDS =
  /^(?:status|check|log|heartbeat|claim|release|next|doctor)$/i;
// The (?<!\.) lookbehind keeps file extensions from tripping the runner
// match: `git diff -- foo.py` names a path, it does not run `py`, whereas
// `python evil.py` / `py -3 evil.py` still match at command position.
const SCRIPT_RUNNER =
  /\b(?:(?<!\.)python3?|(?<!\.)py|node|ruby|php|perl|sh|bash|zsh|dash|npx|npm\s+run|yarn\s+run|pnpm\s+run|go\s+run|dotnet\s+run|java\s+-jar|deno|bun)\b/i;

const MUTATING_EXACT = new Set([
  "edit", "write", "patch", "apply_patch", "applypatch", "create",
  "replace", "str_replace", "strreplace", "notebookedit", "delete",
  "remove", "move", "rename", "mkdir", "rmdir",
]);

export function extractCommand(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  for (const key of ["command", "cmd", "code", "script", "input"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return "";
}

// merge(?!-base\b) exempts ONLY the read-only plumbing `git merge-base`
// (whose "-" makes "merge" look word-terminated); `git merge`,
// `git merge-file` (rewrites its first file in place) and `git merge-tree`
// stay gated.
const GIT_MUTATING =
  /\bgit\s+(?:-\S+\s+)*?(?:commit|push|merge(?!-base\b)|rebase|reset|checkout|switch|pull|clean|add|mv|rm|revert|cherry-pick|restore|update-ref)\b|\bgit\s+stash\s+(?:push|pop|apply|drop|clear|store)\b|\bgit\s+branch\s+-[dD]\b|\bgit\s+tag\s+(?:-d|-f\b|--delete|--force)\b|\bgit\s+worktree\s+(?:add|remove|prune|repair)\b|\bgit\s+config\s+(?!--get\b|--list\b|-l\b|--unset)/;

function splitSegments(command) {
  return String(command ?? "")
    .split(/&&|\|\||[;|\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

// A single pure coordination-CLI invocation is allowed before claiming.
// Anything with another command, a shell operator, or an expansion is not.
function isPureCoordCommand(segment) {
  if (!/[\\/]?agent_coord\.py(?:\s|$)/i.test(segment)) return false;
  if (/[;&|`<>$()]/.test(segment)) return false;
  const tokens = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  let i = 0;
  if (!/(?:^|[\\/])(?:python3?|py|pythonw)(?:\.exe)?$/i.test(tokens[i++] || "")) return false;
  if (/^-[0-9.]+$/.test(tokens[i] || "")) i++; // e.g. py -3
  if (!/(?:^|[\\/])agent_coord\.py$/i.test(tokens[i++] || "")) return false;
  const subcommand = tokens[i++] || "";
  if (!COORD_SUBCOMMANDS.test(subcommand)) return false;
  if (subcommand.toLowerCase() === "check" &&
      tokens.slice(i).some((tok) => {
        const normalized = tok.replace(/["'`]/g, "");
        return /^--r(?:e(?:n(?:e(?:w(?:=.*)?)?)?)?)?$/.test(normalized);
      })) return false;
  // Remaining tokens must be flags / flag values with no operators.
  return !tokens.slice(i).some((tok) => /[;&|`<>$()]/.test(tok));
}

function classifySegment(cmd) {
  if (!cmd.trim()) return { mutating: false };
  if (GIT_MUTATING.test(cmd)) {
    return { mutating: true, why: "runs a mutating git command" };
  }
  // Redirections other than discarding to /dev/null (or NUL on Windows).
  const withoutDiscards = cmd
    .replace(/>>?\s*(?:\/dev\/null|NUL\b|nul\b)/gi, "")
    .replace(/\d+>&\d+/, "");
  if (/(?:^|[\s;|&])>\s*[^\s&|;]/.test(withoutDiscards) ||
      />>(?!\s*(?:[^&|;]+))/.test(withoutDiscards)) {
    return { mutating: true, why: "redirects output to a file" };
  }
  if (/\b(?:sed|perl)\s+[^|;&]*\s-i\b/.test(cmd)) {
    return { mutating: true, why: "edits files in place" };
  }
  if (/\b(?:Set-Content|Out-File|Add-Content|New-Item|Remove-Item|Move-Item|Copy-Item|Clear-Content|Rename-Item)\b/i.test(cmd)) {
    return { mutating: true, why: "runs a mutating PowerShell cmdlet" };
  }
  if (/\b(?:rm|mv|cp|mkdir|rmdir|touch|install|tee|del|erase|move|copy|ren|chmod|chown)\b/i.test(cmd)) {
    return { mutating: true, why: "runs a file-mutating shell command" };
  }
  if (/\b(?:npm|yarn|pnpm)\s+(?:install|add|remove|ci|prune|update)\b/i.test(cmd) ||
      /\b(?:pip3?|uv\s+(?:pip|sync|add|remove|lock))\b/i.test(cmd)) {
    return { mutating: true, why: "runs a package-manager command that writes files" };
  }
  if (SCRIPT_RUNNER.test(cmd)) {
    return { mutating: true, why: "runs an arbitrary script/runtime" };
  }
  return { mutating: false };
}

export function classifyBash(command) {
  const cmd = String(command ?? "");
  if (!cmd.trim()) return { mutating: false };
  const segments = splitSegments(cmd);
  // Only a SINGLE, pure coordination invocation stays reachable pre-claim.
  // An `agent_coord.py` substring never downgrades another segment (F3).
  if (segments.length === 1 && isPureCoordCommand(segments[0])) {
    return { mutating: false };
  }
  for (const segment of segments) {
    const verdict = classifySegment(segment);
    if (verdict.mutating) return verdict;
  }
  return { mutating: false };
}

export function classifyTool(tool, input) {
  if (!tool) return { mutating: false };
  const name = String(tool).toLowerCase();
  if (READ_ONLY_TOOLS.has(name)) return { mutating: false };
  if (name === "bash" || name === "shell" || name === "execute") {
    return classifyBash(extractCommand(input));
  }
  if (MUTATING_EXACT.has(name)) {
    return { mutating: true, why: `'${tool}' writes files` };
  }
  if (/edit|write|patch|create|delete|remove|move|rename|replace/.test(name)) {
    return { mutating: true, why: `'${tool}' looks like a file-writing tool` };
  }
  // Unknown tools can write anything; always fail closed (F4/G1).
  return { mutating: true, why: `'${tool}' is unrecognized` };
}

export function sessionIdOf(...sources) {
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const key of ["sessionID", "sessionId", "session_id"]) {
      if (typeof src[key] === "string" && src[key]) return src[key];
    }
    if (src.session && typeof src.session === "object") {
      const nested = sessionIdOf(src.session);
      if (nested) return nested;
    }
    if (src.properties) {
      const nested = sessionIdOf(src.properties);
      if (nested) return nested;
    }
  }
  return undefined;
}

function splitShellWords(value) {
  const tokens = [];
  let current = "", quote = null, hasToken = false;
  for (const ch of String(value)) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken || current) tokens.push(current);
      current = "";
      hasToken = false;
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken || current) tokens.push(current);
  return tokens;
}

export function pythonCandidates() {
  const override = process.env.AGENT_COORD_PYTHON;
  if (override) {
    // Support multi-token overrides ("py -3", quoted paths) like shlex.
    const tokens = splitShellWords(override);
    return [tokens.length ? tokens : [override]];
  }
  // `python` first: on Windows `python3` may be the Microsoft Store
  // stub. Missing interpreters fall through to the next candidate.
  return [["python"], ["python3"], ["py", "-3"]];
}

function execOnce(file, args, cwd) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd,
        timeout: 20_000,
        windowsHide: true,
        // No process-global identity: the CLI always gets --session
        // explicitly from the resolved context session id (F2/F6).
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number" && !stdout && !stderr) {
          resolve({ code: -1, stdout: "", stderr: String(error.message || error) });
          return;
        }
        resolve({
          code: typeof error?.code === "number" ? error.code : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

const COORD_MARKERS = /REFUSED|BLOCKED|Lock claimed|agent-coord|HELD by|FREE \(|heartbeat/i;

export async function runCoord(locationDir, args, sessionID) {
  const script = join(locationDir, "scripts", "agent_coord.py");
  let last = { code: -1, stdout: "", stderr: `could not run ${script}` };
  for (const [file, ...prefix] of pythonCandidates()) {
    const result = await execOnce(file, [...prefix, script, ...args], locationDir);
    last = result;
    if (result.code === 0) return result;
    // A real coordination answer (refusal, board text) means this
    // interpreter worked; only keep trying other interpreters when the
    // failure looks like "interpreter missing or a stub".
    if (COORD_MARKERS.test(result.stdout + result.stderr)) return result;
  }
  return last;
}

function blockedMessage(what, sessionID, result) {
  const detail = (result.stderr || result.stdout || "").trim();
  return [
    `[agent-coord] Blocked ${what}: this session does not hold the repo-write lock.`,
    detail,
    `Fix: call claim_task first, or run: python scripts/agent_coord.py claim --session ${sessionID} --owner-kind plugin --task R-001 --note "what I will do next"`,
    "Read-only tools (read/grep/glob/status in bash) remain available without the lock.",
  ].filter(Boolean).join("\n");
}

export default {
  id: "agent-coord",

  async setup(ctx) {
    const locationDir = ctx.location?.directory || process.cwd();
    // Capability flags are reported through coord_doctor instead of being
    // silently dropped to console.error (F12).
    const caps = {
      hook: typeof ctx.tool?.hook === "function",
      transform: typeof ctx.tool?.transform === "function",
      event: typeof ctx.event?.subscribe === "function",
    };
    // Sessions this server instance has seen claim (or pass a check),
    // mapped to their last heartbeat attempt. Heartbeats/releases for
    // other sessions are not attempted (nothing to do); the CLI always
    // re-validates ownership itself.
    const knownSessions = new Map();

    const run = (args, sessionID) => runCoord(locationDir, args, sessionID);

    async function maybeHeartbeat(sessionID) {
      const last = knownSessions.get(sessionID) || 0;
      if (Date.now() - last < 60_000) return true;
      knownSessions.set(sessionID, Date.now());
      const result = await run(["heartbeat", "--session", sessionID], sessionID)
        .catch(() => ({ code: -1 }));
      const ok = Boolean(result && result.code === 0);
      // A failed attempt must not consume the throttle slot: reset the
      // stamp to 0 so the next write retries instead of silently skipping
      // it for 60s (assertMayWrite still blocks this write). Resetting --
      // rather than deleting the entry -- preserves knownSessions
      // membership, which the event-path heartbeat checks.
      if (!ok) knownSessions.set(sessionID, 0);
      return ok;
    }

    async function assertMayWrite(sessionID, what, classification) {
      if (!classification?.mutating) return;
      const result = await run(["check", "--session", sessionID], sessionID);
      if (result.code !== 0) {
        throw new Error(blockedMessage(what, sessionID, result));
      }
      // maybeHeartbeat owns the throttle timestamp; setting it here first
      // would make the heartbeat below always return early (G2 bug). A
      // failed attempted heartbeat means ownership was lost: block (A5).
      if (!(await maybeHeartbeat(sessionID))) {
        throw new Error(blockedMessage(what, sessionID, {
          stdout: "",
          stderr: "heartbeat failed: the lease was lost or could not be renewed",
        }));
      }
    }

    // --- Guard hook (V2: ctx.tool.hook("execute.before")) -------------
    if (caps.hook) {
      await ctx.tool.hook("execute.before", async (event) => {
        const tool = event?.tool;
        const input = event?.input ?? event?.args ?? {};
        const classification = classifyTool(tool, input);
        if (!classification.mutating) return;
        // Per-event identity only. No env / server-global fallback: in a
        // shared server that would let one session write as another (F2).
        const sessionID = sessionIdOf(event, input, event?.properties);
        if (!sessionID) {
          throw new Error(
            "[agent-coord] no session id in execute.before event; "
            + "refusing mutating tool. Pass context.sessionID.",
          );
        }
        await assertMayWrite(
          sessionID,
          `tool '${tool}' (${classification.why})`,
          classification,
        );
      });
    } else {
      console.error("[agent-coord] ctx.tool.hook unavailable; guard hook not registered (git hooks still enforce on commit/push)");
    }

    // --- Custom tools --------------------------------------------------
    function coordTool({ name, description, properties = {}, required = [], buildArgs }) {
      return {
        name,
        description,
        input: {
          type: "object",
          properties,
          ...(required.length ? { required } : {}),
          additionalProperties: false,
        },
        async execute(input = {}, context) {
          const sessionID = sessionIdOf(context);
          if (name !== "board_status" && name !== "coord_doctor" && !sessionID) {
            throw new Error(
              `[agent-coord] no session id in tool context; refusing ${name}.`,
            );
          }
          const result = await run(buildArgs(input, sessionID), sessionID);
          let text = [result.stdout, result.stderr]
            .map((s) => (s || "").trim())
            .filter(Boolean)
            .join("\n");
          if (result.code === 0) {
            if (name === "claim_task") {
              knownSessions.set(sessionID, Date.now());
              // Nested-shell instructions go in tool OUTPUT, never into a
              // process-global env var (F2).
              text += [
                "",
                "[agent-coord] For nested shells / git hooks, pass the same id:",
                `  --session ${sessionID} --owner-kind plugin --pid ${process.pid}`,
              ].join("\n");
            }
            if (name === "release_task") knownSessions.delete(sessionID);
            if (name === "set_next") knownSessions.set(sessionID, Date.now());
          }
          if (name === "coord_doctor") {
            text = [
              `[agent-coord] plugin capabilities: hook=${caps.hook} `
                + `transform=${caps.transform} event=${caps.event}`,
              `[agent-coord] plugin directory: ${locationDir}`,
              "",
              text,
            ].join("\n");
          }
          return { content: text || `${name}: done` };
        },
      };
    }

    const str = { type: "string" };
    if (typeof ctx.tool?.transform === "function") {
      await ctx.tool.transform((editor) => {
        editor.add(coordTool({
          name: "board_status",
          description: "Show the agent-coordination board: who holds the repo-write lock, each session's doing/next, and claimed ROADMAP ids. Read-only; needs no lock.",
          buildArgs: () => ["status"],
        }));
        editor.add(coordTool({
          name: "claim_task",
          description: "Claim the repo-write lock for this session (fails, naming the owner, if another session holds it). Call at session start before any writing.",
          properties: {
            task: { ...str, description: "ROADMAP id, e.g. R-001 (optional)" },
            branch: { ...str, description: "Branch you will work on (optional; default: current branch)" },
            note: { ...str, description: "What you will do now, shown on the board as 'doing'." },
          },
          required: ["note"],
          buildArgs: (input, sessionID) => [
            "claim",
            ...(input.task ? ["--task", String(input.task)] : []),
            ...(input.branch ? ["--branch", String(input.branch)] : []),
            "--note", String(input.note ?? ""),
            "--session", String(sessionID),
            "--owner-kind", "plugin",
            "--pid", String(process.pid),
          ],
        }));
        editor.add(coordTool({
          name: "set_next",
          description: "Announce your next step on the board before a big step. Only the lock holder can set this.",
          properties: {
            note: { ...str, description: "What you will do next." },
          },
          required: ["note"],
          buildArgs: (input, sessionID) => [
            "next", "--note", String(input.note ?? ""),
            "--session", String(sessionID),
          ],
        }));
        editor.add(coordTool({
          name: "release_task",
          description: "Release the repo-write lock held by this session. Call when your writing is done (after the PR/ROADMAP update).",
          buildArgs: (input, sessionID) => ["release", "--session", String(sessionID)],
        }));
        editor.add(coordTool({
          name: "coord_doctor",
          description: "Read-only health report: git hooksPath, hook files, interpreter, plugin capabilities and coordination state. Needs no lock.",
          buildArgs: () => ["doctor"],
        }));
      });
    } else {
      console.error("[agent-coord] ctx.tool.transform unavailable; custom tools not registered");
    }

    // --- Session events: heartbeat while active -----------------------
    // NOTE: no auto-release on session-end events. Live testing showed
    // end-of-session-style events firing spuriously for sessions that
    // had just claimed (e.g. ephemeral Code Mode sessions), instantly
    // releasing fresh locks. Release is therefore explicit
    // (release_task / CLI) and stale detection is the fallback.
    const controller = new AbortController();
    async function handleEvent(event) {
      const type = String(event?.type || "");
      if (!type.startsWith("session")) return;
      const sessionID = sessionIdOf(event, event?.properties, event?.data);
      if (!sessionID) return;
      if (knownSessions.has(sessionID)) {
        await maybeHeartbeat(sessionID);
      }
    }
    if (typeof ctx.event?.subscribe === "function") {
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            await handleEvent(event);
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            console.error("[agent-coord] event subscription failed:", err?.message || err);
          }
        }
      })();
    }

    // Cleanup runs on plugin unload. In a shared server that is NOT a
    // session ending, so we deliberately do not release anyone's lock
    // here; lease expiry (15m past heartbeat) covers a session that
    // vanished without a release. See AGENTS.md.
    return () => controller.abort();
  },

  // V1 fallback (OpenCode 1.x loads `.opencode/plugin/` and calls
  // `server()`). Guard hook only -- see the header comment.
  async server() {
    const locationDir = process.cwd();
    return {
      "tool.execute.before": async (input, output) => {
        const tool = input?.tool;
        const argsIn = output?.args ?? {};
        const classification = classifyTool(tool, argsIn);
        if (!classification.mutating) return;
        const sessionID = input?.sessionID;
        if (!sessionID) {
          // No server-global env fallback: fail closed for mutating tools.
          throw new Error(
            "[agent-coord] no session id in V1 tool.execute.before event; "
            + "refusing mutating tool.",
          );
        }
        const result = await runCoord(
          locationDir,
          ["check", "--session", sessionID],
          sessionID,
        );
        if (result.code !== 0) {
          throw new Error(
            blockedMessage(`tool '${tool}' (${classification.why})`, sessionID, result),
          );
        }
      },
    };
  },
};
