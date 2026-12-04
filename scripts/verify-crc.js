#!/usr/bin/env node
// Independent CRC-16/CCITT-FALSE verification
// Ghost Signal — Kiroween 2026
//
// This script computes CRC-16/CCITT-FALSE without importing any project source.
// It implements the algorithm from scratch as a reference cross-check.
//
// Algorithm: initial=0xFFFF, poly=0x1021, no input reflection, no output reflection,
// no final XOR. This matches the CCITT-FALSE (also known as CRC-16/CCITT-FALSE) standard.
//
// Known public test vector:  crc16(ASCII "123456789") must equal 0x29B1
// Ghost Signal fixture check: crc16([0x01, 0x00, 0x02, 0x48, 0x69]) must equal 0xACD7
//
// Run: node scripts/verify-crc.js
// Expected output:
//   [PASS] crc16("123456789") = 0x29B1
//   [PASS] crc16([01 00 02 48 69]) = 0xACD7
//   Both CRC vectors verified independently.

// ---------------------------------------------------------------------------
// CRC-16/CCITT-FALSE — pure implementation, no imports
// ---------------------------------------------------------------------------
// Deliberately use direct bit-by-bit polynomial division, rather than the
// production implementation's lookup table, for a separate reference method.
function crc16(data) {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = ((crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1)) & 0xffff;
    }
  }
  return crc;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------
let allPassed = true;

// Vector 1: known public standard — ASCII "123456789"
const vec1 = Uint8Array.from([49, 50, 51, 52, 53, 54, 55, 56, 57]); // '1'..'9'
const result1 = crc16(vec1);
const expected1 = 0x29B1;
if (result1 === expected1) {
  process.stdout.write(`[PASS] crc16("123456789") = 0x${result1.toString(16).toUpperCase().padStart(4,'0')}\n`);
} else {
  process.stdout.write(`[FAIL] crc16("123456789") = 0x${result1.toString(16).toUpperCase().padStart(4,'0')}, expected 0x${expected1.toString(16).toUpperCase().padStart(4,'0')}\n`);
  allPassed = false;
}

// Vector 2: Ghost Signal fixture frame header bytes [0x01, 0x00, 0x02, 0x48, 0x69]
//   version=0x01, length=0x0002 (big-endian), payload 'H'(0x48) 'i'(0x69)
const vec2 = Uint8Array.from([0x01, 0x00, 0x02, 0x48, 0x69]);
const result2 = crc16(vec2);
const expected2 = 0xACD7;
if (result2 === expected2) {
  process.stdout.write(`[PASS] crc16([01 00 02 48 69]) = 0x${result2.toString(16).toUpperCase().padStart(4,'0')}\n`);
} else {
  process.stdout.write(`[FAIL] crc16([01 00 02 48 69]) = 0x${result2.toString(16).toUpperCase().padStart(4,'0')}, expected 0x${expected2.toString(16).toUpperCase().padStart(4,'0')}\n`);
  allPassed = false;
}

if (allPassed) {
  process.stdout.write('Both CRC vectors verified independently.\n');
  process.exit(0);
} else {
  process.stderr.write('ERROR: one or more CRC vectors failed.\n');
  process.exit(1);
}
