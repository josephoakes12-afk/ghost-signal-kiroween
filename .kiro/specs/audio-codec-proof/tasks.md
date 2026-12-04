# Tasks: audio-codec-proof

**Spec phase: ACCEPTED — reviewed by Integration Assistant, 3 November 2026.**

Corrections applied before implementation:
1. Tone confidence formula corrected: `dominance = 2*max(binPower0,binPower1)/(N*sumSq)`;
   do NOT divide by `(norm0+norm1)`.
2. Fixture CRC corrected: `[0x01,0x00,0x02,0x48,0x69]` → `0xACD7`; placeholder
   `0x4906` removed.
3. Task 3.9: encode CLI invoked in its own process from a text file; rename output WAV;
   decode CLI in another process with only that WAV; capture/assert exit code and stdout.
4. Task 3.10 (subarray-offset): decode a VALID signal from a `Uint8Array` with non-zero
   `byteOffset`; assert exact payload — silence does not prove correct sample access.
5. No automatic Git commit instructions anywhere; source will be reviewed before any
   checkpoint. No `.gitkeep` placeholders. Build only after actual source exists.
   Status checkboxes added; tick only genuinely completed work.

---

## Phase 0 — Project scaffold

### Task 0.1 — Initialise Node/TypeScript project

- [x] Create `package.json` at workspace root (see content below)
- [x] Create `tsconfig.json` (see content below)
- [x] Run `npm.cmd install` to generate `package-lock.json`
- [x] Run `npm.cmd run build` after source files exist (not before)

`package.json` content:
```json
{
  "name": "ghost-signal",
  "version": "0.1.0",
  "description": "Ghost Signal audio codec proof",
  "type": "module",
  "license": "MIT",
  "scripts": {
    "build": "tsc",
    "test": "tsc && node --test dist/test/crc-vector.test.js dist/test/round-trip.test.js dist/test/fixture.test.js dist/test/reject-wav.test.js dist/test/reject-silence.test.js dist/test/reject-corrupt.test.js dist/test/reject-bounds.test.js dist/test/odd-chunk.test.js dist/test/fresh-process.test.js dist/test/subarray-offset.test.js dist/test/noise-payload.test.js",
    "encode": "node dist/scripts/codec-cli.js encode",
    "decode": "node dist/scripts/codec-cli.js decode"
  },
  "devDependencies": {
    "@types/node": "22.15.21",
    "typescript": "5.8.3"
  }
}
```

`tsconfig.json` content:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "dist",
    "rootDir": ".",
    "strict": true,
    "declaration": true,
    "esModuleInterop": false
  },
  "include": ["src/**/*", "scripts/**/*", "test/**/*"]
}
```

**Acceptance:** `npm.cmd run build` exits 0 after source files are written.

---

### Task 0.2 — Create directory structure

- [x] Directories `src/audio/fixtures/`, `scripts/`, `test/` created
- [x] `.gitignore` verified to exclude `work/` and `dist/`

---

## Phase 1 — Core codec modules

### Task 1.1 — `src/audio/error.ts`

- [x] `CodecError extends Error` with `code: CodecErrorCode` and `name = 'CodecError'`
- [x] Nine error codes: `INVALID_INPUT`, `WAV_FORMAT`, `SIGNAL_NOT_FOUND`,
  `SIGNAL_REJECTED`, `UNSUPPORTED_VERSION`, `INVALID_LENGTH`, `TRUNCATED`,
  `CHECKSUM_MISMATCH`, `INVALID_PAYLOAD`

---

### Task 1.2 — `src/audio/crc.ts`

- [x] CRC-16/CCITT-FALSE lookup-table; no `node:crypto`
- [x] Export `crc16(data: Uint8Array): number`
- [x] Known vector: `crc16(Uint8Array.of(49…57))` === `0x29B1`

---

### Task 1.3 — `src/audio/constants.ts`

- [x] All primitive constants and derived limits as named arithmetic expressions
- [x] Verified: `MAX_TOTAL_SYMBOLS` = 2124; `MAX_AUDIO_SECONDS` = 21.24;
  `MAX_SAMPLES` = 1 019 520; `MAX_ENCODER_WAV_BYTES` = 2 039 084;
  `MAX_ACCEPTED_WAV_BYTES` = 2 043 180; `MIN_FRAME_SYMBOLS` = 84
- [x] `MIN_SYMBOL_ENERGY`: value chosen to exceed silence floor; documented
- [x] `MIN_TONE_DOMINANCE`: value chosen well above broadband-noise ratio (~0.002)
  and well below clean-tone ratio (~1.0); e.g., 0.5; documented
- [x] `CODEC_PROFILE` export

---

### Task 1.4 — `src/audio/wav.ts`

- [x] `buildWavHeader(numSamples)` — 44-byte header via `DataView`, all
  little-endian; byteRate = 96 000, blockAlign = 2
- [x] `parseWav(buf)` — full algorithm per design §5.3; strict RIFF declared-size
  match; even data byte count; byteRate/blockAlign validated; duplicate chunks
  rejected; `dataSamples ≤ MAX_SAMPLES` enforced

---

### Task 1.5 — `src/audio/encoder.ts`

- [x] `encode(text)` — validate, frame bytes, bit array, sample generation
  via `DataView.setInt16(…, true)`, return concatenated WAV Uint8Array

---

### Task 1.6 — `src/audio/decoder.ts`

- [x] `decode(wavBytes)` — size guard, parseWav, DataView sample region,
  preamble scan at 480-sample stride, sync lock, frame read, validations, return
- [x] `detectSymbol` — Step 1: `sumSq = Σ(x²)`, `meanSquare = sumSq/N`,
  reject if `meanSquare < MIN_SYMBOL_ENERGY`;
  Step 2: Goertzel for `binPower0`, `binPower1`;
  Step 3: `dominance = 2*max(binPower0,binPower1) / (N * sumSq)`,
  guard `N*sumSq` finite/nonzero, reject if `dominance < MIN_TONE_DOMINANCE`;
  Step 4: `bit = binPower1 > binPower0 ? 1 : 0`

---

### Task 1.7 — `src/audio/index.ts`

- [x] Re-export `encode`, `decode`, `CODEC_PROFILE`, `CodecError`, `CodecErrorCode`

---

## Phase 2 — Format document, fixture and CLI

### Task 2.1 — `src/audio/FORMAT.md`

- [x] All 13 items from design §9 including corrected arithmetic, loudness
  caveat, decoder tolerance note and `INVALID_PAYLOAD` error code

---

### Task 2.2 — Verify fixture CRC independently

- [x] CRC for `[0x01,0x00,0x02,0x48,0x69]` verified by reference method = `0xACD7`
- [x] Reference calculation recorded in `scripts/make-fixture.ts` comment
- [x] Value confirmed by coordinator before implementation: `0xACD7`

---

### Task 2.3 — `scripts/make-fixture.ts` + `src/audio/fixtures/hello-world.wav`

- [x] `FRAME_BYTES` is a fixed literal `Uint8Array.of(0x01,0x00,0x02,0x48,0x69,0xAC,0xD7)`
- [x] No import from `src/audio/` — completely independent
- [x] Determinism: two runs produce identical bytes
- [x] WAV file generated and tracked

---

### Task 2.4 — `scripts/codec-cli.ts`

- [x] `encode` sub-command: stat (≤ `MAX_PAYLOAD_BYTES`), read, call `encode()`,
  write, stderr confirmation, exit 0
- [x] `decode` sub-command: stat (≤ `MAX_ACCEPTED_WAV_BYTES`), read, call
  `decode()`, `process.stdout.write(text)` (no newline added), exit 0
- [x] All errors: stderr + exit 1; no stdout on failure
- [x] Only `node:fs`, `node:path`, `node:process` imports

---

## Phase 3 — Tests

Status checkboxes are ticked only after the test has been compiled and run with
a recorded actual result.

### Task 3.1 — `test/crc-vector.test.ts` (REQ-CHECK-04)

- [x] `crc16(ASCII_123456789)` === `0x29B1`
- [x] Mutation of one byte produces a different value
- [x] Result recorded

---

### Task 3.2 — `test/round-trip.test.ts` (REQ-CHECK-01)

- [x] Five payloads: `'THE STATION IS EMPTY'`, `'Hello, World!'`, `' ~'`,
  `'A'`, 256-byte printable ASCII string
- [x] `decode(encode(p)) === p` for each
- [x] Results recorded

---

### Task 3.3 — `test/fixture.test.ts` (REQ-CHECK-03)

- [x] Read `src/audio/fixtures/hello-world.wav` as `Uint8Array`
- [x] `decode(fixtureBytes) === 'Hi'`
- [x] Result recorded

---

### Task 3.4 — `test/reject-wav.test.ts` (REQ-CHECK-05)

- [x] Four hand-constructed invalid WAV buffers; each throws `CodecError`
  with `code === 'WAV_FORMAT'`
- [x] Results recorded

---

### Task 3.5 — `test/reject-silence.test.ts` (REQ-CHECK-06)

- [x] Silence WAV (all-zero samples): throws `SIGNAL_NOT_FOUND` or `SIGNAL_REJECTED`
- [x] Seeded-noise WAV: throws `SIGNAL_NOT_FOUND` or `SIGNAL_REJECTED`
- [x] Results recorded

---

### Task 3.6 — `test/reject-corrupt.test.ts` (REQ-CHECK-07)

- [x] Encode a phrase; identify a payload-region symbol; replace all 480 samples
  with the opposite valid tone; leave CRC unchanged
- [x] Decoder throws `CHECKSUM_MISMATCH` or `SIGNAL_REJECTED`; no payload returned
- [x] Result recorded

---

### Task 3.7 — `test/reject-bounds.test.ts` (REQ-CHECK-08 + 09)

- [x] `encode('')` → `INVALID_INPUT`
- [x] `encode(257-char string)` → `INVALID_INPUT`
- [x] `encode('\x01...')` → `INVALID_INPUT`
- [x] `encode('é...')` → `INVALID_INPUT`
- [x] Results recorded

---

### Task 3.8 — `test/odd-chunk.test.ts` (REQ-CHECK-10)

- [x] Encode short phrase; insert odd-length unknown chunk before `data`;
  update RIFF size; `decode(modified) === originalPhrase`
- [x] Result recorded

---

### Task 3.9 — `test/fresh-process.test.ts` (REQ-CHECK-02)

- [x] Write `THE STATION IS EMPTY` to a temp text file in `work/`
- [x] Invoke encode CLI: `spawnSync('node', ['dist/scripts/codec-cli.js',
  'encode', textPath, wavPath])` in a child process; assert exit code 0
- [x] Rename WAV to a name with no hint of the phrase (e.g., `work/signal-001.wav`)
- [x] Invoke decode CLI: `spawnSync('node', ['dist/scripts/codec-cli.js',
  'decode', renamedPath])` in a second child process; assert exit code 0
- [x] Assert stdout (trimmed of any process-level line endings, but NOT of
  payload content — the CLI adds none) equals `'THE STATION IS EMPTY'`
- [x] Clean up temp files; record result

---

### Task 3.10 — `test/subarray-offset.test.ts` (DataView alignment)

- [x] Allocate `ArrayBuffer` with 1 padding byte prepended to valid WAV bytes
  produced by `encode('Hi')`
- [x] Pass `new Uint8Array(buffer, 1)` (byteOffset = 1) to `decode()`
- [x] Assert result === `'Hi'` (valid signal at non-zero byteOffset)
- [x] Result recorded

---

### Task 3.11 — `test/noise-payload.test.ts` (dominant-tone fraction gate)

- [x] Encode a known phrase to get valid WAV bytes
- [x] Identify a payload symbol; replace all 480 samples with seeded broadband
  noise (LCG, same seed as Task 3.5) — broadband noise has low dominant-bin
  fraction (~1/N), well below `MIN_TONE_DOMINANCE`
- [x] Decoder must throw `SIGNAL_REJECTED` or `CHECKSUM_MISMATCH`; no payload
- [x] This test exercises the `dominance` gate directly (not just preamble
  rejection)
- [x] Result recorded

---

## Phase 4 — Documentation

### Task 4.1 — README.md development section

- [x] Prerequisites, install, build, test, encode, decode commands
- [x] Fixture regeneration note
- [x] Browser-reuse paragraph
- [x] No claimed test results until tests actually pass

---

### Task 4.2 — `docs/kiro-dev-notes.md`

- [x] Files created, commands run (with actual outputs or "not run yet")
- [x] Actual pass/fail for each test
- [x] Kiro vs Integration Assistant attribution
- [x] No session transcripts, account IDs or machine paths

---

## Review gate

All tests must be compiled and run; actual output recorded in `docs/kiro-dev-notes.md`.
No acceptance check may be ticked without a corresponding run result. Fix any failing
test before marking the proof complete.

---

*Acceptance closed by Integration Assistant after Kiro implementation and Integration Assistant test/fixture cleanup: 76 tests passed; independent CRC and source-fixture determinism verified. See docs/kiro-dev-notes.md for actual attribution. No deployment or game completion is claimed.*
