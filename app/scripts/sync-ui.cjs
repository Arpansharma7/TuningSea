'use strict';

const fs = require('node:fs');
const path = require('node:path');

// TuningSea UI source. The desktop app copies a built UI into `ui/`.
const desktopRoot = path.resolve(__dirname, '..');
const projectRoot = path.resolve(desktopRoot, '..');
const uiRoot = path.join(desktopRoot, 'ui');
const uiTmp = `${uiRoot}.tmp`;

// Slice 0 walking skeleton UI (real backend health; no mock data). Falls back to WEB.
const slice0Root = path.join(desktopRoot, 'slice0');
// TuningSea design system + assets come from the web source of truth.
const webRoot = path.join(projectRoot, 'WEB');

const copyIfExists = (src, dest) => {
  if (fs.existsSync(src)) {
    fs.cpSync(src, dest, { recursive: true });
    return true;
  }
  return false;
};

function build() {
  fs.rmSync(uiTmp, { recursive: true, force: true });
  fs.mkdirSync(uiTmp, { recursive: true });

  // 1) design system
  if (!copyIfExists(path.join(webRoot, 'styles.css'), path.join(uiTmp, 'styles.css'))) {
    throw new Error(`sync-ui: missing ${path.join(webRoot, 'styles.css')}`);
  }
  copyIfExists(path.join(webRoot, 'assets'), path.join(uiTmp, 'assets'));

  // 2) slice-0 shell + app (the only UI source; WEB is preview-only)
  const indexSrc = path.join(slice0Root, 'index.html');
  const appSrc = path.join(slice0Root, 'app.js');
  if (!fs.existsSync(indexSrc)) throw new Error(`sync-ui: missing index source ${indexSrc}`);
  if (!fs.existsSync(appSrc)) throw new Error(`sync-ui: missing app source ${appSrc}`);

  fs.copyFileSync(indexSrc, path.join(uiTmp, 'index.html'));
  fs.copyFileSync(appSrc, path.join(uiTmp, 'app.js'));

  // 3) atomic swap: only replace ui/ once everything succeeded
  const backup = `${uiRoot}.old`;
  fs.rmSync(backup, { recursive: true, force: true });
  if (fs.existsSync(uiRoot)) fs.renameSync(uiRoot, backup);
  try {
    fs.renameSync(uiTmp, uiRoot);
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (err) {
    // rollback
    if (fs.existsSync(backup) && !fs.existsSync(uiRoot)) fs.renameSync(backup, uiRoot);
    throw err;
  }

  console.log('TuningSea interface synchronized.');
}

build();
