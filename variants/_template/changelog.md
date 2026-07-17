# [VARIANT NAME] — Changelog

> On instantiation: replace this file's entries with your variant's own
> `## v0.1b — YYYY-MM-DD (pins: …)` entry. Keep the heading format — the
> dated heading carries the version and any module pins (ADR 009/014).
> The template-history entry below is provenance, not your variant's history.

## v2.0 — 2026-07-16 (template) (pins: motion v1.0.0, audiokit v1.0.0, attune v1.0.0)

Template v2 — the component library's delivery vehicle. New variants now start
at the polish floor instead of re-implementing it.

- **File shape: single-file `index.html`** (was `index.html` + `variant.js`).
  Every shipped variant is single-file (ADR 003) and delivery is 100% inline;
  the v1 split required an assembly step nobody performed, and `tools/pin.py`
  operates on HTML pages — a separate `variant.js` cannot carry auditable pin
  blocks. The callback seams v1 promised survive as `// VARIANT:`-marked
  functions on a working chassis. v1 remains retrievable at foundation
  `e101e15`.
- **All 16 VARIANT-POLISH items (v1.2) implemented**, not stubbed: EMA
  smoothing (motion.v1 `OnePole` on vol/depth), veil-clear + fresh skeleton,
  cursor particle trail, immersive mode (3s idle fade + open-panel gear
  guard), release-on-vanish (core), master-bus pause via audiokit
  `setMasterMuted` with intended-volume resume + spacebar + `visibilitychange`
  master-pause, full-viewport help overlay with badge/X/Esc/backdrop/any-key,
  30s auto-pause through the same `setPaused` path, pinch hysteresis (core),
  3-frame pinch-approach velocity, resume guards (audiokit
  `bindResumeGuards`), responsive resize (core), toast, click-free ramps
  (audiokit `rampTo`), contrast floors annotated in CSS, swap-and-pop in the
  particle loop.
- **Library pins pre-wired** via `tools/pin.py inline` with ADR 014 `@pin`
  markers: `audiokit.v1.js` 1.0.0, `motion.v1.js` 1.0.0, `attune.v1.js` 1.0.0.
  `pin.py audit` passes. `core.v1.js` is NOT pinned — it does not exist yet;
  the core is inlined (handysynth.js v1.2, provenance-bannered), which is why
  the scaffold's on-screen version is `v0.1b`.
- **attune pre-wired**: empty-but-valid registry + defaults, panel mounted
  behind a ⚙️ gear, payload keyword derived from `VARIANT_SLUG`
  (`<SLUG>-TWEAKS-V1`), persisted-value re-apply after `onInit` per the
  attune `load()` contract. A variant adds registry rows, not panel code.
- NDA gate (`/handysynth/nda.min.js`, `?NDA=agreed` bypass), `#subtitle`
  version chrome, `about-variant.md` catalog stub, and this changelog stub
  included.
