# API 审查结果与修复边界

日期：2026-11-16。第 1–4 节保留初审和原四项修复时的源码快照；六组后续整改见第 5 节。
范围：已有 Runtime HTTP、Rust/TypeScript SDK，以及 Desktop/Web
共享应用操作的入口和调用关系。初次四项修复未增加产品功能、HTTP 路由或 SDK 方法。

后续有界读取整改增加/替换了读取方法和页类型，不增加业务功能或 HTTP 路径。
初审数量与行号不代表整改后的最新签名。

本次是源码与契约审查，不是「所有 API 已通过运行时验收」的声明。四个原始缺口的
修复和下述额外发现分开记录；未通过项不因现有 CI 通过而变成通过。

## 1. 已有接口数量如何理解

- Runtime 主 HTTP 服务有 201 个 `/api/` 方法/路径组合；含 Operator、参与者、
  执行节点、实验协议及旧别名，不应宣传成 201 项稳定外部 SDK 承诺。
- TypeScript Client 仍是 27 个方法，其中 4 个为已有的旧 ROM 路径方法。它是较窄的
  Session/Operator Client，不是 Desktop 全部能力的封装。
- Rust `MorphzSdk` 原有 168 个公开方法声明；删除无界列表方法后为 167 个。
  Rust 是受信嵌入接口，HTTP 适配器仍须先验证服务凭证；不能把可传入一个
  `principal_id` 的 Rust 函数直接变成任意客户端都能调用的网络入口。
- 应用的 161 个逻辑操作覆盖 Platform、各认知应用和 Host。它们有共同的应用会话，
  但不都属于 Runtime，也不应为了减少 API 数量而合并成一个万能写操作。

**设计判断：数量本身不足以判定过度设计。当前更实际的问题是稳定/内部表面没有
统一的审查目录、SDK 与 HTTP 契约有漂移，以及部分集合读取尚未遵守有界原则。**
保留现有业务职责；先修这些契约问题，不在本轮重命名几百个方法或重做分层。

## 2. 原四个缺口的处理

| 编号 | 修改 | 保留的边界 |
| --- | --- | --- |
| A1 | TS `listSessions` 接受 options，返回 `SessionPage`，完整保留续页信息 | 一次调用只读一页；Principal 和服务凭证不变 |
| A2 | TS `sessionEvents` 返回页对象，支持前后游标、主对话/讨论范围及已有回合筛选 | 前后游标互斥；不自动补全历史或扩大范围 |
| A3 | TS 审批列表支持 cursor/limit，并补齐 has_more/next_cursor 类型 | 没有改审批权限、作用域、版本 CAS 或决定重试语义 |
| A4 | 删除 Rust SDK → Runtime → 两种 Store 的旧无界会话列表链，改用已有 `list_sessions_page` | 无静默截断、无自动翻页、无 schema/数据迁移 |

参数以 Runtime 的现有合法范围为准：会话/审批每页 1–200，事件 1–1000。
省略页大小时由 Runtime 决定默认值。SDK 的工作是传递契约，不是实现数据库分页。
原 SDK 的位置布尔值改成 `options.includeArchived`；仓内调用已核对并迁移。

## 3. 额外发现并修复的契约问题

### F1：目标详情入口需要先认证，再判断身份与归属

`handle_read_objective` 直接调用 `authorize_objective_request`；该 helper 原先验证
Operator 或 Principal 参与关系，却没有先确认普通请求的服务凭证。
身份 Header 是经过认证 Gateway 的断言，不能独立充当凭证。

在共享 helper 的最前面补回服务凭证检查。回归覆盖：无凭证、错误凭证、只带真实
所有者身份 Header 均返回 401；合法 Gateway 所有者可读、其他参与者被拒绝，
合法 Operator 仍可执行原本获准的读取。其他目标操作复用同一认证边界。
已有的单用户 Default 模式在未配置管理凭证时仍按原契约工作；本次没有把它改成
必须配置 Gateway，也没有扩大 Gateway 到 Operator 的权限。

证据：`morphz/src/web.rs` 的 `authorize_objective_request`、`handle_read_objective`
和 `trusted_gateway_requires_principal_and_fences_cross_identity_sessions`。

### F2：SDK 消息 options 不得替换明确传入的正文和命令 ID

原 JSON 顺序是 `{ text, client_message_id, ...options }`。JavaScript 调用方或动态
对象若意外携带同名字段，会替换显式参数，破坏原文和重试身份。
改为先展开 options，再写入显式正文与命令 ID；其余合法选项仍原样传递。
没有新增提示词、强制模型规则或自动重试。隔离测试检查真实序列化结果与请求次数。

### F3：SDK 浏览器 transport 不能以 SDK 实例作为 host fetch 的 receiver

保存原 transport，再用普通函数调用它，避免将 `this` 绑定到 SDK 实例。
测试用有 receiver 约束的替身验证调用方式；它不是 Safari 原机验收的替代品。

### F4：参数与返回类型按现有 wire 修正

- Session 状态限定为已有的 `active | archived`。
- 消息引用使用已有的 `{ kind: 'session', session_id }` 变体。
- 审批提供的是 `lease_duration_secs`，不是 SDK 原先声明的 `lease_expires_at`。
- 暂存附件中的 SHA256 和已消费事件字段在 wire 上允许 null，类型相应修正。
- 模型思考档位继续按真实模型能力校验，没有写死为某几个静态档位。

这些修改只修正已有字段与调用行为，没有扩展领域能力。

## 4. 其余接口的审查结论

### R1：Context 级活跃集合用于较窄的 Session 操作——未通过分页边界审查

`GET /api/contexts/:context_id/activations` 和构造 Session observation-snapshot 的
`model_attempt_snapshot_event` 都调用 `active_thread_activations(context_id)`。
它最终在 SQLite/PostgreSQL 调用 `list_context_thread_activations(..., false)`：
查询整个 Context 的 queued/running 行，`fetch_all`，没有页限制。

观察快照随后仅保留所选 Session 需要的尝试，但父级 Context 范围不能授权读取全部
相关行。下一步应让界面清单使用有界索引页，让观察快照精确读取所选 Session/已选
尝试的活跃元数据，并在达到预算时保留明确的完整性边界。不能简单 truncate。

证据：`morphz/src/web.rs` 的两个上述入口；`morphz/src/runtime.rs` 的
`active_thread_activations`；`morphz/src/memory/sqlite.rs` 和
`morphz/src/memory/postgres/activation.rs` 的 `list_context_thread_activations`。

同类问题还在会话取消路径：`cancel_session_threads_before` 先调用
`list_context_threads(context, false)` 读取整个 Context 的 open Thread（两种数据库
都是无 LIMIT 的 `SELECT *`），再在内存按 Session 和创建时间过滤后逐项取消。
权限范围没有因此扩大到取消别人的 Thread，但读取范围、正文物化和命令延迟仍不
合格。应按 Session 和取消截止点进行索引批次处理，保留并发创建、修订冲突、
未知结果和批次完成边界；不能只把 Vec 改为 truncate 后漏掉剩余应取消的任务。

证据：`runtime.rs::cancel_session_threads_before`；`memory/sqlite.rs` 与
`memory/postgres/thread.rs` 的 `list_context_threads`。本轮没有对真实 Session 发取消
命令，也没有把这个源码发现说成已复现某次用户操作延迟。

### R2：Custom 配置集合——未通过分页和正文按需读取审查

Operator 的 `/api/agents/:agent_id/custom` 与旧 `/rom` 集合路径复用
`list_custom_as_operator`。两种数据库均查询指定 Agent/私有范围的全部 head/version
记录并 `fetch_all`，返回包含正文和编辑状态的 `Custom`，没有分页。

参与者不能借 Principal Header 取得 Operator 权限，这里的问题是读取预算和正文
加载边界。应将元数据目录分页与精确版本正文读取分开，并让 SDK 保留续页信息。
Thread 的冻结 manifest、编译时完整性和模型实际可见性属于另一条链，不能为了
目录预算截断它们而制造看似完整的 Context。

证据：`web.rs::handle_list_custom`；`sdk.rs::list_custom_as_operator`；
`memory/sqlite/custom.rs::list_custom`；`memory/postgres/custom.rs::list_custom`。

### R3：附件暂存集合——未通过按需和索引边界审查

`GET /api/sessions/:session_id/attachment-stages` 经 SDK 进入
`MessageAttachmentStaging::list`。它会枚举整个 Session 的暂存目录，逐项读取
manifest、取锁、核对授权，然后按 client_message_id/过期时间过滤，最后内存排序。
单文件和单消息的附件大小限制不能限制 Session 历史暂存目录的增长。

这是文件目录扫描，不应误写成 SQL 全表扫描。修复需要明确暂存索引的权威与续页
生命周期，并保持已上传字节、草稿身份、所有者、上传 offset 和消费幂等性。
按输入 ID 查询也必须命中索引，不能只在扫描结束后过滤。

证据：`morphz/src/model_input.rs::MessageAttachmentStaging::list`。

### R4：Provider 列表 GET 有维护副作用——未通过职责审查

`GET /api/runtime/providers` 调用 `prune_unfinished_oauth_accounts`，会读写配置、
删除旧未完成账号、更新路由/状态和凭据元数据。即使清理判据本身检查了持久状态，
打开列表也不应成为维护写入的隐式触发器。

需要将读取与既有维护/恢复职责分开，保留对未完成账号的明确诊断；不能为了让
列表看起来干净而在 GET 中删除，也不能简单恢复旧执行别名。

证据：`web.rs::handle_provider_control_snapshot`；
`sdk.rs::prune_unfinished_oauth_accounts`。

### R5：密钥/配置目录与发现动作混合——未通过完整读取预算审查

`GET /api/runtime/secrets` 同时取全部已管理元数据、后端状态、导入候选和近期使用。
`SecretStore::list` 是内存目录的完整复制；`import_candidates` 还调用各后端的
`list_aliases` 后再过滤、排序。近期使用有 100 条上限，不能替其他集合提供上限。

没有运行真实后端查询，也没有证据把本次读取直接认定为用户之前系统弹窗的根因。
设计上仍应把日常元数据页与用户明确请求的后端发现分开，分别约束行数、字节与
超时，避免打开页面就串行等待外部凭据后端。

证据：`web.rs::handle_list_managed_secrets`；
`secret_store.rs::list`、`secret_store.rs::import_candidates`。

### R6：有限行数、续读与字节预算——契约仍未闭合

例如 Rust `list_execution_jobs` 最多 1000，`list_capability_leases` 也有限制，但
返回 Vec，缺少分页游标/完整性元数据；Thread family 则有 64 条和 has_more，但没有
续页。它们与已经分页的 HTTP inventory 不是完全相同的表面。

「最近 N 条」或固定进程内 retention 可以是明确的快照接口，普通目录则必须可
继续读取。应逐项明确用途与完整性语义，不能一律把数组当成全集，也不能在 SDK
偷偷读完所有历史。这是 API 契约判断，不靠把上限再加大来解决。

行数有界也不等于字节有界。例如会话目录返回完整 `title`：HTTP 创建/更新入口已
规范化为最多 200 字符，但受信 Rust SDK → Runtime → Store 创建链直接保存字符串，
没有同一字段约束。不能将「HTTP 入口有上限」误判为所有写入均有上限。
`RuntimeDirectoryQuery` 的校验约束了行数、点选 ID 和 cursor，却不独立约束返回
字符串的总字节。HTTP 请求 body 上限也不是多个记录组成的目录页字节上限。
应明确元数据字段在不同入口的约束与页字节预算、历史超长记录
的可见性和可继续读取语义，不能通过静默裁剪原文掩盖问题。本项目前有源码证据，
未在业务数据库注入超长记录或宣称已完成对抗测试。

证据：`web.rs::bounded_title`、`handle_update_session`；
`sdk.rs::create_session_with_evaluation`、`runtime.rs::create_session_for_principal_with_evaluation`；
`memory/sqlite.rs`、`memory/postgres/session.rs` 的创建方法；
`memory/directory.rs::RuntimeDirectoryQuery` 及目录 SELECT。

## 5. 权限设计的明确边界

| 表面 | 应由什么证明权限 | 已核对的边界 |
| --- | --- | --- |
| Operator 配置、密钥、全局诊断 | 独立管理凭证 | Gateway 令牌与 Principal 不替代 Operator；内部错误不回传凭据细节 |
| Session 参与者 | 服务凭证 + 经过认证的 Principal + 当前参与关系 | 输入/审批/历史不能凭模型正文、Session ID 或游标取得权限 |
| 目标 | 服务认证后，从真实 coordinator Session 校验参与关系 | F1 修复凭证先决条件；写操作保留修订检查 |
| 执行节点 | 配对/挑战证明或设备凭证；Job/claim/generation 由 Runtime 核验 | 不因为没有 Gateway Bearer 就判成未鉴权；配对码也不等于全局管理令牌 |
| Artifact 字节通道 | 设备凭证 + 精确 Job/claim + 传输方向、offset、digest | 不能将节点 ID 或路径本身当作授权 |
| OAuth 公共回调 | 活跃、短期、不透明 state；消费后不可重放 | 是明确例外，不应套用 Operator Header；有现有拒绝未知 state 的回归 |
| 实验协同网络 | 自身签名 envelope/nonce/身份；未编译时明确拒绝 | 公共身份广告不等于公开全部业务；不借用本机默认 Principal |
| Desktop/Web 应用 | 认证后的 ApplicationSession 与 access；领域服务再核对象和版本 | 本机 IPC 与 Web HTTP 适配到相同领域操作；Host-only 权限不由 renderer params 提供 |
| 第三方认知应用 | Host 认可的精确应用版本、授权、领域 actor/delegation 和回执 | 公共 facade 不包括 Host 私有操作；对象引用不是原件读取权限 |

这张表记录源码中的职责划分。除本轮明确运行的测试外，不将现有测试文件或静态
关键字检查当作所有权限组合已运行、所有撤权竞态已验证的证据。

## 6. 参数与接口设计收口

### 按调用族核对的设计边界

完整方法、路径、参数载体与源码位置见 [首轮清单](api_surface_catalog_2026_11_16.md)。
该清单是修改前的定位快照，不能把它的行号或源码摘要当成本次修改后的版本。
下表按调用族记录审查判断；「已有分页」只说明源码上的接口能力，不表示所有索引、
撤权时序和异常组合已经实测通过。明确失败项仍按 R1–R6 保留。

| 调用族 | 设计和参数判断 | 权限与读取边界 |
| --- | --- | --- |
| Agent / Context / Session 目录 | 已有 cursor/limit 与筛选；SDK 应保留页对象，不能把当前页声明成全集 | Operator 全局目录与 Principal 会话目录分开；A1/A4 已修复 |
| Session 创建、独立上下文、挂载与身份绑定 | existing/new/from-mind 是不同来源操作；不能合并为只传 ID 的隐式猜测 | 服务认证、真实 Principal、参与关系与挂载规则共同限制；不是有 Session ID 就能绑定 |
| 输入、补充、重试与按 client ID 查回执 | 正文、稳定命令 ID、dispatch_mode 各有职责；重试不能换命令或修改原文 | Session 参与者；F2 修复 SDK 覆盖参数；接收回执与执行完成分开 |
| Session 历史 / 时间线 / 讨论 | 序列游标与时间线复合游标是不同投影；保留各自续页和 scope | Session 权限和讨论 Principal 范围；A2 修复已有 wire 的透传 |
| Session IO / SSE / WebSocket | 事件补缺、流式增量、正文分块是不同传输职责，不应靠轮询串起来 | 先认证再授权范围；初始/重连补缺有界；不将已存在测试当成本轮全覆盖证明 |
| 原消息 / 附件 / 资源正文 | 单对象精确读取与分块 offset 保留，目录不应顺带预取正文 | 先核对 Session 和来源关系；附件暂存清单存在 R3 |
| Session / 全局审批 | 参与者决定与 Operator 管理入口不同；决定保留版本、作用域和重复语义 | 服务认证 + 所属 Session 或 Operator；A3 修复 SDK 续页 |
| Objective / Thread / Schedule 控制 | 暂停、恢复、取消、删除的生命周期不同；修订/generation 不能抹平 | Objective 的 F1 已修复；Context 全局控制仍是 Operator 表面 |
| Scheduler / Thread 记录 / 组成员 | 已有 collection、独立游标和 expected_revision；父级页不授权全部子记录 | 元数据页与正文详情分开；Activation 与观察快照存在 R1 |
| 执行节点 / Target / 租约 | 配对、连接、心跳、租约与 Job claim 各有权威，不宜合成万能 token | Operator 配对与设备证明分开；部分目录完整性需按 R6 明确 |
| Job / Terminal / Artifact 传输 | sequence、offset、digest、claim 与命令 ID 不可相互替代 | 精确 Session/Job/设备关系；有界 Vec 的续读契约存在 R6 |
| 模型、预算与评估设置 | 省略、null 恢复继承、一次覆盖、默认设置分别处理；档位来自模型能力 | Operator 配置权与普通 Session 输入权不同；不为修分页改模型路由 |
| Provider / OAuth / 密钥 | 发现、测试、授权是显式动作；公共 callback 需要不透明短期 state | Operator 管理、OAuth state、凭据后端各自校验；读取副作用和预算存在 R4/R5 |
| Custom / 旧 ROM 别名 / Thread manifest | 四个旧路由明确兼容同一权威，不应自动重试到旧路径 | Operator 限制不等于读取已合格；集合正文加载存在 R2 |
| Recall / 搜索 / 投影诊断 | 搜索页、精确 frame、重建命令分别保留；候选上限不等于全库索引成本已证明 | Context 的 Operator 诊断；独立统计/重建不能成为页面常规读 |
| 状态 / 最近 trace / Harness 目录 | 最近 N 和固定 retention 必须明确叫快照；不能据数组形状暗示全集 | Operator；仍需区分配置目录上限与普通历史分页，不作全表已通过承诺 |
| 实验协同协议 | 与稳定 Session API 分开列；未编译时拒绝，不默默降级 | 签名 envelope、自身身份与重放边界；不是 Gateway Header 模型 |
| Application / Cognitive App / Host | 161 个操作按权威分组有理由；unknown 通道需靠领域 schema，而非 UI 自证 | 共享 dispatch、ApplicationSession、领域 access/revision；Host 私有操作不进入公共 facade |

### 后续收口原则

1. 明确稳定 Session Client、Operator、执行节点、实验协议的支持表；Rust 的
   `runtime()` 仍是内部逃生口，不能对外据此承诺所有实现细节。
2. 默认值由权威服务定义；SDK 做参数传递和明确的非法组合检查，不制造第二套
   状态机。null 恢复继承、缺省不改、一次性覆盖和修改默认要分别记录。
3. 命令成功发布原生回执；取消/删除/暂停不等待列表重读。命令身份、CAS、未知
   结果与草稿不因传输重试改变。
4. 通用应用调用的 unknown 传输边界不能替代领域 schema，也不意味着目前完全没有
   校验；可复用已有 request/response 映射，避免另造业务协议。
5. 不根据方法名相近就合并 `tasks.*`、`task.*`、`execution.*` 与 `objective.*`。
   Platform 事项、执行绑定与 Runtime Goal/Thread/Job 是不同权威。
6. 已更新接入文档里「健康等待就轮询」的旧建议，改为先订阅、初始/重连有界补缺、
   明确需要时读更早页。HTTP 命名与 SDK 的对象字段映射在清单中保留。

## 7. 验证记录

| 验证 | 结果与证据范围 |
| --- | --- |
| TypeScript SDK 全部现有及新增测试 | Node 22.23.5（与 CI 同主版本）、本机 Node 25.8.1 各 23 项通过，零跳过；真实 SDK + 内存 fetch，覆盖请求次数、游标、权限错误与禁止隐式回退 |
| TypeScript 严格类型检查 | `tsc --noEmit --strict --module nodenext --target es2023`，SDK 与全部 SDK 测试通过 |
| 独立分页探针 | A1/A2/A3 均保留原生页；共 3 次 mock 请求，无真实网络或业务 Runtime 读取 |
| Rust SDK 测试 | `sdk::tests::` 9 项通过；含 Principal 隔离、分页、撤权重查、订阅与精确引用 |
| 目标 HTTP 鉴权回归 | `trusted_gateway_requires_principal_and_fences_cross_identity_sessions` 1 项通过；含本次新增的无凭证/错误凭证/真实所有者 Header 反例 |
| 身份目录持久化回归 | `principal_directory_is_many_to_many_and_survives_restart` 1 项通过；原旧列表调用已迁移到原生页 |
| SQLite + PostgreSQL 原生页和实际查询计划 | `runtime_directory_keyset_pages_sqlite`、`runtime_directory_keyset_pages_postgres` 共 2 项通过；PostgreSQL 的 ignored 测试显式启用，使用独立临时集群而非业务数据库 |
| CI 改动影响规则 | 24 项通过；SDK 测试纳入已有 Runtime 门控的 Check & Lint，纯 Desktop 视觉改动不因此开启 Runtime 全套检查 |
| Rust 所有 target 编译检查 | `cargo check --locked --release --features remote-store --all-targets` 通过，包含迁移后的 conformance 测试调用和 CLI 编译 |
| 格式与 diff 空白检查 | `cargo fmt --all -- --check`、`git diff --check` 通过 |

两种数据库的页测试使用超过一万条无关/归档记录、重复排序时间、授权范围和大正文
fixture，核对游标推进、无遗漏/重复、相关页的预算与真实 EXPLAIN 结果。PostgreSQL
保留正常 planner 设置，并在构建完对抗数据后更新统计信息；未通过禁用扫描或加大
页上限来让断言通过。目录测试不代表 R1–R6 的其他查询已经通过同样验证。

Rust 功能验证使用 `--locked --release --features remote-store`，仅在本次调用中设置
`profile.release.package.morphz.opt-level=1`，并禁用增量缓存、限制为一个构建 job。
没有改项目的构建配置或测试阈值；该产物不作为正式发布包或性能基准。较早一轮
默认 release 编译已主动停止，不记作测试通过。合计运行的相关 Rust 测试为 13 项，
不是 1,864 项库测试或全仓 CI 全部通过。

隔离 PostgreSQL 集群验证后已停止，并清理其临时数据；未使用用户已有的 PostgreSQL。
现有 Runtime、Desktop、模型、草稿、会话和业务执行没有切换或重启。本轮不发布版本，
不推送 GitHub，不向业务任务发送消息或控制命令，也不把合成 fixture 当成原应用验收。


## 5. 六组后续整改

实现与回归边界见 [六组 API 读取边界整改](api_read_boundaries_2026_11_16.md)。
第 4 节保留的是初审发现，不再作为当前未修复清单。最新提交的验证结果在该提交说明中记录；
本轮没有部署原应用或推送 GitHub。Custom 原有限制 32 项的事实也已在整改说明中纠正。
