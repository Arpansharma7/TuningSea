'use strict';
/* uninstall_cleanup.cjs — the Squirrel uninstall Keep/Remove cleanup.
 *
 * Extracted from main.cjs so the Remove path is unit-testable without a
 * packaged installer: given the default app-data folder, the pointer file,
 * Electron user-data folders and any extra managed roots, compute exactly
 * what "Remove models and data" deletes, and delete it (with retries for
 * Windows file locks).
 *
 * Removal contract (verified in tests/uninstall_cleanup.test.cjs):
 * - Keep: nothing is removed.
 * - Remove: the default managed folder, the pointer-chosen managed root
 *   (another drive), Electron userData, and — when the Settings
 *   data_directory is a *separate* custom folder — only the subfolders
 *   TuningSea itself created there (datasets/runs/exports/...). Unrelated
 *   user files in a custom folder are never deleted.
 */

const fs = require('node:fs');
const path = require('node:path');

const KNOWN_DATA_SUBDIRS = [
  'datasets',
  'runs',
  'exports',
  'diagnostics',
  'models',
  'runtime',
  'cache',
  'evaluation',
  'spike-training',
  'logs',
];
const KNOWN_DATA_FILES = ['ts_backend.db', 'ts_backend.db-wal', 'ts_backend.db-shm'];

function normalize(p) {
  return path.resolve(String(p)).toLowerCase();
}

function readDataLocation(pointerFile) {
  try {
    const data = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    const managedRoot = typeof data.managed_root === 'string' ? data.managed_root.trim() : '';
    if (!managedRoot || !path.isAbsolute(managedRoot)) return null;
    const dataDirectory = typeof data.data_directory === 'string' && path.isAbsolute(data.data_directory)
      ? data.data_directory.trim()
      : null;
    return { managed_root: managedRoot, data_directory: dataDirectory };
  } catch {
    return null;
  }
}

/**
 * Targets for "Remove models and data".
 * @param {{defaultDir: string, pointerFile?: string|null, userDataDirs?: string[], extraManagedDirs?: string[]}} input
 * @returns {{dirs: string[], customSubdirs: string[], pointer: object|null}}
 */
function collectRemoveTargets({ defaultDir, pointerFile = null, userDataDirs = [], extraManagedDirs = [] } = {}) {
  const pointer = pointerFile ? readDataLocation(pointerFile) : null;
  const dirs = [];
  const seen = new Set();
  const addDir = (candidate) => {
    if (!candidate || typeof candidate !== 'string') return;
    const key = normalize(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(candidate);
    }
  };
  addDir(defaultDir);
  if (pointer) addDir(pointer.managed_root);
  for (const extra of extraManagedDirs) addDir(extra);
  for (const userData of userDataDirs) addDir(userData);

  const customSubdirs = [];
  const dataDirectory = pointer && pointer.data_directory;
  if (dataDirectory && !dirs.some((d) => normalize(d) === normalize(dataDirectory))) {
    // A separate custom Settings folder: remove only what TuningSea put
    // there, never the folder or unrelated user files inside it.
    for (const name of KNOWN_DATA_SUBDIRS) {
      const candidate = path.join(dataDirectory, name);
      if (fs.existsSync(candidate)) customSubdirs.push(candidate);
    }
    for (const name of KNOWN_DATA_FILES) {
      const candidate = path.join(dataDirectory, name);
      if (fs.existsSync(candidate)) customSubdirs.push(candidate);
    }
  }
  return { dirs, customSubdirs, pointer };
}

function removePath(target) {
  // maxRetries covers transient Windows locks (antivirus/indexer holding a
  // file briefly after the backend tree was killed).
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Remove every collected target. Returns the paths still present afterwards. */
function removeEverything(targets) {
  const remaining = [];
  const all = [...(targets.dirs || []), ...(targets.customSubdirs || [])];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const target of all) {
      try { removePath(target); } catch { /* retried below */ }
    }
    remaining.length = 0;
    for (const target of all) {
      if (fs.existsSync(target)) remaining.push(target);
    }
    if (!remaining.length) break;
  }
  return remaining;
}

module.exports = {
  KNOWN_DATA_SUBDIRS,
  KNOWN_DATA_FILES,
  readDataLocation,
  collectRemoveTargets,
  removePath,
  removeEverything,
};
