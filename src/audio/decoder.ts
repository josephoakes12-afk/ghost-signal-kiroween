// Ghost Signal audio codec — decoder
// decode(wavBytes: Uint8Array): string
// Recovers printable ASCII payload from Ghost Signal v1 PCM WAV sample data.
// Browser-safe; no Node.js imports.

import { CodecError } from './error.js';
import { crc16 } from './crc.js';
import { parseWav } from './wav.js';
import {
  BIT_DEPTH,
  GOERTZEL_K0,
  GOERTZEL_K1,
  MAX_ACCEPTED_WAV_BYTES,
  MAX_PAYLOAD_BYTES,
  MIN_FRAME_SYMBOLS,
  MIN_PAYLOAD_BYTES,
  MIN_SYMBOL_ENERGY,
  MIN_TONE_DOMINANCE,
  PREAMBLE_PATTERN,
  PREAMBLE_SYMBOLS,
  SAMPLES_PER_SYMBOL,
  SYNC_WORD,
  SYNC_WORD_BITS,
  VERSION_BYTE,
} from './constants.js';

const BYTES_PER_SAMPLE = BIT_DEPTH / 8; // 2
const N = SAMPLES_PER_SYMBOL; // 480

// Pre-compute Goertzel coefficients (constant for this profile)
const COEFF0 = 2 * Math.cos(2 * Math.PI * GOERTZEL_K0 / N);
const COEFF1 = 2 * Math.cos(2 * Math.PI * GOERTZEL_K1 / N);

// -------------------------------------------------------------------------
// Internal: detectSymbol
// -------------------------------------------------------------------------
// `view` is a DataView over the entire sample region (scoped to buf.byteOffset).
// `byteOffset` is the byte offset of the first sample of this 480-sample symbol
//   within that DataView (i.e., relative to view's own start).
//
// Returns the detected bit or throws SIGNAL_REJECTED.
// -------------------------------------------------------------------------
function detectSymbol(
  view: DataView,
  byteOffset: number
): 0 | 1 {
  // Accumulate energy and both Goertzel recurrences in one PCM pass.
  let sumSq = 0;
  let zeroPrev = 0, zeroPrev2 = 0;
  let onePrev = 0, onePrev2 = 0;
  for (let i = 0; i < N; i++) {
    const x = view.getInt16(byteOffset + i * BYTES_PER_SAMPLE, true);
    sumSq += x * x;
    const zero = x + COEFF0 * zeroPrev - zeroPrev2;
    const one = x + COEFF1 * onePrev - onePrev2;
    zeroPrev2 = zeroPrev;
    zeroPrev = zero;
    onePrev2 = onePrev;
    onePrev = one;
  }
  const meanSquare = sumSq / N;

  if (!isFinite(meanSquare) || meanSquare < MIN_SYMBOL_ENERGY) {
    throw new CodecError(
      `Symbol energy ${meanSquare.toExponential(2)} below floor ${MIN_SYMBOL_ENERGY}`,
      'SIGNAL_REJECTED'
    );
  }

  const binPower0 = zeroPrev2 * zeroPrev2 + zeroPrev * zeroPrev - COEFF0 * zeroPrev2 * zeroPrev;
  const binPower1 = onePrev2 * onePrev2 + onePrev * onePrev - COEFF1 * onePrev2 * onePrev;

  // Step 3 — normalised dominant-bin fraction
  // dominance = 2 * max(binPower0, binPower1) / (N * sumSq)
  // For a pure target sine: dominance ≈ 1
  // For broadband noise:    dominance ≈ 1/N ≈ 0.002
  const denominator = N * sumSq;
  if (!isFinite(denominator) || denominator === 0) {
    throw new CodecError('Symbol energy denominator is zero or non-finite', 'SIGNAL_REJECTED');
  }
  const dominance = 2 * Math.max(binPower0, binPower1) / denominator;

  if (dominance < MIN_TONE_DOMINANCE) {
    throw new CodecError(
      `Tone dominance ${dominance.toFixed(4)} below threshold ${MIN_TONE_DOMINANCE}`,
      'SIGNAL_REJECTED'
    );
  }

  // Step 4 — bit decision
  return binPower1 > binPower0 ? 1 : 0;
}

// -------------------------------------------------------------------------
// Public: decode
// -------------------------------------------------------------------------
/**
 * Recover the payload text from a Ghost Signal v1 PCM WAV buffer.
 * Throws CodecError on any validation failure.
 * The decoder consumes only the WAV bytes and the fixed codec constants.
 */
export function decode(wavBytes: Uint8Array): string {
  // Pre-check file size (core-level guard, independent of CLI)
  if (wavBytes.byteLength > MAX_ACCEPTED_WAV_BYTES) {
    throw new CodecError(
      `File size ${wavBytes.byteLength} exceeds maximum accepted ${MAX_ACCEPTED_WAV_BYTES}`,
      'WAV_FORMAT'
    );
  }

  // Parse RIFF/WAV container
  const { dataOffset, dataSamples } = parseWav(wavBytes);

  // DataView scoped to the sample region; respects wavBytes.byteOffset
  const sampleView = new DataView(
    wavBytes.buffer,
    wavBytes.byteOffset + dataOffset,
    dataSamples * BYTES_PER_SAMPLE
  );

  // -----------------------------------------------------------------------
  // Preamble scan: step by SAMPLES_PER_SYMBOL (symbol-aligned stride)
  // -----------------------------------------------------------------------
  const minSamplesNeeded = MIN_FRAME_SYMBOLS * SAMPLES_PER_SYMBOL;

  for (
    let candidateSample = 0;
    candidateSample <= dataSamples - minSamplesNeeded;
    candidateSample += SAMPLES_PER_SYMBOL
  ) {
    // Try to match the 20-symbol preamble at this candidate offset
    let preambleOk = true;
    for (let p = 0; p < PREAMBLE_SYMBOLS; p++) {
      const byteOff = (candidateSample + p * SAMPLES_PER_SYMBOL) * BYTES_PER_SAMPLE;
      let bit: 0 | 1;
      try {
        bit = detectSymbol(sampleView, byteOff);
      } catch {
        preambleOk = false;
        break;
      }
      if (bit !== PREAMBLE_PATTERN[p]) {
        preambleOk = false;
        break;
      }
    }
    if (!preambleOk) continue;

    // Try sync word: 16 symbols immediately after preamble
    let syncBits = 0;
    let syncOk   = true;
    for (let sw = 0; sw < SYNC_WORD_BITS; sw++) {
      const byteOff = (candidateSample + (PREAMBLE_SYMBOLS + sw) * SAMPLES_PER_SYMBOL) * BYTES_PER_SAMPLE;
      let bit: 0 | 1;
      try {
        bit = detectSymbol(sampleView, byteOff);
      } catch {
        syncOk = false;
        break;
      }
      syncBits = (syncBits << 1) | bit;
    }
    if (!syncOk || syncBits !== SYNC_WORD) continue;

    // -----------------------------------------------------------------------
    // Clock locked — all errors propagate from here.
    // -----------------------------------------------------------------------
    const lockOffset = candidateSample + (PREAMBLE_SYMBOLS + SYNC_WORD_BITS) * SAMPLES_PER_SYMBOL;

    // Helper: read one byte (8 symbols) from locked position
    function readByte(symbolIndex: number): number {
      let byte = 0;
      for (let b = 7; b >= 0; b--) {
        const samplePos = lockOffset + (symbolIndex * 8 + (7 - b)) * SAMPLES_PER_SYMBOL;
        const byteOff   = samplePos * BYTES_PER_SAMPLE;
        const bit = detectSymbol(sampleView, byteOff);
        byte |= bit << b;
      }
      return byte;
    }

    // Read version byte (byte 0 of frame)
    const versionByte = readByte(0);
    if (versionByte !== VERSION_BYTE) {
      throw new CodecError(
        `Unsupported version byte 0x${versionByte.toString(16).padStart(2, '0')}; expected 0x${VERSION_BYTE.toString(16).padStart(2, '0')}`,
        'UNSUPPORTED_VERSION'
      );
    }

    // Read 2-byte big-endian length (bytes 1–2 of frame)
    const lengthHigh = readByte(1);
    const lengthLow  = readByte(2);
    const payloadLen = (lengthHigh << 8) | lengthLow;

    if (payloadLen < MIN_PAYLOAD_BYTES || payloadLen > MAX_PAYLOAD_BYTES) {
      throw new CodecError(
        `Decoded length ${payloadLen} is outside 1–256`,
        'INVALID_LENGTH'
      );
    }

    // Validate enough samples remain for payload + CRC
    // Symbols already read after lock: 1(version) + 2(length) = 3 bytes = 24 symbols
    // Remaining needed: payloadLen bytes + 2 CRC bytes = (payloadLen + 2) * 8 symbols
    const symbolsUsed = (1 + 2) * 8;                     // version + length
    const symbolsNeeded = (payloadLen + 2) * 8;           // payload + CRC
    const lastSampleNeeded = lockOffset + (symbolsUsed + symbolsNeeded - 1) * SAMPLES_PER_SYMBOL + SAMPLES_PER_SYMBOL;
    if (lastSampleNeeded > dataSamples) {
      throw new CodecError(
        `Insufficient samples: need ${lastSampleNeeded} but have ${dataSamples}`,
        'TRUNCATED'
      );
    }

    // Read payload bytes (byte indices 3..3+payloadLen-1 of frame)
    const payload = new Uint8Array(payloadLen);
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = readByte(3 + i);
    }

    // Read CRC bytes (big-endian) at byte indices 3+payloadLen and 3+payloadLen+1
    const crcHigh = readByte(3 + payloadLen);
    const crcLow  = readByte(3 + payloadLen + 1);
    const rxCrc   = (crcHigh << 8) | crcLow;

    // Verify CRC over version + length + payload
    const crcInput = new Uint8Array(1 + 2 + payloadLen);
    crcInput[0] = versionByte;
    crcInput[1] = lengthHigh;
    crcInput[2] = lengthLow;
    crcInput.set(payload, 3);
    const computedCrc = crc16(crcInput);

    if (computedCrc !== rxCrc) {
      throw new CodecError(
        `CRC mismatch: computed 0x${computedCrc.toString(16).padStart(4,'0')}, received 0x${rxCrc.toString(16).padStart(4,'0')}`,
        'CHECKSUM_MISMATCH'
      );
    }

    // Validate every payload byte is printable ASCII
    for (let i = 0; i < payloadLen; i++) {
      const b = payload[i]!;
      if (b < 0x20 || b > 0x7e) {
        throw new CodecError(
          `Payload byte at index ${i} (0x${b.toString(16)}) is not printable ASCII`,
          'INVALID_PAYLOAD'
        );
      }
    }

    // Convert to string
    return String.fromCharCode(...payload);
  }

  // Scan exhausted without a lock
  throw new CodecError(
    'No valid Ghost Signal preamble found in sample data',
    'SIGNAL_NOT_FOUND'
  );
}
