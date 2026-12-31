'use strict';
/**
 * Frame acceptance measurements (CTL-FRAME-01): launch dev Electron, emulate
 * each viewport (incl. Windows-scaling DSF spot checks), and assert in the DOM:
 * sidebar flush left, main flush right, left/top gutters equal (within 1px,
 * measured to the scrollport padding box) with the right edge full-bleed
 * (no right padding; content covers to the scrollbar), single scroll container, no
 * horizontal overflow, no clipped headings, hero height clamp, and Projects
 * Next-step/Your-computer above the fold at 1920x1080 and 1366x768.
 *   node tests/e2e/frame_measure.cjs [--port N]
 * Exit code 1 when any assertion fails.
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
const port = Number(argValue('--port', '9261'));
const exe = path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-frame-'));
const env = { ...process.env, TS_DATA_DIR: dataDir };
delete env.VIRTUAL_ENV;
const logFd = fs.openSync(path.join(dataDir, 'electron-out.log'), 'w');
const proc = spawn(exe, [`--remote-debugging-port=${port}`, appRoot], { cwd: appRoot, env, stdio: ['ignore', logFd, logFd] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}
const near = (a, b) => Math.abs(a - b) <= 1;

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
  let id = 0;
  const pend = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id; pend.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evalJs = async (e, aw = false) => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: aw })).result?.result?.value;
  const waitFor = async (e, label, n = 45) => {
    for (let i = 0; i < n; i++) { if (await evalJs(e)) return true; await sleep(1000); }
    console.log('timeout', label);
    return false;
  };
  await send('Page.enable');
  await waitFor("typeof window.TS?.shell?.navigate === 'function'", 'boot');
  await sleep(1500);
  if (await evalJs("document.querySelector('#modal')?.open === true")) {
    await evalJs("document.querySelector('[data-action=\"first-run-use\"]')?.click()");
    for (let i = 0; i < 30; i++) {
      if (!(await evalJs("document.querySelector('#modal')?.open === true"))) break;
      await sleep(500);
    }
  }

  const markers = {
    projects: "document.body.innerText.includes('Your projects')",
    guided: "document.body.innerText.toLowerCase().includes('guided setup')",
    runs: "document.body.innerText.includes('New run')",
    data: "document.body.innerText.includes('Drop a file here')",
    models: "document.body.innerText.includes('approved models') || document.body.innerText.includes('Compatible with your computer')",
    evaluation: "document.body.innerText.includes('No trained model yet') || document.body.innerText.includes('Ask both models')",
    library: "document.body.innerText.includes('No saved models yet') || document.body.innerText.includes('Saved versions')",
    settings: "document.body.innerText.toLowerCase().includes('app preferences')",
  };

  const measureProjects = `(() => {
    const r = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
    const sidebar = document.querySelector('.sidebar');
    const main = document.querySelector('main#view');
    const cards = [...document.querySelectorAll('.page .card')];
    const hero = document.querySelector('.hero-wordmark-card');
    const byLabel = (txt) => cards.find((c) => [...c.querySelectorAll('.label')].some((l) => l.textContent.trim() === txt));
    const nextStep = byLabel('Next step');
    const computer = byLabel('Your computer');
    const cs = getComputedStyle(main);
    const pageHead = document.querySelector('.page-head');
    const scrollables = [...document.querySelectorAll('.app-shell *')].filter((el) => {
      const st = getComputedStyle(el);
      return (st.overflowY === 'auto' || st.overflowY === 'scroll') && st.display !== 'none' && el.getBoundingClientRect().width > 0;
    }).map((el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && el.className.baseVal === undefined ? '.' + String(el.className).split(' ')[0] : ''));
    return {
      innerW: window.innerWidth, innerH: window.innerHeight,
      sidebar: sidebar ? r(sidebar) : null,
      main: main ? { ...r(main), clientWidth: main.clientWidth, offsetWidth: main.offsetWidth, scrollWidth: main.scrollWidth, scrollTop: main.scrollTop, padL: parseFloat(cs.paddingLeft), padR: parseFloat(cs.paddingRight), padT: parseFloat(cs.paddingTop), padB: parseFloat(cs.paddingBottom) } : null,
      hero: hero ? r(hero) : null,
      pageHead: pageHead ? r(pageHead) : null,
      heroCollapsed: hero ? hero.classList.contains('hero-collapsed') : null,
      nextStep: nextStep ? r(nextStep) : null,
      computer: computer ? r(computer) : null,
      scrollables,
      docScrollWidth: document.documentElement.scrollWidth,
      clipped: [...document.querySelectorAll('.card h2, .page-head h1, .item-title')].filter((el) => el.scrollWidth > el.clientWidth + 1).length,
    };
  })()`;

  const sizes = [
    [1920, 1080, 1], [1366, 768, 1], [1100, 700, 1], [960, 600, 1], [2560, 1440, 1],
    [1536, 864, 1.25], [1280, 720, 1.5], [768, 480, 1.25],
  ];
  for (const [w, h, dsf] of sizes) {
    const tag = `${w}x${h}@${dsf}`;
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
    await evalJs("window.TS.shell.navigate('projects')");
    await waitFor(markers.projects, `projects ${tag}`, 30);
    await sleep(1200);
    await evalJs("document.querySelector('main#view')?.scrollTo(0,0)");
    await sleep(300);
    // Settle the .page enter animation (translateY 3px -> 0) so rects are
    // the settled layout, not a mid-animation frame.
    await evalJs("document.querySelector('.page')?.getAnimations().forEach((a) => { try { a.finish(); } catch { /* already finished */ } })");
    await sleep(100);
    await evalJs("document.querySelector('main#view')?.scrollTo(0,0)");
    await sleep(150);
    const m = await evalJs(measureProjects);
    if (!m || !m.main || !m.sidebar || !m.hero) { check(`${tag} measure available`, false, JSON.stringify(m)); continue; }
    const leftGutter = m.hero.left - m.sidebar.right;
    const rightGutter = (m.main.left + m.main.clientWidth) - m.hero.right;
    const topGutter = m.pageHead ? m.pageHead.top - m.main.top : m.hero.top - m.main.top;
    const reserve = m.main.offsetWidth - m.main.clientWidth;
    console.log(`MEASURE ${tag} inner=${m.innerW}x${m.innerH} sidebarL=${m.sidebar.left.toFixed(1)} mainR=${m.main.right.toFixed(1)} ` +
      `gutters L=${leftGutter.toFixed(1)} R(padbox)=${rightGutter.toFixed(1)} T=${topGutter.toFixed(1)} pads=${m.main.padL}/${m.main.padR}/${m.main.padT} ` +
      `scrollReserve=${reserve} heroH=${m.hero.height.toFixed(1)} scrollables=${m.scrollables.join(',')}`);
    check(`${tag} sidebar flush left (<=1px band)`, near(m.sidebar.left, 0), `left=${m.sidebar.left.toFixed(1)}`);
    check(`${tag} main flush right (<=1px band)`, near(m.main.right, m.innerW), `right=${m.main.right.toFixed(1)} innerW=${m.innerW}`);
    if (w >= 769) {
      check(`${tag} right gutter full-bleed (0)`, near(rightGutter, 0), `right=${rightGutter.toFixed(1)}`);
      check(`${tag} left==top gutter`, near(leftGutter, topGutter), `${leftGutter.toFixed(1)} vs ${topGutter.toFixed(1)}`);
    }
    check(`${tag} main padding L==T, R=0`, near(m.main.padL, m.main.padT) && near(m.main.padR, 0), `${m.main.padL}/${m.main.padR}/${m.main.padT}`);
    const expectHero = Math.min(240, Math.max(140, Math.round(m.innerH * 0.18)));
    check(`${tag} hero height clamp`, Math.abs(m.hero.height - expectHero) <= 2, `h=${m.hero.height.toFixed(1)} expect~${expectHero}`);
    check(`${tag} single scroll container (main#view)`, m.scrollables.length === 1 && m.scrollables[0].includes('main#view'), m.scrollables.join(','));
    check(`${tag} no horizontal overflow`, m.main.scrollWidth <= m.main.clientWidth + 1 && m.docScrollWidth <= m.innerW + 1, `main ${m.main.scrollWidth}/${m.main.clientWidth} doc ${m.docScrollWidth}/${m.innerW}`);
    check(`${tag} no clipped headings`, m.clipped === 0, `clipped=${m.clipped}`);
    if ((w === 1920 && h === 1080 && dsf === 1) || (w === 1366 && h === 768 && dsf === 1)) {
      const ns = m.nextStep, pc = m.computer;
      check(`${tag} Next step + Your computer above fold`, Boolean(ns && pc) && ns.bottom <= m.innerH && pc.bottom <= m.innerH && !m.heroCollapsed,
        ns && pc ? `nextBottom=${ns.bottom.toFixed(0)} pcBottom=${pc.bottom.toFixed(0)} innerH=${m.innerH} collapsed=${m.heroCollapsed}` : 'cards not found');
    }
    // No horizontal overflow on every other screen at this size.
    for (const route of ['guided', 'runs', 'data', 'models', 'evaluation', 'library', 'settings']) {
      await evalJs(`window.TS.shell.navigate('${route}')`);
      await waitFor(markers[route], `${route} ${tag}`, 30);
      await sleep(500);
      const ov = await evalJs(`(() => { const m = document.querySelector('main#view'); return m ? { sw: m.scrollWidth, cw: m.clientWidth } : null; })()`);
      check(`${tag} ${route} no h-overflow`, Boolean(ov) && ov.sw <= ov.cw + 1, ov ? `${ov.sw}/${ov.cw}` : 'no main');
    }
  }
  console.log(failures ? `RESULT ${failures} FAILURES` : 'RESULT ALL PASS');
  ws.close();
  if (failures) process.exitCode = 1;
}

main().catch((e) => { console.log('FAILED:', e.message); process.exitCode = 1; }).finally(() => {
  try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F']); } catch { /* gone */ }
  try { fs.closeSync(logFd); } catch { /* gone */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
