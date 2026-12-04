/** Browser-only public text projection. Callers supply already released metadata. */
import { previewImagePath, type ThemeId } from './theme-preference.js';
export interface PublicMetadataPreview { readonly id: string; readonly number: number }
export interface PublicPageMetadata {
  readonly path: string;
  readonly title: string;
  readonly description: string;
  readonly image: string;
  readonly heading: string;
  readonly introCopy: string;
}

const origin = 'https://ghostsignal.builtby2.co.uk';
const root: PublicPageMetadata = Object.freeze({
  path: '/',
  title: 'Ghost Signal — Free Daily Cryptogram & Audio Puzzle',
  description: 'Play Ghost Signal, a free daily cryptogram carried by sound. Decode the hidden message, try past puzzles and compare your result. No account needed to play.',
  image: origin + '/preview/brand.png',
  heading: 'Ghost Signal — a free daily cryptogram',
  introCopy: 'A hidden message, carried by sound. Receive the transmission, match the coded letters and uncover the phrase. A new puzzle arrives every day at 00:00 UTC.',
});
const dateFormatter = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

function validDate(id: unknown): id is string {
  if (typeof id !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(id)) return false;
  const parsed = new Date(id + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === id;
}

/** No DOM, account state or puzzle contents enter the six-field public model. */
export function publicPageMetadata(preview: PublicMetadataPreview | null | undefined, dated: boolean, theme?: ThemeId): PublicPageMetadata {
  if (typeof dated !== 'boolean') throw new TypeError('A public page mode is required.');
  if (preview == null) {
    if (dated) throw new TypeError('A dated public page requires transmission metadata.');
    return root;
  }
  if (typeof preview !== 'object' || Array.isArray(preview)) {
    throw new TypeError('Valid public transmission metadata is required.');
  }
  const id = preview.id, serial = preview.number;
  if (!validDate(id) || !Number.isSafeInteger(serial) || serial < 1) throw new TypeError('Valid public transmission metadata is required.');
  if (!dated) return root;
  const number = String(serial).padStart(3, '0');
  const date = dateFormatter.format(new Date(id + 'T00:00:00.000Z'));
  return Object.freeze({
    path: '/transmission/' + id,
    title: `Ghost Signal · Daily Cryptogram ${number} · ${date}`,
    description: `Play Ghost Signal's daily audio cryptogram ${number} from ${date}. Recover its coded letters and decipher the hidden message. No account needed.`,
    image: origin + previewImagePath(id, theme),
    heading: `Ghost Signal cryptogram ${number}`,
    introCopy: `Play the daily audio cryptogram from ${date}. Recover its coded letters and decipher the hidden phrase. No account is needed to play.`,
  });
}
