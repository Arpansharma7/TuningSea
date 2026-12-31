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

  // Status is colour + icon + label (never colour or glow alone): each state
  // gets a human word, a tone and a decorative glyph for the Runs pill.
  const STATUS_VIEW = {
    running: { label: 'Training', tone: 'accent', glyph: '▶' },
    starting: { label: 'Starting', tone: 'accent', glyph: '▶' },
    stopping: { label: 'Stopping', tone: 'warning', glyph: '■' },
    paused: { label: 'Paused', tone: 'neutral', glyph: '‖' },
    stopped: { label: 'Stopped', tone: 'neutral', glyph: '■' },
    interrupted: { label: 'Interrupted', tone: 'neutral', glyph: '‖' },
    completed: { label: 'Complete', tone: 'success', glyph: '✓' },
    failed: { label: 'Failed', tone: 'danger', glyph: '✕' },
  };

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
    if (offer) buttons.push(h.button('Try a lighter setting', 'train-start-lighter', 'big-action primary'));
    if (resumable(job)) buttons.push(h.button('Resume', 'train-resume', offer ? 'big-action' : 'big-action primary'));
    if (!buttons.length) buttons.push(h.button('Start again', 'train-start', 'big-action primary'));
    return `<div class="cta-row">${buttons.join('')}</div>`;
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
    const hintEl = h.$('#train-stem-hint');
    if (hintEl && window.TS.data && typeof window.TS.data.datasetHintText === 'function'
      && !(window.TS.data.state && window.TS.data.state.datasetsError)) {
      hintEl.textContent = window.TS.data.datasetHintText(stem);
    }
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

  function formatDuration(minutes) {
    const m = Math.max(0, Math.round(Number(minutes) || 0));
    if (m < 60) return `${m} min`;
    const hrs = Math.floor(m / 60);
    const rem = m % 60;
    return rem ? `${hrs} h ${rem} min` : `${hrs} h`;
  }

  function estimateHtml() {
    const e = state.estimate;
    if (!e) return '';
    const total = e.total_rows || e.total_examples || 0;
    const pct = state.samplePercent == null ? 100 : state.samplePercent;
    const rows = sampleRowsForPct(pct);
    const usedRows = rows || total || 0;
    const slider = total ? `<div class="field"><label for="train-sample-pct">Portion of data to train on</label><div class="slider-row"><input type="range" id="train-sample-pct" min="1" max="100" step="1" class="range-grow" value="${pct}"><span id="train-sample-pct-label" class="meta">${pct}%${usedRows ? ` · ${usedRows.toLocaleString()} examples` : ''}</span></div></div>` : '';
    const duration = formatDuration(e.estimated_minutes);
    const count = usedRows ? `${usedRows.toLocaleString()} examples` : 'this dataset';
    const steps = e.total_steps ? ` · about ${Number(e.total_steps).toLocaleString()} steps` : '';
    const note = rows ? `Using ${pct}% of the data.` : (e.large ? 'Large dataset. You can train on a smaller portion.' : 'Estimate based on your computer and selected data.');
    return `<div class="estimate-callout" role="status"><div class="estimate-callout-title">Estimated training time</div><div class="estimate-callout-value">About ${h.esc(duration)} for ${h.esc(count)}</div><div class="meta">${h.esc(note)}${h.esc(steps)}.</div></div>${slider}`;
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
        ${h.meter(pct, true, `Learning progress: ${pct}%`, { live: true })}
        ${state.batteryNote ? `<p class="meta"><strong>${h.esc(state.batteryNote)}</strong></p>` : ''}
        <div class="row"><span></span>${h.button(S.trainPause || 'Pause', 'train-pause', 'small')}</div></div>`;
    }
    if (job.status === 'stopping') {
      const pct = pctOf(job);
      return `<div class="found-box" role="status">
        <p><strong>Stopping…</strong></p><p>${h.esc(S.trainWorking || '')}</p>
        ${h.meter(pct, true, `Learning progress: ${pct}%`, { live: true })}</div>`;
    }
    if (['paused', 'interrupted', 'stopped'].includes(job.status)) {
      if (resumable(job)) {
        return `<div class="found-box" role="status"><p>${h.esc(job.error_plain || S.trainWorking || '')}</p>
          ${h.button(S.trainResume || 'Continue training', 'train-resume', 'big-action primary')}</div>`;
      }
      return `<div class="found-box" role="status"><p>${h.esc(job.error_plain || 'Nothing was saved yet.')}</p>
        ${errorDetailHtml(job)}
        ${h.button('Start again', 'train-start', 'big-action primary')}</div>`;
    }
    if (job.status === 'failed') {
      return `<div class="error-card" role="alert"><h2>${h.esc(S.errorsTitle || 'Something went wrong')}</h2>
        <p>${h.esc(job.error_plain || '')}</p>${errorDetailHtml(job)}${recoveryButtons(job)}</div>`;
    }
    if (job.status === 'completed') {
      return `<div class="found-box" role="status"><p><strong>${h.esc(S.trainDone || '')}</strong></p>
        ${h.button(S.trainTryIt || 'Try it', 'simple-goto-try', 'big-action primary')}</div>`;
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

  // A start failure stays on the form that failed: danger-tinted block with a
  // Retry that re-reads the form (same action as Start training). Guidance
  // hints (need a model / need data) keep the neutral <p> path.
  function showFormError(message) {
    const errEl = h.$('#train-error');
    if (!errEl) return;
    errEl.innerHTML = `<div class="train-error">${h.esc(message)}${h.button('Try again', 'train-start-advanced', 'ghost small')}</div>`;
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
        const msg = (res.data && res.data.error && res.data.error.message) || 'Training could not start. Try again.';
        showFormError(msg);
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
      showFormError(err && err.message ? err.message : 'Training could not start. Try again.');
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
    h.openModal(`<div class="label">Runs</div><h2>Start a new run?</h2><p class="muted">${h.esc(body)}</p><div class="modal-actions">${h.button('Cancel', 'train-new-run-cancel', 'ghost')}${h.button(running ? 'Pause run & open form' : 'Keep this run & open form', 'train-new-run-confirm', 'primary')}</div>`);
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
        if (errEl) showFormError(msg);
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
      if (errEl) showFormError(err && err.message ? err.message : msg);
      else h.toast(msg);
    } finally {
      state.starting = false;
    }
  }

  // Original Runs progress card, fed by the real latest job (or an honest empty
  // state that offers the one next action instead of a dead end).
  function runsJobHtml(job) {
    if (!job) {
      const hasModel = Boolean(window.TS.models && typeof window.TS.models.selectedModelId === 'function'
        && window.TS.models.selectedModelId());
      const hasData = Boolean(window.TS.data && typeof window.TS.data.datasetStem === 'function'
        && window.TS.data.datasetStem());
      const next = !hasModel
        ? `<button class="button ghost btn-ghost small btn-sm" data-route="models" type="button">Open Models</button>`
        : !hasData
          ? `<button class="button ghost btn-ghost small btn-sm" data-route="data" type="button">Add data</button>`
          : '';
      return `${h.emptyState('No training runs yet', '', next)}`;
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
    if (RUNNING.includes(job.status)) controls.push(h.button('Pause', 'train-pause', 'ghost small'), h.button('Stop', 'train-stop', 'danger small'));
    const offer = lowerOffer(job);
    if (offer) controls.push(h.button('Try a lighter setting', 'train-start-lighter', 'secondary small'));
    if (resumable(job)) controls.push(h.button('Resume training', 'train-resume', 'primary small'));
    else if (!offer && RESUMABLE_STATUSES.includes(job.status)) controls.push(h.button('Start again', 'train-start', 'primary small'));
    if (job && TERMINAL.includes(job.status)) controls.push(h.button('Delete run', `storage-delete-run:${job.id}`, 'danger small'));
    const proj = job.project_id != null && window.TS.projects && window.TS.projects.state
      ? (window.TS.projects.state.projects || []).find((p) => Number(p.id) === Number(job.project_id)) : null;
    const customRunName = h.runName ? h.runName(job.id) : '';
    const runIdLabel = customRunName ? `${customRunName} · Run #${job.id}` : `Run #${job.id}`;
    const projLabel = proj ? `${proj.name} · ${runIdLabel}` : runIdLabel;
    const view = STATUS_VIEW[job.status] || { label: job.status, tone: 'neutral', glyph: '●' };
    const live = RUNNING.includes(job.status) || job.status === 'stopping';
    const etaRow = job.eta_minutes != null && live
      ? `<div class="row meta"><span>Time left</span><span class="num">about ${h.esc(Math.ceil(job.eta_minutes))} minutes</span></div>`
      : '';
    return `<div class="card-head"><div><div class="label">${h.esc(projLabel)}</div><h2>${headline}</h2><div class="meta">${h.esc(job.repo_id || '—')} · ${h.esc(job.dataset_stem || '—')} · ${h.esc(job.tier || '—')} · ${h.esc(job.quantization || '—')}${job.sample_rows ? ` · sample ${h.esc(job.sample_rows)}` : ''}</div></div><div class="runs-metric"><span class="runs-metric-label">Progress</span><span class="runs-metric-value">${Math.floor(pct)}%</span></div></div>
      <div class="label runs-eyebrow">Training · step ${h.esc(job.current_step || 0)} of ${h.esc(job.total_steps || 0)}</div>
      ${h.meter(pct, true, `Training progress: ${Math.floor(pct)}%`, { live })}
      ${etaRow}
      <div class="steps steps-single" aria-label="Training steps">${steps}</div>
      ${job.error_plain ? `<p class="meta">${h.esc(job.error_plain)}</p>` : ''}
      ${errorDetailHtml(job)}
      <div class="row"><span>${h.statusPill(view.label, view.tone, { glyph: view.glyph })}</span><div class="runs-controls" role="group" aria-label="Run actions">${controls.join('')}</div></div>
      ${losses.length > 1 ? `<div class="label stack-4">Training loss</div>${h.chart(losses, {})}` : ''}`;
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
    const hw = window.TS.machine && window.TS.machine.state ? window.TS.machine.state.hardware : null;
    if (hw && window.TS.machine && typeof window.TS.machine.machineSense === 'function') {
      return window.TS.machine.machineSense(hw, window.TS.machine.state.preflight, false, true, { id: 'machine-card', className: 'span-4' });
    }
    return `<section class="card computer-panel span-4" id="machine-card"><div class="card-head"><h2 class="label">Your computer</h2></div>
          ${gpu ? `<p class="muted">${h.esc(gpu.present ? (gpu.name || 'graphics processor') : 'No graphics processor detected')}</p>` : '<p class="muted">Hardware unavailable.</p>'}
        </section>`;
  }

  function syncDatasetSelect() {
    const el = h.$('#train-stem');
    const dataMod = window.TS.data;
    if (!el || !dataMod || typeof dataMod.datasetOptionsHtml !== 'function') return;
    const current = String(el.value || '');
    const want = current || (typeof dataMod.defaultTrainingStem === 'function' ? dataMod.defaultTrainingStem() : '');
    el.innerHTML = dataMod.datasetOptionsHtml(want);
    if (Array.isArray(el.options) && Array.from(el.options).some((o) => o.value === want)) el.value = want;
    const hint = h.$('#train-stem-hint');
    if (hint && typeof dataMod.datasetHintText === 'function') hint.textContent = dataMod.datasetHintText(want);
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
    view.innerHTML = `<div class="page">
      ${h.pageHead('Training', 'Runs', '', '', { eyebrow: true, compact: true })}
      <div class="grid">${h.loadingCard('runs')}</div>
    </div>`;
    h.finishRender(view);
    // Paint-critical state only: the current job (fast, cached after
    // first load). Catalog/download/projects/estimate fill in behind
    // the paint below (cold catalog alone measured ~9s).
    const dataMod = window.TS.data || {};
    const datasetsReady = typeof dataMod.ensureDatasets === 'function'
      ? dataMod.ensureDatasets({ silent: true }).catch(() => {})
      : Promise.resolve();
    try {
      await Promise.all([
        ensureJob().catch(() => {}),
        api.trainingJobs().then((res) => { if (api.ok(res)) state.jobs = (res.data && res.data.jobs) || []; }).catch(() => {}),
        datasetsReady,
      ]);
    } catch { /* panels below explain */ }
    if (h.isStale(generation)) return;
    const hw = window.TS.machine.state.hardware;
    const tier = hw && hw.machine_sense ? hw.machine_sense.tier : 'low';
    const selectedRepoId = window.TS.models.selectedModelId();
    const options = modelOptionsHtml();
    const estimateCached = state.estimate && state.estimateKey
      && state.estimateKey.startsWith([selectedRepoId, window.TS.data.datasetStem(), tier].join('|')) ? estimateHtml() : '';
    const preferredStem = state.startAgain && state.startAgain.dataset_stem ? String(state.startAgain.dataset_stem) : '';
    const stemValue = preferredStem || (typeof dataMod.defaultTrainingStem === 'function'
      ? dataMod.defaultTrainingStem()
      : (typeof dataMod.datasetStem === 'function' ? dataMod.datasetStem() : ''));
    const stemOptions = typeof dataMod.datasetOptionsHtml === 'function'
      ? dataMod.datasetOptionsHtml(stemValue)
      : `<option value="${h.esc(stemValue)}" selected>${h.esc(stemValue)}</option>`;
    const stemHint = typeof dataMod.datasetHintText === 'function' ? dataMod.datasetHintText(stemValue) : '';
    const datasetsError = Boolean(dataMod.state && dataMod.state.datasetsError);
    const retryLabel = (window.STRINGS && window.STRINGS.insights && window.STRINGS.insights.tryAgain) || 'Try again';
    const gpu = hw ? hw.gpu : null;
    const losses = lossesOf(state.job);
    const tierLabels = { low: 'Low', medium: 'Medium', high: 'High', unsupported: 'Unsupported' };
    const formSection = `<section class="card span-8" id="new-run-form">
          <div class="card-head"><div><h2>New run</h2></div></div>
          <div class="form-layout">
          <div class="field"><label for="train-project">Project</label><select id="train-project" class="select">${projectOptionsHtml()}</select></div>
          <div class="field"><label for="train-repo">Model</label><select id="train-repo" class="select">${options || '<option value="">No models available</option>'}</select></div>
          ${selectedRepoId ? '' : `<div class="runs-hint"><span>No model downloaded yet. Download one in Models first.</span><button class="button ghost btn-ghost small btn-sm" data-route="models" type="button">Open Models</button></div>`}
          <div class="field"><label for="train-stem">Dataset</label><select id="train-stem" class="select">${stemOptions}</select>
            <div class="meta" id="train-stem-hint">${h.esc(stemHint)}${datasetsError ? ` ${h.button(retryLabel, 'dataset-refresh', 'ghost small')}` : ''}</div>
          </div>
          <div class="field"><label for="train-tier">Computer level</label><select id="train-tier" class="select">
            ${['low', 'medium', 'high', 'unsupported'].map((t) => `<option value="${t}" ${t === tier ? 'selected' : ''}>${tierLabels[t] || t}</option>`).join('')}
          </select><div class="meta">Detected from this computer. You can change it if needed.</div></div>
          <div class="field"><label for="train-quant">Memory-saving mode</label><select id="train-quant" class="select">
            ${(() => { const gq = (window.TS.models.goalOverrides ? window.TS.models.goalOverrides().quantization : '') || '4bit'; return `<option value="4bit" ${gq === '4bit' ? 'selected' : ''}>4-bit (recommended)</option><option value="8bit" ${gq === '8bit' ? 'selected' : ''}>8-bit (uses more graphics memory)</option><option value="none" ${gq === 'none' ? 'selected' : ''}>None (uses most memory)</option>`; })()}
          </select></div>
          <div id="train-estimate" role="status">${estimateCached}</div>
          <div id="train-error" class="meta" role="alert"></div>
          <div class="form-actions">${h.button('Start training', 'train-start-advanced', 'primary')}</div>
          </div>
        </section>`;
    const computerSection = computerSectionHtml(gpu);
    const jobSection = `<section class="card span-8" id="runs-job-panel">${runsJobHtml(state.job)}</section>`;
    const detailsSection = `<section class="card runs-details"><div class="label">Training details</div>
          ${state.job ? `<div class="big num">${losses.length ? losses[losses.length - 1].toFixed(3) : '—'}</div><div class="muted">Current loss ${h.info('training loss', 'A lower training loss usually means the model is learning the examples more closely.')}</div>
          <div class="metric"><div class="row"><span>Learning rate</span><span class="num">${h.esc(state.job.preset.learning_rate)}</span></div></div>
          <div class="metric"><div class="row"><span>Pass through data</span><span class="num">${h.esc(state.job.preset.epochs)} epochs (preset)</span></div></div>
          <div class="metric"><div class="row"><span>Latest step ${h.info('recovery point', 'A saved checkpoint lets you resume after an interruption.')}</span><span class="num">${h.esc(state.job.current_step || 0)}</span></div></div>` : '<p class="muted">No runs yet — details appear here after a run starts.</p>'}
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
    // Show the current job by default in every state; "New run" toggles the form.
    const showRun = Boolean(state.job && !state.showNewRunForm);
    const firstRow = showRun ? jobSection + detailsSection : formSection + computerSection;
    const topAction = showRun
      ? h.button('New run', 'train-new-run')
      : (state.job ? h.button('Back to run', 'train-back-to-run', 'ghost') : '');
    view.innerHTML = `<div class="page">
      ${h.pageHead('Training', 'Runs', '', topAction, { eyebrow: true, compact: true })}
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
      const cc = h.$('#machine-card');
      if (cc && hwNow && (!cc.querySelector('[data-action="preflight-check"]') || cc.textContent.includes('Hardware unavailable'))) {
        cc.outerHTML = computerSectionHtml(hwNow.gpu);
      }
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
      syncDatasetSelect();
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
    const dataStem = typeof window.TS.data.datasetStem === 'function' ? window.TS.data.datasetStem() : '';
    const hasData = Boolean(dataStem);
    await loadEstimate(downloadedRepo, dataStem, tierForEstimate);
    const running = state.job && RUNNING.includes(state.job.status);
    const canStart = downloadedRepo && hasData && !running && !(state.job && state.job.status === 'completed');
    return `<section class="card span-12">
    <div id="train-panel">${panelHtml()}</div>
    <div id="train-error"></div>
    ${window.TS.models.state.download && window.TS.models.state.download.state === 'downloading' ? `<div id="model-panel">${window.TS.models.panelHtml()}</div>` : ''}
    ${!state.job || state.job.status === 'failed' ? `
      ${downloadedRepo && hasData ? `<p class="muted">${h.esc(S.trainReadyNote || '')}</p>` : ''}
      ${!downloadedRepo ? `<p>${h.esc(S.trainNeedModel || '')}</p>` : ''}
      ${!hasData ? `<p>${h.esc(S.trainNeedData || '')}</p>` : ''}
      ${estimateHtml()}
      <button class="button primary btn-primary big-action" data-action="train-start" type="button" ${canStart ? '' : 'disabled'}>${h.esc(S.trainStart || 'Start training')}</button>` : ''}
    </section>`;
  }

  window.TS.training = {
    state, lossesOf, pctOf, hasCheckpoint, resumable, lowerOffer, loadEstimate, refreshEstimateFromDom, estimateHtml, onSamplePctInput, ensureJob, applyStartAgainForm, panelHtml,
    poll, startFlow, startLighter, pause, stop, resume, openNewRunDialog, confirmNewRun, cancelNewRun, backToRun, runsJobHtml, renderScreen, guidedTrainHtml, showFormError,
  };
})();
