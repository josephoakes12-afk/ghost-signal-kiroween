/** Seasonal clothes for the existing name-seeded Ghost Signal cast.
 * Original v2 artwork and its native contracts stay untouched. No name text is
 * placed in an SVG: every colour and path below comes from a fixed local table.
 */
import { playerAvatarSpec } from './player-avatar.js';

export type SeasonalAvatarTheme = 'halloween' | 'winter' | 'christmas';
export interface Shape { tag: 'circle' | 'path' | 'g'; attributes: Record<string, string>; children?: Shape[] }
export interface SeasonalAvatarSpec {
  readonly version: 1;
  readonly baseVersion: 2;
  readonly theme: SeasonalAvatarTheme;
  readonly seed: number;
  readonly silhouette: number;
  readonly eyes: number;
  readonly mouth: number;
  readonly mirrored: boolean;
  readonly palette: number;
  readonly wardrobe: number;
  readonly pattern: number;
  readonly character: string;
  readonly background: string;
  readonly halo: string;
  readonly body: string;
  readonly accent: string;
  readonly fabric: string;
  readonly trim: string;
  readonly ink: string;
}

// background, halo, ghost, brass/light, wool, snow/fur, face. Keep clothing
// darker than the ghost, so a character remains readable at leaderboard size.
const PALETTES = {
  halloween: [
    ['#1b1722', '#705668', '#ded3bc', '#ffd083', '#755569', '#c3a49b', '#251c2b'],
    ['#161e24', '#466474', '#c9d5c9', '#c9efcf', '#526575', '#9fafa5', '#16202a'],
    ['#251923', '#805260', '#e8cfc5', '#ffb488', '#8e5961', '#c09892', '#291924'],
    ['#1d201b', '#64674b', '#d8d5ac', '#dfdf81', '#666947', '#aba986', '#20231b'],
    ['#1b1c2c', '#63597d', '#d6cfe2', '#efc0fb', '#665681', '#ab9fbf', '#211c31'],
    ['#261d19', '#7b5741', '#e9cdab', '#ffbb62', '#865f48', '#c0a087', '#2c201e'],
    ['#172225', '#516965', '#c9dcd0', '#c8f2b0', '#506f68', '#95b7ac', '#172a29'],
    ['#221a25', '#735570', '#e2d3c9', '#e9bb8d', '#745774', '#bca4b1', '#261c2c'],
  ],
  winter: [
    ['#122633', '#315568', '#d7edf0', '#d9be7d', '#6d9fab', '#edf5ed', '#17303a'],
    ['#1b2835', '#43536b', '#e2e9f0', '#d8be91', '#9e829f', '#f2efe5', '#28303d'],
    ['#172b2c', '#3b625b', '#d8e6d7', '#d3b87b', '#779a85', '#edf1df', '#1b3530'],
    ['#1b273a', '#44577e', '#dce6f6', '#c9b17c', '#718bb7', '#f4f0dd', '#202d46'],
    ['#292637', '#625370', '#e8dfec', '#e4bc8a', '#a87d92', '#f4ece4', '#352b3d'],
    ['#203132', '#547477', '#f0eadb', '#d6b36a', '#b38b61', '#fcf3dc', '#2c3736'],
    ['#182c36', '#426a7b', '#d0e5e9', '#dbba76', '#668f9c', '#f0f6ec', '#17313d'],
    ['#232e34', '#56646e', '#e1e8e7', '#d7c387', '#8a9eae', '#f1f3ea', '#26343c'],
  ],
  christmas: [
    ['#1b2c27', '#40624c', '#e1ead7', '#e3bd70', '#b8655d', '#f2ead8', '#24372b'],
    ['#292936', '#5c5069', '#eee3ed', '#e8c28c', '#8e748f', '#faf0df', '#372d3e'],
    ['#263028', '#657147', '#f1ead5', '#dfba6b', '#78975d', '#faf1d7', '#333b24'],
    ['#2e2528', '#735557', '#f1e6dc', '#e2b97a', '#bd736f', '#fbf0dd', '#442d31'],
    ['#172e32', '#3f6a6b', '#e0efdf', '#d4bb77', '#629b91', '#f6efdf', '#233c39'],
    ['#2d2b25', '#6a6147', '#eee6ce', '#e1bf6e', '#a78955', '#fff2d6', '#3c3528'],
    ['#202b3b', '#4f6081', '#e1e6f0', '#dcb778', '#9c6d78', '#f5eedd', '#283449'],
    ['#252e27', '#53694d', '#e4ebda', '#d6b781', '#6e8b6b', '#f5ecdc', '#28392b'],
  ],
} as const;

export const SEASONAL_AVATAR_CHARACTERS = {
  halloween: ['Bramble Witch', 'Attic Bat', 'Lantern Keeper', 'Midnight Cat', 'Moth Caller', 'Wax Drifter', 'Crescent Seer', 'Pumpkin Page',
    'Cobweb Clerk', 'Crypt Count', 'Raven Post', 'Bone Rattler', 'Bell Tower', 'Night Operator', 'Mushroom Scout', 'Sheet Spectre'],
  winter: ['Snowcap', 'Pine Trapper', 'Earmuff', 'Crystal Keeper', 'Snow Beret', 'Polar Hood', 'Longstocking', 'Ski Scout',
    'Twin Pom', 'Frost Ranger', 'Stargazer', 'Quilted Cap', 'Moon Keeper', 'Snow Bow', 'Cocoa Cowl', 'Northern Light'],
  christmas: ['Father Frost', 'Spruce Elf', 'Reindeer', 'Holly Keeper', 'Bell Ringer', 'Christmas Pudding', 'Candy Cane', 'Toy Soldier',
    'Snow Angel', 'Gingerbread', 'Star Choir', 'Gift Wrapper', 'Festive Robin', 'Sugar Plum', 'Yule Lantern', 'Tinsel Tree'],
} as const;

// These are the original v2 bodies and expressions, not a replacement identity.
const BODIES = [
  'M18 46V31a14 14 0 0 1 28 0v15l-7-4-7 5-7-5Z',
  'M18 46V32c0-10 6-16 14-16s14 6 14 16v14l-6-3-8 5-8-5Z',
  'M17 46l2-16c1-8 6-13 13-13s12 5 13 13l2 16-8-3-7 5-7-5Z',
  'M14 42c3-3 3-8 3-12a15 15 0 0 1 30 0c0 4 0 9 3 12l-9 6-9-4-9 4Z',
  'M21 49V28c0-8 4-14 11-14s11 6 11 14v21l-6-5-5 6-5-6Z',
  'M15 42c0-3 3-5 3-10a14 14 0 0 1 28 0c0 5 3 7 3 10a6 6 0 0 1-11 3 7 7 0 0 1-12 0 6 6 0 0 1-11-3Z',
  'M17 47l3-17c2-10 8-15 17-15l-2 5c7 0 10 6 10 12l2 15-8-4-7 6-7-6Z',
  'M17 46V31c0-7 4-12 10-14l5 4 5-4c6 2 10 7 10 14v15l-8-3-7 6-7-6Z',
  'M17 45c3-5 1-10 2-15 1-8 6-14 13-14s12 6 13 14c1 5-1 10 2 15l-5 3-5-3-5 5-5-5-5 3Z',
] as const;
const EYES = ['M26 30v4m12-4v4', 'M25 32h3m8 0h3', 'M25 33l2-3 2 3m6 0 2-3 2 3', 'M26 30v4m9-2h5',
  'M24 31q3 4 6 0m4 0q3 4 6 0', 'M25 31l3 2-3 2m14-4-3 2 3 2', 'M26 32v1m12-3v4', 'M24 33q3-5 6 0m4 0q3-5 6 0'] as const;
const MOUTHS = ['M29 39h6', 'M29 38q3 4 6 0', 'M30 38q2-2 4 0q1 4-2 4t-2-4Z', 'M29 40q3-3 6 0', 'M30 39h4m-2-1v2', 'M29 38q3 2 6-1'] as const;

// The familiar nine cuts of the sheet in torn muslin. The large cutouts, angled
// cheek planes and single pin of reflected light still read in a 24px badge.
const SHROUDS = [
  'M14 53q5-12 4-21-1-15 14-17 14 1 14 17 0 10 5 19l-10-4-1 8-7-6-6 8-3-9Z',
  'M16 52q4-9 2-20-1-14 13-17 16 0 16 17-2 9 2 17l-8-3-5 11-4-8-8 6 1-8Z',
  'M12 48q7-6 8-19 1-12 13-14 12 1 13 14l1 11 6 10-11-5-3 9-6-5-9 7 1-10Z',
  'M10 47q8-7 8-17 0-12 14-16 15 2 15 16 0 10 8 17l-12-3 2 8-11-5-6 9-4-10-7 5 2-7Z',
  'M17 54q5-13 4-25-1-13 11-17 13 5 12 18-1 12 4 22l-8-5-5 10-4-8-7 7 1-9Z',
  'M12 47q4-5 5-17 0-12 15-16 15 4 15 17 1 9 6 17l-9-4 1 6-9-3-5 10-5-10-8 7 1-10Z',
  'M14 52q5-9 5-21 1-15 18-17l-3 6q10 0 12 11l1 11 6 7-11-3v7l-8-4-8 8-1-9Z',
  'M14 52q4-12 4-22 0-10 9-15l5 6 5-6q10 5 10 16 0 11 4 19l-10-4 2 7-9-4-7 8-3-9Z',
  'M13 51q6-7 5-20 0-14 13-16 15 0 16 15-2 11 5 19l-9-4-2 7-6-4-6 9-5-9-5 6 1-8Z',
] as const;
const SOCKETS = [
  'M21 29q2-3 9 2l-2 5q-6 2-7-7Zm13 2q4-4 9-3 1 7-6 8Z',
  'm21 30 9-1-2 6-5 1Zm13-1 9 1-2 5-5 1Z',
  'm21 34 3-7 6 5-2 4Zm13-2 6-5 3 6-7 3Z',
  'M21 27q5 0 9 4l-3 6-5-3Zm13 5 9-4q0 7-8 7Z',
  'M21 30q4 2 9 0-1 7-7 6Zm13 0q6 2 9-1l-1 6-5 1Z',
  'm21 27 9 5-8 5 2-5Zm13 5 9-5-2 5 1 4Z',
  'M21 30q5-3 9 1l-2 4-5-1Zm13 0q3-3 8-3l1 6-6 4Z',
  'M21 33q2-8 9-3l-2 5-4 1Zm13-3q7-5 9 3l-6 3Z',
] as const;
const PIN_LIGHTS = ['M25 31v1m13-1v1', 'M25 31h1m11 1h1', 'M25 32h1m12-1v1', 'M25 32v1m13-1h1'] as const;
const HOWLS = [
  'm25 38 4 2 3-1 4 1 4-3-2 5-5 2-6-2Z',
  'm24 37 5 3 3-1 4 1 4-3-2 6-2-2-2 4-3-3-2 1Z',
  'M28 40q2-5 6-2 3 3 0 10l-5-2Z',
  'M25 44q1-8 8-7 5 0 6 5l-4-2-2 5-3-4Z',
  'm26 39 4 1 2-3 2 3 5-2-3 5-3-2-3 3Z',
  'm25 39 5 1 8-3-1 4-4 1-1 4-2-4-3 1Z',
] as const;
const HALOS = ['M13 20a24 24 0 0 1 38 0M10 27a24 24 0 0 0 7 24m30 0a24 24 0 0 0 7-24',
  'M11 23a23 23 0 0 1 42 0M9 33a23 23 0 0 0 46 0',
  'M13 19l5-5m28 0 5 5M9 29v7m46-7v7M15 47l5 5m24 0 5-5',
  'M14 17a25 25 0 0 1 36 0M8 30v5m48-5v5M15 49a25 25 0 0 0 34 0'] as const;

function mixed(value: number): number {
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b) >>> 0;
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}
export function seasonalAvatarSpec(name: string, theme: SeasonalAvatarTheme): SeasonalAvatarSpec {
  const base = playerAvatarSpec(name), details = mixed(base.seed ^ 0xa17e2b39);
  const palette = (details >>> 8) % 8, wardrobe = (details >>> 1) % 16, pattern = (details >>> 19) % 4;
  const [background, halo, body, accent, fabric, trim, ink] = PALETTES[theme][palette];
  return { version: 1, baseVersion: 2, theme, seed: base.seed, silhouette: base.silhouette,
    eyes: base.eyes, mouth: base.mouth, mirrored: base.mirrored, palette, wardrobe, pattern,
    character: SEASONAL_AVATAR_CHARACTERS[theme][wardrobe], background, halo, body, accent, fabric, trim, ink };
}
const fill = (d: string, color: string): Shape => ({ tag: 'path', attributes: { d, fill: color } });
const line = (d: string, color: string, width = '1.2'): Shape => ({ tag: 'path', attributes: {
  d, fill: 'none', stroke: color, 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
} });
const circle = (cx: number, cy: number, r: number, color: string): Shape => ({ tag: 'circle', attributes: {
  cx: String(cx), cy: String(cy), r: String(r), fill: color,
} });
const star = (color: string): Shape => fill('M32 9l1.5 3 3.3.5-2.4 2.4.6 3.3-3-1.6-3 1.6.6-3.3-2.4-2.4 3.3-.5Z', color);
const holly = (color: string): Shape => fill('M35 16l1-4 3 1 2-3 1 4 4 1-3 2 1 3-4-1-3 2-1-3-4-1Z', color);

interface Clothes { back: Shape[]; head: Shape[]; neck: Shape[] }
function halloweenClothes(s: SeasonalAvatarSpec): Clothes {
  const back: Shape[] = [], head: Shape[] = [], neck: Shape[] = [];
  switch (s.wardrobe) {
    case 0: head.push(fill('M13 25q5-5 11-5l4-15q7 2 12 11l-6-3 5 8q7 1 10 5-16 3-36-1Z', s.fabric),
      line('M24 20q6 2 13 .4', s.accent, '2')); break;
    case 1: back.push(fill('M21 27Q15 16 5 18q5 6 4 14 5-2 7 5l7-1Zm22 0q6-11 16-9-5 6-4 14-5-2-7 5l-7-1Z', s.fabric));
      head.push(fill('m21 24-1-12 8 8m8 0 8-8-1 12', s.fabric)); break;
    case 2: head.push(fill('M17 24q0-12 14-12 12 0 15 10l-8 4-11-4Z', s.fabric), line('M20 22q12-4 24 1', s.accent));
      neck.push(fill('m40 45 4-4 4 4-1 8h-6Z',s.fabric), fill('M42 46h4v5h-4Z',s.accent)); break;
    case 3: head.push(fill('m17 27 1-17 10 8q5-2 9 0l10-8-1 17q-14-8-29 0Z',s.fabric),
      fill('m20 19 .5-5 4 4Zm20-1 4-4-.5 5Z',s.trim)); break;
    case 4: back.push(fill('M19 27Q8 15 6 19q-2 10 8 17-8 0-4 8 4 4 13-2Zm26 0q11-12 13-8 2 10-8 17 8 0 4 8-4 4-13-2Z',s.fabric));
      head.push(line('M28 20q0-7-5-9m13 9q0-7 5-9',s.accent)); break;
    case 5: head.push(fill('M25 21V11l3 1 2-1 2 3 4-1v9Z',s.trim), fill('M28 11q-5-5 2-10 0 4 2 6 1 3-4 4Z',s.accent),
      line('M22 22q8 3 17 0',s.fabric,'2.4')); break;
    case 6: head.push(fill('M18 25q3-13 14-15 11 3 14 15l-14-6Z',s.fabric),
      fill('M35 11q-6 0-7 5 1 4 6 4-3 2-6 0-5-4-1-8 3-3 8-1Z',s.accent)); break;
    case 7: head.push(fill('M16 23q0-9 7-10 4-4 10-1 6-2 10 2 5 3 5 10-16-4-32-1Z',s.accent),
      line('M25 15q-4 3-4 7m17-7q4 3 5 7m-12-9q-2-5 3-7',s.fabric,'1.7')); break;
    case 8: head.push(fill('M18 25q1-12 13-13 11 1 15 12Z',s.fabric),
      line('m21 21 8-8m-3 10 4-10m-6 5q3 1 5 1m-8 2q4 1 7 2',s.trim));
      neck.push(line('m20 45 7 3 4-4 5 4 7-3',s.accent,'2')); break;
    case 9: back.push(fill('m14 32 12 6 7 6 17-12-3 22-14-5-16 6Z',s.fabric));
      neck.push(fill('m19 41 13 4 13-4-5 10-8-5-8 5Z',s.fabric),circle(32,47,1.9,s.accent)); break;
    case 10: head.push(fill('M18 23q5-9 15-10l9-7-2 8 7-1-5 8 6 3q-12-2-28 2Z',s.fabric),
      line('m30 20 11-11m-7 8 6-1',s.accent)); break;
    case 11: head.push(fill('M19 24q1-11 13-12 10 1 13 12Z',s.fabric),
      line('m26 16 10 5m-10 0 10-5',s.trim,'2.1'));
      neck.push(line('M23 46h18m-13 0-1 4m6-4v5m5-5 1 4',s.trim,'1.6')); break;
    case 12: head.push(fill('m18 23 14-16 15 16-5 2-10-11-11 12Z',s.fabric), circle(32,19,3,s.accent),
      line('M32 17v2l1 1',s.ink,'1')); break;
    case 13: head.push(line('M15 27V24q0-14 17-14t17 14v3',s.fabric,'3.4'),
      fill('M14 24h6v12h-6Zm30 0h6v12h-6Z',s.fabric),line('M47 35q-1 6-8 6',s.accent,'1.6')); break;
    case 14: head.push(fill('M12 25q7-16 20-17 13 1 20 17-19 4-40 0Z',s.fabric),
      circle(25,19,1.9,s.trim),circle(36,15,2.4,s.trim),circle(42,21,1.3,s.trim)); break;
    case 15: back.push(fill('M13 45q2-8 2-17 0-15 17-17t17 17q0 12 3 18l-7-2-5 5-6-3-7 5-5-5-5 2Z',s.fabric));
      head.push(line('M21 23q1-9 11-10m7 5 4 5',s.trim,'1.4')); break;
  }
  return { back, head, neck };
}
function scarf(s: SeasonalAvatarSpec, kind: number): Shape[] {
  switch (kind % 6) {
    case 0: return [fill('M19 43q13 5 26 0l-1 5q-12 4-24 0Zm15 5h6l1 9-6-1Z', s.fabric),
      line('M22 46q10 3 20 0m-6 7 4 .5', s.trim)];
    case 1: return [fill('M19 44q13-4 26 0l-3 7H22Z', s.fabric), line('M24 46v3m5-4v5m6-5v5m5-4v3', s.trim, '1')];
    case 2: return [fill('M18 44l8-2 6 4 6-4 8 2-6 8-8-3-8 3Z', s.fabric),
      line('M20 45l5 4 7-3 7 3 5-4', s.trim, '1.6')];
    case 3: return [fill('M20 44q12 4 24 0v5l-9 2-3-2-3 2-9-2Z', s.trim),
      fill('M27 45l5 3-5 4Zm10 0-5 3 5 4Z', s.fabric), circle(32, 48, 1.7, s.accent)];
    case 4: return [fill('M21 43l11 4 11-4 4 9-15 4-15-4Z', s.fabric),
      line('M22 48l10 3 10-3m-10-1v7', s.trim, '1')];
    default: return [fill('M20 43q12 5 24 0l-2 7-10 2-10-2Z', s.fabric),
      line('M23 47q9 3 18 0', s.accent, '2')];
  }
}
function winterClothes(s: SeasonalAvatarSpec): Clothes {
  const back: Shape[] = [], head: Shape[] = [], neck = scarf(s, s.wardrobe);
  switch (s.wardrobe) {
    case 0: head.push(fill('M19 23q0-12 13-12t13 12Z', s.fabric), line('M19 23q13-2 26 0', s.trim, '4'), circle(32, 9, 3.5, s.trim)); break;
    case 1: back.push(fill('M17 22q0-12 15-12t15 12v15l-7-4V22H24v11l-7 4Z', s.fabric));
      head.push(fill('M20 18q12-9 24 0v6q-12-4-24 0Z', s.trim), line('M19 27v7m26-7v7', s.trim, '3')); break;
    case 2: back.push(line('M16 30v-6a16 16 0 0 1 32 0v6', s.fabric, '3'));
      head.push(circle(17, 31, 4.5, s.fabric), circle(47, 31, 4.5, s.fabric), line('M16 29v4m32-4v4', s.trim, '2')); break;
    case 3: head.push(fill('M20 23l-1-9 7 5 6-10 6 10 7-5-1 9Z', s.fabric),
      line('M21 23h22m-11-10v8', s.trim, '1.8'), circle(32, 22, 1.8, s.accent)); break;
    case 4: head.push(fill('M16 19c2-8 23-12 30-4 4 5-1 8-7 8H22Z', s.fabric),
      line('M21 23h22', s.trim, '3'), circle(29, 10, 1.8, s.accent)); break;
    case 5: back.push(fill('M14 34V22Q15 9 32 7q17 2 18 15v12l-6-7V22H20v5Z', s.fabric));
      head.push(line('M18 25q0-12 14-12t14 12', s.trim, '4'), circle(45, 24, 1.8, s.accent)); break;
    case 6: head.push(fill('M19 23c0-14 15-18 25-12 5 3 6 8 9 10l-8 2q-7-8-13-6l12 6Z', s.fabric),
      line('M19 23q13-2 26 0', s.trim, '4'), circle(53, 21, 3, s.trim)); break;
    case 7: head.push(fill('M19 20q13-5 26 0v5q-13-3-26 0Z', s.fabric),
      fill('M22 19h9v5h-9Zm11 0h9v5h-9Z', s.halo), line('M24 21h5m6 0h5m-9 0h2', s.trim, '1.5')); break;
    case 8: head.push(fill('M20 23V19q1-8 12-8t12 8v4Z', s.fabric), circle(22, 11, 3.5, s.trim),
      circle(42, 11, 3.5, s.trim), line('M21 22h22', s.trim, '3')); break;
    case 9: back.push(fill('M15 34V22q0-12 17-13 17 1 17 13v12l-6-8H21Z', s.halo));
      head.push(line('M18 24q1-11 14-11t14 11', s.trim, '5'), line('M25 16l3 2m8-2-3 2', s.fabric, '1.2')); break;
    case 10: head.push(fill('M19 23l9-16q2-4 5 0l12 16Z', s.fabric), line('M19 23h26', s.trim, '3'), star(s.accent)); break;
    case 11: head.push(fill('M19 23v-6q2-8 13-8t13 8v6Z', s.fabric),
      fill('M18 23q14-5 28 0l-3 3H21Z', s.halo), line('M27 13v7m10-7v7', s.trim, '1')); break;
    case 12: back.push(fill('M13 46l5-23Q20 10 32 8q13 2 15 15l4 23-8 5-11-4-11 4Z', s.fabric));
      head.push(line('M20 24q0-11 12-11t12 11', s.trim, '3'), fill('M34 12a4 4 0 1 0 4 5 4 4 0 0 1-4-5Z', s.accent)); break;
    case 13: head.push(line('M19 23q13-5 26 0', s.fabric, '3'),
      fill('M29 18q-10-8-11 1t11 3q10 6 13-2t-11-2Z', s.fabric), circle(30, 20, 2.2, s.trim)); break;
    case 14: back.push(fill('M15 34V22Q17 9 32 8q15 1 17 14v12l-6-8H21Z', s.fabric));
      head.push(line('M18 24q0-11 14-11t14 11', s.trim, '4'));
      neck.push(fill('M38 45h9v9h-9Z', s.accent), line('M47 47h2q4 3-2 5m-7-10q-2-2 0-4', s.trim, '1.2')); break;
    default: back.push(fill('M16 32V23Q16 10 29 8l7 5q12 0 12 11v8l-7-9H23Z', s.fabric));
      head.push(line('M20 24q1-10 12-10t12 10', s.trim, '3'), line('M25 17l4 2 4-2 4 2', s.accent, '1.3')); break;
  }
  return { back, head, neck };
}
function christmasClothes(s: SeasonalAvatarSpec): Clothes {
  const back: Shape[] = [], head: Shape[] = [], neck = scarf(s, s.wardrobe + 2);
  switch (s.wardrobe) {
    case 0: head.push(fill('M19 23q2-15 16-14c11 0 13 10 18 13l-5 4q-6-10-13-10l10 7Z', s.fabric),
      line('M19 23q13-2 26 0', s.trim, '4.5'), circle(52, 24, 3.5, s.trim)); break;
    case 1: head.push(fill('M19 23q2-14 10-17l7 8q8-5 14 1l-7 8Z', s.fabric),
      fill('M19 23l4-4 4 4 5-4 5 4 5-4 3 4v3H19Z', s.trim), circle(50, 16, 2.5, s.accent)); break;
    case 2: back.push(line('M23 22V13l-5-5m5 9-7-2m4-5V7m21 15V13l5-5m-5 9 7-2m-4-5V7', s.accent, '2.4'));
      head.push(line('M20 23q12-5 24 0', s.fabric, '4'), circle(39, 22, 2, s.accent)); break;
    case 3: head.push(line('M19 23q13-5 26 0', s.fabric, '3.5'), holly('#70916a'),
      fill('M37 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0m4 2a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0', '#c97a70')); break;
    case 4: head.push(fill('M20 23q0-12 12-12t12 12Z', s.fabric), line('M20 23h24', s.trim, '3.5'),
      fill('M28 12v-2q0-5 4-5t4 5v2l2 2H26Z', s.accent), circle(32, 15, 1.5, s.accent)); break;
    case 5: head.push(fill('M18 23q0-13 14-13t14 13Z', '#9b7762'),
      fill('M19 19q1-10 13-10t13 10l-4-2-3 4-4-3-4 3-4-4-4 3Z', s.trim), holly('#70916a'), circle(38, 17, 2, '#c97a70')); break;
    case 6: head.push(fill('M19 23q0-15 13-16 11 0 17 9l-5 6q-4-9-11-8l12 9Z', s.fabric),
      line('M25 14l4 5m4-8 4 6m5-2 3 4', s.trim, '2.3'), line('M19 23h26', s.trim, '3.5'), circle(49, 19, 3, s.trim)); break;
    case 7: head.push(fill('M21 24V9q11-4 22 0v15Z', s.fabric), fill('M21 20h22v5H21Z', s.halo),
      line('M24 12h16m-12 2 4 4 4-4', s.accent, '1.8'), circle(32, 10, 1.6, s.accent)); break;
    case 8: back.push(fill('M18 33Q7 26 10 39q1 11 12 9Zm28 0q11-7 8 6-1 11-12 9Z', s.trim));
      head.push(line('M23 11q9-5 18 0-9 5-18 0Z', s.accent, '2'), line('M20 23q12-6 24 0', s.trim, '2')); break;
    case 9: back.push(fill('M15 34V23Q16 9 32 8q16 1 17 15v11l-7-9H22Z', '#a77c59'));
      head.push(line('M18 24q0-12 14-12t14 12', s.trim, '3'), line('M24 16l3 2m13-2-3 2', s.trim, '1.3')); break;
    case 10: head.push(fill('M19 23 25 9l7 4 7-4 6 14Z', s.fabric), line('M19 23h26', s.trim, '3.5'), star(s.accent)); break;
    case 11: head.push(line('M19 23q13-5 26 0', s.fabric, '4'),
      fill('M31 15q-12-9-13-1t13 4q11 4 14-4t-12 1Z', s.fabric), fill('M30 13h5v7h-5Z', s.accent)); break;
    case 12: head.push(fill('M19 23q0-13 13-13t13 13Z', s.fabric), line('M19 23h26', '#75906b', '4'),
      fill('M23 17l2-4 3 2-1 4Z', s.trim)); break;
    case 13: head.push(fill('M16 19c3-8 24-11 30-3 4 5-2 8-8 8H22Z', s.fabric),
      line('M21 24h22', s.trim, '3'), fill('M26 14l1 2 2 1-2 1-1 2-1-2-2-1 2-1Zm12 2 1 2 2 1-2 1-1 2-1-2-2-1 2-1Z', s.accent)); break;
    case 14: back.push(fill('M15 34V23Q16 10 32 8q16 2 17 15v11l-7-9H22Z', s.fabric));
      head.push(line('M19 24q0-11 13-11t13 11', s.trim, '3'));
      neck.push(fill('M17 45l4-3 4 3v10h-8Z', s.halo), fill('M19 46h4v6h-4Z', s.accent)); break;
    default: head.push(fill('M32 5 24 13h4l-8 8h5l-5 5h24l-5-5h5l-8-8h4Z', s.fabric),
      line('M27 16l10 3m-13 3 16 2', s.accent, '1.5'), star(s.accent), line('M20 26h24', s.trim, '2.5')); break;
  }
  return { back, head, neck };
}

function spectreFace(s: SeasonalAvatarSpec): Shape[] {
  return [
    fill(SHROUDS[s.silhouette], s.body),
    fill('M20 28q1 10 8 12l-4 2 3 7-6-4-3 3 3-9Zm24-3q2 10-5 15l-3 8 6-4 4 3-3-9Z', s.trim),
    fill(SOCKETS[s.eyes], s.ink), line(PIN_LIGHTS[s.pattern], s.accent, '1.45'),
    fill(HOWLS[s.mouth], s.ink),
  ];
}

/** A small static scene: snow/lamplight, familiar ghost, coordinated clothing.
 * Headwear remains above the eye baseline; neckwear begins below the mouth.
 */
export function seasonalAvatarArtwork(s: SeasonalAvatarSpec): Shape[] {
  const clothes = { halloween: halloweenClothes, christmas: christmasClothes, winter: winterClothes }[s.theme](s);
  const motif = {
    halloween: 'M8 34q3-2 5 1 2-3 5-2m29 7q2-1 3 1 1-2 4-1',
    christmas: 'M10 29v6m-3-3h6m40 7v4m-2-2h4M12 45h2',
    winter: 'M10 28v8m-3-4h6m-5-3 4 6m0-6-4 6m45 6v6m-3-3h6',
  }[s.theme];
  const stitch = ['M26 17v3m4-4v3m4-3v3m4-2v3', 'M25 18l2 2 2-2m6 0 2 2 2-2',
    'M26 18h2m8 0h2', 'M27 18l1 1m8-1 1 1'][s.pattern];
  return [circle(32, 32, 32, s.background), line(HALOS[s.pattern], s.halo, '.8'),
    line(motif, s.accent, '.9'), { tag: 'g', attributes: s.mirrored ? { transform: 'translate(64 0) scale(-1 1)' } : {}, children: [
      ...clothes.back,
      ...(s.theme === 'halloween' ? spectreFace(s) : [
        fill(BODIES[s.silhouette], s.body),
        line(EYES[s.eyes], s.ink, '2.8'), line(MOUTHS[s.mouth], s.ink, '1.2'),
      ]),
      ...clothes.head, ...clothes.neck,
      // Fine knit is reserved for plain wool caps, avoiding busy tiny faces.
      ...([0, 8, 11].includes(s.wardrobe) && s.theme === 'winter' ? [line(stitch, s.halo, '.8')] : []),
    ] }];
}
