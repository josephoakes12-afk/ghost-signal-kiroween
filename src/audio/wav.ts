// Ghost Signal audio codec — RIFF/WAV read and write helpers
// All multi-byte reads/writes use DataView with explicit littleEndian flags.
// No assumption of aligned Int16Array view or host endianness.
// Browser-safe; no Node.js imports.

import { CodecError } from './error.js';
import {
  AUDIO_FORMAT_PCM,
  BIT_DEPTH,
  CHANNELS,
  MAX_SAMPLES,
  SAMPLE_RATE,
} from './constants.js';

// Byte rate and block align derived from profile constants:
const BYTE_RATE   = SAMPLE_RATE * CHANNELS * (BIT_DEPTH / 8); // 96 000
const BLOCK_ALIGN = CHANNELS * (BIT_DEPTH / 8);               // 2
const BYTES_PER_SAMPLE = BIT_DEPTH / 8;                        // 2

// FourCC helpers
function readFourCC(view: DataView, offset: number): string {
  return (
    String.fromCharCode(view.getUint8(offset)) +
    String.fromCharCode(view.getUint8(offset + 1)) +
    String.fromCharCode(view.getUint8(offset + 2)) +
    String.fromCharCode(view.getUint8(offset + 3))
  );
}

function writeFourCC(view: DataView, offset: number, cc: string): void {
  for (let i = 0; i < 4; i++) {
    view.setUint8(offset + i, cc.charCodeAt(i));
  }
}

/**
 * Build a standard 44-byte RIFF/WAVE/fmt /data header for `numSamples` PCM16
 * mono 48 kHz samples.  Returns a Uint8Array of exactly 44 bytes.
 */
export function buildWavHeader(numSamples: number): Uint8Array {
  const dataBytes = numSamples * BYTES_PER_SAMPLE;
  const buf = new ArrayBuffer(44);
  const view = new DataView(buf);

  // RIFF chunk
  writeFourCC(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);     // RIFF payload size (LE)
  writeFourCC(view, 8, 'WAVE');

  // fmt  sub-chunk
  writeFourCC(view, 12, 'fmt ');
  view.setUint32(16, 16, true);                // fmt  chunk size (LE)
  view.setUint16(20, AUDIO_FORMAT_PCM, true);  // audio format (LE)
  view.setUint16(22, CHANNELS, true);          // channels (LE)
  view.setUint32(24, SAMPLE_RATE, true);       // sample rate (LE)
  view.setUint32(28, BYTE_RATE, true);         // byte rate (LE)
  view.setUint16(32, BLOCK_ALIGN, true);       // block align (LE)
  view.setUint16(34, BIT_DEPTH, true);         // bits per sample (LE)

  // data sub-chunk
  writeFourCC(view, 36, 'data');
  view.setUint32(40, dataBytes, true);         // data chunk size (LE)

  return new Uint8Array(buf);
}

/**
 * Parse a RIFF/WAVE buffer and return the byte offset and sample count of the
 * PCM data region.  Validates the container structure, chunk bounds, fmt
 * fields and profile compatibility.  Throws CodecError('WAV_FORMAT') on any
 * violation.
 *
 * All reads use DataView relative to buf.byteOffset so subarray inputs with
 * non-zero byteOffset are handled correctly.
 */
export function parseWav(buf: Uint8Array): { dataOffset: number; dataSamples: number } {
  // Use a DataView anchored to the Uint8Array's actual region in its backing buffer.
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const len  = buf.byteLength;

  if (len < 12) {
    throw new CodecError('Buffer too short to be a WAV file', 'WAV_FORMAT');
  }

  // RIFF header
  if (readFourCC(view, 0) !== 'RIFF') {
    throw new CodecError('Not a RIFF file: missing RIFF FourCC', 'WAV_FORMAT');
  }
  const declaredRiffPayload = view.getUint32(4, true); // bytes after the 8-byte RIFF header
  // Strict declared-size match: file must be exactly 8 + declaredRiffPayload bytes.
  if (declaredRiffPayload + 8 !== len) {
    throw new CodecError(
      `RIFF declared size ${declaredRiffPayload} does not match file length ${len}`,
      'WAV_FORMAT'
    );
  }
  if (readFourCC(view, 8) !== 'WAVE') {
    throw new CodecError('Not a WAVE file: missing WAVE FourCC at offset 8', 'WAV_FORMAT');
  }

  // Iterate sub-chunks
  let offset = 12;
  const riffEnd = 8 + declaredRiffPayload; // exclusive end of RIFF payload

  let fmtSeen  = false;
  let dataSeen = false;

  // fmt  fields
  let audioFormat   = 0;
  let channels      = 0;
  let sampleRate    = 0;
  let byteRate      = 0;
  let blockAlign    = 0;
  let bitsPerSample = 0;

  // data location
  let dataOffset  = 0;
  let dataSamples = 0;

  while (offset < riffEnd) {
    // Need at least 8 bytes for a chunk header
    if (offset + 8 > len) {
      throw new CodecError('Chunk header extends past end of buffer', 'WAV_FORMAT');
    }
    const chunkId   = readFourCC(view, offset);
    const chunkSize = view.getUint32(offset + 4, true);

    // RIFF even-padding rule: chunks are padded to even offsets
    const paddedSize = chunkSize + (chunkSize % 2);

    // Validate padded chunk fits in buffer
    if (offset + 8 + paddedSize > len) {
      throw new CodecError(
        `Chunk '${chunkId}' (size ${chunkSize}) extends past end of buffer`,
        'WAV_FORMAT'
      );
    }

    if (chunkId === 'fmt ') {
      if (fmtSeen) {
        throw new CodecError('Duplicate fmt  chunk', 'WAV_FORMAT');
      }
      if (chunkSize < 16) {
        throw new CodecError(`fmt  chunk size ${chunkSize} < 16`, 'WAV_FORMAT');
      }
      audioFormat   = view.getUint16(offset + 8,  true);
      channels      = view.getUint16(offset + 10, true);
      sampleRate    = view.getUint32(offset + 12, true);
      byteRate      = view.getUint32(offset + 16, true);
      blockAlign    = view.getUint16(offset + 20, true);
      bitsPerSample = view.getUint16(offset + 22, true);
      fmtSeen = true;
    } else if (chunkId === 'data') {
      if (dataSeen) {
        throw new CodecError('Duplicate data chunk', 'WAV_FORMAT');
      }
      if (chunkSize % 2 !== 0) {
        throw new CodecError(
          `data chunk size ${chunkSize} is odd; PCM16 data must be even`,
          'WAV_FORMAT'
        );
      }
      const samples = chunkSize / BYTES_PER_SAMPLE;
      if (samples > MAX_SAMPLES) {
        throw new CodecError(
          `data chunk contains ${samples} samples; max accepted is ${MAX_SAMPLES}`,
          'WAV_FORMAT'
        );
      }
      dataOffset  = offset + 8; // byte offset of first sample within buf
      dataSamples = samples;
      dataSeen = true;
    }
    // Unknown chunks are silently skipped (including odd-length with padding byte).

    offset += 8 + paddedSize;
  }

  if (!fmtSeen) {
    throw new CodecError('No fmt  chunk found', 'WAV_FORMAT');
  }
  if (!dataSeen) {
    throw new CodecError('No data chunk found', 'WAV_FORMAT');
  }

  // Validate fmt  fields against Ghost Signal v1 profile
  if (audioFormat !== AUDIO_FORMAT_PCM) {
    throw new CodecError(
      `Unsupported audio format 0x${audioFormat.toString(16).padStart(4, '0')}; expected PCM (0x0001)`,
      'WAV_FORMAT'
    );
  }
  if (channels !== CHANNELS) {
    throw new CodecError(`Expected ${CHANNELS} channel(s), got ${channels}`, 'WAV_FORMAT');
  }
  if (sampleRate !== SAMPLE_RATE) {
    throw new CodecError(`Expected sample rate ${SAMPLE_RATE}, got ${sampleRate}`, 'WAV_FORMAT');
  }
  if (bitsPerSample !== BIT_DEPTH) {
    throw new CodecError(`Expected ${BIT_DEPTH} bits/sample, got ${bitsPerSample}`, 'WAV_FORMAT');
  }
  if (byteRate !== BYTE_RATE) {
    throw new CodecError(`Expected byteRate ${BYTE_RATE}, got ${byteRate}`, 'WAV_FORMAT');
  }
  if (blockAlign !== BLOCK_ALIGN) {
    throw new CodecError(`Expected blockAlign ${BLOCK_ALIGN}, got ${blockAlign}`, 'WAV_FORMAT');
  }

  return { dataOffset, dataSamples };
}
