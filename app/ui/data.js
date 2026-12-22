'use strict';
/* data.js — dataset import (slice 2) + dataset insights (R-027/R-073) on the
 * original Data screen markup. Real import API only: the file list/quality
 * shown are the result of the last import in this session, never invented
 * rows. The insights section lists every dataset saved on this computer and
 * draws measured statistics from the backend (no fake numbers).
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    result: null,  // last successful import payload
    error: null,   // { code } of the last failed import
    datasets: [],  // saved datasets { stem, splits, examples, bytes }
    datasetsLoaded: false,
    datasetsLoading: false,
    datasetsError: false,
    selectedStem: '',
    stats: null,   // measured insights for selectedStem
    statsLoading: false,
    statsError: false,
    previewSplit: 'train',
    showImport: false,  // compact Data screen: upload panel open on demand
  };

  let statsSeq = 0;

  function datasetStem() {
    return state.result ? String(state.result.file_name || '').replace(/\.[^.]+$/, '') : '';
  }

  function insights() {
    return (window.STRINGS && window.STRINGS.insights) || {};
  }

  function line(template, vars) {
    return Object.entries(vars || {}).reduce(
      (acc, [key, value]) => acc.split(`{${key}}`).join(String(value)),
      String(template || ''),
    );
  }

  function fmt(value) {
    return Number(value || 0).toLocaleString('en-US');
  }

  function pct(value) {
    return `${Number(value || 0).toFixed(1).replace(/\.0$/, '')}%`;
  }

  function bytesLabel(value) {
    const n = Number(value) || 0;
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function splitLabel(name) {
    const V = insights();
    if (name === 'train') return V.splitTrain || '';
    if (name === 'validation') return V.splitValidation || '';
    if (name === 'held_out') return V.splitHeldOut || '';
    return V.splitAll || '';
  }

  function charLabel(id) {
    const V = insights();
    return ({ letters: V.charLetters, digits: V.charDigits, punctuation: V.charPunctuation, spaces: V.charSpaces })[id] || V.charOther || '';
  }

  function checkStatusLabel(status) {
    const V = insights();
    if (status === 'pass') return V.checkPass || '';
    if (status === 'warn') return V.checkWarn || '';
    if (status === 'fail') return V.checkFail || '';
    return V.checkInfo || '';
  }

  const SPLIT_COLORS = { train: 'var(--sea)', validation: 'var(--accent)', held_out: 'var(--warning)', all: 'var(--text-muted)' };

  // --- small SVG builders (no chart library; CSP keeps everything local) ---
  function donutSvg(splits) {
    const V = insights();
    const total = splits.reduce((sum, s) => sum + s.examples, 0) || 1;
    const radius = 42;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;
    const arcs = splits.map((s) => {
      const part = (s.examples / total) * circumference;
      const seg = `<circle cx="60" cy="60" r="${radius}" fill="none" stroke="${SPLIT_COLORS[s.name] || 'var(--text-muted)'}" stroke-width="14" stroke-dasharray="${part.toFixed(2)} ${(circumference - part).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 60 60)"><title>${h.esc(splitLabel(s.name))}: ${fmt(s.examples)}</title></circle>`;
      offset += part;
      return seg;
    }).join('');
    return `<div class="donut-wrap"><svg class="viz-svg donut" viewBox="0 0 120 120" role="img" aria-label="${h.esc(V.splitTitle || '')}">
      <circle cx="60" cy="60" r="${radius}" fill="none" stroke="var(--surface-sunken)" stroke-width="14"></circle>${arcs}
      <text x="60" y="57" text-anchor="middle" class="donut-num">${fmt(total)}</text>
      <text x="60" y="72" text-anchor="middle" class="donut-cap">${h.esc(V.kpiExamples || '')}</text>
    </svg><div class="legend-col">${splits.map((s) => `<span class="legend-item"><i class="legend-dot" style="background:${SPLIT_COLORS[s.name] || 'var(--text-muted)'}"></i>${h.esc(splitLabel(s.name))} <strong>${fmt(s.examples)}</strong> <span class="muted">${pct(s.pct)}</span></span>`).join('')}</div></div>`;
  }

  function histoSvg(histogram) {
    const W = 320;
    const H = 128;
    const padBottom = 20;
    const max = Math.max(1, ...histogram.map((b) => b.count));
    const barWidth = W / histogram.length;
    const bars = histogram.map((bucket, i) => {
      const height = Math.round((bucket.count / max) * (H - padBottom - 8));
      return `<rect class="hist-bar" x="${(i * barWidth + 0.5).toFixed(1)}" y="${H - padBottom - height}" width="${Math.max(1, barWidth - 1.5).toFixed(1)}" height="${height}" rx="2"><title>${h.esc(bucket.label)}: ${fmt(bucket.count)}</title></rect>`;
    }).join('');
    const marks = [0, Math.floor(histogram.length / 2), histogram.length - 1].map((i) => `<text class="axis-label" x="${(i * barWidth + barWidth / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle">${h.esc(histogram[i].label)}</text>`).join('');
    return `<svg class="viz-svg histo" viewBox="0 0 ${W} ${H}" role="img" aria-label="Length histogram">${bars}${marks}</svg>`;
  }

  function scatterSvg(points) {
    const V = insights();
    const W = 320;
    const H = 150;
    const pad = 26;
    const maxQ = Math.max(1, ...points.map((p) => p.question));
    const maxA = Math.max(1, ...points.map((p) => p.answer));
    const dots = points.map((p) => {
      const x = pad + (p.question / maxQ) * (W - pad - 8);
      const y = H - pad - (p.answer / maxA) * (H - pad - 10);
      return `<circle class="scatter-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.5"><title>${p.question} / ${p.answer}</title></circle>`;
    }).join('');
    return `<svg class="viz-svg scatter" viewBox="0 0 ${W} ${H}" role="img" aria-label="${h.esc(V.scatterTitle || '')}">
      <line class="axis-line" x1="${pad}" y1="${H - pad}" x2="${W - 8}" y2="${H - pad}"></line>
      <line class="axis-line" x1="${pad}" y1="8" x2="${pad}" y2="${H - pad}"></line>
      ${dots}
      <text class="axis-label" x="${W - 8}" y="${H - 6}" text-anchor="end">${h.esc(V.scatterX || '')}</text>
      <text class="axis-label" x="4" y="14">${h.esc(V.scatterY || '')}</text>
    </svg>`;
  }

  function charBarHtml(classes) {
    const segments = classes.filter((c) => c.count > 0).map((c) => `<span class="char-seg char-${c.id}" style="width:${c.pct}%" title="${h.esc(charLabel(c.id))}: ${pct(c.pct)}"></span>`).join('');
    const legend = classes.map((c) => `<span class="legend-item"><i class="legend-dot char-${c.id}"></i>${h.esc(charLabel(c.id))} <span class="muted">${pct(c.pct)}</span></span>`).join('');
    return `<div class="char-bar">${segments || '<span class="char-seg char-other" style="width:100%"></span>'}</div><div class="legend-row">${legend}</div>`;
  }

  function wordsHtml(words) {
    const V = insights();
    if (!words.length) return `<p class="muted">${h.esc(V.wordsEmpty || '')}</p>`;
    const max = Math.max(...words.map((w) => w.count));
    return `<div class="word-list">${words.map((w) => `<div class="word-row"><span class="word">${h.esc(w.word)}</span><span class="word-bar"><i style="width:${Math.round((w.count / max) * 100)}%"></i></span><span class="word-count">${fmt(w.count)}</span></div>`).join('')}</div>`;
  }

  function checksHtml(quality) {
    const V = insights();
    const details = V.checkDetails || {};
    const items = (quality.checks || []).map((check) => `<li class="check-item check-${check.status}">
      <span class="check-dot" aria-hidden="true"></span>
      <span class="check-label">${h.esc(details[check.id] || check.id)}</span>
      <span class="check-count">${check.count ? fmt(check.count) : ''}</span>
      <span class="check-status">${h.esc(checkStatusLabel(check.status))}</span>
    </li>`).join('');
    return `<ul class="check-list">${items}</ul>`;
  }

  function kpiHtml(stats) {
    const V = insights();
    const health = Number(stats.quality.score) || 0;
    const healthClass = health >= 80 ? 'good' : health >= 55 ? 'fair' : 'poor';
    const healthWord = health >= 80 ? V.healthGood : health >= 55 ? V.healthFair : V.healthPoor;
    const kpi = (label, value, extra = '') => `<div class="kpi"><span class="kpi-value">${h.esc(value)}</span><span class="kpi-label">${h.esc(label)}</span>${extra}</div>`;
    return `<div class="kpi-strip">
      ${kpi(V.kpiExamples || '', fmt(stats.examples))}
      ${kpi(V.kpiQuestionWords || '', fmt(stats.vocabulary.avg_question_words))}
      ${kpi(V.kpiAnswerWords || '', fmt(stats.vocabulary.avg_answer_words))}
      ${kpi(V.kpiUniqueWords || '', fmt(stats.vocabulary.unique_words))}
      <div class="kpi kpi-health kpi-${healthClass}"><span class="kpi-value">${health}</span><span class="kpi-label">${h.esc(V.kpiHealth || '')}</span>${h.meter(health, false, V.kpiHealth || 'Health')}<span class="kpi-note">${h.esc(healthWord || '')} · ${h.esc(V.healthHint || '')}</span></div>
    </div>`;
  }

  function panel(title, inner, extraClass = '') {
    return `<div class="insight-panel ${extraClass}"><h3>${h.esc(title || '')}</h3>${inner}</div>`;
  }

  function previewHtml(stats) {
    const V = insights();
    const names = Object.keys(stats.preview || {});
    if (!names.length) return `<p class="muted">${h.esc(V.previewEmpty || '')}</p>`;
    const active = names.includes(state.previewSplit) ? state.previewSplit : names[0];
    const tabs = names.map((name) => `<button class="example-tab ${name === active ? 'active' : ''}" data-action="dataset-split:${h.esc(name)}" type="button">${h.esc(splitLabel(name))}</button>`).join('');
    const rows = (stats.preview[active] || []).map((row) => `<div class="example-row">
      <div class="example-q"><span class="qa-tag">${h.esc(V.questionShort || 'Q')}</span>${h.esc(row.question)}</div>
      <div class="example-a"><span class="qa-tag">${h.esc(V.answerShort || 'A')}</span>${h.esc(row.answer)}</div>
    </div>`).join('') || `<p class="muted">${h.esc(V.previewEmpty || '')}</p>`;
    return `<div class="example-tabs" role="tablist">${tabs}</div><div class="example-rows">${rows}</div>`;
  }

  function outlierHtml(rows) {
    if (!rows || !rows.length) return '';
    return rows.map((row) => `<div class="outlier-row"><span class="qa-tag">${h.esc(row.split === 'train' ? splitLabel('train') : splitLabel(row.split))}</span><div class="example-q">${h.esc(row.question)}</div><div class="example-a">${h.esc(row.answer)}</div><span class="muted">${fmt(row.question_chars)} / ${fmt(row.answer_chars)}</span></div>`).join('');
  }

  function notesHtml(stats) {
    const V = insights();
    const notes = [];
    if (stats.sampled) notes.push(line(V.sampledNote, { n: fmt(stats.examples) }));
    if (stats.invalid_lines) notes.push(line(V.invalidNote, { n: fmt(stats.invalid_lines) }));
    if (stats.files && stats.files.length) notes.push(line(V.filesNote, { n: stats.files.length, size: bytesLabel(stats.files.reduce((sum, f) => sum + f.bytes, 0)) }));
    return notes.map((n) => `<span>${h.esc(n)}</span>`).join('');
  }

  function statsHtml(stats) {
    const V = insights();
    return `${kpiHtml(stats)}
      <div class="insight-grid">
        ${panel(V.splitTitle, donutSvg(stats.splits) + `<p class="meta">${h.esc(V.splitNote || '')}</p>`)}
        ${panel(V.lengthTitle, `
          <div class="length-block"><div class="stat-line"><strong>${h.esc(V.lengthQuestion || '')}</strong><span class="muted">${fmt(stats.lengths.question.min)}–${fmt(stats.lengths.question.max)} · ${h.esc(V.median)} ${fmt(stats.lengths.question.median)} · p90 ${fmt(stats.lengths.question.p90)}</span></div>${histoSvg(stats.lengths.question.histogram)}</div>
          <div class="length-block"><div class="stat-line"><strong>${h.esc(V.lengthAnswer || '')}</strong><span class="muted">${fmt(stats.lengths.answer.min)}–${fmt(stats.lengths.answer.max)} · ${h.esc(V.median)} ${fmt(stats.lengths.answer.median)} · p90 ${fmt(stats.lengths.answer.p90)}</span></div>${histoSvg(stats.lengths.answer.histogram)}</div>`)}
        ${panel(V.scatterTitle, `<p class="meta">${h.esc(V.scatterNote || '')}</p>${scatterSvg(stats.scatter.points)}`)}
        ${panel(V.tokensTitle, `<p class="meta">${h.esc(V.tokensNote || '')}</p><div class="stat-line"><strong>${h.esc(V.tokensPerExample || '')}</strong><span class="muted">${h.esc(V.median)} ${fmt(stats.lengths.tokens.median)} · max ${fmt(stats.lengths.tokens.max)}</span></div>${histoSvg(stats.lengths.tokens.histogram)}`)}
        ${panel(V.charsTitle, charBarHtml(stats.characters.classes))}
        ${panel(V.wordsTitle, `<p class="meta">${h.esc(V.wordsNote || '')}</p>${wordsHtml(stats.vocabulary.top_words)}`)}
        ${panel(V.checksTitle, checksHtml(stats.quality))}
        ${panel(V.previewTitle, `<p class="meta">${h.esc(V.previewNote || '')}</p>${previewHtml(stats)}`)}
        ${panel(V.outliersTitle, `<div class="outlier-group"><h4>${h.esc(V.outlierShortest || '')}</h4>${outlierHtml(stats.outliers.shortest)}</div>
          <div class="outlier-group"><h4>${h.esc(V.outlierLongest || '')}</h4>${outlierHtml(stats.outliers.longest)}</div>
          <div class="outlier-group"><h4>${h.esc(V.outlierLongestAnswer || '')}</h4>${outlierHtml(stats.outliers.longest_answer)}</div>`)}
      </div>
      <div class="insight-notes">${notesHtml(stats)}</div>`;
  }

  function pickerHtml() {
    const V = insights();
    if (!state.datasets.length) return '';
    const options = state.datasets.map((d) => `<option value="${h.esc(d.stem)}" ${d.stem === state.selectedStem ? 'selected' : ''}>${h.esc(d.stem)} · ${fmt(d.examples)}</option>`).join('');
    return `<label class="insight-picker"><span class="label">${h.esc(V.picker || '')}</span><select id="dataset-picker">${options}</select></label>`;
  }

  function insightsHtml() {
    if (!api.available()) return '';
    const V = insights();
    const head = `<div class="card-head insight-head"><div><div class="label">${h.esc(V.title || '')}</div><h2>${h.esc(V.subtitle || '')}</h2></div><div class="insight-tools">${pickerHtml()}${h.button(V.refresh || '', 'dataset-refresh', 'ghost small', state.datasetsLoading || state.statsLoading)}</div></div>`;
    let body = '';
    if (state.datasetsError) {
      body = `<div class="error-card" role="alert"><p>${h.esc(V.listFailed || '')}</p>${h.button(V.refresh || '', 'dataset-refresh')}</div>`;
    } else if (!state.datasetsLoaded) {
      body = `<p class="insight-loading">${h.dotMatrix('wave', V.loading || 'Loading')}${h.esc(V.loading || '')}</p>`;
    } else if (!state.datasets.length) {
      body = h.emptyState(V.noDatasets || '', V.noDatasetsBody || '');
    } else if (!state.selectedStem) {
      body = h.emptyState(V.pickDataset || 'Choose a dataset to see its details', V.pickDatasetBody || 'Select a dataset above, or upload a new one to see its measured details.');
    } else if (state.statsError) {
      body = `<div class="error-card" role="alert"><p>${h.esc(V.loadFailed || '')}</p>${h.button(V.refresh || '', 'dataset-refresh')}</div>`;
    } else if (state.statsLoading || !state.stats) {
      body = `<p class="insight-loading">${h.dotMatrix('wave', V.loading || 'Loading')}${h.esc(V.loading || '')}</p>`;
    } else {
      body = statsHtml(state.stats);
    }
    return `<section class="card span-12 dataset-insights" id="dataset-insights">${head}${body}</section>`;
  }

  // --- saved datasets: list + one dataset's stats ---------------------
  async function loadStats(stem) {
    const seq = ++statsSeq;
    state.statsLoading = true;
    state.statsError = false;
    try {
      const res = await api.datasetStats(stem);
      if (seq !== statsSeq) return;
      if (api.ok(res)) state.stats = res.data;
      else { state.stats = null; state.statsError = true; }
    } catch {
      if (seq === statsSeq) { state.stats = null; state.statsError = true; }
    } finally {
      if (seq === statsSeq) state.statsLoading = false;
    }
  }

  async function refreshDatasets(preferred) {
    if (state.datasetsLoading) return;
    if (!api.available()) {
      state.datasetsLoaded = true;
      state.datasetsError = true;
      state.datasets = [];
      state.stats = null;
      return;
    }
    state.datasetsLoading = true;
    state.datasetsError = false;
    try {
      const res = await api.datasets();
      if (api.ok(res)) {
        state.datasets = res.data.datasets || [];
        state.datasetsLoaded = true;
        const active = window.TS.projects && typeof window.TS.projects.activeProject === 'function' ? window.TS.projects.activeProject() : null;
        // Only auto-select a contextually relevant dataset (explicit pick/import
        // or the active project's dataset). Never fall back to an arbitrary
        // previously-uploaded dataset on app start.
        const wanted = preferred || state.selectedStem || (active && active.dataset_stem) || '';
        state.selectedStem = (wanted && state.datasets.some((d) => d.stem === wanted)) ? wanted : '';
        if (state.selectedStem) {
          await loadStats(state.selectedStem);
        } else {
          state.stats = null;
          state.statsError = false;
          state.statsLoading = false;
        }
      } else {
        state.datasetsError = true;
      }
    } catch {
      state.datasetsError = true;
    } finally {
      state.datasetsLoading = false;
    }
    if (window.TS.shell) window.TS.shell.render();
  }

  async function selectDataset(stem) {
    if (!stem || stem === state.selectedStem) return;
    state.selectedStem = stem;
    state.stats = null;
    state.previewSplit = 'train';
    await loadStats(stem);
    if (window.TS.shell) window.TS.shell.render();
  }

  function refreshInsights() {
    statsSeq += 1;  // discard any in-flight stats response
    state.datasetsLoaded = false;
    state.datasetsError = false;
    state.stats = null;
    if (window.TS.shell) window.TS.shell.render();
  }

  // --- import ---------------------------------------------------------
  function errorHtml() {
    if (!state.error) return '';
    const S = h.simple();
    const known = Boolean(state.error.code && S.errors && S.errors[state.error.code]);
    const text = known ? S.errors[state.error.code] : 'We could not read that file. Check it and try again.';
    const title = known ? 'This file could not be imported' : (S.errorsTitle || 'Something went wrong');
    return `<div class="error-card" role="alert"><h2>${h.esc(title)}</h2><p>${h.esc(text)}</p>${h.button('Dismiss', 'data-retry')}</div>`;
  }

  function summaryHtml() {
    if (!state.result) return '';
    const S = h.simple();
    const r = state.result;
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
      <div class="meta" id="data-import-status" role="status" style="margin-top:10px"></div>
      <div class="meta" style="margin-top:6px">${h.esc(S.goodExamples || '')}</div>`;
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
    const statusEl = h.$('#data-import-status');
    if (statusEl) statusEl.innerHTML = `${h.dotMatrix('wave', 'Checking file')}Checking your file… `;
    state.error = null;
    try {
      const res = await api.importDataset(path);
      if (api.ok(res)) {
        state.result = res.data;
        afterImport(res.data);
        // The new dataset becomes the measured one in the insights section.
        state.selectedStem = datasetStem();
        state.datasetsLoaded = false;
        state.datasetsError = false;
        state.stats = null;
        state.previewSplit = 'train';
        // Uploaded: the panel closes and the insights take the screen.
        state.showImport = false;
      } else {
        state.error = { code: (res.data && res.data.error && res.data.error.code) || 'invalid_file' };
      }
    } catch { state.error = { code: 'invalid_file' }; }
    finally { importing = false; }
    if (window.TS.shell) window.TS.shell.render();
  }

  function pickFile() {
    const input = h.$('#data-file');
    if (input) input.click();
  }

  function handleDroppedFile(file) {
    if (!file || !api.available()) return;
    const path = api.pathForFile(file);
    if (!path) return;
    runImport(path);
  }

  // The import card: dropzone + guidance. First run shows it inline; once a
  // dataset exists it only appears from the "Upload new set" action.
  function importCardHtml(spanClass, firstRun) {
    return `<section class="card ${spanClass}">
          <div class="card-head"><div><div class="label">Datasets</div><h2>Import a file</h2></div>${firstRun ? '<span class="pill">None imported yet</span>' : ''}</div>
          ${importControlsHtml()}
          ${errorHtml()}
          <details class="details"><summary>How your file is handled</summary><div class="meta">Your original file is kept untouched. Cleaned rows are written as Alpaca JSONL with a reproducible train/validation/held-out split.</div></details>
        </section>`;
  }

  function toggleImport() {
    state.showImport = !state.showImport;
    if (window.TS.shell) window.TS.shell.render();
    if (state.showImport) {
      const zone = h.$('#dropzone');
      if (zone) zone.focus();
    }
  }

  // Original Data screen (page-head + grid cards), real import behind it.
  // With a dataset on disk the screen is the insights plus one "Upload new
  // set" action; the import card only appears when that action is pressed
  // and hides again after a successful upload (R-073).
  function renderScreen() {
    const view = h.$('#view');
    if (!view) return;
    if (api.available() && !state.datasetsLoaded && !state.datasetsLoading && !state.datasetsError) {
      void refreshDatasets();
    }
    const V = insights();
    const loaded = state.datasetsLoaded || state.datasetsError;
    const hasDatasetContext = Boolean(state.result) || Boolean(state.selectedStem) || (state.datasetsLoaded && state.datasets.length > 0);
    const compact = hasDatasetContext;
    // Show insights when we have context or an error. Do not auto-show old
    // dataset visualizations on app start before a relevant dataset is chosen.
    const showInsights = hasDatasetContext || state.datasetsError;
    const action = compact
      ? h.button(state.showImport ? (V.uploadHide || 'Hide upload') : (V.uploadNew || 'Upload new set'), 'data-import-toggle')
      : loaded ? h.button('Import data', 'data-import-focus') : '';
    const importCard = compact
      ? (state.showImport ? importCardHtml('span-12', false) : '')
      : (loaded ? importCardHtml('span-8', true) : '');
    const qualityCard = compact ? '' : `<section class="card">
          <div class="label">Data quality</div>
          <p class="muted">Import a file to see real quality checks for it.</p>
        </section>`;
    view.innerHTML = `<div class="page">
      ${h.pageHead('Training data', 'Data', 'Add examples, then import. Files are checked before changes are applied.', action)}
      <div class="grid">
        ${importCard}
        ${qualityCard}
        ${showInsights ? insightsHtml() : ''}
      </div>
    </div>`;
    h.finishRender(view);
  }

  // Guided "Add data" step body (guided.js wraps it in page-head + steps).
  function guidedStepHtml() {
    const S = h.simple();
    return `<section class="card span-12">
      <p class="muted">${h.esc(S.dataBody || '')}</p>
      ${importControlsHtml()}
      ${errorHtml()}
      ${summaryHtml()}
    </section>`;
  }

  window.TS.data = {
    state, datasetStem, errorHtml, summaryHtml, importControlsHtml,
    runImport, pickFile, handleDroppedFile, toggleImport,
    renderScreen, guidedStepHtml,
    refreshDatasets, selectDataset, refreshInsights,
  };
})();
