/** Public social metadata: only immutable date/number, never puzzle contents. */
import { getPublishedPuzzle, PUZZLES } from '../backend/catalog.js';
import { SITE_ORIGIN, publicGameIntro, structuredDataScript } from './site-metadata.js';
import { challengeThemeQuery, previewImagePath, type ThemeId } from '../../web/src/theme-preference.js';

export const SHARE_ORIGIN = SITE_ORIGIN;
export interface TransmissionPreview { readonly id: string; readonly number: number }
export function publishedPreview(id: string, now: Date): TransmissionPreview | null {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(id)) return null;
  try {
    const puzzle = getPublishedPuzzle(id, now, PUZZLES);
    return Object.freeze({ id: puzzle.id, number: puzzle.number });
  } catch { return null; }
}
export function previewDate(id: string): string {
  return new Date(id + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function escaped(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}
/** Specialize safe public text/head tags; preserve the game's retained assets. */
export function transmissionHtml(template: string, preview: TransmissionPreview, theme?: ThemeId): string {
  const number = String(preview.number).padStart(3, '0');
  const title = `Ghost Signal · Daily Cryptogram ${number} · ${previewDate(preview.id)}`;
  const description = `Play Ghost Signal's daily audio cryptogram ${number} from ${previewDate(preview.id)}. Recover its coded letters and decipher the hidden message. No account needed.`;
  const canonical = `${SHARE_ORIGIN}/transmission/${preview.id}`;
  const image = SHARE_ORIGIN + previewImagePath(preview.id, theme);
  let html = template.replace(/<title>[^<]*<\/title>/, `<title>${escaped(title)}</title>`);
  const metas: Record<string, string> = { description, 'og:title': title, 'og:description': description,
    'og:url': canonical + challengeThemeQuery(preview.id, theme), 'og:image': image, 'og:image:alt': `Ghost Signal. Transmission ${number}, ${previewDate(preview.id)}.`,
    'twitter:title': title, 'twitter:description': description, 'twitter:image': image,
    'twitter:image:alt': `Ghost Signal. Transmission ${number}, ${previewDate(preview.id)}.` };
  for (const [name, value] of Object.entries(metas)) {
    const attribute = name.startsWith('og:') ? 'property' : 'name';
    const pattern = new RegExp(`<meta ${attribute}="${name}" content="[^"]*">`);
    if (!pattern.test(html)) throw new Error('Share metadata template is incomplete.');
    html = html.replace(pattern, `<meta ${attribute}="${name}" content="${escaped(value)}">`);
  }
  if (!/<link rel="canonical" href="[^"]*">/.test(html)) throw new Error('Share canonical template is incomplete.');
  html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${canonical}">`);
  const schema = structuredDataScript({ path: `/transmission/${preview.id}`, title, description,
    breadcrumbs: [{ name: 'Ghost Signal', path: '/' }, { name: 'Past puzzles', path: '/archive' }, { name: `Transmission ${number}`, path: `/transmission/${preview.id}` }] });
  if (html.includes('<!--SITE_STRUCTURED_DATA-->')) html = html.replace('<!--SITE_STRUCTURED_DATA-->', schema);
  else if (/<script id="site-structured-data" type="application\/ld\+json">[\s\S]*?<\/script>/.test(html)) html = html.replace(/<script id="site-structured-data" type="application\/ld\+json">[\s\S]*?<\/script>/, schema);
  else throw new Error('Share structured metadata template is incomplete.');
  if (html.includes('<!--PUBLIC_GAME_INTRO-->')) html = html.replace('<!--PUBLIC_GAME_INTRO-->', publicGameIntro(preview));
  else if (/<section id="public-game-intro"[\s\S]*?<\/section>/.test(html)) html = html.replace(/<section id="public-game-intro"[\s\S]*?<\/section>/, publicGameIntro(preview));
  else throw new Error('Share public introduction template is incomplete.');
  return html;
}
