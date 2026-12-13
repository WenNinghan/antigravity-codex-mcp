/**
 * Unified Codex item/event normalizer shared by both ExecEngine (snake_case JSONL)
 * and AppServerEngine (camelCase JSON-RPC v2).
 */

function truncate(str, maxLen = 300) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 3)}...`;
}

function previewJson(val, maxLen = 600) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val.slice(0, maxLen);
  try {
    return JSON.stringify(val, null, 2).slice(0, maxLen);
  } catch {
    return String(val).slice(0, maxLen);
  }
}

export function normalizeItemType(rawType) {
  switch (String(rawType || '').trim()) {
    case 'command_execution':
    case 'commandExecution':
      return 'command';
    case 'file_change':
    case 'fileChange':
      return 'file_change';
    case 'reasoning':
      return 'reasoning';
    case 'agent_message':
    case 'agentMessage':
      return 'agent_message';
    case 'mcp_tool_call':
    case 'mcpToolCall':
    case 'dynamic_tool_call':
    case 'dynamicToolCall':
      return 'mcp_tool_call';
    case 'web_search':
    case 'webSearch':
      return 'web_search';
    case 'plan':
    case 'todo_list':
    case 'todoList':
      return 'plan';
    case 'collab_agent_tool_call':
    case 'collabAgentToolCall':
    case 'subAgentActivity':
    case 'sub_agent_activity':
      return 'subagent';
    case 'image_view':
    case 'imageView':
    case 'image_generation':
    case 'imageGeneration':
      return 'image';
    case 'context_compaction':
    case 'contextCompaction':
      return 'compaction';
    case 'enteredReviewMode':
    case 'exitedReviewMode':
    case 'entered_review_mode':
    case 'exited_review_mode':
      return 'review_mode';
    case 'error':
      return 'error';
    default:
      return null;
  }
}

function extractReasoningText(item) {
  if (typeof item.text === 'string' && item.text.trim()) return item.text.trim();
  if (Array.isArray(item.summary)) {
    const joined = item.summary
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n\n')
      .trim();
    if (joined) return joined;
  }
  if (Array.isArray(item.content)) {
    const joined = item.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n\n')
      .trim();
    if (joined) return joined;
  }
  return '';
}

function extractPlanSteps(item) {
  const rawSteps = Array.isArray(item.steps)
    ? item.steps
    : Array.isArray(item.plan)
      ? item.plan
      : Array.isArray(item.items)
        ? item.items
        : [];
  return rawSteps
    .map((s) => {
      if (typeof s === 'string') return { step: s, status: 'pending' };
      const label = s?.step || s?.text || s?.title || s?.description || '';
      const rawStatus = String(s?.status || (s?.completed ? 'completed' : 'pending')).toLowerCase();
      const status =
        rawStatus === 'completed' || rawStatus === 'done'
          ? 'completed'
          : rawStatus === 'in_progress' || rawStatus === 'inprogress' || rawStatus === 'running'
            ? 'in_progress'
            : 'pending';
      return label ? { step: String(label), status } : null;
    })
    .filter(Boolean);
}

function extractSearchSources(item) {
  const raw =
    item.sources ||
    item.results ||
    item.action?.sources ||
    item.action?.results ||
    [];
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 12)
    .map((src) => {
      if (typeof src === 'string') return { title: src, url: src };
      const url = src?.url || src?.href || '';
      const title = src?.title || src?.name || url;
      return title || url ? { title: String(title), url: String(url) } : null;
    })
    .filter(Boolean);
}

/**
 * Normalize a raw Codex `item` object into a unified transcript item.
 */
export function normalizeCodexItem(rawItem, { phase = 'completed' } = {}) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const kind = normalizeItemType(rawItem.type);
  if (!kind) return null;

  const id = rawItem.id || rawItem.itemId || null;
  const statusNorm = phase === 'started' ? 'running' : 'done';

  if (kind === 'command') {
    const exitCode = rawItem.exit_code ?? rawItem.exitCode ?? null;
    const rawOut = String(
      rawItem.aggregated_output ?? rawItem.aggregatedOutput ?? rawItem.output ?? ''
    ).slice(0, 8000);
    return {
      id,
      kind: 'command',
      command: String(rawItem.command || rawItem.cmd || ''),
      status: phase === 'started' ? 'running' : String(rawItem.status || 'done').toLowerCase() === 'inprogress' ? 'running' : 'done',
      exit_code: exitCode,
      output: rawOut,
    };
  }

  if (kind === 'file_change') {
    const rawChanges = Array.isArray(rawItem.changes) ? rawItem.changes : [];
    const changes = rawChanges.slice(0, 50).map((ch) => ({
      path: String(ch?.path || ch?.file || ''),
      kind: ch?.kind ? String(ch.kind) : ch?.type ? String(ch.type) : '',
      diff: typeof ch?.diff === 'string' ? ch.diff.slice(0, 8000) : '',
    }));
    const combinedDiff =
      typeof rawItem.diff === 'string'
        ? rawItem.diff.slice(0, 12000)
        : changes
            .map((c) => c.diff)
            .filter(Boolean)
            .join('\n')
            .slice(0, 12000);
    return {
      id,
      kind: 'file_change',
      status: statusNorm,
      changes,
      diff: combinedDiff,
    };
  }

  if (kind === 'reasoning') {
    const text = extractReasoningText(rawItem);
    if (!text && phase !== 'started') return null;
    return {
      id,
      kind: 'reasoning',
      status: statusNorm,
      text,
    };
  }

  if (kind === 'agent_message') {
    const text =
      typeof rawItem.text === 'string'
        ? rawItem.text
        : Array.isArray(rawItem.content)
          ? rawItem.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('')
          : '';
    if (!text.trim() && phase !== 'started') return null;
    return {
      id,
      kind: 'agent_message',
      status: statusNorm,
      text,
    };
  }

  if (kind === 'mcp_tool_call') {
    const server = String(rawItem.server || rawItem.server_name || rawItem.serverName || 'mcp');
    const tool = String(rawItem.tool || rawItem.tool_name || rawItem.toolName || rawItem.name || 'tool');
    const errMsg = rawItem.error
      ? typeof rawItem.error === 'string'
        ? rawItem.error
        : rawItem.error.message || previewJson(rawItem.error, 300)
      : '';
    return {
      id,
      kind: 'mcp_tool_call',
      server,
      tool,
      status: errMsg ? 'failed' : statusNorm,
      arguments_preview: previewJson(rawItem.arguments ?? rawItem.args ?? rawItem.input, 500),
      result_preview: previewJson(rawItem.result ?? rawItem.output, 1200),
      error: errMsg,
      elapsed_ms: rawItem.duration_ms ?? rawItem.durationMs ?? null,
    };
  }

  if (kind === 'web_search') {
    const query = String(
      rawItem.query || rawItem.action?.query || rawItem.search_query || rawItem.text || ''
    );
    return {
      id,
      kind: 'web_search',
      status: statusNorm,
      query,
      sources: extractSearchSources(rawItem),
    };
  }

  if (kind === 'plan') {
    const steps = extractPlanSteps(rawItem);
    const text = typeof rawItem.text === 'string' ? rawItem.text.trim() : '';
    const explanation = String(rawItem.explanation || '');
    if (steps.length === 0 && !text && !explanation && phase !== 'started') return null;
    return {
      id,
      kind: 'plan',
      status: statusNorm,
      explanation,
      text,
      steps,
    };
  }

  if (kind === 'subagent') {
    const label = String(
      rawItem.agent_name ||
        rawItem.agentName ||
        rawItem.tool ||
        rawItem.role ||
        rawItem.receiverThreadId ||
        'Sub-Agent'
    );
    const action = String(rawItem.action || rawItem.status || rawItem.type || 'activity');
    const summary = String(
      rawItem.prompt || rawItem.summary || rawItem.text || rawItem.result || ''
    ).slice(0, 800);
    return {
      id,
      kind: 'subagent',
      status: statusNorm,
      label,
      action,
      summary,
    };
  }

  if (kind === 'image') {
    const isGen = String(rawItem.type || '').toLowerCase().includes('gen');
    const imgPath = String(
      rawItem.path ||
        rawItem.file_path ||
        rawItem.filePath ||
        rawItem.saved_path ||
        rawItem.image_path ||
        ''
    );
    const prompt = String(rawItem.prompt || rawItem.revised_prompt || rawItem.revisedPrompt || '');
    const dataUri =
      typeof rawItem.result === 'string' && rawItem.result.startsWith('data:image/')
        ? rawItem.result
        : typeof rawItem.image_url === 'string' && rawItem.image_url.startsWith('data:image/')
          ? rawItem.image_url
          : '';
    return {
      id,
      kind: 'image',
      status: statusNorm,
      mode: isGen ? 'generate' : 'view',
      path: imgPath,
      prompt: prompt.slice(0, 400),
      data_uri: dataUri.length <= 2_500_000 ? dataUri : '',
    };
  }

  if (kind === 'compaction') {
    return {
      id,
      kind: 'compaction',
      text: String(rawItem.text || rawItem.summary || '上下文已自动压缩（Context Compacted）'),
    };
  }

  if (kind === 'review_mode') {
    const entered = String(rawItem.type || '').toLowerCase().includes('enter');
    return {
      id,
      kind: 'review_mode',
      entered,
      text: String(rawItem.review || (entered ? '进入代码审查模式' : '完成代码审查模式')),
    };
  }

  if (kind === 'error') {
    return {
      id,
      kind: 'error',
      text: String(rawItem.message || rawItem.text || previewJson(rawItem, 400)),
    };
  }

  return null;
}

/**
 * Format a normalized transcript item into Raw terminal log lines.
 */
export function formatItemTerminalLines(normItem, { phase = 'completed' } = {}) {
  if (!normItem) return [];
  const lines = [];

  if (normItem.kind === 'command') {
    if (phase === 'started') {
      lines.push({ level: 'cmd', text: `$ ${normItem.command}` });
    } else {
      lines.push({ level: 'info', text: `[EXIT ${normItem.exit_code ?? '?'}] ${normItem.command}` });
      if (normItem.output && normItem.output.trim()) {
        for (const l of normItem.output.split(/\r?\n/).slice(0, 25)) {
          if (l.trim()) lines.push({ level: 'stdout', text: l.slice(0, 400) });
        }
      }
    }
    return lines;
  }

  if (normItem.kind === 'file_change' && phase !== 'started') {
    if (!normItem.changes || normItem.changes.length === 0) {
      lines.push({ level: 'file', text: '[FILE] modified files' });
    } else {
      for (const ch of normItem.changes.slice(0, 20)) {
        const k = ch.kind ? `${ch.kind} ` : '';
        lines.push({ level: 'file', text: `[FILE] ${k}${ch.path}` });
      }
    }
    return lines;
  }

  if (normItem.kind === 'reasoning' && normItem.text) {
    lines.push({ level: 'info', text: `[THINK] ${truncate(normItem.text, 240)}` });
    return lines;
  }

  if (normItem.kind === 'agent_message' && normItem.text && phase !== 'started') {
    let first = true;
    for (const l of normItem.text.split(/\r?\n/).slice(0, 80)) {
      if (!l.trim() && first) continue;
      lines.push({ level: 'agent', text: first ? `[CODEX] ${l}` : `        ${l}` });
      first = false;
    }
    return lines;
  }

  if (normItem.kind === 'mcp_tool_call') {
    const tag = phase === 'started' ? 'MCP START' : normItem.error ? 'MCP FAIL' : 'MCP DONE';
    lines.push({
      level: normItem.error ? 'error' : 'info',
      text: `[${tag}] ${normItem.server}.${normItem.tool}${normItem.error ? ` — ${normItem.error}` : ''}`,
    });
    return lines;
  }

  if (normItem.kind === 'web_search') {
    lines.push({ level: 'info', text: `[SEARCH] ${truncate(normItem.query || 'web query', 200)}` });
    return lines;
  }

  if (normItem.kind === 'plan' && phase !== 'started') {
    const count = normItem.steps?.length || 0;
    lines.push({
      level: 'info',
      text: `[PLAN] ${count > 0 ? `${count} steps` : truncate(normItem.text || normItem.explanation, 200)}`,
    });
    return lines;
  }

  if (normItem.kind === 'subagent') {
    lines.push({
      level: 'info',
      text: `[SUBAGENT] ${normItem.label} (${normItem.action}) ${truncate(normItem.summary, 160)}`,
    });
    return lines;
  }

  if (normItem.kind === 'image') {
    lines.push({
      level: 'info',
      text: `[IMAGE:${normItem.mode}] ${normItem.path || truncate(normItem.prompt, 160)}`,
    });
    return lines;
  }

  if (normItem.kind === 'compaction') {
    lines.push({ level: 'info', text: `[COMPACT] ${normItem.text}` });
    return lines;
  }

  if (normItem.kind === 'error') {
    lines.push({ level: 'error', text: `[ERROR] ${normItem.text}` });
  }

  return lines;
}

/**
 * Compact 1-line event summary for `recent_events`.
 */
export function summarizeNormalizedItem(normItem, { phase = 'completed' } = {}) {
  if (!normItem) return null;
  const prefix = phase === 'started' ? 'item.started' : 'item.completed';
  switch (normItem.kind) {
    case 'command': {
      const exit = normItem.exit_code !== null && normItem.exit_code !== undefined ? ` exit=${normItem.exit_code}` : '';
      return truncate(`${prefix} [command${exit}]: ${normItem.command}`);
    }
    case 'file_change': {
      const n = normItem.changes?.length || 0;
      return truncate(`${prefix} [file_change${n ? ` x${n}` : ''}]`);
    }
    case 'agent_message':
      return truncate(`${prefix} [agent_message]: ${normItem.text}`);
    case 'mcp_tool_call':
      return truncate(`${prefix} [mcp:${normItem.server}.${normItem.tool}]${normItem.error ? ` err=${normItem.error}` : ''}`);
    case 'web_search':
      return truncate(`${prefix} [web_search]: ${normItem.query}`);
    case 'plan':
      return truncate(`${prefix} [plan]: ${normItem.steps?.length || 0} steps`);
    case 'subagent':
      return truncate(`${prefix} [subagent:${normItem.label}]: ${normItem.action}`);
    case 'image':
      return truncate(`${prefix} [image:${normItem.mode}]: ${normItem.path || normItem.prompt}`);
    case 'compaction':
      return `${prefix} [context_compaction]`;
    case 'error':
      return truncate(`${prefix} [error]: ${normItem.text}`);
    default:
      return truncate(`${prefix} [${normItem.kind}]`);
  }
}
