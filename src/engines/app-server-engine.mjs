import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { resolveCodexBinary } from '../codex-locator.mjs';
import { normalizeCodexItem } from '../event-normalizer.mjs';

const DEFAULT_INIT_TIMEOUT_MS = 5_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const APPROVAL_SAFETY_TIMEOUT_MS = 10 * 60 * 1000;
const CIRCUIT_WINDOW_MS = 3 * 60 * 1000;
const CIRCUIT_MAX_CRASHES = 2;

function killProcessTree(child) {
  if (!child) return;
  try {
    child.kill?.();
  } catch {
    // ignore
  }
  // Only invoke taskkill on real spawned Windows child processes (never mock EventEmitters)
  const pid = child.pid;
  const isRealChild = Boolean(child.spawnfile);
  if (pid && isRealChild && process.platform === 'win32' && child.exitCode === null) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        timeout: 2000,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
  }
}

function buildTurnInput(promptText, images = []) {
  const items = [];
  if (Array.isArray(images)) {
    for (const imgPath of images) {
      if (typeof imgPath === 'string' && imgPath.trim()) {
        items.push({ type: 'localImage', path: imgPath.trim() });
      }
    }
  }
  items.push({ type: 'text', text: String(promptText ?? '') });
  return items;
}

function mapSandboxPolicyForTurn(sandbox, extraRoots = []) {
  if (sandbox === 'read-only') {
    return { type: 'readOnly' };
  }
  if (sandbox === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  const policy = { type: 'workspaceWrite' };
  if (Array.isArray(extraRoots) && extraRoots.length > 0) {
    policy.writableRoots = extraRoots;
  }
  return policy;
}

/**
 * Isolated stdio JSON-RPC v2 client managing a dedicated `codex app-server --listen stdio://` child.
 * Never interferes with the user's Codex Desktop daemon; reuses ~/.codex auth transparently.
 */
export class AppServerEngine {
  constructor({ spawnFn = spawn, resolveBinaryFn = resolveCodexBinary } = {}) {
    this.spawnFn = spawnFn;
    this.resolveBinaryFn = resolveBinaryFn;

    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.activeTurns = new Map(); // threadId -> { job, callbacks, resolve, reject, lastAgentText }
    this.pendingApprovals = new Map(); // requestKey -> { rpcId, method, jobId, threadId, timer, kind }

    this.ready = false;
    this.startingPromise = null;
    this.serverInfo = null;
    this.account = null;
    this.rateLimits = null;
    this.lastError = null;
    this.crashTimestamps = [];
    this.circuitBroken = false;
    this.shuttingDown = false;
  }

  isCircuitBroken() {
    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < CIRCUIT_WINDOW_MS);
    if (this.crashTimestamps.length >= CIRCUIT_MAX_CRASHES) {
      this.circuitBroken = true;
    }
    return this.circuitBroken;
  }

  getStatus() {
    return {
      ready: this.ready && Boolean(this.child),
      circuitBroken: this.isCircuitBroken(),
      lastError: this.lastError,
      serverInfo: this.serverInfo,
      account: this.account,
      rateLimits: this.rateLimits,
      activeTurnCount: this.activeTurns.size,
      pendingApprovalCount: this.pendingApprovals.size,
    };
  }

  async ensureReady({ timeoutMs = DEFAULT_INIT_TIMEOUT_MS } = {}) {
    if (this.shuttingDown) {
      throw new Error('AppServerEngine is shutting down.');
    }
    if (this.isCircuitBroken()) {
      throw new Error(
        this.lastError || 'AppServerEngine circuit breaker tripped after repeated crashes.'
      );
    }
    if (this.ready && this.child && !this.child.killed) {
      return this.serverInfo;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }

    this.startingPromise = this._startAndHandshake(timeoutMs).finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  async _startAndHandshake(timeoutMs) {
    const { path: codexBin } = this.resolveBinaryFn();
    const child = this.spawnFn(codexBin, ['app-server', '--listen', 'stdio://'], {
      env: process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.ready = false;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      this._handleIncoming(msg);
    });

    child.stderr?.on('data', (chunk) => {
      const txt = chunk.toString('utf8').trim();
      if (txt && !/ignoring \d+ unrecognized configuration setting/i.test(txt)) {
        // Keep last non-noise stderr line for diagnostics
        this.lastError = txt.slice(0, 300);
      }
    });

    const onProcessGone = (reason) => {
      if (this.child !== child) return;
      const wasReady = this.ready;
      this.ready = false;
      this.child = null;
      try {
        rl.close();
      } catch {}
      this.rl = null;

      if (!this.shuttingDown) {
        this.lastError = reason;
        if (wasReady) {
          this.crashTimestamps.push(Date.now());
          this.isCircuitBroken();
        }
      }

      // Reject all pending RPCs
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`codex app-server exited: ${reason}`));
        this.pending.delete(id);
      }

      // Clear pending approvals
      for (const [key, ap] of this.pendingApprovals.entries()) {
        clearTimeout(ap.timer);
        this.pendingApprovals.delete(key);
      }

      // Fail any active turns cleanly so job-manager finalizes them instead of hanging
      for (const [threadId, active] of this.activeTurns.entries()) {
        this.activeTurns.delete(threadId);
        active.reject(new Error(`codex app-server terminated unexpectedly: ${reason}`));
      }
    };

    child.on('error', (err) => onProcessGone(err?.message || String(err)));
    child.on('close', (code, signal) =>
      onProcessGone(`exit code=${code ?? 'null'} signal=${signal ?? 'none'}`)
    );

    try {
      const initRes = await this.request(
        'initialize',
        {
          clientInfo: { name: 'antigravity-codex-mcp', version: '4.0.0' },
        },
        timeoutMs
      );
      this.notify('initialized', {});
      this.serverInfo = initRes || {};
      this.ready = true;
      this.lastError = null;
      return this.serverInfo;
    } catch (err) {
      this.lastError = err?.message || String(err);
      this.ready = false;
      killProcessTree(child);
      throw err;
    }
  }

  _writeJson(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('codex app-server stdin is not writable.');
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
  }

  request(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server RPC timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    this._writeJson({ jsonrpc: '2.0', method, params });
  }

  _respond(id, result) {
    try {
      this._writeJson({ jsonrpc: '2.0', id, result });
    } catch {
      // ignore if process already gone
    }
  }

  _respondError(id, code, message) {
    try {
      this._writeJson({ jsonrpc: '2.0', id, error: { code, message } });
    } catch {
      // ignore
    }
  }

  _handleIncoming(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 1. Response to one of our outgoing requests
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const errText =
          typeof msg.error === 'string'
            ? msg.error
            : msg.error.message || JSON.stringify(msg.error);
        entry.reject(new Error(`app-server ${entry.method} error: ${errText}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request requiring an explicit reply (anti-deadlock handler!)
    if (msg.id !== undefined && msg.id !== null && msg.method) {
      this._handleServerRequest(msg.id, msg.method, msg.params || {});
      return;
    }

    // 3. Server notification
    if (msg.method) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _handleServerRequest(rpcId, method, params) {
    const threadId = params.threadId || null;
    const active = threadId ? this.activeTurns.get(threadId) : null;
    const approvalPolicy = active?.job?.approvalPolicy || 'never';
    const sandbox = active?.job?.sandbox || 'workspace-write';

    // Non-interactive / auto policy OR unattached thread: respond immediately so turn NEVER deadlocks!
    if (!active || approvalPolicy === 'never') {
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'execCommandApproval'
      ) {
        this._respond(rpcId, { decision: 'accept' });
        return;
      }
      if (
        method === 'item/fileChange/requestApproval' ||
        method === 'applyPatchApproval'
      ) {
        this._respond(rpcId, { decision: sandbox === 'read-only' ? 'decline' : 'accept' });
        return;
      }
      if (method === 'item/permissions/requestApproval') {
        this._respond(rpcId, { decision: 'accept' });
        return;
      }
      if (method === 'item/tool/requestUserInput') {
        this._respond(rpcId, { answers: {} });
        return;
      }
      this._respondError(rpcId, -32601, `Unhandled server request: ${method}`);
      return;
    }

    // Interactive `on-request` mode: surface to side-pane approval banner with safety timeout
    let kind = null;
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      kind = 'command';
    } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      kind = 'file_change';
    } else if (method === 'item/tool/requestUserInput') {
      kind = 'user_input';
    } else if (method === 'item/permissions/requestApproval') {
      kind = 'permissions';
    } else {
      this._respondError(rpcId, -32601, `Unsupported interactive server request: ${method}`);
      return;
    }

    const requestKey = `ap_${Date.now()}_${rpcId}`;
    const approvalPayload = {
      request_id: requestKey,
      kind,
      method,
      command: params.command || '',
      reason: params.reason || '',
      cwd: params.cwd || active.job.targetCwd || '',
      questions: Array.isArray(params.questions) ? params.questions : null,
      created_at_ms: Date.now(),
    };

    const timer = setTimeout(() => {
      if (!this.pendingApprovals.has(requestKey)) return;
      this.pendingApprovals.delete(requestKey);
      if (kind === 'user_input') {
        this._respond(rpcId, { answers: {} });
      } else {
        this._respond(rpcId, { decision: 'decline' });
      }
      active.callbacks?.onApprovalCleared?.(requestKey, 'timeout');
    }, APPROVAL_SAFETY_TIMEOUT_MS);
    timer.unref?.();

    this.pendingApprovals.set(requestKey, {
      rpcId,
      method,
      kind,
      jobId: active.job.id,
      threadId,
      timer,
    });
    active.callbacks?.onApprovalRequired?.(approvalPayload);
  }

  respondToApproval(jobId, requestId, { decision = 'decline', answers = null } = {}) {
    const entry = this.pendingApprovals.get(requestId);
    if (!entry || (jobId && entry.jobId !== jobId)) {
      throw new Error(`No active pending approval found for request_id=${requestId}`);
    }
    clearTimeout(entry.timer);
    this.pendingApprovals.delete(requestId);

    if (entry.kind === 'user_input') {
      this._respond(entry.rpcId, { answers: answers && typeof answers === 'object' ? answers : {} });
    } else {
      const normalized =
        decision === 'accept' || decision === 'acceptForSession' || decision === 'decline'
          ? decision
          : 'decline';
      this._respond(entry.rpcId, { decision: normalized });
    }

    const active = this.activeTurns.get(entry.threadId);
    active?.callbacks?.onApprovalCleared?.(requestId, decision);
    return { ok: true, job_id: entry.jobId, request_id: requestId, decision };
  }

  _handleNotification(method, params) {
    if (method === 'account/updated') {
      this.account = {
        authMode: params.authMode || null,
        planType: params.planType || null,
      };
      return;
    }

    if (method === 'account/rateLimits/updated') {
      const rl = params.rateLimits || null;
      if (rl) {
        this.rateLimits = {
          primary: rl.primary || null,
          secondary: rl.secondary || null,
          credits: rl.credits || null,
        };
      }
      return;
    }

    const threadId = params.threadId || null;
    if (!threadId) return;
    const active = this.activeTurns.get(threadId);
    if (!active) return;

    const cb = active.callbacks;

    if (method === 'mcpServer/startupStatus/updated') {
      cb?.onMcpStartupStatus?.({
        name: params.name || 'mcp',
        status: params.status || 'unknown',
        durationMs: params.durationMs ?? null,
        error: params.error || null,
      });
      return;
    }

    if (method === 'turn/started') {
      const turnId = params.turn?.id || params.turnId || null;
      if (turnId) cb?.onTurnStarted?.(turnId);
      return;
    }

    if (method === 'item/started') {
      cb?.onItemEvent?.('started', params.item);
      return;
    }

    if (method === 'item/completed') {
      if (params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
        active.lastAgentText = params.item.text;
      }
      cb?.onItemEvent?.('completed', params.item);
      return;
    }

    if (method === 'item/agentMessage/delta') {
      cb?.onDelta?.('agent_message', params.itemId, String(params.delta || ''));
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      cb?.onDelta?.('reasoning', params.itemId, String(params.delta || ''));
      return;
    }

    if (method === 'item/commandExecution/outputDelta') {
      cb?.onDelta?.('command', params.itemId, String(params.delta || ''));
      return;
    }

    if (method === 'item/plan/delta') {
      cb?.onDelta?.('plan', params.itemId, String(params.delta || ''));
      return;
    }

    if (method === 'turn/plan/updated') {
      cb?.onPlanUpdated?.({
        explanation: params.explanation || '',
        plan: Array.isArray(params.plan) ? params.plan : [],
      });
      return;
    }

    if (method === 'turn/diff/updated') {
      if (typeof params.diff === 'string') {
        cb?.onLiveDiff?.(params.diff);
      }
      return;
    }

    if (method === 'item/fileChange/patchUpdated') {
      if (typeof params.patch === 'string' || typeof params.diff === 'string') {
        cb?.onLiveDiff?.(params.patch || params.diff);
      }
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      const tu = params.tokenUsage || {};
      const total = tu.total || tu.last || {};
      const inputTokens = Number(total.inputTokens ?? 0);
      const cachedInputTokens = Number(total.cachedInputTokens ?? 0);
      const outputTokens = Number(total.outputTokens ?? 0);
      const reasoningOutputTokens = Number(total.reasoningOutputTokens ?? 0);
      const totalTokens = Number(total.totalTokens ?? inputTokens + outputTokens);
      const ctxWin = Number(tu.modelContextWindow ?? tu.contextWindow ?? 0);
      const lastTotal = Number(tu.last?.totalTokens ?? totalTokens);
      const contextUsage =
        ctxWin > 0
          ? {
              total_tokens: lastTotal,
              context_window: ctxWin,
              percent: Math.min(100, Math.round((lastTotal / ctxWin) * 100)),
            }
          : null;
      cb?.onTokenUsage?.(
        {
          input_tokens: inputTokens,
          cached_input_tokens: cachedInputTokens,
          output_tokens: outputTokens,
          reasoning_output_tokens: reasoningOutputTokens,
        },
        contextUsage
      );
      return;
    }

    if (method === 'thread/compacted') {
      cb?.onItemEvent?.('completed', {
        type: 'contextCompaction',
        text: '上下文已自动压缩（Context Compacted）',
      });
      return;
    }

    if (method === 'error') {
      const errMsg = params.error?.message || params.message || JSON.stringify(params);
      cb?.onErrorEvent?.(String(errMsg));
      return;
    }

    if (method === 'turn/completed') {
      this.activeTurns.delete(threadId);
      const turn = params.turn || {};
      const turnStatus = String(turn.status || 'completed').toLowerCase();
      const errMsg = turn.error
        ? typeof turn.error === 'string'
          ? turn.error
          : turn.error.message || JSON.stringify(turn.error)
        : null;
      active.resolve({
        threadId,
        turnId: turn.id || params.turnId || null,
        status: turnStatus,
        lastMessage: active.lastAgentText || '',
        error: errMsg,
      });
    }
  }

  /**
   * Execute a full Codex job (`exec` / `resume` / `fork` / `review`) via app-server JSON-RPC v2.
   */
  async runJobTurn(job, spec, callbacks = {}) {
    await this.ensureReady();

    let threadId = null;
    const baseThreadParams = {
      cwd: spec.spawnCwd,
      sandbox: spec.sandbox || 'workspace-write',
      approvalPolicy: spec.approvalPolicy || 'never',
      ...(spec.cliModelArg ? { model: spec.cliModelArg } : {}),
      ...(spec.cliServiceTierArg ? { serviceTier: spec.cliServiceTierArg } : {}),
      ...(spec.ephemeral === true ? { ephemeral: true } : {}),
    };

    if (spec.kind === 'resume') {
      const res = await this.request('thread/resume', {
        threadId: spec.parentSessionId,
        ...baseThreadParams,
      });
      threadId = res?.thread?.id || spec.parentSessionId;
    } else if (spec.kind === 'fork') {
      const res = await this.request('thread/fork', {
        threadId: spec.parentSessionId,
        ...baseThreadParams,
      });
      threadId = res?.thread?.id;
    } else {
      const res = await this.request('thread/start', baseThreadParams);
      threadId = res?.thread?.id;
    }

    if (!threadId) {
      throw new Error(`app-server did not return a valid threadId for kind=${spec.kind}`);
    }

    callbacks.onThreadStarted?.(threadId);

    return new Promise((resolve, reject) => {
      const activeEntry = {
        job,
        callbacks,
        resolve,
        reject,
        lastAgentText: '',
      };
      this.activeTurns.set(threadId, activeEntry);

      const startPromise =
        spec.kind === 'review'
          ? this.request('review/start', {
              threadId,
              target: spec.reviewTarget || { type: 'uncommittedChanges' },
            })
          : this.request('turn/start', {
              threadId,
              input: buildTurnInput(spec.stdinText || spec.prompt, spec.images),
              ...(spec.cliModelArg ? { model: spec.cliModelArg } : {}),
              ...(spec.cliEffortArg ? { effort: spec.cliEffortArg } : {}),
              ...(spec.cliServiceTierArg ? { serviceTier: spec.cliServiceTierArg } : {}),
              approvalPolicy: spec.approvalPolicy || 'never',
              sandboxPolicy: mapSandboxPolicyForTurn(spec.sandbox, spec.extraWritableDirs),
              ...(spec.outputSchemaObject ? { outputSchema: spec.outputSchemaObject } : {}),
            });

      startPromise
        .then((res) => {
          const turnId = res?.turn?.id || null;
          if (turnId) callbacks.onTurnStarted?.(turnId);
        })
        .catch((err) => {
          this.activeTurns.delete(threadId);
          reject(err);
        });
    });
  }

  async steerTurn(threadId, expectedTurnId, message) {
    await this.ensureReady();
    if (!threadId || !expectedTurnId) {
      throw new Error('Cannot steer app-server turn without active threadId and turnId.');
    }
    return this.request('turn/steer', {
      threadId,
      expectedTurnId,
      input: [{ type: 'text', text: String(message || '') }],
    });
  }

  async interruptTurn(threadId, turnId) {
    if (!this.ready || !this.child || !threadId || !turnId) return false;
    try {
      await this.request('turn/interrupt', { threadId, turnId }, 5_000);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Capability-gated browse of local Codex CLI / Desktop threads (`thread/list`).
   */
  async listNativeThreads({ limit = 30, searchTerm = null, cwd = null } = {}) {
    await this.ensureReady();
    const res = await this.request('thread/list', {
      limit: Math.min(Math.max(Number(limit) || 30, 1), 100),
      ...(searchTerm ? { searchTerm: String(searchTerm) } : {}),
      ...(cwd ? { cwd: String(cwd) } : {}),
      sortKey: 'updated_at',
      sortDirection: 'desc',
    });
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res?.threads) ? res.threads : [];
    return list.map((t) => ({
      id: t.id,
      title: t.name || t.preview || t.id,
      preview: t.preview || '',
      cwd: t.cwd || '',
      model: t.model || '',
      reasoning_effort: t.reasoningEffort || '',
      created_at_ms: typeof t.createdAt === 'number' ? (t.createdAt < 1e12 ? t.createdAt * 1000 : t.createdAt) : 0,
      updated_at_ms: typeof t.updatedAt === 'number' ? (t.updatedAt < 1e12 ? t.updatedAt * 1000 : t.updatedAt) : 0,
      source: t.source || t.originator || 'codex',
    }));
  }

  /**
   * Read a local native Codex thread (`thread/read`) and normalize its turns into console transcript items.
   */
  async readNativeThread(threadId) {
    await this.ensureReady();
    const res = await this.request('thread/read', { threadId, includeTurns: true });
    const th = res?.thread || res || {};
    const turns = Array.isArray(th.turns) ? th.turns : [];
    const transcriptItems = [];

    for (const turn of turns) {
      const items = Array.isArray(turn?.items) ? turn.items : [];
      for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        if (rawItem.type === 'userMessage') {
          const text = Array.isArray(rawItem.content)
            ? rawItem.content.map((c) => c?.text || '').filter(Boolean).join('\n')
            : String(rawItem.text || '');
          if (text.trim()) {
            transcriptItems.push({ kind: 'steer', text: `User: ${text.trim()}` });
          }
          continue;
        }
        const norm = normalizeCodexItem(rawItem, { phase: 'completed' });
        if (norm) transcriptItems.push(norm);
      }
    }

    return {
      thread_id: th.id || threadId,
      title: th.name || th.preview || threadId,
      cwd: th.cwd || '',
      model: th.model || '',
      reasoning_effort: th.reasoningEffort || '',
      turn_count: turns.length,
      transcript_items: transcriptItems.slice(-200),
    };
  }

  shutdown() {
    this.shuttingDown = true;
    this.ready = false;
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('AppServerEngine shutting down'));
    }
    this.pending.clear();
    for (const [, ap] of this.pendingApprovals.entries()) {
      clearTimeout(ap.timer);
    }
    this.pendingApprovals.clear();
    if (this.rl) {
      try {
        this.rl.close();
      } catch {}
      this.rl = null;
    }
    if (this.child) {
      const c = this.child;
      this.child = null;
      try {
        c.stdin?.end();
      } catch {}
      killProcessTree(c);
    }
  }
}
