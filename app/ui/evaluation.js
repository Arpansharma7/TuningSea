'use strict';
/* evaluation.js ? ask the trained model (base vs tuned) side by side.
 * Real backend inference only. Automatic scoring is hidden for now.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    result: null,      // last ask result {base_answer, tuned_answer, prompt}
    runsError: false,  // last runs load failed (never shown as "no runs yet")
    busy: false,
    error: '',
    prompt: '',
    selectedRunId: null,
  };

  let askSeq = 0;

  function selectRun(runId) {
    const next = runId == null ? null : Number(runId);
    if (state.selectedRunId !== next) {
      askSeq += 1;
      state.selectedRunId = next;
      state.result = null;
      state.error = '';
      state.prompt = '';
    }
  }

  function esc(v) { return h.esc(v == null ? '' : v); }

  async function completedRun(projectId) {
    try {
      const res = await api.trainingJobs(projectId == null ? undefined : projectId);
      const jobs = (res.data && res.data.jobs) || [];
      if (!api.ok(res)) {
        state.runsError = true; // failed load, not "no trained model yet"
        return null;
      }
      state.runsError = false;
      return jobs.find((j) => j.status === 'completed') || null;
    } catch {
      state.runsError = true;
      return null;
    }
  }

  function compareHtml(result) {
    if (!result) return '';
    return `<div class="compare">
      <div><div class="label">${esc(h.simple().tryBaseLabel || 'Starting model')}</div><div class="response">${esc(result.base_answer || '?')}</div></div>
      <div><div class="label">${esc(h.simple().tryYourLabel || 'Your model')}</div><div class="response">${esc(result.tuned_answer || '?')}</div></div>
    </div>`;
  }

  function promptFormHtml(buttonAction, opts = {}) {
    const S = h.simple();
    const askLabel = opts.askLabel || S.tryAskLabel || 'Ask your model a question';
    const askText = state.busy
      ? (opts.askingText || S.tryAsking || 'Asking...')
      : (opts.askButton || S.tryAskButton || 'Ask');
    return `<div class="field"><label for="eval-prompt">${esc(askLabel)}</label>
      <textarea id="eval-prompt" rows="3" placeholder="What is the capital of France?">${esc(state.prompt)}</textarea></div>
      <div class="action-row-end">${h.button(askText, buttonAction, 'small', state.busy)} </div>
      ${state.error ? `<div class="error-card" role="alert"><p>${esc(state.error)}</p></div>` : ''}`;
  }

  async function ask(runId, prompt) {
    if (!runId || !prompt || !prompt.trim() || state.busy) return;
    selectRun(runId);
    const id = Number(runId);
    const seq = ++askSeq;
    state.prompt = prompt;
    state.busy = true;
    state.error = '';
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    try {
      const res = await api.askModel(id, prompt.trim());
      if (seq !== askSeq || state.selectedRunId !== id) return;
      if (res.status === 200 && res.data) state.result = res.data;
      else state.error = (res.data && res.data.error && res.data.error.message) || 'Asking failed. Try again.';
    } catch (err) {
      if (seq === askSeq && state.selectedRunId === id) {
        state.error = err && err.message ? err.message : 'Asking failed. Try again.';
      }
    } finally {
      state.busy = false;
      if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    }
  }

  function guidedTryHtml(run) {
    const S = h.simple();
    if (!run) {
      return `<section class="card span-12"><h1>${esc(S.tryTitle || 'Try it')}</h1>
        <p class="muted">${esc(S.tryNoRun || 'Train a model first, then come back here to try it.')}</p>
        ${h.button(S.backToData || 'Back to your examples', 'simple-back-data', 'big-action')}</section>`;
    }
    return `<section class="card span-12">
      ${promptFormHtml('eval-ask-guided')}
      ${compareHtml(state.result)}
      ${state.result ? h.button(S.trySaveButton || 'Save my model', 'simple-goto-save', 'big-action') : ''}
    </section>`;
  }

  async function renderScreen() {
    const view = h.$('#view');
    if (!view) return;
    const generation = h.bumpGeneration();
    // Honor a preselected completed run (e.g. Open in Evaluation from
    // History) when it is still completed; otherwise fall back to newest.
    let run = null;
    const preselected = state.selectedRunId;
    if (preselected != null) {
      try {
        const res = await api.trainingJob(preselected);
        if (res.status === 200 && res.data && res.data.status === 'completed') run = res.data;
      } catch { /* fall back below */ }
      if (h.isStale(generation)) return;
    }
    if (!run) run = await completedRun();
    if (h.isStale(generation)) return;
    selectRun(run ? run.id : null);
    if (h.isStale(generation)) return;
    view.innerHTML = `<div class="page">
      ${h.pageHead('Check your trained model', 'Evaluation', '', '')}
      <div class="grid">
        ${run ? `
        <section class="card span-12"><div class="card-head"><div><div class="label">Run #${esc(run.id)} ? ${esc(run.repo_id)}</div><h2>Ask both models the same question</h2></div><span class="status complete">Trained</span></div>
          <p class="muted">Both models answer the question below.</p>
          ${promptFormHtml('eval-ask-advanced', { askLabel: 'Your question', askButton: 'Ask both models', askingText: 'Asking both models...' })}
          ${compareHtml(state.result)}
        </section>`
        : `<section class="card span-12">${state.runsError
          ? h.loadErrorCard('Your training runs could not be loaded.')
          : h.emptyState('No trained model yet', 'Finish a training run first, then compare the starting model with yours here.')}</section>`}
      </div>
    </div>`;
    h.finishRender(view);
  }

  // Scoring is hidden for now; keep a no-op to avoid stale callers breaking.
  async function score() { return; }

  window.TS.evaluation = { state, guidedTryHtml, renderScreen, ask, score, completedRun, selectRun };
})();
