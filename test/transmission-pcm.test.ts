// Integration Assistant-authored checks of the production motion controller's sample boundary.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode } from '../src/audio/encoder.js';
import { parseWav } from '../src/audio/wav.js';
import { SAMPLE_RATE } from '../src/audio/constants.js';
import { readTransmission, sampleWaveformPath, TransmissionRecording } from '../web/src/transmission.js';

test('transmission PCM and duration come from the actual validated WAV data', () => {
  const bytes = encode('ABC ABC');
  const parsed = parseWav(bytes);
  const data = readTransmission(bytes, 'ABC ABC');
  assert.equal(data.ciphertext, 'ABC ABC');
  assert.equal(data.samples.length, parsed.dataSamples);
  assert.equal(data.durationMs, parsed.dataSamples / SAMPLE_RATE * 1000);
  const source = new DataView(bytes.buffer, bytes.byteOffset + parsed.dataOffset, parsed.dataSamples * 2);
  for (const i of [0, 1, 17, 480, parsed.dataSamples - 1]) {
    assert.equal(data.samples[i], Math.fround(source.getInt16(i * 2, true) / 32768));
  }
});

test('transmission rejects text that does not decode from this packet', () => {
  assert.throws(() => readTransmission(encode('ABC'), 'XYZ'), /does not match/);
  assert.equal(readTransmission(encode('XYZ'), 'XYZ').ciphertext, 'XYZ');
});

test('reception and reveal reuse the same validated recording and keep checking its ciphertext', () => {
  const bytes = encode('SAME SIGNAL');
  const recording = new TransmissionRecording(bytes);
  bytes.fill(0);
  const reception = readTransmission(recording, 'SAME SIGNAL');
  assert.deepEqual(reception.samples, readTransmission(encode('SAME SIGNAL'), 'SAME SIGNAL').samples);
  assert.strictEqual(readTransmission(recording, 'SAME SIGNAL').samples, reception.samples);
  assert.throws(() => readTransmission(recording, 'WRONG'), /does not match/);
});

test('a valid container with silent samples cannot produce animated ciphertext', () => {
  const bytes = encode('ABC');
  const { dataOffset } = parseWav(bytes);
  bytes.fill(0, dataOffset);
  assert.throws(() => readTransmission(bytes, 'ABC'));
  assert.throws(() => readTransmission(new Uint8Array(44), 'ABC'));
});

test('nonzero byte offsets are respected and later caller mutation cannot change PCM', () => {
  const encoded = encode('ANOTHER SIGNAL');
  const padded = new Uint8Array(encoded.length + 37);
  padded.set(encoded, 19);
  const subarray = padded.subarray(19, 19 + encoded.length);
  const normal = readTransmission(encoded, 'ANOTHER SIGNAL');
  const actual = readTransmission(subarray, 'ANOTHER SIGNAL');
  assert.deepEqual(actual, normal);
  subarray.fill(0);
  assert.deepEqual(actual.samples, normal.samples);
});

test('waveform coordinates are derived from the supplied sample amplitudes', () => {
  assert.equal(sampleWaveformPath(new Float32Array([0, 1, -1, 0]), 300, 100, 4),
    'M 0.00 50.00 L 100.00 10.00 L 200.00 90.00 L 300.00 50.00');
  const first = readTransmission(encode('AAAA AAAA'), 'AAAA AAAA');
  const second = readTransmission(encode('BBBB BBBB'), 'BBBB BBBB');
  assert.notEqual(sampleWaveformPath(first.samples), sampleWaveformPath(second.samples));
});

test('waveform preview bounds prevent empty paths and unbounded point creation', () => {
  for (const args of [
    [new Float32Array(), 640, 120, 720],
    [new Float32Array([0]), 0, 120, 720],
    [new Float32Array([0]), 640, Infinity, 720],
    [new Float32Array([0]), 640, 120, 1],
    [new Float32Array([0]), 640, 120, 2049],
  ] as const) {
    assert.throws(() => sampleWaveformPath(args[0], args[1], args[2], args[3]), /Invalid waveform/);
  }
});
