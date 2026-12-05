# Runtime、SDK 与 Desktop 接口审查：首轮盘点

日期：2026-11-16。状态：接口清点和首轮差异核对完成；全接口语义评审尚未完成。

后续修复和进一步审查见 [API 审查结果与修复边界](api_review_results_2026_11_16.md)。
以下保留首次盘点的历史状态、数量和验证结果；不代表修复后的当前状态。

本轮记录现有设计，不新增功能、不改产品代码。审查材料不能替代用户的设计 review、
跨版本兼容验证、数据库查询计划验证或原应用验收。

配套材料：

- [完整接口及参数签名清单](/Users/shafreeck/.codex/worktrees/linux-policy-service/Morphz/docs/audits/api_surface_catalog_2026_11_16.md)
- [机器可读清点与源码基线](/Users/shafreeck/.codex/worktrees/linux-policy-service/Morphz/docs/audits/api_surface_inventory_2026_11_16.json)
- [三个 SDK 分页契约的隔离探针（已改为验证修复）](/Users/shafreeck/.codex/worktrees/linux-policy-service/Morphz/docs/audits/api_surface_probes_2026_11_16.mjs)

## 1. 结论与范围

当前不是一份「Runtime API」同时覆盖所有调用方：Rust Facade、HTTP、TypeScript
Client、应用逻辑操作和第三方认知应用协议各有边界。先把这些边界和实际调用对齐，
再决定保留、合并、收窄或废弃什么，不能按接口数量直接删除功能。

已经确认四个读取边界缺口：

1. TypeScript 会话列表丢弃 HTTP 的续页信息，也不允许传入游标。
2. TypeScript 历史事件方法没有向前翻旧消息所需的参数，并丢弃服务端返回的翻页信息。
3. TypeScript 审批列表不能请求下一页；返回类型也没有声明当前服务端的续页字段。
4. Rust SDK 保留的旧会话列表方法仍走无行数上限的数据库读取；已有独立的分页方法。

前三项通过真实 SDK 类配合内存 fetch 替身复现；第四项有 SDK → Runtime →
SQLite/PostgreSQL 查询的源码证据，未在业务数据库运行压力查询。尚未证明这些缺口
导致原 Desktop 的某个现象；Desktop 目前有独立的 Runtime HTTP 适配层。

## 2. 接口数量：先明确计数口径

| 表面 | 当前清点 | 解释 |
| --- | ---: | --- |
| Runtime 主 HTTP 服务的 `/api/` 方法与路径组合 | 201 | 包含运维、参与者、实验和旧别名；不是 201 项稳定公开承诺 |
| 同一服务全部显式方法与路径组合 | 209 | 额外包含静态资源、健康、指标和 WebSocket 握手；共 173 个不同路径 |
| 条件启用的托管入口预留 | 1 | `remote-store` 且配置 gate 时，另有私有 admission 路由，单列、不计入上行 |
| Rust `MorphzSdk` 公开方法声明 | 168 | 已计入 `sdk/api_connections.rs` 的另一块实现；含构造器、4 个旧别名和 Runtime 逃生口 |
| TypeScript `MorphzClient` 公开方法 | 27 | 含 4 个标记废弃的旧 ROM 方法；其余 23 个也不等于完整 Runtime 能力 |
| Desktop/Web 共享应用逻辑操作 | 161 | 展开普通注册表及 10 个认知应用、7 个应用窗口操作；不是 161 个 Runtime HTTP 端点 |

清点排除测试服务器、隐式 HEAD/OPTIONS 和 fallback 静态服务。不把出站 HTTP 客户端
当成服务端接口。HTTP 每项均定位到注册位置及 handler 签名；参数类型、源码位置、
SDK 签名与应用操作名见同目录的清单文件。

清点基线、源码摘要和机器可读条目记录在 JSON 中。条目上的 namespace 仅帮助分组，
不构成鉴权结论。后续逐项 review 才确认实际 Principal、Operator 和执行节点权限。

## 3. Desktop 现有能力与权威归属

下面是现有实现入口的分类，不是每项已完成原应用验收的声明。

| 用户能力 | 主要归属 | 当前调用路径 |
| --- | --- | --- |
| 主对话、历史、讨论、流式输出 | Runtime 的 Session、输入和执行事实；应用保留项目、对象及输入证据范围 | 共享应用调用 → `RuntimeBridge`/feed → Runtime HTTP、Session IO、事件通道 |
| 任务状态、持续目标、调度、审批、待答问题 | Runtime 执行事实和授权；应用做有界、明确来源的展示 | 应用 execution/objective/schedule 操作 → 各自 Runtime 控制及读取接口 |
| 项目、会话目录、事项及事项执行绑定 | Platform 对象及其版本；Runtime 执行事实独立 | 共享应用领域操作；事项与执行通过稳定 ID 关联 |
| 文档、图片、交互对象、剧本、阅读器 | 各所属认知应用的原件、版本和操作；Platform 保存目录入口 | 应用领域服务及认知应用协议；不能由 Runtime API 擅自接管原件 |
| 本地文件、目录授权、浏览器、终端 | Host/执行节点能力和相应领域授权 | 本机适配或明确的远端接口；原件定位、权限和物理操作不能由 UI 文本代替 |
| 模型、上下文容量、评估和权限设置 | Runtime 的模型/会话配置；应用解析和呈现 | 专用 Runtime HTTP 客户端；不能与普通参与者权限混为一谈 |
| 个人资料、通知、应用安装与窗口 | Platform/应用 Host 的相应操作；有的资料投影写入 Runtime Custom | 同一领域操作经 Desktop IPC 或 Web HTTP 适配 |

Runtime SDK 与 `application/packages/cognitive-app-sdk` 也要分开：前者接入 Runtime，
后者定义第三方领域服务和原件协议。后者的专业数据不应迁入 Runtime 或宿主数据库。
本次没有宣称已穷尽第三方协议中所有导出类型、浏览器桥和原生 IPC 能力。

## 4. 已确认问题

### A1：TypeScript 会话列表的分页契约丢失

- HTTP `SessionListQuery` 支持 `cursor`、`limit`、筛选条件；默认每页 50、最多 200。
- HTTP 返回原生 `RuntimeDirectoryPage`，含 `has_more` 与 `next_cursor`。
- `MorphzClient.listSessions(principal, includeArchived)` 只返回 `result.sessions`。
- 通过该 SDK 方法无法拿到下一页游标，也没有参数表达下一页读取。
- 隔离探针让服务端替身明确返回 `has_more: true` 和游标，真实 SDK 仍只返回数组。

影响：SDK 调用方若把这个数组当成完整目录，会漏掉首屏之后的会话。
这不是数据库没有分页；缺口位于 SDK 的参数与返回契约。

证据：`sdk/typescript/src/index.ts:464`；`morphz/src/web.rs:258,4696,5060`；
`morphz/src/memory/directory.rs:128`。

### A2：TypeScript 历史方法无法表达已有的向前读取

- HTTP `EventQuery` 支持 `before_sequence`、`after_sequence`、`conversation_only`、
  `scope`、`discussion_id` 等字段，并校验不允许同时使用前后游标。
- HTTP 返回 `events`、`next_before_sequence`、`latest_sequence`。
- TypeScript `sessionEvents` 仅暴露 `afterSequence` 与 `limit`，只返回数组。
- 已用内存替身确认 `next_before_sequence` 被丢弃；额外传入的 `beforeSequence`
  也不会成为 HTTP 参数。调用方自行绕过类型多塞字段不是有效 API。

影响：通过该方法无法实现服务器已经支持的「先读最新、按需读更早」调用方式；
也不能表达当前的主对话/讨论读取范围。已有向后补事件的方式仍然存在，不能据此
声称所有历史读取完全不可用。

证据：`sdk/typescript/src/index.ts:580`；`morphz/src/web.rs:796,9212,9325`。

### A3：TypeScript 审批列表缺少续页请求和类型信息

- Runtime 的 `SessionApprovalPage` 当前含 `approvals`、`truncated`、`has_more`、
  `next_cursor`。
- HTTP 接受 `ApprovalPageRequest` 的 `cursor` 和 `limit`，默认 50、最多 200。
- SDK 的 `sessionPendingApprovals` 没有分页参数；`SessionApprovalPage` 类型只声明
  `approvals` 和 `truncated`。
- 此方法直接返回 JSON，**没有运行时丢弃**额外字段；问题是类型未表达且不能请求
  续页。这与 A1 的实际丢字段不同。

影响：通过标准 SDK 不能逐页查看后续待审批项，不能靠先处理前面的请求来替代分页。
审批权限、版本 CAS 和相同决定的重试语义应继续由 Runtime 权威实现。

证据：`sdk/typescript/src/index.ts:211,508`；`morphz/src/web.rs:4012`；
`morphz/src/runtime/session_approval.rs:79`；`morphz/src/memory/approval_page.rs:12`。

### A4：Rust SDK 旧会话列表仍能发起不受限读取

- `MorphzSdk.list_sessions` → `MorphzRuntime.list_principal_sessions` → Store。
- SQLite 与 PostgreSQL 实现均按参与关系过滤、排序后 `fetch_all`，没有分页上限。
- 旁边已有 `list_sessions_page`，能把作用域和页预算送入原生目录查询。
- 当前源码中该旧 SDK 方法的直接调用主要在测试；不据此声称原 Desktop 正通过它
  全量扫描，也不声称业务数据库已经发生由此引起的性能故障。

这是对「所有产品读取有界」原则的接口缺口。修复时应审清旧方法的用途和调用者，
不能通过截断数组、静默漏记录或自动读取所有页来掩盖问题。

证据：`morphz/src/sdk.rs:4866,4879`；`morphz/src/runtime.rs:3946`；
`morphz/src/memory/sqlite.rs:10952`；`morphz/src/memory/postgres/session.rs:329`。

## 5. 需要 review 的设计取舍，尚不判为运行 bug

### D1：稳定 SDK 到底承诺哪一组能力

接入文档定义的是较小的 Session Service。如今 Rust Facade 同时含参与者操作、
全局密钥与 Provider 控制、执行节点、调度、训练轨迹、Custom 和内部 Runtime 入口。
TypeScript SDK 仍较窄；原 Desktop 的结构化输入使用 `/io/messages`，流式输出使用
`/io/stream`，没有统一走 `MorphzClient`。

需要确认：稳定参与者 API、受信 Host/Operator API、实验 API 各自是什么；哪些需要
SDK 封装，哪些故意只供内部使用。公共 `pub` 或 HTTP 路径存在不自动表示稳定承诺。
没有证据证明 Operator 功能已经被越权调用，不能把表面混杂直接说成权限漏洞。

### 分页的职责

分页的过滤、授权、排序、索引 seek 和行数/字节限制由 Runtime/领域服务及数据库
负责。SDK 透传调用方的游标和页大小，返回完整的一页结果和续页/完整性信息。
界面或其他调用方在实际需要时请求下一页。SDK 不暗中循环翻页，也不拉全量后
在内存切片；修复 A1/A2/A3 不需要在 SDK 再实现数据库分页算法。

### D2：应用边界的类型约束不均匀

`ApplicationCaller.call(method, params?: unknown): Promise<unknown>` 与通用
`ApplicationReply.value` 没有把方法名和输入/返回类型绑定。窗口 API 已有更精确的
request/response 映射；服务层和不少调用方仍有 Zod 校验。

需要评审能否将已有领域 schema 作为同一权威来源，减少调用方重复拼装及校验，
同时保留跨进程边界的运行时验证。这里不是「没有任何校验」，也不意味着要自动
生成一套新的接口或替换所有领域操作。

### D3：公开参数的一致性与实际合法状态

例如 Session 实际状态是 `active | archived`，TypeScript 更新/返回类型却使用
`string`；消息引用在 Rust 中有具体变体，TypeScript 使用宽泛对象数组。
这降低调用者在编译时发现错误的能力。

模型支持的思考档位则必须来自实际能力，不能为了类型收窄把未来模型档位封死。
缺省、显式 null 恢复继承、一次性覆盖与修改默认值应逐项对照，不可统一猜测。

### D4：更新文档、命名和错误协议的范围

HTTP 接入文档的「最后按实现导出」仍是 2026-09-02，核心说明仍推荐事件轮询，
未描述目前 Desktop 的结构化输入主链路。文档已经有后续局部修订，不能简单认为
整篇自该日期后完全没改过。

`tasks.*`、`task.*`、`execution.*`、`objective.*` 等不同名字可能对应不同权威和
生命周期。应逐项写明边界，不能仅因名字相似就合并。SDK 的结构化错误、应用
领域错误及 HTTP 的归一化层也要画出映射，保留未知结果与原命令身份。

## 6. 评审顺序与逐项检查表

先审一条完整链路，避免按文件顺序看几百个函数：

1. **普通输入与补充**：UI 输入 → 应用操作 → Runtime Session IO/Chat → 持久回执 →
   流式展示 → 最终完成、等待、失败；核对重复发送、原线程指向和多线程隔离。
2. **读取与订阅**：最新页、更早页、精确来源跳转、讨论筛选、断线补缺口；核对页/
   字节预算、完整性、授权、游标和索引计划，健康空闲不得轮询。
3. **执行控制**：Thread、Objective、Schedule、Job、事项执行绑定；明确暂停、继续、
   取消、删除各自影响，命令回执不等待列表刷新。
4. **人工输入和审批**：问题归属、可选项、答复身份、权限租约、CAS、重复提交及过期。
5. **模型与上下文配置**：能力发现、档位、容量、继承、一次性覆盖和 Provider 凭据。
6. **项目及认知应用**：Platform 与原件所有者、领域操作、Host 能力、版本和授权撤销。

每个 API 的评审记录应包含：

| 项 | 必须回答 |
| --- | --- |
| 场景及调用者 | 谁在什么动作/事件下需要调用；是否有真实调用者 |
| 权威归属 | Runtime、Platform、认知应用或执行节点中的谁负责 |
| 参数 | 必填、可选、默认、null、互斥组合、长度/行数/字节预算 |
| 权限 | 真实发起人、当前参与关系、Operator/Host/执行节点权限；对象 ID 不是授权 |
| 读与写 | GET 不因读取认领身份；提交只做声明的领域操作；不暗中重发或切换模型 |
| 回执 | 命令 ID、修订/generation、幂等、冲突和未知结果；接收不等于执行完成 |
| 结果及错误 | 机器可判断、不能丢游标或原错误归属；失败保留原数据和草稿 |
| 订阅 | 先订阅再闭合初始缺口、重连游标、忙时事件不丢、权限撤销；不靠健康扫描 |
| 生命周期 | 删除/取消是否影响子对象、周期、物理任务和历史；不可产生虚假完成 |
| 验证 | 参数边界、两种数据库、索引计划、并发/撤权/重试；原应用与合成验证分开 |

## 7. 本轮验证边界

- 已运行 `sdk/typescript` 的 `npm test`：16 项通过，零跳过。
- 已运行本目录的隔离探针：A1/A2/A3 的基线行为复现；所有请求由内存 fetch 接管。
- TypeScript 方法数以源码声明清点，并通过实际类原型方法名独立核对。
- HTTP 注册的 209 项全部定位到 handler；Rust 另外一块 SDK 实现也纳入清点。
- 未调用业务 Runtime、未读取业务数据库、未改变模型/权限/草稿/线程，未重启应用。
- 未构建 Rust、未触发发布或 GitHub CI；本轮没有产品实现变更。
- 尚未逐一完成 201 项 HTTP 操作的权限和全部参数组合验证，也没有声称原应用
  已验收、全仓测试通过或所有 SDK 能力已经完整覆盖。

已有测试是局部契约和回归证据；本次发现的缺口说明仍需补齐设计 review 和边界用例。
后续修复应按这些实际问题建立独立回归，不靠放宽门槛、重跑或减少可见数据收口。
