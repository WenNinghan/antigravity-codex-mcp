import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_ANCHOR_DIR = path.join(os.homedir(), 'codex-orchestrator');
const MAX_INDEX_ENTRIES = 500;
const DEFAULT_MAX_SNAPSHOT_MESSAGE_CHARS = 12_000;
const MAX_SNAPSHOT_RECENT_EVENTS = 15;

export function getAnchorDir() {
  const configured = process.env.CODEX_ANCHOR_DIR;
  return configured && configured.trim() ? path.resolve(configured.trim()) : DEFAULT_ANCHOR_DIR;
}

export function getRunsDir() {
  return path.join(getAnchorDir(), '_runs');
}

export function getJobsDir() {
  return path.join(getRunsDir(), 'jobs');
}

export function getIndexFilePath() {
  return path.join(getRunsDir(), 'index.json');
}

export function ensureLedgerDirs() {
  fs.mkdirSync(getAnchorDir(), { recursive: true });
  fs.mkdirSync(getRunsDir(), { recursive: true });
  fs.mkdirSync(getJobsDir(), { recursive: true });
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const jsonText = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, jsonText, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
      fs.writeFileSync(filePath, jsonText, 'utf8');
    } else {
      throw err;
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export async function writeJsonAtomicAsync(filePath, data) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const jsonText = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  try {
    await fs.promises.writeFile(tmpPath, jsonText, 'utf8');
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
      await fs.promises.writeFile(filePath, jsonText, 'utf8');
    } else {
      throw err;
    }
  } finally {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function loadJobIndex() {
  try {
    const indexPath = getIndexFilePath();
    if (!fs.existsSync(indexPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function loadJobDetail(jobId) {
  if (!jobId || typeof jobId !== 'string') return null;
  const safeId = path.basename(jobId.trim());
  const detailPath = path.join(getJobsDir(), `${safeId}.json`);
  try {
    if (!fs.existsSync(detailPath)) return null;
    return JSON.parse(fs.readFileSync(detailPath, 'utf8'));
  } catch {
    return null;
  }
}

export function buildJobSummary(record) {
  const rawMsg = String(record.last_message || '').replace(/\s+/g, ' ').trim();
  const preview = rawMsg.length > 240 ? `${rawMsg.slice(0, 237)}...` : rawMsg;
  const events = Array.isArray(record.recent_events) ? record.recent_events : [];
  const latestEvent = events.length > 0 ? events[events.length - 1] : '';
  const changedFiles = Array.isArray(record.changed_files) ? record.changed_files : [];
  const commandsSummary = Array.isArray(record.commands_summary) ? record.commands_summary : [];
  const failedCommandsCount = commandsSummary.filter((c) => c && c.failed).length;

  const summary = {
    job_id: record.job_id,
    kind: record.kind,
    group: record.group || '默认任务组',
    task_name: record.task_name || record.job_id,
    status: record.status,
    session_id: record.session_id || null,
    model: record.model || null,
    reasoning_effort: record.reasoning_effort || null,
    preset: record.preset || null,
    sandbox: record.sandbox || null,
    target_cwd: record.target_cwd || record.cwd || null,
    anchor_cwd: record.anchor_cwd || null,
    use_anchor_project: Boolean(record.use_anchor_project),
    started_at_ms: record.started_at_ms,
    finished_at_ms: record.finished_at_ms ?? null,
    elapsed_sec: record.elapsed_sec ?? 0,
    exit_code: record.exit_code ?? null,
    usage: record.usage ?? null,
    last_message_preview: preview,
    latest_event: latestEvent,
    error: record.error || null,
  };

  if (record.parent_session_id) {
    summary.parent_session_id = record.parent_session_id;
  }
  if (changedFiles.length > 0) {
    summary.changed_files_count = changedFiles.length;
  }
  if (failedCommandsCount > 0) {
    summary.failed_commands_count = failedCommandsCount;
  }
  if (record.verify_result && typeof record.verify_result.passed === 'boolean') {
    summary.verify_passed = record.verify_result.passed;
  }
  if (record.structured_output && typeof record.structured_output === 'object') {
    summary.has_structured_output = true;
  }

  return summary;
}

/**
 * Convert a full persisted job record (which may carry hundreds of terminal/transcript items)
 * into a lean, context-safe snapshot suitable for returning to LLM tools.
 */
export function formatPersistedJobSnapshot(
  detail,
  { maxMessageChars = DEFAULT_MAX_SNAPSHOT_MESSAGE_CHARS } = {}
) {
  if (!detail || typeof detail !== 'object') return null;

  const rawMsg = String(detail.last_message || '');
  const truncated = rawMsg.length > maxMessageChars;
  const lastMessage = truncated
    ? `${rawMsg.slice(0, maxMessageChars)}\n\n... [truncated ${rawMsg.length - maxMessageChars} chars; call codex_logs or inspect side pane for full output]`
    : rawMsg;

  const recentEvents = Array.isArray(detail.recent_events)
    ? detail.recent_events.slice(-MAX_SNAPSHOT_RECENT_EVENTS)
    : [];

  const snapshot = {
    status: detail.status,
    job_id: detail.job_id,
    kind: detail.kind,
    group: detail.group || '默认任务组',
    task_name: detail.task_name || detail.job_id,
    session_id: detail.session_id || null,
    model: detail.model || null,
    reasoning_effort: detail.reasoning_effort || null,
    preset: detail.preset || null,
    cwd: detail.target_cwd || detail.cwd || null,
    anchor_cwd: detail.anchor_cwd || null,
    use_anchor_project: Boolean(detail.use_anchor_project),
    elapsed_sec: detail.elapsed_sec ?? 0,
    recent_events: recentEvents,
  };

  if (detail.parent_session_id) {
    snapshot.parent_session_id = detail.parent_session_id;
  }

  if (detail.status === 'running' || detail.status === 'queued') {
    if (Array.isArray(detail.stderr_tail) && detail.stderr_tail.length > 0) {
      snapshot.stderr_tail = detail.stderr_tail.slice(-10);
    }
    snapshot.hint =
      detail.status === 'queued'
        ? 'Job is queued waiting for a concurrency slot. Call codex_status or codex_group_status to wait.'
        : 'Job is still running. Call codex_status or codex_group_status to wait for completion.';
    return snapshot;
  }

  snapshot.exit_code = detail.exit_code ?? null;
  snapshot.last_message = lastMessage;
  if (truncated) {
    snapshot.last_message_truncated = true;
  }
  snapshot.usage = detail.usage ?? null;

  if (detail.structured_output && typeof detail.structured_output === 'object') {
    snapshot.structured_output = detail.structured_output;
  }
  if (Array.isArray(detail.changed_files) && detail.changed_files.length > 0) {
    snapshot.changed_files = detail.changed_files;
  }
  if (detail.git_diff_stat) {
    snapshot.git_diff_stat = detail.git_diff_stat;
  }
  if (Array.isArray(detail.commands_summary) && detail.commands_summary.length > 0) {
    snapshot.commands_summary = detail.commands_summary;
  }
  if (detail.verify_result) {
    snapshot.verify_result = detail.verify_result;
  }
  if (Array.isArray(detail.stderr_tail) && detail.stderr_tail.length > 0) {
    snapshot.stderr_tail = detail.stderr_tail.slice(-15);
  }
  if (detail.error) {
    snapshot.error = detail.error;
  }
  return snapshot;
}

// Serialized async persistence queue to avoid blocking the Node.js event loop under concurrency.
const pendingRecords = new Map(); // job_id -> { anchorDir, record }
let cachedIndexAnchor = null;
let cachedIndexEntries = null;
let flushInFlight = null;
let flushTimer = null;

function upsertIntoIndexArray(existing, summary) {
  const filtered = existing.filter((item) => item && item.job_id !== summary.job_id);
  filtered.push(summary);
  filtered.sort((a, b) => (b.started_at_ms ?? 0) - (a.started_at_ms ?? 0));
  if (filtered.length > MAX_INDEX_ENTRIES) {
    filtered.length = MAX_INDEX_ENTRIES;
  }
  return filtered;
}

export function saveJobRecord(record) {
  ensureLedgerDirs();
  const anchorDir = getAnchorDir();
  const safeId = path.basename(String(record.job_id));
  const detailPath = path.join(getJobsDir(), `${safeId}.json`);
  writeJsonAtomic(detailPath, record);

  const summary = buildJobSummary(record);
  const existing = loadJobIndex();
  const next = upsertIntoIndexArray(existing, summary);
  writeJsonAtomic(getIndexFilePath(), next);

  // Sync in-memory index cache so subsequent async flushes stay consistent.
  cachedIndexAnchor = anchorDir;
  cachedIndexEntries = next;
  pendingRecords.delete(record.job_id);
  return summary;
}

async function drainAsyncLedgerQueue() {
  while (pendingRecords.size > 0) {
    const batch = Array.from(pendingRecords.values());
    pendingRecords.clear();

    const byAnchor = new Map();
    for (const entry of batch) {
      if (!byAnchor.has(entry.anchorDir)) byAnchor.set(entry.anchorDir, []);
      byAnchor.get(entry.anchorDir).push(entry.record);
    }

    for (const [anchorDir, records] of byAnchor.entries()) {
      const runsDir = path.join(anchorDir, '_runs');
      const jobsDir = path.join(runsDir, 'jobs');
      const indexPath = path.join(runsDir, 'index.json');

      try {
        await fs.promises.mkdir(jobsDir, { recursive: true });
      } catch (err) {
        process.stderr.write(`[codex-executor] Async ledger mkdir failed: ${err.message}\n`);
        continue;
      }

      for (const rec of records) {
        const safeId = path.basename(String(rec.job_id));
        const detailPath = path.join(jobsDir, `${safeId}.json`);
        try {
          await writeJsonAtomicAsync(detailPath, rec);
        } catch (err) {
          process.stderr.write(`[codex-executor] Async detail write failed for ${rec.job_id}: ${err.message}\n`);
        }
      }

      let currentIdx;
      if (cachedIndexAnchor === anchorDir && Array.isArray(cachedIndexEntries)) {
        currentIdx = cachedIndexEntries;
      } else {
        try {
          const raw = await fs.promises.readFile(indexPath, 'utf8');
          const parsed = JSON.parse(raw);
          currentIdx = Array.isArray(parsed) ? parsed : [];
        } catch {
          currentIdx = [];
        }
      }

      for (const rec of records) {
        currentIdx = upsertIntoIndexArray(currentIdx, buildJobSummary(rec));
      }

      try {
        await writeJsonAtomicAsync(indexPath, currentIdx);
        cachedIndexAnchor = anchorDir;
        cachedIndexEntries = currentIdx;
      } catch (err) {
        process.stderr.write(`[codex-executor] Async index write failed: ${err.message}\n`);
      }
    }
  }
}

function triggerAsyncDrain() {
  if (flushInFlight) return flushInFlight;
  flushInFlight = drainAsyncLedgerQueue()
    .catch((err) => {
      process.stderr.write(`[codex-executor] Async ledger drain error: ${err.message}\n`);
    })
    .finally(() => {
      flushInFlight = null;
      if (pendingRecords.size > 0) {
        triggerAsyncDrain();
      }
    });
  return flushInFlight;
}

/**
 * Coalesce and asynchronously persist a job record without blocking Stdio JSON-RPC.
 */
export function enqueueJobPersist(record, { immediate = false } = {}) {
  const anchorDir = getAnchorDir();
  pendingRecords.set(record.job_id, { anchorDir, record });

  if (immediate) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    return triggerAsyncDrain();
  }

  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      triggerAsyncDrain();
    }, 150);
    flushTimer.unref?.();
  }
  return flushInFlight;
}

/**
 * Wait until all queued async ledger writes have finished on disk.
 */
export async function flushPendingLedgerWrites() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  while (flushInFlight || pendingRecords.size > 0) {
    if (flushInFlight) {
      await flushInFlight;
    } else if (pendingRecords.size > 0) {
      await triggerAsyncDrain();
    }
  }
}

/**
 * Synchronously flush any queued records during abrupt shutdown.
 */
export function flushPendingLedgerWritesSync() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingRecords.size === 0) return;
  const entries = Array.from(pendingRecords.values());
  pendingRecords.clear();
  for (const { record } of entries) {
    try {
      saveJobRecord(record);
    } catch {
      // ignore best-effort shutdown flush error
    }
  }
}

export function markStaleRunningJobsInterrupted(activeJobIds = new Set()) {
  ensureLedgerDirs();
  const index = loadJobIndex();
  let changed = false;
  const now = Date.now();

  for (const item of index) {
    if (
      !item ||
      (item.status !== 'running' && item.status !== 'queued') ||
      activeJobIds.has(item.job_id)
    ) {
      continue;
    }
    changed = true;
    item.status = 'interrupted';
    item.finished_at_ms = item.finished_at_ms ?? now;
    if (item.started_at_ms) {
      item.elapsed_sec = Number(((item.finished_at_ms - item.started_at_ms) / 1000).toFixed(2));
    }
    item.error = item.error || 'MCP server exited or restarted while job was running.';

    const detail = loadJobDetail(item.job_id);
    if (detail && (detail.status === 'running' || detail.status === 'queued')) {
      detail.status = 'interrupted';
      detail.finished_at_ms = item.finished_at_ms;
      detail.elapsed_sec = item.elapsed_sec;
      detail.error = item.error;
      writeJsonAtomic(path.join(getJobsDir(), `${path.basename(item.job_id)}.json`), detail);
    }
  }

  if (changed) {
    writeJsonAtomic(getIndexFilePath(), index);
    cachedIndexAnchor = getAnchorDir();
    cachedIndexEntries = index;
  }
}
