#!/usr/bin/env node
// Compile the browser and shared audio codec, never the server or catalog.
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync, transformSync } from 'esbuild';
import ts from 'typescript';
import { HOME_STRUCTURED_DATA, publicGameIntro } from '../dist/src/sharing/site-metadata.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(ROOT, 'web');
const DIST = join(WEB, 'dist');

function staysInside(parent, target) {
  const rel = relative(parent, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

const realWeb = realpathSync(WEB);
if (existsSync(DIST) && (!staysInside(realWeb, realpathSync(DIST)) || realpathSync(DIST) === realWeb)) {
  throw new Error('Browser build output must stay inside the web workspace.');
}

function reportErrors(diagnostics) {
  if (!diagnostics.length) return;
  throw new Error(ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: name => name, getCurrentDirectory: () => ROOT, getNewLine: () => '\n',
  }));
}

// Inspect the same resolved program that emits the browser modules. A second
// compiler process would load this entire graph again after checking the boundary.
const config = ts.getParsedCommandLineOfConfigFile(join(WEB, 'tsconfig.json'), {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => reportErrors([diagnostic]),
});
reportErrors(config.errors);
const program = ts.createProgram(config.fileNames, config.options);
for (const source of program.getSourceFiles()) {
  if (staysInside(join(ROOT, 'src'), resolve(source.fileName)) &&
      !staysInside(join(ROOT, 'src', 'audio'), resolve(source.fileName))) {
    throw new Error('Browser source graph must not import backend code or puzzle solutions.');
  }
}

// Remove only this verified build directory, so stale files cannot be served.
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
const emitted = program.emit();
reportErrors(emitted.diagnostics);
if (emitted.emitSkipped) throw new Error('Browser TypeScript emit was skipped.');

const publicDir = join(WEB, 'public');
if (existsSync(publicDir)) {
  cpSync(publicDir, DIST, { recursive: true, force: true });
}
cpSync(join(WEB, 'index.html'), join(DIST, 'index.html'), { force: true });
mkdirSync(join(DIST, 'auth'), { recursive: true });
cpSync(join(WEB, 'auth', 'reconnect.html'), join(DIST, 'auth', 'reconnect.html'), { force: true });
if (existsSync(join(WEB, 'practice.html'))) {
  cpSync(join(WEB, 'practice.html'), join(DIST, 'practice.html'), { force: true });
}

// Preserve the existing daily cascade order while removing five stylesheet
// requests. Keep source/legacy sheets and the independent practice page intact.
const indexPath = join(DIST, 'index.html');
const dailyHtml = readFileSync(indexPath, 'utf8').replace('<!--SITE_STRUCTURED_DATA-->', HOME_STRUCTURED_DATA).replace('<!--PUBLIC_GAME_INTRO-->', publicGameIntro());
const stylesheetPattern = /<link rel="stylesheet" href="(\/assets\/[a-z0-9-]+\.css)">/g;
const stylesheets = [...dailyHtml.matchAll(stylesheetPattern)];
const allStylesheets = [...dailyHtml.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/g)];
if (!stylesheets.length || stylesheets.length !== allStylesheets.length) {
  throw new Error('Daily stylesheet links must be explicit local assets without extra attributes.');
}
const styleRoot = realpathSync(join(publicDir, 'assets'));
const styles = stylesheets.map(([, href]) => {
  const source = realpathSync(join(publicDir, href.slice(1)));
  if (!staysInside(styleRoot, source)) throw new Error('Daily stylesheet sources must remain inside public assets.');
  return readFileSync(source, 'utf8');
});
const css = transformSync(styles.join('\n'), {
  loader: 'css', minifyWhitespace: true, minifySyntax: false,
  minifyIdentifiers: false, sourcemap: false, legalComments: 'eof',
});
if (css.warnings.length) throw new Error('Daily CSS must compile without warnings.');
writeFileSync(join(DIST, 'assets', 'app.css'), css.code);
let styleLinkWritten = false;
writeFileSync(indexPath, dailyHtml.replace(stylesheetPattern, () => {
  if (styleLinkWritten) return '';
  styleLinkWritten = true;
  return '<link rel="stylesheet" href="/assets/app.css">';
}));

// Keep the checked compiled modules for existing cached imports and isolated
// diagnostics. New page loads fetch one small entry instead of a module graph.
// Bundle emitted JavaScript so tsc remains the sole TypeScript compiler.
const permittedInputs = [join(DIST, 'web', 'src'), join(DIST, 'src', 'audio')].map(parent => realpathSync(parent));
// Only the two reviewed vanilla SDK entries may join the checked source graph.
// Framework adapters, arbitrary dependencies and backend sources remain denied.
const telemetryPackages = ['analytics', 'speed-insights'];
const telemetryInputs = telemetryPackages.map(name => realpathSync(join(ROOT, 'node_modules', '@vercel', name, 'dist', 'index.mjs')));
const telemetryLicenseDirectory = join(DIST, 'assets', 'licenses');
mkdirSync(telemetryLicenseDirectory, { recursive: true });
for (const name of telemetryPackages) {
  cpSync(join(ROOT, 'node_modules', '@vercel', name, 'LICENSE'), join(telemetryLicenseDirectory, `vercel-${name}.txt`));
}
const telemetryNotice = '/*! @vercel/analytics 2.0.1: MIT; @vercel/speed-insights 2.1.0: Apache-2.0. Full notices: /assets/licenses/vercel-analytics.txt and /assets/licenses/vercel-speed-insights.txt. */';
const avatarLicense = readFileSync(join(publicDir, 'assets', 'branding', 'player-avatar-LICENSE.txt'), 'utf8');
if (avatarLicense.includes('*/')) throw new Error('Browser license notice must be a safe complete block comment.');
for (const name of ['main', 'practice', 'theme-init', 'account-reconnect-page']) {
  const entry = join(DIST, 'web', 'src', name + '.js');
  const bundle = buildSync({
    absWorkingDir: ROOT, entryPoints: [entry], outfile: entry, allowOverwrite: true,
    bundle: true, minify: true, format: name === 'theme-init' ? 'iife' : 'esm', platform: 'browser', target: 'es2022',
    sourcemap: false, legalComments: 'eof', metafile: true, write: false,
    // The retained source notice is an ordinary comment, so include the full
    // matching MIT notice explicitly when distributing the minified avatar code.
    ...(name === 'main' ? { banner: { js: `/*! ${avatarLicense}\n*/\n${telemetryNotice}` } } : {}),
  });
  for (const input of Object.keys(bundle.metafile.inputs)) {
    const source = realpathSync(resolve(ROOT, input));
    if (!permittedInputs.some(parent => staysInside(parent, source)) && !telemetryInputs.includes(source)) {
      throw new Error('Browser bundle must only contain checked web sources and the shared audio codec.');
    }
  }
  if (bundle.outputFiles.length !== 1 || resolve(bundle.outputFiles[0].path) !== entry
      || Object.values(bundle.metafile.outputs).some(output => output.imports.length)) {
    throw new Error('Browser entry must be one self-contained JavaScript file without maps or external imports.');
  }
  writeFileSync(entry, bundle.outputFiles[0].contents);
}
console.log('Browser build complete: ' + DIST);
