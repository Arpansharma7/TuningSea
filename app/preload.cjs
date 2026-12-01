'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Sandboxed preload. Minimal allowlist. NO token. Renderer cannot reach backend directly.
contextBridge.exposeInMainWorld('tuningSea', {
  // Proxied by main; main adds auth; renderer supplies no token.
  request: (method, apiPath, body) => ipcRenderer.invoke('ts:request', { method, path: apiPath, body }),
  health: () => ipcRenderer.invoke('ts:request', { method: 'GET', path: '/v1/system/health' }),

  // main -> renderer event channel (progress/events in later slices); no EventSource/auth needed.
  onEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('ts:event', listener);
    return () => ipcRenderer.removeListener('ts:event', listener);
  },
});
