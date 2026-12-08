# Morphz v0.3 Phase 4A 无损工具 Schema 结构压缩评测报告（2026-12-08）

> 状态：**已完成（双模型 `v0_3_context_baseline_eval` 5/5 全通；`Work` 35 工具 `7,875 → 5,543 tok` 再降 29.6%，较 Phase 0 累计 ↓ 61.7%）**<br>
> 对应设计文档：[morphz_v0_3_context_prompt_and_posture_design_v1.md](./morphz_v0_3_context_prompt_and_posture_design_v1.md)<br>
> 前序报告：[morphz_v0_3_phase0_baseline_2026-12-08.md](./morphz_v0_3_phase0_baseline_2026-12-08.md) / [morphz_v0_3_phase2_report_2026-12-08.md](./morphz_v0_3_phase2_report_2026-12-08.md) / [morphz_v0_3_phase3_report_2026-12-08.md](./morphz_v0_3_phase3_report_2026-12-08.md)

---

## 0. Phase 4A（Layer A）门禁总览

| 门禁指标 | Phase 2 / 3基线 | **Phase 4A 实测（`gpt-6.2-sol` / `deepseek-flash`）** | 变化幅度（较 Phase 2 / 较 Phase 0） | 是否通过 |
| :--- | ---: | :--- | :---: | :---: |
| **`Work` 态 35 工具 JSON 字节** | `44,263 B` / `44,278 B` | **`30,156 B`** / **`30,165 B`** | **↓ 31.9% / ↓ 67.1%** | **PASS** |
| — 工具本体 / `_morphz` 注解开销 | `37,294 B` / `6,969 B` | **`28,083 B`** / **`2,073 B`**（DeepSeek 本体 `28,092 B`） | 本体 ↓ 24.7% / `_morphz` **↓ 70.3%** | **PASS** |
| **`Work` 态 35 工具实测 Tokens** | `7,875 tok` | **`5,543 tok`**（`-2,332 tok`） | **↓ 29.6% / ↓ 61.7%** | **PASS** |
| **`Work` 态 `system + tools` 静态总和** | `10,024 tok` | **`7,711 tok`**（`system`: `10,823 → 10,908 B` / `2,149 → 2,168 tok`） | **净省 `2,313 tok`（↓ 23.1%）** | **PASS** |
| **`Chat` 态 4 工具载荷（字节 / Tokens）** | `4,610 B` / `1,161 tok` | **`3,655 B`（本体 `3,472` + `_morphz` `183`） / `984 tok`** | **↓ 20.7% B / ↓ 15.2% tok** | **PASS** |
| **`S1_blank_chat` 首轮总输入** | `3,817` / `4,272 tok` | **`3,634`** / **`4,058 tok`** | 较 Phase 0 **↓ 88.0% / ↓ 89.4%** | **PASS** |
| **五场景 Runtime Eval（`S1`–`S5`）** | `5/5 PASS` | **`5/5 PASS`（`gpt-6.2-sol` & `deepseek-flash`）** | 全数通过 | **PASS** |
| **`S3` 非控制工作调用 `_morphz` 合规率** | `100%` | `gpt-6.2-sol` **`3/3`（100%）**；`deepseek-flash` **`6/6`（100%）** | 无退化 | **PASS** |
| **离线全量门禁** | — | `check-source-language.sh` `0`；`morphz --lib` **`1868 passed / 0 failed / 23 ignored`**；`morphz-evals` **`110+2 passed / 0 failed`** | Gemini/Antigravity 投影与契约全绿 | **PASS** |

> 归档数据目录：在本次评测的本地归档中（未随仓库发布）（`gpt/baseline_report.json` 与 `ds/baseline_report.json`）。

---

## 1. Phase 4A（Layer A）四项无损压缩改动

严格遵守 **不删减工具（保留全部 35 个 Work / 4 个 Chat 工具）、不改动参数名/类型/`enum`/数值范围/正则/`default`/`additionalProperties`、不削弱 Rust 运行时 `serde` 与 CAS/权限校验** 的前提，从四处结构性膨胀源入手：

1. **拍平 `oneOf` 重复展开**：
   - [schedule_tx.rs](../morphz/src/tool/schedule_tx.rs#L838-L937)：将 `operations.items` 的 8 分支 `oneOf`（原先嵌入 4 份 `reasoning_effort_schema` 与 2 份 `schedule_objective_binding_schema`）及 `schedule_objective_binding_schema()` 的 3 分支 `oneOf` 拍平为单层 tagged-union object，保留全部 8 个 `op` 枚举与所有字段约束；
   - [steering.rs](../morphz/src/steering.rs#L279-L291)：将 `input_destination` 的 2 分支 `oneOf` 拍平为单层 tagged-union object。
2. **去重 34 处 `_morphz` 描述**：
   - 将 `{intent?, execution?: {title?, progress?, result?}, observations?: [{ref, result}]}` 摘要统一收口至系统级唯一真相源 [session_io/response.rs](../morphz/src/session_io/response.rs#L12)（`system_prompt` 仅增加 `+85 B / +19 tok`）；
   - 将 [session_io/native.rs](../morphz/src/session_io/native.rs#L141-L146) 的 `step_schema()` 缩为 `"Display metadata"`，在 34 个工具上合计省去 `4,896 B`（`_morphz` 注解开销 `6,969 B → 2,073 B`），同时保持 annotations 开/关时工具定义逐字节一致；同步将 [native_tests.rs](../morphz/src/session_io/native_tests.rs#L1041) 紧凑上限断言收紧为 `<= 80`。
3. **去重跨工具注入与公共枚举**：
   - 收紧 [tool/core.rs](../morphz/src/tool/core.rs#L538-L543) 注入到 9 个物理工具的 `target` 描述与 [tasks_and_discovery.rs](../morphz/src/tool/tasks_and_discovery.rs#L804) 的 `list_secrets.target`；
   - 移除 [model_selection.rs](../morphz/src/model_selection.rs#L118-L123) `reasoning_effort_schema()` 的冗余 `description`。
4. **清除自解释字段的冗余参数级文案**：
   - 精简 [filesystem.rs](../morphz/src/tool/filesystem.rs)、[exec.rs](../morphz/src/tool/exec.rs)、[context_tools.rs](../morphz/src/context_tools.rs)、[dispatcher_and_tools.rs](../morphz/src/execution_target/dispatcher_and_tools.rs)、[artifact.rs](../morphz/src/artifact.rs)、[objective.rs](../morphz/src/objective.rs)、[tasks_and_discovery.rs](../morphz/src/tool/tasks_and_discovery.rs)、[core.rs](../morphz/src/tool/core.rs)、[user_input.rs](../morphz/src/user_input.rs)、[harness_tool.rs](../morphz/src/harness_tool.rs)、[messaging.rs](../morphz/src/tool/messaging.rs)、[terminal_and_cache.rs](../morphz/src/orchestrator/orchestrator/terminal_and_cache.rs) 与 [context/types.rs](../morphz/src/orchestrator/context/types.rs#L180-L182)。

---

## 2. Top-10 工具体积三阶段演进（`gpt-6.2-sol`）

| 工具名 | Phase 0 基线 | Phase 2 压缩后 | **Phase 4A（Layer A）** | 较 Phase 2 降幅 | 较 Phase 0 降幅 |
| :--- | ---: | ---: | ---: | :---: | :---: |
| `schedule_tx` | `10,941 B` | `6,488 B` | **`3,084 B`** | **↓ 52.5%** | **↓ 71.8%** |
| `exec` | `5,661 B` | `2,521 B` | **`1,781 B`** | **↓ 29.4%** | **↓ 68.5%** |
| `objective_update` | `3,868 B` | `2,002 B` | **`1,552 B`** | **↓ 22.5%** | **↓ 59.9%** |
| `recall` | `4,355 B` | `2,005 B` | **`1,495 B`** | **↓ 25.4%** | **↓ 65.7%** |
| `resolve_target` | `3,669 B` | `1,854 B` | **`1,456 B`** | **↓ 21.5%** | **↓ 60.3%** |
| `transfer` | `3,252 B` | `1,946 B` | **`1,407 B`** | **↓ 27.7%** | **↓ 56.7%** |
| `terminal` | `2,734 B` | `1,549 B` | **`1,202 B`** | **↓ 22.4%** | **↓ 56.0%** |
| `objective_create` | `3,253 B` | `1,582 B` | **`1,196 B`** | **↓ 24.4%** | **↓ 63.2%** |
| `read` | `3,405 B` | `1,790 B` | **`1,140 B`** | **↓ 36.3%** | **↓ 66.5%** |
| `delegate` | `3,156 B` | `1,390 B` | **`953 B`** | **↓ 31.4%** | **↓ 69.8%** |

---

## 3. 双模型 `v0_3_context_baseline_eval`（`S1`–`S5`）实测明细

| 场景 | 模型 | Phase 0 `in_tok` | Phase 3 `in_tok` | **Phase 4A `in_tok`（`cached` / `out`）** | 较 Phase 0 降幅 | 状态 |
| :--- | :--- | ---: | ---: | :--- | :---: | :---: |
| **`S1_blank_chat`** | `gpt-6.2-sol` | `30,176` | `3,817` | **`3,634`**（`0` / `35`） | **↓ 88.0%** | **PASS** |
|  | `deepseek-flash` | `38,303` | `4,272` | **`4,058`**（`768` / `77`） | **↓ 89.4%** | **PASS** |
| **`S2_memory_two_turn`** | `gpt-6.2-sol` | `91,980` | `12,723` | **`12,268`**（`0` / `154`） | **↓ 86.7%** | **PASS** |
|  | `deepseek-flash` | `116,609` | `14,379` | **`13,769`**（`8,448` / `707`） | **↓ 88.2%** | **PASS** |
| **`S3_workspace_read_and_edit`** | `gpt-6.2-sol` | `160,737` | `83,126` | **`71,467`**（`22,272` / `432`，非控制 `_morphz` **`3/3`**） | **↓ 55.5%** | **PASS** |
|  | `deepseek-flash` | `202,022` | `151,294` | **`148,673`**（`104,576` / `1,780`，非控制 `_morphz` **`6/6`**） | **↓ 26.4%** | **PASS** |
| **`S4_principal_isolation`** | `gpt-6.2-sol` | `92,302` | `12,975` | **`12,445`**（`0` / `101`） | **↓ 86.5%** | **PASS** |
|  | `deepseek-flash` | `116,564` | `20,430` | **`13,727`**（`8,320` / `703`） | **↓ 88.2%** | **PASS** |
| **`S5_pure_chat_after_work`** | `gpt-6.2-sol` | `33,598` | `17,029` | **`14,718`**（`7,424` / `75`） | **↓ 56.2%** | **PASS** |
|  | `deepseek-flash` | `41,893` | `22,740` | **`19,894`**（`14,976` / `121`） | **↓ 52.5%** | **PASS** |

---

## 4. 阶段收口结论与后续方向

1. **静态开销优化到此封板**：`Work` 态 `system + tools` 已由 Phase 0 的 `20,575 tok` 压至 **`7,711 tok`**（累计 **↓ 62.5%**），`Chat` 首轮总输入降至 **`3,634` / `4,058 tok`**（较 Phase 0 **↓ 88%–89%**）。在保持 35 个工作工具零裁剪的前提下，进一步做按场景隐藏工具（Layer B）的复杂性与误隐藏风险大于收益，本阶段止步于 Layer A。
2. **百 K 级长程任务的决定性杠杆在 Prompt Cache**：正如在 `gpt-6.2-sol` 与 `deepseek-flash` 的抓包对比中所证实，当上下文滚动至百 K 级多轮时，静态前缀差 `2K tok` 占比不到 `2%`，而能否通过 `Structured ContextDelta` 保持严格前缀追加以让 `gpt-6.2-sol` 跨过末尾检查点（将缓存命中率从 `18%` 提升到 `85%–93%`），才是决定长程成本与延迟的关键主战场。
