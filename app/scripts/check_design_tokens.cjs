'use strict';
// Premium-pass guard: colour literals belong in tokens.css only.
// styles.css is scanned after its ADDITIONS banner; raw hex/rgb is allowed
// only inside top-level :root {...} / [data-theme=...] {...} variable blocks
// (sections 1-41 predate this rule and are pinned by backend.test.cjs).
// Every other file under app/ui (except tokens.css and shader.js, the canvas
// art) must consume tokens instead of naming colour.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'ui');
const HEX = /#[0-9a-fA-F]{3,8}\b/;
const HEX_G = /#[0-9a-fA-F]{3,8}\b/g;
const FUNC = /\b(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color)\(/i;

function fail(msg) {
  console.error(`check_design_tokens: ${msg}`);
  process.exitCode = 1;
}

// --- tokens.css: it is the token map, colour is allowed anywhere ---
const tokens = fs.readFileSync(path.join(ROOT, 'tokens.css'), 'utf8');
if (!tokens.includes('--accent:')) fail('tokens.css is missing --accent');

// --- styles.css: scan only after the ADDITIONS banner ---
const css = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');
const bannerIdx = css.indexOf('ADDITIONS for the restored frontend');
if (bannerIdx < 0) {
  fail('styles.css: ADDITIONS banner not found');
} else {
  const bannerLine = css.slice(0, bannerIdx).split('\n').length; // 1-based line of the banner
  const tail = css.slice(bannerIdx);
  // Blank out comments (keep newlines so line numbers stay true).
  const noComments = tail.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const lines = noComments.split('\n');
  let inTokenBlock = false;
  let blockDepth = 0;
  lines.forEach((line, i) => {
    const lineNo = bannerLine + i;
    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;
    const isBlockStart = /^\s*(?::root|\[data-theme)/.test(line) && opens > 0;

    if (!inTokenBlock && isBlockStart) {
      inTokenBlock = true;
      blockDepth = opens - closes;
      if (blockDepth <= 0) inTokenBlock = false;
      return;
    }
    if (inTokenBlock) {
      blockDepth += opens - closes;
      if (blockDepth <= 0) inTokenBlock = false;
      return;
    }

    const hexes = line.match(HEX_G);
    if (hexes) fail(`styles.css:${lineNo} raw colour ${hexes.join(' ')} outside a token block — use a tokens.css variable`);
    if (FUNC.test(line)) fail(`styles.css:${lineNo} colour function outside a token block — use a tokens.css variable`);
  });
}

// --- every other ui file: no raw colour at all ---
for (const name of fs.readdirSync(ROOT)) {
  // shader.js / fluid.js are canvas-art renderers (WebGL palettes), like the
  // shader exemption; colour lives in their own artistic defaults.
  if (name === 'tokens.css' || name === 'shader.js' || name === 'fluid.js' || name === 'styles.css') continue;
  const file = path.join(ROOT, name);
  if (!fs.statSync(file).isFile() || !/\.(js|css|html)$/.test(name)) continue;
  const src = fs.readFileSync(file, 'utf8');
  // Strip block and line comments before scanning.
  const strippedSrc = src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');
  strippedSrc.split('\n').forEach((line, i) => {
    const hexes = line.match(HEX_G);
    if (hexes) fail(`${name}:${i + 1} raw colour ${hexes.join(' ')} — route it through a token`);
    if (FUNC.test(line)) fail(`${name}:${i + 1} colour function — route it through a token`);
  });
}

if (!process.exitCode) console.log('check_design_tokens: OK (colour lives in tokens.css)');
