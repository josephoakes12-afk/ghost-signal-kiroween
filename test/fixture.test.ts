// REQ-CHECK-03: Independent fixture decode
// The fixture WAV was synthesised from fixed frame bytes without calling the
// production encoder or CRC function.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decode } from '../src/audio/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

describe('Independent fixture', () => {
  it('decodes hello-world.wav to "Hi"', () => {
    // Compiled tests run from dist/test; always read the reusable source fixture,
    // never an ignored copy left under dist/src by an earlier build.
    const fixturePath = resolve(__dirname, '..', '..', 'src', 'audio', 'fixtures', 'hello-world.wav');
    const buf = readFileSync(fixturePath);
    const wav = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const result = decode(wav);
    assert.strictEqual(result, 'Hi');
  });
});
