'use strict';
/**
 * De-box before/after captures: Projects, Guided, Runs (tranche 1) at
 * 1920x1080 + 1366x768, dark+light. Output PNGs are committed evidence in
 * docs/screenshots/debox/{before,after}/ (owner instruction).
 *   node tests/e2e/debox_matrix.cjs --out DIR [--routes a,b] [--port N]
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
const exe = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const port = Number(argValue('--port', '9247'));
const routes = argValue('--routes', 'projects,guided,runs').split(',').map((s) => s.trim()).filter(Boolean);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-debox-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], { cwd: appRoot, env, stdio: ['ignore', logFd, logFd] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const outDir = path.resolve(argValue('--out', path.join(appRoot, '..', 'docs', 'screenshots', 'debox', 'before')));
fs.mkdirSync(outDir, { recursive: true });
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
  let id = 0; const pend = new Map();
  ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pend.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJs = async (e, aw = false) => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: aw })).result?.result?.value;
  const waitFor = async (e, label, n = 45) => { for (let i = 0; i < n; i++) { if (await evalJs(e)) return true; await sleep(1000); } console.log('timeout', label); return false; };
  await send('Page.enable');
  await waitFor("typeof window.TS?.shell?.navigate === 'function'", 'boot');
  await sleep(2000);
  for (let i = 0; i < 30; i++) {
    if (await evalJs("document.querySelector('#modal')?.open === true")) break;
    await sleep(500);
  }
  if (await evalJs("document.querySelector('#modal')?.open === true")) {
    await evalJs("document.querySelector('[data-action=\"first-run-use\"]')?.click()");
    for (let i = 0; i < 30; i++) {
      if (!(await evalJs("document.querySelector('#modal')?.open === true"))) break;
      await sleep(500);
    }
  }
  const markers = {
    projects: "document.body.innerText.includes('Tuning Sea')",
    guided: "document.body.innerText.toLowerCase().includes('guided setup')",
    runs: "document.body.innerText.includes('New run')",
    data: "document.body.innerText.includes('Drop a file here')",
    models: "document.body.innerText.includes('approved models') || document.body.innerText.includes('Compatible with your computer')",
    evaluation: "document.body.innerText.includes('No trained model yet') || document.body.innerText.includes('Ask both models')",
    library: "document.body.innerText.includes('No saved models yet') || document.body.innerText.includes('Saved versions')",
    settings: "document.body.innerText.toLowerCase().includes('app preferences')",
  };
  const guidedSteps = argv.includes('--guided-steps');
  const stepMarkers = {
    computer: "document.body.innerText.includes('Your computer can')",
    data: "document.body.innerText.includes('Add your examples')",
    goal: "document.body.innerText.includes('What should your model do')",
    train: "document.body.innerText.includes('Train your model')",
    try: "document.body.innerText.includes('Ask your model a question') || document.body.innerText.includes('Train a model first')",
    save: "document.body.innerText.includes('Saved on this computer') || document.body.innerText.includes('Train a model first')",
  };
  for (const theme of ['dark', 'light']) {
    await evalJs(`window.TS.h.applyTheme('${theme}')`);
    await sleep(300);
    for (const [w, h] of [[1920, 1080], [1366, 768]]) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(400);
      if (guidedSteps) {
        for (const step of Object.keys(stepMarkers)) {
          await evalJs("window.TS.shell.navigate('guided')");
          await sleep(600);
          await evalJs(`window.TS.guided.goTo('${step}')`);
          await waitFor(stepMarkers[step], `guided-${step} ${w}x${h}`, 30);
          await evalJs("document.querySelector('main#view')?.scrollTo(0,0)");
          await sleep(450);
          const overflowX = await evalJs("document.querySelector('main#view') ? document.querySelector('main#view').scrollWidth > document.querySelector('main#view').clientWidth + 1 : false");
          console.log(`CAP guided-${step} ${theme} ${w}x${h} overflowX=${overflowX}`);
          const shot = await send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(outDir, `guided-${step}-${theme}-${w}x${h}.png`), Buffer.from(shot.result.data, 'base64'));
        }
        continue;
      }
      for (const route of routes) {
        await evalJs(`window.TS.shell.navigate('${route}')`);
        await waitFor(markers[route], `${route} ${w}x${h}`, 30);
        await evalJs("document.querySelector('main#view')?.scrollTo(0,0)");
        await sleep(450);
        const overflowX = await evalJs("document.querySelector('main#view') ? document.querySelector('main#view').scrollWidth > document.querySelector('main#view').clientWidth + 1 : false");
        console.log(`CAP ${route} ${theme} ${w}x${h} overflowX=${overflowX}`);
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(outDir, `${route}-${theme}-${w}x${h}.png`), Buffer.from(shot.result.data, 'base64'));
      }
    }
  }
  console.log(`DEBOX DONE dir=${outDir}`);
  ws.close();
}
main().catch((e) => { console.log('FAILED:', e.message); }).finally(() => {
  try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
