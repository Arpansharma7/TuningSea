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

  function nextStepState() {
    const hasData = Boolean(window.TS.data.state.result);
    const hasModel = Boolean(window.TS.models.selectedModelId());
    const job = window.TS.training.state.job;
    const completed = Boolean(job && job.status === 'completed');
    const steps = [
      { label: 'Add data', state: hasData ? 'done' : 'active' },
      { label: 'Pick model', state: hasModel ? 'done' : hasData ? 'active' : '' },
      { label: 'Train', state: completed ? 'done' : job ? 'active' : hasData && hasModel ? 'active' : '' },
      { label: 'Evaluate', state: '' },
      { label: 'Export', state: '' },
    ];
    let title, copy, status, ready;
    if (job && job.status === 'failed') {
      title = 'Training needs attention';
      copy = job.error_plain || 'Open Runs to see what happened and resume or restart the run.';
      status = 'Needs review'; ready = false;
    } else if (completed) {
      title = 'Try your trained model';
      copy = 'Training finished. Open the guided path to try it, or review the run in Runs.';
      status = 'Done'; ready = true;
    } else if (job) {
      title = 'Continue training';
      copy = `A run is ${job.status}. Open the guided path to follow it, or pause and resume from Runs.`;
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
    return { steps, title, copy, status, ready, hasData, hasModel, job };
  }

  // Dither-wave hero art (owner-supplied snippet, ported from the React
  // dither-wave.jsx): same paths, gradient, dot grid, filters and masks as
  // an inline SVG string instead of a component. Styles: styles.css §10.
  const WAVE = 'M-200 -60H1480V250C1380 215 1150 200 1040 250C960 290 940 330 860 350C700 395 560 400 420 360C280 320 120 300 -200 340Z';
  const FOAM = 'M-200 -60H1480V282C1380 247 1150 232 1040 282C960 322 940 362 860 382C700 427 560 432 420 392C280 352 120 332 -200 372Z';
  const SOLID = 'M-200 -60H1480V140C1380 105 1150 90 1040 140C960 180 940 220 860 240C700 285 560 290 420 250C280 210 120 190 -200 230Z';
  const heroWaveArt = `<svg class="dh-wave-art" viewBox="0 0 1280 620" preserveAspectRatio="xMidYMax slice" fill="none" aria-hidden="true">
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

  async function renderProjects() {
    const view = h.$('#view');
    if (!view) return;
    const generation = h.bumpGeneration();
    let hwError = '';
    if (api.available()) {
      try { await window.TS.machine.ensureHardware(); } catch (err) { hwError = err && err.message ? err.message : 'unknown error'; }
      if (h.isStale(generation)) return;
      try { await window.TS.models.ensureDownloadStatus(); } catch { /* step state stays honest */ }
      if (h.isStale(generation)) return;
      try { await window.TS.training.ensureJob(); } catch { /* step state stays honest */ }
      if (h.isStale(generation)) return;
    } else {
      hwError = 'Desktop bridge unavailable';
    }
    const hw = window.TS.machine.state.hardware;
    const ns = nextStepState();
    const stepsHtml = ns.steps.map((s, i) => `<div class="step ${s.state}">${s.state === 'done' ? '✓ ' : `${i + 1} `}${h.esc(s.label)}</div>`).join('');
    view.innerHTML = `<div class="page">
      ${h.pageHead('Your workspace', 'Projects', 'Build, train, evaluate, and keep every local model version together.', h.button((window.STRINGS.projects && window.STRINGS.projects.newProject) || 'New project', 'project-new'))}
      <div class="grid">
        <section class="card span-12 hero-panel hero-wordmark-card${window.TS.history && window.TS.history.state.total > 0 ? ' hero-collapsed' : ''}">
          ${heroWaveArt}
          <div class="chrome-word wordmark">Tuning Sea</div>
        </section>
        <section class="card span-8">
          <div class="card-head"><div><div class="label">Next step</div><h2>${h.esc(ns.title)}</h2></div><span class="status ${ns.ready ? 'complete' : ''}">${h.esc(ns.status)}</span></div>
          <p class="muted">${h.esc(ns.copy)}</p>
          <div class="steps project-steps" aria-label="Project setup steps">${stepsHtml}</div>
          ${h.button('Start guided setup', 'guided-start')}
        </section>
        ${hw ? window.TS.machine.machineSense(hw, window.TS.machine.state.preflight)
          : `<section class="card"><div class="label">Your computer</div>
             <p class="muted">${hwError ? `Couldn't check this computer yet (${h.esc(hwError)}).` : `${h.dotMatrix('think', 'Checking this computer')}Checking this computer…`}</p>
             ${hwError ? h.button('Restart local backend', 'backend-retry') : ''}</section>`}
        <section class="card span-12" id="projects-history">
          <div class="card-head"><div><div class="label">Projects on this computer</div><h2>Your projects</h2></div><span class="pill">Stored locally</span></div>
          <p class="muted">${h.dotMatrix('wave', 'Loading project history')}Loading your project history…</p>
        </section>
      </div>
    </div>`;
    h.finishRender(view);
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
      Promise.resolve(loading).then(reloadHistory, reloadHistory);
    } else if (historyHost) {
      historyHost.innerHTML = '<p class="muted">Project history is unavailable in this build.</p>';
    }
  }

  // Evaluation is rendered by evaluation.js (real compare + scoring).

  // Library is rendered by library.js (real saved runs + exports).

  window.TS.screens = { renderProjects, nextStepState };
})();
