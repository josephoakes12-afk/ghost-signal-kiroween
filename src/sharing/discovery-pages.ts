/** Public editorial pages only: no player data, catalog, clues or answers. */
import { SITE_ORIGIN, SITE_NAME, structuredDataScript } from './site-metadata.js';

export type DiscoveryPageSlug = 'how-to-play' | 'archive' | 'about';
export interface DiscoveryPage {
  readonly slug: DiscoveryPageSlug;
  readonly path: string;
  readonly label: string;
  readonly title: string;
  readonly description: string;
}
export const DISCOVERY_PAGES: readonly DiscoveryPage[] = [
  { slug: 'how-to-play', path: '/how-to-play', label: 'How to play',
    title: 'How to Play Ghost Signal | Daily Cryptogram Guide',
    description: 'Learn how to play Ghost Signal’s free daily cryptogram: receive the transmission, match coded letters and decipher the message before five mistakes.' },
  { slug: 'archive', path: '/archive', label: 'Archive',
    title: 'Ghost Signal Archive | Play Past Daily Cryptograms',
    description: 'Browse published Ghost Signal transmissions and play previous daily cryptogram puzzles. Each signal has one saved attempt, optional hints and a personal result.' },
  { slug: 'about', path: '/about', label: 'About',
    title: 'About Ghost Signal | Daily Cryptogram by BuiltBy2',
    description: 'Ghost Signal is a free daily cryptogram carried by sound. Discover its coded-message puzzles and the BuiltBy2 studio behind the game.' },
];

function escaped(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}
function head(page: DiscoveryPage): string {
  const image = SITE_ORIGIN + '/preview/brand.png';
  return `<meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta name="theme-color" content="#141917">
  <script src="/web/src/theme-init.js"></script>
  <title>${escaped(page.title)}</title>
  <meta name="description" content="${escaped(page.description)}">
  <meta name="robots" content="index,follow,max-image-preview:large">
  <link rel="canonical" href="${SITE_ORIGIN}${page.path}">
  <link rel="icon" href="/favicon.ico?v=2" sizes="16x16 32x32 48x48" type="image/x-icon">
  <link rel="icon" href="/assets/branding/favicon-96.png?v=2" sizes="96x96" type="image/png">
  <link rel="icon" href="/assets/branding/favicon.svg?v=2" sizes="any" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2" sizes="180x180">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${SITE_NAME}">
  <meta property="og:locale" content="en_GB">
  <meta property="og:title" content="${escaped(page.title)}">
  <meta property="og:description" content="${escaped(page.description)}">
  <meta property="og:url" content="${SITE_ORIGIN}${page.path}">
  <meta property="og:image" content="${image}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="Ghost Signal — a daily cryptogram, carried by sound.">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escaped(page.title)}">
  <meta name="twitter:description" content="${escaped(page.description)}">
  <meta name="twitter:image" content="${image}">
  <meta name="twitter:image:alt" content="Ghost Signal — a daily cryptogram, carried by sound.">
  <link rel="preload" href="/assets/fonts/instrument-serif-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/assets/legal.css">
  <link rel="stylesheet" href="/assets/discovery.css">
  <link rel="stylesheet" href="/assets/builtby2-credit.css">
  ${structuredDataScript({ path: page.path, title: page.title, description: page.description,
    breadcrumbs: [{ name: SITE_NAME, path: '/' }, { name: page.label, path: page.path }] })}`;
}
function navigation(page: DiscoveryPage): string {
  return `<a class="discovery-nav-link" href="/">Today</a>${DISCOVERY_PAGES.map(item =>
    `<a class="discovery-nav-link" href="${item.path}"${item.slug === page.slug ? ' aria-current="page"' : ''}>${item.label}</a>`).join('')}`;
}
const todayLink = '<a class="discovery-cta" href="/">Play today’s puzzle <span aria-hidden="true">→</span></a>';
function contents(page: DiscoveryPage): string {
  if (page.slug === 'how-to-play') return `
    <p class="discovery-eyebrow">The listening guide</p>
    <h1>How to play Ghost Signal</h1>
    <p class="discovery-lede">A free daily cryptogram, carried by sound. Receive a coded transmission and work out the hidden message, one letter at a time.</p>
    <div class="discovery-actions">${todayLink}<a class="discovery-text-link" href="/#how-to-play">Try the interactive walkthrough <span aria-hidden="true">↗</span></a></div>
    <ol class="discovery-steps">
      <li><h2>Receive the transmission</h2><p>Watch the signal arrive and resolve into coded letters. Sound is optional: the recovered letter puzzle is also shown on screen.</p></li>
      <li><h2>Match the letters</h2><p>Each coded letter stands for one answer letter throughout the message. Choose a blank and type; matching codes change together. Word lengths and repeated patterns help you find your way.</p></li>
      <li><h2>Keep the signal alive</h2><p>Letters are checked automatically. Correct guesses show green and a tick; incorrect guesses show red and a cross. Five distinct incorrect letter guesses end the attempt. The same wrong letter for the same code is not charged twice.</p></li>
      <li><h2>Ask for a little help</h2><p>Hints offers an optional written clue and one letter reveal. Revealed help stays with your attempt, and the letter hint is marked on your result.</p></li>
    </ol>
    <section class="discovery-section" aria-labelledby="daily-rules"><h2 id="daily-rules">One signal. One attempt.</h2>
      <p>A new puzzle arrives at <strong>00:00 UTC</strong>. Each transmission has one saved attempt, and your timer counts active play rather than time away from the puzzle.</p>
      <p>You can play as a guest. An optional account carries your saved history between devices and lets you publish results under a chosen display name. Leaderboards compare mistakes first, then active time.</p>
      <p>Ready for another signal? The <a href="/archive">archive of past daily cryptograms</a> keeps earlier published puzzles available.</p>
    </section>`;
  if (page.slug === 'archive') return `
    <p class="discovery-eyebrow">The transmission archive</p>
    <h1>Past Ghost Signal puzzles</h1>
    <p class="discovery-lede">Every earlier published transmission, ready to decipher. Pick a date to open its daily cryptogram, or explore the waveform view in the game.</p>
    <div class="discovery-actions">${todayLink}<a class="discovery-text-link" href="/#past-games">Open the interactive archive <span aria-hidden="true">↗</span></a></div>
    <section class="discovery-section discovery-archive-list" aria-labelledby="published-signals"><h2 id="published-signals">Choose a past transmission</h2>
      <!--PUBLISHED_TRANSMISSIONS-->
    </section>
    <section class="discovery-section" aria-labelledby="saved-signals"><h2 id="saved-signals">Your place is kept</h2>
      <p>Each puzzle has its own saved attempt. Returning to a transmission restores your progress rather than giving you a fresh start. Optional clues and letter hints follow the same rules as today’s puzzle.</p>
      <p>New to the station? Read <a href="/how-to-play">how to play Ghost Signal</a> before receiving your first message.</p>
    </section>`;
  return `
    <p class="discovery-eyebrow">A daily message from BuiltBy2</p>
    <h1>About Ghost Signal</h1>
    <p class="discovery-lede">A daily cryptogram with a different arrival: a short coded transmission. Watch the signal resolve into letters, then use their patterns to uncover a message.</p>
    <div class="discovery-actions">${todayLink}<a class="discovery-text-link" href="/how-to-play">Learn how to play <span aria-hidden="true">→</span></a></div>
    <section class="discovery-section" aria-labelledby="daily-puzzle"><h2 id="daily-puzzle">A small daily ritual</h2>
      <p>Ghost Signal is a free word puzzle for your browser. A new message arrives at 00:00 UTC, with optional hints, saved progress and an <a href="/archive">archive of earlier transmissions</a>.</p>
      <p>The sound sets the scene; the message can also be deciphered visually. Seasonal themes and name-generated ghost avatars give the station its character without changing the puzzle rules.</p>
    </section>
    <section class="discovery-section" aria-labelledby="play-your-way"><h2 id="play-your-way">Start with the puzzle</h2>
      <p>No account is needed to play. If you choose to create one, your server-saved history can travel between devices, support streaks and appear on leaderboards under your chosen public name.</p>
      <p>Result cards are designed to share how you did without giving away the answer.</p>
    </section>
    <section class="discovery-section" aria-labelledby="the-studio"><h2 id="the-studio">Made by BuiltBy2</h2>
      <p>Ghost Signal is made by <a href="https://builtby2.co.uk/">BuiltBy2 Ltd</a>. For help with the game or to get in touch, email <a href="mailto:support@builtby2.co.uk">support@builtby2.co.uk</a>.</p>
      <p>Our <a href="/privacy.html">privacy policy</a> explains saved progress and optional accounts; the <a href="/terms.html">terms of use</a> cover playing fairly.</p>
    </section>`;
}

/** Trusted build-time footer fragment is copied unchanged from the approved standard. */
export function discoveryPageHtml(slug: DiscoveryPageSlug, footerCredit: string): string {
  const page = DISCOVERY_PAGES.find(item => item.slug === slug);
  if (!page) throw new TypeError('Unknown public discovery page.');
  if (!footerCredit.includes('data-builtby2-credit') || !footerCredit.includes('https://builtby2.co.uk/')) throw new TypeError('Approved footer credit is required.');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  ${head(page)}
</head>
<body class="discovery-page">
  <a class="skip-link" href="#content">Skip to content</a>
  <header class="discovery-header">
    <a class="legal-brand" href="/" aria-label="Ghost Signal home"><img src="/assets/branding/ghost-signal-mark.svg" width="28" height="28" alt="">Ghost Signal</a>
    <nav class="discovery-nav" aria-label="Site navigation">${navigation(page)}</nav>
  </header>
  <main id="content" class="legal-content discovery-content">
    ${contents(page)}
  </main>
  <footer class="discovery-footer">
    <nav aria-label="Legal"><a href="/terms.html">Terms of use</a><a href="/privacy.html">Privacy policy</a></nav>
    <p>Ghost Signal · BuiltBy2</p>
    ${footerCredit.trim()}
  </footer>
</body>
</html>
`;
}
