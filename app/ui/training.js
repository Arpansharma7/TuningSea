'use strict';
/* training.js — training jobs (slice 4) on the original Runs screen markup.
 * Progress, loss chart and logs come from the real job payload; when no job
 * exists the screen says so instead of inventing a run.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    job: null,
    jobs: [],
    timer: null,
    pollGen: 0,
    starting: false,
    batteryNote: '',
    estimate: null,
    estimateKey: '',
    sampleRows: 0,
    samplePercent: 100,
    startAgain: null,  // pending Runs-form preset from history "Start again"
    showNewRunForm: false,  // revealed via the top New run button while a run is going on
  };

  const TERMINAL = ['completed', 'failed', 'paused', 'stopped', 'interrupted'];
  const RUNNING = ['running', 'starting'];
  // Backend-active includes stopping: polling must continue until the row
  // reaches a terminal state, even though Pause/Stop controls no longer apply.
  const ACTIVE = ['starting', 'running', 'stopping'];

  function lossesOf(job) {
    return ((job && job.losses) || []).map((l) => Number(l.loss)).filter((v) => Number.isFinite(v));
  }
  function pctOf(job) {
    return job && job.total_steps ? Math.round((job.current_step || 0) * 100 / job.total_steps) : 0;
  }

  const RESUMABLE_STATUSES = ['paused', 'stopped', 'interrupted', 'failed'];

  // Resume is offered only when a checkpoint is positively known to exist.
  // The backend sends has_checkpoint/resumable explicitly; legacy payloads
  // without checkpoint info fall back to a listed checkpoint only.
  function hasCheckpoint(job) {
    if (!job) return false;
    if (typeof job.has_checkpoint === 'boolean') return job.has_checkpoint;
    if (job.checkpoint) return true;
    if (Array.isArray(job.checkpoints)) {
      return job.checkpoints.some((c) => c && c.has_trainer_state !== false);
    }
    return false;
  }

  function resumable(job) {
    if (!job || !RESUMABLE_STATUSES.includes(job.status)) return false;
    if (typeof job.resumable === 'boolean') return job.resumable && hasCheckpoint(job);
    return hasCheckpoint(job);
  }

  // Backend OOM recovery offer (detailed_job): a genuinely lighter tier.
  function lowerOffer(job) {
    if (!job || job.status !== 'failed' || job.error_code !== 'out_of_memory') return null;
    const offer = job.lower_preset_offer;
    if (!offer || typeof offer.tier !== 'string' || !offer.tier || offer.tier === job.tier) return null;
    return offer;
  }

  function recoveryButtons(job) {
    const buttons = [];
    const offer = lowerOffer(job);
    if (offer) buttons.push(h.button('Try a lighter setting', 'train-start-lighter', 'big-action'));
    if (resumable(job)) buttons.push(h.button('Resume', 'train-resume', offer ? '' : 'big-action'));
    if (!buttons.length) buttons.push(h.button('Start again', 'train-start', 'big-action'));
    return buttons.join(' ');
  }

  function errorDetailHtml(job) {
    if (!job || !job.error_detail) return '';
    return `<details class="details"><summary>Show details</summary><pre class="log">${h.esc(job.error_detail)}</pre></details>`;
  }

  async function loadEstimate(repoId, stem, tier, quant) {
    if (!api.available() || !repoId || !stem) { state.estimate = null; return null; }
    const goalOverrides = window.TS.models.goalOverrides ? window.TS.models.goalOverrides() : {};
    const overrides = quant ? { ...goalOverrides, quantization: quant } : goalOverrides;
    const key = [repoId, stem, tier, state.sampleRows || 0, JSON.stringify(overrides)].join('|');
    if (state.estimateKey === key && state.estimate) return state.estimate;
    state.estimateKey = key;
    try {
      const res = await api.trainingEstimate({
        repo_id: repoId, dataset_stem: stem, tier, overrides,
        sample_rows: state.sampleRows || undefined,
      });
      state.estimate = res && res.status === 200 ? res.data : null;
    } catch { state.estimate = null; }
    return state.estimate;
  }

  // Re-read the Advanced form controls and repaint the estimate in place.
  async function refreshEstimateFromDom() {
    const repoEl = h.$('#train-repo');
    const stemEl = h.$('#train-stem');
    const tierEl = h.$('#train-tier');
    const quantEl = h.$('#train-quant');
    const estEl = h.$('#train-estimate');
    if (!repoEl && !stemEl && !tierEl && !quantEl) return null;
    const repoId = repoEl ? repoEl.value : '';
    const stem = stemEl ? String(stemEl.value || '').trim() : '';
    const tier = tierEl ? tierEl.value || 'low' : 'low';
    const quant = quantEl ? quantEl.value : '';
    if (!repoId || !stem) {
      state.estimate = null;
      state.estimateKey = '';
      if (estEl) estEl.innerHTML = '';
      return null;
    }
    const estimate = await loadEstimate(repoId, stem, tier, quant);
    if (estEl) estEl.innerHTML = estimateHtml();
    return estimate;
  }

  function sampleRowsForPct(pct) {
    const total = (state.estimate && (state.estimate.total_rows || state.estimate.total_examples)) || 0;
    if (!total || pct >= 100) return 0;
    return Math.max(1, Math.round((total * pct) / 100));
  }

  function estimateHtml() {
    const e = state.estimate;
    if (!e) return '';
    const total = e.total_rows || e.total_examples || 0;
    const pct = state.samplePercent == null ? 100 : state.samplePercent;
    const rows = sampleRowsForPct(pct);
    const slider = total ? `<div class="field" style="margin-top:10px"><label for="train-sample-pct">Portion of dataset to train on</label><div class="row"><input type="range" id="train-sample-pct" min="1" max="100" step="1" value="${pct}" style="flex:1"><span id="train-sample-pct-label" class="meta">${pct}% · ${rows ? `about ${rows.toLocaleString()} examples` : `all ${total.toLocaleString()} examples`}</span></div></div>` : '';
    if (rows) {
      return `<div class="meta">Using ${pct}% of the dataset (${rows.toLocaleString()} examples): about ${h.esc(e.total_steps)} steps · about ${h.esc(e.estimated_minutes)} minutes (estimate).</div>${slider}`;
    }
    if (e.large) {
      return `<div class="meta"><strong>Large dataset:</strong> about ${h.esc(e.estimated_minutes)} minutes (about ${h.esc(e.total_steps)} steps) with all ${total.toLocaleString()} examples. Choose a portion below to train on less.</div>${slider}`;
    }
    return `<div class="meta">About ${h.esc(e.total_steps)} steps · about ${h.esc(e.estimated_minutes)} minutes (estimate).</div>${slider}`;
  }

  function onSamplePctInput(value, apply) {
    const pct = Math.min(100, Math.max(1, Math.round(Number(value) || 100)));
    state.samplePercent = pct;
    const rows = sampleRowsForPct(pct);
    const total = (state.estimate && (state.estimate.total_rows || state.estimate.total_examples)) || 0;
    const label = h.$('#train-sample-pct-label');
    if (label) label.textContent = rows ? `${pct}% · about ${rows.toLocaleString()} examples` : `${pct}% · all ${total.toLocaleString()} examples`;
    if (!apply) return;
    state.sampleRows = rows;
    state.estimate = null;
    state.estimateKey = '';
    refreshEstimateFromDom();
  }

  async function ensureJob() {
    // Follow the active project when one is selected (Guided binding);
    // a remembered job from another project is never shown as current.
    // On a cold session the projects list may not be loaded yet: seed the
    // active id from settings so the first job picked is that project's,
    // never an anonymous newest-overall run.
    let activeId = window.TS.projects ? window.TS.projects.activeId() : null;
    if (activeId == null && window.TS.projects && !window.TS.projects.state.loaded) {
      try {
        const settingsRes = await api.getSettings();
        if (settingsRes && settingsRes.status === 200 && settingsRes.data && settingsRes.data.active_project_id != null) {
          activeId = Number(settingsRes.data.active_project_id);
          window.TS.projects.state.activeId = activeId;
        }
      } catch { /* fall back to newest overall below */ }
    }
    if (state.job && activeId != null && Number(state.job.project_id) !== Number(activeId)) {
      state.job = null;
    }
    if (state.job) return state.job;
    try {
      const res = await api.trainingJobs(activeId == null ? undefined : activeId);
      const jobs = (res.data && res.data.jobs) || [];
      state.jobs = jobs;
      if (jobs.length) {
        const fresh = await api.trainingJob(jobs[0].id);
        if (fresh.status === 200 && fresh.data) state.job = fresh.data;
      }
    } catch { /* backend restarting */ }
    return state.job;
  }

  // Apply a history "Start again" preset to the Runs form controls.
  function applyStartAgainForm() {
    const preset = state.startAgain;
    if (!preset) return false;
    const set = (id, value) => {
      const el = h.$(`#${id}`);
      if (el && value != null) el.value = String(value);
    };
    set('train-project', preset.project_id == null ? '' : preset.project_id);
    set('train-repo', preset.repo_id || '');
    set('train-stem', preset.dataset_stem || '');
    set('train-tier', preset.tier || '');
    set('train-quant', preset.quantization || '');
    const repoOk = !preset.repo_id || (h.$('#train-repo') && h.$('#train-repo').value === String(preset.repo_id));
    const projOk = preset.project_id == null || (h.$('#train-project') && h.$('#train-project').value === String(preset.project_id));
    if (repoOk && projOk) state.startAgain = null;
    return true;
  }

  function panelHtml() {
    const S = h.simple();
    const job = state.job;
    if (!job) return '';
    if (RUNNING.includes(job.status)) {
      const pct = pctOf(job);
      const eta = job.eta_minutes != null ? String(S.trainMinutesLeft || '').replace('{n}', String(Math.ceil(job.eta_minutes))) : (S.trainWorking || '');
      return `<div class="found-box" role="status">
        <p><strong>${h.esc(eta)}</strong></p><p>${h.esc(S.trainWorking || '')}</p>
        ${h.meter(pct, true, `Learning progress: ${pct}%`)}
        ${state.batteryNote ? `<p class="meta"><strong>${h.esc(state.batteryNote)}</strong></p>` : ''}
        <div class="row"><span></span>${h.button(S.trainPause || 'Pause', 'train-pause', 'small')}</div></div>`;
    }
    if (job.status === 'stopping') {
      const pct = pctOf(job);
      return `<div class="found-box" role="status">
        <p><strong>Stopping…</strong></p><p>${h.esc(S.trainWorking || '')}</p>
        ${h.meter(pct, true, `Learning progress: ${pct}%`)}</div>`;
    }
    if (['paused', 'interrupted', 'stopped'].includes(job.status)) {
      if (resumable(job)) {
        return `<div class="found-box" role="status"><p>${h.esc(job.error_plain || S.trainWorking || '')}</p>
          ${h.button(S.trainResume || 'Continue training', 'train-resume', 'big-action')}</div>`;
      }
      return `<div class="found-box" role="status"><p>${h.esc(job.error_plain || 'Nothing was saved yet.')}</p>
        ${errorDetailHtml(job)}
        ${h.button('Start again', 'train-start', 'big-action')}</div>`;
    }
    if (job.status === 'failed') {
      return `<div class="error-card" role="alert"><h2>${h.esc(S.errorsTitle || 'Something went wrong')}</h2>
        <p>${h.esc(job.error_plain || '')}</p>${errorDetailHtml(job)}${recoveryButtons(job)}</div>`;
    }
    if (job.status === 'completed') {
      return `<div class="found-box" role="status"><p><strong>${h.esc(S.trainDone || '')}</strong></p>
        ${h.button(S.trainTryIt || 'Try it', 'simple-goto-try', 'big-action')}</div>`;
    }
    return '';
  }

  function poll() {
    clearTimeout(state.timer);
    const epoch = ++state.pollGen;
    const tick = async () => {
      if (epoch !== state.pollGen) return;
      try {
        // Track the job this poll was started for (its project may differ
        // from the active one); with no current job, follow the active
        // project's newest job like ensureJob does.
        let freshJob = null;
        if (state.job && state.job.id != null) {
          const fresh = await api.trainingJob(state.job.id);
          if (epoch !== state.pollGen) return;
          if (fresh.status === 200 && fresh.data) freshJob = fresh.data;
        }
        if (!freshJob) {
          const activeId = window.TS.projects ? window.TS.projects.activeId() : null;
          const res = await api.trainingJobs(activeId == null ? undefined : activeId);
          if (epoch !== state.pollGen) return;
          const jobs = (res.data && res.data.jobs) || [];
          state.jobs = jobs;
          if (jobs.length) {
            const fresh = await api.trainingJob(jobs[0].id);
            if (epoch !== state.pollGen) return;
            if (fresh.status === 200 && fresh.data) freshJob = fresh.data;
          }
        }
        if (freshJob) state.job = freshJob;
        const panel = h.$('#train-panel');
        if (panel) panel.innerHTML = panelHtml();
        const runsPanel = h.$('#runs-job-panel');
        if (runsPanel) runsPanel.innerHTML = runsJobHtml(state.job);
        const logEl = h.$('#run-log');
        if (logEl) logEl.textContent = state.job && state.job.log_tail && state.job.log_tail.length ? state.job.log_tail.join('\n') : 'No activity recorded yet.';
        const terminal = state.job && TERMINAL.includes(state.job.status);
        if (terminal) api.setPowerSave(false).catch(() => {});
        if (state.job && ACTIVE.includes(state.job.status)) {
          state.timer = setTimeout(tick, 2000);
        }
      } catch {
        // Backend restarting: keep polling an active job instead of dying.
        if (epoch === state.pollGen && state.job && ACTIVE.includes(state.job.status)) {
          state.timer = setTimeout(tick, 2000);
        }
      }
    };
    state.timer = setTimeout(tick, 1500);
  }

  async function startFlow() {
    if (!api.available() || state.starting) return;
    state.starting = true;
    const S = h.simple();
    const errEl = h.$('#train-error');
    try {
      await window.TS.models.ensureDownloadStatus();
      await ensureJob();
      const repoId = window.TS.models.selectedModelId();
      if (!repoId) { if (errEl) errEl.innerHTML = `<p>${h.esc(S.trainNeedModel || '')}</p>`; return; }
      const stem = window.TS.data.datasetStem();
      if (!stem) { if (errEl) errEl.innerHTML = `<p>${h.esc(S.trainNeedData || '')}</p>`; return; }
      const hw = window.TS.machine.state.hardware;
      const tier = hw && hw.machine_sense ? hw.machine_sense.tier : 'low';
      const goalOverrides = window.TS.models.goalOverrides ? window.TS.models.goalOverrides() : {};
      const goal = window.TS.models.selectedGoalId ? window.TS.models.selectedGoalId() : undefined;
      const payload = { repo_id: repoId, dataset_stem: stem, tier, overrides: goalOverrides, goal };
      const activeId = window.TS.projects ? window.TS.projects.activeId() : null;
      if (activeId != null) payload.project_id = activeId;
      if (state.sampleRows) payload.sample_rows = state.sampleRows;
      const res = await api.startTraining(payload);
      if (res.status !== 200) {
        const msg = (res.data && res.data.error && res.data.error.message) || S.errorsTitle || 'Something went wrong';
        if (errEl) errEl.innerHTML = `<p><strong>${h.esc(S.errorsTitle || '')}</strong> ${h.esc(msg)}</p>`;
        return;
      }
      state.job = res.data;
      state.showNewRunForm = false;
      api.setPowerSave(true).catch(() => {});
      state.batteryNote = '';
      try {
        const bat = await api.battery();
        state.batteryNote = bat && bat.level != null && bat.level < 0.3 && bat.onBattery ? (S.batteryWarning || '') : '';
      } catch { state.batteryNote = ''; }
      if (window.TS.shell) window.TS.shell.render();
      setTimeout(() => { const v = h.$('#view'); if (v) v.scrollTo(0, 0); }, 400);
      poll();
    } catch (err) {
      if (errEl) errEl.innerHTML = `<p><strong>${h.esc(S.errorsTitle || '')}</strong> ${h.esc(err && err.message ? err.message : '')}</p>`;
    } finally {
      state.starting = false;
    }
  }

  async function pause() {
    if (!state.job) return;
    try { await api.stopTraining(state.job.id, true); poll(); } catch { /* ignore */ }
  }
  async function stop() {
    if (!state.job) return;
    try { await api.stopTraining(state.job.id, false); poll(); } catch { /* ignore */ }
  }
  async function resume() {
    if (!state.job) return;
    try {
      const res = await api.resumeTraining(state.job.id);
      if (res.status === 200) {
        state.job = res.data;
        state.showNewRunForm = false;
        api.setPowerSave(true).catch(() => {});
        if (window.TS.shell) window.TS.shell.render();
        poll();
      } else {
        h.toast((res.data && res.data.error && res.data.error.message) || 'Could not continue training.');
      }
    } catch { /* ignore */ }
  }

  // Top "New run" button (only while a run is going on): saving the
  // current run means pausing a running one (checkpoint saved, resumable)
  // or keeping an already-paused one as-is — never deleting it — and
  // only then revealing the new-run form below the job panel.
  function openNewRunDialog() {
    const job = state.job;
    if (!job) return;
    const running = RUNNING.includes(job.status);
    const stepText = job.current_step != null && job.total_steps ? ` (step ${job.current_step} of ${job.total_steps})` : '';
    const body = running
      ? `Run #${job.id} is training now${stepText}. Pause it first — pausing saves a checkpoint you can resume later — then the new-run form opens.`
      : job.status === 'completed'
        ? `Run #${job.id} is complete and saved in its project. Starting a new run will not change it. The new-run form will open below.`
        : job.status === 'failed'
          ? `Run #${job.id} failed and is saved in its project. Starting a new run will not change it. The new-run form will open below.`
          : `Run #${job.id} is ${job.status} and saved. You can resume it any time — it will not be lost. The new-run form will open below.`;
    h.openModal(`<div class="label">Runs</div><h2>Start a new run?</h2><p class="muted">${h.esc(body)}</p><div class="modal-actions">${h.button(running ? 'Pause run & open form' : 'Keep this run & open form', 'train-new-run-confirm')}${h.button('Cancel', 'train-new-run-cancel', 'ghost')}</div>`);
  }

  function cancelNewRun() {
    h.closeModal();
  }

  async function backToRun() {
    state.showNewRunForm = false;
    await renderScreen();
    const panel = h.$('#runs-job-panel');
    if (panel) panel.scrollIntoView({ block: 'start' });
  }

  async function confirmNewRun() {
    const job = state.job;
    if (job && RUNNING.includes(job.status)) {
      await pause();
      for (let i = 0; i < 3 && state.job && RUNNING.includes(state.job.status); i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const res = await api.trainingJob(job.id);
          if (res.status === 200 && res.data) state.job = res.data;
        } catch { /* keep verifying */ }
      }
      if (state.job && RUNNING.includes(state.job.status)) {
        h.toast('Could not pause the current run. Pause it from the job panel, then try again.');
        return;
      }
    }
    state.showNewRunForm = true;
    h.closeModal();
    await renderScreen();
    const form = h.$('#new-run-form');
    if (form) form.scrollIntoView({ block: 'start' });
    const first = h.$('#train-project');
    if (first) first.focus({ preventScroll: true });
  }

  // One-click OOM recovery: start the failed run's model/dataset/project at
  // the backend-offered lighter tier (never the Guided goal preset).
  async function startLighter() {
    if (!api.available() || state.starting) return;
    const job = state.job;
    const offer = lowerOffer(job);
    if (!job || !offer) return;
    state.starting = true;
    const errEl = h.$('#train-error');
    try {
      const payload = { repo_id: job.repo_id, dataset_stem: job.dataset_stem, tier: offer.tier };
      if (job.project_id != null) payload.project_id = Number(job.project_id);
      const res = await api.startTraining(payload);
      if (res.status !== 200) {
        const msg = (res.data && res.data.error && res.data.error.message) || 'Training could not start with the lighter setting.';
        if (errEl) errEl.innerHTML = `<p><strong>${h.esc(h.simple().errorsTitle || 'Something went wrong')}</strong> ${h.esc(msg)}</p>`;
        else h.toast(msg);
        return;
      }
      state.job = res.data;
      state.showNewRunForm = false;
      api.setPowerSave(true).catch(() => {});
      state.batteryNote = '';
      if (window.TS.shell) window.TS.shell.render();
      poll();
    } catch (err) {
      const msg = 'Training could not start with the lighter setting.';
      if (errEl) errEl.innerHTML = `<p><strong>${h.esc(h.simple().errorsTitle || 'Something went wrong')}</strong> ${h.esc(err && err.message ? err.message : msg)}</p>`;
      else h.toast(msg);
    } finally {
      state.starting = false;
    }
  }

  // Original Runs progress card, fed by the real latest job (or an honest empty state).
  function runsJobHtml(job) {
    if (!job) {
      return `${h.emptyState('No training runs yet', 'Download a model, add data, then start a run from the form above or the Guided path.')}`;
    }
    const pct = pctOf(job);
    const losses = lossesOf(job);
    const headline = job.status === 'completed' ? 'Training complete'
      : job.status === 'stopping' ? 'Stopping…'
      : RUNNING.includes(job.status) ? 'Training in progress'
      : job.status === 'failed' ? 'Training failed'
      : 'Paused — ready to resume';
    const steps = `<div class="step ${job.status === 'completed' ? 'done' : 'active'}">${job.status === 'completed' ? '✓ ' : '1 '}Train</div>`;
    const controls = [];
    if (RUNNING.includes(job.status)) controls.push(h.button('Pause', 'train-pause', 'ghost'), h.button('Stop', 'train-stop', 'danger'));
    const offer = lowerOffer(job);
    if (offer) controls.push(h.button('Try a lighter setting', 'train-start-lighter', ''));
    if (resumable(job)) controls.push(h.button('Resume training', 'train-resume', ''));
    else if (!offer && RESUMABLE_STATUSES.includes(job.status)) controls.push(h.button('Start again', 'train-start', ''));
    if (job && TERMINAL.includes(job.status)) controls.push(h.button('Delete run', `storage-delete-run:${job.id}`, 'danger small'));
    const proj = job.project_id != null && window.TS.projects && window.TS.projects.state
      ? (window.TS.projects.state.projects || []).find((p) => Number(p.id) === Number(job.project_id)) : null;
    const projLabel = proj ? `${proj.name} · Run #${job.id}` : `Run #${job.id}`;
    return `<div class="card-head"><div><div class="label">${h.esc(projLabel)}</div><h2>${headline}</h2><div class="meta">${h.esc(job.repo_id || '—')} · ${h.esc(job.dataset_stem || '—')} · ${h.esc(job.tier || '—')} · ${h.esc(job.quantization || '—')}${job.sample_rows ? ` · sample ${h.esc(job.sample_rows)}` : ''}</div></div><div class="big">${Math.floor(pct)}%</div></div>
      <div class="label">Training · step ${h.esc(job.current_step || 0)} of ${h.esc(job.total_steps || 0)} · ${Math.floor(pct)}%</div>
      ${h.meter(pct, true, `Training progress: ${Math.floor(pct)}%`)}
      <div class="row meta"><span>Update ${h.esc(job.current_step || 0)} of ${h.esc(job.total_steps || 0)}</span><span>${job.eta_minutes != null ? `about ${h.esc(Math.ceil(job.eta_minutes))} minutes remaining` : ''}</span></div>
      <div class="steps" style="grid-template-columns:1fr" aria-label="Training steps">${steps}</div>
      ${job.error_plain ? `<p class="meta"><strong>${h.esc(job.error_code || 'failed')}:</strong> ${h.esc(job.error_plain)}</p>` : ''}
      ${errorDetailHtml(job)}
      <div class="row"><span class="status ${job.status === 'completed' ? 'complete' : ''}">${h.esc(job.status)}</span><div>${controls.join(' ')}</div></div>
      ${losses.length > 1 ? `<div class="label" style="margin-top:14px">Training loss</div>${h.chart(losses, { x: 'Training updates', y: 'Loss', takeaway: losses[losses.length - 1] < losses[0] ? 'Loss is falling, which means the model is learning.' : 'Loss so far — keep an eye on the trend.' })}` : ''}`;
  }

  function modelOptionsHtml() {
    const catalog = window.TS.models.state.catalog || [];
    const installedMap = (window.TS.models.state.download && window.TS.models.state.download.installed) || {};
    const selectedRepoId = window.TS.models.selectedModelId();
    return catalog.map((m) => {
      const dl = installedMap[m.id] && installedMap[m.id].downloaded;
      const selected = selectedRepoId && m.id === selectedRepoId;
      return `<option value="${h.esc(m.id)}" ${dl ? '' : 'disabled'} ${selected ? 'selected' : ''}>${h.esc(m.display_name)} (${(m.size_bytes / h.GB).toFixed(1)} GB)${dl ? '' : ' — not downloaded'}</option>`;
    }).join('');
  }

  function projectOptionsHtml() {
    const activeId = window.TS.projects ? window.TS.projects.activeId() : null;
    const list = (window.TS.projects && window.TS.projects.state.projects) || [];
    return `<option value=""${activeId == null ? ' selected' : ''}>No project</option>`
      + list.map((p) => `<option value="${h.esc(p.id)}" ${activeId != null && Number(activeId) === Number(p.id) ? 'selected' : ''}>${h.esc(p.name)}</option>`).join('');
  }

  function computerSectionHtml(gpu) {
    return `<section class="card" id="runs-computer-card"><div class="label">Your computer</div>
          ${gpu ? `<div class="metric"><div class="row"><span>Graphics card</span><span>${h.esc(gpu.present ? (gpu.name || 'graphics processor') : 'No graphics processor detected')}</span></div></div>
          <div class="metric"><div class="row"><span>Graphics memory (VRAM) ${h.info('graphics memory', 'Memory on your graphics card used during training.')}</span><span>${gpu.vram_total_bytes != null ? `${h.gb(gpu.vram_total_bytes - (gpu.vram_free_bytes || 0))} / ${h.gb(gpu.vram_total_bytes)} GB used` : 'n/a'}</span></div></div>
          <div class="metric"><div class="row"><span>GPU usage ${h.info('GPU usage', 'How much of the graphics processor is currently being used.')}</span><span class="meta">Coming soon</span></div></div>
          <div class="metric"><div class="row"><span>GPU temperature ${h.info('GPU temperature', 'Training pauses automatically if the graphics card becomes too hot.')}</span><span class="meta">Coming soon</span></div></div>` : '<p class="muted">Hardware check unavailable.</p>'}
        </section>`;
  }

  async function renderScreen() {
    const view = h.$('#view');
    if (!view) return;
    if (!api.available()) {
      view.innerHTML = h.messageScreen('Desktop bridge unavailable', '<p class="muted">This build must run inside the TuningSea desktop app.</p>');
      h.finishRender(view);
      return;
    }
    const generation = h.bumpGeneration();
    // Paint-critical state only: the current job (fast, cached after
    // first load). Catalog/download/projects/estimate fill in behind
    // the paint below (cold catalog alone measured ~9s).
    try {
      await Promise.all([
        ensureJob().catch(() => {}),
        api.trainingJobs().then((res) => { if (api.ok(res)) state.jobs = (res.data && res.data.jobs) || []; }).catch(() => {}),
      ]);
    } catch { /* panels below explain */ }
    if (h.isStale(generation)) return;
    const hw = window.TS.machine.state.hardware;
    const tier = hw && hw.machine_sense ? hw.machine_sense.tier : 'low';
    const selectedRepoId = window.TS.models.selectedModelId();
    const options = modelOptionsHtml();
    const estimateCached = state.estimate && state.estimateKey
      && state.estimateKey.startsWith([selectedRepoId, window.TS.data.datasetStem(), tier].join('|')) ? estimateHtml() : '';
    const gpu = hw ? hw.gpu : null;
    const losses = lossesOf(state.job);
    const formSection = `<section class="card span-8" id="new-run-form">
          <div class="card-head"><div><div class="label">Start training</div><h2>New run</h2></div></div>
          <div class="field"><label for="train-project">Project</label><select id="train-project">${projectOptionsHtml()}</select></div>
          <div class="field"><label for="train-repo">Model (downloaded models only)</label><select id="train-repo">${options || '<option value="">No models available</option>'}</select></div>
          ${selectedRepoId ? '' : '<div class="meta">No model downloaded yet — download one in Models first, then it appears here.</div>'}
          <div class="field" style="margin-top:10px"><label for="train-stem">Dataset name (from Add data)</label><input id="train-stem" type="text" value="${h.esc(window.TS.data.datasetStem())}" autocomplete="off" spellcheck="false"></div>
          <div class="field" style="margin-top:10px"><label for="train-tier">Computer level (preset)</label><select id="train-tier">
            ${['low', 'medium', 'high', 'unsupported'].map((t) => `<option value="${t}" ${t === tier ? 'selected' : ''}>${t}</option>`).join('')}
          </select></div>
          <div class="field" style="margin-top:10px"><label for="train-quant">Memory-saving mode</label><select id="train-quant">
            ${(() => { const gq = (window.TS.models.goalOverrides ? window.TS.models.goalOverrides().quantization : '') || '4bit'; return `<option value="4bit" ${gq === '4bit' ? 'selected' : ''}>4-bit (recommended)</option><option value="8bit" ${gq === '8bit' ? 'selected' : ''}>8-bit (more graphics memory)</option><option value="none" ${gq === 'none' ? 'selected' : ''}>None (most memory)</option>`; })()}
          </select></div>
          ${window.TS.models.goalPresetText && window.TS.models.goalPresetText() ? `<div class="meta">Guided goal preset: ${h.esc(window.TS.models.goalPresetText())}. Changing memory-saving mode above overrides that part for this run.</div>` : ''}
          <div class="meta">Settings come from presets for your computer level. Changing memory-saving mode, rounds, speed, or text length uses validated preset values only — anything else is rejected with a plain explanation.</div>
          <div id="train-estimate" class="meta" role="status">${estimateCached}</div>
          <div id="train-error" class="meta" role="alert"></div>
          <div style="margin-top:12px">${h.button('Start training', 'train-start-advanced')}</div>
        </section>`;
    const computerSection = computerSectionHtml(gpu);
    const jobSection = `<section class="card span-8" id="runs-job-panel">${runsJobHtml(state.job)}</section>`;
    const detailsSection = `<section class="card"><div class="label">Training details</div>
          ${state.job ? `<div class="big">${losses.length ? losses[losses.length - 1].toFixed(3) : '—'}</div><div class="muted">Current loss ${h.info('training loss', 'A lower training loss usually means the model is learning the examples more closely.')}</div>
          <div class="metric"><div class="row"><span>Learning rate</span><span>${h.esc(state.job.preset.learning_rate)}</span></div></div>
          <div class="metric"><div class="row"><span>Pass through data</span><span>${h.esc(state.job.preset.epochs)} epochs (preset)</span></div></div>
          <div class="metric"><div class="row"><span>Latest step ${h.info('recovery point', 'A saved checkpoint lets you resume after an interruption.')}</span><span>${h.esc(state.job.current_step || 0)}</span></div></div>` : '<p class="muted">No runs yet — details appear here after a run starts.</p>'}
        </section>
`;
    const logSection = `<section class="card span-12"><details class="details"><summary>Detailed activity</summary><pre class="log" id="run-log">${h.esc(state.job && state.job.log_tail && state.job.log_tail.length ? state.job.log_tail.join('\n') : 'No activity recorded yet.')}</pre></details></section>`;
    const richDetail = state.job && window.TS.history && window.TS.history.state && window.TS.history.state.detail
      && Number(window.TS.history.state.detail.id) === Number(state.job.id)
      && typeof window.TS.history.renderRunDetailHtml === 'function'
      ? `<section class="card span-12"><div id="history-detail" class="history-detail">${window.TS.history.renderRunDetailHtml(window.TS.history.state.detail)}</div></section>` : '';
    const goingOn = Boolean(state.job && (RUNNING.includes(state.job.status) || ['paused', 'interrupted', 'stopped', 'stopping'].includes(state.job.status)));
    const clickedRun = Boolean(state.job && window.TS.history && window.TS.history.state && window.TS.history.state.detail
      && Number(window.TS.history.state.detail.id) === Number(state.job.id));
    const showRun = Boolean(state.job && (goingOn || clickedRun) && !state.showNewRunForm);
    const firstRow = showRun ? jobSection + detailsSection : formSection + computerSection;
    const topAction = showRun ? h.button('New run', 'train-new-run') : (state.job && state.showNewRunForm ? h.button('Back to run', 'train-back-to-run', 'ghost') : '');
    view.innerHTML = `<div class="page">
      ${h.pageHead('Training', 'Runs', 'Follow active training, review saved recovery points, and pause safely when needed.', topAction)}
      <div class="grid">
        ${firstRow}
        ${showRun ? richDetail + logSection : ''}
      </div>
    </div>`;
    applyStartAgainForm();
    if (state.job && ACTIVE.includes(state.job.status)) poll();
    h.finishRender(view);
    // Background fills (localized swaps, no full re-render): catalog +
    // download status + hardware in parallel, then recommendation,
    // projects, options/estimate refresh in place.
    (async () => {
      await Promise.all([
        window.TS.models.ensureCatalog().catch(() => {}),
        window.TS.models.ensureDownloadStatus().catch(() => {}),
        window.TS.machine.ensureHardware().catch(() => {}),
      ]);
      try { await window.TS.models.ensureRecommendation(); } catch { /* recommendation stays empty */ }
      if (window.TS.projects) { try { await window.TS.projects.loadProjects(); } catch { /* select stays as painted */ } }
      if (h.isStale(generation)) return;
      const jobPanelEl = h.$('#runs-job-panel');
      if (jobPanelEl && state.job) jobPanelEl.innerHTML = runsJobHtml(state.job);
      const hwNow = window.TS.machine.state.hardware;
      const cc = h.$('#runs-computer-card');
      if (cc && hwNow && cc.innerText.includes('Hardware check unavailable')) cc.outerHTML = computerSectionHtml(hwNow.gpu);
      const tierSel = h.$('#train-tier');
      if (tierSel && hwNow && hwNow.machine_sense && hwNow.machine_sense.tier) tierSel.value = hwNow.machine_sense.tier;
      const repoSel = h.$('#train-repo');
      if (repoSel) {
        const cur = repoSel.value;
        repoSel.innerHTML = modelOptionsHtml();
        const want = cur || window.TS.models.selectedModelId();
        if (want) repoSel.value = want;
      }
      const projSel = h.$('#train-project');
      if (projSel) {
        const cur = projSel.value;
        projSel.innerHTML = projectOptionsHtml();
        if (cur) projSel.value = cur;
      }
      applyStartAgainForm();
      await refreshEstimateFromDom();
    })();
  }

  // Guided "Train" step body.
  async function guidedTrainHtml() {
    const S = h.simple();
    await Promise.all([
      window.TS.models.ensureDownloadStatus().catch(() => {}),
      ensureJob().catch(() => {}),
    ]);
    const downloadedRepo = window.TS.models.selectedModelId();
    const hwForTier = window.TS.machine && window.TS.machine.state.hardware;
    const tierForEstimate = hwForTier && hwForTier.machine_sense ? hwForTier.machine_sense.tier : 'low';
    await loadEstimate(downloadedRepo, window.TS.data.datasetStem(), tierForEstimate);
    const running = state.job && RUNNING.includes(state.job.status);
    const canStart = downloadedRepo && window.TS.data.state.result && !running && !(state.job && state.job.status === 'completed');
    return `<section class="card span-12"><div class="label">${h.esc((S.steps || [])[3] || 'Train')}</div><h1>${h.esc(S.trainHeading || 'Train your model')}</h1>
    <div id="train-panel">${panelHtml()}</div>
    <div id="train-error"></div>
    ${window.TS.models.state.download && window.TS.models.state.download.state === 'downloading' ? `<div id="model-panel">${window.TS.models.panelHtml()}</div>` : ''}
    ${!state.job || state.job.status === 'failed' ? `
      ${downloadedRepo && window.TS.data.state.result ? `<p class="muted">${h.esc(S.trainReadyNote || '')}</p>` : ''}
      ${!downloadedRepo ? `<p>${h.esc(S.trainNeedModel || '')}</p>` : ''}
      ${!window.TS.data.state.result ? `<p>${h.esc(S.trainNeedData || '')}</p>` : ''}
      ${estimateHtml()}
      <button class="button big-action" data-action="train-start" type="button" ${canStart ? '' : 'disabled'}>${h.esc(S.trainStart || 'Start training')}</button>` : ''}
    </section>`;
  }

  window.TS.training = {
    state, lossesOf, pctOf, hasCheckpoint, resumable, lowerOffer, loadEstimate, refreshEstimateFromDom, estimateHtml, onSamplePctInput, ensureJob, applyStartAgainForm, panelHtml,
    poll, startFlow, startLighter, pause, stop, resume, openNewRunDialog, confirmNewRun, cancelNewRun, backToRun, runsJobHtml, renderScreen, guidedTrainHtml,
  };
})();
