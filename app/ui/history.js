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
  function fmtPct(rate) {
    const n = finiteNumber(rate);
    if (n == null) return null;
    return `${Math.round(n <= 1 ? n * 100 : n)}%`;
  }
  function fmtSize(bytes) {
    const n = finiteNumber(bytes);
    if (n == null) return '—';
    return n >= h.GB ? `${h.gb(n)} GB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }
  function shaShort(sha) {
    if (!sha) return '—';
    const s = String(sha);
    return s.length > 12 ? `${s.slice(0, 12)}…` : s;
  }
  function statusPillHtml(status) {
    const s = String(status || '—');
    const cls = s === 'completed' ? 'complete' : s === 'failed' ? 'blocked' : '';
    return `<span class="status ${cls}">${esc(s)}</span>`;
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

  function progressOf(run) {
    const p = run && run.progress && typeof run.progress === 'object' ? run.progress : {};
    const pick = (...vals) => {
      for (const v of vals) {
        const n = finiteNumber(v);
        if (n != null) return n;
      }
      return null;
    };
    return {
      current: pick(p.current_step, run && run.current_step),
      total: pick(p.total_steps, run && run.total_steps),
      eta: pick(p.eta_minutes, run && run.eta_minutes),
      lastLoss: pick(p.last_loss, run && run.last_loss),
    };
  }

  function lossesOf(run) {
    if (!run) return [];
    const src = run.losses || run.loss_history
      || (run.progress && (run.progress.losses || run.progress.loss_history));
    if (!Array.isArray(src)) return [];
    return src.map((e) => {
      if (e && typeof e === 'object') return finiteNumber(e.loss != null ? e.loss : e.value);
      return finiteNumber(e);
    }).filter((v) => v != null);
  }

  function scoresOf(run) {
    const s = run && run.scores && typeof run.scores === 'object' ? run.scores : {};
    const inner = s.validation === undefined && s.scores && typeof s.scores === 'object' ? s.scores : s;
    return inner || {};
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

  function refreshDiagnosticsStatus() {
    const el = h.$('#diagnostics-status');
    if (el) el.textContent = state.diagnostics.message;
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
      <span class="meta" id="diagnostics-status" role="status">${esc(d.message)}</span></div>
    </div>`;
  }

  // --- HTML: projects + runs ---

  function projectRowHtml(p) {
    const stem = p.stem != null ? p.stem : (p.dataset_stem != null ? p.dataset_stem : (p.name || '—'));
    const count = finiteNumber(p.run_count);
    const best = fmtPct(p.best_validation_pass_rate != null ? p.best_validation_pass_rate : p.best_pass_rate);
    const models = (Array.isArray(p.models) ? p.models : []).map((m) => {
      if (m && typeof m === 'object') return m.repo_id || m.id || m.display_name || m.name || '';
      return String(m || '');
    }).filter(Boolean);
    const rawCounts = p.statuses && typeof p.statuses === 'object' ? p.statuses : p.status_counts;
    const counts = rawCounts && typeof rawCounts === 'object'
      ? Object.entries(rawCounts)
          .filter(([, n]) => finiteNumber(n) != null)
          .map(([s, n]) => `${Math.trunc(finiteNumber(n))} ${s}`)
      : [];
    const active = state.filters.dataset_stem === String(stem);
    return `<div class="project-row history-project-row">
      <div><div class="item-title">${esc(stem)}</div>
        <div class="muted">${count != null ? `${Math.trunc(count)} run${count === 1 ? '' : 's'}` : '— runs'}</div>
        ${counts.length ? `<div class="meta">${esc(counts.join(' · '))}</div>` : ''}</div>
      <div>${statusPillHtml(p.latest_status)}${active ? '<div class="meta">Showing runs below</div>' : ''}</div>
      <div><div class="meta">${best ? `Best check ${esc(best)} passed` : 'Not checked yet'}</div>
        <div class="meta">Models: ${esc(models.length ? models.join(' · ') : '—')}</div></div>
      ${h.button(active ? 'Viewing runs' : 'Open', `history-open:${stem}`, 'ghost small', active)}
    </div>`;
  }

  function runValidationText(run) {
    const v = scoresOf(run).validation;
    return v ? fmtPct(v.pass_rate) : null;
  }

  function runRowHtml(run) {
    const prog = progressOf(run);
    const pct = prog.current != null && prog.total ? Math.round(prog.current * 100 / prog.total) : null;
    const best = runValidationText(run);
    const when = fmtDate(run.started_at || run.finished_at);
    return `<div class="run-row history-run-row">
      <div><div class="item-title">Run #${esc(run.id)} · ${esc(run.repo_id || '—')}</div>
        <div class="muted">${esc(run.dataset_stem || '—')} · ${esc(run.tier || '—')} · ${esc(run.quantization || '—')}</div>
        <div class="meta">${esc(when)}${run.resume_of ? ` · resumed from run #${esc(run.resume_of)}` : ''}</div></div>
      <div>${statusPillHtml(run.status)}<div class="meta">${best ? `${esc(best)} passed checks` : 'Not checked yet'}</div></div>
      <div>${pct != null ? h.meter(pct, true, `Run ${run.id} progress`) : '<span class="meta">—</span>'}
        <div class="meta">${prog.current != null && prog.total != null ? `Step ${esc(prog.current)} of ${esc(prog.total)}` : 'No progress saved'}</div></div>
      ${h.button('Details', `history-detail:${run.id}`, 'ghost small')}
    </div>`;
  }

  function optionsHtml(values, current, allLabel) {
    const opts = [`<option value=""${current ? '' : ' selected'}>${esc(allLabel)}</option>`];
    for (const v of values) {
      opts.push(`<option value="${esc(v)}"${String(current) === v ? ' selected' : ''}>${esc(v)}</option>`);
    }
    return opts.join('');
  }

  function runsSectionHtml() {
    const f = state.filters;
    const shownFrom = state.total === 0 ? 0 : f.offset + 1;
    const shownTo = Math.min(f.offset + state.runs.length, state.total);
    const title = f.dataset_stem ? `Runs for ${f.dataset_stem}` : 'Recent runs';
    const rows = state.runs.map(runRowHtml).join('');
    const body = state.runs.length ? rows
      : f.dataset_stem
        ? h.emptyState('No runs for this project', 'No training runs were saved for this dataset yet.', h.button('Show all projects', 'history-clear-filter', 'ghost small'))
        : h.emptyState('No training runs yet', 'Runs you start appear here with their real settings and results.');
    const isEmpty = state.total === 0 && !state.runs.length;
    return `<div class="history-runs" style="margin-top:12px">
      <div class="card-head"><div><div class="label">Runs</div><h2>${esc(title)}</h2></div>
        <span>${f.dataset_stem ? h.button('Show all projects', 'history-clear-filter', 'ghost small') : ''}${isEmpty ? '' : ` <span class="pill">${esc(state.total)} total</span>`}</span></div>
      ${isEmpty ? '' : `<div class="row history-filters" style="align-items:flex-end;flex-wrap:wrap;margin-bottom:6px">
        <span class="field"><label for="history-status-filter">Status</label>
          <select id="history-status-filter">${optionsHtml(STATUSES, f.status, 'All statuses')}</select></span>
        <span class="field"><label for="history-tier-filter">Computer level</label>
          <select id="history-tier-filter">${optionsHtml(TIERS, f.tier, 'All levels')}</select></span>
        <span class="field" style="flex:1;min-width:160px"><label for="history-query">Search runs</label>
          <input id="history-query" type="search" value="${esc(f.query)}" placeholder="Model, dataset, or text" autocomplete="off" spellcheck="false"></span>
        <span>${h.button('Apply filters', 'history-apply-filters', 'ghost small', state.busy)}</span>
      </div>`}
      ${body}
      ${isEmpty ? '' : `<div class="row" style="margin-top:10px"><span class="meta">Showing ${esc(shownFrom)}–${esc(shownTo)} of ${esc(state.total)}</span>
        <span>${h.button('Previous', 'history-page-prev', 'ghost small', f.offset <= 0 || state.busy)}
        ${h.button('Next', 'history-page-next', 'ghost small', f.offset + f.limit >= state.total || state.busy)}</span></div>`}
      ${state.detailBusy ? `<p class="meta">${h.dotMatrix('scan', 'Loading run details')}Loading run details…</p>` : ''}
      ${state.detail ? `<div id="history-detail" class="history-detail">${renderRunDetailHtml(state.detail)}</div>` : ''}
    </div>`;
  }

  function buildProjectsHistoryHtml() {
    // Real projects (schema v5, projects.js) own the list when present; the
    // derived rows below remain only as a fallback for builds without it.
    const projMod = window.TS.projects && typeof window.TS.projects.listSectionHtml === 'function'
      ? window.TS.projects
      : null;
    const head = projMod ? '' : `<div class="card-head"><div><div class="label">Projects on this computer</div><h2>Your projects</h2></div>
      <span><span class="pill">Stored locally</span> ${h.button('Refresh', 'history-refresh', 'ghost small', state.busy)}</span></div>`;
    const error = state.error
      ? `<div class="error-card" role="alert"><p>${esc(state.error)}</p>${h.button('Try again', 'history-retry', 'ghost small')}</div>`
      : '';
    let body;
    if (projMod) {
      body = `${projMod.listSectionHtml()}${typeof projMod.detailHtml === 'function' ? projMod.detailHtml() : ''}`;
    } else if (!state.projectsLoaded && !state.error) {
      body = `<p class="muted">${h.dotMatrix('wave', 'Loading project history')}Loading your project history…</p>`;
    } else if (state.projects.length) {
      body = `<p class="meta">Projects are grouped by dataset from your real training runs on this computer.</p>${state.projects.map(projectRowHtml).join('')}`;
    } else if (state.projectsLoaded && !state.error) {
      body = h.emptyState('No projects yet', 'Projects appear here after your first training run, grouped by dataset. The guided path above works with real data today.', h.button('Start guided setup', 'guided-start'));
    } else {
      body = '';
    }
    // One empty state per section: with no projects and no runs at all, the
    // projects empty state above is the only one (no duplicate runs empty state).
    const activeProjectCount = projMod
      ? (projMod.state.projects || []).filter((p) => !p.archived).length
      : state.projects.length;
    const projectsReady = projMod ? projMod.state.loaded : state.projectsLoaded;
    const nothingAtAll = projectsReady && state.runsLoaded && activeProjectCount === 0 && state.total === 0 && !state.filters.dataset_stem && !state.error && !(projMod && projMod.state.notice);
    const projectOpen = Boolean(projMod && projMod.state.detailId != null);
    const runs = nothingAtAll ? '' : projectOpen
      ? `${state.detailBusy ? `<p class="meta">${h.dotMatrix('scan', 'Loading run details')}Loading run details…</p>` : ''}${state.detail ? `<div id="history-detail" class="history-detail">${renderRunDetailHtml(state.detail)}</div>` : ''}`
      : state.runsLoaded || state.filters.dataset_stem || state.detail ? runsSectionHtml() : '';
    return `${head}${error}${body}${runs}`;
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
    return `<div class="label" style="margin-top:14px">Preset</div>${rows}`;
  }

  function progressHtml(run) {
    const prog = progressOf(run);
    const losses = lossesOf(run);
    const lastLoss = prog.lastLoss != null ? prog.lastLoss : (losses.length ? losses[losses.length - 1] : null);
    let html = '<div class="label" style="margin-top:14px">Progress</div>';
    if (prog.current != null && prog.total) {
      const pct = Math.round(prog.current * 100 / prog.total);
      html += `<p class="muted">Step ${esc(prog.current)} of ${esc(prog.total)} · ${esc(pct)}%</p>
        ${h.meter(pct, true, `Run progress: ${pct}%`)}`;
      if (prog.eta != null && run.status !== 'completed') {
        html += `<p class="meta">About ${esc(Math.ceil(prog.eta))} minutes left</p>`;
      }
    } else {
      html += '<p class="meta">No progress was saved for this run.</p>';
    }
    html += metricRow('Latest loss', lastLoss != null ? Number(lastLoss).toFixed(4) : '—');
    if (losses.length > 1) {
      html += `<div class="label" style="margin-top:10px">Training loss</div>${h.chart(losses, { x: 'Training updates', y: 'Loss' })}`;
      if (run.losses_truncated) html += '<p class="meta">Showing the latest saved loss points for this run.</p>';
    } else if (lastLoss != null) {
      html += '<p class="meta">Only the latest loss is available for this run.</p>';
    } else {
      html += '<p class="meta">No loss history was saved for this run.</p>';
    }
    return html;
  }

  function scoreBlockHtml(scores, split, label) {
    const s = scores[split];
    const passRate = s ? fmtPct(s.pass_rate) : null;
    if (!s || passRate == null) {
      return `<div class="found-box"><div class="label">${esc(label)}</div><p class="muted">Not checked yet.</p></div>`;
    }
    const f1 = fmtPct(s.avg_f1);
    return `<div class="found-box"><div class="label">${esc(label)}</div>
      <div class="big">${esc(passRate)} passed</div>
      <p class="meta">${s.n != null ? `${esc(s.n)} checked` : '— checked'}</p>
      ${f1 ? `<p class="meta">Average similarity ${esc(f1)}</p>${h.meter(finiteNumber(s.avg_f1) <= 1 ? Math.round(finiteNumber(s.avg_f1) * 100) : Math.round(finiteNumber(s.avg_f1)), true, 'Average similarity')}` : '<p class="meta">Average similarity —</p>'}
    </div>`;
  }

  function scoresHtml(run) {
    const scores = scoresOf(run);
    return `<div class="label" style="margin-top:14px">Checks</div>
      <div class="compare" style="margin-top:8px">
        ${scoreBlockHtml(scores, 'validation', 'Checking examples')}
        ${scoreBlockHtml(scores, 'held_out', 'Held-out examples')}
      </div>`;
  }

  function entryTitle(e, fallback) {
    if (e && typeof e === 'object') return e.kind || e.name || e.path || fallback;
    return String(e || fallback);
  }
  function entryPath(e) {
    if (!e || typeof e !== 'object') return '';
    return e.path || e.dest_path || e.file || e.dir || '';
  }
  function entrySha(e) {
    if (!e || typeof e !== 'object') return null;
    return e.sha256 || e.sha || e.digest || null;
  }

  function artifactsHtml(run) {
    const list = Array.isArray(run.artifacts) ? run.artifacts : [];
    if (!list.length) return '<p class="meta">No artifacts were saved for this run.</p>';
    return list.map((a) => {
      const sha = entrySha(a);
      const size = a && typeof a === 'object' ? fmtSize(a.size_bytes) : '—';
      return `<div class="project-row history-artifact-row">
        <div><div class="item-title">${esc(entryTitle(a, 'Artifact'))}</div><div class="meta">${esc(entryPath(a) || '—')}</div></div>
        <div><span class="meta">Size ${esc(size)}</span></div>
        <div><span class="meta" title="${escAttr(sha)}">sha ${esc(shaShort(sha))}</span></div>
        <span></span></div>`;
    }).join('');
  }

  function escAttr(v) { return esc(v == null ? '' : v); }

  function exportsHtml(run) {
    const list = Array.isArray(run.exports) ? run.exports : [];
    if (!list.length) return '<p class="meta">No exports for this run yet.</p>';
    return list.map((e) => {
      if (!e || typeof e !== 'object') return `<div class="meta">${esc(e)}</div>`;
      const title = `${e.kind || 'Export'}${e.id != null ? ` #${e.id}` : ''}`;
      const sha = entrySha(e);
      return `<div class="project-row history-export-row">
        <div><div class="item-title">${esc(title)}</div><div class="meta">${esc(e.dest_path || e.path || '—')}</div>
          ${e.error_plain ? `<div class="meta">${esc(e.error_plain)}</div>` : ''}</div>
        <div>${statusPillHtml(e.status)}</div>
        <div><span class="meta">Size ${esc(fmtSize(e.size_bytes))}</span><div class="meta" title="${escAttr(sha)}">sha ${esc(shaShort(sha))}</div></div>
        <span></span></div>`;
    }).join('');
  }

  function checkpointsHtml(run) {
    const list = Array.isArray(run.checkpoints) ? run.checkpoints
      : (Array.isArray(run.recovery_points) ? run.recovery_points : []);
    if (!list.length) return '<p class="meta">No checkpoints (recovery points) were saved for this run.</p>';
    return list.map((c) => {
      if (!c || typeof c !== 'object') return `<div class="meta">${esc(c)}</div>`;
      const step = c.step != null ? c.step : (c.current_step != null ? c.current_step : (c.name || '—'));
      return `<div class="row history-checkpoint-row"><span>Step ${esc(step)}</span><span class="meta">${esc(entryPath(c) || '—')}</span></div>`;
    }).join('');
  }

  function logHtml(run) {
    const tail = Array.isArray(run.log_tail) ? run.log_tail.join('\n')
      : (typeof run.log_tail === 'string' ? run.log_tail : '');
    const body = tail ? `<pre class="log">${esc(tail)}</pre>` : '<p class="muted">No logs were saved for this run.</p>';
    return `<details class="details"><summary>Logs</summary>${body}</details>`;
  }

  function renderRunDetailHtml(run) {
    if (!run || typeof run !== 'object') {
      return '<p class="muted">No run selected.</p>';
    }
    const completed = String(run.status || '') === 'completed';
    const actions = [];
    if (isResumable(run)) {
      actions.push(h.button('Resume training', `history-resume:${run.id}`, 'small'));
    } else if (RESUMABLE.includes(String(run.status || ''))) {
      actions.push(h.button('Start again', `history-start-again:${run.id}`, 'small'));
    }
    if (completed) {
      actions.push(h.button('Open in Library', `history-open-library:${run.id}`, 'ghost small'));
      actions.push(h.button('Open in Evaluation', `history-open-evaluation:${run.id}`, 'ghost small'));
    }
    actions.push(h.button('Close details', 'history-close-detail', 'ghost small'));
    return `<div class="card-head" style="margin-top:16px"><div><div class="label">Run #${esc(run.id == null ? '—' : run.id)}</div>
      <h2>${esc(run.repo_id || '—')}</h2>
      <div class="meta">${esc(run.dataset_stem || '—')} · ${esc(run.tier || '—')} · ${esc(run.quantization || '—')}</div>
      <div class="meta">Started ${esc(fmtDate(run.started_at))} · Finished ${esc(fmtDate(run.finished_at))}${run.resume_of ? ` · Resumed from run #${esc(run.resume_of)}` : ''}</div>
      ${Array.isArray(run.resumed_by) && run.resumed_by.length ? `<div class="meta">Resumed by ${run.resumed_by.map((id) => `run #${esc(id)}`).join(', ')}</div>` : ''}
      ${run.output_dir ? `<div class="meta">Output: ${esc(run.output_dir)}</div>` : ''}</div>
      <div>${statusPillHtml(run.status)}</div></div>
      ${run.error_plain ? `<div class="error-card" role="alert"><p><strong>${esc(run.error_code || 'failed')}:</strong> ${esc(run.error_plain)}</p>${run.error_detail ? `<details class="details"><summary>Show details</summary><pre class="log">${esc(run.error_detail)}</pre></details>` : ''}</div>` : ''}
      <div class="row" style="margin-top:10px"><span></span><span>${actions.join(' ')}</span></div>
      ${presetHtml(run)}
      ${'hardware_snapshot' in run ? metricRow('Hardware snapshot', run.hardware_snapshot ? 'Saved for this run' : 'Not saved for this run') : ''}
      ${progressHtml(run)}
      ${scoresHtml(run)}
      <div class="label" style="margin-top:14px">Artifacts</div>${artifactsHtml(run)}
      <div class="label" style="margin-top:14px">Exports</div>${exportsHtml(run)}
      <div class="label" style="margin-top:14px">Checkpoints (recovery points)</div>${checkpointsHtml(run)}
      ${logHtml(run)}`;
  }

  // --- one-line helpers for app.js action wiring ---

  async function setFilters(patch) {
    await loadRuns(patch || {});
    refreshHost();
    return state.runs;
  }

  async function openProject(stem) {
    const nextStem = stem == null ? '' : String(stem);
    if (nextStem === String(state.filters.dataset_stem || '')) return state.runs;
    return setFilters({ dataset_stem: nextStem });
  }

  async function clearFilter() {
    return setFilters({ dataset_stem: '' });
  }

  async function applyFiltersFromDom() {
    const statusEl = h.$('#history-status-filter');
    const tierEl = h.$('#history-tier-filter');
    const queryEl = h.$('#history-query');
    return setFilters({
      status: statusEl ? statusEl.value : state.filters.status,
      tier: tierEl ? tierEl.value : state.filters.tier,
      query: queryEl ? queryEl.value : state.filters.query,
    });
  }

  async function nextPage() {
    if (state.filters.offset + state.filters.limit >= state.total) return state.runs;
    return setFilters({ offset: state.filters.offset + state.filters.limit });
  }

  async function prevPage() {
    if (state.filters.offset <= 0) return state.runs;
    return setFilters({ offset: Math.max(0, state.filters.offset - state.filters.limit) });
  }

  async function refresh() {
    await Promise.all([loadProjects(), loadRuns()]);
    refreshHost();
    return state;
  }

  async function openDetail(id) {
    const detail = await loadDetail(id);
    refreshHost();
    return detail;
  }

  function closeDetail() {
    detailSeq += 1;
    state.detail = null;
    state.detailBusy = false;
    refreshHost();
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

  window.TS.history = {
    state,
    loadProjects, loadRuns, loadAll, loadDetail,
    renderProjectsHistoryHtml, renderRunDetailHtml,
    diagnosticsPanelHtml, saveDiagnostics,
    setFilters, openProject, clearFilter, applyFiltersFromDom,
    nextPage, prevPage, refresh,
    openDetail, closeDetail, prepResume, resumeRun, startAgain,
    openInLibrary, openInEvaluation,
    isResumable, lossesOf, progressOf, scoresOf,
  };
})();
