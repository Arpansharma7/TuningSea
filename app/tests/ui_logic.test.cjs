'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = path.resolve(__dirname, '..');
const UI = path.join(APP, 'ui');

function escText(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function makeH(elements) {
  return {
    GB: 1024 ** 3,
    gb: (n) => String(n),
    esc: escText,
    simple: () => ({
      trainWorking: 'Working',
      trainMinutesLeft: '{n} minutes left',
      trainPause: 'Pause',
      trainResume: 'Continue training',
      trainTryIt: 'Try it',
      errorsTitle: 'Something went wrong',
      errorRetry: 'Try again',
    }),
    $: (selector) => elements[selector] || null,
    $$: () => [],
    openModal: () => {},
    closeModal: () => {},
    button: (text, action, type = '', disabled = false) =>
      `<button data-action="${escText(action)}" ${disabled ? 'disabled' : ''}>${escText(text)}</button>`,
    iconButton: (label, action, iconName, type = '', disabled = false) =>
      `<button class="button icon-btn ${escText(type)}" data-action="${escText(action)}" type="button" aria-label="${escText(label)}" ${disabled ? 'disabled' : ''}></button>`,
    iconTextButton: (label, action, iconName, type = '', disabled = false) =>
      `<button class="button ${escText(type)}" data-action="${escText(action)}" type="button" ${disabled ? 'disabled' : ''}>${escText(label)}</button>`,
    iconSvg: () => '',
    meter: (v, tone, label, opts) => `<meter${opts && opts.ticks ? ' data-ticks="1"' : ''}></meter>`,
    chart: () => '<chart></chart>',
    info: (label) => String(label || ''),
    segmented: (options, value, actionFor) => `<div class="segmented">${(options||[]).map((o)=>`<button type="button" data-action="${escText(o.action || (typeof actionFor==='function'?actionFor(o.value):''))}" aria-pressed="${String(o.value)===String(value)}">${escText(o.label||o.value)}</button>`).join('')}</div>`,
    statusPill: (text) => `<span class="status-pill">${escText(text)}</span>`,
    stepper: (steps) => `<ol class="stepper">${(steps||[]).map((s)=>`<li class="stepper-step is-${escText(s.state||'upcoming')}"><span class="stepper-label">${escText(s.label||'')}</span></li>`).join('')}</ol>`,
    menu: (label, itemsHtml) => `<div class="menu-wrap" data-menu><button type="button" class="menu-trigger" data-action="menu-toggle">${escText(label)}</button><div class="menu" role="menu" hidden>${itemsHtml}</div></div>`,
    menuItem: (label, action) => `<button type="button" class="menu-item" role="menuitem" data-action="${escText(action)}">${escText(label)}</button>`,
    emptyState: (title, copy, actionHtml = '') => `<div class="empty-state"><div><h3>${escText(title)}</h3><p>${escText(copy || '')}</p>${actionHtml || ''}</div></div>`,
    loadErrorCard: (copy) => `<div class="error-card" role="alert"><p>${escText(copy || '')}</p><button class="button small" data-action="screen-reload" type="button">Try again</button></div>`,
    loadingCard: () => '<section class="card span-12"><p class="muted">Loading...</p></section>',
    loadingCopy: () => 'Loading...',
    dotMatrix: () => '',
    runName: () => '',
    pageHead: (a, b, c) => `<h1>${escText(b || a)}</h1>`,
    bumpGeneration: () => 1,
    isStale: () => false,
    finishRender: () => {},
    toast: () => {},
    statusText: (s) => String(s || ''),
  };
}

function fakeDomNode(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    id: '', className: '', innerHTML: '', hidden: false,
    attrs: {}, parent: null, children: [],
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
    appendChild(child) { child.parent = this; this.children.push(child); return child; },
    remove() {
      if (this.parent) {
        this.parent.children = this.parent.children.filter((c) => c !== this);
        this.parent = null;
      }
    },
  };
}

function loadUiModule(file, { api = {}, elements = {}, extraTs = {} } = {}) {
  const timers = [];
  const handlers = {};
  let consumed = new Set();
  const fakeSetTimeout = (cb, delay) => {
    const entry = { id: timers.length + 1, cb, delay, cleared: false };
    timers.push(entry);
    return entry.id;
  };
  const fakeClearTimeout = (id) => {
    const entry = timers.find((t) => t.id === id);
    if (entry) entry.cleared = true;
  };
  const windowObj = {
    TS: {
      h: makeH(elements),
      api,
      machine: { state: { hardware: null } },
      models: {
        ensureDownloadStatus: async () => {},
        installedRepo: () => 'org/model',
        goalOverrides: () => ({}),
        selectedGoalId: () => 'answer',
      },
      data: { datasetStem: () => 'stem', state: { result: null } },
      projects: { activeId: () => null, activeProject: () => null },
      shell: { render: () => {}, currentRoute: () => 'runs', navigate: () => {} },
      ...extraTs,
    },
    addEventListener: (type, cb) => { (handlers['window:' + type] = handlers['window:' + type] || []).push(cb); },
    removeEventListener: () => {},
    location: { href: '' },
    scrollTo: () => {},
  };
  const sandbox = {
    window: windowObj,
    document: {
      addEventListener: (type, cb) => { handlers[type] = cb; },
      documentElement: { dataset: {}, classList: { add() {}, remove() {}, toggle() {} } },
      body: fakeDomNode('body'),
      createElement: (tag) => fakeDomNode(tag),
      getElementById: () => null,
      querySelector: () => null,
    },
    console,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(UI, file), 'utf8'), sandbox, { filename: file });
  async function runNextTimer() {
    const entry = [...timers].reverse().find((t) => !t.cleared && !consumed.has(t.id));
    assert.ok(entry, 'expected a pending poll timer');
    consumed.add(entry.id);
    await entry.cb();
    return entry;
  }
  function pendingTimers() {
    return timers.filter((t) => !t.cleared && !consumed.has(t.id));
  }
  return { TS: windowObj.TS, timers, handlers, runNextTimer, pendingTimers, elements, doc: sandbox.document };
}

function fakeJob(status, extra = {}) {
  return {
    id: 7,
    status,
    current_step: 1,
    total_steps: 10,
    losses: [],
    preset: { cutoff_len: 512, learning_rate: 0.00005, epochs: 1 },
    repo_id: 'org/model',
    dataset_stem: 'stem',
    quantization: '4bit',
    output_dir: '/tmp/runs/7/output',
    has_checkpoint: false,
    resumable: false,
    log_tail: [],
    ...extra,
  };
}

async function runTrainingSequence(statuses) {
  let index = 0;
  const elements = {
    '#train-panel': { innerHTML: '' },
    '#runs-job-panel': { innerHTML: '' },
  };
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    trainingJobs: async () => ({ status: 200, data: { jobs: [{ id: 7 }] } }),
    trainingJob: async () => {
      const status = statuses[Math.min(index, statuses.length - 1)];
      index += 1;
      return { status: 200, data: fakeJob(status) };
    },
    setPowerSave: async () => {},
  };
  const loaded = loadUiModule('training.js', { api, elements });
  loaded.TS.training.poll();
  const snapshots = [];
  for (let i = 0; i < statuses.length; i += 1) {
    await loaded.runNextTimer();
    snapshots.push({
      status: statuses[i],
      guided: elements['#train-panel'].innerHTML,
      runs: elements['#runs-job-panel'].innerHTML,
      pending: loaded.pendingTimers().length,
      jobStatus: loaded.TS.training.state.job && loaded.TS.training.state.job.status,
    });
  }
  return { ...loaded, snapshots, elements };
}

test('AUDIT-01: poll continues through stopping until paused', async () => {
  const { snapshots } = await runTrainingSequence(['running', 'stopping', 'paused']);
  assert.equal(snapshots[0].pending, 1, 'running schedules another poll');
  assert.match(snapshots[1].guided, /Stopping/, 'Guided panel names the stopping state');
  assert.match(snapshots[1].runs, /Stopping/, 'Runs panel names the stopping state');
  assert.doesNotMatch(snapshots[1].runs, /Paused — ready to resume/, 'stopping is not presented as paused');
  assert.equal(snapshots[1].pending, 1, 'stopping schedules another poll');
  assert.equal(snapshots[2].pending, 0, 'paused is terminal for polling');
});

test('AUDIT-01: poll continues through stopping until completed', async () => {
  const { snapshots } = await runTrainingSequence(['running', 'stopping', 'completed']);
  assert.equal(snapshots[1].pending, 1, 'stopping schedules another poll');
  assert.equal(snapshots[2].pending, 0, 'completed stops polling');
  assert.match(snapshots[2].guided, /Try it/, 'completed offers Try it');
});

test('AUDIT-01: poll continues through stopping until failed', async () => {
  const { snapshots } = await runTrainingSequence(['running', 'stopping', 'failed']);
  assert.equal(snapshots[1].pending, 1, 'stopping schedules another poll');
  assert.equal(snapshots[2].pending, 0, 'failed stops polling');
});

test('HARDEN: run-error diagnostics help is reachable in Guided (Simple) mode', () => {
  const run = fakeJob('failed', {
    has_checkpoint: true,
    resumable: false,
    error_plain: 'Training ran out of graphics memory. Your saved progress is safe.',
    error_detail: 'RuntimeError: CUDA out of memory',
  });
  const render = (mode) => {
    const loaded = loadUiModule('history.js', {
      api: { available: () => true },
      extraTs: { guided: { state: { mode } } },
    });
    return loaded.TS.history.renderRunDetailHtml(run);
  };
  const simple = render('simple');
  // The Diagnostics panel only renders in Advanced Settings, so Simple mode
  // must say how to get there and offer the jump - no dead end.
  assert.match(simple, /save a diagnostics bundle from Settings/, 'names the destination');
  assert.match(simple, /switch to Advanced/i, 'says the panel needs Advanced mode');
  assert.match(simple, /data-route="settings"/, 'one click to Settings');
  const advanced = render('advanced');
  assert.match(advanced, /save a diagnostics bundle from Settings/);
  assert.doesNotMatch(advanced, /switch to Advanced/i, 'Advanced mode needs no extra step');
  assert.match(advanced, /data-route="settings"/);
});

test('HARDEN: history detail never shows internal error codes or raw exception details to the user', () => {
  const loaded = loadUiModule('history.js', { api: { available: () => true } });
  const html = loaded.TS.history.renderRunDetailHtml(fakeJob('failed', {
    has_checkpoint: true,
    resumable: false,
    error_code: 'out_of_memory',
    error_plain: 'Training ran out of graphics memory. Your saved progress is safe.',
    error_detail: 'RuntimeError: CUDA out of memory',
  }));
  assert.match(html, /Training ran out of graphics memory/);
  assert.match(html, /save a diagnostics bundle from Settings/);
  assert.match(html, /data-action="history-copy-error"/);
  assert.match(html, /Copy technical details/);
  assert.doesNotMatch(html, /out_of_memory/);
  assert.doesNotMatch(html, /RuntimeError/);
  assert.doesNotMatch(html, /CUDA out of memory/);
  assert.doesNotMatch(html, /<pre/);
});

test('HARDEN: render() crash shows recovery and Reload this screen restores working screen', () => {
  const view = { innerHTML: '' };
  const toasts = [];
  const elements = { '#view': view };
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    onEvent: () => null,
    getSettings: async () => ({ status: 200, data: { mode: 'simple' } }),
    restartBackend: async () => ({ status: 200 }),
  };
  let shouldThrow = true;
  const extraTs = {
    screens: { renderProjects: () => { if (shouldThrow) throw new Error('boom'); view.innerHTML = '<div id="projects-ok">ok</div>'; } },
    guided: { state: { step: 'computer' }, renderGuided: () => {}, entryStep: () => 'computer' },
    data: { renderScreen: () => {} },
    models: { renderScreen: () => {} },
    training: { renderScreen: () => {}, state: { job: null, jobs: [] } },
    evaluation: { renderScreen: () => {} },
    library: { renderScreen: () => {} },
    settings: { renderSettings: () => {}, invalidate: () => {}, maybeShowFirstRun: () => {}, cacheFrom: (d) => d },
    machine: { invalidateAll: () => {}, retryBackend: async () => ({ status: 200 }), state: { hardware: null }, ensureHealth: async () => ({}) },
  };
  const loaded = loadUiModule('app.js', { api, elements, extraTs });
  const shell = loaded.TS.shell;
  loaded.TS.h.toast = (msg) => { toasts.push(String(msg)); };

  // (i) render throws -> recovery card shown, no throw escapes, no re-throw loop
  assert.doesNotThrow(() => shell.render('projects'));
  assert.match(view.innerHTML, /Something went wrong showing this screen/);
  assert.match(view.innerHTML, /data-action="screen-reload"/);
  assert.match(view.innerHTML, /Reload this screen/);

  // (ii) reset offending state, then use the Reload action -> working screen
  shouldThrow = false;
  const click = loaded.handlers['click'];
  assert.equal(typeof click, 'function', 'click handler registered');
  assert.doesNotThrow(() => click({
    target: {
      closest: (sel) => {
        if (sel === '[data-action]') return { dataset: { action: 'screen-reload' } };
        if (sel === '[data-route]') return null;
        return null;
      },
    },
  }));
  assert.match(view.innerHTML, /projects-ok/);
  assert.doesNotMatch(view.innerHTML, /Something went wrong showing this screen/);
});

test('AUDIT-01: history detail for a stopping run offers no resume/start/open actions', () => {
  const loaded = loadUiModule('history.js', { api: { available: () => true } });
  const html = loaded.TS.history.renderRunDetailHtml(fakeJob('stopping', { has_checkpoint: true, resumable: false }));
  assert.match(html, /stopping/i, 'history detail shows the stopping status (humanized pill label)');
  assert.doesNotMatch(html, /Resume training|Start again|Open in Library|Open in Evaluation/, 'stopping is not actionable yet');
});

test('AUDIT-03: failed OOM panel offers Resume and one-click lighter setting', () => {
  const api = { available: () => true, startTraining: async () => ({ status: 200, data: fakeJob('running') }) };
  const loaded = loadUiModule('training.js', { api, elements: {} });
  const job = fakeJob('failed', {
    error_code: 'out_of_memory',
    error_plain: 'Training ran out of graphics memory. Your saved progress is safe.',
    has_checkpoint: true,
    resumable: true,
    tier: 'medium',
    project_id: 3,
    lower_preset_offer: { tier: 'low', preset: { cutoff_len: 256 } },
  });
  loaded.TS.training.state.job = job;
  const guided = loaded.TS.training.panelHtml();
  assert.match(guided, /Try a lighter setting/);
  assert.match(guided, /data-action="train-start-lighter"/);
  assert.match(guided, />Resume</);
  assert.match(guided, /data-action="train-resume"/);
  assert.doesNotMatch(guided, /data-action="train-start"/, 'failed recovery must not silently start fresh at the same setting');

  const runs = loaded.TS.training.runsJobHtml(job);
  assert.match(runs, /Try a lighter setting/);
  assert.match(runs, /Resume training/);
});

test('AUDIT-03: lighter start uses the offered tier for the failed run', async () => {
  let payload = null;
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    startTraining: async (body) => {
      payload = body;
      return { status: 200, data: fakeJob('running', { tier: 'low' }) };
    },
    setPowerSave: async () => {},
  };
  const loaded = loadUiModule('training.js', { api, elements: {} });
  loaded.TS.training.state.job = fakeJob('failed', {
    error_code: 'out_of_memory',
    has_checkpoint: true,
    resumable: true,
    tier: 'medium',
    project_id: 3,
    repo_id: 'org/model',
    dataset_stem: 'stem',
    lower_preset_offer: { tier: 'low', preset: { cutoff_len: 256 } },
  });
  await loaded.TS.training.startLighter();
  assert.equal(payload.tier, 'low');
  assert.equal(payload.repo_id, 'org/model');
  assert.equal(payload.dataset_stem, 'stem');
  assert.equal(payload.project_id, 3);
  assert.equal(payload.goal, undefined, 'lighter start uses the offered preset tier, not the Guided goal preset');
});

test('AUDIT-02: history Start again stashes the run preset and navigates to Runs', () => {
  const navigated = [];
  const trainingState = { job: fakeJob('failed') };
  const loaded = loadUiModule('history.js', {
    api: { available: () => true },
    extraTs: {
      training: { state: trainingState },
      shell: { navigate: (route) => navigated.push(route), currentRoute: () => 'projects', render: () => {} },
    },
  });
  const run = fakeJob('failed', {
    id: 11,
    repo_id: 'org/model',
    dataset_stem: 'support',
    tier: 'medium',
    quantization: '8bit',
    project_id: 3,
    has_checkpoint: false,
    resumable: false,
  });
  loaded.TS.history.state.detail = run;
  loaded.TS.history.state.runs = [run];
  const out = loaded.TS.history.startAgain(11);
  assert.equal(out && out.id, 11);
  assert.deepEqual(navigated, ['runs']);
  assert.deepEqual(JSON.parse(JSON.stringify(trainingState.startAgain)), {
    repo_id: 'org/model',
    dataset_stem: 'support',
    tier: 'medium',
    quantization: '8bit',
    project_id: 3,
  });
});

test('AUDIT-02: Runs form applies the Start again preset including project', () => {
  const elements = {
    '#train-project': { value: '' },
    '#train-repo': { value: '' },
    '#train-stem': { value: '' },
    '#train-tier': { value: 'low' },
    '#train-quant': { value: '4bit' },
  };
  const loaded = loadUiModule('training.js', { api: { available: () => true }, elements });
  loaded.TS.training.state.startAgain = {
    repo_id: 'org/model',
    dataset_stem: 'support',
    tier: 'medium',
    quantization: '8bit',
    project_id: 3,
  };
  loaded.TS.training.applyStartAgainForm();
  assert.equal(elements['#train-project'].value, '3');
  assert.equal(elements['#train-repo'].value, 'org/model');
  assert.equal(elements['#train-stem'].value, 'support');
  assert.equal(elements['#train-tier'].value, 'medium');
  assert.equal(elements['#train-quant'].value, '8bit');
  assert.equal(loaded.TS.training.state.startAgain, null, 'preset is consumed once applied');

  const appSrc = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  assert.ok(!appSrc.includes("navigate('training')"), 'Start again must not navigate to a non-route');
  assert.ok(appSrc.includes('history.startAgain'), 'app dispatch routes Start again through history');
});

test('AUDIT-06: estimate refresh reads the Advanced form values including quantization', async () => {
  const calls = [];
  const elements = {
    '#train-repo': { value: 'org/model' },
    '#train-stem': { value: 'support' },
    '#train-tier': { value: 'medium' },
    '#train-quant': { value: '8bit' },
    '#train-estimate': { innerHTML: '' },
  };
  const api = {
    available: () => true,
    trainingEstimate: async (payload) => {
      calls.push(payload);
      return { status: 200, data: { total_steps: 42, estimated_minutes: 9, large: false, message: 'About 42 steps' } };
    },
  };
  const loaded = loadUiModule('training.js', { api, elements });
  await loaded.TS.training.refreshEstimateFromDom();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].repo_id, 'org/model');
  assert.equal(calls[0].dataset_stem, 'support');
  assert.equal(calls[0].tier, 'medium');
  assert.equal(calls[0].overrides.quantization, '8bit');
  assert.match(elements['#train-estimate'].innerHTML, /42 steps/);

  elements['#train-tier'].value = 'low';
  elements['#train-quant'].value = '4bit';
  await loaded.TS.training.refreshEstimateFromDom();
  assert.equal(calls.length, 2, 'changing tier/quantization must not reuse the stale estimate');
  assert.equal(calls[1].tier, 'low');
  assert.equal(calls[1].overrides.quantization, '4bit');

  const appSrc = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  assert.ok(appSrc.includes('refreshEstimateFromDom'), 'change/input dispatch refreshes the estimate');
  assert.ok(appSrc.includes('train-tier') && appSrc.includes('train-quant'), 'tier and quantization changes are wired');
});

test('AUDIT-12: first-run wizard is re-checked after an initial settings failure', async () => {
  const responses = [
    { status: 500, data: { error: { message: 'backend not ready' } } },
    { status: 200, data: { mode: 'simple', storage_location_chosen: false, data_directory: 'D:\\\\TuningSea' } },
  ];
  let getCalls = 0;
  const shown = [];
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data && res.data.mode),
    getSettings: async () => {
      const res = responses[Math.min(getCalls, responses.length - 1)];
      getCalls += 1;
      return res;
    },
  };
  const loaded = loadUiModule('app.js', {
    api,
    extraTs: {
      guided: { state: { mode: 'simple' } },
      settings: {
        state: {},
        cacheFrom: (data) => ({ data_directory: data.data_directory }),
        maybeShowFirstRun: (data) => shown.push(data),
        invalidate: () => {},
      },
    },
  });
  assert.equal(typeof loaded.TS.shell.checkFirstRunWizard, 'function');
  assert.equal(await loaded.TS.shell.checkFirstRunWizard(), null, 'failed first load does not mark the wizard checked');
  assert.equal(shown.length, 0);
  const data = await loaded.TS.shell.checkFirstRunWizard();
  assert.equal(data && data.storage_location_chosen, false);
  // The wizard is shown via a 400ms timer in app.js; run the pending timer.
  await loaded.runNextTimer();
  assert.equal(shown.length, 1, 'wizard shown once settings finally load');
  await loaded.TS.shell.checkFirstRunWizard();
  assert.equal(getCalls, 2, 'once checked, later re-checks are no-ops');
});

test('AUDIT-11: storage copy states exactly what moves and what stays', () => {
  const settingsSrc = fs.readFileSync(path.join(UI, 'settings.js'), 'utf8');
  assert.ok(!settingsSrc.includes('move everything (including those)'), 'no blanket move-everything claim');
  assert.ok(!settingsSrc.includes('Move everything to'), 'confirm dialog must not promise a whole-root move');
  assert.ok(settingsSrc.includes('Moves the app data folder'), 'separated-root case is called out');
  assert.ok(settingsSrc.includes('stays where it is'), 'what stays behind is named');

  const debt = fs.readFileSync(path.join(APP, '..', 'docs', 'TECHNICAL_DEBT.md'), 'utf8');
  assert.ok(debt.includes('TD-20'), 'two-root move is tracked');
  assert.ok(/two-root/i.test(debt), 'debt item names the two-root move');
});

test('backups: storage panel shows Database backups line, note and delete state', () => {
  const loaded = loadUiModule('settings.js', { api: { available: () => true, ok: () => false } });
  const newest = { name: 'ts_backend.db.pre-v5-20260202T000000Z.bak', bytes: 200, modified_at: '2026-02-02T00:00:00+00:00' };
  const oldest = { name: 'ts_backend.db.pre-v5-20260101T000000Z.bak', bytes: 100, modified_at: '2026-01-01T00:00:00+00:00' };
  loaded.TS.settings.state.storage = {
    managed_root: '/data', data_directory: '/data', total_bytes: 300, disk: {},
    categories: {
      database: {
        label: 'App database and settings', path: '/data/ts_backend.db', bytes: 300,
        backups: { count: 2, total_bytes: 300, files: [newest, oldest] },
      },
    },
    models: [], runs: [], exports: [],
  };
  let html = loaded.TS.settings.storagePanelHtml();
  assert.ok(html.includes('Database backups'), 'backups line title');
  assert.ok(html.includes('2 backups'), 'backup count shown');
  assert.ok(html.includes('saved test answers'), 'test-answers note shown');
  assert.ok(html.includes('kept until you delete'), 'no-automatic-deletion note shown');
  assert.ok(/data-action="storage-delete-old-backups"(?![^>]*disabled)/.test(html), 'delete enabled with 2 backups');

  loaded.TS.settings.state.storage.categories.database.backups = { count: 1, total_bytes: 200, files: [newest] };
  html = loaded.TS.settings.storagePanelHtml();
  assert.ok(html.includes('1 backup'), 'single backup count shown');
  assert.ok(/data-action="storage-delete-old-backups"[^>]*disabled/.test(html), 'delete disabled when only the newest backup exists');
});

test('backups: confirm dialog lists exact sizes to delete and keeps the newest', async () => {
  let deleted = 0;
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    deleteOldBackups: async () => {
      deleted += 1;
      return { status: 200, data: { deleted_count: 1, freed_bytes: 100, kept: 'ts_backend.db.pre-v5-20260202T000000Z.bak' } };
    },
  };
  const loaded = loadUiModule('settings.js', { api });
  let modalHtml = '';
  loaded.TS.h.openModal = (html) => { modalHtml = html; };
  loaded.TS.h.closeModal = () => {};
  loaded.TS.settings.state.storage = {
    managed_root: '/data', data_directory: '/data', total_bytes: 300, disk: {},
    categories: {
      database: {
        label: 'App database and settings', path: '/data/ts_backend.db', bytes: 300,
        backups: {
          count: 2, total_bytes: 300,
          files: [
            { name: 'ts_backend.db.pre-v5-20260202T000000Z.bak', bytes: 200, modified_at: '2026-02-02T00:00:00+00:00' },
            { name: 'ts_backend.db.pre-v5-20260101T000000Z.bak', bytes: 100, modified_at: '2026-01-01T00:00:00+00:00' },
          ],
        },
      },
    },
    models: [], runs: [], exports: [],
  };
  loaded.TS.settings.confirmDeleteOldBackups();
  assert.ok(modalHtml.includes('ts_backend.db.pre-v5-20260101T000000Z.bak'), 'old backup listed for deletion');
  assert.ok(modalHtml.includes('100 bytes'), 'exact size of the backup to delete is shown');
  assert.ok(modalHtml.includes('is kept'), 'newest backup is named as kept');
  assert.ok(modalHtml.includes('data-action="storage-delete-old-backups-confirm"'), 'confirm action present');

  await loaded.TS.settings.doDeleteOldBackups();
  assert.equal(deleted, 1, 'confirm calls the delete-old-backups API once');
});

function loadModelsForSelection({ active = null, detail = null, trainingJob = null, recommendation = null } = {}) {
  const loaded = loadUiModule('models.js', {
    api: { available: () => true },
    extraTs: {
      projects: {
        state: { detail },
        activeProject: () => active,
        activeId: () => (active ? active.id : null),
      },
      training: { state: { job: trainingJob } },
    },
  });
  loaded.TS.models.state.catalog = [{ id: 'b/model' }, { id: 'a/model' }, { id: 'c/model' }];
  loaded.TS.models.state.download = {
    installed: {
      'a/model': { downloaded: true },
      'b/model': { downloaded: true },
      'c/model': { downloaded: false },
    },
  };
  loaded.TS.models.state.recommendation = recommendation;
  return loaded;
}

test('AUDIT-10: active project last-run model wins when still downloaded', () => {
  const loaded = loadModelsForSelection({
    active: { id: 3, models: ['b/model'] },
    detail: { id: 3, runs: [{ repo_id: 'a/model' }] },
    trainingJob: { project_id: 9, repo_id: 'b/model' },
    recommendation: { model: { id: 'b/model' } },
  });
  assert.equal(loaded.TS.models.selectedModelId(), 'a/model');
});

test('AUDIT-10: recommendation wins over first downloaded when no active-project run', () => {
  const loaded = loadModelsForSelection({ recommendation: { model: { id: 'a/model' } } });
  assert.equal(loaded.TS.models.selectedModelId(), 'a/model');
});

test('AUDIT-10: undownloaded last-run/recommendation falls back to first downloaded', () => {
  const loaded = loadModelsForSelection({
    active: { id: 3, models: ['c/model'] },
    detail: { id: 3, runs: [{ repo_id: 'c/model' }] },
    recommendation: { model: { id: 'c/model' } },
  });
  assert.equal(loaded.TS.models.selectedModelId(), 'b/model', 'catalog-first downloaded');
});

test('AUDIT-10: Guided and Advanced training paths use selectedModelId', () => {
  const trainingSrc = fs.readFileSync(path.join(UI, 'training.js'), 'utf8');
  const guidedSrc = fs.readFileSync(path.join(UI, 'guided.js'), 'utf8');
  const screensSrc = fs.readFileSync(path.join(UI, 'screens.js'), 'utf8');
  assert.ok(!trainingSrc.includes('installedRepo()'), 'training must not pick its own model');
  assert.ok(!guidedSrc.includes('installedRepo()'), 'guided must not pick its own model');
  assert.ok(!screensSrc.includes('installedRepo()'), 'projects next-step must not pick its own model');
  assert.ok(trainingSrc.includes('selectedModelId()'), 'training uses the shared selection');
  assert.ok(trainingSrc.includes('firstDownloaded') === false, 'advanced render drops its private first-downloaded pick');
});

test('AUDIT-04: training poll does not update a never-rendered panel', () => {
  const trainingSrc = fs.readFileSync(path.join(UI, 'training.js'), 'utf8');
  assert.ok(!trainingSrc.includes('adv-train-panel'), 'no dead panel query remains');
  assert.ok(!trainingSrc.includes('advancedJobHtml'), 'unused advanced renderer removed with its panel');
});

test('AUDIT-05: no orphan guided-goto-runs handler remains', () => {
  const appSrc = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  assert.ok(!appSrc.includes('guided-goto-runs'), 'handler with no emitter removed');
});

test('AUDIT-08: re-selecting the selected library model clears nothing and does not re-render', () => {
  let renders = 0;
  const libraryState = { selectedRunId: 7, chatResult: { answer: 'keep me' }, error: 'keep-error', chatPrompt: 'typed' };
  const loaded = loadUiModule('app.js', {
    api: { available: () => true, ok: () => false, getSettings: async () => null },
    extraTs: {
      library: { state: libraryState },
      screens: { renderProjects: () => { renders += 1; } },
    },
  });
  const el = { dataset: { action: 'library-select:7' } };
  loaded.handlers.click({ target: { closest: (sel) => (sel === '[data-action]' ? el : null) } });
  assert.equal(libraryState.chatResult && libraryState.chatResult.answer, 'keep me');
  assert.equal(libraryState.error, 'keep-error');
  assert.equal(renders, 0, 'same-selection click must not re-render');
});

test('AUDIT-08: active Selected button renders disabled', () => {
  const librarySrc = fs.readFileSync(path.join(UI, 'library.js'), 'utf8');
  assert.ok(librarySrc.includes("i.run_id === state.selectedRunId ? 'In use' : 'Ask'"), 'selected label present');
  assert.ok(/selectedRunId[^)]*,\s*true\)/.test(librarySrc) || librarySrc.includes('state.selectedRunId)'), 'selected button passes a disabled flag');
});

test('AUDIT-09: spike-training chain and dead sample() helper are removed', () => {
  const preload = fs.readFileSync(path.join(APP, 'preload.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(APP, 'main.cjs'), 'utf8');
  const backendApp = fs.readFileSync(path.join(APP, 'ts_backend', 'app.py'), 'utf8');
  const runtimeSetup = fs.readFileSync(path.join(APP, 'ts_backend', 'system', 'runtime_setup.py'), 'utf8');
  const helpersSrc = fs.readFileSync(path.join(UI, 'helpers.js'), 'utf8');
  assert.ok(!preload.includes('spikeTraining'), 'preload spike helper removed');
  assert.ok(!mainSrc.includes('/v1/system/runtime/spike-training'), 'main allowlist entry removed');
  assert.ok(!backendApp.includes('spike-training') && !backendApp.includes('run_spike_training'), 'backend spike route removed');
  assert.ok(!runtimeSetup.includes('def run_spike_training'), 'spike runner removed');
  assert.ok(!runtimeSetup.includes('def _spike_yaml'), 'spike yaml helper removed');
  assert.ok(runtimeSetup.includes('def _build_tiny_stage'), 'tiny stage builder kept for the smoke proof');
  assert.ok(!helpersSrc.includes('function sample()'), 'dead sample() helper removed');
  assert.ok(!helpersSrc.includes('sampleBadge'), 'sample badge helper removed with the Sample concept (R-049)');
  assert.ok(!fs.existsSync(path.join(UI, 'sample-data.js')), 'dead sample-data.js plumbing removed (TD-05)');
  assert.ok(!fs.readFileSync(path.join(UI, 'index.html'), 'utf8').includes('sample-data.js'), 'sample-data script tag removed');
});

test('CTL-FRAME-01: full-bleed frame (page-pad token, no centred shell, hero clamp, tools in page head)', () => {
  const css = fs.readFileSync(path.join(UI, 'styles.css'), 'utf8');
  const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
  const helpersSrc = fs.readFileSync(path.join(UI, 'helpers.js'), 'utf8');
  assert.ok(css.includes('--page-pad: clamp(16px, 2vw, 32px)'), 'page-pad token defined');
  assert.ok(!/\.app-shell\s*\{[^}]*max-width:\s*calc\(88px/.test(css), 'centred max-width shell rule removed (not overridden)');
  assert.ok(!css.includes('max-width: var(--content-advanced)'), 'centred .page cap removed');
  assert.ok(css.includes('height: clamp(196px, 26vh, 320px)'), 'hero height clamp present');
  assert.ok(css.includes('grid-template-columns: var(--sidebar-w) minmax(0, 1fr)'), 'sidebar/main fr grid present');
  assert.ok(!html.includes('class="titlebar"'), 'separate header row removed from index.html');
  assert.ok(html.indexOf('class="brand"') > html.indexOf('class="sidebar"'), 'brand lives at the top of the sidebar');
  assert.ok(helpersSrc.includes('page-head-tools'), 'pageHead renders the tools slot for the clock');
  assert.ok(!helpersSrc.includes('id="theme-toggle"'), 'theme toggle removed from page heads; it lives in Settings (R-061)');
  assert.ok(!html.includes('theme-toggle'), 'no theme toggle in index.html');
  assert.ok(helpersSrc.includes('syncPageTools'), 'fresh tools are theme-synced on render');
});

test('CTL-NAV-01: sidebar rests as an icon rail, opens on hover, and never blurs its siblings', () => {
  const css = fs.readFileSync(path.join(UI, 'styles.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  // The section-59 sibling blur stays for other groups (menus, segmented)...
  assert.ok(css.includes('filter: blur(1px)'), 'the sibling blur still exists outside the sidebar');
  // ...but is neutralized for the nav rail: our later, higher-specificity rule
  // must beat section 59's :has() selector (0,8,2) — hence .workspace + :not chain.
  assert.ok(
    /html\[data-theme\] \.workspace \.sidebar > \.nav-item:not\(:hover\):not\(:focus-visible\):not\(:?\.?active\)?[^{]*\{[^}]*filter: none;/s.test(css),
    'sidebar nav siblings get filter: none (the blur is removed just from the sidebar)'
  );
  // Rest state: a 64px icon rail with labels collapsed (desktop only).
  assert.ok(
    /html\[data-theme\] \.workspace \{\s*grid-template-columns: 64px minmax\(0, 1fr\);/.test(css),
    'the rail rests collapsed at 64px'
  );
  assert.ok(
    css.includes('html[data-theme] .sidebar .nav-item span { display: none;'),
    'labels are hidden while the rail rests'
  );
  // Open state: wider column, labels back, rows beside their icons.
  assert.ok(
    css.includes('html[data-theme].sidebar-expanded .workspace { grid-template-columns: 240px minmax(0, 1fr);'),
    'hovering opens the rail to 240px'
  );
  assert.ok(
    /html\[data-theme\]\.sidebar-expanded \.sidebar \.nav-item span \{\s*display: inline-block;/.test(css),
    'labels come back when the rail opens'
  );
  assert.ok(
    /html\[data-theme\]\.sidebar-expanded \.sidebar \.nav-item \{[^}]*flex-direction: row;/s.test(css),
    'open-state items lay out as icon + label rows'
  );
  // The width change is animated and motion-preference aware.
  assert.ok(css.includes('transition: grid-template-columns var(--motion-slow)'), 'the rail width animates');
  assert.ok(css.includes('@keyframes sidebar-label-in'), 'labels fade in');
  // JS mirrors the reference component's open/setOpen state and re-measures
  // the sliding nav pill because open-state rows change height.
  assert.ok(appSrc.includes("'sidebar-expanded'"), 'app.js toggles the expanded state');
  assert.ok(appSrc.includes('mouseenter') && appSrc.includes('mouseleave'), 'the rail opens on hover');
  assert.ok(/focusin[\s\S]*sidebar-expanded|sidebar-expanded[\s\S]*focusin/.test(appSrc), 'keyboard focus also opens the rail');
  assert.ok(/setSidebarOpen\([^)]*\)[\s\S]{0,120}syncNavPill\(\)/.test(appSrc), 'the nav pill re-measures when the rail opens');
});

test('AUDIT-01 gating: Evaluation completedRun skips stopping and failed runs', async () => {
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    trainingJobs: async () => ({
      status: 200,
      data: { jobs: [fakeJob('stopping'), fakeJob('failed'), fakeJob('completed', { id: 9 })] },
    }),
  };
  const loaded = loadUiModule('evaluation.js', { api });
  const run = await loaded.TS.evaluation.completedRun();
  assert.equal(run && run.id, 9);
});

test('CTL-PROJ-01: creating a project shows it even when another project detail is open', async () => {
  const elements = {
    '#project-name': { value: 'E2E Quiz', focus() {} },
    '#project-form-error': { textContent: '' },
    '#projects-history': { innerHTML: '' },
  };
  const created = {
    id: 9, name: 'E2E Quiz', goal: 'answer', dataset_stem: null,
    archived: false, updated_at: '2026-12-21T00:00:00+00:00',
  };
  const api = {
    available: () => true,
    createProject: async () => ({ status: 200, data: created }),
    setActiveProject: async () => ({ status: 200, data: { active_project_id: 9 } }),
    projects: async (seg) => ({
      status: 200,
      data: { projects: seg === '1' ? [] : [created], active_project_id: 9 },
    }),
  };
  const extraTs = { shell: { render() {}, currentRoute: () => 'projects', navigate() {} } };
  const loaded = loadUiModule('projects.js', { api, elements, extraTs });
  const projects = loaded.TS.projects;

  // A project detail opened earlier in the session is still on screen:
  // listSectionHtml replaces the whole list with that detail.
  projects.state.detailId = 1;
  projects.state.detail = { id: 1, name: 'e2e-drill', archived: false };
  projects.state.segment = '0';
  projects.state.loaded = true;
  projects.state.projects = [{ id: 1, name: 'e2e-drill', goal: 'answer', archived: false }];
  assert.doesNotMatch(projects.listSectionHtml(), /E2E Quiz/, 'open detail hides the list (setup)');

  let settled = false;
  const done = projects.submitCreate().then(() => { settled = true; return true; }, () => { settled = true; return false; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    await new Promise((r) => setImmediate(r));
    if (loaded.pendingTimers().length) await loaded.runNextTimer();
  }
  assert.equal(await done, true, 'submitCreate succeeded');
  assert.equal(projects.state.detailId, null, 'open detail closed after create');
  assert.equal(projects.state.detail, null, 'detail payload cleared after create');
  assert.match(projects.listSectionHtml(), /E2E Quiz/, 'new project is visible in the list');
});

test('HARDEN: failed create shows a human message and keeps the typed name', async () => {
  const elements = {
    '#project-name': { value: 'My Project', focus() {} },
    '#project-form-error': { textContent: '' },
    '#projects-history': { innerHTML: '' },
  };
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    createProject: async () => ({ status: 500, data: { ok: false, error: { code: 'internal_error', message: 'Something went wrong. Details are in local logs.' } } }),
  };
  const extraTs = { shell: { render() {}, currentRoute: () => 'projects', navigate() {} } };
  const loaded = loadUiModule('projects.js', { api, elements, extraTs });
  const projects = loaded.TS.projects;
  projects.state.loaded = true;
  projects.state.projects = [];

  await projects.submitCreate();

  assert.equal(elements['#project-name'].value, 'My Project', 'typed name is kept');
  assert.equal(elements['#project-form-error'].textContent, 'Something went wrong. Details are in local logs.');
  assert.equal(projects.state.projects.length, 0, 'no phantom project added');
});

test('HARDEN: failed rename shows a human message and keeps the typed name', async () => {
  const elements = {
    '#project-name': { value: 'Renamed', focus() {} },
    '#project-form-error': { textContent: '' },
    '#projects-history': { innerHTML: '' },
  };
  const api = {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    renameProject: async () => ({ status: 500, data: { ok: false, error: { code: 'internal_error', message: 'Could not rename the project. Try again.' } } }),
  };
  const extraTs = { shell: { render() {}, currentRoute: () => 'projects', navigate() {} } };
  const loaded = loadUiModule('projects.js', { api, elements, extraTs });
  const projects = loaded.TS.projects;
  projects.state.loaded = true;
  projects.state.projects = [{ id: 1, name: 'Old', goal: 'answer', archived: false }];
  projects.state.detailId = 1;
  projects.state.detail = { id: 1, name: 'Old', goal: 'answer', archived: false };

  await projects.submitRename();

  assert.equal(elements['#project-name'].value, 'Renamed', 'typed name is kept');
  assert.equal(elements['#project-form-error'].textContent, 'Could not rename the project. Try again.');
  assert.equal(projects.state.projects[0].name, 'Old', 'project name unchanged on failure');
});

// --- Phase 4a: backend lifecycle machine (starting/ready/restarting/failed) ---

function machineApi(overrides = {}) {
  return {
    available: () => true,
    ok: (res) => Boolean(res && res.status === 200 && res.data),
    health: async () => null,
    getSettings: async () => ({ status: 200, data: { mode: 'simple', data_directory: 'C:/tmp' } }),
    ...overrides,
  };
}

test('CTL-BE-01: backend lifecycle only takes legal transitions', () => {
  const loaded = loadUiModule('machine.js', { api: machineApi() });
  const m = loaded.TS.machine;
  assert.equal(m.state.lifecycle.phase, 'starting');
  assert.equal(m.setPhase('ready', 'boot'), true);
  assert.equal(m.setPhase('starting', 'rewind'), false, 'ready -> starting is illegal');
  assert.equal(m.state.lifecycle.phase, 'ready', 'illegal transition leaves the phase alone');
  assert.equal(m.setPhase('failed', 'backend-exit'), true);
  assert.equal(m.setPhase('restarting', 'retry'), true);
  assert.equal(m.setPhase('starting', 'rewind'), false, 'restarting -> starting is illegal');
  assert.equal(m.setPhase('ready', 'health'), true);
  assert.equal(m.setPhase('failed', 'timeout'), true);
  assert.equal(m.setPhase('ready', 'health'), true, 'failed -> ready once health confirms');
  assert.equal(m.setPhase('restarting', 'backend-exit'), true);
  assert.equal(m.setPhase('failed', 'timeout'), true);
});

test('CTL-BE-02: restarting is bounded by a deadline and recovers when health answers', async () => {
  let healthy = false;
  const api = machineApi({ health: async () => (healthy ? { status: 200, data: { status: 'ok' } } : null) });
  const loaded = loadUiModule('machine.js', { api });
  const m = loaded.TS.machine;

  assert.equal(m.setPhase('restarting', 'manual'), true);
  assert.ok(loaded.pendingTimers().length > 0, 'watchdog and health poll are armed');

  // Health never answers: the deadline trips instead of hanging forever.
  assert.equal(m.checkDeadline(Date.now() + m.LIFECYCLE_TIMEOUT_MS + 1), true, 'deadline trips');
  assert.equal(m.state.lifecycle.phase, 'failed');
  assert.equal(m.state.lifecycle.reason, 'timeout');
  assert.equal(loaded.pendingTimers().length, 0, 'no timers left armed after failure');

  // Recovery: health answers again -> the next poll returns to ready.
  healthy = true;
  assert.equal(m.setPhase('restarting', 'retry'), true);
  await loaded.runNextTimer(); // the health poll
  assert.equal(m.state.lifecycle.phase, 'ready');
  assert.equal(m.state.lifecycle.reason, 'health');
});

test('CTL-BE-03: a stopped local service shows a persistent, actionable banner', () => {
  const loaded = loadUiModule('machine.js', { api: machineApi() });
  const m = loaded.TS.machine;
  const doc = loaded.doc;
  const findBanner = () => doc.body.children.find((c) => c.id === 'backend-lifecycle');

  assert.equal(findBanner(), undefined, 'no banner while starting');
  assert.equal(m.setPhase('failed', 'backend-exit'), true);
  let banner = findBanner();
  assert.ok(banner, 'banner persists after a transient toast would be gone');
  assert.match(banner.innerHTML, /local service stopped/i);
  assert.match(banner.innerHTML, /data-action="backend-retry"/, 'offers the real recovery');
  assert.equal(banner.attrs.role, 'alert');

  assert.equal(m.setPhase('restarting', 'retry'), true);
  banner = findBanner();
  assert.ok(banner && /Restarting/i.test(banner.innerHTML), 'restart in progress is visible');

  assert.equal(m.setPhase('ready', 'health'), true);
  assert.equal(findBanner(), undefined, 'ready clears the banner');
});

// --- Phase 4c: a failed load is never disguised as empty data ---------------
// "Empty" means the user genuinely has nothing; "failed" means we could not
// find out. Conflating them hides outages behind misleading empty-state copy.

test('HARDEN: a failed model catalog load shows a retry, not an empty catalog', async () => {
  const view = fakeDomNode('div');
  const loaded = loadUiModule('models.js', {
    api: {
      available: () => true,
      ok: (res) => Boolean(res && res.status === 200 && res.data),
      models: async () => { throw new Error('network down'); },
      modelDownloadStatus: async () => { throw new Error('network down'); },
      recommendModels: async () => { throw new Error('network down'); },
    },
    elements: { '#view': view },
    extraTs: { machine: { state: { hardware: null }, ensureHardware: async () => null } },
  });
  await loaded.TS.models.renderScreen();
  const html = view.innerHTML;
  assert.match(html, /error-card/, 'a failed load renders as an error');
  assert.match(html, /data-action="screen-reload"/, 'and offers a retry');
  assert.ok(!html.includes('No models available right now'), 'failure is not disguised as an empty catalog');
});

test('HARDEN: a failed catalog load clears its error once a load succeeds', async () => {
  let fail = true;
  const loaded = loadUiModule('models.js', {
    api: {
      available: () => true,
      ok: (res) => Boolean(res && res.status === 200 && res.data),
      models: async () => (fail ? (() => { throw new Error('down'); })() : { status: 200, data: { models: [{ id: 'm', display_name: 'M', params_b: 7, size_bytes: 1, est_4bit_gb: 1, license: 'x', template: 't' }] } }),
    },
    extraTs: { machine: { state: { hardware: null }, ensureHardware: async () => null } },
  });
  await loaded.TS.models.ensureCatalog();
  assert.equal(loaded.TS.models.state.catalogError, true, 'failure is recorded');
  fail = false;
  await loaded.TS.models.ensureCatalog();
  assert.equal(loaded.TS.models.state.catalogError, false, 'a later success clears it');
});

test('HARDEN: a failed library load never blames the user with empty-state guidance', async () => {
  const view = fakeDomNode('div');
  const loaded = loadUiModule('library.js', {
    api: {
      available: () => true,
      ok: (res) => Boolean(res && res.status === 200 && res.data),
      library: async () => { throw new Error('network down'); },
      exports: async () => ({ status: 200, data: { exports: [] } }),
    },
    elements: { '#view': view },
  });
  await loaded.TS.library.renderScreen();
  const html = view.innerHTML;
  assert.match(html, /error-card/, 'a failed load renders as an error');
  assert.match(html, /data-action="screen-reload"/, 'and offers a retry');
  assert.ok(!html.includes('Finish a training run first'), 'failure never gives empty-state guidance');
});

test('HARDEN: a failed runs load never tells the user to finish a training run', async () => {
  const view = fakeDomNode('div');
  const loaded = loadUiModule('evaluation.js', {
    api: {
      available: () => true,
      ok: (res) => Boolean(res && res.status === 200 && res.data),
      trainingJobs: async () => { throw new Error('network down'); },
      trainingJob: async () => { throw new Error('network down'); },
      evaluationScores: async () => { throw new Error('network down'); },
    },
    elements: { '#view': view },
  });
  await loaded.TS.evaluation.renderScreen();
  const html = view.innerHTML;
  assert.match(html, /error-card/, 'a failed load renders as an error');
  assert.match(html, /data-action="screen-reload"/, 'and offers a retry');
  assert.ok(!html.includes('Finish a training run first'), 'failure never gives empty-state guidance');
  assert.equal(loaded.TS.evaluation.state.runsError, true, 'the failure is recorded');

  // A resolved failure envelope (the 4b shape) counts as failure too.
  const view2 = fakeDomNode('div');
  const loaded2 = loadUiModule('evaluation.js', {
    api: {
      available: () => true,
      ok: (res) => Boolean(res && res.status === 200 && res.data),
      trainingJobs: async () => ({ status: 500, data: { ok: false, error: { code: 'x', message: 'down' } } }),
      trainingJob: async () => ({ status: 500, data: { ok: false, error: { code: 'x', message: 'down' } } }),
    },
    elements: { '#view': view2 },
  });
  await loaded2.TS.evaluation.renderScreen();
  assert.match(view2.innerHTML, /error-card/, 'a non-200 envelope renders as an error too');
  assert.ok(!view2.innerHTML.includes('Finish a training run first'), 'and still never blames the user');
});

test('EVAL: does not auto-select a model; explicit selector picks a run', async () => {
  const view = fakeDomNode('div');
  const jobs = [
    { id: 12, status: 'completed', repo_id: 'org/big-model', finished_at: '2026-01-02T00:00:00Z' },
    { id: 9, status: 'completed', repo_id: 'org/small-model', finished_at: '2026-01-01T00:00:00Z' },
  ];
  const loaded = loadUiModule('evaluation.js', {
    api: {
      available: () => true,
      ok: (res) => Boolean(res && res.status === 200 && res.data),
      trainingJobs: async () => ({ status: 200, data: { jobs } }),
      trainingJob: async (id) => ({ status: 200, data: jobs.find((j) => j.id === Number(id)) || null }),
    },
    elements: { '#view': view },
  });
  await loaded.TS.evaluation.renderScreen();
  const html = view.innerHTML;
  assert.match(html, /eval-run-picker/, 'renders a model selector');
  assert.match(html, /Choose a trained model/, 'selector has an explicit placeholder');
  assert.match(html, /Select a trained model above/, 'asks the user to choose, not auto-pick');
  assert.equal(loaded.TS.evaluation.state.selectedRunId, null, 'no run selected automatically');
  assert.doesNotMatch(html, /eval-ask-advanced/, 'ask form is hidden until a model is chosen');

  loaded.TS.evaluation.selectRun(9);
  await loaded.TS.evaluation.renderScreen();
  const html2 = view.innerHTML;
  assert.match(html2, /Run #9/, 'selected run is shown');
  assert.match(html2, /eval-ask-advanced/, 'ask form appears after explicit selection');
  assert.equal(loaded.TS.evaluation.state.selectedRunId, 9);
});

test('HARDEN: the real loadErrorCard in helpers.js is alert + retry + escaped', () => {
  const windowObj = { TS: {}, localStorage: { getItem: () => null, setItem: () => {} },
    matchMedia: () => ({ matches: false }), addEventListener: () => {} };
  const sandbox = {
    window: windowObj,
    document: {
      documentElement: { dataset: {}, classList: { add() {}, remove() {}, toggle() {} } },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
    },
    localStorage: windowObj.localStorage,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(UI, 'helpers.js'), 'utf8'), sandbox, { filename: 'helpers.js' });
  const html = windowObj.TS.h.loadErrorCard('<bad> & "x"');
  assert.match(html, /role="alert"/, 'has alert role');
  assert.match(html, /data-action="screen-reload"/, 'has retry action');
  assert.match(html, /Try again/);
  assert.match(html, /&lt;bad&gt;/, 'copy is escaped');
  assert.match(html, /&amp;/, 'ampersand escaped');
  assert.doesNotMatch(html, /<bad>/, 'raw html not injected');
});


// --- Phase 4d: state x event proofs for the backend lifecycle machine ---

const LC_PHASES = ['starting', 'ready', 'restarting', 'failed'];
const LC_LEGAL = {
  starting: ['ready', 'failed', 'restarting'],
  ready: ['restarting', 'failed'],
  restarting: ['ready', 'failed'],
  failed: ['restarting', 'ready'],
};

function lcInvariants(loaded, m, label) {
  const phase = m.state.lifecycle.phase;
  assert.ok(LC_PHASES.includes(phase), `${label}: phase stays a known state (got ${phase})`);
  const armed = phase === 'starting' || phase === 'restarting';
  assert.equal(loaded.pendingTimers().length > 0, armed, `${label}: timers armed iff phase is armed (${phase})`);
  assert.equal(m.state.lifecycle.deadline > 0, armed, `${label}: deadline set iff armed (${phase})`);
  const banner = loaded.doc.body.children.find((c) => c.id === 'backend-lifecycle');
  const wantBanner = phase === 'restarting' || phase === 'failed';
  assert.equal(Boolean(banner), wantBanner, `${label}: banner iff restarting/failed (${phase})`);
  if (banner) assert.equal(banner.attrs.role, 'alert', `${label}: banner is announced`);
}

test('CTL-BE-04: every phase x event pair follows the transition table exactly', () => {
  for (const from of LC_PHASES) {
    for (const to of LC_PHASES) {
      const loaded = loadUiModule('machine.js', { api: machineApi() });
      const m = loaded.TS.machine;
      if (from !== 'starting') assert.equal(m.setPhase(from, 'setup'), true, `can reach ${from}`);
      const legal = to !== from && LC_LEGAL[from].includes(to);
      const ok = m.setPhase(to, 'matrix');
      assert.equal(ok, legal, `${from} -> ${to}: verdict`);
      assert.equal(m.state.lifecycle.phase, legal ? to : from, `${from} -> ${to}: phase follows the verdict`);
      lcInvariants(loaded, m, `${from} -> ${to}`);
    }
  }
});

test('CTL-BE-05: 500 random transition attempts preserve every lifecycle invariant', () => {
  const loaded = loadUiModule('machine.js', { api: machineApi() });
  const m = loaded.TS.machine;
  let seed = 123456789;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed; };
  for (let i = 0; i < 500; i += 1) {
    const to = LC_PHASES[rnd() % LC_PHASES.length];
    const before = m.state.lifecycle.phase;
    const legal = to !== before && LC_LEGAL[before].includes(to);
    const ok = m.setPhase(to, 'monkey');
    assert.equal(ok, legal, `step ${i}: ${before} -> ${to}`);
    assert.equal(m.state.lifecycle.phase, ok ? to : before, `step ${i}: phase follows the verdict`);
    lcInvariants(loaded, m, `step ${i}`);
  }
});

test('HARDEN-A: poll-ready then IPC-reject stays ready', async () => {
  let rejectRestart;
  const restartBackend = () => new Promise((_, rej) => { rejectRestart = rej; });
  let healthy = false;
  const api = machineApi({
    restartBackend,
    health: async () => (healthy ? { status: 200, data: { status: 'ok' } } : null),
  });
  const loaded = loadUiModule('machine.js', { api });
  const m = loaded.TS.machine;
  m.setPhase('ready', 'test');
  // Start restart; IPC promise is left pending.
  const p = m.retryBackend();
  assert.equal(m.state.lifecycle.phase, 'restarting');
  // Poll sees healthy service and moves to ready (poll is the only source of ready).
  healthy = true;
  await loaded.runNextTimer();
  assert.equal(m.state.lifecycle.phase, 'ready', 'poll moved to ready');
  // Late IPC rejection must not flip ready -> failed.
  rejectRestart(new Error('ipc failed'));
  await p;
  assert.equal(m.state.lifecycle.phase, 'ready', 'late IPC rejection does not clobber ready');
});

test('HARDEN-A: IPC resolves but service stays down -> watchdog fails, never stuck ready', async () => {
  const api = machineApi({
    restartBackend: async () => ({ status: 200 }),
    health: async () => null, // service never comes back
  });
  const loaded = loadUiModule('machine.js', { api });
  const m = loaded.TS.machine;
  m.setPhase('ready', 'test');
  const p = m.retryBackend();
  assert.equal(m.state.lifecycle.phase, 'restarting');
  await p; // IPC resolves
  // IPC success must NOT move to ready.
  assert.equal(m.state.lifecycle.phase, 'restarting', 'IPC success does not claim ready');
  // Run poll timers; health never comes back so it stays restarting and keeps polling.
  for (let i = 0; i < 5; i++) {
    const next = loaded.pendingTimers()[0];
    if (!next) break;
    await loaded.runNextTimer();
    assert.notEqual(m.state.lifecycle.phase, 'ready', 'must not become ready while service is down');
  }
  // Force watchdog deadline to expire.
  m.state.lifecycle.deadline = Date.now() - 1;
  m.checkDeadline();
  assert.equal(m.state.lifecycle.phase, 'failed', 'watchdog/deadline moves to failed');
  assert.notEqual(m.state.lifecycle.phase, 'ready');
});

// --- Machine card redesign: measured numbers only, fit ceiling marked ---

function machineHwFixture(fit) {
  const GiB = 1024 ** 3;
  return {
    checked_at: '2026-12-29T10:00:00Z',
    machine_sense: {
      tier: 'medium',
      verdict: 'Ready to train',
      verdict_copy: '8.0 GB of graphics memory - about 7B models in memory-saving mode should fit.',
      fit,
      warnings: [],
      qlora: { available: true },
    },
    gpu: { present: true, cuda_available: true, name: 'NVIDIA GeForce RTX 4060', vram_total_bytes: 8 * GiB, vram_free_bytes: 6 * GiB },
    ram: { total_bytes: 16 * GiB, available_bytes: 10 * GiB },
    disk: { data_directory: { free_bytes: 150 * GiB, total_bytes: 500 * GiB, used_bytes: 350 * GiB } },
  };
}

test('CTL-MC-01: machine card is verdict-first, shows only measured numbers, marks the fit ceiling', () => {
  const loaded = loadUiModule('machine.js', { api: machineApi() });
  const fit = [
    { label: '1B', fits: true, needs_4bit_support: false, reason: 'needs about 0.5 GB' },
    { label: '3B', fits: true, needs_4bit_support: false, reason: 'needs about 1.5 GB' },
    { label: '7B', fits: false, needs_4bit_support: false, reason: 'needs about 3.5 GB' },
    { label: '13B', fits: false, needs_4bit_support: false, reason: 'needs about 6.5 GB' },
  ];
  const html = loaded.TS.machine.machineSense(machineHwFixture(fit), null, false, true, { id: 'machine-card', className: 'span-4' });

  // Every number shown is the measured value from the profile, never invented.
  assert.ok(html.includes(String(8 * 1024 ** 3)), 'graphics memory total is the measured value');
  assert.ok(html.includes(String(150 * 1024 ** 3)), 'free storage is the measured value');
  assert.ok(!/\bscore\b/i.test(html), 'no invented score');
  assert.ok(!/out of 100/i.test(html), 'no invented rating');

  // Verdict-first hierarchy: one verdict line (plain explanation kept for
  // assistive tech), three measured spec rows, and the fit ladder. The 2027
  // minimal pass removed the per-spec captions and tick gauges.
  assert.ok(html.includes('class="verdict"'), 'the verdict is present');
  assert.ok(html.includes('verdict-copy'), 'the tier is explained in plain words');
  assert.equal((html.match(/class="spec-tile"/g) || []).length, 3, 'one row per measured spec');
  assert.ok(!html.includes('spec-meta'), 'spec caption lines are removed');
  assert.ok(!html.includes('meter--ticks'), 'spec tick gauges are removed');
  assert.ok(html.includes('machine-gpu-glyph'), 'the GPU identity has its glyph slot');
  // frame_measure.cjs locates this card by a .label whose text is exactly
  // "Your computer"; the eyebrow title carries the class so that holds.
  assert.ok(/<h2 class="label">Your computer<\/h2>/.test(html), 'the card title is findable by frame_measure');
  const css = fs.readFileSync(path.join(UI, 'styles.css'), 'utf8');
  assert.ok(css.includes('.fit-ladder'), 'fit ladder styling exists');
  assert.ok(css.includes('.machine-gpu-glyph'), 'minimal spec-sheet styling exists');

  // Fit ladder: 3B is the last size that fits, 7B the first out of reach.
  assert.ok(html.includes('class="fit-ladder"'), 'the fit ladder is rendered');
  assert.ok(/class="fit-rung fit-rung--fit fit-rung--ceiling"/.test(html), 'the ceiling rung is marked');
  assert.ok(html.includes('Biggest that fits here'), 'the ceiling is called out in words');
  assert.ok(/fit-name" title="3B">3B</.test(html), 'the ceiling is the last size that fits');
  assert.ok(/fit-name" title="7B">7B</.test(html), 'the first size out of reach stays visible');
  assert.ok(!html.includes('13B'), 'sizes past the first out-of-reach are not listed');
  assert.ok(html.includes('Fits') && html.includes('Too big'), 'every rung states its verdict');

  // e2e contract: id, above-the-fold label/verdict/action, details hooks, grid span.
  assert.ok(html.includes('id="machine-card"'), 'stable card id');
  assert.ok(html.includes('class="label fit-heading"'), 'a .label sits above the fold');
  assert.ok(html.includes('data-action="preflight-check"'), 'the readiness action is present');
  assert.ok(html.includes('class="machine-details-body"') && html.includes('machine-details-toggle'), 'details body + toggle hooks survive');
  assert.ok(html.includes('span-4'), 'runPreflight outerHTML swap keeps the grid span');

  // A stronger machine must not grow the ladder: at most three rungs, so the
  // primary action stays above the fold at 1366x768 on any tier.
  const strong = machineHwFixture([
    { label: '1B', fits: true, needs_4bit_support: false, reason: 'a' },
    { label: '3B', fits: true, needs_4bit_support: false, reason: 'b' },
    { label: '7B', fits: true, needs_4bit_support: false, reason: 'c' },
    { label: '13B', fits: true, needs_4bit_support: false, reason: 'd' },
    { label: '34B', fits: false, needs_4bit_support: false, reason: 'e' },
  ]);
  const strongHtml = loaded.TS.machine.machineSense(strong, null, false, true, { id: 'machine-card' });
  assert.equal((strongHtml.match(/fit-rung fit-rung--/g) || []).length, 3, 'the ladder is capped at three rungs');
  assert.ok(/fit-rung--fit fit-rung--ceiling">\s*<span class="fit-dot"[^>]*><\/span>\s*<span class="fit-name" title="13B">/.test(strongHtml), 'the window still ends at the ceiling plus the first size out of reach');
});

