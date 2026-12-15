'use strict';
/* evaluation.js — slice 5 compare: ask the trained model, base vs tuned
 * side by side, and score the validation / held-out splits. Real backend
 * inference only (subprocess); the held-out split is scored exactly once
 * per run and the saved result is shown afterwards.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    result: null,      // last ask result {base_answer, tuned_answer, prompt}
    scores: {},        // split -> score payload (for selectedRunId only)
    busy: false,
    error: '',
    prompt: '',
    selectedRunId: null,
    metric: 'similarity', // 'similarity' | 'structure' — how the next check scores answers
  };

  let askSeq = 0;
  let scoreSeq = 0;
  let scoresSeq = 0;

  function selectRun(runId) {
    const next = runId == null ? null : Number(runId);
    if (state.selectedRunId !== next) {
      askSeq += 1;
      scoreSeq += 1;
      scoresSeq += 1;
      state.selectedRunId = next;
      state.result = null;
      state.scores = {};
      state.error = '';
      state.prompt = '';
    }
  }

  function esc(v) { return h.esc(v == null ? '' : v); }

  async function completedRun(projectId) {
    try {
      const res = await api.trainingJobs(projectId == null ? undefined : projectId);
      const jobs = (res.data && res.data.jobs) || [];
      return jobs.find((j) => j.status === 'completed') || null;
    } catch {
      return null;
    }
  }

  function compareHtml(result) {
    if (!result) return '';
    return `<div class="compare">
      <div><div class="label">${esc(h.simple().tryBaseLabel || 'Starting model')}</div><div class="response">${esc(result.base_answer || '—')}</div></div>
      <div><div class="label">${esc(h.simple().tryYourLabel || 'Your model')}</div><div class="response">${esc(result.tuned_answer || '—')}</div></div>
    </div>`;
  }

  function promptFormHtml(buttonAction, opts = {}) {
    const S = h.simple();
    const askLabel = opts.askLabel || S.tryAskLabel || 'Ask your model a question';
    const askText = state.busy
      ? (opts.askingText || S.tryAsking || 'Asking…')
      : (opts.askButton || S.tryAskButton || 'Ask');
    return `<div class="field"><label for="eval-prompt">${esc(askLabel)}</label>
      <textarea id="eval-prompt" rows="3" placeholder="What is the capital of France?">${esc(state.prompt)}</textarea></div>
      <div style="margin-top:10px">${h.button(askText, buttonAction, 'small', state.busy)} </div>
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
      <p class="meta">Compared by similar words. In Evaluation you can also check answers as structured answers (valid JSON with the right fields).</p>
      ${state.result ? h.button(S.trySaveButton || 'Save my model', 'simple-goto-save', 'big-action') : ''}
    </section>`;
  }

  function metricLabel(metric) {
    return metric === 'structure'
      ? 'Scored by structured answers: valid JSON with the right fields and values'
      : 'Scored by similar words';
  }

  function rowStatusText(r) {
    if (r.pass) return 'Matches';
    if (r.valid_json === false) return 'Not valid JSON';
    const parts = [];
    if (r.missing_fields && r.missing_fields.length) parts.push(`Missing: ${r.missing_fields.join(', ')}`);
    if (r.wrong_fields && r.wrong_fields.length) parts.push(`Wrong: ${r.wrong_fields.join(', ')}`);
    return parts.length ? parts.join(' · ') : 'Different';
  }

  function scoreCardHtml(split, label, blurb, buttonText) {
    const s = state.scores[split];
    if (!s) return `<section class="card"><div class="label">Automatic check</div><h2>${esc(label)}</h2><p class="muted">${esc(blurb)}</p>${h.button(buttonText, `eval-score-${split}`, 'ghost small', state.busy)}</section>`;
    const metric = s.metric || 'similarity';
    const rows = (s.rows || []).slice(0, 8).map((r) => `<div class="project-row"><div><div class="item-title">${esc(r.instruction)}</div><div class="meta">Expected: ${esc(r.expected)}</div></div><div class="muted">Got: ${esc(r.got)}${r.extra_fields && r.extra_fields.length ? `<div class="meta">Extra fields: ${esc(r.extra_fields.join(', '))}</div>` : ''}</div><span></span><span class="status ${r.pass ? 'complete' : ''}">${esc(rowStatusText(r))}</span></div>`).join('');
    return `<section class="card span-12"><div class="card-head"><div><div class="label">${esc(label)}</div><h2>${Math.round((s.pass_rate || 0) * 100)}% passed</h2></div><span class="pill">${esc(s.n)} checked${s.already_scored ? ' · saved result' : ''}</span></div>
      <p class="meta">${esc(metricLabel(metric))}</p>
      <div class="metric"><div class="row"><span>Average similarity</span><span>${Math.round((s.avg_f1 || 0) * 100)}%</span></div>${h.meter(Math.round((s.avg_f1 || 0) * 100), true, 'Average similarity')}</div>
      ${split === 'held_out' ? '<p class="meta">Held-out examples are checked once, with the saved result shown after that.</p>' : ''}
      ${rows}</section>`;
  }

  function metricToggleHtml() {
    const structure = state.metric === 'structure';
    return `<section class="card span-12"><div class="label">Automatic checks</div>
      <h2>Score your trained model on examples it did not train on</h2>
      <p class="muted">When your examples were imported, most were used for training and some were kept back: validation examples for everyday checking, and held-out examples for one final test. An automatic check asks your trained model those kept-back questions and compares each answer with the expected one.</p>
      <div class="row" style="margin-top:6px"><span class="meta">Scoring method</span><span>${h.button('Similar words', 'eval-metric:similarity', structure ? 'ghost small' : 'small')} ${h.button('Structured answers (JSON)', 'eval-metric:structure', structure ? 'small' : 'ghost small')}</span>
      <span class="meta">${structure ? 'Answers must be valid JSON with the right fields and values. Extra fields are reported but do not fail an answer.' : 'Answers pass when the words closely match the expected answer.'}</span></div>
      <p class="meta">Validation examples can be checked again at any time, with either method. Held-out examples are checked once only, using the method selected at that moment.</p>
    </section>`;
  }

  async function loadScores(runId) {
    const id = Number(runId);
    const seq = ++scoresSeq;
    try {
      const res = await api.evaluationScores(id);
      if (seq !== scoresSeq || state.selectedRunId !== id) return;
      if (res.status === 200 && res.data) state.scores = res.data.scores || {};
    } catch { /* scores stay empty */ }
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
    if (run) await loadScores(run.id);
    if (h.isStale(generation)) return;
    view.innerHTML = `<div class="page">
      ${h.pageHead('Check your trained model', 'Evaluation', 'Two ways to see whether training helped: ask both models the same question, or automatically check your trained model on examples it did not train on.', '')}
      <div class="grid">
        ${run ? `
        <section class="card span-12"><div class="card-head"><div><div class="label">Run #${esc(run.id)} · ${esc(run.repo_id)}</div><h2>Ask both models the same question</h2></div><span class="status complete">Trained</span></div>
          <p class="muted">Type any question below. The starting model and your trained model both answer, side by side, so you can see what training changed.</p>
          ${promptFormHtml('eval-ask-advanced', { askLabel: 'Your question', askButton: 'Ask both models', askingText: 'Asking both models…' })}
          ${compareHtml(state.result)}
        </section>
        ${metricToggleHtml()}
        ${scoreCardHtml('validation', 'Validation examples', 'Examples your model did not train on, with known answers. Run this to see how your trained model scores — you can run it again, with either scoring method.', 'Check validation examples')}
        ${scoreCardHtml('held_out', 'Held-out examples', 'The final kept-back set: examples your model did not train on. This runs once only, and the saved result is shown afterwards.', 'Run held-out check (once)')}`
        : `<section class="card span-12">${h.emptyState('No trained model yet', 'Finish a training run first, then compare the starting model with yours here.')}</section>`}
      </div>
    </div>`;
    h.finishRender(view);
  }

  async function score(runId, split) {
    if (!runId || state.busy) return;
    selectRun(runId);
    const id = Number(runId);
    const seq = ++scoreSeq;
    state.error = '';
    state.busy = true;
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    try {
      const res = await api.scoreRun(id, split, state.metric);
      if (seq !== scoreSeq || state.selectedRunId !== id) return;
      if (res.status === 200 && res.data) state.scores[split] = res.data;
      else state.error = (res.data && res.data.error && res.data.error.message) || 'Checking failed. Try again.';
    } catch (err) {
      if (seq === scoreSeq && state.selectedRunId === id) {
        state.error = err && err.message ? err.message : 'Checking failed. Try again.';
      }
    } finally {
      state.busy = false;
      if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    }
  }

  window.TS.evaluation = { state, guidedTryHtml, renderScreen, ask, score, completedRun, selectRun };
})();
