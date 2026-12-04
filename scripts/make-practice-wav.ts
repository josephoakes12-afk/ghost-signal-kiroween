#!/usr/bin/env node
// Ghost Signal — Practice Transmission 001 WAV generator
// Encodes the ciphertext "ZIT LOUFQS OL EGDOFU YKGD OFLORT" using the real
// shared codec and writes it to web/public/audio/practice-001.wav.
//
// The WAV carries the ciphertext, not the solution.
// Run after `npm run build`: node dist/scripts/make-practice-wav.js

import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decode, encode } from '../src/audio/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

// The ciphertext carried in the audio — not the plaintext solution.
const CIPHERTEXT = 'ZIT LOUFQS OL EGDOFU YKGD OFLORT';

const outDir  = resolve(__dirname, '..', '..', 'web', 'public', 'audio');
const outPath = resolve(outDir, 'practice-001.wav');

mkdirSync(outDir, { recursive: true });

const wavBytes = encode(CIPHERTEXT);
if (decode(wavBytes) !== CIPHERTEXT) {
  throw new Error('Practice WAV did not recover the intended ciphertext.');
}
writeFileSync(outPath, wavBytes);

process.stderr.write(
  `Practice WAV written: ${outPath} (${wavBytes.length} bytes)\n` +
  `Ciphertext encoded:   ${CIPHERTEXT}\n`
);
