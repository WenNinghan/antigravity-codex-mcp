import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

const state = {
  overview: null,
  selectedJobId: null,
  selectedDetail: null,
  collapsedGroups: new Set(),
  routingDirty: false,
  search: '',
  statusFilter: 'all',
  activeTab: 'transcript',
  autoScroll: true,
  refreshInFlight: false,
};

const CODEX_SWIRL_SVG =
  '<svg class="codex-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a5 5 0 0 1 4.33 2.5l2.6 4.5a5 5 0 0 1 0 5l-2.6 4.5A5 5 0 0 1 12 21a5 5 0 0 1-4.33-2.5l-2.6-4.5a5 5 0 0 1 0-5l2.6-4.5A5 5 0 0 1 12 3z"/><circle cx="12" cy="12" r="2.2"/></svg>';
const CHEVRON_SVG =
  '<svg class="chevron" viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clip-rule="evenodd"/></svg>';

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
  setTimeout(() => el.classList.remove('show'), 2200);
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
  if (diffSec < 60) return diffSec < 5 ? '刚刚' : `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function statusLabel(status) {
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'cancelled') return '已取消';
  if (status === 'interrupted') return '已中断';
  return status || '未知';
}

function groupDotClass(counts) {
  if (!counts) return 'interrupted';
  if (counts.running > 0) return 'running';
  if (counts.failed > 0) return 'failed';
  if (counts.completed > 0) return 'completed';
  return 'interrupted';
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
  // Extract inline code spans and links into placeholders on escaped text safely.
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
    return pushToken(`<span class="link-plain">${safeLabel}</span>`);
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

  // Extract fenced code blocks ```lang ... ``` first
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

    // Heading #..####
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1].length;
      html.push(`<h${level}>${renderInline(hMatch[2])}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      html.push('<hr />');
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(lines[i]);
      i += 2; // skip header + separator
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

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      html.push(`<blockquote>${quoteLines.map((l) => renderInline(l)).join('<br />')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^[-*]\s+/, ''))}</li>`);
        i++;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (consume consecutive plain lines)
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

  return `<div class="md-body">${html.join('')}</div>`;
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

function applyOverviewPayload(ov) {
  if (!ov || typeof ov !== 'object' || !Array.isArray(ov.groups)) return;
  state.overview = ov;

  if (!state.selectedJobId && ov.groups.length > 0) {
    const firstWithJob = ov.groups.find((g) => g.jobs && g.jobs.length > 0);
    if (firstWithJob) {
      state.selectedJobId = firstWithJob.jobs[0].job_id;
    }
  }

  renderHeader();
  renderRoutingBar();
  renderTree();
}

function renderHeader() {
  const ov = state.overview;
  if (!ov) return;
  const codexVer = ov.codex?.version || '未探测';
  const anchorEl = document.getElementById('anchor-sub');
  if (anchorEl) {
    anchorEl.textContent = `锚点: ${ov.anchorDir || '默认锚点目录'} · ${codexVer}`;
  }

  const t = ov.totals || { total: 0, running: 0, completed: 0, failed: 0 };
  const groupCount = (ov.groups || []).length;
  const pillsEl = document.getElementById('stats-pills');
  if (pillsEl) {
    pillsEl.innerHTML = [
      `<span class="pill">组 ${groupCount}</span>`,
      `<span class="pill running">运行中 ${t.running}</span>`,
      `<span class="pill completed">完成 ${t.completed}</span>`,
      t.failed ? `<span class="pill failed">失败 ${t.failed}</span>` : '',
    ].join('');
  }
}

function renderRoutingBar() {
  const ov = state.overview;
  if (!ov || state.routingDirty) return;

  const cat = ov.modelsCatalog || {};
  const routing = ov.routing || cat.orchestrator_routing || {};
  const codexDef = cat.codex_config_defaults || {};
  const models = cat.models || [];

  const modelSelect = document.getElementById('default-model-select');
  if (modelSelect) {
    const opts = [
      `<option value="">继承 (${escapeHtml(codexDef.model || '默认')})</option>`,
    ];
    for (const m of models) {
      const label =
        m.display_name && m.display_name !== m.slug
          ? `${m.slug} (${m.display_name})`
          : m.slug;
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
        ([name, cfg]) =>
          `<button class="chip" data-preset-model="${escapeHtml(cfg.model)}" data-preset-effort="${escapeHtml(cfg.reasoning_effort)}" title="点击设为全局默认">
            <span>${escapeHtml(name)}:</span>
            <strong>${escapeHtml(cfg.model)}</strong>
            <span>(${escapeHtml(cfg.reasoning_effort)})</span>
          </button>`
      )
      .join('');
  }
}

function renderTree() {
  const container = document.getElementById('tree-container');
  const ov = state.overview;
  if (!container || !ov) return;

  const q = state.search.trim().toLowerCase();
  const filter = state.statusFilter;
  const groups = ov.groups || [];

  if (groups.length === 0) {
    container.innerHTML =
      '<div class="empty-inline">暂无 Codex 任务。让 Antigravity 调用 <code>codex_run</code> 派发即可实时显示。</div>';
    return;
  }

  const cardsHtml = [];
  for (const g of groups) {
    const filteredJobs = (g.jobs || []).filter((j) => {
      if (filter !== 'all' && j.status !== filter) return false;
      if (!q) return true;
      const hay = `${g.group} ${j.task_name} ${j.model || ''} ${j.last_message_preview || ''} ${j.latest_event || ''}`.toLowerCase();
      return hay.includes(q);
    });
    if (filteredJobs.length === 0) continue;

    const isCollapsed = state.collapsedGroups.has(g.group);
    const dotCls = groupDotClass(g.counts);
    const rel = formatRelTime(g.latest_activity_ms);

    const rowsHtml = filteredJobs
      .map((j) => {
        const selectedCls = j.job_id === state.selectedJobId ? 'selected' : '';
        const preview =
          j.last_message_preview ||
          j.latest_event ||
          (j.status === 'running' ? '正在执行...' : '');
        const modelStr = j.model
          ? `${j.model}${j.reasoning_effort ? '·' + j.reasoning_effort : ''}`
          : '';
        const timeStr =
          j.status === 'running'
            ? formatRelTime(j.started_at_ms)
            : `${j.elapsed_sec ?? 0}s`;
        return `
          <div class="agent-row ${selectedCls}" data-job-id="${escapeHtml(j.job_id)}">
            <span class="dot ${escapeHtml(j.status)}"></span>
            ${CODEX_SWIRL_SVG}
            <span class="agent-name" title="${escapeHtml(j.task_name)}">${escapeHtml(j.task_name)}</span>
            <span class="agent-preview" title="${escapeHtml(preview)}">${escapeHtml(preview)}</span>
            ${modelStr ? `<span class="agent-model">${escapeHtml(modelStr)}</span>` : '<span></span>'}
            <span class="agent-time">${escapeHtml(timeStr)}</span>
          </div>
        `;
      })
      .join('');

    cardsHtml.push(`
      <div class="group-card ${isCollapsed ? 'collapsed' : ''}" data-group="${escapeHtml(g.group)}">
        <div class="group-header">
          <div class="group-left">
            <span class="dot ${dotCls}"></span>
            <span class="group-title">${escapeHtml(g.group)}</span>
            <span class="group-count">${filteredJobs.length} 智能体</span>
          </div>
          <div class="group-meta">
            ${g.counts.running ? `<span class="running-tag">${g.counts.running} 运行中</span>` : ''}
            <span>${escapeHtml(rel)}</span>
            ${CHEVRON_SVG}
          </div>
        </div>
        <div class="children-list">
          ${rowsHtml}
        </div>
      </div>
    `);
  }

  container.innerHTML = cardsHtml.length
    ? cardsHtml.join('')
    : '<div class="empty-inline">没有匹配过滤条件的子智能体。</div>';
}

function cleanCommandDisplay(rawCmd) {
  let s = String(rawCmd ?? '').trim();
  // Strip outer PowerShell / cmd wrapper like `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command '...'`
  const pwshMatch = /^(?:"[^"]*?(?:pwsh|powershell)(?:\.exe)?"|'(?:[^']*?(?:pwsh|powershell)(?:\.exe)?)'|\S*?(?:pwsh|powershell)(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-Command\s+([\s\S]+)$/i.exec(s);
  if (pwshMatch) {
    s = pwshMatch[1].trim();
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
      s = s.slice(1, -1);
    }
  }
  return s;
}

function getTranscriptItems(d) {
  let items;
  if (Array.isArray(d.transcript_items) && d.transcript_items.length > 0) {
    items = d.transcript_items;
  } else {
    // Synthesize rich Codex-CLI-style transcript for older persisted runs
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
    if (d.usage) {
      items.push({ kind: 'turn_done', usage: d.usage });
    }
  }

  // Deduplicate identical error/warning messages
  const seenErrors = new Set();
  return items.filter((item) => {
    if (item.kind !== 'error') return true;
    const key = String(item.text || '').trim();
    if (seenErrors.has(key)) return false;
    seenErrors.add(key);
    return true;
  });
}

function renderTranscriptItem(item) {
  if (item.kind === 'command') {
    const isRunning = item.status === 'running';
    const ok = item.exit_code === 0 || item.exit_code === null;
    const badgeCls = isRunning ? 'cmd-run' : ok ? 'cmd-ok' : 'cmd-fail';
    const badgeText = isRunning ? '运行中' : ok ? `✓ ${item.exit_code ?? 0}` : `✗ ${item.exit_code}`;
    const fullCmd = String(item.command || '');
    const displayCmd = cleanCommandDisplay(fullCmd);
    const out = item.output
      ? `<pre class="cmd-output">${escapeHtml(item.output)}</pre>`
      : '<div class="cmd-empty">（无标准输出）</div>';
    return `
      <details class="cmd-card">
        <summary class="cmd-summary" title="${escapeHtml(fullCmd)}">
          <span class="bullet-cmd">•</span>
          <span class="cmd-verb">${isRunning ? 'Running' : 'Ran'}</span>
          <code class="cmd-str">${escapeHtml(displayCmd)}</code>
          <span class="cmd-badge ${badgeCls}">${escapeHtml(badgeText)}</span>
        </summary>
        ${out}
      </details>`;
  }

  if (item.kind === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    if (changes.length === 0) {
      return `<div class="file-chip"><span class="bullet-file">•</span><span>${escapeHtml(item.summary || 'Edited workspace files')}</span></div>`;
    }
    const pills = changes
      .map((ch) => {
        const p = ch?.path || ch?.file || '';
        const kind = ch?.kind ? `${ch.kind} ` : '';
        const uri = toFileUri(p);
        if (uri) {
          return `<button type="button" class="file-link" data-file-uri="${escapeHtml(uri)}">${escapeHtml(kind + p)}</button>`;
        }
        return `<span class="inline-code">${escapeHtml(kind + p)}</span>`;
      })
      .join(' ');
    return `<div class="file-chip"><span class="bullet-file">•</span><span class="file-verb">Edited</span>${pills}</div>`;
  }

  if (item.kind === 'reasoning') {
    return `<details class="think-card"><summary>• 推理摘要</summary><div class="think-body">${renderMarkdown(item.text || '')}</div></details>`;
  }

  if (item.kind === 'agent_message') {
    return `<div class="agent-msg-card"><div class="agent-msg-head"><span class="bullet-agent">•</span><span>Codex</span></div>${renderMarkdown(item.text || '')}</div>`;
  }

  if (item.kind === 'error') {
    const txt = String(item.text || '');
    const isBenignConfigWarn = /ignoring \d+ unrecognized configuration setting/i.test(txt);
    if (isBenignConfigWarn) {
      return '';
    }
    return `<div class="err-card"><strong>错误</strong><pre>${escapeHtml(txt)}</pre></div>`;
  }

  if (item.kind === 'turn_done') {
    const u = item.usage || {};
    return `<div class="turn-footer">✓ 本轮完成 · in=${escapeHtml(u.input_tokens ?? 0)} (cached=${escapeHtml(u.cached_input_tokens ?? 0)}) · out=${escapeHtml(u.output_tokens ?? 0)}</div>`;
  }

  return '';
}

function buildTerminalLines(d) {
  if (Array.isArray(d.terminal_lines) && d.terminal_lines.length > 0) {
    return d.terminal_lines;
  }
  const fallback = [];
  if (d.session_id) {
    fallback.push({ ts: '--:--:--', level: 'session', text: `[SESSION] thread_id=${d.session_id}` });
  }
  const events = Array.isArray(d.recent_events) ? d.recent_events : [];
  for (const ev of events) {
    fallback.push({ ts: '--:--:--', level: 'info', text: ev });
  }
  if (d.last_message) {
    for (const l of String(d.last_message).split(/\r?\n/)) {
      fallback.push({ ts: '--:--:--', level: 'agent', text: l });
    }
  }
  return fallback;
}

function renderDetail() {
  const container = document.getElementById('detail-container');
  if (!container) return;
  const d = state.selectedDetail;
  if (!d) {
    container.innerHTML = `
      <div class="empty-state">
        <div>
          <h3>选择一个 Codex 智能体</h3>
          <p>默认展示类似 Codex CLI 的清晰排版实况，也可随时切到原始终端日志。</p>
        </div>
      </div>`;
    return;
  }

  const usage = d.usage
    ? `in=${escapeHtml(d.usage.input_tokens ?? 0)} (cached=${escapeHtml(d.usage.cached_input_tokens ?? 0)}) / out=${escapeHtml(d.usage.output_tokens ?? 0)}`
    : '—';

  const cancelBtn =
    d.status === 'running'
      ? `<button class="btn btn-danger btn-sm" id="cancel-job-btn" data-job-id="${escapeHtml(d.job_id)}">终止进程</button>`
      : '';

  const copySessionBtn = d.session_id
    ? `<button class="btn btn-sm" id="copy-session-btn" data-session="${escapeHtml(d.session_id)}">复制 Session</button>`
    : '';

  let bodyHtml = '';
  if (state.activeTab === 'transcript') {
    const items = getTranscriptItems(d);
    const blocks = items.map(renderTranscriptItem).filter(Boolean).join('');
    const runningHint =
      d.status === 'running'
        ? '<div class="running-pulse-bar"><span class="dot running"></span><span>Codex 正在执行中，实时同步输出...</span></div>'
        : '';
    bodyHtml = `
      <div class="transcript-scroll" id="transcript-scroll">
        <div class="session-banner">
          <span><strong>Codex CLI</strong></span>
          <span>·</span>
          <span>${escapeHtml(d.model || 'default')} (${escapeHtml(d.reasoning_effort || 'default')})</span>
          ${d.target_cwd ? `<span>·</span><span class="mono-path">${escapeHtml(d.target_cwd)}</span>` : ''}
        </div>
        ${blocks || '<div class="empty-inline">等待 Codex 输出内容...</div>'}
        ${runningHint}
      </div>`;
  } else if (state.activeTab === 'report') {
    bodyHtml = `
      <div class="transcript-scroll">
        ${
          d.last_message
            ? renderMarkdown(d.last_message)
            : `<div class="empty-inline">${d.status === 'running' ? '正在等待 Codex 输出最终汇报...' : '（无最终汇报文本）'}</div>`
        }
      </div>`;
  } else if (state.activeTab === 'raw') {
    const termLines = buildTerminalLines(d);
    const linesHtml = termLines.length
      ? termLines
          .map(
            (line) =>
              `<div class="term-line lvl-${escapeHtml(line.level || 'info')}"><span class="term-ts">${escapeHtml(line.ts || '')}</span><span class="term-txt">${escapeHtml(line.text || '')}</span></div>`
          )
          .join('')
      : '<div class="term-line lvl-info"><span class="term-txt">等待 CLI 输出流...</span></div>';
    bodyHtml = `
      <div class="terminal-wrap">
        <div class="terminal-bar">
          <div class="terminal-dots">
            <span class="tdot r"></span><span class="tdot y"></span><span class="tdot g"></span>
            <span class="terminal-title">raw stdout/stderr (${termLines.length} 行)</span>
          </div>
          <div class="terminal-actions">
            <label class="autoscroll-lbl">
              <input type="checkbox" id="autoscroll-chk" ${state.autoScroll ? 'checked' : ''} />
              自动滚屏
            </label>
            <button class="btn btn-dark btn-sm" id="copy-cli-btn">复制原始日志</button>
          </div>
        </div>
        <div class="terminal-body" id="terminal-body">${linesHtml}</div>
      </div>`;
  } else {
    bodyHtml = `<pre class="pre-box">${escapeHtml(d.prompt || '（无指令内容）')}</pre>`;
  }

  container.innerHTML = `
    <div class="detail-top">
      <div class="detail-title-row">
        <div>
          <div class="detail-title">${escapeHtml(d.task_name || d.job_id)}</div>
          <div class="detail-meta-line">
            <span class="badge status-${escapeHtml(d.status)}">${escapeHtml(statusLabel(d.status))}</span>
            <span class="badge">${escapeHtml(d.model || 'default')} · ${escapeHtml(d.reasoning_effort || 'default')}</span>
            <span class="badge">${escapeHtml(d.elapsed_sec ?? 0)}s</span>
            <span class="badge">tokens: ${usage}</span>
          </div>
        </div>
        <div class="detail-btns">
          ${copySessionBtn}
          ${cancelBtn}
        </div>
      </div>
    </div>

    <div class="tabs-bar">
      <button class="tab-btn ${state.activeTab === 'transcript' ? 'active' : ''}" data-tab="transcript">对话与执行实况</button>
      <button class="tab-btn ${state.activeTab === 'report' ? 'active' : ''}" data-tab="report">最终汇报</button>
      <button class="tab-btn ${state.activeTab === 'raw' ? 'active' : ''}" data-tab="raw">原始日志</button>
      <button class="tab-btn ${state.activeTab === 'prompt' ? 'active' : ''}" data-tab="prompt">派发指令</button>
    </div>

    <div class="detail-body">
      ${bodyHtml}
    </div>
  `;

  if (state.autoScroll) {
    if (state.activeTab === 'raw') {
      const tb = document.getElementById('terminal-body');
      if (tb) tb.scrollTop = tb.scrollHeight;
    } else if (state.activeTab === 'transcript') {
      const ts = document.getElementById('transcript-scroll');
      if (ts && d.status === 'running') ts.scrollTop = ts.scrollHeight;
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
    renderDetail();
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

async function saveRouting(payload) {
  try {
    await callAppTool('codex_app_update_routing', payload);
    state.routingDirty = false;
    await fetchOverview();
    showToast('已更新 GPT 模型默认调配');
  } catch (err) {
    showToast(`保存失败: ${err.message}`);
  }
}

function bindEvents() {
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
    const defaultModel = btn.getAttribute('data-preset-model') || null;
    const defaultReasoningEffort = btn.getAttribute('data-preset-effort') || null;
    saveRouting({ defaultModel, defaultReasoningEffort });
  });

  document.getElementById('search-input')?.addEventListener('input', (e) => {
    state.search = e.target.value;
    renderTree();
  });

  document.getElementById('status-filter')?.addEventListener('change', (e) => {
    state.statusFilter = e.target.value;
    renderTree();
  });

  document.getElementById('tree-container')?.addEventListener('click', async (e) => {
    const row = e.target.closest('.agent-row');
    if (row) {
      const jobId = row.getAttribute('data-job-id');
      if (jobId) {
        state.selectedJobId = jobId;
        renderTree();
        await fetchSelectedDetail().catch(() => {});
      }
      return;
    }
    const header = e.target.closest('.group-header');
    if (header) {
      const card = header.closest('.group-card');
      const groupName = card?.getAttribute('data-group');
      if (groupName) {
        if (state.collapsedGroups.has(groupName)) {
          state.collapsedGroups.delete(groupName);
        } else {
          state.collapsedGroups.add(groupName);
        }
        renderTree();
      }
    }
  });

  document.getElementById('detail-container')?.addEventListener('click', async (e) => {
    const fileBtn = e.target.closest('.file-link');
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
          if (res?.isError) {
            showToast('当前视图不支持侧栏打开文件');
          }
        } catch {
          showToast('打开文件失败（或当前为全屏视图）');
        }
      }
      return;
    }

    const extLink = e.target.closest('.ext-link');
    if (extLink) {
      e.preventDefault();
      const url = extLink.getAttribute('data-ext-url');
      if (url) {
        await app.openLink({ url }).catch(() => {});
      }
      return;
    }

    const tabBtn = e.target.closest('.tab-btn');
    if (tabBtn) {
      state.activeTab = tabBtn.getAttribute('data-tab') || 'transcript';
      renderDetail();
      return;
    }

    const copySessionBtn = e.target.closest('#copy-session-btn');
    if (copySessionBtn) {
      const sid = copySessionBtn.getAttribute('data-session');
      if (sid && (await copyText(sid))) {
        showToast(`已复制 Session: ${sid}`);
      }
      return;
    }

    const copyCliBtn = e.target.closest('#copy-cli-btn');
    if (copyCliBtn && state.selectedDetail) {
      const text = buildTerminalLines(state.selectedDetail)
        .map((l) => `${l.ts ? `[${l.ts}] ` : ''}${l.text}`)
        .join('\n');
      if (await copyText(text)) {
        showToast('已复制原始日志');
      }
      return;
    }

    const cancelBtn = e.target.closest('#cancel-job-btn');
    if (cancelBtn) {
      const jobId = cancelBtn.getAttribute('data-job-id');
      if (jobId) {
        try {
          await callAppTool('codex_app_cancel_job', { job_id: jobId });
          showToast('已发送终止信号');
          await refreshAll();
        } catch (err) {
          showToast(`终止失败: ${err.message}`);
        }
      }
    }
  });

  document.getElementById('detail-container')?.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'autoscroll-chk') {
      state.autoScroll = Boolean(e.target.checked);
    }
  });
}

// Register MCP App handlers BEFORE app.connect() so no notification is missed.
app.ontoolinput = () => {};

app.ontoolresult = (result) => {
  const payload = parseToolResultPayload(result);
  if (payload && Array.isArray(payload.groups)) {
    applyOverviewPayload(payload);
    fetchSelectedDetail().catch(() => {});
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  bindEvents();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  await refreshAll();
  setInterval(refreshAll, 1500);
}

init().catch((err) => {
  const container = document.getElementById('detail-container');
  if (container) {
    container.innerHTML = `<div class="empty-state"><div><h3>初始化失败</h3><p>${escapeHtml(err.message)}</p></div></div>`;
  }
});
