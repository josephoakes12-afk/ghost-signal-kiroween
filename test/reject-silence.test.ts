// REQ-CHECK-06: Rejection of silence and seeded broadband noise
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decode, CodecError } from '../src/audio/index.js';
import { MAX_SAMPLES, SAMPLE_RATE, SAMPLES_PER_SYMBOL, MIN_FRAME_SYMBOLS } from '../src/audio/index.js';

// Re-export constants we need
import { CODEC_PROFILE } from '../src/audio/index.js';

// Build a valid Ghost Signal v1 WAV header + N samples of specified content
function buildProfileWav(numSamples: number, fillSamples: (dv: DataView) => void): Uint8Array {
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv  = new DataView(buf);
  function cc(off: number, s: string) { for (let i=0;i<4;i++) dv.setUint8(off+i, s.charCodeAt(i)); }
  cc(0,  'RIFF'); dv.setUint32(4,  36 + dataBytes, true);
  cc(8,  'WAVE'); cc(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 0x0001, true);
  dv.setUint16(22, 1,      true);
  dv.setUint32(24, 48000,  true);
  dv.setUint32(28, 96000,  true);
  dv.setUint16(32, 2,      true);
  dv.setUint16(34, 16,     true);
  cc(36, 'data'); dv.setUint32(40, dataBytes, true);
  fillSamples(dv);
  return new Uint8Array(buf);
}

// Simple LCG for deterministic pseudo-random samples (seed 0xDEADBEEF)
function lcgNoise(dv: DataView, numSamples: number): void {
  let state = 0xDEADBEEF >>> 0;
  for (let i = 0; i < numSamples; i++) {
    state = Math.imul(state, 1664525) + 1013904223;
    state >>>= 0;
    // Map to signed 16-bit: use lower 16 bits, treat as signed
    const sample = (state & 0xFFFF) - 32768;
    dv.setInt16(44 + i * 2, sample, true);
  }
}

// Use enough samples to attempt a full scan
const TEST_SAMPLES = MIN_FRAME_SYMBOLS * SAMPLES_PER_SYMBOL * 4;

describe('Rejection: silence and noise', () => {
  it('rejects a silence WAV (all-zero samples)', () => {
    // silence — fillSamples does nothing (buffer already zero)
    const wav = buildProfileWav(TEST_SAMPLES, () => {});
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError &&
             (e.code === 'SIGNAL_NOT_FOUND' || e.code === 'SIGNAL_REJECTED')
    );
  });

  it('rejects a seeded broadband-noise WAV', () => {
    const wav = buildProfileWav(TEST_SAMPLES, (dv) => lcgNoise(dv, TEST_SAMPLES));
    assert.throws(
      () => decode(wav),
      (e: unknown) => e instanceof CodecError &&
             (e.code === 'SIGNAL_NOT_FOUND' || e.code === 'SIGNAL_REJECTED')
    );
  });
});

// Re-export lcgNoise and buildProfileWav for use in other tests
export { lcgNoise, buildProfileWav };
