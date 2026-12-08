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
      return `<div class="step ${cls}">${i < idx ? '✓ ' : `${i + 1} `}${h.esc(label)}</div>`;
    }).join('');
    return `<section class="card span-12"><div class="steps" aria-label="Guided steps" style="margin:0">${steps}</div></section>`;
  }

  function pageWrap(stepKey, section, title, copy, bodyHtml) {
    return `<div class="page">
      ${h.pageHead(section, title, copy)}
      <div class="grid">
        ${stepBarHtml(stepKey)}
        ${bodyHtml}
      </div>
    </div>`;
  }

  function entryStep() {
    const job = window.TS.training.state.job;
    if (job && job.status === 'completed') return 'try';
    if (job) return 'train';
    if (!window.TS.data.state.result) return 'data';
    if (!window.TS.models.installedRepo()) return 'goal';
    return 'train';
  }

  async function goTo(step) {
    state.step = STEP_KEYS.includes(step) ? step : 'computer';
    if (window.TS.shell) window.TS.shell.render('guided');
  }

  async function setMode(next) {
    const target = next === 'advanced' ? 'advanced' : 'simple';
    state.mode = target;
    try { await api.setMode(target); } catch { /* keep the mode for this session */ }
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

  async function renderComputer(generation) {
    const view = h.$('#view');
    const S = h.simple();
    if (!api.available()) {
      view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
        `<section class="card span-12 message-screen"><div class="label">${h.esc(S.checkTitle || 'Your computer')}</div><h1>Desktop bridge unavailable</h1><p class="muted">This build must run inside the TuningSea desktop app.</p></section>`);
      h.finishRender(view);
      return;
    }
    try {
      const health = await window.TS.machine.ensureHealth();
      if (h.isStale(generation)) return;
      if (!health) throw new Error('backend not ready');
      const hw = await window.TS.machine.ensureHardware();
      if (h.isStale(generation)) return;
      if (!hw) {
        view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
          `<section class="card span-12 message-screen"><div class="label">${h.esc(S.checkTitle || '')}</div><h1>${h.esc(S.errorsTitle || 'Something went wrong')}</h1><p class="muted">${h.esc(S.sentenceCannot || '')}</p>${h.button(S.errorRetry || 'Try again', 'backend-retry')}</section>`);
        h.finishRender(view);
        return;
      }
      const ms = hw.machine_sense;
      const gpu = hw.gpu;
      const { color, sentence, offer, specs } = window.TS.machine.verdictSentence(ms, gpu);
      if (gpu.torch_available === false) {
        view.innerHTML = pageWrap('computer', 'Guided setup', S.gettingReadyTitle || 'Getting your computer ready', '',
          `<section class="card span-12 message-screen">
            <div class="label">${h.esc(S.checkTitle || 'Your computer')}</div>
            <h1 class="simple-verdict"><span class="light-dot light-yellow" aria-hidden="true"></span>${h.esc(S.gettingReadyTitle || 'Getting your computer ready')}</h1>
            <p>${h.esc(S.gettingReadyBody || '')}</p>
            <p class="muted">${h.esc(specs)}</p>
            <div id="runtime-panel">${window.TS.runtime.panelHtml()}</div>
            <details class="details"><summary>${h.esc(S.showDetails || 'Show technical details')}</summary>
              <div class="metric"><div class="row"><span>PID</span><span>${h.esc(health.pid)}</span></div></div>
              <div class="metric"><div class="row"><span>OS</span><span>${h.esc(health.platform)}</span></div></div>
              <div class="metric"><div class="row"><span>Python</span><span>${h.esc(health.python)}</span></div></div>
            </details>
          </section>`);
        h.finishRender(view);
        return;
      }
      view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
        `<section class="card span-12 message-screen">
          <div class="label">${h.esc(S.checkTitle || 'Your computer')}</div>
          <h1 class="simple-verdict"><span class="light-dot light-${color}" aria-hidden="true"></span>${h.esc(sentence)}</h1>
          ${offer ? `<p>${h.esc(offer)}</p>` : ''}
          <p class="muted">${h.esc(specs)}</p>
          ${ms.qlora && !ms.qlora.available ? `<div id="runtime-panel">${window.TS.runtime.panelHtml()}</div>` : ''}
          <details class="details"><summary>${h.esc(S.showDetails || 'Show technical details')}</summary>
            <div class="metric"><div class="row"><span>PID</span><span>${h.esc(health.pid)}</span></div></div>
            <div class="metric"><div class="row"><span>Uptime</span><span>${h.esc(health.uptime_seconds)}s</span></div></div>
            <div class="metric"><div class="row"><span>Schema</span><span>${h.esc(health.schema_version)}</span></div></div>
            <div class="metric"><div class="row"><span>Bind</span><span>${h.esc(health.bind.host)}</span></div></div>
            <div class="metric"><div class="row"><span>OS</span><span>${h.esc(health.platform)}</span></div></div>
            <div class="metric"><div class="row"><span>Python</span><span>${h.esc(health.python)}</span></div></div>
          </details>
          ${h.button(S.start || 'Start', 'simple-start', 'big-action')}
        </section>`);
    } catch {
      if (h.isStale(generation)) return;
      view.innerHTML = pageWrap('computer', 'Guided setup', S.checkTitle || 'Your computer', '',
        `<section class="card span-12 message-screen"><div class="label">${h.esc(S.checkTitle || '')}</div><h1>${h.esc(S.errorsTitle || 'Something went wrong')}</h1><p class="muted">${h.esc(S.sentenceCannot || '')}</p>${h.button(S.errorRetry || 'Try again', 'backend-retry')}</section>`);
    }
    h.finishRender(view);
  }

  async function renderTry(generation) {
    const view = h.$('#view');
    const S = h.simple();
    await window.TS.training.ensureJob();
    if (h.isStale(generation)) return;
    const job = window.TS.training.state.job;
    const completed = Boolean(job && job.status === 'completed');
    view.innerHTML = pageWrap('try', 'Guided setup', S.tryTitle || 'Try it', '',
      `<section class="card span-12">
        <div class="label">${h.esc(stepLabels()[4] || 'Try it')}</div>
        <h1>${h.esc(S.tryTitle || 'Try it')}</h1>
        ${completed
          ? `<p class="muted">${h.esc(S.trainDone || '')}</p>
             <div class="metric"><div class="row"><span>Output</span><span>${h.esc(job.output_dir || '')}</span></div></div>
             <p class="muted">Asking the trained model questions is not built yet — the trained adapter is saved in the folder above and listed in Runs.</p>
             ${h.button('Open Runs', 'guided-goto-runs', 'big-action')}`
          : `<p class="muted">${h.esc(S.tryBody || '')}</p>
             ${h.button(S.backToData || 'Back to your examples', 'simple-back-data', 'big-action')}`}
      </section>`);
    h.finishRender(view);
  }

  async function renderSave(generation) {
    const view = h.$('#view');
    const S = h.simple();
    let where = 'your storage folder';
    try {
      if (!window.TS.settings.state.cache) {
        const res = await api.getSettings();
        if (h.isStale(generation)) return;
        if (api.ok(res) && res.data) window.TS.settings.state.cache = { data_directory: res.data.data_directory, updated_at: res.data.updated_at || null };
      }
      if (window.TS.settings.state.cache) where = window.TS.settings.state.cache.data_directory;
    } catch { /* keep the generic wording */ }
    const job = window.TS.training.state.job;
    view.innerHTML = pageWrap('save', 'Guided setup', S.saveTitle || 'Saved on this computer', '',
      `<section class="card span-12">
        <div class="label">${h.esc(stepLabels()[5] || 'Save')}</div>
        <h1>${h.esc(S.saveTitle || 'Saved on this computer')}</h1>
        <p class="muted">${h.esc(S.saveBody || '')}</p>
        <p class="meta">${h.esc(where)}</p>
        ${job && job.output_dir ? `<div class="metric"><div class="row"><span>Latest run output</span><span>${h.esc(job.output_dir)}</span></div></div>` : ''}
        ${h.button(S.backToData || 'Back to your examples', 'simple-back-data', 'big-action')}
      </section>`);
    h.finishRender(view);
  }

  async function renderGuided() {
    const view = h.$('#view');
    if (!view) return;
    const generation = h.bumpGeneration();
    const S = h.simple();
    try {
      if (state.step === 'computer') { await renderComputer(generation); return; }
      if (state.step === 'data') {
        view.innerHTML = pageWrap('data', 'Guided setup', S.dataTitle || 'Add data', '', window.TS.data.guidedStepHtml());
        h.finishRender(view); return;
      }
      if (state.step === 'goal') {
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
      view.innerHTML = pageWrap(state.step, 'Guided setup', 'Something went wrong', '',
        `<section class="card span-12 message-screen"><h1>${h.esc(S.errorsTitle || 'Something went wrong')}</h1><p class="muted">${h.esc(err && err.message ? err.message : '')}</p>${h.button(S.errorRetry || 'Try again', 'backend-retry')}</section>`);
      h.finishRender(view);
    }
  }

  window.TS.guided = {
    state, stepLabels, stepBarHtml, entryStep, goTo, setMode,
    handleGoalContinue, renderGuided, renderComputer, renderTry, renderSave,
  };
})();
