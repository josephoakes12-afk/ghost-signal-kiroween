// REQ-CHECK-01: In-process round-trip encode -> decode
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode } from '../src/audio/index.js';

const payloads = [
  'THE STATION IS EMPTY',
  'Hello, World!',
  ' ~',                                                       // boundary characters
  'A',                                                        // minimum length
  'A'.repeat(32) + 'B'.repeat(32) + 'C'.repeat(32) +        // 256-byte max
    'D'.repeat(32) + 'E'.repeat(32) + 'F'.repeat(32) +
    'G'.repeat(32) + 'H'.repeat(32),
];

describe('Round-trip encode/decode (in-process)', () => {
  for (const payload of payloads) {
    it(`encodes and decodes "${payload.length > 40 ? payload.slice(0, 40) + '...' : payload}" (${payload.length} bytes)`, () => {
      const wav    = encode(payload);
      const result = decode(wav);
      assert.strictEqual(result, payload);
    });
  }
});
