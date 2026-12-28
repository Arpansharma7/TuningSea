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
      return storageInFlight != null
        ? `<p class="muted">${h.dotMatrix('wave', 'Loading storage')}Loading storage?</p>`
        : `<p class="muted">Storage not loaded. ${h.button('Refresh', 'storage-refresh', 'small')}</p>`;
    }
    const cats = ov.categories || {};
    const models = ov.models || [];
    const runs = ov.runs || [];
    const exports = ov.exports || [];
    const disk = ov.disk || {};
    const catRow = (key, note) => {
      const c = cats[key] || { label: key, bytes: 0, present: false };
      return `<div class="storage-row storage-row--compact">
        <div class="storage-row-main"><div class="item-title">${h.esc(c.label)}</div>${note ? `<div class="meta">${h.esc(note)}</div>` : ''}</div>
        <div class="storage-size">${h.esc(fmtSize(c.bytes))}</div>
        <div class="storage-row-action">${h.iconTextButton('Open', 'storage-open:' + key, 'folder', 'ghost small')}</div>
      </div>`;
    };
    const modelRows = models.map((m) => `<div class="storage-row storage-row--compact">
      <div class="storage-row-main"><div class="item-title">${h.esc(m.display_name || m.repo_id)}</div><div class="meta">${h.esc(m.repo_id)}</div></div>
      <div class="storage-size">${h.esc(fmtSize(m.bytes))}</div>
      <div class="storage-row-action">${h.button('Delete', 'storage-delete-model:' + h.esc(m.repo_id), 'danger small')}</div>
    </div>`).join('');
    const runRows = runs.map((r) => { const rid = r.id ?? r.run_id; const name = (window.TS.h && h.runName) ? h.runName(rid) : ''; const title = name ? `${h.esc(name)} <span class="meta">#${h.esc(rid)}</span>` : `Run #${h.esc(rid)}`; const meta = [r.dataset_stem, r.repo_id, r.status].filter(Boolean).join(' ? '); return `<div class="storage-row storage-row--compact">
      <div class="storage-row-main"><div class="item-title">${title}</div><div class="meta">${h.esc(meta)}</div></div>
      <div class="storage-size">${h.esc(fmtSize(r.bytes))}</div>
      <div class="storage-row-action">${h.button('Rename', 'run-rename:' + h.esc(rid), 'ghost small')} ${h.button('Delete', 'storage-delete-run:' + h.esc(rid), 'danger small')}</div>
    </div>`; }).join('');
    const exportRows = exports.map((e) => `<div class="storage-row storage-row--compact">
      <div class="storage-row-main"><div class="item-title">${h.esc(e.kind || 'export')} #${h.esc(e.id)}</div><div class="meta">Run #${h.esc(e.run_id)} ? ${h.esc(e.status || '')}</div></div>
      <div class="storage-size">${h.esc(fmtSize(e.bytes))}</div>
      <div class="storage-row-action">${h.button('Delete', 'storage-delete-export:' + h.esc(e.id), 'danger small')}</div>
    </div>`).join('');

    const backupInfo = (cats.database && cats.database.backups) || {};
    const backupFiles = Array.isArray(backupInfo.files) ? backupInfo.files : [];
    const backupCount = Number(backupInfo.count || backupFiles.length);
    const backupBytes = backupFiles.length
      ? backupFiles.reduce((sum, f) => sum + Number(f.bytes || 0), 0)
      : Number(backupInfo.total_bytes || 0);
    const backupsRow = `<div class="storage-row storage-row--compact">
      <div class="storage-row-main">
        <div class="item-title">Database backups</div>
        <div class="meta">${backupCount} backup${backupCount === 1 ? '' : 's'} ? ${h.esc(fmtSize(backupBytes))} total${backupFiles.length ? ` ? newest ${h.esc(fmtDateTime(backupFiles[0].modified_at))} ? oldest ${h.esc(fmtDateTime(backupFiles[backupFiles.length - 1].modified_at))}` : ''}<br>
        May contain saved test answers; kept until you delete. "Delete old" keeps only the newest.</div>
      </div>
      <div class="storage-size">${h.esc(fmtSize(backupBytes))}</div>
      <div class="storage-row-action">${h.button('Delete old backups', 'storage-delete-old-backups', 'danger small', backupCount <= 1)}</div>
    </div>`;

    const listBlock = (title, rows, empty, count) => `<details class="details storage-group">
      <summary><span class="storage-group-title">${h.esc(title)}</span><span class="meta">${count}</span></summary>
      <div class="storage-group-body">${rows || `<p class="muted">${h.esc(empty)}</p>`}</div>
    </details>`;

    const rootLine = ov.managed_root ? `<code class="file-path">${h.esc(ov.managed_root)}</code>` : '?';
    const dataLine = (ov.data_directory && ov.data_directory !== ov.managed_root)
      ? `<div class="meta">Datasets folder: <code class="file-path">${h.esc(ov.data_directory)}</code></div>` : '';
    return `<div class="storage-summary">
      <div class="storage-overview">
        <div>
          <div class="meta">App data: ${rootLine}</div>
          ${dataLine}
        </div>
        <div class="storage-overview-stats">
          <span class="storage-total">Total <strong>${h.esc(fmtSize(ov.total_bytes))}</strong></span>
          ${disk.free_bytes != null ? `<span class="meta">${h.esc(fmtSize(disk.free_bytes))} free</span>` : ''}
        </div>
      </div>
      <div class="storage-categories">
        ${catRow('runtime', cats.runtime && cats.runtime.temp_bytes ? `Includes ${fmtSize(cats.runtime.temp_bytes)} temp files` : '')}
        ${catRow('models')}
        ${catRow('runs', cats.runs ? `Checkpoints ${fmtSize(cats.runs.checkpoints_bytes)} ? adapters ${fmtSize(cats.runs.adapters_bytes)}` : '')}
        ${catRow('exports')}
        ${catRow('caches')}
        ${catRow('logs')}
        ${catRow('datasets')}
        ${catRow('database')}
        ${backupsRow}
        ${catRow('other')}
      </div>
      ${listBlock('Downloaded models', modelRows, 'No models downloaded yet.', models.length)}
      ${listBlock('Training runs', runRows, 'No training runs yet.', runs.length)}
      ${listBlock('Exports', exportRows, 'No exports yet.', exports.length)}
    </div>`;
  }

  function screenHtml(s, hasGatedModel) {
    const mode = window.TS.guided ? window.TS.guided.state.mode : 'simple';
    const themeNow = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    const themeCopy = (window.STRINGS && window.STRINGS.theme) || {};
    const sunIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
    const moonIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    const themeSwitch = `<button class="theme-switch${themeNow === 'light' ? ' is-light' : ''}" type="button" data-action="theme-switch" role="switch" aria-checked="${themeNow === 'light'}" aria-label="${h.esc(themeNow === 'light' ? (themeCopy.toDark || 'Switch to dark theme') : (themeCopy.toLight || 'Switch to light theme'))}"><span class="theme-switch-knob" aria-hidden="true"></span><span class="theme-switch-icon theme-switch-icon--moon" aria-hidden="true">${moonIcon}</span><span class="theme-switch-icon theme-switch-icon--sun" aria-hidden="true">${sunIcon}</span></button>`;
    const startRoute = (() => { try { return localStorage.getItem('tuningsea-start-route') === 'guided' ? 'guided' : 'projects'; } catch { return 'projects'; } })();
    const keepAll = Boolean(s.keep_all_checkpoints);
    const sameStorageRoot = !s.managed_root || s.data_directory === s.managed_root;
    const storageDirty = Boolean(state._storageDirty);
    const updated = s.updated_at
      ? `<div class="meta">Last saved ${h.esc(new Date(s.updated_at).toLocaleString('en-GB', { hour12: false }))}</div>`
      : '<div class="meta">Using defaults.</div>';
    return `<div class="page settings-page">
      ${h.pageHead('App preferences', 'Settings', '')}
      <div class="grid settings-grid">
        <section class="card span-6 settings-card">
          <div class="card-head"><h2>General</h2></div>
          <div class="settings-list">
            <div class="setting-row">
              <div><div class="item-title">Mode</div></div>
              ${h.segmented([
                { value: 'simple', label: 'Guided', action: 'mode-simple' },
                { value: 'advanced', label: 'Advanced', action: 'mode-advanced' },
              ], mode, null, { label: 'Mode' })}
            </div>
            <div class="setting-row">
              <div><div class="item-title">Appearance</div></div>
              <span>${themeSwitch}</span>
            </div>
            ${mode === 'simple' ? `<div class="setting-row">
              <div><div class="item-title">Open on launch</div></div>
              ${h.segmented([
                { value: 'projects', label: 'Projects', action: 'start-route-projects' },
                { value: 'guided', label: 'Guided', action: 'start-route-guided' },
              ], startRoute, null, { label: 'When TuningSea opens' })}
            </div>
            <div class="setting-row"><div><div class="item-title">Reduce motion</div></div><button class="toggle${state.reduceMotion ? ' on' : ''}" type="button" data-action="reduce-motion-toggle" aria-pressed="${state.reduceMotion}" aria-label="Reduce motion"><i></i></button></div>` : ''}
          </div>
        </section>

        <section class="card span-6 settings-card">
          <div class="card-head"><h2>Storage</h2></div>
          <div class="field">
            <label for="data-directory">Data folder</label>
            <input id="data-directory" type="text" value="${h.esc(s.data_directory)}" autocomplete="off" spellcheck="false" data-action="settings-path-input" />
          </div>
          <div class="meta">Datasets, exports, and new training outputs.</div>
          <div class="meta form-error" id="settings-error" role="alert" hidden></div>
          <div class="settings-actions">${h.button('Save location', 'settings-save', 'secondary', !storageDirty)} ${updated}</div>
        </section>

        ${mode === 'advanced' ? `<section class="card span-6 settings-card">
          <div class="card-head"><h2>Training</h2></div>
          <div class="settings-list">
            <div class="setting-row"><div><div class="item-title">Checkpoints after a run</div><div class="muted">The trained adapter is always kept.</div></div>
              <span>${h.button('Keep last', 'settings-keep-last', keepAll ? 'ghost small' : 'small')} ${h.button('Keep all', 'settings-keep-all', keepAll ? 'small' : 'ghost small')}</span></div>
          </div>
          <div class="label stack-4">Reliability & privacy</div>
          <div class="settings-list">
            ${privacyRow('Keep processing local', 'No dataset upload without permission.')}
            ${privacyRow('Save recovery points', 'Resume interrupted runs.')}
            ${privacyRow('Pause on high temperature', 'Protect the graphics card.')}
            ${privacyRow('Share anonymous usage data', 'Basic stability info only.')}
          </div>
          ${hasGatedModel ? `<div class="label stack-4">Hugging Face token</div>
          <div class="row stack-2"><span class="field field-grow"><input id="hf-token" type="password" autocomplete="off" placeholder="hf_?"></span><span>${h.button('Save token', 'token-save', 'small')}</span></div>
          <div class="meta" id="token-status"></div>` : ''}
        </section>

        <section class="card span-6 settings-card">
          <div class="card-head"><h2>Move data folder</h2></div>
          <div class="field">
            <label for="storage-new-location">New app data folder</label>
            <input id="storage-new-location" type="text" value="${h.esc(s.managed_root || s.data_directory)}" autocomplete="off" spellcheck="false" />
          </div>
          <div class="meta">${sameStorageRoot ? 'Moves app data after a verified copy.' : 'Moves the app data folder; the current dataset/export folder stays where it is.'}</div>
          <div class="meta" id="storage-disk-result" role="status"></div>
          <div class="settings-actions">${h.button('Choose folder', 'storage-choose:settings', 'ghost small')} ${h.button('Check space', 'storage-disk-check:settings', 'ghost small')} ${h.button('Move data', 'storage-move', 'secondary small')}</div>
        </section>

        <section class="card span-12 settings-card">
          <div class="card-head"><div><h2>Storage & diagnostics</h2></div><div class="settings-actions">${h.iconTextButton('Open data folder', 'storage-open:root', 'folder', 'ghost small')} ${h.button('Refresh', 'storage-refresh', 'ghost small')}</div></div>
          <div id="settings-storage">${storagePanelHtml()}</div>
          <details class="details stack-4">
            <summary>Diagnostics</summary>
            <div class="stack-3">${window.TS.history ? window.TS.history.diagnosticsPanelHtml() : ''}</div>
          </details>
        </section>` : ''}

        ${window.TS.machine.state.hardware ? window.TS.machine.machineSense(window.TS.machine.state.hardware, window.TS.machine.state.preflight, false, false) : `<section class="card span-12"><div class="label">Your computer</div><p class="muted">Hardware check unavailable right now.</p></section>`}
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
    storageInFlight = (async () => {
      try {
        const res = await api.storage();
        if (api.ok(res) && res.data && res.data.categories) {
          state.storage = res.data;
        }
      } catch { /* keep previous storage on transient failure */ }
      finally { storageInFlight = null; }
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
      if (!window.TS.machine.state.hardware) {
        void window.TS.machine.ensureHardware().then(() => {
          if (h.isStale(generation)) return;
          if (window.TS.shell && window.TS.shell.currentRoute() === 'settings') window.TS.shell.render('settings');
        }).catch(() => null);
      }
      const mode = (window.TS.guided && window.TS.guided.state.mode) || 'simple';
      // Storage overview is shown in Advanced mode only.
      const storagePromise = mode === 'advanced' ? loadStorage() : null;
      view.innerHTML = screenHtml(state.cache, hasGatedModel);
      h.finishRender(view);
      if (storagePromise) {
        storagePromise.then(() => {
          if (h.isStale(generation)) return;
          const el = h.$('#settings-storage');
          if (el) el.innerHTML = storagePanelHtml();
        });
      }
      return;
    } catch (err) {
      if (h.isStale(generation)) return;
      const msg = err && err.message ? String(err.message) : 'unknown error';
      view.innerHTML = h.messageScreen("Can't reach local backend",
        `<p class="muted">TuningSea couldn't reach its local backend, so your settings can't be loaded.</p>
         ${h.button('Restart local service', 'backend-retry')}
         <details><summary>Details</summary><pre>${h.esc(msg)}</pre></details>`);
    }
    h.finishRender(view);
  }

  function showError(message) {
    const el = h.$('#settings-error');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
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
      if (btn) { btn.disabled = false; btn.textContent = 'Save location'; }
    } catch (err) {
      showError(`Couldn't save: ${err && err.message ? err.message : 'unknown error'}`);
      if (btn) { btn.disabled = false; btn.textContent = 'Save location'; }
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

  async function useFirstRunChoice() {
    const status = h.$('#first-run-status');
    let target = ((h.$('#first-run-path') || {}).value || '').trim();
    if (!target) target = (state.cache && state.cache.managed_root) || (state.cache && state.cache.data_directory) || '';
    if (!target) { if (status) status.textContent = 'Choose a folder first.'; return; }
    const check = await diskCheckFromValue(target, 'first-run-status', '');
    if (!check) return;
    if (status) status.textContent = 'Saving...';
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
    const s = settingsData || state.cache;
    if (!s || s.storage_location_chosen) return;
    if (!h.$('#modal') || h.$('#modal').open) return;
    const current = s.managed_root || s.data_directory || '';
    h.openModal(`<div class="first-run-wizard">
      <h2>Choose a storage folder</h2>
      <p class="muted">Models and project data are stored here. You can change this later in Settings.</p>
      <div class="field stack-3">
        <label for="first-run-path">Storage folder</label>
        <input id="first-run-path" type="text" autocomplete="off" spellcheck="false" value="${h.esc(current)}" />
      </div>
      <div class="meta" id="first-run-status" role="status"></div>
      <div class="first-run-actions">
        ${h.button('Choose folder', 'storage-choose:first-run', 'ghost small')}
        <span class="first-run-actions-main">${h.button('Continue', 'first-run-use', 'primary')}</span>
      </div>
    </div>`);
    setTimeout(() => diskCheckFromValue(current, 'first-run-status', ''), 50);
  }

  function diskCheckFromValue(target, statusId, prefix) {
    const status = h.$('#' + statusId);
    if (!status) return Promise.resolve(null);
    if (!target) { status.textContent = 'Choose a folder first.'; return Promise.resolve(null); }
    status.textContent = 'Checking space...';
    return api.storageCheck(target).then((res) => {
      if (!api.ok(res) || !res.data) {
        status.textContent = (res && res.data && res.data.error && res.data.error.message) || 'Could not check that folder.';
        return null;
      }
      const d = res.data;
      status.textContent = `${prefix}${fmtSize(d.free_bytes)} free on ${d.drive}.${d.exists ? '' : ' Folder will be created.'}`;
      return d;
    }).catch(() => { status.textContent = 'Could not check that folder.'; return null; });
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
    maybeShowFirstRun, useFirstRunChoice,
    diskCheckFromValue, cacheFrom,
  };
})();
