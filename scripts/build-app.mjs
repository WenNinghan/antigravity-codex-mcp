import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'src', 'app', 'console.js');
const TEMPLATE = path.join(ROOT, 'src', 'app', 'console.template.html');
const OUT_DIR = path.join(ROOT, 'dist');
const OUT_FILE = path.join(OUT_DIR, 'console.html');

const result = await esbuild.build({
  entryPoints: [ENTRY],
  bundle: true,
  format: 'iife',
  minify: true,
  write: false,
  target: 'es2022',
});

const bundledJs = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const templateHtml = fs.readFileSync(TEMPLATE, 'utf8');
if (!templateHtml.includes('<!-- INLINE_BUNDLE -->')) {
  throw new Error('Missing <!-- INLINE_BUNDLE --> placeholder in console.template.html');
}

const finalHtml = templateHtml.replace(
  '<!-- INLINE_BUNDLE -->',
  () => `<script>\n${bundledJs}\n</script>`
);

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_FILE, finalHtml, 'utf8');

const sizeBytes = Buffer.byteLength(finalHtml, 'utf8');
if (sizeBytes >= 1024 * 1024) {
  throw new Error(`Bundled console.html exceeds 1 MiB limit: ${sizeBytes} bytes`);
}
console.log(`Built ${OUT_FILE} (${(sizeBytes / 1024).toFixed(1)} KiB)`);
