#!/usr/bin/env node
// Ghost Signal — independent fixture generator
// Produces src/audio/fixtures/hello-world.wav encoding payload 'Hi'.
//
// INDEPENDENCE REQUIREMENTS:
// - FRAME_BYTES is a fixed literal; no production encoder or framing function is called.
// - CRC bytes are fixed expected values from an independent reference calculation (below).
// - Bit assembly uses only bit-shifting.
// - Sample generation uses only Math.round/Math.sin and DataView.setInt16.
// - WAV header bytes are written inline; buildWavHeader() is NOT called.
// - No import from src/audio/ is permitted in this file.
//
// INDEPENDENT CRC REFERENCE for bytes [0x01, 0x00, 0x02, 0x48, 0x69]:
//   CRC-16/CCITT-FALSE: initial=0xFFFF, poly=0x1021, no reflection, no final XOR.
//
//   Verified by scripts/verify-crc.js — a standalone Node.js script in this
//   repository that re-implements the algorithm from scratch with no imports
//   from src/audio/.  Run `node scripts/verify-crc.js` to reproduce.
//   Output recorded 3 November 2026:
//     [PASS] crc16("123456789") = 0x29B1
//     [PASS] crc16([01 00 02 48 69]) = 0xACD7
//     Both CRC vectors verified independently.
//
// Cross-check: crc16([01..09 as ASCII]) == 0x29B1  (known public CRC-16/CCITT-FALSE vector)
// Verified CRC for fixture: 0xACD7

import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

// ---------------------------------------------------------------------------
// Codec constants (copied literally — do not import from src/audio/)
// ---------------------------------------------------------------------------
const SAMPLE_RATE        = 48_000;
const BIT_DEPTH          = 16;
const BYTES_PER_SAMPLE   = BIT_DEPTH / 8;   // 2
const CHANNELS           = 1;
const AUDIO_FORMAT_PCM   = 0x0001;
const FREQ_ZERO          = 1_200;
const FREQ_ONE           = 2_400;
const SAMPLES_PER_SYMBOL = 480;
const PREAMBLE_SYMBOLS   = 20;
const SYNC_WORD          = 0xF0AA;
const SYNC_WORD_BITS     = 16;
const AMPLITUDE          = 16383;
const TWO_PI             = 2 * Math.PI;

// Derived WAV header constants
const BYTE_RATE   = SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE; // 96000
const BLOCK_ALIGN = CHANNELS * BYTES_PER_SAMPLE;               // 2

// ---------------------------------------------------------------------------
// Fixed frame bytes for payload 'Hi' (0x48, 0x69)
// version=0x01, length=0x0002 (big-endian), payload=[0x48,0x69], CRC=0xACD7
// CRC verified by independent reference above — do NOT compute by calling crc16().
// ---------------------------------------------------------------------------
const FRAME_BYTES = Uint8Array.of(
  0x01,        // version
  0x00, 0x02,  // length = 2, big-endian
  0x48, 0x69,  // payload 'H', 'i'
  0xAC, 0xD7   // CRC bytes MSB first — verified 2026-11-03
);

// ---------------------------------------------------------------------------
// Build bit stream
// ---------------------------------------------------------------------------
const bits: (0 | 1)[] = [];

// Preamble: 20 alternating 0/1 symbols
for (let i = 0; i < PREAMBLE_SYMBOLS; i++) {
  bits.push((i % 2) as 0 | 1);
}

// Sync word: 16 bits MSB-first
for (let i = SYNC_WORD_BITS - 1; i >= 0; i--) {
  bits.push(((SYNC_WORD >>> i) & 1) as 0 | 1);
}

// Frame bytes: each byte MSB-first
for (let b = 0; b < FRAME_BYTES.length; b++) {
  for (let i = 7; i >= 0; i--) {
    bits.push(((FRAME_BYTES[b]! >>> i) & 1) as 0 | 1);
  }
}

// ---------------------------------------------------------------------------
// Generate samples
// ---------------------------------------------------------------------------
const sampleCount = bits.length * SAMPLES_PER_SYMBOL;
const sampleBuf   = new ArrayBuffer(sampleCount * BYTES_PER_SAMPLE);
const sampleView  = new DataView(sampleBuf);

for (let s = 0; s < bits.length; s++) {
  const freq = bits[s] === 1 ? FREQ_ONE : FREQ_ZERO;
  const base = s * SAMPLES_PER_SYMBOL * BYTES_PER_SAMPLE;
  for (let i = 0; i < SAMPLES_PER_SYMBOL; i++) {
    const value = Math.round(AMPLITUDE * Math.sin(TWO_PI * freq * i / SAMPLE_RATE));
    sampleView.setInt16(base + i * BYTES_PER_SAMPLE, value, true);
  }
}

// ---------------------------------------------------------------------------
// Build WAV header inline (do NOT call buildWavHeader)
// ---------------------------------------------------------------------------
const dataBytes = sampleCount * BYTES_PER_SAMPLE;
const headerBuf = new ArrayBuffer(44);
const hv        = new DataView(headerBuf);

function writeFourCC(dv: DataView, off: number, cc: string): void {
  for (let i = 0; i < 4; i++) dv.setUint8(off + i, cc.charCodeAt(i));
}

writeFourCC(hv, 0,  'RIFF');
hv.setUint32(4,  36 + dataBytes, true);
writeFourCC(hv, 8,  'WAVE');
writeFourCC(hv, 12, 'fmt ');
hv.setUint32(16, 16, true);
hv.setUint16(20, AUDIO_FORMAT_PCM, true);
hv.setUint16(22, CHANNELS, true);
hv.setUint32(24, SAMPLE_RATE, true);
hv.setUint32(28, BYTE_RATE, true);
hv.setUint16(32, BLOCK_ALIGN, true);
hv.setUint16(34, BIT_DEPTH, true);
writeFourCC(hv, 36, 'data');
hv.setUint32(40, dataBytes, true);

// ---------------------------------------------------------------------------
// Write output file
// ---------------------------------------------------------------------------
// This entry point runs from dist/scripts after npm run build. Write the
// checked-in fixture under the project root, outside ignored build output.
const outDir  = resolve(__dirname, '..', '..', 'src', 'audio', 'fixtures');
const outPath = resolve(outDir, 'hello-world.wav');

mkdirSync(outDir, { recursive: true });

const wavOut = new Uint8Array(44 + dataBytes);
wavOut.set(new Uint8Array(headerBuf), 0);
wavOut.set(new Uint8Array(sampleBuf), 44);

writeFileSync(outPath, wavOut);
process.stderr.write(`Fixture written: ${outPath} (${wavOut.length} bytes)\n`);
