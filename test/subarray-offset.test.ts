// Task 3.10: DataView alignment — decode a valid signal from a Uint8Array
// with a non-zero byteOffset.  Asserts the exact payload is recovered.
// A silence-only test would not prove correct sample reads at the offset.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from '../src/audio/index.js';

describe('Subarray byteOffset alignment', () => {
  it('decodes a valid signal from a Uint8Array with byteOffset = 1', () => {
    const phrase = 'Hi';
    const wav    = encode(phrase); // correct Ghost Signal v1 WAV

    // Allocate a buffer with 1 extra padding byte at the start.
    // The WAV bytes begin at offset 1 within this buffer.
    const padded = new ArrayBuffer(1 + wav.byteLength);
    const view   = new Uint8Array(padded);
    view.set(wav, 1); // place WAV starting at byte 1

    // Pass a Uint8Array with byteOffset = 1
    const sub = new Uint8Array(padded, 1, wav.byteLength);
    assert.strictEqual(sub.byteOffset, 1, 'precondition: byteOffset is 1');

    const result = decode(sub);
    assert.strictEqual(result, phrase);
  });

  it('also works with byteOffset = 0 (baseline)', () => {
    const phrase = 'Hi';
    const wav    = encode(phrase);
    assert.strictEqual(decode(wav), phrase);
  });
});
