// REQ-CHECK-10: Odd-length unknown chunk before data chunk
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from '../src/audio/index.js';

describe('Odd-length chunk traversal', () => {
  it('decodes a WAV with an odd-length unknown chunk inserted before data', () => {
    const phrase = 'GHOST SIGNAL';
    const original = encode(phrase);

    // The standard encoder produces a 44-byte header.
    // We insert a 'TEST' chunk of declared size 5 (odd) + 1 padding byte = 6 extra bytes.
    // Layout of the modified WAV:
    //   [0..11]   RIFF header (RIFF + size + WAVE)     12 bytes
    //   [12..35]  fmt  chunk                            24 bytes
    //   [36..49]  TEST chunk header + 5 data bytes + 1 pad  14 bytes
    //   [50+]     data chunk                            original data chunk

    // The original data chunk starts at offset 36 in the standard 44-byte file.
    // After inserting the TEST chunk (8-byte header + 5 data + 1 pad = 14 bytes),
    // the data chunk will be at offset 36 + 14 = 50.

    const origDataOffset = 36; // offset of 'data' FourCC in original
    const origDataChunkSize = original.byteLength - 44; // all sample bytes

    const testChunkDeclaredSize = 5;
    const testChunkPaddedSize   = 6; // 5 + 1 pad byte for RIFF even alignment
    const testChunkTotalBytes   = 8 + testChunkPaddedSize; // header(8) + padded data(6) = 14

    const newTotalSize = original.byteLength + testChunkTotalBytes;
    const newBuf       = new Uint8Array(newTotalSize);
    const newView      = new DataView(newBuf.buffer);

    // Copy bytes 0..35 (RIFF header + fmt  chunk) unchanged
    newBuf.set(original.subarray(0, origDataOffset), 0);

    // Write TEST chunk at offset 36
    const testOff = origDataOffset;
    newBuf[testOff + 0] = 0x54; // 'T'
    newBuf[testOff + 1] = 0x45; // 'E'
    newBuf[testOff + 2] = 0x53; // 'S'
    newBuf[testOff + 3] = 0x54; // 'T'
    newView.setUint32(testOff + 4, testChunkDeclaredSize, true); // chunk size = 5 (odd)
    // 5 data bytes + 1 padding byte — all zero, already zeroed

    // Copy original data chunk (from original offset 36 onwards) to new offset 50
    newBuf.set(original.subarray(origDataOffset), origDataOffset + testChunkTotalBytes);

    // Update RIFF declared payload size: original was (total - 8); new is (total - 8 + 14)
    const origRiffPayload = newView.getUint32(4, true);
    newView.setUint32(4, origRiffPayload + testChunkTotalBytes, true);

    // Verify the strict RIFF size constraint: declaredRiffPayload + 8 === newTotalSize
    const declaredRiff = newView.getUint32(4, true);
    assert.strictEqual(declaredRiff + 8, newTotalSize, 'RIFF size bookkeeping check');

    const result = decode(newBuf);
    assert.strictEqual(result, phrase);
  });
});
