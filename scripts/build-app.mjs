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
const KATEX_DIST = path.join(ROOT, 'node_modules', 'katex', 'dist');
const KATEX_CSS_FILE = path.join(KATEX_DIST, 'katex.min.css');

// Antigravity MCP App ui:// HTML resource limit is 10 MiB (keep hard guard safely below).
const SOFT_WARN_BYTES = 6 * 1024 * 1024;
const HARD_LIMIT_BYTES = 9.5 * 1024 * 1024;

/**
 * Build a 100% self-contained KaTeX CSS string with only WOFF2 fonts base64-inlined
 * (stripping legacy .woff/.ttf fallback URLs to keep the offline HTML lean and CSP-safe).
 */
function buildInlinedKatexCss() {
  if (!fs.existsSync(KATEX_CSS_FILE)) {
    throw new Error(`Missing KaTeX stylesheet at ${KATEX_CSS_FILE}. Run npm install first.`);
  }
  let css = fs.readFileSync(KATEX_CSS_FILE, 'utf8');

  // Keep only woff2 inside each @font-face src list (modern Chromium/WebView always supports woff2)
  css = css.replace(
    /src:\s*url\((fonts\/[^)]+\.woff2)\)\s*format\("woff2"\)[^;}]*/g,
    (_, fontRel) => {
      const fontAbs = path.join(KATEX_DIST, fontRel);
      const b64 = fs.readFileSync(fontAbs).toString('base64');
      return `src:url(data:font/woff2;base64,${b64}) format("woff2")`;
    }
  );

  // Guard against any remaining external font URLs
  css = css.replace(/url\(fonts\/[^)]+\)/g, 'none');
  return css;
}

const result = await esbuild.build({
  entryPoints: [ENTRY],
  bundle: true,
  format: 'iife',
  minify: true,
  write: false,
  target: 'es2022',
});

const bundledJs = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const inlinedKatexCss = buildInlinedKatexCss().replace(/<\/style/gi, '<\\/style');
const templateHtml = fs.readFileSync(TEMPLATE, 'utf8');

if (!templateHtml.includes('<!-- INLINE_BUNDLE -->')) {
  throw new Error('Missing <!-- INLINE_BUNDLE --> placeholder in console.template.html');
}

let finalHtml = templateHtml;
if (finalHtml.includes('<!-- INLINE_KATEX_CSS -->')) {
  finalHtml = finalHtml.replace(
    '<!-- INLINE_KATEX_CSS -->',
    () => `<style id="katex-inline-css">\n${inlinedKatexCss}\n</style>`
  );
} else {
  finalHtml = finalHtml.replace(
    '</head>',
    () => `<style id="katex-inline-css">\n${inlinedKatexCss}\n</style>\n</head>`
  );
}

finalHtml = finalHtml.replace(
  '<!-- INLINE_BUNDLE -->',
  () => `<script>\n${bundledJs}\n</script>`
);

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_FILE, finalHtml, 'utf8');

const sizeBytes = Buffer.byteLength(finalHtml, 'utf8');
if (sizeBytes >= HARD_LIMIT_BYTES) {
  throw new Error(
    `Bundled console.html exceeds safe 9.5 MiB guard (Antigravity limit 10 MiB): ${sizeBytes} bytes`
  );
}
if (sizeBytes >= SOFT_WARN_BYTES) {
  console.warn(`Warning: ${OUT_FILE} is ${(sizeBytes / (1024 * 1024)).toFixed(2)} MiB`);
}
console.log(
  `Built ${OUT_FILE} (${(sizeBytes / 1024).toFixed(1)} KiB; JS ${(
    Buffer.byteLength(bundledJs, 'utf8') / 1024
  ).toFixed(1)} KiB + KaTeX CSS/WOFF2 ${(Buffer.byteLength(inlinedKatexCss, 'utf8') / 1024).toFixed(
    1
  )} KiB)`
);
