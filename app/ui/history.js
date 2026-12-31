'use strict';
/* history.js — slice 7: real run history on Projects (derived projects) and
 * run detail. Data comes only from the history endpoints via TS.api
 * (historyProjects / historyRuns / historyRunDetail / saveDiagnostics); every
 * value rendered is backend data, missing metrics stay honest ("—" /
 * "Not checked yet"). Action wiring (app.js) is owned by the shell session;
 * this module exports one-line helpers for each data-action it emits.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const PAGE_LIMIT = 20;
  const FILTER_KEYS = ['status', 'tier', 'repo_id', 'dataset_stem', 'query'];
  const STATUSES = ['starting', 'running', 'stopping', 'paused', 'stopped', 'completed', 'failed', 'interrupted'];
  const TIERS = ['low', 'medium', 'high', 'unsupported'];
  const RESUMABLE = ['paused', 'stopped', 'interrupted', 'failed'];
  const PRESET_ORDER = [
    'quantization_bit', 'cutoff_len', 'epochs', 'learning_rate',
    'per_device_train_batch_size', 'gradient_accumulation_steps',
    'save_steps', 'gradient_checkpointing', 'precision',
  ];

  const state = {
    projects: [],
    runs: [],
    total: 0,
    filters: {
      limit: PAGE_LIMIT, offset: 0,
      status: '', tier: '', repo_id: '', dataset_stem: '', query: '',
    },
    detail: null,
    busy: false,
    error: '',
    // extras beyond the spec'd shape: distinguish "not loaded" from "empty"
    projectsLoaded: false,
    runsLoaded: false,
    detailBusy: false,
    diagnostics: { busy: false, message: '', path: null },
  };

  let inFlight = 0;
  let projectsSeq = 0;
  let runsSeq = 0;
  let detailSeq = 0;
  function beginBusy() { inFlight += 1; state.busy = true; }
  function endBusy() { inFlight = Math.max(0, inFlight - 1); state.busy = inFlight > 0; }

  function esc(v) { return h.esc(v == null ? '' : v); }

  // Fresh lookup so a late-added api method is still found; guarded by typeof.
  function apiMethod(name) {
    const a = window.TS.api || api;
    return a && typeof a[name] === 'function' ? a[name].bind(a) : null;
  }

  function errorText(res, fallback) {
    const msg = res && res.data && res.data.error && res.data.error.message;
    return msg ? String(msg) : fallback;
  }

  // Bridge envelope is { status, data }; tolerate a bare payload too.
  function okData(res) {
    if (!res) return null;
    if (typeof res.status === 'number') return res.status === 200 ? res.data : null;
    return res;
  }
  function failed(res) {
    return Boolean(res && typeof res.status === 'number' && res.status !== 200);
  }

  function finiteNumber(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function fmtDate(v) {
    if (v == null || v === '') return '—';
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('en-GB', { hour12: false });
  }
  function fmtSize(bytes) {
    const n = finiteNumber(bytes);
    if (n == null) return '—';
    return n >= h.GB ? `${h.gb(n)} GB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }
  // Colour + glyph + label, same view map as the Runs screen: the raw status
  // word becomes a human label with a decorative icon beside it.
  const STATUS_VIEW = {
    completed: ['Complete', 'success', '✓'],
    failed: ['Failed', 'danger', '✕'],
    running: ['Training', 'accent', '▶'],
    starting: ['Starting', 'accent', '▶'],
    stopping: ['Stopping', 'warning', '■'],
    paused: ['Paused', 'neutral', '‖'],
    interrupted: ['Interrupted', 'neutral', '‖'],
    stopped: ['Stopped', 'neutral', '■'],
  };
  function statusPillHtml(status) {
    const s = String(status || '—');
    const v = STATUS_VIEW[s];
    return v ? h.statusPill(v[0], v[1], { glyph: v[2] }) : h.statusPill(s, 'neutral', { glyph: '●' });
  }

  // --- payload normalization (backend envelope variants tolerated) ---

  function extractList(data, keys) {
    let cur = data;
    for (let depth = 0; depth < 4; depth += 1) {
      if (Array.isArray(cur)) return cur;
      if (!cur || typeof cur !== 'object') return [];
      for (const k of keys) {
        if (Array.isArray(cur[k])) return cur[k];
      }
      // Tolerate a doubly-wrapped list (e.g. {projects: {projects: [...]}}).
      const nested = keys.map((k) => cur[k]).find((v) => v && typeof v === 'object' && !Array.isArray(v));
      if (!nested) return [];
      cur = nested;
    }
    return [];
  }

  function normalizeDetail(data) {
    if (!data || typeof data !== 'object') return null;
    let run = data;
    const wrapped = data.run || data.item || data.history_run || null;
    if (wrapped && typeof wrapped === 'object') run = { ...wrapped };
    // Top-level sibling lists (wrapped shapes) fill gaps the run lacks.
    for (const k of ['artifacts', 'exports', 'checkpoints', 'log_tail', 'scores', 'progress', 'losses']) {
      if (run[k] === undefined && data[k] !== undefined && data !== run) run[k] = data[k];
    }
    if (run.scores && run.scores.validation === undefined && run.scores.scores
      && typeof run.scores.scores === 'object') {
      run.scores = run.scores.scores;
    }
    return run;
  }

  function isResumable(run) {
    if (!run) return false;
    // No checkpoint (backend-known) means nothing exists to resume from —
    // never offer Resume in that case, whatever other fields claim.
    if (run.has_checkpoint === false) return false;
    if (typeof run.resumable === 'boolean') return run.resumable;
    if (typeof run.can_resume === 'boolean') return run.can_resume;
    if (!RESUMABLE.includes(String(run.status || ''))) return false;
    // A detail payload that explicitly lists no checkpoints cannot resume.
    if (Array.isArray(run.checkpoints) && run.checkpoints.length === 0) return false;
    if (Array.isArray(run.checkpoints)) {
      return run.checkpoints.some((c) => c && c.has_trainer_state !== false);
    }
    return typeof run.has_checkpoint === 'boolean' ? run.has_checkpoint : false;
  }

  function normalizeFilters(f) {
    const lim = Math.trunc(finiteNumber(f.limit) || PAGE_LIMIT);
    const off = Math.max(0, Math.trunc(finiteNumber(f.offset) || 0));
    const out = { limit: Math.min(100, Math.max(1, lim)), offset: off };
    for (const k of FILTER_KEYS) out[k] = f[k] == null ? '' : String(f[k]).trim();
    return out;
  }

  // Emit limit/offset first for readability; Electron main scopes these
  // query keys to the history-runs route specifically.
  function buildParams(f) {
    const params = { limit: f.limit, offset: f.offset };
    for (const k of FILTER_KEYS) {
      if (f[k]) params[k] = f[k];
    }
    return params;
  }

  // --- loaders ---

  async function loadProjects() {
    const fn = apiMethod('historyProjects');
    if (!fn) {
      state.error = 'Run history is not available in this build yet.';
      return state.projects;
    }
    const seq = ++projectsSeq;
    beginBusy();
    try {
      const res = await fn();
      if (seq !== projectsSeq) return state.projects;
      if (failed(res)) {
        state.error = errorText(res, 'Could not load your project history.');
      } else {
        const data = okData(res);
        state.projects = extractList(data, ['projects', 'items']);
        state.projectsLoaded = true;
        state.error = '';
      }
    } catch (err) {
      if (seq === projectsSeq) {
        state.error = err && err.message ? String(err.message) : 'Could not load your project history.';
      }
    } finally {
      endBusy();
    }
    return state.projects;
  }

  async function loadRuns(next) {
    if (next && typeof next === 'object') {
      const merged = { ...state.filters };
      for (const k of ['limit', 'offset', ...FILTER_KEYS]) {
        if (next[k] !== undefined) merged[k] = next[k];
      }
      if (next.offset === undefined) merged.offset = 0;
      state.filters = normalizeFilters(merged);
    }
    const fn = apiMethod('historyRuns');
    if (!fn) {
      state.error = 'Run history is not available in this build yet.';
      return state.runs;
    }
    const seq = ++runsSeq;
    beginBusy();
    try {
      const res = await fn(buildParams(state.filters));
      if (seq !== runsSeq) return state.runs;
      if (failed(res)) {
        state.error = errorText(res, 'Could not load your training runs.');
      } else {
        const data = okData(res);
        state.runs = extractList(data, ['items', 'runs', 'jobs']);
        const total = data && typeof data === 'object'
          ? finiteNumber(data.total != null ? data.total : (data.count != null ? data.count : data.total_count))
          : null;
        state.total = total != null ? total : state.runs.length;
        state.runsLoaded = true;
        state.error = '';
      }
    } catch (err) {
      if (seq === runsSeq) {
        state.error = err && err.message ? String(err.message) : 'Could not load your training runs.';
      }
    } finally {
      endBusy();
    }
    return state.runs;
  }

  async function loadAll() {
    await Promise.all([loadProjects(), loadRuns()]);
    refreshHost();
    return state;
  }

  async function loadDetail(id) {
    const runId = Number(id);
    if (!Number.isFinite(runId) || runId <= 0) return null;
    const fn = apiMethod('historyRunDetail');
    if (!fn) {
      state.error = 'Run history is not available in this build yet.';
      return null;
    }
    const seq = ++detailSeq;
    state.detailBusy = true;
    beginBusy();
    try {
      const res = await fn(runId);
      if (seq !== detailSeq) return state.detail;
      if (failed(res)) {
        state.error = errorText(res, 'Could not load that run.');
        state.detail = null;
      } else {
        state.detail = normalizeDetail(okData(res));
        if (state.detail) state.error = '';
      }
    } catch (err) {
      if (seq === detailSeq) {
        state.error = err && err.message ? String(err.message) : 'Could not load that run.';
        state.detail = null;
      }
    } finally {
      if (seq === detailSeq) state.detailBusy = false;
      endBusy();
    }
    return state.detail;
  }

  // --- diagnostics ---

  // The Diagnostics panel only renders in Advanced Settings, so a Guided
  // (Simple) user must be told the extra step instead of being sent to a
  // section they cannot see. Both modes name the same destination.
  function diagnosticsHelpText() {
    const advanced = Boolean(window.TS.guided && window.TS.guided.state.mode === 'advanced');
    return advanced
      ? 'If you need help, save a diagnostics bundle from Settings.'
      : 'If you need help, save a diagnostics bundle from Settings - switch to Advanced there first.';
  }

  function diagnosticsMessageHtml() {
    const message = String(state.diagnostics.message || '');
    const path = state.diagnostics.path ? String(state.diagnostics.path) : '';
    const at = path ? message.indexOf(path) : -1;
    if (at < 0) return esc(message);
    return `${esc(message.slice(0, at))}<code class="file-path">${esc(path)}</code>${esc(message.slice(at + path.length))}`;
  }

  function refreshDiagnosticsStatus() {
    const el = h.$('#diagnostics-status');
    if (el) el.innerHTML = diagnosticsMessageHtml();
    const btn = h.$('[data-action="diagnostics-save"]');
    if (btn) btn.disabled = state.diagnostics.busy;
  }

  async function saveDiagnostics() {
    if (state.diagnostics.busy) return null;
    const fn = apiMethod('saveDiagnostics');
    if (!fn) {
      state.diagnostics.message = 'Diagnostics are not available in this build yet.';
      refreshDiagnosticsStatus();
      return null;
    }
    state.diagnostics.busy = true;
    state.diagnostics.message = 'Saving diagnostics…';
    refreshDiagnosticsStatus();
    let saved = null;
    try {
      const res = await fn();
      if (failed(res)) {
        state.diagnostics.message = errorText(res, 'Diagnostics could not be saved.');
      } else {
        const data = okData(res);
        saved = data;
        const path = typeof data === 'string' ? data
          : data && (data.path || data.bundle_path || data.file_path || data.dest_path || data.location || data.saved_to);
        state.diagnostics.path = path || null;
        const size = data && typeof data === 'object' ? fmtSize(data.size_bytes) : '—';
        state.diagnostics.message = path
          ? `Diagnostics saved to ${path}${size !== '—' ? ` (${size})` : ''}`
          : 'Diagnostics bundle saved.';
      }
    } catch (err) {
      state.diagnostics.message = err && err.message ? String(err.message) : 'Diagnostics could not be saved.';
    } finally {
      state.diagnostics.busy = false;
      refreshDiagnosticsStatus();
    }
    return saved;
  }

  function diagnosticsPanelHtml() {
    const d = state.diagnostics;
    return `<div class="history-diagnostics">
      <p class="meta">Save a diagnostics bundle from this computer (no secrets, no datasets) if support asks for it.</p>
      <div class="row"><span>${h.button('Save diagnostics', 'diagnostics-save', 'small', d.busy)}</span>
      <span class="meta" id="diagnostics-status" role="status">${diagnosticsMessageHtml()}</span></div>
    </div>`;
  }

  // --- HTML: projects + runs ---

  function buildProjectsHistoryHtml() {
    // Real projects (schema v5, projects.js) own this section: the list
    // and an opened project's detail (with its runs) only. There is no
    // global Recent runs list here (R-052); a run opens on the Runs page
    // via projects.openRun, which also loads its rich detail there.
    const projMod = window.TS.projects && typeof window.TS.projects.listSectionHtml === 'function'
      ? window.TS.projects
      : null;
    const error = state.error
      ? `<div class="error-card" role="alert"><p>${esc(state.error)}</p>${h.button('Retry loading runs', 'history-retry', 'ghost small')}</div>`
      : '';
    if (!projMod) return error;
    return `${error}${projMod.listSectionHtml()}${typeof projMod.detailHtml === 'function' ? projMod.detailHtml() : ''}`;
  }

  // Fills hostEl (the #projects-history section) when given an element or a
  // selector; always returns the HTML string either way.
  function renderProjectsHistoryHtml(hostEl) {
    const html = buildProjectsHistoryHtml();
    let el = hostEl;
    if (typeof hostEl === 'string') el = h.$(hostEl);
    if (el && typeof el === 'object') el.innerHTML = html;
    return html;
  }

  function refreshHost() {
    const host = h.$('#projects-history');
    if (host) host.innerHTML = buildProjectsHistoryHtml();
  }

  // --- HTML: run detail ---

  function metricRow(label, value) {
    return `<div class="metric"><div class="row"><span>${esc(label)}</span><span>${esc(value)}</span></div></div>`;
  }

  function presetValueText(v) {
    if (v == null) return '—';
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }

  function presetHtml(run) {
    if (run.preset_valid === false || run.preset === null) {
      return '<p class="meta">Saved preset is invalid for this run; start a new run if you need to continue training.</p>';
    }
    const preset = run.preset && typeof run.preset === 'object' ? run.preset : {};
    const keys = [
      ...PRESET_ORDER.filter((k) => k in preset),
      ...Object.keys(preset).filter((k) => !PRESET_ORDER.includes(k)).sort(),
    ];
    if (!keys.length) return '<p class="meta">No preset was saved for this run.</p>';
    const rows = keys.map((k) => {
      const label = k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
      return metricRow(label, presetValueText(preset[k]));
    }).join('');
    return `<div class="label stack-4">Preset</div>${rows}`;
  }

  function renderRunDetailHtml(run) {
    if (!run || typeof run !== 'object') {
      return '<p class="muted">No run selected.</p>';
    }
    const completed = String(run.status || '') === 'completed';
    const actions = [];
    if (isResumable(run)) {
      actions.push(h.button('Resume training', `history-resume:${run.id}`, 'primary small'));
    } else if (RESUMABLE.includes(String(run.status || ''))) {
      actions.push(h.button('Start again', `history-start-again:${run.id}`, 'primary small'));
    }
    if (completed) {
      actions.push(h.button('Open in Library', `history-open-library:${run.id}`, 'ghost small'));
      actions.push(h.button('Open in Evaluation', `history-open-evaluation:${run.id}`, 'ghost small'));
    }
    actions.push(h.button('Close details', 'history-close-detail', 'ghost small'));
    const customName = run.id != null && h.runName ? h.runName(run.id) : '';
    return `<div class="card-head stack-4"><div><div class="label">${customName ? `${esc(customName)} · ` : ''}Run #${esc(run.id == null ? '—' : run.id)}</div>
      <h2>${esc(run.repo_id || '—')}</h2>
      <div class="meta">${esc(run.dataset_stem || '—')} · ${esc(run.tier || '—')} · ${esc(run.quantization || '—')}</div>
      <div class="meta">Started ${esc(fmtDate(run.started_at))} · Finished ${esc(fmtDate(run.finished_at))}${run.resume_of ? ` · Resumed from run #${esc(run.resume_of)}` : ''}</div>
      ${Array.isArray(run.resumed_by) && run.resumed_by.length ? `<div class="meta">Resumed by ${run.resumed_by.map((id) => `run #${esc(id)}`).join(', ')}</div>` : ''}
      ${run.output_dir ? `<div class="meta">Output: <code class="file-path">${esc(run.output_dir)}</code></div>` : ''}</div>
      <div>${statusPillHtml(run.status)}</div></div>
      ${run.error_plain ? `<div class="error-card" role="alert"><p>${esc(run.error_plain)}</p><p class="muted">${esc(diagnosticsHelpText())} <button class="button ghost small" type="button" data-route="settings">Open Settings</button></p>${run.error_detail ? `<div class="row stack-2"><span></span><span>${h.button('Copy technical details', 'history-copy-error', 'ghost small')}</span></div>` : ''}</div>` : ''}
      <div class="row stack-3"><span></span><span>${actions.join(' ')}</span></div>
      ${presetHtml(run)}`;
  }

  // --- one-line helpers for app.js action wiring ---

  async function refresh() {
    await Promise.all([loadProjects(), loadRuns()]);
    refreshHost();
    return state;
  }

  function closeDetail() {
    detailSeq += 1;
    state.detail = null;
    state.detailBusy = false;
    if (h.$('#projects-history')) refreshHost();
    else if (window.TS.shell && typeof window.TS.shell.render === 'function') window.TS.shell.render();
  }

  function findRun(id) {
    const runId = Number(id);
    if (state.detail && Number(state.detail.id) === runId) return state.detail;
    return state.runs.find((r) => Number(r.id) === runId) || null;
  }

  // Selects the run as the training module's current job so the existing
  // resume flow (TS.training.resume) acts on it. Returns the run or null.
  function prepResume(id) {
    const run = findRun(id);
    if (!run || !window.TS.training || !window.TS.training.state) return run;
    window.TS.training.state.job = run;
    return run;
  }

  async function resumeRun(id) {
    const run = prepResume(id);
    if (!run) return null;
    if (window.TS.training && typeof window.TS.training.resume === 'function') {
      await window.TS.training.resume();
    }
    return run;
  }

  // "Start again" for a run with nothing to resume: stash its form values
  // (model/dataset/tier/quantization/project) for the Runs screen, then go
  // there. The training module applies and clears the preset on render.
  function startAgain(id) {
    const run = findRun(id);
    if (!run || !window.TS.training || !window.TS.training.state) return run;
    window.TS.training.state.startAgain = {
      repo_id: run.repo_id || '',
      dataset_stem: run.dataset_stem || '',
      tier: run.tier || '',
      quantization: run.quantization || '',
      project_id: run.project_id == null ? null : Number(run.project_id),
    };
    if (window.TS.shell && typeof window.TS.shell.navigate === 'function') {
      window.TS.shell.navigate('runs');
    }
    return run;
  }

  function openInLibrary(id) {
    const lib = window.TS.library;
    if (lib && lib.state) {
      lib.state.selectedRunId = Number(id);
      lib.state.chatResult = null;
      lib.state.error = '';
    }
    if (window.TS.shell && typeof window.TS.shell.navigate === 'function') {
      window.TS.shell.navigate('library');
    }
  }

  function openInEvaluation(id) {
    const ev = window.TS.evaluation;
    if (ev && typeof ev.selectRun === 'function') ev.selectRun(Number(id));
    else if (ev && ev.state) ev.state.selectedRunId = Number(id);
    if (window.TS.shell && typeof window.TS.shell.navigate === 'function') {
      window.TS.shell.navigate('evaluation');
    }
  }

  async function copyErrorDetail() {
    const detail = state.detail && state.detail.error_detail ? String(state.detail.error_detail) : '';
    if (!detail) { h.toast('No technical details to copy.'); return; }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(detail);
      } else {
        const ta = document.createElement('textarea');
        ta.value = detail;
        ta.setAttribute('readonly', '');
        ta.style.position = 'absolute';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      h.toast('Technical details copied.');
    } catch {
      h.toast('Could not copy technical details.');
    }
  }

  window.TS.history = {
    state,
    loadProjects, loadRuns, loadAll, loadDetail,
    renderProjectsHistoryHtml, renderRunDetailHtml,
    diagnosticsPanelHtml, saveDiagnostics,
    refresh,
    closeDetail, prepResume, resumeRun, startAgain,
    openInLibrary, openInEvaluation, copyErrorDetail,
    isResumable,
  };
})();
