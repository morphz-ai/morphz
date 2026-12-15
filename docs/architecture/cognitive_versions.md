# Runtime 认知版本：按一次输入前的状态读取

这是 Runtime 的可选原生存储能力。**版本不是撤销操作**：不改当前 Mind，不删除消息，不回滚文件，不派生 Agent，不触发推理。它回答某次用户输入进入会话前，Runtime 能验证的共享 Mind 和该会话的有序活跃观察引用是什么。

## 开启与使用

在已有 `[storage]` 中加入一项；省略时为 false。嵌入方也可在构建前设置 `config.storage.cognitive_versions = true`。

```toml
[storage]
cognitive_versions = true
```

只适用于 Runtime 内建的文件 SQLite 或 PostgreSQL。显式开启时不接受 `:memory:` 和注入式/远程 Store。首次开启要有迁移权限，并应在维护窗口进行；默认关闭不安装结构、不启动工作任务、不做额外的捕获查询。关闭不是卸载：已经安装的字段、索引、触发器及清单仍保留，已安装的失效守卫继续使权限变化生效，后台回收在重新启用后恢复。不要手工改 Fence 或删除主线数据。

通过受信任宿主的 `SessionHandle` 读取。普通消息用原回执的两个键；Session IO 用原请求的 `client_message_id` 和已接受事件的 `id`。下例中 receipt 是之前完成的受理回执，不代表后台已经落盘。

```rust
let before = session.cognitive_version(&receipt.client_message_id, &receipt.event_id).await?;
let mind = before.mind;
let live = before.inbox; // BTreeMap<事件序号, 事件 ID>，没有消息正文
```

多主体宿主应使用 `cognitive_version_as_principal` 并从已认证身份取主体，不能相信消息参数或客户端声称的主体。调用会先走 SDK 授权，读取时再次验证原始会话、绑定、事件、原始请求、版本范围和来源；返回前使用新的事务复核。不要把返回对象当成未来的访问凭证，也不要跨主体缓存。此接口是 Rust 宿主 API，不是 Dashboard、HTTP 或给模型的工具。

接受活跃的单主体共享根会话和原生回退工作线（无父会话、无 Lane，SQLite 要求第一代挂载）。一般的种子、委托、额外挂载不在此范围。共享的是 Mind，不是其他会话的 Inbox。其他范围、超预算、权限变化、来源不全、历史未提交或验证失败一律不能用当前值替代。首次启用前的输入不补录。新建同 Context 的 B 并绑定主体不会改变 A 的绑定代次。A 失权、归档或策略变更会使 A 的旧点失效，恢复权限不自动恢复 A 旧点。对于共享 Mind，重放所需的其他会话事件必须仍可访问；共享原件被修改或删除时保守作废该 Context 的全部旧点。

## 实际数据库影响

| 开启后的新增结构 | SQLite | PostgreSQL |
| --- | --- | --- |
| 主库表（含下文 Fork） | 1 | 3 |
| 清单存储 | 另一个文件内 2 表 | 同 schema，无额外文件 |
| 原生字段 | 2 | 2 |
| 原生非唯一部分索引 + 分叉过期索引 | 1 + 1 | 1 + 1 |
| 失效触发器（不计已启用 Fence 时按表安装的防护） | 13 | 11，另有对应函数 |

- `sessions.mz_version_epoch` 是会话级权限代次，旧行允许为空；`cognitive_contexts.mz_version_source` 是共享原件代次，升级用一次生成的常量默认值，不在 SQLite 非空表上使用动态默认值。`mz_version_mind_revision` 只索引 Mind 提交，建索引时数据库会访问旧事件；不为已有消息复制正文或物化整份历史。后续按版号有界读，每 16 条多读一个重复见证。
- `mz_version_points` 保存每个切面的成员键、头、校验值和租约，`mz_version_control` 只有一行，用于库标识和总额原子记账。SQLite 文件名为原库实际路径追加 `.versions.sqlite`，只读挂载业务库。配对标识不一致或失效守卫被检测到异常时拒绝启用。清单文件缺失会新建空库，不重建丢失的旧点。PG 由同一个迁移事务更新 Fence 清单和新表保护，另有 2 个单连接池用于读取和后台维护。
- 首次启用前请备份。仅在受信任的存储目录/数据库角色下使用；禁止对清单或原库做外部直接编辑。两文件并非分布式原子提交。备份还原必须停写、关闭所有实例，同时处理原库与清单及各自的 WAL；不要混用不同时间点的备份。随机标识只防错配，不证明同一库的备份先后，也不能抵御可信存储被改写。若无法证明配对和权限连续性，不要开启历史读取。

## 一致性、故障和回收

1. 只在新用户输入的原生受理事务中、授权后写入前，用保存点包住只读切面采集。PG 只在采集时走显式事务。一次用户输入产生多个推理或工具调用，不增加版本数量。重试、冲突、拒绝、回滚和未知结果不重新采集发布。可恢复的切面查询错误不否定正常受理；连接丢失或原事务本身无法回滚/提交仍按原生故障处理。
2. 只将 Accepted 的候选送入 32 槽有界队列；后台重验发布。SQL 错误回滚清单和计费；锁等待受限，发布最多重试一次。SQLite 每批至多 8 条，组批至多 16 ms。原消息的成功不等待发布。进程退出、过载、失权或超额可能出现缺口；不要重发消息“修补”缺口。宿主可对刚受理的同一对象做有界重试。`cognitive_version_counts()` 只反映本进程消费者处理的成功、未发布和回收数，不含未入队项，不表示每条都能打开。
3. 每会话只承认最近 256 条原生受理中未满 30 天的点，含未生成版本的消息在内。按原生 `(created_at,event_id)` 排序，假设数据库时钟可信。先逻辑失效，再后台按索引游标分批回收（每次最多 16 会话，每事务最多 16 点）。按启动、写入、到期和变更通知触发，不空转。宿主管理的带外授权变动可在提交后调用 `invalidate_cognitive_versions()` 唤醒回收；读时鉴权与通知无关。回收只删清单，绝不删除原消息或延长原生记录寿命。
4. 总量限制是每库 256 MiB **清单净载荷**，不含主键、索引和日志。SQLite 写连接另设 131,072 页上限；4 KiB 页时主文件约 512 MiB，不限制活跃 WAL。不是整个磁盘的配额。每点最多 512 个成员，头 4 KiB、成员 48 KiB、合计 52 KiB。读取基点最多 4 MiB，重放至多 63 笔，事件最多 1,024 次点读、每份正文 128 KiB、合计 8 MiB。超限拒绝，绝不裁剪结果。

## 从一个输入前版本出发

以下是 **Rust 宿主接口**。只在显式开启上述版本功能的原生存储上可用。它们不是模型工具、HTTP 接口或 Desktop 功能。多主体宿主必须调用对应的 `_as_principal` 方法，第一项传经过认证的主体。不要将这些操作暴露为未经授权的模型参数。没有启用版本、点尚未发布、缺失、过期、来源不可访问或超限都拒绝，不回退到最新状态。**指定的是准备撤回的那条输入**；若要保留上一次回复，应选它之后那条输入的回执。

```rust
let client = &receipt.client_message_id;
let event = &receipt.event_id;

// 从这条消息之前继续。这个动作本身不调用模型。
let line = session.cognitive_rewind(client, event, "rewind-1").await?;
let next = runtime.session(&line.session_id);
// 需要继续时才对 next 调用 send；这将是新输入。
```

### Cognitive Rewind：另开工作线

同一个 Agent 下新建普通 Context 和 Session，绑定发起主体。源会话和原文件不变，不取消、复制或重放任何任务。只继承当时的 Mind 和活跃观察内容，不是聊天记录克隆。帧保留顺序、修订号、保护与正式退役状态；新线从版本 0 起步，重置检查点、来源身份、待退役意图和认知时钟。观察以只读历史文本重建，分配新事件 ID，并重映射有效的来源、关系和保护。含附件、外部引用、不能提取正文的输入不自动降级。用户输入、工具历史不会变成待执行的请求。新线的普通执行**不是密封环境**。

在同一业务事务中创建 Context、Session、挂载与绑定、原生 ContextDB、种子、观察、初始 Mind 快照和 Recall 投影任务；Recall 全文索引按现有机制异步完成。源会话当前持久化的模型/思考深度用于新线（未设时仍跟随默认值），采用请求审批和工作区写入沙箱，不复制执行节点、审批和能力租约。新线有自己的授权生命周期，撤销父会话访问会禁止再次派生，不会删除已创建的工作线。新线继续接收的输入会按同样的规则留版本。再次回退时用新线的 SessionHandle 和那次输入的回执。读取只核对本线的原生起始种子和有限次重放，不逐层遍历祖先。回退不会自动撤回 Git 文件、外部副作用或已经执行的工具。

回退命令按主体、原会话和命令 ID 去重。重试使用相同 ID 和同一条输入，仍需通过原版本验证，不覆盖已继续工作的状态。同一命令 ID 指向不同版本时拒绝。

回退本身不新增表、字段、索引、触发器或后台任务。只在回退时创建独立工作线。初始 AST、种子、版本 0 快照、活跃观察与索引占用正常业务存储，不计入版本清单的 256 MiB 限额，也不随清单回收。

### Cognitive Fork：从同一即时快照派生多个分身

与「输入前版本」不同，快照只在显式请求时生成，不要求父侧再发一条消息。使用相同的 `[storage] cognitive_versions`、可见性和主体限制。不启用时不注册快照工具，显式传入新参数报错，不降级成普通委托。当前只开放普通 Work 求值中的原生工具和 SessionHandle 快照 API；不为评测工具集、无可验证请求视图、无持久化调用身份的通道提供隐式替代。

1. 在工作阶段调用 `context_snapshot`，参数为 `{"op":"capture"}`。返回 `snapshot_id`、`mind_version`、`event_watermark`、`manifest_digest`、`expires_at`。以请求时可见的事件上界和数据库可见性为界；若 Mind 已变则拒绝。宿主也可用 `SessionHandle::capture_context` 或 `capture_context_as_principal`，此时以数据库当前一致读点为准。
2. 用 `{"op":"list","snapshot_id":"snap_…","collection":"mind","limit":20}` 选 ID。支持 `mind`、`relations`、`inbox`、`sources`；上页的 `next_cursor` 原样传为 `cursor`。每页 1–50 项，默认 32 项、条目共至多 32 KiB；不返回正文。宿主使用 `list_snapshot_as_principal`。
3. 复用同一 ID 分别调用 `delegate`。不传下列两个新参数时仍为原来的三种模式。显式 `initial_context` 必须有 `execution`，禁止同时指定 `context_scope`（包括 null）。只有 `execution` 时按旧范围从请求视图固定一次，默认 current_session。`mode` 默认 attached，返回原调用线程；detached 走原会话异步交付。未指定模型时沿用委托模型继承规则。

```json
{
  "task": "根据共同材料 K 给出结论。",
  "initial_context": {
    "snapshot_id": "snap_…",
    "mind": {"base": "all", "exclude": ["F"]},
    "inbox": {"base": "only", "include": ["E"]},
    "patch": []
  },
  "execution": {"profile": "sealed", "max_rounds": 16, "timeout_secs": 300}
}
```

示意 ID 须替换为同一快照中的真实标识。以空排除表保留 F，以空 include 清空 Inbox。按原顺序选择，不接受重复、跨集合、未知引用或混用两种选择语法。被排除端点的边随之裁掉，留下的帧不自动丢弃，也不补回其来源。排除不会修改父帧保护。选入的退役帧仍为非驻留，可在分支内 Recall。父侧正文若自行复述了排除项，Runtime 不做语义清洗。

补丁按顺序执行，至多 256 项：`add_frame(id,body)`、`replace_frame(id,expected_revision,body)`、`remove_frame(id)`、`relate(from,type,to)`、`unrelate(from,type,to)`、`append_observation(text)`。每项是带 `op` 的对象，body 是合法帧 S 表达式。替换清空旧出处，新增/替换帧、显式加边和模拟观察标为 constructed，历史观察只映射到局部 ID。不能用补丁覆盖受保护帧；可以在选择时不继承。

用 `{"op":"capabilities"}` 查询策略。普通 `normal` 建立原生子 Context、Session、Thread 和待处理信号，继承可用模型与现有工作区权限，不声称环境隔离；`max_rounds` 和 `timeout_secs` 仅用于 `sealed`。独立 `independent` 只保留类型（workspace_id、project_revision），在创建前拒绝，不启用 Yao 专属执行或共享目录替代。

密封 `sealed` 只提供分身内的 `context_tx` 和 `recall`，不挂载父侧工具、消息转发、个性化或外部资源。可按局部 ID/别名分段读取、在本地观察文本内查找或按 JSON 指针读取局部视图；按时间区间和标准化关键词查观察、按关键词查已退役帧，按方向/深度查帧关系及来源。非驻留不等于不可读；排除项不进本地索引。不会把成功标准或组别注入子请求。

- 密封事务：在提交前验证来源、选择、补丁、路由和预算。通过后，原生委托、仅用于身份的归档子 Context/Session、父路由和启动清单同一事务提交。全局委托锁不覆盖模型计数或生成。没有普通子会话 Activation。不同原生调用 ID 是不同样本，不按任务文本去重；同一次模型尝试的同一调用只能绑定一个意图。
- 密封运行：默认 16 轮、300 秒，可设 1–32 轮、1–1800 秒。每轮最多 8 个本地调用。重启用基线和已完成的私有事务重建，核对摘要。只有请求记录而无已保存结果时以 `outcome_unknown` 失败，不自动重发。恢复只在开启版本功能的 Runtime 内执行。取消沿用委托树；父侧撤权、授权代次或不可变来源改变会阻止继续。已交给服务商的请求无法追溯撤回。
- 快照：24 小时内可反复使用；`{"op":"release","snapshot_id":"snap_…"}` 或 `release_snapshot_as_principal` 立即禁止新读取和派生，不打断已有委托。不是授权令牌。清单只存有序观察引用、版本/可见性锚点和授权代次，不复制整份上下文。继承现有 512 条活跃观察、48 KiB 引用和最多 63 条 Mind 事务重建限制；分身帧、关系、观察合计至多 4096 项。超限、不可还原或选中依赖外部资源的材料报错，不摘要或截断。
- 存储：在版本管理之上，两个后端各新增 **1 张主库表 `mz_fork_records`**，主键 `(owner,kind,ordinal)` 和 1 个到期索引 `(expires_at,owner,kind,ordinal)`。沿用 Session IO Fence：已有 Fence 的 SQLite 增加 3 个触发器，PostgreSQL 增加 1 个语句级触发器（包括 TRUNCATE）；全新无 Fence 库不强行安装。不改普通 ContextDB 节点读取。未启用版本的库不建表。主库永久事实只保留快照/委托身份、投影及任务摘要、原生调度、回传和用量等业务记录。补丁正文、快照目录、运行日志放在受限表，不能以释放快照代替删除业务历史。
- 配额：单条私有记录最多 768 KiB，按序列化正文计算，每库至多 256 MiB 和 131072 条（不计配额行）；不含索引、文件余量、WAL、原生工作线或输入前版本。写入、配额及同次启动意图共同提交。已受理分支保留到执行期限后 7 天；目录延至最后一个分支期限。释放未引用的快照立即安排清理。启动、写入通知或最近过期时按索引回收，每事务至多 16 条，清理同时退还配额。空闲无到期任务不轮询；数据库重用空页不等于操作系统立即收回空间。
- 父侧审计：`{"op":"audit","delegation_id":"delegation_…","collection":"summary"}` 或 `SessionHandle::fork_audit_as_principal`。选用 `mind`、`inbox`、`sources`、`patch`、`pruned_edges` 和 `rounds`。前三者是初选和父侧原始来源，之后按序应用补丁；补丁不返回正文。每次最多 50 项、32 KiB、5 个块；筛选后可能是空页，须以 next_cursor 是否为空为准。主体或版本失效后拒绝查阅。原生轨迹通过委托 ID、快照和投影摘要关联。密封分身逐轮用量进入父侧 TaskCosts，未报告不算零，普通分身沿用原生任务用量、历史和权限。
- 重建：同一版本记录器只缓存最近一个已经校验的 Mind 基线，按授权、代次、版本摘要和来源区分；不缓存授权决定。子分身按需构造内存投影，改动仅写入私有步骤。普通分身必须保留自身可独立读写、回放和索引的原生状态，不保证其存储也是常数。旧三种委托不创建快照，新 Mind Seed 记录源状态与保护映射，通过 recipe 重算子状态并核对双哈希；旧记录继续核对 state_after。只读当前 Session 投影，超过 4096 个活跃项、单项 8 MiB 或总载荷 16 MiB 时明确拒绝，不截断。

**兼容性边界（合并前评审）**：现有三种入口的参数、模型继承和交付方式不变。压缩 Seed 改动不依赖版本开关：旧二进制要求 `state_after`，不能用旧版从本版生成的 `mind_snapshot/v1` 日志回放。不要把包含新种子的库直接交还旧版；更新前需要可恢复的库备份。分叉私有记录不适用于早期未发布的多表实验库，不自动搬运实验数据。

## 回归

### 本轮评审清单和复跑方式

| 项目 | 判断依据 |
| --- | --- |
| 选材、补丁、模型与投递 | 双库捕获 A–D 实际模型输入；普通分身查询原生状态和输入；拒绝混用、坏补丁、重复委托和越权。SQLite 另测附着线程回传和重启。 |
| 私有 Recall | 分支局部 ID、时间过滤、关键词、Unicode 分块、来源和双向图、跨版本与跨分支游标；不按父域 ID 或历史版本回源。 |
| 父侧核对 | 分页核对选入集合、摘要与回执；父任务按原生事件核对模拟用量；检查撤权、导出脱敏。 |
| 表和成本 | 使用隔离库安装已有防护后再升级；12,000 行夹具测主键和过期索引、配额、分批删除；原有委托回放新旧种子，损坏时拒绝。 |
| 共享与负载 | 同一快照 160 个退役帧，每帧 6,000 个字符；单分支只替换一帧，累计 1 / 10 / 100 个。压测单独显式运行，无真实模型请求。 |
| 预留项 | 不支持独立工作区；不能据此声称运行了真实隔离编程、网络或执行节点对照。 |

使用独立 PostgreSQL 测试实例，预先设置 `MORPHZ_TEST_REQUIRED_CAPABILITIES=postgres` 和 `MORPHZ_TEST_POSTGRES_URL`。子进程用一次性 schema，SQLite 只用临时目录。运行功能测试可用 `--skip fork_scaling` 排除计时；完整检验不排除。

不要使用业务数据库。若与不同接口版本的工作树共用 target，先检查 remote_store_impls.rs 的参数签名。可在本次构建设置 MORPHZ_BUILD_GIT_COMMIT 为当前分支短提交号触发生成器重跑，不必清空 target。

```sh
cargo test --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1 cognitive_fork delegation delegate delivery_snapshot delivery_flush mind_seed seed_context context_economics::tests trajectory::tests --nocapture
cargo test --release --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1 cognitive_fork delegation_tests trajectory::tests
cargo test --release --locked -p morphz --lib --features remote-store orchestrator::context::tests::concurrency_and_projections -- orchestrator::context::tests::encoding_and_recall --test-threads=2
python3 -B -m unittest discover -s scripts/tests -p test_runtime_postgres_ci.py
```

[运行时回归](../../morphz/src/runtime/tests/cognitive_versions.rs)覆盖旧库升级、未启用、重复输入、共享 Mind 修改前后正文、同根会话隔离、错误回执、归档和重新激活、重启、清单空间用尽以及错配。授权、重放与写入均在原生 Runtime 和测试数据库上执行，验证连续三次回退、并发重试、独立修改、Recall、重启和撤权。

[认知分叉回归](../../morphz/src/runtime/tests/cognitive_fork.rs)使用可捕获输入的模型替身，覆盖同快照四组、父侧变化、历史观察退役、补丁、撤权、重启和不确定派发；Work 工具到 attached 原线程的完整路径在 SQLite 验证。数据库用例在 SQLite 和独立 PostgreSQL schema 上运行。

### 分支验证记录（2026-12-15）

代码 `247b3048`，包含独立的交付快照竞争修复 `bad9b767`。本地 `--release --features remote-store`，上述 75 项筛选测试全部通过，另跑 Context/Recall 组合 81 项通过（有重叠，不相加），私有 PostgreSQL 15 schema 和临时 SQLite；CI 测试清单检查 14 项通过。对抗夹具验证过期队列使用 `mz_fork_expiry`，单条查找使用主键；33 条过期记录按 16、16、1 回收并核对计数。没有在真实桌面用户库或线上运行。

| 测量（毫秒，p50 / p95） | SQLite | PostgreSQL |
| --- | ---: | ---: |
| 显式捕获（5 次） | 397.1 / 509.4 | 371.8 / 426.9 |
| 同快照改一帧，密封委托受理（100 次） | 23.9 / 43.1 | 16.9 / 21.8 |
| 首次审计查询 16 帧（100 次） | 3.0 / 5.1 | 0.9 / 2.1 |
| 100 支后主库空间增量 | 8.67 MiB | 12.48 MiB |

私有记录正文：第 1/10/100 支累计 3,310 / 33,101 / 331,092 字节。两库均为 600 条，约 3.23 KiB/支。SQLite 主库按已分配页计，PG 按当前 schema 表及其索引总大小计；二者都不含 WAL，不把总增量算成单纯快照大小。样本是 960,000 字符的退役帧正文，复用一份快照，顺序派生、异步回传；捕获只测 5 次且有其他构建负载，不能据此推断常规并发性能、真实模型开销或普通分身零拷贝。
