import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { escapeHtml, renderDiffHtml, renderMarkdown, toFileUri } from './renderer.js';

const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

const state = {
  overview: null,
  knownWorkbookIds: new Set(),
  knownJobIds: new Set(),
  selectedEntry: null, // { kind: 'workbook' | 'group' | 'job' | 'native_thread', id: string }
  selectedWorkbookDetail: null,
  groupJobDetails: new Map(), // job_id -> detail
  selectedJobDetail: null,
  selectedNativeThread: null,
  nativeThreads: [],
  nativeThreadsLoaded: false,
  sessionTab: 'mcp', // 'mcp' | 'native'
  cellOverrides: new Map(), // `${entryKey}:${cellId}` -> boolean (expanded?)
  goalExpanded: false,
  promptExpanded: false,
  compactMode: false,
  expandedOutputs: new Set(),
  expandedThinks: new Set(),
  expandedDiffs: new Set(), // job_id -> diff drawer open
  jobDiffCache: new Map(), // job_id -> { diff, loading, error, source }
  imageCache: new Map(), // path -> { data_uri, error }
  imageInFlight: new Set(),
  viewMode: 'cli', // 'cli' | 'raw'
  rawStepId: null,
  openPopover: null, // null | 'sessions' | 'models' | 'diag'
  search: '',
  routingDirty: false,
  composerBusy: false,
  doctorOutput: null,
  doctorLoading: false,
  refreshInFlight: false,
  refreshTimer: null,
  pendingScrollToBottom: false,
  canMessage: false,
  canUpdateContext: false,
};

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
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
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

const app = new App({ name: 'codex-executor-console', version: '4.0.0' }, {});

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

function inferRoleFromName(name) {
  const s = String(name || '').toLowerCase();
  if (/(review|审查|审校|检查|verify|验收)/.test(s)) return 'review';
  if (/(audit|审计|安全|覆盖)/.test(s)) return 'audit';
  if (/(rework|返工|修复)/.test(s)) return 'rework';
  if (/(synth|汇总|总结)/.test(s)) return 'synthesize';
  return 'implement';
}

function selectEntry(kind, id, { scroll = true } = {}) {
  state.selectedEntry = { kind, id };
  state.goalExpanded = false;
  state.promptExpanded = false;
  state.rawStepId = null;
  state.pendingScrollToBottom = scroll;
}

function applyOverviewPayload(ov) {
  if (!ov || typeof ov !== 'object' || !Array.isArray(ov.groups)) return;
  state.overview = ov;

  const workbooks = Array.isArray(ov.workbooks) ? ov.workbooks : [];
  const wbOwnedGroups = new Set(workbooks.map((w) => w.group).filter(Boolean));
  const flatJobs = getAllFlatJobs(ov);

  const newRunningWb = workbooks.find(
    (w) => w.status === 'running' && !state.knownWorkbookIds.has(w.workbook_id)
  );
  const newRunningStandaloneJob = flatJobs.find(
    (j) =>
      j.status === 'running' &&
      !state.knownJobIds.has(j.job_id) &&
      !wbOwnedGroups.has(j.group)
  );

  for (const w of workbooks) state.knownWorkbookIds.add(w.workbook_id);
  for (const j of flatJobs) state.knownJobIds.add(j.job_id);

  if (!state.selectedEntry) {
    const runningWb = workbooks.find((w) => w.status === 'running');
    const runningJob = flatJobs.find((j) => j.status === 'running');
    if (runningWb) {
      selectEntry('workbook', runningWb.workbook_id, { scroll: true });
    } else if (runningJob) {
      const grp = ov.groups.find((g) => g.group === runningJob.group);
      if (grp && grp.jobs.length > 1) selectEntry('group', grp.group, { scroll: true });
      else selectEntry('job', runningJob.job_id, { scroll: true });
    } else if (workbooks.length > 0) {
      selectEntry('workbook', workbooks[0].workbook_id, { scroll: false });
    } else if (flatJobs.length > 0) {
      const grp = ov.groups.find((g) => g.group === flatJobs[0].group);
      if (grp && grp.jobs.length > 1) selectEntry('group', grp.group, { scroll: false });
      else selectEntry('job', flatJobs[0].job_id, { scroll: false });
    }
  } else if (newRunningWb) {
    selectEntry('workbook', newRunningWb.workbook_id, { scroll: true });
  } else if (newRunningStandaloneJob) {
    const grp = ov.groups.find((g) => g.group === newRunningStandaloneJob.group);
    if (grp && grp.jobs.length > 1) {
      selectEntry('group', grp.group, { scroll: true });
    } else {
      selectEntry('job', newRunningStandaloneJob.job_id, { scroll: true });
    }
  }

  renderTopBar();
  renderSessionList();
  renderModelPopover();
  renderDiagPopover();
  renderComposerBar();
}

function getEntryKey() {
  if (!state.selectedEntry) return 'none';
  return `${state.selectedEntry.kind}:${state.selectedEntry.id}`;
}

function resolveCurrentSummary() {
  const ov = state.overview;
  const sel = state.selectedEntry;
  if (!sel || !ov) return null;

  if (sel.kind === 'workbook') {
    const wb =
      state.selectedWorkbookDetail?.workbook_id === sel.id
        ? state.selectedWorkbookDetail
        : (ov.workbooks || []).find((w) => w.workbook_id === sel.id);
    if (!wb) return null;
    return { kind: 'workbook', title: wb.title, status: wb.status, tag: 'WB' };
  }

  if (sel.kind === 'group') {
    const grp = (ov.groups || []).find((g) => g.group === sel.id);
    if (!grp) return null;
    const c = grp.counts || {};
    const status = c.running > 0 ? 'running' : c.failed > 0 ? 'failed' : c.completed > 0 ? 'completed' : 'interrupted';
    return { kind: 'group', title: grp.group, status, tag: `${(grp.jobs || []).length}步` };
  }

  if (sel.kind === 'native_thread') {
    const th =
      state.selectedNativeThread?.thread_id === sel.id
        ? state.selectedNativeThread
        : (state.nativeThreads || []).find((t) => t.id === sel.id);
    if (!th) return null;
    return {
      kind: 'native_thread',
      title: th.title || th.preview || th.id,
      status: 'completed',
      tag: 'CLI',
    };
  }

  const job =
    state.selectedJobDetail?.job_id === sel.id
      ? state.selectedJobDetail
      : getAllFlatJobs(ov).find((j) => j.job_id === sel.id);
  if (!job) return null;
  return { kind: 'job', title: job.task_name || job.job_id, status: job.status, tag: '' };
}

function renderTopBar() {
  const ov = state.overview;
  const cur = resolveCurrentSummary();

  const dotEl = document.getElementById('top-dot');
  const tagEl = document.getElementById('top-tag');
  const nameEl = document.getElementById('top-task-name');
  const badgeEl = document.getElementById('top-running-badge');
  const stopBtn = document.getElementById('stop-job-btn');
  const modelBtn = document.getElementById('model-picker-btn');
  const rawBtn = document.getElementById('raw-toggle-btn');
  const collapseBtn = document.getElementById('collapse-cmds-btn');
  const engineLabelEl = document.getElementById('engine-label');
  const engineDotEl = document.getElementById('engine-dot');
  const nativeTabBtn = document.getElementById('native-threads-tab');

  if (cur) {
    if (dotEl) dotEl.className = `dot ${cur.status || 'interrupted'}`;
    if (nameEl) nameEl.textContent = cur.title;
    if (tagEl) {
      tagEl.textContent = cur.tag;
      tagEl.classList.toggle('hidden', !cur.tag);
    }
  } else {
    if (dotEl) dotEl.className = 'dot interrupted';
    if (tagEl) tagEl.classList.add('hidden');
    if (nameEl) nameEl.textContent = 'Codex 终端监控';
  }

  const runningJobs = (ov?.totals?.running ?? 0) + (ov?.totals?.queued ?? 0);
  if (badgeEl) {
    if (runningJobs > 0) {
      const q = ov?.totals?.queued ?? 0;
      badgeEl.textContent = q > 0 ? `${ov?.totals?.running ?? 0} 运行 · ${q} 排队` : `${runningJobs} 运行中`;
      badgeEl.classList.remove('hidden');
    } else {
      badgeEl.classList.add('hidden');
    }
  }

  if (stopBtn) {
    const canStop =
      cur &&
      (cur.status === 'running' || cur.status === 'queued' || cur.status === 'waiting_approval') &&
      (cur.kind === 'workbook' || cur.kind === 'job');
    stopBtn.classList.toggle('hidden', !canStop);
  }

  if (engineLabelEl && ov) {
    const eng = ov.engine || { active: 'exec', fallbackReason: null };
    engineLabelEl.textContent = eng.active === 'app-server' ? 'app-server' : 'exec';
    if (engineDotEl) {
      engineDotEl.className = `dot ${eng.fallbackReason ? 'queued' : 'completed'}`;
    }
    if (nativeTabBtn) {
      nativeTabBtn.classList.toggle('hidden', eng.active !== 'app-server');
    }
  }

  if (modelBtn && ov) {
    const routing = ov.routing || {};
    const def = ov.modelsCatalog?.codex_config_defaults || {};
    const effModel = routing.defaultModel || def.model || 'default';
    const effEffort = routing.defaultReasoningEffort || def.reasoning_effort || '';
    const effTier = routing.defaultServiceTier || def.service_tier || 'default';
    const tierSuffix = effTier === 'fast' || effTier === 'ultrafast' ? ' ⚡' : '';
    modelBtn.textContent = (effEffort ? `${effModel} · ${effEffort}` : effModel) + tierSuffix;
  }

  if (collapseBtn) {
    collapseBtn.classList.toggle('active', state.compactMode);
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

  if (state.sessionTab === 'native') {
    const threads = Array.isArray(state.nativeThreads) ? state.nativeThreads : [];
    const matched = threads.filter(
      (t) => !q || `${t.title || ''} ${t.preview || ''} ${t.cwd || ''} ${t.id || ''}`.toLowerCase().includes(q)
    );
    if (!state.nativeThreadsLoaded) {
      listEl.innerHTML = '<div style="padding:16px;text-align:center;color:var(--ink-muted);font-size:12px;">正在加载本机 Codex 会话...</div>';
      return;
    }
    if (matched.length === 0) {
      listEl.innerHTML = '<div style="padding:16px;text-align:center;color:var(--ink-muted);font-size:12px;">暂无匹配的本机 Codex 会话</div>';
      return;
    }
    listEl.innerHTML = `<div><div class="pop-section-label">本机 Codex CLI / Desktop 历史 (${matched.length})</div>${matched
      .map((t) => {
        const active =
          state.selectedEntry?.kind === 'native_thread' && state.selectedEntry.id === t.id ? 'active' : '';
        const meta = [t.model || '', formatRelTime(t.updated_at_ms || t.created_at_ms)]
          .filter(Boolean)
          .join(' · ');
        return `
          <button type="button" class="pop-item ${active}" data-entry-kind="native_thread" data-entry-id="${escapeHtml(t.id)}">
            <span class="dot completed"></span>
            <span class="pop-item-name">${escapeHtml(t.title || t.preview || t.id)}</span>
            <span class="pop-item-meta">${escapeHtml(meta)}</span>
          </button>`;
      })
      .join('')}</div>`;
    return;
  }

  const workbooks = Array.isArray(ov.workbooks) ? ov.workbooks : [];
  const wbOwnedGroups = new Set(workbooks.map((w) => w.group).filter(Boolean));
  const groups = (ov.groups || []).filter((g) => !wbOwnedGroups.has(g.group));

  const sections = [];

  if (workbooks.length > 0) {
    const wbItems = workbooks
      .filter((w) => !q || `${w.title} ${w.mode} ${w.cwd || ''}`.toLowerCase().includes(q))
      .map((w) => {
        const active =
          state.selectedEntry?.kind === 'workbook' && state.selectedEntry.id === w.workbook_id
            ? 'active'
            : '';
        const meta = `${w.counts?.completed ?? 0}/${w.counts?.total ?? 0} · ${
          w.status === 'running' ? formatRelTime(w.started_at_ms) : `${w.elapsed_sec ?? 0}s`
        }`;
        return `
          <button type="button" class="pop-item ${active}" data-entry-kind="workbook" data-entry-id="${escapeHtml(w.workbook_id)}">
            <span class="dot ${escapeHtml(w.status)}"></span>
            <span class="pop-item-name">${escapeHtml(w.title)}</span>
            <span class="pop-item-meta">${escapeHtml(meta)}</span>
          </button>`;
      })
      .join('');
    if (wbItems) {
      sections.push(`<div><div class="pop-section-label">自主协作 Workbook</div>${wbItems}</div>`);
    }
  }

  for (const g of groups) {
    const jobs = [...(g.jobs || [])].sort((a, b) => (b.started_at_ms ?? 0) - (a.started_at_ms ?? 0));
    const groupMatch = !q || g.group.toLowerCase().includes(q);
    const matchedJobs = jobs.filter((j) =>
      !q || `${g.group} ${j.task_name} ${j.model || ''}`.toLowerCase().includes(q)
    );
    if (!groupMatch && matchedJobs.length === 0) continue;

    const list = [];
    if (jobs.length > 1) {
      const grpActive =
        state.selectedEntry?.kind === 'group' && state.selectedEntry.id === g.group ? 'active' : '';
      const gStatus = g.counts?.running > 0 ? 'running' : g.counts?.failed > 0 ? 'failed' : 'completed';
      list.push(`
        <button type="button" class="pop-item ${grpActive}" data-entry-kind="group" data-entry-id="${escapeHtml(g.group)}">
          <span class="dot ${gStatus}"></span>
          <span class="pop-item-name">整组串联视图 (${jobs.length} 步)</span>
          <span class="pop-item-meta">${escapeHtml(formatRelTime(g.latest_activity_ms))}</span>
        </button>`);
    }

    for (const j of matchedJobs) {
      const active =
        state.selectedEntry?.kind === 'job' && state.selectedEntry.id === j.job_id ? 'active' : '';
      const timeStr = j.status === 'running' ? formatRelTime(j.started_at_ms) : `${j.elapsed_sec ?? 0}s`;
      const meta = [j.model || '', timeStr].filter(Boolean).join(' · ');
      list.push(`
        <button type="button" class="pop-item ${active}" data-entry-kind="job" data-entry-id="${escapeHtml(j.job_id)}">
          <span class="dot ${escapeHtml(j.status)}"></span>
          <span class="pop-item-name">${escapeHtml(j.task_name || j.job_id)}</span>
          <span class="pop-item-meta">${escapeHtml(meta)}</span>
        </button>`);
    }

    if (list.length > 0) {
      sections.push(`<div><div class="pop-section-label">${escapeHtml(g.group)}</div>${list.join('')}</div>`);
    }
  }

  listEl.innerHTML = sections.length
    ? sections.join('')
    : '<div style="padding:16px;text-align:center;color:var(--ink-muted);font-size:12px;">暂无匹配的 Workbook 或任务</div>';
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

  const tierSelect = document.getElementById('default-tier-select');
  if (tierSelect) {
    tierSelect.options[0].textContent = `继承 (${codexDef.service_tier || 'default'})`;
    tierSelect.value = routing.defaultServiceTier || '';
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

function renderDiagPopover() {
  const ov = state.overview;
  if (!ov) return;
  const eng = ov.engine || { active: 'exec', mode: 'auto', fallbackReason: null };
  const eco = ov.ecosystem || { plugins: [], mcp_servers: [] };
  const tier = ov.routing?.defaultServiceTier || ov.modelsCatalog?.codex_config_defaults?.service_tier || 'default';

  const engEl = document.getElementById('diag-engine');
  const verEl = document.getElementById('diag-cli-ver');
  const tierEl = document.getElementById('diag-tier');
  const accRow = document.getElementById('diag-account-row');
  const accEl = document.getElementById('diag-account');
  const fbRow = document.getElementById('diag-fallback-row');
  const fbReason = document.getElementById('diag-fallback-reason');
  const pCount = document.getElementById('diag-plugin-count');
  const pList = document.getElementById('diag-plugins');
  const mCount = document.getElementById('diag-mcp-count');
  const mList = document.getElementById('diag-mcps');
  const docOut = document.getElementById('diag-doctor-out');

  if (engEl) engEl.textContent = `${eng.active} (${eng.mode || 'auto'})`;
  if (verEl) verEl.textContent = ov.codex?.version || 'unknown';
  if (tierEl) tierEl.textContent = tier;
  if (accRow && accEl) {
    const accParts = [];
    if (eng.account?.authMode) {
      accParts.push(eng.account.planType ? `${eng.account.authMode} · ${eng.account.planType}` : eng.account.authMode);
    }
    if (typeof eng.rateLimits?.primary?.usedPercent === 'number') {
      accParts.push(`已用 ${eng.rateLimits.primary.usedPercent}%`);
    }
    accRow.classList.toggle('hidden', accParts.length === 0);
    if (accParts.length > 0) accEl.textContent = accParts.join(' · ');
  }
  if (fbRow && fbReason) {
    fbRow.classList.toggle('hidden', !eng.fallbackReason);
    if (eng.fallbackReason) fbReason.textContent = eng.fallbackReason;
  }
  const plugins = Array.isArray(eco.plugins) ? eco.plugins : [];
  const mcps = Array.isArray(eco.mcp_servers) ? eco.mcp_servers : [];
  if (pCount) pCount.textContent = String(plugins.length);
  if (pList) {
    pList.innerHTML = plugins.length
      ? plugins.map((p) => `<span class="diag-chip">${escapeHtml(p.split('@')[0])}</span>`).join('')
      : '<span style="font-size:11px;color:var(--ink-muted);">未检测到启用插件</span>';
  }
  if (mCount) mCount.textContent = String(mcps.length);
  if (mList) {
    mList.innerHTML = mcps.length
      ? mcps.map((m) => `<span class="diag-chip">${escapeHtml(m)}</span>`).join('')
      : '<span style="font-size:11px;color:var(--ink-muted);">无外部 MCP</span>';
  }
  if (docOut) {
    if (state.doctorLoading) {
      docOut.textContent = '正在运行 codex doctor...';
      docOut.classList.remove('hidden');
    } else if (state.doctorOutput) {
      docOut.textContent = state.doctorOutput;
      docOut.classList.remove('hidden');
    } else {
      docOut.classList.add('hidden');
    }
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

function renderCliItem(item, jobId, idx, baseCwd = '') {
  if (item.kind === 'command') {
    const isRunning = item.status === 'running';
    const ok = item.exit_code === 0 || item.exit_code === null;
    const bulletCls = isRunning ? '' : ok ? 'ok' : 'err';
    const stateCls = isRunning ? 'run' : ok ? 'ok' : 'err';
    const stateText = isRunning ? '⋯' : ok ? '✓' : `✗ ${item.exit_code}`;
    const cmdText = cleanCommandDisplay(item.command || '');

    let outHtml = '';
    const rawOut = String(item.output || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    const key = `${jobId}:${idx}`;
    const isExpanded = state.expandedOutputs.has(key);
    if (rawOut.trim() && (!state.compactMode || !ok || isExpanded)) {
      const lines = rawOut.split('\n');
      const needsClamp = lines.length > 10;
      const shownText = needsClamp && !isExpanded ? lines.slice(0, 8).join('\n') : rawOut;
      const toggleBtn = needsClamp
        ? `<button type="button" class="inline-link-btn" data-expand-out="${escapeHtml(key)}">${isExpanded ? '收起输出' : `… 展开其余 ${lines.length - 8} 行`}</button>`
        : '';
      outHtml = `<div class="cli-step-out-wrap"><pre class="cli-step-out">${escapeHtml(shownText)}</pre>${toggleBtn}</div>`;
    } else if (rawOut.trim() && state.compactMode && ok) {
      outHtml = `<div class="cli-step-out-wrap"><button type="button" class="inline-link-btn" data-expand-out="${escapeHtml(key)}">展开命令输出</button></div>`;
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
    let headHtml;
    if (changes.length === 0) {
      headHtml = `<div class="cli-file"><span class="cli-bullet ok">•</span><span class="cli-verb">Edited</span><span>${escapeHtml(item.summary || 'workspace files')}</span></div>`;
    } else {
      const links = changes
        .map((ch) => {
          const p = ch?.path || ch?.file || '';
          const prefix = ch?.kind ? `${ch.kind} ` : '';
          const uri = toFileUri(p, baseCwd);
          return uri
            ? `<button type="button" class="file-link" data-file-uri="${escapeHtml(uri)}">${escapeHtml(prefix + p)}</button>`
            : `<span>${escapeHtml(prefix + p)}</span>`;
        })
        .join(' ');
      headHtml = `<div class="cli-file"><span class="cli-bullet ok">•</span><span class="cli-verb">Edited</span>${links}</div>`;
    }
    if (item.diff && item.diff.trim() && !state.compactMode) {
      return `${headHtml}<details class="sc-raw" style="margin:2px 0 4px 13px;"><summary>查看本次补丁 Diff</summary>${renderDiffHtml(item.diff, { baseCwd })}</details>`;
    }
    return headHtml;
  }

  if (item.kind === 'reasoning') {
    const key = `${jobId}:${idx}`;
    const isExpanded = state.expandedThinks.has(key);
    const txt = String(item.text || '').trim();
    if (!txt) return '';
    return `
      <div class="cli-think" data-expand-think="${escapeHtml(key)}" title="点击切换完整思考摘要">
        <span class="cli-bullet">◦</span>
        <div class="cli-think-text md-prose ${isExpanded ? '' : 'clamped'}">${renderMarkdown(txt, { baseCwd })}</div>
      </div>`;
  }

  if (item.kind === 'agent_message') {
    return `
      <div class="cli-msg">
        <span class="cli-bullet">•</span>
        <div class="cli-msg-body md-prose">${renderMarkdown(item.text || '', { baseCwd })}</div>
      </div>`;
  }

  if (item.kind === 'mcp_tool_call') {
    const isRun = item.status === 'running';
    const isFail = item.status === 'failed' || Boolean(item.error);
    const meta = [
      isRun ? 'running⋯' : isFail ? 'failed' : 'ok',
      item.elapsed_ms ? `${(item.elapsed_ms / 1000).toFixed(1)}s` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const detailsParts = [];
    if (item.arguments_preview) {
      detailsParts.push(`<div style="color:var(--ink-muted);font-size:11px;">入参：</div><pre class="cli-step-out">${escapeHtml(item.arguments_preview)}</pre>`);
    }
    if (item.error) {
      detailsParts.push(`<div class="cli-err" style="margin:4px 0 0;">${escapeHtml(item.error)}</div>`);
    } else if (item.result_preview) {
      detailsParts.push(`<div style="color:var(--ink-muted);font-size:11px;margin-top:4px;">返回：</div><pre class="cli-step-out">${escapeHtml(item.result_preview)}</pre>`);
    }
    const body = detailsParts.length
      ? `<details class="sc-raw"><summary>展开 MCP 调用详情</summary><div style="margin-top:4px;">${detailsParts.join('')}</div></details>`
      : '';
    return `
      <div class="cli-rich-card kind-mcp ${isFail ? 'failed' : ''}">
        <div class="cli-rich-head">
          <span class="cli-rich-title">⚙ MCP · ${escapeHtml(item.server || 'mcp')}.${escapeHtml(item.tool || 'tool')}</span>
          <span class="cli-rich-meta">${escapeHtml(meta)}</span>
        </div>
        ${body}
      </div>`;
  }

  if (item.kind === 'web_search') {
    const sources = Array.isArray(item.sources) ? item.sources : [];
    const srcHtml =
      sources.length > 0
        ? `<div class="cli-search-sources">${sources
            .map((s) =>
              s.url && /^https?:\/\//i.test(s.url)
                ? `<a href="#" class="cli-search-chip ext-link" data-ext-url="${escapeHtml(s.url)}" title="${escapeHtml(s.url)}">${escapeHtml(s.title || s.url)}</a>`
                : `<span class="cli-search-chip">${escapeHtml(s.title || s.url)}</span>`
            )
            .join('')}</div>`
        : '';
    return `
      <div class="cli-rich-card kind-search">
        <div class="cli-rich-head">
          <span class="cli-rich-title">🔍 Web Search · ${escapeHtml(item.query || '检索中...')}</span>
          <span class="cli-rich-meta">${item.status === 'running' ? '检索中⋯' : `${sources.length} 来源`}</span>
        </div>
        ${srcHtml}
      </div>`;
  }

  if (item.kind === 'plan') {
    const steps = Array.isArray(item.steps) ? item.steps : [];
    const doneCnt = steps.filter((s) => s.status === 'completed').length;
    const listHtml =
      steps.length > 0
        ? `<ul class="cli-plan-list">${steps
            .map((s) => {
              const glyph = s.status === 'completed' ? '✓' : s.status === 'in_progress' ? '●' : '○';
              const cls = s.status === 'completed' ? 'done' : s.status === 'in_progress' ? 'active' : '';
              return `<li class="${cls}"><span class="mono">${glyph}</span><span>${escapeHtml(s.step)}</span></li>`;
            })
            .join('')}</ul>`
        : item.text
          ? `<div class="md-prose" style="font-size:12.5px;">${renderMarkdown(item.text, { baseCwd })}</div>`
          : '';
    return `
      <div class="cli-rich-card kind-plan">
        <div class="cli-rich-head">
          <span class="cli-rich-title">📋 执行计划${item.explanation ? ` · ${escapeHtml(item.explanation)}` : ''}</span>
          <span class="cli-rich-meta">${steps.length > 0 ? `${doneCnt}/${steps.length}` : ''}</span>
        </div>
        ${listHtml}
      </div>`;
  }

  if (item.kind === 'subagent') {
    return `
      <div class="cli-rich-card kind-subagent">
        <div class="cli-rich-head">
          <span class="cli-rich-title">🧩 Sub-Agent · ${escapeHtml(item.label || 'worker')} (${escapeHtml(item.action || 'run')})</span>
          <span class="cli-rich-meta">${item.status === 'running' ? '运行中⋯' : '完成'}</span>
        </div>
        ${item.summary ? `<div style="color:var(--ink-2);font-size:12px;">${escapeHtml(item.summary)}</div>` : ''}
      </div>`;
  }

  if (item.kind === 'image') {
    const label = item.mode === 'generate' ? '生成图片' : '查看图片';
    const caption = item.prompt || item.path || label;
    if (item.data_uri) {
      return `<figure class="md-img-wrap"><img class="md-img" src="${escapeHtml(item.data_uri)}" alt="${escapeHtml(caption)}" /><figcaption>🖼 ${escapeHtml(label)}：${escapeHtml(caption)}</figcaption></figure>`;
    }
    if (item.path) {
      return `<figure class="md-img-wrap md-img-pending" data-local-img="${escapeHtml(item.path)}" data-img-alt="${escapeHtml(caption)}" data-img-job="${escapeHtml(jobId || '')}"><div class="md-img-placeholder">🖼 ${escapeHtml(label)}：正在加载 ${escapeHtml(item.path)}</div><figcaption>${escapeHtml(caption)}</figcaption></figure>`;
    }
    return `<div class="cli-rich-card"><div class="cli-rich-head"><span class="cli-rich-title">🖼 ${escapeHtml(label)}</span></div>${item.prompt ? `<div>${escapeHtml(item.prompt)}</div>` : ''}</div>`;
  }

  if (item.kind === 'compaction') {
    return `<div class="cli-compaction">${escapeHtml(item.text || '上下文已自动压缩')}</div>`;
  }

  if (item.kind === 'review_mode') {
    return `<div class="cli-compaction">${escapeHtml(item.text || (item.entered ? '进入代码审查模式' : '退出代码审查模式'))}</div>`;
  }

  if (item.kind === 'error') {
    return `<div class="cli-err">${escapeHtml(item.text || '')}</div>`;
  }

  if (item.kind === 'steer') {
    return `<div class="cli-steer"><strong>[STEER]</strong> ${escapeHtml(item.text || '')}</div>`;
  }

  if (item.kind === 'verify') {
    const passed = Boolean(item.passed);
    const out = String(item.output || '').trim();
    const outBlock = out ? `<pre class="cli-step-out" style="margin-top:4px;">${escapeHtml(out.slice(0, 1200))}</pre>` : '';
    return `<div class="cli-verify-card ${passed ? '' : 'fail'}"><div><strong>${passed ? '✓ VERIFY PASS' : '✗ VERIFY FAIL'}</strong> · ${escapeHtml(item.command || '')} (${escapeHtml(item.elapsed_sec ?? 0)}s)</div>${outBlock}</div>`;
  }

  return '';
}

function renderPendingApprovalBanner(detail) {
  const ap = detail?.pending_approval;
  if (!ap) return '';
  if (ap.kind === 'user_input' && Array.isArray(ap.questions) && ap.questions.length > 0) {
    const qHtml = ap.questions
      .map(
        (q, i) => `
          <div style="display:flex;flex-direction:column;gap:4px;">
            <div style="font-size:12px;color:var(--ink);">${escapeHtml(q.header ? `[${q.header}] ` : '')}${escapeHtml(q.question || q.prompt || '')}</div>
            <input type="text" class="approval-note-input" data-ap-answer-id="${escapeHtml(q.id || String(i))}" placeholder="输入回答..." />
          </div>`
      )
      .join('');
    return `
      <div class="approval-banner" data-approval-req="${escapeHtml(ap.request_id)}">
        <div class="approval-banner-head"><span>❓ Codex 等待你的输入</span></div>
        ${qHtml}
        <div class="approval-banner-row">
          <button type="button" class="approval-btn primary" data-live-approval="answer" data-approval-job="${escapeHtml(detail.job_id)}" data-approval-id="${escapeHtml(ap.request_id)}">提交回答</button>
          <button type="button" class="approval-btn danger" data-live-approval="decline" data-approval-job="${escapeHtml(detail.job_id)}" data-approval-id="${escapeHtml(ap.request_id)}">取消</button>
        </div>
      </div>`;
  }

  const label = ap.kind === 'file_change' ? '文件修改审批' : '命令执行审批';
  const detailLine = ap.command || ap.reason || ap.summary || '';
  return `
    <div class="approval-banner" data-approval-req="${escapeHtml(ap.request_id)}">
      <div class="approval-banner-head"><span>⏸ Codex 请求${label}</span></div>
      ${detailLine ? `<pre class="cli-step-out">${escapeHtml(detailLine)}</pre>` : ''}
      <div class="approval-banner-row">
        <button type="button" class="approval-btn primary" data-live-approval="accept" data-approval-job="${escapeHtml(detail.job_id)}" data-approval-id="${escapeHtml(ap.request_id)}">允许本次</button>
        <button type="button" class="approval-btn" data-live-approval="acceptForSession" data-approval-job="${escapeHtml(detail.job_id)}" data-approval-id="${escapeHtml(ap.request_id)}">本会话允许</button>
        <button type="button" class="approval-btn danger" data-live-approval="decline" data-approval-job="${escapeHtml(detail.job_id)}" data-approval-id="${escapeHtml(ap.request_id)}">拒绝</button>
      </div>
    </div>`;
}

function renderFilesDiffBar(detail) {
  if (!detail) return '';
  const files = Array.isArray(detail.changed_files) ? detail.changed_files : [];
  const hasDiff = files.length > 0 || Boolean(detail.git_diff_stat) || Boolean(detail.has_live_diff);
  if (!hasDiff) return '';

  const baseCwd = detail.target_cwd || detail.cwd || '';
  const isOpen = state.expandedDiffs.has(detail.job_id);
  const cached = state.jobDiffCache.get(detail.job_id);

  const chips = files
    .slice(0, 12)
    .map((f) => {
      const uri = toFileUri(f, baseCwd);
      return uri
        ? `<button type="button" class="file-chip" data-file-uri="${escapeHtml(uri)}" title="在 Antigravity 中打开 ${escapeHtml(f)}">${escapeHtml(f)}</button>`
        : `<span class="file-chip">${escapeHtml(f)}</span>`;
    })
    .join('');
  const moreTag = files.length > 12 ? `<span class="cli-rich-meta">+${files.length - 12}</span>` : '';

  let bodyHtml = '';
  if (isOpen) {
    if (cached?.loading) {
      bodyHtml = '<div style="font-size:12px;color:var(--ink-muted);">正在加载彩色 Diff...</div>';
    } else if (cached?.error) {
      bodyHtml = `<div class="cli-err">${escapeHtml(cached.error)}</div>`;
    } else if (cached?.diff) {
      bodyHtml = renderDiffHtml(cached.diff, { baseCwd, showCopy: true });
    } else if (detail.git_diff_stat) {
      bodyHtml = `<pre class="cli-step-out">${escapeHtml(detail.git_diff_stat)}</pre>`;
    } else {
      bodyHtml = '<div style="font-size:12px;color:var(--ink-muted);">当前工作区暂无可展示的 Git Diff 片段</div>';
    }
  }

  return `
    <div class="files-diff-bar">
      <div class="files-diff-head">
        <div class="files-chip-list">
          <span class="files-diff-label">变更文件 (${files.length})</span>
          ${chips}${moreTag}
        </div>
        <button type="button" class="inline-link-btn" style="margin-top:0;" data-toggle-diff="${escapeHtml(detail.job_id)}">${isOpen ? '收起 Diff ▴' : '查看彩色 Diff ▾'}</button>
      </div>
      ${bodyHtml}
    </div>`;
}

function buildRawText(d) {
  if (!d) return '';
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

function renderJobStreamBody(detail, { includePrompt = false } = {}) {
  if (!detail) {
    return '<div style="color:var(--ink-muted);font-size:12.5px;">正在加载输出流...</div>';
  }

  const baseCwd = detail.target_cwd || detail.cwd || '';
  let promptHtml = '';
  if (includePrompt && detail.prompt) {
    const longPrompt = detail.prompt.length > 260 || detail.prompt.split('\n').length > 4;
    promptHtml = `
      <div class="cli-prompt">
        <div class="cli-prompt-text ${longPrompt && !state.promptExpanded ? 'clamped' : ''}"><span class="cli-prompt-prefix">&gt;</span>${escapeHtml(detail.prompt)}</div>
        ${longPrompt ? `<button type="button" class="inline-link-btn" id="toggle-prompt-btn">${state.promptExpanded ? '收起指令' : '展开全部指令'}</button>` : ''}
      </div>`;
  }

  const approvalHtml = renderPendingApprovalBanner(detail);
  const items = getTranscriptItems(detail);
  const blocks = items.map((it, idx) => renderCliItem(it, detail.job_id, idx, baseCwd)).filter(Boolean).join('');
  const workingLine =
    detail.status === 'running'
      ? `<div class="cli-working-line"><span class="dot running"></span><span>Working (${escapeHtml(detail.elapsed_sec ?? 0)}s)...</span></div>`
      : '';
  const filesDiffHtml = renderFilesDiffBar(detail);

  return `
    ${promptHtml}
    ${approvalHtml}
    <div class="cli-stream">
      ${blocks || (detail.status !== 'running' ? '<div style="color:var(--ink-muted);font-size:12.5px;">（无输出内容）</div>' : '')}
      ${workingLine}
    </div>
    ${filesDiffHtml}`;
}

function hydrateLocalImages() {
  const placeholders = document.querySelectorAll('.md-img-pending[data-local-img]');
  const activeCtx = resolveActiveJobContext();
  for (const fig of placeholders) {
    const imgPath = fig.getAttribute('data-local-img');
    const alt = fig.getAttribute('data-img-alt') || '';
    const jobId = fig.getAttribute('data-img-job') || activeCtx?.jobId || null;
    if (!imgPath) continue;

    const cached = state.imageCache.get(imgPath);
    if (cached) {
      fig.classList.remove('md-img-pending');
      if (cached.data_uri) {
        fig.innerHTML = `<img class="md-img" src="${escapeHtml(cached.data_uri)}" alt="${escapeHtml(alt)}" />${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}`;
      } else {
        fig.innerHTML = `<div class="md-img-placeholder">🖼 图片不可预览 (${escapeHtml(cached.error || '无法读取')})</div>`;
      }
      continue;
    }

    if (state.imageInFlight.has(imgPath)) continue;
    state.imageInFlight.add(imgPath);
    callAppTool('codex_app_read_image', { path: imgPath, ...(jobId ? { job_id: jobId } : {}) })
      .then((res) => {
        state.imageCache.set(imgPath, { data_uri: res?.data_uri || '' });
      })
      .catch((err) => {
        state.imageCache.set(imgPath, { error: err?.message || 'read failed' });
      })
      .finally(() => {
        state.imageInFlight.delete(imgPath);
        hydrateLocalImages();
      });
  }
}

function computeDefaultExpandedSet(cells) {
  const activeIds = cells
    .filter((c) => c.status === 'running' || c.status === 'waiting_approval')
    .map((c) => c.id);
  if (activeIds.length > 0) {
    return new Set(activeIds);
  }
  const latestActive = [...cells]
    .reverse()
    .find((c) => c.status === 'completed' || c.status === 'failed');
  return new Set(latestActive ? [latestActive.id] : []);
}

function renderWorkbookTimeline(wbView) {
  const entryKey = getEntryKey();
  const cells = wbView.cells || [];
  const defaultExpanded = computeDefaultExpandedSet(cells);

  const total = cells.length || 1;
  const finished = cells.filter((c) =>
    c.status === 'completed' || c.status === 'skipped' || c.status === 'failed' || c.status === 'cancelled'
  ).length;
  const pct = Math.min(100, Math.round((finished / total) * 100));

  const longGoal = wbView.goal && (wbView.goal.length > 180 || wbView.goal.split('\n').length > 2);
  const metaParts = [
    wbView.modeLabel,
    `${finished}/${total} 步`,
    wbView.status === 'running' ? `${wbView.elapsed_sec ?? 0}s` : `共 ${wbView.elapsed_sec ?? 0}s`,
    wbView.summary || '',
  ].filter(Boolean);

  const waitingCell = cells.find((c) => c.status === 'waiting_approval');
  const approvalBannerHtml =
    wbView.kind === 'workbook' && wbView.status === 'waiting_approval' && waitingCell
      ? `
        <div class="approval-banner">
          <div class="approval-banner-head">
            <span>⏸ 审批闸门已暂停：等待放行「${escapeHtml(waitingCell.title)}」</span>
          </div>
          <div class="approval-banner-row">
            <input type="text" class="approval-note-input" id="wb-approval-note" placeholder="可选：补充给下一步 Codex 的纠偏指示..." />
            <button type="button" class="approval-btn primary" data-wb-decision="continue">批准继续</button>
            <button type="button" class="approval-btn danger" data-wb-decision="abort">中止</button>
          </div>
        </div>`
      : '';

  const needsAttnBannerHtml =
    wbView.status === 'needs_attention'
      ? `
        <div class="approval-banner">
          <div class="approval-banner-head">
            <span>⚠ 返工轮次已达上限，最终审查仍为 REWORK（需大脑或人工介入）</span>
          </div>
        </div>`
      : '';

  const headerHtml = `
    <div class="wb-header">
      <div class="wb-title-row">
        <h1 class="wb-title">${escapeHtml(wbView.title)}</h1>
        <span class="wb-meta">${escapeHtml(metaParts.join(' · '))}</span>
      </div>
      ${
        wbView.goal
          ? `<div class="wb-goal ${longGoal && !state.goalExpanded ? 'clamped' : ''}">${escapeHtml(wbView.goal)}</div>`
          : ''
      }
      ${
        longGoal
          ? `<button type="button" class="inline-link-btn" id="toggle-goal-btn">${state.goalExpanded ? '收起目标' : '展开完整目标'}</button>`
          : ''
      }
      ${
        wbView.status === 'running'
          ? `<div class="wb-progress-track"><div class="wb-progress-bar" style="width:${Math.max(8, pct)}%"></div></div>`
          : ''
      }
      ${approvalBannerHtml}
      ${needsAttnBannerHtml}
    </div>`;

  const cellsHtml = cells
    .map((cell) => {
      const canExpand = Boolean(
        cell.job_detail ||
          cell.verify_result ||
          cell.status === 'running' ||
          cell.status === 'completed' ||
          cell.status === 'failed'
      );
      const overrideKey = `${entryKey}:${cell.id}`;
      const isExpanded = canExpand
        ? state.cellOverrides.has(overrideKey)
          ? state.cellOverrides.get(overrideKey)
          : defaultExpanded.has(cell.id)
        : false;

      const roleCls = `role-${escapeHtml(cell.role || 'implement')}`;
      const statusCls = `status-${escapeHtml(cell.status || 'pending')}`;

      const statusGlyph =
        cell.status === 'completed'
          ? '✓'
          : cell.status === 'running'
            ? '●'
            : cell.status === 'waiting_approval'
              ? '⏸'
              : cell.status === 'failed'
                ? '✗'
                : cell.status === 'skipped'
                  ? '—'
                  : '○';

      const issueCount = Array.isArray(cell.structured_output?.blocking_issues)
        ? cell.structured_output.blocking_issues.length
        : Array.isArray(cell.structured_output?.findings)
          ? cell.structured_output.findings.length
          : 0;
      const verdictHtml = cell.verdict
        ? `<span class="verdict-pill ${cell.verdict === 'PASS' ? 'pass' : 'rework'}">${escapeHtml(cell.verdict)}${issueCount > 0 ? ` · ${issueCount}` : ''}</span>`
        : cell.status === 'waiting_approval'
          ? '<span class="verdict-pill warn">等待审批</span>'
          : '';

      const metaRight = [
        cell.role === 'gate' ? '0-token gate' : cell.model || '',
        cell.status === 'completed' || cell.status === 'failed' ? `${cell.elapsed_sec ?? 0}s` : '',
      ]
        .filter(Boolean)
        .join(' · ');

      const headBtn = `
        <button type="button" class="wb-cell-head ${canExpand ? '' : 'static'}" ${canExpand ? `data-toggle-cell="${escapeHtml(cell.id)}"` : ''}>
          <span class="wb-cell-head-left">
            <span class="mono" style="color:var(--ink-muted);font-size:11.5px;">${statusGlyph}</span>
            <span class="wb-cell-title">${escapeHtml(cell.title)}</span>
            ${verdictHtml}
          </span>
          <span class="wb-cell-head-right">
            <span>${escapeHtml(metaRight)}</span>
            ${canExpand ? `<span>${isExpanded ? '▾' : '▸'}</span>` : ''}
          </span>
        </button>`;

      let contentHtml = '';
      if (cell.status === 'pending' || cell.status === 'skipped' || cell.status === 'waiting_approval') {
        const note =
          cell.status === 'waiting_approval'
            ? '已命中审批闸门，请在上方面板或向 Gemini 确认放行或中止'
            : cell.skip_reason || (cell.status === 'pending' ? '等待前置步骤完成后自动接力' : '已跳过');
        contentHtml = `<div class="wb-cell-preview" style="cursor:default;">${escapeHtml(note)}</div>`;
      } else if (!isExpanded) {
        const snippet = cell.preview || (cell.error ? `Error: ${cell.error}` : '点击展开查看执行细节');
        contentHtml = `<div class="wb-cell-preview" data-toggle-cell="${escapeHtml(cell.id)}">${escapeHtml(snippet)}</div>`;
      } else if (cell.role === 'gate' && cell.verify_result) {
        const vr = cell.verify_result;
        const outText = [vr.stdout_tail, vr.stderr_tail].filter(Boolean).join('\n');
        contentHtml = `<div class="wb-cell-body"><div class="cli-verify-card ${vr.passed ? '' : 'fail'}"><div><strong>${vr.passed ? '✓ GATE PASS' : '✗ GATE FAIL'}</strong> · ${escapeHtml(vr.command)} (exit=${escapeHtml(vr.exit_code ?? (vr.timed_out ? 'TIMEOUT' : 'null'))}, ${escapeHtml(vr.elapsed_sec ?? 0)}s)</div>${outText ? `<pre class="cli-step-out" style="margin-top:6px;">${escapeHtml(outText)}</pre>` : ''}</div></div>`;
      } else {
        const jobDetail = cell.job_detail;
        contentHtml = `<div class="wb-cell-body">${renderJobStreamBody(jobDetail, { includePrompt: false })}</div>`;
      }

      return `
        <section class="wb-cell ${roleCls} ${statusCls}">
          <span class="wb-cell-dot"></span>
          ${headBtn}
          ${contentHtml}
        </section>`;
    })
    .join('');

  return `${headerHtml}<div class="wb-timeline">${cellsHtml}</div>`;
}

function buildActiveWorkbookView() {
  const sel = state.selectedEntry;
  const ov = state.overview;
  if (!sel || !ov) return null;

  if (sel.kind === 'workbook') {
    const wb = state.selectedWorkbookDetail;
    if (!wb || wb.workbook_id !== sel.id) return null;
    const modeLabel =
      wb.mode === 'implement_review_loop'
        ? '实现→对抗审查→返工闭环'
        : wb.mode === 'dual_audit'
          ? '双线并发审计→汇总'
          : '自定义协作流';
    return {
      kind: 'workbook',
      title: wb.title,
      goal: wb.goal,
      status: wb.status,
      elapsed_sec: wb.elapsed_sec,
      summary: wb.summary,
      modeLabel,
      cells: wb.steps || [],
    };
  }

  if (sel.kind === 'group') {
    const grp = (ov.groups || []).find((g) => g.group === sel.id);
    if (!grp) return null;
    const jobsAsc = [...(grp.jobs || [])].sort((a, b) => (a.started_at_ms ?? 0) - (b.started_at_ms ?? 0));
    const c = grp.counts || {};
    const status = c.running > 0 ? 'running' : c.failed > 0 ? 'failed' : 'completed';
    const cells = jobsAsc.map((j) => {
      const detail = state.groupJobDetails.get(j.job_id) || null;
      return {
        id: j.job_id,
        title: j.task_name || j.job_id,
        role: inferRoleFromName(j.task_name),
        status: j.status,
        model: j.model,
        elapsed_sec: j.elapsed_sec,
        verdict: null,
        preview: j.last_message_preview || j.latest_event || '',
        error: j.error,
        job_detail: detail,
      };
    });
    const totalElapsed = Number(
      jobsAsc.reduce((acc, x) => Math.max(acc, Number(x.elapsed_sec || 0)), 0).toFixed(1)
    );
    return {
      kind: 'group',
      title: grp.group,
      goal: `${jobsAsc.length} 个并发 / 接力子任务`,
      status,
      elapsed_sec: totalElapsed,
      summary: null,
      modeLabel: '任务组时间线',
      cells,
    };
  }

  return null;
}

function resolveActiveJobContext() {
  const sel = state.selectedEntry;
  if (!sel) return null;
  if (sel.kind === 'job' && state.selectedJobDetail) {
    const d = state.selectedJobDetail;
    return {
      jobId: d.job_id,
      sessionId: d.session_id || null,
      status: d.status,
      cwd: d.target_cwd || d.cwd || '',
      group: d.group || '默认任务组',
      taskName: d.task_name || d.job_id,
    };
  }
  if (sel.kind === 'native_thread' && state.selectedNativeThread) {
    const th = state.selectedNativeThread;
    return {
      jobId: null,
      sessionId: th.thread_id || sel.id,
      status: 'completed',
      cwd: th.cwd || '',
      group: '本机 Codex 接管',
      taskName: th.title || sel.id,
    };
  }
  const wbView = buildActiveWorkbookView();
  if (wbView?.cells?.length) {
    const runningCell = wbView.cells.find((c) => c.status === 'running' && c.job_detail);
    const target =
      runningCell ||
      [...wbView.cells].reverse().find((c) => c.job_detail?.session_id) ||
      [...wbView.cells].reverse().find((c) => c.job_detail);
    if (target?.job_detail) {
      const d = target.job_detail;
      return {
        jobId: d.job_id,
        sessionId: d.session_id || null,
        status: d.status,
        cwd: d.target_cwd || d.cwd || '',
        group: d.group || wbView.title || '默认任务组',
        taskName: d.task_name || target.title,
      };
    }
  }
  return null;
}

function renderComposerBar() {
  const bar = document.getElementById('composer-bar');
  const tag = document.getElementById('composer-mode-tag');
  const input = document.getElementById('composer-input');
  const sendBtn = document.getElementById('composer-send-btn');
  const forkBtn = document.getElementById('composer-fork-btn');
  const reviewBtn = document.getElementById('composer-review-btn');
  if (!bar || !tag || !input || !sendBtn) return;

  const ctx = resolveActiveJobContext();
  if (!ctx || (!ctx.sessionId && ctx.status !== 'running' && !ctx.cwd)) {
    bar.classList.add('hidden');
    return;
  }

  bar.classList.remove('hidden');
  const isRunning = ctx.status === 'running';
  const canSteer = isRunning && Boolean(ctx.jobId || ctx.sessionId);
  const canResume = !isRunning && Boolean(ctx.sessionId);

  if (canSteer) {
    tag.textContent = 'Steer';
    tag.className = 'composer-mode-tag steer';
    input.placeholder = '输入中途纠偏指示，回车即时发给运行中的 Codex...';
    input.disabled = state.composerBusy;
    sendBtn.textContent = state.composerBusy ? '...' : '纠偏';
    sendBtn.disabled = state.composerBusy;
  } else if (canResume) {
    tag.textContent = '追问';
    tag.className = 'composer-mode-tag';
    input.placeholder = '输入追问指令（回车沿当前会话 Resume 继续执行）...';
    input.disabled = state.composerBusy;
    sendBtn.textContent = state.composerBusy ? '...' : '发送';
    sendBtn.disabled = state.composerBusy;
  } else {
    tag.textContent = '只读';
    tag.className = 'composer-mode-tag';
    input.placeholder = '当前任务尚无 session_id，等待就绪后可追问或纠偏...';
    input.disabled = true;
    sendBtn.textContent = '发送';
    sendBtn.disabled = true;
  }

  if (forkBtn) {
    forkBtn.classList.toggle('hidden', !canResume);
    forkBtn.disabled = state.composerBusy;
  }
  if (reviewBtn) {
    reviewBtn.classList.toggle('hidden', !ctx.cwd);
    reviewBtn.disabled = state.composerBusy;
  }
}

function formatFooterTokensHtml(u, ctxUsage) {
  if (!u && !ctxUsage) return '';
  const parts = [];
  if (u) {
    const inp = Number(u.input_tokens || 0);
    const cached = Number(u.cached_input_tokens || 0);
    const out = Number(u.output_tokens || 0);
    const reasoning = Number(u.reasoning_output_tokens || 0);
    const cachePct = inp > 0 ? Math.round((cached / inp) * 100) : 0;
    const reasStr = reasoning > 0 ? ` (${formatTok(reasoning)}t)` : '';
    parts.push(`${formatTok(inp)}/${cachePct}% · ${formatTok(out)} out${reasStr}`);
  }
  let meterHtml = '';
  if (ctxUsage && Number(ctxUsage.percent) >= 0) {
    const pct = Math.min(100, Math.max(0, Math.round(Number(ctxUsage.percent))));
    const cls = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : '';
    meterHtml = `<span class="ctx-meter" title="上下文窗口已用 ${pct}%"><span class="ctx-meter-bar"><span class="ctx-meter-fill ${cls}" style="width:${pct}%"></span></span><span>${pct}%</span></span>`;
  }
  return `${parts.length ? ` · ${escapeHtml(parts.join(' · '))}` : ''}${meterHtml}`;
}

function renderViewport() {
  const vp = document.getElementById('viewport');
  const emptyEl = document.getElementById('viewport-empty');
  const innerEl = document.getElementById('viewport-inner');
  const footerStatusEl = document.getElementById('footer-status');
  const copySessionBtn = document.getElementById('copy-session-btn');
  const copyOutputBtn = document.getElementById('copy-output-btn');
  const sendGeminiBtn = document.getElementById('send-gemini-btn');
  const attachCtxBtn = document.getElementById('attach-ctx-btn');
  const emptyVerEl = document.getElementById('empty-ver');

  if (emptyVerEl && state.overview?.codex?.version) {
    emptyVerEl.textContent = state.overview.codex.version;
  }

  const sel = state.selectedEntry;
  if (!sel) {
    emptyEl?.classList.remove('hidden');
    innerEl?.classList.add('hidden');
    if (footerStatusEl) footerStatusEl.textContent = state.overview?.codex?.version || '就绪';
    copySessionBtn?.classList.add('hidden');
    copyOutputBtn?.classList.add('hidden');
    sendGeminiBtn?.classList.add('hidden');
    attachCtxBtn?.classList.add('hidden');
    renderComposerBar();
    return;
  }

  const wasNearBottom = vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight < 90 : false;
  emptyEl?.classList.add('hidden');
  innerEl?.classList.remove('hidden');

  let activeStatus = 'completed';
  let activeSessionId = null;
  let activeOutputText = '';
  let footerHtml = '';

  if (sel.kind === 'native_thread') {
    const th = state.selectedNativeThread;
    if (!th || th.thread_id !== sel.id) {
      innerEl.innerHTML = '<div style="color:var(--ink-muted);padding:20px 0;">正在读取本机 Codex 会话历史...</div>';
      renderComposerBar();
      return;
    }
    activeStatus = 'completed';
    activeSessionId = th.thread_id;
    const baseCwd = th.cwd || '';
    const hdr = `
      <div class="cli-header-box">
        <div class="cli-header-line1"><span>&gt;_ 本机 Codex 会话</span><span>${escapeHtml(th.model || 'Codex CLI')}</span></div>
        <div class="cli-header-line2">${escapeHtml([th.thread_id, baseCwd].filter(Boolean).join(' · '))}</div>
      </div>`;
    const items = Array.isArray(th.transcript_items) ? th.transcript_items : [];
    const blocks = items.map((it, idx) => renderCliItem(it, th.thread_id, idx, baseCwd)).filter(Boolean).join('');
    innerEl.innerHTML = `${hdr}<div class="cli-stream">${blocks || '<div style="color:var(--ink-muted);font-size:12.5px;">（该会话暂无可展示内容）</div>'}</div>`;
    const lastAgent = [...items].reverse().find((it) => it.kind === 'agent_message');
    activeOutputText = lastAgent?.text || '';
    footerHtml = escapeHtml(`本机会话 · ${items.length} 条记录（可在下方输入框直接 Resume 接管或 Fork）`);
  } else if (sel.kind === 'workbook' || sel.kind === 'group') {
    const wbView = buildActiveWorkbookView();
    if (!wbView) {
      innerEl.innerHTML = '<div style="color:var(--ink-muted);padding:20px 0;">正在加载协作 Workbook...</div>';
      renderComposerBar();
      return;
    }

    activeStatus = wbView.status;
    const cellsWithJob = wbView.cells.filter((c) => c.job_detail);

    if (state.viewMode === 'raw') {
      const targetCell =
        cellsWithJob.find((c) => c.id === state.rawStepId) ||
        cellsWithJob.find((c) => c.status === 'running') ||
        cellsWithJob[cellsWithJob.length - 1] ||
        null;
      state.rawStepId = targetCell?.id || null;
      const rawPills =
        cellsWithJob.length > 1
          ? `<div class="raw-step-bar">${cellsWithJob
              .map(
                (c) =>
                  `<button type="button" class="raw-step-pill ${c.id === state.rawStepId ? 'active' : ''}" data-raw-step="${escapeHtml(c.id)}">${escapeHtml(c.title)}</button>`
              )
              .join('')}</div>`
          : '';
      const rawText = buildRawText(targetCell?.job_detail) || '暂无原始 CLI 日志...';
      activeOutputText = rawText;
      activeSessionId = targetCell?.job_detail?.session_id || null;
      innerEl.innerHTML = `${rawPills}<pre class="raw-pre">${escapeHtml(rawText)}</pre>`;
    } else {
      innerEl.innerHTML = renderWorkbookTimeline(wbView);
      const lastDone = [...wbView.cells].reverse().find((c) => c.job_detail?.last_message);
      activeOutputText = lastDone?.job_detail?.last_message || '';
      activeSessionId = lastDone?.job_detail?.session_id || null;
    }

    let inTok = 0;
    let cachedTok = 0;
    let outTok = 0;
    let reasTok = 0;
    for (const c of wbView.cells) {
      const u = c.usage || c.job_detail?.usage;
      if (u) {
        inTok += Number(u.input_tokens || 0);
        cachedTok += Number(u.cached_input_tokens || 0);
        outTok += Number(u.output_tokens || 0);
        reasTok += Number(u.reasoning_output_tokens || 0);
      }
    }
    const aggUsage = inTok > 0 ? { input_tokens: inTok, cached_input_tokens: cachedTok, output_tokens: outTok, reasoning_output_tokens: reasTok } : null;
    const prefix =
      wbView.status === 'running'
        ? `Workbook Running · ${wbView.elapsed_sec ?? 0}s`
        : `✓ ${wbView.summary || `${wbView.cells.length} 步完成`} · ${wbView.elapsed_sec ?? 0}s`;
    footerHtml = `${escapeHtml(prefix)}${formatFooterTokensHtml(aggUsage, null)}`;
  } else {
    // Pure single-session Codex CLI view
    const d = state.selectedJobDetail;
    if (!d || d.job_id !== sel.id) {
      innerEl.innerHTML = '<div style="color:var(--ink-muted);padding:20px 0;">正在加载 Codex 输出...</div>';
      renderComposerBar();
      return;
    }
    activeStatus = d.status;
    activeSessionId = d.session_id;

    if (state.viewMode === 'raw') {
      const raw = buildRawText(d) || '等待 CLI 输出流...';
      activeOutputText = raw;
      innerEl.innerHTML = `<pre class="raw-pre">${escapeHtml(raw)}</pre>`;
    } else {
      const codexVer = state.overview?.codex?.version || '';
      const engTag = d.engine === 'app-server' ? 'app-server' : 'exec';
      const tierTag = d.service_tier === 'fast' ? 'fast ⚡' : '';
      const modelLine = [d.model || 'default', d.reasoning_effort || '', tierTag, engTag, d.target_cwd || '']
        .filter(Boolean)
        .join(' · ');
      const headerBox = `
        <div class="cli-header-box">
          <div class="cli-header-line1"><span>&gt;_ OpenAI Codex</span><span>${escapeHtml(codexVer)}</span></div>
          <div class="cli-header-line2" title="${escapeHtml(modelLine)}">${escapeHtml(modelLine)}</div>
        </div>`;
      innerEl.innerHTML = `${headerBox}${renderJobStreamBody(d, { includePrompt: true })}`;
      activeOutputText = d.last_message || '';
    }

    const prefix =
      d.status === 'running'
        ? `Running · ${d.elapsed_sec ?? 0}s`
        : d.status === 'completed'
          ? `✓ Worked for ${d.elapsed_sec ?? 0}s`
          : `${d.status} · ${d.elapsed_sec ?? 0}s`;
    footerHtml = `${escapeHtml(prefix)}${formatFooterTokensHtml(d.usage, d.context_usage)}`;
  }

  if (footerStatusEl) footerStatusEl.innerHTML = footerHtml;
  if (copySessionBtn) copySessionBtn.classList.toggle('hidden', !activeSessionId);
  if (copyOutputBtn) copyOutputBtn.classList.toggle('hidden', !activeOutputText);
  if (sendGeminiBtn) sendGeminiBtn.classList.toggle('hidden', !(state.canMessage && sel));
  if (attachCtxBtn) attachCtxBtn.classList.toggle('hidden', !(state.canUpdateContext && sel));

  renderComposerBar();
  hydrateLocalImages();

  if (vp) {
    if (state.pendingScrollToBottom) {
      vp.scrollTop = activeStatus === 'running' ? vp.scrollHeight : 0;
      state.pendingScrollToBottom = false;
    } else if (wasNearBottom && (activeStatus === 'running' || state.viewMode === 'raw')) {
      vp.scrollTop = vp.scrollHeight;
    }
  }
}

async function fetchOverview() {
  const ov = await callAppTool('codex_app_overview', {});
  applyOverviewPayload(ov);
}

async function fetchSelectedContent() {
  const sel = state.selectedEntry;
  if (!sel) return;

  if (sel.kind === 'native_thread') {
    if (state.selectedNativeThread?.thread_id === sel.id) return;
    const th = await callAppTool('codex_app_read_native_thread', { thread_id: sel.id });
    if (th) {
      state.selectedNativeThread = th;
      renderTopBar();
      renderViewport();
    }
    return;
  }

  if (sel.kind === 'workbook') {
    const wb = await callAppTool('codex_app_workbook_detail', { workbook_id: sel.id });
    if (JSON.stringify(state.selectedWorkbookDetail) !== JSON.stringify(wb)) {
      state.selectedWorkbookDetail = wb;
      renderTopBar();
      renderViewport();
    }
    return;
  }

  if (sel.kind === 'group') {
    const grp = (state.overview?.groups || []).find((g) => g.group === sel.id);
    if (!grp) return;
    const jobsAsc = [...(grp.jobs || [])].sort((a, b) => (a.started_at_ms ?? 0) - (b.started_at_ms ?? 0));
    const results = await Promise.all(
      jobsAsc.map((j) =>
        callAppTool('codex_app_job_detail', { job_id: j.job_id }).catch(() => null)
      )
    );
    let changed = false;
    for (const det of results) {
      if (!det) continue;
      if (JSON.stringify(state.groupJobDetails.get(det.job_id)) !== JSON.stringify(det)) {
        state.groupJobDetails.set(det.job_id, det);
        changed = true;
      }
    }
    if (changed || state.pendingScrollToBottom) {
      renderTopBar();
      renderViewport();
    }
    return;
  }

  const detail = await callAppTool('codex_app_job_detail', { job_id: sel.id });
  if (detail && JSON.stringify(state.selectedJobDetail) !== JSON.stringify(detail)) {
    state.selectedJobDetail = detail;
    renderTopBar();
    renderViewport();
  }
}

function buildCurrentContextSnippet() {
  const sel = state.selectedEntry;
  if (!sel) return null;

  if (sel.kind === 'workbook' && state.selectedWorkbookDetail) {
    const wb = state.selectedWorkbookDetail;
    const stepLines = (wb.steps || []).map(
      (s) => `- [${s.status}${s.verdict ? `/${s.verdict}` : ''}] ${s.title}: ${s.preview || s.error || ''}`
    );
    const issues = Array.isArray(wb.remaining_issues) && wb.remaining_issues.length > 0
      ? `\n未闭环缺陷：\n${JSON.stringify(wb.remaining_issues, null, 2)}`
      : '';
    return {
      label: `Workbook: ${wb.title}`,
      text: [
        `[Codex Workbook · ${wb.title}] (id=${wb.workbook_id}, status=${wb.status}, cwd=${wb.cwd})`,
        wb.summary ? `摘要：${wb.summary}` : '',
        '步骤进展：',
        ...stepLines,
        issues,
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 6000),
    };
  }

  if (sel.kind === 'job' && state.selectedJobDetail) {
    const d = state.selectedJobDetail;
    const files = Array.isArray(d.changed_files) && d.changed_files.length > 0
      ? `改动文件：${d.changed_files.join(', ')}`
      : '';
    return {
      label: `Codex: ${d.task_name || d.job_id}`,
      text: [
        `[Codex Job · ${d.task_name || d.job_id}] (job_id=${d.job_id}, session_id=${d.session_id || 'none'}, status=${d.status}, model=${d.model || 'default'})`,
        files,
        d.error ? `错误：${d.error}` : '',
        d.last_message ? `输出摘要：\n${String(d.last_message).slice(0, 4000)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  const wbView = buildActiveWorkbookView();
  if (wbView) {
    return {
      label: `Group: ${wbView.title}`,
      text: `[Codex 任务组 · ${wbView.title}] (${wbView.cells.length} 步, status=${wbView.status})\n${wbView.cells
        .map((c) => `- [${c.status}] ${c.title}: ${c.preview || c.error || ''}`)
        .join('\n')}`.slice(0, 5000),
    };
  }
  return null;
}

function hasActiveWork() {
  const ov = state.overview;
  if (!ov) return true;
  if ((ov.totals?.running ?? 0) > 0 || (ov.totals?.queued ?? 0) > 0) return true;
  if ((ov.workbooks || []).some((w) => w.status === 'running' || w.status === 'waiting_approval')) {
    return true;
  }
  return false;
}

function scheduleNextRefresh() {
  if (state.refreshTimer) {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = null;
  }
  if (document.hidden) return;
  const activeEng = state.overview?.engine?.active;
  const delayMs = hasActiveWork() ? (activeEng === 'app-server' ? 600 : 1200) : 8000;
  state.refreshTimer = setTimeout(async () => {
    state.refreshTimer = null;
    await refreshAll();
    scheduleNextRefresh();
  }, delayMs);
}

async function refreshAll() {
  if (state.refreshInFlight) return;
  state.refreshInFlight = true;
  try {
    await fetchOverview();
    await fetchSelectedContent();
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
  const diagPop = document.getElementById('diag-popover');
  const sessionBtn = document.getElementById('session-picker-btn');
  const modelBtn = document.getElementById('model-picker-btn');
  const diagBtn = document.getElementById('diag-picker-btn');

  backdrop?.classList.toggle('hidden', !state.openPopover);
  sessionPop?.classList.toggle('hidden', state.openPopover !== 'sessions');
  modelPop?.classList.toggle('hidden', state.openPopover !== 'models');
  diagPop?.classList.toggle('hidden', state.openPopover !== 'diag');
  sessionBtn?.setAttribute('aria-expanded', String(state.openPopover === 'sessions'));
  modelBtn?.setAttribute('aria-expanded', String(state.openPopover === 'models'));
  diagBtn?.setAttribute('aria-expanded', String(state.openPopover === 'diag'));

  if (state.openPopover === 'sessions') {
    setTimeout(() => document.getElementById('session-search')?.focus(), 20);
  }
  if (state.openPopover === 'diag') {
    renderDiagPopover();
  }
}

function closePopovers() {
  if (!state.openPopover) return;
  state.openPopover = null;
  document.getElementById('popover-backdrop')?.classList.add('hidden');
  document.getElementById('session-popover')?.classList.add('hidden');
  document.getElementById('model-popover')?.classList.add('hidden');
  document.getElementById('diag-popover')?.classList.add('hidden');
  document.getElementById('session-picker-btn')?.setAttribute('aria-expanded', 'false');
  document.getElementById('model-picker-btn')?.setAttribute('aria-expanded', 'false');
  document.getElementById('diag-picker-btn')?.setAttribute('aria-expanded', 'false');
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
  document.getElementById('session-picker-btn')?.addEventListener('click', () => setPopover('sessions'));
  document.getElementById('model-picker-btn')?.addEventListener('click', () => setPopover('models'));
  document.getElementById('diag-picker-btn')?.addEventListener('click', () => setPopover('diag'));
  document.getElementById('popover-backdrop')?.addEventListener('click', closePopovers);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closePopovers();
      document.getElementById('img-lightbox')?.classList.add('hidden');
    }
  });

  document.getElementById('img-lightbox')?.addEventListener('click', () => {
    document.getElementById('img-lightbox')?.classList.add('hidden');
  });

  document.getElementById('collapse-cmds-btn')?.addEventListener('click', () => {
    state.compactMode = !state.compactMode;
    renderTopBar();
    renderViewport();
  });

  document.getElementById('raw-toggle-btn')?.addEventListener('click', () => {
    state.viewMode = state.viewMode === 'raw' ? 'cli' : 'raw';
    renderTopBar();
    renderViewport();
  });

  document.getElementById('session-tabs')?.addEventListener('click', async (e) => {
    const tab = e.target.closest('[data-session-tab]');
    if (!tab) return;
    const nextTab = tab.getAttribute('data-session-tab');
    if (!nextTab || nextTab === state.sessionTab) return;
    state.sessionTab = nextTab;
    for (const btn of document.querySelectorAll('#session-tabs [data-session-tab]')) {
      btn.classList.toggle('active', btn.getAttribute('data-session-tab') === nextTab);
    }
    renderSessionList();
    if (nextTab === 'native' && !state.nativeThreadsLoaded) {
      try {
        const res = await callAppTool('codex_app_native_threads', { limit: 30 });
        state.nativeThreads = Array.isArray(res?.threads) ? res.threads : [];
      } catch {
        state.nativeThreads = [];
      }
      state.nativeThreadsLoaded = true;
      renderSessionList();
    }
  });

  document.getElementById('run-doctor-btn')?.addEventListener('click', async () => {
    if (state.doctorLoading) return;
    state.doctorLoading = true;
    renderDiagPopover();
    try {
      const res = await callAppTool('codex_app_diagnostics', { run_doctor: true });
      state.doctorOutput = res?.doctor?.output || '未返回输出';
    } catch (err) {
      state.doctorOutput = `体检失败: ${err.message}`;
    } finally {
      state.doctorLoading = false;
      renderDiagPopover();
    }
  });

  document.getElementById('composer-bar')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('composer-input');
    const text = input?.value?.trim() || '';
    if (!text || state.composerBusy) return;
    const ctx = resolveActiveJobContext();
    if (!ctx) return;

    state.composerBusy = true;
    renderComposerBar();
    try {
      if (ctx.status === 'running') {
        const res = await callAppTool('codex_app_steer_job', {
          ...(ctx.jobId ? { job_id: ctx.jobId } : {}),
          ...(ctx.sessionId ? { session_id: ctx.sessionId } : {}),
          message: text,
        });
        if (res?.ok) {
          if (input) input.value = '';
          showToast('已注入中途纠偏指示');
        } else {
          showToast(res?.error || '纠偏失败');
        }
      } else if (ctx.sessionId) {
        const res = await callAppTool('codex_app_resume_job', {
          session_id: ctx.sessionId,
          prompt: text,
          cwd: ctx.cwd || undefined,
          group: ctx.group || undefined,
          task_name: `${ctx.taskName} (追问)`,
        });
        if (input) input.value = '';
        if (res?.job_id) {
          selectEntry('job', res.job_id, { scroll: true });
        }
        showToast('已沿当前会话发起追问');
      }
      await refreshAll();
      scheduleNextRefresh();
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    } finally {
      state.composerBusy = false;
      renderComposerBar();
    }
  });

  document.getElementById('composer-fork-btn')?.addEventListener('click', async () => {
    const input = document.getElementById('composer-input');
    const text = input?.value?.trim() || '';
    const ctx = resolveActiveJobContext();
    if (!ctx?.sessionId || state.composerBusy) return;
    if (!text) {
      input?.focus();
      showToast('请先在输入框填写分支探索指令，再点 Fork');
      return;
    }
    state.composerBusy = true;
    renderComposerBar();
    try {
      const res = await callAppTool('codex_app_fork_job', {
        session_id: ctx.sessionId,
        prompt: text,
        cwd: ctx.cwd || undefined,
        group: ctx.group || undefined,
        task_name: `${ctx.taskName} (Fork)`,
      });
      if (input) input.value = '';
      if (res?.job_id) {
        selectEntry('job', res.job_id, { scroll: true });
      }
      showToast('已从当前会话 Fork 新分支');
      await refreshAll();
      scheduleNextRefresh();
    } catch (err) {
      showToast(`Fork 失败: ${err.message}`);
    } finally {
      state.composerBusy = false;
      renderComposerBar();
    }
  });

  document.getElementById('composer-review-btn')?.addEventListener('click', async () => {
    const input = document.getElementById('composer-input');
    const text = input?.value?.trim() || '';
    const ctx = resolveActiveJobContext();
    if (!ctx?.cwd || state.composerBusy) return;
    state.composerBusy = true;
    renderComposerBar();
    try {
      const res = await callAppTool('codex_app_review_cwd', {
        cwd: ctx.cwd,
        ...(text ? { prompt: text } : {}),
        group: '代码审查',
      });
      if (input && text) input.value = '';
      if (res?.job_id) {
        selectEntry('job', res.job_id, { scroll: true });
      }
      showToast('已发起只读代码审查');
      await refreshAll();
      scheduleNextRefresh();
    } catch (err) {
      showToast(`发起审查失败: ${err.message}`);
    } finally {
      state.composerBusy = false;
      renderComposerBar();
    }
  });

  document.getElementById('stop-job-btn')?.addEventListener('click', async () => {
    const sel = state.selectedEntry;
    if (!sel) return;
    try {
      if (sel.kind === 'workbook') {
        await callAppTool('codex_app_cancel_workbook', { workbook_id: sel.id });
      } else if (sel.kind === 'job') {
        await callAppTool('codex_app_cancel_job', { job_id: sel.id });
      }
      showToast('已发送中止信号');
      await refreshAll();
    } catch (err) {
      showToast(`中止失败: ${err.message}`);
    }
  });

  document.getElementById('session-search')?.addEventListener('input', (e) => {
    state.search = e.target.value;
    renderSessionList();
  });

  document.getElementById('session-list')?.addEventListener('click', async (e) => {
    const item = e.target.closest('.pop-item[data-entry-kind]');
    if (!item) return;
    const kind = item.getAttribute('data-entry-kind');
    const id = item.getAttribute('data-entry-id');
    if (kind && id) {
      selectEntry(kind, id, { scroll: true });
      closePopovers();
      renderSessionList();
      renderTopBar();
      renderViewport();
      await fetchSelectedContent().catch(() => {});
    }
  });

  document.getElementById('default-model-select')?.addEventListener('change', () => {
    state.routingDirty = true;
  });
  document.getElementById('default-effort-select')?.addEventListener('change', () => {
    state.routingDirty = true;
  });
  document.getElementById('default-tier-select')?.addEventListener('change', () => {
    state.routingDirty = true;
  });

  document.getElementById('save-routing-btn')?.addEventListener('click', () => {
    saveRouting({
      defaultModel: document.getElementById('default-model-select')?.value || null,
      defaultReasoningEffort: document.getElementById('default-effort-select')?.value || null,
      defaultServiceTier: document.getElementById('default-tier-select')?.value || null,
    });
  });

  document.getElementById('reset-routing-btn')?.addEventListener('click', () => saveRouting({ reset: true }));

  document.getElementById('preset-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-preset-model]');
    if (!btn) return;
    saveRouting({
      defaultModel: btn.getAttribute('data-preset-model') || null,
      defaultReasoningEffort: btn.getAttribute('data-preset-effort') || null,
    });
  });

  document.getElementById('viewport')?.addEventListener('click', async (e) => {
    if (e.target.closest('#toggle-goal-btn')) {
      state.goalExpanded = !state.goalExpanded;
      renderViewport();
      return;
    }

    if (e.target.closest('#toggle-prompt-btn')) {
      state.promptExpanded = !state.promptExpanded;
      renderViewport();
      return;
    }

    const copyCodeBtn = e.target.closest('.code-copy-btn[data-copy-code]');
    if (copyCodeBtn) {
      const code = copyCodeBtn.getAttribute('data-copy-code') || '';
      if (await copyText(code)) {
        const orig = copyCodeBtn.textContent;
        copyCodeBtn.textContent = '已复制 ✓';
        setTimeout(() => {
          copyCodeBtn.textContent = orig || '复制';
        }, 1200);
      }
      return;
    }

    const imgEl = e.target.closest('img.md-img');
    if (imgEl && imgEl.getAttribute('src')) {
      const lb = document.getElementById('img-lightbox');
      const lbImg = document.getElementById('img-lightbox-src');
      if (lb && lbImg) {
        lbImg.setAttribute('src', imgEl.getAttribute('src'));
        lb.classList.remove('hidden');
      }
      return;
    }

    const diffToggle = e.target.closest('[data-toggle-diff]');
    if (diffToggle) {
      const jobId = diffToggle.getAttribute('data-toggle-diff');
      if (jobId) {
        if (state.expandedDiffs.has(jobId)) {
          state.expandedDiffs.delete(jobId);
          renderViewport();
        } else {
          state.expandedDiffs.add(jobId);
          state.jobDiffCache.set(jobId, { loading: true });
          renderViewport();
          callAppTool('codex_app_job_diff', { job_id: jobId })
            .then((res) => {
              state.jobDiffCache.set(jobId, { diff: res?.diff || '', source: res?.source || 'git' });
            })
            .catch((err) => {
              state.jobDiffCache.set(jobId, { error: err?.message || '读取 Diff 失败' });
            })
            .finally(() => renderViewport());
        }
      }
      return;
    }

    const liveApBtn = e.target.closest('[data-live-approval]');
    if (liveApBtn) {
      const decision = liveApBtn.getAttribute('data-live-approval');
      const jobId = liveApBtn.getAttribute('data-approval-job');
      const requestId = liveApBtn.getAttribute('data-approval-id');
      let answers = null;
      if (decision === 'answer') {
        answers = {};
        const box = liveApBtn.closest('.approval-banner');
        for (const inp of box?.querySelectorAll('[data-ap-answer-id]') || []) {
          const qid = inp.getAttribute('data-ap-answer-id');
          if (qid) answers[qid] = { answers: [inp.value || ''] };
        }
      }
      try {
        await callAppTool('codex_app_respond_approval', {
          job_id: jobId,
          request_id: requestId,
          decision,
          ...(answers ? { answers } : {}),
        });
        showToast(decision === 'decline' ? '已拒绝该请求' : '已响应审批请求');
        await refreshAll();
        scheduleNextRefresh();
      } catch (err) {
        showToast(`审批响应失败: ${err.message}`);
      }
      return;
    }

    const decisionBtn = e.target.closest('[data-wb-decision]');
    if (decisionBtn) {
      const decision = decisionBtn.getAttribute('data-wb-decision');
      const note = document.getElementById('wb-approval-note')?.value?.trim() || '';
      const sel = state.selectedEntry;
      if (sel?.kind === 'workbook' && decision) {
        try {
          await callAppTool('codex_app_workbook_decision', {
            workbook_id: sel.id,
            decision,
            ...(note ? { note } : {}),
          });
          showToast(decision === 'abort' ? '已中止 Workbook' : '已批准放行，继续执行');
          await refreshAll();
          scheduleNextRefresh();
        } catch (err) {
          showToast(`审批操作失败: ${err.message}`);
        }
      }
      return;
    }

    const rawStepBtn = e.target.closest('[data-raw-step]');
    if (rawStepBtn) {
      state.rawStepId = rawStepBtn.getAttribute('data-raw-step');
      renderViewport();
      return;
    }

    const cellToggle = e.target.closest('[data-toggle-cell]');
    if (cellToggle) {
      const cellId = cellToggle.getAttribute('data-toggle-cell');
      const wbView = buildActiveWorkbookView();
      const cells = wbView?.cells || [];
      const defaultExpanded = computeDefaultExpandedSet(cells);
      const overrideKey = `${getEntryKey()}:${cellId}`;
      const cur = state.cellOverrides.has(overrideKey)
        ? state.cellOverrides.get(overrideKey)
        : defaultExpanded.has(cellId);
      state.cellOverrides.set(overrideKey, !cur);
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

    const fileBtn = e.target.closest('[data-file-uri]');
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

  document.getElementById('send-gemini-btn')?.addEventListener('click', async () => {
    const snippet = buildCurrentContextSnippet();
    if (!snippet) return;
    try {
      await app.sendMessage({
        role: 'user',
        content: [
          {
            type: 'text',
            text: `请结合以下 Codex 执行实况帮我分析并给出下一步建议：\n\n${snippet.text}`,
          },
        ],
      });
      showToast('已发送给 Gemini 主对话');
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    }
  });

  document.getElementById('attach-ctx-btn')?.addEventListener('click', async () => {
    const snippet = buildCurrentContextSnippet();
    if (!snippet) return;
    try {
      await app.updateModelContext({
        content: [
          {
            type: 'text',
            text: snippet.text,
            _meta: { 'com.google.antigravity/ui': { label: snippet.label } },
          },
        ],
      });
      showToast('已附加到下条消息上下文');
    } catch (err) {
      showToast(`附加失败: ${err.message}`);
    }
  });

  document.getElementById('copy-session-btn')?.addEventListener('click', async () => {
    let sid = state.selectedJobDetail?.session_id;
    if (!sid && (state.selectedEntry?.kind === 'workbook' || state.selectedEntry?.kind === 'group')) {
      const wbView = buildActiveWorkbookView();
      const last = [...(wbView?.cells || [])].reverse().find((c) => c.job_detail?.session_id);
      sid = last?.job_detail?.session_id;
    }
    if (sid && (await copyText(sid))) {
      showToast(`已复制 Session: ${sid}`);
    }
  });

  document.getElementById('copy-output-btn')?.addEventListener('click', async () => {
    let text = '';
    if (state.selectedEntry?.kind === 'job') {
      const d = state.selectedJobDetail;
      text = state.viewMode === 'raw' ? buildRawText(d) : d?.last_message || '';
    } else {
      const wbView = buildActiveWorkbookView();
      if (state.viewMode === 'raw') {
        const target = wbView?.cells?.find((c) => c.id === state.rawStepId)?.job_detail;
        text = buildRawText(target);
      } else {
        const last = [...(wbView?.cells || [])].reverse().find((c) => c.job_detail?.last_message);
        text = last?.job_detail?.last_message || '';
      }
    }
    if (text && (await copyText(text))) {
      showToast(state.viewMode === 'raw' ? '已复制原始日志' : '已复制输出内容');
    }
  });
}

function applyTheme(ctx) {
  const theme = ctx?.theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

app.ontoolinput = () => {};

app.ontoolresult = (result) => {
  const payload = parseToolResultPayload(result);
  if (payload && Array.isArray(payload.groups)) {
    applyOverviewPayload(payload);
    fetchSelectedContent().catch(() => {});
  }
};

app.onhostcontextchanged = applyTheme;

async function init() {
  bindEvents();
  await app.connect();
  const caps = app.getHostCapabilities?.() || {};
  state.canMessage = Boolean(caps.message);
  state.canUpdateContext = Boolean(caps.updateModelContext);
  applyTheme(app.getHostContext());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshAll().finally(scheduleNextRefresh);
    } else if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
  });
  await refreshAll();
  scheduleNextRefresh();
}

init().catch((err) => {
  const emptyEl = document.getElementById('viewport-empty');
  if (emptyEl) {
    emptyEl.innerHTML = `<div class="cli-header-box"><div class="cli-header-line1"><span>&gt;_ OpenAI Codex Workbook</span><span>Error</span></div><div class="cli-header-line2">${escapeHtml(err.message)}</div></div>`;
  }
});
