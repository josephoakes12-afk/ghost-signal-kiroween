// Task 3.11: Dominant-tone fraction gate
// A payload symbol is replaced with seeded broadband noise.
// Broadband noise has a very low dominant-bin fraction (~1/N ≈ 0.002),
// well below MIN_TONE_DOMINANCE = 0.5.
// The decoder must reject via SIGNAL_REJECTED or CHECKSUM_MISMATCH.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode, CodecError } from '../src/audio/index.js';
import {
  PREAMBLE_SYMBOLS,
  SYNC_WORD_BITS,
  SAMPLES_PER_SYMBOL,
} from '../src/audio/constants.js';

const BYTES_PER_SAMPLE = 2;

// Simple LCG — same seed as reject-silence.test.ts for consistency
function lcgNoiseSamples(numSamples: number): Int16Array {
  let state = 0xDEADBEEF >>> 0;
  const out = new Int16Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    state = Math.imul(state, 1664525) + 1013904223;
    state >>>= 0;
    out[i] = (state & 0xFFFF) - 32768;
  }
  return out;
}

describe('Dominant-tone fraction gate (noise in payload symbol)', () => {
  it('rejects a WAV where one payload symbol is replaced with broadband noise', () => {
    const phrase = 'NOISE TEST';
    const wav    = encode(phrase);

    // First payload bit symbol index within the sample data:
    // preamble(20) + sync(16) + version(8) + length(16) + payload-bit-0(0) = 60
    const symbolIndex = PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (1 + 2) * 8; // = 60
    const dataStart   = 44; // 44-byte WAV header
    const byteOffset  = dataStart + symbolIndex * SAMPLES_PER_SYMBOL * BYTES_PER_SAMPLE;

    const corrupted = new Uint8Array(wav);
    const cv        = new DataView(corrupted.buffer, corrupted.byteOffset, corrupted.byteLength);

    const noisy = lcgNoiseSamples(SAMPLES_PER_SYMBOL);
    for (let i = 0; i < SAMPLES_PER_SYMBOL; i++) {
      cv.setInt16(byteOffset + i * BYTES_PER_SAMPLE, noisy[i]!, true);
    }
    // Leave CRC unchanged (now incorrect due to bit flip)

    assert.throws(
      () => decode(corrupted),
      (e: unknown) => e instanceof CodecError &&
             (e.code === 'SIGNAL_REJECTED' || e.code === 'CHECKSUM_MISMATCH'),
      'Expected SIGNAL_REJECTED or CHECKSUM_MISMATCH for noise-replaced symbol'
    );
  });
});
