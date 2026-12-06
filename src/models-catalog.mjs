import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureLedgerDirs, getAnchorDir, writeJsonAtomic } from './ledger.mjs';

export const ALLOWED_REASONING_EFFORTS = new Set([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

const DEFAULT_ROUTING = {
  defaultModel: null,
  defaultReasoningEffort: null,
  presets: {
    fast: { model: 'gpt-6.2-sol', reasoning_effort: 'low' },
    balanced: { model: 'gpt-6.2-astra', reasoning_effort: 'medium' },
    deep: { model: 'gpt-6.2-astra', reasoning_effort: 'high' },
    ultra: { model: 'gpt-6.2-astra', reasoning_effort: 'ultra' },
  },
};

function getCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function getRoutingFilePath() {
  return path.join(getAnchorDir(), '_runs', 'routing.json');
}

function cloneDefaultRouting() {
  return JSON.parse(JSON.stringify(DEFAULT_ROUTING));
}

export function getRoutingSettings() {
  ensureLedgerDirs();
  const routingPath = getRoutingFilePath();
  if (!fs.existsSync(routingPath)) {
    const initial = cloneDefaultRouting();
    writeJsonAtomic(routingPath, initial);
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(routingPath, 'utf8'));
    return {
      defaultModel: parsed.defaultModel || null,
      defaultReasoningEffort: parsed.defaultReasoningEffort || null,
      presets: {
        ...cloneDefaultRouting().presets,
        ...(parsed.presets && typeof parsed.presets === 'object' ? parsed.presets : {}),
      },
    };
  } catch {
    return cloneDefaultRouting();
  }
}

export function updateRoutingSettings(patch = {}) {
  const current = getRoutingSettings();
  const next = {
    defaultModel: current.defaultModel,
    defaultReasoningEffort: current.defaultReasoningEffort,
    presets: { ...current.presets },
  };

  if (patch.reset === true) {
    next.defaultModel = null;
    next.defaultReasoningEffort = null;
  }

  if (patch.defaultModel !== undefined) {
    next.defaultModel =
      patch.defaultModel === null || patch.defaultModel === ''
        ? null
        : String(patch.defaultModel).trim();
  }

  if (patch.defaultReasoningEffort !== undefined) {
    if (patch.defaultReasoningEffort === null || patch.defaultReasoningEffort === '') {
      next.defaultReasoningEffort = null;
    } else {
      const effort = String(patch.defaultReasoningEffort).trim();
      if (!ALLOWED_REASONING_EFFORTS.has(effort)) {
        throw new Error(
          `Invalid reasoning effort "${effort}". Allowed: ${Array.from(ALLOWED_REASONING_EFFORTS).join(', ')}`
        );
      }
      next.defaultReasoningEffort = effort;
    }
  }

  if (patch.presets && typeof patch.presets === 'object') {
    for (const [key, value] of Object.entries(patch.presets)) {
      if (!value || typeof value !== 'object') continue;
      const prev = next.presets[key] || {};
      const updated = {
        model: value.model !== undefined ? String(value.model).trim() : prev.model,
        reasoning_effort:
          value.reasoning_effort !== undefined
            ? String(value.reasoning_effort).trim()
            : prev.reasoning_effort,
      };
      if (updated.reasoning_effort && !ALLOWED_REASONING_EFFORTS.has(updated.reasoning_effort)) {
        throw new Error(`Invalid preset reasoning effort: ${updated.reasoning_effort}`);
      }
      next.presets[key] = updated;
    }
  }

  writeJsonAtomic(getRoutingFilePath(), next);
  return next;
}

export function readCodexConfigDefaults() {
  const configPath = path.join(getCodexHome(), 'config.toml');
  const defaults = {
    model: null,
    reasoning_effort: null,
    config_path: configPath,
  };
  try {
    if (!fs.existsSync(configPath)) return defaults;
    const lines = fs.readFileSync(configPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) break; // Stop at first TOML section

      const modelMatch = /^model\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (modelMatch) {
        defaults.model = modelMatch[1];
      }
      const effortMatch = /^model_reasoning_effort\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (effortMatch) {
        defaults.reasoning_effort = effortMatch[1];
      }
    }
  } catch {
    // ignore read errors
  }
  return defaults;
}

export function getModelsCatalog({ includeHidden = false } = {}) {
  const codexHome = getCodexHome();
  const cachePath = path.join(codexHome, 'models_cache.json');
  const codexDefaults = readCodexConfigDefaults();
  const routing = getRoutingSettings();

  let models = [];
  try {
    if (fs.existsSync(cachePath)) {
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const list = Array.isArray(raw) ? raw : raw.models || raw.data || [];
      models = list
        .map((m) => ({
          slug: m.slug || m.id || m.model,
          display_name: m.display_name || m.name || m.slug || m.id,
          visibility: m.visibility || 'list',
          default_reasoning_level: m.default_reasoning_level || null,
          supported_reasoning_levels: (m.supported_reasoning_levels || []).map((lvl) =>
            typeof lvl === 'string' ? lvl : lvl.effort || String(lvl)
          ),
        }))
        .filter((m) => Boolean(m.slug));
    }
  } catch {
    models = [];
  }

  if (!includeHidden) {
    models = models.filter((m) => m.visibility !== 'hide');
  }

  const effectiveDefaults = {
    model: routing.defaultModel || codexDefaults.model,
    reasoning_effort: routing.defaultReasoningEffort || codexDefaults.reasoning_effort,
  };

  return {
    codex_config_defaults: codexDefaults,
    orchestrator_routing: routing,
    effective_defaults: effectiveDefaults,
    models,
  };
}

export function resolveEffectiveModelConfig({ model, reasoning_effort, preset } = {}) {
  const routing = getRoutingSettings();
  const codexDefaults = readCodexConfigDefaults();

  let presetConfig = null;
  let presetUsed = null;
  if (preset) {
    const key = String(preset).trim();
    if (!routing.presets[key]) {
      throw new Error(
        `Unknown preset "${key}". Available presets: ${Object.keys(routing.presets).join(', ')}`
      );
    }
    presetConfig = routing.presets[key];
    presetUsed = key;
  }

  const explicitModel = model && String(model).trim() ? String(model).trim() : null;
  const explicitEffort =
    reasoning_effort && String(reasoning_effort).trim() ? String(reasoning_effort).trim() : null;

  if (explicitEffort && !ALLOWED_REASONING_EFFORTS.has(explicitEffort)) {
    throw new Error(
      `Invalid reasoning_effort "${explicitEffort}". Allowed: ${Array.from(ALLOWED_REASONING_EFFORTS).join(', ')}`
    );
  }

  const cliModelArg = explicitModel || presetConfig?.model || routing.defaultModel || null;
  const cliEffortArg =
    explicitEffort || presetConfig?.reasoning_effort || routing.defaultReasoningEffort || null;

  return {
    effectiveModel: cliModelArg || codexDefaults.model || 'default',
    effectiveReasoningEffort: cliEffortArg || codexDefaults.reasoning_effort || 'default',
    cliModelArg,
    cliEffortArg,
    presetUsed,
  };
}
