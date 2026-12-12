'use strict';
/**
 * Storage screenshots + delete-flow proof over CDP (dev Electron + .venv
 * backend, synthetic data only):
 *
 *   node tests/e2e/storage_screenshots.cjs [--shots <dir>]
 *
 * Captures the first-run location wizard and the Settings storage panel
 * (dark + light, 1366x768), then exercises the delete confirmation for a
 * seeded run and verifies its files are gone.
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
const port = Number(argValue('--port', '9241'));
const shotsDir = argValue('--shots', path.resolve(appRoot, '..', 'docs', 'screenshots'));

const exe = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const seedPython = fs.existsSync(path.join(appRoot, '.venv', 'Scripts', 'python.exe'))
  ? path.join(appRoot, '.venv', 'Scripts', 'python.exe')
  : 'python';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-storage-shots-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], {
  cwd: appRoot, env, stdio: ['ignore', logFd, logFd],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

function seedStorageFixtures() {
  // Downloaded model (fake weights), runtime temp wheel, HF cache blob.
  const modelDir = path.join(dataDir, 'models', 'Qwen', 'Qwen2.5-0.5B-Instruct');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'model.safetensors'), Buffer.alloc(2 * 1024 * 1024, 7));
  const downloads = path.join(dataDir, 'runtime', 'downloads');
  fs.mkdirSync(downloads, { recursive: true });
  fs.writeFileSync(path.join(downloads, 'torch_fake.whl.part'), Buffer.alloc(512 * 1024, 3));
  const cache = path.join(dataDir, 'cache', 'huggingface', 'hub');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'blob.bin'), Buffer.alloc(256 * 1024, 5));

  const preset = JSON.stringify({
    quantization_bit: 4, cutoff_len: 256, epochs: 1, learning_rate: 5e-5,
    per_device_train_batch_size: 1, gradient_accumulation_steps: 4, save_steps: 10,
    gradient_checkpointing: true, precision: 'fp16',
  });
  const insert = [
    'import json,sqlite3,sys',
    'conn = sqlite3.connect(sys.argv[1])',
    "cur = conn.execute(\"INSERT INTO runs(status,repo_id,dataset_stem,tier,quantization,preset_json,output_dir,log_path,started_at,finished_at,exit_code) VALUES ('completed','Qwen/Qwen2.5-0.5B-Instruct','shots','low','4bit',?,'','', '2026-01-01T00:00:00+00:00','2026-01-01T00:05:00+00:00',0)\", (sys.argv[2],))",
    'run_id = cur.lastrowid',
    'conn.commit()',
    'print(run_id)',
  ].join('\n');
  const out = execFileSync(seedPython, ['-c', insert, path.join(dataDir, 'ts_backend.db'), preset], { encoding: 'utf8' }).trim();
  const runId = Number(out.split('\n').pop());
  const root = path.join(dataDir, 'runs', String(runId));
  const outputDir = path.join(root, 'output');
  fs.mkdirSync(path.join(outputDir, 'checkpoint-10'), { recursive: true });
  fs.mkdirSync(path.join(outputDir, 'checkpoint-20'), { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'checkpoint-10', 'trainer_state.json'), '{}');
  fs.writeFileSync(path.join(outputDir, 'checkpoint-10', 'optimizer.pt'), Buffer.alloc(1024 * 1024, 1));
  fs.writeFileSync(path.join(outputDir, 'checkpoint-20', 'trainer_state.json'), '{}');
  fs.writeFileSync(path.join(outputDir, 'checkpoint-20', 'optimizer.pt'), Buffer.alloc(1024 * 1024, 2));
  fs.writeFileSync(path.join(outputDir, 'adapter_config.json'), '{}');
  fs.writeFileSync(path.join(outputDir, 'adapter_model.safetensors'), Buffer.alloc(128 * 1024, 9));
  fs.writeFileSync(path.join(root, 'train.log'), 'training log line\n'.repeat(20));
  const update = [
    'import sqlite3,sys',
    'conn = sqlite3.connect(sys.argv[1])',
    "conn.execute('UPDATE runs SET output_dir=?, log_path=? WHERE id=?', (sys.argv[2], sys.argv[3], int(sys.argv[4])))",
    'conn.commit()',
  ].join('\n');
  execFileSync(seedPython, ['-c', update, path.join(dataDir, 'ts_backend.db'), outputDir, path.join(root, 'train.log'), String(runId)], { encoding: 'utf8' });
  return { runId, root };
}

async function main() {
  console.log(`dataDir=${dataDir}`);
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
  const bodyIncludes = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`;

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });

  // 1. First-run wizard (dark).
  check('wizard appears on fresh install', await waitFor("!!document.querySelector('[data-action=\"first-run-use\"]')", 'wizard', 60));
  await sleep(600);
  await shot('storage-first-run-1366x768-dark.png');
  await click('[data-action="first-run-use"]');
  check('wizard confirms default location', await waitFor(
    "window.tuningSea.getSettings().then(r => r.data && r.data.storage_location_chosen === true)",
    'chosen',
    20,
  ));

  // 2. Seed realistic storage, open Settings -> Storage (dark, then light).
  const seeded = seedStorageFixtures();
  await evalJs("window.TS.shell.navigate('settings')");
  check('storage panel renders categories', await waitFor(bodyIncludes('Storage on this computer'), 'storage panel', 30));
  check('category rows present', await waitFor(
    bodyIncludes('Run checkpoints and adapters') && bodyIncludes('Caches and temporary files'),
    'categories',
    15,
  ));
  await evalJs("[...document.querySelectorAll('.label')].find((e) => e.textContent.includes('Storage on this computer'))?.scrollIntoView({ block: 'start' })");
  await sleep(300);
  await sleep(400);
  await shot('storage-settings-1366x768-dark.png');
  await evalJs("document.querySelector('#theme-toggle')?.click()");
  await sleep(400);
  await shot('storage-settings-1366x768-light.png');
  await evalJs("document.querySelector('#theme-toggle')?.click()");
  await sleep(300);

  // 3. Delete the seeded run through the confirmation modal.
  await click(`[data-action="storage-delete-run:${seeded.runId}"]`);
  check('delete confirmation modal appears', await waitFor(bodyIncludes('Delete this training run?'), 'confirm modal', 15));
  await shot('storage-delete-confirm-1366x768-dark.png');
  await click('[data-action="storage-delete-confirm"]');
  check('run folder deleted from disk', await waitFor(
    `!document.querySelector('[data-action="storage-delete-run:${seeded.runId}"]')`,
    'run row gone',
    15,
  ));
  await sleep(500);
  check('seeded run files really gone', !fs.existsSync(seeded.root), seeded.root);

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
