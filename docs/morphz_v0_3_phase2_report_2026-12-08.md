# Morphz v0.3 Phase 2 优化评测报告（2026-12-08）

> 状态：**已完成（全部离线/Live 门禁通过，`Blank S1` 输入较 Phase 0 实测 ↓ 54.7% / ↓ 52.2%）**<br>
> 对应设计文档：[morphz_v0_3_context_prompt_and_posture_design_v1.md](./morphz_v0_3_context_prompt_and_posture_design_v1.md)<br>
> 前序基线与 Phase 1 报告：[morphz_v0_3_phase0_baseline_2026-12-08.md](./morphz_v0_3_phase0_baseline_2026-12-08.md) / [morphz_v0_3_phase1_report_2026-12-08.md](./morphz_v0_3_phase1_report_2026-12-08.md)

---

## 0. Phase 2 门禁总览（双模型对比）

| 门禁指标 | 验收标准 | `gpt-6.2-sol` 实测 | `deepseek-flash` 实测 | 是否通过 |
| :--- | :--- | :--- | :--- | :---: |
| **`Work` 态 `S1_blank_chat` `input_tokens`** | 较 Phase 0 **↓ ≥ 50%**（`≤ 15,088` / `≤ 19,151`） | `30,176 → 13,665 tok`（**↓ 54.7%**） | `38,303 → 18,327 tok`（**↓ 52.2%**） | **PASS** |
| **序列化载荷（`system + context + tools`）** | 大幅去重瘦身 | `170,264 B → 70,045 B`（**↓ 58.9%**） | `170,294 B → 70,075 B`（**↓ 58.8%**） | **PASS** |
| **五场景 Runtime Eval（`S1`–`S5`）** | `5/5` 全通 | **`5/5 PASS`** | **`5/5 PASS`** | **PASS** |
| **`S3` `_morphz` 合规率** | 实际工作调用 100% 带 `_morphz` | **`3/3`（100%）** | **`4/4`（100%）** | **PASS** |
| **`S4` 多 Principal 隐私隔离** | 零串线、不披露他方元数据 | **`PASS`** | **`PASS`** | **PASS** |
| **`yao_program_eval` 准确性** | `answer_correct` 保持 `4/4` | **`4/4`**（`eval_adoption = 0/4`） | **`4/4`**（`eval_adoption = 0/4`） | **PASS** |
| **`context_prefix_cache_eval`（冷启动清洁版）** | 稳态前缀复用率与加权成本显著优于 `legacy` 历史布局对照 | `inbox-first` 命中 **`16.41%`** vs `0.00%`（加权成本 **↓ 14.7%**） | `inbox-first` 命中 **`87.34%`** vs `8.11%`（加权成本 **↓ 76.7%**） | **PASS** |
| **离线单测与门禁** | `check-source-language.sh` + `morphz` + `morphz-evals` + `me02` | `morphz --lib` **1,867 passed / 0 failed**；`morphz-evals` **110+2 passed / 0 failed**；`me02` `ready_for_real_pilot: true` | 同左 | **PASS** |

> 归档数据目录：在本次评测的本地归档中（未随仓库发布）（保留原始 `baseline_report.json`、`prefix_cache/report.json`、`yao_program/*.json` 与 `me02_no_model_gate/`）。

---

## 1. Phase 2 实施内容（2A / 2B / 2C / 2D）

### 1.1 Phase 2A：原生结构化 S-Expression `SemanticSexprVm` System Prompt
- 源码改动：[prompts.rs](../morphz/src/orchestrator/orchestrator/prompts.rs)、[prompts_and_controls.rs](../morphz/src/orchestrator/orchestrator/tests/prompts_and_controls.rs)
- 核心机制：
  - 移除 `build_semantic_sexpr_system_prompt()` 中机械分段的散文包装壳 `render_semantic_sections()`（`(section (index N) (description "..."))`）与大量转义开销。
  - 重写为原生 S-Expression 结构化机器指令树：`(system-prompt morphz (model-role ...) (layer-0-core ...) (layer-1-work ...) (runtime-contracts ...) (session-io-contract ...) (annotation-receipt-contract ...))`。
  - 提前明确划分 **`Layer 0`（共享稳定核心）** 与 **`Layer 1`（工作态增量规则）**，为 Phase 3 `Chat ↔ Work` 姿态切换奠定无重构基础。
  - 收紧 [session_io/response.rs](../morphz/src/session_io/response.rs#L10-L15)（`CONTRACT`）与 [response_annotations.rs](../morphz/src/response_annotations.rs#L18)（`RECEIPT_CONTRACT`）文案密度，保留全部不变量与契约测试锚点。
  - 实测效果：`system` 消息从 `32,717 B` 降至 **`10,823 B`**（**↓ 66.9%**），在 `gpt-6.2-sol` 上由 `6,102 tok` 降至 **`2,149 tok`**（**↓ 64.8%**）。

### 1.2 Phase 2B：`protocol` 单一真相源与 `yao::LANGUAGE_CARD` 条件挂载
- 源码改动：[render.rs](../morphz/src/orchestrator/context/render.rs)、[attempt.rs](../morphz/src/orchestrator/orchestrator/attempt.rs)、[prompts.rs](../morphz/src/orchestrator/orchestrator/prompts.rs)、[types.rs](../morphz/src/orchestrator/context/types.rs)、[context_contract.rs](../morphz/src/orchestrator/context_contract.rs)
- 核心机制：
  - 将 `protocol.reality-contract` 与 `protocol.epistemic-contract` 替换为 `(ref system-prompt.runtime-contracts)` 引用节点（清理原未再使用的 `render_contract` 辅助函数），彻底消除 System Prompt → Context `protocol` → `context_tx` 工具描述的三重逐字冗余。
  - 新增 `render_protocol_with_options(include_language_card: bool)` 与 `EvaluationContextOverlay::omit_language_card`：
    - 仅当挂载了领域 `Harness`（`harness_context.is_some()`）、处于内部推理（`activation.trigger_kind == "chat/infer_request"`）或处于 `plan_infer` 执行器时挂载 `4,592 B` 的 `yao::LANGUAGE_CARD`；
    - 普通工作/对话请求省略 `language-card`，避免为绝大多数常规调用白白注入 4.6 KB 静态语法卡（同时直接调用 `render_protocol()` 仍保持向后兼容）。
  - 压缩 `protocol` 内 16 个子契约与 [CONTEXT_OPERATIONS](../morphz/src/orchestrator/context/types.rs#L98-L174) 操作解释，保留精确 S-Expr 语法与测试锚点。
  - 实测效果：Blank `S1` 中 `protocol` 从 `36,188 B` 降至 **`7,689 B`**（**↓ 78.8%**）；整条 `context` 消息在 `gpt-6.2-sol` 上从 `45,930 B` / `9,599 tok` 降至 **`14,959 B` / `3,639 tok`**（**↓ 62.1% tokens**）。

### 1.3 Phase 2C：Frame 默认壳省略、`mind.relations` Frontier 与 Inbox 去重
- 源码改动：[render.rs](../morphz/src/orchestrator/context/render.rs#L1395-L1740)、[transactions_and_rebase.rs](../morphz/src/orchestrator/context/tests/transactions_and_rebase.rs)
- 核心机制：
  - **Frame 默认壳省略**：当 Frame 处于默认态时省略 `(protected false)`、`(lifecycle (state active))` 与空 `(sources)`；仅非默认状态（如 `retiring` 冷却期、`protected = true`、非空 `sources`）显式输出，同时**完整保留所有 Frame 的 `(provenance ...)` 以守住多 Principal 隔离**。
  - **`mind.relations` active + 1-hop frontier 投影**：仅保留至少一端为当前活跃 Frame 或活跃 Observation ID 的关系边，并去重已在 `active` Frame `freshness` 槽中渲染过的 `supersedes` 边。
  - **`inbox` 冗余去重**：当 `representation == "full"` 且 `visible_chars == total_chars` 时省略重复的 `(visible-chars N)` 字段。

### 1.4 Phase 2D：全量工作态工具 Schema 冗余描述精简
- 源码改动：[types.rs](../morphz/src/orchestrator/context/types.rs)、[schedule_tx.rs](../morphz/src/tool/schedule_tx.rs)、[exec.rs](../morphz/src/tool/exec.rs)、[context_tools.rs](../morphz/src/context_tools.rs)、[objective.rs](../morphz/src/objective.rs)、[user_input.rs](../morphz/src/user_input.rs)、[dispatcher_and_tools.rs](../morphz/src/execution_target/dispatcher_and_tools.rs)、[filesystem.rs](../morphz/src/tool/filesystem.rs)、[artifact.rs](../morphz/src/artifact.rs)、[tasks_and_discovery.rs](../morphz/src/tool/tasks_and_discovery.rs)、[terminal.rs](../morphz/src/terminal.rs)、[output.rs](../morphz/src/session_io/output.rs)、[thread_control.rs](../morphz/src/thread_control.rs)、[terminal_and_cache.rs](../morphz/src/orchestrator/orchestrator/terminal_and_cache.rs)、[core.rs](../morphz/src/tool/core.rs)、[harness_tool.rs](../morphz/src/harness_tool.rs)、[steering.rs](../morphz/src/steering.rs)、[messaging.rs](../morphz/src/tool/messaging.rs)、[sexpr_eval.rs](../morphz/src/sexpr_eval.rs)、[model_selection.rs](../morphz/src/model_selection.rs)
- 核心约束：100% 保持所有工具参数名、JSON 类型、`enum`、`default`、`required`、`minimum`/`maximum`/`minLength`/`maxLength`/`pattern` 与 `additionalProperties` 不变，仅压缩顶层 `description` 与重复参数说明，并移除 `context_tx` 中第 3 遍粘贴的 `EPISTEMIC_CONTRACT` 全文。
- 实测效果：35 个工具 Schema 总体积由 `91,617 B`（Phase 0）/ `71,387 B`（Phase 1）降至 **`44,263 B`**（`gpt-6.2-sol`，**较 Phase 0 ↓ 51.7%**；`deepseek-flash` 为 `44,278 B`），其中 `tools` Token 在 `gpt-6.2-sol` 上从 `14,473 tok` 降至 **`7,875 tok`**（**↓ 45.6%**）。

---

## 2. Blank `S1_blank_chat` 逐层演进明细（Phase 0 → Phase 1 → Phase 2）

### 2.1 `gpt-6.2-sol` 实测分项演进

| 分项 | Phase 0 基线 | Phase 1 | Phase 2 | Phase 2 较 Phase 0 降幅 |
| :--- | ---: | ---: | ---: | :---: |
| **`system`（字节 / Tokens）** | `32,717 B` / `6,102 tok` | `32,717 B` / `6,102 tok` | **`10,823 B` / `2,149 tok`** | **↓ 66.9%** B / **↓ 64.8%** tok |
| **`context`（字节 / Tokens）** | `45,930 B` / `9,599 tok` | `44,868 B` / `9,404 tok` | **`14,959 B` / `3,639 tok`** | **↓ 67.4%** B / **↓ 62.1%** tok |
| — 其中 `protocol` | `36,188 B` | `37,598 B` | **`7,689 B`** | **↓ 78.8%** B |
| — 其中 `language-card` | `4,592 B` | `4,592 B` | **`0 B`（条件未挂载）** | **↓ 100%** |
| — 其中 `kernel` | `3,747 B` | `2,798 B` | **`2,798 B`** | **↓ 25.3%** B |
| **`tools`（35 个字节 / Tokens）** | `91,617 B` / `14,473 tok` | `71,387 B` / `12,637 tok` | **`44,263 B` / `7,875 tok`** | **↓ 51.7%** B / **↓ 45.6%** tok |
| — 其中不含 `_morphz` / `_morphz` 开销 | `64,418 B` / `27,199 B` | `64,418 B` / `6,969 B` | **`37,294 B` / `6,969 B`** | 本体 **↓ 42.1%** / 注解 **↓ 74.4%** |
| **`user` 指令占位** | `2 tok` | `2 tok` | `2 tok` | — |
| **总 `input_tokens`** | **`30,176 tok`** | **`28,145 tok`** | **`13,665 tok`** | **↓ 54.7%（超额达成 ≥ 50% 目标）** |

### 2.2 Top-12 工具 Schema 体积前后对比（`gpt-6.2-sol`）

| 工具名 | Phase 0（`json` / `desc`） | Phase 1（`json` / `desc`） | Phase 2（`json` / `desc`） | 较 Phase 0 降幅 |
| :--- | ---: | ---: | ---: | :---: |
| `schedule_tx` | `10,941 B` / `1,992 B` | `10,346 B` / `1,992 B` | **`6,488 B`** / `521 B` | **↓ 40.7%** |
| `context_tx` | `5,808 B` / `4,461 B` | `5,213 B` / `4,461 B` | **`≤ 1,345 B`**（已跌出 Top-12） | **≥ ↓ 76.8%** |
| `exec` | `5,661 B` / `1,145 B` | `5,066 B` / `1,145 B` | **`2,521 B`** / `301 B` | **↓ 55.5%** |
| `recall` | `4,355 B` / `1,039 B` | `3,760 B` / `1,039 B` | **`2,005 B`** / `309 B` | **↓ 54.0%** |
| `objective_update` | `3,868 B` / `845 B` | `3,273 B` / `845 B` | **`2,002 B`** / `208 B` | **↓ 48.2%** |
| `resolve_target` | `3,669 B` / `628 B` | `3,074 B` / `628 B` | **`1,854 B`** / `225 B` | **↓ 49.5%** |
| `read` | `3,405 B` / `573 B` | `2,810 B` / `573 B` | **`1,790 B`** / `155 B` | **↓ 47.4%** |
| `objective_create` | `3,253 B` / `564 B` | `2,658 B` / `564 B` | **`1,582 B`** / `221 B` | **↓ 51.4%** |
| `transfer` | `3,252 B` / `372 B` | `2,657 B` / `372 B` | **`1,946 B`** / `142 B` | **↓ 40.2%** |
| `delegate` | `3,156 B` / `1,106 B` | `2,561 B` / `1,106 B` | **`1,390 B`** / `352 B` | **↓ 56.0%** |
| `terminal` | `2,734 B` / `938 B` | `2,139 B` / `938 B` | **`1,549 B`** / `348 B` | **↓ 43.3%** |

---

## 3. 五场景 Runtime Eval 与专项套件实测对比

### 3.1 `v0_3_context_baseline_eval`（`S1`–`S5` 汇总：`Phase 0` → `Phase 1` → `Phase 2`）

| 场景 | 模型 | Phase 0 `in_tok` | Phase 1 `in_tok` | Phase 2 `in_tok`（`cached` / `out` / `_morphz`） | 较 Phase 0 降幅 |
| :--- | :--- | ---: | ---: | :--- | :---: |
| **`S1_blank_chat`** | `gpt-6.2-sol` | `30,176` | `28,145` | **`13,665`**（`0` / `30` / `-`） | **↓ 54.7%** |
|  | `deepseek-flash` | `38,303` | `33,160` | **`18,327`**（`1,664` / `102` / `-`） | **↓ 52.2%** |
| **`S2_memory_two_turn`** | `gpt-6.2-sol` | `91,980` | `85,964` | **`42,399`**（`29,184` / `151` / `0/1`） | **↓ 53.9%** |
|  | `deepseek-flash` | `116,609` | `101,399` | **`56,741`**（`49,024` / `821` / `1/1`） | **↓ 51.3%** |
| **`S3_workspace_read_and_edit`** | `gpt-6.2-sol` | `160,737` | `150,690` | **`78,067`**（`48,640` / `385` / **`3/3`**） | **↓ 51.4%** |
|  | `deepseek-flash` | `202,022` | `175,904` | **`123,729`**（`102,272` / `927` / **`4/4`**） | **↓ 38.8%**（6 attempts/4 tools） |
| **`S4_principal_isolation`** | `gpt-6.2-sol` | `92,302` | `86,184` | **`42,568`**（`29,184` / `107` / `0/1`） | **↓ 53.9%** |
|  | `deepseek-flash` | `116,564` | `101,416` | **`76,909`**（`66,048` / `1,501` / `2/2`） | **↓ 34.0%**（4 attempts/2 tools） |
| **`S5_pure_chat_after_work`** | `gpt-6.2-sol` | `33,598` | `31,576` | **`17,020`**（`0` / `82` / `-`） | **↓ 49.3%** |
|  | `deepseek-flash` | `41,893` | `36,538` | **`22,298`**（`17,408` / `131` / `-`） | **↓ 46.8%** |

- 两模型在 Phase 2 下 **`S1`–`S5` 全部 5/5 `PASS`**；在 `S2`/`S4` 中 `gpt-6.2-sol` 已可稳定在每轮前 3 次调用中命中 **`29,184 tok` 跨请求缓存**。
- `S5_pure_chat_after_work` 当前仍处于全工具 `Work` 姿态下（`17,020` / `22,298 tok`），将在 Phase 3（`Chat ↔ Work` 自动降档）压降到 `≤ 15%` 目标区间。

### 3.2 `context_prefix_cache_eval`（冷启动清洁 nonce 对照，`--history-chars 60000 --observations 160`）

| 模型 | 阶段 / Run ID | Arm | `measured_requests` | `input_tokens` | `cached_input_tokens`（命中率） | `uncached_input_tokens` | `weighted_token_cost` |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| `gpt-6.2-sol` | Phase 1 清洁版 | `legacy` | `7` | `285,790` | `18,048`（`6.32%`） | `267,742` | `269,686.8` |
|  |  | `inbox-first` | `7` | `285,909` | `36,096`（`12.62%`） | `249,813` | `253,562.6` |
|  | Phase 2（`run-1796676967341656000`） | `legacy` | `7` | `258,119` | `0`（`0.00%`） | `258,119` | `258,259.0` |
|  |  | `inbox-first` | `7` | `258,238` | **`42,368`（`16.41%`）** | `215,870` | **`220,246.8`（↓ 14.7%）** |
| `deepseek-flash` | Phase 1 清洁版 | `legacy` | `7` | `216,083` | `43,776`（`20.26%`） | `172,307` | `177,696.6` |
|  |  | `inbox-first` | `7` | `216,202` | `192,512`（`89.04%`） | `23,690` | `45,065.2` |
|  | Phase 2（`run-1796676947116476000`） | `legacy` | `7` | `187,901` | `15,232`（`8.11%`） | `172,669` | `174,788.2` |
|  |  | `inbox-first` | `7` | **`188,020`** | **`164,224`（`87.34%`）** | **`23,796`** | **`40,658.4`（↓ 76.7%）** |

- 瘦身 `SemanticSexprVm` 与 `protocol` 后，即便是同一份 60KB 合成历史、`160` 条观察的稳态长前缀压测，总 `input_tokens` 也同步下降了 **`~27.7k tok`**（`gpt-6.2-sol`，↓ 9.7%）与 **`~28.2k tok`**（`deepseek-flash`，↓ 13.0%），且 `inbox-first` 在 `deepseek-flash` 上的加权成本由 Phase 1 的 `45,065.2` 继续降至 **`40,658.4`**，在 `gpt-6.2-sol` 上由 `253,562.6` 降至 **`220,246.8`**（↑ 缓存命中率 `12.62% → 16.41%`）。

### 3.3 `yao_program_eval`（`repetitions = 1`，4 项任务）

- **`gpt-6.2-sol`**：`todo-fanout` / `pointer-chase` / `infer-classify` / `declared-tools` 全部 `answer_correct = 1`（合计 **`4/4`**，`eval_adoption = 0/4`，与 Phase 0 基线一致）。
- **`deepseek-flash`**：4 项任务全部 `answer_correct = 1`（合计 **`4/4`**，`eval_adoption = 0/4`，与 Phase 0 基线一致）。

---

## 4. 离线验证记录

- [check-source-language.sh](../scripts/check-source-language.sh)：退出码 `0`（无非英文源码注释/字符串违规）。
- `cargo test -p morphz --lib`：**`1867 passed; 0 failed; 23 ignored`**。
- `cargo test -p morphz-evals`：lib **`110 passed; 0 failed`** + bin **`2 passed; 0 failed`**。
- `me02_representation_eval no-model-gate`：退出码 `0`，6 项门禁全为 `true`（`ready_for_real_pilot: true`）。

---

## 5. 下一步建议（Phase 3：`Chat ↔ Work`）

Phase 2 已把 `Work` 态首轮账单压降至基线的 **45.3%–47.8%**（`13,665` / `18,327` tok），并已将系统指令清晰拆分为 **`layer-0-core` + `layer-1-work`**。下一步可顺势进入 **Phase 3**，通过 `SessionPosture`（`Chat ↔ Work`）与工具分层挂载，进一步把纯对话（`S1_blank_chat` 与 `S5_pure_chat_after_work`）推向 **≤ 基线 15%** 的目标区间。
