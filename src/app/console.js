import { App, applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

const state = {
  overview: null,
  knownJobIds: new Set(),
  selectedJobId: null,
  selectedDetail: null,
  viewMode: 'cli', // 'cli' | 'raw'
  openPopover: null, // null | 'sessions' | 'models'
  search: '',
  routingDirty: false,
  promptExpanded: false,
  expandedOutputs: new Set(),
  expandedThinks: new Set(),
  refreshInFlight: false,
  pendingScrollToBottom: false,
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2000);
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    return true;
  } catch {
    return false;
  }
}

function formatRelTime(ms) {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return diffSec < 5 ? 'now' : `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function formatTok(n) {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function toFileUri(rawPath) {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, '/').replace(/#L\d+(?:-L\d+)?$/i, '');
    return `file:///${encodeURI(normalized).replace(/#/g, '%23')}`;
  }
  return null;
}

function renderInline(rawText) {
  const tokens = [];
  const pushToken = (html) => {
    const key = `\u0000T${tokens.length}\u0000`;
    tokens.push(html);
    return key;
  };

  let src = String(rawText ?? '');

  // 1. Inline code spans `...`
  src = src.replace(/`([^`\n]+)`/g, (_, code) =>
    pushToken(`<code class="inline-code">${escapeHtml(code)}</code>`)
  );

  // 2. Markdown links [label](href)
  src = src.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const safeLabel = escapeHtml(label);
    if (/^https?:\/\//i.test(href)) {
      return pushToken(
        `<a href="#" class="ext-link" data-ext-url="${escapeHtml(href)}">${safeLabel}</a>`
      );
    }
    const fileUri = toFileUri(href);
    if (fileUri) {
      return pushToken(
        `<button type="button" class="file-link" data-file-uri="${escapeHtml(fileUri)}" title="在 Antigravity 中打开 ${escapeHtml(href)}">${safeLabel}</button>`
      );
    }
    return pushToken(`<code class="inline-code">${safeLabel}</code>`);
  });

  // 3. Escape remaining text
  let escaped = escapeHtml(src);

  // 4. Bold, italic, strikethrough
  escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  escaped = escaped.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  escaped = escaped.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // 5. Restore inline code and link tokens
  return escaped.replace(/\u0000T(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || '');
}

function parseTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const cells = parseTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function renderMarkdown(mdText) {
  const normalized = String(mdText ?? '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return '';

  const codeBlocks = [];
  const withPlaceholders = normalized.replace(
    /```([A-Za-z0-9_-]*)\n([\s\S]*?)```/g,
    (_, lang, code) => {
      const idx = codeBlocks.length;
      const langBadge = lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : '';
      codeBlocks.push(
        `<div class="code-block">${langBadge}<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`
      );
      return `\n\u0001CODEBLOCK_${idx}\u0001\n`;
    }
  );

  const lines = withPlaceholders.split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const cbMatch = /^\u0001CODEBLOCK_(\d+)\u0001$/.exec(trimmed);
    if (cbMatch) {
      html.push(codeBlocks[Number(cbMatch[1])]);
      i++;
      continue;
    }

    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1].length;
      html.push(`<h${level}>${renderInline(hMatch[2])}</h${level}>`);
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      html.push('<hr />');
      i++;
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const th = headers.map((c) => `<th>${renderInline(c)}</th>`).join('');
      const trs = rows
        .map(
          (r) =>
            `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] ?? '')}</td>`).join('')}</tr>`
        )
        .join('');
      html.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table></div>`);
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      html.push(`<blockquote>${quoteLines.map((l) => renderInline(l)).join('<br />')}</blockquote>`);
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^[-*]\s+/, ''))}</li>`);
        i++;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    const paraLines = [];
    while (i < lines.length) {
      const t = lines[i].trim();
      if (
        !t ||
        /^\u0001CODEBLOCK_\d+\u0001$/.test(t) ||
        /^(#{1,4})\s+/.test(t) ||
        /^(-{3,}|\*{3,})$/.test(t) ||
        t.startsWith('>') ||
        /^[-*]\s+/.test(t) ||
        /^\d+\.\s+/.test(t) ||
        (t.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(renderInline(t));
      i++;
    }
    if (paraLines.length > 0) {
      html.push(`<p>${paraLines.join('<br />')}</p>`);
    }
  }

  return html.join('');
}

function parseToolResultPayload(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const text = result.content?.[0]?.text;
  if (typeof text === 'string' && text.trim()) {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return null;
}

const app = new App({ name: 'codex-executor-console', version: '2.2.0' }, {});

async function callAppTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  const payload = parseToolResultPayload(res);
  if (res?.isError) {
    throw new Error(payload?.error || `Tool ${name} failed`);
  }
  return payload;
}

function cleanCommandDisplay(rawCmd) {
  let s = String(rawCmd ?? '').trim();
  const pwshMatch = /^(?:"[^"]*?(?:pwsh|powershell)(?:\.exe)?"|'(?:[^']*?(?:pwsh|powershell)(?:\.exe)?)'|\S*?(?:pwsh|powershell)(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-Command\s+([\s\S]+)$/i.exec(s);
  if (pwshMatch) {
    s = pwshMatch[1].trim();
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
      s = s.slice(1, -1);
    }
  }
  return s.replace(/\s+/g, ' ').trim();
}

function getAllFlatJobs(ov) {
  const flat = [];
  for (const g of ov?.groups || []) {
    for (const j of g.jobs || []) {
      flat.push(j);
    }
  }
  flat.sort((a, b) => (b.started_at_ms ?? 0) - (a.started_at_ms ?? 0));
  return flat;
}

function findSummaryById(ov, jobId) {
  for (const g of ov?.groups || []) {
    for (const j of g.jobs || []) {
      if (j.job_id === jobId) return j;
    }
  }
  return null;
}

function applyOverviewPayload(ov) {
  if (!ov || typeof ov !== 'object' || !Array.isArray(ov.groups)) return;
  state.overview = ov;

  const flat = getAllFlatJobs(ov);
  const newRunning = flat.find((j) => j.status === 'running' && !state.knownJobIds.has(j.job_id));
  for (const j of flat) state.knownJobIds.add(j.job_id);

  if (!state.selectedJobId && flat.length > 0) {
    const runningFirst = flat.find((j) => j.status === 'running');
    state.selectedJobId = (runningFirst || flat[0]).job_id;
    state.pendingScrollToBottom = Boolean(runningFirst);
  } else if (newRunning && newRunning.job_id !== state.selectedJobId) {
    // Automatically follow a newly spawned Codex job so output streams live without clicking
    state.selectedJobId = newRunning.job_id;
    state.promptExpanded = false;
    state.pendingScrollToBottom = true;
  }

  renderTopBar();
  renderSessionList();
  renderModelPopover();
}

function renderTopBar() {
  const ov = state.overview;
  const d = state.selectedDetail;
  const summary = d || (ov ? findSummaryById(ov, state.selectedJobId) : null);

  const dotEl = document.getElementById('top-dot');
  const nameEl = document.getElementById('top-task-name');
  const badgeEl = document.getElementById('top-running-badge');
  const stopBtn = document.getElementById('stop-job-btn');
  const modelBtn = document.getElementById('model-picker-btn');
  const rawBtn = document.getElementById('raw-toggle-btn');

  if (summary) {
    if (dotEl) dotEl.className = `dot ${summary.status || 'interrupted'}`;
    if (nameEl) nameEl.textContent = summary.task_name || summary.job_id;
  } else {
    if (dotEl) dotEl.className = 'dot interrupted';
    if (nameEl) nameEl.textContent = 'Codex 终端监控';
  }

  const runningCount = ov?.totals?.running ?? 0;
  if (badgeEl) {
    if (runningCount > 0) {
      badgeEl.textContent = `${runningCount} 运行中`;
      badgeEl.classList.remove('hidden');
    } else {
      badgeEl.classList.add('hidden');
    }
  }

  if (stopBtn) {
    stopBtn.classList.toggle('hidden', summary?.status !== 'running');
  }

  if (modelBtn && ov) {
    const routing = ov.routing || {};
    const def = ov.modelsCatalog?.codex_config_defaults || {};
    const effModel = routing.defaultModel || def.model || 'default';
    const effEffort = routing.defaultReasoningEffort || def.reasoning_effort || '';
    modelBtn.textContent = effEffort ? `${effModel} · ${effEffort}` : effModel;
  }

  if (rawBtn) {
    rawBtn.classList.toggle('active', state.viewMode === 'raw');
  }
}

function renderSessionList() {
  const listEl = document.getElementById('session-list');
  const ov = state.overview;
  if (!listEl || !ov) return;

  const q = state.search.trim().toLowerCase();
  const groups = ov.groups || [];
  if (groups.length === 0) {
    listEl.innerHTML = '<div style="padding:16px;text-align:center;color:var(--ink-muted);font-size:12px;">暂无历史或运行中的任务</div>';
    return;
  }

  const parts = [];
  for (const g of groups) {
    const jobs = [...(g.jobs || [])].sort((a, b) => (b.started_at_ms ?? 0) - (a.started_at_ms ?? 0));
    const filtered = jobs.filter((j) => {
      if (!q) return true;
      const hay = `${g.group} ${j.task_name} ${j.model || ''}`.toLowerCase();
      return hay.includes(q);
    });
    if (filtered.length === 0) continue;

    const itemsHtml = filtered
      .map((j) => {
        const activeCls = j.job_id === state.selectedJobId ? 'active' : '';
        const timeStr = j.status === 'running' ? formatRelTime(j.started_at_ms) : `${j.elapsed_sec ?? 0}s`;
        const meta = [j.model || '', timeStr].filter(Boolean).join(' · ');
        return `
          <button type="button" class="pop-item ${activeCls}" data-job-id="${escapeHtml(j.job_id)}">
            <span class="dot ${escapeHtml(j.status)}"></span>
            <span class="pop-item-name">${escapeHtml(j.task_name || j.job_id)}</span>
            <span class="pop-item-meta">${escapeHtml(meta)}</span>
          </button>`;
      })
      .join('');

    parts.push(`<div><div class="pop-group-label">${escapeHtml(g.group)}</div>${itemsHtml}</div>`);
  }

  listEl.innerHTML = parts.length
    ? parts.join('')
    : '<div style="padding:16px;text-align:center;color:var(--ink-muted);font-size:12px;">无匹配任务</div>';
}

function renderModelPopover() {
  const ov = state.overview;
  if (!ov || state.routingDirty) return;

  const cat = ov.modelsCatalog || {};
  const routing = ov.routing || cat.orchestrator_routing || {};
  const codexDef = cat.codex_config_defaults || {};
  const models = cat.models || [];

  const modelSelect = document.getElementById('default-model-select');
  if (modelSelect) {
    const opts = [`<option value="">继承 (${escapeHtml(codexDef.model || '默认')})</option>`];
    for (const m of models) {
      const label = m.display_name && m.display_name !== m.slug ? `${m.slug} (${m.display_name})` : m.slug;
      opts.push(`<option value="${escapeHtml(m.slug)}">${escapeHtml(label)}</option>`);
    }
    modelSelect.innerHTML = opts.join('');
    modelSelect.value = routing.defaultModel || '';
  }

  const effortSelect = document.getElementById('default-effort-select');
  if (effortSelect) {
    effortSelect.options[0].textContent = `继承 (${codexDef.reasoning_effort || '默认'})`;
    effortSelect.value = routing.defaultReasoningEffort || '';
  }

  const presetsEl = document.getElementById('preset-chips');
  if (presetsEl) {
    const presets = routing.presets || {};
    presetsEl.innerHTML = Object.entries(presets)
      .map(
        ([name, cfg]) => `
          <button type="button" class="preset-btn" data-preset-model="${escapeHtml(cfg.model)}" data-preset-effort="${escapeHtml(cfg.reasoning_effort)}">
            <strong>${escapeHtml(name)}</strong>
            <span>${escapeHtml(cfg.model)} · ${escapeHtml(cfg.reasoning_effort)}</span>
          </button>`
      )
      .join('');
  }
}

function getTranscriptItems(d) {
  let items;
  if (Array.isArray(d.transcript_items) && d.transcript_items.length > 0) {
    items = d.transcript_items;
  } else {
    items = [];
    const events = Array.isArray(d.recent_events) ? d.recent_events : [];
    for (const ev of events) {
      const cmdDone = /^item\.completed \[command(?:\s+exit=([^\]]+))?\]:\s*(.*)$/.exec(ev);
      if (cmdDone) {
        items.push({
          kind: 'command',
          command: cmdDone[2] || '',
          status: 'done',
          exit_code: cmdDone[1] !== undefined ? Number(cmdDone[1]) : 0,
          output: '',
        });
        continue;
      }
      const fileMatch = /^item\.completed \[file_change([^\]]*)\]$/.exec(ev);
      if (fileMatch) {
        items.push({
          kind: 'file_change',
          changes: [],
          summary: `Modified files ${fileMatch[1] || ''}`.trim(),
        });
        continue;
      }
      if (ev.startsWith('error:') || ev.startsWith('item.completed [error]:')) {
        items.push({
          kind: 'error',
          text: ev.replace(/^(error:|item\.completed \[error\]:)\s*/, ''),
        });
      }
    }
    if (d.last_message) {
      items.push({ kind: 'agent_message', text: d.last_message });
    }
  }

  const seenErrors = new Set();
  return items.filter((item) => {
    if (item.kind !== 'error') return true;
    const key = String(item.text || '').trim();
    if (/ignoring \d+ unrecognized configuration setting/i.test(key)) return false;
    if (seenErrors.has(key)) return false;
    seenErrors.add(key);
    return true;
  });
}

function renderCliItem(item, jobId, idx) {
  if (item.kind === 'command') {
    const isRunning = item.status === 'running';
    const ok = item.exit_code === 0 || item.exit_code === null;
    const bulletCls = isRunning ? '' : ok ? 'ok' : 'err';
    const stateCls = isRunning ? 'run' : ok ? 'ok' : 'err';
    const stateText = isRunning ? '⋯' : ok ? '✓' : `✗ ${item.exit_code}`;
    const cmdText = cleanCommandDisplay(item.command || '');

    let outHtml = '';
    const rawOut = String(item.output || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    if (rawOut.trim()) {
      const lines = rawOut.split('\n');
      const key = `${jobId}:${idx}`;
      const isExpanded = state.expandedOutputs.has(key);
      const needsClamp = lines.length > 10;
      const shownText = needsClamp && !isExpanded ? lines.slice(0, 8).join('\n') : rawOut;
      const toggleBtn = needsClamp
        ? `<button type="button" class="inline-link-btn" data-expand-out="${escapeHtml(key)}">${isExpanded ? '收起输出' : `… 展开其余 ${lines.length - 8} 行`}</button>`
        : '';
      outHtml = `<div class="cli-step-out-wrap"><pre class="cli-step-out">${escapeHtml(shownText)}</pre>${toggleBtn}</div>`;
    }

    return `
      <div class="cli-step">
        <div class="cli-step-head">
          <span class="cli-bullet ${bulletCls}">•</span>
          <span class="cli-verb">${isRunning ? 'Running' : 'Ran'}</span>
          <span class="cli-cmd">${escapeHtml(cmdText)}</span>
          <span class="cli-step-state ${stateCls}">${escapeHtml(stateText)}</span>
        </div>
        ${outHtml}
      </div>`;
  }

  if (item.kind === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    if (changes.length === 0) {
      return `<div class="cli-file"><span class="cli-bullet ok">•</span><span class="cli-verb">Edited</span><span>${escapeHtml(item.summary || 'workspace files')}</span></div>`;
    }
    const links = changes
      .map((ch) => {
        const p = ch?.path || ch?.file || '';
        const prefix = ch?.kind ? `${ch.kind} ` : '';
        const uri = toFileUri(p);
        return uri
          ? `<button type="button" class="file-link" data-file-uri="${escapeHtml(uri)}">${escapeHtml(prefix + p)}</button>`
          : `<span>${escapeHtml(prefix + p)}</span>`;
      })
      .join(' ');
    return `<div class="cli-file"><span class="cli-bullet ok">•</span><span class="cli-verb">Edited</span>${links}</div>`;
  }

  if (item.kind === 'reasoning') {
    const key = `${jobId}:${idx}`;
    const isExpanded = state.expandedThinks.has(key);
    const txt = String(item.text || '').trim();
    if (!txt) return '';
    return `
      <div class="cli-think" data-expand-think="${escapeHtml(key)}" title="点击切换完整思考摘要" style="cursor:pointer;">
        <span class="cli-bullet">◦</span>
        <div class="cli-think-text ${isExpanded ? '' : 'clamped'}">${escapeHtml(txt)}</div>
      </div>`;
  }

  if (item.kind === 'agent_message') {
    return `
      <div class="cli-msg">
        <span class="cli-bullet">•</span>
        <div class="cli-msg-body md-prose">${renderMarkdown(item.text || '')}</div>
      </div>`;
  }

  if (item.kind === 'error') {
    return `<div class="cli-err">${escapeHtml(item.text || '')}</div>`;
  }

  return '';
}

function buildRawText(d) {
  if (Array.isArray(d.terminal_lines) && d.terminal_lines.length > 0) {
    return d.terminal_lines
      .map((l) => `${l.ts ? `[${l.ts}] ` : ''}${l.text || ''}`)
      .join('\n');
  }
  const lines = [];
  if (d.session_id) lines.push(`[SESSION] thread_id=${d.session_id}`);
  for (const ev of d.recent_events || []) lines.push(ev);
  if (d.last_message) lines.push('', d.last_message);
  return lines.join('\n');
}

function renderViewport() {
  const vp = document.getElementById('viewport');
  const emptyEl = document.getElementById('viewport-empty');
  const innerEl = document.getElementById('viewport-inner');
  const footerStatusEl = document.getElementById('footer-status');
  const copySessionBtn = document.getElementById('copy-session-btn');
  const copyOutputBtn = document.getElementById('copy-output-btn');
  const emptyVerEl = document.getElementById('empty-ver');

  if (emptyVerEl && state.overview?.codex?.version) {
    emptyVerEl.textContent = state.overview.codex.version;
  }

  const d = state.selectedDetail;
  if (!d) {
    emptyEl?.classList.remove('hidden');
    innerEl?.classList.add('hidden');
    if (footerStatusEl) footerStatusEl.textContent = state.overview?.codex?.version || '就绪';
    copySessionBtn?.classList.add('hidden');
    copyOutputBtn?.classList.add('hidden');
    return;
  }

  const wasNearBottom = vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight < 90 : false;

  emptyEl?.classList.add('hidden');
  innerEl?.classList.remove('hidden');

  if (state.viewMode === 'raw') {
    const raw = buildRawText(d) || '等待 CLI 输出流...';
    innerEl.innerHTML = `<pre class="raw-pre">${escapeHtml(raw)}</pre>`;
  } else {
    const codexVer = state.overview?.codex?.version || '';
    const modelLine = [d.model || 'default', d.reasoning_effort || '', d.target_cwd || '']
      .filter(Boolean)
      .join(' · ');

    const headerBox = `
      <div class="cli-header-box">
        <div class="cli-header-line1"><span>&gt;_ OpenAI Codex</span><span>${escapeHtml(codexVer)}</span></div>
        <div class="cli-header-line2" title="${escapeHtml(modelLine)}">${escapeHtml(modelLine)}</div>
      </div>`;

    let promptHtml = '';
    if (d.prompt) {
      const longPrompt = d.prompt.length > 260 || d.prompt.split('\n').length > 4;
      promptHtml = `
        <div class="cli-prompt">
          <div class="cli-prompt-text ${longPrompt && !state.promptExpanded ? 'clamped' : ''}"><span class="cli-prompt-prefix">&gt;</span>${escapeHtml(d.prompt)}</div>
          ${longPrompt ? `<button type="button" class="inline-link-btn" id="toggle-prompt-btn">${state.promptExpanded ? '收起指令' : '展开全部指令'}</button>` : ''}
        </div>`;
    }

    const items = getTranscriptItems(d);
    const streamBlocks = items.map((it, idx) => renderCliItem(it, d.job_id, idx)).filter(Boolean).join('');
    const workingLine =
      d.status === 'running'
        ? `<div class="cli-working-line"><span class="dot running"></span><span>Working (${escapeHtml(d.elapsed_sec ?? 0)}s)...</span></div>`
        : '';

    innerEl.innerHTML = `
      ${headerBox}
      ${promptHtml}
      <div class="cli-stream">
        ${streamBlocks || (d.status !== 'running' ? '<div style="color:var(--ink-muted);font-size:12.5px;">（无输出内容）</div>' : '')}
        ${workingLine}
      </div>`;
  }

  // Footer summary
  if (footerStatusEl) {
    const u = d.usage;
    const cachePct =
      u && u.input_tokens > 0
        ? Math.round(((u.cached_input_tokens ?? 0) / u.input_tokens) * 100)
        : 0;
    const tokenStr = u
      ? ` · ${formatTok(u.input_tokens)} in (${cachePct}% cached) · ${formatTok(u.output_tokens)} out`
      : '';
    if (d.status === 'running') {
      footerStatusEl.textContent = `Running · ${d.elapsed_sec ?? 0}s${tokenStr}`;
    } else if (d.status === 'completed') {
      footerStatusEl.textContent = `✓ Worked for ${d.elapsed_sec ?? 0}s${tokenStr}`;
    } else {
      footerStatusEl.textContent = `${d.status} · ${d.elapsed_sec ?? 0}s${tokenStr}`;
    }
  }

  if (copySessionBtn) copySessionBtn.classList.toggle('hidden', !d.session_id);
  if (copyOutputBtn) {
    copyOutputBtn.classList.toggle('hidden', !d.last_message && state.viewMode !== 'raw');
  }

  if (vp) {
    if (state.pendingScrollToBottom) {
      vp.scrollTop = d.status === 'running' ? vp.scrollHeight : 0;
      state.pendingScrollToBottom = false;
    } else if (wasNearBottom && (d.status === 'running' || state.viewMode === 'raw')) {
      vp.scrollTop = vp.scrollHeight;
    }
  }
}

async function fetchOverview() {
  const ov = await callAppTool('codex_app_overview', {});
  applyOverviewPayload(ov);
}

async function fetchSelectedDetail() {
  if (!state.selectedJobId) return;
  const detail = await callAppTool('codex_app_job_detail', {
    job_id: state.selectedJobId,
  });
  if (!detail) return;

  const prevJson = JSON.stringify(state.selectedDetail);
  const nextJson = JSON.stringify(detail);
  if (prevJson !== nextJson) {
    state.selectedDetail = detail;
    renderTopBar();
    renderViewport();
  }
}

async function refreshAll() {
  if (state.refreshInFlight) return;
  state.refreshInFlight = true;
  try {
    await fetchOverview();
    await fetchSelectedDetail();
  } catch {
    // ignore transient polling errors
  } finally {
    state.refreshInFlight = false;
  }
}

function setPopover(which) {
  state.openPopover = state.openPopover === which ? null : which;
  const backdrop = document.getElementById('popover-backdrop');
  const sessionPop = document.getElementById('session-popover');
  const modelPop = document.getElementById('model-popover');
  const sessionBtn = document.getElementById('session-picker-btn');
  const modelBtn = document.getElementById('model-picker-btn');

  backdrop?.classList.toggle('hidden', !state.openPopover);
  sessionPop?.classList.toggle('hidden', state.openPopover !== 'sessions');
  modelPop?.classList.toggle('hidden', state.openPopover !== 'models');
  sessionBtn?.setAttribute('aria-expanded', String(state.openPopover === 'sessions'));
  modelBtn?.setAttribute('aria-expanded', String(state.openPopover === 'models'));

  if (state.openPopover === 'sessions') {
    setTimeout(() => document.getElementById('session-search')?.focus(), 20);
  }
}

function closePopovers() {
  if (!state.openPopover) return;
  state.openPopover = null;
  document.getElementById('popover-backdrop')?.classList.add('hidden');
  document.getElementById('session-popover')?.classList.add('hidden');
  document.getElementById('model-popover')?.classList.add('hidden');
  document.getElementById('session-picker-btn')?.setAttribute('aria-expanded', 'false');
  document.getElementById('model-picker-btn')?.setAttribute('aria-expanded', 'false');
}

async function saveRouting(payload) {
  try {
    await callAppTool('codex_app_update_routing', payload);
    state.routingDirty = false;
    await fetchOverview();
    closePopovers();
    showToast('已更新默认 GPT 模型配置');
  } catch (err) {
    showToast(`保存失败: ${err.message}`);
  }
}

function bindEvents() {
  document.getElementById('session-picker-btn')?.addEventListener('click', () => {
    setPopover('sessions');
  });

  document.getElementById('model-picker-btn')?.addEventListener('click', () => {
    setPopover('models');
  });

  document.getElementById('popover-backdrop')?.addEventListener('click', closePopovers);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopovers();
  });

  document.getElementById('raw-toggle-btn')?.addEventListener('click', () => {
    state.viewMode = state.viewMode === 'raw' ? 'cli' : 'raw';
    renderTopBar();
    renderViewport();
  });

  document.getElementById('stop-job-btn')?.addEventListener('click', async () => {
    const jobId = state.selectedDetail?.job_id || state.selectedJobId;
    if (!jobId) return;
    try {
      await callAppTool('codex_app_cancel_job', { job_id: jobId });
      showToast('已发送终止信号');
      await refreshAll();
    } catch (err) {
      showToast(`终止失败: ${err.message}`);
    }
  });

  document.getElementById('session-search')?.addEventListener('input', (e) => {
    state.search = e.target.value;
    renderSessionList();
  });

  document.getElementById('session-list')?.addEventListener('click', async (e) => {
    const item = e.target.closest('.pop-item[data-job-id]');
    if (!item) return;
    const jobId = item.getAttribute('data-job-id');
    if (jobId) {
      state.selectedJobId = jobId;
      state.promptExpanded = false;
      state.pendingScrollToBottom = true;
      closePopovers();
      renderSessionList();
      renderTopBar();
      await fetchSelectedDetail().catch(() => {});
    }
  });

  document.getElementById('default-model-select')?.addEventListener('change', () => {
    state.routingDirty = true;
  });
  document.getElementById('default-effort-select')?.addEventListener('change', () => {
    state.routingDirty = true;
  });

  document.getElementById('save-routing-btn')?.addEventListener('click', () => {
    const defaultModel = document.getElementById('default-model-select')?.value || null;
    const defaultReasoningEffort = document.getElementById('default-effort-select')?.value || null;
    saveRouting({ defaultModel, defaultReasoningEffort });
  });

  document.getElementById('reset-routing-btn')?.addEventListener('click', () => {
    saveRouting({ reset: true });
  });

  document.getElementById('preset-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-preset-model]');
    if (!btn) return;
    saveRouting({
      defaultModel: btn.getAttribute('data-preset-model') || null,
      defaultReasoningEffort: btn.getAttribute('data-preset-effort') || null,
    });
  });

  document.getElementById('viewport')?.addEventListener('click', async (e) => {
    if (e.target.closest('#toggle-prompt-btn')) {
      state.promptExpanded = !state.promptExpanded;
      renderViewport();
      return;
    }

    const expandOutBtn = e.target.closest('[data-expand-out]');
    if (expandOutBtn) {
      const key = expandOutBtn.getAttribute('data-expand-out');
      if (key) {
        if (state.expandedOutputs.has(key)) state.expandedOutputs.delete(key);
        else state.expandedOutputs.add(key);
        renderViewport();
      }
      return;
    }

    const expandThink = e.target.closest('[data-expand-think]');
    if (expandThink) {
      const key = expandThink.getAttribute('data-expand-think');
      if (key) {
        if (state.expandedThinks.has(key)) state.expandedThinks.delete(key);
        else state.expandedThinks.add(key);
        renderViewport();
      }
      return;
    }

    const fileBtn = e.target.closest('.file-link[data-file-uri]');
    if (fileBtn) {
      const uri = fileBtn.getAttribute('data-file-uri');
      if (uri) {
        try {
          const res = await app.request(
            {
              method: 'com.google.antigravity/toggle-aux-pane',
              params: { tabType: 'fileView', uri },
            },
            ToggleAuxPaneResultSchema
          );
          if (res?.isError) showToast('当前视图不支持打开文件');
        } catch {
          showToast('打开文件失败');
        }
      }
      return;
    }

    const extLink = e.target.closest('.ext-link[data-ext-url]');
    if (extLink) {
      e.preventDefault();
      const url = extLink.getAttribute('data-ext-url');
      if (url) await app.openLink({ url }).catch(() => {});
    }
  });

  document.getElementById('copy-session-btn')?.addEventListener('click', async () => {
    const sid = state.selectedDetail?.session_id;
    if (sid && (await copyText(sid))) {
      showToast(`已复制 Session: ${sid}`);
    }
  });

  document.getElementById('copy-output-btn')?.addEventListener('click', async () => {
    const d = state.selectedDetail;
    if (!d) return;
    const text = state.viewMode === 'raw' ? buildRawText(d) : d.last_message || '';
    if (text && (await copyText(text))) {
      showToast(state.viewMode === 'raw' ? '已复制原始日志' : '已复制输出内容');
    }
  });
}

function applyTheme(ctx) {
  const theme = ctx?.theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
}

app.ontoolinput = () => {};

app.ontoolresult = (result) => {
  const payload = parseToolResultPayload(result);
  if (payload && Array.isArray(payload.groups)) {
    applyOverviewPayload(payload);
    fetchSelectedDetail().catch(() => {});
  }
};

app.onhostcontextchanged = applyTheme;

async function init() {
  bindEvents();
  await app.connect();
  applyTheme(app.getHostContext());
  await refreshAll();
  setInterval(refreshAll, 1500);
}

init().catch((err) => {
  const emptyEl = document.getElementById('viewport-empty');
  if (emptyEl) {
    emptyEl.innerHTML = `<div class="cli-header-box"><div class="cli-header-line1"><span>&gt;_ OpenAI Codex</span><span>Error</span></div><div class="cli-header-line2">${escapeHtml(err.message)}</div></div>`;
  }
});
