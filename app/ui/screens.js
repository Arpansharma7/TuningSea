'use strict';
/* screens.js — Projects home and Library.
 * Projects uses the original markup (page-head, hero wordmark card, Next
 * step card, machine card, project rows) with real step state; the project
 * list itself is sample data (no projects backend yet) and is badged.
 * Evaluation lives in evaluation.js (real compare + scoring).
 * Library is still unbuilt sample layout, visibly badged.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  function nextStepState() {
    const hasData = Boolean(window.TS.data.state.result);
    const hasModel = Boolean(window.TS.models.installedRepo());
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
    const sample = h.sample();
    const projects = sample.projects || [];
    view.innerHTML = `<div class="page">
      ${h.pageHead('Your workspace', 'Projects', 'Build, train, evaluate, and keep every local model version together.', h.comingSoonButton('New project'))}
      <div class="grid">
        <section class="card span-12 hero-panel hero-wordmark-card">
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
             <p class="muted">${hwError ? `Couldn't check this computer yet (${h.esc(hwError)}).` : 'Checking this computer…'}</p>
             ${hwError ? h.button('Restart local backend', 'backend-retry') : ''}</section>`}
        <section class="card span-12">
          <div class="card-head"><div><div class="label">Projects on this computer</div><h2>Sample projects</h2></div><span>${h.sampleBadge()} <span class="pill">Stored locally</span></span></div>
          <p class="meta">Sample data — projects are not stored in TuningSea yet. The guided path above works with real data today.</p>
          ${projects.map((p) => `<div class="project-row">
            <div><div class="item-title">${h.esc(p.name)}</div><div class="muted">${h.esc(p.goal)}</div><div class="meta">${h.esc(p.model)} / ${h.esc(p.data)}</div></div>
            <div><span class="status ${h.statusClass(p.status)}">${h.esc(h.statusText(p.status))}</span><div class="meta">Updated ${h.esc(String(p.updated).toLowerCase())}</div></div>
            <div>${h.meter(p.status === 'COMPLETE' ? 100 : p.status === 'READY TO TRAIN' ? 72 : 38, true, `${p.name} progress`)}<div class="meta">${p.status === 'COMPLETE' ? 'Done · 100%' : p.status === 'READY TO TRAIN' ? 'Ready to train · 72%' : 'Review data · 38%'}</div></div>
            ${h.comingSoonButton('Open', 'ghost small')}
          </div>`).join('')}
        </section>
      </div>
    </div>`;
    h.finishRender(view);
  }

  // Evaluation is rendered by evaluation.js (real compare + scoring).

  function renderLibrary() {
    const view = h.$('#view');
    if (!view) return;
    const lib = h.sample().library || {};
    const items = lib.items || [];
    view.innerHTML = `<div class="page">
      ${h.pageHead('Saved models', 'Library', 'Use completed model versions locally, evaluate them, or export them to another tool.')}
      <div class="grid">
        <section class="card span-12">
          <div class="card-head"><div><div class="label">Saved versions</div></div>${h.sampleBadge()}</div>
          ${items.map((it) => `<div class="library-row">
            <div><div class="item-title">${h.esc(it.title)}</div><div class="meta">${h.esc(it.meta)}</div></div>
            <div>${h.esc(it.size)}</div>
            <div><span class="status ${it.status === 'COMPLETE' ? 'complete' : ''}">${h.esc(h.statusText(it.status))}</span>${it.statusCopy ? `<div class="meta">${h.esc(it.statusCopy)}</div>` : ''}</div>
            ${h.comingSoonButton(it.action || 'Open', 'small')}
          </div>`).join('')}
        </section>
        ${lib.chat ? `<section class="card span-8"><div class="card-head"><div><div class="label">${h.esc(lib.chat.title)}</div></div>${h.sampleBadge()}</div><div class="response">${h.esc(lib.chat.greeting)}</div><div class="field" style="margin-top:10px"><label for="library-message">Test message</label><input id="library-message" placeholder="Ask the model a question" disabled></div></section>` : ''}
        <section class="card"><div class="card-head"><div><div class="label">Export formats</div></div>${h.sampleBadge()}</div><p class="muted">Choose where or how you want to use this model.</p><div class="export-options">${(lib.exportFormats || []).map((f) => `<button class="export-option" type="button" disabled title="Coming soon"><strong>${h.esc(f.name)}</strong><span>${h.esc(f.copy)} · Coming soon</span></button>`).join('')}</div></section>
      </div>
      <p class="meta">Sample data — the library is not built yet. Items above show the intended layout only.</p>
    </div>`;
    h.finishRender(view);
  }

  window.TS.screens = { renderProjects, renderLibrary, nextStepState };
})();
