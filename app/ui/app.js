/* TuningSea desktop UI.
 *
 * Shell, routing and screen layout come from the original TuningSea design
 * system (its standalone web mock was merged in here and removed). The Status
 * screen (backend health, slice 0; Machine Sense check, slice 1) and the
 * Settings screen (data_directory, slice 1) are wired to real data through
 * the desktop bridge (window.tuningSea). Every other screen is layout without
 * data and hidden in the nav until the slice that builds it lands
 * (DESIGN.md §1/§8).
 * No mock data: all screen content arrives as arguments from real backend data.
 */
'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// localStorage holds the theme only — never app data (DESIGN §1).
function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  const toggle = $('#theme-toggle');
  if (toggle) {
    toggle.setAttribute('aria-pressed', String(t === 'light'));
    toggle.setAttribute('aria-label', t === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
    const label = $('#theme-label');
    if (label) label.textContent = t === 'light' ? 'Dark theme' : 'Light theme';
  }
  try { localStorage.setItem('tuningsea-theme', t); } catch { /* ignore */ }
}

function tickClock() {
  const el = $('#clock');
  if (el) el.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false });
}

function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 2400);
}

function openModal(html) {
  const content = $('#modal-content');
  const modal = $('#modal');
  if (!content || !modal) return;
  content.innerHTML = html;
  modal.showModal();
}

function closeModal() {
  const modal = $('#modal');
  if (modal) modal.close();
}

// --- shared layout helpers (DESIGN §1 keep-list) ---

function pageHead(section, title, copy, action = '') {
  return `<header class="page-head"><div><div class="eyebrow">${esc(section)}</div><h1>${esc(title)}</h1><p>${esc(copy)}</p></div>${action}</header>`;
}

function button(text, action, type = '') {
  return `<button class="button ${type}" data-action="${esc(action)}" type="button">${esc(text)}</button>`;
}

function meter(value, gradient = false, label = 'Progress') {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  return `<div class="meter ${gradient ? 'gradient' : ''}" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}"><i style="width:${v}%"></i></div>`;
}

function info(label, text) {
  return `<button class="info" type="button" aria-label="About ${esc(label)}" data-tooltip="${esc(text)}">i</button>`;
}

function statusText(status) {
  return ({
    'READY TO TRAIN': 'Ready',
    'DATASET REVIEW': 'Needs review',
    'COMPLETE': 'Done',
    'SETUP': 'Needs setup',
    'READY': 'Ready',
    'REVIEW': 'Needs review',
    'CLEAN': 'Ready',
    'ADJUSTMENTS': 'Needs small adjustments',
  })[status] || status;
}

function statusClass(status) {
  return status === 'COMPLETE' ? 'complete' : String(status).includes('NOT') ? 'blocked' : '';
}

function emptyState(title, copy, actionHtml = '') {
  return `<div class="empty-state"><div><h3>${esc(title)}</h3><p>${esc(copy)}</p>${actionHtml}</div></div>`;
}

function chart(values, options = {}) {
  const max = Math.max(...values), min = Math.min(...values);
  const points = values.map((v, i) => ({ x: 34 + i / (values.length - 1) * 548, y: 160 - (v - min) / (max - min || 1) * 125, v }));
  const pts = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  return `<figure class="chart-wrap"><svg class="chart" viewBox="0 0 600 190" role="img" aria-label="${esc(options.y || 'Value')} by ${esc(options.x || 'step')}"><g class="chart-grid"><path d="M34 35H582M34 77H582M34 119H582M34 160H582M171 20V160M308 20V160M445 20V160"/></g><polyline class="chart-line" points="${pts}"/>${points.map((p, i) => `<circle cx="${p.x}" cy="${p.y}" r="4" fill="transparent" tabindex="0"><title>${esc(options.x || 'Point')} ${i + 1}: ${esc(p.v)}</title></circle>`).join('')}<text class="chart-axis" x="34" y="182">${esc(options.x || '')}</text><text class="chart-axis" x="8" y="16">${esc(options.y || '')}</text></svg>${options.takeaway ? `<figcaption class="takeaway">${esc(options.takeaway)}</figcaption>` : ''}</figure>`;
}

// --- Status screen (Slices 0-1): real backend health + hardware via the desktop bridge ---

const GB = 1024 ** 3;

// Last real payloads. Re-visiting the screen renders them again without
// re-checking (and re-recording) hardware; "Check readiness now" re-measures.
let hardwareCache = null;
let preflightResult = null;

function gb(bytes) {
  return bytes == null ? 'n/a' : (bytes / GB).toFixed(1);
}

function messageScreen(title, bodyHtml) {
  return `<div class="grid"><section class="card span-12 message-screen">
    <div class="label">TuningSea Studio</div>
    <h1>${esc(title)}</h1>${bodyHtml}</section></div>`;
}

async function renderHealth() {
  const view = $('#view');
  const desktop = window.tuningSea;
  if (!view) return;
  if (!desktop) {
    view.innerHTML = messageScreen('Desktop bridge unavailable',
      '<p class="muted">This build must run inside the TuningSea desktop app.</p>');
    return;
  }
  // If the user navigated away while our IPC calls were in flight, this
  // render is stale: bail out instead of clobbering the current screen.
  const generation = renderGeneration;
  const stale = () => generation !== renderGeneration;
  try {
    const res = await desktop.health();
    if (stale()) return;
    if (res.status === 200 && res.data && res.data.status === 'ok') {
      const h = res.data;
      if (!hardwareCache) {
        const hwRes = await desktop.hardware();
        if (stale()) return;
        if (hwRes.status === 200 && hwRes.data && hwRes.data.machine_sense) {
          hardwareCache = hwRes.data;
        } else {
          const detail = hwRes.status && hwRes.status !== 200
            ? `The backend answered with status ${hwRes.status}.`
            : 'No hardware data came back.';
          view.innerHTML = `<div class="grid"><section class="card span-8 message-screen">
            <div class="label">TuningSea Studio</div>
            <h1>Backend ready</h1>
            <p class="muted">Local backend is running on this computer.</p>
            <div class="metric"><div class="row"><span>Service</span><span>${esc(h.service)}</span></div></div>
            <div class="metric"><div class="row"><span>App version</span><span>${esc(h.app_version)}</span></div></div>
            <div class="metric"><div class="row"><span>Bind</span><span>${esc(h.bind.host)} (localhost only)</span></div></div>
          </section>
          <section class="card"><div class="label">Your computer</div>
            <p class="muted">The hardware check failed. ${esc(detail)}</p>
            ${button('Check readiness now', 'preflight-check')}
          </section></div>`;
          if (hasRendered) view.focus({ preventScroll: true });
          hasRendered = true;
          return;
        }
      }
      view.innerHTML = `<div class="grid">
        <section class="card span-8 message-screen">
          <div class="label">TuningSea Studio</div>
          <h1>Backend ready</h1>
          <p class="muted">Local backend is running on this computer. This screen checks your computer; training starts in a later step.</p>
          <div class="metric"><div class="row"><span>Service</span><span>${esc(h.service)}</span></div></div>
          <div class="metric"><div class="row"><span>App version</span><span>${esc(h.app_version)}</span></div></div>
          <details class="details">
            <summary>Details</summary>
            <div class="metric"><div class="row"><span>Schema version</span><span>${esc(h.schema_version)}</span></div></div>
            <div class="metric"><div class="row"><span>PID</span><span>${esc(h.pid)}</span></div></div>
            <div class="metric"><div class="row"><span>Uptime</span><span>${esc(h.uptime_seconds)}s</span></div></div>
            <div class="metric"><div class="row"><span>Bind address</span><span>${esc(h.bind.host)} (localhost only)</span></div></div>
            <div class="metric"><div class="row"><span>Operating system</span><span>${esc(h.platform)}</span></div></div>
            <div class="metric"><div class="row"><span>Python</span><span>${esc(h.python)}</span></div></div>
          </details>
        </section>
        ${machineSense(hardwareCache, preflightResult)}
      </div>`;
    } else {
      view.innerHTML = messageScreen('Backend not ready',
        '<p class="muted">The local backend responded unexpectedly. Check local logs.</p>');
    }
  } catch (err) {
    if (stale()) return;
    const msg = err && err.message ? String(err.message) : 'unknown error';
    view.innerHTML = messageScreen("Can't reach local backend",
      `<p class="muted">TuningSea couldn't reach its local backend. The app tries to restart it automatically; if it stays down, restart it here or reopen the app.</p>
       ${button('Restart local backend', 'backend-retry')}
       <details><summary>Details</summary><pre>${esc(msg)}</pre></details>`);
  }
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

// "Check readiness now": fresh measurement (backend records it), then show the
// hardware-only blockers/warnings inline and refresh the card.
async function runPreflight() {
  const desktop = window.tuningSea;
  if (!desktop) return;
  const btn = $('[data-action="preflight-check"]');
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  const restoreBtn = () => { if (btn) { btn.disabled = false; btn.textContent = 'Check readiness now'; } };
  try {
    const pfRes = await desktop.preflight();
    if (pfRes.status !== 200 || !pfRes.data) {
      toast(`Readiness check failed (status ${pfRes.status}).`);
      restoreBtn();
      return;
    }
    preflightResult = pfRes.data;
    const hwRes = await desktop.hardware();
    if (hwRes.status === 200 && hwRes.data && hwRes.data.machine_sense) hardwareCache = hwRes.data;
    // Re-render whichever screen launched the check (Status or Settings both
    // show the Machine Sense card); never yank the user to Status.
    render(currentRoute);
    toast(pfRes.data.ok ? 'Readiness check complete.' : 'Readiness check found blockers.');
  } catch (err) {
    toast(`Readiness check failed: ${err && err.message ? err.message : 'unknown error'}`);
    restoreBtn();
  }
}

// "Restart local backend" (after main's bounded auto-restarts are exhausted):
// ask main to bring the backend back, then re-render the current screen.
async function retryBackend() {
  const desktop = window.tuningSea;
  if (!desktop) return;
  const btn = $('[data-action="backend-retry"]');
  if (btn) { btn.disabled = true; btn.textContent = 'Restarting…'; }
  try {
    await desktop.restartBackend();
    hardwareCache = null;
    preflightResult = null;
    settingsCache = null;
    render(currentRoute);
  } catch (err) {
    toast(`Couldn't restart the local backend: ${err && err.message ? err.message : 'unknown error'}`);
    if (btn) { btn.disabled = false; btn.textContent = 'Restart local backend'; }
  }
}

// --- Modes (DESIGN 1.2): Simple guided path + Advanced workspace, same API ---
// All Simple wording comes from strings.js (window.STRINGS.simple). Both modes
// call the same bridge methods and share every cache below; switching mode
// only changes presentation, never data.

const SIMPLE = (window.STRINGS && window.STRINGS.simple) || {};
let mode = 'simple';
let importResult = null;
let importError = null;
let selectedGoal = 0;

function stepBar(current) {
  const steps = SIMPLE.steps || [];
  const idx = steps.indexOf(current);
  return `<div class="stepbar" aria-label="Steps">${steps.map((label, i) => `<span class="${i === idx ? 'cur' : i < idx ? 'done' : ''}">${esc(label)}</span>`).join('')}</div>`;
}

function applyMode(next) {
  mode = next === 'advanced' ? 'advanced' : 'simple';
  document.body.dataset.mode = mode;
  const toggle = $('#mode-toggle');
  if (toggle) {
    toggle.textContent = mode === 'simple' ? (SIMPLE.modeToggleToAdvanced || 'Advanced') : (SIMPLE.modeToggleToSimple || 'Simple');
    toggle.setAttribute('aria-pressed', String(mode === 'advanced'));
    toggle.setAttribute('aria-label', mode === 'simple' ? 'Switch to Advanced mode' : 'Switch to Simple mode');
  }
}

async function setMode(next) {
  const target = next === 'advanced' ? 'advanced' : 'simple';
  applyMode(target);
  const desktop = window.tuningSea;
  if (desktop && typeof desktop.setMode === 'function') {
    try { await desktop.setMode(target); } catch { /* keep the mode for this session */ }
  }
  render(currentRoute);
}

async function initMode() {
  const desktop = window.tuningSea;
  if (desktop && typeof desktop.getSettings === 'function') {
    try {
      const res = await desktop.getSettings();
      if (res && res.status === 200 && res.data && res.data.mode) applyMode(res.data.mode);
      else applyMode('simple');
      return;
    } catch { /* bridge unavailable: default Simple, screens explain */ }
  }
  applyMode('simple');
}

function simpleErrorHtml() {
  if (!importError) return '';
  const text = (SIMPLE.errors && SIMPLE.errors[importError.code]) || SIMPLE.errorsTitle || 'Something went wrong';
  return `<div class="error-card" role="alert"><h2>${esc(SIMPLE.errorsTitle || 'Something went wrong')}</h2><p>${esc(text)}</p>${button(SIMPLE.errorRetry || 'Try again', 'data-retry')}</div>`;
}

function importSummaryHtml() {
  if (!importResult) return '';
  const r = importResult;
  const line = (tpl, vars) => Object.entries(vars).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), tpl);
  return `<div class="found-box" role="status">
    <p><strong>${esc(line(SIMPLE.foundExamples || 'We found {total} examples.', { total: r.total_examples }))}</strong></p>
    <p>${esc(line(SIMPLE.problemsLine || '{problems} had problems; we fixed {fixed}.', { problems: r.problems, fixed: r.fixed }))}</p>
    <p>${esc(line(SIMPLE.readyLine || '{usable} examples are ready to use.', { usable: r.usable }))}</p>
    ${r.small_data ? `<p><strong>${esc(SIMPLE.smallDataWarning || '')}</strong></p>` : ''}
  </div>
  ${button(SIMPLE.continueButton || 'Continue', 'simple-data-continue', 'big-action')}`;
}

async function runImport(path) {
  const desktop = window.tuningSea;
  if (!desktop || !path) return;
  importError = null;
  try {
    const res = await desktop.importDataset(path);
    if (res.status === 200 && res.data) { importResult = res.data; }
    else { importError = { code: (res.data && res.data.error && res.data.error.code) || 'invalid_file' }; }
  } catch { importError = { code: 'invalid_file' }; }
  render(currentRoute);
}

async function runExampleImport(busyBtn) {
  const desktop = window.tuningSea;
  if (!desktop) return;
  if (busyBtn) { busyBtn.disabled = true; busyBtn.textContent = SIMPLE.checking || 'Checking…'; }
  importError = null;
  try {
    const res = await desktop.exampleDataset();
    if (res.status === 200 && res.data) { importResult = res.data; }
    else { importError = { code: (res.data && res.data.error && res.data.error.code) || 'invalid_file' }; }
  } catch { importError = { code: 'invalid_file' }; }
  render(currentRoute);
}

async function downloadTemplate() {
  const desktop = window.tuningSea;
  if (!desktop) return;
  try {
    const res = await desktop.datasetTemplate();
    if (res.status !== 200 || typeof res.data !== 'string') { toast('Could not prepare the template. Try again.'); return; }
    const blob = new Blob([res.data], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'tuningsea-template.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch { toast('Could not prepare the template. Try again.'); }
}

function importControlsHtml() {
  return `<div class="dropzone simple-drop" id="dropzone" tabindex="0" role="button" aria-label="${esc(SIMPLE.dataDrop || '')}">
      ${esc(SIMPLE.dataDrop || '')}<br><span class="meta">${esc(SIMPLE.orBrowse || '')}</span>
    </div>
    <input type="file" id="data-file" accept=".csv,.json,.jsonl,.xlsx" hidden>
    <div class="field"><label for="data-path">${esc(SIMPLE.filePathLabel || 'File path')}</label><input id="data-path" type="text" placeholder="C:\\Users\\you\\questions.csv" autocomplete="off" spellcheck="false"></div>
    <div class="row" style="margin-top:12px"><span></span><span>${button(SIMPLE.checkFile || 'Check my file', 'data-import')} ${button(SIMPLE.exampleButton || 'Try with example data', 'data-example', 'ghost')}</span></div>
    <div style="margin-top:10px"><div class="meta">${esc(SIMPLE.goodExamples || '')}</div><div style="margin-top:8px">${button(SIMPLE.templateButton || 'Download a starter template', 'data-template', 'ghost small')}</div></div>`;
}

async function renderSimpleStatus() {
  const view = $('#view');
  const desktop = window.tuningSea;
  if (!view) return;
  if (!desktop) {
    view.innerHTML = `<div class="simple-screen">${stepBar('Your computer')}${messageScreen('Desktop bridge unavailable', '<p class="muted">This build must run inside the TuningSea desktop app.</p>')}</div>`;
    return;
  }
  const generation = renderGeneration;
  try {
    const res = await desktop.health();
    if (generation !== renderGeneration) return;
    if (res.status !== 200 || !res.data || res.data.status !== 'ok') throw new Error('backend not ready');
    const h = res.data;
    if (!hardwareCache) {
      const hwRes = await desktop.hardware();
      if (generation !== renderGeneration) return;
      if (hwRes.status === 200 && hwRes.data && hwRes.data.machine_sense) hardwareCache = hwRes.data;
    }
    if (!hardwareCache) {
      view.innerHTML = `<div class="simple-screen">${stepBar('Your computer')}<section class="card message-screen"><div class="label">${esc(SIMPLE.checkTitle || '')}</div><h1>${esc(SIMPLE.errorsTitle || 'Something went wrong')}</h1><p class="muted">${esc(SIMPLE.sentenceCannot || '')}</p>${button(SIMPLE.errorRetry || 'Try again', 'backend-retry')}</section></div>`;
    } else {
      const ms = hardwareCache.machine_sense;
      const gpu = hardwareCache.gpu;
      const ram = hardwareCache.ram;
      const disk = hardwareCache.disk.data_directory;
      const fitRows = ms.fit || [];
      const fitting = fitRows.filter((f) => f.fits);
      const largest = fitting[fitting.length - 1];
      const cleanName = (label) => String(label || '').replace(/\s*\(.*\)\s*$/, '').trim();
      let color = 'green';
      let sentence = SIMPLE.sentenceFit || '';
      if (ms.tier === 'low') { color = 'yellow'; sentence = SIMPLE.sentenceSlow || ''; }
      if (ms.tier === 'unsupported') { color = 'red'; sentence = SIMPLE.sentenceCannot || ''; }
      const offer = ms.tier === 'unsupported'
        ? (largest ? (SIMPLE.biggestThatFits || '').replace('{name}', cleanName(largest.label)) : (SIMPLE.evenSmallestNeedsCard || ''))
        : '';
      const specs = `${SIMPLE.graphicsMemory || 'Graphics memory'} ${gpu.present ? `${gb(gpu.vram_total_bytes)} GB` : 'n/a'} · ${SIMPLE.memory || 'Memory'} ${gb(ram.total_bytes)} GB · ${SIMPLE.freeStorage || 'Free storage'} ${gb(disk.free_bytes)} GB`;
      if (gpu.torch_available === false) {
        // No torch yet (packaged first run): this is setup, not a verdict.
        view.innerHTML = `<div class="simple-screen">${stepBar('Your computer')}
        <section class="card message-screen">
          <div class="label">${esc(SIMPLE.checkTitle || 'Your computer')}</div>
          <h1 class="simple-verdict"><span class="light-dot light-yellow" aria-hidden="true"></span>${esc(SIMPLE.gettingReadyTitle || 'Getting your computer ready')}</h1>
          <p>${esc(SIMPLE.gettingReadyBody || '')}</p>
          <p class="muted">${esc(specs)}</p>
          <div id="runtime-panel">${runtimePanel()}</div>
          <details class="details"><summary>${esc(SIMPLE.showDetails || 'Show technical details')}</summary>
            <div class="metric"><div class="row"><span>PID</span><span>${esc(h.pid)}</span></div></div>
            <div class="metric"><div class="row"><span>OS</span><span>${esc(h.platform)}</span></div></div>
            <div class="metric"><div class="row"><span>Python</span><span>${esc(h.python)}</span></div></div>
          </details>
        </section></div>`;
        if (hasRendered) view.focus({ preventScroll: true });
        hasRendered = true;
        return;
      }
      view.innerHTML = `<div class="simple-screen">${stepBar('Your computer')}
        <section class="card message-screen">
          <div class="label">${esc(SIMPLE.checkTitle || 'Your computer')}</div>
          <h1 class="simple-verdict"><span class="light-dot light-${color}" aria-hidden="true"></span>${esc(sentence)}</h1>
          ${offer ? `<p>${esc(offer)}</p>` : ''}
          <p class="muted">${esc(specs)}</p>
          ${ms.qlora && !ms.qlora.available ? `<div id="runtime-panel">${runtimePanel()}</div>` : ''}
          <details class="details"><summary>${esc(SIMPLE.showDetails || 'Show technical details')}</summary>
            <div class="metric"><div class="row"><span>PID</span><span>${esc(h.pid)}</span></div></div>
            <div class="metric"><div class="row"><span>Uptime</span><span>${esc(h.uptime_seconds)}s</span></div></div>
            <div class="metric"><div class="row"><span>Schema</span><span>${esc(h.schema_version)}</span></div></div>
            <div class="metric"><div class="row"><span>Bind</span><span>${esc(h.bind.host)}</span></div></div>
            <div class="metric"><div class="row"><span>OS</span><span>${esc(h.platform)}</span></div></div>
            <div class="metric"><div class="row"><span>Python</span><span>${esc(h.python)}</span></div></div>
          </details>
          ${button(SIMPLE.start || 'Start', 'simple-start', 'big-action')}
        </section></div>`;
    }
  } catch {
    if (generation !== renderGeneration) return;
    view.innerHTML = `<div class="simple-screen">${stepBar('Your computer')}${messageScreen("Can't reach local backend", `<p class="muted">${esc(SIMPLE.errorsTitle || 'Something went wrong')}</p>${button(SIMPLE.errorRetry || 'Try again', 'backend-retry')}`)}</div>`;
  }
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

function renderSimpleData() {
  const view = $('#view');
  if (!view) return;
  view.innerHTML = `<div class="simple-screen">${stepBar('Add data')}
    <section class="card">
      <div class="label">${esc(SIMPLE.steps[1] || 'Add data')}</div>
      <h1>${esc(SIMPLE.dataTitle || '')}</h1>
      <p class="muted">${esc(SIMPLE.dataBody || '')}</p>
      ${importControlsHtml()}
      ${simpleErrorHtml()}
      ${importSummaryHtml()}
    </section></div>`;
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

let modelState = null;
let goalConsent = false;
let goalRecommendation = null;
let modelQuantization = '4bit';

function modelPanelHtml() {
  const s = modelState || {};
  if (goalConsent && s.state !== 'downloading') {
    const size = goalRecommendation && goalRecommendation.model ? `${(goalRecommendation.model.size_bytes / GB).toFixed(1)} GB` : '';
    return `<div class="found-box" role="status"><p>${esc((SIMPLE.modelConsent || '').replace('{size}', size))}</p>
      <div class="row"><span></span><span>${button(SIMPLE.downloadModel || 'Download', 'goal-download', 'small')} ${button(SIMPLE.modelCancel || 'Cancel download', 'goal-cancel-consent', 'ghost small')}</span></div></div>`;
  }
  if (s.state === 'downloading') {
    return `<div class="found-box" role="status"><p>${esc((SIMPLE.downloadingModel || 'Downloading…').replace('{percent}', String(s.percent || 0)))}</p>
      ${meter(s.percent || 0, true, `Download progress: ${s.percent || 0}%`)}
      <div class="row"><span class="meta">${esc(s.message || '')}</span>${button(SIMPLE.modelCancel || 'Cancel download', 'model-cancel', 'ghost small')}</div></div>`;
  }
  if (s.state === 'ready') return `<div class="found-box" role="status"><p><strong>${esc(SIMPLE.modelReady || '')}</strong></p></div>`;
  if (s.state) return `<div class="found-box" role="alert"><p><strong>${esc(SIMPLE.errorsTitle || 'Something went wrong')}</strong></p><p>${esc(s.message || '')}</p>${button(SIMPLE.errorRetry || 'Try again', 'goal-continue')}</div>`;
  return '';
}

function updateModelPanels() {
  $$('#model-panel, #goal-model-panel').forEach((el) => { el.innerHTML = modelPanelHtml(); });
}

function pollModelDownload() {
  clearTimeout(pollModelDownload.timer);
  const tick = async () => {
    try {
      const res = await window.tuningSea.modelDownloadStatus();
      modelState = res.data;
      updateModelPanels();
      if (modelState && ['downloading'].includes(modelState.state)) {
        pollModelDownload.timer = setTimeout(tick, 1000);
        return;
      }
      if (modelState && modelState.state === 'ready') {
        goalConsent = false;
        if (currentRoute === 'models') render(currentRoute);
      }
    } catch { /* backend restarting */ }
  };
  pollModelDownload.timer = setTimeout(tick, 1000);
}

async function startModelDownload(repoId) {
  const desktop = window.tuningSea;
  if (!desktop) return;
  try {
    const res = await desktop.downloadModel(repoId, modelQuantization);
    modelState = res.data;
    goalConsent = false;
    updateModelPanels();
    pollModelDownload();
  } catch (err) {
    toast(`Couldn't start the download: ${err && err.message ? err.message : 'unknown error'}`);
  }
}

async function renderSimpleGoal() {
  const view = $('#view');
  const desktop = window.tuningSea;
  if (!view) return;
  const generation = renderGeneration;
  if (desktop && !hardwareCache) {
    try {
      const hwRes = await desktop.hardware();
      if (generation !== renderGeneration) return;
      if (hwRes.status === 200 && hwRes.data && hwRes.data.machine_sense) hardwareCache = hwRes.data;
    } catch { /* recommendation stays empty; screen explains below */ }
  }
  if (!goalRecommendation && desktop && hardwareCache) {
    try {
      const ms = hardwareCache.machine_sense;
      const vramGb = hardwareCache.gpu && hardwareCache.gpu.vram_total_bytes != null
        ? hardwareCache.gpu.vram_total_bytes / GB : null;
      const res = await desktop.recommendModels(ms.tier, vramGb);
      if (generation !== renderGeneration) return;
      if (res.status === 200 && res.data) goalRecommendation = res.data;
    } catch { /* ignore */ }
  }
  if (generation !== renderGeneration) return;
  const goals = SIMPLE.goals || [];
  const rec = goalRecommendation;
  const modelLine = rec && rec.model
    ? `<p>${esc((SIMPLE.goalModelLine || '').replace('{params}', String(rec.model.params_b)))}</p>
       ${rec.estimated ? `<p class="meta">${esc(SIMPLE.goalEstimated || '')}</p>` : ''}`
    : `<p>${esc(SIMPLE.evenSmallestNeedsCard || '')}</p>`;
  view.innerHTML = `<div class="simple-screen">${stepBar('Pick goal')}
    <section class="card">
      <div class="label">${esc(SIMPLE.steps[2] || 'Pick goal')}</div>
      <h1>${esc(SIMPLE.goalTitle || '')}</h1>
      ${goals.map((g, i) => `<button class="goal-option ${i === selectedGoal ? 'sel' : ''}" data-action="simple-goal" data-goal="${i}" aria-pressed="${i === selectedGoal}" type="button">${esc(g)}</button>`).join('')}
      <p class="muted">${esc(SIMPLE.goalNote || '')}</p>
      ${modelLine}
      <div id="goal-model-panel">${modelPanelHtml()}</div>
      ${rec && rec.model ? button(SIMPLE.continueButton || 'Continue', 'goal-continue', 'big-action') : `<button class="button big-action" type="button" disabled>${esc(SIMPLE.continueButton || 'Continue')}</button>`}
      ${modelState && modelState.state === 'ready' ? `<p class="meta">${esc(SIMPLE.goalLater || '')}</p>` : ''}
    </section></div>`;
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

async function renderAdvancedModels() {
  const view = $('#view');
  const desktop = window.tuningSea;
  if (!view) return;
  if (!desktop) {
    view.innerHTML = messageScreen('Desktop bridge unavailable', '<p class="muted">This build must run inside the TuningSea desktop app.</p>');
    return;
  }
  const generation = renderGeneration;
  let catalog = [];
  try {
    const res = await desktop.models();
    if (generation !== renderGeneration) return;
    if (res.status === 200 && res.data) catalog = res.data.models || [];
  } catch { /* rows stay empty with the note below */ }
  if (!hardwareCache) {
    try {
      const hwRes = await desktop.hardware();
      if (generation !== renderGeneration) return;
      if (hwRes.status === 200 && hwRes.data && hwRes.data.machine_sense) hardwareCache = hwRes.data;
    } catch { /* fits unknown */ }
  }
  if (!goalRecommendation && hardwareCache) {
    try {
      const ms = hardwareCache.machine_sense;
      const vramGb = hardwareCache.gpu && hardwareCache.gpu.vram_total_bytes != null
        ? hardwareCache.gpu.vram_total_bytes / GB : null;
      const res = await desktop.recommendModels(ms.tier, vramGb);
      if (generation !== renderGeneration) return;
      if (res.status === 200 && res.data) goalRecommendation = res.data;
    } catch { /* ignore */ }
  }
  if (generation !== renderGeneration) return;
  const fits = goalRecommendation ? goalRecommendation.fits : {};
  const rows = catalog.map((m) => `<div class="model-row">
      <div><div class="item-title">${esc(m.display_name)}</div><div class="meta">${esc(m.id)}</div><div class="muted">${m.params_b}B · ${(m.size_bytes / GB).toFixed(1)} GB · ~${m.est_4bit_gb} GB at 4-bit</div></div>
      <div><span class="label">License</span><div>${esc(m.license)}</div><div class="meta">template ${esc(m.template)}${m.gated ? ' · gated' : ''}</div></div>
      <div><span class="status ${fits[m.id] ? 'complete' : ''}">${fits[m.id] ? 'Estimated to fit' : 'Too big for this computer'}</span></div>
      ${button('Download', `model-download:${m.id}`, 'small')}
    </div>`).join('');
  view.innerHTML = `<div class="page">
    ${pageHead('Choose a base model', 'Models', 'Only approved models are listed. Fit is estimated from measured hardware and stays estimated until a real run confirms it.')}
    <div class="grid">
      <section class="card span-12">
        <div class="card-head"><div><div class="label">Approved models</div><h2>${catalog.length} models</h2></div><span class="pill">Stored locally</span></div>
        <div class="field" style="max-width:320px;margin-bottom:12px"><label for="model-quant">Quantization (applies when training starts)</label>
          <select id="model-quant">
            <option value="4bit" ${modelQuantization === '4bit' ? 'selected' : ''}>4-bit (memory-saving, recommended)</option>
            <option value="8bit" ${modelQuantization === '8bit' ? 'selected' : ''}>8-bit (needs about twice the graphics memory)</option>
            <option value="none" ${modelQuantization === 'none' ? 'selected' : ''}>None (full precision, needs the most memory)</option>
          </select></div>
        <div class="meta">Warning: the download always fetches the original weights; quantization is applied when training loads the model. 8-bit and full precision need much more graphics memory than the estimates above.</div>
        <div id="model-panel">${modelPanelHtml()}</div>
        ${rows || '<p class="muted">No models available. Check the local backend.</p>'}
        <div class="meta">Downloads are resumable and verified against the catalog. Gated models need a Hugging Face token (Settings → Hugging Face token); the token is stored in the OS secure store and never logged.</div>
      </section>
    </div></div>`;
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

let trainJob = null;
let trainTimer = null;
let trainBatteryNote = '';

function trainPanelHtml() {
  const job = trainJob;
  if (!job) return '';
  if (job.status === 'running' || job.status === 'starting') {
    const pct = job.total_steps ? Math.round((job.current_step || 0) * 100 / job.total_steps) : 0;
    const eta = job.eta_minutes != null ? (SIMPLE.trainMinutesLeft || '').replace('{n}', String(Math.ceil(job.eta_minutes))) : (SIMPLE.trainWorking || '');
    return `<div class="found-box" role="status">
      <p><strong>${esc(eta)}</strong></p><p>${esc(SIMPLE.trainWorking || '')}</p>
      ${meter(pct, true, `Learning progress: ${pct}%`)}
      ${trainBatteryNote ? `<p class="meta"><strong>${esc(trainBatteryNote)}</strong></p>` : ''}
      <div class="row"><span></span>${button(SIMPLE.trainPause || 'Pause', 'train-pause', 'small')}</div></div>`;
  }
  if (job.status === 'paused' || job.status === 'interrupted' || job.status === 'stopped') {
    return `<div class="found-box" role="status"><p>${esc(job.error_plain || SIMPLE.trainWorking || '')}</p>
      ${button(SIMPLE.trainResume || 'Continue training', 'train-resume', 'big-action')}</div>`;
  }
  if (job.status === 'failed') {
    return `<div class="error-card" role="alert"><h2>${esc(SIMPLE.errorsTitle || 'Something went wrong')}</h2>
      <p>${esc(job.error_plain || '')}</p>${button(SIMPLE.errorRetry || 'Try again', 'train-start', 'big-action')}</div>`;
  }
  if (job.status === 'completed') {
    return `<div class="found-box" role="status"><p><strong>${esc(SIMPLE.trainDone || '')}</strong></p>
      ${button(SIMPLE.trainTryIt || 'Try it', 'simple-goto-try', 'big-action')}</div>`;
  }
  return '';
}

function pollTrain() {
  clearTimeout(trainTimer);
  const tick = async () => {
    try {
      const res = await window.tuningSea.trainingJobs();
      const jobs = (res.data && res.data.jobs) || [];
      if (jobs.length) {
        const fresh = await window.tuningSea.trainingJob(jobs[0].id);
        if (fresh.status === 200 && fresh.data) trainJob = fresh.data;
      }
      const panel = $('#train-panel');
      if (panel) panel.innerHTML = trainPanelHtml();
      const advPanel = $('#adv-train-panel');
      if (advPanel && trainJob) advPanel.innerHTML = advancedJobHtml(trainJob);
      const terminal = trainJob && ['completed', 'failed', 'paused', 'stopped', 'interrupted'].includes(trainJob.status);
      if (terminal) window.tuningSea.setPowerSave(false).catch(() => {});
      if (trainJob && ['running', 'starting'].includes(trainJob.status)) {
        trainTimer = setTimeout(tick, 2000);
      }
    } catch { /* backend restarting: stop polling */ }
  };
  trainTimer = setTimeout(tick, 1500);
}

async function startTrainingFlow() {
  const desktop = window.tuningSea;
  if (!desktop) return;
  const errEl = $('#train-error');
  try {
    const statusRes = await desktop.modelDownloadStatus();
    const installed = (statusRes.data && statusRes.data.installed) || {};
    const repoId = Object.keys(installed).find((k) => installed[k].downloaded);
    if (!repoId) { if (errEl) errEl.innerHTML = `<p>${esc(SIMPLE.trainNeedModel || '')}</p>`; return; }
    const stem = importResult ? String(importResult.file_name || '').replace(/\.[^.]+$/, '') : '';
    if (!stem) { if (errEl) errEl.innerHTML = `<p>${esc(SIMPLE.trainNeedData || '')}</p>`; return; }
    const tier = hardwareCache && hardwareCache.machine_sense ? hardwareCache.machine_sense.tier : 'low';
    const res = await desktop.startTraining({ repo_id: repoId, dataset_stem: stem, tier, overrides: {} });
    if (res.status !== 200) {
      const msg = (res.data && res.data.error && res.data.error.message) || SIMPLE.errorsTitle || 'Something went wrong';
      if (errEl) errEl.innerHTML = `<p><strong>${esc(SIMPLE.errorsTitle || '')}</strong> ${esc(msg)}</p>`;
      return;
    }
    trainJob = res.data;
    desktop.setPowerSave(true).catch(() => {});
    try {
      const bat = await desktop.battery();
      trainBatteryNote = bat && bat.level != null && bat.level < 0.3 && bat.onBattery ? (SIMPLE.batteryWarning || '') : '';
    } catch { trainBatteryNote = ''; }
    render(currentRoute);
    pollTrain();
  } catch (err) {
    if (errEl) errEl.innerHTML = `<p><strong>${esc(SIMPLE.errorsTitle || '')}</strong> ${esc(err && err.message ? err.message : '')}</p>`;
  }
}

async function renderSimpleTrain() {
  const view = $('#view');
  const desktop = window.tuningSea;
  if (!view) return;
  let downloadedRepo = null;
  if (desktop) {
    try {
      const st = await desktop.modelDownloadStatus();
      const installed = (st.data && st.data.installed) || {};
      downloadedRepo = Object.keys(installed).find((k) => installed[k].downloaded) || null;
      if (!trainJob) {
        const jobsRes = await desktop.trainingJobs();
        const jobs = (jobsRes.data && jobsRes.data.jobs) || [];
        if (jobs.length) {
          const fresh = await desktop.trainingJob(jobs[0].id);
          if (fresh.status === 200) trainJob = fresh.data;
        }
      }
    } catch { /* backend restarting */ }
  }
  const downloading = modelState && modelState.state === 'downloading';
  const running = trainJob && ['running', 'starting'].includes(trainJob.status);
  const canStart = downloadedRepo && importResult && !running && !(trainJob && trainJob.status === 'completed');
  view.innerHTML = `<div class="simple-screen">${stepBar('Train')}
    <section class="card"><div class="label">Train</div><h1>${esc(SIMPLE.trainHeading || 'Train your model')}</h1>
    <div id="train-panel">${trainPanelHtml()}</div>
    <div id="train-error"></div>
    ${downloading ? `<div id="model-panel">${modelPanelHtml()}</div>` : ''}
    ${!trainJob || ['failed'].includes(trainJob && trainJob.status) ? `
      ${downloadedRepo && importResult ? `<p class="muted">${esc(SIMPLE.trainReadyNote || '')}</p>` : ''}
      ${!downloadedRepo ? `<p>${esc(SIMPLE.trainNeedModel || '')}</p>` : ''}
      ${!importResult ? `<p>${esc(SIMPLE.trainNeedData || '')}</p>` : ''}
      <button class="button big-action" data-action="train-start" type="button" ${canStart ? '' : 'disabled'}>${esc(SIMPLE.trainStart || 'Start training')}</button>` : ''}
    </section></div>`;
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
  if (running) pollTrain();
}

function renderSimpleNote(step, title, body) {
  const view = $('#view');
  if (!view) return;
  view.innerHTML = `<div class="simple-screen">${stepBar(step)}
    <section class="card"><div class="label">${esc(step)}</div><h1>${esc(title)}</h1><p class="muted">${esc(body)}</p>
    ${button(SIMPLE.backToData || 'Back to your examples', 'simple-back-data', 'big-action')}</section></div>`;
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

async function renderSimpleSave() {
  const view = $('#view');
  if (!view) return;
  let where = 'your storage folder';
  try {
    if (!settingsCache) {
      const res = await window.tuningSea.getSettings();
      if (res.status === 200 && res.data) settingsCache = { data_directory: res.data.data_directory, updated_at: res.data.updated_at || null };
    }
    if (settingsCache) where = settingsCache.data_directory;
  } catch { /* keep the generic wording */ }
  view.innerHTML = `<div class="simple-screen">${stepBar('Save')}
    <section class="card"><div class="label">${esc(SIMPLE.steps[5] || 'Save')}</div><h1>${esc(SIMPLE.saveTitle || '')}</h1>
    <p class="muted">${esc(SIMPLE.saveBody || '')}</p><p class="meta">${esc(where)}</p>
    ${button(SIMPLE.backToData || 'Back to your examples', 'simple-back-data', 'big-action')}</section></div>`;
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

function advancedJobHtml(job) {
  if (!job) return '<p class="muted">No training runs yet.</p>';
  const losses = (job.losses || []).map((l) => Number(l.loss)).filter((v) => Number.isFinite(v));
  const pct = job.total_steps ? Math.round((job.current_step || 0) * 100 / job.total_steps) : 0;
  const controls = [];
  if (['running', 'starting'].includes(job.status)) {
    controls.push(button('Pause', 'train-pause', 'ghost small'), button('Stop', 'train-stop', 'danger small'));
  }
  if (['paused', 'stopped', 'interrupted', 'failed'].includes(job.status)) {
    controls.push(button('Resume from saved progress', 'train-resume', 'small'));
  }
  const gpu = hardwareCache && hardwareCache.gpu ? hardwareCache.gpu : null;
  return `<div class="card-head"><div><div class="label">Run #${esc(job.id)} · ${esc(job.status)}</div><h2>${esc(job.repo_id)}</h2></div><div class="big">${pct}%</div></div>
    <div class="label">Training · step ${esc(job.current_step || 0)} of ${esc(job.total_steps || 0)}${job.eta_minutes != null ? ` · about ${esc(job.eta_minutes)} min left` : ''}</div>
    ${meter(pct, true, `Training progress: ${pct}%`)}
    <div class="row"><span class="status ${job.status === 'completed' ? 'complete' : ''}">${esc(job.status)}</span><span>${controls.join(' ')}</span></div>
    ${job.error_plain ? `<p class="meta"><strong>${esc(job.error_code || 'failed')}:</strong> ${esc(job.error_plain)}</p>` : ''}
    <div class="metric"><div class="row"><span>Dataset</span><span>${esc(job.dataset_stem)}</span></div></div>
    <div class="metric"><div class="row"><span>Preset</span><span>${esc(job.quantization)} · cutoff ${esc(job.preset.cutoff_len)} · lr ${esc(job.preset.learning_rate)} · epochs ${esc(job.preset.epochs)}</span></div></div>
    ${gpu ? `<div class="metric"><div class="row"><span>Graphics memory (VRAM)</span><span>${gpu.vram_free_bytes != null ? `${gb(gpu.vram_total_bytes - gpu.vram_free_bytes)} / ${gb(gpu.vram_total_bytes)} GB used` : 'n/a'}</span></div></div>` : ''}
    ${losses.length > 1 ? `<div class="label" style="margin-top:10px">Training loss</div>${chart(losses, { x: 'Training updates', y: 'Loss' })}` : ''}
    <details class="details"><summary>Logs</summary><pre class="log">${esc((job.log_tail || []).join('\n'))}</pre></details>
    <div class="meta">Output: ${esc(job.output_dir)} · Resume uses the latest checkpoint in this folder.</div>`;
}

async function renderAdvancedRuns() {
  const view = $('#view');
  const desktop = window.tuningSea;
  if (!view) return;
  if (!desktop) {
    view.innerHTML = messageScreen('Desktop bridge unavailable', '<p class="muted">This build must run inside the TuningSea desktop app.</p>');
    return;
  }
  const generation = renderGeneration;
  let catalog = [];
  let jobs = [];
  try {
    const catRes = await desktop.models();
    if (generation !== renderGeneration) return;
    if (catRes.status === 200 && catRes.data) catalog = catRes.data.models || [];
    const jobsRes = await desktop.trainingJobs();
    if (generation !== renderGeneration) return;
    jobs = (jobsRes.data && jobsRes.data.jobs) || [];
    if (jobs.length && (!trainJob || trainJob.id === jobs[0].id)) {
      const fresh = await desktop.trainingJob(jobs[0].id);
      if (generation !== renderGeneration) return;
      if (fresh.status === 200) trainJob = fresh.data;
    }
    if (!hardwareCache) {
      const hwRes = await desktop.hardware();
      if (generation !== renderGeneration) return;
      if (hwRes.status === 200 && hwRes.data && hwRes.data.machine_sense) hardwareCache = hwRes.data;
    }
  } catch { /* panels below explain */ }
  if (generation !== renderGeneration) return;
  const tier = hardwareCache && hardwareCache.machine_sense ? hardwareCache.machine_sense.tier : 'low';
  const stem = importResult ? String(importResult.file_name || '').replace(/\.[^.]+$/, '') : '';
  if (!modelState) {
    try {
      const st = await desktop.modelDownloadStatus();
      if (generation !== renderGeneration) return;
      if (st.status === 200) modelState = st.data;
    } catch { /* installed unknown */ }
  }
  const installedMap = (modelState && modelState.installed) || {};
  const firstDownloaded = catalog.find((m) => installedMap[m.id] && installedMap[m.id].downloaded);
  const options = catalog.map((m) => {
    const dl = installedMap[m.id] && installedMap[m.id].downloaded;
    const selected = firstDownloaded && m.id === firstDownloaded.id;
    return `<option value="${esc(m.id)}" ${dl ? '' : 'disabled'} ${selected ? 'selected' : ''}>${esc(m.display_name)} (${(m.size_bytes / GB).toFixed(1)} GB)${dl ? '' : ' — not downloaded'}</option>`;
  }).join('');
  view.innerHTML = `<div class="page">
    ${pageHead('Training', 'Runs', 'Follow active training, review saved recovery points, and pause safely when needed.')}
    <div class="grid">
      <section class="card span-8">
        <div class="card-head"><div><div class="label">Start training</div><h2>New run</h2></div></div>
        <div class="field"><label for="train-repo">Model (downloaded models only)</label><select id="train-repo">${options || '<option value="">No models available</option>'}</select></div>
        ${firstDownloaded ? '' : '<div class="meta">No model downloaded yet — download one in Models first, then it appears here.</div>'}
        <div class="field" style="margin-top:10px"><label for="train-stem">Dataset name (from Add data)</label><input id="train-stem" type="text" value="${esc(stem)}" autocomplete="off" spellcheck="false"></div>
        <div class="field" style="margin-top:10px"><label for="train-tier">Computer level (preset)</label><select id="train-tier">
          ${['low', 'medium', 'high', 'unsupported'].map((t) => `<option value="${t}" ${t === tier ? 'selected' : ''}>${t}</option>`).join('')}
        </select></div>
        <div class="field" style="margin-top:10px"><label for="train-quant">Memory-saving mode</label><select id="train-quant">
          <option value="4bit">4-bit (recommended)</option><option value="8bit">8-bit (more graphics memory)</option><option value="none">None (most memory)</option>
        </select></div>
        <div class="meta">Settings come from presets for your computer level. Changing memory-saving mode, rounds, speed, or text length uses validated preset values only — anything else is rejected with a plain explanation.</div>
        <div id="train-error" class="meta" role="alert"></div>
        <div style="margin-top:12px">${button('Start training', 'train-start-advanced')}</div>
      </section>
      <section class="card span-8" id="adv-train-panel">${advancedJobHtml(trainJob)}</section>
      <section class="card"><div class="label">Past runs</div>
        ${jobs.length ? jobs.map((j) => `<div class="project-row"><div><div class="item-title">#${esc(j.id)} ${esc(j.repo_id)}</div><div class="meta">${esc(j.dataset_stem)} · ${esc(j.tier)} · ${esc(j.quantization)}</div></div><div><span class="status ${j.status === 'completed' ? 'complete' : ''}">${esc(j.status)}</span></div><span></span><span></span></div>`).join('') : '<p class="muted">No runs yet.</p>'}
      </section>
    </div></div>`;
  if (trainJob && ['running', 'starting'].includes(trainJob.status)) pollTrain();
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

function renderAdvancedData() {
  const view = $('#view');
  if (!view) return;
  const r = importResult;
  const preview = r && r.preview && r.preview.length
    ? `<section class="card span-12"><div class="label">Preview</div>${r.preview.map((p) => `<div class="project-row"><div><div class="item-title">${esc(p.question)}</div></div><div class="muted">${esc(p.answer)}</div><span></span><span></span></div>`).join('')}</section>`
    : '';
  const summary = r ? `<section class="card span-12">
      <div class="card-head"><div><div class="label">Imported</div><h2>${esc(r.file_name)}</h2></div><span class="pill">${r.usable} ready</span></div>
      <div class="metric"><div class="row"><span>Examples found</span><span>${r.total_examples}</span></div></div>
      <div class="metric"><div class="row"><span>Problems</span><span>${r.problems} (empty ${r.empty_skipped} · duplicates removed ${r.duplicates_removed} · conflicting ${r.conflicting})</span></div></div>
      <div class="metric"><div class="row"><span>Columns</span><span>${esc(r.columns.question)} → ${esc(r.columns.answer)}</span></div></div>
      <div class="metric"><div class="row"><span>Splits</span><span>train ${r.splits.train} · validation ${r.splits.validation} · held-out ${r.splits.held_out}</span></div></div>
      <div class="meta">Split rule: ${esc(r.split_rule)}</div>
      ${r.small_data ? '<div class="meta"><strong>Too few examples; results may be poor.</strong></div>' : ''}
      <div class="meta">Duplicate questions with different answers: the first answer wins; later ones are skipped and counted above.${r.conflict_example ? ` Example — kept: “${esc(r.conflict_example.kept_answer)}”; skipped: “${esc(r.conflict_example.skipped_answer)}” (question: ${esc(r.conflict_example.question)}).` : ''}</div>
      <div class="metric"><div class="row"><span>Encoding</span><span>${esc(r.encoding)}</span></div></div>
      <div class="meta">Saved to ${esc(r.output_path)} · registered in ${esc(r.info_path)}. Your original file is untouched.</div>
    </section>` : '';
  view.innerHTML = `<div class="page">
    ${pageHead('Training data', 'Data', 'Add examples for the behavior you want your model to learn. TuningSea checks each file before making changes.')}
    <div class="grid">
      <section class="card span-8"><div class="label">Import a file</div>
        ${importControlsHtml()}
        ${simpleErrorHtml()}
        <div class="meta">Your original file is kept untouched. Cleaned rows are written as Alpaca JSONL with a reproducible train/validation/held-out split.</div>
      </section>
      ${summary}
      ${preview}
    </div></div>`;
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

// --- Runtime install (packaging spike): heavy parts download on first use ---
// Real progress from GET /v1/system/runtime; no fake percentages.

let runtimeState = null;
let runtimeConsent = null; // { total } while asking the user before downloading

function runtimeSize(bytes) {
  return bytes ? `${(bytes / GB).toFixed(2)} GB` : 'an unknown amount';
}

function runtimeLine() {
  const state = runtimeState || {};
  switch (state.state) {
    case 'downloading': return `Downloading ${state.package || 'support'}… ${state.percent || 0}%`;
    case 'installing': return 'Installing…';
    case 'ready': return 'Installed. Run the check again.';
    default: return state.message || '';
  }
}

function runtimePanel() {
  const state = runtimeState || {};
  const busy = ['downloading', 'installing'].includes(state.state);
  if (runtimeConsent && !busy) {
    // Consent before any network use: size and internet requirement, or cancel.
    return `<div class="meta">This downloads about ${runtimeSize(runtimeConsent.total)} and needs internet.</div>
      <div class="row"><span></span><span>${button('Download', 'runtime-confirm', 'small')} ${button('Cancel', 'runtime-cancel', 'ghost small')}</span></div>`;
  }
  if (busy) {
    return `<div class="meta">${runtimeLine()}</div>${meter(state.percent || 0, true, `Download progress: ${state.percent || 0}%`)}
      <div class="row"><span></span>${button('Cancel download', 'runtime-stop', 'ghost small')}</div>`;
  }
  const retry = ['error', 'offline', 'no_disk', 'cancelled'].includes(state.state);
  const hideButton = state.state === 'driver_too_old' || state.state === 'ready';
  return `<div class="row"><span class="meta">${runtimeLine()}</span>${hideButton ? '' : button(retry ? 'Retry install' : 'Install 4-bit support', 'runtime-install', 'small')}</div>`;
}

function updateRuntimeStatus() {
  const panel = $('#runtime-panel');
  if (panel) panel.innerHTML = runtimePanel();
}

async function promptRuntimeInstall() {
  const desktop = window.tuningSea;
  if (!desktop) return;
  try {
    const res = await desktop.runtime();
    runtimeState = res.data;
    const plan = runtimeState && runtimeState.plan ? runtimeState.plan : {};
    if (plan.blocked) { toast(plan.variant.message); return; }
    runtimeConsent = { total: plan.total_bytes };
    updateRuntimeStatus();
  } catch (err) {
    toast(`Couldn't check what to download: ${err && err.message ? err.message : 'unknown error'}`);
  }
}

function pollRuntime() {
  clearTimeout(pollRuntime.timer);
  const tick = async () => {
    try {
      const res = await window.tuningSea.runtime();
      runtimeState = res.data;
      updateRuntimeStatus();
      if (runtimeState && ['downloading', 'installing'].includes(runtimeState.state)) {
        pollRuntime.timer = setTimeout(tick, 1000);
        return;
      }
      if (runtimeState && runtimeState.state === 'ready') {
        hardwareCache = null;
        toast('4-bit support installed.');
        render(currentRoute);
      }
    } catch { /* backend restarting: stop polling */ }
  };
  pollRuntime.timer = setTimeout(tick, 1000);
}

async function installRuntime() {
  const desktop = window.tuningSea;
  if (!desktop) return;
  runtimeConsent = null;
  try {
    const res = await desktop.installRuntime(['bitsandbytes']);
    runtimeState = res.data;
    updateRuntimeStatus();
    pollRuntime();
  } catch (err) {
    toast(`Couldn't start the install: ${err && err.message ? err.message : 'unknown error'}`);
  }
}

async function cancelRuntimeDownload() {
  const desktop = window.tuningSea;
  if (!desktop) return;
  try {
    const res = await desktop.cancelRuntime();
    runtimeState = res.data;
    updateRuntimeStatus();
  } catch { /* backend restarting: nothing to cancel */ }
}

// --- Machine Sense card (slice 1): measured payload from GET /v1/system/hardware ---

function machineSense(hw, preflight) {
  const ms = hw.machine_sense;
  const gpu = hw.gpu;
  const ram = hw.ram;
  const disk = hw.disk.data_directory;
  const vramTotal = gpu.vram_total_bytes;
  const vramFree = gpu.vram_free_bytes;
  const vramUsed = vramTotal != null && vramFree != null ? vramTotal - vramFree : null;
  const pct = (used, total) => (total > 0 ? Math.round((used / total) * 100) : 0);
  const vramPct = vramUsed != null && vramTotal ? pct(vramUsed, vramTotal) : 0;
  const ramPct = pct(ram.used_bytes, ram.total_bytes);
  const storagePct = pct(disk.used_bytes, disk.total_bytes);
  const tierLabels = { high: 'High tier', medium: 'Medium tier', low: 'Low tier', unsupported: 'Unsupported' };
  const gpuName = gpu.present ? (gpu.name || 'graphics processor') : 'No graphics processor detected';
  const checkedAt = new Date(hw.checked_at);
  const tierReasons = (ms.reasons || []).map((r) => `<div class="meta">${esc(r)}</div>`).join('');
  const fitStatus = (f) => (f.needs_4bit_support ? 'Needs 4-bit support (not installed)' : f.fits ? 'Fits' : 'Too big');
  const fitRows = (ms.fit || []).map((f) => `<div class="row"><span>${esc(f.label)} ${info('memory estimate', f.reason)}</span><span>${fitStatus(f)}</span></div>`).join('');
  const warnings = (ms.warnings || []).map((w) => `<div class="meta">${esc(w)}</div>`).join('');
  const qloraRow = `<div class="metric">
      <div class="row"><span>4-bit training (QLoRA)</span><span>${ms.qlora.available ? 'Available' : 'Not available'}</span></div>
      ${ms.qlora.available ? '' : `<div id="runtime-panel">${runtimePanel()}</div>`}
    </div>`;
  const preflightHtml = !preflight ? '' : `
    <div class="metric"><div class="row"><span>Readiness check</span><span>${esc(new Date(preflight.checked_at).toLocaleTimeString('en-GB', { hour12: false }))}</span></div></div>
    ${preflight.ok && !preflight.warnings.length ? '<div class="meta">No blockers or warnings found.</div>' : ''}
    ${preflight.blockers.map((b) => `<div class="meta"><strong>Blocked (${esc(b.code)}):</strong> ${esc(b.message)}</div>`).join('')}
    ${preflight.warnings.map((w) => `<div class="meta"><strong>Warning (${esc(w.code)}):</strong> ${esc(w.message)}</div>`).join('')}`;
  return `<section class="card">
    <div class="label">Your computer <span class="pill">${esc(tierLabels[ms.tier] || ms.tier)}</span>${ms.unverified ? '<span class="pill">Estimates unverified</span>' : ''}</div>
    <div class="verdict"><span class="verdict-mark"></span><div><strong class="bright">${esc(ms.verdict)}</strong><div class="muted">${esc(ms.verdict_copy)}</div></div></div>
    <div class="metric"><div class="row"><span>Graphics card</span><span>${esc(gpuName)}</span></div></div>
    <div class="metric"><div class="row"><span>Graphics memory (VRAM) ${info('graphics memory', 'Memory on your graphics card used while training.')}</span><span>${vramUsed != null ? `${gb(vramUsed)} / ${gb(vramTotal)} GB` : 'not detected'}</span></div>${vramUsed != null ? meter(vramPct, false, `Graphics memory use: ${vramPct}%`) : ''}</div>
    <div class="metric"><div class="row"><span>Memory (RAM) ${info('memory', 'System memory available to TuningSea and other apps.')}</span><span>${gb(ram.used_bytes)} / ${gb(ram.total_bytes)} GB</span></div>${meter(ramPct, false, `System memory use: ${ramPct}%`)}</div>
    <div class="metric"><div class="row"><span>Free storage</span><span>${gb(disk.free_bytes)} GB</span></div>${meter(storagePct, false, `Storage used: ${storagePct}%`)}</div>
    <div class="metric"><div class="row"><span>Estimate: what fits</span><span></span></div>${fitRows}</div>
    <div class="meta">These estimates are conservative and unmeasured - real memory use may differ.</div>
    ${qloraRow}
    ${tierReasons}
    ${warnings}
    <div class="meta">${esc(ms.limits)}</div>
    ${preflightHtml}
    ${button('Check readiness now', 'preflight-check')}
    <div class="meta">Last checked ${esc(checkedAt.toLocaleString('en-GB', { hour12: false }))}</div>
  </section>`;
}

// --- Settings screen (slice 1): the one real setting, data_directory ---
// GET/PUT /v1/system/settings; the backend validates (absolute path, existing
// drive/root) and returns the standard error envelope on bad input.

let settingsCache = null;

function settingsScreen(s, hasGatedModel = false) {
  const updated = s.updated_at
    ? `<div class="meta">Last saved ${esc(new Date(s.updated_at).toLocaleString('en-GB', { hour12: false }))}</div>`
    : '<div class="meta">Using the default location.</div>';
  return `<div class="page">
    ${pageHead('App preferences', 'Settings', 'Manage this computer and where TuningSea stores your work.')}
    <div class="grid">
      <section class="card span-8">
        <div class="label">Mode</div>
        <div class="row" style="margin:10px 0">
          <span class="muted">Simple is the guided path. Advanced shows every screen and setting.${mode === 'advanced' ? ' Changing advanced settings is safe: Simple keeps working with your choices.' : ''}</span>
          <span>${button('Simple', 'mode-simple', mode === 'simple' ? 'small' : 'ghost small')} ${button('Advanced', 'mode-advanced', mode === 'advanced' ? 'small' : 'ghost small')}</span>
        </div>
        ${hasGatedModel ? `<div class="label" style="margin-top:14px">Hugging Face token</div>
        <div class="meta">Some models need permission from Hugging Face. Create a free token at huggingface.co/settings/tokens and paste it here. It is stored encrypted in this computer's secure store, never shown again, and never written to logs.</div>
        <div class="row" style="margin-top:8px"><span class="field" style="flex:1"><input id="hf-token" type="password" autocomplete="off" placeholder="hf_…"></span><span>${button('Save token', 'token-save', 'small')}</span></div>
        <div class="meta" id="token-status"></div>` : ''}
        <div class="label" style="margin-top:14px">Storage location</div>
        <div class="field" style="margin-top:10px">
          <label for="data-directory">Folder for datasets, training outputs and recovery points</label>
          <input id="data-directory" type="text" value="${esc(s.data_directory)}" autocomplete="off" spellcheck="false" />
        </div>
        <div class="meta">The computer check measures free space on this folder. Enter an absolute path, for example C:\\Users\\you\\TuningSea.</div>
        <div class="meta form-error" id="settings-error" role="alert" hidden></div>
        ${updated}
        <div style="margin-top:12px">${button('Save storage location', 'settings-save')}</div>
      </section>
      ${hardwareCache ? machineSense(hardwareCache, preflightResult) : ''}
    </div>
  </div>`;
}

function showSettingsError(message) {
  const el = $('#settings-error');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
}

async function renderSettings() {
  const view = $('#view');
  const desktop = window.tuningSea;
  if (!view) return;
  if (!desktop) {
    view.innerHTML = messageScreen('Desktop bridge unavailable',
      '<p class="muted">This build must run inside the TuningSea desktop app.</p>');
    return;
  }
  const generation = renderGeneration;
  const stale = () => generation !== renderGeneration;
  try {
    if (!settingsCache) {
      const res = await desktop.getSettings();
      if (stale()) return;
      if (res.status === 200 && res.data && typeof res.data.data_directory === 'string') {
        settingsCache = { data_directory: res.data.data_directory, updated_at: res.data.updated_at || null };
      } else {
        view.innerHTML = messageScreen('Settings unavailable',
          `<p class="muted">The backend answered with status ${esc(res.status)} instead of your settings.</p>
           ${button('Try again', 'settings-retry')}`);
        if (hasRendered) view.focus({ preventScroll: true });
        hasRendered = true;
        return;
      }
    }
    if (stale()) return;
    // Token UI only appears when a gated model is actually in the catalog.
    let hasGatedModel = false;
    try {
      const cat = await desktop.models();
      if (cat.status === 200 && cat.data) hasGatedModel = (cat.data.models || []).some((m) => m.gated);
    } catch { /* no gated models assumed */ }
    if (stale()) return;
    view.innerHTML = settingsScreen(settingsCache, hasGatedModel);
  } catch (err) {
    if (stale()) return;
    const msg = err && err.message ? String(err.message) : 'unknown error';
    view.innerHTML = messageScreen("Can't reach local backend",
      `<p class="muted">TuningSea couldn't reach its local backend, so your settings can't be loaded.</p>
       ${button('Restart local backend', 'backend-retry')}
       <details><summary>Details</summary><pre>${esc(msg)}</pre></details>`);
  }
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

async function saveSettings() {
  const desktop = window.tuningSea;
  const input = $('#data-directory');
  if (!desktop || !input) return;
  const btn = $('[data-action="settings-save"]');
  const value = input.value.trim();
  if (!value) {
    showSettingsError('Enter an absolute path, for example C:\\Users\\you\\TuningSea.');
    input.focus();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const res = await desktop.updateSettings(value);
    if (res.status === 200 && res.data) {
      settingsCache = { data_directory: res.data.data_directory, updated_at: res.data.updated_at || null };
      // Free space is measured against this folder, so cached hardware is stale.
      hardwareCache = null;
      preflightResult = null;
      if (currentRoute === 'settings') renderSettings();
      toast('Storage location saved.');
      return;
    }
    const detail = res.data && res.data.error && res.data.error.message
      ? res.data.error.message
      : `The backend answered with status ${res.status}.`;
    showSettingsError(detail);
    if (btn) { btn.disabled = false; btn.textContent = 'Save storage location'; }
  } catch (err) {
    showSettingsError(`Couldn't save: ${err && err.message ? err.message : 'unknown error'}`);
    if (btn) { btn.disabled = false; btn.textContent = 'Save storage location'; }
  }
}

// --- Screens for later slices: layout only, data arrives from the real backend ---

const views = {
  projects(data = {}) {
    const projects = data.projects || [];
    return `<div class="page">
      ${pageHead('Your workspace', 'Projects', 'Build, train, evaluate, and keep every local model version together.', button('New project', 'new-project'))}
      <div class="grid">
        <section class="card span-12 hero-panel hero-wordmark-card">
          <div class="chrome-word wordmark">Tuning Sea</div>
        </section>
        ${data.nextStep ? `<section class="card span-8">
          <div class="card-head"><div><div class="label">Next step</div><h2>${esc(data.nextStep.title)}</h2></div><span class="status ${data.nextStep.ready ? 'complete' : ''}">${esc(data.nextStep.status)}</span></div>
          <p class="muted">${esc(data.nextStep.copy)}</p>
          <div class="steps project-steps" aria-label="Project setup steps">${(data.nextStep.steps || []).map((s) => `<div class="step ${s.state === 'done' ? 'done' : s.state === 'active' ? 'active' : ''}">${esc(s.label)}</div>`).join('')}</div>
          ${data.nextStep.action ? button(data.nextStep.action.label, data.nextStep.action.action) : ''}
        </section>` : ''}
        ${data.hardware ? machineSense(data.hardware) : ''}
        <section class="card span-12">
          <div class="card-head"><div><div class="label">Projects on this computer</div><h2>${projects.length} project${projects.length === 1 ? '' : 's'}</h2></div><span class="pill">Stored locally</span></div>
          ${projects.length ? projects.map((p) => `<div class="project-row">
            <div><div class="item-title">${esc(p.name)}</div><div class="muted">${esc(p.goal)}</div><div class="meta">${esc(p.model)}${p.data ? ' / ' + esc(p.data) : ''}</div></div>
            <div><span class="status ${statusClass(p.status)}">${esc(statusText(p.status))}</span>${p.updated ? `<div class="meta">Updated ${esc(String(p.updated).toLowerCase())}</div>` : ''}</div>
            <div>${p.progress != null ? `${meter(p.progress, true, `${p.name} progress`)}<div class="meta">${Math.round(p.progress)}%</div>` : ''}</div>
            ${button('Open', `open-project:${p.id}`, 'ghost small')}
          </div>`).join('') : emptyState('No projects yet', 'Create a project to prepare your data, choose a model, and train locally.', button('Create your first project', 'new-project'))}
        </section>
      </div>
    </div>`;
  },

  // data is rendered by renderSimpleData()/renderAdvancedData() (real import API).

  models(data = {}) {
    const models = data.models || [];
    return `<div class="page">
      ${pageHead('Choose a base model', 'Models', 'Compare practical strengths and select a model that fits your goal and computer.')}
      <div class="grid">
        <section class="card span-8"><div class="label">Compatible with your computer</div>
          ${models.length ? models.map((m, i) => `<div class="model-row">
            <div><div class="item-title">${esc(m.name)}</div><div class="meta">${esc(m.use)}</div><div class="muted">${esc(m.note)}</div></div>
            <div><span class="label">Expected quality</span><div>${esc(m.quality)}</div></div>
            <div><span class="status ${statusClass(m.status)}">${esc(statusText(m.status))}</span></div>
            ${button('Select', `select-model:${m.name}`, i === 0 ? 'small' : 'ghost small')}
          </div>`).join('') : emptyState('No compatible models found', 'TuningSea checks which models fit this computer.')}
        </section>
        ${data.recommended ? `<section class="card">
          <div class="label">Recommended</div><h2>${esc(data.recommended.name)}</h2><p>${esc(data.recommended.copy)}</p>
          <div class="metric"><div class="row"><span>Graphics memory needed</span><strong>About ${esc(data.recommended.vramNeeded)} GB</strong></div>${meter(data.recommended.vramPct, false, `Estimated graphics memory use: ${esc(data.recommended.vramPct)}%`)}</div>
          <p class="muted">${esc(data.recommended.methodCopy)} ${info('memory-saving training', 'QLoRA trains a small adapter while keeping the base model compact at 4-bit precision.')}</p>
          ${button(`Select recommended model`, `select-model:${data.recommended.name}`, 'full')}
        </section>` : ''}
      </div>
    </div>`;
  },

  // runs is rendered by renderAdvancedRuns() (real jobs API).

  evaluation(data = {}) {
    const ev = data.eval;
    return `<div class="page">
      ${pageHead('Compare results', 'Evaluation', 'Check whether training improved the behavior you care about before keeping this version.', button('Run test', 'run-eval'))}
      <div class="grid">
        ${ev ? `
        <section class="card span-12"><div class="field"><label for="test-prompt">Test prompt</label><textarea id="test-prompt">${esc(ev.prompt)}</textarea></div></section>
        <section class="card span-12"><div class="compare"><div><div class="label">Original model</div><div class="response" id="base-response">${esc(ev.baseResponse)}</div></div><div><div class="label">Trained model</div><div class="response" id="tuned-response">${esc(ev.tunedResponse)}</div></div></div></section>
        <section class="card"><div class="label">Intent match</div><div class="big">${esc(ev.intentPct)}%</div>${meter(ev.intentPct, true, `Intent match: ${esc(ev.intentPct)}%`)}</section>
        <section class="card"><div class="label">Format consistency</div><div class="big">${esc(ev.formatPct)}%</div>${meter(ev.formatPct, true, `Format consistency: ${esc(ev.formatPct)}%`)}</section>
        <section class="card"><div class="label">Memorization risk</div><div class="big">${esc(ev.memorizationLabel)}</div>${meter(ev.memorizationPct, false, `Memorization risk: ${esc(ev.memorizationLabel)}`)}<p class="takeaway">${esc(ev.memorizationCopy)}</p></section>`
      : `<section class="card span-12">${emptyState('No evaluations yet', 'Train a model version, then run a test to compare it with the original.')}</section>`}
      </div>
    </div>`;
  },

  library(data = {}) {
    const items = data.items || [];
    return `<div class="page">
      ${pageHead('Saved models', 'Library', 'Use completed model versions locally, evaluate them, or export them to another tool.')}
      <div class="grid"><section class="card span-12">
        ${items.length ? items.map((it) => `<div class="library-row">
          <div><div class="item-title">${esc(it.title)}</div><div class="meta">${esc(it.meta)}</div></div>
          <div>${esc(it.size)}</div>
          <div><span class="status ${it.status === 'COMPLETE' ? 'complete' : ''}">${esc(statusText(it.status))}</span>${it.statusCopy ? `<div class="meta">${esc(it.statusCopy)}</div>` : ''}</div>
          ${it.action ? button(it.action.label, it.action.action, 'small') : ''}
        </div>`).join('') : emptyState('No saved versions yet', 'Complete a training run to keep a model version here.')}
      </section>
      ${data.chat ? `<section class="card span-8"><div class="label">${esc(data.chat.title)}</div><div class="response">${esc(data.chat.greeting)}</div><div class="field" style="margin-top:10px"><label for="library-message">Test message</label><input id="library-message" placeholder="Ask the model a question"></div></section>` : ''}
      ${data.exportFormats && data.exportFormats.length ? `<section class="card"><div class="label">Export formats</div><p class="muted">Choose where or how you want to use this model.</p><div class="export-options">${data.exportFormats.map((f) => `<button class="export-option" data-action="export-model" type="button"><strong>${esc(f.name)}</strong><span>${esc(f.copy)}</span></button>`).join('')}</div></section>` : ''}
      </div>
    </div>`;
  },

  // settings is rendered by renderSettings() (real backend data, above).
};

// --- routing (DESIGN §1 keep-list) ---

const routes = ['status', 'projects', 'data', 'models', 'runs', 'evaluation', 'library', 'settings'];
let currentRoute = 'status';
let hasRendered = false;
// Bumped on every navigation so async renders can tell they are stale.
let renderGeneration = 0;

function markNav() {
  $$('.nav-item').forEach((n) => {
    const active = n.dataset.route === currentRoute;
    n.classList.toggle('active', active);
    if (active) n.setAttribute('aria-current', 'page'); else n.removeAttribute('aria-current');
  });
}

function render(route = currentRoute) {
  currentRoute = routes.includes(route) ? route : 'status';
  renderGeneration += 1;
  markNav();
  if (mode === 'simple') {
    if (currentRoute === 'status') { renderSimpleStatus(); return; }
    if (currentRoute === 'data') { renderSimpleData(); return; }
    if (currentRoute === 'models') { renderSimpleGoal(); return; }
    if (currentRoute === 'runs') { renderSimpleTrain(); return; }
    if (currentRoute === 'evaluation') { renderSimpleNote('Try it', SIMPLE.tryTitle || 'Try it', SIMPLE.tryBody || ''); return; }
    if (currentRoute === 'library') { renderSimpleSave(); return; }
  }
  if (currentRoute === 'status') { renderHealth(); return; }
  if (currentRoute === 'data') { renderAdvancedData(); return; }
  if (currentRoute === 'models') { renderAdvancedModels(); return; }
  if (currentRoute === 'runs') { renderAdvancedRuns(); return; }
  if (currentRoute === 'settings') { renderSettings(); return; }
  const view = $('#view');
  if (!view) return;
  view.innerHTML = views[currentRoute]();
  if (hasRendered) view.focus({ preventScroll: true });
  hasRendered = true;
}

function navigate(route) {
  render(route);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// data-action handlers are added by the slice that builds each feature (DESIGN §1).
document.addEventListener('click', (e) => {
  if (e.target.closest('#theme-toggle')) {
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
    return;
  }
  if (e.target.closest('#mode-toggle')) {
    setMode(mode === 'simple' ? 'advanced' : 'simple');
    return;
  }
  if (e.target.closest('[data-action="simple-start"]')) {
    navigate('data');
    return;
  }
  if (e.target.closest('[data-action="simple-data-continue"]')) {
    navigate('models');
    return;
  }
  if (e.target.closest('[data-action="simple-back-data"]')) {
    navigate('data');
    return;
  }
  const goalBtn = e.target.closest('[data-action="simple-goal"]');
  if (goalBtn) {
    selectedGoal = Number(goalBtn.dataset.goal || 0);
    render(currentRoute);
    return;
  }
  if (e.target.closest('[data-action="goal-continue"]')) {
    if (modelState && modelState.state === 'ready') navigate('runs');
    else { goalConsent = true; render(currentRoute); }
    return;
  }
  if (e.target.closest('[data-action="goal-download"]')) {
    if (goalRecommendation && goalRecommendation.model) startModelDownload(goalRecommendation.model.id);
    return;
  }
  if (e.target.closest('[data-action="goal-cancel-consent"]')) {
    goalConsent = false;
    render(currentRoute);
    return;
  }
  if (e.target.closest('[data-action="model-cancel"]')) {
    window.tuningSea.cancelModelDownload().then((r) => { modelState = r.data; updateModelPanels(); }).catch(() => {});
    return;
  }
  const modelDl = e.target.closest('[data-action^="model-download:"]');
  if (modelDl) {
    startModelDownload(modelDl.dataset.action.slice('model-download:'.length));
    return;
  }
  if (e.target.closest('[data-action="token-save"]')) {
    const input = $('#hf-token');
    const statusEl = $('#token-status');
    const desktop = window.tuningSea;
    if (!input || !desktop) return;
    desktop.saveToken(input.value).then(() => {
      input.value = '';
      if (statusEl) statusEl.textContent = 'Token saved securely on this computer. It is never shown again.';
      toast('Hugging Face token saved.');
    }).catch(() => { if (statusEl) statusEl.textContent = 'Could not save the token on this computer.'; });
    return;
  }
  if (e.target.closest('[data-action="train-start"]')) {
    startTrainingFlow();
    return;
  }
  if (e.target.closest('[data-action="train-start-advanced"]')) {
    const desktop = window.tuningSea;
    const repoId = ($('#train-repo') || {}).value || '';
    const stem = (($('#train-stem') || {}).value || '').trim();
    const tier = ($('#train-tier') || {}).value || 'low';
    const quant = ($('#train-quant') || {}).value || '4bit';
    const errEl = $('#train-error');
    desktop.startTraining({ repo_id: repoId, dataset_stem: stem, tier, overrides: { quantization: quant } })
      .then((res) => {
        if (res.status === 200) {
          trainJob = res.data;
          desktop.setPowerSave(true).catch(() => {});
          render(currentRoute);
          pollTrain();
        } else if (errEl) {
          const e2 = (res.data && res.data.error) || {};
          errEl.textContent = e2.message || 'Training could not start.';
        }
      }).catch((err) => { if (errEl) errEl.textContent = String(err && err.message ? err.message : err); });
    return;
  }
  if (e.target.closest('[data-action="train-pause"]') && trainJob) {
    window.tuningSea.stopTraining(trainJob.id, true).then(() => pollTrain()).catch(() => {});
    return;
  }
  if (e.target.closest('[data-action="train-stop"]') && trainJob) {
    window.tuningSea.stopTraining(trainJob.id, false).then(() => pollTrain()).catch(() => {});
    return;
  }
  if (e.target.closest('[data-action="train-resume"]') && trainJob) {
    window.tuningSea.resumeTraining(trainJob.id).then((res) => {
      if (res.status === 200) {
        trainJob = res.data;
        window.tuningSea.setPowerSave(true).catch(() => {});
        render(currentRoute);
        pollTrain();
      } else {
        toast((res.data && res.data.error && res.data.error.message) || 'Could not continue training.');
      }
    }).catch(() => {});
    return;
  }
  if (e.target.closest('[data-action="simple-goto-try"]')) {
    navigate('evaluation');
    return;
  }
  if (e.target.closest('[data-action="data-import"]')) {
    const path = ($('#data-path') || {}).value || '';
    runImport(path.trim());
    return;
  }
  if (e.target.closest('[data-action="data-example"]')) {
    runExampleImport(e.target.closest('[data-action="data-example"]'));
    return;
  }
  if (e.target.closest('[data-action="data-template"]')) {
    downloadTemplate();
    return;
  }
  if (e.target.closest('[data-action="data-retry"]')) {
    importError = null;
    render(currentRoute);
    return;
  }
  if (e.target.closest('#dropzone')) {
    const input = $('#data-file');
    if (input) input.click();
    return;
  }
  if (e.target.closest('[data-action="preflight-check"]')) {
    runPreflight();
    return;
  }
  if (e.target.closest('[data-action="settings-save"]')) {
    saveSettings();
    return;
  }
  if (e.target.closest('[data-action="mode-simple"]')) {
    setMode('simple');
    return;
  }
  if (e.target.closest('[data-action="mode-advanced"]')) {
    setMode('advanced');
    return;
  }
  if (e.target.closest('[data-action="runtime-install"]')) {
    promptRuntimeInstall();
    return;
  }
  if (e.target.closest('[data-action="runtime-confirm"]')) {
    installRuntime();
    return;
  }
  if (e.target.closest('[data-action="runtime-cancel"]')) {
    runtimeConsent = null;
    updateRuntimeStatus();
    return;
  }
  if (e.target.closest('[data-action="runtime-stop"]')) {
    cancelRuntimeDownload();
    return;
  }
  if (e.target.closest('[data-action="backend-retry"]')) {
    retryBackend();
    return;
  }
  if (e.target.closest('[data-action="settings-retry"]')) {
    settingsCache = null;
    renderSettings();
    return;
  }
  const route = e.target.closest('[data-route]')?.dataset.route;
  if (route) navigate(route);
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'model-quant') {
    modelQuantization = e.target.value;
    return;
  }
  if (e.target.id !== 'data-file') return;
  const file = e.target.files && e.target.files[0];
  const desktop = window.tuningSea;
  if (!file || !desktop || typeof desktop.pathForFile !== 'function') return;
  const path = desktop.pathForFile(file);
  const input = $('#data-path');
  if (input) input.value = path;
  runImport(path);
});

document.addEventListener('dragover', (e) => { e.preventDefault(); });
document.addEventListener('drop', (e) => {
  e.preventDefault();
  if (!e.target.closest('#dropzone')) return;
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  const desktop = window.tuningSea;
  if (!file || !desktop || typeof desktop.pathForFile !== 'function') return;
  const path = desktop.pathForFile(file);
  const input = $('#data-path');
  if (input) input.value = path;
  runImport(path);
});

document.addEventListener('keydown', (e) => {
  if (e.target.closest && e.target.closest('#dropzone') && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    const input = $('#data-file');
    if (input) input.click();
  }
});

document.addEventListener('DOMContentLoaded', () => {
  let saved = 'dark';
  try { saved = localStorage.getItem('tuningsea-theme') || 'dark'; } catch { /* ignore */ }
  applyTheme(saved);
  tickClock();
  setInterval(tickClock, 1000);
  // Backend exited (main auto-restarts it a bounded number of times): drop
  // cached payloads and re-render; the IPC calls wait for the new backend.
  if (window.tuningSea && typeof window.tuningSea.onEvent === 'function') {
    window.tuningSea.onEvent((payload) => {
      if (payload && payload.type === 'backend_exit') {
        hardwareCache = null;
        preflightResult = null;
        settingsCache = null;
        toast(payload.willRestart
          ? 'Local backend stopped — restarting…'
          : 'Local backend stopped. Use “Restart local backend” if the screen does not recover.');
        render(currentRoute);
      }
    });
  }
  applyMode('simple');
  initMode().then(() => render('status'));
});
