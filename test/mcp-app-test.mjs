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
const tempBase = process.env.CODEX_TEMP_DIR || os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const createdTempAnchor = !process.env.CODEX_ANCHOR_DIR;
const ANCHOR_DIR =
  process.env.CODEX_ANCHOR_DIR || fs.mkdtempSync(path.join(tempBase, 'codex-mcp-app-test-'));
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
    console.log('1. Checking initialize capabilities...');
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mcp-app-test', version: '4.0.0' },
    });
    assert.ok(initRes.capabilities?.tools, 'missing tools capability');
    assert.ok(initRes.capabilities?.resources, 'missing resources capability');
    assert.equal(initRes.serverInfo?.version, '4.0.0');
    client.notify('notifications/initialized', {});
    console.log('   PASS initialize:', JSON.stringify(initRes.capabilities));

    console.log('2. Checking tools/list MCP App metadata & app-only tools...');
    const listRes = await client.request('tools/list', {});
    const toolsByName = new Map((listRes.tools || []).map((t) => [t.name, t]));

    const dashTool = toolsByName.get('codex_dashboard');
    assert.ok(dashTool, 'missing codex_dashboard tool');
    assert.equal(dashTool._meta?.ui?.resourceUri, 'ui://codex-executor/console.html');
    const eps = dashTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.ok(
      eps.some((e) => e.type === 'aux_pane' && e.title === 'Codex 终端监控' && e.hideFloatingComposer === true),
      'aux_pane entrypoint missing hideFloatingComposer: true'
    );
    assert.ok(eps.some((e) => e.type === 'global' && e.title === 'Codex 终端监控'));

    const expectedAppTools = [
      'codex_app_overview',
      'codex_app_job_detail',
      'codex_app_update_routing',
      'codex_app_cancel_job',
      'codex_app_workbook_detail',
      'codex_app_cancel_workbook',
      'codex_app_workbook_decision',
      'codex_app_steer_job',
      'codex_app_resume_job',
      'codex_app_fork_job',
      'codex_app_review_cwd',
      'codex_app_job_diff',
      'codex_app_read_image',
      'codex_app_diagnostics',
      'codex_app_respond_approval',
      'codex_app_native_threads',
      'codex_app_read_native_thread',
    ];
    for (const appToolName of expectedAppTools) {
      const t = toolsByName.get(appToolName);
      assert.ok(t, `missing app-only tool ${appToolName}`);
      assert.deepEqual(t._meta?.ui?.visibility, ['app']);
    }
    for (const modelToolName of ['codex_workbook', 'codex_fork', 'codex_steer', 'codex_logs', 'codex_review']) {
      assert.ok(toolsByName.has(modelToolName), `missing model tool ${modelToolName}`);
    }
    console.log(`   PASS tools/list metadata, v4 model tools & ${expectedAppTools.length} app-only tools`);

    console.log('3. Checking resources/list & resources/read (offline KaTeX + GFM)...');
    const resList = await client.request('resources/list', {});
    const uiRes = (resList.resources || []).find(
      (r) => r.uri === 'ui://codex-executor/console.html'
    );
    assert.ok(uiRes, 'missing ui://codex-executor/console.html in resources/list');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const resRead = await client.request('resources/read', {
      uri: 'ui://codex-executor/console.html',
    });
    const content = resRead.contents?.[0];
    assert.equal(content?.mimeType, 'text/html;profile=mcp-app');
    assert.ok(
      content?.text &&
        content.text.includes('Codex 终端监控') &&
        content.text.includes('codex_app_overview') &&
        content.text.includes('codex_app_workbook_detail') &&
        content.text.includes('katex-inline-css') &&
        content.text.includes('data:font/woff2;base64,') &&
        !/url\(\s*['"]?fonts\//i.test(content.text),
      'resources/read HTML missing offline KaTeX/GFM console bundle'
    );
    console.log('   PASS resources/read length:', content.text.length, 'chars (offline KaTeX WOFF2 verified)');

    console.log('4. Running quick codex_run and checking terminal_lines via codex_app_job_detail...');
    const runRaw = await client.request('tools/call', {
      name: 'codex_run',
      arguments: {
        group: 'MCPApp终端流测试',
        task_name: '01-CLI终端流校验',
        cwd: PROJECT_ROOT,
        sandbox: 'read-only',
        ...(process.env.CODEX_TEST_MODEL ? { model: process.env.CODEX_TEST_MODEL } : {}),
        reasoning_effort: 'low',
        verify_cmd: 'node -e "console.log(\'VERIFY_GATE_OK\')"',
        wait_seconds: 90,
        prompt: 'Reply with exactly: MCP_APP_CLI_OK',
      },
    });
    assert.equal(runRaw.isError, false);
    const runRes = JSON.parse(runRaw.content[0].text);
    assert.equal(runRes.status, 'completed', `codex_run failed: ${JSON.stringify(runRes)}`);
    assert.equal(runRes.verify_result?.passed, true, 'missing passing verify_result');

    const logsRaw = await client.request('tools/call', {
      name: 'codex_logs',
      arguments: { job_id: runRes.job_id, source: 'terminal', offset: 0, limit: 10 },
    });
    assert.equal(logsRaw.isError, false);
    const logsRes = JSON.parse(logsRaw.content[0].text);
    assert.ok(logsRes.total > 0 && Array.isArray(logsRes.items), 'codex_logs pagination failed');

    const detailRaw = await client.request('tools/call', {
      name: 'codex_app_job_detail',
      arguments: { job_id: runRes.job_id },
    });
    assert.equal(detailRaw.isError, false);
    const detail = detailRaw.structuredContent;
    assert.ok(detail && Array.isArray(detail.terminal_lines), 'missing terminal_lines in structuredContent');
    assert.ok(Array.isArray(detail.transcript_items), 'missing transcript_items in structuredContent');
    const agentItem = detail.transcript_items.find(
      (item) => item.kind === 'agent_message' && String(item.text || '').includes('MCP_APP_CLI_OK')
    );
    assert.ok(agentItem, 'transcript_items missing agent_message containing MCP_APP_CLI_OK');
    const joined = detail.terminal_lines.map((l) => l.text).join('\n');
    assert.ok(joined.includes('$ codex'), 'terminal_lines missing $ codex');
    assert.ok(joined.includes('[SESSION]'), 'terminal_lines missing [SESSION]');
    assert.ok(joined.includes('[CODEX]'), 'terminal_lines missing [CODEX]');
    assert.ok(joined.includes('[DONE]'), 'terminal_lines missing [DONE]');
    console.log(
      `   PASS terminal_lines (${detail.terminal_lines.length} lines) & transcript_items (${detail.transcript_items.length} items)`
    );

    console.log('5. Checking codex_dashboard, diagnostics, diff, native threads & codex_workbook...');
    const dashRaw = await client.request('tools/call', {
      name: 'codex_dashboard',
      arguments: {},
    });
    assert.equal(dashRaw.isError, false);
    assert.ok(Array.isArray(dashRaw.structuredContent?.groups), 'missing structuredContent.groups');
    assert.ok(Array.isArray(dashRaw.structuredContent?.workbooks), 'missing structuredContent.workbooks');
    assert.ok(Array.isArray(dashRaw.structuredContent?.modelsCatalog?.models), 'missing structuredContent.modelsCatalog');
    assert.ok(dashRaw.structuredContent?.engine?.active, 'missing engine status in codex_dashboard');

    const diagRaw = await client.request('tools/call', {
      name: 'codex_app_diagnostics',
      arguments: { probe_engine: true },
    });
    assert.equal(diagRaw.isError, false);
    assert.ok(diagRaw.structuredContent?.engine?.active, 'missing engine status in diagnostics');

    const diffRaw = await client.request('tools/call', {
      name: 'codex_app_job_diff',
      arguments: { job_id: runRes.job_id },
    });
    assert.equal(diffRaw.isError, false);
    assert.equal(diffRaw.structuredContent?.job_id, runRes.job_id);

    const nativeRaw = await client.request('tools/call', {
      name: 'codex_app_native_threads',
      arguments: { limit: 3 },
    });
    assert.equal(nativeRaw.isError, false);
    assert.ok(Array.isArray(nativeRaw.structuredContent?.threads), 'missing threads array');

    const wbListRaw = await client.request('tools/call', {
      name: 'codex_workbook',
      arguments: { action: 'status' },
    });
    assert.equal(wbListRaw.isError, false);
    const wbList = JSON.parse(wbListRaw.content[0].text);
    assert.ok(Array.isArray(wbList.workbooks), 'missing workbooks array in codex_workbook status');
    console.log(
      `   PASS v4 dashboard/diagnostics/diff/native_threads (engine=${diagRaw.structuredContent.engine.active}, native_threads=${nativeRaw.structuredContent.threads.length})`
    );

    console.log('ALL MCP APP TESTS PASSED');
  } finally {
    client.close();
    if (createdTempAnchor) {
      fs.rmSync(ANCHOR_DIR, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('MCP APP TEST FAILED:', err.stack || err.message);
  process.exit(1);
});
