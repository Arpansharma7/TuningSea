'use strict';
/* library.js — real saved models (completed runs) and exports (slice 6).
 * Items come from GET /v1/system/library: a run is listed only when its
 * adapter files are present on disk. Chat uses the tuned-only evaluation
 * endpoint; exports go through the persisted export state machine and are
 * polled without ever inventing progress percentages.
 */
window.TS = window.TS || {};

(function () {
  const h = window.TS.h;
  const api = window.TS.api;

  const state = {
    items: [],
    itemsError: false,     // last items load failed (never shown as "empty")
    exports: [],
    loaded: false,
    selectedRunId: null,
    chatResult: null,
    chatPrompt: '',
    chatBusy: false,
    error: '',
    timer: null,
    attemptCounter: 0,
    pendingKeys: {},
  };

  const ACTIVE = ['queued', 'validating', 'running', 'verifying'];
  let askSeq = 0;

  function esc(v) { return h.esc(v == null ? '' : v); }

  function latestExport(runId, kind) {
    return state.exports.find((e) => Number(e.run_id) === Number(runId) && e.kind === kind) || null;
  }

  function exportStatusHtml(record, plain) {
    if (!record) return '';
    const status = String(record.status || '');
    if (status === 'completed') {
      const label = plain ? (h.simple().saveCopyReady || 'Your copy is saved here: {path}') : 'Saved here: {path}';
      const labelHtml = label.split('{path}').map(esc).join(`<code class="file-path">${esc(record.dest_path || '')}</code>`);
      const del = record.id ? ` ${h.button('Delete export', `storage-delete-export:${record.id}`, 'danger small')}` : '';
      return `${h.statusPill('Done', 'success', { glyph: '✓' })} <span class="meta">${labelHtml}</span>${del}`;
    }
    if (status === 'failed' || status === 'cancelled') {
      const offerAdapter = record.offer_adapter_only
        ? ` ${h.button(plain ? (h.simple().saveCopyButton || 'Save a copy of my model') : 'Export adapter instead', `library-export:adapter:${record.run_id}`, 'small')}`
        : '';
      const del = record.id ? ` ${h.button('Delete export', `storage-delete-export:${record.id}`, 'danger small')}` : '';
      return `${h.statusPill(status === 'failed' ? 'Failed' : 'Canceled', status === 'failed' ? 'danger' : 'neutral', { glyph: status === 'failed' ? '✕' : '■' })} <span class="meta">${esc(record.error_plain || 'Export failed. Try again.')}</span>${offerAdapter}${del}`;
    }
    const active = ACTIVE.includes(status);
    const label = status === 'queued' ? 'Waiting to start'
      : status === 'validating' ? 'Checking…'
      : status === 'verifying' ? 'Checking the result…'
      : plain ? (h.simple().saveCopyWorking || 'Preparing your copy…')
      : record.kind === 'merged' ? 'Merging on CPU…' : 'Copying adapter…';
    const cancel = active && record.id
      ? ` ${h.button('Cancel export', `library-export-cancel:${record.id}`, 'ghost small')}`
      : '';
    return `${h.statusPill(label, 'accent', { glyph: '▶' })}${cancel}`;
  }

  function exportPanelHtml(runId, kind, plain) {
    const record = latestExport(runId, kind);
    return `<div data-export-panel="${esc(runId)}:${esc(kind)}">${exportStatusHtml(record, plain)}</div>`;
  }

  function refreshExportPanels() {
    h.$$('body [data-export-panel]').forEach((el) => {
      const [runId, kind] = String(el.dataset.exportPanel || '').split(':');
      el.innerHTML = exportStatusHtml(latestExport(Number(runId), kind), el.dataset.plain === '1');
    });
  }

  async function ensureItems(force, projectId) {
    // Guided Save passes the active project (A10); Advanced passes nothing
    // and keeps the global list. Poll refreshes keep the last filter.
    if (projectId !== undefined) state.projectId = projectId == null ? null : Number(projectId);
    if (state.loaded && !force) return state.items;
    try {
      const res = await api.library(state.projectId == null ? undefined : state.projectId);
      if (api.ok(res) && res.data) {
        state.items = res.data.items || [];
        state.loaded = true;
        state.itemsError = false;
        if (!state.items.some((i) => i.run_id === state.selectedRunId)) {
          const first = state.items.find((i) => i.adapter && i.adapter.usable) || state.items[0];
          state.selectedRunId = first ? first.run_id : null;
          state.chatResult = null;
        }
      } else {
        state.itemsError = true; // failed load, not an empty library
      }
    } catch { state.itemsError = true; }
    try {
      const exp = await api.exports();
      if (api.ok(exp) && exp.data) state.exports = exp.data.exports || [];
    } catch { /* the export panel explains itself; items are independent */ }
    return state.items;
  }

  function pollExports() {
    clearTimeout(state.timer);
    state.pollGen = (state.pollGen || 0) + 1;
    const epoch = state.pollGen;
    const tick = async () => {
      if (epoch !== state.pollGen) return;
      try {
        const res = await api.exports();
        if (epoch !== state.pollGen) return;
        if (api.ok(res) && res.data) state.exports = res.data.exports || [];
        refreshExportPanels();
        const active = state.exports.some((e) => ACTIVE.includes(String(e.status)));
        if (active) {
          state.timer = setTimeout(tick, 1500);
          return;
        }
        // Terminal transition: refresh the owning screen once so destinations
        // appear, preserving any typed chat prompt via state. Never redraw an
        // unrelated screen (that would discard unsaved input there).
        await ensureItems(true, state.projectId == null ? undefined : state.projectId);
        if (epoch !== state.pollGen) return;
        const route = window.TS.shell && window.TS.shell.currentRoute();
        if (route === 'library' || route === 'guided') window.TS.shell.render(window.TS.shell.currentRoute());
      } catch {
        if (epoch === state.pollGen && state.exports.some((e) => ACTIVE.includes(String(e.status)))) {
          state.timer = setTimeout(tick, 1500);
        }
      }
    };
    if (state.exports.some((e) => ACTIVE.includes(String(e.status)))) {
      state.timer = setTimeout(tick, 1500);
    }
  }

  async function startExport(runId, kind) {
    const existing = latestExport(runId, kind);
    if (existing && ACTIVE.includes(String(existing.status))) {
      pollExports();
      return existing;
    }
    const slot = `${runId}:${kind}`;
    if (existing && ['completed', 'failed', 'cancelled'].includes(String(existing.status))) {
      // A finished attempt must not replay forever: a fresh key lets the
      // backend return the completed export (destination still verifies)
      // or start a genuine re-export (destination deleted/invalid).
      delete state.pendingKeys[slot];
    }
    if (!state.pendingKeys[slot]) {
      state.attemptCounter += 1;
      state.pendingKeys[slot] = `export-${runId}-${kind}-${Date.now()}-${state.attemptCounter}`;
    }
    try {
      const res = await api.startExport(Number(runId), kind, state.pendingKeys[slot]);
      if (res.status === 200 && res.data) {
        state.exports = [res.data, ...state.exports.filter((e) => e.id !== res.data.id)];
        pollExports();
        if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
        return res.data;
      }
      state.error = (res.data && res.data.error && res.data.error.message) || 'Export could not start. Try again.';
    } catch (err) {
      state.error = err && err.message ? err.message : 'Export could not start. Try again.';
    }
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    return null;
  }

  async function cancelExport(exportId) {
    try {
      const res = await api.cancelExport(Number(exportId));
      if (res.status === 200 && res.data) {
        state.exports = state.exports.map((e) => (e.id === res.data.id ? res.data : e));
        pollExports();
        if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
      }
    } catch { /* status refreshes on poll */ }
  }

  async function ask(runId, prompt) {
    if (state.chatBusy) return;
    state.chatPrompt = prompt || '';
    if (!runId || !state.chatPrompt.trim()) return;
    const id = Number(runId);
    const seq = ++askSeq;
    state.chatBusy = true;
    state.error = '';
    if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
    try {
      const res = await api.chatModel(id, state.chatPrompt.trim());
      if (seq !== askSeq || state.selectedRunId !== id) return;
      if (res.status === 200 && res.data) state.chatResult = res.data;
      else state.error = (res.data && res.data.error && res.data.error.message) || 'Asking failed. Try again.';
    } catch (err) {
      if (seq === askSeq && state.selectedRunId === id) {
        state.error = err && err.message ? err.message : 'Asking failed. Try again.';
      }
    } finally {
      if (seq === askSeq) {
        state.chatBusy = false;
        if (window.TS.shell) window.TS.shell.render(window.TS.shell.currentRoute());
      }
    }
  }

  function selectedItem() {
    return state.items.find((i) => i.run_id === state.selectedRunId) || null;
  }

  function chatPanelHtml(item) {
    const S = h.simple();
    const answer = state.chatBusy
      ? `<div class="eval-thinking" role="status" aria-label="Asking">${h.dotMatrix('wave', 'Asking')}<span>Thinking…</span></div><div class="eval-skeleton" aria-hidden="true"><i></i><i></i><i></i></div>`
      : state.chatResult ? `<div class="eval-answer">${esc(state.chatResult.answer || '—')}</div>` : '';
    return `<section class="card span-6 lib-chat-card"><div class="card-head"><div><h2>Ask your model</h2></div><span class="pill">${esc(item.display_name)}</span></div>
      <div class="eval-composer lib-composer">
        <label class="sr-only" for="library-prompt">${esc(S.tryAskLabel || 'Ask your model a question')}</label>
        <textarea id="library-prompt" rows="2" placeholder="What is the capital of France?"${state.chatBusy ? ' disabled' : ''}>${esc(state.chatPrompt)}</textarea>
        <div class="eval-composer-foot">
          <span class="eval-hint">Ctrl + Enter sends</span>
          ${h.button(state.chatBusy ? (S.tryAsking || 'Asking…') : (S.tryAskButton || 'Ask'), `library-ask:${item.run_id}`, 'primary', state.chatBusy)}
        </div>
      </div>
      ${state.error ? `<div class="error-card" role="alert"><p>${esc(state.error)}</p></div>` : ''}
      ${answer ? `<div class="eval-lane eval-lane--tuned lib-answer-lane"><header class="eval-lane-head"><span class="eval-lane-dot" aria-hidden="true"></span><span class="eval-lane-label">Your model's answer</span><span class="eval-lane-sub">${esc(item.display_name)}</span></header>${answer}</div>` : ''}
    </section>`;
  }

  function exportCardHtml(item) {
    const adapterRecord = latestExport(item.run_id, 'adapter');
    const mergedRecord = latestExport(item.run_id, 'merged');
    const adapterActive = adapterRecord && ACTIVE.includes(String(adapterRecord.status));
    const mergedActive = mergedRecord && ACTIVE.includes(String(mergedRecord.status));
    return `<section class="card span-6"><div class="card-head"><div><h2>Export model</h2></div></div>
      <div class="action-row"><span class="action-text"><span class="meta">Adapter</span> <span class="meta">small copy · needs the starting model · always available</span></span><span class="action-buttons">${h.button('Export adapter', `library-export:adapter:${item.run_id}`, 'small', Boolean(adapterActive || adapterRecord && adapterRecord.status === 'completed'))}</span></div>
      <div data-export-panel="${esc(item.run_id)}:adapter">${exportStatusHtml(adapterRecord, false)}</div>
      <div class="action-row stack-4"><span class="action-text"><span class="meta">Merged model</span> <span class="meta">standalone copy · needs much more memory and disk</span></span><span class="action-buttons">${h.button('Export merged model', `library-export:merged:${item.run_id}`, 'ghost small', Boolean(mergedActive))}</span></div>
      <div data-export-panel="${esc(item.run_id)}:merged">${exportStatusHtml(mergedRecord, false)}</div>
      <div class="action-row stack-4"><span class="meta">Export formats</span><span class="action-buttons">${h.comingSoonButton('GGUF', 'ghost small')} ${h.comingSoonButton('Ollama', 'ghost small')} ${h.comingSoonButton('Local API', 'ghost small')}</span></div>

    </section>`;
  }

  async function renderScreen() {
    const view = h.$('#view');
    if (!view) return;
    const generation = h.bumpGeneration();
    view.innerHTML = `<div class="page">
      ${h.pageHead('Saved models', 'Library', '', '', { eyebrow: true, compact: true })}
      <div class="grid">${h.loadingCard('library')}</div>
    </div>`;
    h.finishRender(view);
    await ensureItems(true, null); // Advanced Library is global (A10)
    if (h.isStale(generation)) return;
    pollExports();
    const item = selectedItem();
    const rows = state.items.map((i) => {
      const usable = Boolean(i.adapter && i.adapter.usable);
      const sizeGb = i.adapter && i.adapter.size_bytes ? `${(i.adapter.size_bytes / h.GB).toFixed(2)} GB` : 'n/a';
      const when = i.finished_at ? new Date(i.finished_at).toLocaleString('en-GB') : '';
      const isSel = i.run_id === state.selectedRunId;
      return `<div class="library-row library-card${isSel ? ' library-card--on' : ''}">
        <div><div class="item-title">${h.runName && h.runName(i.run_id) ? `${esc(h.runName(i.run_id))} · ` : ''}${esc(i.display_name)} #${esc(i.run_id)}</div><div class="meta">${esc(i.repo_id)}</div><div class="muted">${esc(i.dataset_stem)} · ${esc(i.tier)} · ${esc(i.quantization)}${i.project_name ? ` · Project: ${esc(i.project_name)}` : ''}${when ? ' · ' + esc(when) : ''}</div></div>
        <div class="num">${esc(sizeGb)}</div>
        <div>${h.statusPill(usable ? 'Ready to use' : 'Files missing', usable ? 'success' : 'danger', { glyph: usable ? '✓' : '✕' })}${i.output_dir ? `<div class="meta"><code class="file-path">${esc(i.output_dir)}</code></div>` : ''}</div>
        ${usable ? h.button(i.run_id === state.selectedRunId ? 'In use' : 'Ask', `library-select:${i.run_id}`, 'small', i.run_id === state.selectedRunId) : '<span></span>'}
      </div>`;
    }).join('');
    view.innerHTML = `<div class="page">
      ${h.pageHead('Saved models', 'Library', '', '', { eyebrow: true, compact: true })}
      <div class="grid">
        <section class="card span-12">
          <div class="card-head"><div><div class="label">Saved versions</div><h2>${state.items.length} saved model${state.items.length === 1 ? '' : 's'}</h2></div></div>
          ${state.items.length ? rows : (state.itemsError
            ? h.loadErrorCard('Could not load saved models.')
            : h.emptyState('No saved models yet', '', '<button class="button ghost small" type="button" data-route="runs">Open Runs</button>'))}
        </section>
        ${item && item.adapter && item.adapter.usable ? chatPanelHtml(item) : ''}
        ${item && item.adapter && item.adapter.usable ? exportCardHtml(item) : ''}
      </div>
    </div>`;
    h.finishRender(view);
  }

  window.TS.library = {
    state, ensureItems, selectedItem, latestExport, exportStatusHtml, exportPanelHtml,
    startExport, cancelExport, ask, renderScreen, pollExports,
  };
})();
