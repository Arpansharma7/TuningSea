# Handoff — restore original frontend (for ALL sessions working in this repo)

**Read this before editing `app/ui/`. Work with these changes from now on and
build on top of them. Do not revert, re-type, or overwrite them.**

## Current state

- Branch: `feat/restore-original-frontend` (from `2244af0`, no push).
- Commit `4c81568` — *restore(ui): original 56aaa9e index.html/styles.css/compute-die.png + vendored fonts*:
  - `app/ui/index.html` + `app/ui/styles.css` restored from `56aaa9e` WEB copies via
    `git checkout 56aaa9e -- WEB/...` then moved into `app/ui/` (not retyped).
    Original `styles.css` is preserved as an **exact prefix**; every new rule is
    appended under the banner `ADDITIONS for the restored frontend` at the end
    of the file, each addition listed there. Do not edit the original prefix.
  - `app/ui/assets/images/compute-die.png` restored (sha256 matches original blob).
  - Fonts vendored locally in `app/ui/assets/fonts/` (Archivo 800 stretch-125%,
    Space Mono 400/700, latin + latin-ext woff2, OFL licence files included).
    Loaded via `@font-face` in the styles additions; **no Google Fonts links**.
  - CSP: `font-src 'self'` added in `index.html` meta **and** `app/main.cjs`
    `applyCsp()`. Keep both in sync.
  - Sidebar: all 7 original items visible again + a new **Guided** item first.
    Nothing in the nav may be `hidden` again without checking this plan.
  - Short-window compaction retargeted to `max-height: 699px` (was 820px) so the
    original look is untouched at 768px+.
- Done (built on top of the other session's `e0fb2cd`/`7541f69`/`11f0e07` — no conflicts):
  `app.js` is split into `api.js` + per-feature modules (`helpers`, `runtime`,
  `machine`, `data`, `models`, `training`, `settings`, `guided`, `screens`,
  `sample-data`); shell/routing/handlers/init only in `app.js`. Default landing
  is Projects with real next-step state; Guided rebuilds the former Simple
  screens on original classes with the sidebar visible. Tests updated to the
  new layout pass (node 4/4, python 121). Screenshots of every screen
  (original vs new, light+dark, 1440×900 + 1366×768) are committed under
  `docs/screenshots/restore-original/`. **Awaiting owner approval before merge;
  do not push.**

## The plan both sessions must follow (owner-approved)

1. Default landing = original **Projects** home (wordmark card, 7-item sidebar +
   Guided, all original screens visible). "Next step" card = entry to guided
   path, button **Start guided setup**, step list shows **real** step state.
2. Split `app.js`: backend/bridge code → `api.js` + one module per feature
   (`runtime.js`, `machine.js`, `data.js`, `models.js`, `training.js`,
   `settings.js`, `guided.js`, `screens.js`, `sample-data.js`); `app.js` keeps
   shell/routing/handlers/init only. Classic scripts (no ES modules — `file://`
   CORS), all under the existing CSP. No current backend wiring/behaviour lost;
   update `app/tests/backend.test.cjs` UI-source assertions to the new layout
   (modules, vendored fonts, sample badges) instead of deleting them.
3. Unbuilt features: visible, badged **Sample**, buttons disabled
   **Coming soon**, no fake success/random numbers. Sample content only in
   `sample-data.js`; a test enforces the badges. Real screens (Projects next
   step/machine, Data import, Models catalog, Runs jobs, Settings, Guided)
   must use real backend data only.
4. Window: default 1440×900 (already in `main.cjs`, keep); screenshots also at
   1366×768. Every screen, original vs new, light + dark, same harness, before
   merge. Owner approves before merge. **No push.**
5. Commit in small steps. Check `git status` before editing/committing — the
   other session may have landed changes; integrate, don't overwrite.
   Untracked `docs/screenshots/packaged-*.png` files are the packaged app's
   captures — leave them alone unless asked.
