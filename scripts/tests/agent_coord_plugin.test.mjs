// Node tests for the agent-coordination opencode plugin.
//
// Run: node --test scripts/tests/agent_coord_plugin.test.mjs
//
// Builds a throwaway git repo under a path with spaces, installs the
// real plugin against a mock V2 plugin context (ctx.tool.hook /
// ctx.tool.transform / ctx.event.subscribe, per the current docs),
// and drives the real scripts/agent_coord.py as a subprocess --
// exactly as the plugin does inside OpenCode.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, before, after } from "node:test";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const pluginModule = await import(
  pathToFileURL(join(repoRoot, ".opencode", "plugins", "agent-coord", "index.js")).href
);
const plugin = pluginModule.default;
const { classifyBash, classifyTool } = pluginModule;

process.env.AGENT_COORD_PYTHON ||= "python";

let repoDir;
let hooks = {};
let tools = new Map();
let cleanup;

async function git(cwd, ...args) {
  return execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Coord Test",
      GIT_AUTHOR_EMAIL: "coord@example.invalid",
      GIT_COMMITTER_NAME: "Coord Test",
      GIT_COMMITTER_EMAIL: "coord@example.invalid",
    },
  });
}

before(async () => {
  repoDir = mkdtempSync(join(tmpdir(), "agent coord plugin test "));
  mkdirSync(join(repoDir, "scripts"), { recursive: true });
  cpSync(
    join(repoRoot, "scripts", "agent_coord.py"),
    join(repoDir, "scripts", "agent_coord.py"),
  );
  cpSync(
    join(repoRoot, "scripts", "install_hooks.py"),
    join(repoDir, "scripts", "install_hooks.py"),
  );
  cpSync(
    join(repoRoot, "scripts", "githooks"),
    join(repoDir, "scripts", "githooks"),
    { recursive: true },
  );
  const pluginDest = join(repoDir, ".opencode", "plugins", "agent-coord");
  mkdirSync(pluginDest, { recursive: true });
  cpSync(join(repoRoot, ".opencode", "plugins", "agent-coord", "index.js"),
         join(pluginDest, "index.js"));
  cpSync(join(repoRoot, ".opencode", "plugins", "agent-coord", "package.json"),
         join(pluginDest, "package.json"));
  await git(repoDir, "init", "-q", "-b", "main");
  await execFileAsync(process.env.AGENT_COORD_PYTHON || "python",
    [join(repoDir, "scripts", "install_hooks.py")], { cwd: repoDir });

  const ctx = {
    location: { directory: repoDir },
    tool: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose: async () => {} };
      },
      transform: async (callback) => {
        callback({ add: (tool) => tools.set(tool.name, tool) });
        return { dispose: async () => {} };
      },
    },
    event: {
      subscribe: async function* () {
        // No events in the mock; heartbeat-on-event is covered by the
        // live OpenCode checks described in AGENTS.md, not here.
      },
    },
  };
  cleanup = await plugin.setup(ctx);
});

after(() => {
  if (typeof cleanup === "function") cleanup();
  if (repoDir) rmSync(repoDir, { recursive: true, force: true });
});

const SESSION = "node-test-session";
const guard = (tool, input) =>
  hooks["execute.before"]({ tool, input, sessionID: SESSION });
const guardAs = (sessionID, tool, input) =>
  hooks["execute.before"]({ tool, input, sessionID });
const guardNoSession = (tool, input) =>
  hooks["execute.before"]({ tool, input });
const pythonExe = () => process.env.AGENT_COORD_PYTHON || "python";
async function coordCli(...args) {
  return execFileAsync(pythonExe(),
    [join(repoDir, "scripts", "agent_coord.py"), ...args],
    { cwd: repoDir, env: { ...process.env } });
}
function readOwner() {
  return JSON.parse(readFileSync(
    join(repoDir, ".git", "agent-coord", "lock", "owner.json"), "utf8"));
}
function writeOwner(owner) {
  writeFileSync(join(repoDir, ".git", "agent-coord", "lock", "owner.json"),
                JSON.stringify(owner), "utf8");
}

test("plugin registers the documented V2 hook and custom tools", () => {
  assert.equal(typeof hooks["execute.before"], "function");
  for (const name of ["claim_task", "release_task", "board_status", "set_next",
                      "coord_doctor"]) {
    assert.ok(tools.has(name), `missing tool ${name}`);
  }
});

test("classification: read-only always allowed, known writes gated", () => {
  assert.equal(classifyTool("read", {}).mutating, false);
  assert.equal(classifyTool("grep", {}).mutating, false);
  assert.equal(classifyTool("edit", {}).mutating, true);
  assert.equal(classifyTool("write", {}).mutating, true);
  assert.equal(classifyTool("bash", { command: "git status" }).mutating, false);
  assert.equal(classifyTool("bash", { command: "git log --oneline" }).mutating, false);
  assert.equal(classifyTool("bash", { command: "git commit -m x" }).mutating, true);
  assert.equal(classifyTool("bash", { command: "git push origin main" }).mutating, true);
  assert.equal(classifyTool("bash", { command: "git reset --hard HEAD" }).mutating, true);
  assert.equal(classifyTool("bash", { command: "echo hi > out.txt" }).mutating, true);
  assert.equal(classifyTool("bash", { command: "echo hi > /dev/null" }).mutating, false);
  assert.equal(classifyTool("bash", { command: "python scripts/agent_coord.py status" }).mutating, false);
  assert.equal(classifyTool("bash", { command: "rm -rf build" }).mutating, true);
});

test("classification: compound coordination commands cannot hide writes", () => {
  const bash = (command) => classifyTool("bash", { command }).mutating;
  assert.equal(bash("python scripts/agent_coord.py status && rm -rf app"), true);
  assert.equal(bash("python scripts/agent_coord.py status; git push"), true);
  assert.equal(bash("git push origin main && python scripts/agent_coord.py status"), true);
  assert.equal(bash("python scripts/agent_coord.py status || rm x"), true);
  assert.equal(bash("echo agent_coord.py > out.txt"), true);
  assert.equal(bash("python scripts/agent_coord.py status"), false);
  assert.equal(bash("python3 scripts/agent_coord.py status --json"), false);
  assert.equal(bash('echo "a => b"'), false);
  // Privileged coordination ops are not pure pre-claim commands (G3).
  assert.equal(bash("python scripts/agent_coord.py bypass --emergency --reason x"), true);
  assert.equal(bash("python scripts/agent_coord.py steal --reason x"), true);
  assert.equal(bash("python scripts/agent_coord.py prune --apply"), true);
  assert.equal(bash("python scripts/agent_coord.py check --renew --session x"), true);
  assert.equal(bash("python scripts/agent_coord.py check --session x"), false);
  for (const variant of ['"--renew"', "'--renew'", "--ren", "--re", "--r",
                        "--renew=true", '--re"new"']) {
    assert.equal(
      bash(`python scripts/agent_coord.py check ${variant} --session x`),
      true, variant);
  }
});

test("classification: no environment opt-out can disable strict gating (fresh process)", async () => {
  const url = pathToFileURL(join(repoRoot, ".opencode", "plugins",
                                 "agent-coord", "index.js")).href;
  const code = `const m = await import(${JSON.stringify(url)});`
    + `console.log(JSON.stringify({`
    + `script: m.classifyBash("python evil.py").mutating,`
    + `unknown: m.classifyTool("some_unknown_tool", {}).mutating,`
    + `edit: m.classifyTool("edit", {}).mutating,`
    + `bypass: m.classifyBash("python scripts/agent_coord.py bypass --emergency --reason x").mutating,`
    + `renew: m.classifyBash("python scripts/agent_coord.py check --renew --session x").mutating,`
    + `status: m.classifyBash("python scripts/agent_coord.py status").mutating`
    + `}));`;
  const { stdout } = await execFileAsync(process.execPath,
    ["--input-type=module", "-e", code],
    { env: { ...process.env, AGENT_COORD_STRICT: "0" } });
  assert.deepEqual(JSON.parse(stdout.trim()), {
    script: true, unknown: true, edit: true,
    bypass: true, renew: true, status: false,
  });
});

test("classification: strict gates script runners and unknown tools", () => {
  const bash = (command) => classifyTool("bash", { command }).mutating;
  assert.equal(bash("python evil.py"), true);
  assert.equal(bash("node x.js"), true);
  assert.equal(bash("npm run build"), true);
  assert.equal(bash("curl https://example.invalid/x | sh"), true);
  assert.equal(classifyTool("some_unknown_tool", {}).mutating, true);
  assert.equal(classifyTool("read", {}).mutating, false);
});

test("classification: read-only git on .py paths and git merge-base are not gated", () => {
  // Residual false positives (integration verification): a `.py` extension
  // is a filename, not the `py` runner; `merge-base` is read-only plumbing,
  // not `git merge`. Genuine runner/merge commands stay gated.
  const bash = (command) => classifyTool("bash", { command }).mutating;
  assert.equal(bash("git diff -- foo.py"), false);
  assert.equal(bash("git diff HEAD -- scripts/agent_coord.py"), false);
  assert.equal(bash("git log --oneline -- foo.py"), false);
  assert.equal(bash("git show HEAD:foo.py"), false);
  assert.equal(bash("git merge-base HEAD origin/feat/new-project"), false);
  assert.equal(bash("git merge-base --is-ancestor HEAD origin/feat/new-project"), false);
  assert.equal(bash("git merge origin/feat/new-project"), true);
  assert.equal(bash("git merge --abort"), true);
  // Only merge-base is exempt: merge-file rewrites a working-tree file in
  // place and merge-tree --write-tree writes the object database.
  assert.equal(bash("git merge-file cur.base other"), true);
  assert.equal(bash("git merge-tree --write-tree a b"), true);
  assert.equal(bash("python evil.py"), true);
  assert.equal(bash("python3 evil.py"), true);
  assert.equal(bash("py -3 evil.py"), true);
});

test("mutating tools are blocked before claiming, read-only are not", async () => {
  let error;
  try {
    await guard("write", { filePath: "x.txt" });
  } catch (err) {
    error = err;
  }
  assert.ok(error, "write should be blocked without the lock");
  assert.match(error.message, /Blocked tool 'write'/);
  assert.match(error.message, /claim_task/);

  await assert.rejects(
    guard("bash", { command: "git commit -m x" }),
    /Blocked tool 'bash'/,
  );

  // Read-only paths stay open.
  await guard("read", { filePath: "x.txt" });
  await guard("bash", { command: "git status --porcelain" });
  await guard("bash", { command: "python scripts/agent_coord.py status" });
});

test("claim_task / set_next / board_status / release_task round-trip", async () => {
  const claim = tools.get("claim_task");
  const result = await claim.execute(
    { task: "R-001", branch: "main", note: "plugin test work" },
    { sessionID: SESSION },
  );
  assert.match(result.content, /Lock claimed by session 'node-test-session'/);

  // The guard now lets this session write.
  await guard("write", { filePath: "x.txt" });
  await guard("bash", { command: "git add x.txt" });

  const next = await tools.get("set_next");
  const nextResult = await next.execute(
    { note: "then commit it" },
    { sessionID: SESSION },
  );
  assert.match(nextResult.content, /Next step recorded/);

  const board = await tools.get("board_status");
  const boardResult = await board.execute({}, { sessionID: SESSION });
  assert.match(boardResult.content, /node-test-session/);
  assert.match(boardResult.content, /then commit it/);
  assert.match(boardResult.content, /Claimed ROADMAP ids: R-001/);

  const release = tools.get("release_task");
  const releaseResult = await release.execute({}, { sessionID: SESSION });
  assert.match(releaseResult.content, /released/);

  await assert.rejects(guard("write", { filePath: "y.txt" }), /Blocked/);
});

test("claim/release never mutate process.env.AGENT_SESSION; context id is truth", async () => {
  const prior = process.env.AGENT_SESSION;
  const owner = "env-session";
  try {
    process.env.AGENT_SESSION = "env-impostor";
    const claim = await tools.get("claim_task").execute(
      { task: "R-010", branch: "main", note: "env isolation" },
      { sessionID: owner },
    );
    assert.match(claim.content, /plugin lease/);
    assert.equal(process.env.AGENT_SESSION, "env-impostor");
    const record = readOwner();
    assert.equal(record.session, owner);
    assert.equal(record.owner_kind, "plugin");
    assert.equal(record.pid, process.pid);

    // Even if the global env names the holder, a guard event with no
    // session id must fail closed rather than borrow that identity.
    process.env.AGENT_SESSION = owner;
    await assert.rejects(guardNoSession("write", { filePath: "x.txt" }),
                         /no session id/);
    await assert.rejects(guardAs("someone-else", "write", { filePath: "x.txt" }),
                         /Blocked tool 'write'/);
    await guardAs(owner, "write", { filePath: "x.txt" });

    const release = await tools.get("release_task").execute(
      {}, { sessionID: owner });
    assert.match(release.content, /released/);
    assert.equal(process.env.AGENT_SESSION, owner);
  } finally {
    if (prior === undefined) delete process.env.AGENT_SESSION;
    else process.env.AGENT_SESSION = prior;
  }
});

test("mutating custom tools without a context session id are refused", async () => {
  await assert.rejects(
    tools.get("claim_task").execute({ note: "no session" }, {}),
    /no session id/);
  await assert.rejects(
    tools.get("release_task").execute({}, {}),
    /no session id/);
  await assert.rejects(
    tools.get("set_next").execute({ note: "no session" }, {}),
    /no session id/);
  // Read-only tools need no identity.
  const board = await tools.get("board_status").execute({}, {});
  assert.match(board.content, /Agent coordination board/);
});

test("CLI claim with explicit session/owner-kind allows the same plugin session to write", async () => {
  const session = "cli-plugin-session";
  const claimed = await coordCli(
    "claim", "--session", session, "--owner-kind", "cli",
    "--task", "R-011", "--note", "cli claim", "--pid", String(process.pid));
  assert.match(claimed.stdout, /Lock claimed/);
  assert.equal(readOwner().owner_kind, "cli");
  await guardAs(session, "write", { filePath: "cli-claim.txt" });
  await assert.rejects(guardAs(SESSION, "write", { filePath: "cli-claim.txt" }),
                       /Blocked/);
  await coordCli("release", "--session", session);
});

test("plugin claim allows a git commit through the hook for the same session only", async () => {
  const session = "plugin-hook-session";
  const claimed = await tools.get("claim_task").execute(
    { task: "R-012", branch: "main", note: "plugin hook round-trip" },
    { sessionID: session });
  assert.match(claimed.content, /plugin lease/);
  const commitEnv = (sessionId) => ({
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Coord Test",
    GIT_AUTHOR_EMAIL: "coord@example.invalid",
    GIT_COMMITTER_NAME: "Coord Test",
    GIT_COMMITTER_EMAIL: "coord@example.invalid",
    AGENT_SESSION: sessionId,
  });
  try {
    writeFileSync(join(repoDir, "hook-a.txt"), "one\n", "utf8");
    await git(repoDir, "add", "hook-a.txt");
    let otherError;
    try {
      await execFileAsync("git", ["commit", "-q", "-m", "add hook-a.txt"], {
        cwd: repoDir,
        env: commitEnv("other-session"),
      });
    } catch (err) {
      otherError = err;
    }
    assert.ok(otherError, "non-owner commit should be refused by the hook");
    assert.match(`${otherError.stdout || ""}${otherError.stderr || ""}`,
                 /BLOCKED/);

    await execFileAsync("git", ["commit", "-q", "-m", "add hook-a.txt"], {
      cwd: repoDir,
      env: commitEnv(session),
    });
    const head = await git(repoDir, "rev-parse", "--short", "HEAD");
    assert.ok(head.stdout.trim());
  } finally {
    await tools.get("release_task").execute({}, { sessionID: session });
  }
});

test("guard write heartbeats an expired-on-paper lease after the throttle (G2)", async () => {
  const session = "heartbeat-session";
  await tools.get("claim_task").execute(
    { task: "R-014", branch: "main", note: "heartbeat regression" },
    { sessionID: session });
  try {
    const owner = readOwner();
    owner.lease_expires = new Date(Date.now() - 1000).toISOString();
    writeOwner(owner);
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      await guardAs(session, "write", { filePath: "hb.txt" });
    } finally {
      Date.now = realNow;
    }
    assert.ok(new Date(readOwner().lease_expires).getTime() > Date.now(),
              "guard write should have renewed the lease via heartbeat");
  } finally {
    await tools.get("release_task").execute({}, { sessionID: session });
  }
});

test("guard blocks writes on a branch mismatch (G4)", async () => {
  const session = "branch-session";
  await tools.get("claim_task").execute(
    { task: "R-015", branch: "main", note: "branch guard" },
    { sessionID: session });
  try {
    await git(repoDir, "checkout", "-q", "-b", "branch-guard");
    await assert.rejects(guardAs(session, "write", { filePath: "b.txt" }),
                         /branch/);
  } finally {
    await git(repoDir, "checkout", "-q", "main").catch(() => {});
    await tools.get("release_task").execute({}, { sessionID: session });
  }
});

test("coord_doctor reports capabilities and CLI health without the lock gate", async () => {
  const doctor = tools.get("coord_doctor");
  assert.ok(doctor, "coord_doctor tool registered");
  const session = "doctor-session";
  const freeDoctor = await doctor.execute({}, { sessionID: session });
  assert.match(freeDoctor.content, /plugin capabilities: hook=true/);
  assert.match(freeDoctor.content, /checks passed/);
  const claimed = await tools.get("claim_task").execute(
    { task: "R-013", branch: "main", note: "doctor coverage" },
    { sessionID: session });
  assert.match(claimed.content, /Lock claimed/);
  try {
    const result = await doctor.execute({}, { sessionID: session });
    assert.match(result.content, /plugin capabilities: hook=true/);
    assert.match(result.content, /transform=true/);
    assert.match(result.content, /core\.hooksPath/);
    assert.match(result.content, /checks passed/);
  } finally {
    await tools.get("release_task").execute({}, { sessionID: session });
  }
});

test("pythonCandidates tokenizes overrides with shell-word semantics", () => {
  const prior = process.env.AGENT_COORD_PYTHON;
  try {
    process.env.AGENT_COORD_PYTHON =
      '"C:\\Program Files\\Python311"\\python.exe';
    assert.deepEqual(pluginModule.pythonCandidates(),
                     [["C:\\Program Files\\Python311\\python.exe"]]);
    process.env.AGENT_COORD_PYTHON = "py -3";
    assert.deepEqual(pluginModule.pythonCandidates(), [["py", "-3"]]);
    process.env.AGENT_COORD_PYTHON = '"C:\\Program Files\\python.exe"';
    assert.deepEqual(pluginModule.pythonCandidates(),
                     [["C:\\Program Files\\python.exe"]]);
  } finally {
    if (prior === undefined) delete process.env.AGENT_COORD_PYTHON;
    else process.env.AGENT_COORD_PYTHON = prior;
  }
});

test("plugin script resolution works in a path with spaces", () => {
  assert.ok(repoDir.includes(" "), `expected spaces in ${repoDir}`);
  assert.ok(existsSync(join(repoDir, "scripts", "agent_coord.py")));
});
