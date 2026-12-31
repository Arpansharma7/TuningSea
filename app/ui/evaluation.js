'use strict';
/* evaluation.js — ask the trained model (base vs tuned) side by side.
 * Real backend inference only. Automatic scoring is hidden for now.
 *
 * 2026-12-30 (alternative A, "prompt rail + two answer lanes"): the ask
 * screen is now a small chat: the composer sends one question to both models,
 * two lanes answer in parallel (starting model vs your model, each with its
 * own identity header), a calm line says whether the answers differ, and the
 * last five questions stay in a compact history so a good prompt can be
 * replayed. Nothing is scored or invented; every string is the backend text.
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
    history: [],       // this-session asks: { no, runId, prompt, base_answer, tuned_answer, same }
  };
  let historyNo = 0;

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
      ? '<button type="button" class="button ghost btn-ghost" data-action="run-rename:' + esc(selectedId) + '">Rename run</button>'
      : '';
    return '<div class="field field-compact"><label for="eval-run-picker">Trained model</label>'
      + '<div class="eval-run-row"><select id="eval-run-picker">' + options + '</select>' + rename + '</div></div>';
  }

  // --- the two answer lanes ------------------------------------------------
  // One lane = identity header (dot, who, which model) + answer body. While
  // both models are thinking the body shows a quiet skeleton instead of a
  // spinner so the layout never jumps when the answers land.
  function laneHtml(kind, label, sub, text, thinking) {
    const head = '<header class="eval-lane-head">'
      + '<span class="eval-lane-dot" aria-hidden="true"></span>'
      + '<span class="eval-lane-label">' + esc(label) + '</span>'
      + (sub ? '<span class="eval-lane-sub" title="' + esc(sub) + '">' + esc(sub) + '</span>' : '')
      + '</header>';
    if (thinking) {
      return '<article class="eval-lane eval-lane--' + kind + ' eval-lane--busy">' + head
        + '<div class="eval-thinking" role="status" aria-label="Asking">' + h.dotMatrix('wave', 'Asking') + '<span>Thinking…</span></div>'
        + '<div class="eval-skeleton" aria-hidden="true"><i></i><i></i><i></i></div></article>';
    }
    return '<article class="eval-lane eval-lane--' + kind + '">' + head
      + '<div class="eval-answer">' + esc(text || 'No answer returned.') + '</div></article>';
  }

  function compareHtml(result, run) {
    const S = h.simple();
    const baseLabel = S.tryBaseLabel || 'Starting model';
    const yourLabel = S.tryYourLabel || 'Your model';
    const baseModel = run && run.repo_id ? String(run.repo_id).split('/').pop() : '';
    const mine = run ? runLabel(run) : '';
    if (state.busy) {
      return '<div class="eval-lanes">' + laneHtml('base', baseLabel, baseModel, null, true) + laneHtml('tuned', yourLabel, mine, null, true) + '</div>';
    }
    if (!result) return '';
    const same = String(result.base_answer || '').trim() === String(result.tuned_answer || '').trim();
    return '<p class="eval-diff"><span class="eval-diff-dot" aria-hidden="true"></span>'
      + (same ? 'Both models gave the same answer.' : 'The two answers differ.') + '</p>'
      + '<div class="eval-lanes">' + laneHtml('base', baseLabel, baseModel, result.base_answer) + laneHtml('tuned', yourLabel, mine, result.tuned_answer) + '</div>';
  }

  // --- composer ------------------------------------------------------------
  function promptFormHtml(buttonAction, opts = {}) {
    const S = h.simple();
    const askLabel = opts.askLabel || S.tryAskLabel || 'Ask your model a question';
    const askText = state.busy
      ? (opts.askingText || S.tryAsking || 'Asking...')
      : (opts.askButton || S.tryAskButton || 'Ask');
    return `<div class="eval-composer">
        <label class="sr-only" for="eval-prompt">${esc(askLabel)}</label>
        <textarea id="eval-prompt" rows="2" placeholder="What is the capital of France?"${state.busy ? ' disabled' : ''}>${esc(state.prompt)}</textarea>
        <div class="eval-composer-foot">
          <span class="eval-hint">Ctrl + Enter sends</span>
          ${h.button(askText, buttonAction, 'primary', state.busy)}
        </div>
      </div>
      ${state.error ? `<div class="error-card" role="alert"><p>${esc(state.error)}</p></div>` : ''}`;
  }

  // --- this-session history -----------------------------------------------
  function historyFor(runId) {
    return (state.history || []).filter((x) => Number(x.runId) === Number(runId));
  }

  function historyHtml(runId) {
    const mine = historyFor(runId).slice(0, 5);
    if (!mine.length) return '';
    const items = mine.map((x) => '<button type="button" class="eval-hist-item" data-action="eval-history:' + esc(x.no) + '">'
      + '<span class="eval-hist-q">' + esc(x.prompt) + '</span>'
      + '<span class="eval-hist-mark">' + (x.same ? 'same' : 'differs') + '</span>'
      + '</button>').join('');
    return '<div class="eval-history"><div class="label">Asked in this session</div>' + items + '</div>';
  }

  function replay(no) {
    const hit = (state.history || []).find((x) => Number(x.no) === Number(no));
    if (!hit) return;
    state.prompt = hit.prompt;
    state.result = { prompt: hit.prompt, base_answer: hit.base_answer, tuned_answer: hit.tuned_answer };
    state.error = '';
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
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
      if (res.status === 200 && res.data) {
        state.result = res.data;
        const base = String(res.data.base_answer || '').trim();
        const tuned = String(res.data.tuned_answer || '').trim();
        historyNo += 1;
        state.history = [{
          no: historyNo,
          runId: id,
          prompt: prompt.trim(),
          base_answer: res.data.base_answer || '',
          tuned_answer: res.data.tuned_answer || '',
          same: base === tuned,
        }].concat(state.history || []).slice(0, 20);
      } else {
        state.error = (res.data && res.data.error && res.data.error.message) || 'Asking failed. Try again.';
      }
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
    return `<section class="card span-12 trial-card">
      ${promptFormHtml('eval-ask-guided')}
      ${compareHtml(state.result, run)}
      ${state.result && !state.busy ? h.button(S.trySaveButton || 'Save my model', 'simple-goto-save', 'big-action primary') : ''}
    </section>`;
  }

  // The matchup strip: who is answering whom, before any question is asked.
  function matchUpHtml(run) {
    const S = h.simple();
    const base = run && run.repo_id ? String(run.repo_id).split('/').pop() : 'Starting model';
    const mine = run ? runLabel(run) : '';
    return `<div class="eval-matchup">
        <div class="eval-side eval-side--base"><span class="eval-side-key">Starting model</span><span class="eval-side-name">${esc(base)}</span></div>
        <span class="eval-vs" aria-hidden="true">vs</span>
        <div class="eval-side eval-side--tuned"><span class="eval-side-key">${esc(S.tryYourLabel || 'Your model')}</span><span class="eval-side-name" title="${esc(mine)}">${esc(mine)}</span></div>
      </div>`;
  }

  async function renderScreen() {
    const view = h.$('#view');
    if (!view) return;
    const generation = h.bumpGeneration();
    // Paint immediately; fill once the run list arrives.
    view.innerHTML = `<div class="page">
      ${h.pageHead('Check your trained model', 'Evaluation', '', '', { eyebrow: true, compact: true })}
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
    const ready = Boolean(run);
    const body = !ready
      ? `<div class="eval-choose">
           <span class="eval-choose-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M4 12h10"/><path d="M4 17h7"/><circle cx="18" cy="16" r="3"/><path d="m20.2 18.2 1.8 1.8"/></svg></span>
           <p class="eval-choose-title">Select a trained model above</p>
         </div>
         <div class="eval-lanes eval-lanes--ghost" aria-hidden="true">
           <div class="eval-lane eval-lane--base"><div class="eval-lane-ghost">Starting model answer appears here</div></div>
           <div class="eval-lane eval-lane--tuned"><div class="eval-lane-ghost">Your model answer appears here</div></div>
         </div>`
      : `${matchUpHtml(run)}
         ${promptFormHtml('eval-ask-advanced', { askLabel: 'Your question', askButton: 'Ask both models', askingText: 'Asking both models...' })}
         ${compareHtml(state.result, run)}
         ${historyHtml(run.id)}`;
    view.innerHTML = `<div class="page eval-page">
      ${h.pageHead('Check your trained model', 'Evaluation', '', '', { eyebrow: true, compact: true })}
      <div class="grid">
        ${state.runsError
          ? `<section class="card span-12">${h.loadErrorCard('Your training runs could not be loaded.')}</section>`
          : !runs.length
            ? `<section class="card span-12">${h.emptyState('No trained model yet', '', '<button class="button ghost small" type="button" data-route="runs">Open Runs</button>')}</section>`
            : `<section class="card span-12 eval-card">
                <div class="card-head eval-head">
                  <div><h2>Ask both models the same question</h2></div>
                  ${run ? '<span class="status-pill status-pill--success">Trained</span>' : ''}
                </div>
                ${picker}
                ${body}
              </section>`}
      </div>
    </div>`;
    h.finishRender(view);
  }

  // Scoring is hidden for now; keep a no-op to avoid stale callers breaking.
  async function score() { return; }

  window.TS.evaluation = { state, guidedTryHtml, renderScreen, ask, score, completedRun, selectRun, replay };
})();
