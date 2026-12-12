'use strict';
/**
 * Packaged/dev app click-tests over CDP (real Electron window, real backend).
 *
 * Moved into the repo from the ad-hoc packaged_* harness scripts so they run
 * from a clean checkout:
 *
 *   npm run e2e:packaged     # installer build in app/out (npm run make first)
 *   npm run e2e:dev          # unpackaged Electron + .venv backend
 *   node tests/e2e/packaged_app_clicks.cjs --target packaged --shots <dir>
 *
 * Scenarios: drag-and-drop dataset import, Guided/Advanced mode switch
 * (persisted), Guided first steps (computer -> data -> goal; stops honestly
 * at the runtime-download consent on a fresh packaged install), and
 * Projects history (seeded run -> filter -> detail -> diagnostics bundle).
 * Everything runs against a fresh temporary TS_DATA_DIR; synthetic data only.
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appRoot = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(2);
function argValue(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const target = argValue('--target', 'packaged');
if (!['dev', 'packaged'].includes(target)) {
  console.error(`unknown --target ${target} (expected dev or packaged)`);
  process.exit(2);
}
const port = Number(argValue('--port', '9237'));
const shotsDir = argValue('--shots', null);
const keepData = argv.includes('--keep-data');

const exe = target === 'packaged'
  ? path.resolve(argValue('--exe', path.join(appRoot, 'out', 'TuningSea Studio-win32-x64', 'TuningSea Studio.exe')))
  : path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const seedPython = target === 'packaged'
  ? path.join(path.dirname(exe), 'resources', 'runtime', 'python', 'python.exe')
  : (fs.existsSync(path.join(appRoot, '.venv', 'Scripts', 'python.exe'))
    ? path.join(appRoot, '.venv', 'Scripts', 'python.exe')
    : 'python');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `tuningsea-e2e-${target}-`));
const env = { ...process.env };
if (target === 'packaged') {
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('PYTHON')) delete env[k];
  delete env.TS_PYTHON;
  env.PATH = 'C:\\Windows\\System32;C:\\Windows';
}
env.TS_DATA_DIR = dataDir;
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const spawnArgs = target === 'packaged'
  ? [`--remote-debugging-port=${port}`]
  : [`--remote-debugging-port=${port}`, appRoot];
const proc = spawn(exe, spawnArgs, { cwd: target === 'packaged' ? path.dirname(exe) : appRoot, env, stdio: ['ignore', logFd, logFd] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const LOW_PRESET = {
  quantization_bit: 4, cutoff_len: 256, epochs: 1, learning_rate: 5e-5,
  per_device_train_batch_size: 1, gradient_accumulation_steps: 4, save_steps: 10,
  gradient_checkpointing: true, precision: 'fp16',
};

function seedRun() {
  const insert = [
    'import json,sqlite3,sys',
    'conn = sqlite3.connect(sys.argv[1])',
    "cur = conn.execute(\"INSERT INTO runs(status,repo_id,dataset_stem,tier,quantization,preset_json,output_dir,log_path,started_at,finished_at,exit_code) VALUES ('completed','Qwen/Qwen2.5-0.5B-Instruct',?,'low','4bit',?,'','', '2026-01-01T00:00:00+00:00','2026-01-01T00:05:00+00:00',0)\", (sys.argv[3], sys.argv[2]))",
    'run_id = cur.lastrowid',
    "metrics = {'n': 4, 'pass_rate': 0.75, 'avg_f1': 0.5, 'rows': []}",
    "conn.execute(\"INSERT INTO evaluation_scores(run_id,split,metrics_json,created_at,status) VALUES (?, 'validation', ?, '2026-01-01T01:00:00+00:00', 'succeeded')\", (run_id, json.dumps(metrics)))",
    'conn.commit()',
    'print(run_id)',
  ].join('\n');
  const out = execFileSync(seedPython, ['-c', insert, path.join(dataDir, 'ts_backend.db'), JSON.stringify(LOW_PRESET), 'e2e-drill'], { encoding: 'utf8' }).trim();
  const runId = Number(out.split('\n').pop());
  const root = path.join(dataDir, 'runs', String(runId));
  const outputDir = path.join(root, 'output');
  fs.mkdirSync(path.join(outputDir, 'checkpoint-10'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'checkpoint-10', 'trainer_state.json'), '{}');
  fs.writeFileSync(path.join(outputDir, 'adapter_config.json'), '{}');
  fs.writeFileSync(path.join(outputDir, 'adapter_model.safetensors'), 'fake-weights');
  fs.writeFileSync(path.join(outputDir, 'trainer_log.jsonl'), '{"loss":2.0,"step":1,"total_steps":3}\n{"loss":1.0,"step":2,"total_steps":3}\n{"loss":0.5,"step":3,"total_steps":3}\n');
  const logPath = path.join(root, 'train.log');
  fs.writeFileSync(logPath, 'training started\ntoken hf_E2ESECRET1234567890abcd here\n');
  const update = [
    'import sqlite3,sys',
    'conn = sqlite3.connect(sys.argv[1])',
    "conn.execute('UPDATE runs SET output_dir=?, log_path=? WHERE id=?', (sys.argv[2], sys.argv[3], int(sys.argv[4])))",
    'conn.commit()',
  ].join('\n');
  execFileSync(seedPython, ['-c', update, path.join(dataDir, 'ts_backend.db'), outputDir, logPath, String(runId)], { encoding: 'utf8' });
  return runId;
}

async function main() {
  console.log(`target=${target} exe=${exe}`);
  console.log(`dataDir=${dataDir}`);
  let page = null;
  for (let i = 0; i < 150 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
    } catch { /* soon */ }
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('no CDP page target (app did not start; see electron-out.log in data dir)');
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
    console.log('timeout', label);
    return false;
  };
  const click = (selector) => evalJs(`document.querySelector(${JSON.stringify(selector)})?.click()`);
  const shot = async (name) => {
    if (!shotsDir) return;
    fs.mkdirSync(shotsDir, { recursive: true });
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotsDir, name), Buffer.from(s.result.data, 'base64'));
    console.log('SAVED', name);
  };
  const bodyIncludes = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`;

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  check('app boots to Projects', await waitFor(
    "typeof window.TS?.shell?.navigate === 'function' && document.querySelector('h1')?.textContent.includes('Projects')",
    'projects boot',
    90,
  ));
  const loaderDots = await evalJs(
    "window.TS.h.dotMatrix('think', 'Loading').match(/<i /g)?.length || 0",
  );
  check('dot-matrix loader renders 25 dots', loaderDots === 25, String(loaderDots));

  // --- First-run storage wizard (fresh TS_DATA_DIR): keep the default ------
  const wizardSeen = await waitFor("!!document.querySelector('[data-action=\"first-run-use\"]')", 'first-run wizard', 20);
  check('first-run wizard asks where files live', wizardSeen);
  if (wizardSeen) {
    check('wizard names the default folder', await waitFor(bodyIncludes('Where should TuningSea keep its files?') && bodyIncludes('C:'), 'wizard copy', 10).catch(() => false));
    await click('[data-action="first-run-use"]');
    check('wizard dismissal marks location chosen', await waitFor(
      "!document.querySelector('#modal')?.open && window.tuningSea.getSettings().then(r => r.data && r.data.storage_location_chosen === true)",
      'location chosen',
      20,
    ));
  }

  // --- Scenario: drag-and-drop dataset import -------------------------------
  await evalJs("window.TS.shell.navigate('data')");
  check('data screen renders dropzone', await waitFor("!!document.querySelector('#dropzone')", 'dropzone'));
  const csvPath = path.join(dataDir, 'drag-source.csv');
  fs.writeFileSync(csvPath, 'question,answer\nQ1?,A1\nQ2?,A2\nQ3?,A3\nQ4?,A4\n');
  await evalJs("document.querySelector('#dropzone')?.scrollIntoView({ block: 'center' })");
  await waitFor(
    "(() => { const r = document.querySelector('#dropzone')?.getBoundingClientRect(); return !!r && r.width > 0 && r.bottom > 0 && r.top < innerHeight; })()",
    'dropzone in viewport',
    15,
  );
  const rect = await evalJs(`(() => { const r = document.querySelector('#dropzone').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const dragData = { items: [{ mimeType: 'text/plain', data: 'drag' }], files: [csvPath], dragOperationsMask: 1 };
  await send('Input.dispatchDragEvent', { type: 'dragEnter', x: rect.x, y: rect.y, data: dragData });
  await send('Input.dispatchDragEvent', { type: 'dragOver', x: rect.x, y: rect.y, data: dragData });
  await send('Input.dispatchDragEvent', { type: 'drop', x: rect.x, y: rect.y, data: dragData });
  check(
    'drag-and-drop imports the file (4 usable)',
    await waitFor("window.TS.data.state.result && window.TS.data.state.result.usable === 4", 'drag import', 30),
  );

  // --- Scenario: mode switch persists ---------------------------------------
  await evalJs("window.TS.shell.navigate('settings')");
  check('settings renders', await waitFor("!!document.querySelector('[data-action=\"settings-save\"]')", 'settings'));
  await click('[data-action="mode-advanced"]');
  const advancedOk = await waitFor(
    "window.TS.guided.state.mode === 'advanced' && window.tuningSea.getSettings().then(r => r.data && r.data.mode === 'advanced')",
    'advanced persisted',
  );
  check('mode switch to Advanced persists in backend', advancedOk);
  await click('[data-action="mode-simple"]');
  const simpleOk = await waitFor(
    "window.TS.guided.state.mode === 'simple' && window.tuningSea.getSettings().then(r => r.data && r.data.mode === 'simple')",
    'simple persisted',
  );
  check('mode switch back to Guided (Simple) persists', simpleOk);

  // --- Scenario: guided flow -------------------------------------------------
  await evalJs("window.TS.shell.navigate('guided')");
  await waitFor(
    "!!document.querySelector('[data-action=\"simple-start\"]') || !!document.querySelector('#runtime-panel') || document.body.innerText.includes('Getting your computer ready')",
    'guided computer verdict ready',
    60,
  );
  const freshRuntime = await evalJs("!!document.querySelector('#runtime-panel') && !document.querySelector('[data-action=\"simple-start\"]')");
  if (freshRuntime) {
    check('guided computer step offers first-run download', await waitFor(bodyIncludes('Getting your computer ready'), 'getting ready'));
    await click('[data-action="runtime-install"]');
    check(
      'runtime consent shows download size',
      await waitFor(bodyIncludes('This downloads about'), 'runtime consent'),
    );
    await click('[data-action="runtime-cancel"]');
    check('runtime consent can be cancelled', await waitFor("!document.body.innerText.includes('This downloads about')", 'consent cancelled', 15));
  } else {
    check('guided computer verdict shown', await waitFor("!!document.querySelector('[data-action=\"simple-start\"]')", 'guided start'));
    await click('[data-action="simple-start"]');
    check('guided data step', await waitFor("!!document.querySelector('#dropzone')", 'guided data'));
    await click('[data-action="data-example"]');
    check('guided example data imports', await waitFor("window.TS.data.state.result && window.TS.data.state.result.usable > 0", 'example import'));
    await click('[data-action="simple-data-continue"]');
    check('guided goal step', await waitFor(bodyIncludes('What should your model do?'), 'goal step'));
    await evalJs("document.querySelector('[data-goal=\"2\"]')?.click()");
    check(
      'goal card shows its preset (settings hidden)',
      await waitFor(bodyIncludes('rounds of learning'), 'goal preset line'),
    );
    await click('[data-action="goal-continue"]');
    check(
      'guided goal continue reaches consent or train step',
      await waitFor("document.body.innerText.includes('This downloads about') || document.body.innerText.includes('Train your model')", 'goal continue', 90),
    );
  }
  await shot(`e2e-guided-${target}.png`);

  // --- Scenario: history (seeded run -> filter -> detail -> diagnostics) ----
  const runId = seedRun();
  await evalJs("window.TS.shell.navigate('projects')");
  await waitFor(bodyIncludes('Your projects'), 'projects paint', 30);
  await evalJs('window.TS.history.refresh()', true);
  check('seeded project appears in history', await waitFor(bodyIncludes('e2e-drill'), 'seeded project'));
  await evalJs("window.TS.history.openProject('e2e-drill')", true);
  check('project filter lists seeded run', await waitFor(bodyIncludes('Runs for e2e-drill'), 'project filter'));
  await evalJs(`window.TS.history.openDetail(${runId})`, true);
  check(
    'run detail shows preset + progress',
    await waitFor(bodyIncludes('Latest loss') && bodyIncludes('Step 3 of 3'), 'detail'),
  );
  const bodyText = await evalJs('document.body.innerText');
  check('detail log redacts synthetic secret', typeof bodyText === 'string' && !bodyText.includes('hf_E2ESECRET1234567890abcd'));
  await shot(`e2e-history-detail-${target}.png`);
  await evalJs("window.TS.shell.navigate('settings')");
  check('diagnostics panel lives in Settings', await waitFor(bodyIncludes('Save diagnostics'), 'diagnostics in settings', 30));
  await evalJs('window.TS.history.saveDiagnostics()', true);
  check('diagnostics bundle saved from UI', await waitFor(bodyIncludes('Diagnostics saved to'), 'diagnostics', 30));
  const diagDir = path.join(dataDir, 'diagnostics');
  const zips = fs.existsSync(diagDir) ? fs.readdirSync(diagDir).filter((f) => f.endsWith('.zip')) : [];
  check('diagnostics zip exists under data dir', zips.length === 1 && fs.statSync(path.join(diagDir, zips[0])).size > 0, zips.join(','));

  // --- Storage screen: categories, keep-checkpoints, guarded delete --------
  check('storage panel shows categories', await waitFor(
    bodyIncludes('Storage on this computer') && bodyIncludes('Training runtime') && bodyIncludes('Downloaded models'),
    'storage panel',
    30,
  ));
  check('storage panel shows caches and logs', await waitFor(
    bodyIncludes('Caches and temporary files') && bodyIncludes('Logs'),
    'storage categories',
    15,
  ));
  await click('[data-action="settings-keep-all"]');
  check('keep-all checkpoints setting persists', await waitFor(
    "window.tuningSea.getSettings().then(r => r.data && r.data.keep_all_checkpoints === true)",
    'keep all',
    15,
  ));
  await click('[data-action="settings-keep-last"]');
  await waitFor(
    "window.tuningSea.getSettings().then(r => r.data && r.data.keep_all_checkpoints === false)",
    'keep last restored',
    15,
  );
  await shot(`e2e-storage-settings-${target}.png`);

  // --- Scenario: single-scroll layout at three window sizes ----------------
  // At most one scrollable element per screen (the content pane). Form
  // controls are excluded (their internal scrolling is not a page scroll area).
  const scrollMarkers = {
    projects: "document.body.innerText.includes('Tuning Sea')",
    guided: "document.body.innerText.includes('Guided setup')",
    data: "document.body.innerText.includes('Drop a file here')",
    models: "document.body.innerText.includes('approved models') || document.body.innerText.includes('Compatible with your computer')",
    runs: "document.body.innerText.includes('New run')",
    evaluation: "document.body.innerText.includes('No trained model yet') || document.body.innerText.includes('Ask both models')",
    library: "document.body.innerText.includes('No saved models yet') || document.body.innerText.includes('Saved versions')",
    settings: "document.body.innerText.includes('Save storage location')",
  };
  const countScrollableJs = `(() => {
    let n = 0;
    for (const el of document.querySelectorAll('*')) {
      if (['TEXTAREA', 'INPUT', 'SELECT'].includes(el.tagName)) continue;
      const cs = getComputedStyle(el);
      const y = ['auto', 'scroll', 'overlay'].includes(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
      const x = ['auto', 'scroll', 'overlay'].includes(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
      if (y || x) n += 1;
    }
    return n;
  })()`;
  for (const [w, hgt] of [[1366, 768], [1440, 900], [1920, 1080]]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 1, mobile: false });
    await waitFor(`window.innerWidth === ${w} && window.innerHeight === ${hgt}`, `viewport ${w}x${hgt}`, 15);
    for (const route of Object.keys(scrollMarkers)) {
      await evalJs(`window.TS.shell.navigate('${route}')`);
      await waitFor(scrollMarkers[route], `${route} at ${w}x${hgt}`, 30);
      const count = await evalJs(countScrollableJs);
      check(`at most one scrollable element: ${route} @${w}x${hgt}`, count <= 1, `count=${count}`);
    }
    if (w === 1366) {
      await evalJs("window.TS.shell.navigate('projects')");
      await waitFor(scrollMarkers.projects, 'projects visibility', 30);
      await evalJs("document.querySelector('main#view')?.scrollTo(0, 0)");
      await waitFor("document.querySelector('main#view')?.scrollTop === 0", 'projects scrolled to top', 15);
      const visible = await evalJs(`(() => {
        const cards = [...document.querySelectorAll('.card')];
        const next = cards.find((c) => c.textContent.includes('Next step'));
        const computer = cards.find((c) => c.textContent.includes('Your computer'));
        const fits = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; };
        return { next: fits(next), computer: fits(computer) };
      })()`);
      check('next-step and computer cards visible without scrolling @1366x768', !!(visible && visible.next && visible.computer), JSON.stringify(visible));
    }
  }

  ws.close();
  console.log(failures ? `RESULT ${failures} FAILURES` : 'RESULT ALL PASS');
}

main()
  .catch((e) => { console.log('FAILED:', e.message); failures += 1; })
  .finally(() => {
    try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
    if (keepData) {
      console.log(`kept data dir: ${dataDir}`);
    } else {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
    process.exit(failures ? 1 : 0);
  });
