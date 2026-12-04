// Negative and malformed-input coverage — decoder frame/container guards
//
// This file covers guards not exercised by the existing reject-wav.test.ts,
// reject-silence.test.ts, reject-corrupt.test.ts and reject-bounds.test.ts:
//
//  WAV container guards (via parseWav):
//    W1 — duplicate fmt  chunk
//    W2 — missing fmt  chunk (data only)
//    W3 — missing data chunk (fmt  only)
//    W4 — data chunk with odd byte count (PCM16 must be even)
//    W5 — data chunk sample count exceeds MAX_SAMPLES
//    W6 — file size exceeds MAX_ACCEPTED_WAV_BYTES
//    W7 — chunk header truncated (extends past buffer end)
//
//  Decoder frame guards (require synthesized valid-profile signal):
//    F1 — version byte != 0x01 → UNSUPPORTED_VERSION
//    F2 — declared length = 0   → INVALID_LENGTH
//    F3 — declared length = 257 → INVALID_LENGTH  (uint16 value 0x0101)
//    F4 — truncated frame: valid preamble/sync/version/length, but
//          insufficient samples for payload + CRC → TRUNCATED
//
// The frame synthesizer (synthesizeWav) is a small, self-contained helper.
// It replicates only the minimum needed to produce a decodable Ghost Signal
// preamble/sync and then a chosen set of frame byte values.
// It does NOT import or call any codec function; all codec constants are
// copied literally below.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decode, CodecError } from '../src/audio/index.js';

// ---------------------------------------------------------------------------
// Codec constants (copied literals — no src/audio/ imports in synthesizer)
// ---------------------------------------------------------------------------
const SAMPLE_RATE        = 48_000;
const BIT_DEPTH          = 16;
const BYTES_PER_SAMPLE   = BIT_DEPTH / 8;    // 2
const CHANNELS           = 1;
const AUDIO_FORMAT_PCM   = 0x0001;
const FREQ_ZERO          = 1_200;
const FREQ_ONE           = 2_400;
const SAMPLES_PER_SYMBOL = 480;              // SAMPLE_RATE / BAUD_RATE
const PREAMBLE_SYMBOLS   = 20;
const SYNC_WORD          = 0xF0AA;
const SYNC_WORD_BITS     = 16;
const AMPLITUDE          = 16383;
const TWO_PI             = 2 * Math.PI;

// Derived WAV header constants
const BYTE_RATE   = SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE; // 96000
const BLOCK_ALIGN = CHANNELS * BYTES_PER_SAMPLE;               // 2

// MAX_SAMPLES = 2124 * 480 = 1_019_520 (from constants.ts)
const MAX_SAMPLES = 1_019_520;

// MAX_ACCEPTED_WAV_BYTES = 44 + 1_019_520 * 2 + 4096 = 2_043_180 (from constants.ts)
const MAX_ACCEPTED_WAV_BYTES = 2_043_180;

// ---------------------------------------------------------------------------
// Helper: write a 4-char FourCC into a DataView
// ---------------------------------------------------------------------------
function writeFourCC(dv: DataView, off: number, cc: string): void {
  for (let i = 0; i < 4; i++) dv.setUint8(off + i, cc.charCodeAt(i));
}

// ---------------------------------------------------------------------------
// Helper: build a minimal valid RIFF/WAVE header for numSamples PCM16 48kHz
// Returns a 44-byte Uint8Array.
// ---------------------------------------------------------------------------
function buildHeader(numSamples: number): Uint8Array {
  const dataBytes = numSamples * BYTES_PER_SAMPLE;
  const buf = new ArrayBuffer(44);
  const dv  = new DataView(buf);
  writeFourCC(dv, 0,  'RIFF');
  dv.setUint32(4,  36 + dataBytes, true);
  writeFourCC(dv, 8,  'WAVE');
  writeFourCC(dv, 12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, AUDIO_FORMAT_PCM, true);
  dv.setUint16(22, CHANNELS, true);
  dv.setUint32(24, SAMPLE_RATE, true);
  dv.setUint32(28, BYTE_RATE, true);
  dv.setUint16(32, BLOCK_ALIGN, true);
  dv.setUint16(34, BIT_DEPTH, true);
  writeFourCC(dv, 36, 'data');
  dv.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

// Minimum scan threshold: the decoder only enters the preamble scan loop when
// dataSamples >= MIN_FRAME_SYMBOLS * SAMPLES_PER_SYMBOL.
// MIN_FRAME_SYMBOLS = preamble(20) + sync(16) + (5+1)*8 = 84 (1-byte min payload).
// We must produce at least this many samples so the decoder enters the scan.
const MIN_SCAN_SYMBOLS = 84; // = PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (5+1)*8

// ---------------------------------------------------------------------------
// synthesizeWav: produce a valid-profile WAV whose data region contains a
// Ghost Signal preamble, sync word and then the given frameBytes.
// The WAV is always padded with silence to at least MIN_SCAN_SYMBOLS total
// symbols so the decoder's preamble scan loop will start.
// Silence symbols have zero energy (below MIN_SYMBOL_ENERGY) so the decoder
// will reject them if it ever tries to read them; guards that fire before the
// silence region (version, length, truncation checks) are unaffected.
//
// frameBytes: the bytes to transmit after preamble+sync.
// extraSymbols: additional silent symbols after the frame tones (default 0).
// ---------------------------------------------------------------------------
function synthesizeWav(frameBytes: Uint8Array, extraSymbols: number = 0): Uint8Array {
  // Build bit stream: preamble + sync + frameBytes
  const bits: (0 | 1)[] = [];

  // Preamble: 20 alternating 0/1
  for (let i = 0; i < PREAMBLE_SYMBOLS; i++) {
    bits.push((i % 2) as 0 | 1);
  }
  // Sync word (16 bits, MSB first)
  for (let i = SYNC_WORD_BITS - 1; i >= 0; i--) {
    bits.push(((SYNC_WORD >>> i) & 1) as 0 | 1);
  }
  // Frame bytes (MSB first)
  for (let b = 0; b < frameBytes.length; b++) {
    for (let i = 7; i >= 0; i--) {
      bits.push(((frameBytes[b]! >>> i) & 1) as 0 | 1);
    }
  }

  // Total symbols: tone content + requested extra, padded to scan threshold
  const tonePlusPad = bits.length + Math.max(0, extraSymbols);
  const totalSymbols = Math.max(tonePlusPad, MIN_SCAN_SYMBOLS);

  // Sample count
  const numSamples = totalSymbols * SAMPLES_PER_SYMBOL;
  const dataBytes  = numSamples * BYTES_PER_SAMPLE;
  const header     = buildHeader(numSamples);

  const wav = new Uint8Array(44 + dataBytes);
  wav.set(header, 0);

  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

  // Write tone samples for all symbols that have a defined bit.
  // Symbols beyond bits.length remain zero (silence, energy < MIN_SYMBOL_ENERGY).
  for (let s = 0; s < bits.length; s++) {
    const freq = bits[s] === 1 ? FREQ_ONE : FREQ_ZERO;
    const base = 44 + s * SAMPLES_PER_SYMBOL * BYTES_PER_SAMPLE;
    for (let i = 0; i < SAMPLES_PER_SYMBOL; i++) {
      const v = Math.round(AMPLITUDE * Math.sin(TWO_PI * freq * i / SAMPLE_RATE));
      dv.setInt16(base + i * BYTES_PER_SAMPLE, v, true);
    }
  }

  return wav;
}

// ---------------------------------------------------------------------------
// Helper: build a minimal WAV with custom RIFF sub-chunk layout
// Used for container-level rejections that need raw chunk manipulation.
// ---------------------------------------------------------------------------
function buildRawWav(chunks: Array<{ id: string; data: Uint8Array }>): Uint8Array {
  // Compute total RIFF payload size: sum of (8 + paddedSize) for each chunk
  let riffPayload = 4; // 'WAVE' FourCC
  for (const c of chunks) {
    const padded = c.data.length + (c.data.length % 2);
    riffPayload += 8 + padded;
  }
  const totalLen = 8 + riffPayload;
  const buf = new ArrayBuffer(totalLen);
  const dv  = new DataView(buf);
  const u8  = new Uint8Array(buf);

  writeFourCC(dv, 0, 'RIFF');
  dv.setUint32(4, riffPayload, true);
  writeFourCC(dv, 8, 'WAVE');

  let off = 12;
  for (const c of chunks) {
    writeFourCC(dv, off, c.id);
    dv.setUint32(off + 4, c.data.length, true);
    u8.set(c.data, off + 8);
    const padded = c.data.length + (c.data.length % 2);
    off += 8 + padded;
  }

  return u8;
}

// Build a valid fmt  chunk data block (16 bytes, Ghost Signal profile)
function validFmtData(): Uint8Array {
  const buf = new ArrayBuffer(16);
  const dv  = new DataView(buf);
  dv.setUint16(0,  AUDIO_FORMAT_PCM, true);
  dv.setUint16(2,  CHANNELS, true);
  dv.setUint32(4,  SAMPLE_RATE, true);
  dv.setUint32(8,  BYTE_RATE, true);
  dv.setUint16(12, BLOCK_ALIGN, true);
  dv.setUint16(14, BIT_DEPTH, true);
  return new Uint8Array(buf);
}

// Build a minimal valid PCM data chunk data (2 samples = 4 bytes, silence)
function minDataBytes(): Uint8Array {
  return new Uint8Array(4); // 2 silence samples; even length
}

// ============================================================================
// TEST SUITE 1 — WAV container guard tests
// ============================================================================
describe('Rejection: WAV container guards (malformed RIFF/chunk structure)', () => {

  // W1 — duplicate fmt  chunk
  it('W1: rejects duplicate fmt  chunk', () => {
    const wav = buildRawWav([
      { id: 'fmt ', data: validFmtData() },
      { id: 'fmt ', data: validFmtData() },  // duplicate
      { id: 'data', data: minDataBytes() },
    ]);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT',
      'Expected WAV_FORMAT for duplicate fmt  chunk'
    );
  });

  // W2 — missing fmt  chunk (data chunk only)
  it('W2: rejects WAV with no fmt  chunk', () => {
    const wav = buildRawWav([
      { id: 'data', data: minDataBytes() },
    ]);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT',
      'Expected WAV_FORMAT for missing fmt  chunk'
    );
  });

  // W3 — missing data chunk (fmt  only)
  it('W3: rejects WAV with no data chunk', () => {
    const wav = buildRawWav([
      { id: 'fmt ', data: validFmtData() },
    ]);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT',
      'Expected WAV_FORMAT for missing data chunk'
    );
  });

  // W4 — data chunk with odd byte count
  it('W4: rejects data chunk with odd byte count', () => {
    // Build a 3-byte data chunk — odd, so PCM16 is invalid
    // We must manually construct this because buildRawWav pads to even —
    // here we need the *declared* size to be odd.  Build raw bytes manually.
    const fmtData  = validFmtData();
    const oddData  = new Uint8Array(3); // 3 bytes declared (odd)
    // Compute RIFF payload: 4 + (8+16) + (8+4)  [data declared 3, padded to 4]
    // But we set RIFF size such that the file is consistent with 3-byte data
    // and 1 padding byte.  The parseWav check fires on declared odd size.
    const riffPayload = 4 + 8 + 16 + 8 + 3 + 1; // 4=WAVE, 24=fmt , 12=data+3+pad
    const totalLen = 8 + riffPayload;
    const buf = new ArrayBuffer(totalLen);
    const dv  = new DataView(buf);
    const u8  = new Uint8Array(buf);
    writeFourCC(dv, 0, 'RIFF');
    dv.setUint32(4, riffPayload, true);
    writeFourCC(dv, 8, 'WAVE');
    writeFourCC(dv, 12, 'fmt ');
    dv.setUint32(16, 16, true);
    u8.set(fmtData, 20);
    writeFourCC(dv, 36, 'data');
    dv.setUint32(40, 3, true); // ODD declared size
    // 3 data bytes already zero; 1 pad byte zero
    assert.throws(
      () => decode(u8),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT',
      'Expected WAV_FORMAT for odd data chunk size'
    );
  });

  // W5 — data chunk sample count exceeds MAX_SAMPLES
  it('W5: rejects data chunk that would exceed MAX_SAMPLES', () => {
    // Declare a data chunk with MAX_SAMPLES + 2 samples (2 extra bytes)
    // We don't need to allocate actual sample data — we just need parseWav
    // to reach the MAX_SAMPLES guard.  Build a header-only WAV with a data
    // chunk whose declared size exceeds the limit.
    const excessSamples = MAX_SAMPLES + 2;
    const excessDataBytes = excessSamples * BYTES_PER_SAMPLE;
    // The total buffer size would be enormous; instead, build a buffer that
    // is exactly 44 bytes but declares a large RIFF and data size.
    // parseWav validates the declared data chunk fits within the buffer before
    // reading samples — so we need the declared size to actually fit in our buffer
    // to reach the MAX_SAMPLES guard rather than the bounds guard.
    // Strategy: create an actual large buffer.  MAX_SAMPLES+2 = 1_019_522 samples
    // = 2_039_044 data bytes + 44 header = 2_039_088 bytes total.
    // That is within MAX_ACCEPTED_WAV_BYTES (2_043_180), so it passes the file-size
    // check, reaches parseWav, and then hits MAX_SAMPLES guard.
    const totalBytes = 44 + excessDataBytes;
    const buf = new ArrayBuffer(totalBytes);
    const dv  = new DataView(buf);
    const u8  = new Uint8Array(buf);
    writeFourCC(dv, 0, 'RIFF');
    dv.setUint32(4, 36 + excessDataBytes, true);
    writeFourCC(dv, 8, 'WAVE');
    writeFourCC(dv, 12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, AUDIO_FORMAT_PCM, true);
    dv.setUint16(22, CHANNELS, true);
    dv.setUint32(24, SAMPLE_RATE, true);
    dv.setUint32(28, BYTE_RATE, true);
    dv.setUint16(32, BLOCK_ALIGN, true);
    dv.setUint16(34, BIT_DEPTH, true);
    writeFourCC(dv, 36, 'data');
    dv.setUint32(40, excessDataBytes, true);
    // Sample data is all zeros (silence) — that's fine; guard fires on count
    assert.throws(
      () => decode(u8),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT',
      'Expected WAV_FORMAT for data chunk exceeding MAX_SAMPLES'
    );
  });

  // W6 — file size exceeds MAX_ACCEPTED_WAV_BYTES
  it('W6: rejects a file exceeding MAX_ACCEPTED_WAV_BYTES', () => {
    // The decode() size guard fires before parseWav.
    // Build a Uint8Array of exactly MAX_ACCEPTED_WAV_BYTES + 1.
    const oversized = new Uint8Array(MAX_ACCEPTED_WAV_BYTES + 1);
    // First four bytes say 'RIFF' so it would not fail on FourCC before the size check.
    // The size guard happens first in decode(), so content doesn't matter.
    assert.throws(
      () => decode(oversized),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT',
      'Expected WAV_FORMAT for file exceeding MAX_ACCEPTED_WAV_BYTES'
    );
  });

  // W7 — chunk header truncated / extends past buffer end
  it('W7: rejects WAV where a chunk header extends past end of buffer', () => {
    // Build a valid fmt  chunk, then a 'data' FourCC with a size field that
    // claims more bytes than are present.
    // We truncate the buffer just after the 'data' FourCC and size field,
    // but the declared size exceeds what remains.
    const fmtData = validFmtData();
    // declare a data chunk of 100 bytes, but only provide 4 bytes of data
    const declaredDataSize = 100;
    const actualDataBytes  = 4; // less than declared
    // RIFF payload: 4 + 24 + (8 + actualDataBytes) — but we set RIFF to match actual
    const riffPayload = 4 + (8 + 16) + (8 + actualDataBytes);
    const totalLen = 8 + riffPayload;
    const buf = new ArrayBuffer(totalLen);
    const dv  = new DataView(buf);
    const u8  = new Uint8Array(buf);
    writeFourCC(dv, 0, 'RIFF');
    dv.setUint32(4, riffPayload, true);
    writeFourCC(dv, 8, 'WAVE');
    writeFourCC(dv, 12, 'fmt ');
    dv.setUint32(16, 16, true);
    u8.set(fmtData, 20);
    writeFourCC(dv, 36, 'data');
    // Write the *declared* size as 100 even though only 4 bytes follow
    dv.setUint32(40, declaredDataSize, true);
    // 4 actual data bytes are zero
    // parseWav will find chunk 'data' declaring 100 bytes but only 4+8-4=8 left -> error
    assert.throws(
      () => decode(u8),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT',
      'Expected WAV_FORMAT for truncated chunk (declared size beyond buffer)'
    );
  });

  it('W8: rejects an incomplete sub-chunk header', () => {
    const original = buildRawWav([{ id: 'fmt ', data: validFmtData() }]);
    const wav = new Uint8Array(original.length + 4);
    wav.set(original);
    const view = new DataView(wav.buffer);
    view.setUint32(4, wav.length - 8, true);
    writeFourCC(view, original.length, 'data'); // Missing four-byte size field.
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT'
    );
  });

  it('W9: rejects an inconsistent RIFF declared size', () => {
    const wav = buildRawWav([
      { id: 'fmt ', data: validFmtData() },
      { id: 'data', data: minDataBytes() },
    ]);
    new DataView(wav.buffer).setUint32(4, wav.length - 6, true);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT'
    );
  });

  it('W10: rejects duplicate data chunks', () => {
    const wav = buildRawWav([
      { id: 'fmt ', data: validFmtData() },
      { id: 'data', data: minDataBytes() },
      { id: 'data', data: minDataBytes() },
    ]);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT'
    );
  });

});

// ============================================================================
// TEST SUITE 2 — Decoder frame guards (synthesized valid-profile signal)
// ============================================================================
describe('Rejection: decoder frame guards (version, length, truncation)', () => {

  // F1 — version byte != 0x01 → UNSUPPORTED_VERSION
  it('F1: rejects a frame with version byte 0x02 (UNSUPPORTED_VERSION)', () => {
    // Frame: version=0x02, length=0x0001, payload='A', CRC computed for these bytes.
    // CRC-16/CCITT-FALSE([0x02, 0x00, 0x01, 0x41]):
    // We use the same in-JS crc16 but import it directly — this test is checking
    // the decoder's version guard, not the CRC implementation.
    // To avoid importing crc16 (which would couple this to production code),
    // we provide a deliberately wrong CRC; the version guard fires first so CRC
    // is never evaluated.
    const frameBytes = Uint8Array.of(
      0x02,        // version ≠ 0x01
      0x00, 0x01,  // length = 1
      0x41,        // payload 'A'
      0x00, 0x00   // wrong CRC (version guard fires before CRC check)
    );
    const wav = synthesizeWav(frameBytes);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'UNSUPPORTED_VERSION',
      'Expected UNSUPPORTED_VERSION for version byte 0x02'
    );
  });

  // F2 — declared length = 0 → INVALID_LENGTH
  it('F2: rejects a frame declaring length 0 (INVALID_LENGTH)', () => {
    // version=0x01, length=0x0000 (invalid: min is 1)
    // CRC guard never reached; INVALID_LENGTH fires on length check.
    const frameBytes = Uint8Array.of(
      0x01,        // version
      0x00, 0x00,  // length = 0 (invalid)
      0x00, 0x00   // CRC placeholder (not reached)
    );
    const wav = synthesizeWav(frameBytes);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'INVALID_LENGTH',
      'Expected INVALID_LENGTH for declared length 0'
    );
  });

  // F3 — declared length = 257 → INVALID_LENGTH
  it('F3: rejects a frame declaring length 257 (INVALID_LENGTH)', () => {
    // version=0x01, length=0x0101 (257, big-endian uint16)
    // 0x0101 as big-endian: high byte=0x01, low byte=0x01 → value=257
    const frameBytes = Uint8Array.of(
      0x01,        // version
      0x01, 0x01,  // length = 257 (invalid: max is 256)
      0x00, 0x00   // CRC placeholder (not reached)
    );
    const wav = synthesizeWav(frameBytes);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'INVALID_LENGTH',
      'Expected INVALID_LENGTH for declared length 257'
    );
  });

  // F4 — truncated frame: valid preamble/sync/version/length, but audio ends
  //       before enough samples for payload + CRC → TRUNCATED
  it('F4: rejects a frame truncated after version+length (TRUNCATED)', () => {
    // Synthesize: version=0x01, length=0x0008 (8 bytes expected), but we only
    // include the version(1) + length(2) bytes in the WAV — no payload or CRC symbols.
    // The decoder reads version and length successfully, then checks if enough
    // samples remain for 8 payload bytes + 2 CRC bytes = 80 symbols.
    // Since synthesizeWav emits silence (zero-energy) extra symbols, the decoder
    // hits the truncation guard (sample count check) before trying to read them.
    //
    // version(1) + length(2) = 3 bytes = 24 symbols included.
    // The helper pads the 60 defined symbols to the minimum 84 scan symbols.
    // Samples = 84 * 480 = 40320; only version/length tones are read before
    // the required-length check, so padding does not cause signal rejection.
    // Decoder needs lockOffset + (24 + (8+2)*8 - 1)*480 + 480 samples,
    // where lockOffset = (20+16)*480 = 17280.
    // symbolsNeeded = (8+2)*8 = 80.  lastSampleNeeded = 17280 + (24+80-1)*480 + 480
    //               = 17280 + 103*480 + 480 = 17280 + 49440 + 480 = 67200.
    // dataSamples = 40320 < 67200 → TRUNCATED.
    const frameBytes = Uint8Array.of(
      0x01,        // version
      0x00, 0x08,  // length = 8
      // No payload or CRC bytes — frame is intentionally cut short
    );
    const wav = synthesizeWav(frameBytes, 0);
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError && e.code === 'TRUNCATED',
      'Expected TRUNCATED for frame cut short after version+length'
    );
  });

  it('F5: rejects CRC-valid non-printable payload bytes (INVALID_PAYLOAD)', () => {
    // Independent bit-by-bit CRC reference gives 0xD164 for [01,00,01,01].
    // A correct checksum ensures this reaches printable-ASCII validation.
    const frameBytes = Uint8Array.of(0x01, 0x00, 0x01, 0x01, 0xD1, 0x64);
    assert.throws(
      () => decode(synthesizeWav(frameBytes)),
      (e: unknown) => e instanceof CodecError && e.code === 'INVALID_PAYLOAD'
    );
  });

});
