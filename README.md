<div align="center">

# Antigravity × Codex CLI MCP Orchestrator

**将 Google Antigravity（Gemini 主控大脑）与本机 OpenAI Codex CLI 执行层深度联动**<br/>
原生 Workbook 线性协作终端 · `codex_workbook` 自主接力闭环 · GPT 多模型分层路由 · 并发多智能体任务组

[![Version](https://img.shields.io/badge/version-2.2.0-147E88?style=flat-square)](./package.json)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520%20(Zero%20Runtime%20Deps)-339933?style=flat-square&logo=nodedotjs&logoColor=white)](./package.json)
[![Protocol](https://img.shields.io/badge/MCP-Stdio%20%2B%20MCP%20App-28323C?style=flat-square)](./src/server.mjs)
[![Codex CLI](https://img.shields.io/badge/OpenAI%20Codex%20CLI-0.174%2B-A73859?style=flat-square)](./src/codex-locator.mjs)
[![License: MIT](https://img.shields.io/badge/License-MIT-7893A4?style=flat-square)](./LICENSE)

[界面实拍](#-界面实拍) ·
[盲测质量实证](#-盲测质量与抓错能力实证) ·
[系统架构](#-系统架构) ·
[核心能力](#-核心能力一览) ·
[快速开始](#-快速开始) ·
[MCP 工具手册](#-mcp-工具与资源参考) ·
[复现评测](#-测试与盲测复现)

</div>

---

## 💡 为什么需要它？

在大型工程开发与缺陷排查中，**单智能体串行闭环**往往存在两个结构性短板：

1. **盲区同源**：同一个模型既写代码又自查，容易放过同源边界假设（例如乐观并发控制 ABA 异常、定时器 32 位整数溢出、原型链属性碰撞、WAL 损坏尾部处理等深水区缺陷）。
2. **黑盒不可观测**：普通后台命令执行只吐纯文本日志，难以在 IDE 侧栏实时观察多个执行代理的进度、命令执行详情与会话状态。

**`antigravity-codex-mcp`** (`codex-executor` v2.2.0) 构建了一套**“策划层与执行层解耦”**的双层工作流：

- **Antigravity（Gemini 主控）** 担任 **Chief Orchestrator**：负责读懂需求、架构拆解、划分无冲突文件域、动态选择 GPT 模型与推理强度，并用独立隐藏测试与跨模型审查验收结果。
- **本机 Codex CLI 集群** 担任 **Execution Workers**：在严格沙箱与持久化账本下并发执行只读审计、代码落地、单元测试与 Git 审查；遇到深水区缺陷时，通过 `codex_resume` 回到原会话定点返工闭环。
- **原生侧边栏控制台（MCP App）**：直接在 Antigravity 右侧边栏 / 全局入口渲染极简 Workbook 线性终端与纯 Codex CLI 实况流，无需切出 IDE。

---

## 🖥 界面实拍

以下截图直接由已编译控制台 [`dist/console.html`](./dist/console.html) 在 `2× Retina` 下抓取（可运行 `node scripts/capture-showcase.mjs` 复现）：

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Workbook 线性协作进行中（自动对抗审查 → 定点返工）</strong><br/>
      <sub>历史步骤自动折叠并带 <code>REWORK</code> 结论标签，当前步骤直接内联展示测试与推理实况</sub><br/><br/>
      <img src="./docs/assets/console_workbook_live.png" alt="Workbook Linear Console Live View" />
    </td>
    <td width="50%" valign="top">
      <strong>纯净 Codex CLI 只读审计直出流</strong><br/>
      <sub>无多余边框与原始 Markdown 噪点，直接呈现沙箱复现证据与可跳转文件链接</sub><br/><br/>
      <img src="./docs/assets/console_cli_stream.png" alt="Clean Codex CLI Stream View" />
    </td>
  </tr>
</table>

---

## 📊 盲测质量与抓错能力实证

为了验证“**Gemini 主控 + Codex 并发执行 + 跨模型对抗审查**”是否确实优于单兵工作模式，仓库内置了可完全复现的**双赛道受控盲测套件**（原始评测数据见 [benchmark/results.json](./benchmark/results.json)，完整报告见 [docs/QUALITY_BENCHMARK.md](./docs/QUALITY_BENCHMARK.md)）：

![Antigravity + Codex CLI Blind Quality Benchmark](./docs/assets/quality_benchmark.png)

> 图注：**（a）** Track 1 十项隐蔽生产缺陷盲测召回率与沙箱实证复现率对比；**（b）** Track 2 `MiniStore` 事务存储引擎在 18 项核心规格测试与 4 项深水区对抗压测下的通过率分布；**（c）** 22 项隐藏盲测累计可靠性对比；**（d）** 跨三个真实工程仓库的交叉审错与当轮修复统计。

### Track 1：10 处隐蔽生产缺陷盲测抓错（[benchmark/bug_hunt_fixture/](./benchmark/bug_hunt_fixture/)）

在 4 个独立 Node.js ESM 模块（限流器、LRU/TTL 缓存、Webhook 验签、批处理器）中预埋 **10 处典型线上缺陷**（[ground_truth.json](./benchmark/ground_truth.json)），三组均在只读隔离盲测下执行：

| 参评方案 | 严格全命中 (Strict Recall) | 含部分命中 (Incl. Partial) | 精确率 (Precision) | 沙箱运行时实证复现率 |
|---|---:|---:|---:|---:|
| **Antigravity 单兵 (Gemini)** | 9/10 (**90%**) | 9.5/10 (**95%**) | **100%** (`0` 误报) | **0/10 (0%)**（仅静态阅读） |
| **Codex CLI 单兵 (`gpt-6.2-astra`)** | 10/10 (**100%**) | 10/10 (**100%**) | **100%** (`0` 误报) | **4/10 (40%)** |
| **Gemini + Codex 协同 (`sol` + `astra`)** | **10/10 (100%)** | **10/10 (100%)** | **100%** (`0` 误报) | **6/10 (60%)** |

> 关键发现：协同组将安全/并发审校（`gpt-6.2-sol`）与状态机/数学边界审校（`gpt-6.2-astra`）按领域拆分后，不仅保持 10/10 全命中与零误报，还把在 Node 沙箱内写 POC **实证复现**的缺陷比例从 `0%` 提升至 `60%`（覆盖 `__proto__` 驱逐残留、未单飞缓存覆盖、第 26 次指数退避 32 位溢出塌缩为 `1ms` 等）。

### Track 2：`MiniStore` 事务存储引擎盲测正确率（[benchmark/mini_store_spec.md](./benchmark/mini_store_spec.md)）

两组均从同一份只读规格从零实现支持 WAL 崩溃恢复、TTL 过期、原型污染防护、`structuredClone` 隔离、快照隔离事务与 OCC 乐观并发控制的存储引擎，之后经受 **22 项隐藏盲测**（18 项核心规格 + 4 项深水区对抗压测）：

| 测试阶段 | 考察范围 | Antigravity 单兵 | Gemini + Codex 协同 |
|---|---|---:|---:|
| **核心规格盲测（18 题）** | CRUD、原型键、`structuredClone`、TTL、OCC、WAL、事务、压缩 | **18/18 (100%)** | **18/18 (100%)** |
| **深水区对抗压测（4 题）** | `A1` 删建 ABA · `A2` 过期重建 ABA · `A3` 空键增删 ABA · `A4` 只读损坏 WAL 初始化 | **0/4 (0%)** | **4/4 (100%)** |
| **隐藏盲测总通过率（22 题）** | 全部隐藏盲测题 | **18/22 (81.8%)** | **22/22 (100%)** |

> 闭环机制：`gpt-6.2-astra` 初版自测通过 11/11 后，Gemini 主控派出另一模型 `gpt-6.2-sol` 编写 VM 沙箱反例进行对抗审查，揪出 **5 项深水区缺陷**，再经 `codex_resume` 派回原会话定点修补，最终 **4/4 全部通过**深水区盲测；而单兵组在全部 4 道深水区测试上均触发 `CONFLICT` 漏检或初始化崩溃。

更多真实仓库交叉审错数据及并发加速/缓存遥测，请参阅：
- [docs/QUALITY_BENCHMARK.md](./docs/QUALITY_BENCHMARK.md) — 完整质量与抓错盲测报告
- [docs/BENCHMARK.md](./docs/BENCHMARK.md) — 并发加速比（最高 `2.29×`）与 Prompt 缓存命中率（`83%–89.5%`）遥测

<br/>

<p align="center">
  <img src="./docs/assets/test_verification_proof.png" alt="Verified Automated Test Output" width="94%" /><br/>
  <sub>真实自动化验证全绿：<code>test/unit.test.mjs</code>（16/16）、<code>MiniStore</code> 核心 + 深水区对抗盲测（22/22）与 MCP App 集成校验（5/5）</sub>
</p>

---

## 🏗 系统架构

```mermaid
flowchart TD
    host["Antigravity (Gemini) · Chief Orchestrator"] <-->|Stdio JSON-RPC 2.0| mcp["codex-executor MCP Server"]
    host -->|MCP App UI| ui["原生侧边栏控制台 · Codex 终端监控"]
    ui -->|App 工具轮询与控制| mcp
    mcp -->|任务调度与模型路由| mgr["Job Manager & Router"]
    mgr <-->|原子快照持久化| ledger["运行账本 · _runs/"]

    subgraph workers["本地 Codex CLI 并发执行层"]
        w1["gpt-6.2-sol · 审校与对抗压测"]
        w2["gpt-6.2-astra · 编码、单测与返工"]
    end

    mgr -->|并发派发| w1
    mgr -->|并发派发| w2
```

核心设计文档详见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

---

## ✨ 核心能力一览

### 1. 原生 Antigravity 侧边栏控制台（Editorial Workbook 线性终端）
- 通过标准 MCP App 协议暴露资源 `ui://codex-executor/console.html`，并声明 Antigravity 原生 `aux_pane` 与 `global` 双入口（标题：`Codex 终端监控`）。
- **Workbook 线性叙事时间线**：90%+ 视口面积直接呈现 Codex CLI 实况流。多步协作自动串联为纵向 Cell 时间线（正在运行的 Cell 直接展开实时输出，历史完成步骤安静收起为单行摘要 + `PASS`/`REWORK` 结论标签），单任务则保持纯粹 Codex CLI 直出视图。
- **直接内联阅读，告别“点一点”和噪点**：`• Ran <cmd>` 输出与无框 Markdown 汇报直接内联呈献，文件链接可点击直跳 Antigravity 编辑器；任务切换器与 GPT 路由设置收敛至顶部极简浮层。
- **零外部运行时依赖**：构建产物 [`dist/console.html`](./dist/console.html) 已预打包随仓分发，服务本身直接用原生 Node.js ESM 模块运行。

### 2. `codex_workbook` 自主接力闭环引擎
无需手工轮询每一步！只需调用一次 `codex_workbook` 指定目标（`goal`）与工作流模式，后台自动推进完整 DAG：
- **`implement_review_loop`（默认）**：`gpt-6.2-astra` 实施与自测 → `gpt-6.2-sol` 只读跨模型对抗审查（解析 `VERDICT: PASS/REWORK`） → 若发现问题自动通过 `codex_resume` 回到 Step 1 原会话定点返工 → 再由 `sol` 复核验收；若一次性通过则自动跳过返工步。
- **`dual_audit`**：并发启动双领域只读审计（`gpt-6.2-sol` 查安全并发 + `gpt-6.2-astra` 查状态机边界），全部完成后自动汇总去重成一份 P0/P1/P2 行动报告。
- **`custom`**：支持自定义多步依赖 DAG、`resume_from_step` 会话复用与 `{{step.<id>.output}}` 上下游输出注入。

### 2. GPT 模型与推理强度动态分层路由
按 **`显式参数 > preset > <ANCHOR_DIR>/_runs/routing.json 默认值 > <CODEX_HOME>/config.toml`** 四级优先级解析模型与 `model_reasoning_effort`：

| 内置 Preset / 角色建议 | 模型 (`model`) | 推理强度 (`reasoning_effort`) | 典型分工 |
|---|---|---|---|
| `fast` | `gpt-6.2-sol` | `low` | 快速只读扫盘、摘要、轻量探活 |
| `balanced` | `gpt-6.2-astra` | `medium` | 日常模块编码、单元测试补齐 |
| `deep` | `gpt-6.2-astra` | `high` | 复杂状态机实现、多文件重构 |
| `ultra` | `gpt-6.2-astra` | `ultra` | 极高难度算法与核心协议攻坚 |
| 跨模型对抗审查推荐 | `gpt-6.2-sol` | `high` | 作为独立审查官编写反例压测 `astra` 的产出 |

### 3. 并发任务组（Group Fan-Out）与会话闭环（`codex_resume`）
- 通过 `group` + `task_name` + `wait_seconds: 0` 将多个互不冲突的子任务同时派发给多个 Codex 进程。
- 使用 `codex_group_status` 支持 `wait_mode: all | any | none` 统一回收结果；若审查发现缺陷，通过 `codex_resume` 直接复用原 `session_id` 定向返工，保留完整上下文。
- 每次执行元数据与消息流自动原子持久化到 `<ANCHOR_DIR>/_runs/index.json`（保留最近 500 条）与 `_runs/jobs/<job_id>.json`；进程异常退出重启后自动将遗留 `running` 标记为 `interrupted`。

### 4. 自动二进制发现与沙箱保护
- [`src/codex-locator.mjs`](./src/codex-locator.mjs) 自动遍历 `CODEX_BIN`、全局 `npm`、`WindowsApps`（含 PowerShell `Get-AppxPackage` 回退）、`LocalAppData` 与 `PATH`，按语义化版本择优（正式版优先于预发布版）。
- 支持 `sandbox: read-only | workspace-write | danger-full-access`，默认配合 `-c approval_policy="never"` 非交互运行。

---

## 🧭 实事求是的工程边界（何时派发 Codex？）

基于实测冷启动基线（单次拉起 `codex.exe` 与加载上下文固定耗时约 **12.6s – 14.4s**），建议采用**“大小活动态路由”**：

| 任务类型 | 推荐执行方式 | 原因 |
|---|---|---|
| **小活**（单文件小改、查几行代码、预计 `< 15s`） | Antigravity 主控直接完成 | 避免 ~13s 进程冷启动等待，响应最快 |
| **大活 / 并发活**（多模块改造、全仓扫盘、大段单测） | `wait_seconds: 0` 并发派发给多个 Codex | 按文件域并行拆分实测加速可达 **1.56×–2.29×**，节省主控上下文 |
| **高风险关键逻辑**（存储、并发、鉴权、事务） | **`astra` 实现 → `sol` 对抗审查 → `codex_resume` 修复** | 借助跨模型异源审查捕捉深度边界 Bug，突破单模型盲区 |

> 注意：Antigravity 等宿主对单次 MCP 工具调用通常有 ~180s 超时限制，轮询等待 `codex_status` / `codex_group_status` 时建议将 `wait_seconds` 控制在 `<= 90` 秒并分段轮询。

---

## 🚀 快速开始

### 前置条件
1. **Node.js ≥ 20**（服务运行本身零第三方依赖）
2. 本机已安装并登录 **OpenAI Codex CLI**（建议 `codex-cli 0.174.0+`，终端执行 `codex --version` 可正常输出）
3. **Google Antigravity**（或其他支持 MCP Stdio / MCP App 的客户端）

### 第一步：克隆仓库

```bash
git clone https://github.com/WenNinghan/antigravity-codex-mcp.git
cd antigravity-codex-mcp
```

> 仓库已包含预编译好的 [`dist/console.html`](./dist/console.html)，一般使用者**无需运行 `npm install`** 即可直接配置启动。只有修改了 `src/app/` 前端控制台源码时，才需要执行 `npm ci && npm run build:app` 重新构建面板。

### 第二步：接入 Antigravity MCP 配置

参考 [`mcp_config.example.json`](./mcp_config.example.json)，在你的 MCP 配置文件（如 `~/.gemini/config/mcp_config.json`）中添加：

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

| 变量名 | 是否必填 | 默认值 | 说明 |
|---|---|---|---|
| `CODEX_ANCHOR_DIR` | 推荐设置 | `~/codex-orchestrator` | 持久化账本 `_runs/` 与默认路由 `routing.json` 的存放目录 |
| `CODEX_TEMP_DIR` | 推荐设置 | `<os.tmpdir()>/codex-mcp` | 临时运行日志与消息文件目录（Windows 用户建议设到非系统盘如 `D:\...`） |
| `CODEX_BIN` | 可选 | 自动探测最高版本 | 显式指定 `codex.exe` / `codex` 绝对路径 |
| `CODEX_HOME` | 可选 | `~/.codex` | 指定读取 `config.toml` 与 `models_cache.json` 的目录 |
| `CODEX_DASHBOARD_PORT` | 可选 | `18765` | 独立 HTTP 看板监听端口（仅用于 standalone 模式） |

### 第三步：在 Antigravity 中开始指挥

重载 MCP 服务后，你可以直接对 Antigravity 说：
- *“先调用 `codex_info` 检查 Codex CLI 与锚点状态，再打开 `codex_dashboard` 侧边栏控制台。”*
- *“用 `gpt-6.2-sol`（只读）和 `gpt-6.2-astra` 并发审计当前仓库：一个查安全与并发隐患，一个查测试覆盖率与边界缺陷。”*
- *“让 `astra` 按规格实现这个模块并跑通自测，再用 `sol` 对抗审查构造反例，有问题就用 `codex_resume` 退回修改。”*

---

## 🛠 MCP 工具与资源参考

`src/server.mjs` 共向宿主注册了 **16 个工具**（其中 **10 个对模型可见**、**6 个仅供侧边栏 UI 面板调用**）与 **1 个 MCP App 资源**。

### 模型可调用工具（10 个）

| 工具名 | 核心参数 | 功能说明 |
|---|---|---|
| `codex_workbook` | `action?` (`start`\|`status`\|`cancel`), `cwd?`, `goal?`, `mode?` (`implement_review_loop`\|`dual_audit`\|`custom`), `title?`, `steps?`, `workbook_id?`, `wait_seconds?` | **自主多步协作引擎**：一键启动“实现→对抗审查→原会话返工→复核”或“双线并发审计→汇总”DAG，或查询/中止协作流 |
| `codex_run` | `cwd`, `prompt`, `group?`, `task_name?`, `preset?`, `model?`, `reasoning_effort?`, `sandbox?`, `use_anchor_project?`, `worktree?`, `wait_seconds?` | 启动新的 `codex exec` 子任务；设 `wait_seconds: 0` 立即返回 `job_id`，适合并发分派 |
| `codex_resume` | `session_id` (或 `"last"`), `prompt`, `group?`, `task_name?`, `model?`, `reasoning_effort?`, `wait_seconds?` | 沿用既有 Codex 会话上下文继续执行或定点返工 |
| `codex_review` | `cwd`, `uncommitted?`, `base?`, `commit?`, `prompt?`, `wait_seconds?` | 调用 `codex review` 对 Git 工作区改动、分支差异或指定 Commit 执行代码审查 |
| `codex_status` | `job_id`, `wait_seconds?` | 查询单个任务状态或阻塞等待其完成 |
| `codex_group_status` | `group?`, `wait_seconds?`, `wait_mode?` (`all`\|`any`\|`none`) | 列出全部任务组，或聚合查看/等待同一任务组下所有子智能体 |
| `codex_cancel` | `job_id?`, `group?` | 终止指定 `job_id` 或整组正在运行的任务进程树 |
| `codex_models` | `include_hidden?`, `set_default_model?`, `set_default_reasoning_effort?`, `reset_defaults?` | 查看本机可用 GPT 模型与推理等级，或更新/重置全局默认路由 |
| `codex_dashboard` | *(无参数)* | 返回运行统计并附带 `structuredContent`，触发 Antigravity 打开原生侧边栏终端 |
| `codex_info` | `refresh?` | 检查当前探测到的 `codex` 可执行文件、版本号、锚点路径、默认模型与最近任务 |

### 面板专用工具（6 个，`_meta.ui.visibility: ["app"]`）

| 工具名 | 说明 |
|---|---|
| `codex_app_overview` | 读取 Workbook 列表、任务组树、统计计数与模型目录 |
| `codex_app_workbook_detail` | 按 `workbook_id` 拉取完整 Workbook 状态及各步骤关联的实时 CLI 流 |
| `codex_app_job_detail` | 按 `job_id` 拉取结构化对话卡片（`transcript_items`）与原始终端流（`terminal_lines`） |
| `codex_app_update_routing` | 在侧边栏内实时更新默认 GPT 模型/推理强度或重置默认值 |
| `codex_app_cancel_job` | 从侧边栏 UI 一键中止指定任务 |
| `codex_app_cancel_workbook` | 从侧边栏 UI 一键中止正在执行的自主协作 Workbook |

### MCP 资源（1 个）

| 资源 URI | MIME 类型 | 说明 |
|---|---|---|
| `ui://codex-executor/console.html` | `text/html;profile=mcp-app` | 读取 [`dist/console.html`](./dist/console.html)，供宿主在侧边栏及全局视图中渲染监控台 |

---

## 🧪 测试与盲测复现

### 1. 运行离线单元测试与 MCP App 协议测试

```bash
# 离线单元测试（账本原子写、模型路由优先级、Codex 路径发现等）
node --test test/unit.test.mjs

# MCP App 协议 + 原生控制台 CLI 流集成测试（需本机可用 Codex CLI）
node test/mcp-app-test.mjs

# 多智能体并发编排端到端测试（需本机可用 Codex CLI）
node test/orchestrator-test.mjs
```

> Windows PowerShell 环境下如需将临时文件定向到非系统盘，可先设置：
> `$env:CODEX_TEMP_DIR = 'D:\path\to\tmp'; $env:TEMP = 'D:\path\to\tmp'`

### 2. 复现 Track 2 `MiniStore` 隐藏与深水区对抗盲测

```bash
# 协同组实现（核心 18 题 + 深水区 4 题 = 22/22 通过）
MINISTORE_MODULE=./benchmark/impl_orchestrated/src/mini-store.mjs \
  node --test benchmark/mini-store.hidden.test.mjs benchmark/mini-store.adversarial.test.mjs

# 单兵基线实现（核心 18/18 通过，深水区 0/4 失败）
MINISTORE_MODULE=./benchmark/impl_baseline/src/mini-store.mjs \
  node --test benchmark/mini-store.hidden.test.mjs benchmark/mini-store.adversarial.test.mjs
```

### 3. 重绘出版级盲测图表（可选，需 Python `matplotlib` + `numpy`）

```bash
python scripts/generate-quality-chart.py
```

脚本将基于 [`benchmark/results.json`](./benchmark/results.json) 与 [`scripts/editorial_style.py`](./scripts/editorial_style.py) 同步输出 `600 DPI PNG`、`PDF` 与 `SVG` 至 `docs/assets/`，并自动执行字号、边框与重叠 QA 门禁检查。

---

## 📂 项目结构

```text
antigravity-codex-mcp/
├── src/
│   ├── server.mjs               # Stdio JSON-RPC 2.0 MCP Server (10 模型工具 + 6 App 工具 + UI 资源)
│   ├── workbook-engine.mjs      # 自主 DAG 协作引擎 (implement_review_loop / dual_audit / custom)
│   ├── job-manager.mjs          # Codex 进程调度、任务组管理、ANSI/事件流解析与状态机
│   ├── codex-locator.mjs        # 跨位置自动探测最高版本 Codex CLI 可执行文件
│   ├── models-catalog.mjs       # models_cache.json / config.toml 读取与四级路由解析
│   ├── ledger.mjs               # 原子落盘账本 (_runs/index.json & jobs/<id>.json)
│   ├── app/                     # Antigravity 原生 MCP App 前端控制台源码
│   └── dashboard-*.mjs/.html    # 独立 HTTP 看板兼容入口
├── dist/
│   └── console.html             # 预编译单文件 MCP App 控制台（开箱即用）
├── scripts/
│   ├── build-app.mjs            # esbuild 控制台单文件构建脚本
│   ├── capture-showcase.mjs     # 无头浏览器 2× Retina 界面与测试截图脚本
│   ├── editorial_style.py       # 出版级图表规范与自动 QA 门禁模块
│   └── generate-quality-chart.py# 盲测质量图表生成脚本
├── benchmark/
│   ├── bug_hunt_fixture/        # Track 1：含 10 处隐蔽缺陷的 4 个 Node.js ESM 模块
│   ├── ground_truth.json        # Track 1 缺陷真值表
│   ├── mini_store_spec.md       # Track 2：MiniStore 事务存储引擎规格书
│   ├── mini-store.hidden.test.mjs      # Track 2 核心 18 项隐藏测试
│   ├── mini-store.adversarial.test.mjs # Track 2 深水区 4 项对抗测试 (ABA / WAL)
│   ├── impl_baseline/           # Antigravity 单兵实现对照
│   ├── impl_orchestrated/       # Gemini + Codex 协同 + 对抗返工实现
│   └── results.json             # 全量实测结果数据
├── test/
│   ├── unit.test.mjs            # 离线单元测试 (16/16)
│   ├── mcp-app-test.mjs         # MCP App 协议与终端流校验
│   ├── orchestrator-test.mjs    # 双模型并发编排端到端测试
│   └── smoke-test.mjs           # 基础冒烟测试
├── docs/
│   ├── ARCHITECTURE.md          # 系统架构与内部机制详解
│   ├── QUALITY_BENCHMARK.md     # 双赛道盲测质量分析报告
│   ├── BENCHMARK.md             # 并发加速与缓存命中遥测
│   └── assets/                  # 600 DPI PNG / PDF / SVG 盲测图表
├── mcp_config.example.json      # Antigravity MCP 客户端配置模板
├── package.json
└── LICENSE                      # MIT License
```

---

## 📄 License

本项目基于 [MIT License](./LICENSE) 开源。
