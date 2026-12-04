#!/usr/bin/env node
// Public tutorial fixture, generated with the same real codec as daily audio.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decode, encode } from '../src/audio/index.js';

// Build-only ciphertext. The browser recovers it from the audio sample data.
const CIPHERTEXT = 'JRYPBZR GB TUBFG FVTANY';
const outDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'public', 'audio');
const bytes = encode(CIPHERTEXT);
if (decode(bytes) !== CIPHERTEXT) throw new Error('Welcome audio did not recover its intended message.');
mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, 'welcome.wav'), bytes);
process.stderr.write(`Welcome WAV generated (${bytes.length} bytes).\n`);
