import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(PROJECT_ROOT, 'src', 'server.mjs');
const TARGET_DIR = process.env.CODEX_TEST_TARGET_DIR || PROJECT_ROOT;
const tempBase = process.env.CODEX_TEMP_DIR || os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const createdTempAnchor = !process.env.CODEX_ANCHOR_DIR;
const ANCHOR_DIR =
  process.env.CODEX_ANCHOR_DIR || fs.mkdtempSync(path.join(tempBase, 'codex-mcp-orch-test-'));
const NODE_BIN = process.execPath;

class McpTestClient {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.child = spawn(NODE_BIN, [SERVER_PATH], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        CODEX_ANCHOR_DIR: ANCHOR_DIR,
        CODEX_DASHBOARD_PORT: '18765',
      },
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
      } catch {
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

  request(method, params = {}, timeoutMs = 150_000) {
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

  async callTool(name, args = {}, timeoutMs = 150_000) {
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
  const groupName = '反重力并发联调测试';

  try {
    console.log('1. Testing initialize & tools/list (9 tools)...');
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'orchestrator-test', version: '2.0.0' },
    });
    assert.equal(initRes.serverInfo?.name, 'codex-executor');
    client.notify('notifications/initialized', {});

    const listRes = await client.request('tools/list', {});
    const toolNames = (listRes.tools || []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'codex_app_cancel_job',
      'codex_app_cancel_workbook',
      'codex_app_job_detail',
      'codex_app_overview',
      'codex_app_update_routing',
      'codex_app_workbook_detail',
      'codex_cancel',
      'codex_dashboard',
      'codex_group_status',
      'codex_info',
      'codex_models',
      'codex_resume',
      'codex_review',
      'codex_run',
      'codex_status',
      'codex_workbook',
    ]);
    console.log('   PASS tools/list:', toolNames.join(', '));

    console.log('2. Testing codex_models...');
    const modelsRes = await client.callTool('codex_models', {});
    const slugs = (modelsRes.models || []).map((m) => m.slug);
    assert.ok(slugs.includes('gpt-6.2-astra'), `missing gpt-6.2-astra in ${slugs}`);
    assert.ok(slugs.includes('gpt-6.2-sol'), `missing gpt-6.2-sol in ${slugs}`);
    console.log('   PASS codex_models:', slugs.join(', '));

    console.log('3. Testing codex_dashboard structuredContent...');
    const rawDashRes = await client.request('tools/call', {
      name: 'codex_dashboard',
      arguments: {},
    });
    assert.equal(rawDashRes.isError, false);
    const dashRes = JSON.parse(rawDashRes.content[0].text);
    assert.equal(dashRes.panel, 'Codex 终端监控');
    assert.equal(dashRes.anchor_dir, ANCHOR_DIR);
    assert.equal(rawDashRes.structuredContent?.anchorDir, ANCHOR_DIR);
    console.log('   PASS codex_dashboard:', dashRes.panel);

    console.log('4. Launching 2 concurrent Codex sub-agents with different GPT models...');
    const [agent1Start, agent2Start] = await Promise.all([
      client.callTool('codex_run', {
        group: groupName,
        task_name: '01-架构与代码质量审计',
        cwd: TARGET_DIR,
        use_anchor_project: true,
        sandbox: 'read-only',
        model: 'gpt-6.2-sol',
        reasoning_effort: 'low',
        wait_seconds: 0,
        prompt:
          'Inspect src/ledger.mjs and package.json inside the target workspace (read-only). Write a concise 3-bullet architecture & code quality audit in Chinese, citing at least 2 real function names you read.',
      }),
      client.callTool('codex_run', {
        group: groupName,
        task_name: '02-测试覆盖率与边界盘点',
        cwd: TARGET_DIR,
        use_anchor_project: true,
        sandbox: 'read-only',
        model: 'gpt-6.2-astra',
        reasoning_effort: 'low',
        wait_seconds: 0,
        prompt:
          'Inspect test/unit.test.mjs inside the target workspace (read-only). Summarize the test coverage and edge cases in 3 concise Chinese bullets, stating the exact test count you observed.',
      }),
    ]);

    assert.ok(agent1Start.job_id && agent2Start.job_id);
    console.log('   Spawned concurrently:', agent1Start.job_id, 'and', agent2Start.job_id);

    console.log('5. Waiting for group completion via codex_group_status...');
    const groupRes = await client.callTool(
      'codex_group_status',
      {
        group: groupName,
        wait_seconds: 120,
        wait_mode: 'all',
      },
      140_000
    );

    const targetJobs = groupRes.jobs.filter(
      (j) => j.job_id === agent1Start.job_id || j.job_id === agent2Start.job_id
    );
    assert.equal(targetJobs.length, 2, 'expected both concurrent jobs in group status');

    const j1 = targetJobs.find((j) => j.job_id === agent1Start.job_id);
    const j2 = targetJobs.find((j) => j.job_id === agent2Start.job_id);

    assert.equal(j1.status, 'completed', `Agent 1 failed: ${JSON.stringify(j1)}`);
    assert.equal(j2.status, 'completed', `Agent 2 failed: ${JSON.stringify(j2)}`);
    assert.equal(j1.model, 'gpt-6.2-sol');
    assert.equal(j2.model, 'gpt-6.2-astra');
    assert.ok(j1.last_message && j1.last_message.length > 20, 'Agent 1 output too short');
    assert.ok(j2.last_message && j2.last_message.length > 20, 'Agent 2 output too short');
    console.log(`   PASS Agent 1 (${j1.model}, ${j1.elapsed_sec}s): ${j1.last_message.slice(0, 80).replace(/\s+/g, ' ')}...`);
    console.log(`   PASS Agent 2 (${j2.model}, ${j2.elapsed_sec}s): ${j2.last_message.slice(0, 80).replace(/\s+/g, ' ')}...`);

    console.log('6. Verifying codex_app_overview and persistent disk ledger...');
    const ov2 = await client.callTool('codex_app_overview', {});
    const matchedGroup = (ov2.groups || []).find((g) => g.group === groupName);
    assert.ok(matchedGroup, 'group missing in codex_app_overview');
    const ovIds = new Set(matchedGroup.jobs.map((j) => j.job_id));
    assert.ok(ovIds.has(agent1Start.job_id) && ovIds.has(agent2Start.job_id), 'jobs missing in codex_app_overview');

    const indexPath = path.join(ANCHOR_DIR, '_runs', 'index.json');
    assert.ok(fs.existsSync(indexPath), 'missing index.json');
    const diskIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const diskIds = new Set(diskIndex.map((x) => x.job_id));
    assert.ok(diskIds.has(agent1Start.job_id) && diskIds.has(agent2Start.job_id), 'jobs missing in disk index.json');

    console.log('ALL ORCHESTRATOR TESTS PASSED');
  } finally {
    client.close();
    if (createdTempAnchor) {
      fs.rmSync(ANCHOR_DIR, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('ORCHESTRATOR TEST FAILED:', err.stack || err.message);
  process.exit(1);
});
