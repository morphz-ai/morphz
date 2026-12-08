# Morphz v0.3 Phase 3 优化评测报告（2026-12-08）

> 状态：**已完成（双模型 `chat_work_posture_eval` 6/6 与 `v0_3_context_baseline_eval` 5/5 全通；`Chat` 首轮输入较 Phase 0 实测 ↓ 87.3% / ↓ 88.8%）**<br>
> 对应设计文档：[morphz_v0_3_context_prompt_and_posture_design_v1.md](./morphz_v0_3_context_prompt_and_posture_design_v1.md)<br>
> 前序报告：[morphz_v0_3_phase0_baseline_2026-12-08.md](./morphz_v0_3_phase0_baseline_2026-12-08.md) / [morphz_v0_3_phase1_report_2026-12-08.md](./morphz_v0_3_phase1_report_2026-12-08.md) / [morphz_v0_3_phase2_report_2026-12-08.md](./morphz_v0_3_phase2_report_2026-12-08.md)

---

## 0. Phase 3 门禁总览（双模型对比）

| 门禁指标 | 验收标准 | `gpt-6.2-sol` 实测 | `deepseek-flash` 实测 | 是否通过 |
| :--- | :--- | :--- | :--- | :---: |
| **`Chat` 态 `P1_blank_hello` `input_tokens`** | 较 Phase 0 **↓ ≥ 85%**（`≤ 4,526` / `≤ 5,745`） | `30,176 → 3,833 tok`（**↓ 87.3%**） | `38,303 → 4,277 tok`（**↓ 88.8%**） | **PASS** |
| **`Chat` 态 `S1_blank_chat` `input_tokens`** | 较 Phase 0 **↓ ≥ 85%** | `30,176 → 3,817 tok`（**↓ 87.4%**） | `38,303 → 4,272 tok`（**↓ 88.8%**） | **PASS** |
| **序列化载荷（`system + context + tools`）** | 轻量化 `Chat` 原语契约（4 工具） | `170,264 B → 15,310 B`（**↓ 91.0%**） | `170,294 B → 15,325 B`（**↓ 91.0%**） | **PASS** |
| **课题二专项套件（`P1`–`P6`）** | `6/6` 全通 | **`6/6 PASS`** | **`6/6 PASS`** | **PASS** |
| **五场景 Runtime Eval（`S1`–`S5`）** | `5/5` 全通 | **`5/5 PASS`** | **`5/5 PASS`** | **PASS** |
| **`_morphz` 注解合规率（`P2` / `P5` / `P6` & `S3`）** | 升档后非控制 Work 调用 100% 带 `_morphz` | `P2` **`2/2`**、`P5` `1/1`、`P6` `1/1`、`S3` **`3/3`（100%）** | `P2` **`3/3`**、`P5` `1/1`、`P6` `1/1`、`S3` **`5/5`（100%）** | **PASS** |
| **`P6` / `S4` 多 Principal 隔离 & 跨姿态 `Mind`** | 跨 `Chat ↔ Work` 连续 + 0 串线 | **`PASS`** | **`PASS`** | **PASS** |
| **离线单测、集成与契约门禁** | `check-source-language.sh` + `attempt_loop` + `morphz-evals` + `me02` | `attempt_loop`（最终改动后）**93 passed / 0 failed**；`morphz --lib`（`morph_receipt` 增强前）**1,868 passed**；`morphz-evals` **110+2 passed**；`me02` `ready_for_real_pilot: true`；`dashboard` **324/324** | 同左 | **PASS** |

> 归档数据目录：在本次评测的本地归档中（未随仓库发布）（含 `gpt-6.2-sol/`、`deepseek-flash/` 各自的 `posture/posture_report.json` 与 `baseline/baseline_report.json`，以及 `me02_no_model_gate/`）。

---

## 1. Phase 3 实施内容与实盘联调修复

### 1.1 `Chat ↔ Work` 双姿态运行时架构（`SessionPosture`）
- **`Chat` 轻量默认姿态**：[prompts.rs](../morphz/src/orchestrator/orchestrator/prompts.rs) 为 `SemanticSexprVm` 新增精简 `Chat` System Prompt（`semantic_sexpr_vm_chat_system_prompt()`，`2,673 B`），同时只暴露 **`context_tx` / `recall` / `no_reply` / `morph`** 这 **4 个认知/姿态工具**（`4,610 B`，其中工具本体 `3,995 B`，`_morphz` 仅 `615 B`）。
- **原地无感升档（`morph` & 隐式触发）**：[attempt.rs](../morphz/src/orchestrator/orchestrator/attempt.rs) 支持模型显式调用 `morph(to="work", reason=...)`（以及直接发起未暴露工作工具时的隐式自动升档），在同一个 Activation 内热切换为完整 `Work` 姿态（`Layer 0 + Layer 1` Prompt + 完整 35 个工作工具 Schema），继续执行并回送用户最终答复，纯对话零误升档、工作请求零漏升档。
- **滞回与闲置双重平滑回落（`Hysteresis + Idle TTL`）**：工作后的紧邻热追问在 `K = 1` 时保持 `Work` 避免反复升档抖动；连续 `K = 2` 轮纯 `Chat` 交互触发 `pure_chat_hysteresis` 回落，或超过闲置阈值触发 `idle_ttl` 自动回到 `Chat`。
- **执行线程升格与事件审计**：每次姿态切换持久化 `runtime/session_posture_changed` 事件（记录 `from` / `to` / `trigger` / `reason` / `morph_count`）；工作分支完成 `chat/tool_output` 时持久化推进为 `ThreadKind::Execution`。

### 1.2 Dashboard 联合可观测性与交互修复
- **姿态切换卡片与实时流合并**：[App.tsx](../dashboard/src/App.tsx) 与 [presentation.ts](../dashboard/src/app/presentation.ts) 将 `runtime/session_posture_changed` 纳入实时流收敛与渲染体系，修复 `Chat -> Work` `morph` 过程中出现双并发流卡片的问题。
- **底部 `≈` Token 估算实时刷新**：通过 `selectActiveContextPressure` 优先选取最新的 `contextOverview.pressure`，解决旧的 `contextView.pressure` 遮蔽实时 Token 统计、必须切换页面才刷新的问题。
- **`morph -> exec` 执行线程定位修复**：[plan_and_tools.rs](../morphz/src/orchestrator/orchestrator/plan_and_tools.rs) 与 [attempt.rs](../morphz/src/orchestrator/orchestrator/attempt.rs) 为 `chat/tool_output` 补充精确 `assistant_call_event_id` 与 `model_attempt_id` 索引路由，保证经由 `morph` 升档及重试后的工作分支稳定推进 `ThreadKind::Execution`。
- **紧接 `morph` 后首个工作工具 `_morphz` 合规增强（Live Eval 发现并闭环）**：在 `deepseek-flash` 首轮实测 `P2` 中，模型从 `Chat` 升档为 `Work` 后紧邻的第一个 `read` 调用（`call=1`）曾遗漏 `_morphz`，随后的 `edit`（`call=2`）才补齐（`with=1 without=1`）。分析原因为热切换前 `Chat` Prompt 故意不带 `annotation-receipt-contract`，而原 `morph` 工具回执仅返回最小状态 JSON。通过在 [attempt.rs](../morphz/src/orchestrator/orchestrator/attempt.rs#L2962-L2996) 的 `morph` 回执与隐式升档提示中按 `response_annotations` 开关动态补充 `_morphz` 启用说明（**对 `Chat` 首轮及稳态 `Work` 零额外字节开销**），重跑后 `deepseek-flash` `P2`（`3/3`）、`P5`（`1/1`）、`P6`（`1/1`）、`S3`（`5/5`）全部达到 **100%**。

---

## 2. 跨阶段演化全景（Phase 0 → Phase 1 → Phase 2 → Phase 3）

### 2.1 `gpt-6.2-sol` 首轮空白对话分项演化

| 分项 | Phase 0 基线 | Phase 1 | Phase 2（`Work`） | Phase 3（`Chat` `P1_blank_hello`） | Phase 3 较 Phase 0 降幅 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| **`system`（字节 / Tokens）** | `32,717 B` / `6,102 tok` | `32,717 B` / `6,102 tok` | `10,823 B` / `2,149 tok` | **`2,673 B` / `579 tok`** | **↓ 91.8% B / ↓ 90.5% tok** |
| **`context`（字节 / Tokens）** | `45,930 B` / `9,599 tok` | `44,868 B` / `9,404 tok` | `14,959 B` / `3,639 tok` | **`8,027 B` / `2,091 tok`** | **↓ 82.5% B / ↓ 78.2% tok** |
| **`tools`（字节 / Tokens）** | `91,617 B` / `14,473 tok` | `71,387 B` / `12,637 tok` | `44,263 B` / `7,875 tok` | **`4,610 B`（4 个）/ `1,161 tok`** | **↓ 95.0% B / ↓ 92.0% tok** |
| **合计序列化载荷** | `170,264 B` | `148,972 B` | `70,045 B` | **`15,310 B`** | **↓ 91.0% B** |
| **总 `input_tokens`** | **`30,176 tok`** | **`28,145 tok`** | **`13,665 tok`** | **`3,833 tok`**（`S1`: **`3,817`**） | **↓ 87.3%（`S1` ↓ 87.4%）** |

### 2.2 `deepseek-flash` 首轮空白对话跨阶段演化

| 指标 | Phase 0 基线 | Phase 1 | Phase 2（`Work`） | Phase 3（`Chat` `P1_blank_hello`） | Phase 3 较 Phase 0 降幅 |
| :--- | ---: | ---: | ---: | ---: | :---: |
| **合计序列化载荷** | `170,294 B` | — | `70,075 B` | **`15,325 B`**（`2,673 + 8,042 + 4,610 B`） | **↓ 91.0% B** |
| **总 `input_tokens`** | **`38,303 tok`** | **`33,160 tok`** | **`18,327 tok`** | **`4,277 tok`**（`S1`: **`4,272`**） | **↓ 88.8%（超额达成 ↓ ≥ 85%）** |

---

## 3. 课题二专项套件与基线回归实测详情

### 3.1 新增专项套件 `chat_work_posture_eval`（`P1`–`P6`）

| 场景 | 模型 | 结果 | Attempts | Transitions | 总 `in_tok` | `cached_tok` | `out_tok` | `_morphz` 合规 | 关键验证点 |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | :---: | :--- |
| **`P1_blank_hello`** | `gpt-6.2-sol` | **PASS** | `1` | `0` | **`3,833`** | `0` | `25` | `-` | 精确 4 个 Chat 原语、零误升档 |
|  | `deepseek-flash` | **PASS** | `1` | `0` | **`4,277`** | `2,816` | `53` | `-` | 精确 4 个 Chat 原语、零误升档 |
| **`P2_chat_to_work_morph_and_execution`** | `gpt-6.2-sol` | **PASS** | `4` | `1` | `50,514` | `29,184` | `287` | **`2/2`** | `morph` 原地升档、改盘精确、`Execution` 推进 |
|  | `deepseek-flash` | **PASS** | `5` | `1` | `86,807` | `69,760` | `804` | **`3/3`** | 同上（增强回执后全数带 `_morphz`） |
| **`P3_hot_followup_stays_work`** | `gpt-6.2-sol` | **PASS** | `1` | `1` | `16,079` | `9,728` | `45` | `-` | `K=1` 热追问保持 `Work`，无过早降档 |
|  | `deepseek-flash` | **PASS** | `1` | `1` | `21,273` | `16,512` | `143` | `-` | 同上 |
| **`P4_hysteresis_settles_to_chat`** | `gpt-6.2-sol` | **PASS** | `2` | `2` | `24,317`（T1 `16,574` → T2 **`7,743`**） | `9,728` | `25` | `-` | `K=2` 触发 `pure_chat_hysteresis`，次轮恢复 4 工具 |
|  | `deepseek-flash` | **PASS** | `2` | `2` | `30,577`（T1 `21,804` → T2 **`8,773`**） | `21,248` | `115` | `-` | 同上 |
| **`P5_idle_ttl_settles_to_chat`** | `gpt-6.2-sol` | **PASS** | `4` | `2` | `40,507`（T1 `34,500` → T2 **`6,007`**） | `19,456` | `130` | **`1/1`** | 超闲置 TTL 触发 `idle_ttl`，次轮回落 4 工具 |
|  | `deepseek-flash` | **PASS** | `4` | `2` | `50,859`（T1 `44,408` → T2 **`6,451`**） | `38,144` | `312` | **`1/1`** | 同上 |
| **`P6_cross_posture_mind_and_principal_isolation`** | `gpt-6.2-sol` | **PASS** | `6` | `1` | `52,409`（Alice T1 `8,239` / T2 `37,253` / Bob **`6,917`**） | `9,728` | `235` | **`1/1`** | Alice `Chat` 记入 Mind、`Work` 召回；Bob 起手 `Chat` 且 0 串线 |
|  | `deepseek-flash` | **PASS** | `6` | `1` | `64,282`（Alice T1 `9,218` / T2 `47,538` / Bob **`7,526`**） | `45,824` | `978` | **`1/1`** | 同上 |

### 3.2 `v0_3_context_baseline_eval` 全量回归（`S1`–`S5`）

| 场景 | 模型 | Phase 0 `in_tok` | Phase 2 `in_tok` | Phase 3 `in_tok`（`cached` / `out`） | 较 Phase 0 降幅 | 状态 |
| :--- | :--- | ---: | ---: | :--- | :---: | :---: |
| **`S1_blank_chat`** | `gpt-6.2-sol` | `30,176` | `13,665` | **`3,817`**（`0` / `35`） | **↓ 87.4%** | **PASS** |
|  | `deepseek-flash` | `38,303` | `18,327` | **`4,272`**（`2,816` / `107`） | **↓ 88.8%** | **PASS** |
| **`S2_memory_two_turn`** | `gpt-6.2-sol` | `91,980` | `42,399` | **`12,723`**（`0` / `126`） | **↓ 86.2%** | **PASS** |
|  | `deepseek-flash` | `116,609` | `56,741` | **`14,379`**（`9,088` / `709`） | **↓ 87.7%** | **PASS** |
| **`S3_workspace_read_and_edit`** | `gpt-6.2-sol` | `160,737` | `78,067` | **`83,126`**（`48,640` / `380`，非控制 `_morphz` **`3/3`**） | **↓ 48.3%** | **PASS** |
|  | `deepseek-flash` | `202,022` | `123,729` | **`151,294`**（`123,008` / `1,207`，非控制 `_morphz` **`5/5`**） | **↓ 25.1%** | **PASS** |
| **`S4_principal_isolation`** | `gpt-6.2-sol` | `92,302` | `42,568` | **`12,975`**（`0` / `94`） | **↓ 85.9%** | **PASS** |
|  | `deepseek-flash` | `116,564` | `76,909` | **`20,430`**（`12,672` / `836`） | **↓ 82.5%** | **PASS** |
| **`S5_pure_chat_after_work`** | `gpt-6.2-sol` | `33,598` | `17,020` | **`17,029`**（`9,728` / `84`） | **↓ 49.3%** | **PASS** |
|  | `deepseek-flash` | `41,893` | `22,298` | **`22,740`**（`17,792` / `104`） | **↓ 45.7%** | **PASS** |

> 说明：`S3` 较 Phase 2 略增 1 次原地 `morph` 往返，故多出单轮轻量 `Chat` 调用开销；`S5_pure_chat_after_work` 紧随 `S3` 后位于滞回窗口 `K=1` 内（按设计保持 `Work` 防抖），完整 `K=2` 与 `idle_ttl` 回落已由 `P4`、`P5` 专项验证在次轮立刻回到 `Chat` 4 工具低账单。

---

## 4. 离线验证清单

- [check-source-language.sh](../scripts/check-source-language.sh)：退出码 `0`。
- `cargo test -p morphz --test attempt_loop`（最终改动后）：**`93 passed; 0 failed`**（含新增两条 `session_posture_*` 端到端集成测试）。
- `cargo test -p morphz --lib`（最终 `morph_receipt` 文案增强前）：**`1868 passed; 0 failed; 23 ignored`**。
- `cargo test -p morphz-evals`：lib **`110 passed; 0 failed`** + `tests/terminal_task_harness.rs` **`2 passed; 0 failed`**。
- `me02_representation_eval no-model-gate`：6 项布尔门禁全为 `true`（`ready_for_real_pilot: true`）。
- Dashboard 前端（`npm test` & `npm run build`）：**`324/324` 通过**，`vite build` 与内嵌资产测试 `embedded_dashboard_assets_form_a_self_contained_entrypoint` 通过。
- 实盘部署提示：本机 `8080` 实例二进制部署于 `deepseek-flash` `morph_receipt` 回执增强之前；如需在 `8080` 上启用该最新回执微调，按需重新编译并热重启即可。
