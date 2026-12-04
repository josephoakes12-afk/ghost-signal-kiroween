import { THEME_BACKGROUNDS, type ThemeId } from './theme-preference.js';

const INK = {
  original: { text: '#f1eddf', muted: '#b4baaf', accent: '#dab675', rule: '#3d4840', life: '#b6d4b6', spent: '#586159' },
  halloween: { text: '#f4e9d9', muted: '#c6b7be', accent: '#efb17b', rule: '#574953', life: '#dfc1cd', spent: '#746473' },
  winter: { text: '#f2f5f1', muted: '#adbfcb', accent: '#b8d9e8', rule: '#3d5364', life: '#c9e8f6', spent: '#596e82' },
  christmas: { text: '#f3eedf', muted: '#b5c3b3', accent: '#e2be79', rule: '#3d5547', life: '#f3db9f', spent: '#647368' },
} as const;

export function shareCardPalette(theme: ThemeId) {
  return { background: THEME_BACKGROUNDS[theme], ...INK[theme] };
}

/** A painting from the game's existing seasonal SVGs. Coordinates use the 1200 × 630 share frame. */
interface ShareDecoration {
  readonly file: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly mirror?: boolean;
}

const snow = { file: 'snowdrift', x: 0, y: 463, width: 1200, height: 195 };
const hut = { file: 'listening-hut', x: 809, y: 361, width: 262, height: 295 };
const SCENES: Readonly<Record<ThemeId, readonly ShareDecoration[]>> = {
  original: [],
  halloween: [
    { file: 'nocturne-corner', x: 0, y: 0, width: 188, height: 110 },
    { file: 'night-listener', x: 0, y: 342, width: 1200, height: 302.4, mirror: true },
    { file: 'attic-spirit', x: 929, y: 471, width: 77, height: 31 },
  ],
  winter: [
    { file: 'winter-frost', x: -4, y: -6, width: 133, height: 133 },
    snow, hut,
    { file: 'frost-ghost', x: 828, y: 492, width: 62, height: 62 },
    { file: 'snowman', x: 1015, y: 512, width: 72, height: 87 },
  ],
  christmas: [
    { file: 'christmas-garland', x: -4, y: -6, width: 171, height: 140 },
    { file: 'mini-lights', x: 425, y: -6, width: 352, height: 52 },
    snow, hut,
    { file: 'holly-ghost', x: 831, y: 482, width: 69, height: 69 },
    { file: 'ember-ghost', x: 1015, y: 501, width: 55, height: 55 },
  ],
};

export function shareCardDecorations(theme: ThemeId): readonly ShareDecoration[] {
  return SCENES[theme];
}
