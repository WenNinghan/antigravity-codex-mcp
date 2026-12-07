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

- **执行与分组。** `src/job-manager.mjs` 为每次执行分配 `job_id`。多个任务可共用 `group`，用 `task_name` 区分。默认锚点模式下，`codex_run` 用 `-C` 指向锚点目录。目标目录与锚点不同时，服务用 `--add-dir` 加入目标目录，并把目标路径写入提示词。设置 `use_anchor_project: false` 时直接在目标目录启动，`worktree: true` 也会关闭锚点模式。
- **持久化。** `src/ledger.mjs` 将运行摘要写入 `<ANCHOR_DIR>/_runs/index.json`，按启动时间保留最近 500 条；每个任务的详情单独写入 `_runs/jobs/<job_id>.json`。服务启动时，将索引中遗留的 `running` 记录标为 `interrupted`。历史记录可用于回查，继续对话则需要 Codex 的 `session_id`。
- **原生控制台。** `codex_dashboard` 返回摘要和结构化概览，并声明 Antigravity 的 `aux_pane` 与 `global` 入口。宿主从 MCP 资源加载 HTML，面板通过 App 工具每 1.5 秒轮询任务树与 Workbook 详情。独立 HTTP 看板另有启动入口 `src/dashboard-standalone.mjs`。

![Workbook 线性协作控制台](./assets/console_workbook_live.png)

## MCP 工具与资源清单

`src/server.mjs` 的 `tools/list` 列出 16 个工具（10 个模型可见工具 + 6 个 App 专用工具）。宿主依据 `_meta.ui.visibility` 区分模型可调用的工具与面板专用工具。

### 模型可见工具

| 工具 | 参数与行为 |
| --- | --- |
| `codex_workbook` | 自主协作编排工具（`implement_review_loop` / `dual_audit` / `custom`）。`src/workbook-engine.mjs` 自动维护持久化 DAG 状态机、解析 `VERDICT: PASS/REWORK` 并触发 `codex_resume` 返工，支持 `start`/`status`/`cancel`。 |
| `codex_run` | 必填 `prompt`、`cwd`。启动 `codex exec`；可传 `group`、`task_name` 和模型路由参数。`wait_seconds: 0` 立即返回任务快照，便于并发分派。 |
| `codex_resume` | 必填 `session_id`、`prompt`。用 `codex exec resume` 继续已保存的会话，也支持用 `"last"` 选择最近会话。 |
| `codex_review` | 必填 Git 仓库路径 `cwd`。用 `codex review` 审查未提交的改动（`uncommitted: true`）、相对基线分支的改动（`base`）或指定提交（`commit`）。 |
| `codex_status` | 按 `job_id` 获取任务快照。可传 `wait_seconds` 等待完成或超时。 |
| `codex_group_status` | 省略 `group` 时列出各组及其任务。指定组可查看计数和详情；配合 `wait_seconds`，可用 `wait_mode` 等待当前运行任务全部完成（`all`）、任一完成（`any`）或立即返回（`none`）。 |
| `codex_cancel` | 传 `job_id` 终止单个运行任务，或传 `group` 终止该组的运行任务。 |
| `codex_models` | 读取本机模型缓存、推理级别和路由默认值。用 `include_hidden` 包含隐藏模型，用 `set_default_model`、`set_default_reasoning_effort` 更新默认值，用 `reset_defaults: true` 清除两项默认覆盖。 |
| `codex_dashboard` | 无参数。返回当前锚点、组数、运行数与任务总数，并向原生 MCP App 提供 `structuredContent`。 |
| `codex_info` | 查看 Codex 可执行文件探测结果、版本、锚点、有效默认值和任务摘要。`refresh: true` 强制重新探测。 |

### App 专用工具

以下六项均声明 `_meta.ui.visibility: ["app"]`，由控制台经宿主调用。

| 工具 | 面板操作 |
| --- | --- |
| `codex_app_overview` | 无参数。读取 Workbook 列表、分组任务树、任务统计和模型目录。 |
| `codex_app_workbook_detail` | 按 `workbook_id` 读取完整 Workbook 步骤及其关联任务的实时 CLI 输出流。 |
| `codex_app_job_detail` | 按 `job_id` 获取任务详情，包括已采集的 CLI 输出，供面板刷新显示。 |
| `codex_app_update_routing` | 用 `defaultModel`、`defaultReasoningEffort` 更新锚点的路由默认值，或用 `reset: true` 清除默认覆盖。 |
| `codex_app_cancel_job` | 按 `job_id` 取消单个运行任务并返回快照。 |
| `codex_app_cancel_workbook` | 按 `workbook_id` 取消整个运行中的 Workbook 及其子任务。 |

### MCP 资源

| URI | MIME 类型 | 读取方式 |
| --- | --- | --- |
| `ui://codex-executor/console.html` | `text/html;profile=mcp-app` | `resources/list` 发布资源，`resources/read` 从 `dist/console.html` 返回页面文本。`codex_dashboard` 的 `_meta.ui.resourceUri` 指向此 URI。 |

## GPT 模型分级与路由优先级

`src/models-catalog.mjs` 的 `resolveEffectiveModelConfig` 分别解析 `model` 和 `reasoning_effort`。两个字段各自按 **显式参数 > 指定 preset > routing.json 默认值 > config.toml 默认值** 取第一个有值的来源。

| 内置 preset | model | reasoning_effort |
| --- | --- | --- |
| `fast` | `gpt-6.2-sol` | `low` |
| `balanced` | `gpt-6.2-astra` | `medium` |
| `deep` | `gpt-6.2-astra` | `high` |
| `ultra` | `gpt-6.2-astra` | `ultra` |

首次读取路由时，服务在 `<ANCHOR_DIR>/_runs/routing.json` 写入内置 presets，两项默认值 `defaultModel` 和 `defaultReasoningEffort` 初始均为 `null`。表中是初始映射；该文件的 `presets` 可覆盖同名项。例如，按初始配置传入 `{"preset":"deep","reasoning_effort":"low"}`，最终组合为 `gpt-6.2-astra` 和 `low`。本机缓存中的模型及支持级别可通过 `codex_models` 查询。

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
