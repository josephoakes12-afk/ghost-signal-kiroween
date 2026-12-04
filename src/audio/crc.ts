// Ghost Signal audio codec — CRC-16/CCITT-FALSE
// Algorithm: initial 0xFFFF, poly 0x1021, no input/output reflection, no final XOR.
// Known test vector: crc16(ASCII "123456789") === 0x29B1.
// Self-contained; no node:crypto or npm dependencies; browser-safe.

// Build 256-entry lookup table once at module load.
const TABLE: Uint16Array = ((): Uint16Array => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
    t[i] = crc;
  }
  return t;
})();

/**
 * Compute CRC-16/CCITT-FALSE over `data`.
 * Returns a 16-bit unsigned integer.
 */
export function crc16(data: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc = ((crc << 8) ^ TABLE[((crc >>> 8) ^ data[i]!) & 0xff]!) & 0xffff;
  }
  return crc;
}
