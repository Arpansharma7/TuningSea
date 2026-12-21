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
    const catalog = await ensureCatalog();
    if (h.isStale(generation)) return;
    await ensureDownloadStatus();
    if (h.isStale(generation)) return;
    const rec = await ensureRecommendation();
    if (h.isStale(generation)) return;
    const hw = window.TS.machine.state.hardware;
    const fits = rec ? rec.fits : {};
    const installedMap = (state.download && state.download.installed) || {};
    const isDownloaded = (id) => Boolean(installedMap[id] && installedMap[id].downloaded);
    const isDownloading = (id) => Boolean(
      state.download && state.download.state === 'downloading' && state.download.repo_id === id,
    );
    const rows = catalog.map((m) => `<div class="model-row">
        <div><div class="item-title">${h.esc(m.display_name)}</div><div class="meta">${h.esc(m.id)}</div><div class="muted">${h.esc(m.params_b)}B · ${(m.size_bytes / h.GB).toFixed(1)} GB · ~${h.esc(m.est_4bit_gb)} GB at 4-bit</div></div>
        <div><span class="label">License</span><div>${h.esc(m.license)}</div><div class="meta">Template: ${h.esc(m.template)}${m.gated ? ' · gated' : ''}</div></div>
        <div><span class="status ${fits[m.id] ? 'complete' : ''}">${fits[m.id] ? 'Estimated to fit' : 'Too big for this computer'}</span></div>
        ${isDownloaded(m.id)
          ? `<span class="status complete">Downloaded</span> ${h.button('Delete model', `storage-delete-model:${m.id}`, 'danger small')}`
          : isDownloading(m.id)
            ? h.button('Downloading…', `model-download:${m.id}`, 'small', true)
            : h.button('Download model', `model-download:${m.id}`, 'small')}
      </div>`).join('');
    const recModel = rec && rec.model ? catalog.find((m) => m.id === rec.model.id) : null;
    const gpuGb = hw && hw.gpu && hw.gpu.vram_total_bytes != null ? hw.gpu.vram_total_bytes / h.GB : null;
    const recPct = recModel && gpuGb ? Math.min(100, Math.round((recModel.est_4bit_gb / gpuGb) * 100)) : null;
    const recommended = recModel ? `<section class="card">
        <div class="label">Recommended</div><h2>${h.esc(recModel.display_name)}</h2>
        <p>Best estimated fit for this computer from the approved catalog.</p>
        <div class="metric"><div class="row"><span>Graphics memory needed</span><strong>About ${h.esc(recModel.est_4bit_gb)} GB</strong></div>${recPct != null ? h.meter(recPct, false, `Estimated graphics memory use: ${recPct}%`) : ''}</div>
        <p class="muted">TuningSea will use a memory-saving training method ${h.info('memory-saving training', 'QLoRA trains a small adapter while keeping the base model compact at 4-bit precision.')}</p>
        ${isDownloaded(recModel.id)
          ? `<p><span class="status complete">Downloaded</span> <span class="meta">Ready to use.</span> ${h.button('Delete model', `storage-delete-model:${recModel.id}`, 'danger small')}</p>`
          : isDownloading(recModel.id)
            ? h.button('Downloading…', `model-download:${recModel.id}`, 'full', true)
            : h.button('Download recommended model', `model-download:${recModel.id}`, 'full')}
      </section>` : '';
    view.innerHTML = `<div class="page">
      ${h.pageHead('Choose a base model', 'Models', 'Only approved models are listed. Fit is estimated from measured hardware.')}
      <div class="grid">
        <section class="card span-8">
          <div class="card-head"><div><div class="label">Compatible with your computer</div><h2>${catalog.length} approved models</h2></div><span class="pill">Stored locally</span></div>
          <div class="field" style="max-width:320px;margin-bottom:12px"><label for="model-quant">Quantization (applies when training starts)</label>
            <select id="model-quant">
              <option value="4bit" ${state.quantization === '4bit' ? 'selected' : ''}>4-bit (memory-saving, recommended)</option>
              <option value="8bit" ${state.quantization === '8bit' ? 'selected' : ''}>8-bit (needs about twice the graphics memory)</option>
              <option value="none" ${state.quantization === 'none' ? 'selected' : ''}>None (full precision, needs the most memory)</option>
            </select></div>
          <div class="meta">The download always fetches the original weights; quantization is applied when training loads the model. 8-bit and full precision need much more graphics memory than the estimates above.</div>
          <div id="model-panel">${panelHtml()}</div>
          ${rows || (state.catalogError
            ? h.loadErrorCard('The model list could not be loaded.')
            : '<p class="muted">No models available right now.</p>')}
          <div class="meta">Downloads are resumable and verified against the catalog. Gated models need a Hugging Face token (Settings → Hugging Face token), stored in the OS secure store and never logged.</div>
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
      ${goalPresetText() ? `<p class="muted">${h.esc(String(S.goalPresetLine || '').replace('{details}', goalPresetText()))}</p>` : ''}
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
