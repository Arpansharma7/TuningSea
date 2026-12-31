'use strict';
/* guided.js — the Guided path (formerly "Simple mode" screens) rebuilt on
 * the original page-head/card/steps markup with the sidebar visible (the
 * Guided nav item is active). Wording comes from strings.js; every value
 * shown is real backend data. The persisted mode setting still exists
 * (Settings) but no longer hides navigation or changes the landing page.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    mode: 'simple',     // persisted setting (Settings screen), default simple
    step: 'computer',   // computer | data | goal | train | try | save
  };

  const STEP_KEYS = ['computer', 'data', 'goal', 'train', 'try', 'save'];

  function stepLabels() {
    return h.simple().steps || ['Your computer', 'Add data', 'Pick goal', 'Train', 'Try it', 'Save'];
  }
  function stepIndex(key) { return STEP_KEYS.indexOf(key); }

  function stepBarHtml(currentKey) {
    const labels = stepLabels();
    const idx = stepIndex(currentKey);
    const steps = labels.map((label, i) => {
      const cls = i === idx ? 'active' : i < idx ? 'done' : '';
      return `<div class="step ${cls}" aria-current="${i === idx ? 'step' : 'false'}">${h.esc(label)}</div>`;
    }).join('');
    return `<div class="steps guided-steps" aria-label="Guided steps">${steps}</div>`;
  }

  function pageWrap(stepKey, section, title, copy, bodyHtml) {
    const banner = window.TS.projects && typeof window.TS.projects.bannerHtml === 'function'
      ? window.TS.projects.bannerHtml()
      : '';
    return `<div class="page guided-page">
      ${h.pageHead(section, title, copy, '', { eyebrow: true, compact: true })}
      <div class="grid">
        ${banner}
        ${stepBarHtml(stepKey)}
        ${bodyHtml}
      </div>
    </div>`;
  }

  function entryStep() {
    // Project-aware first: session globals (last import anywhere, the
    // followed job cleared on project switch) sent paused projects to
    // the data step instead of back to their run.
    const active = window.TS.projects && typeof window.TS.projects.activeProject === 'function'
      ? window.TS.projects.activeProject() : null;
    if (active) {
      const st = active.latest_status || '';
      if (st === 'completed') return 'try';
      if (['running', 'starting', 'stopping', 'paused', 'interrupted', 'stopped', 'failed'].includes(st)) return 'train';
      if (!active.dataset_stem) return 'data';
      if (!window.TS.models.selectedModelId()) return 'goal';
      return 'train';
    }
    const job = window.TS.training.state.job;
    if (job && job.status === 'completed') return 'try';
    if (job) return 'train';
    if (!window.TS.data.datasetStem()) return 'data';
    if (!window.TS.models.selectedModelId()) return 'goal';
    return 'train';
  }

  async function goTo(step) {
    state.step = STEP_KEYS.includes(step) ? step : 'computer';
    if (window.TS.shell) window.TS.shell.render('guided');
  }

  async function setMode(next) {
    const target = next === 'advanced' ? 'advanced' : 'simple';
    const previous = state.mode;
    state.mode = target;
    try {
      const res = await api.setMode(target);
      if (res && typeof res.status === 'number' && res.status !== 200) {
        throw new Error((res.data && res.data.error && res.data.error.message) || 'Could not save the mode.');
      }
    } catch (err) {
      state.mode = previous;
      h.toast(`Could not save the mode: ${err && err.message ? err.message : 'unknown error'}`);
    }
    if (window.TS.shell) window.TS.shell.render();
  }

  async function handleGoalContinue() {
    const dl = window.TS.models.state.download || {};
    if (dl.state === 'ready') {
      state.step = 'train';
      if (window.TS.shell) window.TS.shell.render('guided');
    } else {
      window.TS.models.state.consent = true;
      if (window.TS.shell) window.TS.shell.render('guided');
    }
  }

  // The computer step reuses the same Machine Sense card as Projects/Runs,
  // centred in a narrow wizard column with the one wizard action beneath it.
  function computerFrame(bodyHtml) {
    return `<div class="guided-computer">${bodyHtml}</div>`;
  }

  function technicalDetailsHtml(health, full) {
    const rows = [
      ['PID', health.pid],
      ['Uptime', health.uptime_seconds != null ? `${health.uptime_seconds}s` : null],
      ['Schema', health.schema_version],
      ['Bind', health.bind ? health.bind.host : null],
      ['OS', health.platform],
      ['Python', health.python],
    ];
    const keep = full ? null : new Set(['PID', 'OS', 'Python']);
    return rows
      .filter(([key, value]) => (!keep || keep.has(key)) && value != null && value !== '')
      .map(([key, value]) => `<div class="metric"><div class="row"><span>${key}</span><span>${h.esc(String(value))}</span></div></div>`)
      .join('');
  }

  async function renderComputer(generation) {
    const view = h.$('#view');
    const S = h.simple();
    if (!api.available()) {
      view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
        computerFrame(`<section class="card span-12 message-screen"><h1>Desktop bridge unavailable</h1><p class="muted">This build must run inside the TuningSea desktop app.</p></section>`));
      h.finishRender(view);
      return;
    }
    try {
      const health = await window.TS.machine.ensureHealth();
      if (h.isStale(generation)) return;
      if (!health) throw new Error('backend not ready');
      let hw = window.TS.machine.state.hardware;
      if (!hw) {
        view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
          computerFrame(window.TS.machine.checkingCard('machine-card', 'guided-machine')));
        h.finishRender(view);
        try { hw = await window.TS.machine.ensureHardware(); } catch { hw = null; }
        if (h.isStale(generation)) return;
      }
      if (!hw) {
        view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
          computerFrame(`<section class="card span-12 message-screen"><h1>Could not check this computer</h1><p class="muted">The local service did not respond.</p>${h.button('Retry check', 'backend-retry')}</section>`));
        h.finishRender(view);
        return;
      }
      const ms = hw.machine_sense;
      const gpu = hw.gpu || {};
      const { color, sentence } = window.TS.machine.verdictSentence(ms, gpu);
      if (gpu.torch_available === false) {
        const runtimeCard = `<section class="card computer-panel guided-machine guided-runtime" id="machine-card" data-tier="low">
          <div class="verdict"><div><h1 class="bright machine-runtime-title">${h.esc(S.gettingReadyTitle || 'Getting your computer ready')}</h1></div></div>
          ${window.TS.machine.gpuIdentityHtml(gpu)}
          ${window.TS.machine.specTilesHtml(hw)}
          <div class="machine-runtime"><div id="runtime-panel">${window.TS.runtime.panelHtml()}</div></div>
          <details class="details machine-tech-details"><summary>${h.esc(S.showDetails || 'Show technical details')}</summary>
            ${technicalDetailsHtml(health, false)}
          </details>
        </section>`;
        view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '', computerFrame(runtimeCard));
        h.finishRender(view);
        return;
      }
      const cta = color === 'red'
        ? `<p class="guided-computer-note">Fast training needs an NVIDIA graphics card. You can still prepare your examples in Data.</p>`
        : h.button(S.start || 'Start', 'simple-start', 'primary big-action');
      const card = window.TS.machine.machineSense(hw, null, false, true, {
        id: 'machine-card',
        className: 'guided-machine',
        headline: sentence,
        hideCheck: true,
        promoteRuntime: true,
        primaryActionHtml: cta,
        extraDetailsHtml: technicalDetailsHtml(health, true),
      });
      view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '', computerFrame(card));
    } catch {
      if (h.isStale(generation)) return;
      view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
        computerFrame(`<section class="card span-12 message-screen"><h1>Could not check this computer</h1><p class="muted">The local service did not respond.</p>${h.button('Retry check', 'backend-retry')}</section>`));
    }
    h.finishRender(view);
  }

  async function renderTry(generation) {
    const view = h.$('#view');
    const S = h.simple();
    await window.TS.training.ensureJob();
    if (h.isStale(generation)) return;
    // Guided stays inside the active project (A10): its newest completed
    // run, even if a newer failed/running job exists elsewhere. Advanced
    // Evaluation keeps the global newest run.
    const activeId = window.TS.projects ? window.TS.projects.activeId() : null;
    const completedRun = await window.TS.evaluation.completedRun(activeId == null ? undefined : activeId);
    if (h.isStale(generation)) return;
    const job = completedRun || window.TS.training.state.job;
    const completed = Boolean(completedRun);
    if (completed) window.TS.evaluation.selectRun(completedRun.id);
    view.innerHTML = pageWrap('try', 'Guided setup', S.tryTitle || 'Try it', '',
      completed
        ? window.TS.evaluation.guidedTryHtml(job)
        : `<section class="card span-12">
            <p class="muted">${h.esc(job ? (S.tryBody || '') : (S.tryNoRun || 'Train a model first.'))}</p>
            ${h.button(S.backToData || 'Back to your examples', 'simple-back-data', 'big-action')}
          </section>`);
    h.finishRender(view);
  }

  async function renderSave(generation) {
    const view = h.$('#view');
    const S = h.simple();
    const activeId = window.TS.projects ? window.TS.projects.activeId() : null;
    try { await window.TS.library.ensureItems(true, activeId); } catch { /* panels below explain */ }
    if (h.isStale(generation)) return;
    window.TS.library.pollExports();
    const job = window.TS.training.state.job;
    const usableItems = window.TS.library.state.items.filter((i) => i.adapter && i.adapter.usable);
    const item = usableItems.find((i) => job && i.run_id === job.id) || usableItems[0] || null;
    const usable = Boolean(item && item.adapter && item.adapter.usable);
    const copyRecord = item ? window.TS.library.latestExport(item.run_id, 'adapter') : null;
    const copyDone = Boolean(copyRecord && copyRecord.status === 'completed');
    const copyActive = Boolean(copyRecord && ['queued', 'validating', 'running', 'verifying'].includes(String(copyRecord.status)));
    view.innerHTML = pageWrap('save', 'Guided setup', S.saveTitle || 'Saved on this computer', '',
      `<section class="card span-12">
        ${usable ? `
          <p>${h.esc(S.saveReady || 'Your trained model is saved on this computer.')}</p>
          <div class="metric"><div class="row"><span>${h.esc(S.saveHere || 'Saved here')}</span><span>${item.output_dir ? `<code class="file-path">${h.esc(item.output_dir)}</code>` : ''}</span></div></div>
          <div class="metric"><div class="row"><span>${h.esc(item.display_name)}</span><span>${h.esc(item.adapter.size_bytes ? (item.adapter.size_bytes / h.GB).toFixed(2) + ' GB' : '')}</span></div></div>
          <div data-export-panel="${h.esc(item.run_id)}:adapter" data-plain="1">${window.TS.library.exportStatusHtml(copyRecord, true)}</div>
          ${copyDone ? `
            <div class="cta-row">${h.button(S.tryTitle || 'Try it', 'simple-goto-try', 'big-action primary')}
            ${h.button(S.saveDone || 'Done', 'guided-goto-projects', 'big-action ghost')}</div>`
          : copyActive ? `
            <div class="cta-row">${h.button(S.saveCopyWorking || 'Preparing your copy…', `library-export:adapter:${item.run_id}`, 'big-action primary', true)}</div>`
          : `
            <div class="cta-row">${h.button(S.saveCopyButton || 'Save a copy of my model', `library-export:adapter:${item.run_id}`, 'big-action primary')}
            ${h.button(S.tryTitle || 'Try it', 'simple-goto-try', 'big-action ghost')}</div>`}
        ` : `
          <p class="muted">${h.esc(S.saveNeedRun || 'Train a model first.')}</p>
          ${h.button(S.backToData || 'Back to your examples', 'simple-back-data', 'big-action')}`}
      </section>`);
    h.finishRender(view);
  }

  async function renderGuided() {
    const view = h.$('#view');
    if (!view) return;
    const generation = h.bumpGeneration();
    const S = h.simple();
    try {
      // The Guided header shows the active project on every step (A2 banner
      // never blocks: with none selected the steps still work globally).
      if (window.TS.projects) {
        try { await window.TS.projects.ensureActive(); } catch { /* banner explains */ }
        if (h.isStale(generation)) return;
      }
      if (state.step === 'computer') { await renderComputer(generation); return; }
      if (state.step === 'data') {
        if (typeof window.TS.data.ensureDatasets === 'function') {
          try { await window.TS.data.ensureDatasets({ silent: true }); } catch { /* the step shows the retry */ }
        }
        if (h.isStale(generation)) return;
        view.innerHTML = pageWrap('data', 'Guided setup', S.dataTitle || 'Add data', '', window.TS.data.guidedStepHtml());
        h.finishRender(view); return;
      }
      if (state.step === 'goal') {
        // Preselect the active project's goal (D1); the user can still change it here.
        const active = window.TS.projects && typeof window.TS.projects.activeProject === 'function'
          ? window.TS.projects.activeProject()
          : null;
        const goalIndex = active ? ['answer', 'style', 'extract', 'summarize'].indexOf(active.goal || '') : -1;
        if (goalIndex >= 0 && window.TS.models.state) window.TS.models.state.selectedGoal = goalIndex;
        const body = await window.TS.models.guidedGoalHtml();
        if (h.isStale(generation)) return;
        view.innerHTML = pageWrap('goal', 'Guided setup', S.goalTitle || 'Pick goal', '', body);
        h.finishRender(view); return;
      }
      if (state.step === 'train') {
        const body = await window.TS.training.guidedTrainHtml();
        if (h.isStale(generation)) return;
        view.innerHTML = pageWrap('train', 'Guided setup', S.trainHeading || 'Train', '', body);
        h.finishRender(view); return;
      }
      if (state.step === 'try') { await renderTry(generation); return; }
      await renderSave(generation);
    } catch (err) {
      if (h.isStale(generation)) return;
      view.innerHTML = pageWrap(state.step, 'Guided setup', stepLabels()[stepIndex(state.step)] || 'Guided setup', '',
        `<section class="card span-12 message-screen"><h1>This step could not load</h1><p class="muted">${h.esc(err && err.message ? err.message : 'The local service did not respond.')}</p>${h.button('Retry check', 'backend-retry')}</section>`);
      h.finishRender(view);
    }
  }

  window.TS.guided = {
    state, stepLabels, stepBarHtml, entryStep, goTo, setMode,
    handleGoalContinue, renderGuided, renderComputer, renderTry, renderSave,
  };
})();
