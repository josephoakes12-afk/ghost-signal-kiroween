#!/usr/bin/env node
// Ghost Signal audio codec — command-line interface
// Usage:
//   node dist/scripts/codec-cli.js encode <inputTextFile> <outputWavFile>
//   node dist/scripts/codec-cli.js decode <inputWavFile>
//
// Encode: reads text file, calls core encoder, writes WAV.
// Decode: reads WAV file, calls core decoder, writes payload to stdout (no newline added).
// All errors go to stderr; nonzero exit on failure.

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CodecError, decode, encode } from '../src/audio/index.js';
import { MAX_ACCEPTED_WAV_BYTES, MAX_PAYLOAD_BYTES } from '../src/audio/constants.js';

const [,, subcommand, ...rest] = process.argv;

function die(msg: string): never {
  process.stderr.write(msg + '\n');
  process.exit(1);
}

if (subcommand === 'encode') {
  if (rest.length !== 2) {
    die('Usage: encode <inputTextFile> <outputWavFile>');
  }
  const [inputPath, outputPath] = rest as [string, string];
  const absInput  = resolve(inputPath);
  const absOutput = resolve(outputPath);

  let size: number;
  try {
    size = statSync(absInput).size;
  } catch (err) {
    die(`Cannot stat input file: ${(err as Error).message}`);
  }
  if (size > MAX_PAYLOAD_BYTES) {
    die(`Input file is ${size} bytes; maximum payload is ${MAX_PAYLOAD_BYTES} bytes`);
  }

  let text: string;
  try {
    text = readFileSync(absInput, 'utf8');
  } catch (err) {
    die(`Cannot read input file: ${(err as Error).message}`);
  }

  let wavBytes: Uint8Array;
  try {
    wavBytes = encode(text);
  } catch (err) {
    if (err instanceof CodecError) {
      die(`CodecError [${err.code}]: ${err.message}`);
    }
    die(`Error: ${(err as Error).message}`);
  }

  try {
    writeFileSync(absOutput, wavBytes);
  } catch (err) {
    die(`Cannot write output file: ${(err as Error).message}`);
  }

  process.stderr.write(`Encoded ${text.length} bytes -> ${absOutput}\n`);
  process.exit(0);

} else if (subcommand === 'decode') {
  if (rest.length !== 1) {
    die('Usage: decode <inputWavFile>');
  }
  const [inputPath] = rest as [string];
  const absInput = resolve(inputPath);

  let size: number;
  try {
    size = statSync(absInput).size;
  } catch (err) {
    die(`Cannot stat WAV file: ${(err as Error).message}`);
  }
  if (size > MAX_ACCEPTED_WAV_BYTES) {
    die(`WAV file is ${size} bytes; maximum accepted is ${MAX_ACCEPTED_WAV_BYTES} bytes`);
  }

  let wavBuf: Buffer;
  try {
    wavBuf = readFileSync(absInput);
  } catch (err) {
    die(`Cannot read WAV file: ${(err as Error).message}`);
  }

  const wavBytes = new Uint8Array(wavBuf.buffer, wavBuf.byteOffset, wavBuf.byteLength);

  let text: string;
  try {
    text = decode(wavBytes);
  } catch (err) {
    if (err instanceof CodecError) {
      die(`CodecError [${err.code}]: ${err.message}`);
    }
    die(`Error: ${(err as Error).message}`);
  }

  // Write exactly the payload — no newline added.
  // Payload is printable ASCII (0x20–0x7E) and never contains a newline.
  process.stdout.write(text);
  process.exit(0);

} else {
  die('Usage: codec-cli encode <inputTextFile> <outputWavFile>\n       codec-cli decode <inputWavFile>');
}
