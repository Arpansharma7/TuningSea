'use strict';
/**
 * Phase 2 verification (owner conditions 1-2): REAL CSS viewport widths
 * 960x600, 1093x614, 1280x720, 1536x864, 1920x1080 (deviceScaleFactor 1,
 * so these are true CSS pixels incl. Windows DPI-equivalent sizes), both
 * themes x 8 routes. Writes PNGs + census.json to app/out/ (git-ignored).
 * Dev build only. Usage:
 *   node tests/e2e/phase2_matrix.cjs [--out DIR] [--port N]
 * Census per capture: main-pane horizontal overflow; text elements with
 * scrollWidth > clientWidth excluding .info tooltip buttons (visible
 * overflow pseudo-elements); true clipping = overflow hidden/clip.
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
const port = Number(argValue('--port', '9245'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-phase2-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], { cwd: appRoot, env, stdio: ['ignore', logFd, logFd] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const outDir = path.resolve(argValue('--out', path.join(appRoot, 'out', 'phase2-matrix')));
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
  const evalJs = async (e, aw = false) => (await send('Runtime.evaluate', { expression: e, returnValue: e, returnByValue: true, awaitPromise: aw })).result?.result?.value;
  const waitFor = async (e, label, n = 45) => { for (let i = 0; i < n; i++) { if (await evalJs(e)) return true; await sleep(1000); } console.log('timeout', label); return false; };
  await send('Page.enable');
  await waitFor("typeof window.TS?.shell?.navigate === 'function'", 'boot');
  await sleep(2000);
  // Fresh temp data dir triggers the first-run storage wizard over early
  // captures; wait for it, accept the default via its primary, wait closed.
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
    data: "document.body.innerText.includes('Drop a file here')",
    models: "document.body.innerText.includes('approved models') || document.body.innerText.includes('Compatible with your computer')",
    runs: "document.body.innerText.includes('New run')",
    evaluation: "document.body.innerText.includes('No trained model yet') || document.body.innerText.includes('Ask both models')",
    library: "document.body.innerText.includes('No saved models yet') || document.body.innerText.includes('Saved versions')",
    settings: "document.body.innerText.toLowerCase().includes('app preferences')",
  };
  const censusExpr = `(() => {
    const main = document.querySelector('main#view');
    const all = [];
    document.querySelectorAll('main#view *').forEach((el) => {
      if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
        const cs = getComputedStyle(el);
        const txt = (el.innerText || el.textContent || '').trim().slice(0, 60).replace(/\\s+/g, ' ');
        all.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 40), overflowX: cs.overflowX, sw: el.scrollWidth, cw: el.clientWidth, text: txt });
      }
    });
    const exclInfo = all.filter((x) => x.cls !== 'info');
    const trueClip = exclInfo.filter((x) => x.overflowX === 'hidden' || x.overflowX === 'clip');
    trueClip.sort((a, b) => (b.sw - b.cw) - (a.sw - a.cw));
    const navLabel = document.querySelector('.nav-item span');
    return {
      mainOverflowX: main ? main.scrollWidth > main.clientWidth + 1 : null,
      mainScrollW: main ? main.scrollWidth : null, mainClientW: main ? main.clientWidth : null,
      innerW: window.innerWidth, innerH: window.innerHeight,
      clippedExclInfo: exclInfo.length, trueClipped: trueClip.length, trueTop: trueClip.slice(0, 5),
      navLabelVisible: navLabel ? getComputedStyle(navLabel).display !== 'none' : null,
      bodyFont: getComputedStyle(document.body).fontFamily.slice(0, 40),
      scrollContainers: [...document.querySelectorAll('*')].filter((el) => {
        const cs = getComputedStyle(el);
        return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
      }).map((el) => String(el.className || el.tagName).slice(0, 40)),
    };
  })()`;
  const sizes = [[960, 600], [1093, 614], [1280, 720], [1536, 864], [1920, 1080]];
  const census = [];
  for (const theme of ['dark', 'light']) {
    await evalJs(`window.TS.h.applyTheme('${theme}')`);
    await sleep(300);
    for (const [w, h] of sizes) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(400);
      for (const route of Object.keys(markers)) {
        await evalJs(`window.TS.shell.navigate('${route}')`);
        await waitFor(markers[route], `${route} ${w}x${h}`, 30);
        await evalJs("document.querySelector('main#view')?.scrollTo(0,0)");
        await sleep(350);
        const c = await evalJs(censusExpr);
        census.push({ route, theme, size: `${w}x${h}`, ...c });
        console.log(`CAP ${route} ${theme} ${w}x${h} overflowX=${c && c.mainOverflowX} clippedExclInfo=${c && c.clippedExclInfo} trueClipped=${c && c.trueClipped} navLabel=${c && c.navLabelVisible} containers=${c && c.scrollContainers.length}`);
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(outDir, `${route}-${theme}-${w}x${h}.png`), Buffer.from(shot.result.data, 'base64'));
      }
      console.log(`done ${theme} ${w}x${h}`);
    }
  }
  fs.writeFileSync(path.join(outDir, 'census.json'), JSON.stringify(census, null, 2));
  for (const [w, h] of sizes) {
    const rows = census.filter((r) => r.size === `${w}x${h}`);
    console.log(`SIZE ${w}x${h}: captures=${rows.length} overflowScreens=${rows.filter((r) => r.mainOverflowX).length} trueClippedTotal=${rows.reduce((s, r) => s + (r.trueClipped || 0), 0)} clippedExclInfoTotal=${rows.reduce((s, r) => s + (r.clippedExclInfo || 0), 0)}`);
  }
  console.log(`PHASE2 DONE dir=${outDir} captures=${census.length}`);
  ws.close();
}
main().catch((e) => { console.log('FAILED:', e.message); }).finally(() => {
  try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
