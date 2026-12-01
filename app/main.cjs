'use strict';

const { app, BrowserWindow, ipcMain, shell, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const isWin = process.platform === 'win32';
const desktopRoot = __dirname;

let backendProc = null;
let backendPort = null;
let quitting = false;
// Per-launch random token. Held ONLY in Electron main. Never sent to renderer.
const launchToken = crypto.randomBytes(32).toString('hex');

function pythonPath() {
  if (process.env.TS_PYTHON) return process.env.TS_PYTHON;
  const candidates = [
    path.join(desktopRoot, '.venv', 'Scripts', 'python.exe'),
    path.join(desktopRoot, '..', '.venv-lf', 'Scripts', 'python.exe'),
    path.join(desktopRoot, '..', '.venv-lf', 'bin', 'python'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return isWin ? 'python' : 'python3';
}

function startBackend() {
  if (backendProc) return;
  const env = {
    ...process.env,
    TS_TOKEN: launchToken,
    TS_HOST: '127.0.0.1',
    TS_PORT: process.env.TS_PORT || '0',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    // Do not inherit anything that could weaken isolation.
    NODE_OPTIONS: '',
  };
  // NOTE: no shell. spawn python -m ts_backend directly (not a .exe shim).
  backendProc = spawn(pythonPath(), ['-m', 'ts_backend'], {
    cwd: desktopRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: false,
  });

  backendProc.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    process.stdout.write(`[ts_backend] ${text}`);
    const m = text.match(/TS_READY (\d+)/);
    if (m) backendPort = Number(m[1]);
  });
  backendProc.stderr.on('data', (chunk) => {
    process.stderr.write(`[ts_backend:err] ${chunk.toString('utf8')}`);
  });
  backendProc.on('exit', (code, signal) => {
    process.stderr.write(`[ts_backend] exited code=${code} signal=${signal}\n`);
    backendProc = null;
    backendPort = null;
    emitToRenderer('ts:event', { type: 'backend_exit', code, signal });
  });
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
  if (!backendProc) return;
  const pid = backendProc.pid;
  // politely ask, then kill the whole tree. Never leave orphan python.
  if (backendPort) {
    try {
      await fetch(`http://127.0.0.1:${backendPort}/v1/system/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${launchToken}` },
      });
    } catch { /* ignore */ }
  }
  try { backendProc.kill(); } catch { /* ignore */ }
  await killTree(pid);
  backendProc = null;
  backendPort = null;
}

// --- IPC proxy: renderer NEVER sees the token; main proxies + adds auth. ---
async function waitForBackend(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (backendPort) {
      try { const r = await fetch(`http://127.0.0.1:${backendPort}/v1/system/health`); if (r.ok) return; } catch { /* retry */ }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('backend not ready');
}

ipcMain.handle('ts:request', async (_event, payload) => {
  const { method, path: apiPath, body } = payload || {};
  if (typeof apiPath !== 'string' || !apiPath.startsWith('/v1/')) throw new Error('invalid api path');
  await waitForBackend();
  if (!backendPort) throw new Error('backend not ready');
  const url = `http://127.0.0.1:${backendPort}${apiPath}`;
  const headers = { authorization: `Bearer ${launchToken}` };
  let data;
  if (body !== undefined) { headers['content-type'] = 'application/json'; data = JSON.stringify(body); }
  const resp = await fetch(url, { method: (method || 'GET').toUpperCase(), headers, body: data });
  const text = await resp.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: resp.status, data: parsed };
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
          "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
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
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#151515',
    show: false,
    autoHideMenuBar: true,
    title: 'TuningSea Studio',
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
      // Never throttle rendering/timers: the UI shows live training progress.
      backgroundThrottling: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    const capturePath = process.env.TS_CAPTURE_PATH;
    if (capturePath) {
      // screenshot capture from the REAL window (not a test stub)
      setTimeout(async () => {
        try {
          // Force a fresh render, then bring the window forward so the
          // compositor commits frames (occluded windows stop painting).
          await mainWindow.webContents.executeJavaScript('typeof renderHealth === "function" ? renderHealth() : null');
          mainWindow.show();
          mainWindow.setAlwaysOnTop(true);
          mainWindow.focus();
          await new Promise((r) => setTimeout(r, 800));
          const png = await mainWindow.webContents.capturePage();
          mainWindow.setAlwaysOnTop(false);
          fs.writeFileSync(capturePath, png.toPNG());
          const dom = await mainWindow.webContents.executeJavaScript('document.getElementById("view").innerHTML').catch(() => '');
          fs.writeFileSync(capturePath + '.dom.txt', String(dom));
          const bridge = await mainWindow.webContents.executeJavaScript('typeof window.tuningSea').catch((e) => 'ERR ' + e);
          console.log('TS_CAPTURE ' + capturePath + ' bridge=' + bridge);
        } catch (e) { console.error('capture failed', e); }
        await shutdownBackend();
        app.quit();
      }, 4000);
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

app.whenReady().then(async () => {
  applyCsp();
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
  process.on(sig, async () => { await shutdownBackend(); app.exit(0); });
}
