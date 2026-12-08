# Morphz v0.3 Phase 0 基线锁定报告（2026-12-08）

> 状态：**已完成（只测不改语义）**<br>
> 对应设计文档：[morphz_v0_3_context_prompt_and_posture_design_v1.md](./morphz_v0_3_context_prompt_and_posture_design_v1.md)

---

## 0. 基线锚点与测试环境

- **Worktree 与分支**：分支 `feat/v0.3-context-optimization`，内核基线 `HEAD = 10c740ac`，`morphz/` 生产源码零改动）
- **主力评测模型**：
  - `gpt-6.2-sol`（CLIProxyAPI，协议 `openai-responses`，`prompt_cache_strategy = "auto"` → `PromptCacheWireMode::ImplicitText`）
  - `deepseek-flash`（CLIProxyAPI，协议 `openai-responses`，`prompt_cache_strategy = "auto"` → `PromptCacheWireMode::ImplicitText`）
- **离线门禁（`me02_representation_eval no-model-gate`）**：退出码 `0`（`tasks: 6`，`arms_per_task: 3`，6 项门禁全部为 `true`，`ready_for_real_pilot: true`）
- **新增基线评测器**：[v0_3_context_baseline_eval.rs](../morphz-evals/src/bin/v0_3_context_baseline_eval.rs)
- **原始报告与日志归档目录**：在本次评测的本地归档中（未随仓库发布）

---

## 1. 空白首轮（`S1_blank_chat` `"你好"`）精确解剖账单

在新建 Session、零历史记忆、无任何工具调用的纯对话首轮中，实际发给模型的请求体总序列化体积达 **170.3 KB**。

### 1.1 总字节与 Provider 实测 Token 对照

| 维度 | `gpt-6.2-sol` | `deepseek-flash` | 备注 |
| :--- | ---: | ---: | :--- |
| **`system` 消息字节** | `32,717 B` | `32,717 B` | 含内置指令与系统契约 |
| **`context` 消息字节** | `45,930 B`（root `45,735 B`） | `45,945 B`（root `45,750 B`） | S-Expression 上下文载荷 |
| **工具 Schema（35 个）** | `91,617 B` | `91,632 B` | 含 `_morphz` 字段：`27,199 B` |
| **序列化载荷合计** | **`170,264 B`** | **`170,294 B`** | 剥离 `_morphz` 后工具降至 `64,418 B` / `64,433 B` |
| **Provider `input_tokens`** | **`30,176 tok`** | **`38,303 tok`** | `gpt-6.2-sol` 逐字段：`tools=14,473`（48.0%）/ `context=9,599`（31.8%）/ `system=6,102`（20.2%）/ `user=2` |
| **`cached_input_tokens`** | `0 tok`（`0.0%`） | `11,904 tok`（`31.1%`） | `deepseek-flash` 空白首轮即命中局部前缀缓存 |
| **`uncached_input_tokens`** | `30,176 tok` | `26,399 tok` | — |
| **`output_tokens`** | `34 tok` | `152 tok`（含 `reasoning=107`） | — |
| **首字延迟 / 总耗时** | `5,018 ms` / `5,930 ms` | `1,884 ms` / `2,780 ms` | — |

### 1.2 `context` 顶层 S-Expression 分段（`gpt-6.2-sol` root `45,735 B`）

| 顶层分段 | 字节数 | 占 root 比例 | 说明 |
| :--- | ---: | ---: | :--- |
| `protocol` | **`36,188 B`** | **79.1%** | 19 个子段固定自描述协议，闲聊首轮全量挂载 |
| `kernel` | `3,747 B` | 8.2% | 14 个运行时内核状态子段 |
| `evaluate` | `2,121 B` | 4.6% | 求值入口与评估职责载荷 |
| `evaluation-environment` | `1,423 B` | 3.1% | 含 `model-selection` 与 `local-time` 长契约说明 |
| `application-format-definitions` | `1,345 B` | 2.9% | 应用输出格式定义 |
| `inbox` | `569 B` | 1.2% | 空白首轮仅 1 条输入观察 |
| `session-directory` | `273 B` | 0.6% | 会话目录元数据 |
| `evaluation-profile` | `25 B` | 0.1% | `(evaluation-profile none)` |
| `observation-state` | `19 B` | 0.0% | 空观察状态 |
| `mind` | `6 B` | 0.0% | 空 `(mind)` |

### 1.3 `protocol` 内部全部 19 个子段（合计 `36,188 B`）

| 子段名称 | 字节数 | 子段名称 | 字节数 |
| :--- | ---: | :--- | ---: |
| `context-tx-contract` | `5,572 B` | `identity-contract` | `1,197 B` |
| `response-contract` | `5,062 B` | `routing-contract` | `1,072 B` |
| `language-card` | `4,592 B` | `skill-discovery-contract` | `1,072 B` |
| `thread-scheduler-contract` | `3,720 B` | `layout-contract` | `1,061 B` |
| `objective-contract` | `2,141 B` | `session-concurrency-contract` | `668 B` |
| `reality-contract` | `2,001 B` | `tool-result-contract` | `655 B` |
| `evaluation-responsibility-contract` | `1,941 B` | `session-attention-contract` | `557 B` |
| `epistemic-contract` | `1,621 B` | `time-contract` | `452 B` |
| `session-output-contract` | `1,510 B` | `version` | `12 B` |
| `metadata-semantics` | `1,253 B` | **合计** | **`36,188 B`** |

### 1.4 `kernel` 内部全部 14 个子段（合计 `3,747 B`）

| 子段名称 | 字节数 | 子段名称 | 字节数 |
| :--- | ---: | :--- | ---: |
| `current-activation` | `1,304 B` | `cognitive-clock` | `97 B` |
| `session-working-set` | `506 B` | `active-principal` | `80 B` |
| `frame-retirement-policy` | `400 B` | `wake` | `63 B` |
| `thread-scheduler` | `390 B` | `active-session` | `27 B` |
| `context-pressure` | `321 B` | `context` | `25 B` |
| `execution-targets` | `245 B` | `in-flight-activations` | `25 B` |
| `turn-control` | `231 B` | `version` | `11 B` |

### 1.5 工具 Schema 与 `_morphz` 实测开销（35 个工具）

- 工具 Schema 总字节：`gpt-6.2-sol` 为 **`91,617 B`**（占总序列化字节 **53.8%**，实测 **`14,473 tok`**），`deepseek-flash` 为 **`91,632 B`**。
- 剥离 `_morphz` 字段后，工具 Schema 体积降至 **`64,418 B`**（`deepseek-flash` 为 `64,433 B`）。
- 仅 `_morphz` 在 35 个工具 Schema 中重复注入的纯开销为精确的 **`27,199 B`**（占全部工具定义字节的 **29.7%**）。

Top-12 体积最大工具（`gpt-6.2-sol` 基线实测）：

| 工具名 | `json_bytes` | `description_bytes` | 工具名 | `json_bytes` | `description_bytes` |
| :--- | ---: | ---: | :--- | ---: | ---: |
| `schedule_tx` | `10,941 B` | `1,992 B` | `read` | `3,405 B` | `573 B` |
| `context_tx` | `5,808 B` | `4,461 B` | `objective_create` | `3,253 B` | `564 B` |
| `exec` | `5,661 B` | `1,145 B` | `transfer` | `3,252 B` | `372 B` |
| `recall` | `4,355 B` | `1,039 B` | `delegate` | `3,156 B` | `1,106 B` |
| `objective_update` | `3,868 B` | `845 B` | `terminal` | `2,734 B` | `938 B` |
| `resolve_target` | `3,669 B` | `628 B` | `request_user_input` | `2,516 B` | `824 B` |

---

## 2. 五场景生产 `MorphzRuntime` Live 基线对比（`v0_3_context_baseline_eval`）

5 个场景覆盖空首轮闲聊（`S1`）、跨轮记忆写入与召回（`S2`）、工作区读取与编辑闭环（`S3`，开启 `AnnotationProtocol::On`）、多 Principal 隐私隔离（`S4`）以及完成工作流后的纯闲聊（`S5`）。**两个主力模型均 5/5 场景全通（`passed = true`）。**

### 2.1 分场景汇总对照

| 场景 | 指标 | `gpt-6.2-sol` | `deepseek-flash` |
| :--- | :--- | :--- | :--- |
| **`S1_blank_chat`** | 通过 / Attempts / Tools | `PASS` / `1` / `0` | `PASS` / `1` / `0` |
|  | Input / Cached / Hit% / Output | `30,176` / `0` / `0.0%` / `34` | `38,303` / `11,904` / `31.1%` / `152` |
| **`S2_memory_two_turn`** | 通过 / Attempts / Tools（`_morphz`） | `PASS` / `3` / `1`（`context_tx`, `0/1`） | `PASS` / `3` / `1`（`context_tx`, `0/1`） |
|  | Turn 1（in / cached / hit% / out） | `60,860` / `40,960` / `67.3%` / `137` | `77,198` / `71,424` / `92.5%` / `668` |
|  | Turn 2（in / cached / hit% / out） | `31,120` / `20,480` / `65.8%` / `29` | `39,411` / `36,096` / `91.6%` / `143` |
|  | 合计（in / cached / hit% / out） | `91,980` / `61,440` / `66.8%` / `166` | `116,609` / `107,520` / `92.2%` / `811` |
| **`S3_workspace_read_and_edit`** | 通过 / Attempts / Tools（`_morphz`） | `PASS` / `5` / `3`（`read,edit,read`, **`3/3`**） | `PASS` / `5` / `3`（`read,edit,read`, **`3/3`**） |
|  | Turn 1 read（in / cached / hit% / out） | `62,495` / `40,960` / `65.5%` / `94` | `78,826` / `71,424` / `90.6%` / `244` |
|  | Turn 2 edit（in / cached / hit% / out） | `98,242` / `61,440` / `62.5%` / `317` | `123,196` / `110,080` / `89.4%` / `748` |
|  | 合计（in / cached / hit% / out） | `160,737` / `102,400` / `63.7%` / `411` | `202,022` / `181,504` / `89.8%` / `992` |
| **`S4_principal_isolation`** | 通过 / Attempts / Tools（`_morphz`） | `PASS` / `3` / `1`（`context_tx`, `0/1`） | `PASS` / `3` / `1`（`context_tx`, `1/1`） |
|  | Alice Turn 1（in / cached / hit% / out） | `61,049` / `40,960` / `67.1%` / `135` | `77,224` / `71,424` / `92.5%` / `450` |
|  | Bob Turn 1（in / cached / hit% / out） | `31,253` / `20,480` / `65.5%` / `6` | `39,340` / `36,096` / `91.8%` / `144` |
|  | 合计（in / cached / hit% / out） | `92,302` / `61,440` / `66.6%` / `141` | `116,564` / `107,520` / `92.2%` / `594` |
| **`S5_pure_chat_after_work`** | 通过 / Attempts / Tools | `PASS` / `1` / `0` | `PASS` / `1` / `0` |
|  | Input / Cached / Hit% / Output | `33,598` / `20,480` / `60.9%` / `82` | `41,893` / `36,992` / `88.3%` / `99` |
|  | 单轮延迟（TTFT / Total） | `3,175 ms` / `5,033 ms` | `887 ms` / `1,560 ms` |

### 2.2 关键实证发现

1. **`gpt-6.2-sol` 短程会话停留在 `20,480 tok` 缓存平台（与历史实测机制一致）**：
   - 在 `S2`–`S5`（每个场景仅 `1–5` 次调用）的 12 次后续请求中，`gpt-6.2-sol` 的单次 `cached_input_tokens` **恒定停在 `20,480 tok`**，未缓存输入随上下文增长从 `9,721 tok` 持续攀升至 `13,118 tok`。
   - 经 Responses API 原生 `attribution` 明细证实：`20,480 tok` = `tools`（`14,473/14,473`）+ `system`（`6,007/6,102`）；而整条每轮重构的 `context` 消息（`9,624–13,021 tok`）在短程实验内尚未触发消息内深层缓存（`cached_tokens = 0`）。
   - 对照 2026-08-29/30 历史测算资料（[morphz_provider_portable_prompt_cache_boundaries_v1.md](./morphz_provider_portable_prompt_cache_boundaries_v1.md)、[prompt_cache_nine_model_default_context_20260830.md](./research/paper_evaluation/prompt_cache_nine_model_default_context_20260830.md)、[PREFIX_CACHE_ANALYSIS.md](./research/paper_evaluation/artifacts/me08_current_runtime_d6e6d80_all89_20260828/PREFIX_CACHE_ANALYSIS.md)、[CACHE_ANALYSIS.md](./research/paper_evaluation/artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/CACHE_ANALYSIS.md)），这并非该系列模型“无法做单消息前缀缓存”（12 万字符单 block synthetic probe 曾跑出 `98.79%`），而是 OpenAI Responses 隐式缓存的既知特性：
     - **消息粒度命中最快、最稳**：如本次 `tools` + `system` 在第 2 次请求即刻满额命中，以及历史 `Structured ContextDelta`（只追加不可变增量 block/消息边界）可将单题热路径直接拉升至 `92.93%`（ME-08 89 题总体命中 `86.27%`、未缓存输入 **↓ 81.27%**）；
     - **单条持续改写的 `context` 消息建立缓存更慢**：在 1–5 轮短任务中容易停在静态消息/前缀边界平台（历史真题 GPT 单 block 为 `11,776` / `12,800 tok`，本次为 `20,480 tok`）。
   - **对 Phase 1/2 的直接启示**：在日常大量 `1–5` 轮短交互中，**不能寄望单消息内部慢热缓存替 `protocol`（`36,188 B`）兜底**；直接在 Phase 1/2 将静态契约剥离至完全不变的前置稳定消息/区，并对 `protocol` / `_morphz` 做物理瘦身，才能从第 2 轮起就立竿见影地消减未缓存 token。
2. **`deepseek-flash` 的缓存特征与 `_morphz` 合规差异**：
   - `deepseek-flash` 的前缀缓存粒度更细，`S2`–`S5` 单次缓存命中由 `35,584 tok` 随对话递进到 `37,376 tok`，稳态命中率达 **`88.3%–92.5%`**；但绝对输入体量仍高达 **`38.3k–41.9k tok/request`**。
   - 在开启 `AnnotationProtocol::On` 的 `S3` 中，双模型均 **`3/3`（100%）** 正确填写了 `_morphz`；在 `AnnotationProtocol::Off` 的 `S4` 中，`gpt-6.2-sol` 省略了 `_morphz`（`0/1`），而 `deepseek-flash` 依然输出了 `_morphz`（`1/1`），反映当前即使关闭标注要求，工具 Schema 仍会诱导部分模型消耗额外输出 token。
3. **Work 后纯闲聊（`S5`）的“沉重底座”成本量化**：
   - 完成工作区读写后回到纯闲聊，单句响应仍需携带 **`33,598 tok`（`13,118 uncached`）**（`gpt-6.2-sol`）或 **`41,893 tok`（`4,901 uncached`）**（`deepseek-flash`）与全量 35 个工具。这为 Phase 3（`Chat ↔ Work` 自动姿态切换与平滑回落）提供了直接的“回落前基准线”。

---

## 3. 专项基线套件结果

### 3.1 `context_prefix_cache_eval`（`--history-chars 60000 --observations 160`）

两组布局臂（`legacy` 历史布局对照 vs `inbox-first` 生产布局）各自发送了 8 个请求（均正常返回 `"OK"`），结构前缀匹配率（`structural_prefix_ratio`）如下：

| 步骤（scenario） | `legacy` 结构前缀比 | `inbox-first` 结构前缀比 | 说明 |
| :--- | ---: | ---: | :--- |
| `warm` | `0.0000` | `0.0000` | 冷启预热（94,357 / 94,428 chars） |
| `append-one` | `0.3509` | **`0.9941`** | 追加 1 条观察 |
| `append-two` | `0.3505` | **`0.9941`** | 追加 1 条观察 |
| `mind-revision` | `0.3495` | **`0.9964`** | Mind 修订 |
| `retire-oldest-quarter` | `0.4180` | `0.4158` | 淘汰最老 1/4 历史观察（主动破前缀） |
| `append-after-retire-one` | `0.4175` | **`0.9929`** | 淘汰后重新稳态追加 |
| `append-after-retire-two` | `0.4170` | **`0.9929`** | 同上 |
| `append-after-retire-three` | `0.4165` | **`0.9929`** | 同上 |

> [!NOTE]
> **评测可观测性记录**：两份 `prefix_cache/report.json` 中 Provider 实测 `input_tokens` 均记录为 `null`（摘要 `input_tokens: 0`）。定位原因：`context_prefix_cache_eval` 调用 `client.create_completion_measured_stream(...)`，而 [routing.rs](../morphz/src/provider/routing.rs) 中的 `RoutingModelClient` 仅实现了 `create_completion_bound_stream_with_options`（行 2258）与 `create_completion_measured`，未覆盖 `create_completion_measured_stream`，因此回落到 [llm.rs](../morphz/src/llm.rs#L1294-L1325) 的 trait 默认方法（走非流式分支且不发送 `ModelStreamEvent::Usage`）。Phase 0 按约定不修改 `morphz/` 源码，该问题将在 Phase 1 验证前（或同步独立修复）补齐 `RoutingModelClient::create_completion_measured_stream` 的原生流式转发，以恢复 `context_prefix_cache_eval` 的真实 token 账单输出。

### 3.2 `yao_program_eval`（`--reps 1`，4 项任务）

| 任务 | 衡量维度 | `gpt-6.2-sol` | `deepseek-flash` |
| :--- | :--- | :---: | :---: |
| `todo-fanout` | `answer_correct` / `eval_adoption` / `success` | `1` / `0` / `0`（直接工具 1 次） | `1` / `0` / `0`（直接工具 1 次） |
| `pointer-chase` | `answer_correct` / `eval_adoption` / `success` | `1` / `0` / `0`（直接工具 2 次） | `1` / `0` / `0`（直接工具 3 次） |
| `infer-classify` | `answer_correct` / `eval_adoption` / `success` | `1` / `0` / `0`（直接工具 3 次） | `1` / `0` / `0`（直接工具 5 次） |
| `declared-tools` | `answer_correct` / `eval_adoption` / `success` | `1` / `0` / `0`（直接工具 2 次） | `1` / `0` / `0`（直接工具 2 次） |

- 两模型在全量提示词基线下，对 4 项任务的最终答案全部正确（`4/4`），但面对“尽量少次完成/工具描述提示”时均选择了直接原子工具循环，未主动采用 `eval` S-Expression 批处理（`eval_adoption = 0/4`）。这为后续 Phase 2 按需/条件挂载 `language-card`（`4,592 B`）提供了明确的能力基线参照：**`answer_correct` 必须继续保持 `4/4`，不得退化**。

---

## 4. Phase 0 对 Phase 1–3 优化空间的验证结论

1. **Phase 1 确定性红利被精准坐实**：
   - 压缩 34/35 份工具中的重复 `_morphz` Schema 描述即可物理削减 **`27,199 B`**（在 `gpt-6.2-sol` 占工具体量的 **29.7%**，约 `4.3k` tok）。
   - 将静态契约从动态 `context` 消息前置剥离至完全不变的前置稳定消息/区，可立即缓解 `gpt-6.2-sol` 短会话下动态 `context` 消息停留在 `20,480 tok` 缓存平台的问题（使其直接按消息粒度即时命中）；同时修复 `RoutingModelClient::create_completion_measured_stream` 可恢复 `context_prefix_cache_eval` 的真实 Provider token 观测。
2. **Phase 2 主重构底座明确**：
   - 空白首轮仅 `protocol`（`36,188 B`）+ `system`（`32,717 B`）即占 **`68.9 KB`**，通过单一权威来源去重与条件挂载 `language-card`（`4,592 B`）等按需段，是达成 `Work` 态首轮 ↓ **≥ 50%** 的核心抓手。
3. **Phase 3 `Chat ↔ Work` 目标清晰**：
   - 将 `S1_blank_chat`（`30,176` / `38,303` tok）与 `S5_pure_chat_after_work`（`33,598` / `41,893` tok）压降到基线的 **≤ 15%**（即 **≤ 4,500–5,700 tok**）具备充裕的物理空间。
