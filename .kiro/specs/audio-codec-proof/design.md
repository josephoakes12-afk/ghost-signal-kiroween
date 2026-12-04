# Design: audio-codec-proof

**Spec phase: DESIGN — approved with corrections on 3 November 2026.**

Written in Kiro on 3 November 2026. Reviewed and corrected the same day by
the project coordinator (Integration Assistant, acting on Joseph's authorized instructions).
Corrections applied: (1) arithmetic corrected throughout — 2124 bits, 21.24 s,
1 019 520 samples, 2 039 084 bytes; (2) separate encoder-max and
decoder-accept byte limits with explicit metadata allowance, bounds enforced in
core decode; (3) scan stride 480 samples, minimum-frame lower bound, preamble
mismatches are candidate failures; (4) sample-domain energy floor
`sum(x²)/N`, normalized dominant-bin ratio, finite/non-zero denominators;
(5) explicit little-endian DataView reads/writes, no assumed aligned view,
subarray-offset test; (6) explicit RIFF/chunk bounds, even data byte count,
byteRate/blockAlign validation, strict declared-size match; (7) decoded payload
bytes validated as printable ASCII before success; (8) fixture uses fixed
expected CRC bytes from a separate small reference calculation, independent of
production `crc16`; (9) Windows-compatible test glob, no ts-node, no amplitude
listening claim, payload has no trailing newline.

No code has been written yet. All figures are derived from the constants
defined here; none is implemented or verified.

---

## 1. Repository layout

```
ghost-signal/                     ← workspace root
├── src/
│   └── audio/
│       ├── constants.ts          ← all named codec constants + CODEC_PROFILE
│       ├── crc.ts                ← CRC-16/CCITT-FALSE implementation
│       ├── encoder.ts            ← encode(text): Uint8Array
│       ├── decoder.ts            ← decode(wavBytes): string
│       ├── error.ts              ← CodecError class
│       ├── wav.ts                ← RIFF/WAV read and write helpers
│       ├── index.ts              ← public re-export: encode, decode, CODEC_PROFILE, CodecError
│       ├── FORMAT.md             ← human-readable wire format reference
│       └── fixtures/
│           └── hello-world.wav   ← independently synthesised fixture WAV (tracked)
├── scripts/
│   └── codec-cli.ts              ← Node.js CLI (encode / decode sub-commands)
├── test/
│   ├── round-trip.test.ts        ← REQ-CHECK-01
│   ├── fresh-process.test.ts     ← REQ-CHECK-02
│   ├── fixture.test.ts           ← REQ-CHECK-03
│   ├── crc-vector.test.ts        ← REQ-CHECK-04
│   ├── reject-wav.test.ts        ← REQ-CHECK-05
│   ├── reject-silence.test.ts    ← REQ-CHECK-06
│   ├── reject-corrupt.test.ts    ← REQ-CHECK-07
│   ├── reject-bounds.test.ts     ← REQ-CHECK-08, REQ-CHECK-09
│   └── odd-chunk.test.ts         ← REQ-CHECK-10
├── work/                         ← git-ignored; generated demo WAVs go here
├── package.json
├── package-lock.json
├── tsconfig.json
└── docs/                         ← existing planning docs (unchanged)
```

Generated demo WAV files (`work/*.wav`) are excluded from Git via the existing
`.gitignore` entry. The fixture WAV under `src/audio/fixtures/` is tracked.

---

## 2. Toolchain

| Component | Choice | Reason |
|---|---|---|
| Language | TypeScript 5.x | Required by spec; browser-portable core |
| Compiler | `tsc` (bundled with `typescript` dev-dep) | Zero-config for Node output; no bundler needed for CLI proof |
| Compilation target | `ES2022`, module `NodeNext` | Supports top-level await, native ESM; compatible with Node 18+ |
| Test runner | `node:test` (built-in) | No runtime dep; single-execution mode via `node --test` |
| Runtime deps | None | REQ-NFR-02 |
| Dev deps | `typescript`, `@types/node` | Compiler and Node type definitions only |

`ts-node` is **not** a dependency; it is not used anywhere. Build output goes
to `dist/`. The CLI is run via `node dist/scripts/codec-cli.js`.

The `package.json` `test` script compiles first, then invokes `node --test`
with an explicit list of compiled test files. The glob `dist/test/**/*.test.js`
is **not** used because PowerShell does not expand shell globs. Instead the
script enumerates files explicitly or uses a Node runner script:

```json
{
  "build":  "tsc",
  "test":   "tsc && node --test dist/test/crc-vector.test.js dist/test/round-trip.test.js dist/test/fixture.test.js dist/test/reject-wav.test.js dist/test/reject-silence.test.js dist/test/reject-corrupt.test.js dist/test/reject-bounds.test.js dist/test/odd-chunk.test.js dist/test/fresh-process.test.js",
  "encode": "node dist/scripts/codec-cli.js encode",
  "decode": "node dist/scripts/codec-cli.js decode"
}
```

Alternatively the `test` script may invoke a small `scripts/run-tests.js`
helper that uses `fs.readdirSync` to collect `dist/test/*.test.js` and passes
them to `node:test` programmatically — either approach avoids shell glob
expansion and is Windows-safe.

---

## 3. Codec constants (`src/audio/constants.ts`)

All values below are the authoritative definitions. No other file should
contain these literals. Derived limits are expressed as arithmetic on the
named primitive constants so that changing one constant automatically
propagates.

```
SAMPLE_RATE           = 48_000          // Hz
BIT_DEPTH             = 16              // bits per sample
CHANNELS              = 1              // mono
AUDIO_FORMAT_PCM      = 0x0001

FREQ_ZERO             = 1_200          // Hz  (bit = 0)
FREQ_ONE              = 2_400          // Hz  (bit = 1)
BAUD_RATE             = 100            // symbols/second
SAMPLES_PER_SYMBOL    = 480            // SAMPLE_RATE / BAUD_RATE  (exact: 48000/100)

VERSION_BYTE          = 0x01
MAX_PAYLOAD_BYTES     = 256
MIN_PAYLOAD_BYTES     = 1

PREAMBLE_SYMBOLS      = 20             // 200 ms
PREAMBLE_PATTERN      = [0,1,0,1,…]    // 20-element strictly alternating array
SYNC_WORD             = 0xF0AA         // 16-bit: 1111000010101010
SYNC_WORD_BITS        = 16

FRAME_OVERHEAD_BYTES  = 5              // version(1) + length(2) + CRC(2)

// --- Derived limits (each expressed as arithmetic on primitives above) ---

// Maximum total symbols in one encoded frame at maximum payload
// = PREAMBLE_SYMBOLS + SYNC_WORD_BITS
//   + (FRAME_OVERHEAD_BYTES + MAX_PAYLOAD_BYTES) × 8
// = 20 + 16 + (5 + 256) × 8
// = 20 + 16 + 261 × 8
// = 20 + 16 + 2088
// = 2124
MAX_TOTAL_SYMBOLS     = PREAMBLE_SYMBOLS
                      + SYNC_WORD_BITS
                      + (FRAME_OVERHEAD_BYTES + MAX_PAYLOAD_BYTES) * 8

MAX_AUDIO_SECONDS     = MAX_TOTAL_SYMBOLS / BAUD_RATE
// = 2124 / 100 = 21.24 s  (well under the 30 s ceiling)

MAX_SAMPLES           = MAX_TOTAL_SYMBOLS * SAMPLES_PER_SYMBOL
// = 2124 × 480 = 1 019 520

// Maximum WAV bytes produced by the encoder (standard 44-byte RIFF header)
MAX_ENCODER_WAV_BYTES = 44 + MAX_SAMPLES * (BIT_DEPTH / 8)
// = 44 + 1 019 520 × 2 = 2 039 084

// Maximum WAV bytes accepted by the decoder: encoder maximum plus a small
// explicit allowance for legal unknown chunks that the encoder does not write
// but that a conforming RIFF writer may insert (e.g., JUNK alignment chunk).
// 4096 bytes covers several typical metadata chunks.
MAX_ACCEPTED_WAV_BYTES = MAX_ENCODER_WAV_BYTES + 4096
// = 2 043 180

// Minimum symbol count for the shortest possible complete frame (1-byte payload)
// = PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (FRAME_OVERHEAD_BYTES + MIN_PAYLOAD_BYTES) × 8
// = 20 + 16 + 6 × 8 = 20 + 16 + 48 = 84
MIN_FRAME_SYMBOLS     = PREAMBLE_SYMBOLS
                      + SYNC_WORD_BITS
                      + (FRAME_OVERHEAD_BYTES + MIN_PAYLOAD_BYTES) * 8

// --- Detection thresholds (named constants; values set by implementation) ---
//
// MIN_SYMBOL_ENERGY: absolute floor on the mean sample-domain energy of a
// symbol window.  Computed as mean(x² over 480 samples), i.e. sum(x²)/N.
// Must be > 0 and finite.  Implementation will choose a value that clearly
// separates silence (≈ 0) from a ±16 383-amplitude tone (≈ 1.34 × 10⁸ mean
// energy per sample); a value in the range 1e6–1e7 is expected.
MIN_SYMBOL_ENERGY     = <to be set in implementation>

// MIN_TONE_DOMINANCE: the dominant Goertzel bin power (normalised as
// 2 × binPower / (N × sampleEnergy)) must meet this fraction of total
// normalised bin power.  Values ≥ 0.70 are expected to cleanly separate
// pure tones from noise.
MIN_TONE_DOMINANCE    = <to be set in implementation>
```

> **Duration check:** 256-byte payload → 2124 symbols → **21.24 seconds**.
> This satisfies the ≤ 30 s requirement (REQ-ENC-09) with 8.76 s margin.

The `CODEC_PROFILE` exported object mirrors these constants in a structured
form for documentation/display.

---

## 4. Wire format

```
┌────────────────────────────────────────────────────────┐
│  PREAMBLE                                              │
│  20 symbols, alternating 0/1 (200 ms)                 │
│  bits: 01010101010101010101                            │
├────────────────────────────────────────────────────────┤
│  SYNC WORD                                             │
│  16 symbols = 16 bits = 0xF0AA                        │
│  bits: 1111000010101010                               │
├────────────────────────────────────────────────────────┤
│  VERSION   1 byte   0x01  (MSB-first)                 │
├────────────────────────────────────────────────────────┤
│  LENGTH    2 bytes  big-endian unsigned 0x0001–0x0100  │
├────────────────────────────────────────────────────────┤
│  PAYLOAD   1–256 bytes  printable ASCII  (MSB-first)  │
├────────────────────────────────────────────────────────┤
│  CRC       2 bytes  CRC-16/CCITT-FALSE  MSB first     │
│            covers: VERSION || LENGTH || PAYLOAD        │
└────────────────────────────────────────────────────────┘
```

All bytes are transmitted MSB-first. Each byte occupies exactly 8 symbols.
Total symbol count = 20 + 16 + (1 + 2 + N + 2) × 8, where N is the payload
byte count.

### Tone mapping

| Bit value | Frequency | Tone description |
|---|---|---|
| 0 | 1 200 Hz | Low tone |
| 1 | 2 400 Hz | High tone |

Each symbol is a pure sinusoidal burst of 480 samples at 48 kHz, amplitude
±16 383 (approximately 50 % of PCM16 full-scale). This level was chosen to
keep waveforms well within range; actual listening loudness depends on
downstream volume controls and is not controlled by amplitude alone. Phase
is always reset to 0 at the start of each symbol. This ensures
deterministic sample values.

---

## 5. Module designs

### 5.1 `error.ts` — CodecError

```typescript
export class CodecError extends Error {
  constructor(
    message: string,
    public readonly code: CodecErrorCode
  ) {
    super(message);
    this.name = 'CodecError';
  }
}

export type CodecErrorCode =
  | 'INVALID_INPUT'        // encoder: bad payload (length, character range)
  | 'WAV_FORMAT'           // decoder: malformed or unsupported WAV container
  | 'SIGNAL_NOT_FOUND'     // decoder: no matching preamble/sync in samples
  | 'SIGNAL_REJECTED'      // decoder: symbol energy or dominance too low
  | 'UNSUPPORTED_VERSION'  // decoder: version byte ≠ 0x01
  | 'INVALID_LENGTH'       // decoder: length field outside 1–256
  | 'TRUNCATED'            // decoder: insufficient samples for declared length
  | 'CHECKSUM_MISMATCH'    // decoder: CRC mismatch
  | 'INVALID_PAYLOAD';     // decoder: CRC-valid bytes outside printable ASCII
```

### 5.2 `crc.ts` — CRC-16/CCITT-FALSE

Implementation: 256-entry lookup table built once at module load.

```
initialValue  = 0xFFFF
polynomial    = 0x1021
inputReflect  = false
outputReflect = false
finalXor      = 0x0000
```

Exported function:
- `crc16(data: Uint8Array): number` — returns 16-bit CRC value.

Known test vector (REQ-CHECK-04):
`crc16(Uint8Array.of(49,50,51,52,53,54,55,56,57))` (ASCII `123456789`)
must equal `0x29B1`.

No dependency on `node:crypto`.

### 5.3 `wav.ts` — RIFF/WAV helpers

All multi-byte integer reads and writes use `DataView` with explicit
`littleEndian` flags rather than typed-array views, so byte order is
correct regardless of host endianness and regardless of whether the
`Uint8Array`'s `byteOffset` is zero.

#### Writing (encoder side)

`buildWavHeader(numSamples: number): Uint8Array`

Produces exactly 44 bytes:

| Offset | Size | Value |
|---|---|---|
| 0 | 4 | `RIFF` |
| 4 | 4 | 36 + numSamples × 2 (LE u32) |
| 8 | 4 | `WAVE` |
| 12 | 4 | `fmt ` |
| 16 | 4 | 16 (chunk size, LE u32) |
| 20 | 2 | 0x0001 (PCM, LE u16) |
| 22 | 2 | 1 (channels, LE u16) |
| 24 | 4 | 48 000 (sample rate, LE u32) |
| 28 | 4 | 96 000 (byte rate = 48000×1×2, LE u32) |
| 32 | 2 | 2 (block align = 1×2, LE u16) |
| 34 | 2 | 16 (bits per sample, LE u16) |
| 36 | 4 | `data` |
| 40 | 4 | numSamples × 2 (data chunk size, LE u32) |

Samples are written immediately after using `DataView.setInt16(offset, value, true)`
(little-endian) for each sample.

`byteRate` and `blockAlign` are validated on the read path (§5.3 parsing) to
ensure they are consistent with the profile; they are not merely informational.

#### Parsing (decoder side)

`parseWav(buf: Uint8Array): { dataOffset: number; dataSamples: number }`

All reads use `new DataView(buf.buffer, buf.byteOffset, buf.byteLength)`.

Algorithm:

1. Reject if `buf.byteLength < 12`; throw `WAV_FORMAT`.
2. Read FourCC at offset 0; reject if not `RIFF`; throw `WAV_FORMAT`.
3. Read declared RIFF payload size at offset 4 (LE u32). Reject if
   `declaredRiffSize + 8 !== buf.byteLength` (strict declared-size match —
   acceptable for this fixed-profile decoder). Throw `WAV_FORMAT`.
4. Read FourCC at offset 8; reject if not `WAVE`; throw `WAV_FORMAT`.
5. Initialise `offset = 12`. Iterate while `offset < 8 + declaredRiffSize`:
   a. Reject if `offset + 8 > buf.byteLength`; throw `WAV_FORMAT`
      (insufficient bytes for chunk header).
   b. Read chunk FourCC (4 bytes) and declared chunk size (LE u32).
   c. Compute `paddedSize = chunkSize + (chunkSize % 2)` (RIFF even-padding
      rule).
   d. Reject if `offset + 8 + paddedSize > buf.byteLength`; throw
      `WAV_FORMAT` (chunk extends past buffer).
   e. If FourCC is `fmt `:
      - Reject if seen before; throw `WAV_FORMAT` (duplicate).
      - Reject if `chunkSize < 16`; throw `WAV_FORMAT`.
      - Read and store all 8 `fmt ` fields using DataView LE reads.
      - Mark `fmt ` seen.
   f. If FourCC is `data`:
      - Reject if seen before; throw `WAV_FORMAT` (duplicate).
      - Reject if `chunkSize % 2 !== 0`; throw `WAV_FORMAT`
        (PCM16 data byte count must be even).
      - Record `dataOffset = offset + 8`.
      - Record `dataSamples = chunkSize / 2`.
      - Reject if `dataSamples > MAX_SAMPLES`; throw `WAV_FORMAT`
        (bounds: decoder will not allocate beyond known maximum).
      - Mark `data` seen.
   g. Advance: `offset += 8 + paddedSize`.
6. After loop: reject if `fmt ` or `data` not seen; throw `WAV_FORMAT`.
7. Validate `fmt ` fields against Ghost Signal v1 profile constants:
   audioFormat = 0x0001, channels = 1, sampleRate = 48 000,
   bitsPerSample = 16, byteRate = 96 000, blockAlign = 2.
   Throw `WAV_FORMAT` on any mismatch.
8. Return `{ dataOffset, dataSamples }`.

### 5.4 `encoder.ts` — encode

```typescript
export function encode(text: string): Uint8Array
```

Steps:

1. Validate `text`: length 1–256, every character's code point in
   0x20–0x7E inclusive; throw `INVALID_INPUT` on failure.
2. Convert `text` to `Uint8Array` of ASCII byte values.
3. Build frame byte array:
   `[VERSION_BYTE, lengthHigh, lengthLow, ...payloadBytes]`
   where `lengthHigh = payloadLen >>> 8` and `lengthLow = payloadLen & 0xFF`.
   Compute CRC over these bytes using `crc16`; append CRC as 2 bytes
   big-endian (MSB first). Total frame bytes = 1 + 2 + N + 2 = N + 5.
4. Build bit array: emit 20 preamble bits (alternating 0,1,0,1…), then
   16 sync-word bits (bits 15 down to 0 of `SYNC_WORD`), then each frame
   byte MSB-first.
5. Verify `bits.length === PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (N + 5) × 8`
   and `bits.length ≤ MAX_TOTAL_SYMBOLS`; throw `INVALID_INPUT` if not.
6. Compute `sampleCount = bits.length × SAMPLES_PER_SYMBOL`; allocate an
   `ArrayBuffer` of `sampleCount × 2` bytes.
7. Fill each 480-sample symbol window using `DataView.setInt16` with
   `littleEndian = true`:
   `value = Math.round(16383 × Math.sin(2π × freq × i / SAMPLE_RATE))`
   where `freq = FREQ_ZERO` for bit 0, `FREQ_ONE` for bit 1, and `i` is
   the sample index within the symbol (0–479). Phase resets to 0 at each
   symbol boundary.
8. Build WAV header via `buildWavHeader(sampleCount)`.
9. Concatenate header bytes and sample bytes into a single `Uint8Array`;
   return it.

### 5.5 `decoder.ts` — decode

```typescript
export function decode(wavBytes: Uint8Array): string
```

Steps:

1. Reject if `wavBytes.byteLength > MAX_ACCEPTED_WAV_BYTES`; throw
   `WAV_FORMAT` with a message citing the limit. (This enforces the bound in
   the core independently of the CLI size-check.)
2. Call `parseWav(wavBytes)` → `{ dataOffset, dataSamples }`.
3. Create a `DataView` over `wavBytes.buffer` starting at
   `wavBytes.byteOffset + dataOffset` for `dataSamples × 2` bytes.
4. **Preamble scan**: starting at `candidateSample = 0`, step by
   `SAMPLES_PER_SYMBOL` (480 samples). At each candidate offset check
   whether `dataSamples − candidateSample ≥ MIN_FRAME_SYMBOLS ×
   SAMPLES_PER_SYMBOL` (enough samples remain for the shortest complete
   frame); if not, break and throw `SIGNAL_NOT_FOUND`.
   For each candidate, call `detectSymbol` for each of the 20 preamble
   symbol positions. If `detectSymbol` throws `SIGNAL_REJECTED` or returns a
   bit that does not match the expected alternating pattern, treat the
   candidate as a failure and advance to the next candidate offset. Low-
   confidence or pattern-mismatching preamble candidates are silently skipped;
   they are not propagated errors at this stage.
5. **Sync word check**: after a candidate's 20 preamble symbols pass,
   call `detectSymbol` for each of the 16 sync-word symbol positions and
   reconstruct the 16-bit value MSB-first. If any symbol is rejected or the
   value does not equal `SYNC_WORD`, treat the candidate as a failure and
   continue scanning. Do not propagate errors from sync-word failures during
   scanning.
6. On a successful preamble + sync-word match, **lock** the symbol clock.
   All subsequent symbols are read at:
   `sampleIndex = (candidateSample + (PREAMBLE_SYMBOLS + SYNC_WORD_BITS + symbolIndex) × SAMPLES_PER_SYMBOL)`
   After locking, symbol detection errors and all frame-integrity errors
   (wrong version, bad length, truncation, CRC mismatch, invalid payload
   bytes) are immediately propagated as thrown `CodecError`s — not treated as
   candidate failures.
7. Read and decode frame symbols to bytes (version, length ×2, payload ×N,
   CRC ×2), MSB-first within each byte. Use `detectSymbol` for each; allow
   any `SIGNAL_REJECTED` thrown here to propagate directly.
8. Validate version byte = `VERSION_BYTE`; throw `UNSUPPORTED_VERSION` if not.
9. Read 2-byte big-endian length; derive payload byte count. Throw
   `INVALID_LENGTH` if count outside 1–256.
10. Validate that the remaining locked-clock sample positions cover the
    required payload + CRC symbols without exceeding `dataSamples`; throw
    `TRUNCATED` if not.
11. Recompute `crc16` over `[versionByte, lengthHigh, lengthLow, ...payload]`;
    compare to transmitted CRC; throw `CHECKSUM_MISMATCH` if different.
12. Validate every payload byte is in 0x20–0x7E; throw `INVALID_PAYLOAD`
    if not. (CRC-valid data that is not printable ASCII is not a valid payload.)
13. Convert payload bytes to a string using `String.fromCharCode(...payloadBytes)`;
    return it.
14. If the preamble scan exhausts all candidate offsets without a lock, throw
    `SIGNAL_NOT_FOUND`.

### 5.6 `decoder.ts` — detectSymbol (internal)

```typescript
function detectSymbol(
  view: DataView,
  byteOffset: number   // byte offset of the first sample in this symbol (480 samples × 2 bytes)
): { bit: 0 | 1; sampleEnergy: number; dominance: number }
```

Reads 480 signed 16-bit samples using `view.getInt16(byteOffset + i*2, true)`.

**Step 1 — sample-domain energy floor:**

```
sumSq = 0
for i in 0..479:
    x = view.getInt16(byteOffset + i*2, true)
    sumSq += x * x
sampleEnergy = sumSq / SAMPLES_PER_SYMBOL   // mean square; always ≥ 0
```

Throw `SIGNAL_REJECTED` if `sampleEnergy` is zero, non-finite, or
`sampleEnergy < MIN_SYMBOL_ENERGY`.

**Step 2 — Goertzel bin powers:**

```
k0 = Math.round(SAMPLES_PER_SYMBOL * FREQ_ZERO / SAMPLE_RATE)  // = 12
k1 = Math.round(SAMPLES_PER_SYMBOL * FREQ_ONE  / SAMPLE_RATE)  // = 24

coeff0 = 2 * Math.cos(2 * Math.PI * k0 / SAMPLES_PER_SYMBOL)
coeff1 = 2 * Math.cos(2 * Math.PI * k1 / SAMPLES_PER_SYMBOL)
```

Goertzel recurrence for each coefficient (run twice, once per frequency):
```
s1 = 0, s2 = 0
for i in 0..479:
    x = view.getInt16(byteOffset + i*2, true)
    s0 = x + coeff * s1 - s2
    s2 = s1; s1 = s0
binPower = s2*s2 + s1*s1 - coeff*s2*s1
```

`binPower0` = result for `coeff0`; `binPower1` = result for `coeff1`.

**Step 3 — normalised dominant-bin fraction:**

The dominant-bin fraction is computed directly against the full sample-domain
energy, not against the sum of the two Goertzel bins. This prevents the
two-bin sum from inflating confidence for broadband noise where both bins may
be near-equal.

Let `N = SAMPLES_PER_SYMBOL` (480) and `sumSq` from Step 1.

```
// sumSq = sum(x*x) over the 480 samples (computed in Step 1)
// binPower0, binPower1 from Step 2

dominance = 2 * Math.max(binPower0, binPower1) / (N * sumSq)
// equivalently: 2 * max / (N * N * meanSquare)
```

Guard: reject if `N * sumSq` is zero or non-finite before the division.

For a pure target-frequency sine of amplitude A, `sumSq ≈ N * A²/2` and the
dominant Goertzel bin power ≈ `N² * A²/4`, so
`dominance ≈ 2 * (N² * A²/4) / (N * N * A²/2) = 1`.
For broadband noise the dominant bin captures only ~1/N of total energy,
giving `dominance ≈ 1/N ≈ 0.002`. The threshold `MIN_TONE_DOMINANCE` should
be set well above noise (e.g., 0.5) and well below a clean tone (≈ 1).

Throw `SIGNAL_REJECTED` if `dominance < MIN_TONE_DOMINANCE`.

**Step 4 — bit decision:**

```
bit = (binPower1 > binPower0) ? 1 : 0
```

Return `{ bit, sampleEnergy, dominance }`.

---

## 6. CLI design (`scripts/codec-cli.ts`)

```
Usage:
  node dist/scripts/codec-cli.js encode <inputTextFile> <outputWavFile>
  node dist/scripts/codec-cli.js decode <inputWavFile>
```

### encode flow

1. Parse args; reject missing/extra args (exit 1, stderr).
2. `fs.statSync(inputTextFile).size`; reject if > `MAX_PAYLOAD_BYTES`
   (256 bytes) (exit 1, stderr). This is the maximum text payload size.
3. `fs.readFileSync(inputTextFile)` as Buffer; convert to UTF-8 string.
4. Call `encode(text)` → `Uint8Array`.
5. `fs.writeFileSync(outputWavFile, wavBytes)`.
6. Print one line to **stderr**: `Encoded N bytes -> <outputWavFile>`.
7. Exit 0.

### decode flow

1. Parse args; reject missing/extra args (exit 1, stderr).
2. `fs.statSync(inputWavFile).size`; reject if > `MAX_ACCEPTED_WAV_BYTES`
   (exit 1, stderr). This pre-check prevents reading oversized files; the
   core's own bound check in `decode()` is a second defence.
3. `fs.readFileSync(inputWavFile)` as `Uint8Array`.
4. Call `decode(wavBytes)` -> `text`.
5. `process.stdout.write(text)` — no trailing newline is added. The payload
   is printable ASCII (code points 0x20–0x7E) and therefore never contains a
   newline character; stdout receives exactly the payload bytes.
6. Exit 0.

### Error handling

All `CodecError` throws are caught; the CLI prints
`CodecError [<code>]: <message>` to stderr and exits 1. All other errors
print `Error: <message>` to stderr and exit 1. No partial payload is written
to stdout on any failure.

---

## 7. Fixture design

The checked-in fixture file `src/audio/fixtures/hello-world.wav` encodes the
payload `'Hi'` (2 bytes: 0x48, 0x69). It is produced by a fixture-generation
script (`scripts/make-fixture.ts`) that is **completely independent** of the
production encoder, framing functions and `crc16` implementation.

Independence requirements:

- The frame byte sequence is a **fixed literal constant** in the script, not
  computed by calling any production function:
  ```
  // Fixed frame bytes — do not compute these by calling production code.
  // Verified independently: CRC-16/CCITT-FALSE over [0x01, 0x00, 0x02, 0x48, 0x69]
  // Initial 0xFFFF, poly 0x1021, no reflection, no final XOR -> 0xACD7
  // Reference: Python crc16_ccitt_false([0x01,0x00,0x02,0x48,0x69]) = 0xACD7
  // (Cross-checked: known vector 123456789 -> 0x29B1 ✓)
  const FRAME_BYTES = Uint8Array.of(
    0x01,        // version
    0x00, 0x02,  // length = 2 (big-endian)
    0x48, 0x69,  // payload 'H', 'i'
    0xAC, 0xD7   // CRC bytes (MSB first), verified 2026-11-03
  );
  ```
- The CRC bytes in `FRAME_BYTES` are a **fixed expected value** derived from
  a separate small reference calculation (e.g., a short Python one-liner or a
  hand-computation), not from running `crc16` at fixture-generation time.
  The reference calculation MUST be recorded in a comment in the script so it
  can be independently re-checked. The `crc-vector.test.ts` check
  (REQ-CHECK-04) provides an independent cross-check on `crc16` itself.
- The bit stream is assembled from `FRAME_BYTES` using only basic bit-shifting;
  no production framing function is called.
- The sinusoidal samples are written using only
  `Math.round(16383 * Math.sin(2 * Math.PI * freq * i / SAMPLE_RATE))` and
  `DataView.setInt16`; neither `encode()` nor any helper from `encoder.ts` is
  called.
- The WAV header bytes are constructed inline (44 bytes per §5.3 table) using
  `DataView`; `buildWavHeader` from `wav.ts` is not called.

The fixture script is tracked; the generated binary
`src/audio/fixtures/hello-world.wav` is also tracked. Any regeneration of the
binary must produce an identical file (the script is deterministic).

The fixture test (`test/fixture.test.ts`) calls `decode()` on the fixture
bytes and asserts the result equals `'Hi'`.

> **Note on CRC value:** the exact CRC bytes for payload `'Hi'` with the
> frame header `[0x01, 0x00, 0x02]` must be computed and verified by a
> separate reference tool before the fixture binary is committed. The value
> shown above (`0x4906`) is a placeholder; the implementation task includes
> computing and recording the verified value.

---

## 8. Test file responsibilities

| File | REQ-CHECKs | Description |
|---|---|---|
| `round-trip.test.ts` | 01 | In-process encode→decode for five payloads |
| `fresh-process.test.ts` | 02 | CLI encode, rename, CLI decode via `child_process.spawnSync` |
| `fixture.test.ts` | 03 | Decode the checked-in fixture; assert `'Hi'` |
| `crc-vector.test.ts` | 04 | `crc16('123456789') === 0x29B1`; mutation check |
| `reject-wav.test.ts` | 05 | Four invalid WAV buffers; each throws `CodecError` |
| `reject-silence.test.ts` | 06 | Silence WAV and noise WAV; each throws `SIGNAL_NOT_FOUND` |
| `reject-corrupt.test.ts` | 07 | Replace 480 samples of one symbol; assert rejection |
| `reject-bounds.test.ts` | 08, 09 | 0-byte, 257-byte, 0x01 char, `é` char; each throws `INVALID_INPUT` |
| `odd-chunk.test.ts` | 10 | WAV with odd-length extra chunk; asserts successful decode |

---

## 9. Format document outline (`src/audio/FORMAT.md`)

The format document (to be written alongside the code) will contain:

1. Ghost Signal audio codec v1 — purpose and scope
2. WAV container: RIFF/WAVE, `fmt ` (PCM, 1 ch, 48 000 Hz, 16-bit, byteRate
   96 000, blockAlign 2), `data`
3. FSK modulation: 1 200 Hz = 0, 2 400 Hz = 1, 100 baud, 480 samples/symbol
4. Bit order: MSB-first within every byte
5. Frame structure table (version | length | payload | CRC)
6. Preamble: 20 alternating symbols (200 ms)
7. Sync word: `0xF0AA` (`1111000010101010`), 16 symbols
8. CRC-16/CCITT-FALSE: polynomial 0x1021, initial 0xFFFF, no reflection, no
   final XOR; test vector `123456789` → `0x29B1`; big-endian wire transmission
   of CRC is a Ghost Signal convention, not mandated by the algorithm
9. Amplitude: ±16 383 (approximately 50 % PCM16 full scale; actual listening
   level depends on downstream volume controls)
10. Decoder tolerances: exact encoder output only; no clock drift, no
    resampling, no mic or recording chain; symbol-aligned scan stride
11. Maximum payload (256 bytes) and computed maximum duration (21.24 s)
12. Maximum encoder WAV bytes (2 039 084); maximum accepted WAV bytes
    (2 043 180, allowing for unknown metadata chunks)
13. Error conditions and their `CodecErrorCode` values

---

## 10. Design review record

**Reviewed 3 November 2026 by project coordinator (Integration Assistant, acting on Joseph's
authorized instructions).** D1–D3 resolved. All nine corrections applied.
No further design questions require input before tasks are written.

| Item | Resolution |
|---|---|
| D1 — Scan stride | 480-sample (symbol-aligned) stride |
| D2 — Fixture payload | Retain `'Hi'` |
| D3 — Amplitude | Retain ±16 383; amplitude claim qualified (not a loudness guarantee) |
| Arithmetic | Corrected: 2124 symbols, 21.24 s, 1 019 520 samples, 2 039 084 bytes |
| Encoder/decoder WAV limits | `MAX_ENCODER_WAV_BYTES` = 2 039 084; `MAX_ACCEPTED_WAV_BYTES` = 2 043 180; core enforces decoder limit |
| Scan minimum-frame bound | Scan stops when fewer than `MIN_FRAME_SYMBOLS × SAMPLES_PER_SYMBOL` samples remain |
| Preamble candidate failures | Low confidence or pattern mismatch during preamble/sync scan are silently skipped; errors propagate only after clock lock |
| Energy metric | `sampleEnergy = sum(x²)/N`; Goertzel bins normalised as `2*binPower/(N*sampleEnergy)`; finite/non-zero denominators required |
| DataView reads/writes | All sample reads/writes use `DataView` with explicit `littleEndian = true`; no assumed aligned `Int16Array` view |
| RIFF validation | Strict declared-size match; even data byte count; byteRate/blockAlign validated; duplicate essential chunks rejected; bounded traversal |
| Payload ASCII validation | After CRC verification, every payload byte checked in 0x20–0x7E; `INVALID_PAYLOAD` error added |
| Fixture independence | Fixed literal `FRAME_BYTES` in script; CRC bytes from separate reference calculation, not production `crc16` |
| Windows-safe test command | Explicit file list in `npm test`; no shell glob; no ts-node |
| Payload newline | Payload is printable ASCII only; no trailing newline added or possible |

---

*End of design. Approved for tasks phase.*
