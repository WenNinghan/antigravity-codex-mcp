import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CACHE_TTL_MS = 60_000;
const WINDOWS_APPS_DIR = 'C:\\Program Files\\WindowsApps';

let cachedBinary = null;
let cachedAt = 0;

/**
 * Parse semver from a `codex --version` output like "codex-cli 0.174.0" or "codex-cli 0.174.0-alpha.17".
 */
function parseCodexSemver(versionOutput) {
  const match = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(versionOutput || ''));
  if (!match) {
    return null;
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

/**
 * Compare two prerelease segment arrays descending (b vs a).
 */
function comparePrereleaseDesc(aPre, bPre) {
  // Stable release (no prerelease) always beats prerelease.
  if (!aPre && !bPre) return 0;
  if (!aPre && bPre) return -1;
  if (aPre && !bPre) return 1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const segA = aPre[i];
    const segB = bPre[i];
    if (segA === undefined) return 1; // longer prerelease wins per semver
    if (segB === undefined) return -1;

    const aIsNum = /^\d+$/.test(segA);
    const bIsNum = /^\d+$/.test(segB);
    if (aIsNum && bIsNum) {
      const diff = Number.parseInt(segB, 10) - Number.parseInt(segA, 10);
      if (diff !== 0) return diff;
    } else if (aIsNum !== bIsNum) {
      // Non-numeric identifiers have higher precedence than numeric ones per semver
      return aIsNum ? 1 : -1;
    } else if (segA !== segB) {
      return segB.localeCompare(segA);
    }
  }
  return 0;
}

/**
 * Compare two candidate records by parsed semver descending.
 */
function compareCandidatesDesc(a, b) {
  const sa = a.semver;
  const sb = b.semver;
  if (!sa && !sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;

  if (sb.major !== sa.major) return sb.major - sa.major;
  if (sb.minor !== sa.minor) return sb.minor - sa.minor;
  if (sb.patch !== sa.patch) return sb.patch - sa.patch;
  return comparePrereleaseDesc(sa.prerelease, sb.prerelease);
}

/**
 * Execute `where.exe codex` and return trimmed lines.
 */
function whereCodexLines() {
  try {
    const out = execFileSync('where.exe', ['codex'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Recursively find native `codex.exe` inside a directory, skipping arm64 and hidden temp staging dirs.
 */
function walkForCodexExe(rootDir, results, maxDepth = 10, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(rootDir)) return;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isFile()) {
      if (entry.name.toLowerCase() === 'codex.exe') {
        const lower = fullPath.toLowerCase();
        if (!lower.includes('arm64') && !lower.includes('aarch64')) {
          results.push(fullPath);
        }
      }
      continue;
    }
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) continue;
      const lowerName = entry.name.toLowerCase();
      if (lowerName.includes('arm64') || lowerName.includes('aarch64')) continue;
      walkForCodexExe(fullPath, results, maxDepth, depth + 1);
    }
  }
}

/**
 * Collect native codex.exe candidates from npm global prefixes.
 */
function collectNpmGlobalCodex() {
  const prefixes = new Set();
  for (const prefix of [process.env.CODEX_NPM_PREFIX, process.env.npm_config_prefix]) {
    if (prefix?.trim()) prefixes.add(path.resolve(prefix.trim()));
  }
  for (const line of whereCodexLines()) {
    if (/\.(cmd|ps1|exe)$/i.test(line) || fs.existsSync(line)) {
      prefixes.add(path.dirname(line));
    }
  }

  const found = [];
  for (const prefix of prefixes) {
    const openaiDir = path.join(prefix, 'node_modules', '@openai');
    if (fs.existsSync(openaiDir)) {
      walkForCodexExe(openaiDir, found, 10);
    }
  }
  return found.map((p) => ({ path: p, source: 'npm-global' }));
}

/**
 * Collect native codex.exe candidates from WindowsApps (direct scan or PowerShell fallback).
 */
function collectWindowsAppsCodex() {
  const found = [];
  try {
    if (fs.existsSync(WINDOWS_APPS_DIR)) {
      const entries = fs.readdirSync(WINDOWS_APPS_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!/^OpenAI\.Codex_/i.test(entry.name)) continue;
        const exePath = path.join(WINDOWS_APPS_DIR, entry.name, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(exePath)) {
          found.push({ path: exePath, source: 'WindowsApps' });
        }
      }
    }
  } catch {
    // EPERM is expected for non-elevated processes on WindowsApps
  }

  if (found.length > 0) return found;

  try {
    const psOut = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -ExpandProperty InstallLocation)',
      ],
      {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      }
    );
    const lines = psOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const installLoc of lines) {
      const exePath = path.join(installLoc, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(exePath)) {
        found.push({ path: exePath, source: 'WindowsApps' });
      }
    }
  } catch {
    // ignore PowerShell lookup failures
  }

  return found;
}

/**
 * Collect codex.exe candidates from %LOCALAPPDATA%\OpenAI\Codex\bin.
 */
function collectLocalAppDataCodex() {
  const found = [];
  try {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const binDir = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    if (!fs.existsSync(binDir)) return found;

    const direct = path.join(binDir, 'codex.exe');
    if (fs.existsSync(direct)) {
      found.push({ path: direct, source: 'LocalAppData' });
    }

    const entries = fs.readdirSync(binDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subExe = path.join(binDir, entry.name, 'codex.exe');
      if (fs.existsSync(subExe)) {
        found.push({ path: subExe, source: 'LocalAppData' });
      }
    }
  } catch {
    // ignore
  }
  return found;
}

/**
 * Collect native .exe paths directly on PATH (ignoring .cmd shims).
 */
function collectPathCodex() {
  const found = [];
  for (const line of whereCodexLines()) {
    if (line.toLowerCase().endsWith('.exe') && fs.existsSync(line)) {
      found.push({ path: line, source: 'PATH' });
    }
  }
  return found;
}

/**
 * Run `codex --version` and return trimmed version string.
 */
function readCodexVersion(binPath) {
  try {
    const out = execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    return out.trim() || 'unknown';
  } catch {
    return null;
  }
}

/**
 * Resolve the highest-version native Codex CLI executable path and metadata, caching for 60s.
 */
export function resolveCodexBinary({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedBinary && now - cachedAt < CACHE_TTL_MS) {
    if (fs.existsSync(cachedBinary.path)) {
      return cachedBinary;
    }
    cachedBinary = null;
  }

  const envBin = process.env.CODEX_BIN;
  if (envBin && fs.existsSync(envBin)) {
    const version = readCodexVersion(envBin) || 'unknown';
    const info = {
      path: envBin,
      version,
      source: 'CODEX_BIN',
      codexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    };
    cachedBinary = info;
    cachedAt = now;
    return info;
  }

  const rawCandidates = [
    ...collectNpmGlobalCodex(),
    ...collectWindowsAppsCodex(),
    ...collectLocalAppDataCodex(),
    ...collectPathCodex(),
  ];

  const deduped = new Map();
  for (const item of rawCandidates) {
    const normalized = path.resolve(item.path).toLowerCase();
    if (!deduped.has(normalized)) {
      deduped.set(normalized, item);
    }
  }

  const evaluated = [];
  for (const item of deduped.values()) {
    const version = readCodexVersion(item.path);
    if (!version) continue;
    evaluated.push({
      path: item.path,
      source: item.source,
      version,
      semver: parseCodexSemver(version),
    });
  }

  if (evaluated.length === 0) {
    throw new Error(
      'Unable to locate any working codex.exe. Checked CODEX_BIN, npm-global, WindowsApps, %LOCALAPPDATA%\\OpenAI\\Codex\\bin, and PATH.'
    );
  }

  evaluated.sort(compareCandidatesDesc);
  const best = evaluated[0];

  const info = {
    path: best.path,
    version: best.version,
    source: best.source,
    codexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  };

  cachedBinary = info;
  cachedAt = now;
  return info;
}

/**
 * Return current Codex CLI information without throwing if missing.
 */
export function getCodexInfo({ forceRefresh = false } = {}) {
  try {
    return {
      found: true,
      ...resolveCodexBinary({ forceRefresh }),
    };
  } catch (err) {
    return {
      found: false,
      error: err.message,
      codexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    };
  }
}

/**
 * Run `codex doctor` safely to inspect local Codex auth, config, and runtime health.
 * Never throws; strips ANSI escape codes for clean JSON/UI display.
 */
export function runCodexDoctor({ timeoutMs = 10_000 } = {}) {
  const startedAt = Date.now();
  try {
    const { path: codexBin } = resolveCodexBinary();
    const out = execFileSync(codexBin, ['doctor'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const clean = String(out || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
    return {
      ok: true,
      output: clean.slice(0, 6000),
      elapsed_ms: Date.now() - startedAt,
    };
  } catch (err) {
    const stdout = err?.stdout ? String(err.stdout) : '';
    const stderr = err?.stderr ? String(err.stderr) : '';
    const combined = [stdout, stderr, err?.message]
      .filter(Boolean)
      .join('\n')
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
      .trim();
    return {
      ok: false,
      output: combined.slice(0, 6000) || 'codex doctor unavailable on this CLI version',
      elapsed_ms: Date.now() - startedAt,
    };
  }
}
