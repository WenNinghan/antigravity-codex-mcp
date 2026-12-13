<div align="center">

# Antigravity × Codex CLI MCP Orchestrator

**将 Google Antigravity（Gemini 主控大脑）与本机 OpenAI Codex CLI 执行层深度联动**<br/>
双引擎自适配内核（`app-server` 流式优先 + `exec` 自动降级）· 纯离线 KaTeX / Diff 交互侧边栏 · `codex_workbook` 自主闭环

[![Version](https://img.shields.io/badge/version-4.0.0-147E88?style=flat-square)](./package.json)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520%20(Zero%20Runtime%20Deps)-339933?style=flat-square&logo=nodedotjs&logoColor=white)](./package.json)
[![Dual Engine](https://img.shields.io/badge/Engine-app--server%20%2B%20exec%20Fallback-18202C?style=flat-square)](./src/engines/engine-router.mjs)
[![Offline UI](https://img.shields.io/badge/Side--Pane-Offline%20KaTeX%20%2B%20GFM%20%2B%20Diff-B84062?style=flat-square)](./src/app/renderer.js)
[![Tests](https://img.shields.io/badge/Unit%20Tests-31%2F31%20Passing-3FB950?style=flat-square)](./test/unit.test.mjs)
[![License: MIT](https://img.shields.io/badge/License-MIT-6E7887?style=flat-square)](./LICENSE)

[界面实拍](#-v40-界面实拍) ·
[双引擎架构](#-双引擎自适配架构) ·
[上下文与缓存实证](#-上下文隔离与-prompt-缓存实证) ·
[盲测抓错质量](#-双赛道质量与抓错能力盲测) ·
[核心能力](#-核心能力全景) ·
[快速开始](#-快速开始) ·
[MCP 工具手册](#-mcp-工具与资源参考) ·
[测试复现](#-测试与盲测复现)

<br/>

<img src="./docs/assets/concept_v4.jpg" alt="Antigravity × Codex MCP v4.0 Dual-Engine Architecture & Offline Side-Pane Console" width="98%" />

</div>

---

## 💡 为什么需要它？

在复杂工程重构、算法推导与深水区 Bug 排查中，**单智能体串行闭环**常面临四个结构性瓶颈：

| 痛点 | 单智能体串行工作流 | `antigravity-codex-mcp` v4.0 协同方案 |
| :--- | :--- | :--- |
| **同源盲区** | 写代码与自查同源，易漏掉 OCC ABA、32 位定时器溢出、只读 WAL 等深水区边界 | **策划与执行解耦**：Gemini 主控拆解契约 + Codex 独立实施/只读沙箱反例对抗审查 + 原会话定点返工 |
| **主控上下文爆炸** | 翻大仓、跑日志、试错把主对话塞满，越聊越糊 | **上下文卸载 + 裁剪**：数十万 Token 脏活留在 Codex 独立会话，回传精简客观证据（`0` 字节日志污染） |
| **执行黑盒 / 排版简陋** | 纯文本日志难以阅读数学公式、代码高亮、Diff 与结构化缺陷 | **纯离线 1.54 MiB 侧边栏驾驶舱**：内置 KaTeX 数学公式、GFM、23 语言高亮、彩色 Diff、审查卡片与底部操控栏 |
| **开源环境碎片化** | 强绑实验接口容易在不同 Codex CLI 版本或账号类型下报错 | **双引擎自适配 + 自动降级**：`app-server` 优先拿满逐字流式与原生特性，旧版/异常/崩溃零感回退 `codex exec` |

> **零运行时外部依赖**：前端控制台 [`dist/console.html`](./dist/console.html)（含全部 KaTeX WOFF2 字体）已预编译随仓分发。开源用户 clone 仓库后**无需执行 `npm install`**，只要本机 Codex CLI 处于已登录可用状态，直接 `node src/server.mjs` 即可开箱即用。

---

## 🖥 v4.0 界面实拍

以下截图全部直接由本仓预编译控制台 [`dist/console.html`](./dist/console.html) 在 **`2× Retina`** 下实拍抓取（运行 `node scripts/capture-showcase.mjs` 可一键复现）：

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Workbook 自主接力闭环（0-Token 门禁 → 审查 → 实时 Steer 返工）</strong><br/>
      <sub>历史步骤自动折叠并带 <code>PASS</code> / <code>REWORK · 2</code> 徽标，活跃步骤展示 Reasoning 公式、MCP 工具调用、文件变更与底部 <code>Steer</code> 纠偏栏</sub><br/><br/>
      <img src="./docs/assets/console_workbook_live.png" alt="v4.0 Autonomous Workbook Live Console" />
    </td>
    <td width="50%" valign="top">
      <strong>纯离线富媒体渲染（KaTeX 公式矩阵 · 语法高亮 · 彩色 Diff）</strong><br/>
      <sub>离线内联 KaTeX WOFF2 字体，支持矩阵与行内公式、含 <code>‖K‖₂</code> 的 GFM 表格、嵌套任务框、Python 高亮、Diff 红绿着色与 <code>追问 / Fork / Review</code> 操控栏</sub><br/><br/>
      <img src="./docs/assets/console_cli_stream.png" alt="v4.0 Offline KaTeX, GFM, Syntax Highlight and Diff Console" />
    </td>
  </tr>
</table>

<p align="center">
  <strong>亮色主题适配 · 结构化对抗审查卡片（<code>review_verdict</code> 自动可视化）</strong><br/>
  <sub>原生联动 Antigravity 宿主明暗主题与 CSS 变量，自动将 <code>--output-schema</code> JSON 渲染为 <code>P0 / P1 / P2</code> 严重度卡片、公式摘要与可点击文件行号链接</sub><br/><br/>
  <img src="./docs/assets/console_v4_light.png" alt="v4.0 Light Theme Structured Review Verdict Card" width="68%" />
</p>

---

## 🏗 双引擎自适配架构

为同时兼顾**新版 Codex 原生体验**与**开源社区跨版本稳定性**，v4.0 引入了 **`EngineRouter` + `AppServerEngine` + `ExecEngine`** 双引擎架构，前后端彻底解耦：

```mermaid
flowchart TD
    AG["Antigravity (Gemini 主控大脑) & 侧边栏操控台"] <-->|"Stdio JSON-RPC 2.0 / MCP App"| MCP["codex-executor MCP Server (src/server.mjs)"]
    MCP --> JM["Job Manager & Workbook DAG Engine"]
    JM --> Router{"Engine Router (CODEX_ENGINE=auto)"}

    Router -->|"探针通过 · 常规/审查/续聊/分叉"| AS["AppServerEngine (独立 stdio:// 子进程)"]
    Router -->|"旧版 CLI / 探针失败 / --worktree / 熔断回退"| EX["ExecEngine (codex exec --json)"]

    AS -->|"复用 ~/.codex · 不干扰 Codex Desktop"| CAS["codex app-server --listen stdio://"]
    EX -->|"复用 ~/.codex · 沙箱隔离"| CEX["codex exec / resume / fork / review"]

    AS --> Norm["Unified Event Normalizer (12+ 种事件归一化)"]
    EX --> Norm

    Norm --> Ledger["原子持久化账本 (_runs/) & Git Diff 证据采集"]
    Ledger --> UI["原生侧边栏控制台 (dist/console.html · 纯离线 KaTeX/GFM/Diff)"]
```

### 开源稳定性的五条工程底线

1. **零感自动降级（Zero-Breakage Fallback）**：启动时对 `codex app-server` 做轻量握手探针；旧版 CLI 不支持、第三方 API 中转存在差异、或开启 `--worktree` / `-p` / `--enable` 等 CLI 专属参数时，无缝切换至经过充分验证的 `ExecEngine`。亦可随时通过环境变量 `CODEX_ENGINE=exec` 手动锁定。
2. **独立隔离托管，绝不抢占 Codex Desktop**：`AppServerEngine` 独立托管私有 `codex app-server --listen stdio://` 子进程，透明复用用户本机 `~/.codex` 登录态（ChatGPT OAuth 与 API Key 均支持），绝不触碰用户桌面端后台 daemon。
3. **可选能力按探测开关（Capability-Gated）**：仅核心依赖 `initialize`、`thread/start|resume|fork|list|read`、`turn/start|steer|interrupt`、`review/start`；账号配额（`rateLimits`）、插件/MCP 列表等扩展信息在不支持的账号或中转上静默隐藏，绝不报错打断主任务。
4. **全量 `ServerRequest` 防死锁兜底**：`approval_policy="never"` 时自动按沙箱策略应答审批请求并对未知未来服务端请求立即返回标准 JSON-RPC 响应，彻底杜绝 turn 挂死；`on-request` 时自动弹出侧边栏交互审批/提问卡片（带 10 分钟安全超时）。
5. **连续崩溃自动熔断**：若长驻 `app-server` 在 3 分钟内异常退出 ≥ 2 次，自动触发熔断切换 `ExecEngine`，并在顶部诊断浮层透明展示降级原因。

完整内部机制与协议契约请参阅 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

---

## ⚡ 上下文隔离与 Prompt 缓存实证

> 数据全部来自真实落盘运行账本（[docs/BENCHMARK.md](./docs/BENCHMARK.md)，零估算）。

### 1. 主控上下文保护（Antigravity / Gemini 侧）
- **脏活彻底卸载**：大型安全审计子任务内部吞吐 **90.5 万 Input Tokens**（反复读仓、跑沙箱 POC、翻日志），全部隔离在 Codex 独立线程中，**`0` 字节原始日志进入 Antigravity 主对话**。
- **快照硬裁剪防爆**（[`src/ledger.mjs`](./src/ledger.mjs)）：工具返回值统一剥离 600 行 `terminal_lines` 与 300 条 `transcript_items`，`last_message` 上限 `12,000` 字符、`recent_events` 仅留 `15` 条，只回传客观证据（`changed_files`、`git_diff_stat`、`commands_summary`、`verify_result`、`structured_output`）；排错时再按需分页调用 `codex_logs(only_errors: true)`。
- **面板工具零上下文开销**：17 个侧边栏专用工具全部声明 `visibility: ["app"]`，对主控模型完全不可见。

### 2. 执行端 Prompt Cache 命中率与并发加速（Codex 侧）

| 真实工程场景 | 模型 | 墙上耗时 | Input Tokens | Cached Input | Prompt 缓存命中率 | 并发加速比 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **全仓开源安全与可移植性审计** | `gpt-6.2-sol` | 186.1s | 905,755 | 806,912 | **89.1%** | — |
| **核心模块离线单元测试** | `gpt-6.2-astra` | 111.0s | 223,986 | 186,112 | **83.1%** | — |
| **开源架构与使用文档生成** | `gpt-6.2-astra` | 129.9s | 320,324 | 275,840 | **86.1%** | — |
| **便携化与脱敏定点修复** | `gpt-6.2-astra` | 136.0s | 358,468 | 320,896 | **89.5%** | — |
| **三智能体并发冲刺（审计+单测+文档）** | 协同并发 (×3) | **186.1s** *(串行 427.0s)* | 1.45M | 1.27M | **87.5%** | **2.29×** |
| **双智能体并发审计（短程轻量）** | 协同并发 (×2) | **55.3s** *(串行 87.5s)* | 123.6k | 59.3k | **48.0%** | **1.58×** |

**高命中设计机制**：单会话连续多步前缀稳定 + `codex_resume` 返工复用原 `session_id` + `codex_fork` 热侦察分叉共享缓存 + `context_pack` 契约减少无效搜仓。

### 3. 实事求是的五级任务分流阶梯（何时派发 Codex？）

基于实测冷启动基线（新会话加载系统提示词 + 工具定义约 `20k–60k` tokens、~`13s` 固定耗时）：

| 级别 | 典型任务 | 推荐执行方式 | 收益 |
| :--- | :--- | :--- | :--- |
| **L0 · 极速小活（`< 15s`）** | 改几行代码、纯问答、配置微调 | Antigravity 主控直接完成 | 零冷启动等待、最省 Token |
| **L1 · 契约快跑** | 单模块新功能、脚本、补单元测试 | `codex_run` + `context_pack` + `verify_cmd` | 客观测试兜底，主控上下文清爽 |
| **L2 · 热侦察并发分叉** | 多模块重构、全仓多维度审计 | 1 个只读 Scout → `codex_fork` × N 并发 | 共享预热缓存 + 最高 **2.29×** 加速 |
| **L3 · 高可靠闭环** | 存储、并发、鉴权、事务状态机 | `codex_workbook` (`implement_review_loop`) | 0-Token 门禁 + 跨模型对抗审查 + 定点返工 |
| **L4 · 隔离探索竞赛** | 方案权衡、高风险底层改动 | `worktree: true` 独立分支并行对比 | 零脏污染工作区，择优合并 |

---

## 📊 双赛道质量与抓错能力盲测

仓库内置可完全复现的**双赛道受控盲测套件**（原始数据见 [`benchmark/results.json`](./benchmark/results.json)，完整报告见 [docs/QUALITY_BENCHMARK.md](./docs/QUALITY_BENCHMARK.md)）：

![Antigravity + Codex CLI Blind Quality Benchmark](./docs/assets/quality_benchmark.png)

### Track 1：10 处隐蔽生产缺陷盲测抓错（[`benchmark/bug_hunt_fixture/`](./benchmark/bug_hunt_fixture/)）

| 参评方案 | 严格全命中 (Strict Recall) | 含部分命中 | 精确率 (Precision) | 沙箱运行时实证复现率 |
| :--- | ---: | ---: | ---: | ---: |
| **Antigravity 单兵 (Gemini)** | 9/10 (**90%**) | 9.5/10 (**95%**) | **100%** (`0` 误报) | **0/10 (0%)**（仅静态阅读） |
| **Codex CLI 单兵** | 10/10 (**100%**) | 10/10 (**100%**) | **100%** (`0` 误报) | **4/10 (40%)** |
| **Gemini + Codex 协同（双域拆分）** | **10/10 (100%)** | **10/10 (100%)** | **100%** (`0` 误报) | **6/10 (60%)** |

### Track 2：`MiniStore` 事务存储引擎盲测正确率（[`benchmark/mini_store_spec.md`](./benchmark/mini_store_spec.md)）

| 测试阶段 | 考察范围 | Antigravity 单兵 | Gemini + Codex 协同闭环 |
| :--- | :--- | ---: | ---: |
| **核心规格盲测（18 题）** | CRUD、原型键、`structuredClone`、TTL、OCC、WAL、事务、压缩 | **18/18 (100%)** | **18/18 (100%)** |
| **深水区对抗压测（4 题）** | `A1` 删建 ABA · `A2` 过期重建 ABA · `A3` 空键增删 ABA · `A4` 只读损坏 WAL | **0/4 (0%)** | **4/4 (100%)** |
| **隐藏盲测总通过率（22 题）** | 全部隐藏盲测题 | **18/22 (81.8%)** | **22/22 (100%)** |

<br/>

<p align="center">
  <img src="./docs/assets/test_verification_proof.png" alt="Verified v4.0 Automated Test Run Proof" width="96%" /><br/>
  <sub>实测全绿验收：<code>test/unit.test.mjs</code>（<strong>31/31</strong>，1.9s）、<code>MiniStore</code> 核心 + 深水区对抗盲测（<strong>22/22</strong>）、v4.0 双引擎真机集成校验（<code>app-server</code> &amp; <code>exec</code> 全通）</sub>
</p>

---

## ✨ 核心能力全景

### 1. 纯离线富媒体侧边栏控制台（`dist/console.html` ~1.54 MiB）
- **数学公式与复杂排版**：离线内联 **KaTeX（仅 WOFF2 字体）** + **`marked` GFM** + **`DOMPurify`**；支持 `$...$`、`$$...$$`、`\(...\)`、`\[...\]`、`\begin{bmatrix/aligned/cases}`；表格内 `$|x|$` 不断列，价格 `$100` 与代码 `$HOME` 不误判；支持嵌套列表、任务框与嵌套代码块。
- **代码高亮、Diff 与富媒体卡片**：内联 23 种主流语言 `highlight.js` + 一键复制按钮；统一 `diff` 块与按需加载的变更文件 Diff 抽屉自动红绿着色并可点击跳转 Antigravity 编辑器；自动将 `review_verdict` / `audit_report` 渲染为带 `P0/P1/P2` 标签的审查卡片；支持工作区安全图片预览与灯箱；Reasoning 同步富文本公式渲染。
- **全量 Codex 原生事件**：归一化支持 12+ 种事件类型，包括 `mcp_tool_call`、`web_search`（带可点击来源标签）、`plan` 任务清单、`subagent`、`image_view`/`image_generation`、`context_compaction`，以及底栏实时思考 Token 与上下文窗口进度条。
- **底部自适应交互操控台**（`aux_pane` 开启 `hideFloatingComposer: true`）：
  - 任务运行中直接 **Steer 纠偏**；完成后直接 **追问（Resume）**、**Fork 分支**、**一键 Review**；
  - 顶部新增**「精简」**一键折叠命令输出、**服务档位（`service_tier`）**切换、**引擎与生态体检浮层**（展示当前引擎、账号配额、已启用 Codex 插件/MCP 与一键 `codex doctor`），以及 `app-server` 下的**本机 Codex CLI / Desktop 历史会话浏览与接管**。

### 2. `codex_workbook` 真事件驱动自主协作引擎
- **`implement_review_loop`（默认）**：实现自测 → **0-Token `verify_cmd` 确定性门禁**（失败自动秒级原会话修复，不浪费审查 Token）→ 严格 `--output-schema` 跨模型对抗审查 → 最多 `max_rework_rounds` 轮原会话定点返工；耗尽仍未通过诚实标为 `needs_attention`。支持 `approval_gate` 人工审批与 `wait_mode: "step"` 步骤级唤醒。
- **`dual_audit`**：并发启动双领域只读审计并自动去重汇总为结构化 `audit_report`。
- **`custom`**：自由编排任意多步依赖 DAG、0-Token `gate` 节点、`resume_from_step` / `fork_from_step` 会话复用与 `{{step.<id>.output|diff|files|issues|verify}}` 模板注入。

### 3. GPT 模型、推理强度与速度档位四级路由
按 **`显式参数 > preset > routing.json 默认值 > ~/.codex/config.toml`** 独立解析 `model`、`reasoning_effort` 与 `service_tier`（`default` / `fast` / `ultrafast`）：

| 内置 Preset | 默认模型 (`model`) | 推理强度 (`reasoning_effort`) | 典型用途 |
| :--- | :--- | :--- | :--- |
| `fast` | `gpt-6.3-astra` | `medium` | 只读侦察、仓库盘点、轻量校验 |
| `balanced` | `gpt-6.3-astra` | `medium` | 日常模块编码、单测与常规审查 |
| `deep` | `gpt-6.3-astra` | `xhigh` | 多模块重构、复杂状态机与根因排查 |
| `ultra` | `gpt-6.3-astra` | `xhigh` | 核心协议、高难并发与极限边界攻坚 |

---

## 🚀 快速开始

### 前置条件
1. **Node.js ≥ 20**（服务运行本身零第三方依赖）
2. 本机已安装并登录 **OpenAI Codex CLI**（`codex --version` 可正常输出；推荐 `0.174+` 以自动启用 `app-server`，旧版亦自动降级 `exec` 正常使用）
3. **Google Antigravity**（或其他支持 MCP Stdio / MCP App 的客户端）

### 1. 克隆仓库

```bash
git clone https://github.com/WenNinghan/antigravity-codex-mcp.git
cd antigravity-codex-mcp
```

> 一般用户**无需执行 `npm install`**，直接配置即可启动。仅在修改 `src/app/` 前端控制台源码时需要运行 `npm ci && npm run build:app` 重新构建单文件 `dist/console.html`。

### 2. 配置 Antigravity MCP

参考 [`mcp_config.example.json`](./mcp_config.example.json)，在 `~/.gemini/config/mcp_config.json` 中添加：

```json
{
  "mcpServers": {
    "codex-executor": {
      "command": "<PATH_TO_NODE>",
      "args": ["<REPO_DIR>/src/server.mjs"],
      "env": {
        "CODEX_ANCHOR_DIR": "<ANCHOR_DIR>",
        "CODEX_TEMP_DIR": "<TEMP_DIR>"
      }
    }
  }
}
```

#### 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `CODEX_ANCHOR_DIR` | 推荐 | `~/codex-orchestrator` | 持久化运行账本 `_runs/` 与默认路由 `routing.json` 存放目录 |
| `CODEX_TEMP_DIR` | 推荐 | `<os.tmpdir()>/codex-mcp` | 临时运行输出与 schema 文件目录（Windows 建议指向非系统盘如 `D:\...`） |
| `CODEX_ENGINE` | 可选 | `auto` | 执行引擎：`auto`（`app-server` 优先 + 自动降级 `exec`）、`app-server` 或 `exec` |
| `CODEX_BIN` | 可选 | 自动探测最高版本 | 显式指定本机 `codex.exe` / `codex` 绝对路径 |
| `CODEX_HOME` | 可选 | `~/.codex` | 指定读取 `config.toml` 与 `models_cache.json` 的目录 |
| `CODEX_MAX_CONCURRENCY` | 可选 | `4` | 本地并发执行上限（超出自动进入 `queued` 排队） |
| `CODEX_DEFAULT_ANCHOR_CWD` | 可选 | `false` | 设为 `true` 时默认以锚点目录为 `-C` 工作根；默认直接使用目标仓 `-C cwd` |
| `CODEX_DASHBOARD_PORT` | 可选 | `18765` | 独立 HTTP 看板监听端口（仅 standalone 模式） |

### 3. 重载并体验

在 Antigravity 的 **MCP Servers** 中刷新 `codex-executor`，直接对 Antigravity 说：
- *“调用 `codex_info` 检查当前双引擎和插件状态，并打开 `codex_dashboard` 侧边栏控制台。”*
- *“用 `codex_workbook` 实现这个模块，带上 `npm test` 作为 0-Token 门禁，再走一遍对抗审查闭环。”*
- *“先派一个只读 scout 盘点仓库结构，然后 `codex_fork` 并发开两条线分别补单测和做安全审计。”*

---

## 🛠 MCP 工具与资源参考

`src/server.mjs` 共注册 **30 个工具**（**13 个模型可见** + **17 个面板专用**）与 **1 个离线 MCP App 资源**（`ui://codex-executor/console.html`）。

### 模型可见工具（13 个）

| 工具名 | 核心参数 | 功能说明 |
| :--- | :--- | :--- |
| `codex_workbook` | `action?`, `cwd?`, `goal?`, `mode?`, `verify_cmd?`, `max_rework_rounds?`, `use_output_schema?`, `approval_gate?`, `wait_mode?`, `since_revision?`, `decision?`, `note?` | 真事件驱动自主协作引擎：0-Token 测试门禁、严格 Schema 审查、多轮定点返工、审批闸门与步骤级唤醒 |
| `codex_run` | `cwd`, `prompt`, `context_pack?`, `verify_cmd?`, `output_schema?`, `group?`, `task_name?`, `preset?`, `model?`, `reasoning_effort?`, `service_tier?`, `profile?`, `enable_features?`, `disable_features?`, `sandbox?`, `worktree?`, `wait_seconds?` | 启动新的 Codex 任务（双引擎自动择优），支持结构化契约、后置校验、速度档位/特性开关与客观 Git Diff 回执 |
| `codex_resume` | `session_id` (或 `"last"`), `prompt`, `images?`, `output_schema?`, `verify_cmd?`, `model?`, `reasoning_effort?`, `service_tier?`, `wait_seconds?` | 沿用既有会话上下文继续追问、多模态传图修 UI 或定点返工 |
| `codex_fork` | `session_id`, `prompt`, `cwd?`, `sandbox?`, `context_pack?`, `output_schema?`, `service_tier?`, `worktree?`, `wait_seconds?` | 从已读热仓库的 `session_id` 分叉并行子会话，共享前置探索与高命中缓存 |
| `codex_review` | `cwd`, `model?`, `reasoning_effort?`, `service_tier?`, `preset?`, `output_schema?`, `uncommitted?`, `base?`, `commit?`, `prompt?`, `wait_seconds?` | 非交互代码审查，支持跨模型选型与结构化 `review_verdict` 输出 |
| `codex_steer` | `job_id?`, `session_id?`, `message`, `resume?` | `app-server` 下毫秒级直推 `turn/steer` 即时纠偏；`exec` 下自动回退 `codex queue` |
| `codex_logs` | `job_id`, `source?`, `offset?`, `limit?`, `only_errors?` | 按需分页拉取详细命令输出或报错日志，避免撑爆主控上下文 |
| `codex_status` | `job_id`, `wait_seconds?` | 查询或等待单个任务，返回精简客观证据快照 |
| `codex_group_status` | `group?`, `wait_seconds?`, `wait_mode?` (`all`\|`any`\|`step`\|`none`) | 列出任务组或聚合等待同组并发子智能体 |
| `codex_cancel` | `job_id?`, `group?` | 终止指定任务（`app-server` 走 `turn/interrupt`）或整组活跃任务 |
| `codex_models` | `include_hidden?`, `set_default_model?`, `set_default_reasoning_effort?`, `set_default_service_tier?`, `reset_defaults?` | 查询本机可用 GPT 模型、推理强度与速度档位，或更新全局默认路由 |
| `codex_dashboard` | *(无参数)* | 返回运行概览与引擎状态，打开原生 `Codex 终端监控` 侧边栏 |
| `codex_info` | `refresh?`, `run_doctor?` | 探测 Codex 版本、双引擎状态、本机插件/MCP 生态、内置 Schema，可选执行 `codex doctor` |

### 面板专用工具（17 个，`_meta.ui.visibility: ["app"]`，对模型不可见）

| 能力分组 | 工具列表 |
| :--- | :--- |
| **实时视图与路由** | `codex_app_overview`、`codex_app_workbook_detail`、`codex_app_job_detail`、`codex_app_update_routing` |
| **底部交互操控** | `codex_app_steer_job`、`codex_app_resume_job`、`codex_app_fork_job`、`codex_app_review_cwd` |
| **Diff / 图片 / 体检** | `codex_app_job_diff`、`codex_app_read_image`、`codex_app_diagnostics` |
| **审批与本机会话** | `codex_app_respond_approval`、`codex_app_native_threads`、`codex_app_read_native_thread` |
| **中断与闸门** | `codex_app_cancel_job`、`codex_app_cancel_workbook`、`codex_app_workbook_decision` |

---

## 🧪 测试与盲测复现

```bash
# 1. 离线单元测试（31/31：含 KaTeX/GFM/XSS、事件归一化、双引擎、审批与熔断降级）
node --test test/unit.test.mjs

# 2. 双引擎真机 MCP App 集成校验（需本机可用 Codex CLI）
node test/mcp-app-test.mjs                  # 默认 auto（实测命中 app-server）
CODEX_ENGINE=exec node test/mcp-app-test.mjs # 强制验证 exec 自动降级路径

# 3. 复现 Track 2 MiniStore 隐藏与深水区对抗盲测（22/22 vs 18/22）
MINISTORE_MODULE=./benchmark/impl_orchestrated/src/mini-store.mjs \
  node --test benchmark/mini-store.hidden.test.mjs benchmark/mini-store.adversarial.test.mjs

# 4. 重新构建控制台单文件 & 抓取 2× Retina 界面截图（仅二次开发需要）
npm ci && npm run build:app
node scripts/capture-showcase.mjs
```

---

## 📂 项目结构

```text
antigravity-codex-mcp/
├── src/
│   ├── server.mjs                 # Stdio JSON-RPC 2.0 MCP Server (13 模型工具 + 17 App 工具)
│   ├── engines/
│   │   ├── app-server-engine.mjs  # 独立托管 codex app-server stdio:// JSON-RPC v2 客户端与防死锁审批器
│   │   └── engine-router.mjs      # 双引擎路由、能力探针、特性分流与崩溃熔断自动降级
│   ├── event-normalizer.mjs       # 统一归一化 exec (snake_case) 与 app-server (camelCase) 12+ 种事件
│   ├── workbook-engine.mjs        # 真事件驱动 DAG、确定性门禁、多轮返工与审批闸门引擎
│   ├── job-manager.mjs            # 双引擎任务调度、并发队列、看门狗、Diff 与安全图片预览
│   ├── evidence.mjs               # Git 统一 Diff/文件改动采集、命令摘要与 0-Token verify_cmd 执行器
│   ├── schemas.mjs                # 内置严格 JSON Schema (review_verdict / audit_report)
│   ├── codex-locator.mjs          # 跨位置自动探测最高版本 Codex CLI 与 codex doctor 体检
│   ├── models-catalog.mjs         # models_cache.json / config.toml 生态解析与四级路由
│   ├── ledger.mjs                 # 异步防抖原子账本与防爆上下文快照裁剪器
│   ├── app/
│   │   ├── renderer.js            # 离线 KaTeX + marked GFM + DOMPurify + highlight.js + Diff + 审查卡片
│   │   ├── console.js             # 原生侧边栏交互控制台（实时流、底部操控栏、Diff 抽屉、本机会话）
│   │   └── console.template.html  # 控制台模板与明/暗双主题样式
│   └── dashboard-*.mjs/.html      # 独立 HTTP 看板兼容入口
├── dist/
│   └── console.html               # 预编译纯离线单文件 MCP App 控制台（~1.54 MiB，开箱即用）
├── scripts/
│   ├── build-app.mjs              # esbuild 单文件打包与 KaTeX WOFF2 字体内联脚本
│   ├── capture-showcase.mjs       # 2× Retina 界面与测试实证自动抓取脚本
│   └── generate-quality-chart.py  # 盲测质量图表生成脚本
├── benchmark/                     # Track 1（10 处缺陷）& Track 2（MiniStore 22 题盲测）完整套件
├── test/
│   ├── unit.test.mjs              # 离线单元测试 (31/31)
│   ├── mcp-app-test.mjs           # 双引擎 MCP App 协议与实机终端流测试
│   └── orchestrator-test.mjs      # 多智能体并发编排端到端测试
├── docs/
│   ├── ARCHITECTURE.md            # 系统架构与协议机制详解
│   ├── QUALITY_BENCHMARK.md       # 双赛道质量与抓错盲测报告
│   ├── BENCHMARK.md               # 并发加速与 Prompt 缓存命中遥测
│   └── assets/                    # v4.0 概念架构图、2× Retina 控制台实拍与 600 DPI 盲测图
├── mcp_config.example.json
├── package.json
└── LICENSE                        # MIT License
```

---

## 📄 License

本项目基于 [MIT License](./LICENSE) 开源。
