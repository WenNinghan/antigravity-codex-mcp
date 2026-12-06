# 质量、正确率与抓错能力盲测基准报告

本文档记录了 **Antigravity 单兵（Gemini）**、**Codex CLI 单兵** 与 **Gemini 主控 + Codex 协同（含跨模型对抗审查与定点返工）** 在盲测双赛道上的实测质量对比数据。

![Quality Benchmark Overview](./assets/quality_benchmark.png)

> 可复现导出脚本：[scripts/generate-quality-chart.py](../scripts/generate-quality-chart.py)（遵循出版级低饱和双栏 `194 mm` 规范，同步生成 `PNG` 600 DPI、`PDF` 与 `SVG`）。  
> 原始评测数据：[benchmark/results.json](../benchmark/results.json)

---

## 一、Track 1：10 处隐蔽生产缺陷盲测抓错对比

评估样本为 [benchmark/bug_hunt_fixture/](../benchmark/bug_hunt_fixture/) 下的 4 个独立 Node.js ESM 模块（`rate-limiter.mjs`、`cache-store.mjs`、`webhook-verifier.mjs`、`batch-processor.mjs`），内嵌 **10 处典型线上缺陷**（见真值表 [ground_truth.json](../benchmark/ground_truth.json)）。所有参评组均在只读盲测条件下运行，禁止互相查看输出。

### 1.1 汇总指标

| 参评方案 | 严格全命中 (Strict Recall) | 含部分命中 (Incl. Partial) | 精确率 (Precision / 误报数) | 沙箱运行时实证复现率 |
|---|---:|---:|---:|---:|
| **Antigravity 单兵 (Gemini)** | 9/10 (**90%**) | 9.5/10 (**95%**) | **100%** (0 FP) | **0/10 (0%)**（仅静态阅读） |
| **Codex CLI 单兵 (`gpt-6.2-astra`)** | 10/10 (**100%**) | 10/10 (**100%**) | **100%** (0 FP) | **4/10 (40%)** |
| **Gemini + Codex 协同 (`sol` + `astra`)** | 10/10 (**100%**) | 10/10 (**100%**) | **100%** (0 FP) | **6/10 (60%)** |

### 1.2 关键差异分析

- **Antigravity 单兵**漏掉了 `B10` 的子条件（指数退避 `baseDelayMs * 2 ** attempt` 超过 Node 32 位定时器上限 `2,147,483,647 ms` 会溢出塌缩为 `1 ms`），且全部结论仅基于静态阅读代码。
- **Codex 单兵**与 **Gemini + Codex 协同**均实现 **10/10 全命中 + 0 误报**。
- **协同组**通过把安全/并发（`gpt-6.2-sol`）与状态机/边界（`gpt-6.2-astra`）分域专审，将**沙箱运行时实证复现率**进一步提升到 **60%**（在 Node 沙箱中真实复现了 `__proto__` 驱逐后仍可读、并发未单飞导致晚到失败覆盖成功缓存、`Promise.race` 返回后数组仍被后台异步篡改、以及第 26 次退避 32 位整数溢出塌缩为 1ms 等隐蔽路径）。

---

## 二、Track 2：`MiniStore` 事务存储引擎盲测正确率对比

两套实现均从同一份只读规格 [mini_store_spec.md](../benchmark/mini_store_spec.md) 从零构建（支持 WAL 崩溃恢复、TTL 过期、原型污染键防护、值克隆隔离、快照隔离事务、读/写集乐观并发控制 OCC 与原子 `compact()`）：

- **A 组（Antigravity 单兵）**：[impl_baseline/src/mini-store.mjs](../benchmark/impl_baseline/src/mini-store.mjs)（自测 11/11 通过后直接提交）
- **B 组（Gemini + Codex 协同）**：[impl_orchestrated/src/mini-store.mjs](../benchmark/impl_orchestrated/src/mini-store.mjs)
  1. `gpt-6.2-astra` 实施核心实现（自测 11/11 通过）
  2. Gemini 派出跨模型对抗审查官 `gpt-6.2-sol` 对照规格用 VM 沙箱反例压测（抓出 **5 项深水区缺陷**，包括经典的 **OCC ABA 异常**、残缺尾只读 WAL 崩溃与 getter 重入绕过版本检查）
  3. 通过 `codex_resume` 派回原会话定点修复并补齐 7 个回归测试（自测 18/18 通过）

### 盲评得分对比

| 测试集 | 考察重点 | Antigravity 单兵 | Gemini + Codex 协同 |
|---|---|---:|---:|
| **核心规格盲测（18 项）** | CRUD、原型键、`structuredClone`、TTL、OCC、WAL、事务、压缩（[mini-store.hidden.test.mjs](../benchmark/mini-store.hidden.test.mjs)） | **18/18 (100%)** | **18/18 (100%)** |
| **深水区对抗压测（4 项）** | `A1` 删建 ABA、`A2` 过期重建 ABA、`A3` 空键增删 ABA、`A4` 只读损坏 WAL 初始化（[mini-store.adversarial.test.mjs](../benchmark/mini-store.adversarial.test.mjs)） | **0/4 (0%)** | **4/4 (100%)** |
| **综合总通过率（22 项）** | 全部隐藏盲测题 | **18/22 (81.8%)** | **22/22 (100%)** |

> 注：在初版盲测中，`mini-store.hidden.test.mjs` 的第 07、17 题测试断言本身与 `mini_store_spec.md` 的 read-set / write-set 定义存在偏差（两套实现均忠实遵守了规格并正确处理）；修正测试使之严格对齐规格后，重新区分**核心 18 题**与**深水区 4 题**进行公开透明统计。

---

## 三、真实工程“交叉审错 → 定点闭环”统计

除了上述受控盲测，本套 **Gemini 主控 + `gpt-6.2-sol` 对抗审查 + `gpt-6.2-astra` 返工** 工作流在连续 3 个真实代码库上均实际抓出并修复了单兵一次生成时遗漏的工程隐患：

1. **`TaskQueue` (`codex-mcp-demo`)**：只读审视抓出 **2 项**并发超时后回调孤立运行与退避无上限风险。
2. **`codex-mcp-server` 开源自举冲刺**：审计抓出 **12 项**（9 P1 + 3 P2），并在同一轮内闭环修复 **8 项**核心可移植性、`.gitignore`/配置示例与 `usage` HTML 转义缺陷。
3. **`MiniStore` 事务引擎**：`gpt-6.2-sol` VM 反例审出 **5 项**深水区缺陷，经 `codex_resume` 当轮闭环修通 **4 项**核心可靠性隐患，直接使深水区盲测通过率从 **0% 提升至 100%**。
