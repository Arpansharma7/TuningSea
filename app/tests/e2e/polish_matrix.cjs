'use strict';
/**
 * On-demand screenshot matrix (verification evidence, not a CI gate):
 * 3 sizes x 2 scales x 2 themes x 8 screens + a keyboard-focus capture.
 * Writes into app/out/polish-matrix/ by default (git-ignored). Dev build only.
 *
 *   node tests/e2e/polish_matrix.cjs [--out DIR] [--port N]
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
const port = Number(argValue('--port', '9243'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-polish-matrix-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], { cwd: appRoot, env, stdio: ['ignore', logFd, logFd] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const outDir = path.resolve(argValue('--out', path.join(appRoot, 'out', 'polish-matrix')));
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
  const markers = {
    projects: "document.body.innerText.includes('Tuning Sea')",
    guided: "document.body.innerText.toLowerCase().includes('guided setup')",
    data: "document.body.innerText.includes('Drop a file here')",
    models: "document.body.innerText.includes('approved models') || document.body.innerText.includes('Compatible with your computer')",
    runs: "document.body.innerText.includes('New run')",
    evaluation: "document.body.innerText.includes('No trained model yet') || document.body.innerText.includes('Ask both models')",
    library: "document.body.innerText.includes('No saved models yet') || document.body.innerText.includes('Saved versions')",
    settings: "document.body.innerText.toLowerCase().includes('app preferences')",
  };
  const sizes = [[1366, 768], [1440, 900], [1920, 1080]];
  const scales = [['100', 1], ['125', 1.25], ['150', 1.5]];
  let clipped = 0;
  for (const theme of ['dark', 'light']) {
    await evalJs(`window.TS.h.applyTheme('${theme}')`);
    await sleep(300);
    for (const [w, h] of sizes) {
      for (const [scaleName, dsf] of scales) {
        await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
        await sleep(400);
        for (const route of Object.keys(markers)) {
          await evalJs(`window.TS.shell.navigate('${route}')`);
          await waitFor(markers[route], `${route} ${w}x${h} ${scaleName}%`, 30);
          await evalJs("document.querySelector('main#view')?.scrollTo(0,0)");
          await sleep(350);
          const overflowX = await evalJs("document.querySelector('main#view') ? document.querySelector('main#view').scrollWidth > document.querySelector('main#view').clientWidth + 1 : false");
          if (overflowX) { clipped += 1; console.log(`H-OVERFLOW ${route} ${w}x${h} @${scaleName}% ${theme}`); }
          const shot = await send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(outDir, `${route}-${theme}-${w}x${h}@${scaleName}.png`), Buffer.from(shot.result.data, 'base64'));
        }
        console.log(`done ${theme} ${w}x${h} @${scaleName}%`);
      }
    }
  }
  // Keyboard focus visibility: Tab from top of Projects, record focused element + outline.
  await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  await evalJs("window.TS.shell.navigate('projects')");
  await waitFor(markers.projects, 'projects focus', 30);
  await evalJs("document.body.focus()");
  for (let i = 0; i < 6; i++) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await sleep(250);
  }
  const focusInfo = await evalJs(`(() => { const a = document.activeElement; if (!a) return null; const cs = getComputedStyle(a); return { tag: a.tagName, cls: String(a.className || '').slice(0, 40), action: a.getAttribute('data-action') || '', outlineWidth: cs.outlineWidth, outlineStyle: cs.outlineStyle }; })()`);
  console.log('FOCUS', JSON.stringify(focusInfo));
  const fshot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outDir, 'focus-projects-light-1366x768.png'), Buffer.from(fshot.result.data, 'base64'));
  console.log(`MATRIX DONE dir=${outDir} horizontal_overflow_screens=${clipped}`);
  ws.close();
}
main().catch((e) => { console.log('FAILED:', e.message); }).finally(() => {
  try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
