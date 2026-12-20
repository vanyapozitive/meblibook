// Builds dist/preview.html: one self-contained page (code + icon inlined) for a quick look without hosting.
// Usage: node build-preview.mjs <path-to-esbuild>
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const esbuild = process.argv[2];
mkdirSync('dist', { recursive: true });
const js = execFileSync(esbuild, ['ui/app.js', '--bundle', '--format=esm', '--target=es2020', '--minify'], { encoding: 'utf8' });
const icon = 'data:image/svg+xml;base64,' + readFileSync('icons/icon.svg').toString('base64');
let html = readFileSync('index.html', 'utf8')
  .replace('<link rel="manifest" href="manifest.webmanifest">', '')
  .replace('href="icons/icon.svg"', `href="${icon}"`)
  .replace('<link rel="apple-touch-icon" href="icons/icon-192.png">', '')
  .replace('<script type="module" src="ui/app.js?v=1"></script>', () => `<script type="module">${js.replace(/<\/script/g, '<\\/script')}</script>`);
writeFileSync('dist/preview.html', html);
console.log('dist/preview.html', html.length, 'bytes');
