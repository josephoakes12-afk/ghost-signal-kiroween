# Ghost Signal audio codec v1 — wire format reference

This document describes the binary format of a Ghost Signal v1 encoded WAV
file.  All codec values come from the named constants exported by
`src/audio/constants.ts`; this document is the prose description only.

---

## 1. Purpose and scope

The Ghost Signal codec encodes a short printable-ASCII payload into a
mono PCM WAV file as audible FSK tones.  A decoder recovers the exact
original text by reading only the file's audio samples plus the fixed public
codec constants.  No text appears in WAV metadata, filenames or sidecar data.

---

## 2. WAV container

The encoder produces a standard RIFF/WAVE file:

| Field | Value |
|---|---|
| RIFF FourCC | `RIFF` |
| WAVE FourCC | `WAVE` |
| `fmt ` chunk | 16 bytes |
| Audio format tag | 0x0001 (PCM) |
| Channels | 1 (mono) |
| Sample rate | 48 000 Hz |
| Bit depth | 16 bits per sample, little-endian, signed |
| Byte rate | 96 000 (= 48000 × 1 × 2) |
| Block align | 2 (= 1 × 2) |
| `data` chunk | immediately follows `fmt ` |

The decoder validates all `fmt ` fields and rejects files that do not
match exactly.  The `data` chunk byte count must be even.  The decoder
iterates sub-chunks per the RIFF specification (handling odd-length
chunk padding) and does not assume the `data` chunk starts at byte 44.

---

## 3. FSK modulation

| Bit value | Frequency | Label |
|---|---|---|
| 0 | 1 200 Hz | Low tone |
| 1 | 2 400 Hz | High tone |

- Symbol rate: **100 baud** (10 ms per symbol)
- Samples per symbol: **480** (= 48 000 / 100)
- Each symbol is a pure sinusoidal burst: `round(16383 × sin(2π × f × i / 48000))`
  for sample index `i` in 0–479, phase reset to 0 at each symbol boundary.
- Amplitude: ±16 383 (approximately 50 % of PCM16 full scale).  Actual
  playback loudness depends on downstream volume controls and is not
  guaranteed by the amplitude value.

---

## 4. Bit order

All bytes are transmitted **MSB-first** (most-significant bit first).
This applies to the version byte, both length bytes, every payload byte
and both CRC bytes.

---

## 5. Frame structure

```
┌──────────────────────────────────────────────────────────────┐
│  PREAMBLE                                                    │
│  20 symbols, strictly alternating 0/1 (200 ms)              │
│  bit pattern: 01010101010101010101                           │
├──────────────────────────────────────────────────────────────┤
│  SYNC WORD                                                   │
│  16 symbols = 16 bits = 0xF0AA = 1111000010101010           │
├──────────────────────────────────────────────────────────────┤
│  VERSION    1 byte    0x01   (MSB-first)                    │
├──────────────────────────────────────────────────────────────┤
│  LENGTH     2 bytes   big-endian unsigned 0x0001–0x0100      │
│             (0x0001 = 1 byte payload … 0x0100 = 256 bytes)  │
├──────────────────────────────────────────────────────────────┤
│  PAYLOAD    1–256 bytes   printable ASCII 0x20–0x7E         │
│             (MSB-first per byte)                            │
├──────────────────────────────────────────────────────────────┤
│  CRC        2 bytes   CRC-16/CCITT-FALSE   MSB first        │
│             covers: VERSION || LENGTH || PAYLOAD            │
└──────────────────────────────────────────────────────────────┘
```

Total symbols = 20 + 16 + (5 + N) × 8, where N is the payload byte count.

---

## 6. Preamble

- 20 symbols of strictly alternating bits: `0, 1, 0, 1, …` (20 bits total)
- Duration: 200 ms

The decoder scans for the preamble at symbol-aligned stride (480 samples)
within the sample data, then checks for the sync word immediately following.

---

## 7. Sync word

| Property | Value |
|---|---|
| Value | 0xF0AA |
| Binary | 1111000010101010 |
| Length | 16 bits / 16 symbols |

The sync word is transmitted MSB-first immediately after the preamble.

---

## 8. CRC algorithm

| Parameter | Value |
|---|---|
| Algorithm | CRC-16/CCITT-FALSE |
| Polynomial | 0x1021 |
| Initial value | 0xFFFF |
| Input reflection | None |
| Output reflection | None |
| Final XOR | 0x0000 |
| Known test vector | ASCII `123456789` → **0x29B1** |
| Coverage | VERSION byte + both LENGTH bytes + all PAYLOAD bytes |
| Wire byte order | **Big-endian (MSB first)** |

The big-endian wire byte order is a Ghost Signal wire-format convention.
CRC-16/CCITT-FALSE itself does not mandate any particular byte order for
transmission.

---

## 9. Amplitude note

Encoder output amplitude is ±16 383 (approximately 50 % of PCM16 full scale
of ±32 767).  This is a headroom choice; actual listening loudness at any
device depends on the device's volume setting and is not controlled by the
codec.

---

## 10. Decoder tolerances

The decoder is designed exclusively for files produced by this encoder:

- **Exact PCM output only**: the decoder reads the encoder's exact PCM
  samples.
- **Symbol-aligned scan**: the preamble is detected at 480-sample (symbol)
  stride.  Sub-symbol timing offsets, clock drift, resampling, recording-
  chain processing and microphone capture are outside this proof's scope.
- **Silence and broadband noise**: rejected — the absolute energy floor
  (`MIN_SYMBOL_ENERGY`) and dominant-tone fraction (`MIN_TONE_DOMINANCE`)
  gates ensure that only a genuine FSK tone is accepted.

---

## 11. Maximum payload and duration

| Quantity | Value |
|---|---|
| Maximum payload | 256 bytes |
| Maximum total symbols | 2124 |
| Maximum audio duration | **21.24 seconds** |
| Maximum samples | 1 019 520 |
| Maximum encoder WAV bytes | **2 039 084** (≈ 1.9 MB) |
| Maximum accepted WAV bytes | **2 043 180** (+ 4096 metadata allowance) |

All derived limits are computed from the named constants in `constants.ts`.

---

## 12. Error codes

| Code | Meaning |
|---|---|
| `INVALID_INPUT` | Encoder: payload length or character range invalid |
| `WAV_FORMAT` | Decoder: malformed or unsupported RIFF/WAV container |
| `SIGNAL_NOT_FOUND` | Decoder: no valid preamble/sync found in samples |
| `SIGNAL_REJECTED` | Decoder: symbol energy or dominance below threshold |
| `UNSUPPORTED_VERSION` | Decoder: version byte ≠ 0x01 |
| `INVALID_LENGTH` | Decoder: length field outside 1–256 |
| `TRUNCATED` | Decoder: insufficient samples for the declared frame |
| `CHECKSUM_MISMATCH` | Decoder: CRC-16 mismatch |
| `INVALID_PAYLOAD` | Decoder: CRC-valid bytes outside printable ASCII range |

---

*Format defined and implemented 3 November 2026.*
