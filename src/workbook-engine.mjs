import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runVerifyCommand } from './evidence.mjs';
import {
  cancelJob,
  getLiveJobDetail,
  startExec,
  startFork,
  startResume,
  waitForJob,
} from './job-manager.mjs';
import { getRunsDir, writeJsonAtomic } from './ledger.mjs';
import { getRoutingSettings } from './models-catalog.mjs';
import { formatBlockingIssuesForPrompt } from './schemas.mjs';

const MAX_WORKBOOK_INDEX = 100;
const MAX_TEMPLATE_OUTPUT_CHARS = 16_000;
const DEFAULT_MAX_REWORK_ROUNDS = 2;
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const TERMINAL_STEP_STATUSES = new Set(['completed', 'skipped', 'failed', 'cancelled', 'interrupted']);

function getWorkbooksDir() {
  return path.join(getRunsDir(), 'workbooks');
}

function getWorkbookIndexPath() {
  return path.join(getWorkbooksDir(), 'index.json');
}

function getWorkbookFilePath(workbookId) {
  const safeId = path.basename(String(workbookId || '').trim());
  return path.join(getWorkbooksDir(), `${safeId}.json`);
}

function ensureWorkbooksDir() {
  fs.mkdirSync(getWorkbooksDir(), { recursive: true });
}

function loadWorkbookIndex() {
  try {
    const idxPath = getWorkbookIndexPath();
    if (!fs.existsSync(idxPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadWorkbookFromDisk(workbookId) {
  if (!workbookId || typeof workbookId !== 'string') return null;
  const filePath = getWorkbookFilePath(workbookId);
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Extract final PASS / REWORK decision from reviewer text output.
 * Checks the last explicit `VERDICT: ...` directive so earlier hypothetical discussion does not misfire.
 */
export function parseReviewVerdict(text) {
  const src = String(text ?? '');
  const re = /VERDICT\s*[:：]\s*(PASS|REWORK|FAIL|NEEDS_ATTENTION)\b/gi;
  let last = null;
  let m;
  while ((m = re.exec(src)) !== null) {
    last = m[1].toUpperCase();
  }
  if (!last) return 'UNKNOWN';
  if (last === 'PASS') return 'PASS';
  return 'REWORK';
}

function resolveStepVerdict(step) {
  const structuredVerdict = step?.structured_output?.verdict;
  if (typeof structuredVerdict === 'string') {
    const up = structuredVerdict.trim().toUpperCase();
    if (up === 'PASS') return 'PASS';
    if (up === 'REWORK' || up === 'FAIL' || up === 'NEEDS_ATTENTION') return 'REWORK';
  }
  return parseReviewVerdict(step?.last_message || '');
}

function resolveDefaultModels({ implement_model, review_model } = {}) {
  let routing = null;
  try {
    routing = getRoutingSettings();
  } catch {
    routing = null;
  }
  const implModel =
    (typeof implement_model === 'string' && implement_model.trim()) ||
    routing?.defaultModel ||
    routing?.presets?.deep?.model ||
    'gpt-6.3-astra';
  const revModel =
    (typeof review_model === 'string' && review_model.trim()) ||
    routing?.presets?.fast?.model ||
    'gpt-6.3-astra';
  const defaultEffort = routing?.defaultReasoningEffort || 'medium';
  return { implModel, revModel, defaultEffort };
}

function buildStepSummary(step) {
  let previewRaw = '';
  if (step.structured_output?.summary) {
    const issueCount = Array.isArray(step.structured_output.blocking_issues)
      ? step.structured_output.blocking_issues.length
      : Array.isArray(step.structured_output.findings)
        ? step.structured_output.findings.length
        : 0;
    previewRaw = issueCount > 0
      ? `[${issueCount} 项问题] ${step.structured_output.summary}`
      : step.structured_output.summary;
  } else if (step.verify_result) {
    previewRaw = `${step.verify_result.passed ? 'PASS' : 'FAIL'} (${step.verify_result.elapsed_sec}s): ${step.verify_result.command}`;
  } else {
    previewRaw = String(step.last_message || step.skip_reason || step.error || '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  const preview = previewRaw.length > 180 ? `${previewRaw.slice(0, 177)}...` : previewRaw;

  const summary = {
    id: step.id,
    title: step.title,
    role: step.role,
    status: step.status,
    model: step.model || null,
    reasoning_effort: step.reasoning_effort || null,
    sandbox: step.sandbox || 'workspace-write',
    job_id: step.job_id || null,
    session_id: step.session_id || null,
    verdict: step.verdict || null,
    elapsed_sec: step.elapsed_sec ?? 0,
    usage: step.usage || null,
    skip_reason: step.skip_reason || null,
    preview,
    error: step.error || null,
  };

  if (step.verify_cmd) {
    summary.verify_cmd = step.verify_cmd;
  }
  if (step.verify_result) {
    summary.verify_result = step.verify_result;
  }
  if (step.structured_output && typeof step.structured_output === 'object') {
    summary.structured_output = step.structured_output;
  }
  if (Array.isArray(step.changed_files) && step.changed_files.length > 0) {
    summary.changed_files = step.changed_files;
  }
  if (step.require_approval) {
    summary.require_approval = true;
    summary.approved = Boolean(step.approved);
  }
  return summary;
}

function buildWorkbookSummary(wb) {
  const counts = {
    total: wb.steps.length,
    pending: 0,
    running: 0,
    waiting_approval: 0,
    completed: 0,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  };
  for (const s of wb.steps) {
    if (counts[s.status] !== undefined) counts[s.status] += 1;
  }

  const out = {
    workbook_id: wb.workbook_id,
    title: wb.title,
    group: wb.group,
    mode: wb.mode,
    cwd: wb.cwd,
    status: wb.status,
    revision: wb.revision ?? 0,
    created_at_ms: wb.created_at_ms,
    started_at_ms: wb.started_at_ms,
    finished_at_ms: wb.finished_at_ms ?? null,
    elapsed_sec: wb.elapsed_sec ?? 0,
    summary: wb.summary || null,
    final_verdict: wb.final_verdict || null,
    rework_rounds_used: wb.rework_round ?? 0,
    max_rework_rounds: wb.max_rework_rounds ?? 0,
    counts,
    steps: wb.steps.map(buildStepSummary),
  };

  if (wb.status === 'waiting_approval') {
    const waiting = wb.steps.find((s) => s.status === 'waiting_approval');
    if (waiting) {
      out.waiting_step = {
        id: waiting.id,
        title: waiting.title,
        role: waiting.role,
        hint: 'Workbook paused at approval gate. Call codex_workbook({ action: "approve", workbook_id, decision: "continue" | "abort", note? }).',
      };
    }
  }
  if (Array.isArray(wb.remaining_issues) && wb.remaining_issues.length > 0) {
    out.remaining_issues = wb.remaining_issues;
  }
  return out;
}

function serializeWorkbookForDisk(wb) {
  const { donePromise, changeWaiters, approvalWaiter, ...serializable } = wb;
  return serializable;
}

function persistWorkbook(wb) {
  ensureWorkbooksDir();
  writeJsonAtomic(getWorkbookFilePath(wb.workbook_id), serializeWorkbookForDisk(wb));

  const summary = buildWorkbookSummary(wb);
  const existing = loadWorkbookIndex().filter((x) => x && x.workbook_id !== wb.workbook_id);
  existing.push(summary);
  existing.sort((a, b) => (b.started_at_ms ?? b.created_at_ms ?? 0) - (a.started_at_ms ?? a.created_at_ms ?? 0));
  if (existing.length > MAX_WORKBOOK_INDEX) {
    existing.length = MAX_WORKBOOK_INDEX;
  }
  writeJsonAtomic(getWorkbookIndexPath(), existing);
}

function normalizeCustomStep(raw, idx) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Workbook step[${idx}] must be an object.`);
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `step-${idx + 1}`;
  const title =
    typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `0${idx + 1} · ${id}`;
  const role = typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : 'implement';
  const verifyCmd = typeof raw.verify_cmd === 'string' && raw.verify_cmd.trim() ? raw.verify_cmd.trim() : null;
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';

  if (role === 'gate') {
    if (!verifyCmd) {
      throw new Error(`Workbook gate step "${id}" requires a non-empty verify_cmd.`);
    }
  } else if (!prompt) {
    throw new Error(`Workbook step "${id}" requires a non-empty prompt.`);
  }

  return {
    id,
    title,
    role,
    model: raw.model || null,
    reasoning_effort: raw.reasoning_effort || null,
    preset: raw.preset || null,
    sandbox:
      raw.sandbox ||
      (role === 'review' || role === 'audit' || role === 'verify' || role === 'synthesize' || role === 'gate'
        ? 'read-only'
        : 'workspace-write'),
    depends_on: Array.isArray(raw.depends_on) ? [...raw.depends_on] : [],
    resume_from_step: raw.resume_from_step || null,
    fork_from_step: raw.fork_from_step || null,
    output_schema: raw.output_schema || null,
    verify_cmd: verifyCmd,
    timeout_seconds: raw.timeout_seconds ?? null,
    require_approval: raw.require_approval === true,
    condition: raw.condition || null,
    prompt,
  };
}

function makeStepRuntimeState(spec) {
  return {
    ...spec,
    status: 'pending',
    approved: false,
    approval_note: null,
    job_id: null,
    session_id: null,
    verdict: null,
    structured_output: null,
    changed_files: [],
    git_diff_stat: '',
    verify_result: null,
    started_at_ms: null,
    finished_at_ms: null,
    elapsed_sec: 0,
    usage: null,
    last_message: '',
    skip_reason: null,
    error: null,
  };
}

function buildReviewStepPrompt({ safeGoal, implStepId, gateStepId, recheckGateStepId, useOutputSchema }) {
  const parts = [
    '你是独立的【跨模型对抗审查官】。另一位工程师刚刚完成了以下任务，请你只读检查代码并用严格边界条件、对抗反例和测试实测去挑战它的实现（禁止修改仓库文件，如运行临时测试脚本请放在临时目录或只读命令行中执行）。',
    `原始需求：\n${safeGoal}`,
    `客观文件改动清单：\n{{step.${implStepId}.files}}`,
    `客观 Git Diff 统计：\n{{step.${implStepId}.diff}}`,
  ];
  if (gateStepId) {
    parts.push(`确定性测试门禁初检结果：\n{{step.${gateStepId}.verify}}`);
  }
  if (recheckGateStepId) {
    parts.push(`快速修复后门禁复验结果（如初检已过则为未执行）：\n{{step.${recheckGateStepId}.verify}}`);
  }
  parts.push(
    `实施者汇报：\n{{step.${implStepId}.output}}`,
    '审查要求：',
    '1. 逐项核对需求边界、并发/重入/ABA/异常恢复/错误传播/输入校验是否存在漏网之鱼。',
    '2. 亲手运行既有测试及你设计的反例验证，给出真实复现证据。',
    useOutputSchema
      ? '3. 请严格按指定的 JSON Schema 返回结构化结果：`verdict` 为 `"PASS"` 或 `"REWORK"`，所有阻断性缺陷写入 `blocking_issues`（附带准确文件、符号、复现证据与修复建议）。'
      : '3. 如果发现任何实质缺陷，详细列出问题清单与复现方式，并在最后一行严格输出 `VERDICT: REWORK`；否则输出 `VERDICT: PASS`。'
  );
  return parts.join('\n\n');
}

function buildDynamicReworkRoundSteps({
  round,
  prevReviewStepId,
  baseImplStepId,
  implModel,
  revModel,
  verifyCmd,
  useOutputSchema,
  approvalGate,
}) {
  const reworkId = `rework-r${round}`;
  const verifyId = `verify-r${round}`;
  const gateId = verifyCmd ? `gate-r${round}` : null;

  const reworkStep = makeStepRuntimeState({
    id: reworkId,
    title: `0${round * 2 + 1} · 第 ${round} 轮原会话返工`,
    role: 'rework',
    model: implModel,
    reasoning_effort: 'medium',
    preset: null,
    sandbox: 'workspace-write',
    depends_on: [prevReviewStepId],
    resume_from_step: baseImplStepId,
    fork_from_step: null,
    output_schema: null,
    verify_cmd: null,
    require_approval: approvalGate === 'before_rework',
    condition: { step_id: prevReviewStepId, verdict: 'REWORK' },
    prompt: [
      `跨模型对抗审查（第 ${round} 轮）仍发现以下未闭环问题，请逐条彻底修复并补充永久回归测试：`,
      `{{step.${prevReviewStepId}.issues}}`,
      '要求：修复后运行全部相关测试并确认 100% 通过，汇报每个缺陷的修改位置与最终实测结果。',
    ].join('\n\n'),
  });

  const steps = [reworkStep];

  if (gateId) {
    steps.push(
      makeStepRuntimeState({
        id: gateId,
        title: `0${round * 2 + 1}b · 第 ${round} 轮测试门禁`,
        role: 'gate',
        model: null,
        reasoning_effort: null,
        preset: null,
        sandbox: 'read-only',
        depends_on: [reworkId],
        resume_from_step: null,
        fork_from_step: null,
        output_schema: null,
        verify_cmd: verifyCmd,
        require_approval: false,
        condition: { step_id: reworkId, status: 'completed' },
        prompt: '',
      })
    );
  }

  const verifyDep = gateId || reworkId;
  const verifyPromptParts = [
    `工程师已完成第 ${round} 轮定点返工，请进行独立只读复核验收：确认上一轮提出的每一条问题均已真正修复、回归测试真实通过、且未引入新回归。`,
    `上一轮审查意见：\n{{step.${prevReviewStepId}.issues}}`,
    `本轮改动文件：\n{{step.${reworkId}.files}}`,
    `本轮 Git Diff：\n{{step.${reworkId}.diff}}`,
  ];
  if (gateId) {
    verifyPromptParts.push(`确定性测试门禁结果：\n{{step.${gateId}.verify}}`);
  }
  verifyPromptParts.push(
    `返工汇报：\n{{step.${reworkId}.output}}`,
    useOutputSchema
      ? '请严格按 JSON Schema 输出最终结论（`verdict: "PASS" | "REWORK"` 及任何未解决的 `blocking_issues`）。'
      : '请在输出最后一行严格标注 `VERDICT: PASS` 或 `VERDICT: REWORK`。'
  );

  steps.push(
    makeStepRuntimeState({
      id: verifyId,
      title: `0${round * 2 + 2} · 第 ${round} 轮复核验收`,
      role: 'verify',
      model: revModel,
      reasoning_effort: 'medium',
      preset: null,
      sandbox: 'read-only',
      depends_on: [verifyDep],
      resume_from_step: null,
      fork_from_step: null,
      output_schema: useOutputSchema ? 'review_verdict' : null,
      verify_cmd: null,
      require_approval: false,
      condition: { step_id: reworkId, status: 'completed' },
      prompt: verifyPromptParts.join('\n\n'),
    })
  );

  return steps;
}

/**
 * Build a declarative DAG step plan for built-in autonomous collaboration modes or custom steps.
 */
export function buildWorkbookPlan({
  title,
  goal,
  cwd,
  mode = 'implement_review_loop',
  steps,
  implement_model,
  review_model,
  verify_cmd,
  use_output_schema = true,
  approval_gate = null,
} = {}) {
  const safeGoal = String(goal || '').trim();
  const safeCwd = String(cwd || '').trim();
  const verifyCmd = typeof verify_cmd === 'string' && verify_cmd.trim() ? verify_cmd.trim() : null;
  const useOutputSchema = use_output_schema !== false;
  const { implModel, revModel, defaultEffort } = resolveDefaultModels({ implement_model, review_model });

  if (mode === 'custom') {
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error('mode="custom" requires a non-empty steps array.');
    }
    return steps.map(normalizeCustomStep);
  }

  if (!safeGoal) {
    throw new Error(`mode="${mode}" requires a non-empty goal.`);
  }

  if (mode === 'dual_audit') {
    return [
      {
        id: 'step-1',
        title: '01 · 安全与并发专项审计',
        role: 'audit',
        model: revModel,
        reasoning_effort: defaultEffort,
        preset: null,
        sandbox: 'read-only',
        depends_on: [],
        resume_from_step: null,
        fork_from_step: null,
        output_schema: null,
        verify_cmd: null,
        require_approval: false,
        condition: null,
        prompt: [
          `你担任独立【安全与并发审计官】，请在只读沙箱中审查目标目录（${safeCwd || '当前工作区'}）。`,
          `审计目标：\n${safeGoal}`,
          '要求：',
          '1. 重点排查输入边界、路径/权限校验、并发竞态、定时溢出、资源泄漏与异常吞没问题。',
          '2. 对每条发现给出具体文件路径、符号名、触发路径，并尽量用只读 Node/CLI 脚本实证复现，严禁编造结论。',
          '3. 输出结构清晰的缺陷清单与复现证据。',
        ].join('\n\n'),
      },
      {
        id: 'step-2',
        title: '02 · 状态机与边界专项审计',
        role: 'audit',
        model: implModel,
        reasoning_effort: defaultEffort,
        preset: null,
        sandbox: 'read-only',
        depends_on: [],
        resume_from_step: null,
        fork_from_step: null,
        output_schema: null,
        verify_cmd: null,
        require_approval: false,
        condition: null,
        prompt: [
          `你担任独立【状态机与逻辑边界审计官】，请在只读沙箱中审查目标目录（${safeCwd || '当前工作区'}）。`,
          `审计目标：\n${safeGoal}`,
          '要求：',
          '1. 重点排查状态流转一致性、持久化恢复、边界值（空值/零值/极限超时）、协议兼容性与测试覆盖缺口。',
          '2. 对每条发现给出真实代码证据或沙箱测试复现，严禁未读代码猜测。',
          '3. 输出结构清晰的缺陷与覆盖率报告。',
        ].join('\n\n'),
      },
      {
        id: 'step-3',
        title: '03 · 去重汇总与优先级报告',
        role: 'synthesize',
        model: revModel,
        reasoning_effort: 'medium',
        preset: null,
        sandbox: 'read-only',
        depends_on: ['step-1', 'step-2'],
        resume_from_step: null,
        fork_from_step: null,
        output_schema: useOutputSchema ? 'audit_report' : null,
        verify_cmd: null,
        require_approval: false,
        condition: null,
        prompt: [
          '请作为汇总主审，对照最初目标对双线并发审计报告进行去重、核实并输出最终优先级行动清单。',
          `原始目标：\n${safeGoal}`,
          `--- 审计组 01（${revModel} · 安全与并发）输出 ---\n{{step.step-1.output}}`,
          `--- 审计组 02（${implModel} · 状态机与边界）输出 ---\n{{step.step-2.output}}`,
          useOutputSchema
            ? '请严格按 JSON Schema 输出去重后的 `findings`（含 P0/P1/P2 分级与建议修复顺序）和 `verdict`（`"PASS"` 表示无阻断问题，`"REWORK"` 表示存在需修复缺陷）。'
            : '请输出去重后的 P0 / P1 / P2 缺陷分级报告、建议修复顺序与验证方案，并在末尾明确标注 `VERDICT: PASS`（无阻断问题）或 `VERDICT: REWORK`（存在需修复缺陷）。',
        ].join('\n\n'),
      },
    ];
  }

  if (mode !== 'implement_review_loop') {
    throw new Error(`Unsupported workbook mode: ${mode}`);
  }

  const label = title ? `任务「${title}」` : '当前任务';
  const plan = [
    {
      id: 'step-1',
      title: '01 · 核心实现与自测',
      role: 'implement',
      model: implModel,
      reasoning_effort: defaultEffort,
      preset: null,
      sandbox: 'workspace-write',
      depends_on: [],
      resume_from_step: null,
      fork_from_step: null,
      output_schema: null,
      verify_cmd: null,
      require_approval: false,
      condition: null,
      prompt: [
        `请完成${label}的代码落地与充分自测（工作目录：${safeCwd || '当前工作区'}）。`,
        `需求规格：\n${safeGoal}`,
        verifyCmd ? `客观验收命令：\`${verifyCmd}\`` : null,
        '要求：',
        '1. 先阅读相关既有文件，确保遵循现有代码风格与约束。',
        '2. 写出清晰健壮的实现，并同步补充或运行自动化测试验证主流程与核心边界。',
        '3. 最终总结修改的文件清单、实现要点和实际运行的测试结果（只写实测结果）。',
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
  ];

  let reviewDependsOn = ['step-1'];
  let reviewGateStepId = null;

  if (verifyCmd) {
    plan.push(
      {
        id: 'gate-1',
        title: '01b · 确定性测试门禁',
        role: 'gate',
        model: null,
        reasoning_effort: null,
        preset: null,
        sandbox: 'read-only',
        depends_on: ['step-1'],
        resume_from_step: null,
        fork_from_step: null,
        output_schema: null,
        verify_cmd: verifyCmd,
        require_approval: false,
        condition: { step_id: 'step-1', status: 'completed' },
        prompt: '',
      },
      {
        id: 'autofix-1',
        title: '01c · 测试失败快速修复',
        role: 'rework',
        model: implModel,
        reasoning_effort: defaultEffort,
        preset: null,
        sandbox: 'workspace-write',
        depends_on: ['gate-1'],
        resume_from_step: 'step-1',
        fork_from_step: null,
        output_schema: null,
        verify_cmd: null,
        require_approval: false,
        condition: { step_id: 'gate-1', verdict: 'REWORK' },
        prompt: [
          `确定性测试门禁 \`${verifyCmd}\` 执行失败，请先直接修复报错并确保该验收命令 100% 通过（无需等待审查官）：`,
          '{{step.gate-1.verify}}',
        ].join('\n\n'),
      },
      {
        id: 'gate-1-recheck',
        title: '01d · 快速修复后门禁复验',
        role: 'gate',
        model: null,
        reasoning_effort: null,
        preset: null,
        sandbox: 'read-only',
        depends_on: ['autofix-1'],
        resume_from_step: null,
        fork_from_step: null,
        output_schema: null,
        verify_cmd: verifyCmd,
        require_approval: false,
        condition: { step_id: 'autofix-1', status: 'completed' },
        prompt: '',
      }
    );
    reviewDependsOn = ['gate-1', 'autofix-1', 'gate-1-recheck'];
    reviewGateStepId = 'gate-1';
  }

  plan.push(
    {
      id: 'step-2',
      title: '02 · 跨模型对抗审查',
      role: 'review',
      model: revModel,
      reasoning_effort: defaultEffort,
      preset: null,
      sandbox: 'read-only',
      depends_on: reviewDependsOn,
      resume_from_step: null,
      fork_from_step: null,
      output_schema: useOutputSchema ? 'review_verdict' : null,
      verify_cmd: null,
      require_approval: approval_gate === 'before_review',
      condition: { step_id: 'step-1', status: 'completed' },
      prompt: buildReviewStepPrompt({
        safeGoal,
        implStepId: 'step-1',
        gateStepId: reviewGateStepId,
        recheckGateStepId: reviewGateStepId ? 'gate-1-recheck' : null,
        useOutputSchema,
      }),
    },
    {
      id: 'step-3',
      title: '03 · 原会话定点返工',
      role: 'rework',
      model: implModel,
      reasoning_effort: defaultEffort,
      preset: null,
      sandbox: 'workspace-write',
      depends_on: ['step-2'],
      resume_from_step: 'step-1',
      fork_from_step: null,
      output_schema: null,
      verify_cmd: null,
      require_approval: approval_gate === 'before_rework',
      condition: { step_id: 'step-2', verdict: 'REWORK' },
      prompt: [
        '独立对抗审查官对你上一轮的实现提出了以下缺陷报告，请逐条修复所有真实问题，并为每个问题补充永久回归测试确保不再复发：',
        '{{step.step-2.issues}}',
        '要求：修复后运行全部相关测试并确认 100% 通过，汇报每个缺陷的修改位置与最终测试通过数。',
      ].join('\n\n'),
    }
  );

  let verifyDep = ['step-3'];
  let reworkGateId = null;
  if (verifyCmd) {
    reworkGateId = 'gate-2';
    plan.push({
      id: reworkGateId,
      title: '03b · 返工后测试门禁',
      role: 'gate',
      model: null,
      reasoning_effort: null,
      preset: null,
      sandbox: 'read-only',
      depends_on: ['step-3'],
      resume_from_step: null,
      fork_from_step: null,
      output_schema: null,
      verify_cmd: verifyCmd,
      require_approval: false,
      condition: { step_id: 'step-3', status: 'completed' },
      prompt: '',
    });
    verifyDep = [reworkGateId];
  }

  const verifyPromptParts = [
    '工程师已完成定点返工，请再次进行只读复核验收：确认上一轮提出的每一条问题均已真正修复、回归测试真实通过、且未引入新回归。',
    '上一轮审查意见：\n{{step.step-2.issues}}',
    '返工改动文件：\n{{step.step-3.files}}',
    '返工 Git Diff：\n{{step.step-3.diff}}',
  ];
  if (reworkGateId) {
    verifyPromptParts.push(`返工后确定性测试门禁结果：\n{{step.${reworkGateId}.verify}}`);
  }
  verifyPromptParts.push(
    '返工汇报：\n{{step.step-3.output}}',
    useOutputSchema
      ? '请严格按 JSON Schema 输出复核结果（`verdict: "PASS" | "REWORK"` 及任何残留 `blocking_issues`）。'
      : '请在输出最后一行严格标注 `VERDICT: PASS` 或 `VERDICT: REWORK`。'
  );

  plan.push({
    id: 'step-4',
    title: '04 · 复核验收',
    role: 'verify',
    model: revModel,
    reasoning_effort: 'medium',
    preset: null,
    sandbox: 'read-only',
    depends_on: verifyDep,
    resume_from_step: null,
    fork_from_step: null,
    output_schema: useOutputSchema ? 'review_verdict' : null,
    verify_cmd: null,
    require_approval: false,
    condition: { step_id: 'step-3', status: 'completed' },
    prompt: verifyPromptParts.join('\n\n'),
  });

  return plan;
}

function truncateForTemplate(text, maxChars = MAX_TEMPLATE_OUTPUT_CHARS) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  return `${str.slice(0, maxChars)}\n\n... [truncated ${str.length - maxChars} chars]`;
}

function formatVerifyResultText(vr) {
  if (!vr) return '（未执行确定性门禁）';
  const lines = [
    `- 命令：\`${vr.command}\``,
    `- 结果：${vr.passed ? 'PASS' : 'FAIL'} (exit=${vr.exit_code ?? (vr.timed_out ? 'TIMEOUT' : 'null')}, elapsed=${vr.elapsed_sec}s)`,
  ];
  if (vr.stdout_tail) lines.push(`- stdout tail:\n\`\`\`\n${vr.stdout_tail}\n\`\`\``);
  if (vr.stderr_tail) lines.push(`- stderr tail:\n\`\`\`\n${vr.stderr_tail}\n\`\`\``);
  return lines.join('\n');
}

export function resolvePromptTemplates(template, stepsById) {
  return String(template || '').replace(
    /\{\{step\.([A-Za-z0-9_.-]+)\.(output|diff|files|issues|verify)\}\}/g,
    (_, depId, field) => {
      const dep = stepsById.get(depId);
      if (!dep) return '';
      if (field === 'output') {
        return truncateForTemplate(dep.last_message || dep.error || dep.skip_reason || '');
      }
      if (field === 'diff') {
        return dep.git_diff_stat || '（无 Git Diff 统计或非 Git 仓库）';
      }
      if (field === 'files') {
        return Array.isArray(dep.changed_files) && dep.changed_files.length > 0
          ? dep.changed_files.map((f) => `- ${f}`).join('\n')
          : '（未检测到显式文件改动）';
      }
      if (field === 'issues') {
        return formatBlockingIssuesForPrompt(dep.structured_output, dep.last_message || '');
      }
      if (field === 'verify') {
        return formatVerifyResultText(dep.verify_result);
      }
      return '';
    }
  );
}

function evaluateStepCondition(step, stepsById) {
  // Check dependencies: allow skipped optional gates/autofixes if explicit condition targets a different completed step.
  for (const depId of step.depends_on || []) {
    const dep = stepsById.get(depId);
    if (!dep) {
      return { run: false, reason: `缺少依赖步骤 ${depId}` };
    }
    if (
      (dep.status === 'failed' || dep.status === 'cancelled' || dep.status === 'interrupted') &&
      (!step.condition || step.condition.step_id !== depId || !step.condition.status)
    ) {
      return { run: false, reason: `前置步骤「${dep.title}」未完成 (${dep.status})` };
    }
    if (dep.status === 'skipped') {
      const explicitOtherCompleted =
        step.condition &&
        step.condition.step_id &&
        step.condition.step_id !== depId &&
        stepsById.get(step.condition.step_id)?.status === 'completed';
      if (!explicitOtherCompleted && (!step.condition || step.condition.step_id !== depId)) {
        return { run: false, reason: '前置步骤已跳过，无需执行' };
      }
    }
  }

  if (!step.condition) return { run: true, reason: null };

  const target = stepsById.get(step.condition.step_id);
  if (!target) {
    return { run: false, reason: `条件步骤 ${step.condition.step_id} 不存在` };
  }
  if (step.condition.status && target.status !== step.condition.status) {
    return { run: false, reason: `条件未满足（${target.title} 状态为 ${target.status}）` };
  }
  if (step.condition.verdict) {
    const actualVerdict = target.verdict || resolveStepVerdict(target);
    if (actualVerdict !== step.condition.verdict) {
      if (step.condition.verdict === 'REWORK' && actualVerdict !== 'REWORK') {
        return {
          run: false,
          reason: target.role === 'gate' ? '确定性测试门禁一次性通过，无需修复' : '对抗审查一次性通过，无需返工',
        };
      }
      return { run: false, reason: `前置结论为 ${actualVerdict}，已跳过` };
    }
  }
  return { run: true, reason: null };
}

/**
 * Factory allowing dependency injection for offline unit tests while defaulting to live job-manager.
 */
export function createWorkbookEngine(customDeps = null) {
  const deps = {
    startExec,
    startResume,
    startFork,
    waitForJob,
    cancelJob,
    getLiveJobDetail,
    runVerifyCommand,
    ...customDeps,
  };

  const workbooks = new Map();

  function getWorkbookRecord(workbookId) {
    return workbooks.get(workbookId) || loadWorkbookFromDisk(workbookId);
  }

  function notifyChange(wb) {
    wb.revision = (wb.revision ?? 0) + 1;
    persistWorkbook(wb);
    if (wb.changeWaiters) {
      for (const resolve of wb.changeWaiters) {
        try {
          resolve();
        } catch {}
      }
      wb.changeWaiters.clear();
    }
  }

  function waitForRevisionChange(wb, timeoutMs) {
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer !== null) clearTimeout(timer);
        wb.changeWaiters?.delete(done);
        resolve();
      };
      wb.changeWaiters?.add(done);
      timer = setTimeout(done, timeoutMs);
    });
  }

  async function runSingleStep(wb, step, stepsById) {
    if (wb.cancelRequested) {
      step.status = 'cancelled';
      step.finished_at_ms = Date.now();
      notifyChange(wb);
      return;
    }

    step.status = 'running';
    step.started_at_ms = Date.now();

    // Deterministic Gate step (0 LLM tokens!)
    if (step.role === 'gate') {
      notifyChange(wb);
      try {
        const vr = await deps.runVerifyCommand(step.verify_cmd, wb.cwd, {
          timeoutSeconds: step.timeout_seconds ?? 120,
        });
        step.finished_at_ms = Date.now();
        step.elapsed_sec = vr.elapsed_sec ?? Number(((step.finished_at_ms - step.started_at_ms) / 1000).toFixed(2));
        step.verify_result = vr;
        step.verdict = vr.passed ? 'PASS' : 'REWORK';
        step.last_message = formatVerifyResultText(vr);
        step.status = wb.cancelRequested ? 'cancelled' : 'completed';
      } catch (err) {
        step.finished_at_ms = Date.now();
        step.elapsed_sec = Number(((step.finished_at_ms - step.started_at_ms) / 1000).toFixed(2));
        step.status = wb.cancelRequested ? 'cancelled' : 'failed';
        step.error = err.message || String(err);
      }
      notifyChange(wb);
      return;
    }

    let resolvedPrompt = resolvePromptTemplates(step.prompt, stepsById);
    if (step.approval_note) {
      resolvedPrompt = `${resolvedPrompt}\n\n[大脑/用户审批补充指示]\n${step.approval_note}`;
    }
    step.resolved_prompt = resolvedPrompt;
    notifyChange(wb);

    try {
      const resumeSource = step.resume_from_step ? stepsById.get(step.resume_from_step) : null;
      const forkSource = step.fork_from_step ? stepsById.get(step.fork_from_step) : null;
      let startSnap;

      if (resumeSource?.session_id) {
        startSnap = await deps.startResume({
          session_id: resumeSource.session_id,
          prompt: resolvedPrompt,
          cwd: wb.cwd,
          group: wb.group,
          task_name: step.title,
          model: step.model || undefined,
          reasoning_effort: step.reasoning_effort || undefined,
          preset: step.preset || undefined,
          output_schema: step.output_schema || undefined,
          use_anchor_project: wb.use_anchor_project,
          wait_seconds: 0,
        });
      } else if (forkSource?.session_id) {
        startSnap = await deps.startFork({
          session_id: forkSource.session_id,
          prompt: resolvedPrompt,
          cwd: wb.cwd,
          group: wb.group,
          task_name: step.title,
          sandbox: step.sandbox || 'workspace-write',
          model: step.model || undefined,
          reasoning_effort: step.reasoning_effort || undefined,
          preset: step.preset || undefined,
          output_schema: step.output_schema || undefined,
          use_anchor_project: wb.use_anchor_project,
          wait_seconds: 0,
        });
      } else {
        startSnap = await deps.startExec({
          prompt: resolvedPrompt,
          cwd: wb.cwd,
          group: wb.group,
          task_name: step.title,
          sandbox: step.sandbox || 'workspace-write',
          model: step.model || undefined,
          reasoning_effort: step.reasoning_effort || undefined,
          preset: step.preset || undefined,
          output_schema: step.output_schema || undefined,
          use_anchor_project: wb.use_anchor_project,
          wait_seconds: 0,
        });
      }

      step.job_id = startSnap.job_id;
      step.session_id = startSnap.session_id || step.session_id || null;
      step.model = startSnap.model || step.model || null;
      step.reasoning_effort = startSnap.reasoning_effort || step.reasoning_effort || null;
      notifyChange(wb);

      if (wb.cancelRequested && step.job_id) {
        await deps.cancelJob({ job_id: step.job_id }).catch(() => {});
      }

      let snap = startSnap;
      while (!TERMINAL_JOB_STATUSES.has(snap.status)) {
        if (wb.cancelRequested && step.job_id) {
          await deps.cancelJob({ job_id: step.job_id }).catch(() => {});
        }
        snap = await deps.waitForJob(step.job_id, 600);
      }

      step.finished_at_ms = Date.now();
      step.elapsed_sec =
        snap.elapsed_sec ?? Number(((step.finished_at_ms - step.started_at_ms) / 1000).toFixed(2));
      step.session_id = snap.session_id || step.session_id || null;
      step.last_message = snap.last_message || '';
      step.structured_output = snap.structured_output || null;
      step.changed_files = Array.isArray(snap.changed_files) ? snap.changed_files : [];
      step.git_diff_stat = snap.git_diff_stat || '';
      step.verify_result = snap.verify_result || null;
      step.usage = snap.usage || null;
      step.error = snap.error || null;

      if (wb.cancelRequested || snap.status === 'cancelled') {
        step.status = 'cancelled';
      } else if (snap.status === 'completed') {
        step.status = 'completed';
        if (step.role === 'review' || step.role === 'verify' || step.role === 'synthesize') {
          step.verdict = resolveStepVerdict(step);
        }
      } else {
        step.status = snap.status || 'failed';
      }
    } catch (err) {
      step.finished_at_ms = Date.now();
      step.elapsed_sec = Number(((step.finished_at_ms - step.started_at_ms) / 1000).toFixed(2));
      step.status = wb.cancelRequested ? 'cancelled' : 'failed';
      step.error = err.message || String(err);
    }

    notifyChange(wb);
  }

  function maybeExpandNextReworkRound(wb, finishedStep, stepsById) {
    if (wb.mode !== 'implement_review_loop' || wb.cancelRequested) return;
    if (finishedStep.role !== 'verify' || finishedStep.status !== 'completed') return;

    // Count completed rework rounds (step-3 counts as round 1, rework-r2 counts as round 2, etc.)
    if (finishedStep.verdict !== 'REWORK') return;
    if (wb.rework_round >= wb.max_rework_rounds) return;

    const nextRound = wb.rework_round + 1;
    wb.rework_round = nextRound;
    const newSteps = buildDynamicReworkRoundSteps({
      round: nextRound,
      prevReviewStepId: finishedStep.id,
      baseImplStepId: 'step-1',
      implModel: wb._impl_model,
      revModel: wb._rev_model,
      verifyCmd: wb.verify_cmd,
      useOutputSchema: wb.use_output_schema,
      approvalGate: wb.approval_gate,
    });
    for (const s of newSteps) {
      wb.steps.push(s);
      stepsById.set(s.id, s);
    }
    notifyChange(wb);
  }

  async function executeWorkbookDag(wb) {
    const stepsById = new Map(wb.steps.map((s) => [s.id, s]));
    const inFlight = new Map(); // stepId -> Promise

    function scheduleReadySteps() {
      let progressed = true;
      while (progressed && !wb.cancelRequested) {
        progressed = false;
        for (const step of wb.steps) {
          if (step.status !== 'pending') continue;
          const depsDone = (step.depends_on || []).every((depId) => {
            const dep = stepsById.get(depId);
            return dep && TERMINAL_STEP_STATUSES.has(dep.status);
          });
          if (!depsDone) continue;

          // If max_rework_rounds === 0, skip initial rework step-3 cleanly.
          if (wb.mode === 'implement_review_loop' && step.id === 'step-3' && wb.max_rework_rounds === 0) {
            step.status = 'skipped';
            step.skip_reason = 'max_rework_rounds=0，已跳过自动返工';
            step.finished_at_ms = Date.now();
            notifyChange(wb);
            progressed = true;
            continue;
          }

          const cond = evaluateStepCondition(step, stepsById);
          if (!cond.run) {
            step.status = 'skipped';
            step.skip_reason = cond.reason || '已跳过';
            step.finished_at_ms = Date.now();
            notifyChange(wb);
            progressed = true;
            continue;
          }

          if (step.require_approval && !step.approved) {
            step.status = 'waiting_approval';
            wb.status = 'waiting_approval';
            notifyChange(wb);
            continue;
          }

          if (wb.mode === 'implement_review_loop' && step.id === 'step-3' && wb.rework_round < 1) {
            wb.rework_round = 1;
          }

          const p = runSingleStep(wb, step, stepsById)
            .then(() => {
              maybeExpandNextReworkRound(wb, step, stepsById);
            })
            .finally(() => {
              inFlight.delete(step.id);
            });
          inFlight.set(step.id, p);
          progressed = true;
        }
      }
    }

    try {
      while (!wb.cancelRequested) {
        scheduleReadySteps();

        if (inFlight.size > 0) {
          // Event-driven: wake immediately when ANY single step finishes!
          await Promise.race(inFlight.values());
          continue;
        }

        const waitingStep = wb.steps.find((s) => s.status === 'waiting_approval');
        if (waitingStep && !wb.cancelRequested) {
          wb.status = 'waiting_approval';
          notifyChange(wb);
          await new Promise((resolve) => {
            wb.approvalWaiter = resolve;
          });
          wb.approvalWaiter = null;
          if (!wb.cancelRequested) {
            wb.status = 'running';
            notifyChange(wb);
          }
          continue;
        }

        break;
      }

      if (wb.cancelRequested) {
        for (const step of wb.steps) {
          if (step.status === 'pending' || step.status === 'waiting_approval') {
            step.status = 'cancelled';
            step.skip_reason = 'Workbook 已中止';
            step.finished_at_ms = Date.now();
          }
        }
        wb.status = 'cancelled';
      } else {
        const failedStep = wb.steps.find(
          (s) => s.status === 'failed' || s.status === 'interrupted'
        );
        const cancelledStep = wb.steps.find((s) => s.status === 'cancelled');

        const reviewSteps = wb.steps.filter(
          (s) => (s.role === 'review' || s.role === 'verify' || s.role === 'synthesize') && s.verdict
        );
        const lastReview = reviewSteps.length > 0 ? reviewSteps[reviewSteps.length - 1] : null;
        wb.final_verdict = lastReview ? lastReview.verdict : null;

        if (failedStep) {
          wb.status = 'failed';
        } else if (cancelledStep) {
          wb.status = 'cancelled';
        } else if (
          wb.mode === 'implement_review_loop' &&
          lastReview &&
          lastReview.verdict !== 'PASS'
        ) {
          // Honest terminal state: rework rounds exhausted or review did not pass -> never fake green!
          wb.status = 'needs_attention';
          wb.remaining_issues = Array.isArray(lastReview.structured_output?.blocking_issues)
            ? lastReview.structured_output.blocking_issues
            : [];
        } else {
          wb.status = 'completed';
        }
      }
    } catch (err) {
      wb.status = 'failed';
      wb.error = err.message || String(err);
    }

    wb.finished_at_ms = Date.now();
    wb.elapsed_sec = Number(((wb.finished_at_ms - wb.started_at_ms) / 1000).toFixed(2));

    const completedCount = wb.steps.filter((s) => s.status === 'completed').length;
    const skippedCount = wb.steps.filter((s) => s.status === 'skipped').length;
    wb.summary = [
      `${completedCount}/${wb.steps.length} 步已执行`,
      skippedCount > 0 ? `${skippedCount} 步跳过` : null,
      wb.final_verdict ? `最终审查: ${wb.final_verdict}` : null,
      wb.status === 'needs_attention' ? '需大脑介入' : null,
    ]
      .filter(Boolean)
      .join(' · ');

    notifyChange(wb);
  }

  async function startWorkbook(params = {}) {
    const cwd = typeof params.cwd === 'string' ? params.cwd.trim() : '';
    if (!cwd || !fs.existsSync(cwd)) {
      throw new Error(`Invalid cwd: "${params.cwd || ''}" does not exist.`);
    }

    const mode = params.mode || 'implement_review_loop';
    const rawGoal = typeof params.goal === 'string' ? params.goal.trim() : '';
    const title =
      typeof params.title === 'string' && params.title.trim()
        ? params.title.trim()
        : rawGoal
          ? rawGoal.replace(/\s+/g, ' ').slice(0, 48)
          : `Workbook ${new Date().toLocaleTimeString()}`;

    const verifyCmd =
      typeof params.verify_cmd === 'string' && params.verify_cmd.trim()
        ? params.verify_cmd.trim()
        : null;
    const useOutputSchema = params.use_output_schema !== false;
    const approvalGate =
      typeof params.approval_gate === 'string' && params.approval_gate.trim()
        ? params.approval_gate.trim()
        : null;
    const rawMaxRounds = Number(params.max_rework_rounds ?? DEFAULT_MAX_REWORK_ROUNDS);
    const maxReworkRounds = Number.isFinite(rawMaxRounds)
      ? Math.min(Math.max(Math.floor(rawMaxRounds), 0), 3)
      : DEFAULT_MAX_REWORK_ROUNDS;

    const { implModel, revModel } = resolveDefaultModels({
      implement_model: params.implement_model,
      review_model: params.review_model,
    });

    const planSteps = buildWorkbookPlan({
      title,
      goal: rawGoal,
      cwd,
      mode,
      steps: params.steps,
      implement_model: implModel,
      review_model: revModel,
      verify_cmd: verifyCmd,
      use_output_schema: useOutputSchema,
      approval_gate: approvalGate,
    });

    const workbookId = `wb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const group =
      typeof params.group === 'string' && params.group.trim()
        ? params.group.trim()
        : `WB · ${title}`;

    const defaultAnchor = String(process.env.CODEX_DEFAULT_ANCHOR_CWD || '').trim().toLowerCase() === 'true';
    const useAnchorProject =
      params.use_anchor_project !== undefined ? Boolean(params.use_anchor_project) : defaultAnchor;

    const now = Date.now();
    const wb = {
      workbook_id: workbookId,
      title,
      group,
      goal: rawGoal,
      cwd: path.resolve(cwd),
      mode,
      use_anchor_project: useAnchorProject,
      verify_cmd: verifyCmd,
      use_output_schema: useOutputSchema,
      approval_gate: approvalGate,
      max_rework_rounds: maxReworkRounds,
      rework_round: 0,
      _impl_model: implModel,
      _rev_model: revModel,
      status: 'running',
      revision: 0,
      created_at_ms: now,
      started_at_ms: now,
      finished_at_ms: null,
      elapsed_sec: 0,
      summary: null,
      final_verdict: null,
      remaining_issues: [],
      error: null,
      cancelRequested: false,
      steps: planSteps.map(makeStepRuntimeState),
      donePromise: null,
      changeWaiters: new Set(),
      approvalWaiter: null,
    };

    workbooks.set(workbookId, wb);
    persistWorkbook(wb);

    const execPromise = executeWorkbookDag(wb);
    wb.donePromise = execPromise;

    const rawWait = Number(params.wait_seconds ?? 0);
    const waitSeconds = Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), 600) : 0;
    const waitMode = params.wait_mode || 'done';
    if (waitSeconds > 0) {
      if (waitMode === 'step') {
        const startRev = wb.revision;
        if (wb.status === 'running' && wb.revision === startRev) {
          await Promise.race([execPromise, waitForRevisionChange(wb, waitSeconds * 1000)]);
        }
      } else {
        let timer = null;
        try {
          await Promise.race([
            execPromise,
            new Promise((resolve) => {
              timer = setTimeout(resolve, waitSeconds * 1000);
            }),
          ]);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      }
    }

    return buildWorkbookSummary(wb);
  }

  function listWorkbooksSummary() {
    const byId = new Map();
    for (const item of loadWorkbookIndex()) {
      if (item?.workbook_id) byId.set(item.workbook_id, item);
    }
    for (const [id, wb] of workbooks) {
      byId.set(id, buildWorkbookSummary(wb));
    }
    return Array.from(byId.values())
      .sort((a, b) => (b.started_at_ms ?? b.created_at_ms ?? 0) - (a.started_at_ms ?? a.created_at_ms ?? 0))
      .slice(0, MAX_WORKBOOK_INDEX);
  }

  async function getWorkbookStatus(params = {}) {
    const workbookId = typeof params.workbook_id === 'string' ? params.workbook_id.trim() : '';
    if (!workbookId) {
      const items = listWorkbooksSummary();
      return {
        workbooks_count: items.length,
        workbooks: items,
      };
    }

    const wb = getWorkbookRecord(workbookId);
    if (!wb) {
      throw new Error(`Unknown workbook_id: ${workbookId}`);
    }

    const rawWait = Number(params.wait_seconds ?? 0);
    const waitSeconds = Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), 600) : 0;
    const waitMode = params.wait_mode || 'done';
    const sinceRevision =
      params.since_revision !== undefined && Number.isFinite(Number(params.since_revision))
        ? Number(params.since_revision)
        : null;

    if (wb.status === 'running' && waitSeconds > 0 && wb.donePromise) {
      if (waitMode === 'step') {
        const alreadyChanged = sinceRevision !== null && (wb.revision ?? 0) > sinceRevision;
        if (!alreadyChanged) {
          await Promise.race([wb.donePromise, waitForRevisionChange(wb, waitSeconds * 1000)]);
        }
      } else {
        let timer = null;
        try {
          await Promise.race([
            wb.donePromise,
            new Promise((resolve) => {
              timer = setTimeout(resolve, waitSeconds * 1000);
            }),
          ]);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
      }
    }

    return buildWorkbookSummary(wb);
  }

  async function approveWorkbook(params = {}) {
    const workbookId = typeof params.workbook_id === 'string' ? params.workbook_id.trim() : '';
    if (!workbookId) {
      throw new Error('workbook_id is required for action="approve".');
    }
    const wb = getWorkbookRecord(workbookId);
    if (!wb) {
      throw new Error(`Unknown workbook_id: ${workbookId}`);
    }

    const decision = String(params.decision || 'continue').trim().toLowerCase();
    const note = typeof params.note === 'string' && params.note.trim() ? params.note.trim() : null;

    if (decision === 'abort' || decision === 'cancel' || decision === 'reject') {
      return cancelWorkbook(workbookId);
    }

    const waitingSteps = wb.steps.filter((s) => s.status === 'waiting_approval');
    if (waitingSteps.length === 0) {
      return buildWorkbookSummary(wb);
    }

    for (const s of waitingSteps) {
      s.approved = true;
      s.approval_note = note;
      s.status = 'pending';
    }
    wb.status = 'running';
    notifyChange(wb);

    if (wb.approvalWaiter) {
      const wake = wb.approvalWaiter;
      wb.approvalWaiter = null;
      wake();
    }

    const rawWait = Number(params.wait_seconds ?? 0);
    const waitSeconds = Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), 600) : 0;
    if (waitSeconds > 0 && wb.donePromise) {
      return getWorkbookStatus({
        workbook_id: workbookId,
        wait_seconds: waitSeconds,
        wait_mode: params.wait_mode || 'step',
        since_revision: wb.revision,
      });
    }

    return buildWorkbookSummary(wb);
  }

  function getWorkbookDetailForApp(workbookId) {
    const wb = getWorkbookRecord(workbookId);
    if (!wb) {
      throw new Error(`Unknown workbook_id: ${workbookId}`);
    }

    const endMs = wb.finished_at_ms ?? Date.now();
    const liveElapsed =
      wb.status === 'running' || wb.status === 'waiting_approval'
        ? Number(((endMs - (wb.started_at_ms || endMs)) / 1000).toFixed(1))
        : wb.elapsed_sec ?? 0;

    return {
      workbook_id: wb.workbook_id,
      title: wb.title,
      group: wb.group,
      goal: wb.goal,
      cwd: wb.cwd,
      mode: wb.mode,
      status: wb.status,
      revision: wb.revision ?? 0,
      started_at_ms: wb.started_at_ms,
      finished_at_ms: wb.finished_at_ms ?? null,
      elapsed_sec: liveElapsed,
      summary: wb.summary || null,
      final_verdict: wb.final_verdict || null,
      remaining_issues: wb.remaining_issues || [],
      steps: wb.steps.map((step) => {
        const jobDetail = step.job_id ? deps.getLiveJobDetail(step.job_id) : null;
        return {
          ...buildStepSummary(step),
          prompt: step.resolved_prompt || step.prompt || '',
          job_detail: jobDetail || null,
        };
      }),
    };
  }

  async function cancelWorkbook(workbookId) {
    const wb = getWorkbookRecord(workbookId);
    if (!wb) {
      throw new Error(`Unknown workbook_id: ${workbookId}`);
    }

    wb.cancelRequested = true;
    const runningSteps = wb.steps.filter((s) => s.status === 'running' && s.job_id);
    await Promise.all(
      runningSteps.map((s) => deps.cancelJob({ job_id: s.job_id }).catch(() => {}))
    );

    if (wb.approvalWaiter) {
      const wake = wb.approvalWaiter;
      wb.approvalWaiter = null;
      wake();
    }

    if (!wb.donePromise) {
      wb.status = 'cancelled';
      wb.finished_at_ms = Date.now();
      for (const s of wb.steps) {
        if (s.status === 'pending' || s.status === 'running' || s.status === 'waiting_approval') {
          s.status = 'cancelled';
          s.finished_at_ms = Date.now();
        }
      }
      notifyChange(wb);
    }

    return buildWorkbookSummary(wb);
  }

  return {
    startWorkbook,
    getWorkbookStatus,
    approveWorkbook,
    getWorkbookDetailForApp,
    listWorkbooksSummary,
    cancelWorkbook,
  };
}

/**
 * Mark stale running or paused workbooks left by a crashed/restarted MCP process as interrupted.
 */
export function markStaleRunningWorkbooksInterrupted(activeIds = new Set()) {
  const dir = getWorkbooksDir();
  if (!fs.existsSync(dir)) return;

  const index = loadWorkbookIndex();
  let indexChanged = false;
  const now = Date.now();

  for (const item of index) {
    if (
      !item ||
      (item.status !== 'running' && item.status !== 'waiting_approval') ||
      activeIds.has(item.workbook_id)
    ) {
      continue;
    }
    item.status = 'interrupted';
    item.finished_at_ms = now;
    indexChanged = true;

    const full = loadWorkbookFromDisk(item.workbook_id);
    if (full) {
      full.status = 'interrupted';
      full.finished_at_ms = now;
      for (const s of full.steps || []) {
        if (s.status === 'running' || s.status === 'pending' || s.status === 'waiting_approval') {
          s.status = s.status === 'running' ? 'interrupted' : 'cancelled';
          s.finished_at_ms = now;
        }
      }
      writeJsonAtomic(getWorkbookFilePath(full.workbook_id), full);
      Object.assign(item, buildWorkbookSummary(full));
    }
  }

  if (indexChanged) {
    writeJsonAtomic(getWorkbookIndexPath(), index);
  }
}

// Recover any leftover running workbooks from previous restarts, then export default live engine.
markStaleRunningWorkbooksInterrupted(new Set());

const defaultEngine = createWorkbookEngine();

export const startWorkbook = defaultEngine.startWorkbook;
export const getWorkbookStatus = defaultEngine.getWorkbookStatus;
export const approveWorkbook = defaultEngine.approveWorkbook;
export const getWorkbookDetailForApp = defaultEngine.getWorkbookDetailForApp;
export const listWorkbooksSummary = defaultEngine.listWorkbooksSummary;
export const cancelWorkbook = defaultEngine.cancelWorkbook;
