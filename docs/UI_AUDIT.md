# TuningSea UI — Phase 0 Audit (visual + UX logic)

> Status: **Phase 0 only. No code in `app/ui/` was changed for this audit.**
> Branch/worktree: `feat/ui-revamp-phase0` in `D:\07_development\TuningSea-ui-revamp`
> (created from `d320db9` on `feat/storage-management`; the main tree was left untouched).
> Companion: `docs/UI_SPEC.md` (tokens, components, wireframes). Product truth stays in
> `docs/DESIGN.md`; debt register stays in `docs/TECHNICAL_DEBT.md`.
>
> **Apple/HIG skill:** no Apple/HIG frontend-design skill is available in this
> environment (available skills: HyperFrames family, media-use, prospecting,
> report, OpenCode). This audit therefore works from the design rules in the
> revamp brief itself. That is stated here so the owner can judge the bar
> honestly — no HIG checklist was loaded.

## How this audit was evidenced (verified vs not verified)

Verified by direct inspection/execution in this session:

- Read in full: `docs/frontend-audit-handoff.md`, `docs/DESIGN.md`,
  `docs/TECHNICAL_DEBT.md`, `app/ui/index.html`, `strings.js`, `helpers.js`,
  `app.js`, `guided.js`, `screens.js`, `data.js`, `models.js`, `machine.js`,
  `runtime.js`, `training.js`, `evaluation.js`, `library.js`, `settings.js`,
  `sample-data.js`; `history.js` (loaders + HTML builders via full read of
  lines 1–400 and function index); `app/ui/styles.css` (557 lines, in full);
  `app/main.cjs` window creation; `app/tests/e2e/polish_matrix.cjs`.
- Viewed committed screenshots: `new-projects-dark-1440x900`,
  `new-guided-computer-dark-1440x900`, `new-runs-dark-1440x900`,
  `new-data-light-1440x900`, `storage-settings-1366x768-dark`,
  `storage-delete-confirm-1366x768-dark` (all under `docs/screenshots/`).
- Executed: WCAG contrast computation for every current text/border token
  pair (script output reproduced in §V-11), and a CSS census (font-size
  declarations, hex literals, inline `style="` counts — §V-07/V-12/V-13).

**Not verified / not re-run in Phase 0:**

- No fresh screenshot matrix was captured. The brief asks for 1100×700
  (proposed new minimum), 1366×768, 1440×900, 1920×1080 at 100/125/150% in
  both themes. The committed matrix covers 1366/1440/1920 but not 1100×700,
  and `polish_matrix.cjs` currently tests only 1366/1440/1920 × 100/125/150%.
  Defects below at 1100×700 are therefore **code-derived predictions**
  (media queries at 1100px/768px/699px height), marked as such. Phase 1 must
  capture the real 1100×700 baseline before changing CSS.
- No backend/Electron run was started; runtime behaviour (polls, toasts,
  focus) is audited from source, not observed live.
- Mockups (scratch folder, not committed) are static HTML reviewed by source
  markers, not pixel-rendered screenshots.

## A. Visual defects

Severity: **B** = blocks understanding/comfort for a non-technical user,
**M** = noticeable polish/consistency defect, **m** = minor.

### Shell, layout, hierarchy

- **V-01 (M) Clock chrome.** Titlebar shows a live `Local time` clock
  (`index.html:28`, ticking every second) with no task value. At the proposed
  1100px minimum it competes with brand + theme toggle; its 104px minimum
  width (`styles.css:70`) is the first thing that should yield. Decision for
  Phase 2: remove or demote; do not carry into the revamp by default.
- **V-02 (B, predicted at 1100×700/150%) Sidebar squeeze.**
  `.sidebar` is 88px with eight 66px cards (`styles.css:76–83`); under
  699px height items shrink to 54px (`styles.css:360`) while the sidebar is
  `overflow:hidden` (§11, `styles.css:534`). Eight items at 54px + gaps +
  `margin-top:auto` on Settings leaves no slack: at 150% scaling or with
  longer translations, labels/icons will clip rather than scroll. The
  ≤768px layout switches to a bottom horizontal bar (`styles.css:227`),
  which the 1024px minimum window never reaches — dead responsive code the
  revamp must either use (1100px minimum still > 768px) or delete honestly.
- **V-03 (B) Triple step naming.** Every Guided step prints the step name
  three times: page-head title, stepper cell, and card label + `h1`
  (e.g. `guided.js:36–44` + `data.js:165–168`; visible in the
  guided-computer screenshot: “Your computer” as H1, stepper cell, and card
  label). Vertical space is spent repeating, not guiding.
- **V-04 (B) Stepper is a dead card.** `stepBarHtml` (`guided.js:26–34`)
  wraps six plain `<div class="step">` cells in a full-width card. They are
  not buttons/links, have no `aria-current`, and give no Back affordance.
  The card also wastes ~80px of height for six short words.
- **V-05 (M) Hero still taxes first run.** The wordmark card is 180px
  (`styles.css:542`, collapsing to 64px only after the first run,
  `screens.js:127`). In the 1440×900 Projects screenshot it occupies roughly
  a third of the viewport and pushes the machine card below the fold; at
  1366×768 worse. Brand retention is required — the cost is placement, not
  existence (see spec: hero becomes a compact band, wave art retained).
- **V-06 (B) No content column.** `.app-shell` is `max-width:1500px`
  centred (`styles.css:61`) with a 12-column grid; nothing caps Guided at
  ~720px or Advanced at ~1100px. At 1920px, rows and paragraphs stretch far
  past readable width (`.card p{max-width:65ch}` helps paragraphs only).
  The Settings screenshot shows the opposite failure too: one `span-8`
  mega-card beside a short machine card leaves a tall empty right column —
  ragged, unbalanced whitespace with no left edge discipline.

### Type

- **V-07 (B) Type-scale sprawl, mono everywhere.** Census of `styles.css`:
  14 distinct `font-size` declarations (`12px`×17, `14px`×3, `18px`×2,
  `26px`, `15px`, `17px`, plus seven `clamp()` display sizes). Body copy,
  headings, buttons, inputs and tables are all Space Mono 14px/1.55
  (`styles.css:54`); Archivo (the display face) is used only for the
  wordmark (`styles.css:94–95`). Headings therefore differ from body only
  by size/weight, not voice — hierarchy is weak exactly where a
  non-technical user needs it strongest. Mono at 14px for multi-sentence
  guidance is the single largest readability cost in the app. (Fix is the
  owner's Phase 0 type choice A vs B — see `UI_SPEC.md` §3.)

### Buttons, actions, controls

- **V-08 (B) Primary button ignores the brand accent in dark theme.**
  `.button` is `#e6e6e6` grey in dark (`styles.css:123`) and blue
  (`--sea-deep` `#1e51d1`) only in light (`styles.css:197`). The kept accent
  `#2563ff` appears as primary nowhere consistently. Dark-mode primaries
  read as inverted/disabled grey next to the bright wordmark.
- **V-09 (B) Multiple primaries per view; duplicate CTAs for one job.**
  Projects: “New project · Coming soon” (primary-styled, disabled) +
  “Start guided setup” + machine-card “Check readiness now”.
  Data: page-head “Import data” + dropzone + “Check my file” all start the
  same import (`data.js:44–50,132`). Models: recommended-card full-width
  Download duplicates each row Download (`models.js:185–203`). Library:
  adapter + merged + three Coming-soon formats compete equally.
- **V-10 (B) Disabled buttons hide their reason.** `.button:disabled` is
  opacity-only (`styles.css:330`). Guided Train Start is disabled with the
  reason in separate paragraphs above it (`training.js:401–406`), not
  attached to the control (`aria-describedby` absent); Models Continue is
  disabled bare (`models.js:244`); Runs “Start training” is the opposite
  failure — always enabled, error only on click (`training.js:364`).
  Coming-soon buttons rely on `title="Coming soon"` (`helpers.js:132`),
  invisible to keyboard/touch users.
- **V-11 (B) Borders fail UI contrast (computed).** Executed WCAG ratios:
  dark `--line #2d2d2d` on panel = **1.28:1**, dark `--outline #555` on
  panel = **2.36:1**; light `--line #ceccc5` on panel = **1.49:1** (UI
  minimum 3:1). Text mostly passes (dark muted 5.16:1, light muted 5.23:1)
  except light muted on inset = **4.49:1** (hairline fail). Screenshots
  confirm flat black-on-black card boundaries in dark theme. Any token
  revamp must raise border roles, not just text roles.
- **V-28 (M) Four patterns for “choose 2–4”.** Mode (Settings) and
  checkpoint retention are pairs of buttons faking a segmented control
  (`settings.js:107,130`); Evaluation metric is another button pair
  (`evaluation.js:138`); Guided goals are stacked full-width buttons
  (`models.js:239`); quantization/tier are `<select>`s. The one real
  switch (`.toggle`) is used only for disabled Coming-soon privacy rows —
  the pattern exists but never works.
- **V-29 (m) Small targets.** `.info` help buttons are 24×24px
  (`styles.css:185`) — below the 44px control minimum the app otherwise
  honours. Their tooltips are hover/focus `::after` (`styles.css:186–187`).

### Colour, depth, shape

- **V-12 (M) Hard-coded hex everywhere.** 94 hex literals, 51 distinct, in
  `styles.css` alone — including status dots (`#2f9e5f/#e3b341/#e5534b`,
  `styles.css:339–341`) and scattered `#fff/#555/#2563ff` bypassing the
  `:root` tokens. No test currently fails on this (acceptance requires one).
- **V-13 (M) Inline styles as layout.** 59 `style="` attributes across UI
  JS (settings 22, history 14, training 6, library 5…) — ad-hoc
  `margin-top`, `max-width`, flex spans. This is one-off CSS by another
  name and breaks any 8pt rhythm.
- **V-14 (m) Radius ad-hocery.** Card 16px, control 10px, titlebar 14px,
  nav 12px, tooltip 8px, summary 6px — close values with no scale.
- **V-15 (M) No elevation; cards inside cards.** Depth is a single 1px
  low-contrast border. `.found-box` panels nest inside `.card`s
  (`styles.css:342`), dialogs/toasts are flat. HIG “deference” (chrome
  quiet, content loud) is inverted: chrome borders shout by failing, while
  content panels whisper.

### Dialogs, toasts, messages

- **V-16 (B) Dialog pattern is half-built.** Native `<dialog>` +
  `showModal()` (`helpers.js:62–68`) gives Esc and backdrop, but: no focus
  return to the invoker, no stored trigger; destructive confirm button
  reads generic “Delete” instead of “Delete model/run/export”
  (`settings.js:363`, screenshot confirms); title is a question
  (“Delete this training run?”) over a duplicated eyebrow “Delete”;
  first-run wizard blocks Esc via `cancel` prevention (`settings.js:399`)
  with no on-screen explanation — a trap. Button order (Cancel ghost,
  Delete danger) is right; labelling is not.
- **V-17 (B) Toasts carry errors and leak codes.** Single `#toast` element,
  `textContent`, 2.4s auto-hide, no action/Undo slot, no hover-pause
  (`helpers.js:53–60`). It is used for failures including
  `Readiness check failed (status 500)` (`machine.js:134`) and interpolated
  `err.message` strings (`guided.js:71`, `models.js:144`,
  `settings.js:250`) — raw backend text/codes reaching the user. The move-
  folder progress is toast-only (“Moving your data…” then silence,
  `settings.js:317`): a long operation with a 2.4-second message.
- **V-30 (B) Internal error code still rendered (Advanced).**
  `training.js:171,304` prints `<strong>${job.error_code}:</strong> plain`.
  The handoff brief lists “codes never shown” as fixed for the machine
  card; the training panels still show `error_code`. Treat as an open
  defect, not a regression to preserve.

### States: empty, loading, error, long content

- **V-21 (M) Empty states inconsistent.** `h.emptyState` (180px centred)
  is reused well in Projects history (with CTA), but Evaluation empty
  (`evaluation.js:185`) and Library empty (`library.js:254`) offer no
  action — dead ends. Data shows two empties at once (preview + quality).
- **V-22 (M) Loading is uneven.** Dot-matrix appears in Projects/machine
  checks; Models/Evaluation/Library first paint waits for fetches with
  blank or stale panels and only button-label busy states (“Asking…”).
  No skeleton pattern exists.
- **V-18 (m) Status partly by colour alone.** Verdict dots are rescued by
  sentence text in Guided; Advanced `.status` dots always pair with text
  (good), but chart points rely on `<title>` tooltips (`helpers.js:118`).
- **V-19 (B, predicted at 1100×700) Long values clip or sprawl.** `.card`
  is `overflow:hidden` (`styles.css:98`); repo ids, Windows paths and model
  names are given no ellipsis+tooltip contract. Storage rows already need
  `overflow-wrap:anywhere` (`styles.css:552`) — mid-token breaks. Row grids
  collapse 4-col → 2-col at ≤1100px (`styles.css:221`), so at the proposed
  minimum every Advanced list is already in its cramped form.
- **V-20 (B) Settings is one endless card.** Mode + Privacy×4 + token +
  location + checkpoints + full storage inventory + move + diagnostics in
  a single `span-8` section (`settings.js:103–142`). No sub-navigation, no
  grouping rhythm; findability fails on a 700px-tall window.
- **V-23 (M) Form error patterns ×3.** Settings inline `.form-error`
  (good pattern, `settings.js:124`), Data `.error-card` (`data.js:25`),
  Runs raw `#train-error` div (`training.js:363`) — one job, three designs.
- **V-24 (m) Motion mix.** Page enter, meter, toast (120–300ms, fine) plus
  endless shimmer (6s), wave tide (7–9s) and dot-matrix loops.
  `prefers-reduced-motion` handling exists and is thorough
  (`styles.css:248–250,435–449,521–523`) — keep it; do not add motion
  without it.
- **V-26 (m) Case/wording drift.** Sentence case is mostly honoured, but
  Advanced leaks raw enum text: tier selects show `low/medium/high/
  unsupported` (`training.js:355`), job status renders lowercase raw
  (`training.js:170`), and Guided technical details expose `PID`, `Bind`
  (`guided.js:136–141`) — meaningless to the non-technical audience even
  behind a disclosure.

## B. UX-logic defects (task walkthrough)

- **U-01 (B) Guided navigation dead-ends.** Stepper cells are inert
  (V-04); there is no Back button except ad-hoc “Back to your examples” on
  Try/Save empty states. Going back means sidebar-hunting. State is kept
  (`guided.state.step` + feature state), which is correct — the controls
  to use it are missing.
- **U-02 (B) “Where/what/next” unanswered.** No step states its outcome or
  next action in plain words; the primary is generic “Continue”/“Start”
  (`strings.js:41,24`) instead of destination-specific (“Continue to Pick
  goal”). Page-head copy often describes the feature, not the user’s task.
- **U-03 (B) Blocked states explain without offering the fix.** Red verdict
  correctly removes Start (product rule, keep) but leaves only muted text
  (“You can still prepare your examples in Data”, `guided.js:143`) with no
  button. Train/Goal disabled states (V-10) similarly strand the user.
- **U-04 (M) Long operations are invisible once you leave.** Download/
  training polls survive navigation (good), but there is no persistent
  progress signal in titlebar/sidebar; the user must remember where the
  panel lives. Runtime/model consent panels are well-built (size +
  internet + resume wording) — the calm-screen pattern exists locally and
  should become the global one. Quitting during training has no UI warning
  path (backend reconciliation exists per brief; UI copy does not set
  expectations). Reopen landing (`entryStep`, `guided.js:46–53`) never
  returns `computer`, so a first-run user stopped by a red verdict resumes
  at Data without context.
- **U-05 (M) Settings without a home logic.** Guided/Advanced mode persists
  but “no longer hides navigation or changes the landing page”
  (`guided.js:5–6`) — the setting currently changes almost nothing visible
  except its own button state and one preset note. Machine verdict appears
  in three places (Projects, Settings, Runs) at three depths. Diagnostics
  correctly lives in Settings (brief) but is buried at the bottom of the
  mega-card (V-20).
- **U-06 (B) Destructive actions under-labelled, danger invisible.**
  `.button.danger` is a transparent button with foreground border
  (`styles.css:127`) — visually identical to `.ghost`. Every delete
  confirms (good) but confirms generically (“Delete”, V-16) with no undo;
  undo is impossible for file deletion, so the spec must not fake it —
  confirmation + precise consequence + specific label is the honest
  pattern. “Stop” training has no confirmation at all. Folder-move
  progress is toast-only (V-17).
- **U-07 (M) Failure handling varies by screen.** Bridge-unavailable
  screens in Models/Runs omit any retry button (`models.js:163`,
  `training.js:314`) while Guided/Settings offer one; Settings unavailable
  prints the HTTP status number (`settings.js:193`). One recovery pattern
  (what happened / what to do / one button / details) does not yet exist.
- **U-08 (M) Re-renders threaten input.** Full `render()` refocuses
  `#view` (`helpers.js:148–151`); terminal poll re-renders redraw the
  owning route (necessary for destinations) but discard unsaved form
  input there — already mitigated for chat prompts via state, not for
  Runs form fields.
- **U-09 (M) Dialog focus lifecycle incomplete.** See V-16. Tab order
  inside dialogs follows DOM (Cancel before primary — correct), but focus
  return and initial focus target are unmanaged.
- **U-10 (included in V-17)** Toast-overload for errors.
- **U-11 (M) Empty → next step missing.** See V-21. Projects history empty
  (“Start guided setup”) is the pattern to generalise.
- **U-12 (M) Guided ↔ Advanced links missing.** Goal preset copy mentions
  Advanced without a link (`strings.js:45`); Runs preset note has no link
  back to Guided goal; Settings mode copy explains in prose what a link
  would show. Users must sidebar-hunt between modes.
- **U-13 (m) Jargon behind disclosures.** Guided details (`PID`, `Schema`,
  `Bind`) serve developers, not the stated audience. Either rename to
  plain parts or move to Advanced Diagnostics. (`strings.js` SIMPLE is
  test-scanned for banned jargon — keep that gate.)
- **U-14 (M) Sample/Coming-soon presentation ×4.** Pill+badge (Data),
  button suffix “· Coming soon”, pill “Coming soon” (Settings), muted
  “Coming soon” text (Runs GPU rows). One badge component must replace all
  four while keeping every element visible (product rule).
- **U-15 (M) First-run wizard placement.** Storage-choice modal appears
  400ms after Projects paints (`app.js:341–343`), over the hero card, with
  Esc blocked. It belongs to the Guided computer step flow, escapable
  after a choice-preserving explanation, or as a blocking step screen —
  spec decides; current form is the worst of both.
- **U-16 (m) Duplicate/self-firing actions.** “Import data” duplicates
  dropzone (`data.js:132`); history “Viewing runs” and library “Selected”
  buttons re-fire their own action (harmless, already noted in the brief);
  Models recommended vs row Download (V-09).
- **U-17 (M) Move-storage has no calm screen.** Long copy/verify/delete
  with only toasts (V-17/U-06). Needs the same progress+Cancel treatment
  as runtime download, with “nothing changed until verified” up front.
- **U-18 (B) No long-text contract.** See V-19. Paths, repo ids and long
  answers need wrap/ellipsis+tooltip rules per component, tested via
  `scrollWidth > clientWidth` at 1100×700@150%.

## What must not regress (from handoff brief §5, confirmed in source)

- Exactly one scroll container (`main#view`); titlebar/sidebar fixed;
  `.log` does not nest-scroll; cards content-sized.
- Machine card: verdict + one plain reason + one action; no internal
  codes there; named-graphics wording; details behind disclosure.
- Guided: no Start on red verdict; no CPU mode offered; loss caption
  conditional on trend (`training.js:307`).
- Sample (Data table) + Coming-soon elements stay visible/badged;
  `Math.random` absent from `app/ui` (confirm in Phase 1 gate).
- `h.esc()` on every backend string; toasts via `textContent`; CSP/bridge/
  token untouched by any visual change.

## Out of scope for Phase 0 (needs owner/backend decision later)

- Datasets-list backend (TD-11) replacing the Sample table; privacy-toggle
  backends (TD-17); GPU probes (TD-18); busy guards (TD-04). The spec
  designs around these without inventing backends.
