# effort-curves — Changelog

Shared module, versioned per ADR 009 axis B (`EFFORT_CURVES_VERSION` constant).

## v0.2.1 — 2026-07-11

- Guard `EffortCurves.feed` against a non-finite coordinate: a NaN/∞ `x`/`y`
  is treated as not-visible for that frame, so it never enters the speed EMA
  and permanently poisons `energy` with NaN (audit finding, `:68`).
- Guard against a timestamp-origin reset: on a non-positive or non-finite step
  between calls, re-anchor `_stillSince`, re-arm per-point onsets, and skip
  integration for that frame — a backwards clock previously produced negative
  stillness and suppressed onsets via the absolute-clock reads (audit finding,
  `:92`).

## v0.2.0 — 2026-07-10

- Add `OscillationDetector`: rhythmic 1-D oscillation (flutter/tremolo) detection over a 3.5–9 Hz band, for iterative excitation gestures

## v0.1.0 — 2026-06-12

- Initial release: per-point speed/jerk, aggregate energy, smoothness,
  stillness ramp, onset events with per-point refractory period
- Landmark-agnostic by design — proven on pose points (embra v0.1b);
  hand-variant adoption tracked in concerns/CANDIDATES.md
- Reference: pyrefey-deploy/docs/superpowers/specs/2026-06-11-lumora-fullbody-brief.md
