// REQ-CHECK-07: Rejection of a WAV with one corrupted payload symbol
// All 480 samples of one payload-region symbol are replaced with the opposite
// valid tone.  The original (now-wrong) CRC is left unchanged.
// The decoder must reject the result.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode, CodecError } from '../src/audio/index.js';
import {
  PREAMBLE_SYMBOLS,
  SYNC_WORD_BITS,
  SAMPLES_PER_SYMBOL,
  SAMPLE_RATE,
  FREQ_ZERO,
  FREQ_ONE,
} from '../src/audio/constants.js';

const TWO_PI    = 2 * Math.PI;
const AMPLITUDE = 16383;
const BPSample  = 2; // bytes per sample

describe('Rejection: corrupted payload symbol', () => {
  it('rejects a WAV where one payload symbol is replaced with the opposite tone', () => {
    const phrase = 'CORRUPT TEST';
    const wav    = encode(phrase);

    // WAV header is 44 bytes; data region starts at offset 44.
    // The first payload byte starts after preamble + sync + version(1) + length(2) symbols.
    // Symbol index within the data region:
    const payloadStart = PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (1 + 2) * 8; // version + length
    // We corrupt the first bit of the first payload byte.
    const targetSymbol = payloadStart;

    const dataStart    = 44; // standard 44-byte WAV header
    const byteOffset   = dataStart + targetSymbol * SAMPLES_PER_SYMBOL * BPSample;

    // Read what tone is currently there to determine what to replace it with
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    // Sample the middle of the symbol window to determine current tone
    // (not decoding — just inspecting to choose opposite)
    // We simply compute: what bit does the first payload byte's MSB encode?
    // Instead of decoding, we just write BOTH possible opposite tones and assert rejection.
    // For correctness, derive what the encoder put there:
    const payloadByte0 = phrase.charCodeAt(0); // 'C' = 0x43
    const msb = (payloadByte0 >>> 7) & 1;      // MSB of first payload byte
    const currentFreq  = msb === 1 ? FREQ_ONE : FREQ_ZERO;
    const oppositeFreq = msb === 1 ? FREQ_ZERO : FREQ_ONE;

    // Replace all 480 samples of this symbol with the opposite tone
    const corrupted = new Uint8Array(wav);
    const cv = new DataView(corrupted.buffer, corrupted.byteOffset, corrupted.byteLength);
    for (let i = 0; i < SAMPLES_PER_SYMBOL; i++) {
      const value = Math.round(AMPLITUDE * Math.sin(TWO_PI * oppositeFreq * i / SAMPLE_RATE));
      cv.setInt16(byteOffset + i * BPSample, value, true);
    }
    // CRC is left at the original (wrong) value.

    assert.throws(
      () => decode(corrupted),
      (e: unknown) => e instanceof CodecError &&
             (e.code === 'CHECKSUM_MISMATCH' || e.code === 'SIGNAL_REJECTED')
    );
    // Confirm the original is still valid
    assert.strictEqual(decode(wav), phrase);

    void currentFreq; // referenced to avoid unused-variable warning
  });
});
