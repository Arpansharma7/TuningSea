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
    search: '',
    stats: null,   // measured insights for selectedStem
    statsStem: '', // stem the current stats/null error belongs to
    statsLoading: false,
    statsError: false,
    previewSplit: 'train',
    showImport: false,  // compact Data screen: upload panel open on demand
  };

  let statsSeq = 0;
  let datasetsPromise = null;

  function importedStem(result) {
    const r = result || state.result;
    return r ? String(r.file_name || '').replace(/\.[^.]+$/, '') : '';
  }

  function activeProjectStem() {
    const p = window.TS.projects && typeof window.TS.projects.activeProject === 'function'
      ? window.TS.projects.activeProject() : null;
    return p && p.dataset_stem ? String(p.dataset_stem) : '';
  }

  function selectedDataset() {
    return state.datasets.find((d) => d.stem === state.selectedStem) || null;
  }

  // Active stem for training/guided: an explicit saved-dataset selection wins,
  // then the last import of this session, then the active project's dataset
  // (so opening Guided after a restart still knows which data the project uses).
  function datasetStem() {
    if (state.selectedStem) return state.selectedStem;
    const imported = importedStem();
    if (imported) return imported;
    return activeProjectStem();
  }

  function defaultTrainingStem(preferred = '') {
    const has = (stem) => Boolean(stem) && (!state.datasetsLoaded || state.datasets.some((d) => d.stem === stem));
    if (preferred && has(preferred)) return String(preferred);
    if (!state.datasetsLoaded) return preferred ? String(preferred) : datasetStem();
    const active = activeProjectStem();
    if (has(active)) return active;
    if (has(state.selectedStem)) return state.selectedStem;
    const imported = importedStem();
    if (has(imported)) return imported;
    if (state.datasets.length === 1) return state.datasets[0].stem;
    return '';
  }

  function datasetOptionsHtml(selected) {
    const V = insights();
    if (!state.datasetsLoaded) {
      const label = state.datasetsError ? (V.tryAgain || 'Try again') : (V.loadingDatasets || 'Loading');
      return `<option value="">${h.esc(label)}</option>`;
    }
    if (!state.datasets.length) {
      return `<option value="">${h.esc(V.noDatasets || '')}</option>`;
    }
    const value = selected == null ? defaultTrainingStem() : String(selected);
    const parts = [];
    if (!value) parts.push(`<option value="" selected>${h.esc(V.chooseDataset || '')}</option>`);
    let matched = false;
    for (const d of state.datasets) {
      matched = matched || d.stem === value;
      parts.push(`<option value="${h.esc(d.stem)}"${d.stem === value ? ' selected' : ''}>${h.esc(d.stem)}</option>`);
    }
    if (value && !matched) {
      parts.push(`<option value="${h.esc(value)}" selected>${h.esc(line(V.datasetUnavailable || '', { name: value }))}</option>`);
    }
    return parts.join('');
  }

  function datasetHintText(selected) {
    const V = insights();
    if (state.datasetsError && !state.datasets.length) return V.listFailed || '';
    if (!state.datasetsLoaded) return V.loadingDatasets || '';
    if (!state.datasets.length) return V.trainingEmpty || '';
    const d = state.datasets.find((item) => item.stem === selected);
    if (d) return line(V.datasetHint || '', { examples: fmt(d.examples), size: bytesLabel(d.bytes) });
    if (selected) return line(V.datasetHintMissing || '', { name: selected });
    return V.chooseDataset || '';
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

  // Categorical chart palette. Use token vars (no raw hex in JS) so the
  // design-token guard stays green; values map to --chart-1 / --chart-2 /
  // --chart-3 (coral / bone / warm grey in dark, iris ramp in light).
  const SPLIT_COLORS = { train: 'var(--chart-1)', validation: 'var(--chart-2)', held_out: 'var(--chart-3)', all: 'var(--text-muted)' };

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
    const healthTone = health >= 80 ? 'success' : 'warning';
    const kpi = (label, value, extra = '') => `<div class="kpi"><span class="kpi-value tabular">${h.esc(value)}</span><span class="kpi-label">${h.esc(label)}</span>${extra}</div>`;
    return `<div class="kpi-strip">
      ${kpi(V.kpiExamples || '', fmt(stats.examples))}
      ${kpi(V.kpiQuestionWords || '', fmt(stats.vocabulary.avg_question_words))}
      ${kpi(V.kpiAnswerWords || '', fmt(stats.vocabulary.avg_answer_words))}
      ${kpi(V.kpiUniqueWords || '', fmt(stats.vocabulary.unique_words))}
      <div class="kpi kpi-health kpi-${healthClass}"><span class="kpi-value tabular">${health}</span><span class="kpi-label">${h.esc(V.kpiHealth || '')}</span>${h.meter(health, healthTone, V.kpiHealth || 'Health')}<span class="kpi-note">${h.esc(healthWord || '')}</span></div>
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
        ${panel(V.splitTitle, donutSvg(stats.splits))}
        ${panel(V.lengthTitle, `
          <div class="length-block"><div class="stat-line"><strong>${h.esc(V.lengthQuestion || '')}</strong><span class="muted">${fmt(stats.lengths.question.min)}–${fmt(stats.lengths.question.max)} · ${h.esc(V.median)} ${fmt(stats.lengths.question.median)} · p90 ${fmt(stats.lengths.question.p90)}</span></div>${histoSvg(stats.lengths.question.histogram)}</div>
          <div class="length-block"><div class="stat-line"><strong>${h.esc(V.lengthAnswer || '')}</strong><span class="muted">${fmt(stats.lengths.answer.min)}–${fmt(stats.lengths.answer.max)} · ${h.esc(V.median)} ${fmt(stats.lengths.answer.median)} · p90 ${fmt(stats.lengths.answer.p90)}</span></div>${histoSvg(stats.lengths.answer.histogram)}</div>`)}
        ${panel(V.scatterTitle, scatterSvg(stats.scatter.points))}
        ${panel(V.tokensTitle, `<div class="stat-line"><strong>${h.esc(V.tokensPerExample || '')}</strong><span class="muted">${h.esc(V.median)} ${fmt(stats.lengths.tokens.median)} · max ${fmt(stats.lengths.tokens.max)}</span></div>${histoSvg(stats.lengths.tokens.histogram)}`)}
        ${panel(V.charsTitle, charBarHtml(stats.characters.classes))}
        ${panel(V.wordsTitle, wordsHtml(stats.vocabulary.top_words))}
        ${panel(V.checksTitle, checksHtml(stats.quality))}
        ${panel(V.previewTitle, previewHtml(stats))}
        ${panel(V.outliersTitle, `<div class="outlier-group"><h4>${h.esc(V.outlierShortest || '')}</h4>${outlierHtml(stats.outliers.shortest)}</div>
          <div class="outlier-group"><h4>${h.esc(V.outlierLongest || '')}</h4>${outlierHtml(stats.outliers.longest)}</div>
          <div class="outlier-group"><h4>${h.esc(V.outlierLongestAnswer || '')}</h4>${outlierHtml(stats.outliers.longest_answer)}</div>`)}
      </div>
      <div class="insight-notes">${notesHtml(stats)}</div>`;
  }

  function splitBreakdown(d) {
    const order = ['train', 'validation', 'held_out'];
    return order
      .filter((name) => d.splits && d.splits[name])
      .map((name) => `${splitLabel(name)} ${fmt(d.splits[name])}`)
      .join(' · ');
  }

  function datasetChoiceHtml(d) {
    const V = insights();
    const active = d.stem === state.selectedStem;
    const examples = line(V.examplesCount || '', { n: fmt(d.examples) });
    return `<button type="button" class="dataset-choice${active ? ' is-selected' : ''}" data-action="dataset-select:${h.esc(d.stem)}" aria-pressed="${active}">
      <span class="dataset-choice-mark" aria-hidden="true"></span>
      <span class="dataset-choice-text">
        <span class="dataset-choice-name">${h.esc(d.stem)}</span>
        <span class="dataset-choice-meta">${h.esc(examples)} · ${h.esc(bytesLabel(d.bytes))}</span>
      </span>
    </button>`;
  }

  function filteredDatasets() {
    const q = String(state.search || '').trim().toLowerCase();
    if (!q) return state.datasets;
    return state.datasets.filter((d) => String(d.stem || '').toLowerCase().includes(q));
  }

  function chooserHtml() {
    const V = insights();
    const items = filteredDatasets();
    const empty = state.search
      ? `<p class="meta dataset-empty-search">No match for "${h.esc(state.search)}".</p>`
      : '';
    return `<aside class="dataset-chooser" aria-label="${h.esc(V.savedDatasets || '')}">
      <div class="dataset-chooser-head"><span class="label">${h.esc(V.savedDatasets || '')}</span><span class="dataset-chooser-count" aria-hidden="true">${state.datasets.length}</span></div>
      <div class="field dataset-search"><input id="dataset-search" type="search" placeholder="Search datasets" aria-label="Search datasets" value="${h.esc(state.search)}" autocomplete="off" spellcheck="false" /></div>
      <div class="dataset-choices" id="dataset-picker" role="group" aria-label="${h.esc(V.savedDatasets || '')}">${items.map(datasetChoiceHtml).join('') || empty}</div>
    </aside>`;
  }

  function detailHeadHtml(d) {
    const V = insights();
    const splitText = splitBreakdown(d);
    return `<div class="dataset-detail-head">
      <div>
        <h3 class="dataset-detail-name">${h.esc(d.stem)}</h3>
        <div class="dataset-detail-meta"><span>${h.esc(line(V.examplesCount || '', { n: fmt(d.examples) }))}</span><span>${h.esc(bytesLabel(d.bytes))}</span></div>
      </div>
      <div class="dataset-detail-actions">
        ${splitText ? `<div class="dataset-detail-splits">${h.esc(splitText)}</div>` : ''}
        ${h.iconTextButton('Delete', 'dataset-delete', 'trash', 'danger small')}
      </div>
    </div>`;
  }

  function insightsHtml() {
    if (!api.available()) return '';
    const V = insights();
    const current = selectedDataset();
    const tools = state.datasetsLoaded && state.selectedStem
      ? h.iconTextButton(V.measureAgain || 'Measure again', 'dataset-refresh', 'refresh', 'ghost small')
      : '';
    const head = `<div class="card-head insight-head"><div><div class="label">Datasets</div><h2>Insights</h2></div><div class="insight-tools">${tools}</div></div>`;
    let body = '';
    if (state.datasetsError) {
      body = `<div class="error-card" role="alert"><p>${h.esc(V.listFailed || '')}</p>${h.button(V.tryAgain || 'Try again', 'dataset-refresh', 'small')}</div>`;
    } else if (!state.datasetsLoaded) {
      body = `<p class="insight-loading">${h.dotMatrix('wave', V.loadingDatasets || 'Loading')}${h.esc(V.loadingDatasets || '')}</p>`;
    } else if (!state.datasets.length) {
      body = h.emptyState(V.noDatasets || '', V.noDatasetsBody || '');
    } else {
      let detail = '';
      if (!state.selectedStem || !current) {
        detail = h.emptyState(V.chooseTitle || '', V.chooseBody || '');
      } else if (state.statsError) {
        detail = `<div class="error-card" role="alert"><p>${h.esc(V.loadFailed || '')}</p>${h.button(V.tryAgain || 'Try again', 'dataset-retry-stats', 'small')}</div>`;
      } else if (state.statsLoading || !state.stats) {
        detail = `<p class="insight-loading">${h.dotMatrix('wave', V.loading || 'Loading')}${h.esc(line(V.measuring || V.loading || '', { name: current.stem }))}</p>`;
      } else {
        detail = `${detailHeadHtml(current)}${statsHtml(state.stats)}`;
      }
      body = `<div class="dataset-workspace${current ? ' has-selection' : ''}">${chooserHtml()}<div class="dataset-detail">${detail}</div></div>`;
    }
    return `<section class="card span-12 dataset-insights" id="dataset-insights">${head}${body}</section>`;
  }

  // --- saved datasets: list + one dataset's stats ---------------------
  async function loadStats(stem) {
    const seq = ++statsSeq;
    state.statsLoading = true;
    state.statsError = false;
    state.statsStem = stem;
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

  async function refreshDatasets(preferred, options = {}) {
    if (!api.available()) return state.datasets;
    if (state.datasetsLoading && datasetsPromise) return datasetsPromise;
    state.datasetsLoading = true;
    state.datasetsError = false;
    const run = (async () => {
      try {
        const res = await api.datasets();
        if (api.ok(res)) {
          state.datasets = Array.isArray(res.data && res.data.datasets) ? res.data.datasets : [];
          state.datasetsLoaded = true;
          // Only auto-select when the user explicitly picked/imported a dataset
          // in this session. Never auto-show an old dataset's visualization on
          // application start (even if an active project points to it).
          const wanted = preferred != null && preferred !== '' ? String(preferred) : state.selectedStem;
          const exists = Boolean(wanted) && state.datasets.some((d) => d.stem === wanted);
          if (exists) {
            const changed = wanted !== state.selectedStem;
            state.selectedStem = wanted;
            if (changed) {
              statsSeq += 1;
              state.stats = null;
              state.statsStem = '';
              state.statsLoading = false;
              state.statsError = false;
              state.previewSplit = 'train';
            }
            if (!state.stats && !state.statsLoading && !state.statsError) {
              await loadStats(wanted);
            }
          } else {
            statsSeq += 1;
            state.selectedStem = '';
            state.stats = null;
            state.statsStem = '';
            state.statsLoading = false;
            state.statsError = false;
          }
        } else {
          state.datasetsError = true;
        }
      } catch {
        state.datasetsError = true;
      } finally {
        state.datasetsLoading = false;
        datasetsPromise = null;
      }
      if (!options.silent && window.TS.shell) window.TS.shell.render();
      return state.datasets;
    })();
    datasetsPromise = run;
    return run;
  }

  function ensureDatasets(options = {}) {
    if (!api.available()) return Promise.resolve(state.datasets);
    if (state.datasetsLoaded) return Promise.resolve(state.datasets);
    if (datasetsPromise) return datasetsPromise;
    return refreshDatasets(state.selectedStem, options);
  }

  async function selectDataset(stem) {
    const wanted = String(stem || '');
    if (!wanted) return;
    if (state.datasetsLoaded && !state.datasets.some((d) => d.stem === wanted)) {
      if (state.selectedStem === wanted) {
        statsSeq += 1;
        state.selectedStem = '';
        state.stats = null;
        state.statsStem = '';
        state.statsLoading = false;
        state.statsError = false;
        if (window.TS.shell) window.TS.shell.render();
      }
      return;
    }
    if (wanted === state.selectedStem && ((state.stats && !state.statsError) || state.statsLoading)) return;
    state.selectedStem = wanted;
    state.stats = null;
    state.statsStem = '';
    state.statsError = false;
    state.previewSplit = 'train';
    if (window.TS.shell) window.TS.shell.render();
    await loadStats(wanted);
    if (window.TS.shell) window.TS.shell.render();
  }

  async function retryStats() {
    if (!state.selectedStem) return;
    state.stats = null;
    state.statsStem = '';
    state.statsError = false;
    if (window.TS.shell) window.TS.shell.render();
    await loadStats(state.selectedStem);
    if (window.TS.shell) window.TS.shell.render();
  }

  async function refreshInsights() {
    if (datasetsPromise) { try { await datasetsPromise; } catch { /* retry below */ } }
    statsSeq += 1;  // discard any in-flight stats response
    state.datasetsLoaded = false;
    state.datasetsError = false;
    state.stats = null;
    state.statsStem = '';
    state.statsError = false;
    state.statsLoading = false;
    state.previewSplit = 'train';
    return refreshDatasets(state.selectedStem);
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
    const S = h.simple();
    if (state.result) {
      const r = state.result;
      const cell = (value, labelText, mod) => `<div class="dz-stat${mod ? ' ' + mod : ''}"><b>${h.esc(fmt(value || 0))}</b><small>${h.esc(labelText)}</small></div>`;
      return `<div class="found-box dz-result" role="status">
        <p class="dz-result-line"><strong>${h.esc(line(S.foundExamples || 'We found {total} examples.', { total: r.total_examples }))}</strong> ${h.esc(line(S.problemsLine || '{problems} had problems; we fixed {fixed}.', { problems: r.problems, fixed: r.fixed }))}</p>
        <div class="dz-stats">
          ${cell(r.total_examples, S.statRows || 'Rows found')}
          ${cell(r.usable, S.statReady || 'Ready to use', 'is-ok')}
          ${cell(r.fixed, S.statFixed || 'Fixed')}
          ${cell(r.problems, S.statProblems || 'Had problems', (r.problems || 0) > 0 ? 'is-warn' : '')}
        </div>
        ${r.small_data ? `<p class="dz-warn"><strong>${h.esc(S.smallDataWarning || '')}</strong></p>` : ''}
      </div>
      ${h.button(S.continueButton || 'Continue', 'simple-data-continue', 'big-action primary')}`;
    }
    const selected = selectedDataset();
    if (!selected) return '';
    return `<div class="found-box" role="status">
      <p><strong>${h.esc(S.savedExamplesReady || '')}</strong></p>
      <p>${h.esc(selected.stem)} · ${h.esc(line(S.savedExamplesLine || '{n} examples ready to use.', { n: fmt(selected.examples) }))}</p>
    </div>
    ${h.button(S.continueButton || 'Continue', 'simple-data-continue', 'big-action primary')}`;
  }

  // Data concept A "import as a checklist" (2026-12-30): the drop surface
  // states the contract up front (types, one file, what we check), shows a
  // file row while the file is being checked, and reports checks as a strip.
  function importControlsHtml() {
    const S = h.simple();
    const label = [S.dataDrop || '', S.dataContract || '', S.orBrowse || ''].filter(Boolean).join(' — ');
    return `<div class="dropzone simple-drop dz" id="dropzone" tabindex="0" role="button" aria-label="${h.esc(label)}">
        <span class="dz-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 16V6"></path><path d="m8 10 4-4 4 4"></path><path d="M5 19.5h14"></path></svg></span>
        <span class="dz-text">
          <span class="dz-title">${h.esc(S.dataDrop || '')}</span>
          <span class="dz-sub">${h.esc(S.dataContract || '')}</span>
          <span class="dz-keys meta">${h.esc(S.orBrowse || '')}</span>
        </span>
        <span class="dz-cta" aria-hidden="true">${h.esc(S.dataChoose || 'Choose a file')}</span>
      </div>
      <input type="file" id="data-file" accept=".csv,.json,.jsonl,.xlsx" hidden>
      <div class="dz-status meta" id="data-import-status" role="status"></div>`;
  }

  let importing = false;

  // Dataset rules A1/A2: the backend binding auto-creates a project when
  // none is active, sets an empty project's data, or reports a conflict
  // (project already has results on another dataset) for the user to settle.
  function afterImport(result, stem) {
    const binding = result && result.project_binding;
    if (!binding || !window.TS.projects) return;
    window.TS.projects.noteBinding(binding);
    if (binding.action === 'conflict') {
      window.TS.projects.openImportConflict(binding, stem || importedStem(result));
    }
  }

  async function runImport(path) {
    if (!api.available() || !path || importing) return;
    importing = true;
    const statusEl = h.$('#data-import-status');
    if (statusEl) statusEl.innerHTML = `${h.dotMatrix('wave', 'Checking file')}${h.esc(h.simple().dataChecking || 'Checking your file…')} `;
    // The drop surface turns into a file row while the file is checked.
    const zone = h.$('#dropzone');
    if (zone) {
      zone.classList.add('is-busy');
      const name = String(path).split(/[\\/]/).pop() || '';
      const titleEl = zone.querySelector('.dz-title');
      if (titleEl && name) titleEl.textContent = name;
      const subEl = zone.querySelector('.dz-sub');
      if (subEl) subEl.textContent = h.simple().dataChecking || 'Checking your file…';
    }
    state.error = null;
    try {
      const res = await api.importDataset(path);
      if (api.ok(res)) {
        const stem = importedStem(res.data);
        state.result = res.data;
        afterImport(res.data, stem);
        // The new dataset becomes the measured one in the insights section.
        statsSeq += 1;
        state.selectedStem = stem;
        state.datasetsLoaded = false;
        state.datasetsError = false;
        state.stats = null;
        state.statsStem = '';
        state.statsLoading = false;
        state.statsError = false;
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
    return `<section class="card import-card${firstRun ? ' import-card--first' : ''} ${spanClass}">
          <div class="card-head"><div><div class="label">Datasets</div><h2>Import a file</h2></div>${firstRun ? '<span class="pill">None imported yet</span>' : ''}</div>
          ${importControlsHtml()}
          ${errorHtml()}
          ${summaryHtml()}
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
      : (loaded ? importCardHtml('span-12', true) : '');

    view.innerHTML = `<div class="page">
      ${h.pageHead('Training data', 'Data', '', action, { eyebrow: true, compact: true })}
      <div class="grid">
        ${importCard}
        ${showInsights ? insightsHtml() : ''}
      </div>
    </div>`;
    h.finishRender(view);
  }

  function guidedSavedHtml() {
    if (!api.available()) return '';
    const S = h.simple();
    if (state.datasetsError) {
      return `<div class="guided-saved"><p class="meta">${h.esc(S.savedExamplesLoadFailed || '')} ${h.button(S.errorRetry || 'Try again', 'dataset-refresh', 'ghost small')}</p></div>`;
    }
    if (!state.datasets.length) return '';
    return `<div class="guided-saved">
      <div class="dataset-chooser-head"><span class="label">${h.esc(S.savedExamplesTitle || '')}</span></div>
      <div class="dataset-choices dataset-choices--guided" role="group" aria-label="${h.esc(S.savedExamplesTitle || '')}">${state.datasets.map(datasetChoiceHtml).join('')}</div>
    </div>`;
  }

  // Guided "Add data" step body (guided.js wraps it in page-head + steps).
  function guidedStepHtml() {
    const S = h.simple();
    return `<section class="card span-12">
      ${guidedSavedHtml()}
      ${importControlsHtml()}
      ${errorHtml()}
      ${summaryHtml()}
    </section>`;
  }

  function setSearch(value) {
    state.search = String(value || '');
    const card = document.getElementById('dataset-insights');
    if (card) {
      const html = insightsHtml();
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      const next = wrap.firstElementChild;
      if (next) {
        card.replaceWith(next);
        const input = document.getElementById('dataset-search');
        if (input) {
          input.focus({ preventScroll: true });
          const endPos = input.value.length;
          input.setSelectionRange(endPos, endPos);
        }
        return;
      }
    }
    renderScreen();
  }

  async function deleteSelected() {
    const stem = state.selectedStem;
    if (!stem) return;
    const ok = window.confirm(`Delete dataset "${stem}"? This removes its imported files from this computer.`);
    if (!ok) return;
    const res = await api.deleteDataset(stem).catch((err) => ({ ok: false, status: 0, data: { error: { message: err && err.message ? err.message : 'Could not delete dataset.' } } }));
    if (!api.ok(res)) {
      const msg = (res && res.data && res.data.error && res.data.error.message) || 'Could not delete dataset.';
      h.toast(msg);
      return;
    }
    if (state.selectedStem === stem) {
      state.selectedStem = '';
      state.stats = null;
      state.statsStem = '';
      state.statsError = false;
      state.statsLoading = false;
    }
    h.toast('Dataset deleted.');
    await refreshDatasets('', { force: true, silent: true });
    renderScreen();
  }

  window.TS.data = {
    state, datasetStem, importedStem, selectedDataset, defaultTrainingStem,
    datasetOptionsHtml, datasetHintText,
    errorHtml, summaryHtml, importControlsHtml,
    runImport, pickFile, handleDroppedFile, toggleImport,
    renderScreen, guidedStepHtml,
    refreshDatasets, ensureDatasets, selectDataset, retryStats, refreshInsights,
    setSearch, deleteSelected,
  };
})();
