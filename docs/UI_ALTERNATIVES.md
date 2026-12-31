# UI alternatives — the remaining screens (research notes, 2026-12-30)

Scope: the seven screens after Projects (Guided, Data, Models, Runs, Evaluate,
Library, Settings). Hero wordmark and the "Your computer" card are settled
(deep-tide pass, section 62/63). This file proposes **alternatives only**;
nothing here is implemented yet.

Method: read the live DOM of each screen (real data folder), then mapped each
screen's job to a known interface pattern from the sources below. Every
proposal keeps the product rules: real backend data only, no invented numbers,
unbuilt actions stay disabled + "Coming soon", no error codes, one primary
action per view, classic scripts, tokens-only colour.

Sources consulted (Dec 2026):
- AI playground UX patterns (side-by-side compare, prompt rail, sync params):
  aydesign.ai/blog/ai-playground-ux-design-patterns-2026 ·
  ai.designdhaval.com/pattern/playground · docs.litellm.ai/docs/proxy/model_compare_ui
- Settings pages (sidebar sections, grouped rows, save vs auto-save):
  joineryui.com/patterns/settings-page · inspireca.design/blog/best-settings-page-ui-design-examples ·
  arcui.dev/docs/components/settings-layout
- Model hub (rows open in place, "This device" fit column, model card as the
  minimum honest information for a download decision): Docker Model Runner case
  study (javieralonso.com/portfolio/model-runner.html) ·
  Atomic-Chat ADR "list hub models in a table whose rows open in place" ·
  Unsloth Studio model picker redesign
- Upload UI as a state machine (dropzone is a promise, per-file rows, validate
  at selection, name the file + the rule): dev.to/penciltale file-upload UX ·
  justfigma.com file upload patterns · ui.skylanex.com/file-upload

---

## 1. Models

**Today:** one card "Approved models" = a Quantization `<select>` + a 6-column
table (Model, Size, VRAM at 4-bit, License, Fit, Action) and, beside it, a
"Qwen2.5-1.5B-Instruct" recommendation card. The table is the whole screen.

**What's weak:** a 6-column table at 1366px is a spreadsheet; the *decision*
(does it fit, what will it cost me in GB, what do I pick) is spread across
columns; "Approved models" is internal language; the recommendation card is a
second, competing source of truth.

### A — "Download card" list (recommended)
One list of model rows, each row IS a download card (Docker Model Runner /
Unsloth pattern):
- Row: model name (16px), one line of facts (params · 4-bit size · licence),
  right side: **fit badge** (`Fits` / `Needs 4-bit` / `Too big`) and the single
  primary action (`Download` → after: progress bar in place, then `Downloaded`).
- The first fitting row carries a small `Recommended for this computer` chip
  (replaces the separate recommendation card).
- A model that doesn't fit is not greyed out of existence: it stays, with the
  reason inline ("needs ~6.9 GB, you have 4.0 GB") and a disabled button.
- Toolbar row above the list: `Quantization` segmented (4-bit / 8-bit / none)
  + `Show: fits only` toggle. No table headers, no license column chrome.
- Rows open in place (accordion) for the full facts instead of a second card.

### B — Ranked table with a device column (safer, closer to today)
Keep the table but drop it to 5 columns: Model (name + params + licence in the
meta line) · Size · VRAM · **This computer** (fit badge) · Action. Sticky
header, sortable Size/VRAM, row hover, recommendation moved above the table as
one banner line. Fits 1366 without horizontal scroll.

**Pick: A.** It removes the recommendation card duplication, turns "fit" into a
badge instead of a column of prose, and makes the download the row's action.

---

## 2. Data

**Today:** a card "Import a file" with a dashed dropzone + a `<details>`; once
a dataset exists, an insights card with a KPI strip, insight grid, check list
and a preview pane.

**What's weak:** the dropzone is a large empty grey box that says "Drop a file
here / or press Enter to browse" without saying what a good file looks like;
import is one big button; the insights block is dense with tiny labels.

### A — "Import as a checklist" (recommended)
- Dropzone shrinks to a 96px compact zone that states the contract: *"JSONL
  with instruction / input / output — 50+ rows. One file."* + a `Choose file`
  button inside it and a `Download the template` ghost link.
- After pick: the same zone becomes a **file row** (name, size, checks running
  → per-check lines: *rows* / *fields present* / *duplicates* / *average
  length*) with a determinate bar; failures name the file and the rule.
- Datasets become cards: name, rows, created date, a 3-cell stat strip
  (rows, avg answer length, duplicates) and one action (`Use in a run`).
- The preview moves behind a `Preview rows` disclosure (a real table, not a
  teaser grid).

### B — "Insights-first" (keep today's shape, restyle only)
Keep the insights grid but make it a 2×2 of stat cards with tabular numbers
and a single check list; dropzone stays, but with the contract line added.

**Pick: A**, with B's stat cards reused inside the dataset cards.

---

## 3. Runs

**Today:** "New run" card (Project, Model, Dataset selects, Computer level
segmented, Memory-saving mode) + the "Your computer" card beside it; when a
job exists, a job panel with steps, meter, chart and a log `<details>`.

**What's weak:** the form looks like a settings form, not a "start a job"
console; the model list in the select repeats "not downloaded" per option; the
job panel and the form fight for the same card.

### A — "Two states, one surface" (recommended)
- **Idle:** the card is a launch pad: a single summary block ("Qwen2.5-1.5B ·
  48 examples · 4-bit") with `Change` links that open the pickers as a popover,
  then one full-width `Start training` button and one honest line about the
  expected time.
- **Running/paused/done:** the same card becomes the monitor: big step counter
  (`12 / 40`, tabular), a single 6px progress bar, ETA line, loss chart with a
  labelled axis and last-value callout, and a `View log` disclosure. Cancel /
  Resume sit as secondary buttons right of the meter.
- Move the "Your computer" card out of Runs (it already lives on Projects) or
  keep it collapsed to a one-line "Level: Low · 4.0 GB" strip.

### B — "Form + side monitor" (safer)
Keep the two-column form, but group it as three labelled sections
(Model / Data / Settings) with a sticky bottom bar carrying the primary action
and the cost estimate.

**Pick: A.** It makes a run feel like a job with a beginning and an end.

---

## 4. Evaluate

**Today:** chat-only side-by-side: run picker, one ask box, two columns (base
vs your model).

**What's weak:** the empty state is a full-screen card; the two columns have no
difference affordance; there's no history of what was asked.

### A — "Prompt rail + two answer lanes" (recommended; playground pattern)
- A shared prompt rail on top: the textarea, `Ask both models` primary, and a
  `Try an example` ghost that fills a real example from the dataset.
- Below: two lanes with sticky headers (base model / your model + run name) and
  equal-width answer cards; a small `same / differs` hint line above them is
  honest (only says they differ, never scores).
- Keep the last 5 asks in a compact history list on the left at ≥1100px;
  clicking replays the pair.

### B — "Single-column flip" (safer)
One column, two tabs (Base / Yours) toggled on the same question, so long
answers don't squish into 2 narrow columns at 1100px.

**Pick: A** at ≥1100px, with B as the narrow-width fallback.

---

## 5. Library

**Today:** "Saved versions" list, a chat card, and an export card (adapter /
merged, mostly "Coming soon").

**What's weak:** three cards of different weight; the export options are rows
with a 120px label column that reads like a form; the saved-model rows don't
show what makes them different (base model, date, size).

### A — "Model cards + actions drawer" (recommended)
Each saved model is a card: name, base model, created, size, and two buttons
(`Chat` primary, `Export` secondary). Export opens a small side panel listing
the formats with honest disabled rows, instead of a permanent card.

### B — "List + detail" (safer)
Rows on the left, the selected model's detail (chat + export) on the right —
the Projects pattern reused.

**Pick: A.** It scales from one model to ten without a second column.

---

## 6. Settings

**Today:** two columns of cards: General (Mode, Appearance, Open on launch,
Reduce motion), Storage (data folder + save), plus Training / Move data /
Diagnostics cards.

**What's weak:** card-inside-card feel, rows with segmented controls that look
like they belong to different systems, no section navigation once the page
grows.

### A — "Settings sheet" (recommended; Joinery/Arc pattern)
- A single centred sheet (max 820px): a left section nav (General, Storage,
  Training, Diagnostics) at ≥1100px, a horizontal tab row below that.
- Rows: label left, one-line description under it, control right — switches
  auto-apply, text fields get an inline `Save` button, destructive last with a
  soft red tray and a confirm dialog.
- Appearance row shows a live theme swatch instead of only a switch.

### B — "Grouped list" (safer)
Keep the cards but style them as one sheet with section headers and hairline
rows (no per-card headers), i.e. a restyle of today's structure.

**Pick: A** once the number of settings grows past ~8 rows; B if we want the
smallest change.

---

## 7. Guided

**Today:** a 6-step stepper strip, a project banner, and one big card per step
("Your computer can train, but it will be slow." etc.) with a big action.

**What's weak:** the step strip reads as six tabs, not progress; the big card
re-states the same "verdict" the Projects card shows; back/next is text-only.

### A — "Checklist spine" (recommended)
- Left: a vertical step list (numbered, done = tick, current highlighted,
  future dimmed with a reason on hover) at ≥1100px; top pills below.
- Right: the current step's single task, with `Back` as a quiet text button and
  the destination verb as the one primary (`Continue to Pick goal`).
- The step card shows only what's needed for that step — no duplicated verdict.

### B — "Wizard with progress bar" (safer)
Keep the horizontal stepper, replace the 6 equal pills with a 6-segment
progress bar + "Step 3 of 6 — Pick goal" label, keep the card.

**Pick: A**, falling back to B under 1100px.

---

## Suggested order
1. Models (biggest visible win, list pattern is proven)
2. Data (import-as-checklist)
3. Runs (idle → monitor)
4. Evaluate (prompt rail)
5. Library
6. Settings
7. Guided

Each pass = markup in the screen module + a new numbered CSS section + a
screenshot review, same as the "Your computer" pass.
