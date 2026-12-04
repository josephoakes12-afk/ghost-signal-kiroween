// Final build step: immutable copies of checked public assets; stable aliases stay.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_NAMES = ['main', 'practice', 'theme-init', 'account-reconnect-page'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (parent, target) => {
  const path = relative(parent, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
};

export function fingerprintAssets(workspace = ROOT) {
  const root = realpathSync(workspace), dist = realpathSync(resolve(root, 'web/dist'));
  if (!inside(root, dist) || dist === root) throw new Error('Asset output must stay inside the workspace.');
  const owned = (path, parent = dist) => {
    const target = realpathSync(path);
    if (!inside(parent, target)) throw new Error('Asset input must stay inside its build directory.');
    return target;
  };
  const assets = owned(resolve(dist, 'assets'));
  const immutable = resolve(assets, 'immutable');
  mkdirSync(immutable, { recursive: true });
  if (realpathSync(immutable) !== immutable) throw new Error('Immutable output cannot be a symlink.');
  const mapping = new Map();
  const emit = (url, bytes = readFileSync(owned(resolve(dist, '.' + url)))) => {
    const extension = extname(url), stem = basename(url, extension);
    if (!/^[a-z0-9-]+$/.test(stem) || !['.js', '.css', '.woff2'].includes(extension))
      throw new Error('Only public script, stylesheet and font assets may be fingerprinted.');
    const name = `${stem}.${digest(bytes)}${extension}`, target = resolve(immutable, name);
    if (existsSync(target)) {
      if (owned(target, immutable) !== target || !readFileSync(target).equals(bytes))
        throw new Error('An immutable asset has changed under its content hash.');
    } else writeFileSync(target, bytes, { flag: 'wx' });
    mapping.set(url, '/assets/immutable/' + name);
  };
  const rewrite = text => text.replace(/\/(?:assets|web\/src)\/[a-zA-Z0-9_./-]+\.(?:woff2|css|js)(?=["'\s)<>?#]|$)/g,
    url => mapping.get(url) ?? url);

  // Fonts precede CSS: a changed font also versions its dependent stylesheets.
  const fonts = owned(resolve(assets, 'fonts'));
  for (const file of readdirSync(fonts).sort()) if (file.endsWith('.woff2')) emit('/assets/fonts/' + file);
  const sheets = readdirSync(assets).filter(file => file.endsWith('.css')).sort();
  for (const file of sheets) {
    const url = '/assets/' + file, css = readFileSync(owned(resolve(assets, file)), 'utf8');
    // No current public stylesheet imports another stylesheet. Fail closed if
    // that changes: imports need dependency ordering before their parent hash.
    if (/@import\b/i.test(css)) throw new Error('Stylesheet imports need an explicit fingerprint dependency order.');
    emit(url, Buffer.from(rewrite(css)));
  }
  for (const name of ENTRY_NAMES) emit(`/web/src/${name}.js`);

  const htmlFiles = [];
  const visit = (directory, parent) => {
    for (const file of readdirSync(owned(directory, parent), { withFileTypes: true })) {
      const path = resolve(directory, file.name);
      if (file.isSymbolicLink()) throw new Error('Generated page directories cannot contain symlinks.');
      if (file.isDirectory()) visit(path, parent);
      else if (file.isFile() && file.name.endsWith('.html')) htmlFiles.push(owned(path, parent));
    }
  };
  visit(dist, dist);
  for (const directory of ['build/discovery', 'build/share']) {
    const path = realpathSync(resolve(root, directory));
    if (!inside(root, path)) throw new Error('Generated pages must stay inside the workspace.');
    visit(path, path);
  }
  for (const path of htmlFiles) {
    const before = readFileSync(path, 'utf8'), after = rewrite(before);
    if (after !== before) writeFileSync(path, after);
  }
  // Private build evidence, never a public endpoint or a source of puzzle data.
  const manifest = { version: 1, assets: Object.fromEntries(mapping), pages: htmlFiles.map(path => relative(root, path).split(sep).join('/')).sort() };
  const manifestDirectory = resolve(root, 'build/assets');
  mkdirSync(manifestDirectory, { recursive: true });
  if (realpathSync(manifestDirectory) !== manifestDirectory) throw new Error('Asset manifest directory cannot be a symlink.');
  const manifestPath = resolve(manifestDirectory, 'manifest.json');
  const manifestFile = lstatSync(manifestPath, { throwIfNoEntry: false });
  if (manifestFile && (!manifestFile.isFile() || manifestFile.isSymbolicLink()))
    throw new Error('Asset manifest must be a regular build file.');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = fingerprintAssets();
  console.log(`Fingerprinted ${Object.keys(manifest.assets).length} public assets across ${manifest.pages.length} generated pages.`);
}
