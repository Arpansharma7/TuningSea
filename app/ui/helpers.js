'use strict';
/* helpers.js — shared layout and UI component helpers.
 * Everything renders real backend data passed in as arguments; nothing
 * renders invented rows. Shared primitives: PageHeader, Card, Button, Select,
 * SegmentedControl, StatusPill, Meter, Stepper, Menu, ComputerPanel.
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
  function gb(bytes, decimals = 1) {
    return bytes == null ? 'n/a' : (bytes / GB).toFixed(decimals);
  }

  function simple() {
    return (window.STRINGS && window.STRINGS.simple) || {};
  }

  // --- theme + clock ---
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

  // --- shared button component ------------------------------------------
  const VARIANTS = ['primary', 'secondary', 'ghost', 'danger'];
  function buttonClass(type) {
    const parts = String(type || '').split(/\s+/).filter(Boolean);
    const set = new Set(parts);
    let variant = VARIANTS.find((v) => set.has(v));
    if (!variant) variant = set.has('icon-btn') ? 'ghost' : 'secondary';
    const cls = ['button', variant, 'btn-' + variant];
    if (set.has('small')) cls.push('small', 'btn-sm');
    if (set.has('icon-btn')) cls.push('icon-btn');
    for (const p of parts) {
      if (!VARIANTS.includes(p) && p !== 'small' && p !== 'icon-btn' && /^[a-z0-9_-]+$/i.test(p)) cls.push(p);
    }
    return [...new Set(cls)].join(' ');
  }

  function button(text, action, type = '', disabled = false) {
    return `<button class="${buttonClass(type)}" data-action="${esc(action)}" type="button"${disabled ? ' disabled' : ''}>${esc(text)}</button>`;
  }

  function iconSvg(name) {
    const icons = {
      refresh: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
      retry: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 2.64-6.36"/><path d="M3 3v6h6"/></svg>',
      copy: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2.25"/><path d="M5 15H4.75A1.75 1.75 0 0 1 3 13.25v-8.5A1.75 1.75 0 0 1 4.75 3h8.5A1.75 1.75 0 0 1 15 4.75V5"/></svg>',
      close: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12"/><path d="M18 6 6 18"/></svg>',
      folder: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.75 7.25A2.25 2.25 0 0 1 6 5h3.2c.45 0 .88.18 1.2.5l1.1 1.1c.14.15.34.23.54.23h5.96A2.25 2.25 0 0 1 20.25 9v7.75A2.25 2.25 0 0 1 18 19H6a2.25 2.25 0 0 1-2.25-2.25v-9.5Z"/></svg>',
      plus: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',
      chevron: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6.5 9.5 5.5 5.5 5.5-5.5"/></svg>',
      more: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><circle cx="6" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="18" cy="12" r="1.5"/></svg>',
      check: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.2 4.2L19 7"/></svg>',
      search: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.25"/><path d="m16 16 4.25 4.25"/></svg>',
      download: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5v11"/><path d="m7.5 11 4.5 4.5 4.5-4.5"/><path d="M5 19.5h14"/></svg>',
      trash: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7h14"/><path d="M9.5 7V5h5v2"/><path d="M7 7l1 12h8l1-12"/></svg>',
      external: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 5h5v5"/><path d="M10 14 19 5"/><path d="M19 14v3a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3"/></svg>',
      chip: '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="6.5" y="6.5" width="11" height="11" rx="2.5"/><path d="M9.5 2.8v3.7M14.5 2.8v3.7M9.5 17.5v3.7M14.5 17.5v3.7M2.8 9.5h3.7M2.8 14.5h3.7M17.5 9.5h3.7M17.5 14.5h3.7"/><rect x="9.8" y="9.8" width="4.4" height="4.4" rx="1"/></svg>',
    };
    return icons[name] || '';
  }

  function iconButton(label, action, iconName, type = '', disabled = false, titleText = '') {
    const title = titleText || label;
    return `<button class="${buttonClass(('icon-btn ' + type).trim())}" data-action="${esc(action)}" type="button" aria-label="${esc(label)}" title="${esc(title)}"${disabled ? ' disabled' : ''}>${iconSvg(iconName)}</button>`;
  }

  function iconTextButton(label, action, iconName, type = '', disabled = false) {
    return `<button class="${buttonClass(type)}" data-action="${esc(action)}" type="button"${disabled ? ' disabled' : ''}>${iconSvg(iconName)}<span>${esc(label)}</span></button>`;
  }

  // --- shared layout components ------------------------------------------
  // opts.eyebrow renders `section` as a mono kicker; opts.compact tightens the
  // block and lights the rule start. Opt-in only, so every existing caller
  // keeps its exact output until a screen is rolled out.
  function pageHead(section, title, copy, action = '', opts = {}) {
    // Owner pass 2026-12-31: subtitles/description lines removed app-wide —
    // the header is eyebrow + title + actions only. The `copy` argument is
    // accepted for call-site compatibility but intentionally not rendered.
    const eyebrow = opts.eyebrow && section ? `<span class="page-head-eyebrow">${esc(section)}</span>` : '';
    const cls = ['page-head', opts.compact ? 'page-head--compact' : ''].filter(Boolean).join(' ');
    return `<header class="${cls}"><div class="page-head-main">${eyebrow}<h1>${esc(title)}</h1></div><div class="page-head-side">${action}<span class="page-head-tools"></span></div></header>`;
  }

  function card(title, bodyHtml, opts = {}) {
    const id = opts.id ? ` id="${esc(opts.id)}"` : '';
    const cls = ['card', opts.className || ''].filter(Boolean).join(' ');
    const head = title ? `<div class="card-head"><h2>${esc(title)}</h2>${opts.action || ''}</div>` : '';
    return `<section class="${cls}"${id}>${head}${bodyHtml}</section>`;
  }

  function select(opts = {}) {
    const options = opts.options || [];
    const items = options.map((o) => {
      const value = o.value == null ? '' : String(o.value);
      const selected = String(opts.value == null ? '' : opts.value) === value;
      return `<option value="${esc(value)}"${selected ? ' selected' : ''}${o.disabled ? ' disabled' : ''}>${esc(o.label == null ? value : o.label)}</option>`;
    }).join('');
    const id = opts.id ? ` id="${esc(opts.id)}"` : '';
    const name = opts.name ? ` name="${esc(opts.name)}"` : '';
    const action = opts.action ? ` data-action="${esc(opts.action)}"` : '';
    const disabled = opts.disabled ? ' disabled' : '';
    const aria = opts.label ? ` aria-label="${esc(opts.label)}"` : '';
    const attrs = opts.attrs ? ' ' + opts.attrs : '';
    return `<select class="select ${opts.className || ''}"${id}${name}${action}${disabled}${aria}${attrs}>${items}</select>`;
  }

  function segmented(options, value, actionFor, opts = {}) {
    const label = opts.label ? ` aria-label="${esc(opts.label)}"` : '';
    const items = (options || []).map((o) => {
      const option = typeof o === 'string' ? { value: o, label: o } : o;
      const active = String(option.value) === String(value);
      const action = option.action || (typeof actionFor === 'function' ? actionFor(option.value) : '');
      const disabled = option.disabled ? ' disabled' : '';
      return `<button type="button" class="segmented-item${active ? ' active' : ''}"${action ? ` data-action="${esc(action)}"` : ''} aria-pressed="${active ? 'true' : 'false'}"${disabled}>${esc(option.label == null ? option.value : option.label)}</button>`;
    }).join('');
    return `<div class="segmented" role="group"${label}>${items}</div>`;
  }

  const PILL_TONES = ['neutral', 'success', 'warning', 'danger', 'accent'];
  // opts.glyph adds a decorative icon before the label, so status never reads
  // as colour alone (it is hidden from assistive tech; the label carries it).
  function statusPill(text, tone = 'neutral', opts = {}) {
    const t = PILL_TONES.includes(tone) ? tone : 'neutral';
    const cls = ['status-pill', 'status-pill--' + t, opts.className || ''].filter(Boolean).join(' ');
    const glyph = opts.glyph ? `<span class="status-pill-glyph" aria-hidden="true">${esc(opts.glyph)}</span>` : '';
    return `<span class="${cls}">${glyph}${esc(text)}</span>`;
  }

  // opts.ticks draws the fill as discrete segments (a measured level reads
  // as telemetry, not as a task in flight); the number stays the source of truth.
  function meter(value, tone = false, label = 'Progress', opts = {}) {
    const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
    const t = typeof tone === 'string' && ['accent', 'success', 'warning', 'danger'].includes(tone) ? tone : (tone ? 'accent' : 'accent');
    const extra = (opts && opts.ticks ? ' meter--ticks' : '') + (opts && opts.live ? ' meter--live' : '');
    return `<div class="meter meter--${t}${tone === true ? ' gradient' : ''}${extra}" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}"><i style="width:${v}%"></i></div>`;
  }

  function stepper(steps, opts = {}) {
    const items = (steps || []).map((s, i) => {
      const raw = s && s.state ? s.state : 'upcoming';
      const state = raw === 'done' || raw === 'complete' ? 'done' : (raw === 'current' || raw === 'active') ? 'current' : 'upcoming';
      const mark = state === 'done'
        ? '<span class="stepper-mark" aria-hidden="true">\u2713</span>'
        : '<span class="stepper-mark" aria-hidden="true"></span>';
      const aria = state === 'current' ? ' aria-current="step"' : '';
      const cls = `stepper-step is-${state}`;
      const label = opts.labels === false ? '' : `<span class="stepper-label">${esc(s && s.label != null ? s.label : '')}</span>`;
      return `<li class="${cls}"${aria}>${mark}${label}</li>`;
    }).join('');
    const cls = ['stepper', opts.className || ''].filter(Boolean).join(' ');
    const label = opts.label ? ` aria-label="${esc(opts.label)}"` : '';
    return `<ol class="${cls}"${label}>${items}</ol>`;
  }

  function menu(label, itemsHtml, opts = {}) {
    const aria = opts.ariaLabel || label;
    return `<div class="menu-wrap" data-menu><button type="button" class="button ghost btn-ghost btn-sm menu-trigger" data-action="menu-toggle" aria-haspopup="menu" aria-expanded="false" aria-label="${esc(aria)}">${opts.icon === false ? '' : iconSvg('more')}<span>${esc(label)}</span></button><div class="menu" role="menu" hidden>${itemsHtml}</div></div>`;
  }

  function menuItem(label, action, opts = {}) {
    const cls = ['menu-item', opts.danger ? 'menu-item--danger' : '', opts.className || ''].filter(Boolean).join(' ');
    return `<button type="button" class="${cls}" role="menuitem" data-action="${esc(action)}"${opts.disabled ? ' disabled' : ''}>${esc(label)}</button>`;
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
    // A subtitle-less empty state: title + one optional line + the one action.
    const body = copy ? `<p>${esc(copy)}</p>` : '';
    return `<div class="empty-state"><div><h3>${esc(title)}</h3>${body}${actionHtml}</div></div>`;
  }

  function loadErrorCard(copy) {
    return `<div class="error-card" role="alert"><p>${esc(copy)}</p>${button('Try again', 'screen-reload', 'small')}</div>`;
  }

  function chart(values, options = {}) {
    const max = Math.max(...values), min = Math.min(...values);
    const points = values.map((v, i) => ({ x: 34 + i / (values.length - 1) * 548, y: 160 - (v - min) / (max - min || 1) * 125, v }));
    const pts = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    return `<figure class="chart-wrap"><svg class="chart" viewBox="0 0 600 190" role="img" aria-label="${esc(options.y || 'Value')} by ${esc(options.x || 'step')}"><g class="chart-grid"><path d="M34 35H582M34 77H582M34 119H582M34 160H582M171 20V160M308 20V160M445 20V160"/></g><polyline class="chart-line" points="${pts}"/>${points.map((p, i) => `<circle cx="${p.x}" cy="${p.y}" r="4" fill="transparent" tabindex="0"><title>${esc(options.x || 'Point')} ${i + 1}: ${esc(p.v)}</title></circle>`).join('')}<text class="chart-axis" x="34" y="182">${esc(options.x || '')}</text><text class="chart-axis" x="8" y="16">${esc(options.y || '')}</text></svg>${options.takeaway ? `<figcaption class="takeaway">${esc(options.takeaway)}</figcaption>` : ''}</figure>`;
  }

  function messageScreen(title, bodyHtml) {
    return `<div class="grid"><section class="card span-12 message-screen">
      <h1>${esc(title)}</h1>${bodyHtml}</section></div>`;
  }

  function comingSoonButton(text, type = '') {
    return `<button class="${buttonClass(type)}" type="button" disabled title="Coming soon">${esc(text)} · Coming soon</button>`;
  }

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
    // Don't steal focus from the hovered sidebar rail on route change —
    // that triggers focusout and collapses the rail under the pointer.
    const side = document.querySelector('.sidebar');
    const hoverRail = !!(side && side.matches(':hover'));
    if (view && hasRendered && !hoverRail) view.focus({ preventScroll: true });
    hasRendered = true;
  }

  function loadingCopy(key) {
    const L = (window.STRINGS && window.STRINGS.loading) || {};
    return L[key] || 'Loading...';
  }
  function loadingCard(key, spanClass = 'span-12') {
    const label = loadingCopy(key);
    return `<section class="card ${spanClass}"><p class="muted">${dotMatrix('wave', label)}${esc(label)}</p></section>`;
  }

  function runName(id) {
    try { return String(localStorage.getItem('ts-run-name:' + String(id)) || '').trim(); } catch { return ''; }
  }
  function setRunName(id, name) {
    try {
      const k = 'ts-run-name:' + String(id);
      const v = String(name || '').trim();
      if (v) localStorage.setItem(k, v); else localStorage.removeItem(k);
    } catch { /* ignore */ }
  }
  function runLabel(id, fallback) {
    const n = runName(id);
    return n || fallback || ('Run #' + String(id));
  }

  window.TS.h = {
    $, $$, esc, gb, simple,
    applyTheme, tickClock, syncPageTools, toast, openModal, closeModal,
    pageHead, card, button, buttonClass, iconButton, iconTextButton, iconSvg,
    select, segmented, statusPill, meter, stepper, menu, menuItem,
    info, statusText, statusClass,
    emptyState, loadErrorCard, chart, messageScreen,
    comingSoonButton, dotMatrix,
    bumpGeneration, isStale, finishRender,
    runName, setRunName, runLabel, loadingCopy, loadingCard,
    GB,
  };
})();
