# Daily backend – domain layer development note

**Attribution: Kiro CLI V2 initial implementation; Integration Assistant review corrections recorded below**
**Session date: 3 November 2026**
**Status: initial Kiro implementation passed 133 tests; reviewed domain now passes 145 tests.**

---

## Scope

This session implemented the pure domain layer for the Ghost Signal daily backend.  No HTTP
handlers, database, authentication, or UI were touched.  The files written are:

- `src/backend/catalog.ts`
- `src/backend/progress.ts`
- `test/backend-domain.test.ts`

`src/backend/types.ts` was read-only; it was prepared by Integration Assistant prior to this session and not
modified here.

---

## What was implemented

### `src/backend/catalog.ts`

Exports:

- **`PUZZLES`** – a frozen `readonly PuzzleDefinition[]` of 7 seed puzzles covering
  2026-11-03 through 2026-11-09.  Each has a distinct server-side permutation alphabet
  (rot-16, reverse, rot-7, swapped-pairs, rot-13, keyword-style, rot-3), a short
  atmospheric uppercase solution, a sensible clue, and 3 correct starter cipher→plain
  mappings derived programmatically by `encipher()` so they are always consistent with
  the alphabet.  Puzzle 1 solution is `THE SIGNAL IS COMING FROM INSIDE`.  This content
  is test/demo fixture data; it has not been human-playtested or editorially reviewed.

- **`validateCatalog(puzzles?)`** – checks all authoring invariants: real YYYY-MM-DD UTC
  dates (round-trip verified), unique dates, strictly ascending positive safe-integer
  numbers, solutions 1–256 uppercase A-Z/space with at least one letter, alphabets as
  26-letter permutations, and starters that are correct, present in the ciphertext, and
  non-duplicate.  Throws `Error` (authoring failures) deterministically.

- **`utcDate(now)`** – returns the UTC date as `YYYY-MM-DD`.

- **`nextResetAt(now)`** – returns the next UTC midnight as a full ISO 8601 string
  including milliseconds (always `.000Z`).

- **`getPublishedPuzzle(id, now, puzzles?)`** – validates `id` as a real date first
  (400 `INVALID_DATE`); rejects future dates and catalog misses (404 `PUZZLE_NOT_FOUND`).

- **`publicPuzzle(puzzle)`** – explicit whitelist projection: `id`, `number`, `date`
  (= `id`), `clue`, `starters` (copy), `audioUrl` (`/api/puzzles/<id>/audio`),
  `publishedAt` (`<id>T00:00:00.000Z`).  `solution`, `alphabet`, and all other fields
  are excluded.

- **`ciphertextFor(puzzle)`** – enciphers `puzzle.solution` using `puzzle.alphabet`; no
  hardcoded ciphertext stored.

- **`solutionMappings(puzzle)`** – returns only the cipher→plain pairs for letters
  present in the ciphertext.

### `src/backend/progress.ts`

Exports:

- **`initialProgress(puzzle)`** – returns a fresh `Progress` with revision 0, mappings
  and lockedMappings seeded from starters, `hintUsed: false`, `status: 'in_progress'`,
  `elapsedSeconds: 0`, timestamps `null`.

- **`validateRevision(value)`** – requires a non-negative safe integer; throws 400
  `INVALID_PROGRESS` otherwise.

- **`saveProgress(puzzle, current, rawInput)`** – validates the raw body: exact keys
  `{revision, mappings, elapsedSeconds}` and no others; all lock constraints; no
  duplicate non-empty plain values; elapsed cannot decrease and must be 0–604800;
  lowercase plain values normalised to uppercase; locked starter mappings enforced
  server-side regardless of client submission.  Throws 409 `PUZZLE_SOLVED` if already
  solved.  Does not mutate `current` or `rawInput`.

- **`hintProgress(puzzle, current)`** – one optional hint per puzzle.  Finds the first
  unresolved present cipher letter by solution-occurrence order, clears conflicting
  guesses elsewhere, locks the target, sets `hintUsed: true`.  Throws 409 `HINT_USED`
  or `NO_HINT_AVAILABLE` as appropriate.  Does not mutate `current`.

- **`checkProgress(puzzle, current)`** – compares present letters only; never trusts
  `current.status`; sets `status: 'solved'` on correct; leaves `solvedAt: null` (API
  layer stamps).  Does not mutate `current`.

- **`resetProgress(puzzle, current)`** – clears mappings/locks/elapsed/hint/status/
  timestamps to initial state; preserves `revision` for the store to increment.  Does
  not mutate `current`.

### `test/backend-domain.test.ts`

1,040-line Node built-in test suite using `node:test` and `node:assert/strict`.  Covers:

- `utcDate`: UTC midnight, leap day, year boundary, DST-adjacent.
- `nextResetAt`: month/year rollover, leap year, `.000Z` suffix.
- `validateCatalog`: empty array, malformed date, impossible date (Feb 30), non-leap
  Feb 29, real leap day, duplicate dates, duplicate/non-ascending numbers, bad solution,
  bad alphabet, wrong starter mapping, absent starter key, duplicate plain values.
- `getPublishedPuzzle`: today, archive, future 404, missing 404, invalid-date formats
  (bad format, slash notation, empty, month 13, Feb 30, non-leap Feb 29).
- `publicPuzzle`: each whitelisted field present and correct; no `solution`/`alphabet`;
  no extra keys.
- `ciphertextFor` / `solutionMappings`: correctness against known rot-1 test puzzle,
  spaces preserved, uppercase output, all present letters covered.
- Audio codec round-trip: all 7 seed puzzle ciphertexts survive `encode` → `decode`
  through the shared Ghost Signal FSK audio codec.
- `initialProgress`: every field.
- `validateRevision`: 0, positive, `MAX_SAFE_INTEGER`; rejects negative, float, string,
  null, object, unsafe integer, NaN, Infinity.
- `saveProgress`: valid save, lowercase normalisation, extra key, missing key, unknown
  cipher key, multi-char value, duplicate plain, changed lock, omitted lock, elapsed
  decrease, elapsed overflow, non-integer elapsed, solved 409, current/input non-mutation,
  server fields preserved, empty-string clearing, array body, non-string mapping value.
- `hintProgress`: first unresolved cipher letter, conflict clearing, HINT\_USED, NO\_HINT\_AVAILABLE (all correct), NO\_HINT\_AVAILABLE (solved), non-mutation, revision/elapsed/timestamp preservation, one-hint limit.
- `checkProgress`: incomplete, incorrect, correct → solved, client status not trusted,
  solvedAt not stamped, non-mutation.
- `resetProgress`: all fields reset, revision preserved, fresh copies (no shared
  references), non-mutation.
- Seed puzzle integration: distinct alphabets, puzzle 1 solution, correct date/number
  sequences, starters count, solutionMappings decode round-trip for all 7.

---

## Compilation and test outcome

`tsc --noEmit` ran with exit code 0 and no output (zero type errors across the full
project including the three new files).  `tsc` with emit also exited 0.

`node --test dist/test/backend-domain.test.js` ran with exit code 0.

```
ℹ tests 133
ℹ suites 15
ℹ pass  133
ℹ fail  0
ℹ cancelled 0
ℹ skipped   0
ℹ todo      0
ℹ duration_ms 607.428
```

All 133 tests in 15 suites passed.  The existing 112-test baseline was not re-run in
this session; it was preserved and not modified.

---

## Integration Assistant review and verification, 3 November 2026

This addendum and the following corrections were made by **Integration Assistant**, after the Kiro
CLI V2 run finished successfully. They are not attributed to Kiro.

- Added full-snapshot enforcement: saves require every present cipher letter,
  including unchanged locks; unknown guesses use `''`. Initial progress remains
  starter-only. Clients derive the complete symbol set from decoded ciphertext.
- Preserved the current server revision on saves; the API/store compares the
  submitted revision and increments it separately.
- Required plain request/mapping objects with own fields and kept invalid unknown
  revision/timer values on the typed `ApiError` path.
- Corrected canonical UTC date handling for years below 100, and required catalog
  dates to ascend chronologically as well as puzzle numbers.
- Unified missing/future lookup errors as 404 `PUZZLE_NOT_FOUND`, `Puzzle not found.`
- Added 12 contract regressions. Eight of the first ten failed against the initial
  implementation, then passed after the review fixes. The final two protect catalog
  chronology and identical not-found errors.

Actual final commands: `npm.cmd run build` exited 0; then
`node --test --test-reporter=tap dist/test/backend-domain.test.js` exited 0 with
**145 tests in 16 suites passed**, 0 failures, 0 skipped. All seven seed ciphertexts
round-trip through the real shared WAV codec in that suite. These are demo fixtures;
human fairness/playtesting remains unvalidated. No Git, HTTP/store/UI changes or
publication were performed by this domain task.
