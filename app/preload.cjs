'use strict';

const { contextBridge, ipcRenderer } = require('electron');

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
  // Packaging spike: heavy first-run runtime (torch, 4-bit support).
  runtime: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/runtime' }),
  installRuntime: (packages) => ipcRenderer.invoke('ts:request', {
    method: 'POST',
    path: '/v1/system/runtime/install',
    body: { packages },
  }),
  cancelRuntime: () => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/runtime/cancel' }),
  spikeTraining: () => ipcRenderer.invoke('ts:request', { method: 'POST', path: '/v1/system/runtime/spike-training' }),
  // Bring the local backend back after it stopped (main resets its restart budget).
  restartBackend: () => ipcRenderer.invoke('ts:restartBackend'),

  // main -> renderer event channel (backend exit/restart); no EventSource/auth needed.
  onEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('ts:event', listener);
    return () => ipcRenderer.removeListener('ts:event', listener);
  },
});
