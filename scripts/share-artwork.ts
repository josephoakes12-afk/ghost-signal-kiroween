/** Build-time artwork. Only public date/number, a sampled wave and the selected skin enter the card. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { previewDate, type TransmissionPreview } from '../src/sharing/public-preview.js';
import { shareCardDecorations, shareCardPalette } from '../web/src/share-card-art.js';
import { signalLights, signalLightWire } from '../web/src/seasonal-signal.js';
import { isThemeId, seasonalTheme, type ThemeId } from '../web/src/theme-preference.js';

const assetUris = new Map<string, string>();
function decorationSource(file: string): string {
  let uri = assetUris.get(file);
  if (!uri) {
    const svg = readFileSync(resolve('web/public/assets/seasonal', file + '.svg'));
    uri = 'data:image/svg+xml;base64,' + svg.toString('base64');
    assetUris.set(file, uri);
  }
  return uri;
}

/** Shared background for both the downloadable result and its link preview. */
export function shareSceneSvg(theme: ThemeId): string {
  const layers = shareCardDecorations(theme).map(({ file, x, y, width, height, mirror }) => {
    const transform = mirror ? ` transform="translate(${2 * x + width} 0) scale(-1 1)"` : '';
    return `<image x="${x}" y="${y}" width="${width}" height="${height}"${transform} xlink:href="${decorationSource(file)}"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630"><rect width="1200" height="630" fill="${shareCardPalette(theme).background}"/>${layers.join('')}</svg>`;
}

function lightWave(path: string): string {
  const bulbs = signalLights(path, 32, 88, 280);
  const colors: Record<string, string> = { warm: '#edc87a', red: '#e7998e', ice: '#b0daea', green: '#a0caaa' };
  return `<g transform="translate(61 158) scale(3.85 2.3)">
    <path d="${signalLightWire(bulbs)}" fill="none" stroke="#a9a991" stroke-width=".65"/>
    ${bulbs.map(b => `<g transform="translate(${b.x} ${b.y})">
      <circle r="2.8" fill="${colors[b.colour]}" opacity=".15"/>
      <ellipse rx="1.05" ry="1.6" fill="${colors[b.colour]}"/>
      <circle cx="-.25" cy="-.5" r=".32" fill="#fff9e9"/></g>`).join('')}
    </g>`;
}

export function previewSvg(preview: TransmissionPreview | null, waveformPath?: string, theme?: ThemeId, scenePng?: Buffer): string {
  if (preview && (!/^20\d{2}-\d{2}-\d{2}$/.test(preview.id) || !Number.isSafeInteger(preview.number) || preview.number < 1)) throw new TypeError('Invalid preview.');
  if (preview && (!waveformPath || waveformPath.length > 12000 || !/^[ML .\d-]+$/.test(waveformPath))) throw new TypeError('A validated recording waveform is required.');
  const heights = [16, 31, 21, 48, 66, 34, 88, 50, 24, 68, 106, 46, 73, 34, 124, 63, 87, 41, 99, 61, 140, 88, 44, 103, 59, 120, 70, 44, 97, 55, 76, 32, 62, 24, 42, 20, 30, 15];
  const bars = heights.map((height, i) => `<path d="M${75 + i * 28.4} ${332 - height / 2}v${height}"/>`).join('');
  const wave = preview ? `<path transform="translate(47 185) scale(3.95 3.3)" stroke-width="0.7" d="${waveformPath}"/>` : bars;
  const label = preview ? `TRANSMISSION ${String(preview.number).padStart(3, '0')}` : 'ONE DAILY TRANSMISSION';
  const date = preview ? previewDate(preview.id) : 'A daily cryptogram. Carried by sound.';
  const skin = preview && (isThemeId(theme) ? theme : seasonalTheme(new Date(preview.id + 'T00:00:00Z')));
  if (preview && skin && skin !== 'original') {
    const ink = shareCardPalette(skin);
    const scene = scenePng ? `<image width="1200" height="630" xlink:href="data:image/png;base64,${scenePng.toString('base64')}"/>` : shareSceneSvg(skin);
    const signal = skin === 'halloween' ? `<path transform="translate(47 153) scale(3.95 2.4)" stroke-width="0.7" stroke="${ink.accent}" fill="none" d="${waveformPath}"/>` : lightWave(waveformPath!);
    return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630" viewBox="0 0 1200 630">
      ${scene}
      <text x="112" y="127" font-family="Instrument Serif" font-size="86" fill="${ink.text}">GHOST</text>
      <text x="116" y="160" font-family="Space Grotesk Light" font-size="18" letter-spacing="8" fill="${ink.accent}">SIGNAL</text>
      <text x="1126" y="94" text-anchor="end" font-family="Space Grotesk Light" font-size="22" fill="${ink.accent}">${label}</text>
      ${signal}
      <text x="74" y="416" font-family="Instrument Serif" font-size="56" fill="${ink.text}">${date}</text>
      <text x="76" y="461" font-family="Space Grotesk Light" font-size="22" fill="${ink.muted}">ghostsignal.builtby2.co.uk</text>
      </svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
    <rect width="1200" height="630" fill="#141917"/>
    <text x="72" y="117" font-family="Instrument Serif" font-size="84" fill="#f1eddf">GHOST</text>
    <text x="76" y="154" font-family="Space Grotesk Light" font-size="19" letter-spacing="8" fill="#dab675">SIGNAL</text>
    <text x="1128" y="88" text-anchor="end" font-family="Space Grotesk Light" font-size="20" fill="#dab675">${label}</text>
    <g fill="none" stroke="#dab675" stroke-width="3" stroke-linecap="round">${wave}</g>
    <text x="72" y="493" font-family="Instrument Serif" font-size="52" fill="#f1eddf">${date}</text>
    <path d="M74 537H1128" stroke="#3d4840"/>
    <text x="74" y="578" font-family="Space Grotesk Light" font-size="19" fill="#b4baaf">ghostsignal.builtby2.co.uk</text>
    <text x="1128" y="578" text-anchor="end" font-family="Space Grotesk Light" font-size="19" fill="#b4baaf">Receive. Decipher.</text>
  </svg>`;
}
