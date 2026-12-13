# Phase 1 baseline — 1100×700 matrix (before any foundation change)

Owner condition (Phase 1 gate 1): capture overflow/clipping at the proposed
1100×700 minimum before changing CSS/fonts. Runner:
`app/tests/e2e/baseline_1100_matrix.cjs`; captures + `census.json` in
`app/out/phase0-baseline-1100/` (**git-ignored, 0 committed**).

## Method and honest limitation

48 captures: 8 routes × dark/light × deviceScaleFactor 1 / 1.25 / 1.5 at
1100×700 CSS pixels (CDP `Emulation.setDeviceMetricsOverride`, same method
as `polish_matrix.cjs`). **DSF here changes raster resolution only; CSS
layout width stays 1100px.** Real Windows 150% scaling shrinks CSS pixels
(~733px at 1100 physical) and is therefore *not* simulated by this matrix —
Phase 2 must re-test at reduced CSS widths. Results below are identical
across scales for that reason; do not read them as DPI proof.

## Results (pre-change code, `d320db9` + Phase 0 docs)

- **Main-pane horizontal overflow: 0 / 48.** One scroll container on every
  capture (`main#view` only) — the brief’s fixed defect holds at 1100px.
- **“Clipped text” census: false positives only.** Screens with
  `scrollWidth > clientWidth` elements: projects/settings 13, runs 6,
  data 3, models 1 (guided/evaluation/library 0). Every top offender is a
  `.info` button (`overflow:visible`, scrollWidth inflated by its tooltip
  pseudo-element) — visually *not* clipped. No `hidden/clip` offenders in
  the top-5 of any capture. True clipped text at 1100 CSS px: **none found**.
- **Visual (verified in captures):** Projects hero + Next-step fit;
  machine card below fold (expected, content scrolls). Settings Mode
  button pair wraps awkwardly at 1100px (“Guided (Simple)” stacked over
  “Advanced”) — crowding, not clipping (see V-20/U-05). Sidebar fits at
  700px height with Settings visible; no clipped nav labels observed.

## Consequence for Foundation

No overflow/clipping repair is needed before token work. Foundation may
proceed append-only (tokens + components + vendored Archivo) with visible
changes limited to the approved border-contrast fix; layout/DPI behaviour
is Phase 2’s job, including a reduced-CSS-width (≤800px) capture set.
