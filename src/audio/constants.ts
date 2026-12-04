// Ghost Signal audio codec — format constants
// All derived limits are expressed as arithmetic on primitive constants.
// No magic numbers appear in logic code outside this file.
// Browser-safe; no Node.js imports.

// ---------------------------------------------------------------------------
// WAV profile
// ---------------------------------------------------------------------------
export const SAMPLE_RATE        = 48_000;  // Hz
export const BIT_DEPTH          = 16;      // bits per sample
export const CHANNELS           = 1;       // mono
export const AUDIO_FORMAT_PCM   = 0x0001;  // WAVE_FORMAT_PCM

// ---------------------------------------------------------------------------
// FSK modulation
// ---------------------------------------------------------------------------
export const FREQ_ZERO          = 1_200;   // Hz — bit value 0
export const FREQ_ONE           = 2_400;   // Hz — bit value 1
export const BAUD_RATE          = 100;     // symbols per second
export const SAMPLES_PER_SYMBOL = SAMPLE_RATE / BAUD_RATE; // 480

// ---------------------------------------------------------------------------
// Frame structure
// ---------------------------------------------------------------------------
export const VERSION_BYTE       = 0x01;
export const MAX_PAYLOAD_BYTES  = 256;
export const MIN_PAYLOAD_BYTES  = 1;

// Preamble: 20 symbols of alternating 0/1 (200 ms)
export const PREAMBLE_SYMBOLS   = 20;
export const PREAMBLE_PATTERN   = Array.from({ length: PREAMBLE_SYMBOLS }, (_, i) => i % 2) as (0 | 1)[];

// Sync word: 0xF0AA = 1111000010101010 (16 bits, MSB-first)
export const SYNC_WORD          = 0xF0AA;
export const SYNC_WORD_BITS     = 16;

// Overhead per frame (excluding preamble and sync): version(1) + length(2) + CRC(2)
export const FRAME_OVERHEAD_BYTES = 5;

// ---------------------------------------------------------------------------
// Derived limits (all expressed as arithmetic on primitives above)
// ---------------------------------------------------------------------------

// Maximum total symbols in one frame at maximum payload:
// PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (FRAME_OVERHEAD_BYTES + MAX_PAYLOAD_BYTES) * 8
// = 20 + 16 + (5 + 256) * 8
// = 20 + 16 + 261 * 8
// = 20 + 16 + 2088
// = 2124
export const MAX_TOTAL_SYMBOLS =
  PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (FRAME_OVERHEAD_BYTES + MAX_PAYLOAD_BYTES) * 8;

// Maximum audio duration: 2124 / 100 = 21.24 s (well under 30 s ceiling)
export const MAX_AUDIO_SECONDS = MAX_TOTAL_SYMBOLS / BAUD_RATE;

// Maximum samples: 2124 * 480 = 1 019 520
export const MAX_SAMPLES = MAX_TOTAL_SYMBOLS * SAMPLES_PER_SYMBOL;

// Maximum WAV bytes produced by the encoder (44-byte standard RIFF header):
// 44 + 1 019 520 * 2 = 2 039 084
export const MAX_ENCODER_WAV_BYTES = 44 + MAX_SAMPLES * (BIT_DEPTH / 8);

// Maximum WAV bytes accepted by the decoder: encoder maximum + 4096 metadata allowance
// = 2 039 084 + 4096 = 2 043 180
export const MAX_ACCEPTED_WAV_BYTES = MAX_ENCODER_WAV_BYTES + 4096;

// Minimum symbols for the shortest complete frame (1-byte payload):
// 20 + 16 + (5 + 1) * 8 = 20 + 16 + 48 = 84
export const MIN_FRAME_SYMBOLS =
  PREAMBLE_SYMBOLS + SYNC_WORD_BITS + (FRAME_OVERHEAD_BYTES + MIN_PAYLOAD_BYTES) * 8;

// ---------------------------------------------------------------------------
// Signal detection thresholds
// ---------------------------------------------------------------------------

// Absolute mean-square energy floor: sum(x*x)/N must exceed this.
// A ±16 383 amplitude pure sine has mean-square ≈ 16383² / 2 ≈ 1.34e8.
// Silence (all-zero samples) has mean-square = 0.
// We set the floor at 1e6, well below any clean tone and well above silence.
export const MIN_SYMBOL_ENERGY  = 1e6;

// Dominant-bin fraction floor: 2*max(binPower0,binPower1) / (N * sumSq).
// A pure target-frequency sine gives dominance ≈ 1.
// Broadband noise gives dominance ≈ 1/N ≈ 0.002.
// We use 0.5 as the threshold — comfortably above noise, comfortably below tone.
export const MIN_TONE_DOMINANCE = 0.5;

// ---------------------------------------------------------------------------
// Goertzel bin indices (derived, for documentation/reference)
// k0 = round(480 * 1200 / 48000) = 12
// k1 = round(480 * 2400 / 48000) = 24
// ---------------------------------------------------------------------------
export const GOERTZEL_K0 = Math.round(SAMPLES_PER_SYMBOL * FREQ_ZERO / SAMPLE_RATE); // 12
export const GOERTZEL_K1 = Math.round(SAMPLES_PER_SYMBOL * FREQ_ONE  / SAMPLE_RATE); // 24

// ---------------------------------------------------------------------------
// CODEC_PROFILE — structured export for documentation/display
// ---------------------------------------------------------------------------
export const CODEC_PROFILE = {
  sampleRate:          SAMPLE_RATE,
  bitDepth:            BIT_DEPTH,
  channels:            CHANNELS,
  audioFormatTag:      AUDIO_FORMAT_PCM,
  freqZero:            FREQ_ZERO,
  freqOne:             FREQ_ONE,
  baudRate:            BAUD_RATE,
  samplesPerSymbol:    SAMPLES_PER_SYMBOL,
  versionByte:         VERSION_BYTE,
  maxPayloadBytes:     MAX_PAYLOAD_BYTES,
  minPayloadBytes:     MIN_PAYLOAD_BYTES,
  preambleSymbols:     PREAMBLE_SYMBOLS,
  syncWord:            SYNC_WORD,
  syncWordBits:        SYNC_WORD_BITS,
  frameOverheadBytes:  FRAME_OVERHEAD_BYTES,
  maxTotalSymbols:     MAX_TOTAL_SYMBOLS,
  maxAudioSeconds:     MAX_AUDIO_SECONDS,
  maxSamples:          MAX_SAMPLES,
  maxEncoderWavBytes:  MAX_ENCODER_WAV_BYTES,
  maxAcceptedWavBytes: MAX_ACCEPTED_WAV_BYTES,
  minFrameSymbols:     MIN_FRAME_SYMBOLS,
  minSymbolEnergy:     MIN_SYMBOL_ENERGY,
  minToneDominance:    MIN_TONE_DOMINANCE,
  checksumAlgorithm:   'CRC-16/CCITT-FALSE',
  bitOrder:            'MSB-first',
  amplitude:           16383,
  crcWireByteOrder:    'big-endian (Ghost Signal wire-format convention)',
} as const;
