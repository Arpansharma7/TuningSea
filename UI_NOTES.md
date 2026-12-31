# UI notes — style decisions (2026-12-30)

Direction: **precision-dark instrument** (references: Linear, Raycast, Vercel,
Stripe tables, Precision Dark write-ups — 2 web searches). The hero stays the
one theatrical moment; every other screen earns calm.

- Hierarchy from a 4-step greyscale ladder + 1px hairlines, not boxes/shadows.
- Colour = state only. Accent (coral/blue) = live + primary action. Errors use
  a `--danger-fill` left rule on a neutral block, static, never animated.
- Type: Geist; display titles weight 500, tracking -0.035em; mono kickers
  (11px, uppercase, +0.1em) over titles; no bold body emphasis.
- Numbers: `tabular-nums` everywhere, flush right in key/value rows, muted
  keys left (Stripe rule: right-align magnitude, digits must sit still).
- Signature (limited): tide-line = static accent tick under the active nav
  item; a white glint sweeps a **running** meter only — transform-only,
  parks out of frame under reduced motion / `html.reduce-motion`.
- States: empty = fact + one next action (`data-route` button); error stays
  inline with Retry (`showFormError`); loading = existing dot-matrix card;
  hover ≤5% tint; focus = existing halo; status = colour + glyph + label.
- Rollout (owner OK, 2026-12-30): app-wide — compact `pageHead` on every
  screen (styles.css §69+§70; `pageHead` opts `{eyebrow, compact}`, `meter`
  `{live}`, `statusPill` `{glyph}`); live meters in Guided + Models; pills
  in History/Library/Projects; tabular `.num`; empty states carry a Runs
  CTA; `.error-card` danger rule. Logic untouched.
