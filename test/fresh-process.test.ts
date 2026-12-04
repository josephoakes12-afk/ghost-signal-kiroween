// REQ-CHECK-02: Fresh-process round trip via CLI sub-commands
// Encodes a phrase to a WAV file using the encode CLI in a child process,
// renames the file, then decodes it using the decode CLI in another child process.
// Only the renamed WAV file is passed to the decoder; no original text is supplied.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, unlinkSync, existsSync, renameSync, mkdirSync, mkdtempSync, rmdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ACCEPTED_WAV_BYTES } from '../src/audio/constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
// __dirname is dist/test/ when compiled; go up two levels to reach the project root.
const ROOT       = resolve(__dirname, '..', '..');

// Use work/ directory (git-ignored) for temp files
const WORK_DIR   = resolve(ROOT, 'work');

describe('Fresh-process round trip (CLI)', () => {
  it('encodes "THE STATION IS EMPTY" to a WAV, renames it, and decodes it in a separate process', () => {
    mkdirSync(WORK_DIR, { recursive: true });

    const phrase   = 'THE STATION IS EMPTY';
    const textPath = resolve(WORK_DIR, 'test-input.txt');
    const wavPath  = resolve(WORK_DIR, 'test-encoded.wav');
    const renamed  = resolve(WORK_DIR, 'signal-001.wav');

    // Clean up any leftover files from a previous run
    for (const p of [textPath, wavPath, renamed]) {
      if (existsSync(p)) unlinkSync(p);
    }

    // Write phrase to a text file
    writeFileSync(textPath, phrase, 'utf8');

    // --- Process 1: encode ---
    const encResult = spawnSync(
      'node',
      [resolve(ROOT, 'dist', 'scripts', 'codec-cli.js'), 'encode', textPath, wavPath],
      { encoding: 'utf8' }
    );
    assert.strictEqual(
      encResult.status, 0,
      `Encode process failed (exit ${encResult.status}):\n${encResult.stderr}`
    );

    // Rename the WAV so the filename gives no hint of the content
    renameSync(wavPath, renamed);

    // --- Process 2: decode (only the renamed WAV file is provided) ---
    const decResult = spawnSync(
      'node',
      [resolve(ROOT, 'dist', 'scripts', 'codec-cli.js'), 'decode', renamed],
      { encoding: 'utf8' }
    );
    assert.strictEqual(
      decResult.status, 0,
      `Decode process failed (exit ${decResult.status}):\n${decResult.stderr}`
    );

    // The CLI writes exactly the payload with no trailing newline
    assert.strictEqual(decResult.stdout, phrase);

    // Clean up
    for (const p of [textPath, renamed]) {
      if (existsSync(p)) unlinkSync(p);
    }
  });
});

describe('CLI rejection preserves empty stdout', () => {
  for (const oversized of [false, true]) {
    it(oversized ? 'rejects oversized WAV input before decoding' : 'rejects malformed WAV input', () => {
      mkdirSync(WORK_DIR, { recursive: true });
      const tempDir = mkdtempSync(resolve(WORK_DIR, 'cli-reject-'));
      const inputPath = resolve(tempDir, 'input.wav');
      try {
        const bytes = oversized
          ? new Uint8Array(MAX_ACCEPTED_WAV_BYTES + 1)
          : Uint8Array.of(0x52, 0x49, 0x46, 0x46);
        writeFileSync(inputPath, bytes);
        const result = spawnSync(
          process.execPath,
          [resolve(ROOT, 'dist', 'scripts', 'codec-cli.js'), 'decode', inputPath],
          { encoding: 'utf8' }
        );
        assert.strictEqual(result.status, 1);
        assert.strictEqual(result.stdout, '', 'failure must not expose partial payload');
        assert.match(result.stderr, oversized ? /maximum accepted/ : /CodecError \[WAV_FORMAT\]/);
      } finally {
        if (existsSync(inputPath)) unlinkSync(inputPath);
        rmdirSync(tempDir);
      }
    });
  }
});
