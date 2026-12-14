'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Sandboxed preload. Named helpers only, matching main's route allowlist.
// NO token, NO generic request(): the renderer cannot reach arbitrary
// backend routes. Main adds auth when it proxies each call.
contextBridge.exposeInMainWorld('tuningSea', {
  health: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/health' }),
  // slice 1: real Machine Sense (measured hardware) + readiness check
  hardware: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/hardware' }),
  preflight: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/preflight' }),
  // slice 1 settings: the one real setting, data_directory (validated server-side)
  getSettings: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/settings' }),
  updateSettings: (dataDirectory) => ipcRenderer.invoke('ts:request', {
    method: 'PUT',
    path: '/v1/system/settings',
    body: { data_directory: dataDirectory },
  }),
  setMode: (mode) => ipcRenderer.invoke('ts:request', {
    method: 'PUT',
    path: '/v1/system/settings',
    body: { mode },
  }),
  updateSettingsValues: (values) => ipcRenderer.invoke('ts:request', {
    method: 'PUT',
    path: '/v1/system/settings',
    body: values,
  }),
  // Storage screen: sizes, disk check, choose/move location, guarded deletes.
  storage: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/storage' }),
  storageDiskCheck: (path) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/storage/disk-check', body: { path },
  }),
  storageSetLocation: (path) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/storage/location', body: { path },
  }),
  deleteModel: (repoId) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/storage/delete-model', body: { repo_id: repoId },
  }),
  deleteRun: (runId) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/storage/delete-run', body: { run_id: runId },
  }),
  deleteExport: (exportId) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/storage/delete-export', body: { export_id: exportId },
  }),
  deleteOldBackups: () => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/storage/delete-old-backups', body: {},
  }),
  // Main-only native helpers: open a known storage folder / folder picker.
  openStorageFolder: (kind) => ipcRenderer.invoke('ts:openStorageFolder', kind),
  chooseDataFolder: () => ipcRenderer.invoke('ts:chooseDataFolder'),
  // Packaging spike: heavy first-run runtime (torch, 4-bit support).
  runtime: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/runtime' }),
  installRuntime: (packages) => ipcRenderer.invoke('ts:request', {
    method: 'POST',
    path: '/v1/system/runtime/install',
    body: { packages },
  }),
  cancelRuntime: () => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/runtime/cancel' }),
  // slice 2: dataset import (same API for Simple and Advanced data screens)
  importDataset: (path) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/datasets/import', body: { path } }),
  exampleDataset: () => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/datasets/example' }),
  datasetTemplate: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/datasets/template' }),
  // Absolute filesystem path for a dropped/chosen File (never sent by the renderer itself).
  pathForFile: (file) => webUtils.getPathForFile(file),
  // slice 3: model catalog, recommendation, downloads, HF token (secure store in main)
  models: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/models' }),
  recommendModels: (tier, vramGb) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/models/recommend', body: { tier, vram_gb: vramGb },
  }),
  downloadModel: (repoId, quantization) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/models/download', body: { repo_id: repoId, quantization },
  }),
  modelDownloadStatus: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/models/download' }),
  cancelModelDownload: () => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/models/download/cancel' }),
  saveToken: (token) => ipcRenderer.invoke('ts:saveToken', token),
  setPowerSave: (active) => ipcRenderer.invoke('ts:setPowerSave', Boolean(active)),
  battery: () => ipcRenderer.invoke('ts:battery'),
  hasToken: () => ipcRenderer.invoke('ts:hasToken'),
  // slice 4: training jobs (same API for Simple and Advanced runs screens)
  startTraining: (payload) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/training/start', body: payload }),
  trainingJobs: (projectId) => ipcRenderer.invoke('ts:request', {
    method: 'GET', path: projectId == null ? '/v1/system/training/jobs' : `/v1/system/training/jobs?project_id=${encodeURIComponent(String(projectId))}`,
  }),
  trainingJob: (id) => ipcRenderer.invoke('ts:request', { method: 'GET', path: `/v1/system/training/job?id=${encodeURIComponent(String(id))}` }),
  stopTraining: (jobId, pause) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/training/stop', body: { job_id: jobId, pause } }),
  resumeTraining: (jobId) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/training/resume', body: { job_id: jobId } }),
  trainingEstimate: (payload) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/training/estimate', body: payload }),
  // slice 5: compare base vs tuned, score validation / held-out splits
  askModel: (runId, prompt) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/evaluation/ask', body: { run_id: runId, prompt } }),
  scoreRun: (runId, split, metric) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/evaluation/score', body: { run_id: runId, split, metric: metric || 'similarity' } }),
  evaluationScores: (runId) => ipcRenderer.invoke('ts:request', { method: 'GET', path: `/v1/system/evaluation/scores?id=${encodeURIComponent(String(runId))}` }),
  chatModel: (runId, prompt) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/evaluation/chat', body: { run_id: runId, prompt } }),
  // slice 6: real library + adapter/merged exports
  library: (projectId) => ipcRenderer.invoke('ts:request', {
    method: 'GET', path: projectId == null ? '/v1/system/library' : `/v1/system/library?project_id=${encodeURIComponent(String(projectId))}`,
  }),
  startExport: (runId, kind, idempotencyKey) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/exports/start', body: { run_id: runId, kind, idempotency_key: idempotencyKey },
  }),
  exports: (runId) => ipcRenderer.invoke('ts:request', {
    method: 'GET', path: runId == null ? '/v1/system/exports' : `/v1/system/exports?run_id=${encodeURIComponent(String(runId))}`,
  }),
  exportItem: (id) => ipcRenderer.invoke('ts:request', { method: 'GET', path: `/v1/system/exports/item?id=${encodeURIComponent(String(id))}` }),
  cancelExport: (exportId) => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/exports/cancel', body: { export_id: exportId } }),
  // slice 7: run history + diagnostics bundle (privacy-safe, no secrets/datasets)
  historyRuns: (params) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== undefined && value !== null && value !== '') qs.set(key, String(value));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return ipcRenderer.invoke('ts:request', { method: 'GET', path: `/v1/system/history/runs${suffix}` });
  },
  historyRunDetail: (id) => ipcRenderer.invoke('ts:request', { method: 'GET', path: `/v1/system/history/runs/item?id=${encodeURIComponent(String(id))}` }),
  historyProjects: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/history/projects' }),
  historyBest: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/history/best' }),
  // Real projects (schema v5): named workspaces holding runs/exports.
  projects: (archived) => ipcRenderer.invoke('ts:request', {
    method: 'GET', path: archived == null ? '/v1/system/projects' : `/v1/system/projects?archived=${encodeURIComponent(String(archived))}`,
  }),
  createProject: (name, goal, datasetStem) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/projects', body: { name, goal: goal || '', dataset_stem: datasetStem || null },
  }),
  projectItem: (id) => ipcRenderer.invoke('ts:request', { method: 'GET', path: `/v1/system/projects/item?id=${encodeURIComponent(String(id))}` }),
  renameProject: (id, name) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/projects/rename', body: { id, name },
  }),
  archiveProject: (id, archived) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/projects/archive', body: { id, archived },
  }),
  setProjectDataset: (id, datasetStem) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/projects/set-dataset', body: { id, dataset_stem: datasetStem },
  }),
  deleteProject: (id, mode) => ipcRenderer.invoke('ts:request', {
    method: 'POST', path: '/v1/system/projects/delete', body: { id, mode },
  }),
  setActiveProject: (id) => ipcRenderer.invoke('ts:request', {
    method: 'PUT', path: '/v1/system/settings', body: { active_project_id: id },
  }),
  saveDiagnostics: () => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/diagnostics' }),
  // Bring the local backend back after it stopped (main resets its restart budget).
  restartBackend: () => ipcRenderer.invoke('ts:restartBackend'),

  // main -> renderer event channel (backend exit/restart); no EventSource/auth needed.
  onEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('ts:event', listener);
    return () => ipcRenderer.removeListener('ts:event', listener);
  },
});
