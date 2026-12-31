'use strict';
/* motion.js — Tide motion layer (2026-12-31 pass).
 *
 * Two progressive enhancements over the existing render pipeline:
 *
 * 1. Route/step entrance choreography. Every screen renders a fresh
 *    `.page` into #view (and async screens replace it again when their data
 *    lands). A child-list observer arms the new page's top-level blocks with
 *    a staggered rise (`.ts-rise` + `--i`). Only structural blocks move —
 *    never every row — so search/filter re-renders (which swap a list host's
 *    children, not the `.page`) do not replay the entrance.
 *
 * 2. Sliding thumb for segmented controls. The active chip is one shared
 *    `.seg-thumb` that travels between options (Linear/Raycast-style). The
 *    thumb is decorative and pointer-transparent; the real buttons keep
 *    their actions and aria state.
 *
 * Everything is transform/opacity only, honours the app Reduce-motion class
 * and the OS preference, and never invents data. No timers, no modules.
 */
window.TS = window.TS || {};

(function () {
  const view = () => document.getElementById('view');

  function reduced() {
    return document.documentElement.classList.contains('reduce-motion')
      || !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  // --- 1. Entrance stagger ---------------------------------------------------

  // Top-level composition blocks of a screen, in paint order. The page head
  // leads, then each card/rail/step strip that lives in a 12-col grid.
  function entranceTargets(root) {
    if (!root) return [];
    const targets = [];
    if (root.classList && root.classList.contains('page')) {
      const head = root.querySelector(':scope > .page-head');
      if (head) targets.push(head);
      root.querySelectorAll(':scope > .grid > *, :scope > .page-grid > *').forEach((el) => targets.push(el));
    } else {
      // Recovery / message screens render bare nodes into #view.
      root.querySelectorAll(':scope > *').forEach((el) => targets.push(el));
    }
    return targets;
  }

  function armEntrance() {
    const host = view();
    if (!host) return;
    const page = host.querySelector('.page') || host;
    const targets = entranceTargets(page);
    if (!targets.length) return;
    if (reduced()) {
      // Make sure nothing is left hidden by a stale class.
      targets.forEach((el) => el.classList.remove('ts-rise'));
      return;
    }
    targets.forEach((el, i) => {
      el.style.setProperty('--i', String(Math.min(i, 8)));
      // Restart cleanly if the same node is re-armed.
      el.classList.remove('ts-rise');
      void el.offsetWidth; // eslint-disable-line no-unused-expressions
      el.classList.add('ts-rise');
    });
  }

  // --- 2. Sliding segmented thumb -------------------------------------------

  function segGroups() {
    return Array.prototype.slice.call(document.querySelectorAll('.segmented, .segmented-control'));
  }

  function activeButton(group) {
    return group.querySelector('.segmented-item.active, .segmented-item[aria-pressed="true"], button.active, button[aria-pressed="true"]')
      || group.querySelector('button');
  }

  function positionThumb(group) {
    const thumb = group.__segThumb;
    if (!thumb) return;
    const btn = activeButton(group);
    if (!btn || btn.offsetParent === null) {
      thumb.style.opacity = '0';
      return;
    }
    const gr = group.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    const cs = window.getComputedStyle(group);
    const bx = parseFloat(cs.borderLeftWidth) || 0;
    const by = parseFloat(cs.borderTopWidth) || 0;
    const x = br.left - gr.left - bx;
    const y = br.top - gr.top - by;
    thumb.style.width = `${br.width}px`;
    thumb.style.height = `${br.height}px`;
    thumb.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    thumb.style.opacity = '1';
  }

  function enhanceGroup(group) {
    if (group.dataset.segReady === '1') return;
    if (!group.querySelector('button')) return;
    group.dataset.segReady = '1';
    group.classList.add('seg-ready');
    const thumb = document.createElement('span');
    thumb.className = 'seg-thumb seg-thumb--instant';
    thumb.setAttribute('aria-hidden', 'true');
    group.insertBefore(thumb, group.firstChild);
    group.__segThumb = thumb;
    // First placement without a transition, then allow the spring travel.
    requestAnimationFrame(() => {
      positionThumb(group);
      requestAnimationFrame(() => thumb.classList.remove('seg-thumb--instant'));
    });
  }

  let segQueued = false;
  function syncSegmented() {
    if (segQueued) return;
    segQueued = true;
    requestAnimationFrame(() => {
      segQueued = false;
      segGroups().forEach((g) => { enhanceGroup(g); positionThumb(g); });
    });
  }

  // --- Wiring ---------------------------------------------------------------

  function start() {
    const host = view();

    // Entrance: a fresh `.page` is swapped into #view on every render.
    if (host && 'MutationObserver' in window) {
      const pageObserver = new MutationObserver(() => armEntrance());
      pageObserver.observe(host, { childList: true });
    }
    armEntrance();

    // Segmented groups arrive with the same renders; observe the whole view
    // for added groups and reposition on structural changes.
    if (host && 'MutationObserver' in window) {
      const segObserver = new MutationObserver(() => syncSegmented());
      segObserver.observe(host, { childList: true, subtree: true });
    }
    syncSegmented();

    // Clicks can move the active state without replacing the group (toolbar
    // segments that re-render only their list host).
    document.addEventListener('click', (e) => {
      const g = e.target && e.target.closest ? e.target.closest('.segmented, .segmented-control') : null;
      if (g) requestAnimationFrame(syncSegmented);
    }, true);

    window.addEventListener('resize', syncSegmented);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(syncSegmented).catch(() => {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }

  window.TS.motion = { armEntrance, syncSegmented, reduced };
})();
