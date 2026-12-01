/* Slice 0 walking skeleton: render REAL backend health. No mock data. No training. */
'use strict';

const $ = (sel) => document.querySelector(sel);

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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

// full-width, wrapping message screen
function messageScreen(title, bodyHtml) {
  return `<div class="grid"><section class="card span-12 message-screen" style="max-width:none;width:100%;white-space:normal;overflow-wrap:anywhere;word-break:break-word">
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
  try {
    const res = await desktop.health();
    if (res.status === 200 && res.data && res.data.status === 'ok') {
      const h = res.data;
      view.innerHTML = `<div class="grid"><section class="card span-12 message-screen" style="max-width:none;width:100%;white-space:normal;overflow-wrap:anywhere;word-break:break-word">
        <div class="label">TuningSea Studio</div>
        <h1>Backend ready</h1>
        <p class="muted">Local backend is running on this computer. Training is not part of this slice.</p>
        <div class="metric"><div class="row"><span>Service</span><span>${esc(h.service)}</span></div></div>
        <div class="metric"><div class="row"><span>App version</span><span>${esc(h.app_version)}</span></div></div>
        <div class="metric"><div class="row"><span>Schema version</span><span>${esc(h.schema_version)}</span></div></div>
        <div class="metric"><div class="row"><span>PID</span><span>${esc(h.pid)}</span></div></div>
        <div class="metric"><div class="row"><span>Uptime</span><span>${esc(h.uptime_seconds)}s</span></div></div>
        <div class="metric"><div class="row"><span>Bind</span><span>${esc(h.bind.host)} (localhost only)</span></div></div>
        <div class="metric"><div class="row"><span>Platform</span><span>${esc(h.platform)} ${esc(h.python)}</span></div></div>
      </section></div>`;
    } else {
      view.innerHTML = messageScreen('Backend not ready',
        '<p class="muted">The local backend responded unexpectedly. Check local logs.</p>');
    }
  } catch (err) {
    const msg = err && err.message ? String(err.message) : 'unknown error';
    view.innerHTML = messageScreen("Can't reach local backend",
      `<p class="muted">TuningSea couldn't reach its local backend. Close and reopen the app. If this keeps happening, save diagnostics.</p>
       <details><summary>Details</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word">${esc(msg)}</pre></details>`);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  let saved = 'dark';
  try { saved = localStorage.getItem('tuningsea-theme') || 'dark'; } catch { /* ignore */ }
  applyTheme(saved);
  const toggle = $('#theme-toggle');
  if (toggle) toggle.addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'));
  tickClock();
  setInterval(tickClock, 1000);
  renderHealth();
});
