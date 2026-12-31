# Phase 3 proposal — "Deep Tide" direction (2026-12-30)

Status: proposal only, awaiting approval. Mockup: `D:\hermes\scratch\ts-shots\mockups\phase3.html`
(covers Data A/B and Evaluate A/B).

## Visual direction
One sentence: **a calm deep-sea instrument** — abyss-ink surfaces stacked in three
tones, hairlines that catch light, editorial Geist type with tabular numbers, a
single coral "lamp" accent (warm lamp on dark water), and motion like a slow tide.
The hero wordmark is the brand's one theatrical moment; everything else stays calm.

Signature motif: **the tide line** — a 1 px hairline that carries accent progress
(used for run progress, the stepper, the fit ladder, the drop surface glow).

## Tokens (delta over the current tokens.css — no removals)
| Token | Value | Use |
|---|---|---|
| `--accent` (dark) | `#ff837b` keep | primary action, live state |
| `--accent-2` | `#ffa09a` | hover, diff highlight |
| `--tide-glow` | `0 0 0 3px rgb(255 131 123 / .20)` | focus + drag-over state |
| `--surface-3` | `#1b2434` | hover / pressed on raised |
| `--ease-tide` | `cubic-bezier(.22,.61,.36,1)` | entrances, progress |
| `--motion-drift` | `1200ms` | ambient loops only (wave, glow) |
| radius | 9 button · 12 chip · 14 tile · 18 card · 22 hero | unchanged |
| spacing | 4 · 8 · 12 · 16 · 24 · 32 · 48, gutter 32/24 | enforced by section 64 |
| type | Geist 100–900; display 40/46; title 21/27; body 14/22; caption 12/18 | unchanged |

## Concepts per weak screen

### 1. Data — 3 / 3 / 3 / 2 / 4 (weakest)
- **A · refined — "Import as a checklist"** (effort 1.5 h, risk low)
  Compact 96 px dropzone that states the contract (*.jsonl, instruction/input/output,
  50+ rows, one file, template link*); after picking, the same zone becomes a file
  row with per-check results (rows / fields / duplicates / avg length); datasets
  become cards with a 3-stat strip and a `Preview rows` disclosure. No inventing:
  only metrics the insights endpoint already computes.
- **B · daring — "The Tide Tray"** (effort 3 h, risk medium)
  The drop surface is a dotted tide plane with a coral glow that rises on drag-over
  (Aceternity-style micro-interaction, hand-built CSS only), then numbers tick up
  (Magic UI Number Ticker idea) and datasets read as ledger rows with a mini bar.

### 2. Evaluation, first open — 3 / 4 / 2 / 1 / 2 (friction)
The screen is empty until a run is chosen (a hard product rule: never auto-pick),
so today it reads as "broken/disabled" with two ghost lanes.
- **A · refined** (45 min, risk low): run cards instead of a dropdown (name, run #,
  model, date); when nothing is picked, a 3-step "how it works" strip replaces the
  ghost lanes; the match line sits above the lanes.
- **B · daring — "The Duet"** (effort 3–4 h, risk medium-high): split stage with a
  centre "vs" dial, answers **streamed token-by-token** (new SSE route + preload
  helper + main allowlist), differing words softly highlighted. Needs backend
  streaming; biggest perceived-speed win on top of the worker fix.

### 3. Runs — 4 / 5 / 4 / 3 / 4
- **A · refined — "Two states, one surface"** (2 h, risk low): idle = launch pad
  (one summary line + Change popovers + Start training); running = monitor (big
  `12 / 40`, one 6 px bar, ETA, labelled loss chart, log disclosure).
- **B · daring — "Tide gauge"** (3 h, risk medium): a horizontal route strip with
  epoch marks, a live loss sparkline riding on it, and Pause / Resume in a control
  bar that stays reachable.

### 4. Library — 4 / 3 / 3 / 2 / 4
- **A · refined** (1 h, risk low): raw output path becomes `filename` + copy button
  (full path in tooltip); export options become tiles with a one-line meaning;
  saved model rows are cards.
- **B · daring — "The Shelf"** (2 h, risk medium): saved models as tall cards with
  a single action bar (`Chat · Evaluate · Export`) and a shared export drawer.

### 5. Settings — 5 / 4 / 3 / 2 / 5
- **A · refined — "Settings sheet"** (1.5 h, risk low): one 820 px sheet, left
  section nav (General · Storage · Training · Diagnostics), hairline rows,
  switches auto-apply, text fields inline Save.
- **B · daring** (1 h, risk low): keep the cards but fill the Storage gap with a
  real storage bar ("156 GB free of 190 GB") from the measured disk payload.

### 6. Guided — 5 / 4 / 4 / 3 / 5
- **A · refined — "Checklist spine"** (2 h, risk low): vertical numbered steps
  (done tick, current highlighted, future dimmed with a reason) left; the step's
  single task right with a destination-labelled primary.
- **B · daring — "Voyage line"** (2.5 h, risk medium): the stepper becomes a route
  line with a travelling tide dot, next-step hint chips under the CTA.

### 7. Projects — 4 / 4 / 5 / 3 / 4
- **A · refined** (1 h, risk low): next-step becomes a spotlight card (project
  name, stage ring, one primary).
- **B · daring** (2 h, risk medium): the hero wordmark's tide line shifts with the
  active project's stage (adds one ambient value per stage, reduced-motion safe).

### 8. Models — 4 / 4 / 4 / 3 / 4
- **A · refined** (30 min, risk low): quieten the row — fit badge and reason merge
  into one right-aligned cluster, the recommended chip loses its outline weight.

## Suggested build order (Phase 4)
1. Tokens delta + shared bits (`--tide-glow`, focus halo, drag-over) — 30 min
2. Data A — 1.5 h
3. Evaluate A (run cards + how-it-works strip) — 45 min
4. Runs A — 2 h
5. Library A — 1 h
6. Settings B (storage bar) — 1 h
7. Guided A — 2 h
8. Projects A — 1 h
Then, if approved: Evaluate B streaming (3–4 h).

## Open questions for the owner
- Data: A (checklist) or B (Tide Tray)?
- Evaluate: ship A now and B (streaming) as its own task, or go straight to B?
- Everything else: default to the refined "A" option unless told otherwise.
