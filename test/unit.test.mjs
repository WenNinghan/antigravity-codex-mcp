import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import {
  enqueueJobPersist,
  flushPendingLedgerWrites,
  formatPersistedJobSnapshot,
  loadJobDetail,
  loadJobIndex,
  markStaleRunningJobsInterrupted,
  saveJobRecord,
  writeJsonAtomic,
} from '../src/ledger.mjs';
import {
  getRoutingSettings, resolveEffectiveModelConfig, updateRoutingSettings,
} from '../src/models-catalog.mjs';
import { getCodexInfo } from '../src/codex-locator.mjs';
import { runVerifyCommand, summarizeCommands } from '../src/evidence.mjs';
import {
  BUILTIN_SCHEMAS,
  formatBlockingIssuesForPrompt,
  parseStructuredOutput,
  resolveOutputSchema,
} from '../src/schemas.mjs';
import {
  createWorkbookEngine,
  markStaleRunningWorkbooksInterrupted,
  parseReviewVerdict,
} from '../src/workbook-engine.mjs';

const tempParent = process.env.CODEX_TEMP_DIR || os.tmpdir();
fs.mkdirSync(tempParent, { recursive: true });
const savedEnv = new Map(
  ['CODEX_ANCHOR_DIR', 'CODEX_BIN', 'CODEX_HOME'].map(key => [key, process.env[key]]),
);
let root;
let anchor;

before(() => {
  root = fs.mkdtempSync(path.join(tempParent, `codex-mcp-unit-test-${process.pid}-`));
  process.env.CODEX_ANCHOR_DIR = root;
});

beforeEach(() => {
  anchor = fs.mkdtempSync(path.join(root, 'case-'));
  process.env.CODEX_ANCHOR_DIR = anchor;
  process.env.CODEX_HOME = path.join(anchor, 'home');
  fs.mkdirSync(process.env.CODEX_HOME);
});

after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const runFile = (...parts) => path.join(anchor, '_runs', ...parts);
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('atomic writes create parent directories and replace the entire JSON document', () => {
  const file = path.join(anchor, 'nested', 'record.json');
  writeJsonAtomic(file, { title: '第一版', items: [1, 2, 3] });
  assert.deepEqual(readJson(file), { title: '第一版', items: [1, 2, 3] });
  writeJsonAtomic(file, { items: [] });
  assert.deepEqual(readJson(file), { items: [] });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['record.json']);
});

test('atomic writes clean up their temporary file when rename fails', t => {
  const file = path.join(anchor, 'record.json');
  writeJsonAtomic(file, { revision: 1 });
  const error = Object.assign(new Error('rename failed'), { code: 'EIO' });
  t.mock.method(fs, 'renameSync', () => { throw error; });
  assert.throws(() => writeJsonAtomic(file, { revision: 2 }), error);
  assert.deepEqual(readJson(file), { revision: 1 });
  assert.deepEqual(fs.readdirSync(anchor).sort(), ['home', 'record.json']);
});

test('ledger readers handle missing, malformed and non-array index data', () => {
  assert.deepEqual(loadJobIndex(), []);
  assert.equal(loadJobDetail('missing'), null);
  assert.equal(loadJobDetail(null), null);
  fs.mkdirSync(runFile('jobs'), { recursive: true });
  fs.writeFileSync(runFile('index.json'), '{');
  fs.writeFileSync(runFile('jobs', 'broken.json'), '{');
  assert.deepEqual(loadJobIndex(), []);
  assert.equal(loadJobDetail('broken'), null);
  writeJsonAtomic(runFile('index.json'), {});
  assert.deepEqual(loadJobIndex(), []);
});

test('saving jobs retains full details and upserts newest-first summaries', () => {
  const old = { job_id: 'old', kind: 'exec', started_at_ms: 1, status: 'running' };
  const newer = { job_id: 'new', kind: 'exec', started_at_ms: 2, status: 'running' };
  saveJobRecord(old);
  saveJobRecord(newer);
  const updated = {
    ...old, status: 'completed', last_message: '  first\nsecond  ',
    recent_events: ['started', 'finished'],
  };
  const summary = saveJobRecord(updated);
  assert.deepEqual(loadJobDetail('old'), updated);
  assert.deepEqual(loadJobDetail('new'), newer);
  const index = loadJobIndex();
  assert.deepEqual(index.map(row => row.job_id), ['new', 'old']);
  assert.deepEqual(index[1], summary);
  assert.equal(summary.status, 'completed');
  assert.equal(summary.latest_event, 'finished');
  assert.equal(summary.last_message_preview, 'first second');
});

test('restart recovery updates stale index and detail records and preserves other jobs', () => {
  const start = Date.now() - 5000;
  const records = ['stale', 'active', 'completed', 'failed'].map(job_id => ({
    job_id, kind: 'exec', status: ['stale', 'active'].includes(job_id) ? 'running' : job_id,
    started_at_ms: start,
  }));
  const beforeRows = records.map(record => saveJobRecord(record));
  const active = new Set(['active']);
  const earliest = Date.now();
  markStaleRunningJobsInterrupted(active);
  const latest = Date.now();
  const index = readJson(runFile('index.json'));
  assert.equal(index.length, records.length);
  for (const [i, record] of records.entries()) {
    const row = index.find(item => item.job_id === record.job_id);
    const detail = readJson(runFile('jobs', record.job_id + '.json'));
    if (record.job_id === 'stale') {
      assert.ok(row.finished_at_ms >= earliest && row.finished_at_ms <= latest);
      assert.equal(row.elapsed_sec, Number(((row.finished_at_ms - start) / 1000).toFixed(2)));
      assert.match(row.error, /restart|exited/i);
      for (const item of [row, detail]) {
        assert.equal(item.status, 'interrupted');
        assert.equal(item.finished_at_ms, row.finished_at_ms);
        assert.equal(item.elapsed_sec, row.elapsed_sec);
        assert.equal(item.error, row.error);
      }
    } else {
      assert.deepEqual(row, beforeRows[i]);
      assert.deepEqual(detail, record);
    }
  }
  markStaleRunningJobsInterrupted(active);
  assert.deepEqual(loadJobIndex(), index);
});

test('routing initializes on disk, merges partial updates and resets default fields', () => {
  const defaults = getRoutingSettings();
  assert.equal(defaults.defaultModel, null);
  assert.equal(defaults.defaultReasoningEffort, null);
  assert.deepEqual(readJson(runFile('routing.json')), defaults);
  assert.ok(defaults.presets.fast.model);
  const patch = updateRoutingSettings({
    defaultModel: ' route ', defaultReasoningEffort: ' high ',
    presets: { fast: { model: ' custom ' } },
  });
  assert.deepEqual(patch, {
    defaultModel: 'route', defaultReasoningEffort: 'high',
    presets: { ...defaults.presets, fast: { ...defaults.presets.fast, model: 'custom' } },
  });
  assert.deepEqual(getRoutingSettings(), patch);
  updateRoutingSettings({ reset: true });
  assert.deepEqual(getRoutingSettings(), { ...defaults, presets: patch.presets });
});

test('invalid routing updates leave the persisted settings intact', () => {
  const initial = getRoutingSettings();
  assert.throws(() => updateRoutingSettings({ defaultReasoningEffort: 'bad' }), /Invalid reasoning effort/);
  assert.throws(() => updateRoutingSettings({
    defaultModel: 'unsaved', presets: { fast: { reasoning_effort: 'bad' } },
  }), /Invalid preset reasoning effort/);
  assert.deepEqual(readJson(runFile('routing.json')), initial);
});

test('model and effort independently resolve explicit, preset, routing and config precedence', () => {
  function check(input, model, effort, cliModel, cliEffort, preset = null) {
    assert.deepEqual(resolveEffectiveModelConfig(input), {
      effectiveModel: model, effectiveReasoningEffort: effort,
      cliModelArg: cliModel, cliEffortArg: cliEffort, presetUsed: preset,
    });
  }
  check({}, 'default', 'default', null, null);
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'),
    'model = "config"\nmodel_reasoning_effort = "low"\n[profile]\nmodel = "ignored"\n');
  check({}, 'config', 'low', null, null);
  updateRoutingSettings({ defaultModel: 'route' });
  check({}, 'route', 'low', 'route', null);
  updateRoutingSettings({
    defaultReasoningEffort: 'medium',
    presets: { custom: { model: 'preset', reasoning_effort: 'high' }, partial: { reasoning_effort: 'max' } },
  });
  check({}, 'route', 'medium', 'route', 'medium');
  check({ preset: 'partial' }, 'route', 'max', 'route', 'max', 'partial');
  check({ preset: 'custom' }, 'preset', 'high', 'preset', 'high', 'custom');
  check({ preset: 'custom', model: 'explicit' }, 'explicit', 'high', 'explicit', 'high', 'custom');
  check({ preset: 'custom', reasoning_effort: 'ultra' }, 'preset', 'ultra', 'preset', 'ultra', 'custom');
});

test('resolution rejects unknown presets and invalid explicit reasoning effort', () => {
  assert.throws(() => resolveEffectiveModelConfig({ preset: 'missing' }), /Unknown preset "missing"/);
  assert.throws(() => resolveEffectiveModelConfig({ reasoning_effort: 'bad' }), /Invalid reasoning_effort "bad"/);
});

// Exercise the real locator while limiting discovery to fixture files and scripted probes.
function withLocatorFixture(t, verify) {
  const binary = path.join(anchor, 'codex.exe');
  fs.writeFileSync(binary, '');
  const probes = [];
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', file => file === binary && exists(file));
  t.mock.method(childProcess, 'execFileSync', (file, args) => {
    probes.push([file, args]);
    if (file === 'where.exe') return binary + '\r\n';
    if (file === 'powershell.exe') return '';
    if (file === binary && args.length === 1 && args[0] === '--version') return 'codex-cli 1.2.3\n';
    throw new Error('Unexpected discovery command');
  });
  syncBuiltinESMExports();
  try {
    verify(binary, probes);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test('locator reports the configured binary and trimmed version', t => {
  withLocatorFixture(t, (binary, probes) => {
    process.env.CODEX_BIN = binary;
    assert.deepEqual(getCodexInfo({ forceRefresh: true }), {
      found: true, path: binary, version: 'codex-cli 1.2.3', source: 'CODEX_BIN',
      codexHome: process.env.CODEX_HOME,
    });
    assert.deepEqual(probes, [[binary, ['--version']]]);
  });
});

test('forced refresh falls back to PATH when the configured binary is missing', t => {
  withLocatorFixture(t, binary => {
    process.env.CODEX_BIN = binary;
    assert.equal(getCodexInfo({ forceRefresh: true }).source, 'CODEX_BIN');
    process.env.CODEX_BIN = path.join(anchor, 'missing.exe');
    assert.deepEqual(getCodexInfo({ forceRefresh: true }), {
      found: true, path: binary, version: 'codex-cli 1.2.3', source: 'PATH',
      codexHome: process.env.CODEX_HOME,
    });
  });
});

function createMockJobDeps(handlers = {}) {
  let seq = 0;
  const mockJobs = new Map();
  const calls = [];

  async function spawnMock(kind, params) {
    seq += 1;
    const jobId = `mock_job_${seq}`;
    const sessionId = `mock_sess_${seq}`;
    calls.push({ kind, params, jobId, sessionId });

    const job = {
      job_id: jobId,
      session_id: params.session_id || sessionId,
      status: 'running',
      model: params.model || 'default',
      reasoning_effort: params.reasoning_effort || 'default',
      elapsed_sec: 0.05,
      usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 },
      last_message: '',
      error: null,
      donePromise: null,
    };

    const handler = handlers[params.task_name] || handlers.default;
    job.donePromise = (async () => {
      await new Promise((r) => setTimeout(r, 8));
      if (job.status === 'cancelled') return job;
      const outcome = handler ? await handler(params, calls) : { last_message: 'ok' };
      const delayMs = outcome?.delayMs ?? 8;
      if (delayMs > 8) {
        await new Promise((r) => setTimeout(r, delayMs - 8));
      }
      if (job.status !== 'cancelled') {
        job.status = outcome?.status || 'completed';
        job.last_message = outcome?.last_message ?? '';
        job.structured_output = outcome?.structured_output ?? null;
        job.changed_files = outcome?.changed_files ?? [];
        job.git_diff_stat = outcome?.git_diff_stat ?? '';
        job.error = outcome?.error ?? null;
      }
      return job;
    })();

    mockJobs.set(jobId, job);
    return {
      job_id: jobId,
      session_id: job.session_id,
      status: 'running',
      model: job.model,
      reasoning_effort: job.reasoning_effort,
    };
  }

  return {
    calls,
    deps: {
      startExec: (params) => spawnMock('exec', params),
      startResume: (params) => spawnMock('resume', params),
      startFork: (params) => spawnMock('fork', params),
      waitForJob: async (jobId) => {
        const j = mockJobs.get(jobId);
        await j.donePromise;
        return { ...j };
      },
      cancelJob: async ({ job_id }) => {
        const j = mockJobs.get(job_id);
        if (j && j.status === 'running') j.status = 'cancelled';
        return { ...j };
      },
      getLiveJobDetail: (jobId) => mockJobs.get(jobId) || null,
      runVerifyCommand: handlers.runVerifyCommand || (async (cmd) => ({
        command: cmd,
        passed: true,
        exit_code: 0,
        timed_out: false,
        elapsed_sec: 0.05,
        stdout_tail: 'All tests passed',
        stderr_tail: '',
      })),
    },
  };
}

test('parseReviewVerdict resolves PASS, REWORK, FAIL, and honors the final verdict line', () => {
  assert.equal(parseReviewVerdict('Looks solid.\nVERDICT: PASS'), 'PASS');
  assert.equal(parseReviewVerdict('Earlier thought VERDICT: PASS\nFound bug.\nverdict：rework'), 'REWORK');
  assert.equal(parseReviewVerdict('VERDICT: FAIL'), 'REWORK');
  assert.equal(parseReviewVerdict('No explicit verdict marker'), 'UNKNOWN');
});

test('workbook implement_review_loop skips rework and verify when step-2 passes', async () => {
  const { deps, calls } = createMockJobDeps({
    '01 · 核心实现与自测': () => ({ last_message: 'Implemented feature cleanly.' }),
    '02 · 跨模型对抗审查': () => ({ last_message: 'All checks passed.\nVERDICT: PASS' }),
  });
  const engine = createWorkbookEngine(deps);

  const summary = await engine.startWorkbook({
    title: 'First-Pass Feature',
    goal: 'Build widget X',
    cwd: anchor,
    mode: 'implement_review_loop',
    wait_seconds: 10,
  });

  assert.equal(summary.status, 'completed');
  assert.equal(calls.length, 2);
  assert.equal(summary.steps[0].status, 'completed');
  assert.equal(summary.steps[1].verdict, 'PASS');
  assert.equal(summary.steps[2].status, 'skipped');
  assert.equal(summary.steps[3].status, 'skipped');
});

test('workbook implement_review_loop auto-relays rework via startResume and runs final verification', async () => {
  const { deps, calls } = createMockJobDeps({
    '01 · 核心实现与自测': () => ({ last_message: 'Initial implementation complete.' }),
    '02 · 跨模型对抗审查': () => ({ last_message: 'Found ABA bug in edge case.\nVERDICT: REWORK' }),
    '03 · 原会话定点返工': (params) => {
      assert.ok(params.prompt.includes('Found ABA bug in edge case.'), 'rework prompt must include review findings');
      return { last_message: 'Fixed ABA bug + added regression test.' };
    },
    '04 · 复核验收': (params) => {
      assert.ok(params.prompt.includes('Fixed ABA bug'), 'verify prompt must include rework report');
      return { last_message: 'Verified clean.\nVERDICT: PASS' };
    },
  });
  const engine = createWorkbookEngine(deps);

  const summary = await engine.startWorkbook({
    title: 'ABA Fix Feature',
    goal: 'Build OCC store',
    cwd: anchor,
    mode: 'implement_review_loop',
    wait_seconds: 10,
  });

  assert.equal(summary.status, 'completed');
  assert.equal(calls.length, 4);
  assert.equal(calls[2].kind, 'resume');
  assert.equal(calls[2].params.session_id, calls[0].sessionId);
  assert.deepEqual(
    summary.steps.map((s) => s.status),
    ['completed', 'completed', 'completed', 'completed']
  );
  assert.equal(summary.steps[3].verdict, 'PASS');

  const appDetail = engine.getWorkbookDetailForApp(summary.workbook_id);
  assert.equal(appDetail.steps.length, 4);
  assert.ok(appDetail.steps[0].job_detail && appDetail.steps[3].job_detail);
});

test('workbook dual_audit launches audits concurrently and injects both outputs into synthesis', async () => {
  const { deps, calls } = createMockJobDeps({
    '01 · 安全与并发专项审计': () => ({ last_message: 'Security finding S1' }),
    '02 · 状态机与边界专项审计': () => ({ last_message: 'State finding M1' }),
    '03 · 去重汇总与优先级报告': (params) => {
      assert.ok(params.prompt.includes('Security finding S1'));
      assert.ok(params.prompt.includes('State finding M1'));
      return { last_message: 'Unified P0 report\nVERDICT: REWORK' };
    },
  });
  const engine = createWorkbookEngine(deps);

  const summary = await engine.startWorkbook({
    title: 'Dual Audit',
    goal: 'Audit entire repo',
    cwd: anchor,
    mode: 'dual_audit',
    wait_seconds: 10,
  });

  assert.equal(summary.status, 'completed');
  assert.equal(calls.length, 3);
  assert.equal(summary.steps[2].verdict, 'REWORK');
});

test('markStaleRunningWorkbooksInterrupted transitions abandoned running workbooks on disk', () => {
  const wbDir = path.join(anchor, '_runs', 'workbooks');
  const staleWb = {
    workbook_id: 'wb_stale_1',
    title: 'Aborted WB',
    group: 'WB · Aborted',
    mode: 'implement_review_loop',
    cwd: anchor,
    status: 'running',
    created_at_ms: 1000,
    started_at_ms: 1000,
    steps: [
      { id: 'step-1', title: 'Step 1', role: 'implement', status: 'running' },
      { id: 'step-2', title: 'Step 2', role: 'review', status: 'pending' },
    ],
  };
  writeJsonAtomic(path.join(wbDir, 'wb_stale_1.json'), staleWb);
  writeJsonAtomic(path.join(wbDir, 'index.json'), [{ workbook_id: 'wb_stale_1', status: 'running' }]);

  markStaleRunningWorkbooksInterrupted(new Set());

  const recoveredIndex = readJson(path.join(wbDir, 'index.json'));
  const recoveredFull = readJson(path.join(wbDir, 'wb_stale_1.json'));
  assert.equal(recoveredIndex[0].status, 'interrupted');
  assert.equal(recoveredFull.status, 'interrupted');
  assert.equal(recoveredFull.steps[0].status, 'interrupted');
  assert.equal(recoveredFull.steps[1].status, 'cancelled');
});

test('formatPersistedJobSnapshot strips bloated logs, caps long messages, and keeps objective evidence', () => {
  const hugeMsg = 'A'.repeat(20_000);
  const fullRecord = {
    job_id: 'job_huge',
    kind: 'exec',
    group: 'G',
    task_name: 'T',
    status: 'completed',
    session_id: 'sess-1',
    target_cwd: anchor,
    elapsed_sec: 12.3,
    exit_code: 0,
    last_message: hugeMsg,
    recent_events: Array.from({ length: 40 }, (_, i) => `ev-${i}`),
    terminal_lines: Array.from({ length: 600 }, (_, i) => ({ ts: '00:00:00', level: 'stdout', text: `line ${i}` })),
    transcript_items: Array.from({ length: 300 }, (_, i) => ({ kind: 'command', command: `cmd ${i}`, output: 'X'.repeat(4000) })),
    changed_files: ['src/a.mjs', 'src/b.mjs'],
    git_diff_stat: ' src/a.mjs | 10 +++++++---',
    commands_summary: [{ command: 'npm test', exit_code: 0, failed: false }],
    structured_output: { verdict: 'PASS', summary: 'clean' },
    verify_result: { command: 'npm test', passed: true, exit_code: 0, elapsed_sec: 0.4 },
  };

  const snap = formatPersistedJobSnapshot(fullRecord, { maxMessageChars: 1000 });
  assert.equal(snap.terminal_lines, undefined);
  assert.equal(snap.transcript_items, undefined);
  assert.equal(snap.last_message_truncated, true);
  assert.ok(snap.last_message.length < 1300);
  assert.equal(snap.recent_events.length, 15);
  assert.equal(snap.recent_events[0], 'ev-25');
  assert.deepEqual(snap.changed_files, ['src/a.mjs', 'src/b.mjs']);
  assert.equal(snap.git_diff_stat, ' src/a.mjs | 10 +++++++---');
  assert.deepEqual(snap.structured_output, { verdict: 'PASS', summary: 'clean' });
  assert.equal(snap.verify_result.passed, true);
});

test('enqueueJobPersist coalesces concurrent async writes safely and flushes cleanly', async () => {
  for (let i = 1; i <= 5; i++) {
    enqueueJobPersist({
      job_id: `async_job_${i}`,
      kind: 'exec',
      status: 'running',
      started_at_ms: i * 100,
    });
  }
  enqueueJobPersist({
    job_id: 'async_job_3',
    kind: 'exec',
    status: 'completed',
    started_at_ms: 300,
    finished_at_ms: 350,
    last_message: 'latest wins',
  });
  await flushPendingLedgerWrites();

  const index = loadJobIndex();
  assert.equal(index.length, 5);
  assert.equal(loadJobDetail('async_job_3')?.status, 'completed');
  assert.equal(loadJobDetail('async_job_3')?.last_message, 'latest wins');
});

test('summarizeCommands keeps failed commands when truncating and runVerifyCommand captures exit status', async () => {
  const transcript = [
    { kind: 'command', command: 'echo fail-early', exit_code: 1 },
    ...Array.from({ length: 25 }, (_, i) => ({ kind: 'command', command: `echo ok-${i}`, exit_code: 0 })),
  ];
  const summary = summarizeCommands(transcript, 10);
  assert.equal(summary.length, 10);
  assert.equal(summary[0].command, 'echo fail-early');
  assert.equal(summary[0].failed, true);

  const okRes = await runVerifyCommand('node -e "console.log(\'VERIFY_OK\')"', anchor, { timeoutSeconds: 15 });
  assert.equal(okRes.passed, true);
  assert.equal(okRes.exit_code, 0);
  assert.ok(okRes.stdout_tail.includes('VERIFY_OK'));

  const failRes = await runVerifyCommand('node -e "console.error(\'BOOM\'); process.exit(2)"', anchor, { timeoutSeconds: 15 });
  assert.equal(failRes.passed, false);
  assert.equal(failRes.exit_code, 2);
  assert.ok(failRes.stderr_tail.includes('BOOM'));
});

test('strict output schemas, parsing and issue formatting work cleanly', () => {
  for (const name of ['review_verdict', 'audit_report']) {
    const resolved = resolveOutputSchema(name);
    assert.equal(resolved.name, name);
    assert.equal(resolved.schema.additionalProperties, false);
    assert.deepEqual(
      [...resolved.schema.required].sort(),
      Object.keys(resolved.schema.properties).sort()
    );
  }
  assert.throws(() => resolveOutputSchema('nonexistent_schema'), /Unknown output_schema/);
  assert.deepEqual(parseStructuredOutput('```json\n{"verdict":"PASS"}\n```'), {
    ok: true,
    data: { verdict: 'PASS' },
  });
  assert.equal(parseStructuredOutput('plain text').ok, false);

  const formatted = formatBlockingIssuesForPrompt({
    summary: 'Found 1 critical bug',
    blocking_issues: [
      {
        id: 'B1',
        severity: 'P0',
        file: 'src/store.mjs',
        symbol: 'commit()',
        description: 'ABA race',
        repro_evidence: 'test A1 failed',
        fix_hint: 'use monotonic version',
      },
    ],
  });
  assert.ok(formatted.includes('[P0] B1'));
  assert.ok(formatted.includes('src/store.mjs :: commit()'));
  assert.ok(formatted.includes('use monotonic version'));
});

test('workbook v3 event-driven DAG starts fast-branch downstream before slow unrelated branch finishes', async () => {
  const timeline = [];
  const { deps } = createMockJobDeps({
    A1: async () => {
      await new Promise((r) => setTimeout(r, 15));
      timeline.push('A1-done');
      return { last_message: 'A1 ok' };
    },
    A2: async () => {
      timeline.push('A2-start');
      await new Promise((r) => setTimeout(r, 15));
      timeline.push('A2-done');
      return { last_message: 'A2 ok' };
    },
    B1: async () => {
      await new Promise((r) => setTimeout(r, 180));
      timeline.push('B1-done');
      return { last_message: 'B1 ok' };
    },
  });
  const engine = createWorkbookEngine(deps);

  const summary = await engine.startWorkbook({
    title: 'Event-Driven DAG',
    cwd: anchor,
    mode: 'custom',
    wait_seconds: 10,
    steps: [
      { id: 'a1', title: 'A1', role: 'implement', prompt: 'run A1' },
      { id: 'a2', title: 'A2', role: 'implement', depends_on: ['a1'], prompt: 'run A2' },
      { id: 'b1', title: 'B1', role: 'audit', prompt: 'run B1' },
    ],
  });

  assert.equal(summary.status, 'completed');
  assert.ok(
    timeline.indexOf('A2-done') < timeline.indexOf('B1-done'),
    `Expected A2 to finish before B1 finished, got order: ${timeline.join(' -> ')}`
  );
});

test('workbook v3 deterministic verify_cmd gate intercepts failure and auto-fixes before invoking reviewer', async () => {
  let verifyAttempt = 0;
  const { deps, calls } = createMockJobDeps({
    '01 · 核心实现与自测': () => ({ last_message: 'Initial code written', changed_files: ['src/x.mjs'] }),
    '01c · 测试失败快速修复': (params) => {
      assert.ok(params.prompt.includes('FAIL'), 'autofix must receive failed gate output');
      return { last_message: 'Fixed failing test' };
    },
    '02 · 跨模型对抗审查': (params) => {
      assert.equal(params.output_schema, 'review_verdict');
      assert.ok(params.prompt.includes('src/x.mjs'), 'reviewer must receive objective changed_files');
      assert.ok(params.prompt.includes('PASS'), 'reviewer must receive post-autofix gate pass');
      return {
        last_message: JSON.stringify({
          verdict: 'PASS',
          summary: 'Clean after autofix',
          blocking_issues: [],
          non_blocking_notes: [],
          verification_commands: ['npm test'],
        }),
        structured_output: {
          verdict: 'PASS',
          summary: 'Clean after autofix',
          blocking_issues: [],
          non_blocking_notes: [],
          verification_commands: ['npm test'],
        },
      };
    },
    runVerifyCommand: async (cmd) => {
      verifyAttempt += 1;
      if (verifyAttempt === 1) {
        return {
          command: cmd,
          passed: false,
          exit_code: 1,
          timed_out: false,
          elapsed_sec: 0.1,
          stdout_tail: '',
          stderr_tail: 'AssertionError: expected 1 to equal 2',
        };
      }
      return {
        command: cmd,
        passed: true,
        exit_code: 0,
        timed_out: false,
        elapsed_sec: 0.1,
        stdout_tail: '10/10 passing',
        stderr_tail: '',
      };
    },
  });
  const engine = createWorkbookEngine(deps);

  const summary = await engine.startWorkbook({
    title: 'Gated Feature',
    goal: 'Implement feature with test gate',
    cwd: anchor,
    mode: 'implement_review_loop',
    verify_cmd: 'npm test',
    wait_seconds: 10,
  });

  assert.equal(summary.status, 'completed');
  assert.equal(verifyAttempt, 2);
  // Calls: step-1 (exec) -> autofix-1 (resume) -> step-2 (exec review)
  assert.equal(calls.length, 3);
  assert.equal(calls[1].kind, 'resume');
  assert.equal(calls[1].params.session_id, calls[0].sessionId);
  const reviewStep = summary.steps.find((s) => s.id === 'step-2');
  assert.equal(reviewStep.verdict, 'PASS');
});

test('workbook v3 expands round 2 rework and marks needs_attention when max_rework_rounds exhausted', async () => {
  const failingIssue = {
    id: 'P0-1',
    severity: 'P0',
    file: 'src/core.mjs',
    symbol: 'lock()',
    description: 'Deadlock remains',
    repro_evidence: 'hangs on re-entry',
    fix_hint: 'release before callback',
  };
  const reworkPayload = {
    verdict: 'REWORK',
    summary: 'Still broken',
    blocking_issues: [failingIssue],
    non_blocking_notes: [],
    verification_commands: [],
  };

  const { deps, calls } = createMockJobDeps({
    '01 · 核心实现与自测': () => ({ last_message: 'v1 done' }),
    '02 · 跨模型对抗审查': () => ({ last_message: JSON.stringify(reworkPayload), structured_output: reworkPayload }),
    '03 · 原会话定点返工': () => ({ last_message: 'r1 fix attempt' }),
    '04 · 复核验收': () => ({ last_message: JSON.stringify(reworkPayload), structured_output: reworkPayload }),
    '05 · 第 2 轮原会话返工': (params) => {
      assert.ok(params.prompt.includes('Deadlock remains'));
      return { last_message: 'r2 fix attempt' };
    },
    '06 · 第 2 轮复核验收': () => ({ last_message: JSON.stringify(reworkPayload), structured_output: reworkPayload }),
  });

  const engine = createWorkbookEngine(deps);
  const summary = await engine.startWorkbook({
    title: 'Stubborn Bug',
    goal: 'Fix lock deadlock',
    cwd: anchor,
    mode: 'implement_review_loop',
    max_rework_rounds: 2,
    wait_seconds: 10,
  });

  assert.equal(summary.status, 'needs_attention');
  assert.equal(summary.rework_rounds_used, 2);
  assert.equal(summary.final_verdict, 'REWORK');
  assert.equal(summary.remaining_issues.length, 1);
  assert.equal(summary.remaining_issues[0].id, 'P0-1');
  assert.equal(calls.length, 6);
  assert.equal(calls[4].kind, 'resume');
  assert.equal(calls[4].params.session_id, calls[0].sessionId);
});

test('workbook v3 pauses at approval_gate, supports wait_mode=step, and injects approval note on continue', async () => {
  let reworkPromptSeen = '';
  const { deps } = createMockJobDeps({
    '01 · 核心实现与自测': () => ({ last_message: 'done' }),
    '02 · 跨模型对抗审查': () => ({ last_message: 'Issue X\nVERDICT: REWORK' }),
    '03 · 原会话定点返工': (params) => {
      reworkPromptSeen = params.prompt;
      return { last_message: 'fixed with note' };
    },
    '04 · 复核验收': () => ({ last_message: 'All good\nVERDICT: PASS' }),
  });

  const engine = createWorkbookEngine(deps);
  const started = await engine.startWorkbook({
    title: 'Approval Gated WB',
    goal: 'Test human gate',
    cwd: anchor,
    mode: 'implement_review_loop',
    approval_gate: 'before_rework',
    wait_seconds: 0,
  });

  // Poll with step-level wakeup until it pauses at waiting_approval
  let snap = started;
  for (let i = 0; i < 10 && snap.status === 'running'; i++) {
    snap = await engine.getWorkbookStatus({
      workbook_id: started.workbook_id,
      wait_seconds: 2,
      wait_mode: 'step',
      since_revision: snap.revision,
    });
  }

  assert.equal(snap.status, 'waiting_approval');
  assert.equal(snap.waiting_step.id, 'step-3');

  const resumed = await engine.approveWorkbook({
    workbook_id: started.workbook_id,
    decision: 'continue',
    note: 'Please preserve public API signature',
    wait_seconds: 10,
    wait_mode: 'done',
  });

  assert.equal(resumed.status, 'completed');
  assert.ok(reworkPromptSeen.includes('Please preserve public API signature'));
});

test('workbook v3 custom DAG supports fork_from_step inheriting parent session_id', async () => {
  const { deps, calls } = createMockJobDeps({
    '01 · 仓库侦察': () => ({ last_message: 'Scouted repo map' }),
    '02 · 分叉支线 A': () => ({ last_message: 'Branch A done' }),
    '03 · 分叉支线 B': () => ({ last_message: 'Branch B done' }),
  });
  const engine = createWorkbookEngine(deps);

  const summary = await engine.startWorkbook({
    title: 'Warm Fork DAG',
    cwd: anchor,
    mode: 'custom',
    wait_seconds: 10,
    steps: [
      { id: 'scout', title: '01 · 仓库侦察', role: 'audit', prompt: 'scout repo' },
      { id: 'branch-a', title: '02 · 分叉支线 A', role: 'implement', depends_on: ['scout'], fork_from_step: 'scout', prompt: 'do A' },
      { id: 'branch-b', title: '03 · 分叉支线 B', role: 'implement', depends_on: ['scout'], fork_from_step: 'scout', prompt: 'do B' },
    ],
  });

  assert.equal(summary.status, 'completed');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].kind, 'exec');
  assert.equal(calls[1].kind, 'fork');
  assert.equal(calls[2].kind, 'fork');
  assert.equal(calls[1].params.session_id, calls[0].sessionId);
  assert.equal(calls[2].params.session_id, calls[0].sessionId);
});

test('workbook v3 dynamically resolves default implement/review models from routing.json', async () => {
  updateRoutingSettings({
    presets: {
      deep: { model: 'custom-impl-model', reasoning_effort: 'high' },
      fast: { model: 'custom-review-model', reasoning_effort: 'low' },
    },
  });
  const { deps, calls } = createMockJobDeps({
    '01 · 核心实现与自测': () => ({ last_message: 'ok' }),
    '02 · 跨模型对抗审查': () => ({ last_message: 'VERDICT: PASS' }),
  });
  const engine = createWorkbookEngine(deps);

  const summary = await engine.startWorkbook({
    title: 'Dynamic Routing WB',
    goal: 'Check model resolution',
    cwd: anchor,
    mode: 'implement_review_loop',
    wait_seconds: 10,
  });

  assert.equal(summary.status, 'completed');
  assert.equal(calls[0].params.model, 'custom-impl-model');
  assert.equal(calls[1].params.model, 'custom-review-model');
});
