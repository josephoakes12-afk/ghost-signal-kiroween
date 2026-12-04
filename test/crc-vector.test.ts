// REQ-CHECK-04: CRC-16/CCITT-FALSE test vector
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { crc16 } from '../src/audio/index.js';

describe('CRC-16/CCITT-FALSE', () => {
  it('known vector: ASCII "123456789" -> 0x29B1', () => {
    const input = Uint8Array.of(49, 50, 51, 52, 53, 54, 55, 56, 57); // '1'..'9'
    assert.strictEqual(crc16(input), 0x29B1);
  });

  it('one-byte mutation produces a different CRC', () => {
    const input   = Uint8Array.of(49, 50, 51, 52, 53, 54, 55, 56, 57);
    const mutated = Uint8Array.of(49, 50, 51, 52, 53, 54, 55, 56, 58); // last byte changed
    assert.notStrictEqual(crc16(mutated), 0x29B1);
  });

  it('fixture frame CRC: [0x01,0x00,0x02,0x48,0x69] -> 0xACD7', () => {
    // Independent cross-check of the fixture CRC value
    const input = Uint8Array.of(0x01, 0x00, 0x02, 0x48, 0x69);
    assert.strictEqual(crc16(input), 0xACD7);
  });
});
