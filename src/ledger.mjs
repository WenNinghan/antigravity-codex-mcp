import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_ANCHOR_DIR = path.join(os.homedir(), 'codex-orchestrator');
const MAX_INDEX_ENTRIES = 500;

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

function buildSummary(record) {
  const rawMsg = String(record.last_message || '').replace(/\s+/g, ' ').trim();
  const preview = rawMsg.length > 240 ? `${rawMsg.slice(0, 237)}...` : rawMsg;
  const events = Array.isArray(record.recent_events) ? record.recent_events : [];
  const latestEvent = events.length > 0 ? events[events.length - 1] : '';

  return {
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
}

export function saveJobRecord(record) {
  ensureLedgerDirs();
  const safeId = path.basename(String(record.job_id));
  const detailPath = path.join(getJobsDir(), `${safeId}.json`);
  writeJsonAtomic(detailPath, record);

  const summary = buildSummary(record);
  const existing = loadJobIndex();
  const filtered = existing.filter((item) => item && item.job_id !== summary.job_id);
  filtered.push(summary);
  filtered.sort((a, b) => (b.started_at_ms ?? 0) - (a.started_at_ms ?? 0));
  if (filtered.length > MAX_INDEX_ENTRIES) {
    filtered.length = MAX_INDEX_ENTRIES;
  }
  writeJsonAtomic(getIndexFilePath(), filtered);
  return summary;
}

export function markStaleRunningJobsInterrupted(activeJobIds = new Set()) {
  ensureLedgerDirs();
  const index = loadJobIndex();
  let changed = false;
  const now = Date.now();

  for (const item of index) {
    if (!item || item.status !== 'running' || activeJobIds.has(item.job_id)) {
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
    if (detail && detail.status === 'running') {
      detail.status = 'interrupted';
      detail.finished_at_ms = item.finished_at_ms;
      detail.elapsed_sec = item.elapsed_sec;
      detail.error = item.error;
      writeJsonAtomic(path.join(getJobsDir(), `${path.basename(item.job_id)}.json`), detail);
    }
  }

  if (changed) {
    writeJsonAtomic(getIndexFilePath(), index);
  }
}
