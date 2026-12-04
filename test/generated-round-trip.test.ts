// REQ-CHECK-01b: Bounded deterministic generated-message round-trip set
// 32 messages seeded from a fixed LCG; lengths include 1 and 256.
// Generation is completely independent of codec internals: only the printable
// ASCII character set (0x20–0x7E, 95 chars) and a fixed LCG seed are used.
// The codec under test is encode/decode from src/audio/index.ts.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode } from '../src/audio/index.js';

// ---------------------------------------------------------------------------
// Deterministic linear congruential generator, 32-bit unsigned
// Seed is fixed; two runs of this module produce identical message lists.
// ---------------------------------------------------------------------------
class Lcg {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    // Fixed full-period 32-bit LCG parameters.
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return this.state;
  }
  /** Return a number in [0, n) */
  nextInt(n: number): number {
    return (this.next() >>> 0) % n;
  }
}

// ---------------------------------------------------------------------------
// Build 32 messages
// ---------------------------------------------------------------------------
const PRINTABLE = Array.from({ length: 0x7f - 0x20 }, (_, i) =>
  String.fromCharCode(0x20 + i)
); // 95 printable ASCII characters

const SEED = 0xC0DEC0FE;

function generateMessages(): string[] {
  const rng = new Lcg(SEED);
  const msgs: string[] = [];

  // Message 0: length 1 (minimum)
  msgs.push(PRINTABLE[rng.nextInt(PRINTABLE.length)]!);

  // Messages 1–30: lengths 2–255, seeded
  for (let i = 0; i < 30; i++) {
    // Vary lengths throughout the supported non-boundary range.
    const len = 2 + rng.nextInt(254); // 2..255 inclusive
    let s = '';
    for (let j = 0; j < len; j++) {
      s += PRINTABLE[rng.nextInt(PRINTABLE.length)]!;
    }
    msgs.push(s);
  }

  // Message 31: length 256 (maximum)
  let maxMsg = '';
  for (let j = 0; j < 256; j++) {
    maxMsg += PRINTABLE[rng.nextInt(PRINTABLE.length)]!;
  }
  msgs.push(maxMsg);

  return msgs;
}

const MESSAGES = generateMessages();

// Verify that both length extremes are included
assert.strictEqual(MESSAGES[0]!.length,  1,   'first message must be length 1');
assert.strictEqual(MESSAGES[31]!.length, 256,  'last message must be length 256');
assert.strictEqual(MESSAGES.length,      32,   'must have exactly 32 messages');

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('Generated deterministic round-trip (32 seeded messages)', () => {
  for (let i = 0; i < MESSAGES.length; i++) {
    const msg = MESSAGES[i]!;
    const label = msg.length <= 24
      ? JSON.stringify(msg)
      : `"${msg.slice(0, 12)}…${msg.slice(-4)}"`;
    it(`message ${i.toString().padStart(2, '0')} — ${msg.length} byte(s): ${label}`, () => {
      const wav    = encode(msg);
      const result = decode(wav);
      assert.strictEqual(result, msg, `round-trip mismatch for message index ${i}`);
    });
  }
});
