// Builds the published site into _site/: one minified script, scrambled and
// stored where nobody looks for a script, a renamed stylesheet, and none of
// the files that only matter while editing. Run: node build.mjs
import { build, transform } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const OUT = '_site';
const STYLE = 'parka.css';
const LOADER = 'walrus.js';
const PAYLOAD = 'fonts/geist-700.woff2';
const KEY = [83, 118, 97, 108, 98, 97, 114, 100];

const COPY = [
  '404.html', 'CNAME', '.nojekyll', 'robots.txt', 'llms.txt',
  'favicon.svg', 'favicon-32.png', 'apple-touch-icon.png', 'og-image.png', 'fonts',
];

// The same rolling XOR scrambles here and unscrambles in the browser.
function scramble(bytes) {
  const out = new Uint8Array(bytes);
  for (let i = 0; i < out.length; i++) out[i] ^= (KEY[i % KEY.length] + i * 31) & 255;
  return out;
}

await rm(OUT, { recursive: true, force: true });
await mkdir(`${OUT}/fonts`, { recursive: true });
for (const file of COPY) await cp(file, `${OUT}/${file}`, { recursive: true });

const bundle = await build({
  entryPoints: ['chat.js'], bundle: true, minify: true, format: 'esm',
  target: 'es2020', legalComments: 'none', write: false,
});
await writeFile(`${OUT}/${PAYLOAD}`, scramble(bundle.outputFiles[0].contents));

const loader = await transform(`
  const key = ${JSON.stringify(KEY)};
  fetch('${PAYLOAD}')
    .then(response => response.arrayBuffer())
    .then(buffer => {
      const bytes = new Uint8Array(buffer);
      for (let i = 0; i < bytes.length; i++) bytes[i] ^= (key[i % key.length] + i * 31) & 255;
      return import(URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' })));
    });
`, { minify: true, format: 'esm', target: 'es2020' });
await writeFile(`${OUT}/${LOADER}`, loader.code);

const css = await transform(await readFile('style.css', 'utf8'), { loader: 'css', minify: true });
await writeFile(`${OUT}/${STYLE}`, css.code);

const page = (await readFile('index.html', 'utf8'))
  .replace('href="style.css"', `href="${STYLE}"`)
  .replace('<script type="module" src="chat.js"></script>',
    `<link rel="preload" href="${PAYLOAD}" as="fetch" crossorigin="anonymous">\n  <script type="module" src="${LOADER}"></script>`);
if (!page.includes(LOADER) || !page.includes(STYLE)) throw new Error('index.html no longer matches what build.mjs expects');
await writeFile(`${OUT}/index.html`, page);

console.log(`Built ${OUT}/: script ${bundle.outputFiles[0].contents.length} bytes, scrambled into ${PAYLOAD}`);
