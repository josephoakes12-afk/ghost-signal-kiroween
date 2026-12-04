---
inclusion: always
---

# Project steering: Ghost Signal

Prepared with Integration Assistant on **2 November 2026**, updated on **3 November** after Joseph chose Ghost Signal and authorized the audio proof and local practice puzzle. This Integration Assistant-authored steering is coordination guidance, not itself evidence of Kiro-generated work. Actual Kiro CLI spec work began on **3 November** under `.kiro/specs/audio-codec-proof/`; use real artifacts and verified development notes to assess progress and attribution.

## Current state

- 9 November: Joseph authorized winter/Kiroween content review and coverage through 20 November. There are now 18 dated entries, with clearer clues for released 3–9 and eleven reviewed upcoming messages for 10–20 (four rewritten, seven added). Published IDs/numbers/solutions/keys/starters and seven real WAV fingerprints are preserved. Integration Assistant edited the content and tests; Kiro CLI V2 authored `scripts/review-puzzles.ts` and a genuine bounded review note under `.kiro/specs/winter-puzzle-schedule/`. Integration Assistant corrected failure-output paths in the report and factual review inferences, with attribution. Current checks: 428 secret-free tests and browser build pass. See `docs/puzzle-editorial-review.md` (private authoring spoilers) and the latest runbook release entry. Editorial/automated checks are not human playtesting. The earlier 3–13 fixture statements below are historical; coverage after 20 November still needs another batch. No UI/schema/publication change belongs to this content update.

- 5 November: Joseph authorized the daily frontend and approved the receive-waveform → ciphertext → puzzle-grid motion with guided deciphering. That integration is implemented and browser-checked; 384 secret-free tests pass. Kiro authored the initial daily client/tests before a 429; Integration Assistant reviewed and completed integration/motion/verification. This steering update is Integration Assistant coordination, not a new Kiro-generated artifact. See `docs/frontend-flow.md`, `design-qa.md` and the hosting release record. Earlier backend-only scope is historical and superseded.

- Latest: Joseph authorized personal Vercel hosting, Vercel-linked Neon and GoDaddy `ghostsignal.builtby2.co.uk`. The HTTPS backend is live there; UI remains unchanged and unconnected. See `docs/hosting-runbook.md`. All 314 secret-free tests and 14 opt-in development-Neon checks pass, plus 24 staged HTTP checks. Use explicit migrations and isolated databases; never ship a SQLite fallback, secrets or local `.vercel` state. Preserve the private repository.
- Fixtures now cover 3-13 November and remain unplaytested. Source/core Kiro evidence is preserved; hosting hardening, Postgres, four extra fixtures and release operations were Integration Assistant work. Full-database/PITR recovery and the integrated player experience are not claimed. Older checkpoints below are historical progress, not the latest totals.

- Chosen concept: **Ghost Signal**, a daily audio-delivered cryptogram. Intended category: Resurrection, subject to final submission review.
- Kiro CLI generated the audio-proof spec and initial codec/CLI/fixture generator/tests. Integration Assistant completed acceptance cleanup after Kiro throttling: 76 tests, independent CRC and deterministic source-fixture checks passed. The codec proof was accepted on 3 November and saved at private checkpoint `50abd85`.
- One local browser puzzle, **Practice Transmission 001**, is now implemented. Kiro CLI V2 generated the initial puzzle/controller/HTML/build/server/WAV-generator/test work before a 429 service limit; Integration Assistant completed integration, stable keyboard handling, shared-codec/build/server cleanup, hint-safe undo and verification. See `docs/kiro-dev-notes.md` for actual attribution; do not claim the interrupted Kiro session completed the whole milestone.
- The integrated checks passed: **112 tests in 24 suites**, `build:web`, and byte-exact fresh-process decoding of the practice WAV's ciphertext. Actual browser checks passed for silent receive, incomplete/wrong/correct checks, lowercase input, focus/Tab/Backspace, conflict feedback, hint plus undo preserving its lock, reset and playback/replay attempts without browser errors. At 390 x 844 there was no horizontal overflow and mapping inputs were 44 x 44 px. One authentic footer credit matched the approved dimensions.
- Load and integrity failures show retry controls; restoring the WAV permits recovery. An induced playback denial leaves silent solving usable, and successful Replay clears the audio error. Temporary test changes were removed. A clean staged-source export passed dependency installation, all tests, browser build, CLI decode and seven served-resource checks. Two-person playtesting and broader device/audio checks remain pending. Daily rotation, streaks, sharing, seven demo puzzles and deployment are unfinished. The local practice puzzle is not submission-ready.
- Joseph subsequently requested backend daily loading and saved progress, explicitly **no UI work**. The separate local API and SQLite store are now built under `src/backend/`; see `docs/backend-api.md`. UTC release/reset, real WAV delivery, anonymous saves, hint/check/reset and revision conflicts are tested. All 285 tests in 40 suites pass, including 112 original checks and separate-process persistence. The practice UI remains untouched and does not call the API yet.
- Kiro completed the initial backend domain, 133 tests and genuine `.kiro/specs/daily-backend/kiro-domain-note.md`; Integration Assistant reviewed it, added regressions and implemented the store/API/integration checks. This backend Kiro run succeeded without throttling. Data belongs in ignored `data/`, outside static assets. Seed days 3-9 November are demo fixtures; frontend integration, reviewed content, streaks, sharing and hosting remain future work.
- Read root `AGENTS.md`, `README.md`, `docs/ghost-signal-plan.md`, `docs/build-decision.md`, `docs/competition-brief.md` and `docs/submission-checklist.md`.
- The historical `docs/kiro-first-prompt.md` began the accepted codec proof. Its real reviewed spec and reconciled task state are under `.kiro/specs/audio-codec-proof/`; do not rerun it as if no implementation existed. Read `docs/practice-transmission-001-brief.md` for the local puzzle's bounded scope.
- Use Kiro IDE, CLI, Web and/or Crew meaningfully during the build; insufficient Kiro use risks disqualification. Preserve authentic useful artifacts from work actually performed. Integration Assistant coordination alone is insufficient.
- Keep root `.kiro/` and its subdirectories tracked. Do not fabricate or backfill evidence. No placeholder generated specs or hooks have been added.

## Product and proof boundaries

- The audio receiver recovers ciphertext automatically from real waveform samples. The player then solves a short substitution cipher. Keep signal recovery and puzzle solving separate.
- Never derive decoded content from filenames, metadata, hardcoded messages, retained encoder state or sidecar puzzle data. Demonstrate exact recovery from a WAV file in a fresh process.
- The accepted CLI proof performs printable ASCII -> one documented binary tone format -> PCM WAV -> independently recovered ASCII, with framing, checksum and bounded failure handling. Its format and limits are documented in `src/audio/FORMAT.md`.
- Keep the shared codec independent of Node-specific APIs; CLI and practice browser already reuse it. Node handles file I/O only.
- The current practice puzzle has locked starters, one hint, conflict feedback, hint-safe undo, incomplete/wrong/correct checks, reset, silent receive and playback/replay controls. Keep it labelled Practice Transmission 001; it is not daily rotation or a hosted service.
- Later integrated game MVP: one shared daily puzzle, seven curated demo puzzles, tutorial, replay, keyboard/visual access, hints, anonymous-session progress, streaks and spoiler-free sharing. Backend daily/progress routes exist; connect the future UI. Seven demo puzzles do not satisfy the long-term content schedule.
- Accounts, leaderboards, microphones, live transmission, arbitrary user audio, multiple modem formats and generated daily content are out of the initial scope.

## Constraints for subsequent work

- Only a new project built in the eligible submission period may be submitted. Disclose pre-existing resources and follow their licenses.
- Intended category is Resurrection; final submission must identify one category. If the project later changes to Skeleton Crew, its two-app requirement must be met.
- Rules checked 3 November do not state exclusive use of Kiro or a numeric usage threshold. Other tools may support planning/review under our interpretation; Kiro must still contribute meaningfully to the real build. Record actual contributions without invented percentages or eligibility guarantees.
- Keep credentials, tokens, Kiro/AWS or other service account IDs, credit codes, local authentication and session transcripts out of Git, including this directory. Use external secret storage and safe concise development notes.
- The repository is private during setup; before submission it needs a separate, explicitly instructed public-release step. MIT is included. Do not change visibility as part of setup.
- Working demo target: 13 November 2026. Joseph unavailable: 15-20 November. Internal submission target: 3 December. Official deadline: 4 December 2026, 22:00 Europe/London.
- Submission also needs a working app URL, public GitHub code with an open-source license, public YouTube demo under three minutes, description and truthful Kiro usage write-up. None exists merely because it is listed here.
- The website footer uses the authentic BuiltBy2 standard documented in root `AGENTS.md`. Its vendored source is `standards/builtby2-footer-v1/`; public copies are `web/public/assets/builtby2-credit.css` and `web/public/assets/branding/builtby2-monogram.webp`, with the approved fragment in `web/index.html`. Preserve one footer credit per page, authentic assets/styles, accessibility and the documented local paths.

## Recording actual progress

Update documentation only after decisions or work occur. Distinguish plans from outcomes and identify whether work was performed in Kiro or another tool. Preserve useful specs, steering and hooks only when they are genuinely created or used; no particular Kiro feature should be claimed without real use. Record checks with actual outcomes, never assumed success.
