'use strict';
/* settings.js — Settings screen on the original page-head/grid layout.
 * The one real storage setting (data_directory) plus mode and the HF token;
 * the original fake privacy toggles are gone (they never did anything).
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = { cache: null };
  let tokenBusy = false;

  function invalidate() { state.cache = null; }

  // Original privacy/reliability toggles: kept visible, disabled, until a
  // backend setting exists for each (frontend is the spec).
  function privacyRow(title, copy) {
    return `<div class="setting-row"><div><div class="item-title">${h.esc(title)} <span class="pill">Coming soon</span></div><div class="muted">${h.esc(copy)}</div></div><button class="toggle" type="button" disabled title="Coming soon" aria-label="Coming soon: ${h.esc(title)}"><i></i></button></div>`;
  }

  function screenHtml(s, hasGatedModel) {
    const updated = s.updated_at
      ? `<div class="meta">Last saved ${h.esc(new Date(s.updated_at).toLocaleString('en-GB', { hour12: false }))}</div>`
      : '<div class="meta">Using the default location.</div>';
    const mode = window.TS.guided ? window.TS.guided.state.mode : 'simple';
    return `<div class="page">
      ${h.pageHead('App preferences', 'Settings', 'Manage this computer and where TuningSea stores your work.')}
      <div class="grid">
        <section class="card span-8">
          <div class="label">Mode</div>
          <div class="row" style="margin:10px 0">
            <span class="muted">Guided is the step-by-step path. Advanced screens stay available either way — the Guided sidebar item always opens the guided steps.${mode === 'advanced' ? ' Changing advanced settings is safe: Guided keeps working with your choices.' : ''}</span>
            <span>${h.button('Guided (Simple)', 'mode-simple', mode === 'simple' ? 'small' : 'ghost small')} ${h.button('Advanced', 'mode-advanced', mode === 'advanced' ? 'small' : 'ghost small')}</span>
          </div>
          <div class="label" style="margin-top:14px">Privacy and reliability</div>
          ${privacyRow('Keep processing local', 'Never upload datasets without explicit permission.')}
          ${privacyRow('Share anonymous usage data', 'Share basic usage and stability information. Datasets are never included.')}
          ${privacyRow('Save recovery points automatically', 'Save training progress so interrupted runs can resume.')}
          ${privacyRow('Protect against high temperatures', 'Pause training if the graphics card becomes too hot.')}
          ${hasGatedModel ? `<div class="label" style="margin-top:14px">Hugging Face token</div>
          <div class="meta">Some models need permission from Hugging Face. Create a free token at huggingface.co/settings/tokens and paste it here. It is stored encrypted in this computer's secure store, never shown again, and never written to logs.</div>
          <div class="row" style="margin-top:8px"><span class="field" style="flex:1"><input id="hf-token" type="password" autocomplete="off" placeholder="hf_…"></span><span>${h.button('Save token', 'token-save', 'small')}</span></div>
          <div class="meta" id="token-status"></div>` : ''}
          <div class="label" style="margin-top:14px">Storage location</div>
          <div class="field" style="margin-top:10px">
            <label for="data-directory">Folder for datasets, exports, and new training outputs</label>
            <input id="data-directory" type="text" value="${h.esc(s.data_directory)}" autocomplete="off" spellcheck="false" />
          </div>
          <div class="meta">Datasets and exports live here. Downloaded models, the app database, and the first-run setup stay in TuningSea's managed app folder — changing this setting does not move them, and older training runs stay where they were saved. Enter an absolute path, for example C:\\Users\\you\\TuningSea.</div>
          <div class="meta form-error" id="settings-error" role="alert" hidden></div>
          ${updated}
          <div style="margin-top:12px">${h.button('Save storage location', 'settings-save')}</div>
          <div style="margin-top:16px">${window.TS.history ? window.TS.history.diagnosticsPanelHtml() : ''}</div>
        </section>
        ${window.TS.machine.state.hardware ? window.TS.machine.machineSense(window.TS.machine.state.hardware, window.TS.machine.state.preflight) : `<section class="card"><div class="label">Your computer</div><p class="muted">Hardware check unavailable right now.</p></section>`}
      </div>
    </div>`;
  }

  function showError(message) {
    const el = h.$('#settings-error');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
  }

  async function renderSettings() {
    const view = h.$('#view');
    if (!view) return;
    if (!api.available()) {
      view.innerHTML = h.messageScreen('Desktop bridge unavailable',
        '<p class="muted">This build must run inside the TuningSea desktop app.</p>');
      h.finishRender(view);
      return;
    }
    const generation = h.bumpGeneration();
    try {
      if (!state.cache) {
        const res = await api.getSettings();
        if (h.isStale(generation)) return;
        if (api.ok(res) && typeof res.data.data_directory === 'string') {
          state.cache = { data_directory: res.data.data_directory, updated_at: res.data.updated_at || null };
          if (res.data.mode && window.TS.guided) window.TS.guided.state.mode = res.data.mode === 'advanced' ? 'advanced' : 'simple';
        } else {
          view.innerHTML = h.messageScreen('Settings unavailable',
            `<p class="muted">The backend answered with status ${h.esc(res.status)} instead of your settings.</p>
             ${h.button('Try again', 'settings-retry')}`);
          h.finishRender(view);
          return;
        }
      }
      if (h.isStale(generation)) return;
      let hasGatedModel = false;
      try {
        const cat = await api.models();
        if (api.ok(cat) && cat.data) hasGatedModel = (cat.data.models || []).some((m) => m.gated);
      } catch { /* no gated models assumed */ }
      if (h.isStale(generation)) return;
      await window.TS.machine.ensureHardware().catch(() => null);
      if (h.isStale(generation)) return;
      view.innerHTML = screenHtml(state.cache, hasGatedModel);
    } catch (err) {
      if (h.isStale(generation)) return;
      const msg = err && err.message ? String(err.message) : 'unknown error';
      view.innerHTML = h.messageScreen("Can't reach local backend",
        `<p class="muted">TuningSea couldn't reach its local backend, so your settings can't be loaded.</p>
         ${h.button('Restart local backend', 'backend-retry')}
         <details><summary>Details</summary><pre>${h.esc(msg)}</pre></details>`);
    }
    h.finishRender(view);
  }

  async function saveSettings() {
    if (!api.available()) return;
    const input = h.$('#data-directory');
    if (!input) return;
    const btn = h.$('[data-action="settings-save"]');
    const value = input.value.trim();
    if (!value) {
      showError('Enter an absolute path, for example C:\\Users\\you\\TuningSea.');
      input.focus();
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      const res = await api.updateSettings(value);
      if (api.ok(res)) {
        state.cache = { data_directory: res.data.data_directory, updated_at: res.data.updated_at || null };
        window.TS.machine.invalidateHardware();
        if (window.TS.shell && window.TS.shell.currentRoute() === 'settings') renderSettings();
        h.toast('Storage location saved.');
        return;
      }
      const detail = res.data && res.data.error && res.data.error.message
        ? res.data.error.message
        : `The backend answered with status ${res.status}.`;
      showError(detail);
      if (btn) { btn.disabled = false; btn.textContent = 'Save storage location'; }
    } catch (err) {
      showError(`Couldn't save: ${err && err.message ? err.message : 'unknown error'}`);
      if (btn) { btn.disabled = false; btn.textContent = 'Save storage location'; }
    }
  }

  async function saveToken() {
    if (tokenBusy) return;
    const input = h.$('#hf-token');
    const statusEl = h.$('#token-status');
    if (!input || !api.available()) return;
    if (!input.value.trim()) {
      if (statusEl) statusEl.textContent = 'Paste a token first, then save.';
      input.focus();
      return;
    }
    const btn = h.$('[data-action="token-save"]');
    tokenBusy = true;
    if (btn) btn.disabled = true;
    try {
      await api.saveToken(input.value);
      input.value = '';
      if (statusEl) statusEl.textContent = 'Token saved securely on this computer. It is never shown again.';
      h.toast('Hugging Face token saved.');
    } catch {
      if (statusEl) statusEl.textContent = 'Could not save the token on this computer.';
    } finally {
      tokenBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  window.TS.settings = { state, invalidate, renderSettings, saveSettings, saveToken, showError };
})();
