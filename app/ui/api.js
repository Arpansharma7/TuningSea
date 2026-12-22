// @ts-check
'use strict';
/* api.js — the only module that talks to the desktop bridge.
 *
 * Every backend call goes through window.tuningSea (preload.cjs exposes
 * named helpers only; main.cjs proxies them to the local backend with the
 * per-launch token, which the renderer never sees). Feature modules call
 * TS.api.* and receive the same { status, data } envelopes the bridge
 * returns, so no wiring was lost in the app.js split.
 *
 * Envelope contract (Phase 4b): main.cjs normalizes every response
 * (response_envelope.cjs) before it reaches the renderer, so a 200 is
 * always { ok: true, ... } and anything else is
 * { ok: false, error: { code, message } } with a plain-language message.
 */

/**
 * The envelope every bridge call resolves with (normalized by the main
 * process chokepoint, response_envelope.cjs).
 * @typedef {{ status: number, data: any }} Envelope
 */
// The shared namespace and the preload bridge are attached to window by
// classic script tags (no modules): typed as any, one cast at the source.
const W = /** @type {any} */ (window);
W.TS = W.TS || {};

(function () {
  function bridge() {
    return W.tuningSea || null;
  }
  function unavailable() {
    return Promise.reject(new Error('Desktop bridge unavailable'));
  }
  /**
   * @param {Envelope | null | undefined} res
   * @returns {boolean} true only for a normalized success envelope
   */
  function ok(res) {
    const status = res && typeof res.status === 'number' ? res.status : 0;
    return Boolean(status >= 200 && status < 300 && res.data && res.data.ok === true);
  }

  const api = {
    bridge,
    ok,
    available() { return Boolean(bridge()); },
    health() { const desktop = bridge(); return desktop ? desktop.health() : unavailable(); },
    hardware() { const desktop = bridge(); return desktop ? desktop.hardware() : unavailable(); },
    preflight() { const desktop = bridge(); return desktop ? desktop.preflight() : unavailable(); },
    getSettings() { const desktop = bridge(); return desktop ? desktop.getSettings() : unavailable(); },
    updateSettings(dataDirectory) { const desktop = bridge(); return desktop ? desktop.updateSettings(dataDirectory) : unavailable(); },
    setMode(mode) { const desktop = bridge(); return desktop && typeof desktop.setMode === 'function' ? desktop.setMode(mode) : Promise.resolve(null); },
    updateSettingsValues(values) { const desktop = bridge(); return desktop && typeof desktop.updateSettingsValues === 'function' ? desktop.updateSettingsValues(values) : unavailable(); },
    storage() { const desktop = bridge(); return desktop && typeof desktop.storage === 'function' ? desktop.storage() : unavailable(); },
    storageDiskCheck(path) { const desktop = bridge(); return desktop && typeof desktop.storageDiskCheck === 'function' ? desktop.storageDiskCheck(path) : unavailable(); },
    storageSetLocation(path) { const desktop = bridge(); return desktop && typeof desktop.storageSetLocation === 'function' ? desktop.storageSetLocation(path) : unavailable(); },
    deleteModel(repoId) { const desktop = bridge(); return desktop && typeof desktop.deleteModel === 'function' ? desktop.deleteModel(repoId) : unavailable(); },
    deleteRun(runId) { const desktop = bridge(); return desktop && typeof desktop.deleteRun === 'function' ? desktop.deleteRun(runId) : unavailable(); },
    deleteExport(exportId) { const desktop = bridge(); return desktop && typeof desktop.deleteExport === 'function' ? desktop.deleteExport(exportId) : unavailable(); },
    deleteOldBackups() { const desktop = bridge(); return desktop && typeof desktop.deleteOldBackups === 'function' ? desktop.deleteOldBackups() : unavailable(); },
    openStorageFolder(kind) { const desktop = bridge(); return desktop && typeof desktop.openStorageFolder === 'function' ? desktop.openStorageFolder(kind) : unavailable(); },
    chooseDataFolder() { const desktop = bridge(); return desktop && typeof desktop.chooseDataFolder === 'function' ? desktop.chooseDataFolder() : Promise.resolve(null); },
    runtime() { const desktop = bridge(); return desktop ? desktop.runtime() : unavailable(); },
    installRuntime(packages) { const desktop = bridge(); return desktop ? desktop.installRuntime(packages) : unavailable(); },
    cancelRuntime() { const desktop = bridge(); return desktop ? desktop.cancelRuntime() : unavailable(); },
    importDataset(path) { const desktop = bridge(); return desktop ? desktop.importDataset(path) : unavailable(); },
    datasets() { const desktop = bridge(); return desktop && typeof desktop.datasets === 'function' ? desktop.datasets() : unavailable(); },
    datasetStats(stem) { const desktop = bridge(); return desktop && typeof desktop.datasetStats === 'function' ? desktop.datasetStats(stem) : unavailable(); },
    pathForFile(file) { const desktop = bridge(); return desktop && typeof desktop.pathForFile === 'function' ? desktop.pathForFile(file) : ''; },
    models() { const desktop = bridge(); return desktop ? desktop.models() : unavailable(); },
    recommendModels(tier, vramGb) { const desktop = bridge(); return desktop ? desktop.recommendModels(tier, vramGb) : unavailable(); },
    downloadModel(repoId, quantization) { const desktop = bridge(); return desktop ? desktop.downloadModel(repoId, quantization) : unavailable(); },
    modelDownloadStatus() { const desktop = bridge(); return desktop ? desktop.modelDownloadStatus() : unavailable(); },
    cancelModelDownload() { const desktop = bridge(); return desktop ? desktop.cancelModelDownload() : unavailable(); },
    saveToken(token) { const desktop = bridge(); return desktop ? desktop.saveToken(token) : unavailable(); },
    setPowerSave(active) { const desktop = bridge(); return desktop ? desktop.setPowerSave(active) : Promise.resolve(null); },
    battery() { const desktop = bridge(); return desktop ? desktop.battery() : unavailable(); },
    startTraining(payload) { const desktop = bridge(); return desktop ? desktop.startTraining(payload) : unavailable(); },
    trainingJobs(projectId) { const desktop = bridge(); return desktop ? desktop.trainingJobs(projectId) : unavailable(); },
    trainingJob(id) { const desktop = bridge(); return desktop ? desktop.trainingJob(id) : unavailable(); },
    stopTraining(jobId, pause) { const desktop = bridge(); return desktop ? desktop.stopTraining(jobId, pause) : unavailable(); },
    resumeTraining(jobId) { const desktop = bridge(); return desktop ? desktop.resumeTraining(jobId) : unavailable(); },
    trainingEstimate(payload) { const desktop = bridge(); return desktop && typeof desktop.trainingEstimate === 'function' ? desktop.trainingEstimate(payload) : Promise.resolve(null); },
    askModel(runId, prompt) { const desktop = bridge(); return desktop ? desktop.askModel(runId, prompt) : unavailable(); },
    scoreRun(runId, split, metric) { const desktop = bridge(); return desktop ? desktop.scoreRun(runId, split, metric) : unavailable(); },
    evaluationScores(runId) { const desktop = bridge(); return desktop ? desktop.evaluationScores(runId) : unavailable(); },
    chatModel(runId, prompt) { const desktop = bridge(); return desktop ? desktop.chatModel(runId, prompt) : unavailable(); },
    library(projectId) { const desktop = bridge(); return desktop ? desktop.library(projectId) : unavailable(); },
    startExport(runId, kind, idempotencyKey) { const desktop = bridge(); return desktop ? desktop.startExport(runId, kind, idempotencyKey) : unavailable(); },
    exports(runId) { const desktop = bridge(); return desktop ? desktop.exports(runId) : unavailable(); },
    cancelExport(exportId) { const desktop = bridge(); return desktop ? desktop.cancelExport(exportId) : unavailable(); },
    historyRuns(params) { const desktop = bridge(); return desktop ? desktop.historyRuns(params) : unavailable(); },
    historyRunDetail(id) { const desktop = bridge(); return desktop ? desktop.historyRunDetail(id) : unavailable(); },
    historyProjects() { const desktop = bridge(); return desktop ? desktop.historyProjects() : unavailable(); },
    projects(archived) { const desktop = bridge(); return desktop && typeof desktop.projects === 'function' ? desktop.projects(archived) : unavailable(); },
    createProject(name, goal, datasetStem) { const desktop = bridge(); return desktop && typeof desktop.createProject === 'function' ? desktop.createProject(name, goal, datasetStem) : unavailable(); },
    projectItem(id) { const desktop = bridge(); return desktop && typeof desktop.projectItem === 'function' ? desktop.projectItem(id) : unavailable(); },
    renameProject(id, name) { const desktop = bridge(); return desktop && typeof desktop.renameProject === 'function' ? desktop.renameProject(id, name) : unavailable(); },
    archiveProject(id, archived) { const desktop = bridge(); return desktop && typeof desktop.archiveProject === 'function' ? desktop.archiveProject(id, archived) : unavailable(); },
    setProjectDataset(id, datasetStem) { const desktop = bridge(); return desktop && typeof desktop.setProjectDataset === 'function' ? desktop.setProjectDataset(id, datasetStem) : unavailable(); },
    deleteProject(id, mode) { const desktop = bridge(); return desktop && typeof desktop.deleteProject === 'function' ? desktop.deleteProject(id, mode) : unavailable(); },
    setActiveProject(id) { const desktop = bridge(); return desktop && typeof desktop.setActiveProject === 'function' ? desktop.setActiveProject(id) : unavailable(); },
    saveDiagnostics() { const desktop = bridge(); return desktop ? desktop.saveDiagnostics() : unavailable(); },
    restartBackend() { const desktop = bridge(); return desktop ? desktop.restartBackend() : unavailable(); },
    onEvent(callback) {
      const desktop = bridge();
      if (desktop && typeof desktop.onEvent === 'function') return desktop.onEvent(callback);
      return null;
    },
  };

  W.TS.api = api;
})();
