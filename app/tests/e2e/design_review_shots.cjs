'use strict';
/**
 * Design-review capture (dev Electron + .venv backend, synthetic data only):
 *
 *   node tests/e2e/design_review_shots.cjs [--shots <dir>] [--port 9242]
 *
 * Captures the eight app screens at 1366x768 in BOTH themes, plus Projects
 * and Guided at 1920x1080 in both themes, so a visual pass has a fixed
 * before/after set at the same seeds. Ids/data-actions/copy are untouched by
 * this script; it only seeds synthetic fixtures and drives navigation.
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const appRoot = path.resolve(__dirname, '..', '..');
const repoRoot = path.resolve(appRoot, '..');
const argv = process.argv.slice(2);
function argValue(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const port = Number(argValue('--port', '9242'));
const shotsDir = argValue('--shots', path.join(repoRoot, 'design-review', 'before'));

const exe = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const seedPython = fs.existsSync(path.join(appRoot, '.venv', 'Scripts', 'python.exe'))
  ? path.join(appRoot, '.venv', 'Scripts', 'python.exe')
  : 'python';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-design-shots-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], {
  cwd: appRoot, env, stdio: ['ignore', logFd, logFd],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const ROUTES = ['guided', 'projects', 'data', 'models', 'runs', 'evaluation', 'library', 'settings'];
const TITLES = {
  guided: 'Guided', projects: 'Projects', data: 'Data', models: 'Models',
  runs: 'Runs', evaluation: 'Evaluation', library: 'Library', settings: 'Settings',
};

function writeSyntheticDataset() {
  const datasetPath = path.join(dataDir, 'design-review-examples.jsonl');
  const rows = [];
  for (let i = 0; i < 48; i += 1) {
    rows.push(JSON.stringify({
      instruction: `Explain tide pools to a beginner, example ${i + 1}.`,
      input: '',
      output: 'Tide pools are small seawater pools left behind when the tide goes out.',
    }));
  }
  fs.writeFileSync(datasetPath, `${rows.join('\n')}\n`);
  return datasetPath;
}

function seedProjects(stem) {
  // Two projects, each with a completed run + a validation score.
  const preset = JSON.stringify({
    quantization_bit: 4, cutoff_len: 256, epochs: 1, learning_rate: 5e-5,
    per_device_train_batch_size: 1, gradient_accumulation_steps: 4, save_steps: 10,
    gradient_checkpointing: true, precision: 'fp16',
  });
  const insert = [
    'import json,sqlite3,sys',
    'conn = sqlite3.connect(sys.argv[1])',
    'preset = sys.argv[2]',
    'projects = [("Tidepool Experiments", sys.argv[4]), ("Harbour Signals", sys.argv[4])]',
    'for name, stem in projects:',
    "    old = conn.execute('SELECT id FROM projects WHERE name = ?', (name,)).fetchone()",
    "    if old: conn.execute('DELETE FROM projects WHERE id = ?', (old[0],))",
    "    cur = conn.execute(\"INSERT INTO projects(name,goal,dataset_stem,created_at,updated_at,archived) VALUES (?,'',?,'2026-01-01T00:00:00+00:00','2026-01-01T00:00:00+00:00',0)\", (name, stem))",
    '    project_id = cur.lastrowid',
    "    cur = conn.execute(\"INSERT INTO runs(status,repo_id,dataset_stem,tier,quantization,preset_json,output_dir,log_path,started_at,finished_at,exit_code,project_id) VALUES ('completed','Qwen/Qwen2.5-0.5B-Instruct',?,'low','4bit',?,'','', '2026-01-01T00:00:00+00:00','2026-01-01T00:05:00+00:00',0,?)\", (stem, preset, project_id))",
    '    run_id = cur.lastrowid',
    "    metrics = {'n': 4, 'pass_rate': 0.75, 'avg_f1': 0.5, 'rows': []}",
    "    conn.execute(\"INSERT INTO evaluation_scores(run_id,split,metrics_json,created_at,status) VALUES (?, 'validation', ?, '2026-01-01T01:00:00+00:00', 'succeeded')\", (run_id, json.dumps(metrics)))",
    '    root = sys.argv[3] + "/runs/" + str(run_id)',
    '    out_dir = root + "/output"',
    '    import os',
    '    os.makedirs(out_dir + "/checkpoint-10", exist_ok=True)',
    "    open(out_dir + '/checkpoint-10/trainer_state.json', 'w').write('{}')",
    "    open(out_dir + '/adapter_config.json', 'w').write('{}')",
    "    open(out_dir + '/adapter_model.safetensors', 'w').write('fake-weights')",
    "    open(out_dir + '/trainer_log.jsonl', 'w').write('{\"loss\":2.0,\"step\":1,\"total_steps\":3}\\n{\"loss\":1.0,\"step\":2,\"total_steps\":3}\\n{\"loss\":0.5,\"step\":3,\"total_steps\":3}\\n')",
    "    open(root + '/train.log', 'w').write('training started\\ntraining finished\\n')",
    "    conn.execute('UPDATE runs SET output_dir=?, log_path=? WHERE id=?', (out_dir, root + '/train.log', run_id))",
    'conn.commit()',
  ].join('\n');
  execFileSync(seedPython, ['-c', insert, path.join(dataDir, 'ts_backend.db'), preset, dataDir, stem], { encoding: 'utf8' });
}

async function main() {
  console.log(`dataDir=${dataDir}`);
  console.log(`shotsDir=${shotsDir}`);
  let page = null;
  for (let i = 0; i < 150 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
    } catch { /* soon */ }
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('no CDP page target (see electron-out.log in data dir)');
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
    fs.mkdirSync(shotsDir, { recursive: true });
    const s = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotsDir, name), Buffer.from(s.result.data, 'base64'));
    console.log('SAVED', name);
  };
  // Route + expected h1 + view: navigation flips the active nav item
  // synchronously while the async screen render is still pending, so the
  // wait must require the route's OWN heading and then two identical
  // snapshots (in-flight fills repaint the view after the first paint).
  const EXPECTED_H1 = {
    guided: 'Your computer', projects: 'Projects', data: 'Data', models: 'Models',
    runs: 'Runs', evaluation: 'Evaluation', library: 'Library', settings: 'Settings',
  };
  const pageSnapshot = () => evalJs(`(function () {
    const nav = document.querySelector('.nav-item.active')?.getAttribute('data-route') || '';
    const page = document.querySelector('.page');
    if (!page) return 'none|none';
    return nav + '|' + (page.querySelector('h1')?.textContent || '') + '|' + page.outerHTML.length + '|' + page.outerHTML.slice(-160);
  })()`);

  await send('Page.enable');

  // Boot + first-run wizard.
  check('app boots to Projects', await waitFor(
    "typeof window.TS?.shell?.navigate === 'function' && document.querySelector('h1')?.textContent.includes('Projects')",
    'projects boot', 90,
  ));
  const wizardSeen = await waitFor("!!document.querySelector('[data-action=\"first-run-use\"]')", 'first-run wizard', 20);
  if (wizardSeen) {
    await click('[data-action="first-run-use"]');
    await waitFor("!document.querySelector('#modal')?.open", 'wizard dismissed', 20);
  }

  // Synthetic fixtures: import a dataset, then seed projects + runs on its stem.
  const datasetPath = writeSyntheticDataset();
  const imported = await evalJs(`window.tuningSea.importDataset(${JSON.stringify(datasetPath)}).then(r => !!(r && r.data))`, true);
  check('synthetic dataset imported', Boolean(imported));
  const stem = await evalJs('window.tuningSea.datasets().then(r => ((r.data && r.data.datasets && r.data.datasets[0] && r.data.datasets[0].stem) || (r.data && r.data[0] && r.data[0].stem) || ""))', true);
  console.log(`dataset stem=${stem}`);
  seedProjects(String(stem || 'design-review-examples'));
  const projects = await evalJs('window.tuningSea.projects(false).then(r => JSON.stringify(r.data))', true);
  console.log(`projects payload=${projects}`);

  const capture = async (route, theme, size) => {
    const [w, h] = size.split('x').map(Number);
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await evalJs(`window.TS.h.applyTheme('${theme}')`);
    await evalJs(`window.TS.shell.navigate('${route}')`);
    let last = null;
    let stable = 0;
    let ready = false;
    for (let i = 0; i < 75 && !ready; i++) {
      const snap = String(await pageSnapshot());
      const [snapNav, snapH1] = snap.split('|');
      if (snapNav === route && snapH1 === EXPECTED_H1[route] && snap === last) {
        stable += 1;
        if (stable >= 2) ready = true;
      } else {
        stable = 0;
      }
      last = snap;
      if (!ready) await sleep(400);
    }
    check(`settled ${route} ${theme} ${size}`, ready, ready ? '' : `expected h1 ${JSON.stringify(EXPECTED_H1[route])}`);
    const h1 = await evalJs("document.querySelector('.page h1')?.textContent || '(no h1)'");
    console.log(`h1 ${route} = ${JSON.stringify(h1)}`);
    await shot(`${route}-${size}-${theme}.png`);
  };

  for (const route of ROUTES) {
    for (const theme of ['dark', 'light']) {
      await capture(route, theme, '1366x768');
    }
  }
  for (const route of ['projects', 'guided']) {
    for (const theme of ['dark', 'light']) {
      await capture(route, theme, '1920x1080');
    }
  }

  ws.close();
  console.log(failures ? `RESULT ${failures} FAILURES` : 'RESULT ALL PASS');
}

main()
  .catch((e) => { console.log('FAILED:', e.message); failures += 1; })
  .finally(() => {
    try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
    console.log(`data dir: ${dataDir} (kept for inspection)`);
    process.exit(failures ? 1 : 0);
  });
