'use strict';
/* screens.js — Projects home.
 * Projects uses the original markup (page-head, hero wordmark card, Next
 * step card, machine card) with real step state; the project list below is
 * the real projects table (schema v5, projects.js) above the real run
 * history (slice 7, history.js). "New project" is a real dialog.
 * Evaluation lives in evaluation.js; Library lives in library.js.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  // Next step is per-project, never one global guess: several projects
  // can have a paused or running run at once, so every active project
  // (plus any project-less run) contributes at most one named item for
  // its latest run, ordered running > paused > failed > ready > done.
  // Session globals only drive the no-projects fallback at the end.
  function nextStepState(allJobs) {
    const projects = (window.TS.projects && window.TS.projects.state.projects) || [];
    const jobs = allJobs || window.TS.training.state.jobs || [];
    const latestByKey = new Map();
    for (const j of jobs) {
      const k = j.project_id == null ? 'none' : Number(j.project_id);
      if (!latestByKey.has(k)) latestByKey.set(k, j);
    }
    const stepText = (j) => (j && j.current_step != null && j.total_steps ? ` at step ${j.current_step} of ${j.total_steps}` : '');
    const installedMap = (window.TS.models.state.download && window.TS.models.state.download.installed) || {};
    const anyDownloaded = Object.values(installedMap).some((d) => d && d.downloaded)
      || Boolean(window.TS.models.selectedModelId && window.TS.models.selectedModelId());
    const items = [];
    const pushItem = (name, projectId, job, status, text, prio, rid) =>
      items.push({ name, projectId, jobId: job ? job.id : null, rid: rid != null ? rid : (job ? job.id : null), status, text, prio });
    for (const p of projects) {
      const job = latestByKey.get(Number(p.id)) || null;
      const st = (job && job.status) || p.latest_status || '';
      const rid = job ? job.id : p.latest_run_id;
      if (st === 'running') pushItem(p.name, p.id, job, st, `Run #${rid} training${stepText(job)}`, 0, rid);
      else if (st === 'starting' || st === 'stopping') pushItem(p.name, p.id, job, st, `Run #${rid} ${st}`, 1, rid);
      else if (['paused', 'interrupted', 'stopped'].includes(st)) pushItem(p.name, p.id, job, st, `Run #${rid} paused${stepText(job)}`, 2, rid);
      else if (st === 'failed') pushItem(p.name, p.id, job, st, `Run #${rid} failed`, 3, rid);
      else if (st === 'completed') pushItem(p.name, p.id, job, st, `Run #${rid} complete`, 5, rid);
      else if (p.dataset_stem) pushItem(p.name, p.id, null, '', `Data ready — ${anyDownloaded ? 'start training' : 'pick a model first'}`, 4, rid);
      else pushItem(p.name, p.id, null, '', 'Add data to get started', 4, rid);
    }
    const orphan = latestByKey.get('none');
    if (orphan && ['running', 'starting', 'stopping', 'paused', 'interrupted', 'stopped', 'failed'].includes(orphan.status)) {
      const st = orphan.status;
      const prio = st === 'running' ? 0 : ['paused', 'interrupted', 'stopped'].includes(st) ? 2 : st === 'failed' ? 3 : 1;
      pushItem('No project', null, orphan, st, `Run #${orphan.id} ${st === 'running' ? 'training' : st}${stepText(orphan)}`, prio, orphan.id);
    }
    items.sort((a, b) => a.prio - b.prio);
    if (items.length) {
      // One item only (owner): the project with the most recent run.
      const latestRunItem = items.reduce((best, it) => (it.rid != null && (best == null || it.rid > best.rid) ? it : best), null) || items[0];
      items.length = 0;
      items.push(latestRunItem);
      const top = items[0].status;
      let title, status, ready;
      if (top === 'running') { title = 'Training in progress'; status = 'Training now'; ready = true; }
      else if (['paused', 'interrupted', 'stopped'].includes(top)) { title = 'Paused training'; status = 'Paused'; ready = true; }
      else if (top === 'failed') { title = 'Training needs attention'; status = 'Needs review'; ready = false; }
      else if (top === 'completed') { title = 'Try your trained model'; status = 'Done'; ready = true; }
      else {
        const anyReady = items.some((i) => i.text.startsWith('Data ready'));
        title = 'Your projects'; status = anyReady ? 'Ready' : 'Needs setup'; ready = anyReady;
      }
      let timeline = null;
      const topProject = items[0].projectId != null ? projects.find((p) => Number(p.id) === Number(items[0].projectId)) : null;
      if (topProject) {
        const anyRun = (topProject.run_count || 0) > 0;
        const hasCompleted = ((topProject.statuses || {}).completed || 0) > 0;
        const topStatus = items[0].status;
        timeline = {
          name: topProject.name,
          steps: [
            { label: 'Add data', state: topProject.dataset_stem ? 'done' : 'active' },
            { label: 'Pick model', state: anyRun ? 'done' : topProject.dataset_stem ? 'active' : '' },
            { label: 'Train', state: hasCompleted ? 'done' : ['running', 'starting', 'stopping', 'paused', 'interrupted', 'stopped', 'failed'].includes(topStatus) || anyRun ? 'active' : '' },
            { label: 'Evaluate', state: topProject.best_validation_pass_rate != null ? 'done' : hasCompleted ? 'active' : '' },
            { label: 'Export', state: (topProject.export_count || 0) > 0 ? 'done' : '' },
          ],
        };
      }
      return { items, overflow: 0, title, status, ready, timeline };
    }
    const hasData = Boolean(window.TS.data.state.result);
    const hasModel = Boolean(window.TS.models.selectedModelId());
    const job = window.TS.training.state.job;
    const completed = Boolean(job && job.status === 'completed');
    let title, copy, status, ready;
    if (job && job.status === 'failed') {
      title = 'Training needs attention';
      copy = job.error_plain || 'Open Runs to see what happened and resume or restart the run.';
      status = 'Needs review'; ready = false;
    } else if (completed) {
      title = 'Try your trained model';
      copy = 'Training finished. Try it in Guided, or review the run in Runs.';
      status = 'Done'; ready = true;
    } else if (job) {
      title = 'Continue training';
      copy = `Run #${job.id} is ${job.status}. Follow it in Guided, or pause and resume from Runs.`;
      status = 'Ready'; ready = true;
    } else if (!hasData) {
      title = 'Add your examples';
      copy = 'Start with your data. TuningSea checks each file before making any changes.';
      status = 'Needs setup'; ready = false;
    } else if (!hasModel) {
      title = 'Download a model that fits';
      copy = 'Pick a goal and TuningSea will choose a model that fits this computer.';
      status = 'Needs setup'; ready = false;
    } else {
      title = 'Train your model';
      copy = 'Your dataset and model are ready. Review the recommended settings, then start training.';
      status = 'Ready'; ready = true;
    }
    return { items: [], overflow: 0, title, copy, status, ready, timeline: null };
  }

  // Dither-wave hero art (owner-supplied snippet, ported from the React
  // dither-wave.jsx): same paths, gradient, dot grid, filters and masks as
  // an inline SVG string instead of a component. Styles: styles.css §10.
  const WAVE = 'M-200 -60H1480V250C1380 215 1150 200 1040 250C960 290 940 330 860 350C700 395 560 400 420 360C280 320 120 300 -200 340Z';
  const FOAM = 'M-200 -60H1480V282C1380 247 1150 232 1040 282C960 322 940 362 860 382C700 427 560 432 420 392C280 352 120 332 -200 372Z';
  const SOLID = 'M-200 -60H1480V140C1380 105 1150 90 1040 140C960 180 940 220 860 240C700 285 560 290 420 250C280 210 120 190 -200 230Z';
  const heroWaveArt = `<svg class="dh-wave-art" viewBox="0 120 1280 620" preserveAspectRatio="xMidYMid slice" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="dhw-sea" x1="0" y1="0" x2="0" y2="600" gradientUnits="userSpaceOnUse">
        <stop class="dh-wave-deep" offset="0" />
        <stop class="dh-wave-mid" offset=".55" />
        <stop class="dh-wave-pale" offset="1" />
      </linearGradient>
      <pattern id="dhw-dots" width="5" height="5" patternUnits="userSpaceOnUse">
        <rect width="3.6" height="3.6" fill="#fff" />
      </pattern>
      <filter id="dhw-dither" x="-10%" y="-20%" width="120%" height="160%" colorInterpolationFilters="sRGB">
        <feGaussianBlur in="SourceAlpha" stdDeviation="30" result="blur" />
        <feTurbulence type="fractalNoise" baseFrequency="0.21" numOctaves="1" seed="11" result="noise" />
        <feColorMatrix in="noise" type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  1.7 0 0 0 -0.35" result="grain" />
        <feComposite in="blur" in2="grain" operator="arithmetic" k1="0" k2="1" k3="1" k4="-1" result="sum" />
        <feComponentTransfer in="sum">
          <feFuncA type="linear" slope="60" intercept="0" />
        </feComponentTransfer>
      </filter>
      <filter id="dhw-soft" x="-10%" y="-20%" width="120%" height="160%">
        <feGaussianBlur stdDeviation="22" />
      </filter>
      <mask id="dhw-grid" maskUnits="userSpaceOnUse" x="0" y="0" width="1280" height="520">
        <rect width="1280" height="520" fill="url(#dhw-dots)" />
      </mask>
      <mask id="dhw-sea-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="1280" height="520" style="mask-type:alpha">
        <g mask="url(#dhw-grid)">
          <path filter="url(#dhw-dither)" fill="#fff" d="${WAVE}" />
        </g>
      </mask>
      <mask id="dhw-foam-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="1280" height="520" style="mask-type:alpha">
        <g mask="url(#dhw-grid)">
          <path filter="url(#dhw-dither)" fill="#fff" d="${FOAM}" />
        </g>
      </mask>
    </defs>
    <rect class="dh-wave-top" width="1280" height="200" />
    <g transform="translate(0 100)">
      <rect class="dh-wave-foam dh-wave-tide dh-wave-tide--slow" width="1280" height="520" mask="url(#dhw-foam-mask)" />
      <rect class="dh-wave-tide" width="1280" height="520" fill="url(#dhw-sea)" mask="url(#dhw-sea-mask)" />
      <path class="dh-wave-tide" filter="url(#dhw-soft)" fill="url(#dhw-sea)" d="${SOLID}" />
    </g>
  </svg>`;

  function nextStepCardHtml(ns) {
    const itemRows = ns.items.map((it) => `<div class="row" style="margin-top:10px"><span><strong>${h.esc(it.name)}</strong> <span class="meta">— ${h.esc(it.text)}</span></span><span>${it.projectId != null ? h.button('Start tuning', `project-start-tuning:${it.projectId}`, 'ghost small') : ''} ${it.jobId != null ? h.button('Runs', `project-run-open:${it.jobId}`, 'ghost small') : ''}</span></div>`).join('');
    const timelineHtml = ns.timeline ? `<p class="meta" style="margin-top:16px">${h.esc(ns.timeline.name)} timeline</p><div class="steps project-steps" aria-label="Project timeline">${ns.timeline.steps.map((s, i) => `<div class="step ${s.state}">${s.state === 'done' ? '✓ ' : `${i + 1} `}${h.esc(s.label)}</div>`).join('')}</div>` : '';
    return `<section class="card span-8" id="next-step-card">
          <div class="card-head"><div><div class="label">Next step</div><h2>${h.esc(ns.title)}</h2></div><span class="status ${ns.ready ? 'complete' : ''}">${h.esc(ns.status)}</span></div>
          ${ns.items.length ? `${itemRows}${ns.overflow ? `<p class="meta" style="margin-top:10px">+${ns.overflow} more below</p>` : ''}${timelineHtml}` : `<p class="muted">${h.esc(ns.copy)}</p><div style="margin-top:12px">${h.button('Start guided setup', 'guided-start')}</div>`}
        </section>`;
  }

  async function renderProjects() {
    const view = h.$('#view');
    if (!view) return;
    const generation = h.bumpGeneration();
    // Paint first from cached state; hardware/projects/jobs fill in
    // behind the paint below (localized swaps, no full re-render).
    const hw = window.TS.machine.state.hardware;
    const ns = nextStepState(window.TS.training.state.jobs || []);
    view.innerHTML = `<div class="page">
      ${h.pageHead('Your workspace', 'Projects', 'Build, train, evaluate, and keep every local model version together.', h.button((window.STRINGS.projects && window.STRINGS.projects.newProject) || 'New project', 'project-new'))}
      <div class="grid">
        <section class="card span-12 hero-panel hero-wordmark-card${window.TS.history && window.TS.history.state.total > 0 ? ' hero-collapsed' : ''}">
          ${heroWaveArt}
          <canvas class="hero-shader" aria-hidden="true"></canvas>
          <div class="chrome-word wordmark">Tuning Sea</div>
        </section>
        ${nextStepCardHtml(ns)}
        ${hw ? window.TS.machine.machineSense(hw, window.TS.machine.state.preflight)
          : `<section class="card" id="machine-card"><div class="label">Your computer</div>
             <p class="muted">${h.dotMatrix('think', 'Checking this computer')}Checking this computer…</p></section>`}
        <section class="card span-8" id="projects-history">
          <div class="card-head"><div><div class="label">Projects on this computer</div><h2>Your projects</h2></div></div>
          <p class="muted">${h.dotMatrix('wave', 'Loading project history')}Loading your project history…</p>
        </section>
      </div>
    </div>`;
    h.finishRender(view);
    // Waves shader background (classic-script WebGL port): paints over the
    // SVG wave art; when WebGL is unavailable the mount returns null and the
    // SVG stays visible as the fallback.
    const heroCanvas = view.querySelector('.hero-shader');
    if (heroCanvas && window.TS.shader && window.TS.shader.mount(heroCanvas)) {
      const heroCard = heroCanvas.closest('.hero-wordmark-card');
      if (heroCard) heroCard.classList.add('shader-on');
    }
    // Background fills (localized swaps): hardware into the machine
    // card, then download status + jobs + projects into Next step.
    (async () => {
      if (!api.available()) return;
      let hwError = '';
      try { await window.TS.machine.ensureHardware(); } catch (err) { hwError = err && err.message ? err.message : 'unknown error'; }
      if (h.isStale(generation)) return;
      const mc = h.$('#machine-card');
      if (mc && window.TS.machine.state.hardware && !mc.querySelector('[data-action="preflight-check"]')) {
        mc.outerHTML = window.TS.machine.machineSense(window.TS.machine.state.hardware, window.TS.machine.state.preflight);
      } else if (mc && hwError && !window.TS.machine.state.hardware) {
        mc.outerHTML = `<section class="card" id="machine-card"><div class="label">Your computer</div><p class="muted">Couldn't check this computer yet (${h.esc(hwError)}).</p>${h.button('Restart local service', 'backend-retry')}</section>`;
      }
      try { await window.TS.models.ensureDownloadStatus(); } catch { /* step state stays honest */ }
      try { await window.TS.training.ensureJob(); } catch { /* step state stays honest */ }
      let allJobs = window.TS.training.state.jobs || [];
      try {
        const res = await api.trainingJobs();
        if (api.ok(res)) allJobs = (res.data && res.data.jobs) || [];
      } catch { /* per-project statuses still come from the projects list */ }
      try { if (window.TS.projects && window.TS.projects.loadProjects) await window.TS.projects.loadProjects(); } catch { /* card falls back to session guidance */ }
      if (!allJobs.length) {
        try {
          const retry = await api.trainingJobs();
          if (api.ok(retry)) allJobs = (retry.data && retry.data.jobs) || [];
        } catch { /* per-project statuses still come from the projects list */ }
      }
      if (h.isStale(generation)) return;
      const card = h.$('#next-step-card');
      if (card) card.outerHTML = nextStepCardHtml(nextStepState(allJobs));
    })();
    // Real history (slice 7): the hero / Next step / machine cards above are
    // already painted; fill the history section once the backend answers.
    const historyHost = h.$('#projects-history', view);
    const hist = window.TS.history;
    if (historyHost && hist && typeof hist.renderProjectsHistoryHtml === 'function'
      && typeof hist.loadProjects === 'function' && typeof hist.loadRuns === 'function') {
      historyHost.innerHTML = hist.renderProjectsHistoryHtml(historyHost);
      const reloadHistory = () => {
        if (h.isStale(generation)) return;
        const el = h.$('#projects-history', view);
        if (el) hist.renderProjectsHistoryHtml(el);
        const hero = h.$('.hero-wordmark-card', view);
        if (hero) hero.classList.toggle('hero-collapsed', hist.state.total > 0);
      };
      let loading;
      try {
        loading = typeof hist.loadAll === 'function' ? hist.loadAll() : Promise.all([hist.loadProjects(), hist.loadRuns()]);
      } catch { loading = null; }
      const finishHistory = async () => {
        if (window.TS.projects && window.TS.projects.state && window.TS.projects.state.detailId != null
          && typeof window.TS.projects.refreshDetail === 'function') {
          try { await window.TS.projects.refreshDetail(); } catch { /* keep current detail copy */ }
        }
        reloadHistory();
      };
      Promise.resolve(loading).then(finishHistory, finishHistory);
    } else if (historyHost) {
      historyHost.innerHTML = '<p class="muted">Project history is unavailable in this build.</p>';
    }
  }

  // Evaluation is rendered by evaluation.js (real compare + scoring).

  // Library is rendered by library.js (real saved runs + exports).

  window.TS.screens = { renderProjects, nextStepState };
})();
