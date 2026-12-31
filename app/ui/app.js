'use strict';
/* app.js — shell only: routing, navigation, global actions, init.
 * Feature code lives in api.js (bridge), helpers.js, runtime.js, machine.js,
 * data.js, models.js, training.js, settings.js, guided.js, screens.js.
 * Views use the original 56aaa9e markup/classes; data is real.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const routes = ['projects', 'guided', 'data', 'models', 'runs', 'evaluation', 'library', 'settings'];
  let currentRoute = (() => {
    try { return localStorage.getItem('tuningsea-start-route') === 'guided' ? 'guided' : 'projects'; } catch { return 'projects'; }
  })();
  let tooNewMessage = null;
  let routeTransitionSeq = 0;
  let themeRevealSeq = 0;

  function prefersReducedMotion() {
    return document.documentElement.classList.contains('reduce-motion')
      || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function syncNavPill() {
    const pill = h.$('.nav-pill');
    if (!pill) return;
    const active = h.$('.nav-item.active');
    if (!active) { pill.classList.remove('is-ready'); return; }
    pill.style.setProperty('--nav-pill-y', `${active.offsetTop}px`);
    pill.style.setProperty('--nav-pill-h', `${active.offsetHeight}px`);
    if (!pill.classList.contains('is-ready')) {
      requestAnimationFrame(() => pill.classList.add('is-ready'));
    }
  }

  function markNav() {
    h.$$('.nav-item').forEach((n) => {
      const active = n.dataset.route === currentRoute;
      n.classList.toggle('active', active);
      if (active) n.setAttribute('aria-current', 'page'); else n.removeAttribute('aria-current');
    });
    syncNavPill();
  }

  // Section 75: the desktop rail rests as a 64px icon column and opens to
  // full labels while the pointer or keyboard focus is inside it (the
  // reference component's open/setOpen state). Opening/closing re-measures
  // the nav pill because open-state rows change height.
  function setSidebarOpen(open) {
    const root = document.documentElement;
    if (root.classList.contains('sidebar-expanded') === open) return;
    root.classList.toggle('sidebar-expanded', open);
    syncNavPill();
  }
  function reconcileSidebar() {
    const side = h.$('.sidebar');
    if (!side) return;
    if (!side.matches(':hover') && !side.contains(document.activeElement)) setSidebarOpen(false);
  }
  function wireSidebarRail() {
    const side = h.$('.sidebar');
    if (!side) return;
    side.addEventListener('mouseenter', () => setSidebarOpen(true));
    side.addEventListener('mouseleave', () => {
      // Keep it open while keyboard focus is still on a nav item.
      if (document.documentElement.classList.contains('route-transition')) return;
      if (!side.contains(document.activeElement)) setSidebarOpen(false);
    });
    side.addEventListener('focusin', () => setSidebarOpen(true));
    side.addEventListener('focusout', (e) => {
      // Don't collapse when focus moves programmatically (e.g. finishRender
      // focuses #view after navigation) while the pointer is still over the rail.
      // :hover can be unreliable during a View Transition, so also hold while
      // a route transition is active.
      if (side.contains(e.relatedTarget)) return;
      if (side.matches(':hover')) return;
      if (document.documentElement.classList.contains('route-transition')) return;
      setSidebarOpen(false);
    });
  }

  function renderRecovery(message) {
    const view = h.$('#view');
    if (!view) return;
    view.innerHTML = `<div class="card error-card" role="alert">
      <p>${h.esc(message || 'Something went wrong showing this screen.')}</p>
      <p class="muted">You can try again. Your files and projects were not changed.</p>
      <div class="row stack-3"><span></span><span>
        <button data-action="screen-reload" class="button primary btn-primary">Reload this screen</button>
      </span></div>
    </div>`;
  }

  function render(route = currentRoute) {
    // Legacy alias: the old default 'status' route is now Guided step 0.
    if (route === 'status') {
      window.TS.guided.state.step = 'computer';
      route = 'guided';
    }
    currentRoute = routes.includes(route) ? route : 'projects';
    h.bumpGeneration();
    markNav();
    try {
      if (tooNewMessage) {
        // A4: the data belongs to a newer TuningSea — say so plainly, offer no
        // restart loop (updating the app is the fix), change nothing.
        const view = h.$('#view');
        const S = h.simple();
        if (view) {
          view.innerHTML = h.messageScreen(
            S.tooNewTitle || 'This data is from a newer TuningSea',
            `<p>${h.esc(tooNewMessage)}</p>`,
          );
          h.finishRender(view);
        }
        return;
      }
      switch (currentRoute) {
        case 'guided': window.TS.guided.renderGuided(); return;
        case 'data': window.TS.data.renderScreen(); return;
        case 'models': window.TS.models.renderScreen(); return;
        case 'runs': window.TS.training.renderScreen(); return;
        case 'evaluation': window.TS.evaluation.renderScreen(); return;
        case 'library': window.TS.library.renderScreen(); return;
        case 'settings': window.TS.settings.renderSettings(); return;
        default: window.TS.screens.renderProjects();
      }
    } catch (err) {
      console.error('[TuningSea] render failed', err);
      renderRecovery('Something went wrong showing this screen.');
    }
  }

  function navigate(route) {
    const root = document.documentElement;
    if (document.startViewTransition && !prefersReducedMotion()) {
      const seq = ++routeTransitionSeq;
      const finish = () => { if (seq === routeTransitionSeq) { root.classList.remove('route-transition'); reconcileSidebar(); } };
      root.classList.add('route-transition');
      try {
        const transition = document.startViewTransition(() => render(route));
        if (transition && transition.finished && typeof transition.finished.then === 'function') {
          transition.finished.then(finish, finish);
        } else {
          finish();
        }
      } catch {
        finish();
        render(route);
      }
    } else {
      render(route);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // Circular reveal from the theme switch (View Transitions API, progressive).
  function toggleThemeWithReveal(origin) {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    const apply = () => window.TS.settings.setTheme(next);
    if (!document.startViewTransition || prefersReducedMotion() || !origin) { apply(); return; }
    const rect = origin.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const radius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );
    const root = document.documentElement;
    root.style.setProperty('--reveal-x', `${x}px`);
    root.style.setProperty('--reveal-y', `${y}px`);
    root.style.setProperty('--reveal-r', `${Math.ceil(radius)}px`);
    const seq = ++themeRevealSeq;
    const finish = () => { if (seq === themeRevealSeq) root.classList.remove('theme-reveal'); };
    root.classList.add('theme-reveal');
    try {
      const transition = document.startViewTransition(apply);
      if (transition && transition.finished && typeof transition.finished.then === 'function') {
        transition.finished.then(finish, finish);
      } else {
        finish();
      }
    } catch {
      finish();
      apply();
    }
  }

  async function initMode() {
    try {
      const res = await api.getSettings();
      if (api.ok(res) && res.data && res.data.mode) {
        window.TS.guided.state.mode = res.data.mode === 'advanced' ? 'advanced' : 'simple';
        if (window.TS.settings && typeof window.TS.settings.cacheFrom === 'function') {
          window.TS.settings.state.cache = window.TS.settings.cacheFrom(res.data);
        }
        return res.data;
      }
    } catch { /* bridge unavailable: default stays guided-simple */ }
    window.TS.guided.state.mode = 'simple';
    return null;
  }

  // --- boot gate: the static boot screen (index.html) stays up until the
  // local service answers its first health check. No screen fetches before
  // that, so startup never fires requests at a still-starting backend and
  // never logs "backend not ready".
  function bootStrings() {
    return (window.STRINGS && window.STRINGS.boot) || {};
  }

  function fillBootCopy() {
    const B = bootStrings();
    const set = (sel, text) => { const el = h.$(sel); if (el) el.textContent = text || ''; };
    set('#boot-title', B.title);
    set('#boot-body', B.body);
    set('#boot-error-body', B.errorBody);
    set('#boot-retry', B.retry);
  }

  function dismissBoot() {
    const el = h.$('#boot-screen');
    if (el) el.remove();
  }

  function showBootError() {
    const err = h.$('#boot-error');
    if (err) err.hidden = false;
  }

  function withTimeout(promise, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => finish(null), ms);
      Promise.resolve(promise).then(finish, () => finish(null));
    });
  }

  function warmPrefetch() {
    const safe = (fn) => {
      try {
        const p = fn();
        return p && typeof p.then === 'function' ? p.catch(() => null) : Promise.resolve(null);
      } catch { return Promise.resolve(null); }
    };
    const tasks = [];
    if (window.TS.projects && window.TS.projects.loadProjects) tasks.push(safe(() => window.TS.projects.loadProjects()));
    if (window.TS.training && window.TS.training.ensureJob) tasks.push(safe(() => window.TS.training.ensureJob()));
    if (api.trainingJobs) {
      tasks.push(safe(() => api.trainingJobs().then((res) => {
        if (api.ok(res)) window.TS.training.state.jobs = (res.data && res.data.jobs) || [];
      })));
    }
    if (window.TS.data && window.TS.data.ensureDatasets) tasks.push(safe(() => window.TS.data.ensureDatasets({ silent: true })));
    if (window.TS.models && window.TS.models.ensureCatalog) tasks.push(safe(() => window.TS.models.ensureCatalog()));
    if (window.TS.models && window.TS.models.ensureDownloadStatus) tasks.push(safe(() => window.TS.models.ensureDownloadStatus()));
    if (window.TS.library && window.TS.library.ensureItems) tasks.push(safe(() => window.TS.library.ensureItems(true)));
    if (window.TS.history) {
      if (window.TS.history.loadProjects) tasks.push(safe(() => window.TS.history.loadProjects()));
      if (window.TS.history.loadRuns) tasks.push(safe(() => window.TS.history.loadRuns()));
    }
    if (window.TS.machine && window.TS.machine.ensureHardware) tasks.push(safe(() => window.TS.machine.ensureHardware()));
    return tasks;
  }

  async function finishBoot() {
    const B = bootStrings();
    const body = h.$('#boot-body');
    if (body && B.preparing) body.textContent = B.preparing;
    const settingsData = await initMode();
    // Warm every screen's first data in parallel while the boot screen stays
    // up, so pages open instantly once the shell appears. Hardware detection
    // can be slow on Windows: cap the wait, never block startup forever.
    const tasks = warmPrefetch();
    await Promise.allSettled(tasks.map((p) => withTimeout(p, 12000)));
    render();
    // Keep the boot screen until the first screen has actually painted.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    dismissBoot();
    // First launch on this install: ask once where files should live
    // (default C: folder, or another drive) before anything downloads.
    if (settingsData) markFirstRunChecked(settingsData);
    else void checkFirstRunWizard();
  }

  async function bootGate() {
    const err = h.$('#boot-error');
    if (err) err.hidden = true;
    if (!api.available()) { dismissBoot(); finishBoot(); return; }
    let health = null;
    try { health = await window.TS.machine.ensureHealth(); } catch { health = null; }
    if (!health) {
      // A too-new data folder renders its own full-screen message; do not
      // cover it with the generic startup error.
      const phaseNow = window.TS.machine.state.lifecycle.phase;
      if ((phaseNow === 'starting' || phaseNow === 'restarting') && !tooNewMessage) {
        // Backend not ready yet; keep boot screen and let poll/watchdog own it.
        return;
      }
      if (!tooNewMessage) showBootError();
      window.TS.machine.setPhase('failed', 'boot');
      return;
    }
    // Health answered, but don't leave boot until a real API route is ready.
    let settingsOk = false;
    try {
      const s = await api.getSettings();
      settingsOk = api.ok(s) && !!s.data;
    } catch { settingsOk = false; }
    if (!settingsOk) {
      const phaseNow = window.TS.machine.state.lifecycle.phase;
      if (phaseNow === 'starting' || phaseNow === 'restarting') return; // poll/watchdog owns it
      showBootError();
      window.TS.machine.setPhase('failed', 'boot');
      return;
    }
    window.TS.machine.setPhase('ready', 'boot');
    void finishBoot();
  }

  async function bootRetry() {
    const btn = h.$('#boot-retry');
    if (btn) btn.disabled = true;
    window.TS.machine.setPhase('restarting', 'boot-retry');
    try {
      await api.restartBackend();
      window.TS.machine.invalidateAll();
      if (window.TS.settings) window.TS.settings.invalidate();
    } catch { /* stay in the error state */ }
    if (btn) btn.disabled = false;
    await bootGate();
  }

  // First-run location wizard: only mark checked after settings actually
  // loaded, so a slow/restarting backend at launch gets a later re-check
  // (backend-exit and manual backend-retry both call checkFirstRunWizard).
  let firstRunChecked = false;
  function markFirstRunChecked(settingsData) {
    firstRunChecked = true;
    if (settingsData && !settingsData.storage_location_chosen && window.TS.settings) {
      setTimeout(() => window.TS.settings.maybeShowFirstRun(settingsData), 400);
    }
  }
  async function checkFirstRunWizard() {
    if (firstRunChecked) return null;
    const data = await initMode();
    if (!data) return null;
    markFirstRunChecked(data);
    return data;
  }

  window.TS.shell = {
    render,
    navigate,
    currentRoute: () => currentRoute,
    initMode,
    checkFirstRunWizard,
  };

  let pendingRunRenameId = null;
  function openRunRenameDialog(runId) {
    pendingRunRenameId = runId == null ? null : String(runId);
    const cur = h.runName ? h.runName(runId) : '';
    h.openModal(`<div class="label">Runs</div><h2>Name this run</h2>
      <p class="muted">Give this run a name you will recognise on the Evaluation screen. Leave it empty to use the default label.</p>
      <div class="field"><label for="run-name-input">Run name</label>
      <input id="run-name-input" type="text" maxlength="60" autocomplete="off" spellcheck="false" placeholder="e.g. Support replies v2" value="${h.esc(cur)}"></div>
      <div class="modal-actions">${h.button('Clear name', 'run-rename-clear', 'ghost')}${h.button('Cancel', 'run-rename-cancel', 'ghost')}${h.button('Save name', 'run-rename-confirm', 'primary')}</div>`);
    const input = h.$('#run-name-input');
    if (input) { input.focus(); input.select(); }
  }

  function closeMenus(except) {
    h.$$('[data-menu]').forEach((wrap) => {
      if (except && wrap === except) return;
      const panel = wrap.querySelector('.menu');
      const trigger = wrap.querySelector('.menu-trigger');
      if (panel) {
        panel.classList.remove('menu-visible');
        const hide = () => { if (!panel.classList.contains('menu-visible')) panel.hidden = true; panel.removeEventListener('transitionend', hide); };
        panel.addEventListener('transitionend', hide, { once: true });
        setTimeout(hide, 180);
      }
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
      wrap.classList.remove('menu-open', 'menu-up');
    });
  }

  function toggleMenu(trigger) {
    const wrap = trigger && trigger.closest ? trigger.closest('[data-menu]') : null;
    if (!wrap) return;
    const panel = wrap.querySelector('.menu');
    const opening = panel ? panel.hidden : false;
    closeMenus(wrap);
    if (!panel) return;
    if (opening) {
      panel.hidden = false;
      wrap.classList.add('menu-open');
      trigger.setAttribute('aria-expanded', 'true');
      wrap.classList.remove('menu-up');
      panel.classList.remove('menu-visible');
      const rect = panel.getBoundingClientRect();
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      if (rect.bottom > vh - 8 && rect.top > rect.height + 8) wrap.classList.add('menu-up');
      requestAnimationFrame(() => { panel.classList.add('menu-visible'); });
    } else {
      panel.classList.remove('menu-visible');
      trigger.setAttribute('aria-expanded', 'false');
      wrap.classList.remove('menu-open', 'menu-up');
      const hide = () => { if (!panel.classList.contains('menu-visible')) panel.hidden = true; panel.removeEventListener('transitionend', hide); };
      panel.addEventListener('transitionend', hide, { once: true });
      setTimeout(hide, 180);
    }
  }

  document.addEventListener('click', (e) => {
    const actionEl = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
    const action = actionEl ? actionEl.dataset.action : '';
    if (!(e.target && e.target.closest && e.target.closest('[data-menu]'))) closeMenus();
    if (action === 'menu-toggle') { toggleMenu(actionEl); return; }
    if (actionEl && actionEl.closest && actionEl.closest('.menu')) closeMenus();

    if (action === 'guided-start') {
      window.TS.guided.state.step = window.TS.guided.entryStep();
      navigate('guided');
      return;
    }
    if (action === 'simple-start') { window.TS.guided.goTo('data'); return; }
    if (action === 'simple-data-continue') { window.TS.guided.goTo('goal'); return; }
    if (action === 'simple-back-data') { window.TS.guided.goTo('data'); return; }
    if (action === 'simple-goto-try') { window.TS.guided.goTo('try'); return; }
    if (action === 'simple-goal') {
      window.TS.models.state.selectedGoal = Number(actionEl.dataset.goal || 0);
      render(currentRoute);
      return;
    }
    if (action === 'goal-continue') { window.TS.guided.handleGoalContinue(); return; }
    if (action === 'goal-download') {
      const rec = window.TS.models.state.recommendation;
      if (rec && rec.model) window.TS.models.startDownload(rec.model.id);
      return;
    }
    if (action === 'goal-cancel-consent') {
      window.TS.models.state.consent = false;
      render(currentRoute);
      return;
    }
    if (action === 'model-cancel') { window.TS.models.cancelDownload(); return; }
    if (action.startsWith('model-download:')) {
      window.TS.models.startDownload(action.slice('model-download:'.length));
      return;
    }
    if (action === 'token-save') { window.TS.settings.saveToken(); return; }
    if (action === 'eval-ask-guided' || action === 'eval-ask-advanced') {
      const prompt = (h.$('#eval-prompt') || {}).value || '';
      const runId = window.TS.evaluation.state.selectedRunId || (window.TS.training.state.job && window.TS.training.state.job.id);
      window.TS.evaluation.ask(runId, prompt);
      return;
    }
    if (action.startsWith('eval-history:')) {
      window.TS.evaluation.replay(Number(action.slice('eval-history:'.length)));
      return;
    }
    if (action === 'simple-goto-save') { window.TS.guided.goTo('save'); return; }
    if (action === 'history-retry') { window.TS.history.refresh(); return; }
    if (action === 'history-close-detail') { window.TS.history.closeDetail(); return; }
    if (action === 'history-copy-error') { window.TS.history.copyErrorDetail(); return; }
    if (action.startsWith('history-resume:')) { window.TS.history.resumeRun(action.slice('history-resume:'.length)); return; }
    if (action.startsWith('history-start-again:')) { window.TS.history.startAgain(action.slice('history-start-again:'.length)); return; }
    if (action.startsWith('history-open-library:')) {
      window.TS.history.openInLibrary(action.slice('history-open-library:'.length));
      return;
    }
    if (action.startsWith('history-open-evaluation:')) {
      window.TS.history.openInEvaluation(action.slice('history-open-evaluation:'.length));
      return;
    }
    if (action === 'diagnostics-save') { window.TS.history.saveDiagnostics(); return; }
    if (action === 'guided-goto-projects') { navigate('projects'); return; }
    if (action === 'project-new') { if (window.TS.projects) window.TS.projects.openNewProject(); return; }
    if (action === 'project-change') { navigate('projects'); return; }
    if (action === 'project-create-confirm') { if (window.TS.projects) window.TS.projects.submitCreate(); return; }
    if (action === 'project-rename-confirm') { if (window.TS.projects) window.TS.projects.submitRename(); return; }
    if (action === 'project-dialog-cancel') { if (window.TS.projects) window.TS.projects.closeDialog(); return; }
    if (action.startsWith('project-goal-pick:')) {
      const idx = Number(action.slice('project-goal-pick:'.length));
      if (window.TS.projects) window.TS.projects.state.formGoalIndex = idx;
      h.$$('body [data-action^="project-goal-pick:"]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.action === action));
      });
      return;
    }
    if (action.startsWith('project-segment:')) {
      if (window.TS.projects && typeof window.TS.projects.showSegment === 'function') {
        window.TS.projects.showSegment(action.slice('project-segment:'.length));
      }
      return;
    }
    if (action === 'project-refresh' || action === 'project-retry') {
      if (window.TS.projects) window.TS.projects.loadProjects();
      return;
    }
    if (action.startsWith('project-start-tuning:')) {
      if (window.TS.projects) window.TS.projects.startTuning(Number(action.slice('project-start-tuning:'.length)));
      return;
    }
    if (action.startsWith('project-open:')) {
      if (window.TS.projects) window.TS.projects.openDetail(Number(action.slice('project-open:'.length)));
      return;
    }
    if (action.startsWith('project-run-open:')) {
      if (window.TS.projects) window.TS.projects.openRun(Number(action.slice('project-run-open:'.length)));
      return;
    }
    if (action === 'project-detail-close') { if (window.TS.projects) window.TS.projects.closeDetail(); return; }
    if (action.startsWith('project-rename:')) {
      if (window.TS.projects) window.TS.projects.openRename(Number(action.slice('project-rename:'.length)));
      return;
    }
    if (action.startsWith('project-archive:')) {
      if (window.TS.projects) window.TS.projects.toggleArchive(Number(action.slice('project-archive:'.length)));
      return;
    }
    if (action.startsWith('project-delete-mode:')) {
      if (window.TS.projects) window.TS.projects.setDeleteMode(action.slice('project-delete-mode:'.length));
      return;
    }
    if (action.startsWith('project-delete:')) {
      if (window.TS.projects) window.TS.projects.openDelete(Number(action.slice('project-delete:'.length)));
      return;
    }
    if (action === 'project-delete-confirm') { if (window.TS.projects) window.TS.projects.submitDelete(); return; }
    if (action === 'project-import-new') { if (window.TS.projects) window.TS.projects.resolveImportConflict('new'); return; }
    if (action === 'project-import-replace') { if (window.TS.projects) window.TS.projects.resolveImportConflict('replace'); return; }
    if (action === 'project-import-cancel') { if (window.TS.projects) window.TS.projects.resolveImportConflict('cancel'); return; }
    if (action === 'project-notice-close') {
      if (window.TS.projects) { window.TS.projects.state.notice = ''; window.TS.history.renderProjectsHistoryHtml('#projects-history'); }
      return;
    }
    if (action.startsWith('library-select:')) {
      const nextId = Number(action.slice('library-select:'.length));
      if (nextId === window.TS.library.state.selectedRunId) return;
      window.TS.library.state.selectedRunId = nextId;
      window.TS.library.state.chatResult = null;
      window.TS.library.state.error = '';
      render(currentRoute);
      return;
    }
    if (action.startsWith('library-ask:')) {
      const runId = Number(action.slice('library-ask:'.length));
      const prompt = (h.$('#library-prompt') || {}).value || window.TS.library.state.chatPrompt || '';
      window.TS.library.ask(runId, prompt);
      return;
    }
    if (action.startsWith('library-export:')) {
      const [, kind, runId] = action.split(':');
      window.TS.library.startExport(Number(runId), kind);
      return;
    }
    if (action.startsWith('library-export-cancel:')) {
      window.TS.library.cancelExport(Number(action.slice('library-export-cancel:'.length)));
      return;
    }
    if (action === 'train-start') { window.TS.training.startFlow(); return; }
    if (action === 'train-start-lighter') { window.TS.training.startLighter(); return; }
    if (action === 'train-start-advanced') {
      if (window.TS.training.state.starting) return;
      window.TS.training.state.starting = true;
      const repoId = (h.$('#train-repo') || {}).value || '';
      const stem = ((h.$('#train-stem') || {}).value || '').trim();
      const tier = (h.$('#train-tier') || {}).value || 'low';
      const quant = (h.$('#train-quant') || {}).value || '4bit';
      const goal = window.TS.models.selectedGoalId ? window.TS.models.selectedGoalId() : undefined;
      const advPayload = { repo_id: repoId, dataset_stem: stem, tier, overrides: { quantization: quant }, goal };
      const projectValue = ((h.$('#train-project') || {}).value || '').trim();
      if (projectValue) advPayload.project_id = Number(projectValue);
      if (window.TS.training.state.sampleRows) advPayload.sample_rows = window.TS.training.state.sampleRows;
      api.startTraining(advPayload)
        .then((res) => {
          if (res.status === 200) {
            window.TS.training.state.job = res.data;
            window.TS.training.state.showNewRunForm = false;
            api.setPowerSave(true).catch(() => {});
            render(currentRoute);
            setTimeout(() => { const v = h.$('#view'); if (v) v.scrollTo(0, 0); }, 400);
            window.TS.training.poll();
          } else {
            const e2 = (res.data && res.data.error) || {};
            window.TS.training.showFormError(e2.message || 'Training could not start.');
          }
        }).catch((err) => { window.TS.training.showFormError(String(err && err.message ? err.message : err)); })
        .finally(() => { window.TS.training.state.starting = false; });
      return;
    }
    if (action === 'train-new-run') { window.TS.training.openNewRunDialog(); return; }
    if (action === 'train-new-run-confirm') { window.TS.training.confirmNewRun(); return; }
    if (action === 'train-new-run-cancel') { window.TS.training.cancelNewRun(); return; }
    if (action === 'train-back-to-run') { window.TS.training.backToRun(); return; }
    if (action && action.startsWith('run-rename:')) {
      openRunRenameDialog(action.slice('run-rename:'.length));
      return;
    }
    if (action === 'run-rename-confirm') {
      const input = h.$('#run-name-input');
      const name = input ? input.value : '';
      if (pendingRunRenameId != null && h.setRunName) h.setRunName(pendingRunRenameId, name);
      h.closeModal();
      h.toast('Run name saved.');
      render(currentRoute);
      return;
    }
    if (action === 'run-rename-cancel') { pendingRunRenameId = null; h.closeModal(); return; }
    if (action === 'run-rename-clear') {
      if (pendingRunRenameId != null && h.setRunName) h.setRunName(pendingRunRenameId, '');
      h.closeModal();
      h.toast('Run name cleared.');
      render(currentRoute);
      return;
    }
    if (action === 'train-pause') { window.TS.training.pause(); return; }
    if (action === 'train-stop') { window.TS.training.stop(); return; }
    if (action === 'train-resume') { window.TS.training.resume(); return; }
    if (action === 'data-retry') {
      window.TS.data.state.error = null;
      render(currentRoute);
      return;
    }
    if (action === 'data-import-focus') { window.TS.data.pickFile(); return; }
    if (action === 'data-import-toggle') { window.TS.data.toggleImport(); return; }
    if (action === 'dataset-refresh') { window.TS.data.refreshInsights(); return; }
    if (action === 'dataset-retry-stats') { window.TS.data.retryStats(); return; }
    if (action === 'dataset-delete') { window.TS.data.deleteSelected(); return; }
    if (action.startsWith('dataset-select:')) { window.TS.data.selectDataset(action.slice('dataset-select:'.length)); return; }
    if (action.startsWith('dataset-split:')) {
      window.TS.data.state.previewSplit = action.slice('dataset-split:'.length);
      render(currentRoute);
      return;
    }
    if (e.target.closest('#dropzone')) { window.TS.data.pickFile(); return; }
    if (action === 'preflight-check') { window.TS.machine.runPreflight(); return; }
    if (action === 'machine-details-toggle') { window.TS.machine.toggleDetails(actionEl); return; }
    if (action === 'theme-switch') {
      toggleThemeWithReveal(actionEl);
      return;
    }
    if (action === 'start-route-projects') { window.TS.settings.setStartRoute('projects'); return; }
    if (action === 'start-route-guided') { window.TS.settings.setStartRoute('guided'); return; }
    if (action === 'reduce-motion-toggle') { window.TS.settings.setReduceMotion(!window.TS.settings.state.reduceMotion); return; }
    if (action === 'settings-save') { window.TS.settings.saveSettings(); return; }
    if (action === 'settings-keep-last') { window.TS.settings.setKeepCheckpoints(false); return; }
    if (action === 'settings-keep-all') { window.TS.settings.setKeepCheckpoints(true); return; }
    if (action === 'storage-refresh') {
      const st = window.TS.settings.state;
      st.storage = null;
      const el = document.getElementById('settings-storage');
      if (el) el.innerHTML = '<p class="muted">Loading storage?</p>';
      window.TS.settings.loadStorage().then(() => {
        if (window.TS.shell.currentRoute() !== 'settings') return;
        const panel = document.getElementById('settings-storage');
        if (panel) panel.innerHTML = window.TS.settings.storagePanelHtml();
      });
      return;
    }
    if (action.startsWith('storage-open:')) { window.TS.settings.openStorageFolder(action.slice('storage-open:'.length)); return; }
    if (action.startsWith('storage-choose:')) {
      const where = action.slice('storage-choose:'.length);
      window.TS.settings.chooseFolder(where === 'first-run' ? 'first-run-path' : 'storage-new-location');
      return;
    }
    if (action === 'storage-disk-check:settings') { window.TS.settings.diskCheck('storage-new-location', 'storage-disk-result'); return; }
    if (action === 'first-run-check') {
      const custom = ((h.$('input[name="first-run-choice"]:checked') || {}).value) === 'custom';
      const target = custom ? ((h.$('#first-run-path') || {}).value || '') : (window.TS.settings.state.cache || {}).managed_root;
      if (target) window.TS.settings.diskCheckFromValue(target, 'first-run-status', '');
      return;
    }
    if (action === 'storage-move') { window.TS.settings.confirmMove(); return; }
    if (action === 'storage-move-confirm') { window.TS.settings.doMove(); return; }
    if (action === 'storage-move-cancel') { window.TS.settings.state.pendingMove = null; h.closeModal(); return; }
    if (action.startsWith('storage-delete-model:')) { window.TS.settings.confirmDelete('model', action.slice('storage-delete-model:'.length)); return; }
    if (action.startsWith('storage-delete-run:')) { window.TS.settings.confirmDelete('run', action.slice('storage-delete-run:'.length)); return; }
    if (action.startsWith('storage-delete-export:')) { window.TS.settings.confirmDelete('export', action.slice('storage-delete-export:'.length)); return; }
    if (action === 'storage-delete-confirm') { window.TS.settings.doDelete(); return; }
    if (action === 'storage-delete-cancel') { window.TS.settings.state.pendingDelete = null; h.closeModal(); return; }
    if (action === 'storage-delete-old-backups') { window.TS.settings.confirmDeleteOldBackups(); return; }
    if (action === 'storage-delete-old-backups-confirm') { window.TS.settings.doDeleteOldBackups(); return; }
    if (action === 'storage-delete-old-backups-cancel') { h.closeModal(); return; }
    if (action === 'first-run-use') { window.TS.settings.useFirstRunChoice(); return; }
    if (action === 'settings-retry') {
      window.TS.settings.invalidate();
      window.TS.settings.renderSettings();
      return;
    }
    if (action === 'mode-simple') { window.TS.guided.setMode('simple'); return; }
    if (action === 'mode-advanced') { window.TS.guided.setMode('advanced'); return; }
    if (action === 'runtime-install') { window.TS.runtime.promptInstall(); return; }
    if (action === 'runtime-confirm') { window.TS.runtime.install(); return; }
    if (action === 'runtime-cancel') {
      window.TS.runtime.state.consent = null;
      window.TS.runtime.updatePanel();
      return;
    }
    if (action === 'runtime-stop') { window.TS.runtime.cancel(); return; }
    if (action === 'backend-retry') { window.TS.machine.retryBackend(); void checkFirstRunWizard(); return; }
    if (action === 'boot-retry') { void bootRetry(); return; }
    if (action === 'screen-reload') { render(currentRoute); return; }

    const route = e.target.closest('[data-route]')?.dataset.route;
    if (route) navigate(route);
  });

  document.addEventListener('keydown', (e) => {
    if (e.target && e.target.id === 'eval-prompt' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      const btn = document.querySelector('[data-action="eval-ask-advanced"], [data-action="eval-ask-guided"]');
      if (btn && !btn.disabled) btn.click();
    }
    if (e.target && e.target.id === 'library-prompt' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      const btn = document.querySelector('[data-action^="library-ask:"]');
      if (btn && !btn.disabled) btn.click();
    }
  });

  document.addEventListener('change', (e) => {
    if (e.target.id === 'dataset-picker') {
      window.TS.data.selectDataset(e.target.value);
      return;
    }
    if (e.target.id === 'eval-run-picker') {
      window.TS.evaluation.selectRun(e.target.value);
      window.TS.shell.render('evaluation');
      return;
    }
    if (e.target.id === 'model-quant') {
      window.TS.models.state.quantization = e.target.value;
      if (currentRoute === 'models' || currentRoute === 'guided') render(currentRoute);
      return;
    }
    if (['train-repo', 'train-stem', 'train-tier', 'train-quant'].includes(e.target.id)) {
      window.TS.training.refreshEstimateFromDom();
      return;
    }
    if (e.target.id !== 'data-file') return;
    const file = e.target.files && e.target.files[0];
    window.TS.data.handleDroppedFile(file);
  });

  // Drag feedback for the data drop surface: a counter so entering/leaving a
  // child element does not flicker the state.
  let dragDepth = 0;
  document.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.addEventListener('dragenter', (e) => {
    const zone = e.target.closest && e.target.closest('#dropzone');
    if (!zone) return;
    dragDepth += 1;
    zone.classList.add('is-drag');
  });
  document.addEventListener('dragleave', (e) => {
    const zone = e.target.closest && e.target.closest('#dropzone');
    if (!zone) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) zone.classList.remove('is-drag');
  });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    const hit = e.target.closest && e.target.closest('#dropzone');
    if (hit) hit.classList.remove('is-drag');
    if (!hit) return;
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    window.TS.data.handleDroppedFile(file);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target.closest && e.target.closest('[data-menu]')) closeMenus();
    if (e.target.closest && e.target.closest('#dropzone') && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      window.TS.data.pickFile();
      return;
    }
    if (e.key === 'Enter' && e.target.closest && e.target.closest('#modal')) {
      const submit = h.$('#modal [data-action="project-rename-confirm"], #modal [data-action="project-create-confirm"], #modal [data-action="run-rename-confirm"]');
      if (submit && String((e.target.tagName || '')).toLowerCase() !== 'textarea') {
        e.preventDefault();
        submit.click();
      }
    }
  });

  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'train-sample-pct') window.TS.training.onSamplePctInput(e.target.value, false);
    if (e.target && e.target.id === 'dataset-search') window.TS.data.setSearch(e.target.value);
    if (e.target && e.target.id === 'project-search') window.TS.projects.setSearch(e.target.value);
  });
  document.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'train-sample-pct') window.TS.training.onSamplePctInput(e.target.value, true);
  });

  function reportUnhandled(source, err) {
    try { console.error('[TuningSea] ' + source, err); } catch { /* ignore */ }
    try { h.toast('Something went wrong. Reload this screen if it looks stuck.'); } catch { /* ignore */ }
  }
  window.addEventListener('error', (event) => { reportUnhandled('uncaught error', event && (event.error || event.message)); });
  window.addEventListener('unhandledrejection', (event) => { reportUnhandled('unhandled rejection', event && event.reason); });

  document.addEventListener('DOMContentLoaded', () => {
    let saved = 'dark';
    try { saved = localStorage.getItem('tuningsea-theme') || 'dark'; } catch { /* ignore */ }
    h.applyTheme(saved);
    try { if (localStorage.getItem('tuningsea-reduce-motion') === '1') document.documentElement.classList.add('reduce-motion'); } catch { /* ignore */ }
    h.tickClock();
    setInterval(h.tickClock, 1000);
    api.onEvent((payload) => {
      if (payload && payload.type === 'backend_too_new') {
        tooNewMessage = payload.message || h.simple().tooNewBody || 'This data was made by a newer TuningSea.';
        dismissBoot();
        render(currentRoute);
        return;
      }
      if (payload && payload.type === 'backend_exit' && payload.tooNew) {
        tooNewMessage = h.simple().tooNewBody || 'This data was made by a newer TuningSea. Nothing was changed.';
        dismissBoot();
        render(currentRoute);
        return;
      }
      if (payload && payload.type === 'backend_exit') {
        window.TS.machine.invalidateAll();
        // tooNew keeps its own full-screen message (the restart budget is
        // spent for good there), so it does not join the lifecycle machine.
        window.TS.machine.setPhase(payload.willRestart ? 'restarting' : 'failed', 'backend-exit');
        window.TS.settings.invalidate();
        if (window.TS.training) { window.TS.training.state.job = null; window.TS.training.state.jobs = []; }
        if (window.TS.models) { window.TS.models.state.download = null; window.TS.models.state.recommendation = null; }
        if (window.TS.data) { window.TS.data.state.result = null; window.TS.data.state.error = null; }
        if (window.TS.library) { window.TS.library.state.loaded = false; window.TS.library.state.items = []; window.TS.library.state.exports = []; }
        if (window.TS.projects) {
          window.TS.projects.state.projects = [];
          window.TS.projects.state.loaded = false;
          window.TS.projects.state.detail = null;
          window.TS.projects.state.detailId = null;
        }
        if (window.TS.history) {
          window.TS.history.state.projects = [];
          window.TS.history.state.runs = [];
          window.TS.history.state.detail = null;
          window.TS.history.state.projectsLoaded = false;
          window.TS.history.state.runsLoaded = false;
        }
        if (window.TS.evaluation) {
          window.TS.evaluation.state.result = null;
          window.TS.evaluation.state.scores = {};
          window.TS.evaluation.state.selectedRunId = null;
        }
        h.toast(payload.willRestart
          ? 'Local backend stopped — restarting…'
          : 'Local backend stopped. Use “Restart local backend” if the screen does not recover.');
        render(currentRoute);
        void checkFirstRunWizard();
      }
    });
    fillBootCopy();
    window.addEventListener('resize', syncNavPill);
    wireSidebarRail();
    void bootGate();
  });
})();
