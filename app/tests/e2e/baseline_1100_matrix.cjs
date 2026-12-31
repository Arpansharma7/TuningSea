'use strict';
/**
 * Phase 1 gate (owner condition 1): 1100x700 baseline matrix BEFORE any
 * foundation CSS/font changes. 1 size x 3 scales x 2 themes x 8 routes.
 * Writes PNGs + census JSON into app/out/phase0-baseline-1100/ (git-ignored).
 * Dev build only. Usage:
 *   node tests/e2e/baseline_1100_matrix.cjs [--out DIR] [--port N]
 * Census per capture: main-pane horizontal overflow, count of text elements
 * whose scrollWidth exceeds clientWidth (clipping risk), and worst offenders.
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
const port = Number(argValue('--port', '9244'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-baseline1100-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], { cwd: appRoot, env, stdio: ['ignore', logFd, logFd] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const outDir = path.resolve(argValue('--out', path.join(appRoot, 'out', 'phase0-baseline-1100')));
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
  const censusExpr = `(() => {
    const main = document.querySelector('main#view');
    const clipped = [];
    document.querySelectorAll('main#view *').forEach((el) => {
      if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
        const cs = getComputedStyle(el);
        const txt = (el.innerText || el.textContent || '').trim().slice(0, 60).replace(/\\s+/g, ' ');
        clipped.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 40), overflowX: cs.overflowX, sw: el.scrollWidth, cw: el.clientWidth, text: txt });
      }
    });
    clipped.sort((a, b) => (b.sw - b.cw) - (a.sw - a.cw));
    return {
      mainOverflowX: main ? main.scrollWidth > main.clientWidth + 1 : null,
      mainScrollW: main ? main.scrollWidth : null, mainClientW: main ? main.clientWidth : null,
      bodyScrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
      clippedCount: clipped.length, clippedTop: clipped.slice(0, 5),
      scrollContainers: [...document.querySelectorAll('*')].filter((el) => {
        const cs = getComputedStyle(el);
        return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
      }).map((el) => String(el.className || el.tagName).slice(0, 40)),
    };
  })()`;
  const census = [];
  for (const theme of ['dark', 'light']) {
    await evalJs(`window.TS.h.applyTheme('${theme}')`);
    await sleep(300);
    for (const [scaleName, dsf] of [['100', 1], ['125', 1.25], ['150', 1.5]]) {
      await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: dsf, mobile: false });
      await sleep(400);
      for (const route of Object.keys(markers)) {
        await evalJs(`window.TS.shell.navigate('${route}')`);
        await waitFor(markers[route], `${route} 1100x700 @${scaleName}%`, 30);
        await evalJs("document.querySelector('main#view')?.scrollTo(0,0)");
        await sleep(350);
        const c = await evalJs(censusExpr);
        const rec = { route, theme, size: '1100x700', scale: scaleName, ...c };
        census.push(rec);
        console.log(`CAP ${route} ${theme} @${scaleName}% mainOverflowX=${c && c.mainOverflowX} clipped=${c && c.clippedCount} scrollContainers=${c && c.scrollContainers.length}`);
        const shot = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(outDir, `${route}-${theme}-1100x700@${scaleName}.png`), Buffer.from(shot.result.data, 'base64'));
      }
      console.log(`done ${theme} 1100x700 @${scaleName}%`);
    }
  }
  fs.writeFileSync(path.join(outDir, 'census.json'), JSON.stringify(census, null, 2));
  const overflowScreens = census.filter((r) => r.mainOverflowX).length;
  const clippedScreens = census.filter((r) => r.clippedCount > 0).length;
  console.log(`BASELINE DONE dir=${outDir} captures=${census.length} mainOverflowScreens=${overflowScreens} screensWithClippedText=${clippedScreens}`);
  ws.close();
}
main().catch((e) => { console.log('FAILED:', e.message); }).finally(() => {
  try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
