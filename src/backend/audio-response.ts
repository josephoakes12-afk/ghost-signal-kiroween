// Public WAV transport only. Decoding the returned bytes still recovers the
// same original PCM; no player data or unpublished puzzle is cached here.
import { gzipSync } from 'node:zlib';
import { encode } from '../audio/index.js';

export type AudioEncoding = 'identity' | 'gzip';

/** Choose a supported representation; explicit exclusions override wildcard. */
export function audioEncoding(header: string | undefined): AudioEncoding | null {
  if (!header?.trim()) return 'identity';
  const qualities = new Map<string, number>();
  for (const part of header.split(',')) {
    const match = /^\s*([!#$%&'*+.^_`|~0-9a-z-]+)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(part);
    if (!match) continue;
    const name = match[1].toLowerCase() === 'x-gzip' ? 'gzip' : match[1].toLowerCase();
    const quality = match[2] === undefined ? 1 : Number(match[2]);
    qualities.set(name, Math.max(qualities.get(name) ?? 0, quality));
  }
  const gzip = qualities.get('gzip') ?? qualities.get('*') ?? 0;
  // Identity stays acceptable unless it, or an unoverridden wildcard, forbids it.
  const identity = qualities.get('identity') ?? (qualities.get('*') === 0 ? 0 : 1);
  return gzip > 0 && gzip >= identity ? 'gzip' : identity > 0 ? 'identity' : null;
}

export interface AudioVariants { readonly identity: Uint8Array; readonly gzip: Uint8Array }
interface CacheLimits { maxEntries?: number; maxBytes?: number }
interface Entry { variants: AudioVariants; bytes: number }

/** Bounded warm-handler LRU; entries are created only after the caller's release gate. */
export class AudioResponseCache {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(limits: CacheLimits = {}, private readonly encodeAudio: (text: string) => Uint8Array = encode) {
    this.maxEntries = limits.maxEntries ?? 16; this.maxBytes = limits.maxBytes ?? 8 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1 || !Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1)
      throw new TypeError('Audio cache limits must be positive safe integers.');
  }

  get size(): number { return this.entries.size; }
  get byteLength(): number { return this.bytes; }

  get(ciphertext: string): AudioVariants {
    const existing = this.entries.get(ciphertext);
    if (existing) {
      this.entries.delete(ciphertext); this.entries.set(ciphertext, existing);
      return existing.variants;
    }
    const identity = this.encodeAudio(ciphertext), gzip = gzipSync(identity);
    const variants = { identity, gzip }, bytes = identity.byteLength + gzip.byteLength;
    if (bytes > this.maxBytes) return variants;
    this.entries.set(ciphertext, { variants, bytes }); this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value!;
      this.entries.delete(oldest[0]); this.bytes -= oldest[1].bytes;
    }
    return variants;
  }
}
