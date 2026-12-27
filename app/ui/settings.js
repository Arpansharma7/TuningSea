'use strict';
/* settings.js — Settings screen on the original page-head/grid layout.
 * Mode, the HF token, the data_directory setting, checkpoint retention,
 * the Storage section (per-category sizes, open-folder, guarded deletes,
 * move-location) and the first-run location wizard.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    cache: null, storage: null, pendingDelete: null, pendingMove: null, _storageDirty: false,
    reduceMotion: (() => { try { return localStorage.getItem('tuningsea-reduce-motion') === '1'; } catch { return false; } })(),
  };
  let tokenBusy = false;
  let storageLoading = false;
  let storageInFlight = null;

  function invalidate() { state.cache = null; state.storage = null; }

  function fmtSize(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 bytes';
    if (n < 1024) return `${n} bytes`;
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('en-GB', { hour12: false });
  }

  // Original privacy/reliability toggles: kept visible, disabled, until a
  // backend setting exists for each (frontend is the spec).
  function privacyRow(title, copy) {
    return `<div class="setting-row"><div><div class="item-title">${h.esc(title)} <span class="pill">Coming soon</span></div><div class="muted">${h.esc(copy)}</div></div><button class="toggle" type="button" disabled title="Coming soon" aria-label="Coming soon: ${h.esc(title)}"><i></i></button></div>`;
  }

  const CATEGORY_KINDS = {
    runtime: 'runtime', models: 'models', runs: 'runs', exports: 'exports',
    caches: 'cache', logs: 'logs', datasets: 'data', database: 'root', other: 'data',
  };

  function storagePanelHtml() {
    const ov = state.storage;
    if (!ov) {
      return `<div class="label stack-4">Storage on this computer</div>
        ${storageLoading ? `<p class="muted">${h.dotMatrix('wave', 'Loading storage')}Loading storage sizes…</p>` : `<p class="muted">Storage sizes were not loaded. ${h.button('Refresh storage', 'storage-refresh', 'small')}</p>`}`;
    }
    const cats = ov.categories || {};
    const disk = (ov.disk && ov.disk.managed_root) || {};
    const catRow = (key, extra) => {
      const c = cats[key];
      if (!c) return '';
      return `<div class="storage-row"><div><div class="item-title">${h.esc(c.label || key)}</div>
        <div class="meta">${c.path ? `<code class="file-path">${h.esc(c.path)}</code>` : ''}${extra || ''}</div></div>
        <div class="storage-size">${h.esc(fmtSize(c.bytes))}</div>
        <div>${h.button('Open folder', `storage-open:${CATEGORY_KINDS[key] || 'root'}`, 'ghost small')}</div></div>`;
    };
    const modelRows = (ov.models || []).map((m) => `<div class="storage-row">
        <div><div class="item-title">${h.esc(m.display_name || m.repo_id)}</div><div class="meta">${h.esc(m.repo_id)}${m.path ? ` · <code class="file-path">${h.esc(m.path)}</code>` : ''}</div></div>
        <div class="storage-size">${h.esc(fmtSize(m.bytes))}</div>
        <div>${m.downloading
          ? '<span class="status">Downloading…</span>'
          : h.button('Delete model', `storage-delete-model:${m.repo_id}`, 'danger small')}</div></div>`).join('');
    const runRows = (ov.runs || []).map((r) => `<div class="storage-row">
        <div><div class="item-title">Run #${h.esc(r.id)} · ${h.esc(r.repo_id)}</div>
        <div class="meta">${h.esc(r.status)} · checkpoints ${h.esc(fmtSize(r.checkpoints_bytes))} · adapter ${h.esc(fmtSize(r.adapter_bytes))}${r.path ? ` · <code class="file-path">${h.esc(r.path)}</code>` : ''}${r.shared_output ? ' · shares its folder with a resumed run' : ''}</div></div>
        <div class="storage-size">${h.esc(fmtSize(r.bytes))}</div>
        <div>${r.active
          ? '<span class="status blocked" title="Stop or pause this run before deleting it">Running</span>'
          : h.button('Delete run', `storage-delete-run:${r.id}`, 'danger small')}</div></div>`).join('');
    const exportRows = (ov.exports || []).map((e) => `<div class="storage-row">
        <div><div class="item-title">Export #${h.esc(e.id)} · ${h.esc(e.kind)} · run #${h.esc(e.run_id)}</div>
        <div class="meta">${h.esc(e.status)}${e.dest_path ? ` · <code class="file-path">${h.esc(e.dest_path)}</code>` : ''}</div></div>
        <div class="storage-size">${h.esc(fmtSize(e.bytes))}</div>
        <div>${e.active
          ? '<span class="status">In progress</span>'
          : h.button('Delete export', `storage-delete-export:${e.id}`, 'danger small')}</div></div>`).join('');
    const listBlock = (title, rows, empty) => `<div class="label stack-4">${h.esc(title)}</div>${rows || `<p class="muted">${h.esc(empty)}</p>`}`;
    const backups = (cats.database && cats.database.backups) || ov.backups || null;
    const backupFiles = backups && Array.isArray(backups.files) ? backups.files : [];
    const backupCount = backups && backups.count != null ? Number(backups.count) : backupFiles.length;
    const backupBytes = backups && backups.total_bytes != null
      ? Number(backups.total_bytes)
      : backupFiles.reduce((sum, f) => sum + Number(f.bytes || 0), 0);
    const backupsRow = `<div class="storage-row"><div><div class="item-title">Database backups</div>
        <div class="meta">${backupCount} backup${backupCount === 1 ? '' : 's'} · ${h.esc(fmtSize(backupBytes))} total${backupFiles.length ? ` · newest ${h.esc(fmtDateTime(backupFiles[0].modified_at))} · oldest ${h.esc(fmtDateTime(backupFiles[backupFiles.length - 1].modified_at))}` : ''}<br>
        May contain saved test answers; backups are never deleted automatically — “Delete old backups” keeps only the newest, and only when you confirm.</div></div>
        <div class="storage-size">${h.esc(fmtSize(backupBytes))}</div>
        <div>${h.button('Delete old backups', 'storage-delete-old-backups', 'danger small', backupCount <= 1)}</div></div>`;
    return `<div class="label stack-4">Storage on this computer</div>
      <div class="meta">App data folder: ${ov.managed_root ? `<code class="file-path">${h.esc(ov.managed_root)}</code>` : ''}<br>
      ${ov.data_directory && ov.data_directory !== ov.managed_root ? `Datasets/exports folder: <code class="file-path">${h.esc(ov.data_directory)}</code><br>` : ''}
      Total counted: <strong>${h.esc(fmtSize(ov.total_bytes))}</strong>${disk.free_bytes != null ? ` · ${h.esc(fmtSize(disk.free_bytes))} free on that drive` : ''}</div>

      ${catRow('runtime', cats.runtime && cats.runtime.temp_bytes ? ` · includes ${fmtSize(cats.runtime.temp_bytes)} of temp download files` : '')}
      ${catRow('models')}
      ${catRow('runs', cats.runs ? ` · checkpoints ${fmtSize(cats.runs.checkpoints_bytes)}, adapters ${fmtSize(cats.runs.adapters_bytes)}` : '')}
      ${catRow('exports')}
      ${catRow('caches')}
      ${catRow('logs')}
      ${catRow('datasets')}
      ${catRow('database')}
      ${backupsRow}
      ${catRow('other')}
      <div class="stack-2">${h.iconTextButton('Open data folder', 'storage-open:root', 'folder', 'ghost small')} ${h.button('Refresh storage', 'storage-refresh', 'ghost small')}</div>
      ${listBlock('Downloaded models', modelRows, 'No models downloaded yet.')}
      ${listBlock('Training runs', runRows, 'No training runs yet.')}
      ${listBlock('Exports', exportRows, 'No exports yet.')}`;
  }

  function screenHtml(s, hasGatedModel) {
    const updated = s.updated_at
      ? `<div class="meta">Last saved ${h.esc(new Date(s.updated_at).toLocaleString('en-GB', { hour12: false }))}</div>`
      : '<div class="meta">Using the default location.</div>';
    const mode = window.TS.guided ? window.TS.guided.state.mode : 'simple';
    const themeNow = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    // Theme switch (ported from the shadcn ThemeToggle to our stack): one
    // pill with a sliding knob under the active icon; the Dark/Light
    // buttons next to it stay as the explicit choice.
    const themeCopy = (window.STRINGS && window.STRINGS.theme) || {};
    const sunIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
    const moonIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    const themeSwitch = `<button class="theme-switch${themeNow === 'light' ? ' is-light' : ''}" type="button" data-action="theme-switch" role="switch" aria-checked="${themeNow === 'light'}" aria-label="${h.esc(themeNow === 'light' ? (themeCopy.toDark || 'Switch to dark theme') : (themeCopy.toLight || 'Switch to light theme'))}"><span class="theme-switch-knob" aria-hidden="true"></span><span class="theme-switch-icon theme-switch-icon--moon" aria-hidden="true">${moonIcon}</span><span class="theme-switch-icon theme-switch-icon--sun" aria-hidden="true">${sunIcon}</span></button>`;
    const startRoute = (() => { try { return localStorage.getItem('tuningsea-start-route') === 'guided' ? 'guided' : 'projects'; } catch { return 'projects'; } })();
    const keepAll = Boolean(s.keep_all_checkpoints);
    const sameStorageRoot = !s.managed_root || s.data_directory === s.managed_root;
    const storageDirty = Boolean(state._storageDirty);
    return `<div class="page settings-page">
      ${h.pageHead('App preferences', 'Settings', 'This computer and local storage.')}
      <div class="grid">
        <section class="card span-8">
          <div class="settings-list">
          <div class="setting-row">
            <div><div class="item-title">Mode</div><div class="muted">Step-by-step or full controls.</div></div>
            ${h.segmented([
              { value: 'simple', label: 'Guided', action: 'mode-simple' },
              { value: 'advanced', label: 'Advanced', action: 'mode-advanced' },
            ], mode, null, { label: 'Mode' })}
          </div>
          <div class="setting-row">
            <div><div class="item-title">Appearance</div><div class="muted">Choose a look.</div></div>
            <span>${themeSwitch}</span>
          </div>
          ${mode === 'simple' ? `<div class="setting-row">
            <div><div class="item-title">When TuningSea opens</div><div class="muted">Show on launch.</div></div>
            ${h.segmented([
              { value: 'projects', label: 'Projects', action: 'start-route-projects' },
              { value: 'guided', label: 'Guided', action: 'start-route-guided' },
            ], startRoute, null, { label: 'When TuningSea opens' })}
          </div>
          <div class="setting-row"><div><div class="item-title">Reduce motion</div><div class="muted">Turn off animated effects.</div></div><button class="toggle${state.reduceMotion ? ' on' : ''}" type="button" data-action="reduce-motion-toggle" aria-pressed="${state.reduceMotion}" aria-label="Reduce motion"><i></i></button></div>` : ''}
          </div>
          ${mode === 'advanced' ? `<div class="label stack-4">Privacy and reliability</div>
          ${privacyRow('Keep processing local', 'Never upload datasets without explicit permission.')}
          ${privacyRow('Share anonymous usage data', 'Share basic usage and stability information. Datasets are never included.')}
          ${privacyRow('Save recovery points automatically', 'Save training progress so interrupted runs can resume.')}
          ${privacyRow('Protect against high temperatures', 'Pause training if the graphics card becomes too hot.')}` : ''}
          ${mode === 'advanced' && hasGatedModel ? `<div class="label stack-4">Hugging Face token</div>
          <div class="meta">Optional. Needed for gated Hugging Face models. Stored encrypted.</div>
          <div class="row stack-2"><span class="field field-grow"><input id="hf-token" type="password" autocomplete="off" placeholder="hf_…"></span><span>${h.button('Save token', 'token-save', 'small')}</span></div>
          <div class="meta" id="token-status"></div>` : ''}
          <div class="label stack-4">Storage location</div>
          <div class="field stack-3">
            <label for="data-directory">Folder for datasets, exports, and new training outputs</label>
            <input id="data-directory" type="text" value="${h.esc(s.data_directory)}" autocomplete="off" spellcheck="false" data-action="settings-path-input" />
          </div>
          <div class="meta">Models, the database and caches stay in the app data folder.${mode === 'advanced' ? (sameStorageRoot ? ' “Move data folder” below moves everything together.' : ' “Move data folder” below moves only the app data folder — datasets, exports and training outputs stay where they are.') : ''}</div>
          <div class="meta form-error" id="settings-error" role="alert" hidden></div>
          ${updated}
          <div class="stack-3">${h.button('Save storage location', 'settings-save', 'secondary', !storageDirty)}</div>
          ${mode === 'advanced' ? `<div class="label stack-4">Checkpoints after a run finishes</div>
          <div class="row row-block">
            <span class="muted">Save space. The trained adapter is always kept.</span>
            <span>${h.button('Keep only last checkpoint', 'settings-keep-last', keepAll ? 'ghost small' : 'small')} ${h.button('Keep all checkpoints', 'settings-keep-all', keepAll ? 'small' : 'ghost small')}</span>
          </div>
          <div id="settings-storage">${storagePanelHtml()}</div>` : ''}
          ${mode === 'advanced' ? `<div class="label stack-4">Move data folder (another drive)</div>
          <div class="field stack-2">
            <label for="storage-new-location">New folder for the app data above</label>
            <input id="storage-new-location" type="text" value="${h.esc(s.managed_root || s.data_directory)}" autocomplete="off" spellcheck="false" />
          </div>
          <div class="meta">Copies the app data folder to the new folder, verifies every file, then removes the old copy. Nothing is deleted until the copy checks out — stop training, exports and downloads first.</div>
          <div class="meta" id="storage-disk-result" role="status"></div>
          <div class="stack-3">${h.button('Choose folder…', 'storage-choose:settings', 'ghost small')} ${h.button('Check disk space', 'storage-disk-check:settings', 'ghost small')} ${h.button('Move data here…', 'storage-move')}</div>
          <div class="label stack-4">Diagnostics</div>${window.TS.history ? window.TS.history.diagnosticsPanelHtml() : ''}` : ''}
        </section>
        ${window.TS.machine.state.hardware ? window.TS.machine.machineSense(window.TS.machine.state.hardware, window.TS.machine.state.preflight, true, false) : `<section class="card"><div class="label">Your computer</div><p class="muted">Hardware check unavailable right now.</p></section>`}
      </div>
    </div>`;
  }

  function showError(message) {
    const el = h.$('#settings-error');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
  }

  function cacheFrom(data) {
    return {
      data_directory: data.data_directory,
      updated_at: data.updated_at || null,
      mode: data.mode || 'simple',
      keep_all_checkpoints: Boolean(data.keep_all_checkpoints),
      storage_location_chosen: Boolean(data.storage_location_chosen),
      managed_root: data.managed_root || data.data_directory,
    };
  }

  async function loadStorage() {
    if (storageInFlight) return storageInFlight;
    storageLoading = true;
    storageInFlight = (async () => {
      try {
        const res = await api.storage();
        if (api.ok(res) && res.data && res.data.categories) state.storage = res.data;
      } catch { state.storage = null; }
      finally { storageLoading = false; storageInFlight = null; }
      return state.storage;
    })();
    return storageInFlight;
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
    let storagePromise = null;
    try {
      if (!state.cache) {
        const res = await api.getSettings();
        if (h.isStale(generation)) return;
        if (api.ok(res) && typeof res.data.data_directory === 'string') {
          state.cache = cacheFrom(res.data);
        state._storageDirty = false;
          if (res.data.mode && window.TS.guided) window.TS.guided.state.mode = res.data.mode === 'advanced' ? 'advanced' : 'simple';
        } else {
          view.innerHTML = h.messageScreen('Settings could not be loaded',
            `<p class="muted">Your settings could not be read from the local service.</p>
             ${h.button('Retry loading settings', 'settings-retry')}`);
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
      // Don't block page render on slow hardware detection.
      if (!window.TS.machine.state.hardware) {
        void window.TS.machine.ensureHardware().then(() => {
          if (h.isStale(generation)) return;
          if (window.TS.shell && window.TS.shell.currentRoute() === 'settings') window.TS.shell.render('settings');
        }).catch(() => null);
      }
      storagePromise = ((window.TS.guided && window.TS.guided.state.mode) || 'simple') === 'advanced' ? loadStorage() : null;
      view.innerHTML = screenHtml(state.cache, hasGatedModel);
    } catch (err) {
      if (h.isStale(generation)) return;
      const msg = err && err.message ? String(err.message) : 'unknown error';
      view.innerHTML = h.messageScreen("Can't reach local backend",
        `<p class="muted">TuningSea couldn't reach its local backend, so your settings can't be loaded.</p>
         ${h.button('Restart local service', 'backend-retry')}
         <details><summary>Details</summary><pre>${h.esc(msg)}</pre></details>`);
    }
    h.finishRender(view);
    // Storage sizes walk the data folder (seconds on a large library);
    // paint first and fill them in when ready instead of blocking the
    // whole screen on them.
    if (storagePromise && h.$('#settings-storage')) {
      storagePromise.then(() => {
        if (h.isStale(generation)) return;
        const el = h.$('#settings-storage');
        if (el) el.innerHTML = storagePanelHtml();
      });
    }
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
        state.cache = cacheFrom(res.data);
        state.storage = null;
        window.TS.machine.invalidateHardware();
        if (window.TS.shell && window.TS.shell.currentRoute() === 'settings') renderSettings();
        h.toast('Storage location saved.');
        return;
      }
      const detail = res.data && res.data.error && res.data.error.message
        ? res.data.error.message
        : 'The change could not be saved. Try again.';
      showError(detail);
      if (btn) { btn.disabled = false; btn.textContent = 'Save storage location'; }
    } catch (err) {
      showError(`Couldn't save: ${err && err.message ? err.message : 'unknown error'}`);
      if (btn) { btn.disabled = false; btn.textContent = 'Save storage location'; }
    }
  }

  async function setKeepCheckpoints(keepAll) {
    if (!api.available()) return;
    try {
      const res = await api.updateSettingsValues({ keep_all_checkpoints: Boolean(keepAll) });
      if (api.ok(res)) {
        if (state.cache) state.cache.keep_all_checkpoints = Boolean(keepAll);
        if (window.TS.shell && window.TS.shell.currentRoute() === 'settings') renderSettings();
        h.toast(keepAll ? 'All checkpoints will be kept after runs finish.' : 'Only the last checkpoint will be kept after runs finish.');
      } else {
        h.toast((res.data && res.data.error && res.data.error.message) || 'Could not save that setting.');
      }
    } catch { h.toast("Couldn't save that setting."); }
  }

  async function openStorageFolder(kind) {
    try {
      const res = await api.openStorageFolder(kind);
      if (!res || !res.ok) h.toast("Couldn't open that folder.");
    } catch { h.toast("Couldn't open that folder."); }
  }

  async function chooseFolder(inputId) {
    try {
      const chosen = await api.chooseDataFolder();
      const input = h.$(`#${inputId}`);
      if (chosen && input) input.value = chosen;
    } catch { h.toast("Couldn't open the folder picker."); }
  }

  async function diskCheck(inputId, resultId) {
    const input = h.$(`#${inputId}`);
    const out = h.$(`#${resultId}`);
    if (!input || !api.available()) return;
    const path = input.value.trim();
    if (!path) { if (out) out.textContent = 'Enter a path first.'; return; }
    if (out) out.textContent = 'Checking…';
    try {
      const res = await api.storageDiskCheck(path);
      if (api.ok(res) && res.data) {
        const d = res.data;
        if (out) out.textContent = `${fmtSize(d.free_bytes)} free there; your data here is ${fmtSize(d.current_data_bytes)} — ${d.enough_for_move ? 'enough space for a move.' : 'not enough space for a move yet.'}`;
      } else if (out) {
        out.textContent = (res.data && res.data.error && res.data.error.message) || 'Could not check that location.';
      }
    } catch { if (out) out.textContent = "Couldn't check that location."; }
  }

  function confirmMove() {
    const input = h.$('#storage-new-location');
    if (!input || !input.value.trim()) { h.toast('Enter or choose the new data folder first.'); return; }
    const target = input.value.trim();
    state.pendingMove = target;
    h.openModal(`<div class="label">Move data folder</div>
      <h2>Move the app data folder to <code class="file-path">${h.esc(target)}</code>?</h2>
      <p class="muted">TuningSea will copy the app data folder — your models, training runtime, app database and caches — to the new folder, verify every file, and only then remove the old copy. Datasets, exports and new training outputs move only when they are inside that app data folder; a separate datasets folder stays where it is. This can take a while for large models. Training, exports and downloads must not be running.</p>
      <div class="row stack-3"><span></span><span>${h.button('Cancel', 'storage-move-cancel', 'ghost small')} ${h.button('Move data here', 'storage-move-confirm', 'small')}</span></div>`);
  }

  async function doMove() {
    const target = state.pendingMove;
    h.closeModal();
    if (!target) return;
    h.toast('Moving your data… this can take a while.');
    try {
      const res = await api.storageSetLocation(target);
      if (api.ok(res) && res.data) {
        state.pendingMove = null;
        state.cache = null;
        state.storage = null;
        window.TS.machine.invalidateHardware();
        if (window.TS.models) window.TS.models.state.download = null;
        h.toast(res.data.moved ? `Data moved to ${res.data.to}.` : 'Location saved.');
        if (res.data.warnings && res.data.warnings.length) h.toast(res.data.warnings[0]);
        if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
      } else {
        h.toast((res.data && res.data.error && res.data.error.message) || 'The move could not be completed. Nothing was changed.');
      }
    } catch { h.toast('The move could not be completed. Nothing was changed.'); }
  }

  function findItemLabel(kind, id) {
    const ov = state.storage || {};
    if (kind === 'model') {
      const hit = (ov.models || []).find((m) => m.repo_id === id)
        || ((window.TS.models && window.TS.models.state.catalog) || []).find((m) => m.id === id);
      return { label: hit ? (hit.display_name || hit.repo_id || id) : id, size: hit ? hit.bytes : null, path: hit ? hit.path : '' };
    }
    if (kind === 'run') {
      const hit = (ov.runs || []).find((r) => Number(r.id) === Number(id))
        || (window.TS.training && (window.TS.training.state.jobs || []).find((r) => Number(r.id) === Number(id)))
        || (window.TS.training && window.TS.training.state.job && Number(window.TS.training.state.job.id) === Number(id) ? window.TS.training.state.job : null);
      return { label: `Run #${id}${hit && hit.repo_id ? ` · ${hit.repo_id}` : ''}`, size: hit ? hit.bytes : null, path: hit ? (hit.path || hit.output_dir) : '' };
    }
    const hit = (ov.exports || []).find((e) => Number(e.id) === Number(id))
      || (window.TS.library && (window.TS.library.state.exports || []).find((e) => Number(e.id) === Number(id)));
    return { label: `Export #${id}${hit && hit.kind ? ` · ${hit.kind}` : ''}`, size: hit ? hit.bytes : null, path: hit ? hit.dest_path : '' };
  }

  function confirmDelete(kind, id) {
    const { label, size, path } = findItemLabel(kind, id);
    state.pendingDelete = { kind, id };
    const noun = kind === 'model' ? 'downloaded model' : kind === 'run' ? 'training run' : 'export';
    h.openModal(`<div class="label">Delete</div>
      <h2>Delete this ${noun}?</h2>
      <p><strong>${h.esc(label)}</strong></p>
      ${size != null ? `<p class="muted">Size: ${h.esc(fmtSize(size))}</p>` : ''}
      ${path ? `<p class="meta"><code class="file-path">${h.esc(path)}</code></p>` : ''}
      <p class="muted">This permanently deletes its files on this computer. This cannot be undone.${kind === 'run' ? ' A run that is still running can never be deleted — stop or pause it first.' : ''}</p>
      <div class="row stack-3"><span></span><span>${h.button('Cancel', 'storage-delete-cancel', 'ghost small')} ${h.button('Delete', 'storage-delete-confirm', 'danger small')}</span></div>`);
  }

  async function doDelete() {
    const pending = state.pendingDelete;
    h.closeModal();
    if (!pending) return;
    state.pendingDelete = null;
    try {
      let res = null;
      if (pending.kind === 'model') {
        res = await api.deleteModel(pending.id);
        if (window.TS.models) window.TS.models.state.download = null;
      } else if (pending.kind === 'run') {
        res = await api.deleteRun(Number(pending.id));
        if (window.TS.training) { window.TS.training.state.job = null; window.TS.training.state.jobs = []; }
        if (window.TS.library) window.TS.library.state.loaded = false;
      } else {
        res = await api.deleteExport(Number(pending.id));
        if (window.TS.library) window.TS.library.state.loaded = false;
      }
      if (api.ok(res) && res.data) {
        h.toast(`Deleted. Freed ${fmtSize(res.data.freed_bytes)}.`);
        if (pending.kind === 'run') {
          if (window.TS.history && window.TS.history.state && window.TS.history.state.detail
            && Number(window.TS.history.state.detail.id) === Number(pending.id)) window.TS.history.state.detail = null;
          if (window.TS.projects) {
            window.TS.projects.loadProjects();
            if (window.TS.projects.state.detailId != null && typeof window.TS.projects.refreshDetail === 'function') window.TS.projects.refreshDetail();
          }
        }
      } else {
        h.toast((res.data && res.data.error && res.data.error.message) || 'Delete could not be completed.');
      }
    } catch { h.toast('Delete could not be completed.'); }
    state.storage = null;
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
  }

  function confirmDeleteOldBackups() {
    const ov = state.storage || {};
    const backups = (ov.categories && ov.categories.database && ov.categories.database.backups) || ov.backups || { files: [] };
    const files = Array.isArray(backups.files) ? backups.files : [];
    if (files.length <= 1) {
      h.toast('Only the newest backup is kept, so there is nothing to delete.');
      return;
    }
    const toDelete = files.slice(1);
    const freed = toDelete.reduce((sum, f) => sum + Number(f.bytes || 0), 0);
    h.openModal(`<div class="label">Delete old backups</div>
      <h2>Delete ${toDelete.length} old backup${toDelete.length === 1 ? '' : 's'}?</h2>
      ${toDelete.map((f) => `<p class="meta">${h.esc(f.name)} · ${h.esc(fmtSize(f.bytes))} · ${h.esc(fmtDateTime(f.modified_at))}</p>`).join('')}
      <p class="muted">This frees ${h.esc(fmtSize(freed))}. The newest backup (${h.esc(files[0].name)}) is kept. This cannot be undone. A backup can contain saved test answers from evaluations.</p>
      <div class="row stack-3"><span></span><span>${h.button('Cancel', 'storage-delete-old-backups-cancel', 'ghost small')} ${h.button('Delete old backups', 'storage-delete-old-backups-confirm', 'danger small')}</span></div>`);
  }

  async function doDeleteOldBackups() {
    h.closeModal();
    try {
      const res = await api.deleteOldBackups();
      if (api.ok(res) && res.data) {
        h.toast(res.data.deleted_count
          ? `Deleted ${res.data.deleted_count} old backup${res.data.deleted_count === 1 ? '' : 's'}. Freed ${fmtSize(res.data.freed_bytes)}. The newest backup was kept.`
          : 'Nothing deleted: the newest backup is always kept.');
      } else {
        h.toast((res.data && res.data.error && res.data.error.message) || 'Could not delete old backups.');
      }
    } catch { h.toast('Could not delete old backups.'); }
    state.storage = null;
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
  }

  function showFirstRunWizard(settingsData) {
    const current = (settingsData && (settingsData.managed_root || settingsData.data_directory)) || '';
    const modal = h.$('#modal');
    if (modal && !modal.dataset.wizardGuard) {
      modal.dataset.wizardGuard = '1';
      modal.addEventListener('cancel', (e) => {
        if (modal.dataset.wizardOpen === '1') e.preventDefault();
      });
    }
    if (modal) modal.dataset.wizardOpen = '1';
    h.openModal(`<div class="label">Welcome to TuningSea</div>
      <h2>Where should TuningSea keep its files?</h2>
      <p class="muted">Models, the training runtime (about 3 GB), runs, exports and caches are stored here. The default is this computer's app folder on the C: drive — pick another folder or drive if C: is small.</p>
      <div class="field stack-3">
        <label><input type="radio" name="first-run-choice" value="default" checked> Keep the default folder<br><span class="meta">${h.esc(current)}</span></label>
      </div>
      <div class="field">
        <label><input type="radio" name="first-run-choice" value="custom"> Use another folder or drive</label>
        <input id="first-run-path" type="text" autocomplete="off" spellcheck="false" placeholder="D:\\TuningSeaData" />
      </div>
      <div class="meta" id="first-run-status" role="status"></div>
      <div class="row stack-3"><span>${h.button('Choose folder…', 'storage-choose:first-run', 'ghost small')} ${h.button('Check disk space', 'first-run-check', 'ghost small')}</span><span>${h.button('Use this location', 'first-run-use', 'small')}</span></div>`);
    setTimeout(() => diskCheckFromValue(current, 'first-run-status', 'Current folder: '), 50);
  }

  async function diskCheckFromValue(path, resultId, prefix) {
    const out = h.$(`#${resultId}`);
    if (!out || !path || !api.available()) return;
    try {
      const res = await api.storageDiskCheck(path);
      if (api.ok(res) && res.data) out.textContent = `${prefix}${fmtSize(res.data.free_bytes)} free there.`;
    } catch { /* status line stays as-is */ }
  }

  async function useFirstRunChoice() {
    const choice = (h.$('input[name="first-run-choice"]:checked') || {}).value || 'default';
    const status = h.$('#first-run-status');
    let target = state.cache && state.cache.managed_root;
    if (choice === 'custom') {
      target = ((h.$('#first-run-path') || {}).value || '').trim();
      if (!target) { if (status) status.textContent = 'Choose another folder, or keep the default above.'; return; }
    }
    if (status) status.textContent = 'Saving…';
    try {
      const res = await api.storageSetLocation(target);
      if (api.ok(res)) {
        const modal = h.$('#modal');
        if (modal) modal.dataset.wizardOpen = '';
        h.closeModal();
        state.cache = res.data && res.data.settings ? cacheFrom(res.data.settings) : null;
        state.storage = null;
        if (window.TS.models) window.TS.models.state.download = null;
        window.TS.machine.invalidateHardware();
        h.toast('Storage location saved.');
        if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
      } else if (status) {
        status.textContent = (res.data && res.data.error && res.data.error.message) || 'Could not save that location.';
      }
    } catch { if (status) status.textContent = "Couldn't save that location."; }
  }

  function maybeShowFirstRun(settingsData) {
    if (!settingsData || settingsData.storage_location_chosen) return;
    showFirstRunWizard(settingsData);
  }

  function setTheme(theme) {
    h.applyTheme(theme === 'light' ? 'light' : 'dark');
    renderSettings();
  }

  function setStartRoute(route) {
    try { localStorage.setItem('tuningsea-start-route', route === 'guided' ? 'guided' : 'projects'); } catch { /* ignore */ }
    renderSettings();
  }

  function setReduceMotion(on) {
    state.reduceMotion = Boolean(on);
    try { localStorage.setItem('tuningsea-reduce-motion', on ? '1' : '0'); } catch { /* ignore */ }
    document.documentElement.classList.toggle('reduce-motion', Boolean(on));
    renderSettings();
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

  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'data-directory') {
      const original = state.cache ? String(state.cache.data_directory || '') : '';
      const dirty = String(e.target.value || '').trim() !== original.trim();
      if (dirty !== state._storageDirty) {
        state._storageDirty = dirty;
        const btn = h.$('[data-action="settings-save"]');
        if (btn) btn.disabled = !dirty;
      }
    }
  });

  window.TS.settings = {
    state, invalidate, renderSettings, saveSettings, saveToken, showError, setTheme, setStartRoute, setReduceMotion,
    fmtSize, storagePanelHtml, loadStorage, setKeepCheckpoints,
    openStorageFolder, chooseFolder, diskCheck, confirmMove, doMove,
    confirmDelete, doDelete, confirmDeleteOldBackups, doDeleteOldBackups,
    showFirstRunWizard, maybeShowFirstRun, useFirstRunChoice,
    diskCheckFromValue, cacheFrom,
  };
})();
