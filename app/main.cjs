'use strict';

const { app, BrowserWindow, dialog, ipcMain, powerMonitor, powerSaveBlocker, safeStorage, shell, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { readDataLocation, collectRemoveTargets, removeEverything } = require('./uninstall_cleanup.cjs');
const { normalizeEnvelope } = require('./response_envelope.cjs');

const isWin = process.platform === 'win32';
const desktopRoot = __dirname;

// If the launching terminal/script closes our stdout pipe (common in dev
// harnesses), writes to it raise EPIPE. Swallow EPIPE on both streams so it
// can never crash the main process with a JavaScript error dialog.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (!err || err.code !== 'EPIPE') throw err;
  });
}

function safeWrite(stream, text) {
  try { stream.write(text); } catch { /* pipe closed: logging stops silently */ }
}

// In dev the backend package sits next to main.cjs. Packaged, __dirname is
// inside app.asar (not a real directory), so the backend is shipped as an
// extraResource under resources/ instead (see forge.config.cjs).
function backendRoot() {
  return app.isPackaged ? process.resourcesPath : desktopRoot;
}

let backendProc = null;
let backendPort = null;
let quitting = false;
let restartAttempts = 0;
let restartTimer = null;
const MAX_BACKEND_RESTARTS = 3;
// Set when the backend refuses a newer-schema database (A4): restarting
// would only loop, so main tells the renderer to show the plain screen.
let backendTooNew = false;
// Per-launch random token. Held ONLY in Electron main. Never sent to renderer.
const launchToken = crypto.randomBytes(32).toString('hex');
const indexUrl = pathToFileURL(path.join(desktopRoot, 'ui', 'index.html')).href;

// Sleep prevention while training (renderer asks; main owns the blocker).
let powerBlockerId = null;
function stopPowerBlocker() {
  try {
    if (powerBlockerId !== null) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
    }
  } catch { powerBlockerId = null; }
}

function assertTrustedSender(event) {
  const trusted = Boolean(
    mainWindow
    && !mainWindow.isDestroyed()
    && event
    && event.sender === mainWindow.webContents
    && event.senderFrame
    && event.senderFrame.url === indexUrl,
  );
  if (!trusted) throw new Error('untrusted ipc sender');
}

function pythonPath() {
  if (process.env.TS_PYTHON) return process.env.TS_PYTHON;
  const root = backendRoot();
  // Packaged: the bundled embeddable CPython is THE interpreter (never system
  // Python). Dev: the .venv wins (full training stack); the bundled copy in
  // app/runtime is only a fallback and must not shadow the venv's torch.
  const bundled = path.join(root, 'runtime', 'python', 'python.exe');
  const venvCandidates = [
    path.join(root, '.venv', 'Scripts', 'python.exe'),
    path.join(root, '.venv', 'bin', 'python'),
    path.join(desktopRoot, '.venv', 'Scripts', 'python.exe'),
    path.join(desktopRoot, '.venv', 'bin', 'python'),
  ];
  const candidates = app.isPackaged ? [bundled, ...venvCandidates] : [...venvCandidates, bundled];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return isWin ? 'python' : 'python3';
}

// The bundled embeddable interpreter finds ts_backend via its _pth file and
// runs isolated (-I). A venv/system interpreter has no such _pth: -I would
// also strip the cwd from sys.path and `import ts_backend` would fail, so it
// gets an explicit PYTHONPATH to the backend root instead.
function pythonInvocation() {
  const cmd = pythonPath();
  const isBundled = app.isPackaged || cmd === path.join(backendRoot(), 'runtime', 'python', 'python.exe');
  if (isBundled) return { cmd, args: ['-I', '-X', 'utf8', '-m', 'ts_backend'], isolated: true };
  return { cmd, args: ['-X', 'utf8', '-m', 'ts_backend'], isolated: false };
}

// Storage roots: TS_DATA_DIR override (dev/tests), else the pointer file in
// the default folder chooses the managed root (first-run choice / move),
// else the default %LOCALAPPDATA%\TuningSea. Mirrors ts_backend.storage.db.
function defaultManagedDir() {
  const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
  return path.join(local, 'TuningSea');
}

function storagePointerPath() {
  if (process.env.TS_STORAGE_POINTER && process.env.TS_STORAGE_POINTER.trim()) {
    return process.env.TS_STORAGE_POINTER.trim();
  }
  if (process.env.TS_DATA_DIR && process.env.TS_DATA_DIR.trim()) {
    return path.join(process.env.TS_DATA_DIR.trim(), 'storage-location.json');
  }
  return path.join(defaultManagedDir(), 'storage-location.json');
}

function resolveStorageRoots() {
  const envRoot = process.env.TS_DATA_DIR && process.env.TS_DATA_DIR.trim()
    ? process.env.TS_DATA_DIR.trim()
    : null;
  const pointer = readDataLocation(storagePointerPath());
  const managed = envRoot || (pointer && pointer.managed_root) || defaultManagedDir();
  const data = envRoot || (pointer && pointer.data_directory) || managed;
  return { managed, data };
}

function startBackend() {
  if (backendProc || quitting) return;
  const env = { ...process.env };
  // The backend runs isolated (-I): never let PYTHON* variables (PATH-like
  // injection such as PYTHONPATH/PYTHONHOME) leak into the bundled interpreter.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('PYTHON')) delete env[key];
  }
  const invocation = pythonInvocation();
  // Library caches follow the chosen data root (backend resolves the same
  // pointer and forces these again after a move); never the C: defaults.
  const storageRoots = resolveStorageRoots();
  const hfHome = path.join(storageRoots.managed, 'cache', 'huggingface');
  Object.assign(env, {
    TS_TOKEN: launchToken,
    TS_PORT: process.env.TS_PORT || '0',
    HF_HOME: hfHome,
    HF_HUB_CACHE: path.join(hfHome, 'hub'),
    HUGGINGFACE_HUB_CACHE: path.join(hfHome, 'hub'),
    TRANSFORMERS_CACHE: path.join(hfHome, 'hub'),
    HF_DATASETS_CACHE: path.join(hfHome, 'datasets'),
    TORCH_HOME: path.join(storageRoots.managed, 'cache', 'torch'),
    XDG_CACHE_HOME: path.join(storageRoots.managed, 'cache'),
    // Do not inherit anything that could weaken isolation.
    NODE_OPTIONS: '',
  });
  if (!invocation.isolated) env.PYTHONPATH = backendRoot();
  // NOTE: no shell. spawn python -m ts_backend directly (not a .exe shim).
  // Bundled interpreter: -I isolated mode (PYTHON* env vars already stripped).
  backendProc = spawn(invocation.cmd, invocation.args, {
    cwd: backendRoot(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: false,
  });

  backendProc.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    safeWrite(process.stdout, `[ts_backend] ${text}`);
    const m = text.match(/TS_READY (\d+)/);
    if (m) { backendPort = Number(m[1]); backendTooNew = false; }
    if (/TS_FATAL[^\n]*newer TuningSea/.test(text)) {
      backendTooNew = true;
      emitToRenderer('ts:event', {
        type: 'backend_too_new',
        message: 'This data was made by a newer TuningSea. Nothing was changed.',
      });
    }
  });
  backendProc.stderr.on('data', (chunk) => {
    safeWrite(process.stderr, `[ts_backend:err] ${chunk.toString('utf8')}`);
  });
  // Cleanup + restart scheduling runs once, on whichever terminal event
  // comes first. `error` (spawn failure, e.g. no Python found) emits NO
  // `exit`, so keying off `exit` alone would strand a stale backendProc
  // and make recovery (auto-restart and the renderer retry button) a no-op.
  const startedAt = Date.now();
  let goneHandled = false;
  const onBackendGone = (code, signal) => {
    if (goneHandled) return;
    goneHandled = true;
    safeWrite(process.stderr, `[ts_backend] exited code=${code} signal=${signal}\n`);
    backendProc = null;
    backendPort = null;
    stopPowerBlocker();
    // A backend that ran healthily for a while earns a fresh restart budget;
    // a ready-then-instantly-crashing loop does not (ready alone never resets).
    if (Date.now() - startedAt > 60000) restartAttempts = 0;
    const willRestart = !quitting && !backendTooNew && restartAttempts < MAX_BACKEND_RESTARTS;
    emitToRenderer('ts:event', { type: 'backend_exit', code, signal, willRestart, tooNew: backendTooNew });
    // Unexpected exit (not app quit): restart a bounded number of times so a
    // transient crash recovers, a broken install does not loop forever.
    if (willRestart) {
      restartAttempts += 1;
      restartTimer = setTimeout(() => { restartTimer = null; startBackend(); }, 1500);
    }
  };
  backendProc.on('error', (err) => {
    safeWrite(process.stderr, `[ts_backend] spawn error: ${err.message}\n`);
    onBackendGone(null, null);
  });
  backendProc.on('close', (code, signal) => onBackendGone(code, signal));
}

function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    if (isWin) {
      // taskkill /T kills child processes too; /F forces. No orphan processes.
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => resolve());
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      resolve();
    }
  });
}

async function shutdownBackend() {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (!backendProc) return;
  const proc = backendProc;
  const pid = proc.pid;
  // Politely ask the backend to exit itself, give it a moment to do so
  // gracefully, and only then force-kill the tree. Never leave orphan python.
  if (backendPort) {
    try {
      await fetch(`http://127.0.0.1:${backendPort}/v1/system/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${launchToken}` },
        signal: AbortSignal.timeout(3000),
      });
    } catch { /* ignore */ }
  }
  const exitedGracefully = await Promise.race([
    new Promise((r) => { proc.once('close', () => r(true)); }),
    new Promise((r) => setTimeout(() => r(false), 2000)),
  ]);
  if (!exitedGracefully) {
    try { proc.kill(); } catch { /* ignore */ }
    await killTree(pid);
  }
  if (backendProc === proc) { backendProc = null; backendPort = null; }
}

// --- IPC proxy: renderer NEVER sees the token; main proxies + adds auth. ---
// The backend is spawned before the window loads, but a cold start imports
// torch and can take a minute, so requests made during startup wait for
// TS_READY instead of failing after a short timeout. Only a backend that is
// gone for good (restarts exhausted / too new / app quitting) fails fast.
async function waitForBackend(timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (backendPort) {
      try { const r = await fetch(`http://127.0.0.1:${backendPort}/v1/system/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) return; } catch { /* retry */ }
    }
    if (!backendProc && !restartTimer && (backendTooNew || quitting || restartAttempts >= MAX_BACKEND_RESTARTS)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('backend not ready');
}

async function pushHfTokenToBackend(token) {
  try { await waitForBackend(3000); } catch { return false; }
  if (!backendPort) return false;
  try {
    const resp = await fetch(`http://127.0.0.1:${backendPort}/v1/system/hf-token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${launchToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(3000),
    });
    return resp.ok;
  } catch { return false; }
}

const HISTORY_QUERY_KEYS = new Set(['limit', 'offset', 'status', 'tier', 'repo_id', 'dataset_stem', 'query', 'project_id']);
const ID_QUERY_ROUTES = new Map([
  ['GET /v1/system/training/job', 'id'],
  ['GET /v1/system/evaluation/scores', 'id'],
  ['GET /v1/system/history/runs/item', 'id'],
  ['GET /v1/system/projects/item', 'id'],
  ['GET /v1/system/training/jobs', 'project_id'],
  ['GET /v1/system/library', 'project_id'],
  ['GET /v1/system/exports', 'run_id'],
]);

function queryAllowed(route, query) {
  if (query === undefined) return true;
  if (!query || query.length > 1024) return false;
  const entries = [];
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0 || pair.indexOf('=', eq + 1) !== -1) return false;
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!value || !/^[A-Za-z0-9_.\-+%]+$/.test(value)) return false;
    entries.push([key, value]);
  }
  if (new Set(entries.map(([key]) => key)).size !== entries.length) return false;
  const routeKey = `${route.method} ${route.path}`;
  if (routeKey === 'GET /v1/system/history/runs') {
    return entries.every(([key, value]) => {
      if (!HISTORY_QUERY_KEYS.has(key)) return false;
      if (key === 'limit') return /^\d{1,3}$/.test(value) && Number(value) <= 200;
      if (key === 'offset') return /^\d{1,7}$/.test(value);
      if (key === 'project_id') return /^\d+$/.test(value);
      return true;
    });
  }
  if (routeKey === 'GET /v1/system/projects') {
    return entries.length === 1 && entries[0][0] === 'archived' && ['0', '1', 'all'].includes(entries[0][1]);
  }
  const idKey = ID_QUERY_ROUTES.get(routeKey);
  if (idKey) return entries.length === 1 && entries[0][0] === idKey && /^\d+$/.test(entries[0][1]);
  return false;
}

// Explicit route allowlist: the renderer can only ever reach these exact
// method+path pairs. Shutdown is deliberately absent - only main calls it.
// This is the enforcement point; preload exposes matching named helpers only.
const IPC_ROUTES = new Map([
  ['GET /v1/system/health', { method: 'GET', path: '/v1/system/health' }],
  ['GET /v1/system/hardware', { method: 'GET', path: '/v1/system/hardware' }],
  ['GET /v1/system/preflight', { method: 'GET', path: '/v1/system/preflight' }],
  ['GET /v1/system/settings', { method: 'GET', path: '/v1/system/settings' }],
  ['PUT /v1/system/settings', { method: 'PUT', path: '/v1/system/settings' }],
  ['GET /v1/system/runtime', { method: 'GET', path: '/v1/system/runtime' }],
  ['POST /v1/system/runtime/install', { method: 'POST', path: '/v1/system/runtime/install' }],
  ['POST /v1/system/runtime/cancel', { method: 'POST', path: '/v1/system/runtime/cancel' }],
  ['POST /v1/system/datasets/import', { method: 'POST', path: '/v1/system/datasets/import' }],
  ['GET /v1/system/datasets', { method: 'GET', path: '/v1/system/datasets' }],
  ['POST /v1/system/datasets/stats', { method: 'POST', path: '/v1/system/datasets/stats' }],
  ['POST /v1/system/datasets/delete', { method: 'POST', path: '/v1/system/datasets/delete' }],
  ['GET /v1/system/models', { method: 'GET', path: '/v1/system/models' }],
  ['POST /v1/system/models/recommend', { method: 'POST', path: '/v1/system/models/recommend' }],
  ['POST /v1/system/models/download', { method: 'POST', path: '/v1/system/models/download' }],
  ['GET /v1/system/models/download', { method: 'GET', path: '/v1/system/models/download' }],
  ['POST /v1/system/models/download/cancel', { method: 'POST', path: '/v1/system/models/download/cancel' }],
  ['POST /v1/system/training/start', { method: 'POST', path: '/v1/system/training/start' }],
  ['GET /v1/system/training/jobs', { method: 'GET', path: '/v1/system/training/jobs' }],
  ['GET /v1/system/training/job', { method: 'GET', path: '/v1/system/training/job' }],
  ['POST /v1/system/training/stop', { method: 'POST', path: '/v1/system/training/stop' }],
  ['POST /v1/system/training/resume', { method: 'POST', path: '/v1/system/training/resume' }],
  ['POST /v1/system/training/estimate', { method: 'POST', path: '/v1/system/training/estimate' }],
  ['POST /v1/system/evaluation/ask', { method: 'POST', path: '/v1/system/evaluation/ask' }],
  ['POST /v1/system/evaluation/score', { method: 'POST', path: '/v1/system/evaluation/score' }],
  ['POST /v1/system/evaluation/chat', { method: 'POST', path: '/v1/system/evaluation/chat' }],
  ['GET /v1/system/evaluation/scores', { method: 'GET', path: '/v1/system/evaluation/scores' }],
  ['GET /v1/system/library', { method: 'GET', path: '/v1/system/library' }],
  ['POST /v1/system/exports/start', { method: 'POST', path: '/v1/system/exports/start' }],
  ['GET /v1/system/exports', { method: 'GET', path: '/v1/system/exports' }],
  ['POST /v1/system/exports/cancel', { method: 'POST', path: '/v1/system/exports/cancel' }],
  ['GET /v1/system/history/runs', { method: 'GET', path: '/v1/system/history/runs' }],
  ['GET /v1/system/history/runs/item', { method: 'GET', path: '/v1/system/history/runs/item' }],
  ['GET /v1/system/history/projects', { method: 'GET', path: '/v1/system/history/projects' }],
  ['GET /v1/system/projects', { method: 'GET', path: '/v1/system/projects' }],
  ['POST /v1/system/projects', { method: 'POST', path: '/v1/system/projects' }],
  ['GET /v1/system/projects/item', { method: 'GET', path: '/v1/system/projects/item' }],
  ['POST /v1/system/projects/rename', { method: 'POST', path: '/v1/system/projects/rename' }],
  ['POST /v1/system/projects/archive', { method: 'POST', path: '/v1/system/projects/archive' }],
  ['POST /v1/system/projects/set-dataset', { method: 'POST', path: '/v1/system/projects/set-dataset' }],
  ['POST /v1/system/projects/delete', { method: 'POST', path: '/v1/system/projects/delete' }],
  ['POST /v1/system/diagnostics', { method: 'POST', path: '/v1/system/diagnostics' }],
  ['GET /v1/system/storage', { method: 'GET', path: '/v1/system/storage' }],
  ['POST /v1/system/storage/disk-check', { method: 'POST', path: '/v1/system/storage/disk-check' }],
  ['POST /v1/system/storage/location', { method: 'POST', path: '/v1/system/storage/location' }],
  ['POST /v1/system/storage/delete-model', { method: 'POST', path: '/v1/system/storage/delete-model' }],
  ['POST /v1/system/storage/delete-run', { method: 'POST', path: '/v1/system/storage/delete-run' }],
  ['POST /v1/system/storage/delete-export', { method: 'POST', path: '/v1/system/storage/delete-export' }],
  ['POST /v1/system/storage/delete-old-backups', { method: 'POST', path: '/v1/system/storage/delete-old-backups' }],
]);

ipcMain.handle('ts:request', async (event, payload) => {
  assertTrustedSender(event);
  const { method, path: apiPath, body } = payload || {};
  const [cleanPath, query] = typeof apiPath === 'string' ? apiPath.split('?') : [undefined, undefined];
  const route = cleanPath ? IPC_ROUTES.get(`${String(method || 'GET').toUpperCase()} ${cleanPath}`) : undefined;
  if (!route) throw new Error('api route not allowed');
  if (!queryAllowed(route, query)) throw new Error('api route not allowed');
  if (route.method === 'GET' && body !== undefined) throw new Error('invalid request body');
  await waitForBackend();
  if (!backendPort) throw new Error('backend not ready');
  const url = `http://127.0.0.1:${backendPort}${route.path}${query ? `?${query}` : ''}`;
  const headers = { authorization: `Bearer ${launchToken}` };
  let data;
  if (body !== undefined) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid request body');
    headers['content-type'] = 'application/json';
    data = JSON.stringify(body);
    if (data.length > 1_000_000) throw new Error('invalid request body');
  }
  if (route.method === 'PUT' && data === undefined) throw new Error('invalid request body');
  // Storage moves and evaluation can legitimately take minutes. Hardware
  // detection can also be slow (nvidia-smi/WMI/torch probes on Windows).
  const timeoutMs = route.path.endsWith('/storage/location') || route.path.includes('/evaluation/')
    ? 1800_000
    : (route.path.includes('/datasets/') || route.path.includes('/system/hardware') || route.path.includes('/system/preflight'))
      ? 120_000
      : 30000;
  const resp = await fetch(url, {
    method: route.method,
    headers,
    body: data,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const declaredLength = Number(resp.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > 5_000_000) throw new Error('backend response too large');
  const text = await resp.text();
  if (text.length > 5_000_000) throw new Error('backend response too large');
  // Chokepoint (Phase 4b): every {status, data} the renderer sees is
  // normalized here — screens only ever get ok:true/ok:false envelopes.
  return normalizeEnvelope(resp.status, text);
});

// Renderer "Restart local backend" action (after auto-restarts are exhausted):
// reset the restart budget and bring the backend back if it is down.
// Hugging Face tokens are encrypted with the OS secure store (safeStorage)
// and handed to the backend via its environment at spawn. The token itself
// never reaches the renderer again and is never logged.
function hfTokenPath() {
  return path.join(app.getPath('userData'), 'hf-token.bin');
}

function loadHfTokenIntoEnv() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return;
    const file = hfTokenPath();
    if (!fs.existsSync(file)) return;
    process.env.TS_HF_TOKEN = safeStorage.decryptString(fs.readFileSync(file));
  } catch { /* treat as no token */ }
}

ipcMain.handle('ts:saveToken', async (event, token) => {
  assertTrustedSender(event);
  if (typeof token !== 'string' || !token.trim()) throw new Error('token required');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('secure storage unavailable');
  const trimmed = token.trim();
  fs.mkdirSync(path.dirname(hfTokenPath()), { recursive: true });
  fs.writeFileSync(hfTokenPath(), safeStorage.encryptString(trimmed));
  process.env.TS_HF_TOKEN = trimmed;
  const backendUpdated = await pushHfTokenToBackend(trimmed);
  return { saved: true, backendUpdated };
});

ipcMain.handle('ts:setPowerSave', async (event, active) => {
  assertTrustedSender(event);
  try {
    if (active && powerBlockerId === null) {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    } else if (!active) {
      stopPowerBlocker();
    }
  } catch { stopPowerBlocker(); }
  return { active: powerBlockerId !== null };
});

ipcMain.handle('ts:battery', async (event) => {
  assertTrustedSender(event);
  try {
    const level = typeof powerMonitor.getBatteryLevel === 'function' ? powerMonitor.getBatteryLevel() : null;
    const onBattery = typeof powerMonitor.isOnBatteryPower === 'function' ? powerMonitor.isOnBatteryPower() : null;
    return { level, onBattery };
  } catch {
    return { level: null, onBattery: null };
  }
});

ipcMain.handle('ts:restartBackend', async (event) => {
  assertTrustedSender(event);
  restartAttempts = 0;
  if (!backendProc) startBackend();
  await waitForBackend();
  return { status: 200, data: { restarted: true } };
});

// Storage screen helpers (main-only; the renderer names a category, main
// resolves the real folder from the pointer and opens it — the renderer
// never supplies a filesystem path to open).
const STORAGE_FOLDER_KINDS = new Set(['root', 'runtime', 'models', 'runs', 'exports', 'cache', 'logs', 'data']);

ipcMain.handle('ts:openStorageFolder', async (event, kind) => {
  assertTrustedSender(event);
  if (!STORAGE_FOLDER_KINDS.has(kind)) throw new Error('unknown storage folder');
  const { managed, data } = resolveStorageRoots();
  const dirs = {
    root: managed,
    runtime: path.join(managed, 'runtime'),
    models: path.join(managed, 'models'),
    runs: path.join(data, 'runs'),
    exports: path.join(data, 'exports'),
    cache: path.join(managed, 'cache'),
    logs: path.join(data, 'exports', 'logs'),
    data,
  };
  const dir = dirs[kind];
  fs.mkdirSync(dir, { recursive: true });
  const error = await shell.openPath(dir);
  return { ok: !error, path: dir, error: error || null };
});

ipcMain.handle('ts:chooseDataFolder', async (event) => {
  assertTrustedSender(event);
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose where TuningSea keeps its files',
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
});

let mainWindow = null;
function emitToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function applyCsp() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; " +
            "script-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; " +
            "frame-ancestors 'none'; object-src 'none'",
        ],
      },
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#151515',
    show: false,
    autoHideMenuBar: true,
    title: 'TuningSea Studio',
    icon: path.join(__dirname, 'ui', 'assets', 'images', process.platform === 'win32' ? 'app-icon.ico' : 'dark.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      devTools: !app.isPackaged,
      // Never throttle rendering/timers: the UI shows live training progress.
      backgroundThrottling: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== indexUrl) event.preventDefault();
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

// Squirrel lifecycle: install/update only manage shortcuts and must never
// touch app-data (downloaded runtime, models, settings all survive updates).
// Uninstall stops every TuningSea process first, then offers to keep or
// remove the managed app-data folder. A custom Settings storage folder is
// user-chosen files elsewhere on disk and is never deleted from here.
function managedDataDir() {
  return resolveStorageRoots().managed;
}

function handleSquirrelEvent() {
  const squirrelEvent = process.argv[1];
  if (!['--squirrel-install', '--squirrel-updated', '--squirrel-uninstall', '--squirrel-obsolete'].includes(squirrelEvent)) {
    return false;
  }
  if (squirrelEvent === '--squirrel-uninstall') {
    stopPowerBlocker();
    void (async () => {
      try { await shutdownBackend(); } catch { /* processes are killed below if needed */ }
      if (backendProc && backendProc.pid) {
        try { await killTree(backendProc.pid); } catch { /* ignore */ }
      }
      let choice = 0;
      try {
        choice = dialog.showMessageBoxSync({
          type: 'question',
          buttons: ['Keep my models and data', 'Remove models and data'],
          defaultId: 0,
          cancelId: 0,
          title: 'Uninstall TuningSea Studio',
          message: 'Remove your downloaded models, training data and settings?',
          detail: 'Keeping them lets a future reinstall pick up where you left off. Removing deletes the TuningSea app-data folder, your chosen data folder if you picked another drive, and app settings on this computer. Your own unrelated files in a custom folder are kept.',
        });
      } catch { choice = 0; }
      if (choice === 1) {
        // Remove: everything TuningSea manages — the default folder, the
        // pointer-chosen root on another drive, Electron userData, and any
        // TuningSea-created subfolders of a separate custom data folder.
        // (uninstall_cleanup.cjs is unit-tested against fixture trees; a
        // custom folder's unrelated user files always survive.)
        const userDataDirs = [];
        try { userDataDirs.push(app.getPath('userData')); } catch { /* fall back below */ }
        const roaming = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
        userDataDirs.push(path.join(roaming, 'TuningSea Studio'));
        const targets = collectRemoveTargets({
          defaultDir: defaultManagedDir(),
          pointerFile: storagePointerPath(),
          userDataDirs,
          extraManagedDirs: [
            process.env.TS_DATA_DIR && process.env.TS_DATA_DIR.trim() ? process.env.TS_DATA_DIR.trim() : null,
            managedDataDir(),
          ].filter(Boolean),
        });
        const remaining = removeEverything(targets);
        if (remaining.length) {
          safeWrite(process.stderr, `[uninstall] could not remove: ${remaining.join(', ')}\n`);
          try {
            dialog.showMessageBoxSync({
              type: 'error',
              title: 'Uninstall TuningSea Studio',
              message: 'Some TuningSea files could not be removed automatically:',
              detail: remaining.join('\n'),
            });
          } catch { /* dialog unavailable: stderr above already recorded it */ }
        }
      }
      app.quit();
    })();
  } else {
    app.quit();
  }
  return true;
}

const squirrelHandled = handleSquirrelEvent();

app.whenReady().then(async () => {
  if (squirrelHandled) return;
  applyCsp();
  loadHfTokenIntoEnv();
  startBackend();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

app.on('before-quit', async (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  await shutdownBackend();
  app.quit();
});

// Belt and braces: ensure no orphan backend if main exits.
process.on('exit', () => { if (backendProc && backendProc.pid && isWin) { try { require('node:child_process').execFileSync('taskkill', ['/pid', String(backendProc.pid), '/T', '/F']); } catch { /* ignore */ } } });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, async () => { quitting = true; await shutdownBackend(); app.exit(0); });
}
