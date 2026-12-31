# TuningSea Studio — UI Spec (Phase 0 for approval)

> Companion to `docs/UI_AUDIT.md` (defects V-01…V-30, U-01…U-18).
> **Nothing in `app/ui/` changes until the owner approves this spec and picks
> a type option (§3).** Phases after approval: 1 Foundation → 2 Shell →
> 3 Guided → 4 Advanced → 5 Dialogs/states → 6 Polish/a11y, each ending with
> screenshots and an owner “next”.
>
> Non-negotiables carried through every phase: classic scripts, no bundler/
> modules/CDN/new runtime deps; vendored fonts only; CSP/bridge/token and
> `h.esc()` untouched; every original screen/option stays visible; Sample /
> “Coming soon” stay badged; no Start on red verdict; no CPU mode in Guided;
> single scroll container; no internal codes to users.

## 1. Principles

Clarity, deference, depth, consistency (HIG spirit, per brief rules):
chrome quieter than content; one primary action per view; one left edge;
status never by colour alone; every disabled control explains itself.

## 2. Tokens

### 2.1 Colour roles (dark: owner palette 2027-01-01; light: "Vesper" 2026-12-31)

Current semantic maps live in `app/ui/tokens.css`; pairs are enforced by
`app/scripts/check_contrast.cjs` (0 failures).

**Dark theme = owner palette only (2027-01-01):** the dark map uses
exactly the owner-supplied shadcn-style colours — near-black grounds
(`#101010`/`#141414`/`#1c1c1c`), warm greige surfaces (`#222222` →
`#363636`), bone ink `#e8e3da`, greige primary `#d1cfc0`, coral `#f26a4b`
as the one saturated hue (data + danger), red `#ef4444` for solid
destructive fills, white/black for hairlines and shadows. The palette has
no green or amber, so **status in dark is tone, not hue** (owner decision:
palette-only, no exceptions): success = bone `#d9cfc2`, warning = mid grey
`#8e8a83`, danger = coral — always paired with a word/icon.

**Proportion rule (golden 38% / 62-24-14):** ~62% dominant neutral field
(`--bg` + empty canvas), ~24% secondary surfaces (`--surface`/`--raised`/
`--surface-2`: cards, rails, controls), at most ~14% accent + ink moments
(primary action, selection, focus, live state). One brand hue per theme
(dark: coral; light: iris); status colours are never decorative.

| Role | Dark | Light | Notes |
|---|---|---|---|
| `bg` / `surface-sunken` | `#141414` | `#f3f1ea` | warm near-black / warm paper |
| `surface` (cards) | `#1c1c1c` | `#fcfbf7` | card base |
| `raised` | `#222222` | `#ffffff` | raised/active surfaces |
| `surface-2` | `#2a2a2a` | `#f0eee5` | tracks, segmented wells |
| `border` | `#2c2c2c` | `#e3dfd2` | decorative hairline |
| `control-border` | `#8e8a83` | `#6a6789` | >= 3:1 UI boundary |
| `text` | `#e8e3da` | `#1d1b16` | bone ink |
| `muted` | `#8e8a83` | `#655f4f` | >= 4.5:1 on all surfaces |
| `accent` | `#d1cfc0` | `#5548d6` | dark: greige primary, `#363636` on-accent text; light: iris, white on-accent text |
| `accent-strong` / hover | `#e8e3da` / `#e8e3da` | `#4338b8` / `#4a3dc7` | gradient deep stop / hover |
| `accent-soft` | `#ffffff` | `#8b8cf0` | hero/tint/gradient partner |
| `hero-wordmark-a/b/c` | `#ffffff` / `#e8e3da` / `#d1cfc0` | `#3a2da6` / `#4b3fc9` / `#8a86e8` | outlined wordmark ramp; dark is bone over near-black waves, light is deep iris over pale iris waves |
| `accent-text` | `#d1cfc0` | `#4638c2` | links + accent labels on neutral surfaces |
| `success` / `success-text` | `#d9cfc2` / `#d9cfc2` | `#187a54` / `#146b49` | dark: palette tone (no green exists); always paired with word/icon |
| `warning` / `warning-text` | `#8e8a83` / `#8e8a83` | `#8a6f00` / `#776000` | dark: palette tone (no amber exists); light: amber |
| `danger` / `danger-text` | `#f26a4b` / `#f26a4b` (fill `#ef4444`) | `#b32b1b` / `#a32818` | real danger border/text (coral passes 4.5:1; red is fill-only); light distinct from iris accent |
| `focus` | `#d1cfc0` | `#5548d6` | 2px outline + 2px offset, never removed |

Rules: no hex outside `tokens.css` (enforced by `scripts/check_design_tokens.cjs`);
`--sea/--sea-soft/--sea-violet` aliases collapse into the `accent` family.

### 2.2 Type scale

| Token | Size/line | Use |
|---|---|---|
| wordmark | fluid clamp | `Tuning Sea` hero wordmark (Archivo 800 only) |
| `--text-page` | 30/38 | page H1 (Geist 600, tracking -0.032em) |
| `--text-section` | 18/26 | card H2 (Geist 600) |
| `--text-body` | 14/22 | body, controls, dense rows (Geist 400/500) |
| `--text-caption` | 12/18 | labels, meta, pills (Geist 400/600) |

UI family: vendored **Geist variable** (100–900, latin + latin-ext woff2) in
`app/ui/assets/fonts/` with OFL text. Logs/code/paths: IBM Plex Mono 400.
Numbers tabular (`font-variant-numeric: tabular-nums`). Sentence case
everywhere; eyebrows stay 12px muted sentence case, not caps. Paragraphs
<= 70ch; long values ellipsis + `title`/tooltip (U-18), never silent clip.

### 2.3 Spacing, radii, borders, elevation, motion, z-index

- Spacing on 4/8 grid: `4, 8, 12, 16, 24, 32, 48`. Inline `style=` margins
  banned (V-13); utilities/components own spacing.
- Radii: `8` (controls/inputs), `12` (cards), `16` (dialogs/sheets),
  `999` (pills). Titlebar/nav adopt 12; no other values.
- Borders: 1px `border` token; inputs 1px `border` + sunken fill.
- Elevation: `0` flat (page), `1` card (border only), `2` dialog/toast
  (border + soft shadow, tokenised per theme). No card-in-card: inner
  panels use sunken fill + divider, not nested `.card` (V-15).
- Motion: 120–200ms ease-out for state changes; entrances ≤200ms;
  `prefers-reduced-motion` disables loops (shimmer/wave/dot-matrix keep
  their existing reduced behaviour) and skips view transitions. No motion
  >200ms except the retained ambient brand loops (wordmark shimmer, wave
  tide, dot-matrix loader) and the 480ms circular theme reveal. Route
  changes use named View Transitions (`app-view`, 220ms fade+rise); nav
  uses a sliding pill; native
  `<details>` eases open (`interpolate-size`, 200ms). Proportion pass
  (2026-12-29): segmented options 32px, status pills 30px, guided step
  pills 34px, stepper marks 18px / labels 13px, nav icons 24px / labels
  13px, small buttons 32px (`--btn-height-sm`). All are progressive
  enhancements and honour both reduced-motion paths.
- Z-index: `content 0 < sticky chrome 10 < toast 40 < dialog 50 < skip-link 60 < tooltip 70`.
  (Current toast 10 / modal default / info 20 are replaced by this table.)

## 3. Type choice (resolved)

Owner approved vendoring new weights and a premium UI face. **Geist variable**
(100–900, latin + latin-ext woff2, OFL) now carries all UI text; IBM Plex Mono
remains for logs/code/paths and Archivo 800 only for the brand wordmark.

## 4. Layout & shell

```
┌ titlebar (56px): brand · [progress slot] · theme · (clock ≥1100px only)
├ sidebar 88px (kept concept): 8 icon+label items, Settings pinned bottom,
│  global job indicator (download/training) as badge+label, min 44px targets
└ main (sole scroll container)
   └ content column: Guided ≤720px · Advanced ≤1100px, one left edge,
      24px gutters (16px <1100px width), vertical rhythm 16/24/32
```

- Minimum window: **960×600** (owner Phase 2 decision; implemented in
  `main.cjs`). Default stays 1440×900. Verified at real CSS widths
  960×600, 1093×614, 1280×720, 1536×864, 1920×1080 in both themes
  (`phase2_matrix.cjs`): 0 main-pane horizontal overflow, 0 true-clipped
  text at every size, pre- and post-change.
- Width breakpoints (CSS px): **≥1100** full sidebar (88px, icon+label,
  clock shown), 12-col grid within the 1100px content cap; **769–1099**
  icons-only sidebar (64px, labels hidden but `aria-label` kept, clock
  hidden), all cards/rows/compare collapse to one column, generic `.row`
  wraps (fixes Settings Mode crowding); **≤768** legacy bottom-bar layout
  retained (unreachable at the 960px window minimum). Height ≤699px keeps
  the compact chrome rules. No horizontal scroll at any size ≥960×600.
- Grid: Advanced uses 12-col within 1100px; rows fixed-height rhythm
  (title 1 line ellipsis, meta 1 line, action right) — no stretched cards
  (V-06/V-19). Guided is a single 720px column; secondary info (specs,
  details) sits under the primary action, not beside it.
- Hero: compact 120px band on Projects (wordmark + wave retained, V-05);
  never pushes the next-step card below the fold at 700px height.

## 5. Navigation

Sidebar order unchanged (Guided, Projects, Data, Models, Runs, Evaluation,
Library, Settings-bottom). Guided stepper becomes real buttons
(`aria-current="step"`, completed steps clickable, future steps disabled
**with reason**). Every Advanced screen that duplicates a Guided job links
back (“Continue in Guided → Train”) and vice versa (U-12). Mode
(Guided/Advanced) gets one honest job or is removed as a setting in
Phase 3 proposal: it must explain selection, presets and defaults — if it
still changes nothing visible, the spec recommends deleting the toggle
and keeping both paths always available (owner decision at Phase 3 gate).

## 6. Component inventory (one component per job; states mandatory)

`Button` (primary/secondary/danger/ghost × default/hover/focus/disabled+
reason/busy), `SegmentedControl` (2–4 options, replaces button-pairs,
V-28), `Switch` (on/off only; enabled instances require backend — privacy
toggles stay disabled+badged until TD-17), `TextInput`/`Select`/`Textarea`
(label above, helper below, error below helper, 44px min height),
`Dropzone`, `Card` (no nesting), `ListRow` (fixed rhythm, ellipsis+tooltip),
`Pill/Badge` (Sample, Coming soon, statuses — one presentation, U-14),
`Meter` (label+%+ETA text, never colour/%-only), `Verdict` (dot+word+
sentence+action), `Stepper`, `Tabs`-free page-head (eyebrow/title/subcopy/
one action), `Details` disclosure, `InfoPopover` (44px target, focusable,
Esc-closes — replaces hover `::after` tooltip, V-29), `DotMatrixLoader` +
skeleton rows (waits >300ms), `Toast` (success only, optional Undo,
pause-on-hover/focus, error toasts banned — errors go inline/dialog),
`Banner` (persistent states, one action), `Dialog` (§7), `EmptyState`
(title+why+one action, always), `ErrorState` (what/what-to-do/one
button/details, no codes — V-17/V-30), `Chart` (text summary + table
alternative for points), `Spinner`-free progress panels (label + meter +
time-left + Cancel, resumable wording kept).

## 7. Dialogs & messages

Dialog: centred sheet, verb-phrase title (“Delete this run?” → primary
“Delete run”, never OK/Delete/Yes), one-sentence consequence, Cancel left /
primary right in DOM+visual order, danger styling for destructive, Esc
closes (except truly blocking first-run choice, which must say why and
offer the safe default — U-15), focus initial primary-safe target, trap,
return focus to invoker, never stack. Progress dialogs (move, install)
show determinate progress + Cancel and survive navigation. Errors: inline
banner or dialog with what happened + what to do + exactly one recovery
button + collapsed details; raw codes/status numbers/`err.message`
interpolation banned (V-17). Success: toast (with Undo where reversible;
file deletes are confirm-only, no fake undo — U-06).

## 8. Copy rules

All Guided wording stays in `strings.js` (single glossary; SIMPLE jargon
scan kept). Sentence case; destination-specific button verbs (“Download
model”, “Continue to Train”); every disabled control carries its reason
adjacent + `aria-describedby`; Advanced may use technical terms only with
`InfoPopover` explanations; backend `error_plain` shown, `error_code`
never shown to users (V-30).

## 9. Wireframes (compact; ★ = primary action)

**Guided (720px column) — all six steps share this frame:**

```
[titlebar][sidebar│ Title (28)          Step x of 6 — <name>
                    └ stepper: 1─2─3─4─5─6 (buttons, aria-current)
                    └ <step body> ★one primary, destination-labelled
                    └ why/next line · details disclosure · ‹ Back (text btn)
```

| Step | Body | Blocked → fix offered |
|---|---|---|
| 1 Computer | Verdict (dot+sentence+specs 1 line) | Red: no Start + ★“Prepare examples in Data” (U-03) |
| 2 Add data | Dropzone, path, ★Check file, template ghost; result summary box | Empty file → template action |
| 3 Pick goal | 4 goal radios/cards, fit line, consent→download panel | No fit → explain + Data link |
| 4 Train | Calm progress screen (meter+time-left+Pause), ★Start training / Continue | Missing model/data → ★ go-to-step buttons |
| 5 Try it | Ask field, base-vs-tuned compare | No run → ★Start in Train |
| 6 Save | Saved path/size, ★Save a copy, formats (Coming soon badged) | No model → ★Back to Train |

**Projects:** compact hero band → Next-step card (per-project items) →
machine verdict card (View details) → project list + detail (a run opens
on the Runs page) → ★New project (Coming soon, secondary-quiet, top-right).

**Advanced (1100px):** Data (dataset insights + one Upload new set action; import card opens on demand, first run shows it inline) · Models (recommended card ★ once; rows quiet) · Runs
(form | computer | job/chart/log stacked by priority) · Evaluation (ask +
segmented metric + score cards) · Library (list → chat → export) ·
Settings (sectioned cards: Mode, Privacy, Token, Storage, Checkpoints,
Move, Diagnostics — no mega-card, V-20).

**Dialog:** centred 480px sheet; title/explanation/fields; [Cancel] [★Verb].
**Error:** full-column card; icon+word, what+to-do, ★one recovery, details ▸.

## 10. Acceptance gates (Phases 1–6)

Matrix (real CSS widths 960×600, 1093×614, 1280×720, 1536×864, 1920×1080 —
the last four are the CSS-pixel equivalents of 1366×768@125%, 1920×1080@
150%/125% and native 1920×1080 — × dark/light, viewport-set not DSF-only,
generated on demand to ignored `out/`, ≤12 before/after committed total):
one scroll container; no h-overflow; no clipped text
(`scrollWidth≤clientWidth` or ellipsis+tooltip present); visible focus on
every control; computed contrast ≥4.5:1 text / ≥3:1 UI both themes; min
44px targets; reduced-motion respected; zero external URLs; failing test
on hex outside tokens; Sample/Coming-soon present; existing suites green
(``npm run check`, `test:node`, `test:python`, e2e dev/packaged); every
DOM-coupled test changed is listed with reason. Backend changes only if a
UX fix truly needs one — listed and asked first.

## 11. Phase plan (each ends with screenshots + owner “next”)

1. **Foundation:** tokens + components in `styles.css` (frozen-prefix rule
   lifted by owner for this task; restructure to token layer + components,
   classic-script/CSS-only, no behaviour change). 2. **Shell:** titlebar,
   sidebar, layout, 960×600 minimum. 3. **Guided flow** incl. stepper
   buttons + mode decision. 4. **Advanced screens.** 5. **Dialogs, toasts,
   empty/error/loading.** 6. **Polish & accessibility** (contrast/clip/
   focus automation in CI-style gates above).

*Mockups (static HTML, scratch folder `ui-revamp-mockups-phase0/`, not
committed): six Guided steps, Projects, delete dialog, error state, with
live A/B type toggle. Screenshots of mockups: 0 committed in Phase 0;
owner may request renders before approval.*
