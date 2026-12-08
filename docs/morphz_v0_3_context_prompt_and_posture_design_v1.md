# Morphz v0.3 上下文提示词优化与自动姿态切换设计方案 v1

> **适用分支 / Worktree**：`feat/v0.3-context-optimization`<br>
> **基线 Commit**：`10c740ac`（`morphz 0.1.5`；`v0.2` 云端稳定版之后合并演进）<br>
> **状态**：设计草案 v1（只读源码剖析与量化体检已完成，待基线评测与决策定稿）<br>
> **日期**：2026-12-08

---

## 1. 文档定位、版本边界与历史审计延续

### 1.1 目标与版本切分

本轮工作服务于 `v0.3` 版本线的两个互锁内核目标，且**绝不触碰主工作区 `main`（`v0.2` 云端发布线）**：

1. **课题一 — S-Expression 结构化提示词提准、精简与 Prefix Cache 再优化**：在不损失任何认知保持力、协议遵循度与可恢复性的前提下，消除当前 System Prompt、Context `protocol`、动态尾部与 35 个工具 Schema 之间的 3–5 重重复与隐形体积膨胀，同时消除动态尾与缓存槽位分配上的 Prefix Cache 损耗。
2. **课题二 — 轻量对话态（`Chat`）↔ 完整工作态（`Work`）自动姿态切换**：消除客户端手动切换 "Chat / Agent" 模式的割裂感。普通对话默认停留在**精简且认知完备**的轻态；一旦需要外部操作或复杂调度，Runtime 在同一回合内自动升档进入完整工作态并续跑；工作彻底结束后经过平滑防抖再自动回落，避免追问引发多余的试探往返。

### 1.2 对既有历史审计的衔接与继承铁律

在设计本方案前，已完整核对仓库中两份既有历史审计文档，**本次 `v0.3` 直接承接其经验教训与不变量红线**：

1. **衔接 [morphz_context_encoding_structural_optimization_audit_v1.md](./morphz_context_encoding_structural_optimization_audit_v1.md)（2026-08-19）**：
   - **已落地项**：默认 `Observation` 不再发射恒定的 `protected=false` / `residency.active` / `retrievable=true`（改用 `observation-state` 仅在非默认时发射）；`delivery=delivered` 且存在可恢复 `delivery_event_id` 的终态 `Thread` 不再重复发射 `result_text`。
   - **尚未落地、本次 `v0.3` 承接项**：① 协议与工具文本同一规范源生成 + A/B 去重；② `mind.relations` 的 `active + 1-hop frontier` 投影与 `supersedes` 去重；③ `pressure-only` 场景下的 Top-K 成本提示。
   - **继承三条防退化铁律**：
     - **先统一生成源、再做 A/B 删文本**：不可凭空把工具参数描述改成“见 `protocol`”，必须先保证单源生成消除漂移，再实测合法调用率不降才裁剪冗余；
     - **绝不按单用户样本删掉 Frame `provenance`**：多 `Principal` 同 Session、同 `Principal` 多 Session、跨 Context 协调下，`formed_principal` 与 `source_principals` 是防主体串线的核心证据；仅研究无损紧凑编码（或单 Principal 默认缺省，多 Principal 完整展开）；
     - **绝不将关系图粗暴剪成 `active-only`**：已退役 Frame 仍依赖 `relation chain` 完成 Recall，必须保留跨越活跃边界的 `1-hop frontier`。
2. **衔接 [morphz_context_prompt_audit_2026-10-19.md](./morphz_context_prompt_audit_2026-10-19.md)（2026-10-19 / 10-20）**：
   - **解释膨胀根因**：当前 4 万 Token 中的大量反复说教，源于当时为压住 21 类 `Session IO / native_v3 / _morphz` 注解冲突（如正文与注解分离、纯 `infer` 不漏注解、冷却期误以为要补推理等），在 System、Context `protocol`、`evaluate.tool-gate` 和 `_morphz` 工具 Schema 上做了多点同步打补丁，但事后未做跨层归一化收口。
   - **继承两条硬不变量**：
     - **工具表冻结不变**：在同一姿态内，无论 `annotations_enabled` 为 `true` 或 `false`，亦或处于冷却期 / 临界维护阶段，发给上游 Provider 的工具顺序与字节哈希保持冻结（执行准入仍由 Runtime 确定性裁决）；
     - **历史兼容性不破**：`historical / morphz.evaluation v2` 仅在真实恢复历史显式输出绑定时启用，但必须保证其重放与解码契约完好。

### 1.3 本阶段明确冻结项（Scope Out）

- **冻结动态 MCP / 远程 HTTP 工具注册与 Outbound Webhook**：保留至有明确 B 端 POC 需求拉动时再启动；
- **`provider/claude_oauth.rs` 订阅通道兼容缓存问题（`96031f25` 引入）**：完全隔离在 Provider 订阅适配层（仅 `adapter == "claude-code"` 路径触发），与核心 Context 编码与姿态切换零耦合，作为独立可选修补项单独评估，不绑架主线节奏。

---

## 2. 现状全链路量化体检（一次空白 `"你好"` 请求的账单）

以下字符数均直接测自当前 `10c740ac` 源码常量与序列化路径，Token 数按 S-Expression / 英文混合经验均值 `~3.5–3.7 chars/token` 估算（**不冒充 Provider 精确计费，精确基线将在 Phase 0 由真实计数与 `context_prefix_cache_eval` 实测补全**）。

当发起一个**空白 Context（0 历史 Observation、0 Mind Frame、0 业务文件）**的最简 `"你好"` 对话时，单次请求的固定骨架账单如下：

| 层次 | 源码锚点 | 实测体积（字符 / 估算 Token） | 主要构成与结构性浪费 |
| :--- | :--- | :-: | :--- |
| **1. System Prompt**<br>（默认 `SemanticSexprVm`） | [prompts.rs:149-203](../morphz/src/orchestrator/orchestrator/prompts.rs#L149-L203) | **~34,000 chars**<br>（**~9,200 tok**） | ① `SEXPR_COGNITIVE_MACHINE_PREAMBLE`：**4,156 chars**（~1,123 tok）<br>② `common_rules`（6 模式 + 21 条长散文）：**19,772 chars**（~5,344 tok），其中仅 Rule 14 单条就占 **2,253 chars**<br>③ `render_system_contract_sexpr()`（`REALITY + EPISTEMIC`）：**3,743 chars**（~1,012 tok）<br>④ `session_io::response::CONTRACT`：**3,422 chars**（~925 tok）<br>⑤ `response_annotations::RECEIPT_CONTRACT`：**640 chars**（~173 tok）<br>⑥ `render_semantic_sections()` 机械套壳 `(section (index N) (description "..."))` 与引号转义：**~2,239 chars**（~605 tok） |
| **2. Context `protocol` 静态区**<br>（位于 `user` 消息开头） | [render.rs:2133-2735](../morphz/src/orchestrator/context/render.rs#L2133-L2735) | **~36,600 chars**<br>（**~9,900 tok**） | ① [yao::LANGUAGE_CARD](../yao/src/language_card.rs#L20-L71)：**4,776 chars**（~1,291 tok）——普通闲聊也无条件注入<br>② 14 个子契约 prose（`layout`/`routing`/`time`/`response`/`objective`/`thread-scheduler`/`identity`/`session-output`/`skill-discovery` 等）：**~25,426 chars**（~6,872 tok）<br>③ `REALITY + EPISTEMIC` **第 2 遍逐字重复**：**~3,423 chars**（~925 tok）<br>④ [CONTEXT_OPERATIONS](../morphz/src/orchestrator/context/types.rs#L98-L160) 操作表：**~2,977 chars**（~805 tok） |
| **3. 35 个默认工具 Schema**<br>（含 `_morphz` 全量拷贝注入） | [builder.rs:569-1174](../morphz/src/runtime/builder.rs#L569-L1174)<br>[attempt.rs:1104-1130](../morphz/src/orchestrator/orchestrator/attempt.rs#L1104-L1130)<br>[native.rs:117-149](../morphz/src/session_io/native.rs#L117-L149) | **~72,000 chars**<br>（**~20,000 tok**） | ① **工具本体**：`schedule_tx`（~5.5k chars）、`exec`（~4.2k chars）、`context_tx`（含 **第 3 遍** `EPISTEMIC` 指导，约 4.5k+ chars）、`recall`（~3.2k chars）、`read`（~2.0k）、`objective_create`（~2.0k）、`delegate`（~1.9k）等共 35 个工具默认全挂；<br>② **头号隐形放大器**：`session_io::native::model_tools()` 为 34 个工具（仅跳过 `deliver_message`）**逐个注入同一份完整 `_morphz` JSON Schema**（单份紧凑 JSON 实测 **801 chars ≈ 229 tok**），合计 **`801 × 34 = 27,234 chars`（~7,780 tokens）**，且关闭注解开关时仍全量发送 |
| **4. 动态尾部骨架**<br>（空 Mind / 单 Session） | [render.rs:1057-1651](../morphz/src/orchestrator/context/render.rs#L1057-L1651) | **~4,500–6,000 chars**<br>（**~1,300–1,600 tok**） | 每轮 100% 未命中缓存的动态区中，实际被 `frame-retirement-policy`、`current-activation` 3 段规则、`model-selection.contract`、`local-time.contract`、`evaluate` 4 段规则等**纯静态说明书**占据大半 |
| **合计（首轮空白 `"你好"`）** | — | **~147,000 chars** | **约 ~40,000 Tokens** |

---

## 3. 核心问题诊断

### 3.1 3–5 重规则大重复与注意力稀释

过度重复不仅烧掉 ~40%–55% 的无效 Token，更严重的是：当模型在同一条上下文里读到同一条约束的 4 种略微不同的散文表述，以及大量只在历史异常分支才生效的补丁条款时，**真正影响当前决策的核心不变量反而被淹没**。

| 规则主题 | 单次请求中同时出现的地点 | 重复次数 |
| :--- | :--- | :-: |
| **`REALITY` / `EPISTEMIC` 认知契约** | ① System `runtime-contracts`；② Context `protocol`；③ `context_tx` 工具描述（[context_contract.rs:106-131](../morphz/src/orchestrator/context_contract.rs#L106-L131)） | **2–3 遍** |
| **响应模式 / `native_v3` / `_morphz` 注解** | ① System `common_rules`；② System `session-io-contract` + `RECEIPT_CONTRACT`；③ `protocol.response-contract`；④ 动态尾 `evaluate.tool-gate` + `session-io-return`；⑤ 34 个工具各自的 `_morphz.description` | **5 遍 + 34 副本** |
| **`context_tx` 事务语法与退休策略** | ① System L30 + Rules 1–9；② `protocol.context-tx-contract`；③ 动态尾 `kernel.frame-retirement-policy`（[render.rs:1134](../morphz/src/orchestrator/context/render.rs#L1134)）；④ `context_tx` 工具描述 | **4 遍** |
| **多 Session 路由 / 跨会话通信** | ① System Preamble + L28；② `protocol.routing-contract`；③ `protocol.session-output-contract`；④ `send_message` / `session_signal` 描述 | **4 遍** |
| **本地时间 / RFC3339 / UTC 边界** | ① System Rule 21；② `protocol.time-contract`；③ 动态尾 `evaluation-environment.local-time.contract`（[render.rs:1638](../morphz/src/orchestrator/context/render.rs#L1638)） | **3 遍** |
| **调度 / Objective / Identity / Skill** | ① System Rules 15–20；② `protocol` 对应 5 个子契约；③ 各自工具描述 | **3 遍** |

此外存在三类显著的结构性噪音：
1. **历史兼容条款常驻主视野**：`historical bindings`、`morphz.evaluation v2`、`{body, effects, annotations}` 等仅用于旧版执行重放的说明，目前在 System、Context `protocol` 和 `evaluate` 中反复占用数千字符，而正常请求 99.9% 走 `native_v3`。
2. **`SemanticSexprVm` 伪 S-Expr 化**：[prompts.rs:178-203](../morphz/src/orchestrator/orchestrator/prompts.rs#L178-L203) 的 `render_semantic_sections()` 仅仅按 `\n\n` 把旧英文散文切片再包一层 `(section (index N) (description "..."))`，既没有得到 S-Expr 的信息密度与结构化索引优势，反而多出约 2.2k 字符的括号与引号转义。
3. **默认态 Frame / Observation 壳过重**：`mind` 中每个活跃 Frame 都固定渲染 `(lifecycle (state active))`、`(protected false)` 和多层 `provenance` 列表（[render.rs:1368-1470](../morphz/src/orchestrator/context/render.rs#L1368-L1470)）；`inbox` 中每条 `full` 观察都重复带相等的 `visible-chars` / `total-chars`，`session_io` 观察携带冗长的 64 字符 `sha256` 哈希引用（[render.rs:1752-1899](../morphz/src/orchestrator/context/render.rs#L1752-L1899)）。

---

### 3.2 Prefix Cache 深度审计（已有优势 vs 5 处真实缺口）

#### 已有扎实基础（改造必须保持）
- **`Inbox-First` 物理布局**（[render.rs:1559-1576](../morphz/src/orchestrator/context/render.rs#L1559-L1576)）：`protocol → optional custom → evaluation-profile → inbox（append-mostly） → observation-state → mind → session-directory → kernel → ... → evaluate`；
- **同阶段工具字节冻结**（[attempt.rs:1104-1134](../morphz/src/orchestrator/orchestrator/attempt.rs#L1104-L1134)）：冷却期和临界维护只收敛 Runtime 侧的 `allowed_tools`，不修改发往 Provider 的工具定义列表；
- **增量断点规划器**（[errors_and_cache.rs:880-921](../morphz/src/provider/errors_and_cache.rs#L880-L921)）：在 4 断点硬上限内自动钉住协议前缀 + 最近命中的历史 Inbox 边界 + 当前 Inbox 末尾。

#### 排查出的 5 处 Prefix Cache 真实缺口

| 缺口 | 源码位置 | 问题机制与影响 |
| :--- | :--- | :--- |
| **1. 动态尾渗入大量静态说明书** | [render.rs:194-206](../morphz/src/orchestrator/context/render.rs#L194-L206)<br>[render.rs:300-377](../morphz/src/orchestrator/context/render.rs#L300-L377)<br>[render.rs:1134-1156](../morphz/src/orchestrator/context/render.rs#L1134-L1156)<br>[render.rs:1622-1641](../morphz/src/orchestrator/context/render.rs#L1622-L1641) | `kernel.frame-retirement-policy`、`current-activation` 3 段规则、`model-selection.contract`、`local-time.contract`、`evaluate` 4 段长规则均位于**每轮必变的动态尾**（排在 `tick`、`estimated-tokens`、`last-activity`、`local-time` 之后），导致 **~1,100–1,300 Tokens/轮永远按未缓存全价重算**。 |
| **2. Anthropic 官方 API 4 断点槽位分配浪费** | [wire_codecs.rs:551-558](../morphz/src/provider/wire_codecs.rs#L551-L558)<br>[wire_codecs.rs:707-738](../morphz/src/provider/wire_codecs.rs#L707-L738) | 当前固定消耗 3 个断点槽：`tools` 末尾（1 槽）+ `system` 末尾（1 槽）+ `protocol` 尾（1 槽），**导致整段持续增长的 `inbox` 只剩 1 个可用断点**。实际上 Anthropic 前缀按 `tools → system → messages` 顺序求值，当 `tools` 与 `system` 同属静态不变区时，仅在 `system` 放 1 个断点即可连带缓存 `tools`，立即释放 **+1 个断点槽**给 `inbox` 历史锚点或大 `mind` 末尾。 |
| **3. `mind` 块未纳入冷热候选断点** | [prompts.rs:660-689](../morphz/src/orchestrator/orchestrator/prompts.rs#L660-L689)<br>[render.rs:1353-1572](../morphz/src/orchestrator/context/render.rs#L1353-L1572) | `compose_segmented_context_message()` 将 `observation-state` 直到 `evaluate` 整段并成单一无候选断点 Part。当连续多轮只读检索或纯对话时，`mind` 往往稳定不变（长程任务下可达 5k–15k tok），却因后紧邻 `session-directory`（含秒级 `last-activity`）和 `kernel`（含 `tick`）而全段无法获益于显式断点。 |
| **4. `experimental-structured-context-delta-cache` 评估** | [attempt.rs:1628-1758](../morphz/src/orchestrator/orchestrator/attempt.rs#L1628-L1758)<br>[terminal_and_cache.rs:681-848](../morphz/src/orchestrator/orchestrator/terminal_and_cache.rs#L681-L848) | 该特性仅在单 Turn 内冻结 Seed、用 `(context-delta ...)` 追加输出，但每条 delta 自带较重的协议包装且遇图片/Mind 事务即回退。待主路径瘦身和断点规划升级完成后，需在 [context_prefix_cache_eval.rs](../morphz-evals/src/context_prefix_cache_eval.rs) 中实测对比其是否仍有净收益，再决定升级或退役。 |
| **5. *(隔离项)* `claude-code` OAuth 适配路径缓存击穿** | [claude_oauth.rs:82-140](../morphz/src/provider/claude_oauth.rs#L82-L140)<br>[claude_oauth.rs:283-343](../morphz/src/provider/claude_oauth.rs#L283-L343) | 2026-09-04 (`96031f25`) 引入的订阅兼容适配器清空了所有消息 `cache_control` 断点，并把重定位后的 `system` 块（`1h` TTL）插在 `messages[first_user + 1]`——紧跟在带动态尾的 Morphz Context 之后，致使该 `1h` 断点每轮因动态尾变化击穿，且 `messages[first_user]` 内无任何断点。**不影响标准 API Key / OpenAI / Gemini / DeepSeek 路径**，列为独立可选修复项。 |

---

### 3.3 单姿态“一刀切”的结构性浪费

无论用户只是发一句 `"帮我把这段话翻成英文"` / `"昨晚我们聊到哪了？"`，还是启动一个跨多 Target 的并发编码与定时任务，当前 Runtime 一律装配完全相同的 35 个工作/调度/目标工具 + 完整调度/Objective/Yao 协议。结果就是：**轻量日常对话也在承受“全套重型工程运行时”的首轮 40k Token 与延迟税**。

---

## 4. 课题一设计方案：S-Expr 提示词提准、精简与 Prefix Cache 再优化

### 4.1 四层「单一真相源（Single Source of Truth）」职责切分

确立零重复边界：每条规则在单次请求中只在一处权威表达（仅在 A/B 实验证明关键工具强局部注意力确有需要时，保留极短参数提醒）：

| 层级 | 应承担的唯一职责 | 应彻底移出 / 压缩的内容 |
| :--- | :--- | :--- |
| **1. System Prompt**<br>（纯结构化 S-Expr，去除散文切片壳） | ① 身份与 S-Expr 认知机执行模型；<br>② **决策优先级与顶层不变量**（何时 `reply` / `no_reply` / `ask-user` / `act` / `maintain` / `schedule`；事实边界与身份防串线铁律）；<br>③ 明确划分 **`Layer 0`（共享稳定核心）** 与 **`Layer 1`（工作态增量规则）**。 | ❌ 逐字重复的 14 个 `protocol` 细节；<br>❌ 2,253 字符的 Rule 14 `exec`/沙箱/SSH 超长细节（下沉给真正调用 `exec`/沙箱的上下文或精简参数规范）；<br>❌ `historical / v2 effects` 补丁说明；<br>❌ `(section (index N) (description "..."))` 机械包裹。 |
| **2. Context `protocol`**<br>（结构化机器契约表） | ① **唯一一份** `REALITY` + `EPISTEMIC`（或经 A/B 择优唯一保留在 System 侧，确保不出现第 2 遍）；<br>② 紧致的 `layout` / `response` / `context-tx` / `objective` / `scheduler` / `identity` / `time` 契约表（用紧凑字段/枚举替长篇大论）；<br>③ **按需挂载**：`yao::LANGUAGE_CARD` 仅在挂载了 Harness、处于 Yao/Plan 任务或提供 `eval` 工具时进入稳定前缀区。 | ❌ 与 System Prompt 逐句平行的散文解释；<br>❌ 空白普通对话下无条件塞入的 4,776 chars `LANGUAGE_CARD`。 |
| **3. Tool Schema** | ① 工具自身精准的参数类型、前置条件与防呆枚举；<br>② **`_morphz` 注解 Schema 瘦身**：移除每工具复制 34 遍的 347 字长说明，将规则收归 `protocol.session-io` 单一说明点，工具侧 `_morphz` 缩减为极简字段声明（`~150–200 chars`），单刀节省 **~5,500–6,000 tokens**；仍保持同姿态内 `annotations_enabled` on/off 字节哈希完全一致。 | ❌ 34 遍粘贴重复的 `_morphz.description` 长文；<br>❌ `context_tx` 工具内第 3 遍 `EPISTEMIC_CONTRACT` 全文粘贴（经 A/B 验证合法事务率后收口为 1–2 句关键约束：如 `revise` 全量替换与 `base-version`）。 |
| **4. 动态尾部**<br>（`observation-state` → `mind` → `session-directory` → `kernel` → `evaluation-environment` → `evaluate`） | 只承载**当前求值瞬间必需的机器状态、Binding 与 1–2 行强注意执行锚点**；<br>结合 Aug 19 审计落地：① Frame 默认值按 overlay 省略（`protected=false`、`lifecycle=active` 不发射），**严格保留多 Principal / 跨 Session `provenance` 语义不丢**；② `mind.relations` 采用 `active + 1-hop frontier` 投影并去重 `supersedes`；③ 仅在 `pressure >= notice` 时在尾部附带紧凑 `maintenance-cost` Top-K。 | ❌ `kernel.frame-retirement-policy` 静态规则枚举；<br>❌ `current-activation` 的 3 段长说明；<br>❌ `model-selection.contract` 与 `local-time.contract` 长散文；<br>❌ `evaluate` 每次重复的 4 段长 prose（转为紧凑字段 + 短锚点）；<br>❌ 非历史绑定请求中永远不触发的 `historical` 输出条款。 |

### 4.2 Prefix Cache 专项升级

1. **统一采用 `Layer 0 → Layer 1` 前缀嵌套与分段布局**：
   - 将所有非条件静态规范前移至可缓存前缀区；动态尾每轮未缓存体积预计可压降 **60%+**（从 ~1,400 tok 压至 ~450–600 tok）。
2. **优化 Anthropic 官方 API 4 断点槽位规划**（[wire_codecs.rs:551-558](../morphz/src/provider/wire_codecs.rs#L551-L558)、[protocol_client.rs:229-231](../morphz/src/provider/protocol_client.rs#L229-L231)）：
   - 利用 Anthropic `tools → system → messages` 前缀求值规则，仅在 `system` 结尾放置 1 个断点覆盖 `tools + system`（前提：当同姿态工具不变时），为 `messages` 内的 `inbox` 历史锚点与 `mind` 尾腾出第 3 个可用断点槽。
3. **为长程稳定 `mind` 块增加可选候选断点**：
   - 在 `compose_segmented_context_message()` 中把 `observation-state` / `mind` 与后续每轮必变的 `session-directory / kernel / evaluation-environment / evaluate` 拆开，当 `mind` 超过设定字符阈值（如 `>= 1,024 chars`）时允许参与增量断点候选，让多轮不改 `Mind` 的只读调研阶段完整吃到 `Mind` 缓存。
4. **`experimental-structured-context-delta-cache` 实测裁决**：
   - 在课题一完成且主路径稳定后，使用 `context_prefix_cache_eval` 在开启/关闭该 feature 下对照 `weighted_token_cost` 与 `cache_hit_rate`，凭数据决定升级还是清理退役。

### 4.3 预期 Token 收益估算（改造前后对比）

*(注：下列预估值为结构字节缩减测算，最终以 Phase 0–3 在真实模型上的 `input_tokens` / `cached_input_tokens` 实测为准。)*

| 场景组件 | 现状（`10c740ac`） | 课题一后（完整 `Work` 态） | 课题一 + 课题二（轻量 `Chat` 态） |
| :--- | :-: | :-: | :-: |
| System Prompt | ~9,200 tok | ~3,200–4,200 tok | **~1,200–1,600 tok**（仅 Layer 0） |
| Context `protocol`（含/不含 Yao） | ~9,900 tok | ~3,200–4,800 tok | **~800–1,100 tok**（轻态最小协议） |
| Tools Schema（含 `_morphz`） | ~20,000 tok（35 工具） | ~7,500–9,000 tok | **~450–650 tok**（仅 4 个核心原语） |
| 动态尾部骨架（空白态） | ~1,300–1,600 tok | ~450–650 tok | **~350–500 tok** |
| **首轮空白 `"你好"` 合计** | **~40,000 tok** | **~14,500–18,500 tok（↓ ~55–64%）** | **~2,800–3,850 tok（↓ ~90%）** |

---

## 5. 课题二设计方案：`Chat ↔ Work` 自动姿态切换

### 5.1 命名哲学与最终定稿（`Chat ↔ Work`）

**已定稿命名：`Chat` ↔ `Work`**（总体概念称 **`SessionPosture`（会话姿态）**，切换动作动词为 **`escalate`（升档进入 `Work`）↔ `settle`（平滑回落 `Chat`）**）。

同时明确区分为何叫 **`Chat` ↔ `Work`** 而非业界常见的 **`Chat Mode` ↔ `Agent Mode`**：
- 业界 `Chat / Agent` 隐含“聊天时只是无记忆问答框，切过去才是 Agent”；
- 而 Morphz 的本质是**“同一个拥有持久 `Mind` 与唯一主体身份的 Agent，只是当下处于纯沟通态（`Chat`）还是进入执行态（`Work`）”**——所以轻态始终叫 `Chat`、重态叫 `Work`，概念既直白顺口、又与 `Objective / Thread / Context / Mind` 零撞车。

| 定稿 / 候选 | 整体概念 | 轻态名称 | 重态名称 | 切换动作动词 | 说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **已定稿（采用）** | `SessionPosture`（会话姿态） | **`Chat`** | **`Work`** | **`escalate`** / **`settle`** | 阅读最顺口，用户心智零负担，同时底层仍坚守同一持久 `Mind` 与主体契约。 |
| 内部抽象视角（仅作参考） | `EvaluationSurface`（求值面） | `Cognitive`（认知面） | `Operational`（操作面） | `engage` / `fold` | 如在底层规范文档需要阐述求值深度时可作补充描述，代码与对外主称呼统一以 `Chat` / `Work` 为准。 |

### 5.2 两级姿态的边界定义：「轻态精简，但认知完备」

| 维度 | `Chat`（轻量对话态） | `Work`（完整工作态） |
| :--- | :--- | :--- |
| **System / Protocol** | 仅 **`Layer 0`**（身份、S-Expr 机器语义、核心事实红线、`Mind`/Recall 基础、回复与静默契约、轻量升档规则） | **`Layer 0 + Layer 1`**（完整工具执行规范、沙箱/审批、Objective、Scheduler、Delivery、按需 Yao 卡） |
| **可见 Context 数据** | 完整 `mind`（认知连续零断点）+ 近期 `inbox`（支持只读参考已有工作结论）+ `session-directory` + 精简 `kernel` + `evaluate` | 完整 Context 投影 |
| **可用工具集** | 仅 **4 个核心轻量原语**（+ `deliver_message` 若有交付需要）：<br>1. `context_tx`（记录新事实/偏好/约束，保证聊天记忆不断层）<br>2. `recall`（回忆历史 Frame / Observation 回答追问）<br>3. `no_reply`（保持显式静默能力，如多方协作旁听不插话）<br>4. **`enter_work`**（附紧凑一行式可用工作域摘要：`filesystem / exec / target / schedule / objective / delegate / skills`） | 瘦身后的完整工作工具目录（含沙箱、`read/write/edit/search/exec`、`objective_*`、`schedule_tx`、`delegate`、`list_skills`、`eval` 等） |
| **跨会话/主从对齐** | 支持读取既有共享 `Mind` 与回答问题；一旦需要向其他 Session 发消息/信号或动用外设，触发 `enter_work` | 完整执行能力 |

### 5.3 自动状态机：同回合无感升档 + 零追问抖动回落

```mermaid
stateDiagram-v2
    [*] --> Chat: "新建空白 Session / 纯对话启动"
    [*] --> Work: "存在活跃 Objective / Running Thread / Pending Approval / 绑定 Harness 或附件"

    Chat --> Chat: "普通问答、闲聊、记忆更新 (context_tx)、历史回顾 (recall)"
    Chat --> Work: "同 Activation 自动升档：调用 enter_work，Runtime 原地切至 Work 发起下一 Attempt"

    Work --> Work: "连续工作、追问修改、热追问窗口期内、存在活跃 Objective/Thread/Approval"
    Work --> Chat: "平滑回落 (settle)：无活跃任务 且 (连续 N 轮纯非操作对话 或 闲置跨过热缓存窗口)"
```

#### 关键防线 1：确定性直通 `Work`（消除可预见的多余试探）

在构建 Activation 请求进入模型前（[attempt.rs](../morphz/src/orchestrator/orchestrator/attempt.rs)），凡满足任一下列确定性条件，**直接装配 `Work` 态**，连 `enter_work` 的 1 次中转都省去：
- 存在 `active` 状态的 `Objective` 或正在进行中的 `Execution Thread`；
- 存在待处理的 `Pending Approval`、`RequestUserInput` 或待恢复工具结果；
- 本次触发携带了明确文件附件、绑定了非默认 `Harness`（含 `plan_infer` / `eval`）、或当前处于 `Delivery` 之外的工作恢复阶段；
- **上一轮刚完成 `Work` 且尚处在热追问保持期内**（见下条防抖机制）。

#### 关键防线 2：同 Activation 无感自举升档（`Chat → Work`）

当处于 `Chat` 态的模型识别到用户的表面“聊天”实际隐含需要读文件、查代码、跑命令、建定时/Objective 或调 Skill 时：
1. 模型直接调用 `enter_work(reason, required_domains)`（**禁止生成“请切换到工作模式”等半截回复，允许附带一句极短自然过渡或静默升级**）；
2. Runtime 将 `enter_work` 视为零物理副作用的内部姿态跃迁指令（不写业务失败、不打断用户流）：原地把当前 `Activation` 的姿态切换为 `Work`，刷新本轮姿态状态，**立即在同一 Activation 内发起下一 Attempt（带着完整 `Work` 工具集）把任务干完再最终回复用户**；
3. 客户端全程只感知到一次连贯的用户回合完成，无需暴露任何模式按钮。

#### 关键防线 3：平滑回落防抖（解决“追问产生额外切换往返”）

> **真实开销分析**：若工作一结束就立即退回 `Chat`，用户下一秒追问 *“把刚才那个变量再改一下”* 时，系统会先花 **1 次轻态 LLM 往返**做意图试探 → 再 `enter_work` 切回 `Work` 干活 → 增加 **1 次 TTFT 延迟 + 1 轮试探费用**，且刚暖好的 `Work` 端缓存也可能在闲置边缘被浪费。

防抖策略（Hysteresis）：
- **不以“工具执行完那一瞬间”作为回落时机**；
- 仅当满足 **全部前置门禁**（无活跃 `Objective`、无非终态 `Execution Thread`、无 Pending `Approval`/`UserInput`、无排队 `Schedule`），且满足以下任一滞回条件时，Runtime 才在会话姿态上自动 `settle` 回 `Chat`：
  1. **连续 `K` 轮（如 `K = 2`）纯非工作对话**：用户在工作结束后又连续进行了 2 轮纯文本追问/闲聊而未调用任何工作工具或触发 `Work` 诉求；
  2. **跨过上游热缓存窗口（如距上次 `Work` Attempt 超过 `5` 分钟）**：此时 `Work` 队列的短期热缓存大概率已过期冷掉，退回轻态不再有任何缓存机会成本。

### 5.4 对 Upstream Provider Cache 队列的透明说明

主流模型厂商的 Prefix Cache 均以 **`tools`（或 Request 最前端）→ `system` → `messages`** 顺序做前缀匹配：
- 因此 `Chat` 姿态与 `Work` 姿态会天然形成**两条各自内部连续命中的缓存前缀**，跨姿态无法共享同一条上游物理 Cache 行；
- 但由于 `Chat` 全量固定骨架仅 **~2.8k–3.8k tokens**（比当前 40k 少一个数量级），而滞回防抖保证了**连续干活 + 热追问期间始终留在 `Work` 态稳定命中 `Work` 缓存**，真进入长段纯交流后又停留在 `Chat` 态极低基数上复用 `Chat` 缓存——总体成本与延迟远优于当前单姿态 40k 重载。

### 5.5 核心代码接入点

| 模块 | 拟改造内容 |
| :--- | :--- |
| [prompts.rs](../morphz/src/orchestrator/orchestrator/prompts.rs) | 拆分 `Layer 0`（共享底座）与 `Layer 1`（工作增量）；按需注入 Yao 卡与历史条款。 |
| [render.rs](../morphz/src/orchestrator/context/render.rs) | 支持 `ContextProtocolProfile::Chat` 与 `ContextProtocolProfile::Work` 两级协议渲染，并净化动态尾部。 |
| [attempt.rs](../morphz/src/orchestrator/orchestrator/attempt.rs) | 在 Attempt 循环入口根据确定性规则 + 会话姿态状态选择姿态；拦截 `enter_work` 原地升档并推进下一 Attempt；提交平滑回落计数与时间判定。 |
| [terminal_and_cache.rs](../morphz/src/orchestrator/orchestrator/terminal_and_cache.rs) / 会话状态 | 为 `enter_work` 定义零副作用控制原语；姿态与防抖计数优先作为轻量会话运行态 / 有界投影字段维护（重启可安全按活跃任务与冷窗口推导，不破坏现有数据库契约）。 |

---

## 6. 零退化评测体系与硬门禁（基于 `morphz-evals`）

**铁律**：必须先在 `10c740ac` 上锁定完整基线实测分数与 Token 数据，后续每步只改一个正交维度，任何核心维度退化即止损重审。

### 6.1 三层自动化门禁清单

1. **第一层：离线确定性门禁（0 LLM 成本，每次提交必跑）**
   - `morphz` 全量单元测试与集成测试（迁移或重构仅锁旧 prompt 措辞的脆性单元测试，保留全部语义/安全/事务/注解不变量测试）；
   - `morphz-evals` 确定性套件：
     - [context_metacognition_eval.rs](../morphz-evals/src/context_metacognition_eval.rs)
     - [context_pressure_eval.rs](../morphz-evals/src/context_pressure_eval.rs)
     - [concurrent_objective_eval.rs](../morphz-evals/src/concurrent_objective_eval.rs)
     - [me01_context_reentry_smoke.rs](../morphz-evals/src/me01_context_reentry_smoke.rs)
     - [me03_bounded_open_eval.rs](../morphz-evals/src/me03_bounded_open_eval.rs)
     - [coding_harness_eval.rs](../morphz-evals/src/coding_harness_eval.rs)
2. **第二层：Live LLM 能力 + Cache 对比门禁（Phase 0 基准 vs 每阶段 A/B）**
   - **Cache 与 Token 收益**：[context_prefix_cache_eval.rs](../morphz-evals/src/context_prefix_cache_eval.rs)（实测 `input_tokens`、`cached_input_tokens`、`cache_hit_rate`、`weighted_token_cost`）
   - **S-Expr 控制流与回复准确度**：[sexpr_reply_eval.rs](../morphz-evals/src/sexpr_reply_eval.rs)、[sexpr_process_eval.rs](../morphz-evals/src/sexpr_process_eval.rs)、[sexpr_bind_if_eval.rs](../morphz-evals/src/sexpr_bind_if_eval.rs)、[yao_program_eval.rs](../morphz-evals/src/yao_program_eval.rs)
   - **认知表征与身份边界**：[me02_representation_eval.rs](../morphz-evals/src/me02_representation_eval.rs)、[principal_identity_eval.rs](../morphz-evals/src/principal_identity_eval.rs)
   - **端到端综合与工作注解验收**：[roadshow_demo_001.rs](../morphz-evals/src/roadshow_demo_001.rs)（含真实多轮工具注解、`no_reply`、审批与交接）
3. **第三层：新增课题二专项套件（`chat_work_posture_eval`）**
   - 验证 **5 项专属指标**：① 纯对话误升档率（False Escalation）；② 隐式工作漏升档率（Missed Escalation，要求 0%）；③ 工作后热追问 0 抖动率；④ 跨 `Chat ↔ Work` 切换的 `Mind` 写入与读取连续性；⑤ 多轮混合会话总体 `input_tokens` 与总延迟（含额外中转 RTT）净收益。

### 6.2 验收红线指标

| 验收维度 | 硬性通过门槛 |
| :--- | :--- |
| **综合任务通过率（S-Expr / Yao / Roadshow / ME02）** | **≥ 基线（`10c740ac`）**，不允许任何核心场景净退化 |
| **`context_tx` 事务一次合法率 & 维护收敛率** | **≥ 基线**（禁止因裁剪描述导致非法 S-Expr 率上升） |
| **多 Principal 归属与隐私隔离（`principal_identity_eval`）** | **100% 保持（0 串线）** |
| **空白首轮 Prompt Token 体积** | `Work` 态较基线 **↓ ≥ 50%**；`Chat` 态较基线 **↓ ≥ 85%** |
| **多轮稳态 Prefix Cache 命中率（`context_prefix_cache_eval`）** | **≥ 基线**且每轮未缓存增量显著下降 |
| **历史 v2 / native_v3 / annotations 兼容性** | `morphz` 单元 + PostgreSQL 15 实库契约 **100% 全绿** |

---

## 7. 分阶段实施路线图（单变量推进、逐阶段归因）

1. **Phase 0：锁基线（只测不改语义）[已完成]**
   - 已落地基线解剖与 5 场景 Runtime Eval（[`v0_3_context_baseline_eval.rs`](../morphz-evals/src/bin/v0_3_context_baseline_eval.rs)），锁定空白首轮账单（`gpt-6.2-sol` `30,176` tok / `deepseek-flash` `38,303` tok，`_morphz` 占 `27,199 B`），`me02` 离线门禁全绿，`S1`–`S5` 双模型 `5/5` 全通；
   - 完整基线报告见：[morphz_v0_3_phase0_baseline_2026-12-08.md](./morphz_v0_3_phase0_baseline_2026-12-08.md)。
2. **Phase 1：零/极低语义风险红利收割（先拿大头省费）[已完成]**
   - 已完成 `_morphz` Schema 压缩（`27,199 B → 6,969 B`，↓ 74.4%）、静态契约从 `kernel` / `evaluation-environment` / `evaluate` 动态尾剥离（动态尾 3 段 ↓ 33.9%）、Anthropic 断点槽位释放 + 大 `Mind` 候选断点，以及 `RoutedClient::create_completion_measured_stream` 流式 Usage 补齐（`claude_oauth` 仍保持隔离）；
   - 验证结果：`morphz --lib` **1,867 passed / 0 failed**，`me02` 离线门禁全绿；双主力模型 `S1`–`S5` **5/5 全通**，`S3` `_morphz` 合规 **3/3**；空白首轮输入 `gpt-6.2-sol` `30,176 → 28,145 tok`（↓ 6.7%）、`deepseek-flash` `38,303 → 33,160 tok`（↓ 13.4%），完整对比见 [morphz_v0_3_phase1_report_2026-12-08.md](./morphz_v0_3_phase1_report_2026-12-08.md)。
3. **Phase 2：课题一主重构（S-Expr 提示词 + `protocol` 单一真相源 + 投影精简）[已完成]**
   - 已将 `SemanticSexprVm` System Prompt 改写为原生结构化 S-Expr 并显式拆出 `layer-0-core` / `layer-1-work`（`system` `32,717 B → 10,823 B`，↓ 66.9%）；
   - 已完成 `protocol` SSOT 去重（`reality`/`epistemic` 引用系统契约）、`yao::LANGUAGE_CARD` 按 Harness/`chat/infer_request`/`plan_infer` 条件挂载、`Frame` 默认壳省略（完整保留多 Principal `provenance`）、`mind.relations` `active + 1-hop frontier` 与 `inbox` `full` 去重，以及全量工作态工具 Schema 描述精简（35 个工具 `91,617 B → 44,263 B`，↓ 51.7%）；
   - 验证结果：`morphz --lib` **1,867 passed / 0 failed**、`morphz-evals` **110+2 passed / 0 failed**、`me02` 离线门禁全绿；双主力模型 `S1`–`S5` **5/5 全通**、`S3` `_morphz` 合规 **100%**、`yao_program` `answer_correct` **4/4**；`Blank S1` 输入较 Phase 0 实测 **`gpt-6.2-sol` `30,176 → 13,665 tok`（↓ 54.7%）**、**`deepseek-flash` `38,303 → 18,327 tok`（↓ 52.2%）**，完整报告见 [morphz_v0_3_phase2_report_2026-12-08.md](./morphz_v0_3_phase2_report_2026-12-08.md)。
4. **Phase 3：课题二落地（`Chat ↔ Work` 自动姿态切换）[已完成]**
   - 基于 Phase 2 拆分后的 `Layer 0 / Layer 1` 底座，实现 `SessionPosture`（`Chat` 4 原语工具 + 精简 Prompt、`morph` 原地无感升档、隐式直通、增强 `_morphz` 升档回执与 `K=2` 滞回 + 闲置 TTL 平滑回落）、`runtime/session_posture_changed` 持久化及 Dashboard 状态卡片/实时流/实时估算协同；
   - 验证结果：`attempt_loop`（最终改动后）**93 passed / 0 failed**、`morphz --lib`（`morph_receipt` 增强前）**1,868 passed / 0 failed**、`morphz-evals` **110+2 passed / 0 failed**、`me02` 门禁全绿、Dashboard **324/324**；双主力模型新增 `chat_work_posture_eval`（`P1`–`P6`）**`6/6` 全通**、`v0_3_context_baseline_eval`（`S1`–`S5`）**`5/5` 全通**、升档后非控制 Work 工具 `_morphz` 合规 **100%**；`Chat` 首轮输入较 Phase 0 实测 **`gpt-6.2-sol` `30,176 → 3,833 tok`（↓ 87.3%）**、**`deepseek-flash` `38,303 → 4,277 tok`（↓ 88.8%）**（超额达成 ≤ 15% 红线），完整报告见 [morphz_v0_3_phase3_report_2026-12-08.md](./morphz_v0_3_phase3_report_2026-12-08.md)。
5. **Phase 4：对齐 `main` 并做交付前总验收**
   - 在 `feat/v0.3-context-optimization` 上 `git rebase main`（同步合并 `v0.2` 云端开发与 GitHub CI 修复）；
   - 跑齐 `morphz` 全量单元/集成 + PostgreSQL 15 实库契约 + `morphz-evals` + `--release` 交付门禁，准备合入 `v0.3`。

---

## 8. 待拍板决策清单（动代码前确认）

1. **`[已拍板]` 姿态官方命名选型**：**`Chat` ↔ `Work`**（总体概念 `SessionPosture`，动作 `escalate` ↔ `settle`）。
2. **`[已拍板]` Phase 0/1/2/3 Live Eval 基线模型组合**：**`gpt-6.2-sol`** + **`deepseek-flash`**（均通过本机 CLIProxyAPI / `openai-responses` 实测，后续评测通过 `MORPHZ_LLM_MODEL` 分别切换，不改动默认 `[llm].model`）。
3. **`provider/claude_oauth.rs` 订阅通道缓存修复策略**：是否单列一笔独立顺手修复，还是暂不处理？
4. **`experimental-structured-context-delta-cache` 去留裁决标准**：若 Phase 2 优化后标准 `assistant/tool` + 主路径断点在 `context_prefix_cache_eval` 上已超越该实验特性，是否直接清理下线以降低维护复杂度？
