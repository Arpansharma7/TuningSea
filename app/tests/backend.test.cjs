'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const desktopRoot = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

function pythonPath() {
  if (process.env.TS_PYTHON) return process.env.TS_PYTHON;
  const venv = path.join(desktopRoot, '.venv', 'Scripts', 'python.exe');
  if (isWin && fs.existsSync(venv)) return venv;
  const venvNix = path.join(desktopRoot, '.venv', 'bin', 'python');
  if (!isWin && fs.existsSync(venvNix)) return venvNix;
  return isWin ? 'python' : 'python3';
}

function killTree(pid) {
  if (!pid) return;
  if (isWin) { try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F']); } catch { /* ignore */ } }
  else { try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ } try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
}

// Spawn a backend with an isolated app-data dir (never the real %LOCALAPPDATA%\TuningSea).
async function startBackend(token) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-test-'));
  const proc = spawn(pythonPath(), ['-m', 'ts_backend'], {
    cwd: desktopRoot,
    env: { ...process.env, TS_TOKEN: token, TS_PORT: '0', TS_DATA_DIR: dataDir, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('no TS_READY; stderr=' + stderr)), 120000);
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const m = buf.match(/TS_READY (\d+)/);
      if (m) { clearTimeout(to); resolve(Number(m[1])); }
    });
    proc.on('exit', (code) => { clearTimeout(to); reject(new Error('backend exited ' + code + '; stderr=' + stderr)); });
  });
  return { proc, dataDir, base: `http://127.0.0.1:${port}`, token };
}

async function stopBackend({ proc, dataDir }) {
  killTree(proc.pid);
  await new Promise((r) => { proc.on('exit', r); setTimeout(r, 2000); });
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
}

function auth(token) { return { authorization: `Bearer ${token}` }; }

test('UI source of truth: restored original frontend, vendored fonts, split modules, sample badges', () => {
  const ui = path.join(desktopRoot, 'ui');
  const moduleFiles = ['index.html', 'styles.css', 'app.js', 'strings.js', 'api.js', 'helpers.js', 'runtime.js', 'machine.js', 'data.js', 'models.js', 'training.js', 'evaluation.js', 'library.js', 'history.js', 'settings.js', 'guided.js', 'screens.js'];
  for (const f of moduleFiles) assert.ok(fs.existsSync(path.join(ui, f)), `${f} exists`);
  assert.ok(fs.existsSync(path.join(ui, 'assets', 'images', 'compute-die.png')), 'compute-die.png restored');
  for (const f of ['archivo-800-latin.woff2', 'archivo-800-latin-ext.woff2', 'geist-latin.woff2', 'geist-latin-ext.woff2', 'Geist-OFL.txt', 'ibm-plex-sans-latin-400-normal.woff2', 'ibm-plex-sans-latin-ext-400-normal.woff2', 'ibm-plex-sans-latin-600-normal.woff2', 'ibm-plex-sans-latin-ext-600-normal.woff2', 'ibm-plex-mono-latin-400-normal.woff2', 'ibm-plex-mono-latin-ext-400-normal.woff2', 'Archivo-OFL.txt', 'IBM-Plex-OFL.txt']) {
    assert.ok(fs.existsSync(path.join(ui, 'assets', 'fonts', f)), `vendored font ${f} exists`);
  }
  for (const f of ['source-sans-3-latin.woff2', 'source-sans-3-latin-ext.woff2', 'source-code-pro-latin.woff2', 'source-code-pro-latin-ext.woff2', 'SourceSans3-OFL.txt', 'SourceCodePro-OFL.txt', 'instrument-serif-400-latin.woff2', 'space-mono-400-latin.woff2', 'archivo-400-latin.woff2', 'archivo-600-latin.woff2', 'archivo-700-latin.woff2', 'SpaceMono-OFL.txt']) {
    assert.ok(!fs.existsSync(path.join(ui, 'assets', 'fonts', f)), `obsolete font ${f} removed`);
  }

  const html = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
  assert.ok(html.includes('Content-Security-Policy'), 'strict CSP meta present');
  assert.ok(html.includes("font-src 'self'"), 'CSP allows vendored fonts from self');
  assert.ok(!html.includes('fonts.googleapis'), 'no external fonts (CSP would block them)');
  assert.ok(!html.includes('desktop-renderer'), 'no legacy bridge script');
  // restored sidebar: all original screens visible, plus Guided; none hidden
  for (const route of ['guided', 'projects', 'data', 'models', 'runs', 'evaluation', 'library', 'settings']) {
    assert.ok(new RegExp(`data-route="${route}"`).test(html), `nav route ${route} present`);
  }
  assert.equal((html.match(/nav-item[^>]*hidden/g) || []).length, 0, 'no nav item hidden in restored sidebar');
  assert.ok(html.includes('strings.js') && html.indexOf('strings.js') < html.indexOf('src="app.js"'), 'strings.js loads before app.js');
  for (const f of ['api.js', 'helpers.js', 'runtime.js', 'machine.js', 'data.js', 'models.js', 'training.js', 'evaluation.js', 'library.js', 'history.js', 'settings.js', 'guided.js', 'screens.js']) {
    assert.ok(html.includes(`src="${f}"`), `${f} loaded by index.html`);
  }

  // combined JS source across the split modules (mock-data guards below)
  const jsFiles = ['app.js', 'api.js', 'helpers.js', 'runtime.js', 'machine.js', 'data.js', 'models.js', 'training.js', 'evaluation.js', 'library.js', 'history.js', 'settings.js', 'guided.js', 'screens.js'];
  const app = jsFiles.map((f) => fs.readFileSync(path.join(ui, f), 'utf8')).join('\n');
  const apiSrc = fs.readFileSync(path.join(ui, 'api.js'), 'utf8');
  const screensSrc = fs.readFileSync(path.join(ui, 'screens.js'), 'utf8');
  assert.ok(!/Math\.random\(\)/.test(app), 'no fake random training');
  assert.ok(!/localStorage\.setItem\('tuningsea-state'/.test(app), 'no localStorage state persistence');
  assert.ok(!/defaults\s*=/.test(app), 'no mock defaults');
  assert.ok(apiSrc.includes('window.tuningSea'), 'bridge used through api.js');

  // slice 1: hardware comes from the backend payload, never hard-coded numbers
  assert.ok(!/\b(RTX|GeForce|Quadro)\s*\d{3,4}\b/.test(app), 'no hard-coded GPU names');
  assert.ok(!/vram\.used|hw\.storage\.capacityPct/.test(app), 'old mock hardware shape removed');
  assert.ok(app.includes('machine_sense'), 'Machine Sense renders the backend payload');
  assert.ok(apiSrc.includes('desktop.hardware()'), 'hardware fetched through the bridge');
  assert.ok(apiSrc.includes('desktop.preflight()'), 'readiness check fetched through the bridge');
  const preload = fs.readFileSync(path.join(desktopRoot, 'preload.cjs'), 'utf8');
  assert.ok(preload.includes('/v1/system/hardware'), 'preload exposes hardware');
  assert.ok(preload.includes('/v1/system/projects') && preload.includes('deleteProject') && preload.includes('setActiveProject'), 'preload exposes real projects helpers');
  assert.ok(fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8').includes('/v1/system/projects/delete'), 'main allowlist includes project delete');
  assert.ok(preload.includes('/v1/system/preflight'), 'preload exposes preflight');
  assert.ok(preload.includes('/v1/system/settings'), 'preload exposes settings');
  // Guided (Simple) wording in one file, no jargon in Simple strings
  const stringsSrc = fs.readFileSync(path.join(ui, 'strings.js'), 'utf8');
  const simpleSection = stringsSrc.split('// SIMPLE:BEGIN')[1].split('// SIMPLE:END')[0];
  for (const word of ['VRAM', 'LoRA', 'QLoRA', 'epoch', 'loss', 'dataset', 'checkpoint', 'quantization', 'bitsandbytes', 'inference']) {
    assert.ok(!new RegExp(word, 'i').test(simpleSection), `Simple strings must not contain "${word}"`);
  }
  assert.ok(app.includes('Start guided setup'), 'Projects Next-step card is the guided entry');
  assert.ok(app.includes('renderGuided'), 'guided screens wired');
  assert.ok(app.includes('initMode'), 'mode init wired in shell');
  assert.ok(preload.includes('setMode') && preload.includes('pathForFile'), 'preload exposes mode + file path');
  assert.ok(preload.includes('/v1/system/models/download'), 'preload exposes model download');
  assert.ok(preload.includes('saveToken'), 'preload exposes token saving');
  assert.ok(
    fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8').includes('safeStorage.encryptString'),
    'token encrypted with OS secure store in main'
  );
  assert.ok(app.includes('goal-download'), 'goal consent + model download wired');
  assert.ok(app.includes('renderScreen'), 'feature screens wired');
  assert.ok(fs.existsSync(path.join(ui, 'evaluation.js')), 'evaluation module exists');
  assert.ok(fs.existsSync(path.join(ui, 'library.js')), 'library module exists');
  assert.ok(app.includes('eval-ask-guided') && !app.includes('eval-score-held_out') && !app.includes('eval-metric:'), 'evaluation chat-only actions wired (no automatic scoring)');
  assert.ok(app.includes('library-export:') && app.includes('library-ask:'), 'library actions wired');
  assert.ok(app.includes('saveCopyButton') || app.includes('Save a copy of my model'), 'guided save copy action wired');
  assert.ok(app.includes('GOAL_IDS') && app.includes('goalOverrides') && app.includes('selectedGoalId'), 'guided goals map to validated presets (no dead goal state)');
  assert.ok(!app.includes('eval-metric:') && !app.includes('Structured answers (JSON)'), 'evaluation metric toggle removed');
  assert.ok(!app.includes('Run test') && !app.includes('eval-run-test') && app.includes('Ask both models the same question') && !app.includes('Check validation examples') && !app.includes('Run held-out check (once)'), 'evaluation chat-only: ask prompt present, automatic scoring buttons removed');
  assert.ok(app.includes('dotMatrix') && app.includes('dh-matrix'), 'dot-matrix loader helper wired');
  const stylesSrc = fs.readFileSync(path.join(ui, 'styles.css'), 'utf8');
  assert.ok(stylesSrc.includes('.dh-matrix') && stylesSrc.includes('dh-matrix-on'), 'dot-matrix loader styles present');
  // Evaluation is chat-only (automatic scoring UI removed).
  const evalSrc = fs.readFileSync(path.join(ui, 'evaluation.js'), 'utf8');
  assert.ok(evalSrc.includes('Ask both models the same question'), 'evaluation keeps the side-by-side chat');
  assert.ok(!evalSrc.includes('scoreCardHtml'), 'automatic score cards removed');
  assert.ok(!evalSrc.includes('metricToggleHtml'), 'metric toggle removed');
  assert.ok(!evalSrc.includes('eval-score-'), 'score actions removed from evaluation UI');
  assert.ok(stylesSrc.includes('.action-row') && stylesSrc.includes('justify-self: end'), 'shared action-row styles right-align the button column');
  // Library: the chat + export cards pair at span-6 under the saved-models
  // list, and their rows use the same right-aligned action column.
  const libSrc = fs.readFileSync(path.join(ui, 'library.js'), 'utf8');
  assert.ok(libSrc.includes('<section class="card span-6">'), 'library chat + export cards pair at span-6 under the list');
  assert.ok(!libSrc.includes('class="card span-8"'), 'library chat + export cards no longer span-8 (they cannot pair in the 12-col grid)');
  assert.ok(!/<div class="row"/.test(libSrc), 'library option rows no longer spread via .row space-between');
  assert.ok(libSrc.includes('<div class="action-row">') && libSrc.includes('class="action-buttons"'), 'library option rows use the shared right-aligned action row');
  assert.ok(!libSrc.includes('opt-row'), 'the one-off .opt-row is gone');
  // Dataset insights (R-027/R-073): saved-dataset list + measured stats on Data
  const dataSrc = fs.readFileSync(path.join(ui, 'data.js'), 'utf8');
  assert.ok(dataSrc.includes('dataset-insights') && dataSrc.includes('datasetStats') && dataSrc.includes('refreshDatasets'), 'Data screen renders the dataset insights section');
  // R-073 layout: once a dataset exists the upload UI collapses behind the
  // single "Upload new set" action; the session import report is gone.
  assert.ok(dataSrc.includes('data-import-toggle') && dataSrc.includes('state.showImport'), 'upload UI collapses behind one action once a dataset exists');
  assert.ok(!dataSrc.includes('Imported this session'), 'session import report removed from the Data screen (insights replace it)');
  assert.ok(!dataSrc.includes('From your last import in this session'), 'session quality card removed from the Data screen (insights replace it)');
  assert.ok(app.includes('dataset-picker') && app.includes('dataset-refresh') && app.includes('dataset-split:'), 'dataset insight actions wired');
  assert.ok(stringsSrc.includes('insights:') && stringsSrc.includes('checkDetails'), 'dataset insight copy lives in strings.js');
  assert.ok(stylesSrc.includes('.insight-grid') && stylesSrc.includes('.kpi-strip') && stylesSrc.includes('.check-item'), 'dataset insight styles present');
  assert.ok(stylesSrc.includes('flex: 1 1 auto; min-height: 0; overflow: auto') && /\.insight-panel \{[^}]*display: flex/.test(stylesSrc), 'preview rows fill the insight panel outline (no dead space)');
  // Startup gate: the frontend shows a boot screen until the local service
  // answers, instead of firing requests at a still-starting backend.
  assert.ok(html.includes('id="boot-screen"'), 'boot screen is static HTML, visible from first paint');
  assert.ok(app.includes('bootGate') && app.includes('ensureHealth'), 'app.js gates the first render on local service health');
  assert.ok(app.includes('STRINGS.boot'), 'boot copy comes from strings.js');
  assert.ok(stylesSrc.includes('.boot-screen'), 'boot screen styles present');
  assert.ok(stringsSrc.includes("title: 'Starting TuningSea'"), 'boot copy lives in strings.js');
  // Projects machine card: open by default, hideable with the toggle (R-065)
  const machineSrc = fs.readFileSync(path.join(ui, 'machine.js'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(ui, 'settings.js'), 'utf8');
  assert.ok(machineSrc.includes('expanded = false, collapsible = true'), 'machine card details hidden by default with a hide toggle');
  assert.ok(machineSrc.includes("opening ? 'Hide details' : 'Show details'"), 'toggle reads Hide/Show details in both states');
  assert.ok(machineSrc.includes('!detailsBody.hidden'), 'readiness re-render keeps the open/closed state');
  assert.ok(!settingsSrc.includes('machineSense') && !settingsSrc.includes('Your computer'), 'Settings no longer duplicates the Projects machine card');
  // Projects hero restored (owner request): wordmark + animated wave background.
  assert.ok(screensSrc.includes('hero-wordmark-card') && screensSrc.includes('dhw-dither'), 'hero wordmark/banner present');
  // Waves shader script remains available as classic-script asset (not mounted by Projects hero).
  const shaderSrc = fs.readFileSync(path.join(ui, 'shader.js'), 'utf8');
  assert.ok(shaderSrc.includes('window.TS.shader') && shaderSrc.includes('gl.drawArrays'), 'shader.js exposes a classic-script mount');
  assert.ok(!shaderSrc.includes('export ') && !shaderSrc.includes('import ') && !shaderSrc.includes('React'), 'shader.js stays a classic script (no modules/JSX/React)');
  assert.ok(html.indexOf('src="shader.js"') !== -1 && html.indexOf('src="shader.js"') < html.indexOf('src="screens.js"'), 'shader.js loads before screens.js');
  assert.ok(shaderSrc.includes('reduce-motion'), 'shader honours the reduce-motion preference (static frame)');
  const pkgSrc = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'));
  assert.ok(pkgSrc.scripts.check.includes('ui/shader.js'), 'check script covers shader.js');
  // FluidType hero wordmark (app/ui/fluid.js): classic-script port of the
  // liquid-glass cursor reveal; replaces the old shimmer/hero-sheen text animation.
  const fluidSrc = fs.readFileSync(path.join(ui, 'fluid.js'), 'utf8');
  assert.ok(fluidSrc.includes('window.TS.fluid') && fluidSrc.includes('gl.drawArrays'), 'fluid.js exposes a classic-script mount');
  assert.ok(!fluidSrc.includes('export ') && !fluidSrc.includes('import ') && !fluidSrc.includes('React'), 'fluid.js stays a classic script (no modules/JSX/React)');
  assert.ok(html.indexOf('src="fluid.js"') !== -1 && html.indexOf('src="fluid.js"') < html.indexOf('src="screens.js"'), 'fluid.js loads before screens.js');
  assert.ok(screensSrc.includes('data-fluid-hero') && screensSrc.includes('window.TS.fluid.mount'), 'Projects hero mounts the FluidType wordmark');
  assert.ok(stylesSrc.includes('.hero-fluid-host') && stylesSrc.includes('.fluid-canvas'), 'fluid hero host/canvas styles present');
  assert.ok(pkgSrc.scripts.check.includes('ui/fluid.js'), 'check script covers fluid.js');
  assert.ok(!stylesSrc.includes('@keyframes hero-sheen') && !stylesSrc.includes('animation: shimmer'), 'old hero text animations removed (replaced by FluidType)');
  // Theme switch (classic-script port of the shadcn ThemeToggle): a pill
  // switch in Settings' Appearance row, wired to the existing theme state.
  assert.ok(settingsSrc.includes('class="theme-switch') && settingsSrc.includes('data-action="theme-switch"'), 'Settings renders the theme switch');
  assert.ok(settingsSrc.includes('role="switch"') && settingsSrc.includes('aria-checked'), 'theme switch is an accessible switch');
  assert.ok(app.includes("action === 'theme-switch'"), 'theme switch action is handled');
  assert.ok(stylesSrc.includes('.theme-switch'), 'theme switch styles present');
  assert.ok(!settingsSrc.includes('lucide-react') && !settingsSrc.includes('className'), 'theme switch uses our stack, not React/Tailwind');
  assert.ok(stringsSrc.includes('toLight:') && stringsSrc.includes('toDark:'), 'theme switch labels live in strings.js');
  assert.ok(apiSrc.includes('desktop.askModel('), 'ask goes through the bridge');
  assert.ok(
    fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8').includes('powerSaveBlocker'),
    'sleep prevention via powerSaveBlocker in main'
  );
  assert.ok(preload.includes('setPowerSave'), 'preload exposes power-save control');
  assert.ok(preload.includes('/v1/system/datasets/import'), 'preload exposes dataset import');
  assert.ok(preload.includes('datasetStats') && preload.includes('/v1/system/datasets/stats'), 'preload exposes saved datasets + stats');
  assert.ok(apiSrc.includes('datasetStats('), 'dataset stats fetched through the bridge');
  assert.ok(preload.includes('/v1/system/runtime'), 'preload exposes the runtime installer');
  assert.ok(app.includes('runtime-install'), '4-bit install button is wired in the UI');
  assert.ok(apiSrc.includes('desktop.getSettings()'), 'settings loaded through the bridge');
  assert.ok(apiSrc.includes('desktop.updateSettings('), 'settings saved through the bridge');
  assert.ok(app.includes('function renderSettings'), 'settings screen renders backend data');
  assert.ok(!app.includes('toggle-setting'), 'no fake settings toggles remain');
  // main enforces a route allowlist; preload has no generic request() escape hatch
  const mainSrc = fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8');
  assert.ok(mainSrc.includes('IPC_ROUTES'), 'main has an IPC route allowlist');
  assert.ok(mainSrc.includes("['GET /v1/system/datasets'") && mainSrc.includes("['POST /v1/system/datasets/stats'"), 'main allowlist includes dataset list + stats');
  assert.ok(/waitForBackend\(timeoutMs = 120000\)/.test(mainSrc), 'main queues startup requests through the slow cold start');
  assert.ok(mainSrc.includes('restartAttempts >= MAX_BACKEND_RESTARTS'), 'main fails fast only when the backend is gone for good');
  assert.ok(mainSrc.includes('api route not allowed'), 'non-allowlisted routes are rejected');
  assert.ok(mainSrc.includes("font-src 'self'"), 'session CSP allows vendored fonts');
  assert.ok(!/request:\s*\(method/.test(preload), 'no generic request() in preload');
  assert.ok(mainSrc.includes('MAX_BACKEND_RESTARTS'), 'main auto-restarts a crashed backend (bounded)');
  assert.ok(mainSrc.includes('assertTrustedSender'), 'IPC handlers verify the trusted main-frame sender');
  assert.ok(mainSrc.includes('/v1/system/hf-token'), 'main pushes live HF token updates to the backend');
  assert.ok(!preload.includes('/v1/system/hf-token'), 'HF token endpoint is not exposed to the renderer');
  assert.ok(mainSrc.includes('onBackendGone'), 'spawn failures share the backend-exit cleanup path');
  assert.ok(mainSrc.includes('willRestart'), 'renderer is told whether an auto-restart follows');

  // views stay honest: no fabricated metrics, and the only timer is the real
  // clock (guards against fake data coming back)
  assert.equal((app.match(/setInterval\(/g) || []).length, 1, 'only the real clock interval');
  assert.ok(
    !/(loss|progress|accuracy|vram\w*|size|pct|steps?|epoch)\s*:\s*['"]?\d/i.test(app),
    'no hard-coded metrics in view templates'
  );
  assert.ok(!app.includes('Good:</strong>'), 'no baked evaluation conclusions');

  // unbuilt features: visible, disabled Coming soon; no Sample concept
  // remains (sample-data.js/TS_SAMPLE removed in cleanup Part B, the
  // Sample-badged Data table removed in R-049)
  assert.ok(!fs.existsSync(path.join(ui, 'sample-data.js')), 'dead sample-data.js plumbing removed (TD-05)');
  const helpersSrc = fs.readFileSync(path.join(ui, 'helpers.js'), 'utf8');
  assert.ok(!helpersSrc.includes('sampleBadge'), 'sample badge helper removed (R-049)');
  assert.ok(!fs.readFileSync(path.join(ui, 'data.js'), 'utf8').includes('sampleBadge'), 'no Sample UI in data.js (R-049)');
  assert.ok(screensSrc.includes('projects-history') && !screensSrc.includes('Sample projects'), 'Projects screen renders real history, not sample projects');
  const librarySrc = fs.readFileSync(path.join(ui, 'library.js'), 'utf8');
  assert.ok(librarySrc.includes('Coming soon') || settingsSrc.includes('Coming soon'), 'unbuilt controls are labelled Coming soon');
  // Changed with real projects (schema v5): New project is a real dialog now,
  // so screens.js no longer renders it as Coming soon; other unbuilt actions
  // (GGUF/Ollama/Local API, GPU rows, privacy toggles) keep their badges.
  assert.ok(screensSrc.includes('project-new') && !screensSrc.includes("comingSoonButton('New project')"), 'New project is a real action, not Coming soon');
  assert.ok(librarySrc.includes('comingSoonButton') || helpersSrc.includes('comingSoonButton'), 'remaining unbuilt actions still render disabled Coming soon buttons');
  const projectsSrc = fs.readFileSync(path.join(ui, 'projects.js'), 'utf8');
  assert.ok(projectsSrc.includes('bannerHtml') && projectsSrc.includes('openImportConflict'), 'projects module wires Guided banner and import conflict');
  assert.ok(mainSrc.includes('newer TuningSea'), 'main surfaces the newer-schema refusal (A4)');

  const css = fs.readFileSync(path.join(ui, 'styles.css'), 'utf8');
  assert.ok(css.includes('compute-visual'), 'original compute-visual rule restored');
  assert.ok(css.includes('compute-die'), 'original image reference restored');
  assert.ok(css.includes('@font-face') && css.includes('assets/fonts/ibm-plex-sans-latin-400-normal.woff2') && css.includes('assets/fonts/ibm-plex-sans-latin-600-normal.woff2') && css.includes('assets/fonts/ibm-plex-mono-latin-400-normal.woff2'), 'vendored fonts loaded via @font-face');
  assert.ok(css.includes('ADDITIONS for the restored frontend'), 'new CSS kept in a marked additions section');

  // no generation step: ui/ IS the source; mock frontend and sync script are gone
  assert.ok(!fs.existsSync(path.join(desktopRoot, 'scripts', 'sync-ui.cjs')), 'sync-ui removed');
  assert.ok(!fs.existsSync(path.join(desktopRoot, '..', 'WEB', 'app.js')), 'mock frontend removed');
  assert.ok(!fs.existsSync(path.join(desktopRoot, 'slice0')), 'slice0 folder folded into ui/');
});

// Phase 1 foundation (Option B): hex only inside token definitions in the
// appended foundation section, and border tokens meet 3:1 UI contrast.
// Reason for test change: guards TC acceptance rule for new CSS without
// rewriting legacy sections in the foundation phase.
test('foundation CSS: tokens only for hex, borders meet 3:1 contrast', () => {
  const css = fs.readFileSync(path.join(desktopRoot, 'ui', 'styles.css'), 'utf8');
  const section = css.split('13. Foundation')[1];
  assert.ok(section, 'foundation section 13 present');
  const withoutTokens = section
    .replace(/:root\s*\{[^}]*\}/g, '')
    .replace(/\[data-theme="light"\]\s*\{[^}]*\}/g, '');
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(withoutTokens), 'no hex outside token definitions in section 13');
  assert.ok(css.includes("font-family: 'IBM Plex Sans'") && css.includes("font-family: 'IBM Plex Mono'"), 'typography pairing wired');
  assert.ok(css.includes('ibm-plex-sans-latin-ext-400-normal.woff2') && css.includes('ibm-plex-sans-latin-ext-600-normal.woff2') && css.includes('ibm-plex-mono-latin-ext-400-normal.woff2'), 'latin-ext faces wired');
  const faces = css.match(/@font-face\s*\{[^}]*\}/g) || [];
  assert.ok(faces.length >= 8, 'vendored @font-face blocks present');
  assert.ok(faces.every((block) => block.includes('font-display: swap')), 'every @font-face declares font-display: swap');
  const additions = css.split('ADDITIONS for the restored frontend')[1] || '';
  assert.ok(!/Instrument Serif|Source Sans 3|Source Code Pro|Space Mono/.test(additions), 'obsolete families gone from CSS additions');
  const tokens = fs.readFileSync(path.join(desktopRoot, 'ui', 'tokens.css'), 'utf8');
  for (const token of ['--text-page: 30px;', '--text-section: 18px;', '--text-body: 14px;', '--text-caption: 12px;']) {
    assert.ok(tokens.includes(token), `type scale token ${token}`);
  }
  const tokenFaces = tokens.match(/@font-face\s*\{[^}]*\}/g) || [];
  assert.ok(tokenFaces.length >= 2 && tokenFaces.every((block) => block.includes('font-display: swap')), 'tokens.css declares Geist faces with font-display swap');
  assert.ok(tokens.includes("font-family: 'Geist'") && tokens.includes('assets/fonts/geist-latin.woff2') && tokens.includes('assets/fonts/geist-latin-ext.woff2'), 'vendored Geist UI font wired');
  const lum = (hex) => {
    const h = hex.replace('#', '');
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const darkControl = /--control-border:\s*(#[0-9a-f]{6})/i.exec(tokens)[1];
  const lightBlock = tokens.split('[data-theme="light"]')[1] || '';
  const lightControl = /--control-border:\s*(#[0-9a-f]{6})/i.exec(lightBlock)[1];
  assert.ok(ratio(darkControl, '#171a23') >= 3, `dark control border ${darkControl} meets 3:1 on surface`);
  assert.ok(ratio(lightControl, '#ffffff') >= 3, `light control border ${lightControl} meets 3:1 on surface`);
});

test('ts_backend: 127.0.0.1 only, token required, real health, clean shutdown, no orphan', async () => {
  const token = 'test-token-' + Date.now();
  const { proc, dataDir, base } = await startBackend(token);

  try {
    // health: no token needed, localhost, real
    const h = await fetch(`${base}/v1/system/health`);
    assert.equal(h.status, 200);
    const body = await h.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.training_in_process, false);
    assert.equal(typeof body.pid, 'number');
    assert.equal(body.bind.localhost_only, true);

    // bound to localhost only
    assert.ok(base.startsWith('http://127.0.0.1'));

    // slice 1 storage is live: the real DB exists in the isolated data dir and its
    // schema level matches what health reports
    assert.equal(body.database, true);
    const userVersion = execFileSync(pythonPath(), [
      '-c',
      'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("PRAGMA user_version").fetchone()[0])',
      path.join(dataDir, 'ts_backend.db'),
    ], { encoding: 'utf8' }).trim();
    assert.equal(Number(userVersion), body.schema_version, 'DB schema matches health.schema_version');

    // shutdown requires token
    const unauth = await fetch(`${base}/v1/system/shutdown`, { method: 'POST' });
    assert.equal(unauth.status, 401);
    // bad host rejected (raw HTTP; undici won't let us forge Host via fetch)
    const port = Number(new URL(base).port);
    const badHostStatus = await new Promise((resolve, reject) => {
      const http = require('node:http');
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/system/health', method: 'GET', headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(badHostStatus, 400);
    // bad origin rejected
    const badOrigin = await fetch(`${base}/v1/system/health`, { headers: { origin: 'http://evil.example' } });
    assert.equal(badOrigin.status, 403);

    // authorized shutdown: 200, and the backend exits itself (no kill needed)
    const exitedPromise = new Promise((r) => proc.on('exit', () => r(true)));
    const auth = await fetch(`${base}/v1/system/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    assert.equal(auth.status, 200);
    const exited = await Promise.race([
      exitedPromise,
      new Promise((r) => setTimeout(() => r(false), 8000)),
    ]);
    assert.ok(exited, 'backend exits itself after an authorized shutdown');
  } finally {
    killTree(proc.pid);
    await new Promise((r) => { proc.on('exit', r); setTimeout(r, 2000); });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  // no orphan python left from this backend
  if (isWin) {
    let out = '';
    try { out = execFileSync('tasklist', ['/FI', `PID eq ${proc.pid}`, '/NH'], { encoding: 'utf8' }); } catch { out = ''; }
    assert.ok(!out.includes(String(proc.pid)), 'no leftover backend process');
  } else {
    let alive = true;
    try { process.kill(proc.pid, 0); } catch { alive = false; }
    assert.ok(!alive, 'no leftover backend process');
  }
});

test('forge packaging gate rejects an incomplete bundled runtime', () => {
  const forge = require(path.join(desktopRoot, 'forge.config.cjs'));
  assert.equal(typeof forge.assertBundledRuntime, 'function');
  const missingRoot = path.join(os.tmpdir(), `tuningsea-missing-runtime-${Date.now()}`);
  assert.throws(() => forge.assertBundledRuntime(missingRoot), /build_runtime\.ps1/);
  if (fs.existsSync(forge.bundledPython)) {
    forge.assertBundledRuntime();
  } else {
    assert.throws(() => forge.assertBundledRuntime(), /build_runtime\.ps1/);
  }
});

test('CSP copies in index.html and the main session header agree', () => {
  const html = fs.readFileSync(path.join(desktopRoot, 'ui', 'index.html'), 'utf8');
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
  assert.ok(meta, 'CSP meta present');
  const main = fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8');
  const start = main.indexOf("'Content-Security-Policy': [");
  const block = main.slice(start, main.indexOf('],', start));
  const session = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]).join('');
  assert.ok(session.includes("frame-ancestors 'none'"), 'session CSP carries frame-ancestors');
  assert.equal(session.replace("frame-ancestors 'none'; ", ''), meta, 'CSP copies match modulo frame-ancestors (ignored in meta)');
});

test('per-launch token is random 256-bit in main, not in renderer/preload source', () => {
  const main = fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8');
  assert.ok(main.includes("crypto.randomBytes(32).toString('hex')"), 'random 256-bit token');
  assert.ok(main.includes("authorization: `Bearer ${launchToken}`"), 'main adds auth');
  const preload = fs.readFileSync(path.join(desktopRoot, 'preload.cjs'), 'utf8');
  assert.ok(!/launchToken/.test(preload), 'preload has no token');
  const rendererSrc = ['app.js', 'api.js', 'helpers.js', 'runtime.js', 'machine.js', 'data.js', 'models.js', 'training.js', 'evaluation.js', 'library.js', 'history.js', 'settings.js', 'guided.js', 'screens.js'].map((f) => fs.readFileSync(path.join(desktopRoot, 'ui', f), 'utf8')).join('\n');
  assert.ok(!/Bearer/.test(rendererSrc) && !/launchToken/.test(rendererSrc), 'renderer has no token');
  assert.ok(main.includes("sandbox: true") && main.includes("contextIsolation: true") && main.includes("nodeIntegration: false"));
});

test('slice 1 system endpoints: hardware, preflight, settings (+ 401s)', async () => {
  const token = 'test-token-' + Date.now();
  const { proc, dataDir, base } = await startBackend(token);
  const hwPath = `${base}/v1/system/hardware`;
  const pfPath = `${base}/v1/system/preflight`;
  const stPath = `${base}/v1/system/settings`;
  const rtPath = `${base}/v1/system/runtime`;

  try {
    // every slice-1 route requires the per-launch token
    const protectedRoutes = [
      { path: hwPath, method: 'GET' },
      { path: pfPath, method: 'GET' },
      { path: stPath, method: 'GET' },
      { path: stPath, method: 'PUT', body: '{}' },
      { path: rtPath, method: 'GET' },
      { path: `${rtPath}/install`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/datasets/import`, method: 'POST', body: '{"path":"x"}' },
      { path: `${base}/v1/system/datasets`, method: 'GET' },
      { path: `${base}/v1/system/datasets/stats`, method: 'POST', body: '{"stem":"x"}' },
      { path: `${base}/v1/system/models`, method: 'GET' },
      { path: `${base}/v1/system/models/recommend`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/models/download`, method: 'POST', body: '{"repo_id":"x"}' },
      { path: `${base}/v1/system/training/start`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/training/jobs`, method: 'GET' },
      { path: `${base}/v1/system/training/stop`, method: 'POST', body: '{"job_id":1}' },
      { path: `${base}/v1/system/evaluation/ask`, method: 'POST', body: '{"run_id":1,"prompt":"hi"}' },
      { path: `${base}/v1/system/evaluation/score`, method: 'POST', body: '{"run_id":1,"split":"validation"}' },
      { path: `${base}/v1/system/evaluation/chat`, method: 'POST', body: '{"run_id":1,"prompt":"hi"}' },
      { path: `${base}/v1/system/evaluation/scores?id=1`, method: 'GET' },
      { path: `${base}/v1/system/training/job?id=1`, method: 'GET' },
      { path: `${base}/v1/system/training/resume`, method: 'POST', body: '{"job_id":1}' },
      { path: `${base}/v1/system/library`, method: 'GET' },
      { path: `${base}/v1/system/exports/start`, method: 'POST', body: '{"run_id":1,"kind":"adapter","idempotency_key":"k"}' },
      { path: `${base}/v1/system/exports`, method: 'GET' },
      { path: `${base}/v1/system/exports/cancel`, method: 'POST', body: '{"export_id":1}' },
      { path: `${base}/v1/system/history/runs`, method: 'GET' },
      { path: `${base}/v1/system/history/runs/item?id=1`, method: 'GET' },
      { path: `${base}/v1/system/history/projects`, method: 'GET' },
      { path: `${base}/v1/system/projects`, method: 'GET' },
      { path: `${base}/v1/system/projects`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/projects/item?id=1`, method: 'GET' },
      { path: `${base}/v1/system/projects/rename`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/projects/archive`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/projects/set-dataset`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/projects/delete`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/diagnostics`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/hf-token`, method: 'POST', body: '{"token":"hf_synthetic"}' },
      { path: `${rtPath}/cancel`, method: 'POST', body: '{}' },
      { path: `${base}/v1/system/models/download`, method: 'GET' },
      { path: `${base}/v1/system/models/download/cancel`, method: 'POST', body: '{}' },
    ];
    for (const route of protectedRoutes) {
      const res = await fetch(route.path, {
        method: route.method,
        headers: route.body ? { 'content-type': 'application/json' } : {},
        body: route.body,
      });
      assert.equal(res.status, 401, `${route.method} ${route.path} without token must be 401`);
      const err = await res.json();
      assert.equal(err.error.code, 'unauthorized');
    }

    // GET /v1/system/hardware: real measured values, never mock data
    const hwRes = await fetch(hwPath, { headers: auth(token) });
    assert.equal(hwRes.status, 200);
    const hw = await hwRes.json();
    assert.ok(typeof hw.checked_at === 'string' && !Number.isNaN(Date.parse(hw.checked_at)));
    const healthNow = await (await fetch(`${base}/v1/system/health`)).json();
    assert.equal(hw.schema_version, healthNow.schema_version, 'hardware schema matches health (no hardcoded version)');
    assert.ok(hw.ram.total_bytes > 0, 'RAM measured');
    assert.ok(hw.ram.available_bytes >= 0 && hw.ram.available_bytes <= hw.ram.total_bytes);
    assert.ok(hw.cpu.logical_cores >= 1, 'CPU cores measured');
    assert.equal(typeof hw.gpu.present, 'boolean');
    if (hw.gpu.present && hw.gpu.vram_total_bytes !== null) assert.ok(hw.gpu.vram_total_bytes > 0);
    assert.equal(typeof hw.internet.online, 'boolean');
    assert.ok(['high', 'medium', 'low', 'unsupported'].includes(hw.machine_sense.tier));
    assert.equal(hw.machine_sense.unverified, true);
    assert.ok(Array.isArray(hw.machine_sense.fit) && hw.machine_sense.fit.length > 0);
    assert.ok(hw.disk.data_directory.path.length > 0 && hw.disk.data_directory.free_bytes >= 0);
    // no hard-coded fake GPU names in the payload path: if a name is reported it matches what smi/torch say
    if (hw.gpu.name) assert.ok(typeof hw.gpu.name === 'string' && hw.gpu.name.trim().length > 0);

    // GET /v1/system/preflight: hardware-only readiness check
    const pfRes = await fetch(pfPath, { headers: auth(token) });
    assert.equal(pfRes.status, 200);
    const pf = await pfRes.json();
    assert.equal(typeof pf.ok, 'boolean');
    assert.ok(Array.isArray(pf.blockers) && Array.isArray(pf.warnings));
    assert.ok(!Number.isNaN(Date.parse(pf.checked_at)));
    assert.equal(pf.tier, hw.machine_sense.tier, 'same machine classifies the same way');
    assert.equal(pf.unverified, true);
    for (const item of [...pf.blockers, ...pf.warnings]) {
      assert.ok(item.code && item.message, 'check items carry code + message');
    }
    // this test machine has >=10GB disk free; the disk blocker must not fire falsely
    assert.ok(!pf.blockers.some((b) => b.code === 'low_disk' && hw.disk.data_directory.free_bytes > 10 * 1024 ** 3));

    // both checks were recorded (append-only snapshots)
    const snapshots = Number(execFileSync(pythonPath(), [
      '-c',
      'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("SELECT COUNT(*) FROM hardware_snapshot").fetchone()[0])',
      path.join(dataDir, 'ts_backend.db'),
    ], { encoding: 'utf8' }).trim());
    assert.ok(snapshots >= 2, `hardware + preflight each append a snapshot (saw ${snapshots})`);

    // GET /v1/system/settings: default = this isolated data dir
    const stGet = await fetch(stPath, { headers: auth(token) });
    assert.equal(stGet.status, 200);
    const st = await stGet.json();
    assert.equal(st.data_directory, dataDir);

    // PUT roundtrip: a real path persists
    const newDir = path.join(dataDir, 'training outputs');
    const putRes = await fetch(stPath, {
      method: 'PUT',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ data_directory: newDir }),
    });
    assert.equal(putRes.status, 200);
    const updated = await putRes.json();
    assert.equal(updated.data_directory, newDir);
    const stAgain = await fetch(stPath, { headers: auth(token) });
    assert.equal((await stAgain.json()).data_directory, newDir, 'PUT persisted');

    // failure paths: invalid values -> 422 envelope, malformed body -> 400 envelope
    const badCases = [
      { data_directory: 'relative/path' },
      { data_directory: '' },
      { telemetry: 'on' },
    ];
    for (const body of badCases) {
      const res = await fetch(stPath, {
        method: 'PUT',
        headers: { ...auth(token), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 422, `rejects ${JSON.stringify(body)}`);
      const err = await res.json();
      assert.equal(err.error.code, 'invalid_settings');
      assert.ok(err.error.message.length > 0);
    }
    const malformed = await fetch(stPath, {
      method: 'PUT',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, 'bad_json');

    // failures persisted nothing: settings still the last valid value
    const stFinal = await fetch(stPath, { headers: auth(token) });
    assert.equal((await stFinal.json()).data_directory, newDir);

    // runtime installer (packaging spike): status shape, no download started,
    // and an unknown package is rejected before any network work
    const rt = await (await fetch(rtPath, { headers: auth(token) })).json();
    assert.equal(typeof rt.state, 'string');
    assert.ok(Array.isArray(Object.keys(rt.installed)));
    assert.equal(rt.packages.bitsandbytes.label, '4-bit support (bitsandbytes)');
    assert.ok(rt.packages.torch_cuda.size_bytes > rt.packages.torch_cpu.size_bytes, 'CUDA build is the heavy one');
    assert.equal(typeof rt.online, 'boolean');
    assert.ok(rt.disk_free_bytes >= 0);
    const badPkg = await fetch(`${rtPath}/install`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ packages: ['not-a-package'] }),
    });
    assert.equal(badPkg.status, 422);
    assert.equal((await badPkg.json()).error.code, 'invalid_packages');

    // mode setting (DESIGN 1.2): defaults to simple, persists when switched
    const modeDefault = await (await fetch(stPath, { headers: auth(token) })).json();
    assert.equal(modeDefault.mode, 'simple', 'mode defaults to simple');
    const modePut = await fetch(stPath, {
      method: 'PUT',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'advanced' }),
    });
    assert.equal(modePut.status, 200);
    assert.equal((await modePut.json()).mode, 'advanced');
    const modeBad = await fetch(stPath, {
      method: 'PUT',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'everything' }),
    });
    assert.equal(modeBad.status, 422);
    assert.equal((await modeBad.json()).error.code, 'invalid_settings');
    // restore simple for the rest of the run: switching loses no other setting
    await fetch(stPath, {
      method: 'PUT',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'simple' }),
    });
    const afterMode = await (await fetch(stPath, { headers: auth(token) })).json();
    assert.equal(afterMode.data_directory, newDir, 'mode switch keeps data_directory');

    // storage (Settings screen): overview categories, disk check, bool
    // settings, guarded deletes, and choose-current-location marking.
    assert.equal(afterMode.keep_all_checkpoints, false, 'keep_all_checkpoints defaults false');
    assert.equal(afterMode.storage_location_chosen, false, 'location not chosen yet on a fresh install');
    assert.equal(afterMode.managed_root, dataDir, 'managed root reported');
    const storageUnauth = await fetch(`${base}/v1/system/storage`);
    assert.equal(storageUnauth.status, 401, 'storage requires the launch token');
    const storageRes = await fetch(`${base}/v1/system/storage`, { headers: auth(token) });
    assert.equal(storageRes.status, 200);
    const storage = await storageRes.json();
    for (const key of ['runtime', 'models', 'runs', 'exports', 'caches', 'logs']) {
      assert.ok(storage.categories[key] && typeof storage.categories[key].bytes === 'number', `category ${key} reported`);
    }
    assert.ok(storage.total_bytes >= 0 && storage.disk.managed_root.free_bytes >= 0);
    const diskCheckRes = await fetch(`${base}/v1/system/storage/disk-check`, {
      method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ path: path.join(dataDir, 'elsewhere') }),
    });
    assert.equal(diskCheckRes.status, 200);
    const diskCheck = await diskCheckRes.json();
    assert.ok(diskCheck.free_bytes > 0 && diskCheck.current_data_bytes >= 0);
    const diskBad = await fetch(`${base}/v1/system/storage/disk-check`, {
      method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'relative/path' }),
    });
    assert.equal(diskBad.status, 422);
    assert.equal((await diskBad.json()).error.code, 'invalid_path');
    const keepPut = await fetch(stPath, {
      method: 'PUT', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ keep_all_checkpoints: true }),
    });
    assert.equal((await keepPut.json()).keep_all_checkpoints, true, 'keep-all checkpoints persists');
    await fetch(stPath, {
      method: 'PUT', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ keep_all_checkpoints: false }),
    }).then((r) => r.json());
    const delModel404 = await fetch(`${base}/v1/system/storage/delete-model`, {
      method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ repo_id: 'Nobody/Nothing-1B' }),
    });
    assert.equal(delModel404.status, 404);
    const delRun404 = await fetch(`${base}/v1/system/storage/delete-run`, {
      method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: 987654 }),
    });
    assert.equal(delRun404.status, 404);
    const delExport404 = await fetch(`${base}/v1/system/storage/delete-export`, {
      method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ export_id: 987654 }),
    });
    assert.equal(delExport404.status, 404);
    const chooseHere = await fetch(`${base}/v1/system/storage/location`, {
      method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ path: dataDir }),
    });
    assert.equal(chooseHere.status, 200);
    const chooseHereBody = await chooseHere.json();
    assert.equal(chooseHereBody.moved, false, 'choosing the current folder marks it chosen without a copy');
    assert.equal(chooseHereBody.settings.storage_location_chosen, true);

    // datasets (slice 2): plain error codes; the example-data and
    // starter-template routes are removed end to end (R-049, R-067)
    const tplRes = await fetch(`${base}/v1/system/datasets/template`, { headers: auth(token) });
    assert.equal(tplRes.status, 404, 'starter-template route removed (R-067)');
    const exRes = await fetch(`${base}/v1/system/datasets/example`, { method: 'POST', headers: auth(token) });
    assert.equal(exRes.status, 404, 'example-data route removed (R-049)');
    const badImport = await fetch(`${base}/v1/system/datasets/import`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ path: path.join(dataDir, 'does-not-exist.csv') }),
    });
    assert.equal(badImport.status, 422);
    assert.equal((await badImport.json()).error.code, 'file_not_found');

    // dataset insights (R-027/R-073): registry + measured stats over HTTP
    // (the data directory can be a subfolder after the storage tests above)
    const settingsProbe = await (await fetch(`${base}/v1/system/settings`, { headers: auth(token) })).json();
    const vizDir = path.join(settingsProbe.data_directory, 'datasets');
    fs.mkdirSync(vizDir, { recursive: true });
    fs.writeFileSync(
      path.join(vizDir, 'insights-train.jsonl'),
      [1, 2, 3].map((i) => JSON.stringify({ instruction: `Question ${i}?`, output: `Answer number ${i}.` })).join('\n') + '\n'
    );
    const dsList = await fetch(`${base}/v1/system/datasets`, { headers: auth(token) });
    assert.equal(dsList.status, 200);
    const dsListBody = await dsList.json();
    const listed = dsListBody.datasets.find((d) => d.stem === 'insights');
    assert.ok(listed && listed.examples === 3, `saved dataset listed with real counts: ${JSON.stringify(dsListBody.datasets)}`);
    const statsRes = await fetch(`${base}/v1/system/datasets/stats`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ stem: 'insights' }),
    });
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.equal(stats.examples, 3);
    assert.ok(Array.isArray(stats.quality.checks) && typeof stats.quality.score === 'number', 'stats carry checks + score');
    assert.ok(stats.preview.train.length === 3, 'preview rows are clipped rows from the file');
    const statsBad = await fetch(`${base}/v1/system/datasets/stats`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ stem: '../escape' }),
    });
    assert.equal(statsBad.status, 422);
    assert.equal((await statsBad.json()).error.code, 'invalid_stem');

    // models (slice 3): curated catalog, estimated recommendation, allowlist enforced
    const catRes = await fetch(`${base}/v1/system/models`, { headers: auth(token) });
    assert.equal(catRes.status, 200);
    const catalog = (await catRes.json()).models;
    assert.ok(catalog.length >= 3, 'catalog has entries');
    for (const m of catalog) {
      assert.ok(m.id && m.license && m.template && m.size_bytes > 0 && typeof m.gated === 'boolean', `catalog entry complete: ${m.id}`);
      assert.ok(!('files' in m), 'list view omits per-file manifest');
    }
    assert.ok(catalog.some((m) => m.id === 'Qwen/Qwen2.5-1.5B-Instruct'), 'verified Qwen entry present');
    const recRes = await fetch(`${base}/v1/system/models/recommend`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'low', vram_gb: 4 }),
    });
    assert.equal(recRes.status, 200);
    const rec = await recRes.json();
    assert.equal(rec.recommended_id, 'Qwen/Qwen2.5-1.5B-Instruct', 'largest estimated fit for 4 GB');
    assert.equal(rec.estimated, true, 'fit stays estimated while tiers are unverified');
    const unknownDl = await fetch(`${base}/v1/system/models/download`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ repo_id: 'Evil/not-approved' }),
    });
    assert.equal(unknownDl.status, 422);
    assert.equal((await unknownDl.json()).error.code, 'unknown_model', 'only allowlist models download');
    const dlStatus = await (await fetch(`${base}/v1/system/models/download`, { headers: auth(token) })).json();
    assert.equal(typeof dlStatus.state, 'string');

    // training (slice 4): jobs list shape, allowlist + preflight failures are plain
    const jobsRes = await fetch(`${base}/v1/system/training/jobs`, { headers: auth(token) });
    assert.equal(jobsRes.status, 200);
    assert.ok(Array.isArray((await jobsRes.json()).jobs));
    const badJob = await fetch(`${base}/v1/system/training/job?id=999999`, { headers: auth(token) });
    assert.equal(badJob.status, 404);
    assert.equal((await badJob.json()).error.code, 'job_not_found');
    const badStart = await fetch(`${base}/v1/system/training/start`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ repo_id: 'Evil/not-approved', dataset_stem: 'x', tier: 'low' }),
    });
    assert.equal(badStart.status, 422);
    assert.equal((await badStart.json()).error.code, 'unknown_model');
    const noModelStart = await fetch(`${base}/v1/system/training/start`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ repo_id: 'Qwen/Qwen2.5-0.5B-Instruct', dataset_stem: 'example-questions', tier: 'low' }),
    });
    assert.equal(noModelStart.status, 422, 'preflight blocks training without the downloaded model');
    const preflightErr = (await noModelStart.json()).error;
    assert.equal(preflightErr.code, 'model_not_installed');
    assert.ok(Array.isArray(preflightErr.blockers) && preflightErr.blockers.length >= 1);

    // evaluation (slice 5): unknown run + bad split are plain coded errors
    const badAsk = await fetch(`${base}/v1/system/evaluation/ask`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: 999999, prompt: 'hi?' }),
    });
    assert.equal(badAsk.status, 404);
    assert.equal((await badAsk.json()).error.code, 'job_not_found');
    const badScore = await fetch(`${base}/v1/system/evaluation/score`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: 999999, split: 'train' }),
    });
    assert.equal(badScore.status, 422);
    assert.equal((await badScore.json()).error.code, 'invalid_split');

    // strict ids: JSON true must not act as run_id 1; bad query ids use the envelope
    const boolAsk = await fetch(`${base}/v1/system/evaluation/ask`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: true, prompt: 'hi?' }),
    });
    assert.equal(boolAsk.status, 400);
    assert.equal((await boolAsk.json()).error.code, 'bad_json');
    const badScoresId = await fetch(`${base}/v1/system/evaluation/scores?id=abc`, { headers: auth(token) });
    assert.equal(badScoresId.status, 400);
    assert.equal((await badScoresId.json()).error.code, 'invalid_id');
    const unicodeId = await fetch(`${base}/v1/system/evaluation/scores?id=%C2%B2`, { headers: auth(token) });
    assert.equal(unicodeId.status, 400, 'unicode digit id is a clean 400, not a 500');
    assert.equal((await unicodeId.json()).error.code, 'invalid_id');

    // history (slice 7): empty-state shapes over HTTP, strict pagination parsing
    const histRes = await fetch(`${base}/v1/system/history/runs?limit=2&offset=0`, { headers: auth(token) });
    assert.equal(histRes.status, 200);
    const histBody = await histRes.json();
    assert.ok(Array.isArray(histBody.items) && typeof histBody.total === 'number', 'history runs envelope');
    const projRes = await fetch(`${base}/v1/system/history/projects`, { headers: auth(token) });
    assert.equal(projRes.status, 200);
    assert.ok(Array.isArray((await projRes.json()).projects), 'history projects envelope');
    const histMissing = await fetch(`${base}/v1/system/history/runs/item?id=999999`, { headers: auth(token) });
    assert.equal(histMissing.status, 404);
    assert.equal((await histMissing.json()).error.code, 'job_not_found');
    const histBadLimit = await fetch(`${base}/v1/system/history/runs?limit=%C2%B2&offset=0`, { headers: auth(token) });
    assert.equal(histBadLimit.status, 400);
    assert.equal((await histBadLimit.json()).error.code, 'invalid_id');

    // real projects (schema v5): create/duplicate/detail/rename/active/archive/delete
    const projCreate = await fetch(`${base}/v1/system/projects`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Node Quiz', goal: 'answer' }),
    });
    assert.equal(projCreate.status, 200);
    const nodeProject = await projCreate.json();
    assert.equal(nodeProject.name, 'Node Quiz');
    assert.equal(nodeProject.goal, 'answer');
    const projDup = await fetch(`${base}/v1/system/projects`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'node quiz', goal: 'style' }),
    });
    assert.equal(projDup.status, 409);
    assert.equal((await projDup.json()).error.code, 'name_taken');
    const projBadGoal = await fetch(`${base}/v1/system/projects`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Other', goal: 'bogus' }),
    });
    assert.equal(projBadGoal.status, 422);
    const projList = await (await fetch(`${base}/v1/system/projects`, { headers: auth(token) })).json();
    assert.ok(projList.projects.some((p) => p.id === nodeProject.id), 'projects list contains created project');
    const projItem = await (await fetch(`${base}/v1/system/projects/item?id=${nodeProject.id}`, { headers: auth(token) })).json();
    assert.equal(projItem.name, 'Node Quiz');
    assert.ok(projItem.delete_preview && typeof projItem.delete_preview.total_bytes === 'number', 'project detail carries delete preview');
    const projRename = await fetch(`${base}/v1/system/projects/rename`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ id: nodeProject.id, name: 'Node Quiz Two' }),
    });
    assert.equal((await projRename.json()).name, 'Node Quiz Two');
    const setActive = await fetch(stPath, {
      method: 'PUT',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ active_project_id: nodeProject.id }),
    });
    assert.equal((await setActive.json()).active_project_id, nodeProject.id, 'active project persists in settings');
    const projArchive = await fetch(`${base}/v1/system/projects/archive`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ id: nodeProject.id, archived: true }),
    });
    assert.equal((await projArchive.json()).archived, true);
    const projListAfterArchive = await (await fetch(`${base}/v1/system/projects`, { headers: auth(token) })).json();
    assert.ok(!projListAfterArchive.projects.some((p) => p.id === nodeProject.id), 'archived project leaves the active list');
    assert.equal(projListAfterArchive.active_project_id, null, 'archiving the active project clears it');
    const projUnarchive = await fetch(`${base}/v1/system/projects/archive`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ id: nodeProject.id, archived: false }),
    });
    assert.equal((await projUnarchive.json()).archived, false);
    const projDelete = await fetch(`${base}/v1/system/projects/delete`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ id: nodeProject.id, mode: 'list_only' }),
    });
    assert.equal((await projDelete.json()).deleted, true);
    const projGone = await fetch(`${base}/v1/system/projects/item?id=${nodeProject.id}`, { headers: auth(token) });
    assert.equal(projGone.status, 404);

    // library (slice 6): empty on a fresh DB, then a real adapter export is idempotent
    const libEmpty = await (await fetch(`${base}/v1/system/library`, { headers: auth(token) })).json();
    assert.deepEqual(libEmpty.items, []);
    const seededOutput = path.join(dataDir, 'runs', '4242', 'output');
    fs.mkdirSync(seededOutput, { recursive: true });
    fs.writeFileSync(path.join(seededOutput, 'adapter_config.json'), '{}');
    fs.writeFileSync(path.join(seededOutput, 'adapter_model.safetensors'), 'fake-weights');
    const seededRunId = Number(execFileSync(pythonPath(), [
      '-c',
      'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); cur=c.execute("INSERT INTO runs(status,repo_id,dataset_stem,tier,quantization,preset_json,output_dir,log_path) VALUES (\'completed\',\'Qwen/Qwen2.5-0.5B-Instruct\',\'drill\',\'low\',\'4bit\',\'{}\',?, \'\')", (sys.argv[2],)); c.commit(); print(cur.lastrowid)',
      path.join(dataDir, 'ts_backend.db'),
      seededOutput,
    ], { encoding: 'utf8' }).trim());
    const libOne = await (await fetch(`${base}/v1/system/library`, { headers: auth(token) })).json();
    assert.equal(libOne.items.length, 1);
    assert.equal(libOne.items[0].run_id, seededRunId);
    assert.equal(libOne.items[0].adapter.usable, true);

    const exportStart = await fetch(`${base}/v1/system/exports/start`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: seededRunId, kind: 'adapter', idempotency_key: 'node-export-1' }),
    });
    assert.equal(exportStart.status, 200);
    const started = await exportStart.json();
    let exported = started;
    for (let i = 0; i < 100 && exported.status !== 'completed'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const exportList = await (await fetch(`${base}/v1/system/exports?run_id=${seededRunId}`, { headers: auth(token) })).json();
      exported = (exportList.exports || []).find((e) => e.id === started.id) || exported;
    }
    assert.equal(exported.status, 'completed');
    assert.ok(fs.existsSync(path.join(exported.dest_path, 'adapter_model.safetensors')));
    const exportAgain = await (await fetch(`${base}/v1/system/exports/start`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: seededRunId, kind: 'adapter', idempotency_key: 'node-export-1' }),
    })).json();
    assert.equal(exportAgain.id, started.id, 'same idempotency key returns the same export');
    const badKind = await fetch(`${base}/v1/system/exports/start`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({ run_id: seededRunId, kind: 'gguf', idempotency_key: 'node-export-2' }),
    });
    assert.equal(badKind.status, 422);
    assert.equal((await badKind.json()).error.code, 'invalid_kind');
  } finally {
    await stopBackend({ proc, dataDir });
  }
});

test('UI fluid polish: light hero wordmark is deep iris + motion components wired', () => {
  const uiDir = path.join(desktopRoot, 'ui');
  const tokens = fs.readFileSync(path.join(uiDir, 'tokens.css'), 'utf8');
  const lightBlock = tokens.slice(tokens.indexOf('LIGHT map'));
  const heroA = /--hero-wordmark-a:\s*(#[0-9a-f]{6})/i.exec(lightBlock);
  const heroB = /--hero-wordmark-b:\s*(#[0-9a-f]{6})/i.exec(lightBlock);
  assert.ok(heroA && heroB, 'light hero wordmark tokens present');
  const lum = (hex) => {
    const h = hex.replace('#', '');
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  for (const tok of [heroA[1], heroB[1]]) {
    const r = parseInt(tok.slice(1, 3), 16);
    const g = parseInt(tok.slice(3, 5), 16);
    const b = parseInt(tok.slice(5, 7), 16);
    assert.ok(b > r + 40 && b > g + 20, `light hero token ${tok} is iris/indigo, not black`);
    assert.ok(ratio(tok, '#aeb0f6') >= 3, `light hero token ${tok} meets 3:1 on the light wave`);
  }

  const css = fs.readFileSync(path.join(uiDir, 'styles.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  assert.ok(html.includes('class="nav-pill"') && css.includes('--nav-pill-y'), 'sliding nav indicator present');
  assert.ok(appSrc.includes('syncNavPill') && appSrc.includes('markNav'), 'nav pill follows the active route');
  assert.ok(appSrc.includes('document.startViewTransition') && css.includes('::view-transition-new(app-view)'), 'route view transitions wired');
  assert.ok(appSrc.includes('toggleThemeWithReveal') && css.includes('ts-theme-reveal'), 'circular theme reveal wired');
  assert.ok(!appSrc.includes('initSpotlight') && !css.includes('--spot-x'), 'pointer spotlight removed');
  assert.ok(css.includes('details.details::details-content'), 'details accordion easing present');
  assert.ok(appSrc.includes('prefersReducedMotion') && css.includes('prefers-reduced-motion: reduce') && css.includes('html.reduce-motion'), 'reduced motion honoured');
});

