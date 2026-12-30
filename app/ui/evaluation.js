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
    runs: [],          // completed runs available for the selector
  };

  let askSeq = 0;

  function selectRun(runId) {
    const next = runId == null || runId === '' ? null : Number(runId);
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

  async function completedRuns() {
    try {
      const res = await api.trainingJobs();
      const jobs = (res.data && res.data.jobs) || [];
      if (!api.ok(res)) {
        state.runsError = true;
        state.runs = [];
        return [];
      }
      state.runsError = false;
      state.runs = jobs.filter((j) => j.status === 'completed');
      return state.runs;
    } catch {
      state.runsError = true;
      state.runs = [];
      return [];
    }
  }

  function projectNameFor(run) {
    const pid = run && run.project_id;
    if (pid == null) return '';
    const lists = [
      (window.TS.projects && window.TS.projects.state && window.TS.projects.state.projects) || [],
      (window.TS.history && window.TS.history.state && window.TS.history.state.projects) || [],
    ];
    for (const list of lists) {
      const hit = list.find((x) => Number(x.id) === Number(pid));
      if (hit && hit.name) return String(hit.name);
    }
    return run && run.project_name ? String(run.project_name) : '';
  }

  function runLabel(run) {
    if (!run) return '';
    const custom = h.runName ? h.runName(run.id) : '';
    const model = run.repo_id ? String(run.repo_id).split('/').pop() : 'Model';
    const project = projectNameFor(run);
    const when = run.finished_at ? new Date(run.finished_at).toLocaleString() : '';
    const suffix = when ? ' (' + when + ')' : '';
    if (custom) return custom + ' - Run #' + run.id + (project ? ' - ' + project : '') + ' - ' + model;
    return 'Run #' + run.id + (project ? ' - ' + project : '') + ' - ' + model + suffix;
  }

  function modelPickerHtml(runs, selectedId) {
    const options = ['<option value="">Choose a trained model</option>']
      .concat(runs.map((r) => '<option value="' + esc(r.id) + '"' + (Number(r.id) === Number(selectedId) ? ' selected' : '') + '>' + esc(runLabel(r)) + '</option>'))
      .join('');
    const rename = selectedId != null && selectedId !== ''
      ? '<button type="button" class="button ghost small" data-action="run-rename:' + esc(selectedId) + '">Rename run</button>'
      : '';
    return '<div class="field field-compact"><label for="eval-run-picker">Trained model</label>'
      + '<div class="eval-run-row"><select id="eval-run-picker">' + options + '</select>' + rename + '</div>'
      + '<p class="meta">Pick which trained model to compare with the starting model.</p></div>';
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
        <p class="muted">${esc(S.tryNoRun || 'Train a model first.')}</p>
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
    // Paint immediately; fill once the run list arrives.
    view.innerHTML = `<div class="page">
      ${h.pageHead('Check your trained model', 'Evaluation', '', '')}
      <div class="grid">${h.loadingCard('evaluation')}</div>
    </div>`;
    h.finishRender(view);
    const runs = await completedRuns();
    if (h.isStale(generation)) return;

    // Honor an explicit selection (e.g. Open in Evaluation from History) only
    // when it is still a completed run. Never auto-pick a model at launch.
    let run = null;
    const preselected = state.selectedRunId;
    if (preselected != null) {
      run = runs.find((j) => Number(j.id) === Number(preselected)) || null;
      if (!run) {
        try {
          const res = await api.trainingJob(preselected);
          if (res.status === 200 && res.data && res.data.status === 'completed') run = res.data;
        } catch { /* selection stays empty */ }
        if (h.isStale(generation)) return;
      }
    }
    if (run) selectRun(run.id);
    else if (preselected != null) selectRun(null);
    if (h.isStale(generation)) return;

    const picker = runs.length ? modelPickerHtml(runs, state.selectedRunId) : '';
    view.innerHTML = `<div class="page">
      ${h.pageHead('Check your trained model', 'Evaluation', '', '')}
      <div class="grid">
        ${state.runsError
          ? `<section class="card span-12">${h.loadErrorCard('Your training runs could not be loaded.')}</section>`
          : !runs.length
            ? `<section class="card span-12">${h.emptyState('No trained model yet', 'Finish a training run first, then compare the starting model with yours here.')}</section>`
            : `<section class="card span-12"><div class="card-head"><div><div class="label">Compare models</div><h2>Ask both models the same question</h2></div>${run ? '<span class="status complete">Trained</span>' : ''}</div>
                ${picker}
                ${run
                  ? `<p class="muted">Both models answer the question below.</p>
                     ${promptFormHtml('eval-ask-advanced', { askLabel: 'Your question', askButton: 'Ask both models', askingText: 'Asking both models...' })}
                     ${compareHtml(state.result)}`
                  : `<p class="muted">Select a trained model above to ask both models the same question.</p>`}
              </section>`}
      </div>
    </div>`;
    h.finishRender(view);
  }

  // Scoring is hidden for now; keep a no-op to avoid stale callers breaking.
  async function score() { return; }

  window.TS.evaluation = { state, guidedTryHtml, renderScreen, ask, score, completedRun, selectRun };
})();
