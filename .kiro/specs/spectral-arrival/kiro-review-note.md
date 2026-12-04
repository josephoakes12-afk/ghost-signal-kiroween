# Spectral Arrival — Kiro Engineering Review Note

**Date:** 5 November 2026  
**Author:** Kiro CLI (review only)  
**Status:** Bounded review of a design planned by the Integration Assistant. No implementation, no executed test evidence, no production change, no deployment.

This note records observations from reading `docs/frontend-flow.md`, `web/src/main.ts`, `web/src/transmission.ts`, and `work/ghost-signal-spectral.fragment.html`. It is structured engineering input for an implementation owner (Integration Assistant or another agent). It does not claim any code was written, any test ran, or any live system was changed.

## Integration Assistant review qualifications — 5 November 2026

This edition uses the contributor labels described in the README. **Integration Assistant added this section after checking its claims against the current source and Joseph's approved brief.** It is review input, not an authoritative implementation specification. In particular:

- Joseph explicitly approved **automatic entry**. References below to preserving an explicit Receive-button trigger or discarding automatic entry are superseded by that instruction. A saved attempt should still resume directly; Replay opening must preserve mappings, undo context, hint locks, solved state and elapsed time.
- `TransmissionController.cancel()` does **not** clear `readyData`; `receive()` resets it and `dispose()` clears it. The existing `replay()` is audio-only. The new Replay opening requires a separate presentation path without resetting the saved attempt or calling the new-attempt save path.
- `restoreGrid()` belongs to `TransmissionController` and its run closure. `main.ts:settled()` also makes the grid usable. Keep the ownership clear; do not assume the controller's closure lives in `main.ts`.
- Production Sound is a **native checkbox**, whose checked state is already exposed accessibly. It does not need `aria-pressed`. Automatic arrival must be silent even if an older visit stored sound as on; only an explicit sound choice in the current visit may enable playback. The approved opt-in behaviour may start remaining PCM during reception; the review's recommendation to preserve the old toggle behaviour is optional and not a user constraint.
- The existing elapsed clock starts when the puzzle becomes usable and resumes for an unfinished saved attempt. Waiting until the first edit is an invented requirement below, outside this design change.
- The current visibility handler flushes saves and pauses the clock, but does not cancel motion on hidden. `pagehide` does cancel it. The new entry needs an explicit decision for hidden-page settlement and font/layout stability; a hidden page should not strand an inert puzzle.
- The browser build rejects backend imports. It does **not** provide a general unexpected-global guard. Remove chat-only hooks because they are inappropriate production dependencies, not because that build guard necessarily detects them.
- A CSS reduced-motion rule does not itself cancel Web Animations API animations. Reduced motion must be honoured by the controller and the brand opening logic; do not rely on blanket CSS suppression.

No acceptance checks below became test evidence through this review. The implementation owner must record actual results separately. The recommendation to keep the transmission controller unchanged is review advice; the approved slower choreography legitimately requires timing and presentation changes there.

---

## What the design proposes

The fragment defines a roughly 8-second animated opening: the Ghost Signal wordmark materialises from a centred, scaled position and docks into the header; real PCM samples from the puzzle WAV drive a stroke-dashoffset waveform draw; individual ciphertext glyphs float out from the waveform region and fly into the word-spaced grid cells; then the clue, action row and feedback area fade in to hand off to the player. Sound is optional and off by default. Skip, reduced-motion and the `IntersectionObserver`/visibility gate all converge on a single `settle()` path that makes the grid and controls immediately usable.

The fragment is a standalone proof-of-concept containing an inline `__CODEC_BUNDLE__` / `__WAV_BASE64__` placeholder codec, a ROT-13 hint stub, and ChatGPT widget-state hooks that are irrelevant to production. Integration work is the removal of all of those and the substitution of the real shared codec and `TransmissionController`.

---

## Observations against the production sources

### 1. `TransmissionController` already owns the motion contract

`transmission.ts` already implements the waveform draw, glyph-materialise, glyph-dock, and settle phases with `receive()` / `skip()` / `cancel()` / `replay()` plus `onPhase` / `onSettled` / `onAudioError` callbacks. The fragment's animation loop (`opening()`) duplicates this logic. Integration must route through `TransmissionController.receive()` rather than grafting the fragment's loop alongside it, or the `epoch` / `run` cancellation guards, the `AbortController`, and the `animation.cancel()` cleanup will diverge.

### 2. Brand/wordmark arrival needs a CSS-transition or additional animation target, not a second controller

The wordmark dock (brand centred → brand pinned in header) is not part of `TransmissionController`; it operates on elements outside the `TransmissionElements` interface (`stage`, `wave`, `trace`, `glyphLayer`, `grid`). Options:
- Extend `TransmissionElements` with an optional `brand` element and let `present()` animate it before the waveform phase starts; or
- Drive the brand animation entirely from `main.ts` `phase()` callback, using `prefers-reduced-motion` via the same `reduced` `MediaQueryList` the controller already holds.

The second option keeps `TransmissionController` focused and avoids a breaking interface change. The brand CSS must use `will-change: transform, opacity` and reset cleanly on `finish()` / `dispose()` to avoid stale `fill: forwards` state if the user navigates away mid-arrival.

### 3. The fragment's `settle()` sets `grid.inert = false` directly; production must use `TransmissionController.finish()` → `restoreGrid()`

`main.ts:settled()` restores `grid.inert`, `grid.style.visibility`, and `aria-hidden` from the closure captured in `run.restoreGrid`. If a brand-dock animation is bolted on outside the controller and calls `grid.inert = false` independently, there is a race: `finish()` will call `restoreGrid()` again after cancel/skip and could restore a stale `inert: true`.

### 4. `readyData` gating for `replay()` is correct and must be preserved

After `finish('settled', …)`, `TransmissionController` sets `this.readyData = run.data`. `replay()` checks `!this.readyData` before playing. Any integration that calls `cancel()` (e.g. triggering a brand re-dock) before `finish()` completes will clear `readyData`, breaking replay. The brand animation must either complete before `receive()` is called, or run in parallel without touching the controller's cancellation path.

### 5. Fragment's sound offset logic is unneeded

The fragment's `startSound(offset)` computes a time offset from `signalStart` to resume mid-waveform when sound is toggled on during playback. `TransmissionController.playSamples()` starts fresh from `source.start(0, …)` with no offset. The production path should match the existing controller behaviour (sound toggle after the animation has started silently means no retroactive audio). This is consistent with `main.ts` which toggles `sound.checked` but does not pass an offset. No change needed; just do not import the fragment's offset logic.

### 6. Fragment ROT-13 hint is not production logic

The fragment's `hint` handler computes `(c.charCodeAt(0) - 65 + 13) % 26 + 65`, which is a ROT-13 stub for the demo. The production `action('hint')` path calls `DailyClient.hint()` which is an authoritative server round-trip. This must not be confused or merged.

### 7. Fragment's `__CODEC_BUNDLE__` / `__WAV_BASE64__` are integration-only artefacts

These placeholders exist so the fragment runs standalone. In production the shared `src/audio/index.ts` codec (already imported by `transmission.ts` and the CLI) is the source of truth. The integration must not embed a second copy of the codec or any WAV data inline. `transmission.ts:readTransmission()` already cross-checks `decode(packet) === ciphertext`, which is the integrity gate referenced in `frontend-flow.md`.

### 8. `TransmissionController` waveform path vs. fragment path

`transmission.ts:sampleWaveformPath()` draws 720 points over a 640×120 viewport scaled at 40 % amplitude. The fragment draws 900 points over a 640×128 viewBox at 56/64 amplitude. The difference is cosmetic but will produce slightly different visual results. The production viewBox is defined in `web/index.html` (not read here); the integration should confirm the SVG `viewBox` attribute matches the function's `width`/`height` defaults or pass explicit parameters.

---

## Acceptance checks (criteria for the implementation owner to verify)

These are concrete checks that should pass before the arrival is considered integrated. None have been run; they are derived from reading the code.

### Automatic arrival

- [ ] `TransmissionController.receive()` is called once per load; `settled()` is invoked exactly once on outcome `'settled'` regardless of how the animation ends.
- [ ] The ~8-second timing reflects `run.data.durationMs` (actual WAV duration, not a hardcoded constant).
- [ ] Brand dock animation completes before or independently of the waveform phase; it does not call `cancel()` on the controller.

### First-frame loading and error states

- [ ] Before `loadPuzzle()` resolves, the brand is visible in its docked position (no flash of unpositioned brand).
- [ ] A network error during `getAudio()` does not leave `grid.inert = true` indefinitely.
- [ ] A `CodecError` (bad WAV integrity) surfaces the existing retry path, not a broken partial-animation state.

### Silent default

- [ ] `sound.checked` defaults to `false` (or reads `'off'` from `localStorage`) on first visit with no stored preference; `receive()` is called with `sound: false`.
- [ ] `TransmissionController` with `sound: false` still runs the waveform animation and glyph-dock; it does not short-circuit to `settle()` unless `reducedMotion` is also true.
- [ ] `onAudioError` does not fire on a silent receive (only fires if a non-silent receive attempt fails).

### Saved attempt resume

- [ ] When `progress.revision > 0`, `main.ts` sets `restoring = true` and calls `receive()` with `reducedMotion: true` (line ~254); confirm `TransmissionController` skips the draw phase and calls `settle()` immediately in this branch.
- [ ] `settled()` sets `status.textContent` to `'Your saved attempt is ready.'` when `restoring` is true.
- [ ] The grid is populated from `client.snapshot().progress.mappings` before the first user interaction.
- [ ] `startedAt` is not set on resume until the user makes their first edit (clock does not run during passive resume view).

### Replay without mutation

- [ ] `replay()` calls `this.playSamples(this.readyData)` only — it does not re-run `present()`, does not re-render the glyph layer, and does not fire `onPhase` or `onSettled`.
- [ ] `this.readyData` is not null after `finish('settled', …)` (it is set in `finish` only for `status === 'settled'`).
- [ ] Clicking Replay while sound is off shows the existing message from `main.ts` (`'Turn on Sound to replay the audio.'`) without touching controller state.
- [ ] A failed replay (browser denial) returns `false` without changing `this.active`, `this.readyData`, or the grid state.

### Skip / cancel / navigation race handling

- [ ] Calling `skip()` during any animation phase calls `finish(run, 'settled', true)` and ultimately `settled()` in `main.ts`.
- [ ] Navigation (archive select, today button) increments `epoch` via `loadPuzzle()` → `++epoch`; any in-flight `receive()` promise checks `turn !== epoch` after each `await` and returns early without calling `settled()`.
- [ ] `motion?.dispose()` is called before the new `TransmissionController` is constructed in `receive()`, not after.
- [ ] Rapid double-click on Receive does not leave two live `TransmissionController` instances; the `busy` guard in `main.ts` prevents the second call entering `receive()`.

### Reduced-motion

- [ ] `window.matchMedia('(prefers-reduced-motion: reduce)').matches` is checked at construction time; a live change fires `preferenceChange` which calls `skip()` on the active run.
- [ ] With `reducedMotion: true`, `present()` skips the dashoffset animation and the glyph transitions, then calls `finish('settled', false, undefined, true)` (keepAudio=true path for sound + reduced-motion case, line ~199 in transmission.ts).
- [ ] The fragment's CSS `@media (prefers-reduced-motion: reduce)` blanket suppression (`animation: none !important`) is not included in the production stylesheet; the controller manages timing directly and the blanket override would break its `animation.finished` promises.

### Background / tab visibility

- [ ] `visibilitychange` → hidden: `stopClock()`, `client.flush({ keepalive: true })`, `motion?.cancel()` (present in `main.ts` pagehide handler — confirm `cancel()` is also called on hidden, not just pagehide).
- [ ] `visibilitychange` → visible with `!received`: `startedAt = performance.now()` resumes the elapsed clock.
- [ ] The `IntersectionObserver` in the fragment (threshold 0.35) is not needed in the production integration since the trigger is a user button press, not scroll-into-view auto-play.
- [ ] `ResizeObserver` in `TransmissionController.present()` triggers `skip()` on layout reflow during the arranging phase; confirm it is disconnected in `finish()` via `run.observer?.disconnect()` (it is, line ~283).

### Keyboard and mobile accessibility

- [ ] `grid.inert = true` and `aria-hidden="true"` are set before `receive()` begins and restored atomically in `restoreGrid()` on settle, skip, cancel, or error — no input is reachable during animation.
- [ ] `glyphLayer` carries `aria-hidden="true"` and `pointerEvents: none` (set in constructor); glyphs never intercept keyboard or pointer focus.
- [ ] After `settled()`, `inputs.find(input => !input.disabled)?.focus({ preventScroll: true })` is called only on `pointer: fine` devices to avoid forcing the soft keyboard on touch.
- [ ] The `receiver-stage` status region (`role="status"`, `aria-live="polite"`) fires `phase()` announcements, not per-frame animation updates.
- [ ] All action buttons (`check`, `hint`, `undo`, `skip`, `replay`) meet the 44 px minimum target established in `docs/frontend-flow.md` for mobile; the spectral fragment uses `min-height: 44px` on `.gs-button` — confirm production styles match.
- [ ] Sound toggle state is communicated via `aria-pressed` (present in fragment as `soundButton.setAttribute('aria-pressed', …)`); confirm this is wired in production `main.ts` (it is not currently visible in the read of `main.ts` — this is an open question).

---

## Integration hazards

1. **Duplicating the animation loop.** If the fragment's `opening()` is added alongside `TransmissionController.present()`, the two epoch/generation counters will disagree and cancel guards will be unreliable.
2. **Brand DOM position assumption.** `brandPosition()` in the fragment reads live `getBoundingClientRect()`. If called before fonts are ready or before layout is stable, the initial transform will be wrong. The fragment gates on `document.fonts.ready` for first play; production must do the same or accept a possible one-frame position flash.
3. **`fill: forwards` animation residue.** The controller calls `animation.cancel()` on all tracked animations in `finish()`. Any brand-dock animation started outside the controller (and therefore not in `run.animations`) must be cancelled separately on `skip`, `cancel`, `dispose`, and navigation.
4. **`glyph-layer` element id.** `main.ts` references `el('glyph-layer')`; the fragment uses `class="gs-glyphs"`. Integration must confirm the production HTML element ID matches what `main.ts` expects.
5. **`openai` / `Tweak` globals.** The fragment references `window.openai?.widgetState` and `globalThis.Tweak`. These must be stripped; any residual reference will throw silently in the production build since the build rejects unexpected globals.
6. **Waveform amplitude / viewBox mismatch.** See observation 8 above. Confirm `sampleWaveformPath` parameters match the production SVG `viewBox`.
7. **Hint stub vs. server hint.** Any fragment code path that reaches a `locks` object or computes ROT-13 must be completely removed; the server is the authoritative hint source.

---

## Recommended ownership boundaries

| Area | Recommended owner |
|---|---|
| Wordmark CSS variables and spectral/broadcast font switch | Integration Assistant (static CSS, no codec dependency) |
| Brand dock animation (entrance → header) | Integration Assistant, using `main.ts` `phase()` callback and the existing `reduced` MediaQueryList from the controller |
| `TransmissionController` receive/glyph/settle sequence | Preserve as-is; do not modify for this integration |
| Waveform SVG viewBox confirmation | Integration Assistant (read `web/index.html` and confirm against `sampleWaveformPath` defaults) |
| `aria-pressed` on sound toggle | Integration Assistant (small gap in `main.ts`) |
| Stripping `openai`, `Tweak`, ROT-13, `__CODEC_BUNDLE__`, `__WAV_BASE64__` | Integration Assistant (straightforward removal, no logic change) |
| `AcceptanceCriteria` test execution | Production implementation owner; no test evidence was gathered in this review |

---

## Open questions

- Does `main.ts` wire `aria-pressed` on the sound toggle? A read of `main.ts` does not show this attribute being set; the fragment wires it. If absent in production, screen-reader users cannot determine the current sound state.
- What is the production `<svg>` `viewBox` for the waveform? `transmission.ts` defaults to `width=640, height=120` but the fragment uses `viewBox="0 0 640 128"`. One of them needs to change.
- Should the `IntersectionObserver` auto-start from the fragment be preserved for any embed context, or is the production trigger always the explicit Receive button? The current `main.ts` is explicit-button only; confirm the fragment observer is drop-only.

---

*This note was written by Kiro CLI as a review of a design planned by the Integration Assistant. No tests were executed, no files were modified beyond this note, and no production or hosted system was changed. The code observations reference line numbers approximately based on the read text; they should be confirmed by the implementation owner against the current source.*
