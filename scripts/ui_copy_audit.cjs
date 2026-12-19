'use strict';
/**
 * ui_copy_audit.cjs — READ-ONLY copy capture for the UI copy rewrite.
 *
 * Spawns the dev Electron app with a remote-debugging port against a fresh
 * temporary TS_DATA_DIR, walks every screen/state, and dumps the visible
 * text of #view (plus any open modal) to a JSON file with screenshots.
 * Touches no repo file; all data lives in a temp dir that is kept for
 * inspection. Modeled on app/tests/e2e/packaged_app_clicks.cjs.
 *
 * Usage: node scripts/ui_copy_audit.cjs [outJson]
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const appRoot = path.join(repoRoot, 'app');
const exe = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(process.env.AUDIT_PORT || 9241);
const outJson = process.argv[2] || path.join(os.tmpdir(), 'tuningsea-copy-audit.json');
const shotsDir = path.join(os.tmpdir(), 'tuningsea-copy-audit-shots');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-copy-audit-'));
fs.mkdirSync(shotsDir, { recursive: true });
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], {
  cwd: appRoot, env, stdio: ['ignore', logFd, logFd],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};

async function main() {
  let page = null;
  for (let i = 0; i < 240 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
    } catch { /* soon */ }
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('no CDP page target (app did not start)');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let id = 0;
  const pend = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id; pend.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalJs = async (e, aw = false) => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: aw })).result?.result?.value;
  const waitFor = async (e, label, n = 60) => {
    for (let i = 0; i < n; i++) {
      if (await evalJs(e)) return true;
      await sleep(1000);
    }
    console.log('TIMEOUT', label);
    return false;
  };
  const click = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)})?.click()`);
  const shot = async (name) => {
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotsDir, `${name}.png`), Buffer.from(s.result.data, 'base64'));
  };
  const capture = async (name, extraDelay = 2500) => {
    await sleep(extraDelay);
    const view = await evalJs("document.querySelector('#view')?.innerText || ''");
    const modalOpen = await evalJs("document.querySelector('#modal')?.open ? document.querySelector('#modal').innerText : ''");
    results[name] = { view, modal: modalOpen };
    await shot(name);
    console.log('CAPTURED', name);
  };

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  const booted = await waitFor(
    "typeof window.TS?.shell?.navigate === 'function' && !!document.querySelector('h1')",
    'boot', 180,
  );
  if (!booted) throw new Error('app did not boot');
  await sleep(3000); // let the backend + first paints settle

  // --- first-run storage wizard (fresh temp data dir) ---
  const wizard = await waitFor('!!document.querySelector("[data-action=\'first-run-use\']")', 'first-run wizard', 30);
  if (wizard) {
    await capture('00-first-run-wizard', 500);
    await click('[data-action="first-run-use"]');
    await sleep(1500);
  }

  // --- Projects (empty state) ---
  await evalJs("window.TS.shell.navigate('projects')");
  await capture('01-projects-empty', 5000);

  // --- New project dialog ---
  await click('[data-action="project-new"]');
  await capture('02-projects-new-dialog', 800);
  await click('[data-action="project-dialog-cancel"]');
  await sleep(500);

  // --- Guided steps (empty) ---
  await evalJs("window.TS.shell.navigate('guided')");
  await capture('10-guided-computer', 4000);
  await evalJs("window.TS.guided.goTo('data')");
  await capture('11-guided-data-empty', 1500);
  await evalJs("window.TS.guided.goTo('goal')");
  await capture('12-guided-goal', 4000);
  await evalJs("window.TS.guided.goTo('train')");
  await capture('13-guided-train-empty', 4000);
  await evalJs("window.TS.guided.goTo('try')");
  await capture('14-guided-try-empty', 3000);
  await evalJs("window.TS.guided.goTo('save')");
  await capture('15-guided-save-empty', 3000);

  // --- Data screen: empty, then a real import (temp CSV), then a bad file ---
  const goodCsv = path.join(dataDir, 'audit-examples.csv');
  fs.writeFileSync(goodCsv, [
    'question,answer',
    'What color is the sky?,"The sky is blue."',
    'How many legs does a spider have?,"A spider has eight legs."',
    'What is 2 plus 2?,"2 plus 2 is 4."',
    'Name a fruit that is red.,"An apple is red."',
    'What sound does a cat make?,"A cat meows."',
    '',
  ].join('\r\n'), 'utf8');
  const badFile = path.join(dataDir, 'audit-broken.txt');
  fs.writeFileSync(badFile, 'this is not a dataset at all\r\njust some text\r\n', 'utf8');

  await evalJs("window.TS.shell.navigate('data')");
  await capture('20-data-empty', 3000);
  await evalJs(`window.TS.data.runImport(${JSON.stringify(goodCsv)})`, true);
  await capture('21-data-imported', 3000);
  await evalJs(`window.TS.data.runImport(${JSON.stringify(badFile)})`, true);
  await capture('22-data-import-error', 2500);

  // re-import the good file so later screens see a dataset
  await evalJs(`window.TS.data.runImport(${JSON.stringify(goodCsv)})`, true);
  await sleep(2000);

  // --- Models (catalog, populated) ---
  await evalJs("window.TS.shell.navigate('models')");
  await capture('30-models', 6000);

  // --- Runs (form + computer card; no run yet) ---
  await evalJs("window.TS.shell.navigate('runs')");
  await capture('40-runs-form', 6000);

  // --- Evaluation (no trained model) ---
  await evalJs("window.TS.shell.navigate('evaluation')");
  await capture('50-evaluation-empty', 4000);

  // --- Library (empty) ---
  await evalJs("window.TS.shell.navigate('library')");
  await capture('60-library-empty', 4000);

  // --- Settings: simple, then advanced ---
  await evalJs("window.TS.shell.navigate('settings')");
  await capture('70-settings-simple', 4000);
  await click('[data-action="mode-advanced"]');
  await capture('71-settings-advanced', 5000);
  // storage panel + move dialog + delete dialog in advanced
  await evalJs("window.TS.settings.confirmMove()");
  await capture('72-settings-move-dialog', 800);
  await click('[data-action="storage-move-cancel"]');
  await sleep(400);
  await click('[data-action="mode-simple"]');
  await sleep(1500);

  // --- Projects after import (populated list + next step) ---
  await evalJs("window.TS.shell.navigate('projects')");
  await capture('80-projects-populated', 6000);
  // open the project detail
  await evalJs("document.querySelector('[data-action^=\"project-open:\"]')?.click()");
  await capture('81-project-detail', 3000);
  // delete dialog copy
  await evalJs("document.querySelector('[data-action^=\"project-delete:\"]')?.click()");
  await capture('82-project-delete-dialog', 2500);
  await click('[data-action="project-dialog-cancel"]');
  await sleep(500);

  // --- Guided re-entry with data present (data -> goal -> train steps) ---
  await evalJs("window.TS.shell.navigate('guided'); window.TS.guided.state.step='data'");
  await capture('90-guided-data-populated', 3000);
  await evalJs("window.TS.guided.goTo('goal')");
  await capture('91-guided-goal-populated', 4000);
  await evalJs("window.TS.guided.goTo('train')");
  await capture('92-guided-train-populated', 5000);

  fs.writeFileSync(outJson, JSON.stringify(results, null, 2), 'utf8');
  console.log('WROTE', outJson);
  console.log('SHOTS', shotsDir);
  console.log('DATADIR', dataDir);
}

main()
  .catch((err) => { console.error('AUDIT FAIL', err); process.exitCode = 1; })
  .finally(() => {
    try { proc.kill(); } catch { /* already gone */ }
    try { fs.closeSync(logFd); } catch { /* ignore */ }
  });
