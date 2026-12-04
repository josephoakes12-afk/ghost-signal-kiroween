// Ghost Signal audio codec — error types
// No Node.js-specific imports; browser-safe.

export type CodecErrorCode =
  | 'INVALID_INPUT'       // encoder: payload length or character range invalid
  | 'WAV_FORMAT'          // decoder: malformed or unsupported WAV container
  | 'SIGNAL_NOT_FOUND'    // decoder: no matching preamble/sync found in samples
  | 'SIGNAL_REJECTED'     // decoder: symbol energy or dominance below threshold
  | 'UNSUPPORTED_VERSION' // decoder: version byte ≠ VERSION_BYTE
  | 'INVALID_LENGTH'      // decoder: length field outside 1–256
  | 'TRUNCATED'           // decoder: insufficient samples for declared frame
  | 'CHECKSUM_MISMATCH'   // decoder: CRC-16 mismatch
  | 'INVALID_PAYLOAD';    // decoder: CRC-valid bytes outside printable ASCII

export class CodecError extends Error {
  public readonly code: CodecErrorCode;

  constructor(message: string, code: CodecErrorCode) {
    super(message);
    this.name = 'CodecError';
    this.code = code;
  }
}
