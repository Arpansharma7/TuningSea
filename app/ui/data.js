'use strict';
/* data.js — dataset import (slice 2) on the original Data screen markup.
 * Real import API only: the file list/quality shown are the result of the
 * last import in this session, never invented rows.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    result: null,  // last successful import payload
    error: null,   // { code } of the last failed import
  };

  function datasetStem() {
    return state.result ? String(state.result.file_name || '').replace(/\.[^.]+$/, '') : '';
  }

  function errorHtml() {
    if (!state.error) return '';
    const S = h.simple();
    const text = (S.errors && S.errors[state.error.code]) || S.errorsTitle || 'Something went wrong';
    return `<div class="error-card" role="alert"><h2>${h.esc(S.errorsTitle || 'Something went wrong')}</h2><p>${h.esc(text)}</p>${h.button(S.errorRetry || 'Try again', 'data-retry')}</div>`;
  }

  function summaryHtml() {
    if (!state.result) return '';
    const S = h.simple();
    const r = state.result;
    const line = (tpl, vars) => Object.entries(vars).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), tpl);
    return `<div class="found-box" role="status">
      <p><strong>${h.esc(line(S.foundExamples || 'We found {total} examples.', { total: r.total_examples }))}</strong></p>
      <p>${h.esc(line(S.problemsLine || '{problems} had problems; we fixed {fixed}.', { problems: r.problems, fixed: r.fixed }))}</p>
      <p>${h.esc(line(S.readyLine || '{usable} examples are ready to use.', { usable: r.usable }))}</p>
      ${r.small_data ? `<p><strong>${h.esc(S.smallDataWarning || '')}</strong></p>` : ''}
    </div>
    ${h.button(S.continueButton || 'Continue', 'simple-data-continue', 'big-action')}`;
  }

  function importControlsHtml() {
    const S = h.simple();
    return `<div class="dropzone simple-drop" id="dropzone" tabindex="0" role="button" aria-label="${h.esc(S.dataDrop || '')}">
        ${h.esc(S.dataDrop || '')}<br><span class="meta">${h.esc(S.orBrowse || '')}</span>
      </div>
      <input type="file" id="data-file" accept=".csv,.json,.jsonl,.xlsx" hidden>
      <div class="field"><label for="data-path">${h.esc(S.filePathLabel || 'File path')}</label><input id="data-path" type="text" placeholder="C:\\Users\\you\\questions.csv" autocomplete="off" spellcheck="false"></div>
      <div class="row" style="margin-top:12px"><span></span><span>${h.button(S.checkFile || 'Check my file', 'data-import')} ${h.button(S.exampleButton || 'Try with example data', 'data-example', 'ghost')}</span></div>
      <div style="margin-top:10px"><div class="meta">${h.esc(S.goodExamples || '')}</div><div style="margin-top:8px">${h.button(S.templateButton || 'Download a starter template', 'data-template', 'ghost small')}</div></div>`;
  }

  let importing = false;

  // Dataset rules A1/A2: the backend binding auto-creates a project when
  // none is active, sets an empty project's data, or reports a conflict
  // (project already has results on another dataset) for the user to settle.
  function afterImport(result) {
    const binding = result && result.project_binding;
    if (!binding || !window.TS.projects) return;
    window.TS.projects.noteBinding(binding);
    if (binding.action === 'conflict') {
      window.TS.projects.openImportConflict(binding, datasetStem());
    }
  }

  async function runImport(path) {
    if (!api.available() || !path || importing) return;
    importing = true;
    const btn = h.$('[data-action="data-import"]');
    if (btn) btn.disabled = true;
    state.error = null;
    try {
      const res = await api.importDataset(path);
      if (api.ok(res)) { state.result = res.data; afterImport(res.data); }
      else { state.error = { code: (res.data && res.data.error && res.data.error.code) || 'invalid_file' }; }
    } catch { state.error = { code: 'invalid_file' }; }
    finally { importing = false; }
    if (window.TS.shell) window.TS.shell.render();
  }

  async function runExampleImport(busyBtn) {
    if (!api.available()) return;
    const S = h.simple();
    if (busyBtn) { busyBtn.disabled = true; busyBtn.textContent = S.checking || 'Checking…'; }
    state.error = null;
    try {
      const res = await api.exampleDataset();
      if (api.ok(res)) { state.result = res.data; afterImport(res.data); }
      else { state.error = { code: (res.data && res.data.error && res.data.error.code) || 'invalid_file' }; }
    } catch { state.error = { code: 'invalid_file' }; }
    if (window.TS.shell) window.TS.shell.render();
  }

  async function downloadTemplate() {
    if (!api.available()) return;
    try {
      const res = await api.datasetTemplate();
      if (res.status !== 200 || typeof res.data !== 'string') { h.toast('Could not prepare the template. Try again.'); return; }
      const blob = new Blob([res.data], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'tuningsea-template.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { h.toast('Could not prepare the template. Try again.'); }
  }

  function pickFile() {
    const input = h.$('#data-file');
    if (input) input.click();
  }

  function handleDroppedFile(file) {
    if (!file || !api.available()) return;
    const path = api.pathForFile(file);
    if (!path) return;
    const input = h.$('#data-path');
    if (input) input.value = path;
    runImport(path);
  }

  // Original Data screen (page-head + grid cards), real import behind it.
  function renderScreen() {
    const view = h.$('#view');
    if (!view) return;
    const r = state.result;
    const usablePct = r && r.total_examples ? Math.round((r.usable / r.total_examples) * 100) : 0;
    const preview = r && r.preview && r.preview.length
      ? `<div class="label">Preview</div>${r.preview.map((p) => `<div class="project-row"><div><div class="item-title">${h.esc(p.question)}</div></div><div class="muted">${h.esc(p.answer)}</div><span></span><span></span></div>`).join('')}`
      : h.emptyState('No preview yet', 'Import a file and the cleaned examples appear here.');
    const summary = r ? `<div class="card-head"><div><div class="label">Imported</div><h2>${h.esc(r.file_name)}</h2></div><span class="pill">${h.esc(r.usable)} ready</span></div>
      <div class="metric"><div class="row"><span>Examples found</span><span>${h.esc(r.total_examples)}</span></div></div>
      <div class="metric"><div class="row"><span>Problems</span><span>${h.esc(r.problems)} (empty ${h.esc(r.empty_skipped)} · duplicates removed ${h.esc(r.duplicates_removed)} · conflicting ${h.esc(r.conflicting)})</span></div></div>
      <div class="metric"><div class="row"><span>Columns</span><span>${h.esc(r.columns.question)} → ${h.esc(r.columns.answer)}</span></div></div>
      <div class="metric"><div class="row"><span>Splits</span><span>train ${h.esc(r.splits.train)} · validation ${h.esc(r.splits.validation)} · held-out ${h.esc(r.splits.held_out)}</span></div></div>
      <div class="meta">Split rule: ${h.esc(r.split_rule)}</div>
      ${r.small_data ? '<div class="meta"><strong>Too few examples; results may be poor.</strong></div>' : ''}
      <div class="meta">Duplicate questions with different answers: the first answer wins; later ones are skipped and counted above.${r.conflict_example ? ` Example — kept: “${h.esc(r.conflict_example.kept_answer)}”; skipped: “${h.esc(r.conflict_example.skipped_answer)}” (question: ${h.esc(r.conflict_example.question)}).` : ''}</div>
      <div class="metric"><div class="row"><span>Encoding</span><span>${h.esc(r.encoding)}</span></div></div>
      <div class="meta">Saved to ${h.esc(r.output_path)} · registered in ${h.esc(r.info_path)}. Your original file is untouched.</div>` : '';
    view.innerHTML = `<div class="page">
      ${h.pageHead('Training data', 'Data', 'Add examples for the behavior you want your model to learn. TuningSea checks each file before making changes.', h.button('Import data', 'data-import-focus'))}
      <div class="grid">
        <section class="card span-8">
          <div class="card-head"><div><div class="label">Datasets</div><h2>Import a file</h2></div>${r ? '<span class="pill">Imported this session</span>' : '<span class="pill">None imported yet</span>'}</div>
          ${importControlsHtml()}
          ${errorHtml()}
          <div class="meta">Your original file is kept untouched. Cleaned rows are written as Alpaca JSONL with a reproducible train/validation/held-out split.</div>
          ${summary}
        </section>
        <section class="card">
          <div class="label">Data quality</div>
          ${r ? `<div class="big">${h.esc(r.usable)} ready</div><p class="muted">From your last import in this session.</p>
          <div class="metric"><div class="row"><span>Usable examples</span><span>${usablePct}%</span></div>${h.meter(usablePct, false, `Usable examples: ${usablePct}%`)}</div>
          <div class="metric"><div class="row"><span>Problems fixed or skipped</span><span>${h.esc(r.problems)}</span></div></div>` : `<p class="muted">Import a file to see real quality checks for it. Nothing is estimated here.</p>`}
        </section>
        <section class="card span-12">${preview}</section>
        <section class="card span-12">
          <div class="card-head"><div><div class="label">Datasets</div><h2>Files on this computer</h2></div><span>${h.sampleBadge()}</span></div>
          <p class="meta">Sample data — a saved-datasets list is not connected yet. Files you check above are the real ones for this session.</p>
          ${[
            ['support-chats.jsonl', '4,213 examples', 'About 1.8M tokens', 'READY'],
            ['brand-library.csv', '8,421 examples', 'About 3.2M tokens', 'REVIEW'],
            ['research-notes.jsonl', '2,104 examples', 'About 940K tokens', 'CLEAN'],
          ].map((s) => `<div class="data-row"><div><div class="item-title">${s[0]}</div><div class="meta">Your original file is kept untouched</div></div><div>${s[1]}</div><div>${s[2]} ${h.info('tokens', 'Tokens are small pieces of text that models process while training.')}</div><span class="status ${s[3] === 'CLEAN' || s[3] === 'READY' ? 'complete' : ''}">${h.statusText(s[3])}</span></div>`).join('')}
        </section>
      </div>
    </div>`;
    h.finishRender(view);
  }

  // Guided "Add data" step body (guided.js wraps it in page-head + steps).
  function guidedStepHtml() {
    const S = h.simple();
    return `<section class="card span-12">
      <div class="label">${h.esc((S.steps || [])[1] || 'Add data')}</div>
      <h1>${h.esc(S.dataTitle || '')}</h1>
      <p class="muted">${h.esc(S.dataBody || '')}</p>
      ${importControlsHtml()}
      ${errorHtml()}
      ${summaryHtml()}
    </section>`;
  }

  window.TS.data = {
    state, datasetStem, errorHtml, summaryHtml, importControlsHtml,
    runImport, runExampleImport, downloadTemplate, pickFile, handleDroppedFile,
    renderScreen, guidedStepHtml,
  };
})();
