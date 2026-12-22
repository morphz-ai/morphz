# Morph to Work 的请求级选择

2026-12-16 · 已实现，见[能力与成本回归](work_cost_regression.md)。与[工具按需加载](tool_discovery.md)共同设计，分别验收。

**调用方决定从哪里开始，Agent 可以在当前回合申请转入 Work，Runtime 负责保留输入、交付和权限约束。** 普通用户无需手选模式。一个人在同一会话里可以让后台任务继续工作，同时在前台轻量对话。

## 1. 接入方怎么用

新增可选字段 `initial_posture`，只在创建一个新根请求时使用。普通消息与 Session IO 使用同一枚举。省略代表由 Runtime 根据本次工作判断，无需写 `auto`。`activation.mode` 仍为 `evaluate`。

| 上层已知的事实 | 提交方式 | 首次推理 | 后续 |
|---|---|---|---|
| 自由输入，尚不知道要不要操作 | 省略 | 新对话通常 Chat，同一项工作正在延续时 Work | Chat 可升到 Work |
| 用户在讨论方案，希望先听意见 | `"initial_posture":"chat"` | 能履行本次契约时从 Chat 开始，忽略上次工作留下的偏好 | 若后来确实要用工作工具，可在本轮升级 |
| 用户点了“生成报表”，或应用已确定要读写业务对象 | `"initial_posture":"work"` | 立即 Work | 省去一次 Chat 试探，不要求模型先调 `morph` |
| 回答等待中的提问、定向补充、工具回执、恢复任务 | 沿用已绑定的工作 | 根据原根请求和进度恢复 | 不重新应用起点，不更改其他线程 |

`chat` 表示起点，不能用来禁止执行。只读、禁止调用或必须审批通过既有工具范围和权限策略表达。`work` 也不会自动启动任务、授予写权限、开启新线程或跳过人工确认。

### 接口示例

Runtime 在 `GET /api/session-io/capabilities` 中声明 `initial_postures`。TypeScript SDK 在调用方显式选择时检查支持情况，不支持便在发消息前返回错误。省略起点不增加预检。Rust SDK 使用 `SendMessageCommand.initial_posture: Option<InitialPosture>`。两个入口都只接受 `chat` 和 `work` 或省略。定向补充沿用原线程，传入覆盖值会被拒绝。

普通消息 `POST /api/sessions/{session_id}/messages`，TypeScript SDK 用同名选项。

```ts
await client.sendMessage(principal, sessionId, "把这周未完成的事项整理成一份文档。", messageId, {
  initial_posture: "work"
})
```

第三方应用 `POST /api/sessions/{session_id}/io/messages`，保留已注册的业务输入。示例假定已安装 `example.note` v1，且其 schema 接受 `text`。

```json
{
  "io_version": "1",
  "client_message_id": "note-discussion-17",
  "message": {
    "format": {"id": "example.note", "version": "1"},
    "content": {"encoding": "json", "value": {"text": "这个选题有什么风险？"}}
  },
  "activation": {"mode": "evaluate", "initial_posture": "chat", "response_annotations": "on"},
  "delivery": {"accept_formats": [{"id": "morphz.chat", "version": "1", "encoding": "utf8"}]}
}
```

同一个应用的“保存为正式文档”动作传 `work`。聊天框可一直省略。字段来自已认证的请求信封，不能从正文、附件、网页或模型生成的同名字段提升到执行策略。应用不必伪装成 `morphz.chat`，也不用把自然语言先发给一个分类模型。

### 上层想在稍后转入 Work

在前一个回合已经结束时，应用用新的 `client_message_id` 发送下一条指令，指定 `work` 即可。例如先讨论提纲，用户点“生成文档”后再执行。模型和应用都不需要篡改上一条输入，也不需要特殊的模式切换消息。

如果上一个回合还在执行，应用先选择原有的并发、打断或定向补充语义。给新任务指定起点不会改变老任务。定向补充由原线程读取并决定是否调用 `morph`。首版不提供任意外部请求强行改写正在推理中的线程状态的接口。

## 2. 改动前的两个触发条件

[Desktop 输入构造](../../application/packages/application/src/session-io.ts#L755) 按业务选择 `morphz.application.input` 的版本。[初始姿态判断](../../morphz/src/orchestrator/orchestrator/attempt.rs#L4534) 和 [IO 判断](../../morphz/src/orchestrator/orchestrator/attempt.rs#L4689) 在旧版本中既检查输入 ID，也检查整个可接受格式集合。打开标注后，[接入层](../../morphz/src/runtime/handles.rs#L1036) 会把 `morphz.response.annotations` 加进这个集合。于是即使只提交普通文字，也有两条独立路径触发 Work。

用本机签名版 `8e769b7b`、完整 Desktop 工具清单、隔离空白会话、同一段纯文字、相同的 Chat 返回格式，分别发送 Session IO 请求。下表是本地受控模型端收到的首个物理请求。每格分别确认 Runtime 排队事件和工具数组。

| 输入 | 回复标注 | interrupt | parallel | 新版空闲对话实测 |
|---|---|---|---|---|
| morphz.chat v1 | 关 | Chat，4 项 | Chat，4 项 | Chat |
| morphz.chat v1 | 开 | Work，39 项 | Work，39 项 | Chat |
| morphz.application.input v1 | 关 | Work，39 项 | Work，39 项 | Chat |
| morphz.application.input v1 | 开 | Work，39 项 | Work，39 项 | Chat |

另一次让受控模型以 `morphz.chat`、标注关起步，只返回 `morph`。观察到 4 → 39 项，两笔推理属于同一个根请求、同一线程，只有一条公开回复。这证明现有原地切换可以复用。未测量真实模型选择是否准确。表中 4 和 39 是样本值，不能用作判断条件。

## 3. Runtime 的选择顺序

按以下顺序解析每个新根请求。将旧版的 `attachments_or_typed_io` 和 `active_work_state` 拆成可验证的原因。

1. **先处理续接。** 定向输入按已有规则继承。显式提交起点覆盖定向输入时，在接受前返回 `unsupported_activation_mode`。普通补充若合入尚未完成的原工作，保留已发生的状态，合并后需要工作时按新内容和资源重新判断。禁止在原线程上用新起点降级。真正另起根请求的打断或并发发送独立判断。
2. **检查硬约束。** 全局关闭轻量姿态、提示模式不支持 Chat、专用 Harness、执行计划、专用交付、恢复和已绑定的工作续接，继续走各自的 Work 路线。最终回复、压力维护等阶段保持现有调用限制。明确指定 Chat 与硬约束冲突时，以可履约的路线为准，记录原因。
3. **检查本次输入和返回契约。** 若有要处理的附件或资源、必须使用工作工具才能解释的绑定，或 Chat 无法完整履行本轮业务返回格式，进入 Work。明确选定的非 Chat 业务返回和必需的非 Chat 业务格式首版保留 Work。若输入完整可见、可由 Chat 正确回复，注册的业务 JSON 和普通文本均有机会进入 Chat。输入协议名称、仅提供的可选返回格式、展示标注、执行节点选择和并发发送本身都不强制 Work。
4. **尊重上层选择。** `work` 直接工作，`chat` 先聊天。客户端省略时，优先保留与本次输入有已验证因果关系的工作，再考虑同一对话的近期工作状态，其他情况从 Chat 开始。
5. **每次执行再校验。** 姿态只决定提示、工具视图和求值路径。既有 Principal、执行节点、读写范围、审批、Harness 限制和阶段准入一直生效。

按已解析的格式、版本、编码、用途区分业务和展示，禁止对序列化文本做子串判断。保留原始输入、来源、时间、必显路径、资源引用、原始交付绑定和当前回复标注。对无法无损投影的输入记录 `chat_projection_unavailable` 并使用 Work，必要时沿用原有的输入拒绝。不得为进入 Chat 只取 `text` 或偷偷关闭标注。既有历史消息保留原始格式及校验值。

### 什么时候自动回到 Chat

新会话的普通消息从轻量 Chat 开始。确定需要使用执行能力的业务入口直接指定 Work。聊天中临时需要工具时仍允许升级。具体工具只能按本次请求已有的授权使用。

默认 Delta 路线上，Work 后连续的纯对话只记录回到 Chat 的意向。默认需要两轮，设为零时关闭自动退回。经过五分钟、创建检查点、追加认知、查询参数和单纯达到水位都不会单独触发切换。

- 同一根请求内保持 Work。即使前几轮都在闲聊，收到退役回执后也可能还要查资料、读文件或继续执行。退役立即生效，后续请求仍使用 Work 的工具和协议。
- 沿用 Work 的纯对话完成时，保留该轮开始时的上下文版本，等下一条独立用户消息到达后再判断是否退回 Chat。若本轮实际调用了工作工具，清零闲聊计数，工具执行后的收尾回复也不单独算一轮闲聊。
- 若其他任务在两轮之间完成维护，Runtime 核对相同上下文中已退役对象的生命周期版本和回滚边界。没有新清理就保留 Work。普通追加和历史上已经存在的退役记录不会被当成本次清理。
- 当前还有工作、需要专用工具、显式指定 Work、已经升级执行，或缺少可靠的清理依据时，继续原有执行。旧请求迟到时不能替较新的工作作决定。发生切换会留下 `context_maintenance` 原因和可恢复的决定。已清理的内容不再进入新基线。
- 显式使用非 Delta 传输时仍执行原有的空闲时限及连续对话规则。当前进程的自动偏好与已绑定任务的持久化决定分开管理。

## 4. 如何让模型知道可以继续工作

[现有 Chat 工具](../../morphz/src/orchestrator/orchestrator/prompts.rs#L480) 包含 `recall`、`context_tx`、`no_reply` 和 `morph`。保留完整 Mind 和必要历史。Chat 的固定说明只需让模型知道何时升级。无需把 Host 的参数、目录和在线节点表复制进 Chat。

> 能基于对话与记忆回答时直接回答。若需要查询外部事实、核对或修改应用对象、打开文件、操作浏览器或电脑、执行代码、委派或调度，在当前回合调用 morph。尚未取得执行回执时，不声称操作已经完成。

例如“你觉得这些事项应该怎么排优先级”可以先讨论。“查一下我今天还有哪些事项”需要真实列表，模型单独发出以下工具调用的参数。

```json
{"to":"work","reason":"需要查询今天的真实事项"}
```

- 沿用 [显式与隐式升级](../../morphz/src/orchestrator/orchestrator/attempt.rs#L3431)。显式 `morph` 作为独立控制调用，Runtime 在同一线程立即重新求值。保留原问题和当前交付归属，界面不显示第二个用户气泡，不要求用户再确认切换。
- 如果模型直接提出工作调用，沿用现有判断。所有调用都在该次 Work 准入范围内且参数、标注、来源、审批均通过，才走已有的直接执行路径。否则不执行有疑义的调用，在 Work 下重新求值。不能绕开 critical、final-reply 或被撤销的权限。
- 同一根请求单向升级。`recall`、`context_tx` 的纯认知续接不自行升档。当前工作结束后，下一个独立请求才可能回 Chat。跨姿态按实际工具、协议和系统消息重新建缓存，Work 内查工具不再触发第二次换表。
- 升级前若刚收到一批召回结果，首笔 Work 请求以当前可见的完整上下文为基线，只把尚未纳入正文的这一批结果作为初始 Delta。逐项核对回执、媒体和消息顺序，按 Work 的工具和实际请求复核预算。无法确认等价时保留完整调用和结果。升级回执只出现一次，后续请求按普通 Work 规则复用基线。
- 上层已知需要工作时直接指定 `work`，省下显式 `morph` 的一次额外推理。新请求可以主动指定 Work，无需等待两个纯聊天回合或空闲超时，也无需先问模型要不要工作。

## 5. 多线程、重试和观测

旧版 [活跃判断](../../morphz/src/orchestrator/orchestrator/prompts.rs#L421) 包括其他线程、计划和任务组，[会话热度](../../morphz/src/orchestrator/orchestrator/model_types.rs#L51) 保存在内存。新设计区分三类事实。

| 状态 | 归属与生命周期 |
|---|---|
| 请求偏好 | 与这次被接受的输入一起保存，进入幂等指纹。缺省字段不写入。相同 ID 更改偏好按冲突处理。 |
| 实际工作状态 | 归属根请求、线程及代次。首次选择和已发生的升级由可恢复的执行状态记录。恢复以已提交的操作和回执为准，不重发工作。 |
| 后续热度 | 只影响未指定起点的后续对话。按 Agent、主体、会话、对话通道隔离。进程重启会清空尚未绑定新请求的偏好。 |

并发任务 A 的运行、审批或排队不能单独决定独立对话 B 的起点。同一对象、同一入口只构成提示，明确的 Thread/Objective 绑定、回复目标和经过验证的续接才构成工作关系。给模型保留必要的后台进度，追问细节时可以升级查证。非当前通道的工作、单纯打开应用、查看工具说明和显式指定一次起点不刷新其他通道的热度。并发结束时按通道内已接受的顺序更新，旧回合迟到不覆盖新选择。先保持现有退回参数，用混合会话的实测成本另行验证。

起点写入原始输入、Session IO execution 绑定和幂等指纹。Orchestrator 在首次求值前写 `runtime/turn_posture`，升级时记录新的决定。自动退回 Chat 的原因记录在新一轮的起点。恢复时随原有边界事件按根请求和线程代次读取，尊重旧版本已提交的决定，无需扫描会话历史。未增加数据表。进程内的近期工作偏好和可恢复的当前工作分开保存。只查目录不刷新工作期限。

在 `runtime/model_attempt_state` 的 queued 记录带上请求偏好、有效姿态、结构化原因及工具视图标识。首次直接 Work 也要可查。沿用 `runtime/session_posture_changed` 记录实际升降，示例原因包括 `caller_work`、`caller_chat`、`related_work`、`required_business_format`、`explicit_morph`。监控按物理请求 ID 串联初始请求、升级、发现工具和业务调用，用户界面无需出现新的模式按钮。

## 6. 实现和验收

- **接入**　同步修改 [Session IO](../../morphz/src/session_io/mod.rs#L348)、[普通 HTTP](../../morphz/src/web/types.rs#L329)、[Rust SDK](../../morphz/src/sdk/types.rs#L53)、[TypeScript SDK](../../sdk/typescript/src/index.ts#L309)、Runtime 内部消息选项及能力声明。默认不发送字段，显式值随请求冻结。错误值在接受前拒绝。检查普通消息和 Session IO 各自的重复 ID、重试、重开与定向补充。
- **应用**　Desktop 和 Web 普通聊天保留应用输入，默认省略偏好。明确执行的按钮、后台事项和已确定的领域工作直接 Work。需要讨论的入口可选择 Chat。手机和第三方可以复用同一接口。无需界面关键词判断或新权限弹窗。
- **回归**　先跑第 2 节八组，再交叉覆盖第三方注册格式、仅可选非 Chat 返回、必需结构化返回、附件、读写目录、标注开关、显式和隐式升级、冷启动与热追问。A 在后台工作时 B 在同一会话闲聊，随后 B 主动查 A 进度。验证不误打断、不混用权限，升级与重启后只产生一次有效写入和一次公开交付。
- **成本**　同一套 Work 工具固定不变，比较始终 Work、默认自动和上层明确选择三组。分别测纯聊天、突然要求工作、连续工作、工作后短追问和跨端并发。按成功交付计全程成本，同时看首次有用输出时延、额外推理次数、误升档、漏升档、正文和标注。与工具精简实验分步做，再做组合回归。

相关背景见[原始姿态设计](../morphz_v0_3_context_prompt_and_posture_design_v1.md)。当前协议见[OpenAPI](../openapi.json)与 [TypeScript SDK](../../sdk/typescript/README.md)。
