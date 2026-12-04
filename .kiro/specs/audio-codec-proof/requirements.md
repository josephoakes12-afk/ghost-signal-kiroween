# Requirements: audio-codec-proof

**Spec phase: REQUIREMENTS — approved; second-round design corrections incorporated 3 November 2026.**

Originally prepared in Kiro on 3 November 2026. Reviewed and corrected the
same day (first round) by the project coordinator (Integration Assistant, acting on Joseph's
authorized instructions). A second round of design-review corrections was
applied the same day, updating requirements as needed: (i) `INVALID_PAYLOAD`
error code added (REQ-DEC-12 / REQ-NFR-07); (ii) `MAX_ACCEPTED_WAV_BYTES`
distinguished from encoder maximum (REQ-CLI-02, REQ-DEC-01); (iii) energy
metric clarified as `sum(x²)/N` sample-domain floor with normalised Goertzel
dominance ratio (REQ-DEC-06); (iv) RIFF strict declared-size match, even data
byte count, byteRate/blockAlign validation added as explicit requirements
(REQ-DEC-02, REQ-DEC-03); (v) fixture independence extended to exclude
production `crc16` (REQ-CHECK-03); (vi) Windows-safe test command noted
(REQ-NFR-01). All other first-round corrections remain unchanged.

These requirements derive from `docs/kiro-first-prompt.md`,
`docs/ghost-signal-plan.md` and `docs/build-decision.md`. They do not describe
completed work. No codec, WAV file or test result exists yet.

---

## 1. Purpose and scope

Build a self-contained audio encoding/decoding proof for the Ghost Signal
project. The proof establishes that short printable-ASCII text can be encoded
into a real PCM WAV file as audible tones, and that a separate process can
recover the exact original text by reading only that file's audio samples.

This milestone has no cipher, game, daily puzzle, browser UI, accounts or
deployment. It is strictly a codec round-trip proof with integrity validation.

---

## 2. Definitions

| Term | Meaning in this spec |
|---|---|
| **Encoder** | The module that accepts text and produces a PCM WAV byte stream |
| **Decoder** | The module that accepts a PCM WAV byte stream and returns text or a bounded failure |
| **Core** | The pure TypeScript encoder + decoder with no Node.js file-system API dependencies |
| **CLI** | Thin Node.js wrapper: reads files, passes bytes to core, writes files, exits with an appropriate code |
| **Symbol** | One modulated bit period: 480 samples at 48 kHz / 100 baud = exactly 10 ms |
| **Frame** | The complete transmitted unit: preamble + sync word + header + payload + CRC |
| **Preamble** | Known leading alternating-tone pattern used by the decoder to locate the signal start |
| **Sync word** | Fixed 16-bit pattern (`0xF0AA` = `1111000010101010`) marking the end of the preamble and start of framed data |
| **FSK** | Frequency-shift keying: encoding binary data as sustained tones at two distinct frequencies |
| **Payload** | The caller-supplied printable ASCII text, 1–256 bytes inclusive |
| **Fixture** | WAV bytes synthesised from an independently specified frame byte sequence and known-good CRC, without calling any production encoder or frame-building function |

---

## 3. Functional requirements

### 3.1 Encoder

**REQ-ENC-01** The encoder SHALL accept a payload of 1 to 256 printable ASCII
bytes (code points 0x20–0x7E inclusive) and SHALL reject payloads outside that
range with a descriptive `CodecError` before producing any output.

**REQ-ENC-02** The encoder SHALL produce a well-formed RIFF/PCM WAV byte
stream: a RIFF chunk containing a `fmt ` sub-chunk followed by a `data`
sub-chunk. Chunk sizes SHALL be written correctly for all generated lengths.
No LIST/INFO chunk or any non-sample content SHALL be written.

**REQ-ENC-03** The encoder SHALL use the following fixed WAV profile (the
"Ghost Signal v1 profile"):
- Sample rate: 48 000 Hz
- Bit depth: 16 bits per sample, little-endian, signed (PCM)
- Channels: 1 (mono)
- Audio format tag: PCM (0x0001)

**REQ-ENC-04** The encoder SHALL represent each bit as a sustained tone using
FSK:
- Bit-0 tone: 1 200 Hz
- Bit-1 tone: 2 400 Hz
- Nominal symbol rate: 100 baud (one bit per 10 ms; exactly 480 samples per
  symbol at 48 000 Hz)

**REQ-ENC-05** The encoder SHALL write a preamble of exactly 200 ms
(20 symbols) of strictly alternating 0/1 bits (`0101…`) followed by the
16-bit sync word `0xF0AA` (`1111000010101010`) before the framed data. The
preamble symbol count, preamble pattern, sync word value and its bit length
SHALL be named constants in the core.

**REQ-ENC-06** Immediately after the sync word, the encoder SHALL write a
2-byte unsigned big-endian length field containing the payload byte count.
Valid wire values are 0x0001 (1 byte) through 0x0100 (256 bytes). The decoder
SHALL treat any decoded length outside the range 1–256 as invalid and reject
it before any allocation or read.

Before the length field, the encoder SHALL write a 1-byte version field
(value 0x01). The field order after the sync word is therefore: version (1
byte) | length (2 bytes, big-endian) | payload (1–256 bytes) | CRC (2 bytes).

**REQ-ENC-07** After the payload bytes the encoder SHALL append a CRC-16
checksum. The algorithm is CRC-16/CCITT-FALSE: initial value 0xFFFF,
polynomial 0x1021, no input reflection, no output reflection, no final XOR.
The checksum SHALL cover the version byte, both length bytes and all payload
bytes. It SHALL be transmitted as 2 bytes, most-significant byte first. This
big-endian byte order is a Ghost Signal wire-format convention; it is not
mandated by the CRC-16/CCITT-FALSE algorithm itself. The known test vector for
this algorithm is: ASCII input `123456789` produces checksum 0x29B1.

**REQ-ENC-08** The encoder SHALL write all frame bits most-significant-bit
first within each byte (MSB-first bit order). This applies to the version
byte, both length bytes, each payload byte and both CRC bytes.

**REQ-ENC-09** The total audio duration for a 256-byte payload SHALL be under
30 seconds. The exact maximum WAV byte size SHALL be derived from constants and
documented in the format document. The encoder SHALL compute the required
sample buffer size from validated inputs before allocating it.

**REQ-ENC-10** The encoder SHALL NOT embed payload text in WAV metadata,
LIST/INFO chunks, comment fields or any non-sample location.

### 3.2 Decoder

**REQ-DEC-01** The decoder SHALL accept only a raw byte buffer of WAV file
contents plus the fixed public codec constants. It SHALL NOT accept the
original text, encoder state, sidecar data or any external hint.

**REQ-DEC-02** The decoder SHALL parse the RIFF container: validate the `RIFF`
marker, total declared size and `WAVE` type; iterate sub-chunks to find `fmt `
and `data`; skip unknown chunks including correct handling of odd-length RIFF
padding bytes. It SHALL NOT assume the `data` chunk begins at byte offset 44.
It SHALL validate that all declared chunk sizes are consistent with the actual
buffer length before reading chunk contents.

**REQ-DEC-03** The decoder SHALL validate the WAV format chunk against the
Ghost Signal v1 profile (REQ-ENC-03) and reject any file that does not match
exactly on audio format tag, channel count, sample rate and bit depth.

**REQ-DEC-04** The decoder SHALL detect duplicate `fmt ` or `data` chunks and
reject any file containing more than one of either. It SHALL bound its chunk
iteration to the declared RIFF size.

**REQ-DEC-05** The decoder's synchronisation SHALL be limited to locating the
encoder's documented preamble within the sample data and aligning to the known
symbol boundaries. No carrier-phase recovery, resampling, clock-drift
correction, recording-chain equalisation or microphone-sourced audio tolerance
is required or implemented. The encoded file is always the encoder's exact PCM
output.

**REQ-DEC-06** To detect each bit the decoder SHALL use a Goertzel algorithm
(or equivalent per-symbol energy measurement) for both tones over each 480-
sample symbol window. It SHALL compute the total signal energy for the symbol.
A symbol SHALL be rejected if its total signal energy is zero, non-finite, or
below a named minimum energy constant `MIN_SYMBOL_ENERGY`. A symbol SHALL be
assigned to the tone with the higher measured energy; if neither tone achieves
a named minimum dominance ratio `MIN_TONE_DOMINANCE` (the ratio of the
stronger tone's energy to the total) the symbol SHALL be rejected. Both
`MIN_SYMBOL_ENERGY` and `MIN_TONE_DOMINANCE` SHALL be named constants in the
core.

**REQ-DEC-07** The decoder SHALL scan the sample buffer for the preamble
pattern (alternating-tone symbols matching the encoder's preamble) and, once
located, verify the sync word at the expected position. A scan that reaches
the end of the sample data without matching both preamble and sync word SHALL
produce a `CodecError`; the decoder SHALL NOT return any payload in that case.

**REQ-DEC-08** The decoder SHALL read the version byte after the sync word and
reject any value other than 0x01 with a `CodecError`.

**REQ-DEC-09** The decoder SHALL read the 2-byte big-endian length field,
derive the payload byte count, and reject the file if the count is outside
1–256. It SHALL pre-validate that sufficient sample data remains to read
exactly that many payload bytes plus 2 CRC bytes before allocating or reading
anything.

**REQ-DEC-10** The decoder SHALL recompute the CRC-16/CCITT-FALSE checksum
over the version byte, both length bytes and all payload bytes, then compare
it to the transmitted CRC. A mismatch SHALL produce a `CodecError`; the
decoder SHALL NOT return any payload bytes on checksum failure.

**REQ-DEC-11** On any rejection the decoder SHALL throw a `CodecError` with a
human-readable message. It SHALL NOT return a partial payload, `null`,
`undefined` or an empty string treated as a success value.

**REQ-DEC-12** The decoder's successful return value SHALL be a string of
exactly the originally encoded printable-ASCII payload. No whitespace removal,
character substitution or lossy transformation is permitted.

### 3.3 TypeScript core (browser-reusable module)

**REQ-CORE-01** The core SHALL be implemented in TypeScript and compiled to a
form usable in both Node.js and a future browser bundler. It SHALL import only
the TypeScript/ECMAScript standard library and SHALL NOT import `fs`, `path`,
`process`, `crypto` (Node built-in) or any other Node.js-specific module.

**REQ-CORE-02** The core SHALL export at minimum:
- `encode(text: string): Uint8Array` — returns WAV bytes
- `decode(wavBytes: Uint8Array): string` — returns payload text or throws
  `CodecError`
- `CODEC_PROFILE` — a constant object whose fields document the format
  parameters (sample rate, bit depth, channels, tone frequencies, baud rate,
  samples per symbol, version byte, preamble symbol count, sync word,
  checksum algorithm name, bit order, max payload bytes, max audio duration)

**REQ-CORE-03** All codec constants (tone frequencies, sample rate, baud rate,
samples per symbol, sync word pattern, sync word length in bits, preamble
symbol count, preamble pattern, CRC polynomial/initial/reflection/XOR
parameters, version byte value, `MIN_SYMBOL_ENERGY`, `MIN_TONE_DOMINANCE`,
max payload byte count) SHALL be defined as named module-level constants.
Magic numbers SHALL NOT appear in logic code.

**REQ-CORE-04** The CRC-16/CCITT-FALSE implementation SHALL be self-contained
in the core and SHALL NOT depend on any Node.js `crypto` module or external
library.

**REQ-CORE-05** Source files for the pure codec core SHALL reside under
`src/audio/`. The Node.js CLI entry point and any file-I/O wrapper scripts
SHALL reside under `scripts/`. No codec logic SHALL appear outside `src/`.

### 3.4 Node.js CLI

**REQ-CLI-01** The CLI SHALL provide two sub-commands:
- `encode <inputTextFile> <outputWavFile>` — reads text file, calls core
  encoder, writes WAV file
- `decode <inputWavFile>` — reads WAV file, calls core decoder, writes
  recovered text to stdout

**REQ-CLI-02** Before reading any file, the CLI SHALL check the file's size.
If the size exceeds a documented maximum (design phase will set the value,
consistent with REQ-ENC-09), the CLI SHALL reject it with a nonzero exit and
a stderr message without opening or reading the file content.

**REQ-CLI-03** On success the encode command SHALL exit with code 0 and print
a one-line confirmation to stderr including the output path and payload byte
count. On success the decode command SHALL exit with code 0 and print exactly
the recovered text to stdout with nothing else on stdout.

**REQ-CLI-04** On any error (invalid input, codec rejection, file not found,
permission error, size exceeded) the CLI SHALL exit with a nonzero exit code
and print a useful error message to stderr. It SHALL NOT print partial payload
text to stdout on failure.

**REQ-CLI-05** The CLI SHALL use only Node.js built-ins for file I/O (`fs`,
`path`, `process`) and SHALL NOT introduce any npm runtime dependency.

---

## 4. Format documentation

**REQ-DOC-01** A format reference document (`src/audio/FORMAT.md`) SHALL be
created alongside the source and SHALL describe:
- WAV profile (sample rate, bit depth, channels, audio format tag)
- FSK tone assignments (bit-0 frequency, bit-1 frequency)
- Symbol rate (baud), samples per symbol
- Bit order (MSB-first within each byte)
- Preamble: symbol count, duration, alternating pattern
- Sync word: exact 16-bit value `0xF0AA`, binary representation
- Frame structure (byte-level): version (1 B) | length (2 B, big-endian) |
  payload (1–256 B) | CRC (2 B, big-endian)
- CRC algorithm: CRC-16/CCITT-FALSE, polynomial 0x1021, initial 0xFFFF, no
  reflection, no final XOR; test vector `123456789` → 0x29B1; CRC byte order
  is Ghost Signal wire-format convention
- Version byte value (0x01) and meaning
- Maximum payload (256 bytes) and corresponding maximum file duration (< 30 s)
- What the decoder tolerates and does not tolerate (no clock drift, no
  resampling, no recorded audio, no microphone)

**REQ-DOC-02** The format document SHALL be the single prose description of
every wire-format value. Encoder and decoder SHALL derive those values from the
shared named constants in `CODEC_PROFILE`, not from the document text.

---

## 5. Acceptance checks (verifiable automated tests)

All acceptance checks SHALL be automated, runnable with a single command
(`node --test` or equivalent), and SHALL produce deterministic results from
checked-in source and fixture data. No test SHALL claim to pass without having
been executed.

**REQ-CHECK-01 Round-trip phrases** — encode and immediately decode in the
same process for at least the following payloads; assert exact string equality:
- `THE STATION IS EMPTY`
- `Hello, World!`
- A two-character payload containing the printable-ASCII boundary characters
  space (0x20) and tilde (0x7E)
- A single-byte payload `A` (minimum length)
- A 256-byte payload constructed from printable ASCII characters (maximum
  length)

**REQ-CHECK-02 Fresh-process round trip** — encode a phrase to a WAV file
using the encode CLI sub-command, rename the file to a name that contains no
hint of the original text, invoke the decode CLI sub-command in a separate
Node.js child process using only the renamed file path, capture stdout, and
assert it matches the original phrase exactly.

**REQ-CHECK-03 Independent fixture** — provide a WAV file (checked in under
`src/audio/fixtures/`) whose sample data was synthesised directly from an
independently written frame byte sequence (version 0x01, 2-byte big-endian
length, payload bytes, CRC bytes) using only a raw tone-generation function,
without calling the production encoder or framing logic. Decode this fixture
and assert the expected string. This check SHALL catch bit-order, framing,
length-field or sync-word mistakes that a paired encoder/decoder test would
mask.

**REQ-CHECK-04 CRC test vector** — call the CRC function directly with ASCII
input `123456789` and assert the result equals 0x29B1. Supply a second call
with a one-byte change and assert the result differs. These checks SHALL run
without any WAV or codec pipeline involvement.

**REQ-CHECK-05 Rejection: invalid WAV** — supply each of the following as the
decoder input and assert a `CodecError` is thrown with no payload returned:
- A buffer shorter than a minimal RIFF header (truncated)
- A buffer with wrong magic bytes in the RIFF header
- A valid RIFF/WAVE structure whose `fmt ` chunk reports audio format tag
  0x0003 (IEEE float, not PCM)
- A valid RIFF/WAVE structure whose `fmt ` chunk reports the wrong sample rate

**REQ-CHECK-06 Rejection: silence/noise** — construct two WAV files that fully
conform to the Ghost Signal v1 profile: one containing all-zero samples
(silence) and one containing seeded deterministic pseudo-random samples (noise).
Assert the decoder rejects both with a `CodecError` citing absent signal.

**REQ-CHECK-07 Rejection: corrupted symbol** — take a validly encoded WAV
buffer, identify the sample range of one payload-region symbol (480 consecutive
samples), replace all 480 of those samples with a sustained tone at the
opposite frequency (i.e., if the symbol encoded a 0-bit at 1 200 Hz, write
2 400 Hz samples; if a 1-bit at 2 400 Hz, write 1 200 Hz samples) while
leaving the transmitted CRC unchanged. Assert the decoder rejects the result;
the rejection may come from either the signal-confidence check or the CRC
mismatch. No payload SHALL be returned.

**REQ-CHECK-08 Rejection: out-of-range payload** — attempt to encode a 0-byte
payload and a 257-byte payload; assert each call throws a `CodecError` before
any WAV bytes are produced.

**REQ-CHECK-09 Rejection: non-printable/non-ASCII input** — attempt to encode
a string containing byte value 0x01 (non-printable control character) and a
string containing the Unicode character `é` (a multi-byte UTF-8 sequence);
assert each call throws a `CodecError`.

**REQ-CHECK-10 Odd-length chunk traversal** — construct a WAV buffer that
inserts an unknown chunk (e.g., four-CC `TEST`) with an odd declared byte
length and a correct RIFF padding byte immediately before the `data` chunk.
Assert the decoder skips it, finds the `data` chunk, and successfully decodes
a valid payload.

---

## 6. Non-functional requirements

**REQ-NFR-01 Toolchain** — use TypeScript with `node:test` as the test runner.
The build and test commands SHALL be documented in the root `package.json`
scripts and SHALL be runnable from the repository root with Node.js and npm.
A `package-lock.json` SHALL be committed.

**REQ-NFR-02 No runtime npm dependencies** — the core and CLI SHALL NOT depend
on any npm package at runtime. Dev dependencies (TypeScript compiler, type
definitions) are permitted.

**REQ-NFR-03 No shared process state** — the decoder SHALL operate correctly
when called with only the WAV bytes. Nothing from a prior `encode` call in the
same process SHALL be required or consulted.

**REQ-NFR-04 Deterministic output** — encoding the same text SHALL produce
identical WAV bytes on every invocation (no random phase offset, no timestamp
metadata).

**REQ-NFR-05 Bounded allocation** — the encoder SHALL derive the required
sample buffer size from validated payload length and constants before
allocating. The decoder SHALL derive expected data sizes from validated header
fields and constants before allocating any buffer for payload data.

**REQ-NFR-06 Separation of codec and I/O** — no file-system, network or
environment access SHALL appear in the core module. Core tests SHALL run
entirely in memory.

**REQ-NFR-07 Typed errors** — codec failures (invalid input, signal not found,
bad checksum, unsupported format, bounds exceeded) SHALL be represented by a
named `CodecError` class that extends `Error`, carrying at minimum a
human-readable `message` property. This allows callers to distinguish codec
rejection from unexpected runtime crashes.

**REQ-NFR-08 CLI file-size guard** — the CLI SHALL stat input files and reject
any file exceeding the documented maximum WAV file size (derived from REQ-ENC-09
constants) before reading file content.

---

## 7. Out of scope for this milestone

- Substitution cipher, cryptogram solving, scoring or any game mechanic
- Browser UI, daily scheduling, sharing, progress/streak storage
- Accounts, authentication, external services or deployment
- Microphone capture, over-the-air reception or recorded-audio tolerance
- Historical modem protocol compatibility
- Multiple codec profiles or negotiation
- Audio playback or visualisation
- Automatic Git commits or pushes
- Changes to repository visibility
- Any fabricated test results or placeholder spec artifacts

---

## 8. Review record

**First review — 3 November 2026, project coordinator (Integration Assistant, acting on
Joseph's authorized instructions).** All six draft open questions resolved
as corrections; no further questions required Joseph's input before design.

| Correction | Resolution |
|---|---|
| Length field width | 2-byte unsigned big-endian (0x0001–0x0100); 256 bytes encoded as 0x0100 |
| Synchronisation scope | Bounded to encoder lead-in; no clock drift, resampling or mic tolerance |
| Signal detection | Goertzel energy; mandatory absolute energy check; named constants `MIN_SYMBOL_ENERGY` and `MIN_TONE_DOMINANCE` |
| Corruption test | Replace all 480 samples of one symbol with the opposite valid tone |
| Independent fixture | Must be valid WAV bytes from a raw frame byte sequence; known CRC vector `123456789` → 0x29B1 added |
| Duration/size limits | ≤ 30 s at max payload; RIFF/chunk bounds validated; CLI pre-reads file size |
| CRC byte order | Big-endian is Ghost Signal wire-format convention, not mandated by CRC-16/CCITT-FALSE |
| Sync word | Fixed as `0xF0AA` (`1111000010101010`) |
| Source layout | `src/audio/` for core, `scripts/` for CLI/wrappers |
| Test runner | `node:test` |

**Second review — 3 November 2026, project coordinator (Integration Assistant, acting on
Joseph's authorized instructions).** Nine targeted design corrections applied;
requirements updated where needed.

| Correction | Requirements impact |
|---|---|
| `INVALID_PAYLOAD` code | REQ-NFR-07 updated; decoder validates payload bytes as printable ASCII after CRC pass |
| Separate encoder/accepted WAV limits | REQ-CLI-02 uses `MAX_ACCEPTED_WAV_BYTES`; REQ-DEC-01 notes core enforces its own bound |
| Energy metric: `sum(x²)/N` floor | REQ-DEC-06 updated to name sample-domain floor and normalised dominance ratio |
| RIFF strict size, even data, byteRate/blockAlign | REQ-DEC-02, REQ-DEC-03 updated |
| Fixture independence from `crc16` | REQ-CHECK-03 updated to exclude production CRC function |
| Windows-safe test command | REQ-NFR-01 notes explicit file list instead of shell glob |
| Arithmetic corrected in design | No requirements text change needed; constants section in design corrected |

---

*End of requirements. Approved for tasks phase.*
