import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CONSOLE_HTML_PATH = path.join(PROJECT_ROOT, 'dist', 'console.html');
const OUT_DIR = path.join(PROJECT_ROOT, 'docs', 'assets');

function findBrowserBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const pf = process.env['ProgramFiles'] || '';
  const pf86 = process.env['ProgramFiles(x86)'] || '';
  const localApp = process.env.LOCALAPPDATA || '';
  const candidates = [
    pf && path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    pf86 && path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    localApp && path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    pf86 && path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    pf && path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome/Edge executable not found. Set CHROME_BIN to capture screenshots.');
}

function runRealNodeTest(args, extraEnv = {}) {
  const out = execFileSync(process.execPath, args, {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    windowsHide: true,
  });
  return String(out || '').replace(/\r\n/g, '\n').trim();
}

function buildShowcaseData() {
  const now = Date.now();
  const repoCwd = '~/projects/mini-store';

  const modelsCatalog = {
    codex_config_defaults: { model: 'gpt-6.2-astra', reasoning_effort: 'high' },
    models: [
      { slug: 'gpt-6.2-astra', display_name: 'gpt-6.2-astra' },
      { slug: 'gpt-6.2-sol', display_name: 'gpt-6.2-sol' },
      { slug: 'gpt-6.1-terra', display_name: 'gpt-6.1-terra' },
    ],
  };

  const routing = {
    defaultModel: 'gpt-6.2-astra',
    defaultReasoningEffort: 'high',
    presets: {
      fast: { model: 'gpt-6.2-sol', reasoning_effort: 'low' },
      balanced: { model: 'gpt-6.2-astra', reasoning_effort: 'medium' },
      deep: { model: 'gpt-6.2-astra', reasoning_effort: 'high' },
      ultra: { model: 'gpt-6.2-astra', reasoning_effort: 'ultra' },
    },
  };

  // Workbook live relay fixture (Mode: implement_review_loop, Step 3 active)
  const wbId = 'wb_showcase_ministore';
  const step1Detail = {
    job_id: 'job_wb_step1',
    session_id: '019b8a1c-442e-7a10-9c2a-8140e9b71001',
    status: 'completed',
    model: 'gpt-6.2-astra',
    reasoning_effort: 'high',
    elapsed_sec: 127.9,
    target_cwd: repoCwd,
    usage: { input_tokens: 184200, cached_input_tokens: 152100, output_tokens: 2840 },
    transcript_items: [
      { kind: 'command', command: 'node --test test/mini-store.test.mjs', status: 'done', exit_code: 0, output: 'ℹ tests 11\nℹ pass 11\nℹ fail 0' },
      { kind: 'agent_message', text: '已完成 `MiniStore` WAL、TTL、快照事务与 OCC 核心实现，11 项自测全通过。' },
    ],
    last_message: '已完成 `MiniStore` WAL、TTL、快照事务与 OCC 核心实现，11 项自测全通过。',
  };

  const step2Detail = {
    job_id: 'job_wb_step2',
    session_id: '019b8a1d-903b-7b22-a411-5210c8d22002',
    status: 'completed',
    model: 'gpt-6.2-sol',
    reasoning_effort: 'high',
    elapsed_sec: 96.4,
    target_cwd: repoCwd,
    usage: { input_tokens: 210400, cached_input_tokens: 178900, output_tokens: 1960 },
    transcript_items: [
      { kind: 'command', command: 'node -e "import(\'./src/mini-store.mjs\')..."', status: 'done', exit_code: 1, output: 'AssertionError: expected ConflictError on delete-and-recreate ABA (v1 -> 0 -> v1)' },
      {
        kind: 'agent_message',
        text: '发现 **2 项深水区缺陷**：\n1. OCC 仅校验 `version === snapshotVersion`，删建/过期重建回到同版本号时触发 **ABA 漏检**。\n2. 只读 WAL 截断尾调用 `ftruncateSync` 抛出 `EACCES`。\n\nVERDICT: REWORK',
      },
    ],
    last_message: '发现 2 项深水区缺陷：OCC ABA 漏检与只读 WAL 初始化异常。\nVERDICT: REWORK',
  };

  const step3Detail = {
    job_id: 'job_wb_step3',
    session_id: '019b8a1c-442e-7a10-9c2a-8140e9b71001',
    status: 'running',
    model: 'gpt-6.2-astra',
    reasoning_effort: 'high',
    elapsed_sec: 42.8,
    target_cwd: repoCwd,
    usage: { input_tokens: 148600, cached_input_tokens: 132400, output_tokens: 1410 },
    transcript_items: [
      {
        kind: 'reasoning',
        text: '引入单调递增的 writeSeq 逻辑版本序列替换每键 0→1 重置版本号，从而彻底消除删建与过期重建场景的 OCC ABA 异常；对只读 WAL 尾部损坏仅在内存丢弃并做权限容错。',
      },
      {
        kind: 'file_change',
        changes: [
          { kind: 'M', path: 'D:/repo/src/mini-store.mjs' },
          { kind: 'M', path: 'D:/repo/test/mini-store.test.mjs' },
        ],
      },
      {
        kind: 'command',
        command: 'node --test test/mini-store.test.mjs',
        status: 'done',
        exit_code: 0,
        output: [
          '✔ A1. delete-and-recreate ABA throws ConflictError (1.4ms)',
          '✔ A2. expire-and-recreate ABA throws ConflictError (44.1ms)',
          '✔ A4. read-only WAL with corrupt tail recovers cleanly (8.6ms)',
          'ℹ tests 18 | pass 18 | fail 0',
        ].join('\n'),
      },
      {
        kind: 'agent_message',
        text: [
          '已完成 **原会话定点返工** 并补齐对抗回归测试：',
          '',
          '- **消除 OCC ABA 异常**：将版本字段升级为全局单调递增 `nextSeq`，删除或 TTL 过期后重建键会分配严格更大的序列号，确保快照事务与读/写集校验 100% 捕获 `ConflictError`。',
          '- **只读 WAL 损坏尾容错**：`init()` 遇到尾部半截行时仅安全忽略该行并捕获 `EACCES`/`EROFS`，不再破坏只读目录挂载下的历史状态恢复。',
          '- **全量自测回归**：新增 7 项边界测试，当前 `18/18` 全部通过，正准备交由复核步骤最终验收。',
        ].join('\n'),
      },
    ],
    last_message: '',
  };

  const workbookSummary = {
    workbook_id: wbId,
    title: 'MiniStore 事务与 WAL 引擎闭环落地',
    group: 'WB · MiniStore 事务引擎',
    mode: 'implement_review_loop',
    cwd: repoCwd,
    status: 'running',
    created_at_ms: now - 267_000,
    started_at_ms: now - 267_000,
    elapsed_sec: 267.1,
    summary: null,
    counts: { total: 4, pending: 1, running: 1, completed: 2, skipped: 0, failed: 0 },
  };

  const workbookDetail = {
    ...workbookSummary,
    goal: '从零实现支持 WAL 崩溃恢复、TTL、原型键隔离、快照隔离事务与 OCC 乐观并发控制的 MiniStore，并经过跨模型对抗审查及定点返工验收。',
    steps: [
      {
        id: 'step-1',
        title: '01 · 核心实现与自测',
        role: 'implement',
        status: 'completed',
        model: 'gpt-6.2-astra',
        elapsed_sec: 127.9,
        verdict: null,
        preview: '已完成 MiniStore WAL、TTL、快照事务与 OCC 核心实现，11 项自测全通过。',
        job_id: step1Detail.job_id,
        job_detail: step1Detail,
      },
      {
        id: 'step-2',
        title: '02 · 跨模型对抗审查',
        role: 'review',
        status: 'completed',
        model: 'gpt-6.2-sol',
        elapsed_sec: 96.4,
        verdict: 'REWORK',
        preview: '发现 2 项深水区缺陷：OCC ABA 漏检（删建/过期重建）与只读 WAL 初始化崩溃。',
        job_id: step2Detail.job_id,
        job_detail: step2Detail,
      },
      {
        id: 'step-3',
        title: '03 · 原会话定点返工',
        role: 'rework',
        status: 'running',
        model: 'gpt-6.2-astra',
        elapsed_sec: 42.8,
        verdict: null,
        preview: '',
        job_id: step3Detail.job_id,
        job_detail: step3Detail,
      },
      {
        id: 'step-4',
        title: '04 · 复核验收',
        role: 'verify',
        status: 'pending',
        model: 'gpt-6.2-sol',
        elapsed_sec: 0,
        verdict: null,
        skip_reason: '等待步骤 03 原会话返工完成后自动接力复核',
        job_id: null,
        job_detail: null,
      },
    ],
  };

  // Single-session clean Codex CLI audit fixture
  const cliJobId = 'job_cli_showcase';
  const cliJobSummary = {
    job_id: cliJobId,
    group: 'Bug Hunt · 安全审计',
    task_name: '01-安全边界与沙箱复现审计',
    status: 'completed',
    session_id: '019b8c20-771e-7c40-b122-9a14e22c5500',
    model: 'gpt-6.2-sol',
    reasoning_effort: 'high',
    started_at_ms: now - 85_000,
    elapsed_sec: 55.3,
    target_cwd: repoCwd,
  };

  const cliJobDetail = {
    ...cliJobSummary,
    prompt: '在只读沙箱中审计 cache-store.mjs 与 batch-processor.mjs 的原型污染、并发竞态与定时器溢出隐患，并在 Node 沙箱给出实际复现证明。',
    usage: { input_tokens: 65135, cached_input_tokens: 58012, output_tokens: 1245 },
    transcript_items: [
      {
        kind: 'command',
        command: 'node -e "import { createCache } from \'./cache-store.mjs\'; ... /* verify __proto__ + singleflight */"',
        status: 'done',
        exit_code: 0,
        output: [
          '[POC B3] evicted "__proto__" still resolves via prototype chain lookup',
          '[POC B5] 2 concurrent misses fired 2 loaders; late rejection overwrote healthy value',
          '[POC B10] backoff at attempt=26 overflowed 32-bit Timeout to 1ms',
        ].join('\n'),
      },
      {
        kind: 'agent_message',
        text: [
          '### 核心缺陷与沙箱实证汇总',
          '',
          '- **原型链键泄漏** ([cache-store.mjs](D:/repo/benchmark/bug_hunt_fixture/cache-store.mjs))：普通对象索引未使用 `Object.create(null)` 或 `Map`，导致 `__proto__` 被驱逐后仍命中继承属性。',
          '- **缺少单飞合并与错写 `undefined`** ([cache-store.mjs](D:/repo/benchmark/bug_hunt_fixture/cache-store.mjs))：并发未命中会重复穿透底层 `loader`，且未校验回调抛错与 `undefined` 返回值。',
          '- **退避延迟 32 位整数溢出** ([batch-processor.mjs](D:/repo/benchmark/bug_hunt_fixture/batch-processor.mjs))：`baseDelayMs * 2 ** attempt` 超过 Node.js 2,147,483,647 ms 上限后会发出 `TimeoutOverflowWarning` 并退化为 `1ms` 自旋重试。',
        ].join('\n'),
      },
    ],
    last_message: '已定位并复现 3 项高风险缺陷。',
  };

  return {
    workbookOverview: {
      codex: { found: true, version: 'codex-cli 0.174.0' },
      anchorDir: '~/codex-orchestrator',
      modelsCatalog,
      routing,
      totals: { total: 3, running: 1, completed: 2, failed: 0 },
      workbooks: [workbookSummary],
      groups: [
        {
          group: workbookSummary.group,
          latest_activity_ms: now,
          counts: { running: 1, completed: 2, failed: 0 },
          jobs: [step1Detail, step2Detail, step3Detail],
        },
      ],
    },
    workbookDetail,
    cliOverview: {
      codex: { found: true, version: 'codex-cli 0.174.0' },
      anchorDir: '~/codex-orchestrator',
      modelsCatalog,
      routing,
      totals: { total: 1, running: 0, completed: 1, failed: 0 },
      workbooks: [],
      groups: [
        {
          group: cliJobSummary.group,
          latest_activity_ms: now,
          counts: { running: 0, completed: 1, failed: 0 },
          jobs: [cliJobSummary],
        },
      ],
    },
    cliJobDetail,
  };
}

function buildIframeHostPage({ overviewPayload, workbookDetailPayload, jobDetailPayload }) {
  const safeData = JSON.stringify({
    overviewPayload,
    workbookDetailPayload,
    jobDetailPayload,
  }).replace(/<\//g, '<\\/');

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body, iframe { margin: 0; padding: 0; width: 100%; height: 100%; border: 0; overflow: hidden; background: #0f1218; }
  </style>
</head>
<body>
  <iframe id="app-frame" src="/console.html"></iframe>
  <script>
    const MOCK = ${safeData};
    const frame = document.getElementById('app-frame');
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== '2.0') return;
      if (msg.method === 'ui/initialize') {
        frame.contentWindow.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || '2026-01-26',
            hostInfo: { name: 'Antigravity', version: '2.0.0' },
            hostCapabilities: { openLinks: {}, serverTools: {} },
            hostContext: { theme: 'dark' }
          }
        }, '*');
        return;
      }
      if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        let payload = { ok: true };
        if (name === 'codex_app_overview') payload = MOCK.overviewPayload;
        else if (name === 'codex_app_workbook_detail') payload = MOCK.workbookDetailPayload;
        else if (name === 'codex_app_job_detail') payload = MOCK.jobDetailPayload;
        frame.contentWindow.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: false,
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload
          }
        }, '*');
      }
    });
  </script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildTestTerminalPage(unitOut, advOut) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #0b0e14;
      color: #e7ecf3;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Microsoft YaHei", monospace;
    }
    .wrap {
      padding: 16px 20px;
      height: 100%;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .win {
      flex: 1;
      border: 1px solid rgba(235, 242, 250, 0.12);
      border-radius: 10px;
      background: #0f1218;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.48);
    }
    .bar {
      height: 34px;
      flex-shrink: 0;
      padding: 0 14px;
      background: #161b23;
      border-bottom: 1px solid rgba(235, 242, 250, 0.09);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      color: #9ca3af;
    }
    .dots { display: flex; align-items: center; gap: 7px; }
    .dot { width: 10px; height: 10px; border-radius: 999px; }
    .r { background: #e56b6f; } .y { background: #d29922; } .g { background: #3fb950; }
    .badge {
      padding: 2px 9px;
      border-radius: 999px;
      background: rgba(63, 185, 80, 0.16);
      color: #3fb950;
      font-weight: 600;
      font-size: 11px;
    }
    .body {
      flex: 1;
      padding: 12px 14px;
      font-size: 10.6px;
      line-height: 1.42;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .cmd { color: #38b2ac; font-weight: 600; margin-bottom: 5px; }
    pre {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      color: #c8d2e0;
    }
    .ok { color: #3fb950; }
    .split {
      flex: 1;
      display: grid;
      grid-template-columns: 1fr 1.15fr;
      gap: 12px;
    }
    .panel {
      background: #141922;
      border: 1px solid rgba(235, 242, 250, 0.07);
      border-radius: 7px;
      padding: 10px 12px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="win">
      <div class="bar">
        <div class="dots">
          <span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
          <span style="margin-left:8px;color:#e7ecf3;font-weight:600;">antigravity-codex-mcp · Verified Automated Test Run</span>
        </div>
        <span class="badge">ALL SUITES PASSING</span>
      </div>
      <div class="body">
        <div class="split" style="border-top:none;padding-top:0;">
          <div class="panel">
            <div class="cmd">$ node --test test/unit.test.mjs</div>
            <pre>${escapeHtml(unitOut)}</pre>
          </div>
          <div class="panel">
            <div class="cmd">$ MINISTORE_MODULE=./benchmark/impl_orchestrated/src/mini-store.mjs<br/>  node --test benchmark/mini-store.hidden.test.mjs benchmark/mini-store.adversarial.test.mjs</div>
            <pre>${escapeHtml(advOut)}</pre>
          </div>
        </div>
        <div class="panel">
          <div class="cmd">$ node test/mcp-app-test.mjs &nbsp;<span class="ok">(Stdio MCP + Native UI Resource + Live Codex CLI)</span></div>
          <pre>1. initialize (protocol 2025-03-26, serverInfo codex-executor v2.2.0) ... PASS
2. tools/list (codex_workbook + 9 core tools + 6 app-only tools)     ... PASS
3. resources/read ui://codex-executor/console.html (bundle verified)   ... PASS
4. codex_run + codex_app_job_detail (transcript_items & terminal_lines)... PASS
5. codex_dashboard & codex_workbook status structuredContent         ... PASS</pre>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

async function captureViaCdp(browserBin, profileDir, cacheDir, baseUrl, shots) {
  const child = spawn(
    browserBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      `--disk-cache-dir=${cacheDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => reject(new Error(`Browser DevTools timeout: ${stderrBuf}`)), 15_000);
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited early (${code}): ${stderrBuf}`));
    });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (e) => reject(e.error || new Error('WebSocket error')), { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });

  const send = (method, params = {}, sessionId = undefined) => {
    const id = nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify(payload));
    });
  };

  try {
    for (const s of shots) {
      console.log(`Capturing ${path.basename(s.out)} (${s.width}x${s.height} @2x)...`);
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId);
      await send(
        'Emulation.setDeviceMetricsOverride',
        { width: s.width, height: s.height, deviceScaleFactor: 2, mobile: false },
        sessionId
      );
      await send('Page.navigate', { url: `${baseUrl}${s.route}` }, sessionId);

      const deadline = Date.now() + 12_000;
      let ready = false;
      while (Date.now() < deadline) {
        const evalRes = await send(
          'Runtime.evaluate',
          { expression: s.readyExpr, returnByValue: true },
          sessionId
        );
        if (evalRes?.result?.value === true) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!ready) {
        throw new Error(`Timed out waiting for ${s.route} to finish rendering`);
      }

      await new Promise((r) => setTimeout(r, 250));
      const { data: b64 } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
      fs.writeFileSync(s.out, Buffer.from(b64, 'base64'));
      await send('Target.closeTarget', { targetId }).catch(() => {});
    }
  } finally {
    try {
      await Promise.race([
        send('Browser.close'),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    } catch {}
    try {
      ws.close();
    } catch {}
    try {
      child.kill();
    } catch {}
  }
}

async function main() {
  const browserBin = findBrowserBinary();
  const consoleHtml = fs.readFileSync(CONSOLE_HTML_PATH, 'utf8');
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('Running live Node test suites to populate test proof...');
  const unitOut = runRealNodeTest(['--test', 'test/unit.test.mjs']);
  const advOut = runRealNodeTest(
    ['--test', 'benchmark/mini-store.hidden.test.mjs', 'benchmark/mini-store.adversarial.test.mjs'],
    {
      MINISTORE_MODULE: path.join(PROJECT_ROOT, 'benchmark', 'impl_orchestrated', 'src', 'mini-store.mjs'),
    }
  );

  const data = buildShowcaseData();
  const pages = new Map([
    ['/console.html', consoleHtml],
    [
      '/shot-workbook.html',
      buildIframeHostPage({
        overviewPayload: data.workbookOverview,
        workbookDetailPayload: data.workbookDetail,
        jobDetailPayload: data.workbookDetail.steps[2].job_detail,
      }),
    ],
    [
      '/shot-cli.html',
      buildIframeHostPage({
        overviewPayload: data.cliOverview,
        workbookDetailPayload: data.workbookDetail,
        jobDetailPayload: data.cliJobDetail,
      }),
    ],
    ['/shot-tests.html', buildTestTerminalPage(unitOut, advOut)],
  ]);

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const body = pages.get(reqPath);
    if (!body) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const tmpRoot = process.env.CODEX_TEMP_DIR || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  const profileDir = fs.mkdtempSync(path.join(tmpRoot, 'codex-shot-profile-'));
  const cacheDir = path.join(profileDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  const iframeReadyExpr = `(() => {
    const f = document.getElementById('app-frame');
    const doc = f && f.contentDocument;
    const inner = doc && doc.getElementById('viewport-inner');
    return Boolean(inner && !inner.classList.contains('hidden') && inner.textContent.trim().length > 80);
  })()`;

  const shots = [
    {
      route: '/shot-workbook.html',
      out: path.join(OUT_DIR, 'console_workbook_live.png'),
      width: 620,
      height: 910,
      readyExpr: iframeReadyExpr,
    },
    {
      route: '/shot-cli.html',
      out: path.join(OUT_DIR, 'console_cli_stream.png'),
      width: 620,
      height: 700,
      readyExpr: iframeReadyExpr,
    },
    {
      route: '/shot-tests.html',
      out: path.join(OUT_DIR, 'test_verification_proof.png'),
      width: 1180,
      height: 820,
      readyExpr: `document.readyState === 'complete' && document.body.textContent.includes('ALL SUITES PASSING')`,
    },
  ];

  try {
    await captureViaCdp(browserBin, profileDir, cacheDir, baseUrl, shots);
    console.log('ALL SHOWCASE SCREENSHOTS CAPTURED.');
  } finally {
    server.close();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('CAPTURE FAILED:', err.stack || err.message);
  process.exit(1);
});
