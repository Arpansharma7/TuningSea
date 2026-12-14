'use strict';
/**
 * Capture the newer-schema refusal screen (A4): boot the dev app against a
 * temp data dir whose ts_backend.db has user_version = SCHEMA_VERSION + 1,
 * wait for the "made by a newer TuningSea" screen, and screenshot it.
 *   node tests/e2e/too_new_schema_capture.cjs [--out PNG] [--port N]
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appRoot = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const port = Number(argValue('--port', '9257'));
const outFile = path.resolve(argValue('--out', path.join(appRoot, '..', 'docs', 'screenshots', 'too-new-schema-1920x1080-dark.png')));
const exe = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const pythonExe = path.join(appRoot, '.venv', 'Scripts', 'python.exe');

const dbSrc = fs.readFileSync(path.join(appRoot, 'ts_backend', 'storage', 'db.py'), 'utf8');
const schemaVersion = Number(dbSrc.match(/SCHEMA_VERSION\s*=\s*(\d+)/)[1]);
const tooNewVersion = schemaVersion + 1;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-too-new-'));
const dbPath = path.join(dataDir, 'ts_backend.db');
execFileSync(pythonExe, [
  '-X', 'utf8', '-c',
  'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute(f"PRAGMA user_version={v}"); c.commit(); c.close()'.replace('{v}', String(tooNewVersion)),
  dbPath,
], { stdio: 'inherit' });
console.log(`seeded ${dbPath} user_version=${tooNewVersion} (SCHEMA_VERSION=${schemaVersion})`);

const env = { ...process.env, TS_DATA_DIR: dataDir };
delete env.VIRTUAL_ENV;
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], { cwd: appRoot, env, stdio: ['ignore', logFd, logFd] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let page = null;
  for (let i = 0; i < 150 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
    } catch { /* soon */ }
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let id = 0;
  const pend = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id; pend.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalJs = async (e, aw = false) => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: aw })).result?.result?.value;
  const waitFor = async (e, label, n = 60) => {
    for (let i = 0; i < n; i++) {
      if (await evalJs(e)) return true;
      await sleep(1000);
    }
    console.log('timeout', label);
    return false;
  };
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await evalJs("window.TS?.h?.applyTheme?.('dark')");
  const shown = await waitFor(
    "document.body && document.body.innerText.includes('newer TuningSea')",
    'too-new refusal screen',
    60,
  );
  const bodyText = await evalJs('document.body ? document.body.innerText.slice(0, 400) : ""');
  console.log(`TOO_NEW_SHOWN=${shown}`);
  console.log(`BODY: ${String(bodyText || '').replace(/\n/g, ' | ')}`);
  await sleep(600);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, Buffer.from(shot.result.data, 'base64'));
  console.log(`WROTE ${outFile}`);
  ws.close();
  if (!shown) process.exitCode = 2;
}

main().catch((e) => { console.log('FAILED:', e.message); process.exitCode = 1; }).finally(() => {
  try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
  try { fs.closeSync(logFd); } catch { /* gone */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
