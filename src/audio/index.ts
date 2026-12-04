// Ghost Signal audio codec — public API
// Re-exports the codec functions, profile, constants and error types.
// This is the module imported by the CLI and by future browser code.

export { encode } from './encoder.js';
export { decode } from './decoder.js';
export { crc16 } from './crc.js';
export {
  CODEC_PROFILE,
  MAX_SAMPLES,
  MAX_ACCEPTED_WAV_BYTES,
  MAX_ENCODER_WAV_BYTES,
  MAX_TOTAL_SYMBOLS,
  MIN_FRAME_SYMBOLS,
  MIN_SYMBOL_ENERGY,
  MIN_TONE_DOMINANCE,
  SAMPLE_RATE,
  SAMPLES_PER_SYMBOL,
  BIT_DEPTH,
  CHANNELS,
  FREQ_ZERO,
  FREQ_ONE,
  BAUD_RATE,
  PREAMBLE_SYMBOLS,
  SYNC_WORD,
  VERSION_BYTE,
} from './constants.js';
export type { CodecErrorCode } from './error.js';
export { CodecError } from './error.js';
