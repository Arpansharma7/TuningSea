'use strict';
/* projects.js — real projects (schema v5) on the Projects screen and in the
 * Guided header. All wording lives in strings.js (Guided lines in `simple`,
 * Projects-screen lines in `projects`). Errors are shown inline with the
 * backend's plain message; successes use toasts (UI_SPEC §7).
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const GOAL_IDS = ['answer', 'style', 'extract', 'summarize'];

  const state = {
    projects: [],
    activeId: null,
    active: null,
    loaded: false,
    loading: false,
    error: '',
    notice: '',
    segment: '0',
    segmentCache: {},
    hasArchived: false,
    detailId: null,
    detail: null,
    detailLoading: false,
    busy: false,
    dialogKind: null,
    returnFocusTo: null,
    formGoalIndex: 0,
    deleteMode: 'list_only',
    pendingImport: null,
    search: '',
  };

  // Project loading animations stay up at least this long (owner pack):
  // fast local answers should not flash the loader for a split second.
  const LOADING_MIN_MS = 2500;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function P() {
    return (window.STRINGS && window.STRINGS.projects) || {};
  }
  function S() {
    return h.simple();
  }
  function esc(v) {
    return h.esc(v == null ? '' : v);
  }
  function goalLabel(goal) {
    const i = GOAL_IDS.indexOf(goal || '');
    if (i >= 0 && (S().goals || [])[i]) return S().goals[i];
    return P().goalNotSet || 'Goal not set';
  }
  function fmtSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= h.GB) return `${h.gb(n)} GB`;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${Math.round(n)} B`;
  }
  function fmtDate(v) {
    if (v == null || v === '') return '—';
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('en-GB', { hour12: false });
  }
  function errorMessage(res, fallback) {
    const msg = res && res.data && res.data.error && res.data.error.message;
    return msg ? String(msg) : fallback;
  }
  function refreshHost() {
    const hist = window.TS.history;
    if (hist && typeof hist.renderProjectsHistoryHtml === 'function') {
      hist.renderProjectsHistoryHtml('#projects-history');
    }
  }
  function activeId() {
    return state.activeId;
  }
  function activeProject() {
    if (state.active) return state.active;
    return state.projects.find((p) => Number(p.id) === Number(state.activeId)) || null;
  }

  // --- loading --------------------------------------------------------- //

  async function loadProjects(opts) {
    const minMs = opts && opts.minDuration === false ? 0 : LOADING_MIN_MS;
    if (!api.available() || typeof api.projects !== 'function') {
      state.error = P().loadError || 'Could not load your projects.';
      return state.projects;
    }
    if (state.loading) return state.projects;
    state.loading = true;
    state.error = '';
    const startedAt = Date.now();
    if (state.loaded) refreshHost();
    try {
      // A segment switch mid-flight discards the stale result and
      // refetches the current segment instead of painting it.
      for (;;) {
        const seg = state.segment;
        const res = await api.projects(seg);
        if (state.segment !== seg) continue;
        if (res && res.status === 200 && res.data) {
          state.projects = Array.isArray(res.data.projects) ? res.data.projects : [];
          state.activeId = res.data.active_project_id == null ? null : Number(res.data.active_project_id);
          state.active = state.projects.find((p) => Number(p.id) === state.activeId) || state.active || null;
          if (seg === '0' && state.projects.length === 0) {
            const archivedRes = await api.projects('1');
            if (state.segment !== seg) continue;
            state.hasArchived = Boolean(
              archivedRes && archivedRes.status === 200 && archivedRes.data
              && Array.isArray(archivedRes.data.projects) && archivedRes.data.projects.length > 0,
            );
          } else if (seg === '1') {
            state.hasArchived = state.projects.length > 0;
          }
          state.loaded = true;
          state.segmentCache[seg] = { projects: state.projects, activeId: state.activeId, hasArchived: state.hasArchived };
        } else {
          state.error = errorMessage(res, P().loadError || 'Could not load your projects.');
        }
        break;
      }
    } catch {
      state.error = P().loadError || 'Could not load your projects.';
    } finally {
      state.loading = false;
    }
    const waitMs = minMs - (Date.now() - startedAt);
    if (waitMs > 0) await sleep(waitMs);
    refreshHost();
    return state.projects;
  }

  // Segment switches are instant when that segment was loaded before:
  // paint the cached list, then silently revalidate in the background
  // (no loader floor — the minimum hold is for initial/refresh loads).
  function showSegment(seg) {
    state.segment = seg === '1' ? '1' : '0';
    const cached = state.segmentCache[state.segment];
    if (cached) {
      state.projects = cached.projects;
      state.activeId = cached.activeId;
      state.active = state.projects.find((p) => Number(p.id) === Number(state.activeId)) || state.active || null;
      state.hasArchived = cached.hasArchived;
      state.loaded = true;
      state.error = '';
      refreshHost();
    } else {
      state.loaded = false;
    }
    loadProjects({ minDuration: false });
  }

  async function ensureActive() {
    if (state.loaded) return activeProject();
    try {
      const res = await api.getSettings();
      if (res && res.status === 200 && res.data && res.data.active_project_id != null) {
        state.activeId = Number(res.data.active_project_id);
      }
    } catch { /* banner falls back to the projects list fetch below */ }
    await loadProjects();
    return activeProject();
  }

  async function setActiveProject(id) {
    const res = await api.setActiveProject(id == null ? null : Number(id));
    if (!(res && res.status === 200)) {
      throw new Error(errorMessage(res, P().loadError || 'Could not load your projects.'));
    }
    state.activeId = id == null ? null : Number(id);
    state.active = state.projects.find((p) => Number(p.id) === state.activeId) || null;
    // A job panel from another project must not linger as "current".
    if (window.TS.training && window.TS.training.state.job
      && Number(window.TS.training.state.job.project_id) !== state.activeId) {
      window.TS.training.state.job = null;
    }
    return res.data;
  }

  async function startTuning(id) {
    try { await setActiveProject(Number(id)); } catch { /* form still opens for this project below */ }
    if (window.TS.training && window.TS.training.state) window.TS.training.state.showNewRunForm = true;
    if (window.TS.shell) window.TS.shell.navigate('runs');
  }

  // --- list / detail HTML ---------------------------------------------- //

  function segmentHtml() {
    return h.segmented([
      { value: '0', label: P().segmentActive || 'Active' },
      { value: '1', label: P().segmentArchived || 'Archived' },
    ], state.segment, (v) => `project-segment:${v}`, { label: 'Project list' });
  }

  const STEP_LABELS = ['Add data', 'Pick model', 'Train', 'Evaluate', 'Export'];

  function stepStates(flags, status) {
    const done = [flags.data, flags.model, flags.train, flags.evaluate, flags.export];
    let current = done.findIndex((d) => !d);
    const states = done.map((d, i) => {
      if (d) return 'done';
      if (i === current) return 'current';
      return 'upcoming';
    });
    let label = 'Done';
    if (current === 0) label = 'Add data';
    else if (current === 1) label = 'Pick a model';
    else if (current === 2) {
      label = status === 'running' || status === 'starting' ? 'Training'
        : ['paused', 'interrupted', 'stopped'].includes(status) ? 'Paused'
          : status === 'failed' ? 'Needs attention' : 'Train';
    } else if (current === 3) label = 'Evaluate';
    else if (current === 4) label = 'Export';
    const tone = label === 'Done' ? 'success'
      : label === 'Needs attention' ? 'warning'
        : label === 'Paused' ? 'neutral' : 'neutral';
    return { steps: STEP_LABELS.map((l, i) => ({ label: l, state: states[i] })), label, tone };
  }

  function projectFlags(project) {
    const statuses = project.statuses || {};
    return {
      data: Boolean(project.dataset_stem),
      model: Number(project.run_count || 0) > 0,
      train: Number(statuses.completed || 0) > 0,
      evaluate: project.best_validation_pass_rate != null,
      export: Number(project.export_count || 0) > 0,
    };
  }

  function projectRowHtml(project) {
    const isActive = Number(project.id) === Number(state.activeId) && !project.archived;
    const st = String(project.latest_status || '');
    const info = stepStates(projectFlags(project), st);
    const archived = Boolean(project.archived);
    const moreItems = [
      h.menuItem(P().rename || 'Rename', `project-rename:${project.id}`),
      h.menuItem(archived ? (P().unarchive || 'Unarchive') : (P().archive || 'Archive'), `project-archive:${project.id}`),
      '<div class="menu-divider" role="separator"></div>',
      h.menuItem(P().delete || 'Delete', `project-delete:${project.id}`, { danger: true }),
    ].join('');
    const meta = `${goalLabel(project.goal)} · ${project.dataset_stem ? esc(project.dataset_stem) : 'No dataset yet'}`;
    return `<div class="project-row${isActive ? ' is-active' : ''}" data-project-id="${esc(project.id)}">
      <div class="project-row-main">
        <div class="project-row-head">
          <button type="button" class="project-name-link" data-action="project-open:${project.id}" title="Open project details">${esc(project.name)}</button>
          ${archived ? h.statusPill(P().segmentArchived || 'Archived', 'neutral', { glyph: '■' }) : ''}
          ${isActive ? h.statusPill(P().activeBadge || 'Active', 'accent', { glyph: '▶' }) : h.statusPill(info.label, info.tone, { glyph: '●' })}
        </div>
        <div class="project-row-meta meta">${meta}</div>
        ${h.stepper(info.steps, { className: 'project-stepper', label: `${project.name} progress` })}
      </div>
      <div class="project-row-actions">
        ${h.button('Start tuning', `project-start-tuning:${project.id}`, 'secondary small', archived)}
        ${h.menu('More', moreItems, { ariaLabel: `More actions for ${project.name}` })}
      </div>
    </div>`;
  }

  function filteredProjects() {
    const q = String(state.search || '').trim().toLowerCase();
    const rows = state.projects.slice().sort((a, b) => {
      const aa = Number(a.id) === Number(state.activeId) ? 1 : 0;
      const bb = Number(b.id) === Number(state.activeId) ? 1 : 0;
      if (bb !== aa) return bb - aa; // active project on top
      return 0; // preserve server order (newest/updated first)
    }).filter((p) => state.detailId == null || Number(p.id) !== Number(state.detailId));
    if (!q) return rows;
    return rows.filter((p) => {
      const hay = [p.name, p.goal, goalLabel(p.goal), p.dataset_stem, p.latest_status]
        .filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function listSectionHtml() {
    const head = `<div class="card-head projects-list-head"><h2>${esc(P().listTitle || 'Your projects')}</h2>
      <span class="card-head-tools">${state.loading ? `${h.dotMatrix('wave', 'Loading projects')} ` : ''}${h.iconButton(P().refresh || 'Refresh', 'project-refresh', 'refresh', 'secondary small', state.loading)}</span></div>
      <div class="card-toolbar projects-toolbar">${segmentHtml()}<div class="field project-search-field"><input id="project-search" type="search" placeholder="Search projects" aria-label="Search projects" value="${h.esc(state.search || '')}" autocomplete="off" spellcheck="false" /></div></div>`;
    const notice = state.notice
      ? `<div class="ts-banner notice-banner" role="status"><span>${esc(state.notice)}</span>${h.button('Dismiss', 'project-notice-close', 'ghost small')}</div>`
      : '';
    // An opened project replaces the whole list until Close: no other
    // project rows render underneath its detail in this segment.
    const detailHere = state.detailId != null && (() => {
      if (state.detail) return Boolean(state.detail.archived) === (state.segment === '1');
      const listed = state.projects.find((p) => Number(p.id) === Number(state.detailId));
      return !listed || Boolean(listed.archived) === (state.segment === '1');
    })();
    let body = '';
    if (detailHere) {
      body = '';
    } else if (!state.loaded && !state.error) {
      body = `<p class="muted">${h.dotMatrix('wave', 'Loading projects')}Loading your projects?</p>`;
      if (!state.loading) loadProjects();
    } else if (state.error) {
      body = `<div class="error-card" role="alert"><p>${esc(state.error)}</p>${h.button(P().retry || 'Reload projects', 'project-retry', 'secondary small')}</div>`;
    } else if (state.projects.length) {
      const rows = filteredProjects();
      body = rows.length
        ? `<div class="project-list">${rows.map(projectRowHtml).join('')}</div>`
        : `<p class="meta project-empty-search">No projects match "${h.esc(state.search)}".</p>`;
    } else if (state.segment === '1') {
      body = h.emptyState(P().noArchivedTitle || 'Nothing archived', '');
    } else if (state.hasArchived) {
      body = h.emptyState(P().noProjectsTitle || 'No projects yet', '');
    } else {
      body = h.emptyState(
        P().noProjectsTitle || 'No projects yet',
        '',
        h.button(P().newProject || 'New project', 'project-new', 'primary'),
      );
    }
    return `${head}${notice}${body}`;
  }

  function detailHtml() {
    if (state.detailId == null) return '';
    // A detail opened from the other segment's list must not render
    // under this segment (e.g. an active project under Archived).
    if (state.detail) {
      if (Boolean(state.detail.archived) !== (state.segment === '1')) return '';
    } else {
      const listed = state.projects.find((p) => Number(p.id) === Number(state.detailId));
      if (listed && Boolean(listed.archived) !== (state.segment === '1')) return '';
    }
    if (state.detailLoading || !state.detail) {
      return `<div class="history-detail project-detail" id="project-detail"><p class="muted">${h.dotMatrix('scan', 'Loading project')}Loading project…</p></div>`;
    }
    const d = state.detail;
    const steps = d.steps || {};
    const info = stepStates({
      data: Boolean(steps.has_dataset),
      model: Boolean(steps.has_model),
      train: Boolean(steps.has_completed_run),
      evaluate: d.best_validation_pass_rate != null,
      export: Number(d.export_count || 0) > 0,
    }, String(d.latest_status || ''));
    const RUN_VIEW = {
      completed: ['Complete', 'success', '✓'],
      failed: ['Failed', 'danger', '✕'],
      running: ['Training', 'accent', '▶'],
      starting: ['Starting', 'accent', '▶'],
      stopping: ['Stopping', 'warning', '■'],
      paused: ['Paused', 'neutral', '‖'],
      interrupted: ['Interrupted', 'neutral', '‖'],
      stopped: ['Stopped', 'neutral', '■'],
    };
    const runs = (d.runs || []).map((r) => {
      const view = RUN_VIEW[r.status] || [r.status || '—', 'neutral', '●'];
      return `<div class="project-detail-row">
        <div><div class="item-title">${h.runName && h.runName(r.id) ? `${esc(h.runName(r.id))} · ` : ''}Run #${esc(r.id)} · ${esc(r.repo_id || '—')}</div>
        <div class="meta">${esc(r.dataset_stem || '—')} · ${esc(fmtDate(r.started_at))}</div></div>
        ${h.statusPill(view[0], view[1], { glyph: view[2] })}
        ${h.button('View details', `project-run-open:${r.id}`, 'secondary small')}</div>`;
    }).join('');
    const EXPORT_VIEW = { completed: ['Completed', 'success', '✓'], failed: ['Failed', 'danger', '✕'], cancelled: ['Canceled', 'neutral', '■'] };
    const exports = (d.exports || []).map((e) => {
      const view = EXPORT_VIEW[e.status] || [e.status || '—', 'accent', '▶'];
      return `<div class="project-detail-row">
        <div><div class="item-title">${esc(e.kind || 'Export')} #${esc(e.id)}</div>
        <div class="meta">${e.dest_path ? `<code class="file-path">${esc(e.dest_path)}</code>` : '—'}</div></div>
        ${h.statusPill(view[0], view[1], { glyph: view[2] })}
        <span class="meta num">${esc(fmtSize(e.size_bytes))}</span></div>`;
    }).join('');
    const archived = Boolean(d.archived);
    const moreItems = [
      h.menuItem(P().rename || 'Rename', `project-rename:${d.id}`),
      h.menuItem(archived ? (P().unarchive || 'Unarchive') : (P().archive || 'Archive'), `project-archive:${d.id}`),
      '<div class="menu-divider" role="separator"></div>',
      h.menuItem(P().delete || 'Delete', `project-delete:${d.id}`, { danger: true }),
    ].join('');
    return `<div class="history-detail project-detail" id="project-detail">
      <div class="project-detail-head">
        ${h.iconTextButton('Close', 'project-detail-close', 'close', 'ghost small')}
        <div class="project-detail-title"><h2>${esc(d.name)}</h2>
          <div class="meta">${esc(goalLabel(d.goal))} · ${esc(d.dataset_stem || 'No dataset yet')}</div></div>
        <div class="project-detail-actions">
          ${h.stepper(info.steps, { className: 'project-stepper', label: `${d.name} progress` })}
          ${h.button('Start tuning', `project-start-tuning:${d.id}`, 'secondary small', archived)}
          ${h.menu('More', moreItems, { ariaLabel: `More actions for ${d.name}` })}
        </div>
      </div>
      <div class="detail-section"><h3 class="section-label">${esc(P().detailRuns || 'Runs')}</h3>
        ${runs || `<p class="meta">${esc(P().noRunsForProject || '')}</p>`}</div>
      <div class="detail-section"><h3 class="section-label">${esc(P().detailExports || 'Exports')}</h3>
        ${exports || `<p class="meta">${esc(P().noExportsForProject || '')}</p>`}</div>
    </div>`;
  }

  async function openDetail(id) {
    state.detailId = Number(id);
    state.detail = null;
    state.detailLoading = true;
    refreshHost();
    try {
      const res = await api.projectItem(Number(id));
      if (res && res.status === 200 && res.data) {
        state.detail = res.data;
        try { await setActiveProject(Number(id)); } catch { /* detail still shows */ }
      } else {
        state.notice = errorMessage(res, P().loadError || 'Could not load your projects.');
      }
    } catch {
      state.notice = P().loadError || 'Could not load your projects.';
    } finally {
      state.detailLoading = false;
    }
    await loadProjects();
    const opened = h.$('#project-detail');
    if (opened) opened.scrollIntoView({ block: 'start' });
  }

  function closeDetail() {
    state.detailId = null;
    state.detail = null;
    refreshHost();
    const host = h.$('#projects-history');
    if (host) host.scrollIntoView({ block: 'start' });
  }

  // Silent refetch of the open detail (no loading placeholder): used on
  // Projects mount and after a run is deleted elsewhere, so a deleted
  // run never lingers as a stale copy under the project.
  async function refreshDetail() {
    if (state.detailId == null) return;
    try {
      const res = await api.projectItem(Number(state.detailId));
      if (res && res.status === 200 && res.data) state.detail = res.data;
    } catch { /* keep current detail copy */ }
    refreshHost();
  }

  // A run clicked in the project detail opens on the Runs page as the
  // current job (with its rich detail), so resume/continue lives there.
  async function openRun(id) {
    const runId = Number(id);
    let job = null;
    try {
      const res = await api.trainingJob(runId);
      if (res && res.status === 200 && res.data) job = res.data;
    } catch { /* toast below */ }
    if (!job) {
      h.toast('Could not load that run. Try again.');
      if (state.detailId != null) refreshDetail();
      return;
    }
    if (window.TS.history && typeof window.TS.history.loadDetail === 'function') {
      try { await window.TS.history.loadDetail(runId); } catch { /* job panel still shows the run */ }
    }
    if (job.project_id != null) {
      try { await setActiveProject(Number(job.project_id)); } catch { /* job panel still shows the run */ }
    }
    if (window.TS.training && window.TS.training.state) window.TS.training.state.job = job;
    if (window.TS.shell) window.TS.shell.navigate('runs');
  }

  // --- Guided banner ---------------------------------------------------- //

  function bannerHtml() {
    const s = S();
    const active = activeProject();
    if (active) {
      return `<div class="ts-banner project-banner" role="status">
        <span><strong>${esc(String(s.projectCurrent || 'Project: {name}').replace('{name}', active.name))}</strong>
        <span class="meta"> · ${esc(goalLabel(active.goal))}</span></span>
        <span>${h.button(s.projectRename || 'Rename', `project-rename:${active.id}`, 'ghost small')}
        ${h.button(s.projectChange || 'Change', 'project-change', 'ghost small')}</span></div>`;
    }
    return `<div class="ts-banner project-banner" role="status">
      <span>${esc(s.projectNone || 'No project selected')}</span>
      <span>${h.button(s.projectNew || 'New project', 'project-new', 'ghost small')}
      ${h.button(s.projectChange || 'Change', 'project-change', 'ghost small')}</span></div>`;
  }

  // --- dialogs ---------------------------------------------------------- //

  function openDialog(kind, html, focusSelector) {
    state.dialogKind = kind;
    state.returnFocusTo = document.activeElement && document.activeElement.focus ? document.activeElement : null;
    h.openModal(html);
    const target = focusSelector ? h.$(focusSelector) : null;
    if (target) target.focus();
  }

  function closeDialog() {
    state.dialogKind = null;
    state.pendingImport = null;
    h.closeModal();
    const back = state.returnFocusTo;
    state.returnFocusTo = null;
    if (back && typeof back.focus === 'function') back.focus();
  }

  function goalOptionsHtml() {
    const labels = S().goals || [];
    return `<span class="segmented-control" role="group" aria-label="${esc(P().goalLabel || '')}">`
      + GOAL_IDS.map((id, i) => `<button type="button" data-action="project-goal-pick:${i}" aria-pressed="${state.formGoalIndex === i}">${esc(labels[i] || id)}</button>`).join('')
      + '</span>';
  }

  function nameDialogHtml({ title, submitLabel, submitAction, nameValue }) {
    return `<div class="label">${esc(P().listLabel || 'Projects on this computer')}</div>
      <h2 id="project-dialog-title">${esc(title)}</h2>
      <div class="field"><label for="project-name">${esc(P().nameLabel || 'Project name')}</label>
        <input id="project-name" type="text" value="${esc(nameValue || '')}" maxlength="60" autocomplete="off" spellcheck="false" placeholder="${esc(P().namePlaceholder || '')}" aria-describedby="project-name-helper project-form-error">
        <div class="meta" id="project-name-helper">${esc(P().nameHelper || '')}</div></div>
      ${state.dialogKind === 'create' ? `<div class="field"><label>${esc(P().goalLabel || '')}</label><div>${goalOptionsHtml()}</div></div>` : ''}
      <div class="field-error-f" id="project-form-error" role="alert"></div>
      <div class="modal-actions">
        ${h.button(P().cancel || 'Cancel', 'project-dialog-cancel', 'ghost')}
        ${h.button(submitLabel, submitAction, 'primary')}</div>`;
  }

  function openNewProject() {
    state.formGoalIndex = 0;
    openDialog('create', nameDialogHtml({
      title: P().createProject || 'Create project',
      submitLabel: P().createProject || 'Create project',
      submitAction: 'project-create-confirm',
      nameValue: '',
    }), '#project-name');
  }

  function openRename(id) {
    const project = state.projects.find((p) => Number(p.id) === Number(id)) || activeProject();
    state.formId = Number(id);
    openDialog('rename', nameDialogHtml({
      title: P().renameProject || 'Rename project',
      submitLabel: P().saveName || 'Save name',
      submitAction: 'project-rename-confirm',
      nameValue: project && Number(project.id) === Number(id) ? project.name : '',
    }), '#project-name');
  }

  function formError(message) {
    const el = h.$('#project-form-error');
    if (el) el.textContent = message || '';
    const input = h.$('#project-name');
    if (input && message) input.focus();
  }

  async function submitCreate() {
    if (state.busy) return;
    const name = ((h.$('#project-name') || {}).value || '').trim();
    if (!name) { formError(P().nameLabel || 'Project name'); return; }
    state.busy = true;
    try {
      const goal = GOAL_IDS[state.formGoalIndex] || 'answer';
      const res = await api.createProject(name, goal, null);
      if (!(res && res.status === 200 && res.data)) {
        formError(errorMessage(res, 'Could not create the project. Try again.'));
        return;
      }
      const created = res.data;
      closeDialog();
      // A created project must be on screen: an open detail replaces the
      // whole list (listSectionHtml), so it would hide the new project and
      // leave the user on another project's detail with only a toast.
      state.detailId = null;
      state.detail = null;
      await setActiveProject(created.id).catch(() => {});
      state.notice = '';
      h.toast(S().projectCreated || 'Project created.');
      await loadProjects();
      if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    } catch (err) {
      formError(err && err.message ? err.message : 'Could not create the project. Try again.');
    } finally {
      state.busy = false;
    }
  }

  async function submitRename() {
    if (state.busy) return;
    const name = ((h.$('#project-name') || {}).value || '').trim();
    if (!name) { formError(P().nameLabel || 'Project name'); return; }
    state.busy = true;
    try {
      const res = await api.renameProject(state.formId, name);
      if (!(res && res.status === 200 && res.data)) {
        formError(errorMessage(res, 'Could not rename the project. Try again.'));
        return;
      }
      if (state.active && Number(state.active.id) === Number(state.formId)) state.active = res.data;
      if (state.detail && Number(state.detail.id) === Number(state.formId)) state.detail = { ...state.detail, name };
      closeDialog();
      h.toast(S().projectRenamed || 'Project renamed.');
      await loadProjects();
      if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    } catch (err) {
      formError(err && err.message ? err.message : 'Could not rename the project. Try again.');
    } finally {
      state.busy = false;
    }
  }

  async function toggleArchive(id) {
    const project = state.projects.find((p) => Number(p.id) === Number(id))
      || (state.detail && Number(state.detail.id) === Number(id) ? state.detail : null)
      || activeProject();
    const next = !(project && project.archived);
    const res = await api.archiveProject(Number(id), next);
    if (res && res.status === 200) {
      h.toast(next ? (S().projectArchived || 'Project archived.') : (S().projectUnarchived || 'Project ready again.'));
      if (state.detail && Number(state.detail.id) === Number(id)) {
        state.detail = null;
        state.detailId = null;
      }
      await loadProjects();
      if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    } else {
      h.toast(errorMessage(res, 'Could not update the project. Try again.'));
    }
  }

  function deleteDialogHtml(detail) {
    const d = detail.delete_preview || {};
    const mode = state.deleteMode;
    const blocked = d.active_run || d.active_export;
    const confirmLabel = mode === 'files'
      ? (P().deleteFilesConfirm || 'Delete project and its files')
      : (P().deleteListOnlyConfirm || 'Remove from list');
    return `<div class="label">${esc(P().listLabel || 'Projects on this computer')}</div>
      <h2 id="project-dialog-title">${esc(P().deleteTitle || 'Delete this project?')}</h2>
      <p><strong>${esc(detail.name)}</strong></p>
      <p class="muted">${esc(P().deleteIntro || '')}</p>
      <div class="metric"><div class="row"><span>${esc(P().detailRuns || 'Runs')}</span><span>${esc(d.run_count)} · ${esc(P().checkpointsLabel || 'Checkpoints')} ${esc(fmtSize(d.checkpoint_bytes))} · ${esc(P().adaptersLabel || 'Adapters')} ${esc(fmtSize(d.adapter_bytes))}</span></div></div>
      <div class="metric"><div class="row"><span>${esc(P().exportsLabel || 'Exports')}</span><span>${esc(d.export_count)} · ${esc(fmtSize(d.export_bytes))}</span></div></div>
      <div class="metric"><div class="row"><span><strong>${esc(P().totalLabel || 'Total size')}</strong></span><span><strong>${esc(fmtSize(d.total_bytes))}</strong></span></div></div>
      ${d.shared_output_dirs ? `<p class="meta">${esc(P().deleteShared || '')}</p>` : ''}
      <div class="field"><label>${esc(P().deleteListOnly || '')} / ${esc(P().deleteFiles || '')}</label>
        <div><span class="segmented-control" role="group">
          <button type="button" data-action="project-delete-mode:list_only" aria-pressed="${mode === 'list_only'}">${esc(P().deleteListOnly || '')}</button>
          <button type="button" data-action="project-delete-mode:files" aria-pressed="${mode === 'files'}" ${d.unsafe_paths ? 'disabled' : ''}>${esc(P().deleteFiles || '')}</button>
        </span></div>
        <div class="meta" id="project-delete-mode-body">${esc(mode === 'files' ? (P().deleteFilesBody || '') : (P().deleteListOnlyBody || ''))}</div></div>
      ${d.unsafe_paths ? `<p class="meta">${esc(P().deleteUnsafe || '')}</p>` : ''}
      ${blocked ? `<div class="error-card" role="alert"><p id="project-delete-blocked">${esc(d.active_run ? (P().deleteActiveRun || '') : (P().deleteActiveExport || ''))}</p></div>` : ''}
      <p class="meta">${esc(P().deleteKeepsData || '')}</p>
      <div class="field-error-f" id="project-form-error" role="alert"></div>
      <div class="modal-actions">
        ${h.button(P().cancel || 'Cancel', 'project-dialog-cancel', 'ghost')}
        <button class="button ${mode === 'files' ? 'danger btn-danger' : 'primary btn-primary'}" type="button" id="project-delete-confirm" data-action="project-delete-confirm" ${blocked ? 'disabled' : ''}>${esc(confirmLabel)}</button></div>`;
  }

  async function openDelete(id) {
    state.deleteMode = 'list_only';
    state.formId = Number(id);
    let detail = state.detail && Number(state.detail.id) === Number(id) ? state.detail : null;
    if (!detail) {
      const res = await api.projectItem(Number(id));
      if (!(res && res.status === 200 && res.data)) {
        h.toast(errorMessage(res, P().loadError || 'Could not load your projects.'));
        return;
      }
      detail = res.data;
    }
    state.deleteDetail = detail;
    openDialog('delete', deleteDialogHtml(detail), '#project-delete-mode-body');
    const segBtn = h.$('[data-action="project-delete-mode:list_only"]');
    if (segBtn) segBtn.focus();
  }

  function setDeleteMode(mode) {
    state.deleteMode = mode;
    const detail = state.deleteDetail;
    if (!detail) return;
    h.$$('[data-action^="project-delete-mode:"]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.action === `project-delete-mode:${mode}`));
    });
    const body = h.$('#project-delete-mode-body');
    if (body) {
      body.textContent = mode === 'files' ? (P().deleteFilesBody || '') : (P().deleteListOnlyBody || '');
    }
    const confirm = h.$('#project-delete-confirm');
    if (confirm) {
      confirm.textContent = mode === 'files'
        ? (P().deleteFilesConfirm || 'Delete project and its files')
        : (P().deleteListOnlyConfirm || 'Remove from list');
      confirm.className = `button ${mode === 'files' ? 'danger btn-danger' : 'primary btn-primary'}`;
    }
  }

  async function submitDelete() {
    if (state.busy) return;
    const detail = state.deleteDetail;
    if (!detail) return;
    state.busy = true;
    try {
      const res = await api.deleteProject(detail.id, state.deleteMode);
      if (!(res && res.status === 200 && res.data)) {
        formError(errorMessage(res, 'Could not delete the project. Try again.'));
        return;
      }
      const data = res.data;
      closeDialog();
      if (state.detailId === detail.id) {
        state.detailId = null;
        state.detail = null;
      }
      if (data.partial) {
        const labels = (data.remaining_items || []).map((item) => `${item.kind === 'export' ? (P().exportWord || 'Export') : (P().runWord || 'Run')} #${item.id}`);
        state.notice = `${P().partialDeleted || 'Some files were already deleted. These items remain:'} ${labels.join(', ')}`;
      } else {
        state.notice = '';
        h.toast(state.deleteMode === 'files'
          ? (P().projectDeleted || 'Project and its files deleted.')
          : (P().projectRemoved || 'Project removed from list.'));
      }
      await loadProjects();
      if (window.TS.history) window.TS.history.state.detail = null;
      if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    } finally {
      state.busy = false;
    }
  }

  // --- import conflict (A1) --------------------------------------------- //

  function openImportConflict(binding, stem) {
    state.pendingImport = { binding, stem };
    const conflict = (binding && binding.conflict) || {};
    const body = String(S().importConflictBody || '')
      .replace('{existing}', String(conflict.existing_dataset_stem || ''))
      .replace('{imported}', String(conflict.imported_stem || stem || ''));
    openDialog('import-conflict', `<div class="label">${esc(S().projectCurrent || 'Project')}</div>
      <h2 id="project-dialog-title">${esc(body)}</h2>
      <div class="modal-actions">
        ${h.button(P().cancel || 'Cancel', 'project-import-cancel', 'ghost')}
        ${h.button(S().importConflictReplace || 'Replace data', 'project-import-replace', 'ghost')}
        ${h.button(S().importConflictNew || 'Start new project', 'project-import-new', 'primary')}</div>`,
      '[data-action="project-import-new"]');
  }

  function stemBase(stem) {
    const cleaned = String(stem || 'Project')
      // eslint-disable-next-line no-control-regex
      .replace(/[/\\<>:"|?*\x00-\x1f\x7f]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
      .replace(/[ .-]+$/, '');
    return cleaned || 'Project';
  }

  async function createProjectFromStem(stem, goal) {
    const base = stemBase(stem);
    let name = base;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const res = await api.createProject(name, goal || 'answer', stem);
      if (res && res.status === 200 && res.data) return res.data;
      const code = res && res.data && res.data.error && res.data.error.code;
      if (code !== 'name_taken') throw new Error(errorMessage(res, 'Could not create the project. Try again.'));
      const suffix = ` (${attempt + 2})`;
      name = `${base.slice(0, 60 - suffix.length).replace(/[ .-]+$/, '')}${suffix}`;
    }
    throw new Error('Could not create the project. Try again.');
  }

  async function resolveImportConflict(action) {
    const pending = state.pendingImport;
    if (!pending) { closeDialog(); return; }
    const { binding, stem } = pending;
    try {
      if (action === 'new') {
        const created = await createProjectFromStem(stem, binding.project && binding.project.goal);
        closeDialog();
        await setActiveProject(created.id).catch(() => {});
        h.toast(S().projectImportedNew || 'New project ready with your new data.');
      } else if (action === 'replace') {
        const res = await api.setProjectDataset(binding.conflict.project_id, stem);
        if (!(res && res.status === 200)) {
          h.toast(errorMessage(res, 'Could not replace the project data. Try again.'));
          return;
        }
        closeDialog();
        h.toast(S().projectImportedReplace || 'Project data replaced. Past results are kept.');
      } else {
        closeDialog();
        return;
      }
    } catch (err) {
      h.toast(err && err.message ? err.message : 'Could not update the project. Try again.');
      return;
    }
    state.pendingImport = null;
    await loadProjects();
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
  }

  function noteBinding(binding) {
    if (!binding || !binding.project) return;
    state.active = binding.project;
    state.activeId = Number(binding.project.id);
    const i = state.projects.findIndex((p) => Number(p.id) === Number(binding.project.id));
    if (i >= 0) state.projects[i] = binding.project;
    else if (binding.action !== 'conflict') state.projects = [binding.project, ...state.projects];
    state.loaded = true;
  }

  // --- wiring ------------------------------------------------------------ //

  document.addEventListener('submit', (e) => {
    if (e.target && e.target.id === 'modal-content') {
      e.preventDefault();
      if (state.dialogKind === 'create') submitCreate();
      else if (state.dialogKind === 'rename') submitRename();
    }
  });
  document.addEventListener('keydown', (e) => {
    // Enter in the name field submits explicitly (implicit form submission
    // is unreliable inside a method="dialog" form).
    if (e.key === 'Enter' && e.target && e.target.id === 'project-name') {
      e.preventDefault();
      if (state.dialogKind === 'create') submitCreate();
      else if (state.dialogKind === 'rename') submitRename();
      return;
    }
    // Native <dialog> handles Esc/focus trap; restore focus after Esc closes.
    if (e.key === 'Escape' && state.returnFocusTo) {
      const back = state.returnFocusTo;
      state.returnFocusTo = null;
      setTimeout(() => { if (back && typeof back.focus === 'function') back.focus(); }, 0);
    }
  });

  function setSearch(value) {
    state.search = String(value || '');
    const host = document.getElementById('projects-history');
    if (host && window.TS.history && typeof window.TS.history.renderProjectsHistoryHtml === 'function') {
      window.TS.history.renderProjectsHistoryHtml(host);
      const input = document.getElementById('project-search');
      if (input) {
        input.focus({ preventScroll: true });
        const endPos = input.value.length;
        input.setSelectionRange(endPos, endPos);
      }
      return;
    }
  }

  window.TS.projects = {
    state,
    P,
    goalLabel,
    fmtSize,
    activeId,
    activeProject,
    ensureActive,
    loadProjects,
    showSegment,
    setActiveProject,
    startTuning,
    openDetail,
    closeDetail,
    openRun,
    refreshDetail,
    listSectionHtml,
    detailHtml,
    bannerHtml,
    openNewProject,
    openRename,
    openDelete,
    setDeleteMode,
    submitCreate,
    submitRename,
    submitDelete,
    toggleArchive,
    closeDialog,
    openImportConflict,
    resolveImportConflict,
    noteBinding,
    createProjectFromStem,
    setSearch,
  };
})();
