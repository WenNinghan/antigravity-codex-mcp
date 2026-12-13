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
  'persistent',
]);

export const ALLOWED_SERVICE_TIERS = new Set(['default', 'fast', 'ultrafast']);

const DEFAULT_ROUTING = {
  defaultModel: null,
  defaultReasoningEffort: null,
  defaultServiceTier: null,
  presets: {
    fast: { model: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    balanced: { model: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    deep: { model: 'gpt-6.3-astra', reasoning_effort: 'xhigh' },
    ultra: { model: 'gpt-6.3-astra', reasoning_effort: 'xhigh' },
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
      defaultServiceTier: parsed.defaultServiceTier || null,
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
    defaultServiceTier: current.defaultServiceTier || null,
    presets: { ...current.presets },
  };

  if (patch.reset === true) {
    next.defaultModel = null;
    next.defaultReasoningEffort = null;
    next.defaultServiceTier = null;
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

  if (patch.defaultServiceTier !== undefined) {
    if (patch.defaultServiceTier === null || patch.defaultServiceTier === '') {
      next.defaultServiceTier = null;
    } else {
      const tier = String(patch.defaultServiceTier).trim().toLowerCase();
      if (!ALLOWED_SERVICE_TIERS.has(tier)) {
        throw new Error(
          `Invalid service_tier "${tier}". Allowed: ${Array.from(ALLOWED_SERVICE_TIERS).join(', ')}`
        );
      }
      next.defaultServiceTier = tier;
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
    service_tier: null,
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
      const tierMatch = /^service_tier\s*=\s*["']([^"']+)["']/.exec(trimmed);
      if (tierMatch) {
        defaults.service_tier = tierMatch[1];
      }
    }
  } catch {
    // ignore read errors
  }
  return defaults;
}

/**
 * Inspect non-sensitive local Codex ecosystem metadata (enabled plugins, MCP server names, feature flags).
 * Never reads auth tokens, secrets, or env values.
 */
export function getCodexEcosystemSummary() {
  const configPath = path.join(getCodexHome(), 'config.toml');
  const plugins = [];
  const mcpServers = [];
  const features = {};
  try {
    if (!fs.existsSync(configPath)) {
      return { plugins, mcp_servers: mcpServers, features };
    }
    const lines = fs.readFileSync(configPath, 'utf8').split(/\r?\n/);
    let currentSection = '';
    let currentPlugin = null;
    let currentMcp = null;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;

      const secMatch = /^\[([^\]]+)\]$/.exec(line);
      if (secMatch) {
        currentSection = secMatch[1].trim();
        currentPlugin = null;
        currentMcp = null;

        const pluginMatch = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_@.-]+))$/.exec(currentSection);
        if (pluginMatch) {
          currentPlugin = {
            name: pluginMatch[1] || pluginMatch[2] || pluginMatch[3],
            enabled: true,
          };
          plugins.push(currentPlugin);
          continue;
        }

        const mcpMatch = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))$/.exec(currentSection);
        if (mcpMatch) {
          currentMcp = {
            name: mcpMatch[1] || mcpMatch[2] || mcpMatch[3],
            enabled: true,
          };
          mcpServers.push(currentMcp);
        }
        continue;
      }

      if (currentPlugin && /^enabled\s*=\s*false\b/i.test(line)) {
        currentPlugin.enabled = false;
      } else if (currentMcp && /^enabled\s*=\s*false\b/i.test(line)) {
        currentMcp.enabled = false;
      } else if (currentSection === 'features') {
        const kv = /^([A-Za-z0-9_-]+)\s*=\s*(true|false)\b/i.exec(line);
        if (kv) {
          features[kv[1]] = kv[2].toLowerCase() === 'true';
        }
      }
    }
  } catch {
    // ignore read/parse errors
  }
  return {
    plugins: plugins.filter((p) => p.enabled).map((p) => p.name),
    mcp_servers: mcpServers.filter((m) => m.enabled).map((m) => m.name),
    features,
  };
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
          context_window: m.context_window || m.max_context_window || null,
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
    service_tier: routing.defaultServiceTier || codexDefaults.service_tier || 'default',
  };

  return {
    codex_config_defaults: codexDefaults,
    orchestrator_routing: routing,
    effective_defaults: effectiveDefaults,
    models,
  };
}

export function resolveEffectiveModelConfig({ model, reasoning_effort, service_tier, preset } = {}) {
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
  const explicitTier =
    service_tier && String(service_tier).trim() ? String(service_tier).trim().toLowerCase() : null;

  if (explicitEffort && !ALLOWED_REASONING_EFFORTS.has(explicitEffort)) {
    throw new Error(
      `Invalid reasoning_effort "${explicitEffort}". Allowed: ${Array.from(ALLOWED_REASONING_EFFORTS).join(', ')}`
    );
  }
  if (explicitTier && !ALLOWED_SERVICE_TIERS.has(explicitTier)) {
    throw new Error(
      `Invalid service_tier "${explicitTier}". Allowed: ${Array.from(ALLOWED_SERVICE_TIERS).join(', ')}`
    );
  }

  const cliModelArg = explicitModel || presetConfig?.model || routing.defaultModel || null;
  const cliEffortArg =
    explicitEffort || presetConfig?.reasoning_effort || routing.defaultReasoningEffort || null;
  const cliServiceTierArg = explicitTier || routing.defaultServiceTier || null;

  return {
    effectiveModel: cliModelArg || codexDefaults.model || 'default',
    effectiveReasoningEffort: cliEffortArg || codexDefaults.reasoning_effort || 'default',
    effectiveServiceTier: cliServiceTierArg || codexDefaults.service_tier || 'default',
    cliModelArg,
    cliEffortArg,
    cliServiceTierArg,
    presetUsed,
  };
}
