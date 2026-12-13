# codex-executor 架构与使用指南

## 系统架构概览

Antigravity 担任 **Chief Orchestrator**，负责拆分任务、指定目标仓库、分派工作和汇总结果。每次执行由本机 Codex CLI 担任 **Execution Worker**。两者通过 Node.js MCP Server 协作：宿主向服务的 stdin 写入一行 JSON-RPC 2.0 请求，服务向 stdout 写回一行响应。这条 Stdio 通道承载工具调用与资源读取。服务与 CLI 子进程之间使用 Codex 自身的命令和输出格式。

```mermaid
flowchart TD
    host["Antigravity · Chief Orchestrator"] <-->|Stdio JSON-RPC 2.0| server["MCP Server"]
    host -->|加载 UI 资源| app["原生 MCP App · Codex 终端监控"]
    app -->|经宿主调用 App 工具| server
    server -->|启动、等待、取消| manager["Job Manager"]
    manager -->|模型与推理级别| routing["Model Catalog / Routing"]
    manager <-->|命令与输出| worker["Codex CLI · Execution Worker"]
    worker --> target["目标工作目录"]
    manager -->|写入快照、读取历史| ledger["持久化运行账本 _runs/"]
    routing -->|读写 routing.json| ledger
```

- **双引擎执行与分组（v4.0）。** `src/engines/engine-router.mjs` 默认以 `CODEX_ENGINE=auto` 自动探测本机 `codex app-server --listen stdio://`，就绪后由 `src/engines/app-server-engine.mjs` 独立托管（直接复用 `~/.codex` 登录态且不干扰用户桌面端），解锁逐字 delta 流式、实时 Diff、毫秒级 `turn/steer`、交互审批与本机历史会话浏览；遇到旧版 CLI、探针失败、CLI 专属参数（`--worktree`/`--profile`/`--enable`）或连续崩溃时，自动触发熔断并零感回退到 `codex exec --json`。`src/job-manager.mjs` 统一承接并发池（`CODEX_MAX_CONCURRENCY`，默认 `4`）、超时/卡死看门狗与 `src/event-normalizer.mjs` 全量 12+ 种事件归一化。
- **持久化与证据。** `src/ledger.mjs` 采用串行化异步防抖落盘并将摘要写入 `<ANCHOR_DIR>/_runs/index.json`（保留最近 500 条），详情写入 `_runs/jobs/<job_id>.json`。返回给模型的状态快照统一经 `formatPersistedJobSnapshot` 裁剪大日志并附带 `src/evidence.mjs` 采集的客观 `changed_files`、`git_diff_stat`、`commands_summary` 与 `verify_result`；侧边栏可按需通过 `codex_app_job_diff` 拉取彩色统一 Diff。服务退出时自动终止全部活跃子进程树并刷盘。
- **原生富媒体控制台。** `codex_dashboard` 声明 `aux_pane`（含 `hideFloatingComposer: true`）与 `global` 入口。[`dist/console.html`](../dist/console.html) 离线打包 `marked` + `DOMPurify` + `KaTeX`（仅 WOFF2 字体）+ `highlight.js` + Diff 着色与结构化审查卡片，并提供自适应底部 Steer/Resume/Fork/Review 操控栏、引擎/插件/MCP 与 `codex doctor` 体检浮层，以及通过 `app.sendMessage` / `app.updateModelContext` 与主对话双向联动。

![Workbook 线性协作控制台](./assets/console_workbook_live.png)

## MCP 工具与资源清单

`src/server.mjs` 的 `tools/list` 列出 **30 个工具**（13 个模型可见工具 + 17 个 App 专用工具）。宿主依据 `_meta.ui.visibility` 区分模型可调用的工具与面板专用工具。

### 模型可见工具

| 工具 | 参数与行为 |
| --- | --- |
| `codex_workbook` | v3.0 真事件驱动自主协作引擎（`implement_review_loop` / `dual_audit` / `custom`）。支持 0-Token `verify_cmd` 门禁、严格 `--output-schema` 裁决、多轮有限返工（`max_rework_rounds`）、`needs_attention` 诚实终态、`approval_gate` 审批闸门与 `wait_mode: "step"` 唤醒。 |
| `codex_run` | 必填 `prompt`、`cwd`。启动 `codex exec`；支持 `context_pack`、`verify_cmd`、`output_schema`、超时看门狗与并发队列。`wait_seconds: 0` 立即返回任务快照。 |
| `codex_resume` | 必填 `session_id`、`prompt`。用 `codex exec resume` 继续已保存会话，支持 `images` 多模态传图、`output_schema` 与后置 `verify_cmd`。 |
| `codex_fork` | 必填 `session_id`、`prompt`。用 `codex exec fork` 从已读热仓库的父会话分叉出独立并发子会话，共享前置上下文缓存。 |
| `codex_review` | 必填 Git 仓库路径 `cwd`。用 `codex exec review --json` 审查未提交改动、分支差异或指定提交，支持跨模型选型与 `output_schema`。 |
| `codex_steer` | 通过 `codex queue` 向运行中会话注入实时纠偏消息（按 `job_id` 或 `session_id`）。 |
| `codex_logs` | 按需分页读取单个任务的 `transcript` 或 `terminal` 日志，支持 `only_errors: true` 过滤。 |
| `codex_status` | 按 `job_id` 获取精简客观证据快照，可传 `wait_seconds` 等待完成。 |
| `codex_group_status` | 省略 `group` 时列出各组；指定组可按 `wait_mode`（`all`/`any`/`step`/`none`）等待并获取防爆裁剪后的组内任务快照。 |
| `codex_cancel` | 传 `job_id` 终止单个运行/排队任务，或传 `group` 终止该组全部活跃任务。 |
| `codex_models` | 读取本机模型缓存、推理级别和路由默认值，或更新/重置全局默认覆盖。 |
| `codex_dashboard` | 无参数。返回当前统计与结构化概览，打开原生 `Codex 终端监控` 侧边栏面板。 |
| `codex_info` | 查看 Codex 可执行文件探测结果、版本、并发池、内置 Schema 与默认路由。 |

### App 专用工具

以下七项均声明 `_meta.ui.visibility: ["app"]`，由控制台经宿主调用。

| 工具 | 面板操作 |
| --- | --- |
| `codex_app_overview` | 无参数。读取 Workbook 列表、分组任务树、任务统计与模型目录。 |
| `codex_app_workbook_detail` | 按 `workbook_id` 读取完整 Workbook 步骤及其关联任务的实时 CLI 输出流。 |
| `codex_app_job_detail` | 按 `job_id` 获取任务完整详情（含 `terminal_lines` 与 `transcript_items`）。 |
| `codex_app_update_routing` | 用 `defaultModel`、`defaultReasoningEffort` 更新默认路由，或 `reset: true` 恢复继承。 |
| `codex_app_cancel_job` | 按 `job_id` 取消单个运行/排队任务。 |
| `codex_app_cancel_workbook` | 按 `workbook_id` 取消整个运行或暂停中的 Workbook 及其子任务。 |
| `codex_app_workbook_decision` | 对处于 `waiting_approval` 闸门的 Workbook 执行 `continue`（可附带 `note`）或 `abort`。 |

### MCP 资源

| URI | MIME 类型 | 读取方式 |
| --- | --- | --- |
| `ui://codex-executor/console.html` | `text/html;profile=mcp-app` | `resources/list` 发布资源，`resources/read` 从 `dist/console.html` 返回页面文本。`codex_dashboard` 的 `_meta.ui.resourceUri` 指向此 URI。 |

## GPT 模型分级与路由优先级

`src/models-catalog.mjs` 的 `resolveEffectiveModelConfig` 分别解析 `model` 和 `reasoning_effort`。两个字段各自按 **显式参数 > 指定 preset > routing.json 默认值 > config.toml 默认值** 取第一个有值的来源。

| 内置 preset | model | reasoning_effort |
| --- | --- | --- |
| `fast` | `gpt-6.3-astra` | `low` |
| `balanced` | `gpt-6.3-astra` | `medium` |
| `deep` | `gpt-6.3-astra` | `high` |
| `ultra` | `gpt-6.3-astra` | `ultra` |

首次读取路由时，服务在 `<ANCHOR_DIR>/_runs/routing.json` 写入内置 presets，两项默认值 `defaultModel` 和 `defaultReasoningEffort` 初始均为 `null`。表中是初始映射；该文件的 `presets` 可覆盖同名项。例如，按初始配置传入 `{"preset":"deep","reasoning_effort":"low"}`，最终组合为 `gpt-6.3-astra` 和 `low`。本机缓存中的模型及支持级别可通过 `codex_models` 查询。

对 `codex_run` 和 `codex_resume`，前三层解析出的值分别作为 `-m` 和 `-c model_reasoning_effort=…` 传给 CLI。某个字段在前三层均为空时，服务省略对应 CLI 覆盖参数，让 Codex 自行应用配置。服务读取 `<CODEX_HOME>/config.toml` 首个 TOML 节之前的顶层 `model`、`model_reasoning_effort` 来显示有效值；仍缺失的字段在任务记录中显示为 `default`。`CODEX_HOME` 缺省为用户主目录下的 `.codex`。审查任务会记录解析出的默认值，但 `codex_review` 构造的 CLI 命令没有传入模型或推理级别参数。

## 开源部署与快速上手

1. **准备 Windows 环境。** 安装 Node.js，确认本机 Codex CLI 已能运行。准备可写的锚点目录和已存在的目标仓库。`CODEX_ANCHOR_DIR` 配置运行账本与默认路由目录；`CODEX_TEMP_DIR`（可选，默认回落到系统 `os.tmpdir()/codex-mcp`）用于存放每次运行的临时输出与事件流文件。
2. **准备面板。** 仓库已提供 `dist/console.html`，Stdio 服务可用 Node.js 直接启动。需要重建面板时，在仓库根目录运行以下命令。`scripts/build-app.mjs` 将 `src/app/console.js` 打包并内联到 `src/app/console.template.html` 中，输出同一个 HTML 文件。

   ```sh
   npm ci
   npm run build:app
   ```

3. **注册 Stdio 服务。** 在 Antigravity 的 MCP 配置中加入以下条目，将占位符换成本机绝对路径。`command` 指向 Node 可执行文件，`args` 使用服务入口的绝对路径。`CODEX_BIN` 指向本机可用的 `codex.exe`，也可省略，让 `src/codex-locator.mjs` 自动探测。

   ```json
   {
     "mcpServers": {
       "codex-executor": {
         "command": "<PATH_TO_NODE>",
         "args": ["<REPO_DIR>/src/server.mjs"],
         "env": {
           "CODEX_ANCHOR_DIR": "<ANCHOR_DIR>",
           "CODEX_BIN": "<PATH_TO_CODEX_EXE>"
         }
       }
     }
   }
   ```

4. **运行首个任务。** 重新加载 MCP 配置后，先调用 `codex_info` 检查 `codex.found` 和 `anchor_dir`。然后以以下参数调用 `codex_run`，其中 `<TARGET_REPO>` 为已有仓库的绝对路径。

   ```json
   {
     "cwd": "<TARGET_REPO>",
     "prompt": "阅读 README.md，用三句话概括项目用途。",
     "group": "快速上手",
     "task_name": "阅读项目说明",
     "sandbox": "read-only",
     "wait_seconds": 0
   }
   ```

5. **查看结果。** 将返回的 `job_id` 传给 `codex_status`，或调用 `codex_dashboard` 打开原生面板，选中“快速上手”组的任务查看输出。后续追问可将该任务返回的 `session_id` 和新 `prompt` 传给 `codex_resume`。
