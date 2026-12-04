/** Public editorial metadata only. Never import player data or puzzle contents. */
export const SITE_ORIGIN = 'https://ghostsignal.builtby2.co.uk';
export const SITE_NAME = 'Ghost Signal';
export const SITE_TITLE = 'Ghost Signal — Free Daily Cryptogram & Audio Puzzle';
export const SITE_DESCRIPTION = 'Play Ghost Signal, a free daily cryptogram carried by sound. Decode the hidden message, try past puzzles and compare your result. No account needed to play.';
export interface SeoPage {
  path: string;
  title: string;
  description: string;
  breadcrumbs?: ReadonlyArray<{ name: string; path: string }>;
}
function publicUrl(path: string): string {
  if (!/^\/(?:|archive|about|how-to-play|transmission\/20\d{2}-\d{2}-\d{2})$/.test(path)) throw new TypeError('Only canonical public page paths are supported.');
  return SITE_ORIGIN + path;
}
export function structuredDataScript(page: SeoPage): string {
  const url = publicUrl(page.path), website = SITE_ORIGIN + '/#website', game = SITE_ORIGIN + '/#game';
  const graph: Record<string, unknown>[] = [
    { '@type': 'WebSite', '@id': website, url: SITE_ORIGIN + '/', name: SITE_NAME,
      alternateName: 'Ghost Signal by BuiltBy2', description: SITE_DESCRIPTION, inLanguage: 'en',
      publisher: { '@id': 'https://builtby2.co.uk/#organization' } },
    { '@type': 'Organization', '@id': 'https://builtby2.co.uk/#organization', name: 'BuiltBy2 Ltd', url: 'https://builtby2.co.uk/' },
    { '@type': 'Game', '@id': game, name: SITE_NAME, url: SITE_ORIGIN + '/',
      description: SITE_DESCRIPTION, inLanguage: 'en', isAccessibleForFree: true,
      genre: ['Cryptogram', 'Word puzzle', 'Daily puzzle'], image: SITE_ORIGIN + '/preview/brand.png',
      numberOfPlayers: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 1 },
      publisher: { '@id': 'https://builtby2.co.uk/#organization' } },
    { '@type': page.path === '/archive' ? 'CollectionPage' : page.path === '/about' ? 'AboutPage' : 'WebPage',
      '@id': url + '#webpage', url, name: page.title, description: page.description, inLanguage: 'en',
      isPartOf: { '@id': website }, about: { '@id': game }, isAccessibleForFree: true,
      ...(page.breadcrumbs?.length ? { breadcrumb: { '@id': url + '#breadcrumb' } } : {}) },
  ];
  if (page.breadcrumbs?.length) graph.push({ '@type': 'BreadcrumbList', '@id': url + '#breadcrumb',
    itemListElement: page.breadcrumbs.map((item, index) => ({ '@type': 'ListItem', position: index + 1,
      name: item.name, item: publicUrl(item.path) })) });
  const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph })
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return `<script id="site-structured-data" type="application/ld+json">${json}</script>`;
}
export const HOME_STRUCTURED_DATA = structuredDataScript({ path: '/', title: SITE_TITLE, description: SITE_DESCRIPTION });

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}
/** Useful to every visitor before enhancement or when the game is unavailable. */
export function publicGameIntro(preview?: { id: string; number: number }): string {
  let heading = 'Ghost Signal — a free daily cryptogram';
  let description = 'A hidden message, carried by sound. Receive the transmission, match the coded letters and uncover the phrase. A new puzzle arrives every day at 00:00 UTC.';
  if (preview) {
    publicUrl('/transmission/' + preview.id);
    if (!Number.isSafeInteger(preview.number) || preview.number < 1) throw new TypeError('Invalid public transmission number.');
    const date = new Date(preview.id + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    heading = `Ghost Signal cryptogram ${String(preview.number).padStart(3, '0')}`;
    description = `Play the daily audio cryptogram from ${date}. Recover its coded letters and decipher the hidden phrase. No account is needed to play.`;
  }
  return `<section id="public-game-intro" class="public-game-intro" aria-labelledby="public-game-title"><h1 id="public-game-title">${escapeHtml(heading)}</h1><p>${escapeHtml(description)}</p><nav aria-label="About the puzzle"><a href="/how-to-play">How to play</a><a href="/archive">Past puzzles</a><a href="/about">About Ghost Signal</a></nav><noscript><p>Enable JavaScript to play the interactive puzzle. The guide and past-puzzle list work without it.</p></noscript></section>`;
}
