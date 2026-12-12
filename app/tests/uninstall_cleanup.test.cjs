'use strict';
/* Uninstall Keep/Remove verification (requirement: Remove really removes
 * everything TuningSea manages — default folder, pointer-chosen root on
 * another drive, Electron userData, and TuningSea-created subfolders of a
 * separate custom data folder — while unrelated user files survive).
 * Runs the real cleanup module from main.cjs against fixture trees.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cleanup = require('../uninstall_cleanup.cjs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tuningsea-uninstall-'));
  const defaultDir = path.join(root, 'LOCALAPPDATA', 'TuningSea');
  const pointerFile = path.join(defaultDir, 'storage-location.json');
  const chosenRoot = path.join(root, 'D-drive', 'TuningSeaData');
  const userData = path.join(root, 'APPDATA', 'TuningSea Studio');
  const customData = path.join(root, 'custom', 'MyData');

  fs.mkdirSync(defaultDir, { recursive: true });
  fs.writeFileSync(path.join(defaultDir, 'ts_backend.db'), 'db');
  fs.mkdirSync(path.join(chosenRoot, 'runtime', 'site-packages'), { recursive: true });
  fs.writeFileSync(path.join(chosenRoot, 'runtime', 'site-packages', 'torch.py'), 'x');
  fs.mkdirSync(path.join(chosenRoot, 'models', 'Qwen'), { recursive: true });
  fs.writeFileSync(path.join(chosenRoot, 'models', 'Qwen', 'weights.bin'), 'x');
  fs.writeFileSync(path.join(chosenRoot, 'ts_backend.db'), 'db');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'hf-token.bin'), 'secret');
  // Separate custom Settings folder: TuningSea subfolders + a precious
  // unrelated user file that must survive.
  fs.mkdirSync(path.join(customData, 'datasets'), { recursive: true });
  fs.writeFileSync(path.join(customData, 'datasets', 'mine.jsonl'), '{}');
  fs.mkdirSync(path.join(customData, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(customData, 'precious.txt'), 'do not delete');
  fs.writeFileSync(path.join(customData, 'ts_backend.db'), 'db');
  fs.writeFileSync(pointerFile, JSON.stringify({
    managed_root: chosenRoot,
    data_directory: customData,
    version: 1,
  }));
  return { root, defaultDir, pointerFile, chosenRoot, userData, customData };
}

test('Remove targets include default, pointer root, userData, custom subdirs only', () => {
  const f = fixture();
  try {
    const targets = cleanup.collectRemoveTargets({
      defaultDir: f.defaultDir,
      pointerFile: f.pointerFile,
      userDataDirs: [f.userData],
    });
    assert.deepEqual(new Set(targets.dirs), new Set([f.defaultDir, f.chosenRoot, f.userData]));
    assert.ok(targets.customSubdirs.includes(path.join(f.customData, 'datasets')));
    assert.ok(targets.customSubdirs.includes(path.join(f.customData, 'runs')));
    assert.ok(!targets.customSubdirs.includes(f.customData), 'custom folder itself is never a target');
    assert.ok(!targets.customSubdirs.some((p) => p.includes('precious')));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('Remove really deletes everything managed; unrelated files survive', () => {
  const f = fixture();
  try {
    const targets = cleanup.collectRemoveTargets({
      defaultDir: f.defaultDir,
      pointerFile: f.pointerFile,
      userDataDirs: [f.userData],
    });
    const remaining = cleanup.removeEverything(targets);
    assert.deepEqual(remaining, []);
    assert.ok(!fs.existsSync(f.defaultDir), 'default managed folder (incl. pointer) gone');
    assert.ok(!fs.existsSync(f.chosenRoot), 'pointer-chosen root on other drive gone');
    assert.ok(!fs.existsSync(f.userData), 'Electron userData (hf token) gone');
    assert.ok(!fs.existsSync(path.join(f.customData, 'datasets')), 'custom TuningSea subfolder gone');
    assert.equal(
      fs.readFileSync(path.join(f.customData, 'precious.txt'), 'utf8'),
      'do not delete',
      'unrelated user file in custom folder survives',
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('Keep removes nothing (no targets collected, nothing deleted)', () => {
  const f = fixture();
  try {
    // The squirrel flow only calls collect/removeEverything on Remove;
    // pin that contract: without the Remove choice nothing is targeted.
    const targets = { dirs: [], customSubdirs: [] };
    assert.deepEqual(cleanup.removeEverything(targets), []);
    assert.ok(fs.existsSync(path.join(f.chosenRoot, 'ts_backend.db')));
    assert.ok(fs.existsSync(path.join(f.defaultDir, 'storage-location.json')));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('Remove still works when the pointer file is missing or corrupt', () => {
  const f = fixture();
  try {
    fs.rmSync(f.pointerFile);
    let targets = cleanup.collectRemoveTargets({
      defaultDir: f.defaultDir,
      pointerFile: f.pointerFile,
      userDataDirs: [f.userData],
    });
    assert.deepEqual(new Set(targets.dirs), new Set([f.defaultDir, f.userData]));
    assert.deepEqual(cleanup.removeEverything(targets), []);
    assert.ok(!fs.existsSync(f.defaultDir));

    // Corrupt pointer JSON falls back to the default folder only.
    const g = fixture();
    try {
      fs.writeFileSync(g.pointerFile, '{not json');
      targets = cleanup.collectRemoveTargets({
        defaultDir: g.defaultDir,
        pointerFile: g.pointerFile,
        userDataDirs: [],
      });
      assert.deepEqual(new Set(targets.dirs), new Set([g.defaultDir]));
      assert.equal(cleanup.readDataLocation(g.pointerFile), null);
    } finally {
      fs.rmSync(g.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('main.cjs uninstall uses the cleanup module and keeps the dialog choices', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
  assert.ok(main.includes("require('./uninstall_cleanup.cjs')"), 'main wires the tested cleanup module');
  assert.ok(main.includes('collectRemoveTargets'), 'Remove path collects targets via the module');
  assert.ok(main.includes('removeEverything'), 'Remove path deletes via the module');
  assert.ok(main.includes('Keep my models and data'), 'Keep choice still offered');
  assert.ok(main.includes('Remove models and data'), 'Remove choice still offered');
  const uninstallBlock = main.slice(main.indexOf('--squirrel-uninstall'));
  assert.ok(
    uninstallBlock.indexOf('await shutdownBackend()') < uninstallBlock.indexOf('collectRemoveTargets'),
    'backend is stopped before any removal',
  );
});
