<div align="center">

# Antigravity × Codex CLI MCP Orchestrator

**将 Google Antigravity（Gemini 主控大脑）与本机 OpenAI Codex CLI 执行层深度联动**<br/>
双引擎自适配（`app-server` 流式优先 + `exec` 自动降级）· 离线 KaTeX/GFM/Diff 交互控制台 · `codex_workbook` 自主接力闭环

[![Version](https://img.shields.io/badge/version-4.0.0-147E88?style=flat-square)](./package.json)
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

<br/><br/>

<img src="./docs/assets/concept_v3.jpg" alt="Antigravity × Codex MCP v3.0 Architecture Concept" width="96%" />

</div>

---

## 💡 为什么需要它？

在大型工程开发与缺陷排查中，**单智能体串行闭环**往往存在两个结构性短板：

1. **盲区同源**：同一个模型既写代码又自查，容易放过同源边界假设（例如乐观并发控制 ABA 异常、定时器 32 位整数溢出、原型链属性碰撞、WAL 损坏尾部处理等深水区缺陷）。
2. **黑盒不可观测**：普通后台命令执行只吐纯文本日志，难以在 IDE 侧栏实时观察多个执行代理的进度、命令执行详情与会话状态。

**`antigravity-codex-mcp`** (`codex-executor` v4.0.0) 构建了一套**“策划层与执行层解耦”**的双层工作流：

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
        w1["gpt-6.3-astra · 独立审校与对抗压测"]
        w2["gpt-6.3-astra · 编码、单测与返工"]
    end

    mgr -->|并发派发| w1
    mgr -->|并发派发| w2
```

核心设计文档详见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

---

## ✨ 核心能力一览

### 1. 原生 Antigravity 侧边栏控制台（v4.0 离线富媒体交互驾驶舱）
- 通过标准 MCP App 协议暴露资源 `ui://codex-executor/console.html`，并声明 Antigravity 原生 `aux_pane`（`hideFloatingComposer: true`）与 `global` 双入口（标题：`Codex 终端监控`）。
- **离线工业级排版与公式引擎**：内置 `marked`（完整 GFM、嵌套列表、任务框、含 `|x|` 的复杂表格）+ `DOMPurify` + 离线 **KaTeX（含 WOFF2 数学字体）** + `highlight.js`（23 种主流语言语法高亮与一键复制）+ **红绿 Diff 着色** + **结构化 `review_verdict`/`audit_report` 审查卡片** + 工作区本地图片安全预览，100% 离线零外部 CDN 依赖。
- **全量 Codex 事件与底部操控台**：原生呈现 `mcp_tool_call`、`web_search`、`plan` 清单、Sub-Agent 活动、变更文件彩色 Diff 抽屉、思考 Token 与上下文进度条；底部自适应操作栏支持运行中**即时 Steer 纠偏**、完成后直接 **Resume 追问 / Fork 分叉 / 一键 Review**；顶部集成引擎状态、服务档位（`default/fast/ultrafast`）、本机 Codex 插件/MCP 生态与一键 `codex doctor` 体检。
- **零外部运行时依赖**：构建产物 [`dist/console.html`](./dist/console.html)（~1.54 MiB，远低于 Antigravity 10 MiB 上限）已预打包随仓分发，开源用户克隆后无需 `npm install`，直接用原生 Node.js ESM 模块运行。

### 2. 双引擎自适配执行内核（`app-server` 优先 + `exec` 自动降级）
- **默认 `CODEX_ENGINE=auto`**：自动探测并托管独立隔离的 `codex app-server --listen stdio://` 子进程（直接复用本机 `~/.codex` 登录态，不干扰 Codex Desktop），解锁逐字 delta 流式输出、实时 Diff 推送、毫秒级 `turn/steer` 纠偏、交互式 `on-request` 审批卡片、上下文窗口与额度遥测，以及本机 Codex CLI / Desktop 历史会话浏览（`thread/list` + `thread/read`）。
- **开源高兼容兜底**：面对旧版 Codex CLI、第三方中转差异、CLI 专属参数（`--worktree`/`--profile`/`--enable`）或进程异常崩溃，自动熔断并零感回退到久经考验的 `codex exec --json` 经典引擎；亦可随时通过 `CODEX_ENGINE=exec` 手动锁定。

### 3. `codex_workbook` 真事件驱动自主闭环引擎
无需手工轮询每一步！只需调用一次 `codex_workbook` 指定目标（`goal`）、可选 `verify_cmd` 与工作流模式，后台以**真事件驱动 DAG** 推进：
- **`implement_review_loop`（默认）**：`astra` 实施与自测 → **0-Token `verify_cmd` 确定性测试门禁**（失败自动秒级 `resume` 修复） → `sol` 只读跨模型对抗审查（原生 `--output-schema` 严格 JSON + 客观 `git diff`/文件清单注入） → 最多 `max_rework_rounds`（默认 2 轮）原会话定点返工与复核；耗尽轮次仍未通过则诚实标为 `needs_attention` 交回大脑。支持 `approval_gate` 暂停审批与 `wait_mode: "step"` 步骤级唤醒。
- **`dual_audit`**：并发启动双领域只读审计（`gpt-6.3-astra` 查安全并发 + `gpt-6.3-astra` 查状态机边界），全部完成后自动汇总去重成结构化 `audit_report` 行动报告。
- **`custom`**：支持自定义多步依赖 DAG、0-Token `gate` 节点、`resume_from_step` / `fork_from_step` 会话复用、审批闸门与 `{{step.<id>.output|diff|files|issues|verify}}` 富模板变量注入。

### 2. GPT 模型与推理强度动态分层路由
按 **`显式参数 > preset > <ANCHOR_DIR>/_runs/routing.json 默认值 > <CODEX_HOME>/config.toml`** 四级优先级解析模型与 `model_reasoning_effort`：

| 内置 Preset / 角色建议 | 模型 (`model`) | 推理强度 (`reasoning_effort`) | 典型分工 |
|---|---|---|---|
| `fast` | `gpt-6.3-astra` | `medium` | 快速只读扫盘、摘要、轻量探活 |
| `balanced` | `gpt-6.3-astra` | `medium` | 默认高性价比主力：日常模块编码、单元测试、审查 |
| `deep` | `gpt-6.3-astra` | `xhigh` | 复杂状态机实现、多文件重构 |
| `ultra` | `gpt-6.3-astra` | `xhigh` | 极高难度算法与核心协议攻坚 |
| 独立对抗审查推荐 | `gpt-6.3-astra` | `medium` | 作为独立审查官编写反例压测产出（必要时升 `xhigh`） |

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
| `CODEX_ENGINE` | 可选 | `auto` | 执行引擎模式：`auto`（`app-server` 流式优先，旧版/异常自动降级 `exec`）、`app-server` 或 `exec` |
| `CODEX_MAX_CONCURRENCY` | 可选 | `4` | 允许同时运行的本地 Codex CLI 最大并发数（超出自动进入 `queued` 排队） |
| `CODEX_DEFAULT_ANCHOR_CWD` | 可选 | `false` | 设为 `true` 时回退到以锚点目录作为默认 `-C` 工作根；默认直接使用目标仓 `-C cwd`（账本仍统一落盘至 `CODEX_ANCHOR_DIR`） |
| `CODEX_DASHBOARD_PORT` | 可选 | `18765` | 独立 HTTP 看板监听端口（仅用于 standalone 模式） |

### 第三步：在 Antigravity 中开始指挥

重载 MCP 服务后，你可以直接对 Antigravity 说：
- *“先调用 `codex_info` 检查 Codex CLI 与锚点状态，再打开 `codex_dashboard` 侧边栏控制台。”*
- *“用 `gpt-6.2-sol`（只读）和 `gpt-6.2-astra` 并发审计当前仓库：一个查安全与并发隐患，一个查测试覆盖率与边界缺陷。”*
- *“让 `astra` 按规格实现这个模块并跑通自测，再用 `sol` 对抗审查构造反例，有问题就用 `codex_resume` 退回修改。”*

---

## 🛠 MCP 工具与资源参考

`src/server.mjs` 共向宿主注册了 **30 个工具**（其中 **13 个对模型可见**、**17 个仅供侧边栏 UI 面板调用**）与 **1 个 MCP App 资源**。

### 模型可调用工具（13 个）

| 工具名 | 核心参数 | 功能说明 |
|---|---|---|
| `codex_workbook` | `action?` (`start`\|`status`\|`approve`\|`cancel`), `cwd?`, `goal?`, `mode?`, `verify_cmd?`, `max_rework_rounds?`, `use_output_schema?`, `approval_gate?`, `wait_mode?` (`done`\|`step`), `since_revision?`, `decision?`, `note?` | **真事件驱动自主协作引擎**：支持 0-Token 确定性测试门禁、`--output-schema` 结构化审查、多轮有限返工、`needs_attention` 终态、审批闸门与步骤级唤醒 |
| `codex_run` | `cwd`, `prompt`, `context_pack?`, `verify_cmd?`, `output_schema?`, `group?`, `task_name?`, `preset?`, `model?`, `reasoning_effort?`, `service_tier?`, `profile?`, `enable_features?`, `disable_features?`, `sandbox?`, `worktree?`, `max_duration_seconds?`, `idle_timeout_seconds?`, `wait_seconds?` | 启动新的 Codex 子任务（双引擎自动择优）；支持结构化契约头、后置 0-Token 校验、严格 JSON Schema、速度档位/特性开关与客观 Git Diff 回执 |
| `codex_resume` | `session_id` (或 `"last"`), `prompt`, `images?`, `output_schema?`, `verify_cmd?`, `model?`, `reasoning_effort?`, `service_tier?`, `wait_seconds?` | 沿用既有 Codex 会话上下文继续执行、多模态传图修 UI 或定点返工 |
| `codex_fork` | `session_id`, `prompt`, `cwd?`, `sandbox?`, `context_pack?`, `output_schema?`, `service_tier?`, `worktree?`, `wait_seconds?` | 从已读热仓库的 `session_id` 分叉并行子会话，共享前置探索与高命中 Prompt Cache |
| `codex_review` | `cwd`, `model?`, `reasoning_effort?`, `service_tier?`, `preset?`, `output_schema?`, `uncommitted?`, `base?`, `commit?`, `prompt?`, `wait_seconds?` | 执行可跨模型选型、可结构化输出且可追问的代码审查 |
| `codex_steer` | `job_id?`, `session_id?`, `message`, `resume?` | `app-server` 模式下毫秒级直推 `turn/steer` 即时纠偏；`exec` 模式下自动回退 `codex queue` |
| `codex_logs` | `job_id`, `source?` (`transcript`\|`terminal`), `offset?`, `limit?`, `only_errors?` | 按需分页拉取详细命令输出或错误日志，防止默认状态快照撑爆模型上下文 |
| `codex_status` | `job_id`, `wait_seconds?` | 查询单个任务状态或阻塞等待完成，返回精简客观证据快照 |
| `codex_group_status` | `group?`, `wait_seconds?`, `wait_mode?` (`all`\|`any`\|`step`\|`none`) | 列出全部任务组，或聚合查看/等待同组子智能体（持久化历史自动裁剪大日志防爆上下文） |
| `codex_cancel` | `job_id?`, `group?` | 终止指定 `job_id`（`app-server` 走 `turn/interrupt`）或整组正在运行/排队的任务 |
| `codex_models` | `include_hidden?`, `set_default_model?`, `set_default_reasoning_effort?`, `set_default_service_tier?`, `reset_defaults?` | 查看本机可用 GPT 模型、推理等级与速度档位，或更新/重置全局默认路由 |
| `codex_dashboard` | *(无参数)* | 返回运行统计与引擎状态并附带 `structuredContent`，触发 Antigravity 打开原生侧边栏终端 |
| `codex_info` | `refresh?`, `run_doctor?` | 检查 `codex` 版本、当前双引擎状态、已启用插件/MCP 生态、并发上限、内置 Schema，可选执行 `codex doctor` 体检 |

### 面板专用工具（17 个，`_meta.ui.visibility: ["app"]`）

| 工具名 | 说明 |
|---|---|
| `codex_app_overview` / `codex_app_workbook_detail` / `codex_app_job_detail` | 读取 Workbook、任务组树、引擎状态、模型生态及完整实时执行流 |
| `codex_app_update_routing` | 在侧边栏内实时更新默认 GPT 模型 / 推理强度 / 服务档位（`service_tier`）或重置默认值 |
| `codex_app_steer_job` / `codex_app_resume_job` / `codex_app_fork_job` / `codex_app_review_cwd` | 侧边栏底部快捷操控：中途 Steer 纠偏、完成后追问、分支 Fork 与一键代码审查 |
| `codex_app_job_diff` / `codex_app_read_image` | 按需拉取彩色统一 Git Diff 片段与受限安全目录内的本地图片 base64 预览 |
| `codex_app_diagnostics` | 拉取当前引擎状态、降级原因、本机插件/MCP 列表并一键触发 `codex doctor` |
| `codex_app_respond_approval` | 响应 `app-server` 在 `on-request` 模式下触发的交互式命令/文件审批或用户输入弹窗 |
| `codex_app_native_threads` / `codex_app_read_native_thread` | 通过 `app-server` 浏览与读取本机 Codex CLI / Desktop 历史会话并支持一键 Resume/Fork 接管 |
| `codex_app_cancel_job` / `codex_app_cancel_workbook` / `codex_app_workbook_decision` | 从侧边栏中止任务/Workbook，或对 `waiting_approval` 闸门批准放行/中止 |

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
│   ├── server.mjs               # Stdio JSON-RPC 2.0 MCP Server (13 模型工具 + 17 App 工具 + 退出清理)
│   ├── engines/
│   │   ├── app-server-engine.mjs# 独立托管 codex app-server stdio:// JSON-RPC v2 客户端与防死锁审批器
│   │   └── engine-router.mjs    # 双引擎路由、能力探针、特性分流与崩溃熔断自动降级
│   ├── event-normalizer.mjs     # 统一归一化 exec (snake_case) 与 app-server (camelCase) 12+ 种 Codex 事件
│   ├── workbook-engine.mjs      # 真事件驱动 DAG、确定性门禁、多轮返工与审批闸门引擎
│   ├── job-manager.mjs          # 双引擎任务调度、并发队列、超时看门狗、Diff 与安全图片预览
│   ├── evidence.mjs             # Git 统一 Diff/改动文件采集、命令摘要与 0-Token verify_cmd 执行器
│   ├── schemas.mjs              # 内置严格 JSON Schema (review_verdict / audit_report) 与解析器
│   ├── codex-locator.mjs        # 跨位置自动探测最高版本 Codex CLI 与 codex doctor 健康体检
│   ├── models-catalog.mjs       # models_cache.json / config.toml 读取、插件/MCP 生态与路由解析
│   ├── ledger.mjs               # 异步防抖原子落盘账本与防爆上下文快照适配器
│   ├── app/
│   │   ├── renderer.js          # 离线 KaTeX + marked GFM + DOMPurify + highlight.js + Diff + 审查卡片引擎
│   │   ├── console.js           # 原生侧边栏控制台（实时流、底部交互栏、Diff 抽屉、本机会话浏览）
│   │   └── console.template.html# 控制台模板与暗/亮双主题排版样式
│   └── dashboard-*.mjs/.html    # 独立 HTTP 看板兼容入口
├── dist/
│   └── console.html             # 预编译单文件离线 MCP App 控制台（~1.54 MiB，含 KaTeX WOFF2 字体）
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
│   ├── unit.test.mjs            # 离线单元测试 (31/31：含 KaTeX/GFM/XSS、事件归一化、双引擎与熔断降级)
│   ├── mcp-app-test.mjs         # MCP App 协议与双引擎真机终端流校验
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
