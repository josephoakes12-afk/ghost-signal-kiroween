// Browser-safe archive artwork derived solely from validated recording samples.
import { SAMPLE_RATE } from '../../src/audio/constants.js';
import { decode } from '../../src/audio/decoder.js';
import { parseWav } from '../../src/audio/wav.js';

export interface ArchiveWaveform { path: string; durationMs: number }

/**
 * A sparse, peak-normalized PCM preview in viewBox="0 0 280 88".
 *
 * FSK uses a nearly constant amplitude, so a whole-bin peak envelope would
 * obscure its changing tones. Instead, each of 96 equal time bins contributes
 * one actual sample magnitude, mirrored around y=44. A fixed 0–16 sample phase
 * walk avoids repeatedly landing on the codec's periodic zero crossings. This
 * is a sampled texture of the recording, not a full-resolution audio envelope.
 * No heights come from recovered text, random data or a decorative taper.
 */
export function sampleArchiveRecording(bytes: Uint8Array): { heights: number[]; durationMs: number } {
  const packet = bytes.slice();
  // Validate tone detection, frame structure and CRC before exposing artwork.
  // The recovered ciphertext is deliberately neither retained nor returned.
  decode(packet);
  const { dataOffset, dataSamples } = parseWav(packet);
  const samples = new DataView(packet.buffer, packet.byteOffset + dataOffset, dataSamples * 2);
  let peak = 0;
  for (let i = 0; i < dataSamples; i++) peak = Math.max(peak, Math.abs(samples.getInt16(i * 2, true)));
  // A valid codec frame has energy; keep normalization safe if the codec changes.
  if (!peak) throw new Error('The recording has no signal samples.');

  const count = 96;
  const heights: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * dataSamples / count);
    const end = Math.floor((i + 1) * dataSamples / count);
    const index = Math.min(end - 1, Math.floor((start + end - 1) / 2) + i % 17);
    const height = Math.abs(samples.getInt16(index * 2, true)) / peak * 32;
    heights.push(Math.round(height * 100));
  }
  return { heights, durationMs: dataSamples / SAMPLE_RATE * 1000 };
}

/** Build the same SVG geometry from hundredths of a viewBox unit. */
export function archivePath(heights: readonly number[]): string {
  if (!Array.isArray(heights) || heights.length !== 96 ||
      !heights.every(height => Number.isInteger(height) && height >= 0 && height <= 3200)) {
    throw new RangeError('Invalid archive waveform.');
  }
  return heights.map((height, index) => {
    const x = (8 + index / 95 * 264).toFixed(2);
    return `M ${x} ${(44 - height / 100).toFixed(2)} L ${x} ${(44 + height / 100).toFixed(2)}`;
  }).join(' ');
}

export function archiveWaveform(bytes: Uint8Array): ArchiveWaveform {
  const { heights, durationMs } = sampleArchiveRecording(bytes);
  return { path: archivePath(heights), durationMs };
}
