'use strict';
/* models.js — model catalog, recommendation, downloads (slice 3) on the
 * original Models screen markup. Only backend-approved models are listed;
 * downloads show real progress, consent asks size + internet first.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    catalog: null,          // last catalog payload (array)
    catalogError: false,    // last catalog load failed (never shown as "empty")
    recommendation: null,   // models/recommend payload
    download: null,         // download status payload
    consent: false,         // guided step: consent panel showing
    quantization: '4bit',
    selectedGoal: 0,
    goalPresets: null,      // backend goal->validated preset map (from recommend)
    timer: null,
    pollGen: 0,
  };
  let downloadStarting = false;

  // Index-aligned with strings.js goals[]; ids are the backend GOAL_PRESETS keys.
  const GOAL_IDS = ['answer', 'style', 'extract', 'summarize'];

  function selectedGoalId() {
    return GOAL_IDS[state.selectedGoal] || GOAL_IDS[0];
  }

  function goalOverrides() {
    const preset = state.goalPresets && state.goalPresets[selectedGoalId()];
    return preset ? { ...preset } : {};
  }

  function goalPresetText() {
    const preset = state.goalPresets && state.goalPresets[selectedGoalId()];
    if (!preset) return '';
    const quant = preset.quantization === '8bit'
      ? 'memory-saving mode, gentler'
      : preset.quantization === 'none' ? 'full quality, no memory-saving mode' : 'memory-saving mode on';
    return `${preset.epochs} rounds of learning, examples up to ${preset.cutoff_len}, ${quant}`;
  }

  async function ensureCatalog() {
    if (state.catalog) return state.catalog;
    try {
      const res = await api.models();
      if (api.ok(res) && res.data) {
        state.catalog = res.data.models || [];
        state.catalogError = false;
      } else {
        state.catalogError = true; // failed load, not an empty catalog
      }
    } catch { state.catalogError = true; }
    return state.catalog || [];
  }

  async function ensureDownloadStatus() {
    try {
      const res = await api.modelDownloadStatus();
      if (api.ok(res)) state.download = res.data;
    } catch { /* installed unknown */ }
    return state.download;
  }

  async function ensureRecommendation() {
    if (state.recommendation) return state.recommendation;
    const hw = window.TS.machine ? await window.TS.machine.ensureHardware() : null;
    if (!hw) return null;
    try {
      const vramGb = hw.gpu && hw.gpu.vram_total_bytes != null ? hw.gpu.vram_total_bytes / h.GB : null;
      const res = await api.recommendModels(hw.machine_sense.tier, vramGb);
      if (api.ok(res)) {
        state.recommendation = res.data;
        if (res.data && res.data.goal_presets) state.goalPresets = res.data.goal_presets;
      }
    } catch { /* recommendation stays empty; screens explain */ }
    return state.recommendation;
  }

  function installedRepo() {
    const installed = (state.download && state.download.installed) || {};
    return Object.keys(installed).find((k) => installed[k].downloaded) || null;
  }

  function isDownloaded(id) {
    const installed = (state.download && state.download.installed) || {};
    return Boolean(id && installed[id] && installed[id].downloaded);
  }

  // Single model choice for Guided and Advanced: the active project's
  // last-run model when still downloaded, else the recommendation when
  // downloaded, else the first downloaded model in catalog order.
  function selectedModelId() {
    const projects = window.TS.projects || null;
    const active = projects && typeof projects.activeProject === 'function' ? projects.activeProject() : null;
    let lastRunRepo = null;
    if (active) {
      const detail = projects.state && projects.state.detail;
      if (detail && Number(detail.id) === Number(active.id) && Array.isArray(detail.runs) && detail.runs.length) {
        lastRunRepo = detail.runs[0].repo_id || null;
      }
      if (!lastRunRepo) {
        const job = window.TS.training && window.TS.training.state ? window.TS.training.state.job : null;
        if (job && Number(job.project_id) === Number(active.id)) lastRunRepo = job.repo_id || null;
      }
    }
    if (lastRunRepo && isDownloaded(lastRunRepo)) return lastRunRepo;
    const recId = state.recommendation && state.recommendation.model ? state.recommendation.model.id : null;
    if (recId && isDownloaded(recId)) return recId;
    const first = (state.catalog || []).find((m) => m && isDownloaded(m.id));
    if (first) return first.id;
    return installedRepo();
  }

  function panelHtml() {
    const S = h.simple();
    const s = state.download || {};
    if (state.consent && s.state !== 'downloading') {
      const size = state.recommendation && state.recommendation.model ? `${(state.recommendation.model.size_bytes / h.GB).toFixed(1)} GB` : '';
      return `<div class="found-box" role="status"><p>${h.esc(String(S.modelConsent || '').replace('{size}', size))}</p>
        <div class="row"><span></span><span>${h.button(S.downloadModel || 'Download', 'goal-download', 'small')} ${h.button(S.modelCancel || 'Cancel download', 'goal-cancel-consent', 'ghost small')}</span></div></div>`;
    }
    if (s.state === 'downloading') {
      return `<div class="found-box" role="status"><p>${h.esc(String(S.downloadingModel || 'Downloading…').replace('{percent}', String(s.percent || 0)))}</p>
        ${h.meter(s.percent || 0, true, `Download progress: ${s.percent || 0}%`)}
        <div class="row"><span class="meta">${h.esc(s.message || '')}</span>${h.button(S.modelCancel || 'Cancel download', 'model-cancel', 'ghost small')}</div></div>`;
    }
    if (s.state === 'ready') return `<div class="found-box" role="status"><p><strong>${h.esc(S.modelReady || '')}</strong></p></div>`;
    if (s.state && s.state !== 'idle') {
      const titles = {
        needs_token: 'A Hugging Face token is needed',
        offline: 'You are offline',
        no_disk: 'Not enough free disk space',
        cancelled: 'The download was stopped',
        error: 'The download failed',
      };
      const title = titles[s.state] || 'The download did not finish';
      return `<div class="found-box" role="alert"><p><strong>${h.esc(title)}</strong></p><p>${h.esc(s.message || '')}</p>${h.button('Retry download', 'goal-continue')}</div>`;
    }
    return '';
  }

  function updatePanels() {
    h.$$('#model-panel, #goal-model-panel').forEach((el) => { el.innerHTML = panelHtml(); });
  }

  function pollDownload() {
    clearTimeout(state.timer);
    const epoch = ++state.pollGen;
    const tick = async () => {
      if (epoch !== state.pollGen) return;
      try {
        const res = await api.modelDownloadStatus();
        if (epoch !== state.pollGen) return;
        state.download = res.data;
        updatePanels();
        if (state.download && ['downloading'].includes(state.download.state)) {
          state.timer = setTimeout(tick, 1000);
          return;
        }
        if (state.download && state.download.state === 'ready') {
          state.consent = false;
          const route = window.TS.shell && window.TS.shell.currentRoute();
          if (route === 'models' || route === 'guided') window.TS.shell.render();
        }
      } catch {
        if (epoch === state.pollGen && state.download && state.download.state === 'downloading') {
          state.timer = setTimeout(tick, 1000);
        }
      }
    };
    state.timer = setTimeout(tick, 1000);
  }

  async function startDownload(repoId) {
    if (!api.available() || downloadStarting) return;
    if (state.download && state.download.state === 'downloading') return;
    downloadStarting = true;
    try {
      const res = await api.downloadModel(repoId, state.quantization);
      state.download = res.data;
      state.consent = false;
      updatePanels();
      pollDownload();
    } catch (err) {
      h.toast(`Couldn't start the download: ${err && err.message ? err.message : 'unknown error'}`);
    } finally {
      downloadStarting = false;
    }
  }

  async function cancelDownload() {
    try {
      const res = await api.cancelModelDownload();
      state.download = res.data;
      updatePanels();
    } catch { /* ignore */ }
  }

  // Original Models screen row markup, fed by the real catalog + fit estimates.
  async function renderScreen() {
    const view = h.$('#view');
    if (!view) return;
    if (!api.available()) {
      view.innerHTML = h.messageScreen('Desktop bridge unavailable', '<p class="muted">This build must run inside the TuningSea desktop app.</p>');
      h.finishRender(view);
      return;
    }
    const generation = h.bumpGeneration();
    const [catalog] = await Promise.all([ensureCatalog(), ensureDownloadStatus()]);
    if (h.isStale(generation)) return;
    // Render immediately; recommendation depends on slow hardware detection.
    let rec = state.recommendation;
    if (!rec) {
      (async () => {
        const r = await ensureRecommendation();
        if (h.isStale(generation)) return;
        if (r && window.TS.shell && window.TS.shell.currentRoute() === 'models') window.TS.shell.render('models');
      })();
    }
    const hw = window.TS.machine.state.hardware;
    const fits = rec ? rec.fits : {};
    const installedMap = (state.download && state.download.installed) || {};
    const isDownloadedFn = (id) => Boolean(installedMap[id] && installedMap[id].downloaded);
    const isDownloading = (id) => Boolean(state.download && state.download.state === 'downloading' && state.download.repo_id === id);
    const quant = state.quantization || '4bit';
    const vramKey = quant === 'none' ? 'est_none_gb' : quant === '8bit' ? 'est_8bit_gb' : 'est_4bit_gb';
    const quantLabel = quant === 'none' ? 'full precision' : quant === '8bit' ? '8-bit' : '4-bit';
    const rows = catalog.map((m) => {
      const tooBig = rec ? !fits[m.id] : false;
      const downloaded = isDownloadedFn(m.id);
      const downloading = isDownloading(m.id);
      const pct = (state.download && state.download.repo_id === m.id) ? Math.max(0, Math.min(100, Number(state.download.percent || 0))) : 0;
      const fitCell = rec
        ? (fits[m.id] ? '<span class="fit-ok">Fits</span>' : '<span class="fit-no">Too big for this computer</span>')
        : '<span class="meta">Checking…</span>';
      const action = downloaded
        ? `<div class="model-action-cell"><span class="status-pill status-pill--success">Downloaded</span>${h.menu('More', h.menuItem('Delete model', `storage-delete-model:${m.id}`, { danger: true }), { ariaLabel: `More actions for ${m.display_name}` })}</div>`
        : downloading
          ? `<div class="model-action-cell"><div class="model-download-progress"><span class="meta">Downloading ${pct}%</span>${h.meter(pct, 'accent', `Download progress: ${pct}%`)}</div></div>`
          : h.button(tooBig ? 'Too big' : 'Download', `model-download:${m.id}`, 'secondary small', tooBig);
      return `<tr class="${tooBig && !downloaded ? 'model-row--dim' : ''}">
        <td data-label="Model"><div class="item-title">${h.esc(m.display_name)}</div><div class="meta">${h.esc(m.params_b)}B parameters</div></td>
        <td data-label="Size"><span class="tabular">${(m.size_bytes / h.GB).toFixed(1)} GB</span></td>
        <td data-label="VRAM at ${h.esc(quantLabel)}"><span class="tabular">~${h.esc(m[vramKey] ?? m.est_4bit_gb)} GB</span></td>
        <td data-label="License">${h.esc(m.license || '—')}${m.gated ? '<div class="meta">Gated</div>' : ''}</td>
        <td data-label="Fit">${fitCell}${tooBig && !downloaded ? '<div class="meta">Not enough graphics memory.</div>' : ''}</td>
        <td data-label="Action" class="model-action">${action}</td>
      </tr>`;
    }).join('');
    const recModel = rec && rec.model ? catalog.find((m) => m.id === rec.model.id) : null;
    const gpuGb = hw && hw.gpu && hw.gpu.vram_total_bytes != null ? hw.gpu.vram_total_bytes / h.GB : null;
    const recVram = recModel ? (recModel[vramKey] ?? recModel.est_4bit_gb) : null;
    const recPct = recModel && gpuGb && recVram ? Math.min(100, Math.round((recVram / gpuGb) * 100)) : null;
    const recommended = recModel ? `<section class="card model-recommendation">
        <div class="card-head"><div><div class="label">Recommended</div><h2>${h.esc(recModel.display_name)}</h2></div>${h.statusPill('Best fit', 'success')}</div>
        <p class="muted">Best estimated fit for this computer from the approved catalog.</p>
        <div class="metric"><div class="row"><span>Graphics memory needed (${h.esc(quantLabel)})</span><strong class="tabular">About ${h.esc(recVram)} GB</strong></div>${recPct != null ? h.meter(recPct, 'accent', `Estimated graphics memory use: ${recPct}%`) : ''}</div>
        <p class="meta">Memory-saving training is on. ${h.info('memory-saving training', 'Keeps the base model compact so it fits on this computer.')}</p>
        ${isDownloadedFn(recModel.id)
          ? `<div class="model-action-cell"><span class="status-pill status-pill--success">Downloaded</span><span class="meta">Ready to use.</span></div>`
          : isDownloading(recModel.id)
            ? `<div class="model-download-progress"><span class="meta">Downloading ${Math.max(0, Math.min(100, Number((state.download || {}).percent || 0)))}%</span>${h.meter(Math.max(0, Math.min(100, Number((state.download || {}).percent || 0))), 'accent', 'Download progress')}</div>`
            : h.button('Download recommended model', `model-download:${recModel.id}`, 'primary')}
      </section>` : `<section class="card model-recommendation"><div class="label">Recommended</div><p class="muted">${rec ? 'No recommended model for this computer yet.' : 'Checking this computer for a recommendation…'}</p></section>`;
    view.innerHTML = `<div class="page">
      ${h.pageHead('Choose a base model', 'Models', 'Approved base models that can run on this computer.')}
      <div class="grid">
        <section class="card span-8">
          <div class="card-head"><div><h2>Approved models</h2><p class="meta">Only approved models are shown. Downloads are verified.</p></div>
            <div class="field field-compact"><label for="model-quant">Quantization</label>
              <select id="model-quant" class="select">
                <option value="4bit" ${state.quantization === '4bit' ? 'selected' : ''}>4-bit (recommended)</option>
                <option value="8bit" ${state.quantization === '8bit' ? 'selected' : ''}>8-bit (more graphics memory)</option>
                <option value="none" ${state.quantization === 'none' ? 'selected' : ''}>None (most memory)</option>
              </select></div>
          </div>
          <div id="model-panel">${panelHtml()}</div>
          ${catalog.length ? `<div class="table-wrap"><table class="models-table"><thead><tr><th>Model</th><th>Size</th><th>VRAM at ${h.esc(quantLabel)}</th><th>License</th><th>Fit</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>` : (state.catalogError ? h.loadErrorCard('The model list could not be loaded.') : '<p class="muted">No models available right now.</p>')}
          <p class="meta">Gated models need a Hugging Face token in Settings. Tokens are stored in the OS secure store and never logged.</p>
        </section>
        ${recommended}
      </div>
    </div>`;
    h.finishRender(view);
  }

  // Guided "Pick goal" step body.
  async function guidedGoalHtml() {
    const S = h.simple();
    const rec = await ensureRecommendation();
    const goals = S.goals || [];
    const modelLine = rec && rec.model
      ? `<p>${h.esc(String(S.goalModelLine || '').replace('{params}', String(rec.model.params_b)))}</p>
         ${rec.estimated ? `<p class="meta">${h.esc(S.goalEstimated || '')}</p>` : ''}`
      : `<p>${h.esc(S.evenSmallestNeedsCard || '')}</p>`;
    return `<section class="card span-12">
      ${goals.map((g, i) => `<button class="goal-option ${i === state.selectedGoal ? 'sel' : ''}" data-action="simple-goal" data-goal="${i}" aria-pressed="${i === state.selectedGoal}" type="button">${h.esc(g)}</button>`).join('')}
      <p class="muted">${h.esc(S.goalNote || '')}</p>
      ${modelLine}
      ${goalPresetText() ? `<p class="meta">${h.esc(String(S.goalPresetLine || '').replace('{details}', goalPresetText()))}</p>` : ''}
      <div id="goal-model-panel">${panelHtml()}</div>
      ${rec && rec.model ? h.button(S.continueButton || 'Continue', 'goal-continue', 'big-action') : `<button class="button big-action" type="button" disabled>${h.esc(S.continueButton || 'Continue')}</button>`}
      ${state.download && state.download.state === 'ready' ? `<p class="meta">${h.esc(S.goalLater || '')}</p>` : ''}
    </section>`;
  }

  window.TS.models = {
    state, ensureCatalog, ensureDownloadStatus, ensureRecommendation,
    installedRepo, isDownloaded, selectedModelId, panelHtml, updatePanels, pollDownload,
    startDownload, cancelDownload, renderScreen, guidedGoalHtml,
    selectedGoalId, goalOverrides, goalPresetText,
  };
})();
