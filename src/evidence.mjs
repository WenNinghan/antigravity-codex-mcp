import { execFileSync, spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const GIT_TIMEOUT_MS = 3000;
const MAX_CHANGED_FILES = 100;
const MAX_DIFF_STAT_LINES = 40;
const MAX_DIFF_STAT_CHARS = 2400;
const MAX_COMMANDS_SUMMARY = 20;
const MAX_VERIFY_TAIL_CHARS = 4096;

function runGitSync(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function parsePorcelainPaths(raw) {
  const files = new Set();
  if (!raw) return files;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let rel = line.slice(3).trim();
    if (!rel) continue;
    // Handle rename lines like "old.js -> new.js"
    const arrowIdx = rel.indexOf(' -> ');
    if (arrowIdx !== -1) {
      rel = rel.slice(arrowIdx + 4).trim();
    }
    // Strip surrounding quotes if Git quoted paths with spaces/non-ASCII
    if (rel.startsWith('"') && rel.endsWith('"')) {
      rel = rel.slice(1, -1);
    }
    if (rel) files.add(rel.replace(/\\/g, '/'));
  }
  return files;
}

function normalizeRecordedPath(rawPath, cwd) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (cwd && path.isAbsolute(trimmed)) {
    const rel = path.relative(cwd, trimmed);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return trimmed.replace(/\\/g, '/');
}

/**
 * Capture lightweight Git baseline prior to spawning a writable Codex job.
 * Never throws; returns `{ isGit: false }` outside Git repos or when git is unavailable.
 */
export function captureGitBaseline(cwd) {
  if (!cwd) {
    return { isGit: false, head: null, dirtyFiles: new Set() };
  }
  const inside = runGitSync(['rev-parse', '--is-inside-work-tree'], cwd);
  if (!inside || inside.trim() !== 'true') {
    return { isGit: false, head: null, dirtyFiles: new Set() };
  }
  const headRaw = runGitSync(['rev-parse', '--short', 'HEAD'], cwd);
  const statusRaw = runGitSync(['status', '--porcelain'], cwd);
  return {
    isGit: true,
    head: headRaw ? headRaw.trim() : null,
    dirtyFiles: parsePorcelainPaths(statusRaw),
  };
}

/**
 * Collect objective working-tree and file-change evidence after a Codex job completes.
 * Merges Codex JSONL `file_change` records with actual Git diff / status telemetry.
 */
export function collectGitEvidence(cwd, baseline = null, recordedFileChanges = []) {
  const merged = new Set();

  for (const item of recordedFileChanges || []) {
    const p = normalizeRecordedPath(typeof item === 'string' ? item : item?.path || item?.file, cwd);
    if (p) merged.add(p);
  }

  const isGit = baseline
    ? Boolean(baseline.isGit)
    : Boolean(cwd && runGitSync(['rev-parse', '--is-inside-work-tree'], cwd)?.trim() === 'true');

  if (!isGit || !cwd) {
    return {
      is_git: false,
      changed_files: Array.from(merged).sort().slice(0, MAX_CHANGED_FILES),
      git_diff_stat: '',
    };
  }

  const statusRaw = runGitSync(['status', '--porcelain'], cwd);
  const currentDirty = parsePorcelainPaths(statusRaw);

  if (baseline?.dirtyFiles instanceof Set && baseline.dirtyFiles.size > 0) {
    // Include any newly dirty files; if Codex didn't emit file_change events, also include modified tracked files.
    for (const f of currentDirty) {
      if (!baseline.dirtyFiles.has(f)) {
        merged.add(f);
      }
    }
    if (merged.size === 0) {
      for (const f of currentDirty) merged.add(f);
    }
  } else {
    for (const f of currentDirty) merged.add(f);
  }

  const diffStatRaw = runGitSync(['diff', '--stat'], cwd) || '';
  const cachedStatRaw = runGitSync(['diff', '--cached', '--stat'], cwd) || '';
  const combinedStat = [diffStatRaw.trim(), cachedStatRaw.trim() ? `[staged]\n${cachedStatRaw.trim()}` : '']
    .filter(Boolean)
    .join('\n');

  let gitDiffStat = '';
  if (combinedStat) {
    const lines = combinedStat.split(/\r?\n/);
    const sliced =
      lines.length > MAX_DIFF_STAT_LINES
        ? [...lines.slice(0, MAX_DIFF_STAT_LINES), `... (${lines.length - MAX_DIFF_STAT_LINES} more lines)`]
        : lines;
    gitDiffStat = sliced.join('\n');
    if (gitDiffStat.length > MAX_DIFF_STAT_CHARS) {
      gitDiffStat = `${gitDiffStat.slice(0, MAX_DIFF_STAT_CHARS - 3)}...`;
    }
  }

  return {
    is_git: true,
    changed_files: Array.from(merged).sort().slice(0, MAX_CHANGED_FILES),
    git_diff_stat: gitDiffStat,
  };
}

/**
 * Collect a size-capped unified git diff (unstaged + staged) for on-demand side-pane inspection.
 */
export function collectGitUnifiedDiff(cwd, { maxChars = 48_000, files = [] } = {}) {
  if (!cwd) {
    return { is_git: false, diff: '', truncated: false };
  }
  const inside = runGitSync(['rev-parse', '--is-inside-work-tree'], cwd);
  if (!inside || inside.trim() !== 'true') {
    return { is_git: false, diff: '', truncated: false };
  }

  const fileFilter = Array.isArray(files)
    ? files.map((f) => String(f || '').trim()).filter((f) => f && !f.startsWith('-')).slice(0, 40)
    : [];
  const pathSpec = fileFilter.length > 0 ? ['--', ...fileFilter] : [];

  const unstaged = runGitSync(['diff', '--no-color', '--unified=3', ...pathSpec], cwd) || '';
  const staged = runGitSync(['diff', '--cached', '--no-color', '--unified=3', ...pathSpec], cwd) || '';

  let combined = [unstaged.trim(), staged.trim()].filter(Boolean).join('\n\n');
  if (!combined && fileFilter.length > 0) {
    // Retry without pathspec in case recorded paths differed from git root relative paths
    const allUnstaged = runGitSync(['diff', '--no-color', '--unified=3'], cwd) || '';
    const allStaged = runGitSync(['diff', '--cached', '--no-color', '--unified=3'], cwd) || '';
    combined = [allUnstaged.trim(), allStaged.trim()].filter(Boolean).join('\n\n');
  }

  let truncated = false;
  if (combined.length > maxChars) {
    combined = `${combined.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`;
    truncated = true;
  }

  return {
    is_git: true,
    diff: combined,
    truncated,
  };
}

/**
 * Build a compact, context-safe summary of shell commands executed by Codex.
 * Guarantees failed commands are retained when capping to `maxItems`.
 */
export function summarizeCommands(transcriptItems = [], maxItems = MAX_COMMANDS_SUMMARY) {
  const cmds = [];
  for (const item of transcriptItems || []) {
    if (!item || item.kind !== 'command') continue;
    const cmdText = String(item.command || '').replace(/\s+/g, ' ').trim();
    const exitCode = item.exit_code ?? null;
    const failed = exitCode !== null && exitCode !== 0;
    cmds.push({
      command: cmdText.length > 180 ? `${cmdText.slice(0, 177)}...` : cmdText,
      exit_code: exitCode,
      failed,
    });
  }

  if (cmds.length <= maxItems) {
    return cmds;
  }

  // Keep all failed commands (up to maxItems) plus most recent passing commands in original order.
  const keepIdx = new Set();
  for (let i = cmds.length - 1; i >= 0 && keepIdx.size < maxItems; i--) {
    if (cmds[i].failed) keepIdx.add(i);
  }
  for (let i = cmds.length - 1; i >= 0 && keepIdx.size < maxItems; i--) {
    keepIdx.add(i);
  }
  return cmds.filter((_, idx) => keepIdx.has(idx));
}

function appendTail(current, chunk, maxChars = MAX_VERIFY_TAIL_CHARS) {
  const next = current + chunk;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

function killProcessTree(child) {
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
    child?.kill('SIGKILL');
  } catch {
    // ignore
  }
}

/**
 * Run a deterministic verification command (0 LLM tokens) inside `cwd`.
 * Captures exit code, duration, and capped stdout/stderr tails.
 */
export function runVerifyCommand(command, cwd, { timeoutSeconds = 120, env = process.env } = {}) {
  const cleanCmd = String(command ?? '').trim();
  if (!cleanCmd) {
    throw new Error('verify_cmd must be a non-empty string.');
  }
  const rawTimeout = Number(timeoutSeconds);
  const clampedTimeout = Number.isFinite(rawTimeout) ? Math.min(Math.max(rawTimeout, 5), 600) : 120;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let stdoutTail = '';
    let stderrTail = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(cleanCmd, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, clampedTimeout * 1000);

    child.stdout?.on('data', (chunk) => {
      stdoutTail = appendTail(stdoutTail, chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk) => {
      stderrTail = appendTail(stderrTail, chunk.toString('utf8'));
    });

    function finish(exitCode, err = null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
      const finalStderr = err
        ? appendTail(stderrTail, `${stderrTail ? '\n' : ''}${err.message || String(err)}`)
        : stderrTail;
      resolve({
        command: cleanCmd,
        passed: !timedOut && !err && exitCode === 0,
        exit_code: timedOut ? null : exitCode,
        timed_out: timedOut,
        elapsed_sec: elapsedSec,
        stdout_tail: stdoutTail.trim(),
        stderr_tail: finalStderr.trim(),
      });
    }

    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code, null));
  });
}
