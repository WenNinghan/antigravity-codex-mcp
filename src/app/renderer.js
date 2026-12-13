import { Marked, Renderer } from 'marked';
import katex from 'katex';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';

import langJs from 'highlight.js/lib/languages/javascript';
import langTs from 'highlight.js/lib/languages/typescript';
import langPy from 'highlight.js/lib/languages/python';
import langBash from 'highlight.js/lib/languages/bash';
import langPwsh from 'highlight.js/lib/languages/powershell';
import langJson from 'highlight.js/lib/languages/json';
import langYaml from 'highlight.js/lib/languages/yaml';
import langIni from 'highlight.js/lib/languages/ini';
import langXml from 'highlight.js/lib/languages/xml';
import langCss from 'highlight.js/lib/languages/css';
import langSql from 'highlight.js/lib/languages/sql';
import langRust from 'highlight.js/lib/languages/rust';
import langGo from 'highlight.js/lib/languages/go';
import langC from 'highlight.js/lib/languages/c';
import langCpp from 'highlight.js/lib/languages/cpp';
import langJava from 'highlight.js/lib/languages/java';
import langCsharp from 'highlight.js/lib/languages/csharp';
import langMd from 'highlight.js/lib/languages/markdown';
import langLatex from 'highlight.js/lib/languages/latex';
import langDiff from 'highlight.js/lib/languages/diff';
import langDocker from 'highlight.js/lib/languages/dockerfile';
import langMake from 'highlight.js/lib/languages/makefile';
import langPlain from 'highlight.js/lib/languages/plaintext';

hljs.registerLanguage('javascript', langJs);
hljs.registerLanguage('js', langJs);
hljs.registerLanguage('mjs', langJs);
hljs.registerLanguage('cjs', langJs);
hljs.registerLanguage('jsx', langJs);
hljs.registerLanguage('typescript', langTs);
hljs.registerLanguage('ts', langTs);
hljs.registerLanguage('tsx', langTs);
hljs.registerLanguage('python', langPy);
hljs.registerLanguage('py', langPy);
hljs.registerLanguage('bash', langBash);
hljs.registerLanguage('sh', langBash);
hljs.registerLanguage('shell', langBash);
hljs.registerLanguage('zsh', langBash);
hljs.registerLanguage('powershell', langPwsh);
hljs.registerLanguage('pwsh', langPwsh);
hljs.registerLanguage('ps1', langPwsh);
hljs.registerLanguage('json', langJson);
hljs.registerLanguage('jsonc', langJson);
hljs.registerLanguage('yaml', langYaml);
hljs.registerLanguage('yml', langYaml);
hljs.registerLanguage('toml', langIni);
hljs.registerLanguage('ini', langIni);
hljs.registerLanguage('xml', langXml);
hljs.registerLanguage('html', langXml);
hljs.registerLanguage('svg', langXml);
hljs.registerLanguage('css', langCss);
hljs.registerLanguage('sql', langSql);
hljs.registerLanguage('rust', langRust);
hljs.registerLanguage('rs', langRust);
hljs.registerLanguage('go', langGo);
hljs.registerLanguage('golang', langGo);
hljs.registerLanguage('c', langC);
hljs.registerLanguage('cpp', langCpp);
hljs.registerLanguage('cxx', langCpp);
hljs.registerLanguage('cc', langCpp);
hljs.registerLanguage('java', langJava);
hljs.registerLanguage('csharp', langCsharp);
hljs.registerLanguage('cs', langCsharp);
hljs.registerLanguage('markdown', langMd);
hljs.registerLanguage('md', langMd);
hljs.registerLanguage('latex', langLatex);
hljs.registerLanguage('tex', langLatex);
hljs.registerLanguage('diff', langDiff);
hljs.registerLanguage('patch', langDiff);
hljs.registerLanguage('dockerfile', langDocker);
hljs.registerLanguage('docker', langDocker);
hljs.registerLanguage('makefile', langMake);
hljs.registerLanguage('make', langMake);
hljs.registerLanguage('plaintext', langPlain);
hljs.registerLanguage('text', langPlain);
hljs.registerLanguage('txt', langPlain);

const ALLOWED_TEX_ENVS =
  'equation\\*?|align\\*?|aligned|gather\\*?|gathered|bmatrix|pmatrix|vmatrix|Bmatrix|Vmatrix|matrix|cases|dcases|split|multline\\*?|array';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i;

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizePathSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function stripLineSuffix(raw) {
  return String(raw || '')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:(\d+)(?::\d+)?$/, '');
}

export function resolveFilePath(rawPath, baseCwd = '') {
  if (!rawPath) return null;
  const trimmed = String(rawPath).trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || trimmed.startsWith('#')) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const clean = stripLineSuffix(trimmed);
  if (/^[A-Za-z]:[\\/]/.test(clean)) {
    return clean;
  }
  if (clean.startsWith('/') && !clean.startsWith('//')) {
    return clean;
  }
  // Relative path with file-like extension or slash when baseCwd is provided
  if (baseCwd && !/^[a-z][a-z0-9+.-]*:/i.test(clean) && (clean.includes('/') || clean.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(clean))) {
    const baseNorm = normalizePathSlashes(baseCwd).replace(/\/+$/, '');
    const relNorm = normalizePathSlashes(clean).replace(/^\.\//, '');
    return `${baseNorm}/${relNorm}`;
  }
  return null;
}

export function toFileUri(rawPath, baseCwd = '') {
  const resolved = resolveFilePath(rawPath, baseCwd);
  if (!resolved) return null;
  if (/^file:\/\//i.test(resolved)) return resolved;
  const normalized = normalizePathSlashes(resolved);
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized).replace(/#/g, '%23')}`;
  }
  if (normalized.startsWith('/')) {
    return `file://${encodeURI(normalized).replace(/#/g, '%23')}`;
  }
  return null;
}

/**
 * Render a unified diff string with green/red/hunk highlighting and clickable file headers.
 */
export function renderDiffHtml(diffText, { baseCwd = '', showCopy = true } = {}) {
  const raw = String(diffText ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const lines = raw.split('\n');
  const rows = [];

  for (const line of lines) {
    let cls = 'diff-ctx';
    let htmlContent = escapeHtml(line);

    if (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('new file mode') || line.startsWith('deleted file mode')) {
      cls = 'diff-meta';
    } else if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      cls = 'diff-file-hdr';
      const pathMatch = /^[+-]{3}\s+(?:[ab]\/)?(.+)$/.exec(line);
      if (pathMatch && pathMatch[1] && pathMatch[1] !== '/dev/null') {
        const uri = toFileUri(pathMatch[1].trim(), baseCwd);
        if (uri) {
          const prefix = escapeHtml(line.slice(0, 4));
          const label = escapeHtml(line.slice(4));
          htmlContent = `${prefix}<button type="button" class="file-link" data-file-uri="${escapeHtml(uri)}">${label}</button>`;
        }
      }
    } else if (line.startsWith('@@')) {
      cls = 'diff-hunk';
    } else if (line.startsWith('+')) {
      cls = 'diff-add';
    } else if (line.startsWith('-')) {
      cls = 'diff-del';
    }

    rows.push(`<div class="diff-line ${cls}">${htmlContent || ' '}</div>`);
  }

  const copyBtn = showCopy
    ? `<button type="button" class="code-copy-btn" data-copy-code="${escapeHtml(raw)}">复制</button>`
    : '';

  return `<div class="code-block diff-block"><div class="code-head"><span class="code-lang-tag">diff</span>${copyBtn}</div><div class="diff-body">${rows.join('')}</div></div>`;
}

function renderKatexSafe(expr, displayMode) {
  const cleaned = String(expr ?? '').trim();
  if (!cleaned) return '';
  try {
    return katex.renderToString(cleaned, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
      maxSize: 500,
      maxExpand: 1000,
    });
  } catch {
    return `<code class="inline-code math-fallback">${escapeHtml(cleaned)}</code>`;
  }
}

/**
 * Protect fenced code blocks and inline code spans before scanning for math expressions.
 */
function protectCodeSegments(src) {
  const codeTokens = [];
  const pushCode = (raw) => {
    const id = codeTokens.length;
    codeTokens.push(raw);
    return `\uE010KCODE_${id}\uE011`;
  };

  // 1. Protect fenced code blocks line-by-line (handles 3+ backticks or tildes, including nested fences)
  const lines = src.split('\n');
  const outLines = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceBuf = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const openMatch = /^([ \t]{0,3})(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch) {
        const ch = openMatch[2][0];
        // Backtick info string cannot contain backticks per CommonMark
        if (ch !== '`' || !openMatch[3].includes('`')) {
          inFence = true;
          fenceChar = ch;
          fenceLen = openMatch[2].length;
          fenceBuf = [line];
          continue;
        }
      }
      outLines.push(line);
    } else {
      fenceBuf.push(line);
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        outLines.push(pushCode(fenceBuf.join('\n')));
        inFence = false;
        fenceBuf = [];
      }
    }
  }
  if (inFence && fenceBuf.length > 0) {
    outLines.push(pushCode(fenceBuf.join('\n')));
  }

  let protectedText = outLines.join('\n');

  // 2. Protect inline code spans (`...`, ``...``, etc.)
  protectedText = protectedText.replace(/(`+)([^\n`][\s\S]*?[^\n`]|[^\n`])\1/g, (match) => {
    if (match.includes('\n\n')) return match;
    return pushCode(match);
  });

  return { text: protectedText, codeTokens };
}

function restoreCodeSegments(src, codeTokens) {
  return src.replace(/\uE010KCODE_(\d+)\uE011/g, (_, idx) => codeTokens[Number(idx)] ?? '');
}

/**
 * Extract display & inline LaTeX math into safe placeholders and pre-render via KaTeX.
 */
function extractMathSegments(src) {
  const mathTokens = [];
  const pushMath = (expr, displayMode) => {
    const id = mathTokens.length;
    const html = renderKatexSafe(expr, displayMode);
    mathTokens.push({ html, displayMode });
    return displayMode ? `\n\n\uE020KMATHB_${id}\uE021\n\n` : `\uE020KMATHI_${id}\uE021`;
  };

  let out = src;

  // 1. Display math: $$ ... $$ (multiline or single line, unescaped)
  out = out.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (m, body) => {
    if (!body.trim()) return m;
    return pushMath(body, true);
  });

  // 2. Display math: \[ ... \]
  out = out.replace(/(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\]/g, (m, body) => {
    if (!body.trim()) return m;
    return pushMath(body, true);
  });

  // 3. Standalone top-level LaTeX math environments without outer $$ / \[
  const envRe = new RegExp(`\\\\begin\\{(${ALLOWED_TEX_ENVS})\\}([\\s\\S]+?)\\\\end\\{\\1\\}`, 'g');
  out = out.replace(envRe, (full) => pushMath(full, true));

  // 4. Inline math: \( ... \)
  out = out.replace(/(?<!\\)\\\(([\s\S]+?)(?<!\\)\\\)/g, (m, body) => {
    if (!body.trim() || body.includes('\n\n')) return m;
    return pushMath(body, false);
  });

  // 5. Inline math: $ ... $ (strict currency-safe boundaries)
  out = out.replace(
    /(^|[^\\$\d])\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s|\\)\$(?!\d)/g,
    (m, pre, body) => {
      const trimmed = body.trim();
      if (!trimmed) return m;
      // Avoid accidental currency range like "$100 to $200" (digits + spaces + words)
      if (/^\d[\d,.]*(?:\s+\w+)+$/.test(trimmed)) return m;
      return `${pre}${pushMath(trimmed, false)}`;
    }
  );

  return { text: out, mathTokens };
}

function restoreMathSegments(html, mathTokens) {
  let out = html;
  // Unwrap standalone block math placeholders from <p>...</p> for valid HTML
  out = out.replace(/<p>\s*\uE020KMATHB_(\d+)\uE021\s*<\/p>/g, (_, idx) => {
    const tok = mathTokens[Number(idx)];
    return tok ? `<div class="math-display">${tok.html}</div>` : '';
  });
  out = out.replace(/\uE020KMATHB_(\d+)\uE021/g, (_, idx) => {
    const tok = mathTokens[Number(idx)];
    return tok ? `<div class="math-display">${tok.html}</div>` : '';
  });
  out = out.replace(/\uE020KMATHI_(\d+)\uE021/g, (_, idx) => {
    const tok = mathTokens[Number(idx)];
    return tok ? `<span class="math-inline">${tok.html}</span>` : '';
  });
  return out;
}

function sanitizeRenderedHtml(html) {
  if (typeof window !== 'undefined' && typeof DOMPurify?.sanitize === 'function') {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      ADD_TAGS: ['button', 'figure', 'figcaption', 'details', 'summary', 'input'],
      ADD_ATTR: [
        'type',
        'title',
        'disabled',
        'checked',
        'data-file-uri',
        'data-file-path',
        'data-ext-url',
        'data-copy-code',
        'data-local-img',
        'data-img-alt',
      ],
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
    });
  }
  // Safe fallback for non-DOM Node.js unit test execution
  return String(html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

function createMarkedInstance(baseCwd = '') {
  const defaultRenderer = new Renderer();
  const renderer = new Renderer();

  // Neutralize raw HTML blocks/inlines to prevent XSS even before DOMPurify
  renderer.html = function ({ text }) {
    return escapeHtml(text);
  };

  renderer.codespan = function ({ text }) {
    return `<code class="inline-code">${escapeHtml(text)}</code>`;
  };

  renderer.code = function ({ text, lang }) {
    const cleanLang = String(lang || '').trim().split(/\s+/)[0].toLowerCase();
    const rawCode = String(text ?? '');

    if (cleanLang === 'diff' || cleanLang === 'patch') {
      return renderDiffHtml(rawCode, { baseCwd, showCopy: true });
    }

    let highlighted = '';
    if (cleanLang && hljs.getLanguage(cleanLang)) {
      try {
        highlighted = hljs.highlight(rawCode, { language: cleanLang, ignoreIllegals: true }).value;
      } catch {
        highlighted = escapeHtml(rawCode);
      }
    } else {
      highlighted = escapeHtml(rawCode);
    }

    const langLabel = cleanLang || 'code';
    return `<div class="code-block"><div class="code-head"><span class="code-lang-tag">${escapeHtml(langLabel)}</span><button type="button" class="code-copy-btn" data-copy-code="${escapeHtml(rawCode)}">复制</button></div><pre><code class="hljs${cleanLang ? ` language-${escapeHtml(cleanLang)}` : ''}">${highlighted}</code></pre></div>`;
  };

  renderer.table = function (token) {
    const inner = defaultRenderer.table.call(this, token);
    return `<div class="table-wrap">${inner}</div>`;
  };

  renderer.link = function ({ href, title, tokens }) {
    const labelHtml = this.parser.parseInline(tokens);
    const rawHref = String(href || '').trim();
    if (/^https?:\/\//i.test(rawHref)) {
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="#" class="ext-link" data-ext-url="${escapeHtml(rawHref)}"${titleAttr}>${labelHtml}</a>`;
    }
    const fileUri = toFileUri(rawHref, baseCwd);
    if (fileUri) {
      return `<button type="button" class="file-link" data-file-uri="${escapeHtml(fileUri)}" data-file-path="${escapeHtml(rawHref)}" title="在 Antigravity 中打开 ${escapeHtml(rawHref)}">${labelHtml}</button>`;
    }
    return `<code class="inline-code">${labelHtml}</code>`;
  };

  renderer.image = function ({ href, title, text }) {
    const rawHref = String(href || '').trim();
    const alt = escapeHtml(text || title || '');
    if (/^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,/i.test(rawHref)) {
      return `<figure class="md-img-wrap"><img class="md-img" src="${escapeHtml(rawHref)}" alt="${alt}" />${alt ? `<figcaption>${alt}</figcaption>` : ''}</figure>`;
    }
    const resolved = resolveFilePath(rawHref, baseCwd);
    if (resolved && IMAGE_EXT_RE.test(resolved)) {
      return `<figure class="md-img-wrap md-img-pending" data-local-img="${escapeHtml(resolved)}" data-img-alt="${alt}"><div class="md-img-placeholder">🖼 正在加载图片: ${escapeHtml(rawHref)}</div>${alt ? `<figcaption>${alt}</figcaption>` : ''}</figure>`;
    }
    return `<code class="inline-code">[图片: ${alt || escapeHtml(rawHref)}]</code>`;
  };

  return new Marked({
    gfm: true,
    breaks: false,
    renderer,
  });
}

function tryParseStructuredJson(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  if (fenced) {
    candidate = fenced[1].trim();
  }
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return null;
  try {
    const obj = JSON.parse(candidate);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (typeof obj.verdict === 'string' && (typeof obj.summary === 'string' || Array.isArray(obj.blocking_issues))) {
      return { kind: 'review_verdict', data: obj, rawJson: candidate };
    }
    if (Array.isArray(obj.findings) && typeof obj.summary === 'string') {
      return { kind: 'audit_report', data: obj, rawJson: candidate };
    }
  } catch {
    return null;
  }
  return null;
}

function severityClass(sev) {
  const s = String(sev || '').toUpperCase();
  if (s === 'P0' || s === 'CRITICAL' || s === 'HIGH' || s === 'ERROR') return 'sev-p0';
  if (s === 'P1' || s === 'MEDIUM' || s === 'WARN' || s === 'WARNING') return 'sev-p1';
  if (s === 'P2' || s === 'LOW') return 'sev-p2';
  return 'sev-info';
}

export function renderStructuredCard(parsed, { baseCwd = '' } = {}) {
  const { kind, data, rawJson } = parsed;
  const isReview = kind === 'review_verdict';
  const verdict = isReview ? String(data.verdict || '').toUpperCase() : 'AUDIT';
  const verdictCls =
    verdict === 'PASS' ? 'pass' : verdict === 'AUDIT' ? 'audit' : 'rework';
  const issues = isReview
    ? Array.isArray(data.blocking_issues)
      ? data.blocking_issues
      : []
    : Array.isArray(data.findings)
      ? data.findings
      : [];
  const nonBlocking = Array.isArray(data.non_blocking_notes) ? data.non_blocking_notes : [];

  const issueCards = issues
    .map((item, idx) => {
      if (typeof item === 'string') {
        return `<div class="sc-issue"><span class="sc-sev sev-p1">#${idx + 1}</span><div class="sc-issue-body">${renderMarkdownProse(item, { baseCwd })}</div></div>`;
      }
      const sev = item.severity || item.priority || (isReview ? 'P1' : 'INFO');
      const title = item.title || item.id || item.category || `Issue #${idx + 1}`;
      const file = item.file || item.path || '';
      const line = item.line ? `:${item.line}` : '';
      const fileUri = file ? toFileUri(`${file}${line}`, baseCwd) : null;
      const fileLink = file
        ? fileUri
          ? `<button type="button" class="file-link" data-file-uri="${escapeHtml(fileUri)}">${escapeHtml(`${file}${line}`)}</button>`
          : `<code class="inline-code">${escapeHtml(`${file}${line}`)}</code>`
        : '';
      const detail = item.description || item.detail || item.reason || item.evidence || '';
      const fix = item.suggested_fix || item.fix || item.recommendation || '';

      return `
        <div class="sc-issue">
          <div class="sc-issue-head">
            <span class="sc-sev ${severityClass(sev)}">${escapeHtml(String(sev).toUpperCase())}</span>
            <strong class="sc-issue-title">${escapeHtml(title)}</strong>
            ${fileLink}
          </div>
          ${detail ? `<div class="sc-issue-body">${renderMarkdownProse(detail, { baseCwd })}</div>` : ''}
          ${fix ? `<div class="sc-issue-fix"><span class="sc-fix-label">建议修复：</span>${renderMarkdownProse(fix, { baseCwd })}</div>` : ''}
        </div>`;
    })
    .join('');

  const notesHtml =
    nonBlocking.length > 0
      ? `<div class="sc-notes"><div class="sc-notes-title">非阻塞建议 (${nonBlocking.length})</div><ul>${nonBlocking
          .map((n) => `<li>${renderMarkdownProse(typeof n === 'string' ? n : JSON.stringify(n), { baseCwd })}</li>`)
          .join('')}</ul></div>`
      : '';

  const prettyJson = JSON.stringify(data, null, 2);
  let highlightedJson = escapeHtml(prettyJson);
  try {
    highlightedJson = hljs.highlight(prettyJson, { language: 'json', ignoreIllegals: true }).value;
  } catch {
    // keep escaped
  }

  return `
    <div class="structured-card">
      <div class="sc-head">
        <span class="verdict-pill ${verdictCls}">${escapeHtml(verdict)}</span>
        <span class="sc-count">${issues.length > 0 ? `${issues.length} 项发现` : '零阻塞问题'}</span>
      </div>
      ${data.summary ? `<div class="sc-summary">${renderMarkdownProse(data.summary, { baseCwd })}</div>` : ''}
      ${issueCards ? `<div class="sc-issues">${issueCards}</div>` : ''}
      ${notesHtml}
      <details class="sc-raw">
        <summary>查看原始结构化 JSON</summary>
        <div class="code-block" style="margin-top:6px;">
          <div class="code-head">
            <span class="code-lang-tag">json</span>
            <button type="button" class="code-copy-btn" data-copy-code="${escapeHtml(rawJson || prettyJson)}">复制</button>
          </div>
          <pre><code class="hljs language-json">${highlightedJson}</code></pre>
        </div>
      </details>
    </div>`;
}

/**
 * Render Markdown prose with offline KaTeX math, full GFM, syntax highlighting, Diff coloring & XSS protection.
 */
export function renderMarkdownProse(mdText, { baseCwd = '' } = {}) {
  const normalized = String(mdText ?? '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return '';

  const { text: codeProtected, codeTokens } = protectCodeSegments(normalized);
  const { text: mathExtracted, mathTokens } = extractMathSegments(codeProtected);
  const readyForMarkdown = restoreCodeSegments(mathExtracted, codeTokens);

  const md = createMarkedInstance(baseCwd);
  const rawHtml = md.parse(readyForMarkdown);
  const safeHtml = sanitizeRenderedHtml(rawHtml);
  return restoreMathSegments(safeHtml, mathTokens);
}

/**
 * Primary message renderer: detects structured JSON review/audit outputs first,
 * otherwise renders full Markdown + KaTeX + highlight.js + Diff.
 */
export function renderMarkdown(mdText, options = {}) {
  const structured = tryParseStructuredJson(mdText);
  if (structured) {
    return renderStructuredCard(structured, options);
  }
  return renderMarkdownProse(mdText, options);
}
