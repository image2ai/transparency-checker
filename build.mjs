// Joins src/ into one file: dist/index.html, or the file given as argument. No other files are needed at run time.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isSite } from './src/site.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(path.join(root, name), 'utf8');
const SITE = process.env.SITE || 'https://transparency-checker.pages.dev/';
if (!isSite(SITE)) throw new Error('SITE must look like https://name.example/');

const resultsFile = 'tests/results.html';
const parts = {
  SITE,
  STYLE: read('src/style.css'),
  CORE: `${read('src/core.js')}\n${read('src/engine.js')}`,
  APP: read('src/app.js'),
  RESULTS: existsSync(path.join(root, resultsFile)) ? read(resultsFile) : '<p>Not measured yet.</p>',
};
for (const name of ['CORE', 'APP']) {
  if (/<\/script/i.test(parts[name])) throw new Error(`${name} contains a closing script tag`);
}
const html = read('src/template.html').replace(/\{\{([A-Z]+)\}\}/g, (all, name) => {
  if (!(name in parts)) throw new Error(`unknown part ${name}`);
  return parts[name];
});
const out = path.resolve(root, process.argv[2] || 'dist/index.html');
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, html);
console.log(`${path.relative(root, out)} ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`);
