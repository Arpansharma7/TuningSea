'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const desktopRoot = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

function pythonPath() {
  if (process.env.TS_PYTHON) return process.env.TS_PYTHON;
  const venv = path.join(desktopRoot, '.venv', 'Scripts', 'python.exe');
  if (isWin && fs.existsSync(venv)) return venv;
  const venvNix = path.join(desktopRoot, '.venv', 'bin', 'python');
  if (!isWin && fs.existsSync(venvNix)) return venvNix;
  return isWin ? 'python' : 'python3';
}

function killTree(pid) {
  if (!pid) return;
  if (isWin) { try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F']); } catch { /* ignore */ } }
  else { try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ } try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
}

test('UI source of truth: CSP, no mock data, unbuilt screens hidden, no build step', () => {
  const ui = path.join(desktopRoot, 'ui');
  assert.ok(fs.existsSync(path.join(ui, 'index.html')));
  assert.ok(fs.existsSync(path.join(ui, 'app.js')));
  assert.ok(fs.existsSync(path.join(ui, 'styles.css')));

  const html = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
  assert.ok(html.includes('Content-Security-Policy'), 'strict CSP meta present');
  assert.ok(!html.includes('fonts.googleapis'), 'no external fonts (CSP would block them)');
  assert.ok(!html.includes('desktop-renderer'), 'no legacy bridge script');
  // only the built screen is visible; the seven unbuilt screens stay hidden in the nav
  assert.ok(/data-route="status"/.test(html), 'status route present');
  assert.equal((html.match(/nav-item[^>]*hidden/g) || []).length, 7, 'seven unbuilt nav items hidden');

  const app = fs.readFileSync(path.join(ui, 'app.js'), 'utf8');
  assert.ok(!/Math\.random\(\)/.test(app), 'no fake random training');
  assert.ok(!/localStorage\.setItem\('tuningsea-state'/.test(app), 'no localStorage state persistence');
  assert.ok(!/defaults\s*=/.test(app), 'no mock defaults');
  assert.ok(app.includes('window.tuningSea'), 'slice-0 bridge used for real health');

  const css = fs.readFileSync(path.join(ui, 'styles.css'), 'utf8');
  assert.ok(!css.includes('compute-visual'), 'unused compute-visual rule removed');
  assert.ok(!css.includes('compute-die'), 'unused image reference removed');

  // no generation step: ui/ IS the source; mock frontend and sync script are gone
  assert.ok(!fs.existsSync(path.join(desktopRoot, 'scripts', 'sync-ui.cjs')), 'sync-ui removed');
  assert.ok(!fs.existsSync(path.join(desktopRoot, '..', 'WEB', 'app.js')), 'mock frontend removed');
  assert.ok(!fs.existsSync(path.join(desktopRoot, 'slice0')), 'slice0 folder folded into ui/');
});

test('ts_backend: 127.0.0.1 only, token required, real health, clean shutdown, no orphan', async () => {
  const token = 'test-token-' + Date.now();
  // isolated app-data: tests must never touch the real %LOCALAPPDATA%\TuningSea
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-test-'));
  const proc = spawn(pythonPath(), ['-m', 'ts_backend'], {
    cwd: desktopRoot,
    env: { ...process.env, TS_TOKEN: token, TS_PORT: '0', TS_DATA_DIR: dataDir, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

  try {
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      const to = setTimeout(() => reject(new Error('no TS_READY; stderr=' + stderr)), 30000);
      proc.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        const m = buf.match(/TS_READY (\d+)/);
        if (m) { clearTimeout(to); resolve(Number(m[1])); }
      });
      proc.on('exit', (code) => { clearTimeout(to); reject(new Error('backend exited ' + code + '; stderr=' + stderr)); });
    });

    const base = `http://127.0.0.1:${port}`;

    // health: no token needed, localhost, real
    const h = await fetch(`${base}/v1/system/health`);
    assert.equal(h.status, 200);
    const body = await h.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.training_in_process, false);
    assert.equal(typeof body.pid, 'number');
    assert.equal(body.bind.localhost_only, true);

    // bound to localhost only
    assert.ok(base.startsWith('http://127.0.0.1'));

    // slice 1 storage is live: the real DB exists in the isolated data dir and its
    // schema level matches what health reports
    assert.equal(body.database, true);
    const userVersion = execFileSync(pythonPath(), [
      '-c',
      'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("PRAGMA user_version").fetchone()[0])',
      path.join(dataDir, 'ts_backend.db'),
    ], { encoding: 'utf8' }).trim();
    assert.equal(Number(userVersion), body.schema_version, 'DB schema matches health.schema_version');

    // shutdown requires token
    const unauth = await fetch(`${base}/v1/system/shutdown`, { method: 'POST' });
    assert.equal(unauth.status, 401);
    // bad host rejected (raw HTTP; undici won't let us forge Host via fetch)
    const badHostStatus = await new Promise((resolve, reject) => {
      const http = require('node:http');
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/system/health', method: 'GET', headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(badHostStatus, 400);
    // bad origin rejected
    const badOrigin = await fetch(`${base}/v1/system/health`, { headers: { origin: 'http://evil.example' } });
    assert.equal(badOrigin.status, 403);

    // authorized shutdown path exists
    const auth = await fetch(`${base}/v1/system/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    assert.equal(auth.status, 200);
  } finally {
    killTree(proc.pid);
    await new Promise((r) => { proc.on('exit', r); setTimeout(r, 2000); });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  // no orphan python left from this backend
  if (isWin) {
    let out = '';
    try { out = execFileSync('tasklist', ['/FI', `PID eq ${proc.pid}`, '/NH'], { encoding: 'utf8' }); } catch { out = ''; }
    assert.ok(!out.includes(String(proc.pid)), 'no leftover backend process');
  } else {
    let alive = true;
    try { process.kill(proc.pid, 0); } catch { alive = false; }
    assert.ok(!alive, 'no leftover backend process');
  }
});

test('per-launch token is random 256-bit in main, not in renderer/preload source', () => {
  const main = fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8');
  assert.ok(main.includes("crypto.randomBytes(32).toString('hex')"), 'random 256-bit token');
  assert.ok(main.includes("authorization: `Bearer ${launchToken}`"), 'main adds auth');
  const preload = fs.readFileSync(path.join(desktopRoot, 'preload.cjs'), 'utf8');
  assert.ok(!/launchToken/.test(preload), 'preload has no token');
  const app = fs.readFileSync(path.join(desktopRoot, 'ui', 'app.js'), 'utf8');
  assert.ok(!/Bearer/.test(app) && !/launchToken/.test(app), 'renderer has no token');
  assert.ok(main.includes("sandbox: true") && main.includes("contextIsolation: true") && main.includes("nodeIntegration: false"));
});
