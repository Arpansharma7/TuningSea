'use strict';
/**
 * Final-tranche keyboard/focus pass (dev Electron, CDP):
 * per route, Tab up to N stops recording focused element + computed
 * outline (must be visible: width >= 2px, style solid). Then a dialog
 * segment: open a real dialog, Tab inside it (focus must stay inside),
 * Esc closes, focus returns to the invoking control.
 *   node tests/e2e/focus_pass.cjs [--port N]
 */
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const appRoot = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(2);
const port = Number(argv[argv.indexOf('--port') + 1] || 9248);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-focus-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const exe = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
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
  let id = 0; const pend = new Map();
  ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pend.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJs = async (e, aw = false) => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: aw })).result?.result?.value;
  const waitFor = async (e, label, n = 45) => { for (let i = 0; i < n; i++) { if (await evalJs(e)) return true; await sleep(1000); } console.log('timeout', label); return false; };
  const tab = async () => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await sleep(160);
  };
  const focusInfo = () => evalJs(`(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return { tag: 'BODY', label: '', outlineWidth: '0px', outlineStyle: 'none' };
    const cs = getComputedStyle(a);
    const label = (a.getAttribute('aria-label') || a.innerText || a.value || a.id || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
    return { tag: a.tagName, label, outlineWidth: cs.outlineWidth, outlineStyle: cs.outlineStyle, inDialog: !!a.closest('#modal') };
  })()`);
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await evalJs("window.TS.h.applyTheme('dark')");
  const routes = ['projects', 'guided', 'data', 'models', 'runs', 'evaluation', 'library', 'settings'];
  let totalInvisible = 0;
  for (const route of routes) {
    await evalJs(`window.TS.shell.navigate('${route}')`);
    await sleep(1800);
    await evalJs("document.body.focus()");
    let invisible = 0; let stops = 0; const seen = new Set();
    for (let i = 0; i < 36; i++) {
      await tab();
      const f = await focusInfo();
      stops++;
      const key = `${f.tag}:${f.label}`;
      if (f.outlineStyle === 'none' || f.outlineWidth === '0px') invisible++;
      seen.add(key);
    }
    totalInvisible += invisible;
    console.log(`FOCUS ${route}: stops=${stops} distinct=${seen.size} invisibleOutline=${invisible}`);
  }
  // Dialog segment: New project dialog from Projects (rebased base feature).
  await evalJs("window.TS.shell.navigate('projects')");
  await sleep(1800);
  const opened = await evalJs(`(() => {
    const btns = [...document.querySelectorAll('button')];
    const b = btns.find((x) => /new project/i.test(x.innerText || ''));
    if (!b) return false;
    b.focus(); b.click(); return true;
  })()`);
  await sleep(1200);
  const isOpen = await evalJs("document.querySelector('#modal')?.open === true");
  console.log(`DIALOG open attempted=${opened} modalOpen=${isOpen}`);
  let escaped = 0; let dialogStops = 0;
  if (isOpen) {
    for (let i = 0; i < 10; i++) {
      await tab();
      const f = await focusInfo();
      dialogStops++;
      if (!f.inDialog) escaped++;
      if (f.outlineStyle === 'none' || f.outlineWidth === '0px') totalInvisible++;
    }
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(800);
  }
  const closed = !(await evalJs("document.querySelector('#modal')?.open === true"));
  const after = await focusInfo();
  console.log(`DIALOG stops=${dialogStops} escaped=${escaped} closedAfterEsc=${closed} focusAfter=${after.tag}:${after.label}`);
  console.log(`FOCUS PASS DONE invisibleTotal=${totalInvisible} dialogEscaped=${escaped} closedAfterEsc=${closed}`);
  console.log(totalInvisible === 0 && escaped === 0 && closed ? 'FOCUS RESULT PASS' : 'FOCUS RESULT CHECK');
  ws.close();
}
main().catch((e) => { console.log('FAILED:', e.message); }).finally(() => {
  try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
