import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getCodexInfo, runCodexDoctor } from './codex-locator.mjs';
import {
  cancelJob,
  getEngineStatus,
  getGroupStatus,
  getJobDiff,
  getJobLogs,
  getJobStatus,
  getLiveJobDetail,
  getOverviewData,
  listJobsSummary,
  listNativeCodexThreads,
  probeEngine,
  readLocalImageForApp,
  readNativeCodexThread,
  respondToJobApproval,
  shutdownAllJobs,
  startExec,
  startFork,
  startResume,
  startReview,
  steerJob,
} from './job-manager.mjs';
import { getAnchorDir } from './ledger.mjs';
import {
  getCodexEcosystemSummary,
  getModelsCatalog,
  updateRoutingSettings,
} from './models-catalog.mjs';
import { listBuiltinSchemaNames } from './schemas.mjs';
import {
  approveWorkbook,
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
const SERVER_VERSION = '4.0.0';

const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL = '2024-11-05';
const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const SERVICE_TIERS = ['default', 'fast', 'ultrafast'];

const COMMON_CLI_EXTRA_PROPS = {
  service_tier: {
    type: 'string',
    enum: SERVICE_TIERS,
    description: 'Optional Codex service tier ("default" or "fast").',
  },
  enable_features: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional Codex feature flags to enable via `--enable <feature>` (e.g., ["fast_mode"]).',
  },
  disable_features: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional Codex feature flags to disable via `--disable <feature>`.',
  },
};

const APP_ONLY_META = {
  ui: {
    visibility: ['app'],
  },
};

const CONTEXT_PACK_SCHEMA = {
  type: 'object',
  description:
    'Optional structured Task Contract / Context Pack prepended to the prompt to avoid cold codebase wandering.',
  properties: {
    files: {
      type: 'array',
      items: { type: 'string' },
      description: 'Key target files / line hints for Codex to inspect first.',
    },
    invariants: {
      type: 'array',
      items: { type: 'string' },
      description: 'Hard requirements / invariants that must not be violated.',
    },
    forbidden_paths: {
      type: 'array',
      items: { type: 'string' },
      description: 'Files or directories Codex must not modify.',
    },
    verify_cmd: {
      type: 'string',
      description: 'Objective deterministic verification command (also auto-run after completion).',
    },
    notes: {
      type: 'string',
      description: 'Extra concise architectural guidance.',
    },
  },
};

const OUTPUT_SCHEMA_PROP = {
  oneOf: [{ type: 'string' }, { type: 'object' }],
  description:
    'Optional `--output-schema` constraint: built-in preset name ("review_verdict" | "audit_report") or custom strict JSON Schema object.',
};

const TOOLS = [
  {
    name: 'codex_run',
    description:
      'Delegate a coding, research, refactoring, or audit task to the local OpenAI Codex CLI (`codex exec`). Supports structured `context_pack`, deterministic `verify_cmd`, strict `output_schema`, concurrency queuing, timeouts, async fan-out (`wait_seconds: 0`), and returns objective evidence (`changed_files`, `git_diff_stat`, `commands_summary`) plus `session_id` for `codex_resume` / `codex_fork`.',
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
        context_pack: CONTEXT_PACK_SCHEMA,
        verify_cmd: {
          type: 'string',
          description:
            'Optional deterministic shell command (0 LLM tokens) run in cwd automatically after Codex finishes.',
        },
        verify_timeout_seconds: {
          type: 'number',
          default: 120,
          description: 'Timeout in seconds for verify_cmd (5..600).',
        },
        output_schema: OUTPUT_SCHEMA_PROP,
        use_anchor_project: {
          type: 'boolean',
          default: false,
          description:
            'When false (v3 default), spawns directly in `-C cwd` for native AGENTS.md & Git context while still storing all ledger/console records in CODEX_ANCHOR_DIR. Set true to force `-C CODEX_ANCHOR_DIR` with `--add-dir cwd`.',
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
          description: 'Optional GPT model slug override (e.g., "gpt-6.3-astra").',
        },
        reasoning_effort: {
          type: 'string',
          enum: REASONING_EFFORTS,
          description: 'Optional reasoning effort override.',
        },
        ...COMMON_CLI_EXTRA_PROPS,
        profile: {
          type: 'string',
          description: 'Optional Codex profile name (`-p / --profile`).',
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
          description: 'Do not persist session files to disk (disables resume/fork).',
        },
        max_duration_seconds: {
          type: 'number',
          default: 900,
          description: 'Hard wall-clock watchdog timeout in seconds (0 disables; 10..3600).',
        },
        idle_timeout_seconds: {
          type: 'number',
          default: 300,
          description: 'Hung-process watchdog timeout with no stdout/stderr activity (0 disables; 15..3600).',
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
      'Continue an existing Codex CLI session (`codex exec resume`) with follow-up instructions, multimodal screenshot attachments (`images`), structured `output_schema`, or post-fix `verify_cmd`, keeping full prior context.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session UUID returned by codex_run/codex_fork/codex_review, or "last".',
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
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional image/screenshot paths (`-i`) to attach to the resumed prompt.',
        },
        output_schema: OUTPUT_SCHEMA_PROP,
        verify_cmd: {
          type: 'string',
          description: 'Optional deterministic shell verification command run after the resumed turn.',
        },
        verify_timeout_seconds: {
          type: 'number',
          default: 120,
          description: 'Timeout in seconds for verify_cmd (5..600).',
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
        ...COMMON_CLI_EXTRA_PROPS,
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run the resumed turn in a managed Git worktree.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Do not persist resumed session changes to disk.',
        },
        use_anchor_project: {
          type: 'boolean',
          description: 'Optional anchor directory mode override.',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: true,
          description: 'Allow running outside a Git repository.',
        },
        max_duration_seconds: {
          type: 'number',
          default: 900,
          description: 'Hard wall-clock timeout in seconds (0 disables).',
        },
        idle_timeout_seconds: {
          type: 'number',
          default: 300,
          description: 'No-output idle watchdog timeout in seconds (0 disables).',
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
    name: 'codex_fork',
    description:
      'Fork a warmed Codex CLI session (`codex exec fork`) into a brand-new independent session inheriting prior codebase exploration and prompt cache. Ideal for fanning out N parallel workers after 1 fast read-only scout.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Parent session UUID to fork from.',
        },
        prompt: {
          type: 'string',
          description: 'Instructions for this forked child branch.',
        },
        cwd: {
          type: 'string',
          description: 'Optional target working directory override (inherits parent cwd by default).',
        },
        group: {
          type: 'string',
          description: 'Optional task group name override (inherits parent group by default).',
        },
        task_name: {
          type: 'string',
          description: 'Numbered child label for this forked worker.',
        },
        context_pack: CONTEXT_PACK_SCHEMA,
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Sandbox policy for this forked worker.',
        },
        preset: {
          type: 'string',
          enum: ['fast', 'balanced', 'deep', 'ultra'],
          description: 'Optional model + reasoning preset.',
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
        ...COMMON_CLI_EXTRA_PROPS,
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional image file paths (`-i`) to attach.',
        },
        output_schema: OUTPUT_SCHEMA_PROP,
        verify_cmd: {
          type: 'string',
          description: 'Optional deterministic shell verification command run after fork completes.',
        },
        verify_timeout_seconds: {
          type: 'number',
          default: 120,
          description: 'Timeout in seconds for verify_cmd (5..600).',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Isolate this forked worker inside a new managed Git worktree.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Do not persist forked session files to disk.',
        },
        use_anchor_project: {
          type: 'boolean',
          description: 'Optional anchor directory mode override.',
        },
        approval_policy: {
          type: 'string',
          enum: ['never', 'on-request'],
          default: 'never',
          description: 'Approval policy for the forked session.',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: true,
          description: 'Allow running outside a Git repository.',
        },
        max_duration_seconds: {
          type: 'number',
          default: 900,
          description: 'Hard wall-clock timeout in seconds (0 disables).',
        },
        idle_timeout_seconds: {
          type: 'number',
          default: 300,
          description: 'No-output idle watchdog timeout in seconds (0 disables).',
        },
        wait_seconds: {
          type: 'number',
          default: 120,
          description: 'Seconds to wait before returning running status with job_id (0..600). Use 0 for parallel fan-out.',
        },
      },
      required: ['session_id', 'prompt'],
    },
  },
  {
    name: 'codex_review',
    description:
      'Run structured non-interactive Codex code review (`codex exec review --json`) with model/reasoning selection, optional `output_schema`, full JSONL streaming, usage tracking, and resumable `session_id`.',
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
        preset: {
          type: 'string',
          enum: ['fast', 'balanced', 'deep', 'ultra'],
          description: 'Optional model + reasoning preset.',
        },
        model: {
          type: 'string',
          description: 'Optional GPT model slug override (e.g., "gpt-6.3-astra" for independent review).',
        },
        reasoning_effort: {
          type: 'string',
          enum: REASONING_EFFORTS,
          description: 'Optional reasoning effort override.',
        },
        ...COMMON_CLI_EXTRA_PROPS,
        output_schema: OUTPUT_SCHEMA_PROP,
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
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run review inside a managed Git worktree.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Do not persist review session files to disk.',
        },
        skip_git_repo_check: {
          type: 'boolean',
          default: false,
          description: 'Allow running outside a Git repository.',
        },
        max_duration_seconds: {
          type: 'number',
          default: 900,
          description: 'Hard wall-clock timeout in seconds (0 disables).',
        },
        idle_timeout_seconds: {
          type: 'number',
          default: 300,
          description: 'No-output idle watchdog timeout in seconds (0 disables).',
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
    name: 'codex_steer',
    description:
      'Queue a mid-flight course-correction message into an existing Codex session (`codex queue`). Accepts either `job_id` or `session_id`.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Job ID of a running/recent job (auto-resolves session_id).',
        },
        session_id: {
          type: 'string',
          description: 'Target Codex session UUID (optional if job_id is supplied).',
        },
        message: {
          type: 'string',
          description: 'Steering / course-correction instruction to queue.',
        },
        resume: {
          type: 'boolean',
          default: false,
          description: 'Pass `--resume` to try resuming the thread after queueing.',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'codex_logs',
    description:
      'Paginated on-demand reader for detailed `transcript` or `terminal` logs of a job without bloating default status snapshots.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Job ID to inspect.',
        },
        source: {
          type: 'string',
          enum: ['transcript', 'terminal'],
          default: 'transcript',
          description: 'Structured transcript items or raw terminal lines.',
        },
        offset: {
          type: 'number',
          default: 0,
          description: 'Zero-based start index.',
        },
        limit: {
          type: 'number',
          default: 30,
          description: 'Maximum items to return (1..200).',
        },
        only_errors: {
          type: 'boolean',
          default: false,
          description: 'Filter to failed commands, failed verify gates, and error lines only.',
        },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'codex_status',
    description:
      'Check status or continue waiting for an in-progress, queued, or finished Codex job by job_id. Returns a lean context-safe snapshot with objective evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Job ID returned by codex_run, codex_resume, codex_fork, or codex_review.',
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
      'List all task groups or wait for/inspect all child agents inside a specific `group` with lean context-safe snapshots. Supports `wait_mode`: "all", "any", "step", or "none".',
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
          description: 'Seconds to wait for running/queued agents in the specified group (0..600).',
        },
        wait_mode: {
          type: 'string',
          enum: ['all', 'any', 'step', 'none'],
          description: 'Wait until all finish, any/step finishes, or return immediately.',
        },
      },
    },
  },
  {
    name: 'codex_cancel',
    description: 'Terminate a running/queued Codex job (by job_id) or all active jobs in a group.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Specific job ID to cancel.',
        },
        group: {
          type: 'string',
          description: 'Cancel all active jobs in this task group.',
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
        set_default_service_tier: {
          type: 'string',
          enum: [...SERVICE_TIERS, ''],
          description: 'Persist a new default service tier ("default" | "fast", or "" to clear).',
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
      'Run, monitor, approve, or cancel an autonomous multi-step Codex collaboration Workbook with event-driven DAG scheduling, 0-token deterministic `verify_cmd` gates, strict `--output-schema` verdicts, bounded multi-round rework (`max_rework_rounds`), honest `needs_attention` terminal states, and step-level wakeup (`wait_mode: "step"`).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'status', 'approve', 'cancel'],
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
        verify_cmd: {
          type: 'string',
          description:
            'Optional 0-token deterministic test/build command run right after implement/rework before invoking LLM reviewers.',
        },
        max_rework_rounds: {
          type: 'number',
          default: 2,
          description: 'Maximum rework-and-verify cycles in implement_review_loop (0..3).',
        },
        use_output_schema: {
          type: 'boolean',
          default: true,
          description: 'Enforce strict JSON Schema (`review_verdict` / `audit_report`) on review/verify/synthesize steps.',
        },
        approval_gate: {
          type: 'string',
          enum: ['before_review', 'before_rework'],
          description: 'Optional pause gate requiring explicit action="approve" from Gemini or the user.',
        },
        implement_model: {
          type: 'string',
          description: 'Optional GPT model slug for implement/rework/state-audit steps (defaults via routing.json).',
        },
        review_model: {
          type: 'string',
          description: 'Optional GPT model slug for adversarial review/verify/security-audit steps (defaults via routing.json).',
        },
        steps: {
          type: 'array',
          description: 'Custom DAG step definitions when mode="custom".',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              role: { type: 'string', description: 'implement | review | rework | verify | audit | synthesize | gate' },
              prompt: { type: 'string' },
              verify_cmd: { type: 'string', description: 'Required when role="gate".' },
              timeout_seconds: { type: 'number' },
              model: { type: 'string' },
              reasoning_effort: { type: 'string', enum: REASONING_EFFORTS },
              preset: { type: 'string', enum: ['fast', 'balanced', 'deep', 'ultra'] },
              sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              output_schema: OUTPUT_SCHEMA_PROP,
              depends_on: { type: 'array', items: { type: 'string' } },
              resume_from_step: { type: 'string' },
              fork_from_step: { type: 'string' },
              require_approval: { type: 'boolean' },
              condition: { type: 'object' },
            },
          },
        },
        workbook_id: {
          type: 'string',
          description: 'Workbook ID to inspect, approve, or cancel.',
        },
        decision: {
          type: 'string',
          enum: ['continue', 'abort'],
          default: 'continue',
          description: 'Decision for action="approve".',
        },
        note: {
          type: 'string',
          description: 'Optional steering guidance injected into the resumed step on action="approve".',
        },
        use_anchor_project: {
          type: 'boolean',
          default: false,
          description: 'Override working root anchoring (false = native `-C cwd`, true = anchor dir + `--add-dir`).',
        },
        wait_seconds: {
          type: 'number',
          default: 0,
          description: 'Seconds to wait before returning snapshot (0..600; keep <= 90 in Antigravity).',
        },
        wait_mode: {
          type: 'string',
          enum: ['done', 'step'],
          default: 'done',
          description: '"done" waits for full completion; "step" wakes up immediately on any step state transition.',
        },
        since_revision: {
          type: 'number',
          description: 'With wait_mode="step", return immediately if workbook revision already advanced past this value.',
        },
      },
    },
  },
  {
    name: 'codex_dashboard',
    title: 'Codex 终端监控',
    description:
      'Open or refresh the native Antigravity side-pane / sidebar Codex CLI terminal monitor and Workbook timeline.',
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
          { type: 'aux_pane', title: 'Codex 终端监控', hideFloatingComposer: true },
          { type: 'global', title: 'Codex 终端监控' },
        ],
      },
    },
  },
  {
    name: 'codex_info',
    description:
      'Inspect the resolved local Codex CLI executable path, version, anchor directory, concurrency limit, built-in output schemas, effective GPT defaults, installed Codex plugins/MCP servers, optional `codex doctor` health check, and tracked jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          default: false,
          description: 'Force re-discovery of the local codex.exe binary.',
        },
        run_doctor: {
          type: 'boolean',
          default: false,
          description: 'Run `codex doctor` and attach local auth/config/runtime health output.',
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
        defaultServiceTier: { type: ['string', 'null'] },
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
  {
    name: 'codex_app_workbook_decision',
    description: 'Internal MCP App approval gate handler for paused Workbooks.',
    inputSchema: {
      type: 'object',
      properties: {
        workbook_id: { type: 'string' },
        decision: { type: 'string', enum: ['continue', 'abort'] },
        note: { type: 'string' },
      },
      required: ['workbook_id', 'decision'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_steer_job',
    description: 'Internal MCP App mid-flight steering message injector for an active Codex job.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        session_id: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['message'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_resume_job',
    description: 'Internal MCP App follow-up prompt launcher (`codex_resume` with wait_seconds=0).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        group: { type: 'string' },
        task_name: { type: 'string' },
      },
      required: ['session_id', 'prompt'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_fork_job',
    description: 'Internal MCP App session fork launcher (`codex_fork` with wait_seconds=0).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        group: { type: 'string' },
        task_name: { type: 'string' },
      },
      required: ['session_id', 'prompt'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_review_cwd',
    description: 'Internal MCP App one-click uncommitted code review launcher (`codex_review` with wait_seconds=0).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        prompt: { type: 'string' },
        group: { type: 'string' },
      },
      required: ['cwd'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_job_diff',
    description: 'Internal MCP App on-demand unified diff reader for a job.',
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
    name: 'codex_app_read_image',
    description: 'Internal MCP App safe workspace/Codex image preview reader (base64 data URI, max 2 MiB).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        job_id: { type: 'string' },
      },
      required: ['path'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_diagnostics',
    description: 'Internal MCP App local Codex CLI diagnostics, engine status, ecosystem plugins/MCPs, and optional `codex doctor`.',
    inputSchema: {
      type: 'object',
      properties: {
        run_doctor: { type: 'boolean' },
        probe_engine: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_respond_approval',
    description: 'Internal MCP App interactive approval / user-input responder for `on-request` app-server turns.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        request_id: { type: 'string' },
        decision: { type: 'string', enum: ['accept', 'acceptForSession', 'decline', 'answer'] },
        answers: { type: 'object' },
      },
      required: ['request_id'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_native_threads',
    description: 'Internal MCP App local Codex CLI/Desktop session browser (`thread/list` via app-server).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
        search_term: { type: 'string' },
        cwd: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_app_read_native_thread',
    description: 'Internal MCP App local Codex thread reader (`thread/read` via app-server).',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string' },
      },
      required: ['thread_id'],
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
    case 'codex_fork':
      return { data: await startFork(args), withStructured: false };
    case 'codex_review':
      return { data: await startReview(args), withStructured: false };
    case 'codex_steer':
      return { data: await steerJob(args), withStructured: false };
    case 'codex_logs':
      return { data: getJobLogs(args), withStructured: false };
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
        args?.set_default_reasoning_effort !== undefined ||
        args?.set_default_service_tier !== undefined;
      if (hasMutation) {
        updateRoutingSettings({
          reset: args?.reset_defaults === true,
          defaultModel: args?.set_default_model,
          defaultReasoningEffort: args?.set_default_reasoning_effort,
          defaultServiceTier: args?.set_default_service_tier,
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
      if (action === 'approve') {
        return { data: await approveWorkbook(args), withStructured: false };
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
      await probeEngine().catch(() => {});
      const overview = {
        ...getOverviewData(null),
        workbooks: listWorkbooksSummary(),
      };
      return {
        data: {
          panel: 'Codex 终端监控',
          version: SERVER_VERSION,
          engine: overview.engine,
          anchor_dir: overview.anchorDir,
          groups_count: overview.groups.length,
          workbooks_count: overview.workbooks.length,
          running_count: overview.totals.running,
          queued_count: overview.totals.queued,
          total_jobs: overview.totals.total,
        },
        structured: overview,
        withStructured: true,
      };
    }
    case 'codex_info': {
      const engine = await probeEngine({ force: Boolean(args?.refresh) }).catch(() => getEngineStatus());
      const catalog = getModelsCatalog({ includeHidden: false });
      const overview = getOverviewData(null);
      const data = {
        server_version: SERVER_VERSION,
        codex: getCodexInfo({ forceRefresh: Boolean(args?.refresh) }),
        engine,
        ecosystem: getCodexEcosystemSummary(),
        anchor_dir: getAnchorDir(),
        max_concurrency: overview.maxConcurrency,
        active_running: overview.activeRunning,
        queued_count: overview.queuedCount,
        builtin_output_schemas: listBuiltinSchemaNames(),
        effective_defaults: catalog.effective_defaults,
        jobs: listJobsSummary(),
      };
      if (args?.run_doctor === true) {
        data.doctor = runCodexDoctor();
      }
      return {
        data,
        withStructured: false,
      };
    }
    case 'codex_app_overview': {
      if (!getEngineStatus().probed) {
        await probeEngine().catch(() => {});
      }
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
        defaultServiceTier: args?.defaultServiceTier,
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
    case 'codex_app_workbook_decision': {
      const wbId = typeof args?.workbook_id === 'string' ? args.workbook_id.trim() : '';
      if (!wbId) {
        throw new Error('workbook_id is required.');
      }
      const snapshot = await approveWorkbook({
        workbook_id: wbId,
        decision: args?.decision || 'continue',
        note: args?.note,
      });
      return { data: snapshot, structured: snapshot, withStructured: true };
    }
    case 'codex_app_steer_job': {
      const res = await steerJob({
        job_id: args?.job_id,
        session_id: args?.session_id,
        message: args?.message,
      });
      return { data: res, structured: res, withStructured: true };
    }
    case 'codex_app_resume_job': {
      const snapshot = await startResume({
        session_id: args?.session_id,
        prompt: args?.prompt,
        cwd: args?.cwd,
        group: args?.group,
        task_name: args?.task_name,
        wait_seconds: 0,
      });
      return { data: snapshot, structured: snapshot, withStructured: true };
    }
    case 'codex_app_fork_job': {
      const snapshot = await startFork({
        session_id: args?.session_id,
        prompt: args?.prompt,
        cwd: args?.cwd,
        group: args?.group,
        task_name: args?.task_name,
        wait_seconds: 0,
      });
      return { data: snapshot, structured: snapshot, withStructured: true };
    }
    case 'codex_app_review_cwd': {
      const snapshot = await startReview({
        cwd: args?.cwd,
        prompt: args?.prompt,
        group: args?.group || '代码审查',
        uncommitted: true,
        wait_seconds: 0,
      });
      return { data: snapshot, structured: snapshot, withStructured: true };
    }
    case 'codex_app_job_diff': {
      const jobId = typeof args?.job_id === 'string' ? args.job_id.trim() : '';
      if (!jobId) throw new Error('job_id is required.');
      const diffData = getJobDiff(jobId);
      return { data: diffData, structured: diffData, withStructured: true };
    }
    case 'codex_app_read_image': {
      const imgData = readLocalImageForApp(args?.path, args?.job_id || null);
      return { data: imgData, structured: imgData, withStructured: true };
    }
    case 'codex_app_diagnostics': {
      const engine = await probeEngine({ force: args?.probe_engine === true }).catch(() => getEngineStatus());
      const diag = {
        server_version: SERVER_VERSION,
        codex: getCodexInfo(),
        engine,
        ecosystem: getCodexEcosystemSummary(),
        anchor_dir: getAnchorDir(),
        doctor: args?.run_doctor === true ? runCodexDoctor() : null,
      };
      return { data: diag, structured: diag, withStructured: true };
    }
    case 'codex_app_respond_approval': {
      const res = respondToJobApproval(args || {});
      return { data: res, structured: res, withStructured: true };
    }
    case 'codex_app_native_threads': {
      const res = await listNativeCodexThreads(args || {});
      return { data: res, structured: res, withStructured: true };
    }
    case 'codex_app_read_native_thread': {
      const res = await readNativeCodexThread(args || {});
      return { data: res, structured: res, withStructured: true };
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
          version: SERVER_VERSION,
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
              'Antigravity side-pane & sidebar live Codex CLI console and Workbook timeline',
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

let shuttingDown = false;
function gracefulShutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    shutdownAllJobs();
  } catch (err) {
    process.stderr.write(`[codex-executor] Shutdown cleanup error: ${err.message}\n`);
  }
  process.exit(exitCode);
}

rl.on('close', () => gracefulShutdown(0));
process.on('SIGINT', () => gracefulShutdown(0));
process.on('SIGTERM', () => gracefulShutdown(0));

process.on('uncaughtException', (err) => {
  process.stderr.write(`[codex-executor] uncaughtException: ${err.stack || err.message}\n`);
});

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[codex-executor] unhandledRejection: ${String(reason)}\n`);
});
