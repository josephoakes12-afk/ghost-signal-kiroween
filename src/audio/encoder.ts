// Ghost Signal audio codec — encoder
// encode(text: string): Uint8Array
// Produces a RIFF/PCM WAV byte stream carrying the payload in FSK tones.
// Browser-safe; no Node.js imports.

import { CodecError } from './error.js';
import { crc16 } from './crc.js';
import { buildWavHeader } from './wav.js';
import {
  BIT_DEPTH,
  FREQ_ONE,
  FREQ_ZERO,
  MAX_PAYLOAD_BYTES,
  MAX_TOTAL_SYMBOLS,
  MIN_PAYLOAD_BYTES,
  PREAMBLE_PATTERN,
  PREAMBLE_SYMBOLS,
  SAMPLE_RATE,
  SAMPLES_PER_SYMBOL,
  SYNC_WORD,
  SYNC_WORD_BITS,
  VERSION_BYTE,
} from './constants.js';

const BYTES_PER_SAMPLE = BIT_DEPTH / 8; // 2
const AMPLITUDE = 16383;
const TWO_PI    = 2 * Math.PI;

// Each symbol restarts at phase zero. These private PCM blocks are identical
// wherever their bit appears and are copied into each independently owned WAV.
function toneSamples(frequency: number): Uint8Array {
  const block = new Uint8Array(SAMPLES_PER_SYMBOL * BYTES_PER_SAMPLE);
  const samples = new DataView(block.buffer);
  for (let i = 0; i < SAMPLES_PER_SYMBOL; i++) {
    const value = Math.round(AMPLITUDE * Math.sin(TWO_PI * frequency * i / SAMPLE_RATE));
    samples.setInt16(i * BYTES_PER_SAMPLE, value, true);
  }
  return block;
}
const SYMBOL_PCM = [toneSamples(FREQ_ZERO), toneSamples(FREQ_ONE)] as const;

/**
 * Encode `text` (1–256 printable ASCII bytes) into a Ghost Signal v1 PCM WAV.
 * Returns the complete WAV file as a Uint8Array.
 * Throws CodecError('INVALID_INPUT') if the text is out of range.
 */
export function encode(text: string): Uint8Array {
  // --- Validate input ---
  if (text.length < MIN_PAYLOAD_BYTES || text.length > MAX_PAYLOAD_BYTES) {
    throw new CodecError(
      `Payload length ${text.length} is outside 1–256`,
      'INVALID_INPUT'
    );
  }
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if (cp < 0x20 || cp > 0x7e) {
      throw new CodecError(
        `Character at index ${i} (code point 0x${cp.toString(16)}) is not printable ASCII (0x20–0x7E)`,
        'INVALID_INPUT'
      );
    }
  }

  // --- Build frame bytes ---
  const payloadLen  = text.length;
  const lengthHigh  = (payloadLen >>> 8) & 0xff;
  const lengthLow   = payloadLen & 0xff;

  // Full frame bytes: version(1) + length(2) + payload(N) + CRC(2)
  const frameBytes = new Uint8Array(1 + 2 + payloadLen + 2);
  frameBytes[0] = VERSION_BYTE;
  frameBytes[1] = lengthHigh;
  frameBytes[2] = lengthLow;
  for (let i = 0; i < payloadLen; i++) {
    frameBytes[3 + i] = text.charCodeAt(i);
  }
  const checksum = crc16(frameBytes.subarray(0, 3 + payloadLen));
  frameBytes[3 + payloadLen]     = (checksum >>> 8) & 0xff; // CRC MSB
  frameBytes[3 + payloadLen + 1] = checksum & 0xff;         // CRC LSB

  // --- Build bit array ---
  const bits: (0 | 1)[] = [];

  // Preamble: 20 alternating symbols
  for (let i = 0; i < PREAMBLE_SYMBOLS; i++) {
    bits.push(PREAMBLE_PATTERN[i]!);
  }

  // Sync word: SYNC_WORD_BITS bits, MSB first
  for (let i = SYNC_WORD_BITS - 1; i >= 0; i--) {
    bits.push(((SYNC_WORD >>> i) & 1) as 0 | 1);
  }

  // Frame bytes, each MSB first
  for (let b = 0; b < frameBytes.length; b++) {
    for (let i = 7; i >= 0; i--) {
      bits.push(((frameBytes[b]! >>> i) & 1) as 0 | 1);
    }
  }

  // Sanity check
  if (bits.length > MAX_TOTAL_SYMBOLS) {
    throw new CodecError(
      `Internal: bit count ${bits.length} exceeds MAX_TOTAL_SYMBOLS ${MAX_TOTAL_SYMBOLS}`,
      'INVALID_INPUT'
    );
  }

  // --- Assemble WAV directly from the two canonical symbol blocks ---
  const sampleCount = bits.length * SAMPLES_PER_SYMBOL;
  const header  = buildWavHeader(sampleCount);
  const wavBuf  = new Uint8Array(header.length + sampleCount * BYTES_PER_SAMPLE);
  wavBuf.set(header, 0);
  let offset = header.length;
  for (const bit of bits) {
    const block = SYMBOL_PCM[bit];
    wavBuf.set(block, offset);
    offset += block.length;
  }

  return wavBuf;
}
