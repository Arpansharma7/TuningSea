'use strict';
/**
 * Packaged/dev app click-tests over CDP (real Electron window, real backend).
 *
 * Moved into the repo from the ad-hoc packaged_* harness scripts so they run
 * from a clean checkout:
 *
 *   npm run e2e:packaged     # installer build in app/out (npm run make first)
 *   npm run e2e:packaged:slow  # SLOW, opt-in: + real 2-step GC training (below)
 *   npm run e2e:dev          # unpackaged Electron + .venv backend
 *
 * SLOW --real-training step: runs a real 2-step LlamaFactory training with
 * gradient_checkpointing:true on the cached llamafactory/tiny-random-Llama-3
 * snapshot, through the PACKAGED python + bundled LlamaFactory + the
 * installed runtime site-packages (the stack packaged training actually
 * uses). This is the step whose absence let the transformers>=5.16
 * every_n_layers crash ship. Needs the installed runtime (env
 * TS_E2E_RUNTIME_SITE_PACKAGES, else %LOCALAPPDATA%\TuningSea\runtime\
 * site-packages, else app/.venv) and a tiny-model snapshot (env
 * TS_E2E_TINY_MODEL, else the local HF cache). Nightly CI runs it.
 *   node tests/e2e/packaged_app_clicks.cjs --target packaged --shots <dir>
 *
 * Scenarios: drag-and-drop dataset import, Guided/Advanced mode switch
 * (persisted), Guided first steps (computer -> data -> goal; stops honestly
 * at the runtime-download consent on a fresh packaged install), and
 * Projects history (seeded run -> filter -> detail -> diagnostics bundle).
 * Everything runs against a fresh temporary TS_DATA_DIR; synthetic data only.
 */
const { spawn, execFileSync, spawnSync } = require('node:child_process');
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
const realTraining = argv.includes('--real-training'); // SLOW opt-in, see header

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

function seedRun(projectName = 'e2e-drill') {
  const tmp = os.tmpdir();
  const resolved = path.resolve(dataDir);
  const inTmp = resolved.toLowerCase().startsWith(path.resolve(tmp).toLowerCase() + path.sep)
    || resolved.toLowerCase() === path.resolve(tmp).toLowerCase();
  const markedE2e = path.basename(resolved).toLowerCase().includes('e2e');
  if (!inTmp && !markedE2e) {
    throw new Error(`seedRun refused: data dir is not under OS temp or marked e2e: ${resolved}`);
  }
  const insert = [
    'import json,sqlite3,sys',
    'conn = sqlite3.connect(sys.argv[1])',
    'name = sys.argv[4]',
    "old = conn.execute('SELECT id FROM projects WHERE name = ?', (name,)).fetchone()",
    'if old:',
    "    conn.execute('DELETE FROM evaluation_scores WHERE run_id IN (SELECT id FROM runs WHERE project_id = ?)', (old[0],))",
    "    conn.execute('DELETE FROM runs WHERE project_id = ?', (old[0],))",
    "    conn.execute('DELETE FROM projects WHERE id = ?', (old[0],))",
    "cur = conn.execute(\"INSERT INTO projects(name,goal,dataset_stem,created_at,updated_at,archived) VALUES (?,'',?,'2026-01-01T00:00:00+00:00','2026-01-01T00:00:00+00:00',0)\", (name, sys.argv[3]))",
    'project_id = cur.lastrowid',
    "cur = conn.execute(\"INSERT INTO runs(status,repo_id,dataset_stem,tier,quantization,preset_json,output_dir,log_path,started_at,finished_at,exit_code,project_id) VALUES ('completed','Qwen/Qwen2.5-0.5B-Instruct',?,'low','4bit',?,'','', '2026-01-01T00:00:00+00:00','2026-01-01T00:05:00+00:00',0,?)\", (sys.argv[3], sys.argv[2], project_id))",
    'run_id = cur.lastrowid',
    "metrics = {'n': 4, 'pass_rate': 0.75, 'avg_f1': 0.5, 'rows': []}",
    "conn.execute(\"INSERT INTO evaluation_scores(run_id,split,metrics_json,created_at,status) VALUES (?, 'validation', ?, '2026-01-01T01:00:00+00:00', 'succeeded')\", (run_id, json.dumps(metrics)))",
    'conn.commit()',
    'print(run_id)',
  ].join('\n');
  const out = execFileSync(seedPython, ['-c', insert, path.join(dataDir, 'ts_backend.db'), JSON.stringify(LOW_PRESET), projectName, projectName], { encoding: 'utf8' }).trim();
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

function firstDirWithConfig(parent) {
  if (!parent || !fs.existsSync(parent)) return null;
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    const candidate = path.join(parent, entry.name);
    if (entry.isDirectory() && fs.existsSync(path.join(candidate, 'config.json'))) return candidate;
  }
  return null;
}

function resolveTinySnapshot() {
  const fromEnv = process.env.TS_E2E_TINY_MODEL;
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'config.json'))) return fromEnv;
  const hub = 'models--llamafactory--tiny-random-Llama-3';
  const roots = [
    path.join(os.homedir(), '.cache', 'huggingface', 'hub', hub, 'snapshots'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'TuningSea', 'cache', 'huggingface', 'hub', hub, 'snapshots'),
  ];
  for (const root of roots) {
    const found = firstDirWithConfig(root);
    if (found) return found;
  }
  return null;
}

function resolveRuntimeSitePackages() {
  const candidates = [
    process.env.TS_E2E_RUNTIME_SITE_PACKAGES,
    target === 'packaged' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'TuningSea', 'runtime', 'site-packages')
      : null,
    path.join(appRoot, '.venv', 'Lib', 'site-packages'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'TuningSea', 'runtime', 'site-packages'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'transformers')) && fs.existsSync(path.join(candidate, 'torch'))) return candidate;
  }
  return null;
}

function transformersVersionOf(sitePackages) {
  if (!sitePackages) return null;
  const entry = fs.readdirSync(sitePackages).find((n) => /^transformers-.+\.dist-info$/.test(n));
  return entry ? entry.slice('transformers-'.length, -'.dist-info'.length) : null;
}

// SLOW: real 2-step training with gradient checkpointing on, through the
// packaged interpreter + bundled LlamaFactory + installed runtime. Runs as a
// subprocess in the same packaged_app_clicks harness (opt-in --real-training)
// so the packaged build, not just .venv, proves the GC path end to end.
function runRealTrainingStep() {
  console.log('--- SLOW real-training step (--real-training) ---');
  const bundledRuntime = target === 'packaged'
    ? path.join(path.dirname(exe), 'resources', 'runtime')
    : path.join(appRoot, 'runtime');
  const pythonExe = target === 'packaged'
    ? path.join(bundledRuntime, 'python', 'python.exe')
    : seedPython;
  const runtimeSite = resolveRuntimeSitePackages();
  const tinyModel = resolveTinySnapshot();
  const version = transformersVersionOf(runtimeSite);
  const [major, minor] = version ? version.split('.').map((p) => parseInt(p, 10)) : [NaN, NaN];
  check(
    'real-training: installed runtime transformers is Trainer-compatible (<5.16)',
    Boolean(version) && (major < 5 || (major === 5 && minor < 16)),
    `site=${runtimeSite} transformers=${version}`,
  );
  check('real-training: tiny cached model found', Boolean(tinyModel), String(tinyModel));
  check('real-training: packaged python found', fs.existsSync(pythonExe), pythonExe);
  if (!runtimeSite || !tinyModel || !fs.existsSync(pythonExe)) return;

  const stage = path.join(dataDir, 'real-training');
  fs.mkdirSync(path.join(stage, 'data'), { recursive: true });
  const rows = Array.from({ length: 4 }, (_, i) => [
    { instruction: `Say hello ${i}`, output: `hello number ${i}` },
    { instruction: 'Add one and one', output: 'two' },
    { instruction: 'Name a color', output: 'blue' },
    { instruction: 'Say goodbye', output: 'goodbye now' },
  ]).flat();
  fs.writeFileSync(path.join(stage, 'data', 'tiny.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(
    path.join(stage, 'data', 'dataset_info.json'),
    JSON.stringify({ tiny_gc: { file_name: 'tiny.jsonl', formatting: 'alpaca', columns: { prompt: 'instruction', response: 'output' } } }),
  );
  const payload = {
    args: {
      stage: 'sft', do_train: true,
      model_name_or_path: tinyModel,
      dataset: 'tiny_gc', dataset_dir: path.join(stage, 'data'),
      template: 'llama3', cutoff_len: 128, max_steps: 2,
      per_device_train_batch_size: 2, gradient_accumulation_steps: 1,
      learning_rate: 5e-5, num_train_epochs: 1.0, logging_steps: 1,
      save_strategy: 'steps', save_steps: 2,
      output_dir: path.join(stage, 'out'), overwrite_output_dir: true,
      report_to: [], logging_first_step: true, optim: 'adamw_torch',
      gradient_checkpointing: true, fp16: false, bf16: false,
    },
  };
  const payloadPath = path.join(stage, 'job.json');
  fs.writeFileSync(payloadPath, JSON.stringify(payload));
  const runnerPath = path.join(stage, 'runner.py');
  fs.writeFileSync(runnerPath, [
    'import json, os, sys',
    'from pathlib import Path',
    'for p in json.loads(os.environ.get("TS_RUNNER_PATHS", "[]")):',
    '    if p not in sys.path:',
    '        sys.path.insert(0, p)',
    'import torch',
    'from llamafactory.train.tuner import run_exp',
    'payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))',
    'if torch.cuda.is_available():',
    '    payload["args"]["quantization_bit"] = 4',
    '    payload["args"]["fp16"] = True',
    'run_exp(payload["args"])',
    '',
  ].join('\n'));
  const paths = [runtimeSite, bundledRuntime];
  const childEnv = { ...env };
  for (const k of Object.keys(childEnv)) if (k.toUpperCase().startsWith('PYTHON')) delete childEnv[k];
  childEnv.PYTHONUTF8 = '1';
  childEnv.TS_RUNNER_PATHS = JSON.stringify(paths);
  const started = Date.now();
  const result = spawnSync(pythonExe, ['-X', 'utf8', runnerPath, payloadPath], {
    cwd: stage, env: childEnv, encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024,
  });
  const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
  const seconds = Math.round((Date.now() - started) / 1000);
  check('real-training: 2-step GC training exit 0', result.status === 0, `exit=${result.status} ${seconds}s ${result.error ? result.error.message : ''}`.trim());
  check('real-training: loss logged', combined.includes("'loss'"), combined.split('\n').filter((l) => l.includes("'loss'")).slice(-1)[0] || '');
  check('real-training: no every_n_layers TypeError', !combined.includes('every_n_layers') || combined.includes("'loss'"), '');
  const adapterConfig = path.join(stage, 'out', 'adapter_config.json');
  const adapterWeights = path.join(stage, 'out', 'adapter_model.safetensors');
  check(
    'real-training: adapter saved',
    fs.existsSync(adapterConfig) && fs.existsSync(adapterWeights) && fs.statSync(adapterWeights).size > 0,
    fs.existsSync(adapterWeights) ? `adapter_model.safetensors ${fs.statSync(adapterWeights).size} bytes` : 'missing',
  );
  if (result.status !== 0) {
    const tail = combined.split('\n').slice(-25).join('\n');
    console.log(`real-training failure tail:\n${tail}`);
  }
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
    check('wizard names the default folder', await waitFor(bodyIncludes('Choose a storage folder') && bodyIncludes('C:'), 'wizard copy', 10).catch(() => false));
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
    // The guided screen can re-render while hardware settles; a click that
    // lands on a just-replaced button is lost (promptInstall itself is
    // instant — verified by probe). Retry the click until consent appears.
    let consentShown = false;
    for (let attempt = 0; attempt < 3 && !consentShown; attempt += 1) {
      await click('[data-action="runtime-install"]');
      consentShown = await waitFor(bodyIncludes('This downloads about'), 'runtime consent', 10);
    }
    check('runtime consent shows download size', consentShown);
    await click('[data-action="runtime-cancel"]');
    check('runtime consent can be cancelled', await waitFor("!document.body.innerText.includes('This downloads about')", 'consent cancelled', 15));
  } else {
    check('guided computer verdict shown', await waitFor("!!document.querySelector('[data-action=\"simple-start\"]')", 'guided start'));
    await click('[data-action="simple-start"]');
    check('guided data step', await waitFor("!!document.querySelector('#dropzone')", 'guided data'));
    const fixturePath = path.join(dataDir, 'e2e-questions.csv');
    fs.writeFileSync(fixturePath, [
      'question,answer',
      'What is the capital of France?,The capital of France is Paris.',
      'How do I reset my password?,Go to Settings then choose Reset password.',
      'What are the opening hours?,We are open Monday to Friday 9am to 5pm.',
      'How much does shipping cost?,Shipping is free on orders over 50.',
      'Can I return an item?,Yes returns are free within 30 days.',
      'Where is my order?,You can track your order from the link in your email.',
      'Do you offer support on weekends?,Support is available Saturday 10am to 2pm.',
      'What payment methods do you accept?,We accept cards bank transfer and cash.',
      'How do I change my address?,Update your address in your account settings.',
      'Is my data private?,Your data stays on this computer.',
      '',
    ].join('\n'));
    await send('DOM.enable');
    const docNode = (await send('DOM.getDocument', {})).result.root.nodeId;
    const fileNode = (await send('DOM.querySelector', { nodeId: docNode, selector: '#data-file' })).result.nodeId;
    await send('DOM.setFileInputFiles', { nodeId: fileNode, files: [fixturePath] });
    check('guided fixture data imports', await waitFor("window.TS.data.state.result && window.TS.data.state.result.usable > 0", 'fixture import'));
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

  // --- Scenario: history (seeded project -> detail -> run on Runs -> diagnostics) ----
  const runId = seedRun();
  await evalJs("window.TS.shell.navigate('projects')");
  await waitFor(bodyIncludes('Your projects'), 'projects paint', 30);
  await evalJs('window.TS.history.refresh()', true);
  // The section renders from TS.projects (R-052), not TS.history, and the
  // route only fetches when the list was never loaded: seedRun() writes
  // behind the app's back, so ask the projects module for a fresh list.
  // loadProjects() no-ops while a previous load is in flight, so retry.
  let seededOk = false;
  for (let i = 0; i < 8 && !seededOk; i += 1) {
    await evalJs('window.TS.projects.loadProjects({ minDuration: false })', true);
    seededOk = await evalJs(bodyIncludes('e2e-drill'));
    if (!seededOk) await sleep(1000);
  }
  if (!seededOk) {
    console.log('DEBUG projects state:', JSON.stringify(await evalJs(`(() => {
      const s = window.TS.projects && window.TS.projects.state;
      const host = document.querySelector('#projects-history');
      let listHtml = '';
      try { listHtml = window.TS.projects.listSectionHtml(); } catch (e) { listHtml = 'THREW: ' + e.message; }
      return {
        loaded: s && s.loaded, loading: s && s.loading, error: s && s.error, detailId: s && s.detailId,
        detail: s && s.detail && s.detail.id, segment: s && s.segment, search: s && s.search,
        n: s && s.projects && s.projects.length, names: s && s.projects && s.projects.map(p => p.name),
        activeId: s && s.activeId,
        histError: window.TS.history && window.TS.history.state && window.TS.history.state.error,
        hostText: host ? host.innerText.slice(0, 400) : null,
        listHtml: String(listHtml).slice(0, 400),
        consoleErrors: ((window.__e2e && window.__e2e.consoleErrors) || []).slice(0, 5),
      };
    })()`)));
  }
  check('seeded project appears in Your projects', seededOk);
  check('no global Recent runs on Projects', await waitFor("!document.body.innerText.includes('Recent runs')", 'no recent runs', 15));
  // Open the SEEDED project's row, not blindly the first: the list sorts the
  // active project on top, which is usually drag-source, not e2e-drill.
  await evalJs(`(() => {
    const s = window.TS.projects && window.TS.projects.state;
    const p = s && (s.projects || []).find(x => String(x.name || '').includes('e2e-drill'));
    if (!p) return false;
    document.querySelector('[data-action="project-open:' + p.id + '"]')?.click();
    return true;
  })()`);
  check('project detail lists seeded run', await waitFor(bodyIncludes('Run #') && bodyIncludes('e2e-drill'), 'project detail'));
  await evalJs(`document.querySelector('[data-action="project-run-open:${runId}"]')?.click()`);
  const runsDetailOk = await waitFor(bodyIncludes('Training complete') && bodyIncludes('Preset') && bodyIncludes('Quantization bit'), 'run on runs page', 45);
  if (!runsDetailOk) {
    console.log('DEBUG runs detail:', JSON.stringify(await evalJs(`(() => {
      const t = document.body.innerText;
      const job = window.TS.training && window.TS.training.state && window.TS.training.state.job;
      return { route: window.TS.shell.currentRoute(), tc: t.includes('Training complete'), preset: t.includes('Preset'),
        qbit: t.includes('Quantization bit'), hist: !!document.querySelector('#history-detail'),
        job: job && { id: job.id, status: job.status } };
    })()`)));
  }
  check(
    'runs page shows the clicked run with its detail',
    runsDetailOk,
  );
  const bodyText = await evalJs('document.body.innerText');
  check('detail log redacts synthetic secret', typeof bodyText === 'string' && !bodyText.includes('hf_E2ESECRET1234567890abcd'));
  await shot(`e2e-history-detail-${target}.png`);
  await evalJs("window.TS.shell.navigate('settings')");
  await evalJs("window.TS.guided.setMode('advanced')", true);
  // The diagnostics panel lives inside a collapsed <details> (2bca903); its
  // content is not in innerText until the summary is expanded.
  await waitFor(
    "!![...document.querySelectorAll('summary')].find(s => s.textContent.includes('Diagnostics'))",
    'diagnostics summary in settings',
    30,
  );
  await evalJs("[...document.querySelectorAll('summary')].find(s => s.textContent.includes('Diagnostics'))?.click()");
  check('diagnostics panel lives in Advanced settings', await waitFor(bodyIncludes('Save diagnostics'), 'diagnostics in settings', 60));
  await evalJs('window.TS.history.saveDiagnostics()', true);
  check('diagnostics bundle saved from UI', await waitFor(bodyIncludes('Diagnostics saved to'), 'diagnostics', 60));
  const diagDir = path.join(dataDir, 'diagnostics');
  const zips = fs.existsSync(diagDir) ? fs.readdirSync(diagDir).filter((f) => f.endsWith('.zip')) : [];
  check('diagnostics zip exists under data dir', zips.length === 1 && fs.statSync(path.join(diagDir, zips[0])).size > 0, zips.join(','));

  // --- Scenario: real projects (create/rename/archive/delete, restart) ----
  await evalJs("window.TS.shell.navigate('projects')");
  await evalJs('window.TS.projects.loadProjects()', true);
  check('New project is a real enabled button', await waitFor(
    "(() => { const b = document.querySelector('[data-action=\"project-new\"]'); return Boolean(b && !b.disabled && !b.textContent.includes('Coming soon')); })()",
    'new project button',
    30,
  ));
  await click('[data-action="project-new"]');
  check('create dialog opens with the name field focused', await waitFor(
    "document.activeElement && document.activeElement.id === 'project-name'",
    'dialog focus',
    15,
  ));
  await send('Input.insertText', { text: 'E2E Quiz' });
  await click('[data-action="project-goal-pick:1"]');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  check('project created from the keyboard', await waitFor(
    "document.body.innerText.includes('E2E Quiz') && window.TS.projects.state.activeId != null && !document.querySelector('#modal').open",
    'project created',
    60,
  ));
  const quizId = await evalJs("window.TS.projects.state.projects.find((p) => p.name === 'E2E Quiz')?.id");

  await evalJs(`window.TS.projects.openRename(${quizId})`);
  await waitFor("document.querySelector('#project-name')?.value === 'E2E Quiz'", 'rename prefill', 15);
  await evalJs("(() => { const i=document.querySelector('#project-name'); i.value='E2E Quiz Renamed'; i.dispatchEvent(new Event('input',{bubbles:true})); })()");
  await click('[data-action="project-rename-confirm"]');
  check('project renamed', await waitFor(bodyIncludes('E2E Quiz Renamed'), 'rename', 60));

  await evalJs(`window.TS.projects.openDetail(${quizId})`, true);
  await waitFor("!!document.querySelector('#project-detail')", 'project detail', 15);
  await click(`[data-action="project-archive:${quizId}"]`);
  check('archived project leaves the active list', await waitFor(
    `!window.TS.projects.state.projects.some((p) => Number(p.id) === Number(${quizId}))`,
    'archived',
    30,
  ));
  await click('[data-action="project-segment:1"]');
  check('archived segment shows the project', await waitFor(bodyIncludes('E2E Quiz Renamed'), 'archived segment', 30));
  await evalJs(`window.TS.projects.openDetail(${quizId})`, true);
  await waitFor("!!document.querySelector('#project-detail')", 'archived detail', 15);
  await click(`[data-action="project-archive:${quizId}"]`);
  check('unarchived project returns to active segment', await waitFor(
    "window.TS.projects.state.projects.length === 0 && window.TS.projects.state.segment === '1'",
    'unarchived',
    30,
  ));
  await click('[data-action="project-segment:0"]');
  await waitFor(bodyIncludes('E2E Quiz Renamed'), 'back to active', 30);

  // A second project with a seeded run's files, for the files-mode delete.
  const filesProject = await evalJs("window.TS.projects.createProjectFromStem('e2e-files', 'answer')", true);
  const filesRunId = seedRun('e2e-drill-files');
  execFileSync(seedPython, ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("UPDATE runs SET project_id=? WHERE id=?", (int(sys.argv[2]), int(sys.argv[3]))); c.commit()', path.join(dataDir, 'ts_backend.db'), String(filesProject.id), String(filesRunId)], { encoding: 'utf8' });

  // Restart persistence: kill the backend python (main auto-restarts it);
  // the projects and the active selection must reload from the database.
  let killed = false;
  try {
    const pids = execFileSync('powershell', ['-NoProfile', '-Command', "(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and $_.CommandLine -like '*ts_backend*' -and $_.ProcessId -ne $PID }).ProcessId -join ','"], { encoding: 'utf8' }).trim();
    for (const pid of pids.split(',').map((s) => s.trim()).filter(Boolean)) {
      try {
        execFileSync('taskkill', ['/PID', pid, '/F']);
        killed = true;
      } catch { /* another matched pid may already be gone */ }
    }
  } catch { /* fall back to a renderer reload below */ }
  if (!killed) await send('Page.reload', {});
  check('projects persist across backend restart', await waitFor(
    `document.body.innerText.includes('E2E Quiz Renamed') && (document.body.innerText.includes('E2E Files') || document.body.innerText.includes('e2e-files'))`,
    'restart persistence',
    60,
  ));
  check('active project persists across restart', await waitFor(
    `window.tuningSea.getSettings().then((r) => r.data && Number(r.data.active_project_id) === Number(${quizId}))`,
    'active persists',
    30,
  ));

  await evalJs("window.TS.shell.navigate('guided')");
  check('Guided banner shows the active project', await waitFor(
    bodyIncludes('Project:') && bodyIncludes('E2E Quiz Renamed'),
    'guided banner',
    30,
  ));
  await evalJs("window.TS.shell.navigate('projects')");
  await evalJs('window.TS.projects.loadProjects()', true);

  // Delete files too: preview -> choose files mode -> confirm -> files gone.
  await evalJs(`window.TS.projects.openDetail(${filesProject.id})`, true);
  await waitFor("!!document.querySelector('#project-detail')", 'files detail', 15);
  await click(`[data-action="project-delete:${filesProject.id}"]`);
  await waitFor("!!document.querySelector('#project-delete-confirm')", 'delete dialog', 15);
  await click('[data-action="project-delete-mode:files"]');
  check('files-mode confirm names the destructive action', await waitFor(
    "document.querySelector('#project-delete-confirm')?.textContent.includes('Delete project and its files')",
    'files confirm label',
    15,
  ));
  await click('#project-delete-confirm');
  check('files-mode delete removes the project', await waitFor(
    `!window.TS.projects.state.projects.some((p) => Number(p.id) === Number(${filesProject.id}))`,
    'files deleted',
    30,
  ));
  check('files-mode delete removes run files', !fs.existsSync(path.join(dataDir, 'runs', String(filesRunId))));

  // Delete list-only: the project goes, its seeded run's files stay.
  await evalJs(`window.TS.projects.openDetail(${quizId})`, true);
  await waitFor("!!document.querySelector('#project-detail')", 'quiz detail again', 15);
  await click(`[data-action="project-delete:${quizId}"]`);
  await waitFor("!!document.querySelector('#project-delete-confirm')", 'list-only dialog', 15);
  check('delete preview states both modes', await waitFor(
    bodyIncludes('Remove from list only') && bodyIncludes('Delete files too'),
    'delete preview',
    15,
  ));
  await click('#project-delete-confirm');
  check('list-only delete removes the project', await waitFor(
    `!window.TS.projects.state.projects.some((p) => Number(p.id) === Number(${quizId}))`,
    'list-only deleted',
    30,
  ));
  check('list-only delete keeps run files', fs.existsSync(path.join(dataDir, 'runs', String(runId), 'output')));
  check('projects screen has no horizontal overflow', await evalJs(
    "(() => { const m = document.querySelector('main#view'); return m.scrollWidth <= m.clientWidth + 1; })()",
  ));

  // --- Storage screen: categories, keep-checkpoints, guarded delete --------
  await evalJs("window.TS.shell.navigate('settings')");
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

  // --- SLOW scenario: real 2-step training, gradient checkpointing on -------
  // Opt-in (--real-training / npm run e2e:packaged:slow); nightly CI runs it.
  // Default packaged e2e stays fast and keeps the seeded fake run above.
  if (realTraining) runRealTrainingStep();

  // --- Scenario: single-scroll layout at three window sizes ----------------
  // At most one scrollable element per screen (the content pane). Form
  // controls are excluded (their internal scrolling is not a page scroll area).
  const scrollMarkers = {
    projects: "document.body.innerText.includes('Tuning Sea')",
    guided: "document.body.innerText.toLowerCase().includes('guided setup')",
    data: "document.body.innerText.toLowerCase().includes('training data')",
    // Settled states only: the list, or its explicit empty/error copy. The
    // old marker ('approved models' / 'Compatible with your computer') matched
    // nothing at HEAD either — it just burned the full 30s every run.
    models: "!!document.querySelector('.model-list') || document.body.innerText.includes('No models available right now.') || document.body.innerText.includes('The model list could not be loaded.')",
    runs: "document.body.innerText.includes('New run')",
    evaluation: "document.body.innerText.includes('No trained model yet') || document.body.innerText.includes('Ask both models')",
    library: "document.body.innerText.includes('No saved models yet') || document.body.innerText.includes('Saved versions')",
    settings: "document.body.innerText.toLowerCase().includes('app preferences')",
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
      // Card content (hardware verdict) arrives async; poll until both cards
      // are actually in view instead of measuring the loading placeholder.
      // R-062 (73d4ae1, owner-directed) gives #machine-card `grid-row: span 2`,
      // so its BOX stretches to the end of the projects-list row and cannot
      // sit above the fold at 768px - that box check predates R-062
      // (e224936, 2026-12-12). The next-step card itself was removed from the
      // Projects screen (e6dde4d), so the contract is what the user sees
      // without scrolling: the projects list head, and the computer card's
      // label, verdict and primary action.
      const fitsJs = `(() => {
        const cards = [...document.querySelectorAll('.card')];
        const next = cards.find((c) => c.querySelector('h2')?.textContent.includes('Your projects'))?.querySelector('h2');
        const machine = cards.find((c) => c.id === 'machine-card');
        const parts = {
          next,
          label: machine && machine.querySelector('.label'),
          verdict: machine && machine.querySelector('.verdict'),
          action: machine && machine.querySelector('[data-action="preflight-check"]'),
        };
        const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
        const fits = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; };
        return {
          next: fits(parts.next), label: fits(parts.label), verdict: fits(parts.verdict), action: fits(parts.action),
          rects: { next: rect(parts.next), label: rect(parts.label), verdict: rect(parts.verdict), action: rect(parts.action), box: rect(machine) },
          innerHeight,
        };
      })()`;
      await waitFor(`${fitsJs}.next && ${fitsJs}.label && ${fitsJs}.verdict && ${fitsJs}.action`, 'next+computer content visible', 20);
      const visible = await evalJs(fitsJs);
      check('next-step and computer card content visible without scrolling @1366x768', !!(visible && visible.next && visible.label && visible.verdict && visible.action), JSON.stringify(visible));
    }
  }

  // --- Monkey pass: random nav/clicks, reload mid-flow, double-submit,
  //     backend restart mid-flow. Fail on console error / blank screen /
  //     unhandled rejection / stuck spinner. ---------------------------------
  await evalJs(`(() => {
    window.__e2e = {errors:[], rejections:[], consoleErrors:[]};
    window.addEventListener('error', e => window.__e2e.errors.push(String((e && e.message) || e)));
    window.addEventListener('unhandledrejection', e => window.__e2e.rejections.push(String((e && e.reason && (e.reason.message || e.reason)) || e)));
    const orig = console.error.bind(console);
    console.error = (...a) => { window.__e2e.consoleErrors.push(a.map(x => String(x)).join(' ')); orig(...a); };
    return true;
  })()`);

  const routes = ['projects','data','models','runs','evaluation','library','settings'];
  // seeded pseudo-random (LCG) for reproducibility
  let seed = 20261222;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

  const monkeyOk = async (label) => {
    const state = await evalJs(`(() => {
      const view = document.querySelector('#view');
      const text = (view && view.innerText || '').trim();
      const html = (view && view.innerHTML || '').trim();
      const stuck = !!document.querySelector('.dh-matrix, .boot-screen:not([style*="display: none"]) .boot-dots');
      const err = (window.__e2e && window.__e2e.errors) || [];
      const rej = (window.__e2e && window.__e2e.rejections) || [];
      const consoleErrors = (window.__e2e && window.__e2e.consoleErrors) || [];
      return {hasView: !!view, textLen: text.length, htmlLen: html.length, stuck, err, rej, consoleErrors, url: location.href};
    })()`);
    const blank = !state || !state.hasView || (state.htmlLen < 20);
    const stuck = !!(state && state.stuck && state.textLen < 5);
    const errors = (state && state.err) || [];
    const rejs = (state && state.rej) || [];
    const cerr = (state && state.consoleErrors) || [];
    check(`monkey no blank screen: ${label}`, !blank, JSON.stringify({blank, htmlLen: state && state.htmlLen, textLen: state && state.textLen}));
    check(`monkey no stuck spinner: ${label}`, !stuck, JSON.stringify({stuck, textLen: state && state.textLen}));
    check(`monkey no page error: ${label}`, errors.length === 0, errors.join(' | ').slice(0, 300));
    check(`monkey no unhandled rejection: ${label}`, rejs.length === 0, rejs.join(' | ').slice(0, 300));
    check(`monkey no console.error: ${label}`, cerr.length === 0, cerr.join(' | ').slice(0, 300));
    // clear for next step so failures are attributable
    await evalJs(`(() => { if (window.__e2e) { window.__e2e.errors=[]; window.__e2e.rejections=[]; window.__e2e.consoleErrors=[]; } return true; })()`);
  };

  // random navigation + clicks (non-destructive)
  for (let i = 0; i < 18; i++) {
    const route = pick(routes);
    await evalJs(`window.TS.shell.navigate(${JSON.stringify(route)})`);
    await sleep(250);
    // click a random safe button if present (seeded rnd(), never Math.random)
    const rpick = rnd();
    await evalJs(`(() => {
      const bad = /delete|remove|reset|stop|cancel|uninstall|format|wipe/i;
      const btns = [...document.querySelectorAll('button,[data-action]')].filter(b => {
        if (b.disabled) return false;
        const a = (b.getAttribute('data-action')||'') + ' ' + (b.textContent||'');
        if (bad.test(a)) return false;
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight;
      });
      if (!btns.length) return false;
      btns[Math.floor(${rpick}*btns.length)].click();
      return true;
    })()`);
    await sleep(200);
  }
  // settle on projects
  await evalJs("window.TS.shell.navigate('projects')");
  await waitFor("document.querySelector('h1')?.textContent.includes('Projects')", 'monkey back to projects', 20);
  await monkeyOk('after random nav/clicks');

  // double-submit: open create, click confirm twice quickly
  await evalJs(`(() => { document.querySelectorAll('dialog[open]').forEach(d=>{try{d.close()}catch{}}); return true; })()`);
  await evalJs("window.TS.shell.navigate('projects')");
  await evalJs("(() => { const b = document.querySelector('[data-action=\"project-segment:0\"]'); if (b) b.click(); return true; })()");
  await waitFor("document.querySelector('h1')?.textContent.includes('Projects') && window.TS.projects.state.segment === '0' && !!document.querySelector('[data-action=\"project-new\"]')", 'projects for double-submit', 30);
  await click('[data-action="project-new"]');
  const modalOpened = await waitFor("!!document.querySelector('#project-name')", 'create modal for double-submit', 15);
  if (modalOpened) {
    await evalJs("(() => { const i=document.querySelector('#project-name'); if(i){ i.value='Monkey Double'; i.dispatchEvent(new Event('input',{bubbles:true})); i.dispatchEvent(new Event('change',{bubbles:true})); } return true; })()");
    await evalJs(`(() => { const b = document.querySelector('[data-action="project-create-confirm"]'); if (b) { b.click(); b.click(); } return true; })()`);
    // wait for modal to close / outcome to settle
    await waitFor("!document.querySelector('#project-name') || !!document.querySelector('[role=\"alert\"]')", 'double-submit outcome', 30);
    await sleep(500);
  }
  await evalJs("window.TS.shell.navigate('projects')");
  await waitFor("document.querySelector('h1')?.textContent.includes('Projects')", 'projects after double-submit', 20);
  await sleep(500);
  await monkeyOk('after double-submit');
  // Assert exactly one project was created and a single clear outcome.
  try {
    const countOut = execFileSync(seedPython, ['-c',
      "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute(\"SELECT COUNT(*) FROM projects WHERE name='Monkey Double'\").fetchone()[0])",
      path.join(dataDir, 'ts_backend.db')], { encoding: 'utf8' }).trim();
    const count = Number((countOut.split('\n').pop() || '0').trim());
    check('double-submit created exactly one project', count === 1, `count=${countOut}`);
  } catch (e) {
    check('double-submit created exactly one project', false, String(e && e.message || e));
  }
  const dblUi = await evalJs(`(() => {
    const text = document.body ? (document.body.innerText || '') : '';
    const matches = (text.match(/Monkey Double/g) || []).length;
    const errors = [...document.querySelectorAll('[role="alert"], .error, .toast-error')].map(n => (n.textContent||'').trim()).filter(Boolean);
    return {matches, errorCount: errors.length, errors: errors.slice(0,3)};
  })()`);
  check('double-submit shows single clear outcome (project name appears once)', dblUi && dblUi.matches === 1, JSON.stringify(dblUi));
  check('double-submit no stacked error outcome', !(dblUi && dblUi.errorCount > 1), JSON.stringify(dblUi));
  // cleanup monkey project if created
  await evalJs(`(() => {
    const b = [...document.querySelectorAll('[data-action]')].find(x => (x.getAttribute('data-action')||'').startsWith('project-delete:') && (x.closest('[data-project-name]')?.getAttribute('data-project-name')||'').includes('Monkey Double'));
    return !!b;
  })()`);

  // refresh mid-flow
  await evalJs("window.TS.shell.navigate('settings')");
  await sleep(300);
  await send('Page.reload', { ignoreCache: true });
  // Wait for an actual route render, not just the boot-screen h1: checking
  // #view the instant scripts load sees the still-empty shell (blank false
  // positives on slow backend starts).
  await waitFor(
    "typeof window.TS?.shell?.navigate === 'function' && (document.querySelector('#view')?.innerHTML || '').length > 20",
    'reload recovered',
    60,
  );
  await monkeyOk('after refresh mid-flow');

  // backend restart mid-flow
  await evalJs("window.TS.shell.navigate('projects')");
  await waitFor("document.querySelector('h1')?.textContent.includes('Projects')", 'projects before backend restart', 20);
  await evalJs(`(() => { window.__e2e = {errors:[], rejections:[], consoleErrors:[]}; return true; })()`);
  // trigger restart (real bridge call) then immediately navigate around
  await evalJs(`(() => { try { window.tuningSea.restartBackend(); } catch(e) {} return true; })()`);
  await evalJs("window.TS.shell.navigate('settings')");
  await sleep(300);
  await evalJs("window.TS.shell.navigate('projects')");
  await sleep(300);
  await evalJs("window.TS.shell.navigate('models')");
  await sleep(1000);
  // wait for backend to come back and UI to be usable
  await waitFor("typeof window.TS?.shell?.navigate === 'function' && document.querySelector('#view')", 'UI alive after backend restart', 60);
  await evalJs("window.TS.shell.navigate('projects')");
  await waitFor("document.querySelector('h1')?.textContent.includes('Projects')", 'projects after backend restart', 60);
  await monkeyOk('after backend restart mid-flow');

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
