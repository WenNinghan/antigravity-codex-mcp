import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  cancelJob,
  getLiveJobDetail,
  startExec,
  startResume,
  waitForJob,
} from './job-manager.mjs';
import { getRunsDir, writeJsonAtomic } from './ledger.mjs';

const MAX_WORKBOOK_INDEX = 100;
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

function buildStepSummary(step) {
  const previewRaw = String(step.last_message || step.skip_reason || step.error || '')
    .replace(/\s+/g, ' ')
    .trim();
  const preview = previewRaw.length > 180 ? `${previewRaw.slice(0, 177)}...` : previewRaw;
  return {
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
}

function buildWorkbookSummary(wb) {
  const counts = {
    total: wb.steps.length,
    pending: 0,
    running: 0,
    completed: 0,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  };
  for (const s of wb.steps) {
    if (counts[s.status] !== undefined) counts[s.status] += 1;
  }
  return {
    workbook_id: wb.workbook_id,
    title: wb.title,
    group: wb.group,
    mode: wb.mode,
    cwd: wb.cwd,
    status: wb.status,
    created_at_ms: wb.created_at_ms,
    started_at_ms: wb.started_at_ms,
    finished_at_ms: wb.finished_at_ms ?? null,
    elapsed_sec: wb.elapsed_sec ?? 0,
    summary: wb.summary || null,
    counts,
    steps: wb.steps.map(buildStepSummary),
  };
}

function persistWorkbook(wb) {
  ensureWorkbooksDir();
  writeJsonAtomic(getWorkbookFilePath(wb.workbook_id), wb);

  const summary = buildWorkbookSummary(wb);
  const existing = loadWorkbookIndex().filter((x) => x && x.workbook_id !== wb.workbook_id);
  existing.push(summary);
  existing.sort((a, b) => (b.started_at_ms ?? b.created_at_ms ?? 0) - (a.started_at_ms ?? a.created_at_ms ?? 0));
  if (existing.length > MAX_WORKBOOK_INDEX) {
    existing.length = MAX_WORKBOOK_INDEX;
  }
  writeJsonAtomic(getWorkbookIndexPath(), existing);
}

/**
 * Extract final PASS / REWORK decision from reviewer output.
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

function normalizeCustomStep(raw, idx) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Workbook step[${idx}] must be an object.`);
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `step-${idx + 1}`;
  const title =
    typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `0${idx + 1} · ${id}`;
  const role = typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : 'implement';
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
  if (!prompt) {
    throw new Error(`Workbook step "${id}" requires a non-empty prompt.`);
  }
  return {
    id,
    title,
    role,
    model: raw.model || null,
    reasoning_effort: raw.reasoning_effort || null,
    preset: raw.preset || null,
    sandbox: raw.sandbox || (role === 'review' || role === 'audit' || role === 'verify' || role === 'synthesize' ? 'read-only' : 'workspace-write'),
    depends_on: Array.isArray(raw.depends_on) ? [...raw.depends_on] : [],
    resume_from_step: raw.resume_from_step || null,
    condition: raw.condition || null,
    prompt,
  };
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
} = {}) {
  const safeGoal = String(goal || '').trim();
  const safeCwd = String(cwd || '').trim();
  const implModel = implement_model || 'gpt-6.2-astra';
  const revModel = review_model || 'gpt-6.2-sol';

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
        reasoning_effort: 'high',
        preset: null,
        sandbox: 'read-only',
        depends_on: [],
        resume_from_step: null,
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
        reasoning_effort: 'high',
        preset: null,
        sandbox: 'read-only',
        depends_on: [],
        resume_from_step: null,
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
        condition: null,
        prompt: [
          `请作为汇总主审，对照最初目标对双线并发审计报告进行去重、核实并输出最终优先级行动清单。`,
          `原始目标：\n${safeGoal}`,
          `--- 审计组 01（${revModel} · 安全与并发）输出 ---\n{{step.step-1.output}}`,
          `--- 审计组 02（${implModel} · 状态机与边界）输出 ---\n{{step.step-2.output}}`,
          '请输出去重后的 P0 / P1 / P2 缺陷分级报告、建议修复顺序与验证方案，并在末尾明确标注 `VERDICT: PASS`（无阻断问题）或 `VERDICT: REWORK`（存在需修复缺陷）。',
        ].join('\n\n'),
      },
    ];
  }

  if (mode !== 'implement_review_loop') {
    throw new Error(`Unsupported workbook mode: ${mode}`);
  }

  const label = title ? `任务「${title}」` : '当前任务';
  return [
    {
      id: 'step-1',
      title: '01 · 核心实现与自测',
      role: 'implement',
      model: implModel,
      reasoning_effort: 'high',
      preset: null,
      sandbox: 'workspace-write',
      depends_on: [],
      resume_from_step: null,
      condition: null,
      prompt: [
        `请完成${label}的代码落地与充分自测（工作目录：${safeCwd || '当前工作区'}）。`,
        `需求规格：\n${safeGoal}`,
        '要求：',
        '1. 先阅读相关既有文件，确保遵循现有代码风格与约束。',
        '2. 写出清晰健壮的实现，并同步补充或运行自动化测试验证主流程与核心边界。',
        '3. 最终总结修改的文件清单、实现要点和实际运行的测试结果（只写实测结果）。',
      ].join('\n\n'),
    },
    {
      id: 'step-2',
      title: '02 · 跨模型对抗审查',
      role: 'review',
      model: revModel,
      reasoning_effort: 'high',
      preset: null,
      sandbox: 'read-only',
      depends_on: ['step-1'],
      resume_from_step: null,
      condition: null,
      prompt: [
        `你是独立的【跨模型对抗审查官】。另一位工程师刚刚完成了以下任务，请你只读检查代码并用严格边界条件、对抗反例和测试实测去挑战它的实现（禁止修改仓库文件，如运行临时测试脚本请放在临时目录或只读命令行中执行）。`,
        `原始需求：\n${safeGoal}`,
        `实施者汇报：\n{{step.step-1.output}}`,
        '审查要求：',
        '1. 逐项核对需求边界、并发/重入/ABA/异常恢复/错误传播/输入校验是否存在漏网之鱼。',
        '2. 亲手运行既有测试及你设计的反例验证，给出真实证据。',
        '3. 如果发现任何实质缺陷，详细列出问题清单与复现方式，并在最后一行严格输出 `VERDICT: REWORK`。',
        '4. 如果实现完全符合规格且无实质隐患，简要给出复核依据，并在最后一行严格输出 `VERDICT: PASS`。',
      ].join('\n\n'),
    },
    {
      id: 'step-3',
      title: '03 · 原会话定点返工',
      role: 'rework',
      model: implModel,
      reasoning_effort: 'high',
      preset: null,
      sandbox: 'workspace-write',
      depends_on: ['step-2'],
      resume_from_step: 'step-1',
      condition: { step_id: 'step-2', verdict: 'REWORK' },
      prompt: [
        '独立对抗审查官对你上一轮的实现提出了以下缺陷报告，请逐条修复所有真实问题，并为每个问题补充永久回归测试确保不再复发：',
        '{{step.step-2.output}}',
        '要求：修复后运行全部相关测试并确认 100% 通过，汇报每个缺陷的修改位置与最终测试通过数。',
      ].join('\n\n'),
    },
    {
      id: 'step-4',
      title: '04 · 复核验收',
      role: 'verify',
      model: revModel,
      reasoning_effort: 'medium',
      preset: null,
      sandbox: 'read-only',
      depends_on: ['step-3'],
      condition: { step_id: 'step-3', status: 'completed' },
      prompt: [
        '工程师已完成定点返工，请再次进行只读复核验收：确认上一轮提出的每一条问题均已真正修复、回归测试真实通过、且未引入新回归。',
        `上一轮审查意见：\n{{step.step-2.output}}`,
        `返工汇报：\n{{step.step-3.output}}`,
        '请在输出最后一行严格标注 `VERDICT: PASS` 或 `VERDICT: REWORK`。',
      ].join('\n\n'),
    },
  ];
}

function resolvePromptTemplates(template, stepsById) {
  return String(template || '').replace(/\{\{step\.([A-Za-z0-9_.-]+)\.output\}\}/g, (_, depId) => {
    const dep = stepsById.get(depId);
    if (!dep) return '';
    return dep.last_message || dep.error || dep.skip_reason || '';
  });
}

function evaluateStepCondition(step, stepsById) {
  // First check whether any dependency failed/cancelled/interrupted (unless explicit condition handles non-completed status).
  for (const depId of step.depends_on || []) {
    const dep = stepsById.get(depId);
    if (!dep) {
      return { run: false, reason: `缺少依赖步骤 ${depId}` };
    }
    if (dep.status === 'skipped' && (!step.condition || step.condition.step_id !== depId)) {
      return { run: false, reason: `前置步骤已跳过，无需执行` };
    }
    if (
      (dep.status === 'failed' || dep.status === 'cancelled' || dep.status === 'interrupted') &&
      (!step.condition || step.condition.step_id !== depId || !step.condition.status)
    ) {
      return { run: false, reason: `前置步骤「${dep.title}」未完成 (${dep.status})` };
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
    const actualVerdict = target.verdict || parseReviewVerdict(target.last_message);
    if (actualVerdict !== step.condition.verdict) {
      if (step.condition.verdict === 'REWORK' && actualVerdict !== 'REWORK') {
        return { run: false, reason: '对抗审查一次性通过，无需返工' };
      }
      return { run: false, reason: `审查结论为 ${actualVerdict}，已跳过` };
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
    waitForJob,
    cancelJob,
    getLiveJobDetail,
    ...customDeps,
  };

  const workbooks = new Map();

  function getWorkbookRecord(workbookId) {
    return workbooks.get(workbookId) || loadWorkbookFromDisk(workbookId);
  }

  async function runSingleStep(wb, step, stepsById) {
    if (wb.cancelRequested) {
      step.status = 'cancelled';
      step.finished_at_ms = Date.now();
      persistWorkbook(wb);
      return;
    }

    step.status = 'running';
    step.started_at_ms = Date.now();
    const resolvedPrompt = resolvePromptTemplates(step.prompt, stepsById);
    step.resolved_prompt = resolvedPrompt;
    persistWorkbook(wb);

    try {
      const resumeSource = step.resume_from_step ? stepsById.get(step.resume_from_step) : null;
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
          use_anchor_project: wb.use_anchor_project,
          wait_seconds: 0,
        });
      }

      step.job_id = startSnap.job_id;
      step.session_id = startSnap.session_id || step.session_id || null;
      step.model = startSnap.model || step.model || null;
      step.reasoning_effort = startSnap.reasoning_effort || step.reasoning_effort || null;
      persistWorkbook(wb);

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
      step.usage = snap.usage || null;
      step.error = snap.error || null;

      if (wb.cancelRequested || snap.status === 'cancelled') {
        step.status = 'cancelled';
      } else if (snap.status === 'completed') {
        step.status = 'completed';
        if (step.role === 'review' || step.role === 'verify' || step.role === 'synthesize') {
          step.verdict = parseReviewVerdict(step.last_message);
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

    persistWorkbook(wb);
  }

  async function executeWorkbookDag(wb) {
    const stepsById = new Map(wb.steps.map((s) => [s.id, s]));

    try {
      while (!wb.cancelRequested) {
        const readySteps = [];

        for (const step of wb.steps) {
          if (step.status !== 'pending') continue;
          const depsDone = (step.depends_on || []).every((depId) => {
            const dep = stepsById.get(depId);
            return dep && TERMINAL_STEP_STATUSES.has(dep.status);
          });
          if (!depsDone) continue;

          const cond = evaluateStepCondition(step, stepsById);
          if (!cond.run) {
            step.status = 'skipped';
            step.skip_reason = cond.reason || '已跳过';
            step.finished_at_ms = Date.now();
            persistWorkbook(wb);
            continue;
          }

          readySteps.push(step);
        }

        if (readySteps.length === 0) {
          break;
        }

        await Promise.all(readySteps.map((s) => runSingleStep(wb, s, stepsById)));
      }

      if (wb.cancelRequested) {
        for (const step of wb.steps) {
          if (step.status === 'pending') {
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
        wb.status = failedStep ? 'failed' : cancelledStep ? 'cancelled' : 'completed';
      }
    } catch (err) {
      wb.status = 'failed';
      wb.error = err.message || String(err);
    }

    wb.finished_at_ms = Date.now();
    wb.elapsed_sec = Number(((wb.finished_at_ms - wb.started_at_ms) / 1000).toFixed(2));

    const completedCount = wb.steps.filter((s) => s.status === 'completed').length;
    const skippedCount = wb.steps.filter((s) => s.status === 'skipped').length;
    const reviewSteps = wb.steps.filter((s) => s.verdict);
    const finalVerdict = reviewSteps.length > 0 ? reviewSteps[reviewSteps.length - 1].verdict : null;
    wb.summary = [
      `${completedCount}/${wb.steps.length} 步已执行`,
      skippedCount > 0 ? `${skippedCount} 步跳过` : null,
      finalVerdict ? `最终审查: ${finalVerdict}` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    persistWorkbook(wb);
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

    const planSteps = buildWorkbookPlan({
      title,
      goal: rawGoal,
      cwd,
      mode,
      steps: params.steps,
      implement_model: params.implement_model,
      review_model: params.review_model,
    });

    const workbookId = `wb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const group =
      typeof params.group === 'string' && params.group.trim()
        ? params.group.trim()
        : `WB · ${title}`;

    const now = Date.now();
    const wb = {
      workbook_id: workbookId,
      title,
      group,
      goal: rawGoal,
      cwd: path.resolve(cwd),
      mode,
      use_anchor_project:
        params.use_anchor_project !== undefined ? Boolean(params.use_anchor_project) : true,
      status: 'running',
      created_at_ms: now,
      started_at_ms: now,
      finished_at_ms: null,
      elapsed_sec: 0,
      summary: null,
      error: null,
      cancelRequested: false,
      steps: planSteps.map((s) => ({
        ...s,
        status: 'pending',
        job_id: null,
        session_id: null,
        verdict: null,
        started_at_ms: null,
        finished_at_ms: null,
        elapsed_sec: 0,
        usage: null,
        last_message: '',
        skip_reason: null,
        error: null,
      })),
      donePromise: null,
    };

    workbooks.set(workbookId, wb);
    persistWorkbook(wb);

    const execPromise = executeWorkbookDag(wb);
    wb.donePromise = execPromise;

    const rawWait = Number(params.wait_seconds ?? 0);
    const waitSeconds = Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), 600) : 0;
    if (waitSeconds > 0) {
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
    if (wb.status === 'running' && waitSeconds > 0 && wb.donePromise) {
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

    return buildWorkbookSummary(wb);
  }

  function getWorkbookDetailForApp(workbookId) {
    const wb = getWorkbookRecord(workbookId);
    if (!wb) {
      throw new Error(`Unknown workbook_id: ${workbookId}`);
    }

    const endMs = wb.finished_at_ms ?? Date.now();
    const liveElapsed =
      wb.status === 'running'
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
      started_at_ms: wb.started_at_ms,
      finished_at_ms: wb.finished_at_ms ?? null,
      elapsed_sec: liveElapsed,
      summary: wb.summary || null,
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

    if (!wb.donePromise) {
      wb.status = 'cancelled';
      wb.finished_at_ms = Date.now();
      for (const s of wb.steps) {
        if (s.status === 'pending' || s.status === 'running') {
          s.status = 'cancelled';
          s.finished_at_ms = Date.now();
        }
      }
      persistWorkbook(wb);
    }

    return buildWorkbookSummary(wb);
  }

  return {
    startWorkbook,
    getWorkbookStatus,
    getWorkbookDetailForApp,
    listWorkbooksSummary,
    cancelWorkbook,
  };
}

/**
 * Mark stale running workbooks left by a crashed/restarted MCP process as interrupted.
 */
export function markStaleRunningWorkbooksInterrupted(activeIds = new Set()) {
  const dir = getWorkbooksDir();
  if (!fs.existsSync(dir)) return;

  const index = loadWorkbookIndex();
  let indexChanged = false;
  const now = Date.now();

  for (const item of index) {
    if (!item || item.status !== 'running' || activeIds.has(item.workbook_id)) continue;
    item.status = 'interrupted';
    item.finished_at_ms = now;
    indexChanged = true;

    const full = loadWorkbookFromDisk(item.workbook_id);
    if (full) {
      full.status = 'interrupted';
      full.finished_at_ms = now;
      for (const s of full.steps || []) {
        if (s.status === 'running' || s.status === 'pending') {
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
export const getWorkbookDetailForApp = defaultEngine.getWorkbookDetailForApp;
export const listWorkbooksSummary = defaultEngine.listWorkbooksSummary;
export const cancelWorkbook = defaultEngine.cancelWorkbook;
