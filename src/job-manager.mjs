import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { getCodexInfo, resolveCodexBinary } from './codex-locator.mjs';
import {
  captureGitBaseline,
  collectGitEvidence,
  runVerifyCommand,
  summarizeCommands,
} from './evidence.mjs';
import {
  buildJobSummary,
  enqueueJobPersist,
  ensureLedgerDirs,
  flushPendingLedgerWritesSync,
  formatPersistedJobSnapshot,
  getAnchorDir,
  loadJobDetail,
  loadJobIndex,
  markStaleRunningJobsInterrupted,
  saveJobRecord,
} from './ledger.mjs';
import { getModelsCatalog, getRoutingSettings, resolveEffectiveModelConfig } from './models-catalog.mjs';
import {
  parseStructuredOutput,
  resolveOutputSchema,
  writeTempSchemaFile,
} from './schemas.mjs';

const MAX_FINISHED_JOBS = 50;
const MAX_RECENT_EVENTS = 40;
const MAX_TAIL_LINES = 30;
const MAX_EVENT_LEN = 300;
const MAX_TERMINAL_LINES = 600;
const MAX_TRANSCRIPT_ITEMS = 300;
const LEDGER_THROTTLE_MS = 1000;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_DURATION_SECONDS = 900;
const DEFAULT_IDLE_TIMEOUT_SECONDS = 300;
const WATCHDOG_INTERVAL_MS = 2000;

const jobs = new Map();
const pendingQueue = [];
let activeRunningCount = 0;

// Initialize persistent ledger and recover any stale running entries from previous crashes/restarts.
ensureLedgerDirs();
markStaleRunningJobsInterrupted(new Set());

function getMaxConcurrency() {
  const raw = Number(process.env.CODEX_MAX_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 32) {
    return Math.floor(raw);
  }
  return DEFAULT_MAX_CONCURRENCY;
}

function getDefaultUseAnchorProject() {
  return String(process.env.CODEX_DEFAULT_ANCHOR_CWD || '').trim().toLowerCase() === 'true';
}

function getTempDir() {
  const configured = process.env.CODEX_TEMP_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(os.tmpdir(), 'codex-mcp');
}

function ensureTempDir() {
  fs.mkdirSync(getTempDir(), { recursive: true });
}

function truncateText(text, maxLen = MAX_EVENT_LEN) {
  const str = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 3)}...`;
}

function defaultTaskNameFromPrompt(prompt, fallback) {
  const clean = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 36 ? `${clean.slice(0, 33)}...` : clean;
}

function clampTimeoutSeconds(val, fallback, { min = 10, max = 3600 } = {}) {
  if (val === undefined || val === null) return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  if (num <= 0) return 0; // 0 disables watchdog
  return Math.min(Math.max(num, min), max);
}

function pushRing(arr, item, maxLen) {
  arr.push(item);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

function pushTerminalLine(job, level, text) {
  const raw = String(text ?? '');
  const trimmedEnd = raw.replace(/\s+$/, '');
  if (!trimmedEnd) return;
  const truncated = trimmedEnd.length > 500 ? `${trimmedEnd.slice(0, 497)}...` : trimmedEnd;
  pushRing(
    job.terminalLines,
    {
      ts: new Date().toISOString().slice(11, 19),
      level,
      text: truncated,
    },
    MAX_TERMINAL_LINES
  );
}

function formatCliArgsPreview(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-o' || a === '--output-schema') && i + 1 < args.length) {
      out.push(a, path.basename(args[i + 1]));
      i++;
      continue;
    }
    out.push(/\s/.test(a) ? `"${a}"` : a);
  }
  return out.join(' ');
}

function formatContextPackHeader(contextPack) {
  if (!contextPack || typeof contextPack !== 'object') return '';
  const lines = ['[Task Contract / Context Pack]'];
  if (Array.isArray(contextPack.files) && contextPack.files.length > 0) {
    lines.push('- Key Files / Scope:');
    for (const f of contextPack.files.slice(0, 40)) {
      lines.push(`  - ${String(f)}`);
    }
  }
  if (Array.isArray(contextPack.invariants) && contextPack.invariants.length > 0) {
    lines.push('- Hard Invariants:');
    for (const inv of contextPack.invariants.slice(0, 20)) {
      lines.push(`  - ${String(inv)}`);
    }
  }
  if (Array.isArray(contextPack.forbidden_paths) && contextPack.forbidden_paths.length > 0) {
    lines.push('- Forbidden Paths (DO NOT MODIFY):');
    for (const fp of contextPack.forbidden_paths.slice(0, 20)) {
      lines.push(`  - ${String(fp)}`);
    }
  }
  if (contextPack.verify_cmd) {
    lines.push(`- Expected Verification Command: \`${String(contextPack.verify_cmd)}\``);
  }
  if (contextPack.notes) {
    lines.push(`- Notes: ${String(contextPack.notes)}`);
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

function appendJsonTerminalLines(job, event) {
  const type = event?.type;
  if (!type) return;

  if (type === 'thread.started') {
    pushTerminalLine(job, 'session', `[SESSION] thread_id=${event.thread_id || 'unknown'}`);
    return;
  }
  if (type === 'turn.started') {
    pushTerminalLine(job, 'info', '[TURN] started');
    return;
  }
  if (type === 'turn.completed') {
    const u = event.usage || {};
    pushTerminalLine(
      job,
      'done',
      `[DONE] tokens: in=${u.input_tokens ?? 0} cached=${u.cached_input_tokens ?? 0} out=${u.output_tokens ?? 0} reasoning=${u.reasoning_output_tokens ?? 0}`
    );
    return;
  }
  if (type === 'error') {
    pushTerminalLine(job, 'error', `[ERROR] ${event.message || JSON.stringify(event)}`);
    return;
  }
  if (type === 'item.started' && event.item?.type === 'command_execution') {
    pushTerminalLine(job, 'cmd', `$ ${event.item.command || ''}`);
    return;
  }
  if (type === 'item.completed') {
    const item = event.item || {};
    const itemType = item.type;
    if (itemType === 'command_execution') {
      pushTerminalLine(job, 'info', `[EXIT ${item.exit_code ?? '?'}] ${item.command || ''}`);
      const rawOut = item.aggregated_output ?? item.output ?? '';
      if (typeof rawOut === 'string' && rawOut.trim()) {
        const lines = rawOut.split(/\r?\n/).slice(0, 25);
        for (const l of lines) {
          if (l.trim()) {
            pushTerminalLine(job, 'stdout', l.slice(0, 400));
          }
        }
      }
      return;
    }
    if (itemType === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      if (changes.length === 0) {
        pushTerminalLine(job, 'file', '[FILE] modified files');
      } else {
        for (const ch of changes.slice(0, 20)) {
          const p = ch?.path || ch?.file || JSON.stringify(ch);
          const k = ch?.kind ? `${ch.kind} ` : '';
          pushTerminalLine(job, 'file', `[FILE] ${k}${p}`);
        }
      }
      return;
    }
    if (itemType === 'reasoning') {
      const summaryText =
        typeof item.text === 'string'
          ? item.text
          : Array.isArray(item.summary)
            ? item.summary.join(' ')
            : '';
      if (summaryText.trim()) {
        pushTerminalLine(job, 'info', `[THINK] ${truncateText(summaryText, 240)}`);
      }
      return;
    }
    if (itemType === 'agent_message') {
      const msg = String(item.text || '');
      const lines = msg.split(/\r?\n/).slice(0, 80);
      let first = true;
      for (const l of lines) {
        if (!l.trim() && first) continue;
        pushTerminalLine(job, 'agent', first ? `[CODEX] ${l}` : `        ${l}`);
        first = false;
      }
      return;
    }
    if (itemType === 'error') {
      pushTerminalLine(job, 'error', `[ERROR] ${item.message || JSON.stringify(item)}`);
    }
  }
}

function appendJsonTranscriptItem(job, event) {
  const type = event?.type;
  if (!type) return;

  if (type === 'turn.completed') {
    pushRing(
      job.transcriptItems,
      {
        kind: 'turn_done',
        usage: event.usage || null,
      },
      MAX_TRANSCRIPT_ITEMS
    );
    return;
  }

  if (type === 'error') {
    pushRing(
      job.transcriptItems,
      {
        kind: 'error',
        text: String(event.message || JSON.stringify(event)),
      },
      MAX_TRANSCRIPT_ITEMS
    );
    return;
  }

  if (type === 'item.started' && event.item?.type === 'command_execution') {
    pushRing(
      job.transcriptItems,
      {
        id: event.item.id || null,
        kind: 'command',
        command: event.item.command || '',
        status: 'running',
        exit_code: null,
        output: '',
      },
      MAX_TRANSCRIPT_ITEMS
    );
    return;
  }

  if (type === 'item.completed') {
    const item = event.item || {};
    const itemType = item.type;
    if (itemType === 'command_execution') {
      const rawOut = String(item.aggregated_output ?? item.output ?? '').slice(0, 8000);
      const existing = item.id
        ? job.transcriptItems.find((x) => x.kind === 'command' && x.id === item.id)
        : null;
      if (existing) {
        existing.status = 'done';
        existing.exit_code = item.exit_code ?? null;
        existing.output = rawOut;
      } else {
        pushRing(
          job.transcriptItems,
          {
            id: item.id || null,
            kind: 'command',
            command: item.command || '',
            status: 'done',
            exit_code: item.exit_code ?? null,
            output: rawOut,
          },
          MAX_TRANSCRIPT_ITEMS
        );
      }
      return;
    }

    if (itemType === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      for (const ch of changes) {
        const p = ch?.path || ch?.file;
        if (p) job.recordedFileChanges.push(p);
      }
      pushRing(
        job.transcriptItems,
        {
          kind: 'file_change',
          changes,
        },
        MAX_TRANSCRIPT_ITEMS
      );
      return;
    }

    if (itemType === 'reasoning') {
      const summaryText =
        typeof item.text === 'string'
          ? item.text
          : Array.isArray(item.summary)
            ? item.summary.join(' ')
            : '';
      if (summaryText.trim()) {
        pushRing(
          job.transcriptItems,
          {
            kind: 'reasoning',
            text: summaryText.trim(),
          },
          MAX_TRANSCRIPT_ITEMS
        );
      }
      return;
    }

    if (itemType === 'agent_message') {
      const text = String(item.text || '');
      if (text.trim()) {
        pushRing(
          job.transcriptItems,
          {
            kind: 'agent_message',
            text,
          },
          MAX_TRANSCRIPT_ITEMS
        );
      }
      return;
    }

    if (itemType === 'error') {
      pushRing(
        job.transcriptItems,
        {
          kind: 'error',
          text: String(item.message || JSON.stringify(item)),
        },
        MAX_TRANSCRIPT_ITEMS
      );
    }
  }
}

function validateDirectory(dirPath, fieldName) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error(`${fieldName} must be a non-empty directory path.`);
  }
  const resolved = path.resolve(dirPath.trim());
  if (!fs.existsSync(resolved)) {
    throw new Error(`${fieldName} does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`${fieldName} is not a directory: ${resolved}`);
  }
  return resolved;
}

function validateNonEmptyString(val, fieldName) {
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  return val;
}

function pruneFinishedJobs() {
  const finished = [];
  for (const job of jobs.values()) {
    if (job.status !== 'running' && job.status !== 'queued') {
      finished.push(job);
    }
  }
  if (finished.length <= MAX_FINISHED_JOBS) return;
  finished.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  const toRemove = finished.length - MAX_FINISHED_JOBS;
  for (let i = 0; i < toRemove; i++) {
    jobs.delete(finished[i].id);
  }
}

function summarizeJsonEvent(event) {
  const type = event?.type;
  if (!type) return null;

  if (type === 'thread.started') {
    return `thread.started (${event.thread_id || 'unknown'})`;
  }
  if (type === 'turn.started') {
    return 'turn.started';
  }
  if (type === 'turn.completed') {
    const out = event.usage?.output_tokens ?? '?';
    const inp = event.usage?.input_tokens ?? '?';
    return `turn.completed (in=${inp}, out=${out})`;
  }
  if (type === 'error') {
    return truncateText(`error: ${event.message || JSON.stringify(event)}`);
  }
  if (type === 'item.started' || type === 'item.completed') {
    const item = event.item || {};
    const itemType = item.type || 'item';
    if (itemType === 'agent_message') {
      return truncateText(`${type} [agent_message]: ${item.text || ''}`);
    }
    if (itemType === 'command_execution') {
      const cmd = item.command || '';
      const exit = item.exit_code !== undefined ? ` exit=${item.exit_code}` : '';
      return truncateText(`${type} [command${exit}]: ${cmd}`);
    }
    if (itemType === 'file_change') {
      const count = Array.isArray(item.changes) ? item.changes.length : '';
      return truncateText(`${type} [file_change${count ? ` x${count}` : ''}]`);
    }
    if (itemType === 'error') {
      return truncateText(`${type} [error]: ${item.message || ''}`);
    }
    return truncateText(`${type} [${itemType}]: ${item.text || item.status || ''}`);
  }
  return truncateText(type);
}

function buildLedgerRecord(job) {
  const endMs = job.finishedAt ?? Date.now();
  const elapsedSec = Number(((endMs - job.startedAt) / 1000).toFixed(2));
  return {
    job_id: job.id,
    kind: job.kind,
    group: job.group,
    task_name: job.taskName,
    status: job.status,
    session_id: job.sessionId,
    parent_session_id: job.parentSessionId || null,
    model: job.model,
    reasoning_effort: job.reasoningEffort,
    preset: job.preset,
    sandbox: job.sandbox,
    cwd: job.cwd,
    target_cwd: job.targetCwd,
    anchor_cwd: job.anchorCwd,
    use_anchor_project: job.useAnchorProject,
    prompt: job.prompt,
    output_schema: job.outputSchemaName || null,
    verify_cmd: job.verifyCmd || null,
    started_at_ms: job.startedAt,
    spawned_at_ms: job.spawnedAt,
    finished_at_ms: job.finishedAt,
    elapsed_sec: elapsedSec,
    exit_code: job.exitCode,
    signal: job.signal,
    usage: job.usage,
    changed_files: [...job.changedFiles],
    git_diff_stat: job.gitDiffStat || '',
    commands_summary: job.commandsSummary.map((c) => ({ ...c })),
    verify_result: job.verifyResult || null,
    structured_output: job.structuredOutput || null,
    recent_events: [...job.recentEvents],
    stderr_tail: [...job.stderrTail],
    terminal_lines: [...job.terminalLines],
    transcript_items: job.transcriptItems.map((item) => ({ ...item })),
    last_message: job.lastMessage || job.lastAgentMessage || '',
    error: job.error,
  };
}

function persistJob(job, { force = false, sync = false } = {}) {
  const now = Date.now();
  if (!force && !sync && now - job.lastLedgerFlushAt < LEDGER_THROTTLE_MS) {
    return;
  }
  job.lastLedgerFlushAt = now;
  const record = buildLedgerRecord(job);
  try {
    if (sync) {
      saveJobRecord(record);
    } else {
      enqueueJobPersist(record, { immediate: force });
    }
  } catch (err) {
    process.stderr.write(`[codex-executor] Failed to persist job ${job.id}: ${err.message}\n`);
  }
}

function formatJobSnapshot(job) {
  return formatPersistedJobSnapshot(buildLedgerRecord(job));
}

function cleanupTempFile(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup failure
  }
}

function terminateProcessTree(child) {
  const pid = child?.pid;
  if (pid && process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
  }
  try {
    child?.kill();
  } catch {
    // ignore
  }
}

function drainQueue() {
  const limit = getMaxConcurrency();
  while (activeRunningCount < limit && pendingQueue.length > 0) {
    const nextJob = pendingQueue.shift();
    if (!nextJob || nextJob.cancelRequested || nextJob.status !== 'queued') {
      continue;
    }
    launchJobProcess(nextJob);
  }
}

function launchJobProcess(job) {
  if (job.cancelRequested) {
    return;
  }

  activeRunningCount += 1;
  job.status = 'running';
  job.spawnedAt = Date.now();
  job.lastActivityAt = job.spawnedAt;

  if (job.sandbox !== 'read-only') {
    job.gitBaseline = captureGitBaseline(job.targetCwd);
  }

  pushTerminalLine(job, 'cmd', `$ codex ${formatCliArgsPreview(job.args)}`);
  pushTerminalLine(
    job,
    'info',
    `[GROUP] ${job.group} | [TASK] ${job.taskName} | [MODEL] ${job.model || 'default'} (${job.reasoningEffort || 'default'}) | [TARGET] ${job.targetCwd}`
  );
  persistJob(job, { force: true });

  const child = spawn(job.codexBin, job.args, {
    cwd: job.cwd,
    env: process.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  job.child = child;

  if (typeof job.stdinText === 'string' && job.stdinText.length > 0) {
    child.stdin.write(job.stdinText, 'utf8');
  }
  child.stdin.end();

  // Watchdog checking max_duration_seconds and idle_timeout_seconds
  if (job.maxDurationSeconds > 0 || job.idleTimeoutSeconds > 0) {
    job.watchdogTimer = setInterval(() => {
      if (job.status !== 'running' || job.cancelRequested || job.timeoutReason) return;
      const now = Date.now();
      if (job.maxDurationSeconds > 0 && now - job.spawnedAt >= job.maxDurationSeconds * 1000) {
        job.timeoutReason = `Job exceeded max_duration_seconds (${job.maxDurationSeconds}s)`;
        pushTerminalLine(job, 'error', `[TIMEOUT] ${job.timeoutReason}`);
        terminateProcessTree(job.child);
        return;
      }
      if (job.idleTimeoutSeconds > 0 && now - job.lastActivityAt >= job.idleTimeoutSeconds * 1000) {
        job.timeoutReason = `Job produced no output for idle_timeout_seconds (${job.idleTimeoutSeconds}s)`;
        pushTerminalLine(job, 'error', `[IDLE TIMEOUT] ${job.timeoutReason}`);
        terminateProcessTree(job.child);
      }
    }, WATCHDOG_INTERVAL_MS);
    job.watchdogTimer.unref?.();
  }

  const stdoutRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutRl.on('line', (line) => {
    job.lastActivityAt = Date.now();
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }

    let gotSessionId = false;
    if (parsed && typeof parsed === 'object' && parsed.type) {
      if (parsed.type === 'thread.started' && parsed.thread_id) {
        job.sessionId = parsed.thread_id;
        gotSessionId = true;
      }
      if (parsed.type === 'item.completed' && parsed.item?.type === 'agent_message') {
        const msgText = parsed.item.text || '';
        if (msgText) {
          job.lastAgentMessage = msgText;
        }
      }
      if (parsed.type === 'turn.completed') {
        job.usage = parsed.usage || null;
      }
      const summary = summarizeJsonEvent(parsed);
      if (summary) {
        pushRing(job.recentEvents, summary, MAX_RECENT_EVENTS);
      }
      appendJsonTerminalLines(job, parsed);
      appendJsonTranscriptItem(job, parsed);
    } else {
      pushRing(job.nonJsonStdout, line.slice(0, 1000), MAX_TAIL_LINES);
      pushRing(job.recentEvents, truncateText(line), MAX_RECENT_EVENTS);
      pushTerminalLine(job, 'stdout', line);
    }

    persistJob(job, { force: gotSessionId });
  });

  const stderrRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
  stderrRl.on('line', (line) => {
    job.lastActivityAt = Date.now();
    if (line.trim()) {
      pushRing(job.stderrTail, truncateText(line, 500), MAX_TAIL_LINES);
      pushTerminalLine(job, 'stderr', `[STDERR] ${line}`);
      persistJob(job);
    }
  });

  let finalized = false;
  async function finalize({ code = null, signal = null, err = null }) {
    if (finalized) return;
    finalized = true;

    if (job.watchdogTimer) {
      clearInterval(job.watchdogTimer);
      job.watchdogTimer = null;
    }

    try {
      stdoutRl.close();
    } catch {}
    try {
      stderrRl.close();
    } catch {}

    let fileMessage = '';
    if (job.outputFile) {
      try {
        if (fs.existsSync(job.outputFile)) {
          fileMessage = fs.readFileSync(job.outputFile, 'utf8').trim();
        }
      } catch {
        // ignore read failure
      }
      cleanupTempFile(job.outputFile);
    }
    cleanupTempFile(job.schemaFile);

    if (fileMessage) {
      job.lastMessage = fileMessage;
    } else if (job.lastAgentMessage) {
      job.lastMessage = job.lastAgentMessage;
    } else if (job.nonJsonStdout.length > 0) {
      job.lastMessage = job.nonJsonStdout.join('\n');
    } else {
      job.lastMessage = '';
    }

    // Parse structured JSON output if --output-schema was requested
    if (job.outputSchemaName && job.lastMessage) {
      const parsed = parseStructuredOutput(job.lastMessage);
      if (parsed.ok) {
        job.structuredOutput = parsed.data;
      }
    }

    // Collect objective command & file evidence
    job.commandsSummary = summarizeCommands(job.transcriptItems);
    if (job.sandbox !== 'read-only' || job.recordedFileChanges.length > 0) {
      const ev = collectGitEvidence(job.targetCwd, job.gitBaseline, job.recordedFileChanges);
      job.changedFiles = ev.changed_files;
      job.gitDiffStat = ev.git_diff_stat;
    }

    job.exitCode = code;
    job.signal = signal;

    if (job.timeoutReason) {
      job.error = job.timeoutReason;
    } else if (err) {
      job.error = err.message || String(err);
    }

    const cliSucceeded = !job.cancelRequested && !job.timeoutReason && !err && code === 0;

    // Optional deterministic post-run verification command (0 LLM tokens)
    if (cliSucceeded && job.verifyCmd) {
      pushTerminalLine(job, 'cmd', `[VERIFY] $ ${job.verifyCmd}`);
      persistJob(job, { force: true });
      try {
        const vr = await runVerifyCommand(job.verifyCmd, job.targetCwd, {
          timeoutSeconds: job.verifyTimeoutSeconds,
        });
        job.verifyResult = vr;
        pushRing(
          job.transcriptItems,
          {
            kind: 'verify',
            command: vr.command,
            passed: vr.passed,
            exit_code: vr.exit_code,
            timed_out: vr.timed_out,
            elapsed_sec: vr.elapsed_sec,
            output: [vr.stdout_tail, vr.stderr_tail].filter(Boolean).join('\n'),
          },
          MAX_TRANSCRIPT_ITEMS
        );
        pushTerminalLine(
          job,
          vr.passed ? 'done' : 'error',
          `[VERIFY ${vr.passed ? 'PASS' : 'FAIL'}] exit=${vr.exit_code ?? 'timeout'} elapsed=${vr.elapsed_sec}s`
        );
        pushRing(
          job.recentEvents,
          `verify.${vr.passed ? 'passed' : 'failed'} (${vr.elapsed_sec}s): ${truncateText(vr.command, 120)}`,
          MAX_RECENT_EVENTS
        );
      } catch (vErr) {
        job.verifyResult = {
          command: job.verifyCmd,
          passed: false,
          exit_code: null,
          timed_out: false,
          elapsed_sec: 0,
          stdout_tail: '',
          stderr_tail: vErr.message || String(vErr),
        };
      }
    }

    job.finishedAt = Date.now();

    if (job.cancelRequested) {
      job.status = 'cancelled';
    } else if (cliSucceeded) {
      job.status = 'completed';
    } else {
      job.status = 'failed';
      if (!job.error && code !== null && code !== 0) {
        job.error = `Codex exited with code ${code}`;
      }
    }

    const elapsedSec = Number(((job.finishedAt - job.startedAt) / 1000).toFixed(2));
    pushTerminalLine(
      job,
      job.status === 'failed' ? 'error' : 'done',
      `[FINISHED] status=${job.status} exit=${code ?? 'null'} elapsed=${elapsedSec}s`
    );

    activeRunningCount = Math.max(0, activeRunningCount - 1);
    persistJob(job, { force: true, sync: true });
    pruneFinishedJobs();
    job.resolveDone(job);
    drainQueue();
  }

  child.on('error', (err) => {
    finalize({ code: null, signal: null, err });
  });

  child.on('close', (code, signal) => {
    finalize({ code, signal, err: null });
  });
}

function createJob({
  kind,
  group,
  taskName,
  model,
  reasoningEffort,
  preset,
  sandbox,
  args,
  spawnCwd,
  targetCwd,
  anchorCwd,
  useAnchorProject,
  prompt,
  stdinText,
  outputFile,
  schemaFile = null,
  outputSchemaName = null,
  parentSessionId = null,
  verifyCmd = null,
  verifyTimeoutSeconds = 120,
  maxDurationSeconds = DEFAULT_MAX_DURATION_SECONDS,
  idleTimeoutSeconds = DEFAULT_IDLE_TIMEOUT_SECONDS,
  codexBin,
}) {
  ensureTempDir();
  const jobId = `codex_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;

  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const job = {
    id: jobId,
    kind,
    group: group || '默认任务组',
    taskName: taskName || jobId,
    model: model || null,
    reasoningEffort: reasoningEffort || null,
    preset: preset || null,
    sandbox: sandbox || null,
    cwd: spawnCwd,
    targetCwd: targetCwd || spawnCwd,
    anchorCwd: anchorCwd || null,
    useAnchorProject: Boolean(useAnchorProject),
    prompt: prompt || '',
    stdinText: stdinText || '',
    args,
    codexBin,
    outputFile,
    schemaFile,
    outputSchemaName,
    parentSessionId,
    verifyCmd: verifyCmd ? String(verifyCmd).trim() : null,
    verifyTimeoutSeconds,
    maxDurationSeconds,
    idleTimeoutSeconds,
    status: 'queued',
    sessionId: null,
    startedAt: Date.now(),
    spawnedAt: null,
    lastActivityAt: Date.now(),
    finishedAt: null,
    exitCode: null,
    signal: null,
    error: null,
    timeoutReason: null,
    cancelRequested: false,
    gitBaseline: null,
    recordedFileChanges: [],
    changedFiles: [],
    gitDiffStat: '',
    commandsSummary: [],
    verifyResult: null,
    structuredOutput: null,
    lastAgentMessage: '',
    lastMessage: '',
    usage: null,
    recentEvents: [],
    nonJsonStdout: [],
    stderrTail: [],
    terminalLines: [],
    transcriptItems: [],
    lastLedgerFlushAt: 0,
    watchdogTimer: null,
    child: null,
    donePromise,
    resolveDone,
  };

  jobs.set(jobId, job);

  if (activeRunningCount < getMaxConcurrency()) {
    launchJobProcess(job);
  } else {
    pushTerminalLine(
      job,
      'info',
      `[QUEUED] Waiting for concurrency slot (max=${getMaxConcurrency()}, active=${activeRunningCount})`
    );
    pushRing(job.recentEvents, `queued (active=${activeRunningCount}/${getMaxConcurrency()})`, MAX_RECENT_EVENTS);
    pendingQueue.push(job);
    persistJob(job, { force: true });
  }

  return job;
}

export async function waitForJob(jobId, waitSeconds = 120) {
  const job = jobs.get(jobId);
  if (!job) {
    const persisted = loadJobDetail(jobId);
    if (persisted) return formatPersistedJobSnapshot(persisted);
    throw new Error(`Unknown job_id: ${jobId}`);
  }

  const rawWait = Number(waitSeconds);
  const clampedWait = Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), 600) : 120;

  if ((job.status !== 'running' && job.status !== 'queued') || clampedWait <= 0) {
    return formatJobSnapshot(job);
  }

  let timer = null;
  try {
    await Promise.race([
      job.donePromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, clampedWait * 1000);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }

  return formatJobSnapshot(job);
}

export async function startExec(params = {}) {
  const prompt = validateNonEmptyString(params.prompt, 'prompt');
  const targetCwd = validateDirectory(params.cwd, 'cwd');

  const sandbox = params.sandbox || 'workspace-write';
  const allowedSandboxes = new Set(['read-only', 'workspace-write', 'danger-full-access']);
  if (!allowedSandboxes.has(sandbox)) {
    throw new Error(`Invalid sandbox mode: ${sandbox}`);
  }

  const approvalPolicy = params.approval_policy || 'never';
  const allowedApprovals = new Set(['never', 'on-request']);
  if (!allowedApprovals.has(approvalPolicy)) {
    throw new Error(`Invalid approval_policy: ${approvalPolicy}`);
  }

  const group =
    typeof params.group === 'string' && params.group.trim() ? params.group.trim() : '默认任务组';
  const taskName =
    typeof params.task_name === 'string' && params.task_name.trim()
      ? params.task_name.trim()
      : defaultTaskNameFromPrompt(prompt, 'codex-task');

  const worktree = params.worktree === true;
  const useAnchorProject = worktree
    ? false
    : params.use_anchor_project !== undefined
      ? Boolean(params.use_anchor_project)
      : getDefaultUseAnchorProject();

  const anchorDir = getAnchorDir();
  if (useAnchorProject) {
    fs.mkdirSync(anchorDir, { recursive: true });
  }
  const spawnCwd = useAnchorProject ? anchorDir : targetCwd;

  const modelCfg = resolveEffectiveModelConfig({
    model: params.model,
    reasoning_effort: params.reasoning_effort,
    preset: params.preset,
  });

  const resolvedSchema = resolveOutputSchema(params.output_schema);
  const { path: codexBin } = resolveCodexBinary();
  ensureTempDir();
  const tempToken = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const outputFile = path.join(getTempDir(), `out_${tempToken}.txt`);
  const schemaFile = resolvedSchema
    ? writeTempSchemaFile(getTempDir(), tempToken, resolvedSchema.schema)
    : null;

  const args = [
    'exec',
    '--json',
    '-C',
    spawnCwd,
    '-s',
    sandbox,
    '-c',
    `approval_policy="${approvalPolicy}"`,
    '-o',
    outputFile,
  ];

  if (modelCfg.cliModelArg) {
    args.push('-m', modelCfg.cliModelArg);
  }
  if (modelCfg.cliEffortArg) {
    args.push('-c', `model_reasoning_effort="${modelCfg.cliEffortArg}"`);
  }
  if (schemaFile) {
    args.push('--output-schema', schemaFile);
  }

  const extraDirs = new Map();
  const sameAsAnchor =
    path.resolve(targetCwd).toLowerCase() === path.resolve(spawnCwd).toLowerCase();
  if (useAnchorProject && !sameAsAnchor) {
    extraDirs.set(targetCwd.toLowerCase(), targetCwd);
  }
  if (Array.isArray(params.add_dirs)) {
    for (const dir of params.add_dirs) {
      const validDir = validateDirectory(dir, 'add_dirs item');
      extraDirs.set(validDir.toLowerCase(), validDir);
    }
  }
  for (const validDir of extraDirs.values()) {
    args.push('--add-dir', validDir);
  }

  if (Array.isArray(params.images)) {
    for (const img of params.images) {
      const imgPath = validateNonEmptyString(img, 'images item');
      args.push('-i', path.resolve(imgPath));
    }
  }
  if (worktree) {
    args.push('--worktree');
  }
  if (params.skip_git_repo_check !== false) {
    args.push('--skip-git-repo-check');
  }
  if (params.ephemeral === true) {
    args.push('--ephemeral');
  }

  args.push('-');

  const promptParts = [];
  if (useAnchorProject && !sameAsAnchor) {
    promptParts.push(
      [
        '[Antigravity Orchestrator Context]',
        `- Task Group: ${group}`,
        `- Task Name: ${taskName}`,
        `- Anchor Workspace: ${spawnCwd}`,
        `- Target Working Directory: ${targetCwd}`,
        'Perform all file reads, edits, and verification commands inside the Target Working Directory above.',
      ].join('\n')
    );
  }
  const contractHeader = formatContextPackHeader(params.context_pack);
  if (contractHeader) {
    promptParts.push(contractHeader);
  }
  promptParts.push(prompt);
  const stdinPrompt = promptParts.join('\n\n');

  const effectiveVerifyCmd =
    (typeof params.verify_cmd === 'string' && params.verify_cmd.trim()) ||
    (typeof params.context_pack?.verify_cmd === 'string' && params.context_pack.verify_cmd.trim()) ||
    null;

  const job = createJob({
    kind: 'exec',
    group,
    taskName,
    model: modelCfg.effectiveModel,
    reasoningEffort: modelCfg.effectiveReasoningEffort,
    preset: modelCfg.presetUsed,
    sandbox,
    args,
    spawnCwd,
    targetCwd,
    anchorCwd: useAnchorProject ? spawnCwd : null,
    useAnchorProject,
    prompt,
    stdinText: stdinPrompt,
    outputFile,
    schemaFile,
    outputSchemaName: resolvedSchema?.name || null,
    verifyCmd: effectiveVerifyCmd,
    verifyTimeoutSeconds: clampTimeoutSeconds(params.verify_timeout_seconds, 120, { min: 5, max: 600 }),
    maxDurationSeconds: clampTimeoutSeconds(params.max_duration_seconds, DEFAULT_MAX_DURATION_SECONDS),
    idleTimeoutSeconds: clampTimeoutSeconds(params.idle_timeout_seconds, DEFAULT_IDLE_TIMEOUT_SECONDS, { min: 15 }),
    codexBin,
  });

  const waitSec = params.wait_seconds === undefined ? 120 : params.wait_seconds;
  return waitForJob(job.id, waitSec);
}

function findSessionMetadata(sessionId) {
  if (!sessionId || sessionId === 'last') return null;
  for (const job of jobs.values()) {
    if (job.sessionId === sessionId) {
      return {
        group: job.group,
        task_name: job.taskName,
        target_cwd: job.targetCwd,
        anchor_cwd: job.anchorCwd,
        use_anchor_project: job.useAnchorProject,
        sandbox: job.sandbox,
      };
    }
  }
  const index = loadJobIndex();
  return index.find((item) => item && item.session_id === sessionId) || null;
}

export async function startResume(params = {}) {
  const sessionId = validateNonEmptyString(params.session_id, 'session_id').trim();
  const prompt = validateNonEmptyString(params.prompt, 'prompt');

  const prior = findSessionMetadata(sessionId);
  const targetCwd = params.cwd
    ? validateDirectory(params.cwd, 'cwd')
    : prior?.target_cwd && fs.existsSync(prior.target_cwd)
      ? prior.target_cwd
      : process.cwd();

  const worktree = params.worktree === true;
  const useAnchorProject = worktree
    ? false
    : params.use_anchor_project !== undefined
      ? Boolean(params.use_anchor_project)
      : prior?.use_anchor_project ?? getDefaultUseAnchorProject();
  const anchorDir = prior?.anchor_cwd || getAnchorDir();
  const spawnCwd = useAnchorProject && fs.existsSync(anchorDir) ? anchorDir : targetCwd;

  const group =
    typeof params.group === 'string' && params.group.trim()
      ? params.group.trim()
      : prior?.group || '默认任务组';
  const taskName =
    typeof params.task_name === 'string' && params.task_name.trim()
      ? params.task_name.trim()
      : prior?.task_name
        ? `${prior.task_name} (返工)`
        : defaultTaskNameFromPrompt(prompt, 'codex-resume');

  const approvalPolicy = params.approval_policy || 'never';
  const allowedApprovals = new Set(['never', 'on-request']);
  if (!allowedApprovals.has(approvalPolicy)) {
    throw new Error(`Invalid approval_policy: ${approvalPolicy}`);
  }

  const modelCfg = resolveEffectiveModelConfig({
    model: params.model,
    reasoning_effort: params.reasoning_effort,
    preset: params.preset,
  });

  const resolvedSchema = resolveOutputSchema(params.output_schema);
  const { path: codexBin } = resolveCodexBinary();
  ensureTempDir();
  const tempToken = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const outputFile = path.join(getTempDir(), `out_${tempToken}.txt`);
  const schemaFile = resolvedSchema
    ? writeTempSchemaFile(getTempDir(), tempToken, resolvedSchema.schema)
    : null;

  // `codex exec resume` inherits original sandbox & cwd unless --worktree is specified.
  const args = [
    'exec',
    'resume',
    '--json',
    '-c',
    `approval_policy="${approvalPolicy}"`,
    '-o',
    outputFile,
  ];

  if (modelCfg.cliModelArg) {
    args.push('-m', modelCfg.cliModelArg);
  }
  if (modelCfg.cliEffortArg) {
    args.push('-c', `model_reasoning_effort="${modelCfg.cliEffortArg}"`);
  }
  if (schemaFile) {
    args.push('--output-schema', schemaFile);
  }
  if (Array.isArray(params.images)) {
    for (const img of params.images) {
      const imgPath = validateNonEmptyString(img, 'images item');
      args.push('-i', path.resolve(imgPath));
    }
  }
  if (worktree) {
    args.push('--worktree');
  }
  if (params.skip_git_repo_check !== false) {
    args.push('--skip-git-repo-check');
  }
  if (params.ephemeral === true) {
    args.push('--ephemeral');
  }

  if (sessionId === 'last') {
    args.push('--last');
  } else {
    args.push(sessionId);
  }
  args.push('-');

  let stdinPrompt = prompt;
  if (
    useAnchorProject &&
    path.resolve(targetCwd).toLowerCase() !== path.resolve(spawnCwd).toLowerCase()
  ) {
    stdinPrompt = `[Target Working Directory: ${targetCwd}]\n\n${prompt}`;
  }

  const job = createJob({
    kind: 'resume',
    group,
    taskName,
    model: modelCfg.effectiveModel,
    reasoningEffort: modelCfg.effectiveReasoningEffort,
    preset: modelCfg.presetUsed,
    sandbox: prior?.sandbox || 'workspace-write',
    args,
    spawnCwd,
    targetCwd,
    anchorCwd: useAnchorProject ? spawnCwd : null,
    useAnchorProject,
    prompt,
    stdinText: stdinPrompt,
    outputFile,
    schemaFile,
    outputSchemaName: resolvedSchema?.name || null,
    parentSessionId: sessionId !== 'last' ? sessionId : null,
    verifyCmd: typeof params.verify_cmd === 'string' && params.verify_cmd.trim() ? params.verify_cmd.trim() : null,
    verifyTimeoutSeconds: clampTimeoutSeconds(params.verify_timeout_seconds, 120, { min: 5, max: 600 }),
    maxDurationSeconds: clampTimeoutSeconds(params.max_duration_seconds, DEFAULT_MAX_DURATION_SECONDS),
    idleTimeoutSeconds: clampTimeoutSeconds(params.idle_timeout_seconds, DEFAULT_IDLE_TIMEOUT_SECONDS, { min: 15 }),
    codexBin,
  });

  const waitSec = params.wait_seconds === undefined ? 120 : params.wait_seconds;
  return waitForJob(job.id, waitSec);
}

/**
 * Fork a warmed Codex session (`codex exec fork`) into a brand-new independent session,
 * inheriting prior repo exploration and high-hit prompt cache.
 */
export async function startFork(params = {}) {
  const sessionId = validateNonEmptyString(params.session_id, 'session_id').trim();
  const prompt = validateNonEmptyString(params.prompt, 'prompt');

  const prior = findSessionMetadata(sessionId);
  const targetCwd = params.cwd
    ? validateDirectory(params.cwd, 'cwd')
    : prior?.target_cwd && fs.existsSync(prior.target_cwd)
      ? prior.target_cwd
      : process.cwd();

  const worktree = params.worktree === true;
  const useAnchorProject = worktree
    ? false
    : params.use_anchor_project !== undefined
      ? Boolean(params.use_anchor_project)
      : prior?.use_anchor_project ?? getDefaultUseAnchorProject();
  const anchorDir = prior?.anchor_cwd || getAnchorDir();
  const spawnCwd = useAnchorProject && fs.existsSync(anchorDir) ? anchorDir : targetCwd;

  const group =
    typeof params.group === 'string' && params.group.trim()
      ? params.group.trim()
      : prior?.group || '默认任务组';
  const taskName =
    typeof params.task_name === 'string' && params.task_name.trim()
      ? params.task_name.trim()
      : defaultTaskNameFromPrompt(prompt, 'codex-fork');

  const approvalPolicy = params.approval_policy || 'never';
  const allowedApprovals = new Set(['never', 'on-request']);
  if (!allowedApprovals.has(approvalPolicy)) {
    throw new Error(`Invalid approval_policy: ${approvalPolicy}`);
  }

  const sandbox = params.sandbox || prior?.sandbox || 'workspace-write';
  const allowedSandboxes = new Set(['read-only', 'workspace-write', 'danger-full-access']);
  if (!allowedSandboxes.has(sandbox)) {
    throw new Error(`Invalid sandbox mode: ${sandbox}`);
  }

  const modelCfg = resolveEffectiveModelConfig({
    model: params.model,
    reasoning_effort: params.reasoning_effort,
    preset: params.preset,
  });

  const resolvedSchema = resolveOutputSchema(params.output_schema);
  const { path: codexBin } = resolveCodexBinary();
  ensureTempDir();
  const tempToken = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const outputFile = path.join(getTempDir(), `out_${tempToken}.txt`);
  const schemaFile = resolvedSchema
    ? writeTempSchemaFile(getTempDir(), tempToken, resolvedSchema.schema)
    : null;

  const args = [
    'exec',
    'fork',
    '--json',
    '-c',
    `approval_policy="${approvalPolicy}"`,
    '-c',
    `sandbox_mode="${sandbox}"`,
    '-o',
    outputFile,
  ];

  if (modelCfg.cliModelArg) {
    args.push('-m', modelCfg.cliModelArg);
  }
  if (modelCfg.cliEffortArg) {
    args.push('-c', `model_reasoning_effort="${modelCfg.cliEffortArg}"`);
  }
  if (schemaFile) {
    args.push('--output-schema', schemaFile);
  }
  if (Array.isArray(params.images)) {
    for (const img of params.images) {
      const imgPath = validateNonEmptyString(img, 'images item');
      args.push('-i', path.resolve(imgPath));
    }
  }
  if (worktree) {
    args.push('--worktree');
  }
  if (params.skip_git_repo_check !== false) {
    args.push('--skip-git-repo-check');
  }
  if (params.ephemeral === true) {
    args.push('--ephemeral');
  }

  args.push(sessionId, '-');

  const promptParts = [];
  if (
    useAnchorProject &&
    path.resolve(targetCwd).toLowerCase() !== path.resolve(spawnCwd).toLowerCase()
  ) {
    promptParts.push(`[Target Working Directory: ${targetCwd}]`);
  }
  const contractHeader = formatContextPackHeader(params.context_pack);
  if (contractHeader) promptParts.push(contractHeader);
  promptParts.push(prompt);

  const effectiveVerifyCmd =
    (typeof params.verify_cmd === 'string' && params.verify_cmd.trim()) ||
    (typeof params.context_pack?.verify_cmd === 'string' && params.context_pack.verify_cmd.trim()) ||
    null;

  const job = createJob({
    kind: 'fork',
    group,
    taskName,
    model: modelCfg.effectiveModel,
    reasoningEffort: modelCfg.effectiveReasoningEffort,
    preset: modelCfg.presetUsed,
    sandbox,
    args,
    spawnCwd,
    targetCwd,
    anchorCwd: useAnchorProject ? spawnCwd : null,
    useAnchorProject,
    prompt,
    stdinText: promptParts.join('\n\n'),
    outputFile,
    schemaFile,
    outputSchemaName: resolvedSchema?.name || null,
    parentSessionId: sessionId,
    verifyCmd: effectiveVerifyCmd,
    verifyTimeoutSeconds: clampTimeoutSeconds(params.verify_timeout_seconds, 120, { min: 5, max: 600 }),
    maxDurationSeconds: clampTimeoutSeconds(params.max_duration_seconds, DEFAULT_MAX_DURATION_SECONDS),
    idleTimeoutSeconds: clampTimeoutSeconds(params.idle_timeout_seconds, DEFAULT_IDLE_TIMEOUT_SECONDS, { min: 15 }),
    codexBin,
  });

  const waitSec = params.wait_seconds === undefined ? 120 : params.wait_seconds;
  return waitForJob(job.id, waitSec);
}

/**
 * Run structured non-interactive code review via `codex exec review --json`.
 */
export async function startReview(params = {}) {
  const targetCwd = validateDirectory(params.cwd, 'cwd');
  const { path: codexBin } = resolveCodexBinary();

  const group =
    typeof params.group === 'string' && params.group.trim() ? params.group.trim() : '代码审查';
  const taskName =
    typeof params.task_name === 'string' && params.task_name.trim()
      ? params.task_name.trim()
      : `review: ${path.basename(targetCwd)}`;

  const modelCfg = resolveEffectiveModelConfig({
    model: params.model,
    reasoning_effort: params.reasoning_effort,
    preset: params.preset,
  });

  const resolvedSchema = resolveOutputSchema(params.output_schema);
  ensureTempDir();
  const tempToken = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const outputFile = path.join(getTempDir(), `out_${tempToken}.txt`);
  const schemaFile = resolvedSchema
    ? writeTempSchemaFile(getTempDir(), tempToken, resolvedSchema.schema)
    : null;

  const args = [
    'exec',
    'review',
    '--json',
    '-c',
    'approval_policy="never"',
    '-o',
    outputFile,
  ];

  if (modelCfg.cliModelArg) {
    args.push('-m', modelCfg.cliModelArg);
  }
  if (modelCfg.cliEffortArg) {
    args.push('-c', `model_reasoning_effort="${modelCfg.cliEffortArg}"`);
  }
  if (schemaFile) {
    args.push('--output-schema', schemaFile);
  }
  if (params.worktree === true) {
    args.push('--worktree');
  }
  if (params.ephemeral === true) {
    args.push('--ephemeral');
  }
  if (params.skip_git_repo_check === true) {
    args.push('--skip-git-repo-check');
  }

  const hasTargetFlag = Boolean(params.uncommitted === true || params.base || params.commit);
  const hasPrompt = typeof params.prompt === 'string' && params.prompt.trim().length > 0;

  if (params.uncommitted === true || (!hasTargetFlag && !hasPrompt)) {
    args.push('--uncommitted');
  }
  if (params.base) {
    args.push('--base', String(params.base));
  }
  if (params.commit) {
    args.push('--commit', String(params.commit));
  }
  if (params.title) {
    args.push('--title', String(params.title));
  }
  if (hasPrompt) {
    args.push('-');
  }

  const job = createJob({
    kind: 'review',
    group,
    taskName,
    model: modelCfg.effectiveModel,
    reasoningEffort: modelCfg.effectiveReasoningEffort,
    preset: modelCfg.presetUsed,
    sandbox: 'read-only',
    args,
    spawnCwd: targetCwd,
    targetCwd,
    anchorCwd: null,
    useAnchorProject: false,
    prompt: hasPrompt ? params.prompt : '(codex exec review)',
    stdinText: hasPrompt ? params.prompt : '',
    outputFile,
    schemaFile,
    outputSchemaName: resolvedSchema?.name || null,
    maxDurationSeconds: clampTimeoutSeconds(params.max_duration_seconds, DEFAULT_MAX_DURATION_SECONDS),
    idleTimeoutSeconds: clampTimeoutSeconds(params.idle_timeout_seconds, DEFAULT_IDLE_TIMEOUT_SECONDS, { min: 15 }),
    codexBin,
  });

  const waitSec = params.wait_seconds === undefined ? 120 : params.wait_seconds;
  return waitForJob(job.id, waitSec);
}

/**
 * Queue a mid-flight steering message into an existing Codex thread (`codex queue`).
 */
export async function steerJob(params = {}) {
  const message = validateNonEmptyString(params.message, 'message').trim();
  const jobId = typeof params.job_id === 'string' && params.job_id.trim() ? params.job_id.trim() : null;
  let sessionId =
    typeof params.session_id === 'string' && params.session_id.trim()
      ? params.session_id.trim()
      : null;

  let liveJob = jobId ? jobs.get(jobId) || null : null;
  if (!sessionId && liveJob?.sessionId) {
    sessionId = liveJob.sessionId;
  }
  if (!sessionId && jobId) {
    const persisted = loadJobDetail(jobId);
    sessionId = persisted?.session_id || null;
  }
  if (!liveJob && sessionId) {
    for (const j of jobs.values()) {
      if (j.sessionId === sessionId) {
        liveJob = j;
        break;
      }
    }
  }

  if (!sessionId) {
    throw new Error(
      jobId
        ? `Job "${jobId}" has not reported a session_id yet (still initializing or failed early).`
        : 'Provide either job_id or session_id to steer.'
    );
  }

  const { path: codexBin } = resolveCodexBinary();
  const args = ['queue', '--thread', sessionId, '--message', message];
  if (params.resume === true) {
    args.push('--resume');
  }

  const execRes = await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(codexBin, args, {
      cwd: liveJob?.targetCwd || process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      terminateProcessTree(child);
      resolve({ code: null, stdout, stderr: `${stderr}\nTimed out after 15s`.trim() });
    }, 15_000);
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });

  if (execRes.code === 0) {
    if (liveJob) {
      pushTerminalLine(liveJob, 'info', `[STEER] ${message}`);
      pushRing(liveJob.recentEvents, `steer: ${truncateText(message, 180)}`, MAX_RECENT_EVENTS);
      pushRing(liveJob.transcriptItems, { kind: 'steer', text: message }, MAX_TRANSCRIPT_ITEMS);
      persistJob(liveJob, { force: true });
    }
    return {
      ok: true,
      queued: true,
      job_id: liveJob?.id || jobId,
      session_id: sessionId,
      output: execRes.stdout || 'Message queued.',
    };
  }

  return {
    ok: false,
    queued: false,
    job_id: liveJob?.id || jobId,
    session_id: sessionId,
    error: execRes.stderr || execRes.stdout || `codex queue exited with code ${execRes.code}`,
    fallback_hint:
      'Active standalone `codex exec` process may not be attached to a daemon thread store. Wait for the current turn to complete and call `codex_resume`, or call `codex_cancel` and relaunch with updated instructions.',
  };
}

/**
 * Paginated on-demand access to full terminal_lines / transcript_items without bloating snapshots.
 */
export function getJobLogs(params = {}) {
  const jobId = validateNonEmptyString(params.job_id, 'job_id').trim();
  const detail = getLiveJobDetail(jobId);
  if (!detail) {
    throw new Error(`Unknown job_id: ${jobId}`);
  }

  const source = params.source || 'transcript';
  const onlyErrors = params.only_errors === true;
  const rawOffset = Number(params.offset ?? 0);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  const rawLimit = Number(params.limit ?? 30);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 200) : 30;

  let items = [];
  if (source === 'terminal') {
    items = Array.isArray(detail.terminal_lines) ? detail.terminal_lines : [];
    if (onlyErrors) {
      items = items.filter((l) => l && (l.level === 'error' || l.level === 'stderr'));
    }
  } else {
    items = Array.isArray(detail.transcript_items) ? detail.transcript_items : [];
    if (onlyErrors) {
      items = items.filter(
        (it) =>
          it &&
          (it.kind === 'error' ||
            (it.kind === 'command' && it.exit_code !== null && it.exit_code !== 0) ||
            (it.kind === 'verify' && it.passed === false))
      );
    }
  }

  const sliced = items.slice(offset, offset + limit);
  return {
    job_id: jobId,
    status: detail.status,
    source,
    only_errors: onlyErrors,
    total: items.length,
    offset,
    limit,
    has_more: offset + sliced.length < items.length,
    items: sliced,
  };
}

export async function getJobStatus(params = {}) {
  const jobId = validateNonEmptyString(params.job_id, 'job_id').trim();
  const waitSec = params.wait_seconds === undefined ? 30 : params.wait_seconds;
  return waitForJob(jobId, waitSec);
}

function getMergedAllSummaries() {
  const byId = new Map();
  for (const item of loadJobIndex()) {
    if (item && item.job_id) {
      byId.set(item.job_id, item);
    }
  }
  for (const job of jobs.values()) {
    byId.set(job.id, buildJobSummary(buildLedgerRecord(job)));
  }
  return Array.from(byId.values()).sort((a, b) => (b.started_at_ms ?? 0) - (a.started_at_ms ?? 0));
}

function countStatuses(items) {
  const counts = {
    total: items.length,
    queued: 0,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  };
  for (const item of items) {
    if (item.status === 'queued') counts.queued++;
    else if (item.status === 'running') counts.running++;
    else if (item.status === 'completed') counts.completed++;
    else if (item.status === 'failed') counts.failed++;
    else if (item.status === 'cancelled') counts.cancelled++;
    else counts.interrupted++;
  }
  return counts;
}

export async function getGroupStatus(params = {}) {
  const groupName =
    typeof params.group === 'string' && params.group.trim() ? params.group.trim() : null;

  if (!groupName) {
    const all = getMergedAllSummaries();
    const groupsMap = new Map();
    for (const item of all) {
      const g = item.group || '默认任务组';
      if (!groupsMap.has(g)) groupsMap.set(g, []);
      groupsMap.get(g).push(item);
    }
    const groups = Array.from(groupsMap.entries()).map(([name, items]) => {
      items.sort((a, b) => (a.started_at_ms ?? 0) - (b.started_at_ms ?? 0));
      const latestMs = Math.max(...items.map((x) => x.finished_at_ms || x.started_at_ms || 0));
      return {
        group: name,
        latest_activity_ms: latestMs,
        counts: countStatuses(items),
        jobs: items,
      };
    });
    groups.sort((a, b) => b.latest_activity_ms - a.latest_activity_ms);
    return { groups };
  }

  const rawWait = params.wait_seconds === undefined ? 0 : Number(params.wait_seconds);
  const clampedWait = Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), 600) : 0;
  const waitMode = params.wait_mode || (clampedWait > 0 ? 'all' : 'none');

  const liveActive = [];
  for (const job of jobs.values()) {
    if (job.group === groupName && (job.status === 'running' || job.status === 'queued')) {
      liveActive.push(job);
    }
  }

  if (liveActive.length > 0 && clampedWait > 0 && waitMode !== 'none') {
    let timer = null;
    try {
      const waitPromise =
        waitMode === 'any' || waitMode === 'step'
          ? Promise.race(liveActive.map((j) => j.donePromise))
          : Promise.all(liveActive.map((j) => j.donePromise));
      await Promise.race([
        waitPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, clampedWait * 1000);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  const groupItems = getMergedAllSummaries().filter((item) => item.group === groupName);
  groupItems.sort((a, b) => (a.started_at_ms ?? 0) - (b.started_at_ms ?? 0));

  // Always return lean, context-safe snapshots (never dump raw 600-line logs into model context).
  const enriched = groupItems.map((item) => {
    const live = jobs.get(item.job_id);
    if (live) {
      return formatJobSnapshot(live);
    }
    const detail = loadJobDetail(item.job_id);
    return detail ? formatPersistedJobSnapshot(detail) : item;
  });

  return {
    group: groupName,
    counts: countStatuses(groupItems),
    jobs: enriched,
  };
}

function terminateSingleJob(job) {
  if (!job || (job.status !== 'running' && job.status !== 'queued')) return;
  job.cancelRequested = true;

  if (job.status === 'queued') {
    const idx = pendingQueue.indexOf(job);
    if (idx !== -1) pendingQueue.splice(idx, 1);
    cleanupTempFile(job.schemaFile);
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    pushTerminalLine(job, 'done', '[CANCELLED] Cancelled while queued');
    persistJob(job, { force: true, sync: true });
    job.resolveDone(job);
    return;
  }

  if (job.watchdogTimer) {
    clearInterval(job.watchdogTimer);
    job.watchdogTimer = null;
  }
  terminateProcessTree(job.child);
}

export async function cancelJob(params = {}) {
  const hasJobId = typeof params.job_id === 'string' && params.job_id.trim().length > 0;
  const hasGroup = typeof params.group === 'string' && params.group.trim().length > 0;

  if (!hasJobId && !hasGroup) {
    throw new Error('Provide either job_id or group to cancel.');
  }

  if (hasJobId) {
    const jobId = params.job_id.trim();
    const job = jobs.get(jobId);
    if (!job) {
      const persisted = loadJobDetail(jobId);
      if (persisted) return formatPersistedJobSnapshot(persisted);
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.status !== 'running' && job.status !== 'queued') {
      return formatJobSnapshot(job);
    }
    terminateSingleJob(job);
    return waitForJob(jobId, 5);
  }

  const groupName = params.group.trim();
  const targets = [];
  for (const job of jobs.values()) {
    if (job.group === groupName && (job.status === 'running' || job.status === 'queued')) {
      targets.push(job);
      terminateSingleJob(job);
    }
  }

  const snapshots = [];
  for (const job of targets) {
    snapshots.push(await waitForJob(job.id, 5));
  }

  return {
    group: groupName,
    cancelled_count: snapshots.length,
    jobs: snapshots,
  };
}

/**
 * Terminate all active/queued child Codex processes cleanly on MCP server exit.
 */
export function shutdownAllJobs() {
  for (const job of jobs.values()) {
    if (job.status === 'running' || job.status === 'queued') {
      job.cancelRequested = true;
      if (job.watchdogTimer) {
        clearInterval(job.watchdogTimer);
        job.watchdogTimer = null;
      }
      if (job.child) {
        terminateProcessTree(job.child);
      }
      cleanupTempFile(job.outputFile);
      cleanupTempFile(job.schemaFile);
      job.status = 'interrupted';
      job.finishedAt = Date.now();
      job.error = 'MCP server shutting down; active job terminated cleanly.';
      try {
        saveJobRecord(buildLedgerRecord(job));
      } catch {
        // best effort
      }
    }
  }
  pendingQueue.length = 0;
  activeRunningCount = 0;
  flushPendingLedgerWritesSync();
}

export function listJobsSummary() {
  return getMergedAllSummaries().slice(0, 50);
}

export function getLiveJobDetail(jobId) {
  const live = jobs.get(jobId);
  if (live) {
    return buildLedgerRecord(live);
  }
  return loadJobDetail(jobId);
}

export function getOverviewData(dashboardUrl = null) {
  const all = getMergedAllSummaries();
  const groupsMap = new Map();
  for (const item of all) {
    const g = item.group || '默认任务组';
    if (!groupsMap.has(g)) groupsMap.set(g, []);
    groupsMap.get(g).push(item);
  }

  const groups = Array.from(groupsMap.entries()).map(([name, items]) => {
    items.sort((a, b) => {
      const nameCmp = String(a.task_name || '').localeCompare(String(b.task_name || ''), 'zh-CN');
      if (nameCmp !== 0) return nameCmp;
      return (a.started_at_ms ?? 0) - (b.started_at_ms ?? 0);
    });
    const latestMs = Math.max(...items.map((x) => x.finished_at_ms || x.started_at_ms || 0));
    return {
      group: name,
      latest_activity_ms: latestMs,
      counts: countStatuses(items),
      jobs: items,
    };
  });

  groups.sort((a, b) => b.latest_activity_ms - a.latest_activity_ms);

  return {
    codex: getCodexInfo(),
    anchorDir: getAnchorDir(),
    dashboardUrl,
    maxConcurrency: getMaxConcurrency(),
    activeRunning: activeRunningCount,
    queuedCount: pendingQueue.length,
    modelsCatalog: getModelsCatalog({ includeHidden: false }),
    routing: getRoutingSettings(),
    totals: countStatuses(all),
    groups,
  };
}
