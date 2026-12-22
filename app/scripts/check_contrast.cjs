// Parses app/ui/tokens.css and verifies WCAG contrast for every documented
// pair in BOTH themes. Run: node check_contrast.cjs
const fs = require('node:fs');

const css = fs.readFileSync('ui/tokens.css', 'utf8');

function blockAfter(marker) {
  const i = css.indexOf(marker);
  if (i < 0) throw new Error(`missing block ${marker}`);
  const open = css.indexOf('{', i);
  let depth = 0;
  for (let j = open; j < css.length; j += 1) {
    if (css[j] === '{') depth += 1;
    if (css[j] === '}') { depth -= 1; if (depth === 0) return css.slice(open + 1, j); }
  }
  throw new Error('unbalanced');
}

function vars(block) {
  const out = {};
  for (const m of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const dark = vars(blockAfter('DARK map'));
const light = vars(blockAfter('LIGHT map'));

const lum = (hex) => {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const PAIRS = [
  // [fg token, bg token, min, kind]
  ['--text', '--surface', 4.5, 'text'],
  ['--text', '--surface-raised', 4.5, 'text'],
  ['--text', '--surface-sunken', 4.5, 'text'],
  ['--text-strong', '--surface', 4.5, 'text'],
  ['--text-strong', '--surface-raised', 4.5, 'text'],
  ['--text-muted', '--surface', 4.5, 'text'],
  ['--text-muted', '--surface-raised', 4.5, 'text'],
  ['--text-muted', '--surface-sunken', 4.5, 'text'],
  ['--border', '--surface', 3, 'ui'],
  ['--border', '--surface-raised', 3, 'ui'],
  ['--border-strong', '--surface-raised', 3, 'ui'],
  ['--border-strong', '--surface-sunken', 3, 'ui'],
  ['--accent-contrast', '--accent', 4.5, 'text'],
  ['--accent-text', '--surface', 4.5, 'text'],
  ['--accent-text', '--surface-raised', 4.5, 'text'],
  ['--accent-text', '--surface-sunken', 4.5, 'text'],
  ['--accent', '--surface', 3, 'ui'],
  ['--accent', '--surface-raised', 3, 'ui'],
  ['--danger-text', '--surface', 4.5, 'text'],
  ['--danger-text', '--surface-raised', 4.5, 'text'],
  ['--danger', '--surface-raised', 3, 'ui'],
  ['--success-text', '--surface', 4.5, 'text'],
  ['--success-text', '--surface-raised', 4.5, 'text'],
  ['--success', '--surface-raised', 3, 'ui'],
  ['--warning-text', '--surface', 4.5, 'text'],
  ['--warning-text', '--surface-raised', 4.5, 'text'],
  ['--focus', '--surface', 3, 'ui'],
  ['--focus', '--surface-raised', 3, 'ui'],
  ['--focus', '--surface-sunken', 3, 'ui'],
  // Focus ring drawn AROUND an accent-filled control sits on the surface
  // (checked above); the ring drawn ON the accent fill switches to
  // --accent-contrast (component rule, DESIGN.md -> Components).
  ['--accent-contrast', '--accent', 3, 'ui'],
];

let fails = 0;
for (const [name, map] of [['DARK', dark], ['LIGHT', light]]) {
  console.log(`\n== ${name} ==`);
  for (const [fgT, bgT, min, kind] of PAIRS) {
    const fg = map[fgT]; const bg = map[bgT];
    if (!fg || !bg) { console.log(`MISSING ${fgT} or ${bgT}`); fails += 1; continue; }
    const r = ratio(fg, bg);
    const ok = r >= min;
    if (!ok) fails += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${kind.padEnd(4)} ${(fgT + ' / ' + bgT).padEnd(38)} ${r.toFixed(2)} (min ${min})`);
  }
}
console.log(`\nTOTAL FAILURES: ${fails}`);
process.exit(fails ? 1 : 0);
