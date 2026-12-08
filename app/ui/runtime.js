'use strict';
/* runtime.js — heavy first-run parts (torch / 4-bit support) download.
 * Real progress from the runtime API; no fake percentages. Consent (size +
 * internet) is always asked before any network use.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    runtime: null,      // last GET /v1/system/runtime payload
    consent: null,      // { total } while asking before downloading
    timer: null,
  };

  function runtimeSize(bytes) {
    return bytes ? `${(bytes / h.GB).toFixed(2)} GB` : 'an unknown amount';
  }

  function runtimeLine() {
    const s = state.runtime || {};
    switch (s.state) {
      case 'downloading': return `Downloading ${s.package || 'support'}… ${s.percent || 0}%`;
      case 'installing': return 'Installing…';
      case 'ready': return 'Installed. Run the check again.';
      default: return s.message || '';
    }
  }

  function panelHtml() {
    const s = state.runtime || {};
    const busy = ['downloading', 'installing'].includes(s.state);
    if (state.consent && !busy) {
      return `<div class="meta">This downloads about ${runtimeSize(state.consent.total)} and needs internet.</div>
        <div class="row"><span></span><span>${h.button('Download', 'runtime-confirm', 'small')} ${h.button('Cancel', 'runtime-cancel', 'ghost small')}</span></div>`;
    }
    if (busy) {
      return `<div class="meta">${h.esc(runtimeLine())}</div>${h.meter(s.percent || 0, true, `Download progress: ${s.percent || 0}%`)}
        <div class="row"><span></span>${h.button('Cancel download', 'runtime-stop', 'ghost small')}</div>`;
    }
    const retry = ['error', 'offline', 'no_disk', 'cancelled'].includes(s.state);
    const hideButton = s.state === 'driver_too_old' || s.state === 'ready';
    return `<div class="row"><span class="meta">${h.esc(runtimeLine())}</span>${hideButton ? '' : h.button(retry ? 'Retry install' : 'Install 4-bit support', 'runtime-install', 'small')}</div>`;
  }

  function updatePanel() {
    const panel = h.$('#runtime-panel');
    if (panel) panel.innerHTML = panelHtml();
  }

  async function promptInstall() {
    if (!api.available()) return;
    try {
      const res = await api.runtime();
      state.runtime = res.data;
      const plan = state.runtime && state.runtime.plan ? state.runtime.plan : {};
      if (plan.blocked) { h.toast(plan.variant.message); return; }
      state.consent = { total: plan.total_bytes };
      updatePanel();
    } catch (err) {
      h.toast(`Couldn't check what to download: ${err && err.message ? err.message : 'unknown error'}`);
    }
  }

  function poll() {
    clearTimeout(state.timer);
    const tick = async () => {
      try {
        const res = await api.runtime();
        state.runtime = res.data;
        updatePanel();
        if (state.runtime && ['downloading', 'installing'].includes(state.runtime.state)) {
          state.timer = setTimeout(tick, 1000);
          return;
        }
        if (state.runtime && state.runtime.state === 'ready') {
          if (window.TS.machine) window.TS.machine.invalidateHardware();
          h.toast('4-bit support installed.');
          if (window.TS.shell) window.TS.shell.render();
        }
      } catch { /* backend restarting: stop polling */ }
    };
    state.timer = setTimeout(tick, 1000);
  }

  async function install() {
    if (!api.available()) return;
    state.consent = null;
    try {
      const res = await api.installRuntime(['bitsandbytes']);
      state.runtime = res.data;
      updatePanel();
      poll();
    } catch (err) {
      h.toast(`Couldn't start the install: ${err && err.message ? err.message : 'unknown error'}`);
    }
  }

  async function cancel() {
    if (!api.available()) return;
    try {
      const res = await api.cancelRuntime();
      state.runtime = res.data;
      updatePanel();
    } catch { /* backend restarting: nothing to cancel */ }
  }

  window.TS.runtime = {
    state, panelHtml, updatePanel, promptInstall, install, cancel, poll, runtimeSize, runtimeLine,
  };
})();
