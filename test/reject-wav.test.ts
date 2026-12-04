// REQ-CHECK-05: Rejection of invalid/unsupported WAV inputs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decode, CodecError } from '../src/audio/index.js';

// Helper: build a minimal valid 44-byte RIFF/WAVE header with N silent samples
function makeValidWav(numSamples: number, override?: (dv: DataView) => void): Uint8Array {
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv  = new DataView(buf);
  function cc(off: number, s: string) { for (let i=0;i<4;i++) dv.setUint8(off+i, s.charCodeAt(i)); }
  cc(0,  'RIFF'); dv.setUint32(4,  36 + dataBytes, true);
  cc(8,  'WAVE'); cc(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 0x0001, true); // audioFormat PCM
  dv.setUint16(22, 1,      true); // channels
  dv.setUint32(24, 48000,  true); // sampleRate
  dv.setUint32(28, 96000,  true); // byteRate
  dv.setUint16(32, 2,      true); // blockAlign
  dv.setUint16(34, 16,     true); // bitsPerSample
  cc(36, 'data'); dv.setUint32(40, dataBytes, true);
  // samples left zero (silence)
  if (override) override(dv);
  return new Uint8Array(buf);
}

describe('Rejection: invalid WAV inputs', () => {
  it('rejects a 4-byte buffer (too short)', () => {
    const buf = new Uint8Array([0x52, 0x49, 0x46, 0x46]); // 'RIFF' only
    assert.throws(() => decode(buf), (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT');
  });

  it('rejects wrong RIFF FourCC', () => {
    // Replace 'RIFF' with 'XXXX'
    const wav = makeValidWav(100);
    wav[0] = 0x58; wav[1] = 0x58; wav[2] = 0x58; wav[3] = 0x58;
    assert.throws(() => decode(wav), (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT');
  });

  it('rejects IEEE float audio format (0x0003)', () => {
    const wav = makeValidWav(100, (dv) => {
      dv.setUint16(20, 0x0003, true); // IEEE float
      // Fix byteRate to avoid a different error first
    });
    assert.throws(() => decode(wav), (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT');
  });

  it('rejects wrong sample rate (44100 instead of 48000)', () => {
    const wav = makeValidWav(100, (dv) => {
      dv.setUint32(24, 44100, true);  // wrong sample rate
      dv.setUint32(28, 88200, true);  // corresponding byteRate
    });
    assert.throws(() => decode(wav), (e: unknown) => e instanceof CodecError && e.code === 'WAV_FORMAT');
  });
});
