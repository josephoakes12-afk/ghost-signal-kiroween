# Kiro CLI Review Note — Winter Puzzle Schedule (10–20 November)

**Reviewer:** Kiro CLI V2 — revised after Integration Assistant factual feedback  
**Date:** 9 November 2026  
**Scope:** Bounded engineering and content review for extending the Ghost Signal daily
puzzle schedule from 10 November through 20 November. Root/Integration Assistant selects and implements
the actual content. This note contains no production code changes, no executed tests, and
no deployment actions. All acceptance checks listed here are **unexecuted review
recommendations**.

**Integration Assistant editorial review:** the proposed phrases below remain suggestions, not checked
catalog entries. Integration Assistant removed Kiro's inaccurate approximate phrase character counts
after this review; use the actual authoring report/codec to measure selected content.

---

## 1. Schedule count and numbering

The full Ghost Signal run covers 3–20 November inclusive: **18 total dated puzzles,
numbers 1–18**.

- Puzzles 1–11 (3–13 November) exist in the catalog snapshot at the time of this review.
- Puzzles 12–18 (14–20 November) are the **seven new dates** to author and add.
- Puzzles 8–11 (10–13 November) are authored but unreleased as of 9 November; their
  content may also be revised as part of this extension.
- The final puzzle is `id: '2026-11-20'`, `number: 18`. It is not number 20.

Every count, test assertion and prose reference in this note uses the above figures.

---

## 2. Catalog authoring contract

`validateCatalog()` in `src/backend/catalog.ts` enforces these invariants for every
entry: a real `YYYY-MM-DD` id, strictly ascending dates and numbers, a solution of 1–256
uppercase A–Z characters plus spaces with at least one letter, a 26-letter permutation
alphabet, and starters that are correct cipher→plain pairs present in the ciphertext with
no duplicate cipher keys or plain values. New entries for 10–20 November must satisfy
all of these before being added to the `PUZZLES` constant.

---

## 3. Tests requiring updates

The following named tests in `test/backend-domain.test.ts` assert over the current
catalog snapshot and must be updated when the extension is added:

- **"all 11 puzzles have distinct alphabets"** — the count assertion changes from `11` to
  `18`; the set-size check remains correct logic, only the expected size changes.
- **"all puzzles have dates 2026-11-03 through the 2026-11-13 demo target"** — the
  `expected` array must be extended with `'2026-11-14'` through `'2026-11-20'`.
- **"all puzzle numbers are 1–11"** — the expected array must be extended to
  `[1, 2, ..., 18]`.
- **"releases the final demo fixture at midnight UTC on 13 November"** — the puzzle id
  and number assertions plus clock fixtures must move to `2026-11-20` / puzzle `18`.
- **"reports missing content on 14 November instead of reusing the last fixture"** — the
  test dates must move to `2026-11-21`; the archive check for `'2026-11-13'` becomes
  `'2026-11-20'`.

The test in `test/backend-api.test.ts` named **"missing schedule reports unavailable
instead of recycling another day"** asserts `body.latestPublishedId === '2026-11-13'`
at a clock of `2026-11-14T10:00:00.000Z`. Both the clock and the assertion must move to
`2026-11-21` / `'2026-11-20'` respectively.

The **"ciphertextFor – audio codec round-trip"** test suite iterates `PUZZLES` directly
and will auto-expand to cover new entries without a code change. No update is needed.

---

## 4. Published immutability and the fingerprint test

Puzzles 1–7 (3–9 November) are the published set as of 9 November. Their `id`, `number`,
`solution`, `alphabet`, and `starters` fields are frozen because players have received
dated WAVs whose ciphertext is derived deterministically from `solution` and `alphabet`.
Changing any of these fields would invalidate saved mapping progress and break audio
round-trips for already-distributed files.

The fingerprint test hashes a mechanics-only projection using
`SHA-256(JSON.stringify({ id, number, solution, alphabet, starters }))` for each of
`PUZZLES.slice(0, 7)`. Because `clue` is excluded from this projection, **clue wording
may be improved for any published puzzle** without disturbing the fingerprints or
breaking player progress or audio.

Puzzles 8–11 (10–13 November) are unreleased as of 9 November. Their solutions,
alphabets, starters and clues may all be replaced as part of this extension.

**Unexecuted recommendation:** after adding the new entries, recompute the mechanics
projection SHA-256 hashes for `PUZZLES.slice(0, 7)` and confirm they match the seven
existing frozen fingerprints in the domain test before committing. Never recompute
baselines from edited published content.

---

## 5. Mechanical correctness checks

These are authoring requirements, not editorial preferences.

- **Alphabet:** each new puzzle needs a 26-letter permutation of A–Z not already used by
  any existing puzzle. Check the chosen permutation against the actual catalog to confirm
  distinctness — the catalog test enforces this, and `isAlphabetPermutation` validates the
  format. Simple rotations and keyword/interleaved permutations are both acceptable if
  they pass validation. Do not assume a particular set of rotations is taken; check the
  actual catalog entries.
- **Starters:** the `deriveStarters(cipher, plain, n)` helper in `src/backend/catalog.ts`
  selects the first `n` distinct plaintext-occurrence mappings. Using it is a convenience,
  not a requirement. For future content, deliberately choose useful plaintext starter
  letters and project them through the chosen alphabet to find the correct cipher
  equivalents; then confirm each cipher letter is present in the ciphertext, maps to the
  correct plaintext, and does not duplicate another starter. A project test (`"all puzzles
  have at least 3 starters"`) separately enforces `n ≥ 3`; `validateCatalog` itself checks
  correctness and non-duplication but does not impose a minimum count.
- **Solution format:** uppercase A–Z and spaces only, 1–256 characters, at least one
  letter. Spaces are valid anywhere in the payload, including adjacent or at
  word boundaries. Canonical single-space word separation is an editorial authoring rule,
  not a validator rejection — leading, trailing or repeated spaces pass the validator.
  Stick to single spaces between words for player clarity.
- **WAV round-trip and duration:** ciphertext is `encipher(solution, alphabet)`. The
  payload byte count N **includes spaces**. Using the frame formula from
  `src/audio/FORMAT.md`:

  > Total symbols = 20 + 16 + (5 + N) × 8

  At 100 baud: duration = (20 + 16 + (5 + N) × 8) / 100 = **0.76 + 0.08 × N seconds**.

  A 40-byte ciphertext (including spaces) therefore produces **(0.76 + 0.08 × 40) =
  3.96 seconds**, not 10–12 seconds. A 30-byte ciphertext gives 3.16 s; a 50-byte
  ciphertext gives 4.76 s. Staying in the range of roughly 20–60 ciphertext bytes
  (including spaces) keeps reception comfortably under 6 seconds, well within the 21.24 s
  maximum. **Unexecuted recommendation:** encode each new puzzle's ciphertext, decode
  the actual WAV samples and confirm ciphertext equality, duration and byte count before
  committing. (Integration Assistant clarified this wording: audio recovery produces ciphertext.)

---

## 6. Fairness heuristics (editorial, not mechanical)

These are heuristics to guide content selection. They are not formally verified by any
existing test, are not guaranteed by `validateCatalog`, and do not guarantee a unique
solution or a particular solve time. Human playtesting of at least two unfamiliar solvers
per puzzle remains required before any fairness claim can be made.

- **Letter variety:** solutions dominated by a handful of repeated letters give fewer
  distinct cipher letters and reduce the number of independent deductions. Aim for at
  least 8–10 distinct letters in the ciphertext as a rough guide.
- **Starter utility:** given starters are most useful when spread across different words
  and covering at least one high-frequency letter (E, T, A, O, N, S or R). Starters that
  all cluster in one word or reveal only rare letters slow solvers without adding
  fairness.
- **Unresolved choices:** after applying all starters, a fair puzzle leaves several
  independent cipher letters unresolved so the player has meaningful deduction work.
- **Sentence naturalness:** the plaintext should read as a complete, natural English
  phrase rather than a telegraphic fragment.
- **Clue specificity:** clues should narrow thematic territory and support contextual
  deduction without echoing individual words in the solution or turning the puzzle into
  trivia, dictation or a general-knowledge question.

---

## 7. Release boundary and unavailable state

`getPublishedPuzzle(id, now)` returns any puzzle whose `id ≤ utcDate(now)`. The final
puzzle (`'2026-11-20'`) must be accessible from `2026-11-20T00:00:00.000Z` and return
404 `PUZZLE_NOT_FOUND` one millisecond before that instant. The day after the schedule
(`2026-11-21`) must produce 404 `PUZZLE_UNAVAILABLE` from `/api/puzzles/today` with
`latestPublishedId: '2026-11-20'`. The UTC boundary logic is already correct in the
catalog. No runtime date override is needed or permitted.

**Unexecuted recommendations:**

- Confirm `getPublishedPuzzle('2026-11-20', new Date('2026-11-19T23:59:59.999Z'))` throws
  404 `PUZZLE_NOT_FOUND`.
- Confirm `getPublishedPuzzle('2026-11-20', new Date('2026-11-20T00:00:00.000Z'))` returns
  puzzle `number: 18`.
- Confirm exact midnight UTC boundary on 10 November for the first unreleased-then-
  released transition.
- Confirm `/api/puzzles/today` at clock `2026-11-21T00:00:00.000Z` returns 404
  `PUZZLE_UNAVAILABLE` with `latestPublishedId: '2026-11-20'`.
- Confirm `2026-11-19` remains accessible in archive after `2026-11-20` is released.
- Confirm future metadata and audio return 404 until their release date.
- Confirm archive membership covers all released dates after 20 November schedule ends.
- Confirm existing saves and WAVs from puzzles 1–7 remain compatible after the catalog
  extension.

---

## 8. Theme continuity

The Ghost Signal format is a monoalphabetic substitution cryptogram delivered through
audio. The player receives a WAV, the codec recovers the ciphertext, and the player
assigns plaintext letters to cipher letters to uncover the message. This format must be
preserved unchanged for the winter extension.

The recovered message and its clue should remain atmospheric transmissions from a
haunted-station setting. The extension must not convert any puzzle into trivia questions,
spoken-word dictation, Morse code exercises, or question-and-answer formats. The clue
should describe context and support deduction, not ask a question with a factual answer.

---

## 9. Proposed winter/haunted-station phrases

The following are original suggestions for Root/Integration Assistant to consider. Root selects final
content, chooses the alphabet, maps starter letters through the chosen alphabet to get
the correct cipher keys, and implements finished entries. None of these phrases is
currently in the catalog. None has been playtested. Starter suggestions name plaintext
letters only; their cipher equivalents depend on the alphabet actually chosen. Measure
the actual payload byte count, including spaces, when encoding selected content.

**A.** Phrase: `THE FROST HAS REACHED THE SIGNAL BOX`  
Clue: *The instruments stopped working before the last engineer
left.* Suggested starter plaintext letters: T, S, H (high-frequency, spread across
opening word and later words).

**B.** Phrase: `SNOW HAS COVERED THE DEPARTURE BOARDS`  
Clue: *No trains
are shown. No trains are coming.* Suggested starter plaintext letters: S, D, E.

**C.** Phrase: `COLD PLATFORMS WAIT FOR NO ONE`  
Clue: *The
timetable was never updated after November.* Suggested starter plaintext letters: C, W, P.

**D.** Phrase: `DARK WINDOWS REFLECT AN EMPTY CARRIAGE`  
Clue: *The
lights in the last car never came on.* Suggested starter plaintext letters: D, R, W.

**E.** Phrase: `THE STATION CLOCK STOPPED AT MIDNIGHT`  
Clue:
*Maintenance logged no fault. The hands simply did not move.* Suggested starter plaintext
letters: T, C, M.

All five phrases are proposals only. Root selects, revises or replaces them. Verify
exact character counts by running `node -e "console.log('PHRASE'.length)"` or equivalent
before encoding — do not rely on approximations.

---

*This review note was written by Kiro CLI V2 on 9 November 2026 as a bounded review
contribution, and revised after Integration Assistant factual feedback on the same date. No production
code, test files, configuration or Git state were modified. No tests were executed. No
deployment was performed. Content selection and implementation remain with Root/Integration Assistant.*
