import { shareCardPalette } from './share-card-art.js';
import type { StationResult } from './community-client.js';
import { challengeThemeQuery, isThemeId, THEME_LABELS, type ThemeId } from './theme-preference.js';

const SITE = 'https://ghostsignal.builtby2.co.uk';
export interface ShareCardData {
  readonly puzzleId: string; readonly number: number; readonly elapsedSeconds: number;
  readonly mistakes: number; readonly hintUsed: boolean;
  readonly comparison: Readonly<{ population: number; percentile: number }> | null;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown, maximum: number): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
export function validShareDate(value: unknown): value is string {
  return typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
}
/** Copy only safe scalar performance fields; never serialize the source object. */
export function validateShareCardData(value: unknown): ShareCardData | null {
  if (!record(value) || !validShareDate(value.puzzleId) || !integer(value.number, 999999) || value.number < 1
    || !integer(value.elapsedSeconds, 604800) || !integer(value.mistakes, 5) || typeof value.hintUsed !== 'boolean') return null;
  let comparison: ShareCardData['comparison'] = null;
  if (value.comparison !== null && value.comparison !== undefined) {
    if (!record(value.comparison) || !integer(value.comparison.population, Number.MAX_SAFE_INTEGER) || value.comparison.population < 1
      || !integer(value.comparison.percentile, 100)) return null;
    comparison = Object.freeze({ population: value.comparison.population, percentile: value.comparison.percentile });
  }
  return Object.freeze({ puzzleId: value.puzzleId, number: value.number, elapsedSeconds: value.elapsedSeconds,
    mistakes: value.mistakes, hintUsed: value.hintUsed, comparison });
}
export function resultForSharing(context: { puzzleId: string; number: number }, update: StationResult): ShareCardData | null {
  if (!validShareDate(context.puzzleId) || update.puzzleId !== context.puzzleId || !validShareDate(update.serverDate)
    || context.puzzleId > update.serverDate || update.result.status !== 'solved') return null;
  const comparison = update.result.comparison;
  return validateShareCardData({ puzzleId: context.puzzleId, number: context.number,
    elapsedSeconds: update.result.elapsedSeconds, mistakes: update.result.mistakes, hintUsed: update.result.hintUsed,
    comparison: comparison && comparison.population > 0 && comparison.percentile !== null
      ? { population: comparison.population, percentile: comparison.percentile } : null });
}
export function transmissionLink(puzzleId: string, theme?: ThemeId): string {
  if (!validShareDate(puzzleId)) throw new TypeError('Invalid transmission date.');
  return SITE + '/transmission/' + puzzleId + challengeThemeQuery(puzzleId, theme);
}
export function shareTime(seconds: number): string {
  return `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
}
export function shareDate(date: string): string {
  return new Date(date + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
export function shareResultText(input: ShareCardData, theme?: ThemeId): string {
  const data = validateShareCardData(input); if (!data) throw new TypeError('Invalid share result.');
  const edition = theme && theme !== 'original' && Object.hasOwn(THEME_LABELS, theme) ? THEME_LABELS[theme] + ' · ' : '';
  const lines = [`Ghost Signal · Transmission ${String(data.number).padStart(3, '0')}`, edition + shareDate(data.puzzleId),
    `I decoded the signal in ${shareTime(data.elapsedSeconds)}.`,
    `${data.mistakes} ${data.mistakes === 1 ? 'mistake' : 'mistakes'} · ${data.hintUsed ? 'Letter hint used' : 'No letter hint'}`];
  if (data.comparison) lines.push(`Beat ${data.comparison.percentile}% of ${data.comparison.population} other ranked ${data.comparison.population === 1 ? 'player' : 'players'}`);
  lines.push('', 'Can you beat me?');
  return lines.join('\n');
}
/** A complete invitation for clipboard/manual fallback and file share targets. */
export function challengeMessage(input: ShareCardData, theme?: ThemeId): string {
  const data = validateShareCardData(input); if (!data) throw new TypeError('Invalid share result.');
  return shareResultText(data, theme) + '\n' + transmissionLink(data.puzzleId, theme);
}

function loadShareScene(theme: ThemeId): Promise<HTMLImageElement | null> {
  if (theme === 'original' || typeof Image === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    const image = new Image();
    const finish = (loaded: boolean) => {
      clearTimeout(timeout);
      image.onload = image.onerror = null;
      resolve(loaded ? image : null);
    };
    const timeout = setTimeout(() => finish(false), 5000);
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = '/assets/share-scenes/' + theme + '.png';
  });
}

// The same small silhouettes as the game's bat-mark.svg and snowflake.svg masks.
const BAT = 'M1 5q6 .3 10 5l1-4 2 2 2-2 1 4q4-4.7 10-5-3.5 3.1-3.4 8-3.7-2-5.4 1.7-2.8-.8-4.2 3.3-1.4-4.1-4.2-3.3Q8.1 11 4.4 13 .4 8.1 1 5Z';
const SNOWFLAKE = 'M12 2v20M3.3 7l17.4 10M3.3 17 20.7 7M9 4l3 3 3-3M9 20l3-3 3 3M3.7 10.5 8 9.7 7.2 5.5m9.6 13 .8-4.2 4.3-.8M7.2 18.5 8 14.3l-4.3-.8M21.9 10.5l-4.3-.8-.8-4.2';
function drawResultLives(c: CanvasRenderingContext2D, theme: ThemeId, mistakes: number, y: number): void {
  const palette = shareCardPalette(theme);
  const icon = theme === 'original' ? null : new Path2D(theme === 'halloween' ? BAT : SNOWFLAKE);
  for (let index = 0; index < 5; index++) {
    const x = 576 + index * 95;
    const active = index < 5 - mistakes;
    c.strokeStyle = c.fillStyle = active ? palette.life : palette.spent;
    c.lineCap = 'round';
    if (icon) {
      c.save();
      const scale = active ? 2 : 1.3;
      c.translate(x, y);
      c.scale(scale, scale);
      c.translate(theme === 'halloween' ? -14 : -12, theme === 'halloween' ? -11 : -12);
      if (theme === 'halloween') c.fill(icon);
      else { c.lineWidth = 1.4; c.lineJoin = 'round'; c.stroke(icon); }
      c.restore();
    } else {
      c.lineWidth = 4; c.beginPath(); c.moveTo(x, y - 23); c.lineTo(x, y + 23);
      c.moveTo(x - 11, y - 10); c.lineTo(x - 11, y + 10);
      c.moveTo(x + 11, y - 10); c.lineTo(x + 11, y + 10); c.stroke();
    }
  }
}

/** Draw only confirmed performance, using the resolved theme that the player saw. */
export async function makeResultImage(input: ShareCardData, theme: ThemeId = 'original'): Promise<Blob> {
  const data = validateShareCardData(input); if (!data) throw new TypeError('Invalid share result.');
  const appearance = isThemeId(theme) ? theme : 'original';
  const palette = shareCardPalette(appearance);
  const fonts = document.fonts && Promise.race([
    Promise.all([document.fonts.load('400 84px "Instrument Serif"'), document.fonts.load('400 24px "Space Grotesk"')]).catch(() => undefined),
    new Promise(resolve => setTimeout(resolve, 1500)),
  ]);
  const [scene] = await Promise.all([loadShareScene(appearance), fonts]);
  const canvas = document.createElement('canvas'); canvas.width = 1200; canvas.height = 630;
  const c = canvas.getContext('2d'); if (!c) throw new Error('Image downloads are unavailable.');
  c.fillStyle = palette.background; c.fillRect(0, 0, 1200, 630);
  if (scene) c.drawImage(scene, 0, 0, 1200, 630);
  c.fillStyle = palette.text; c.font = '400 82px "Instrument Serif", Georgia, serif'; c.textAlign = 'left';
  c.fillText('GHOST', 70, 114);
  c.fillStyle = palette.accent; c.font = '400 19px "Space Grotesk", sans-serif'; c.fillText('S I G N A L', 73, 151);
  c.textAlign = 'right'; c.font = '400 21px "Space Grotesk", sans-serif';
  c.fillText(`TRANSMISSION ${String(data.number).padStart(3, '0')}`, 1130, 84);
  c.fillStyle = palette.muted; c.fillText(shareDate(data.puzzleId), 1130, 121);
  const seasonal = appearance !== 'original';
  const timeBaseline = seasonal ? 318 : 353;
  c.textAlign = 'left'; c.font = '400 18px "Space Grotesk", sans-serif'; c.fillText('DECODED IN', 73, timeBaseline - 92);
  c.fillStyle = palette.text; c.font = '400 106px "Instrument Serif", Georgia, serif'; c.fillText(shareTime(data.elapsedSeconds), 68, timeBaseline, 444);
  drawResultLives(c, appearance, data.mistakes, timeBaseline - 48);
  c.fillStyle = palette.muted; c.font = '400 22px "Space Grotesk", sans-serif';
  c.fillText(`${data.mistakes} ${data.mistakes === 1 ? 'mistake' : 'mistakes'}  ·  ${data.hintUsed ? 'Letter hint used' : 'No letter hint'}`, 553, timeBaseline + 5, 577);
  c.fillStyle = palette.accent; c.font = '400 48px "Instrument Serif", Georgia, serif';
  c.fillText('Can you beat me?', 73, seasonal ? 426 : 482, 440);
  if (data.comparison) {
    c.font = '400 20px "Space Grotesk", sans-serif';
    c.fillText(`Beat ${data.comparison.percentile}% · ${data.comparison.population} other ranked ${data.comparison.population === 1 ? 'player' : 'players'}`, 553, timeBaseline + 43, 577);
  }
  if (!seasonal) {
    c.strokeStyle = palette.rule; c.lineWidth = 1; c.beginPath(); c.moveTo(73, 536); c.lineTo(1130, 536); c.stroke();
  }
  c.fillStyle = palette.muted; c.font = '400 19px "Space Grotesk", sans-serif'; c.fillText('ghostsignal.builtby2.co.uk', 73, seasonal ? 469 : 577);
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('The image could not be prepared.')), 'image/png'));
}

export interface ResultSharePlatform { share?: (data: ShareData) => Promise<void>; canShare?: (data: ShareData) => boolean }
export type ShareOutcome = 'shared' | 'cancelled' | 'fallback';
export async function sendResultShare(input: ShareCardData, image: File | null, platform: ResultSharePlatform = navigator, theme?: ThemeId): Promise<ShareOutcome> {
  const data = validateShareCardData(input); if (!data) throw new TypeError('Invalid share result.');
  if (!platform.share) return 'fallback';
  const text = shareResultText(data, theme), title = 'Ghost Signal · Can you beat me?';
  let payload: ShareData = { title, text, url: transmissionLink(data.puzzleId, theme) };
  try {
    if (image && platform.canShare?.({ files: [image] })) payload = { title, text: challengeMessage(data, theme), files: [image] };
    await platform.share(payload); return 'shared';
  } catch (error) {
    return record(error) && error.name === 'AbortError' ? 'cancelled' : 'fallback';
  }
}
export function downloadResultImage(data: ShareCardData, blob: Blob): void {
  if (!validateShareCardData(data) || blob.type !== 'image/png') throw new TypeError('Invalid share image.');
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = `ghost-signal-${data.puzzleId}.png`; link.hidden = true;
  try { document.body.appendChild(link); link.click(); }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
