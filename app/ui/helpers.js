'use strict';
/* helpers.js — shared layout helpers kept from the original 56aaa9e app.js
 * (pageHead/button/meter/info/statusText/chart/toast/modal, theme + clock),
 * with escaping and clamping added. Everything renders real backend data
 * passed in as arguments; the one Sample-badged table (Data datasets) is
 * hard-coded in data.js until the TD-11 datasets-list backend lands.
 */
window.TS = window.TS || {};

(function () {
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

  const GB = 1024 ** 3;
  function gb(bytes) {
    return bytes == null ? 'n/a' : (bytes / GB).toFixed(1);
  }

  function simple() {
    return (window.STRINGS && window.STRINGS.simple) || {};
  }
  // --- theme + clock (original behaviour; theme only in localStorage) ---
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

  // Theme toggle + clock are rendered fresh by pageHead() on every screen
  // render (the view's innerHTML is replaced each navigation, so persistent
  // nodes parked in the slot would be destroyed). Theme click is delegated
  // and the clock queries #clock per tick, so fresh nodes just work;
  // syncPageTools re-applies the current theme to the new toggle.
  function syncPageTools() {
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
    tickClock();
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

  // --- shared layout helpers (original 56aaa9e, kept) ---
  function pageHead(section, title, copy, action = '') {
    return `<header class="page-head"><div><div class="eyebrow">${esc(section)}</div><h1>${esc(title)}</h1><p>${esc(copy)}</p></div><div class="page-head-side">${action}<span class="page-head-tools"><button class="theme-toggle" id="theme-toggle" aria-label="Switch to light theme" aria-pressed="false"><svg class="theme-icon sun-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.66 6.34l1.41-1.41"></path></svg><svg class="theme-icon moon-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5 8.5 8.5 0 1 0 20.5 14.2Z"></path></svg><span id="theme-label">Light theme</span></button><span class="clock-wrap" id="clock-wrap"><span>Local time</span><strong class="clock" id="clock">00:00:00</strong></span></span></div></header>`;
  }

  function button(text, action, type = '', disabled = false) {
    return `<button class="button ${type}" data-action="${esc(action)}" type="button"${disabled ? ' disabled' : ''}>${esc(text)}</button>`;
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

  function messageScreen(title, bodyHtml) {
    return `<div class="grid"><section class="card span-12 message-screen">
      <div class="label">TuningSea Studio</div>
      <h1>${esc(title)}</h1>${bodyHtml}</section></div>`;
  }

  // --- sample/unbuilt markers (rule: visible, badged, disabled) ---
  function sampleBadge() {
    return `<span class="pill sample-badge">Sample</span>`;
  }
  function comingSoonButton(text, type = '') {
    return `<button class="button ${type}" type="button" disabled title="Coming soon">${esc(text)} · Coming soon</button>`;
  }

  // Dot-matrix loader (owner-supplied design): 25 dots in a 5x5 grid, each
  // knowing its spiral place. kind = think|spiral|scan|wave|write|spark.
  const DOT_SPIRAL = [0, 1, 2, 3, 4, 15, 16, 17, 18, 5, 14, 23, 24, 19, 6, 13, 22, 21, 20, 7, 12, 11, 10, 9, 8];
  function dotMatrix(kind = 'think', label = 'Loading') {
    const dots = DOT_SPIRAL.map((place, i) => `<i style="--x:${i % 5};--y:${Math.floor(i / 5)};--s:${place}"></i>`).join('');
    return `<span class="dh-matrix" data-kind="${esc(kind)}" role="status" aria-label="${esc(label)}">${dots}</span>`;
  }

  // --- render bookkeeping shared by async screens ---
  let generation = 0;
  let hasRendered = false;
  function bumpGeneration() { generation += 1; return generation; }
  function isStale(gen) { return gen !== generation; }
  function finishRender(view) {
    syncPageTools();
    if (view && hasRendered) view.focus({ preventScroll: true });
    hasRendered = true;
  }

  window.TS.h = {
    $, $$, esc, gb, simple,
    applyTheme, tickClock, syncPageTools, toast, openModal, closeModal,
    pageHead, button, meter, info, statusText, statusClass,
    emptyState, chart, messageScreen,
    sampleBadge, comingSoonButton, dotMatrix,
    bumpGeneration, isStale, finishRender,
    GB,
  };
})();
