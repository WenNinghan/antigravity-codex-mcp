import assert from 'node:assert/strict';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(PROJECT_ROOT, 'src', 'server.mjs');
const NODE_BIN = process.execPath;

class McpTestClient {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.child = spawn(NODE_BIN, [SERVER_PATH], {
      cwd: PROJECT_ROOT,
      env: process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stderr.on('data', (chunk) => {
      process.stderr.write(`[server stderr] ${chunk}`);
    });

    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        console.error(`Failed to parse server stdout line: ${trimmed}`);
        return;
      }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) {
          reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    });
  }

  request(method, params = {}, timeoutMs = 120_000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${payload}\n`, 'utf8');
    });
  }

  notify(method, params = {}) {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.child.stdin.write(`${payload}\n`, 'utf8');
  }

  async callTool(name, args = {}, timeoutMs = 120_000) {
    const res = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    assert.ok(Array.isArray(res.content) && res.content.length > 0, `${name} returned empty content`);
    const parsed = JSON.parse(res.content[0].text);
    if (res.isError) {
      throw new Error(`Tool ${name} returned isError=true: ${JSON.stringify(parsed)}`);
    }
    return parsed;
  }

  close() {
    try {
      this.rl.close();
    } catch {}
    try {
      this.child.stdin.end();
    } catch {}
    try {
      this.child.kill();
    } catch {}
  }
}

async function main() {
  const client = new McpTestClient();
  try {
    console.log('1. Testing initialize...');
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo?.name, 'codex-executor');
    client.notify('notifications/initialized', {});
    console.log('   PASS initialize:', JSON.stringify(initRes.serverInfo));

    console.log('2. Testing tools/list...');
    const listRes = await client.request('tools/list', {});
    const toolNames = (listRes.tools || []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'codex_app_cancel_job',
      'codex_app_job_detail',
      'codex_app_overview',
      'codex_app_update_routing',
      'codex_cancel',
      'codex_dashboard',
      'codex_group_status',
      'codex_info',
      'codex_models',
      'codex_resume',
      'codex_review',
      'codex_run',
      'codex_status',
    ]);
    console.log('   PASS tools/list:', toolNames.join(', '));

    console.log('3. Testing codex_info...');
    const infoRes = await client.callTool('codex_info', { refresh: true });
    assert.equal(infoRes.codex?.found, true, `codex.exe not found: ${JSON.stringify(infoRes)}`);
    assert.ok(infoRes.codex?.version, 'codex version should be present');
    console.log('   PASS codex_info:', infoRes.codex.path, '|', infoRes.codex.version);

    console.log('4. Testing codex_run...');
    const runRes = await client.callTool(
      'codex_run',
      {
        prompt: 'Reply with exactly: MCP_CODEX_RUN_OK',
        cwd: PROJECT_ROOT,
        sandbox: 'read-only',
        reasoning_effort: 'low',
        ephemeral: false,
        wait_seconds: 90,
      },
      110_000
    );
    assert.equal(runRes.status, 'completed', `codex_run failed: ${JSON.stringify(runRes)}`);
    assert.ok(runRes.session_id, `missing session_id: ${JSON.stringify(runRes)}`);
    assert.ok(
      String(runRes.last_message || '').includes('MCP_CODEX_RUN_OK'),
      `unexpected codex_run output: ${JSON.stringify(runRes)}`
    );
    console.log('   PASS codex_run: session_id =', runRes.session_id, '| last_message =', runRes.last_message);

    console.log('5. Testing codex_resume...');
    const resumeRes = await client.callTool(
      'codex_resume',
      {
        session_id: runRes.session_id,
        prompt: 'Reply with exactly: MCP_CODEX_RESUME_OK',
        cwd: PROJECT_ROOT,
        reasoning_effort: 'low',
        wait_seconds: 90,
      },
      110_000
    );
    assert.equal(resumeRes.status, 'completed', `codex_resume failed: ${JSON.stringify(resumeRes)}`);
    assert.ok(
      String(resumeRes.last_message || '').includes('MCP_CODEX_RESUME_OK'),
      `unexpected codex_resume output: ${JSON.stringify(resumeRes)}`
    );
    console.log('   PASS codex_resume: last_message =', resumeRes.last_message);

    console.log('ALL SMOKE TESTS PASSED');
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error('SMOKE TEST FAILED:', err.stack || err.message);
  process.exit(1);
});
