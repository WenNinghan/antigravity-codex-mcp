import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getCodexInfo } from './codex-locator.mjs';
import {
  cancelJob,
  getGroupStatus,
  getJobStatus,
  getLiveJobDetail,
  getOverviewData,
  listJobsSummary,
  startExec,
  startResume,
  startReview,
} from './job-manager.mjs';
import { getAnchorDir } from './ledger.mjs';
import { getModelsCatalog, updateRoutingSettings } from './models-catalog.mjs';
import {
  cancelWorkbook,
  getWorkbookDetailForApp,
  getWorkbookStatus,
  listWorkbooksSummary,
  startWorkbook,
} from './workbook-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_HTML_PATH = path.resolve(__dirname, '..', 'dist', 'console.html');
const APP_URI = 'ui://codex-executor/console.html';
const APP_MIME = 'text/html;profile=mcp-app';

const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL = '2024-11-05';
const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const APP_ONLY_META = {
  ui: {
    visibility: ['app'],
  },
};

const TOOLS = [
  {
    name: 'codex_run',
    description:
      'Delegate a coding, research, refactoring, or audit task to the local OpenAI Codex CLI (`codex exec`). Supports anchor project grouping (`group` + `task_name`), concurrent async fan-out (`wait_seconds: 0`), GPT model/reasoning presets (`fast`, `balanced`, `deep`, `ultra`), and returns `session_id` for follow-ups via `codex_resume`.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Detailed task specification / instructions for Codex.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the target working directory.',
        },
        group: {
          type: 'string',
          default: '默认任务组',
          description: 'Parent task group name in the orchestrator ledger & live console.',
        },
        task_name: {
          type: 'string',
          description: 'Numbered child agent label (e.g., "01-库结构盘点").',
        },
        use_anchor_project: {
          type: 'boolean',
          default: true,
          description:
            'Anchor Codex session metadata in CODEX_ANCHOR_DIR while granting --add-dir access to cwd.',
        },
        preset: {
          type: 'string',
          enum: ['fast', 'balanced', 'deep', 'ultra'],
          description: 'Quick model + reasoning preset from routing.json.',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          default: 'workspace-write',
          description: 'Sandbox policy for Codex shell commands.',
        },
        approval_policy: {
          type: 'string',
          enum: ['never', 'on-request'],
          default: 'never',
          description: 'Approval policy (use "never" for non-interactive execution).',
        },
        model: {
          type: 'string',
          description: 'Optional GPT model slug override (e.g., "gpt-6.2-astra", "gpt-6.2-sol").',
        },
        reasoning_effort: {
          type: 'string',
          enum: REASONING_EFFORTS,
          description: 'Optional reasoning effort override.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional writable directories alongside cwd.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional image file paths to attach to the prompt.',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run inside a new managed Git worktree (forces use_anchor_project=false).',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: true,
          description: 'Allow running outside a Git repository.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Do not persist session files to disk (disables resume).',
        },
        wait_seconds: {
          type: 'number',
          default: 120,
          description:
            'Seconds to wait before returning running status with job_id (0..600). Use 0 for async fan-out.',
        },
      },
      required: ['prompt', 'cwd'],
    },
  },
  {
    name: 'codex_resume',
    description:
      'Continue an existing Codex CLI session (`codex exec resume`) with follow-up instructions or fixes, keeping full prior context.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session UUID returned by codex_run, or "last" for the most recent session.',
        },
        prompt: {
          type: 'string',
          description: 'Follow-up prompt or revision instructions.',
        },
        cwd: {
          type: 'string',
          description: 'Optional target working directory override.',
        },
        group: {
          type: 'string',
          description: 'Optional task group name override (inherits original group by default).',
        },
        task_name: {
          type: 'string',
          description: 'Optional child task label override.',
        },
        preset: {
          type: 'string',
          enum: ['fast', 'balanced', 'deep', 'ultra'],
          description: 'Optional model + reasoning preset.',
        },
        approval_policy: {
          type: 'string',
          enum: ['never', 'on-request'],
          default: 'never',
          description: 'Approval policy override for the resumed turn.',
        },
        model: {
          type: 'string',
          description: 'Optional GPT model slug override.',
        },
        reasoning_effort: {
          type: 'string',
          enum: REASONING_EFFORTS,
          description: 'Optional reasoning effort override.',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: true,
          description: 'Allow running outside a Git repository.',
        },
        wait_seconds: {
          type: 'number',
          default: 120,
          description: 'Seconds to wait before returning running status with job_id (0..600).',
        },
      },
      required: ['session_id', 'prompt'],
    },
  },
  {
    name: 'codex_review',
    description:
      'Run non-interactive Codex code review (`codex review`) on uncommitted changes, a branch diff, or a specific commit.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the Git repository.',
        },
        group: {
          type: 'string',
          default: '代码审查',
          description: 'Task group name in the orchestrator ledger.',
        },
        task_name: {
          type: 'string',
          description: 'Child task label in the orchestrator ledger.',
        },
        uncommitted: {
          type: 'boolean',
          description: 'Review staged, unstaged, and untracked changes.',
        },
        base: {
          type: 'string',
          description: 'Review changes against this base branch.',
        },
        commit: {
          type: 'string',
          description: 'Review changes introduced by a specific commit SHA.',
        },
        title: {
          type: 'string',
          description: 'Optional commit title to show in the review summary.',
        },
        prompt: {
          type: 'string',
          description: 'Optional custom review instructions.',
        },
        wait_seconds: {
          type: 'number',
          default: 120,
          description: 'Seconds to wait before returning running status with job_id (0..600).',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'codex_status',
    description:
      'Check status or continue waiting for an in-progress or finished Codex job by job_id.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Job ID returned by codex_run, codex_resume, or codex_review.',
        },
        wait_seconds: {
          type: 'number',
          default: 30,
          description: 'Seconds to wait for completion before returning current snapshot (0..600).',
        },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'codex_group_status',
    description:
      'List all task groups or wait for/inspect all child agents inside a specific `group`. Essential for multi-agent concurrent fan-out.',
    inputSchema: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          description: 'Task group name to inspect/wait on. Omit to list all groups.',
        },
        wait_seconds: {
          type: 'number',
          default: 0,
          description: 'Seconds to wait for running agents in the specified group (0..600).',
        },
        wait_mode: {
          type: 'string',
          enum: ['all', 'any', 'none'],
          description: 'Wait until all finish, any finishes, or return immediately.',
        },
      },
    },
  },
  {
    name: 'codex_cancel',
    description: 'Terminate a running Codex job (by job_id) or all running jobs in a group.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Specific job ID to cancel.',
        },
        group: {
          type: 'string',
          description: 'Cancel all running jobs in this task group.',
        },
      },
    },
  },
  {
    name: 'codex_models',
    description:
      'Inspect available GPT models & reasoning levels from Codex models_cache.json, and optionally configure global orchestrator defaults or reset to config.toml.',
    inputSchema: {
      type: 'object',
      properties: {
        include_hidden: {
          type: 'boolean',
          default: false,
          description: 'Include models marked visibility="hide" in models_cache.json.',
        },
        set_default_model: {
          type: 'string',
          description: 'Persist a new default model slug in routing.json (or empty string to clear).',
        },
        set_default_reasoning_effort: {
          type: 'string',
          enum: [...REASONING_EFFORTS, ''],
          description: 'Persist a new default reasoning effort in routing.json (or "" to clear).',
        },
        reset_defaults: {
          type: 'boolean',
          default: false,
          description: 'Reset orchestrator defaults back to inheriting Codex config.toml.',
        },
      },
    },
  },
  {
    name: 'codex_workbook',
    description:
      'Run or inspect an autonomous multi-step Codex collaboration Workbook (e.g., implement -> cross-model adversarial review -> in-session resume rework -> verify, or concurrent dual-domain audit -> synthesis). Supports actions: "start", "status", "cancel".',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'status', 'cancel'],
          description: 'Defaults to "start" when goal/steps are provided, otherwise "status".',
        },
        title: {
          type: 'string',
          description: 'Short workbook title shown in the live console.',
        },
        goal: {
          type: 'string',
          description: 'High-level goal / specification for built-in autonomous workflows.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the target working directory (required for action="start").',
        },
        mode: {
          type: 'string',
          enum: ['implement_review_loop', 'dual_audit', 'custom'],
          default: 'implement_review_loop',
          description:
            'Autonomous workflow mode: "implement_review_loop" (default), "dual_audit" (parallel audits + synthesis), or "custom".',
        },
        implement_model: {
          type: 'string',
          description: 'Optional GPT model slug for implement/rework/state-audit steps (default: gpt-6.2-astra).',
        },
        review_model: {
          type: 'string',
          description: 'Optional GPT model slug for adversarial review/verify/security-audit steps (default: gpt-6.2-sol).',
        },
        steps: {
          type: 'array',
          description: 'Custom DAG step definitions when mode="custom".',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              role: { type: 'string' },
              prompt: { type: 'string' },
              model: { type: 'string' },
              reasoning_effort: { type: 'string', enum: REASONING_EFFORTS },
              preset: { type: 'string', enum: ['fast', 'balanced', 'deep', 'ultra'] },
              sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              depends_on: { type: 'array', items: { type: 'string' } },
              resume_from_step: { type: 'string' },
              condition: { type: 'object' },
            },
            required: ['prompt'],
          },
        },
        workbook_id: {
          type: 'string',
          description: 'Workbook ID to inspect or cancel.',
        },
        use_anchor_project: {
          type: 'boolean',
          default: true,
          description: 'Keep session records anchored in CODEX_ANCHOR_DIR.',
        },
        wait_seconds: {
          type: 'number',
          default: 0,
          description: 'Seconds to wait for workbook completion before returning snapshot (0..600).',
        },
      },
    },
  },
  {
    name: 'codex_dashboard',
    title: 'Codex 终端监控',
    description:
      'Open or refresh the native Antigravity side-pane / sidebar Codex CLI terminal monitor and multi-agent tree.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex 终端监控' },
          { type: 'global', title: 'Codex 终端监控' },
        ],
      },
    },
  },
  {
    name: 'codex_info',
    description:
      'Inspect the resolved local Codex CLI executable path, version, anchor directory, effective GPT defaults, and tracked jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          default: false,
          description: 'Force re-discovery of the local codex.exe binary.',
        },
      },
    },
  },
  // App-only tools (hidden from model, callable by the MCP App UI)
  {
    name: 'codex_app_overview',
    description: 'Internal MCP App overview snapshot.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_job_detail',
    description: 'Internal MCP App job detail & live CLI stream.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_update_routing',
    description: 'Internal MCP App GPT routing configuration updater.',
    inputSchema: {
      type: 'object',
      properties: {
        defaultModel: { type: ['string', 'null'] },
        defaultReasoningEffort: { type: ['string', 'null'] },
        reset: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_cancel_job',
    description: 'Internal MCP App running job canceller.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_workbook_detail',
    description: 'Internal MCP App live Workbook detail with hydrated step job streams.',
    inputSchema: {
      type: 'object',
      properties: {
        workbook_id: { type: 'string' },
      },
      required: ['workbook_id'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_cancel_workbook',
    description: 'Internal MCP App running Workbook canceller.',
    inputSchema: {
      type: 'object',
      properties: {
        workbook_id: { type: 'string' },
      },
      required: ['workbook_id'],
    },
    _meta: APP_ONLY_META,
  },
];

function writeMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  writeMessage({
    jsonrpc: '2.0',
    id,
    result,
  });
}

function sendError(id, code, message, data) {
  const errObj = { code, message };
  if (data !== undefined) errObj.data = data;
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: errObj,
  });
}

async function handleToolCall(name, args) {
  switch (name) {
    case 'codex_run':
      return { data: await startExec(args), withStructured: false };
    case 'codex_resume':
      return { data: await startResume(args), withStructured: false };
    case 'codex_review':
      return { data: await startReview(args), withStructured: false };
    case 'codex_status':
      return { data: await getJobStatus(args), withStructured: false };
    case 'codex_group_status':
      return { data: await getGroupStatus(args), withStructured: false };
    case 'codex_cancel':
      return { data: await cancelJob(args), withStructured: false };
    case 'codex_models': {
      const hasMutation =
        args?.reset_defaults === true ||
        args?.set_default_model !== undefined ||
        args?.set_default_reasoning_effort !== undefined;
      if (hasMutation) {
        updateRoutingSettings({
          reset: args?.reset_defaults === true,
          defaultModel: args?.set_default_model,
          defaultReasoningEffort: args?.set_default_reasoning_effort,
        });
      }
      return {
        data: getModelsCatalog({ includeHidden: Boolean(args?.include_hidden) }),
        withStructured: false,
      };
    }
    case 'codex_workbook': {
      const action =
        args?.action ||
        (args?.goal || (Array.isArray(args?.steps) && args.steps.length > 0) ? 'start' : 'status');
      if (action === 'start') {
        return { data: await startWorkbook(args), withStructured: false };
      }
      if (action === 'cancel') {
        if (!args?.workbook_id) throw new Error('workbook_id is required for action="cancel".');
        return { data: await cancelWorkbook(args.workbook_id), withStructured: false };
      }
      if (action === 'status') {
        return { data: await getWorkbookStatus(args), withStructured: false };
      }
      throw new Error(`Unsupported codex_workbook action: ${action}`);
    }
    case 'codex_dashboard': {
      const overview = {
        ...getOverviewData(null),
        workbooks: listWorkbooksSummary(),
      };
      return {
        data: {
          panel: 'Codex 终端监控',
          anchor_dir: overview.anchorDir,
          groups_count: overview.groups.length,
          workbooks_count: overview.workbooks.length,
          running_count: overview.totals.running,
          total_jobs: overview.totals.total,
        },
        structured: overview,
        withStructured: true,
      };
    }
    case 'codex_info': {
      const catalog = getModelsCatalog({ includeHidden: false });
      return {
        data: {
          codex: getCodexInfo({ forceRefresh: Boolean(args?.refresh) }),
          anchor_dir: getAnchorDir(),
          effective_defaults: catalog.effective_defaults,
          jobs: listJobsSummary(),
        },
        withStructured: false,
      };
    }
    case 'codex_app_overview': {
      const overview = {
        ...getOverviewData(null),
        workbooks: listWorkbooksSummary(),
      };
      return { data: overview, structured: overview, withStructured: true };
    }
    case 'codex_app_job_detail': {
      const jobId = typeof args?.job_id === 'string' ? args.job_id.trim() : '';
      if (!jobId) {
        throw new Error('job_id is required.');
      }
      const detail = getLiveJobDetail(jobId);
      if (!detail) {
        throw new Error(`Unknown job_id: ${jobId}`);
      }
      return { data: detail, structured: detail, withStructured: true };
    }
    case 'codex_app_update_routing': {
      const updated = updateRoutingSettings({
        reset: args?.reset === true,
        defaultModel: args?.defaultModel,
        defaultReasoningEffort: args?.defaultReasoningEffort,
      });
      const payload = {
        ok: true,
        routing: updated,
        modelsCatalog: getModelsCatalog({ includeHidden: false }),
      };
      return { data: payload, structured: payload, withStructured: true };
    }
    case 'codex_app_cancel_job': {
      const snapshot = await cancelJob({ job_id: args?.job_id });
      return { data: snapshot, structured: snapshot, withStructured: true };
    }
    case 'codex_app_workbook_detail': {
      const wbId = typeof args?.workbook_id === 'string' ? args.workbook_id.trim() : '';
      if (!wbId) {
        throw new Error('workbook_id is required.');
      }
      const detail = getWorkbookDetailForApp(wbId);
      return { data: detail, structured: detail, withStructured: true };
    }
    case 'codex_app_cancel_workbook': {
      const wbId = typeof args?.workbook_id === 'string' ? args.workbook_id.trim() : '';
      if (!wbId) {
        throw new Error('workbook_id is required.');
      }
      const snapshot = await cancelWorkbook(wbId);
      return { data: snapshot, structured: snapshot, withStructured: true };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  if (!hasId) {
    return;
  }

  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL;
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: 'codex-executor',
          version: '2.2.0',
        },
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'resources/list') {
      sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: 'Codex 终端监控',
            description:
              'Antigravity side-pane & sidebar live Codex CLI console and multi-agent tree',
            mimeType: APP_MIME,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32602, `Resource not found: ${uri}`);
        return;
      }
      if (!fs.existsSync(APP_HTML_PATH)) {
        sendError(id, -32603, `MCP App bundle missing at ${APP_HTML_PATH}. Run build:app first.`);
        return;
      }
      const htmlText = fs.readFileSync(APP_HTML_PATH, 'utf8');
      sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: htmlText,
          },
        ],
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const res = await handleToolCall(toolName, toolArgs);
        const payload = {
          content: [
            {
              type: 'text',
              text: JSON.stringify(res.data, null, 2),
            },
          ],
          isError: false,
        };
        if (res.withStructured) {
          payload.structuredContent = res.structured;
        }
        sendResult(id, payload);
      } catch (toolErr) {
        sendResult(id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  error: toolErr.message || String(toolErr),
                },
                null,
                2
              ),
            },
          ],
          isError: true,
        });
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    process.stderr.write(`[codex-executor] Unhandled request error: ${err.stack || err.message}\n`);
    sendError(id, -32603, err.message || 'Internal server error');
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[codex-executor] Invalid JSON input: ${err.message}\n`);
    sendError(null, -32700, 'Parse error');
    return;
  }
  handleMessage(parsed);
});

rl.on('close', () => {
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  process.stderr.write(`[codex-executor] uncaughtException: ${err.stack || err.message}\n`);
});

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[codex-executor] unhandledRejection: ${String(reason)}\n`);
});
