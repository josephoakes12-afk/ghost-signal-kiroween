/** Static, app-free public information pages. The HTTP layer adds released dates. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PUZZLES, ciphertextFor } from '../src/backend/catalog.js';
import { encode } from '../src/audio/encoder.js';
import { sampleArchiveRecording } from '../web/src/archive-waveform.js';
import { DISCOVERY_PAGES, discoveryPageHtml } from '../src/sharing/discovery-pages.js';

export async function buildDiscovery() {
  const directory = resolve('build/discovery');
  const footerCredit = await readFile(resolve('web/templates/builtby2-footer-credit.html'), 'utf8');
  await mkdir(directory, { recursive: true });
  // Private build input. The discovery handler projects only released past dates.
  const shapes = Object.fromEntries(PUZZLES.map(puzzle =>
    [puzzle.id, sampleArchiveRecording(encode(ciphertextFor(puzzle))).heights]));
  await writeFile(resolve(directory, 'archive-waves.json'), JSON.stringify(shapes));
  await writeFile(resolve(directory, 'index.html'), await readFile(resolve('web/dist/index.html')));
  for (const page of DISCOVERY_PAGES) {
    await writeFile(resolve(directory, page.slug + '.html'), discoveryPageHtml(page.slug, footerCredit));
  }
  console.log(`Prepared ${DISCOVERY_PAGES.length} public information pages and the existing game template.`);
  return shapes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildDiscovery();
}
