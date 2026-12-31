'use strict';
/* machine.js — measured hardware (GET /v1/system/hardware) and the
 * Machine Sense card, plus the readiness check (preflight). This is the
 * real-data replacement for the original mock machineSense() card: same
 * `.card`/`.verdict`/`.metric`/`.meter` markup, backend payload in.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    hardware: null,   // last hardware payload (machine_sense inside)
    preflight: null,  // last preflight payload
    health: null,     // last health payload
  };

  function invalidateHardware() {
    state.hardware = null;
    state.preflight = null;
  }
  function invalidateAll() {
    state.hardware = null;
    state.preflight = null;
    state.health = null;
  }

  // --- backend lifecycle machine ----------------------------------------
  // One explicit state for the local service instead of scattered flags:
  //   starting -> ready -> restarting -> ready, with failed as the
  //   recoverable stop. Transitions are validated (an illegal one is
  //   ignored and logged, never applied), every armed phase carries a
  //   deadline, and 'restarting' polls health so nothing can claim 'ready'
  //   while the service is still down.
  const LIFECYCLE_TIMEOUT_MS = 45000;
  const LIFECYCLE_POLL_MS = 1000;
  const LEGAL_PHASES = {
    starting: ['ready', 'failed', 'restarting'],
    ready: ['restarting', 'failed'],
    restarting: ['ready', 'failed'],
    failed: ['restarting', 'ready'],
  };
  const ARMED_PHASES = ['starting', 'restarting'];

  state.lifecycle = {
    phase: 'starting',
    since: Date.now(),
    reason: '',
    deadline: Date.now() + LIFECYCLE_TIMEOUT_MS,
  };

  let watchdogTimer = null;
  let pollTimer = null;
  let bannerEl = null;

  function disarmTimers() {
    if (watchdogTimer != null) { clearTimeout(watchdogTimer); watchdogTimer = null; }
    if (pollTimer != null) { clearTimeout(pollTimer); pollTimer = null; }
  }

  function scheduleWatchdog() {
    if (watchdogTimer != null) clearTimeout(watchdogTimer);
    const remaining = Math.max(0, state.lifecycle.deadline - Date.now());
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (checkDeadline()) return;
      scheduleWatchdog();
    }, remaining + 25);
  }

  function schedulePoll() {
    if (pollTimer != null) clearTimeout(pollTimer);
    // Returning the promise keeps the tick awaitable (tests drive timers
    // directly); in the page it simply runs the check.
    pollTimer = setTimeout(() => { pollTimer = null; return pollHealth(); }, LIFECYCLE_POLL_MS);
  }

  // True when an armed phase ran past its deadline; moves it to 'failed'.
  function checkDeadline(now = Date.now()) {
    const lc = state.lifecycle;
    if (!ARMED_PHASES.includes(lc.phase)) return false;
    if (!lc.deadline || now < lc.deadline) return false;
    return setPhase('failed', 'timeout');
  }

  async function pollHealth() {
    const phase = state.lifecycle.phase;
    if (phase !== 'restarting' && phase !== 'starting') return;
    state.health = null; // never trust a cached answer while starting/restarting
    let health = null;
    try { health = await ensureHealth(); } catch { health = null; }
    const current = state.lifecycle.phase;
    if (current !== 'restarting' && current !== 'starting') return;
    if (health) {
      // Confirm a real API route is ready before leaving boot/startup.
      let settingsOk = false;
      try {
        const s = await api.getSettings();
        settingsOk = api.ok(s) && !!s.data;
      } catch { settingsOk = false; }
      if (!settingsOk) { schedulePoll(); return; }
      // The health poll moves starting/restarting -> ready.
      if (!setPhase('ready', 'health')) return;
      // The exit path cleared every screen's state: refill from scratch.
      invalidateAll();
      const boot = typeof document.getElementById === 'function' && document.getElementById('boot-screen');
      if (boot && window.TS.shell && typeof window.TS.shell.finishBoot === 'function') {
        // finishBoot keeps the boot screen up until the workspace is warmed
        // and the first screen has painted, then removes it itself.
        window.TS.shell.finishBoot();
      } else if (window.TS.shell) {
        window.TS.shell.render(window.TS.shell.currentRoute());
      }
    } else {
      schedulePoll();
    }
  }

  // Persistent, actionable notice for a service that is restarting or
  // stopped. The boot screen owns startup failures (it has its own retry)
  // and a build without the preload bridge has no restart to offer, so
  // neither shows this banner.
  function syncBanner() {
    const phase = state.lifecycle.phase;
    const body = document.body;
    const bootVisible = typeof document.getElementById === 'function' && document.getElementById('boot-screen');
    const drop = () => { if (bannerEl) { bannerEl.remove(); bannerEl = null; } };
    if (!body || !api.available() || bootVisible
      || (phase !== 'failed' && phase !== 'restarting')) { drop(); return; }
    if (!bannerEl) {
      bannerEl = document.createElement('div');
      bannerEl.id = 'backend-lifecycle';
      bannerEl.className = 'ts-banner';
      bannerEl.setAttribute('role', 'alert');
      body.appendChild(bannerEl);
    }
    const S = (window.STRINGS && window.STRINGS.backendState) || {};
    bannerEl.innerHTML = phase === 'restarting'
      ? `<span>${h.esc(S.restarting || 'Restarting the local service\u2026')}</span>`
      : `<span>${h.esc(S.failed || 'The local service stopped. Your work is saved on this computer.')}</span>`
        + h.button(S.retry || 'Restart local service', 'backend-retry', 'small');
  }

  function setPhase(next, reason) {
    const current = state.lifecycle.phase;
    if (next === current) return false;
    if (!(LEGAL_PHASES[current] || []).includes(next)) {
      console.warn(`[machine] ignored illegal backend lifecycle transition ${current} -> ${next}`);
      return false;
    }
    const now = Date.now();
    state.lifecycle = {
      phase: next,
      since: now,
      reason: reason || '',
      deadline: ARMED_PHASES.includes(next) ? now + LIFECYCLE_TIMEOUT_MS : 0,
    };
    disarmTimers();
    if (ARMED_PHASES.includes(next)) {
      scheduleWatchdog();
      // Poll for both starting and restarting so a slow backend startup is
      // detected instead of giving up on the first health check.
      if (next === 'restarting' || next === 'starting') schedulePoll();
    }
    syncBanner();
    return true;
  }

  // The initial phase was set directly, not via setPhase, so arm it here
  // like any other armed phase: a boot that never answers must still reach
  // 'failed' on the deadline instead of hanging forever (found by CTL-BE-04).
  if (ARMED_PHASES.includes(state.lifecycle.phase)) {
    scheduleWatchdog();
    if (state.lifecycle.phase === 'restarting' || state.lifecycle.phase === 'starting') schedulePoll();
  }

  async function ensureHealth() {
    if (state.health) return state.health;
    const res = await api.health();
    if (api.ok(res) && res.data.status === 'ok') state.health = res.data;
    return state.health;
  }

  async function ensureHardware() {
    if (state.hardware) return state.hardware;
    const res = await api.hardware();
    if (api.ok(res) && res.data && res.data.machine_sense) state.hardware = res.data;
    return state.hardware;
  }

  // Plain-language verdict sentence shared by Guided step 0 and Projects.
  function verdictSentence(ms, gpu) {
    const S = h.simple();
    const fitRows = ms.fit || [];
    const fitting = fitRows.filter((f) => f.fits);
    const largest = fitting[fitting.length - 1];
    const cleanName = (label) => String(label || '').replace(/\s*\(.*\)\s*$/, '').trim();
    let color = 'green';
    let sentence = S.sentenceFit || 'Your computer can train small models.';
    if (ms.tier === 'low') { color = 'yellow'; sentence = S.sentenceSlow || ''; }
    if (ms.tier === 'unsupported') { color = 'red'; sentence = S.sentenceCannot || ''; }
    const offer = ms.tier === 'unsupported'
      ? (largest ? String(S.biggestThatFits || '').replace('{name}', cleanName(largest.label)) : (S.evenSmallestNeedsCard || ''))
      : '';
    const specs = `${S.graphicsMemory || 'Graphics memory'} ${gpu && gpu.present ? `${h.gb(gpu.vram_total_bytes)} GB` : 'n/a'} · ${S.memory || 'Memory'} ${h.gb((state.hardware && state.hardware.ram) ? state.hardware.ram.total_bytes : null)} GB · ${S.freeStorage || 'Free storage'} ${h.gb(((state.hardware && state.hardware.disk) || {}).data_directory ? state.hardware.disk.data_directory.free_bytes : null)} GB`;
    return { color, sentence, offer, specs };
  }

  // --- shared spec sheet: device identity + three measured key/value rows --
  // Reference: compact hardware inspectors (one line per fact, truncate with a
  // tooltip, hairline rows). Every value is measured; nothing is invented.
  function gpuIdentityHtml(gpu) {
    gpu = gpu || {};
    const name = gpu.present ? (gpu.name || 'Graphics processor') : 'No graphics processor detected';
    const glyph = h.iconSvg ? h.iconSvg('chip') : '';
    return `<div class="spec-identity">
      <span class="machine-gpu-glyph" aria-hidden="true">${glyph}</span>
      <span class="spec-name"${gpu.present ? ` title="${h.esc(name)}"` : ''}>${h.esc(name)}</span>
    </div>`;
  }

  function specTilesHtml(hw) {
    const gpu = (hw && hw.gpu) || {};
    const ram = (hw && hw.ram) || {};
    const disk = ((hw && hw.disk) || {}).data_directory || {};
    const vramTotal = gpu.vram_total_bytes;
    const tile = (key, value, unit) => `<div class="spec-tile">
        <span class="spec-key">${h.esc(key)}</span>
        <span class="spec-value">${h.esc(value)}${unit ? `<span class="spec-unit">${h.esc(unit)}</span>` : ''}</span>
      </div>`;
    const tileMissing = (key) => `<div class="spec-tile">
        <span class="spec-key">${h.esc(key)}</span>
        <span class="spec-value spec-value--text">Not detected</span>
      </div>`;
    const vramTile = vramTotal != null
      ? tile('Graphics memory', h.gb(vramTotal, 1), 'GB')
      : tileMissing('Graphics memory');
    const ramTile = ram.total_bytes != null
      ? tile('Memory', h.gb(ram.total_bytes, 0), 'GB')
      : tileMissing('Memory');
    const storageTile = disk.free_bytes != null
      ? tile('Free storage', h.gb(disk.free_bytes, 0), 'GB')
      : tileMissing('Free storage');
    return `<div class="spec-tiles">${vramTile}${ramTile}${storageTile}</div>`;
  }

  function machineSense(hw, preflight, expanded = false, collapsible = true, opts = {}) {
    const ms = hw.machine_sense;
    const gpu = hw.gpu || {};
    const tierLabels = { high: 'High', medium: 'Medium', low: 'Low', unsupported: 'Unsupported' };
    const gpuName = gpu.present ? (gpu.name || 'Graphics processor') : 'No graphics processor detected';
    const checkedAt = new Date(hw.checked_at);
    const fitStatus = (f) => (f.needs_4bit_support ? 'Needs 4-bit support' : f.fits ? 'Fits' : 'Too big');
    const usableGpu = Boolean(gpu.present && gpu.cuda_available);

    // Spec rows (identity + measured VRAM/RAM/storage) are the shared
    // specTilesHtml/gpuIdentityHtml helpers, reused by the Guided step.

    // --- fit ladder: every listed size, with this computer's ceiling -------
    const fitRows = ms.fit || [];
    let ceilingAt = -1;
    fitRows.forEach((f, i) => { if (f.fits && !f.needs_4bit_support) ceilingAt = i; });
    const rung = (f, ceiling) => {
      const state = f.needs_4bit_support ? 'blocked' : f.fits ? 'fit' : 'over';
      return `<li class="fit-rung fit-rung--${state}${ceiling ? ' fit-rung--ceiling' : ''}">
        <span class="fit-dot" aria-hidden="true"></span>
        <span class="fit-name" title="${h.esc(f.label)}">${h.esc(f.label)}</span>
        <span class="fit-status" title="${h.esc(f.reason)}">${h.esc(fitStatus(f))}</span>
        ${ceiling ? `<span class="fit-ceiling">${h.iconSvg ? h.iconSvg('check') : ''}Biggest that fits here</span>` : ''}
      </li>`;
    };
    let fitMessage = '';
    let fitLadder = '';
    if (!fitRows.length) fitMessage = 'No model sizes to compare yet.';
    else if (!usableGpu) fitMessage = 'Fit estimates need an NVIDIA graphics card.';
    else if (ceilingAt < 0) {
      fitMessage = ms.tier === 'unsupported'
        ? 'Every listed model needs more graphics memory than this card has.'
        : 'No listed model fits this computer.';
    } else if (ceilingAt === fitRows.length - 1) {
      fitMessage = 'Every listed model fits on this computer.';
    } else {
      // A window of at most three rungs ending at the first size out of
      // reach: the ceiling stays visible and the card stays compact enough
      // for its key content above the fold on any machine.
      const from = Math.max(0, ceilingAt - 1);
      fitLadder = `<ol class="fit-ladder">${fitRows.slice(from, ceilingAt + 2).map((f, i) => rung(f, from + i === ceilingAt)).join('')}</ol>`;
    }
    const fitBlockHtml = `<div class="fit-block">${fitLadder
      ? `<div class="fit-head"><span class="label fit-heading">Model size</span><span class="label fit-head-status">Status</span></div>${fitLadder}`
      : `<p class="meta fit-message">${h.esc(fitMessage)}</p>`}</div>`;

    const warnings = (ms.warnings || []).map((w) => `<p class="meta machine-warning">${h.esc(w)}</p>`).join('');
    // The runtime install panel lives inside the collapsed details on the
    // rails; the Guided wizard promotes it to a visible slot (opts).
    const runtimePanelHtml = (!ms.qlora.available && window.TS.runtime) ? window.TS.runtime.panelHtml() : '';
    const runtimeSlot = (opts.promoteRuntime && runtimePanelHtml)
      ? `<div class="machine-runtime"><div id="runtime-panel">${runtimePanelHtml}</div></div>`
      : '';
    const qloraPanel = (!opts.promoteRuntime && runtimePanelHtml)
      ? `<div id="runtime-panel">${runtimePanelHtml}</div>`
      : '';
    const qloraRow = !usableGpu
      ? `<div class="metric"><div class="row"><span>4-bit training (QLoRA)</span><span>Needs an NVIDIA graphics card</span></div></div>`
      : `<div class="metric">
        <div class="row"><span>4-bit training (QLoRA)</span><span>${ms.qlora.available ? 'Available' : 'Not available'}</span></div>
        ${qloraPanel}
      </div>`;
    const preflightHtml = !preflight ? '' : `
      <div class="metric"><div class="row"><span>Readiness check</span><span>${h.esc(new Date(preflight.checked_at).toLocaleTimeString('en-GB', { hour12: false }))}</span></div></div>
      ${preflight.ok && !preflight.warnings.length ? '<div class="meta">No blockers or warnings found.</div>' : ''}
      ${preflight.blockers.map((b) => `<div class="meta"><strong>Blocked:</strong> ${h.esc(b.message)}</div>`).join('')}
      ${preflight.warnings.map((w) => `<div class="meta"><strong>Warning:</strong> ${h.esc(w.message)}</div>`).join('')}`;
    const id = opts.id || 'machine-card';
    const cls = ['card', 'computer-panel', opts.className || ''].filter(Boolean).join(' ');
    const tierAttr = h.esc(['high', 'medium', 'low', 'unsupported'].includes(ms.tier) ? ms.tier : 'high');
    // Guided can pass the plain-language sentence as the headline (the wizard
    // step has room for a full sentence); the rails use the short verdict.
    const headline = opts.headline || ms.verdict;
    const checkButton = opts.hideCheck
      ? ''
      : h.iconButton('Check readiness again', 'preflight-check', 'refresh', 'ghost small', false, 'Check readiness again');
    const primaryAction = opts.primaryActionHtml
      ? `<div class="machine-primary-action">${opts.primaryActionHtml}</div>`
      : '';
    const detailsToggle = collapsible
      ? `<div class="machine-details-row"><button type="button" class="button ghost btn-ghost btn-sm machine-details-toggle" data-action="machine-details-toggle" aria-expanded="${expanded ? 'true' : 'false'}"><span class="machine-details-label">${expanded ? 'Hide details' : 'Show details'}</span>${h.iconSvg ? h.iconSvg('chevron') : ''}</button></div>`
      : '';
    return `<section class="${cls}" id="${h.esc(id)}" data-tier="${tierAttr}">
      <div class="card-head machine-head"><h2 class="label">Your computer</h2>${checkButton}</div>
      <div class="verdict"><div><strong class="bright">${h.esc(headline)}</strong>${ms.verdict_copy ? `<p class="verdict-copy">${h.esc(ms.verdict_copy)}</p>` : ''}</div></div>
      ${gpuIdentityHtml(gpu)}
      ${specTilesHtml(hw)}
      ${fitBlockHtml}
      ${warnings}
      ${runtimeSlot}
      ${primaryAction}
      ${detailsToggle}
      <div class="machine-details-body"${expanded ? '' : ' hidden'}>
      <div class="meta">Computer level: ${h.esc(tierLabels[ms.tier] || ms.tier)}</div>
      ${qloraRow}
      ${preflightHtml}
      ${opts.extraDetailsHtml || ''}
      <div class="meta">Last checked ${h.esc(checkedAt.toLocaleString('en-GB', { hour12: false }))}</div>
      </div>
    </section>`;
  }

  // Honest placeholder while the real measurement is in flight (no mock numbers).
  function checkingCard(id = 'machine-card', className = '') {
    const cls = ['card', 'computer-panel', className].filter(Boolean).join(' ');
    return `<section class="${cls}" id="${h.esc(id)}"><div class="card-head"><h2 class="label">Your computer</h2></div>
      <p class="muted">${h.dotMatrix('think', 'Checking this computer')}Checking this computer…</p></section>`;
  }

  async function runPreflight() {
    if (!api.available()) return;
    // Localized loading: swap only the machine card (dot-matrix checking
    // card in, fresh card out) instead of re-rendering the whole page.
    const card = h.$('#machine-card');
    // Keep whatever open/closed state the user currently has: the body is
    // authoritative (the toggle always exists on the collapsible variant).
    const detailsBody = card ? card.querySelector('.machine-details-body') : null;
    const expanded = detailsBody ? !detailsBody.hidden : true;
    const collapsible = card ? Boolean(card.querySelector('.machine-details-toggle')) : true;
    const original = card ? card.outerHTML : '';
    const cardId = card ? card.id : 'machine-card';
    const extraClass = card ? Array.from(card.classList).filter((c) => c === 'span-4' || c === 'span-8' || c === 'span-6' || c === 'span-12').join(' ') : '';
    const restore = () => {
      const cur = h.$('#' + cardId);
      if (cur && original) cur.outerHTML = original;
    };
    const startedAt = Date.now();
    if (card) card.outerHTML = checkingCard(cardId, extraClass);
    try {
      const pfRes = await api.preflight();
      if (pfRes.status !== 200 || !pfRes.data) {
        h.toast('The readiness check could not run. Try again.');
        restore();
        return;
      }
      state.preflight = pfRes.data;
      state.hardware = null;
      await ensureHardware();
      // Hold the checking card briefly so the loading is evident even
      // when the backend answers instantly (same floor as projects).
      const waitMs = 2000 - (Date.now() - startedAt);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const fresh = h.$('#' + cardId);
      if (fresh && state.hardware) fresh.outerHTML = machineSense(state.hardware, state.preflight, expanded, collapsible, { id: cardId, className: extraClass });
      else if (window.TS.shell) window.TS.shell.render();
      h.toast(pfRes.data.ok ? 'Readiness check complete.' : 'Readiness check found blockers.');
    } catch (err) {
      h.toast(`Readiness check failed: ${err && err.message ? err.message : 'unknown error'}`);
      restore();
    }
  }

  function toggleDetails(btn) {
    const card = btn && btn.closest ? btn.closest('#machine-card') : null;
    const body = card ? card.querySelector('.machine-details-body') : null;
    if (!body || !btn) return;
    const opening = body.hidden;
    body.hidden = !opening;
    btn.setAttribute('aria-expanded', String(opening));
    const label = btn.querySelector('.machine-details-label');
    if (label) label.textContent = opening ? 'Hide details' : 'Show details';
    else btn.textContent = opening ? 'Hide details' : 'Show details';
  }

  async function retryBackend() {
    if (!api.available()) return;
    const btn = h.$('[data-action="backend-retry"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Restarting\u2026'; }
    setPhase('restarting', 'manual');
    void pollHealth(); // start polling immediately
    try {
      await api.restartBackend();
      // Do not claim ready on IPC success; poll/watchdog owns the transition.
      return;
    } catch (err) {
      // Only fail if still restarting (a poll may have already resolved it).
      if (state.lifecycle.phase === 'restarting') setPhase('failed', 'restart-error');
      h.toast(`Couldn't restart the local backend: ${err && err.message ? err.message : 'unknown error'}`, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Restart local service'; }
    }
  }

  window.TS.machine = {
    state, invalidateHardware, invalidateAll,
    ensureHealth, ensureHardware, verdictSentence,
    machineSense, checkingCard, runPreflight, retryBackend, toggleDetails,
    gpuIdentityHtml, specTilesHtml,
    setPhase, checkDeadline, LIFECYCLE_TIMEOUT_MS,
  };
})();
