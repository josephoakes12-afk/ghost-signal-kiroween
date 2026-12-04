// REQ-CHECK-08 + REQ-CHECK-09: Reject out-of-range payloads and non-ASCII input
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encode, CodecError } from '../src/audio/index.js';

describe('Rejection: out-of-range and non-ASCII encoder inputs', () => {
  it('rejects empty string', () => {
    assert.throws(
      () => encode(''),
      (e: unknown) => e instanceof CodecError && e.code === 'INVALID_INPUT'
    );
  });

  it('rejects 257-byte string', () => {
    const s = 'A'.repeat(257);
    assert.throws(
      () => encode(s),
      (e: unknown) => e instanceof CodecError && e.code === 'INVALID_INPUT'
    );
  });

  it('rejects string containing non-printable byte 0x01', () => {
    const s = 'Hello\x01World';
    assert.throws(
      () => encode(s),
      (e: unknown) => e instanceof CodecError && e.code === 'INVALID_INPUT'
    );
  });

  it('rejects string containing multi-byte UTF-8 character é (U+00E9)', () => {
    const s = 'café';
    assert.throws(
      () => encode(s),
      (e: unknown) => e instanceof CodecError && e.code === 'INVALID_INPUT'
    );
  });

  it('accepts minimum 1-byte string', () => {
    assert.doesNotThrow(() => encode('A'));
  });

  it('accepts maximum 256-byte string', () => {
    const s = 'A'.repeat(256);
    assert.doesNotThrow(() => encode(s));
  });
});
