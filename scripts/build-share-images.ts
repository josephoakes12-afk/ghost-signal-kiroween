// Private pre-rendered images: the public handler must enforce release dates.
import { Resvg, renderAsync } from '@resvg/resvg-js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PUZZLES } from '../src/backend/catalog.js';
import { archivePath } from '../web/src/archive-waveform.js';
import { buildDiscovery } from './build-discovery.js';
import { previewSvg, shareSceneSvg } from './share-artwork.js';
import { THEME_CHOICES, type ThemeId } from '../web/src/theme-preference.js';

const shapes = await buildDiscovery();
const directory = resolve('build/share');
await mkdir(directory, { recursive: true });
const options = { font: { loadSystemFonts: false, fontFiles: [resolve('assets/share-fonts/instrument-serif.ttf'), resolve('assets/share-fonts/space-grotesk.ttf')] } };
const skins = THEME_CHOICES.filter((id): id is ThemeId => id !== 'seasonal');
const scenes = new Map<ThemeId, Buffer>();
const sceneDirectory = resolve('web/dist/assets/share-scenes');
await mkdir(sceneDirectory, { recursive: true });
for (const theme of skins) {
  if (theme === 'original') continue;
  const scene = new Resvg(shareSceneSvg(theme), options).render().asPng();
  scenes.set(theme, scene);
  await writeFile(resolve(sceneDirectory, theme + '.png'), scene);
}
await writeFile(resolve(directory, 'brand.png'), new Resvg(previewSvg(null), options).render().asPng());
for (const puzzle of PUZZLES) {
  const preview = { id: puzzle.id, number: puzzle.number };
  const path = archivePath(shapes[puzzle.id]);
  // Queue only this date's four skins so parallel rasterization stays bounded.
  await Promise.all(skins.map(async theme => {
    const image = await renderAsync(previewSvg(preview, path, theme, scenes.get(theme)), options);
    await writeFile(resolve(directory, puzzle.id + '-' + theme + '.png'), image.asPng());
  }));
}
await writeFile(resolve(directory, 'index.html'), await readFile(resolve('web/dist/index.html')));
console.log(`Prepared ${PUZZLES.length * skins.length + 1} private social images, three shared seasonal backgrounds and the built app template.`);
