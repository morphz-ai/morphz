# Morphz v0.3 Phase 1 阶段报告（2026-12-08）

> 状态：**已完成并通过离线 + 双主力模型 Live 验收**<br>
> 对应设计文档：[morphz_v0_3_context_prompt_and_posture_design_v1.md](./morphz_v0_3_context_prompt_and_posture_design_v1.md)<br>
> 基线对照：[morphz_v0_3_phase0_baseline_2026-12-08.md](./morphz_v0_3_phase0_baseline_2026-12-08.md)

---

## 1. 本阶段落地改动（`1A`–`1D`）

1. **1A · `_morphz` 工具 Schema 压缩**（[native.rs](../morphz/src/session_io/native.rs#L141-L146)、[native_tests.rs](../morphz/src/session_io/native_tests.rs#L1035-L1052)）
   - 将每个工具中重复注入 34/35 遍的完整嵌套 JSON Schema + 347 字描述替换为紧凑对象声明（`182 B`），保留完整字段名提示与 `omit when disabled` 约束。
   - 未触动 `crate::response_annotations::annotation_schema()` 与 Runtime `project_annotations()` 校验，`tools_sha256` 在 `annotations_enabled = true / false` 下保持逐字节一致。
2. **1B · 动态尾静态契约剥离至前置协议区**（[render.rs](../morphz/src/orchestrator/context/render.rs)、[transactions_and_rebase.rs](../morphz/src/orchestrator/context/tests/transactions_and_rebase.rs)）
   - 从 `kernel.current-activation` 移除 `responsibility`、`shared-state-boundary`、`progress-query` 三段静态散文，收归 `protocol.evaluation-responsibility-contract`。
   - 将 `kernel.frame-retirement-policy` 中的 7 条静态策略字段迁入 `protocol.context-tx-contract.frame-retirement-policy`，`kernel` 中仅保留 `clock` 与运行时配置的 `cooling-ticks`。
   - 移除 `evaluation-environment.model-selection.contract` 与 `local-time.contract`；前者收归 `protocol.model-selection-contract`，后者已在 `protocol.time-contract` 唯一表达。
   - 将 `evaluate` 的 `instruction` / `tool-gate` / `terminal`（普通对话、`internal-infer`、`delivery`）收紧为 1–2 句近端锚点（保留 `identity-boundary` 与 `OBJECTIVE_CONTINUATION_INSTRUCTION` 原文不变）。
3. **1C · Anthropic 4 断点槽位规划 + 大 `Mind` 候选断点**
   - [wire_codecs.rs](../morphz/src/provider/wire_codecs.rs#L551-L559)、[conformance.rs](../morphz/src/provider/conformance.rs#L785-L845)：当 `system` 与 `tools` 同时存在时，仅在 `system` 结尾放置 1 个断点覆盖 `tools + system`（按 Anthropic `tools → system → messages` 求值序），为 `messages` 释放 `+1` 个可用断点槽（`anthropic_message_cache_slots` 增至 3）。
   - [prompts.rs](../morphz/src/orchestrator/orchestrator/prompts.rs#L565-L725)、[errors_and_cache.rs](../morphz/src/provider/errors_and_cache.rs#L880-L945)、[protocol_client.rs](../morphz/src/provider/protocol_client.rs#L250-L260)：当 `(mind ...)` 序列化长度 `>= 1,024 B` 时自动切分为候选断点段；`plan_incremental_cache_boundaries()` 优先保留 `inbox_end` 与命中的历史 `inbox` 锚点，在剩余预算内为 `mind` 结尾加断点且不挤占历史 `inbox` 锚点。
4. **1D · 补齐 `RoutedClient::create_completion_measured_stream`**（[routing.rs](../morphz/src/provider/routing.rs#L2240-L2259)）
   - 补齐 `RoutingModelClient` 缺失的 `create_completion_measured_stream` 控制面流式转发，保留 `agent_binding_store` 隔离校验，恢复 `context_prefix_cache_eval` 的真实 Provider Token 与 Cache 统计。

---

## 2. 自动化测试与离线门禁结果

| 检查项 | 命令 / 路径 | 实测结果 |
| :--- | :--- | :--- |
| 源码语言门禁 | `bash scripts/check-source-language.sh` | **通过**（退出码 `0`） |
| 全量 `morphz` 单元测试 | `cargo test -p morphz --lib` | **`1,867 passed; 0 failed; 23 ignored`** |
| 离线表示门禁 | `./target/debug/me02_representation_eval no-model-gate` | **通过**（6 tasks，6/6 门禁 `true`，`ready_for_real_pilot: true`） |

---

## 3. Phase 0 vs Phase 1 Live 实测对比（`gpt-6.2-sol` & `deepseek-flash`）

原始评测输出目录：在本次评测的本地归档中（未随仓库发布）

### 3.1 空白首轮（`S1_blank_chat` `"你好"`）字节与 Token 解剖对比

| 指标 | 模型 | Phase 0（`10c740ac`） | Phase 1 | 变化 |
| :--- | :--- | ---: | ---: | ---: |
| `tools` 35 个总字节 | `gpt-6.2-sol` | `91,617 B` | **`71,387 B`** | **`-20,230 B`（-22.1%）** |
| `tools` `_morphz` 纯开销 | 双方共性 | `27,199 B` | **`6,969 B`** | **`-20,230 B`（-74.4%）** |
| `context.evaluate` | `gpt-6.2-sol` | `2,121 B` | **`1,275 B`** | **`-846 B`（-39.9%）** |
| `context.evaluation-environment` | `gpt-6.2-sol` | `1,423 B` | **`746 B`** | **`-677 B`（-47.6%）** |
| `context.kernel` | `gpt-6.2-sol` | `3,747 B` | **`2,798 B`** | **`-949 B`（-25.3%）** |
| 动态尾 3 段合计 | `gpt-6.2-sol` | `7,291 B` | **`4,819 B`** | **`-2,472 B`（-33.9%）** |
| `context.protocol`（承接静态条款） | 双方共性 | `36,188 B` | `37,598 B` | `+1,410 B`（待 Phase 2 去重瘦身） |
| `context` 根净体积 | `gpt-6.2-sol` | `45,735 B` | **`44,673 B`** | `-1,062 B` |
| **首轮 `tools` 实测 Token** | `gpt-6.2-sol` `attribution` | `14,473 tok` | **`12,637 tok`** | **`-1,836 tok`（-12.7%）** |
| **首轮 `context` 实测 Token** | `gpt-6.2-sol` `attribution` | `9,599 tok` | **`9,404 tok`** | `-195 tok` |
| **首轮 Provider 总 `input_tokens`** | **`gpt-6.2-sol`** | `30,176 tok` | **`28,145 tok`** | **`-2,031 tok`（-6.7%）** |
| **首轮 Provider 总 `input_tokens`** | **`deepseek-flash`** | `38,303 tok` | **`33,160 tok`** | **`-5,143 tok`（-13.4%）** |

### 3.2 五场景生产 `MorphzRuntime` Live 对比（`v0_3_context_baseline_eval`）

| 场景 | 模型 | Phase 0 `passed` / `_morphz` / `in_tok` / `cached` | Phase 1 `passed` / `_morphz` / `in_tok` / `cached` | 变化 |
| :--- | :--- | :--- | :--- | :--- |
| **`S1_blank_chat`** | `gpt-6.2-sol` | `PASS` / `0/0` / `30,176` / `0` | `PASS` / `0/0` / **`28,145`** / `0` | **`-2,031 tok`**（-6.7%） |
|  | `deepseek-flash` | `PASS` / `0/0` / `38,303` / `11,904` | `PASS` / `0/0` / **`33,160`** / `6,400` | **`-5,143 tok`**（-13.4%） |
| **`S2_memory_two_turn`** | `gpt-6.2-sol` | `PASS` / `0/1` / `91,980` / `61,440` | `PASS` / `0/1` / **`85,964`** / `55,296` | **`-6,016 tok`**（-6.5%） |
|  | `deepseek-flash` | `PASS` / `0/1` / `116,609` / `107,520` | `PASS` / `0/1` / **`101,399`** / `93,568` | **`-15,210 tok`**（-13.0%） |
| **`S3_workspace_read_and_edit`** | `gpt-6.2-sol` | `PASS` / **`3/3`** / `160,737` / `102,400` | `PASS` / **`3/3`** / **`150,690`** / `73,728` | **`-10,047 tok`**（-6.3%，合规仍 **3/3**） |
|  | `deepseek-flash` | `PASS` / **`3/3`** / `202,022` / `181,504` | `PASS` / **`3/3`** / **`175,904`** / `157,952` | **`-26,118 tok`**（-12.9%，合规仍 **3/3**） |
| **`S4_principal_isolation`** | `gpt-6.2-sol` | `PASS` / `0/1` / `92,302` / `61,440` | `PASS` / `0/1` / **`86,184`** / `55,296` | **`-6,118 tok`**（-6.6%） |
|  | `deepseek-flash` | `PASS` / `1/1` / `116,564` / `107,520` | `PASS` / `1/1` / **`101,416`** / `93,568` | **`-15,148 tok`**（-13.0%） |
| **`S5_pure_chat_after_work`** | `gpt-6.2-sol` | `PASS` / `0/0` / `33,598` / `20,480` | `PASS` / `0/0` / **`31,576`** / `18,432` | **`-2,022 tok`**（-6.0%） |
|  | `deepseek-flash` | `PASS` / `0/0` / `41,893` / `36,992` | `PASS` / `0/0` / **`36,538`** / `32,128` | **`-5,355 tok`**（-12.8%） |
| **五场景合计** | `gpt-6.2-sol` | `5/5` / `408,793 in` / `245,760 cached` | **`5/5` / `382,559 in` / `202,752 cached`** | **`-26,234 tok`（-6.4%）** |
|  | `deepseek-flash` | `5/5` / `515,391 in` / `445,440 cached`（`69,951` uncached） | **`5/5` / `448,417 in` / `383,616 cached`（`64,801` uncached）** | **总输入 `-66,974 tok`（-13.0%），未缓存 `-5,150 tok`（-7.4%）** |

> [!NOTE]
> `gpt-6.2-sol` 场景累计 `uncached` 为 `179,807` vs Phase 0 `163,033`，系因 `S3_workspace_read_and_edit` 首次 `turn_1_read` call#0 发生了 `1` 次冷启动未缓存（`28,955` uncached，随后的第 2–5 次请求全部稳定命中 `18,432` 平台，该平台随 `tools` 瘦身由 `20,480` 同步下降至 `18,432`）。

### 3.3 `context_prefix_cache_eval` 可观测性恢复与干净冷启对照结果（Workstream 1D + `run_id` 隔离）

Phase 0 中因 `RoutedClient` 未实现 `create_completion_measured_stream` 导致 `input_tokens` 全部为 `null`。Phase 1（1D）补齐流式 Usage 转发后已能完整采集真实账单；同时发现原 `context_prefix_cache_eval` 每次生成的请求逐字节相同（导致短时间内复跑命中 43 分钟前 Phase 0 残留缓存），已顺手为 [context_prefix_cache_eval.rs](../morphz-evals/src/context_prefix_cache_eval.rs) 补齐按运行批次 + 布局臂隔离的 `run_id` nonce。隔离后的干净冷启实测结果如下：

| 模型 | 布局臂 | 实测总 `input_tokens` | `cached_input_tokens` | `uncached_input_tokens` | 实测缓存命中率 | 加权成本 (`weighted_token_cost`) | 结构前缀比（稳态） |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `gpt-6.2-sol` | `legacy` | `285,790` | `18,048` | `267,742` | `6.32%` | `269,686.8` | `0.3495–0.4175` |
| `gpt-6.2-sol` | `inbox-first` | `285,909` | `36,096` | `249,813` | **`12.62%`** | **`253,562.6`** | **`0.9929–0.9964`** |
| `deepseek-flash` | `legacy` | `216,083` | `43,776` | `172,307` | `20.26%` | `177,696.6` | `0.3495–0.4175` |
| `deepseek-flash` | `inbox-first` | `216,202` | `192,512` | `23,690` | **`89.04%`** | **`45,065.2`**（**↓ 74.6%**） | **`0.9929–0.9964`** |

- **`deepseek-flash`**：冷启 `warm` 仅命中 `system` 前缀 `6,144 tok`，第 2 步起 `inbox-first` 立即冲到 **`98.92%–99.28%`**（`34,560–34,688 / 34,939`），`retire-oldest-quarter` 主动重建前缀后再次恢复到 **`98.62%–98.86%`**，总加权成本较 `legacy` 对照组下降 **74.6%**。
- **`gpt-6.2-sol`**：在干净冷启 8 步连续单消息测试下，`legacy` 真实命中率为 `6.32%`，`inbox-first` 为 `12.62%`（每次主要命中 `6,016 tok` 系统前缀），再次印证了 OpenAI Responses 单条持续变化消息在短程突发调用下的慢热/按消息块缓存特性。

---

## 4. 下一步进入 Phase 2 的衔接结论

Phase 1 已在不改变任何语义前提下安全拿齐外围红利（`tools` `_morphz` ↓ 74.4%、动态尾 3 段 ↓ 33.9%、`deepseek-flash` 总输入直接 ↓ 13.0%、双模型 `S1–S5` 5/5 与 `S3` `_morphz` 3/3 全部稳守）。当前首轮最大体积已集中在尚未重构的两大块：
- `system` Prompt：`32,717 B`
- `context.protocol`：`37,598 B`（与 System Prompt 存在 3–5 重规则重复，且空白闲聊也无条件挂载 4,592 B `yao::LANGUAGE_CARD`）

这正是 **Phase 2（课题一主重构：S-Expr 提示词 + `protocol` 单一真相源 + 投影精简）** 的精确主战场。
