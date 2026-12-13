import { AppServerEngine } from './app-server-engine.mjs';

const VALID_MODES = new Set(['auto', 'app-server', 'exec']);

/**
 * Dual-engine router supporting:
 * - CODEX_ENGINE=auto (default): probes codex app-server once, uses it when healthy,
 *   and seamlessly falls back to classic `codex exec --json` on older CLIs, probe failures,
 *   unsupported CLI-only flags (`--worktree`, `--profile`, `--enable`/`--disable`), or crashes.
 * - CODEX_ENGINE=exec: forces classic `codex exec --json` always.
 * - CODEX_ENGINE=app-server: prefers app-server (still falls back cleanly to exec for `--worktree` or if unavailable).
 */
export class EngineRouter {
  constructor({ appServerEngine = null, modeResolver = null } = {}) {
    this.appServer = appServerEngine || new AppServerEngine();
    this.modeResolver =
      modeResolver ||
      (() => {
        const raw = String(process.env.CODEX_ENGINE || 'auto').trim().toLowerCase();
        return VALID_MODES.has(raw) ? raw : 'auto';
      });
    this.probed = false;
    this.activeEngine = 'exec';
    this.fallbackReason = null;
  }

  getMode() {
    return this.modeResolver();
  }

  /**
   * Non-throwing capability probe used on startup/diagnostics and before routing a job.
   */
  async probe({ force = false } = {}) {
    const mode = this.getMode();
    if (mode === 'exec') {
      this.probed = true;
      this.activeEngine = 'exec';
      this.fallbackReason = null;
      return this.getStatus();
    }

    if (this.appServer.isCircuitBroken()) {
      this.probed = true;
      this.activeEngine = 'exec';
      this.fallbackReason =
        this.appServer.lastError || 'app-server circuit breaker tripped; fell back to exec engine';
      return this.getStatus();
    }

    if (this.probed && !force && this.appServer.ready) {
      this.activeEngine = 'app-server';
      return this.getStatus();
    }

    try {
      await this.appServer.ensureReady();
      this.probed = true;
      this.activeEngine = 'app-server';
      this.fallbackReason = null;
    } catch (err) {
      this.probed = true;
      this.activeEngine = 'exec';
      this.fallbackReason = err?.message || 'app-server unavailable; using exec engine';
    }

    return this.getStatus();
  }

  /**
   * Determine which engine should execute a specific job spec.
   */
  async selectEngine(spec = {}) {
    const mode = this.getMode();
    if (mode === 'exec') {
      this.activeEngine = 'exec';
      return { engine: 'exec', reason: 'CODEX_ENGINE=exec' };
    }

    // CLI-specific flags that belong natively to `codex exec`
    if (spec.worktree === true) {
      return { engine: 'exec', reason: 'worktree requires codex exec --worktree' };
    }
    if (spec.profile) {
      return { engine: 'exec', reason: 'profile flag routed to codex exec -p' };
    }
    if (
      (Array.isArray(spec.enableFeatures) && spec.enableFeatures.length > 0) ||
      (Array.isArray(spec.disableFeatures) && spec.disableFeatures.length > 0)
    ) {
      return { engine: 'exec', reason: 'per-job feature flags routed to codex exec' };
    }
    if (spec.kind === 'resume' && spec.parentSessionId === 'last') {
      return { engine: 'exec', reason: 'session_id="last" routed to codex exec resume --last' };
    }
    if (spec.kind === 'review' && spec.hasCombinedReviewTargetAndPrompt) {
      return { engine: 'exec', reason: 'combined review target + custom prompt routed to codex exec review' };
    }

    await this.probe();
    if (this.activeEngine === 'app-server' && this.appServer.ready && !this.appServer.isCircuitBroken()) {
      return { engine: 'app-server', reason: 'app-server ready' };
    }
    return {
      engine: 'exec',
      reason: this.fallbackReason || 'auto fallback to exec engine',
    };
  }

  getStatus() {
    const mode = this.getMode();
    const asStatus = this.appServer.getStatus();
    const active =
      mode === 'exec'
        ? 'exec'
        : asStatus.ready && !asStatus.circuitBroken
          ? 'app-server'
          : 'exec';
    return {
      mode,
      active,
      probed: this.probed,
      ready: asStatus.ready,
      circuitBroken: asStatus.circuitBroken,
      fallbackReason: active === 'exec' && mode !== 'exec' ? this.fallbackReason : null,
      account: asStatus.account,
      rateLimits: asStatus.rateLimits,
      serverInfo: asStatus.serverInfo
        ? {
            userAgent: asStatus.serverInfo.userAgent || null,
            codexHome: asStatus.serverInfo.codexHome || null,
          }
        : null,
    };
  }

  shutdown() {
    this.appServer.shutdown();
  }
}

export const defaultEngineRouter = new EngineRouter();
