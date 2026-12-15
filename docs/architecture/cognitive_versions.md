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
- 重建：同一版本记录器只缓存最近一个已经校验的 Mind 基线，按授权、代次、版本摘要和来源区分；不缓存授权决定。子分身按需构造内存投影，改动仅写入私有步骤。普通分身必须保留自身可独立读写、回放和索引的原生状态，不保证其存储也是常数。旧三种委托不创建快照，Mind Seed 继续写入 source_state、state_after 和双哈希，回放从实际导入的观察核验保护映射。只读当前 Session 投影，超过 4096 个活跃项、单项 8 MiB 或总载荷 16 MiB 时明确拒绝，不截断。

### 显式普通分身：存储和执行边界

- 只有显式分叉的普通可写子 Context 使用 `delegate-context-cow_<摘要>`。同一调用重试时，执行类型不参与委托身份；变更模式或意图冲突，不生成第二个分身。普通根 Context 和旧委托不加表联查、视图或额外查询。分支路由有内存判断，不能据此承诺零耗时。
- 初始 Mind 与检查点只保存私有根，根绑定 Context、版本、原生状态承诺与事件。正文按内容寻址、分桶分页，头部与正文分开；观察按本地事件绑定不可变正文。共享限定来源和主体，不跟随父侧最新状态。读取前验证本分身持有引用，读取后验证摘要。原生变更在内存校验逻辑 AST，持写锁前准备页面和索引，在事务内再次比较逻辑版本、哈希和物理根。只写新增内容，**不是**只计算被修改的一帧。
- 分身内检索共享不可变词项页与文档页，新增的原生事件仍走普通索引。每个读批至多 8 个地址；观察仅匹配本地 ID，最多 768 条已选或构造的观察，查询候选文本上限 16 MiB。观察退役随本地 Mind 更新。重建普通 Recall 时不会把共享材料复制进原生全文表。缺页、损坏或配额不足均报错，不回源检索。
- 未被检查点引用的中间页在其最后一个引用消失时回收。分身存续期间，初始页、检查点和当前投影留在同一张受配额约束的表内；归档或释放源快照不等于删除可写 Context。当前没有物理删除这类 Context 的产品入口，不承诺可写分身随七天私有日志过期自动销毁。达到限额后拒绝新增，不静默丢弃旧历史。
- 原生普通分身沿用普通工作区、文件和网络权限。密封分身只提供分支本地认知工具；本轮核验的最终 HTTP 请求限 Chat Completions 和 Responses 流式协议。逐轮回执的 `wire` 是序列化请求正文的首次、末次 SHA-256 和尝试数，并非服务商签收证明；无此观测的客户端显示空值。没有调用线上模型或记录额外请求正文。

**兼容性边界（合并前评审）**：现有三种入口的参数、模型继承和交付方式不变。不使用实验性的压缩 Seed 协议，不修改 Context Delta。分叉私有记录不适用于早期未发布的多表实验库，不自动搬运实验数据。普通 Seed 不再采用实验压缩协议；新分身专属根则需要支持该类型的读取器。含这些根的库不能交还给不识别它们的旧二进制直接写入；停发新委托也不等于撤销已落盘的分身。

## 回归

### 本轮评审清单和复跑方式

| 项目 | 判断依据 |
| --- | --- |
| 选材、补丁、模型与投递 | 双库捕获 A–D 实际模型输入；普通分身查询原生状态和输入；拒绝混用、坏补丁、重复委托和越权。SQLite 另测附着线程回传；双库都测重启、结果未知、可写分身续写和检查点回放。 |
| 私有 Recall | 分支局部 ID、时间过滤、关键词、Unicode 分块、来源和双向图、跨版本与跨分支游标；不按父域 ID 或历史版本回源。 |
| 父侧核对 | 分页核对选入集合、摘要与回执；父任务按原生事件核对模拟用量；检查撤权、导出脱敏。 |
| 表和成本 | 使用隔离库安装已有防护后再升级；12,000 行夹具测主键和过期索引、配额、分批删除；原有委托回放原格式种子，损坏时拒绝。 |
| 共享与负载 | 同一快照 160 个退役帧，每帧 6,000 个字符；单分支只替换一帧，累计 1 / 10 / 100 个。压测单独显式运行，无真实模型请求。 |
| 预留项 | 不支持独立工作区；不能据此声称运行了真实隔离编程、网络或执行节点对照。 |

使用独立 PostgreSQL 测试实例，预先设置 `MORPHZ_TEST_REQUIRED_CAPABILITIES=postgres` 和 `MORPHZ_TEST_POSTGRES_URL`。子进程用一次性 schema，SQLite 只用临时目录。运行功能测试可用 `--skip fork_scaling` 排除计时；完整检验不排除。

不要使用业务数据库。若与不同接口版本的工作树共用 target，先检查 remote_store_impls.rs 的参数签名。可在本次构建设置 MORPHZ_BUILD_GIT_COMMIT 为当前分支短提交号触发生成器重跑，不必清空 target。

```sh
cargo test --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --skip fork_scaling --test-threads=1 message_claim_locks_session cognitive_fork delegation delegate delivery_snapshot delivery_flush mind_seed seed_context context_economics::tests trajectory::tests --nocapture
cargo test --release --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1 cognitive_fork seed_context mind_seed delegation context_economics::tests delegate delivery_snapshot delivery_flush trajectory::tests message_claim_locks_session --nocapture
cargo test --release --locked -p morphz --lib --features remote-store orchestrator::context::tests::concurrency_and_projections -- orchestrator::context::tests::encoding_and_recall --test-threads=2
python3 -B -m unittest discover -s scripts/tests -p test_runtime_postgres_ci.py
```

[运行时回归](../../morphz/src/runtime/tests/cognitive_versions.rs)覆盖旧库升级、未启用、重复输入、共享 Mind 修改前后正文、同根会话隔离、错误回执、归档和重新激活、重启、清单空间用尽以及错配。授权、重放与写入均在原生 Runtime 和测试数据库上执行，验证连续三次回退、并发重试、独立修改、Recall、重启和撤权。

[认知分叉回归](../../morphz/src/runtime/tests/cognitive_fork.rs)使用可捕获输入的模型替身，覆盖同快照四组、父侧变化、历史观察退役、补丁、撤权、重启和不确定派发；Work 工具到 attached 原线程的完整路径在 SQLite 验证。数据库用例在 SQLite 和独立 PostgreSQL schema 上运行。

### 2026-12-15 独立分支复审

起点 `b8157983`，截至 `15779a50` 的内核及 `fe3bb598` 的并发夹具。该轮没有新 DDL，不动业务库，不合并或部署。旧委托仍写旧 Seed；降本限显式分叉，不把设计稿 P5（独立工作区）和 P6（为旧委托切换存储）列为已实现。

- 快照在一致性读事务里固定并还原，短写事务重新核对调用身份、授权与有效期。同调用并发捕获返回同一份，释放后重试拒绝。两个子分支独立检索和回放，两个写者竞争同一版本仅一人成功；幂等重放不增加记录。释放后退出整个执行器，重开库验证可写分身能继续更新；密封分身竞速恢复已保存步骤，派发结果未知时不重发。
- 本轮复审修复了继承观察退役后检索标记错误、相同调用更换执行类型绕过幂等、普通分身预算误用密封工具和 PostgreSQL 交付定时器锁顺序问题。并发对照还暴露旧委托仅靠时间戳生成 ID 的碰撞，旧入口单独改为十进制随机后缀，不要求分叉配置。
- 双库实际查询计划在 12,000 条无关记录下检查了到期清理、精确读取和共享页及其归属的联合查找。SQLite 两个复合键 SEARCH；PostgreSQL 由请求的地址列表驱动两次带 owner 的索引查找。覆盖首个/末个引用释放和配额归还，不能把模拟最后引用释放等同于产品有物理删除接口。
- HTTP 本地捕获两库 × 两种协议 × A/B/C/D，核对 E 与 F 及禁止项、工具集合、实际请求体 SHA-256；没有远程推理、实机应用验收或服务商质量结论。独立复审是变更后的另一次代码检查和反例验证，未经外部评审。

**对照方法**：同一 Release 测试二进制、同一测试库，先关后开认知版本；普通 Context 读头、读状态、组装视图、修改一帧。每轮每项 80 次，三轮分位数取中位数，非合并样本分位数。空闲、两路各 4 次普通 `mind_only` 委托、两路各 4 次显式可写派生，后两者交替顺序，共用调度和数据库，均等待终态。连续压力组普通请求与委托同时开始，结束时间不强制相同；同进度组每 20 轮普通操作与两个委托同步起跑，等待三方完成再进入下一批。完整一轮直接计时，不将分位数相加。每组 80 个样本的 p99 实际对应该组最慢一次。模型为替身；不是与历史二进制的同机交错 A/B，也不是零耗时证明。

| 场景（中位数） | SQLite | PostgreSQL 15 |
| --- | ---: | ---: |
| 快照捕获总计 / 其中写事务（5 次，ms） | 353.50 / 1.22 | 358.65 / 3.85 |
| 密封受理 / 可写受理（100 次，ms） | 14.23 / 71.61 | 14.23 / 70.73 |
| 可写提交含检查点 / 回放校验（ms） | 149.31 / 146.96 | 153.44 / 148.98 |
| 100 密封 / 100 可写主库实际增量（MiB，不含 WAL） | 6.56 / 53.65 | 13.70 / 38.22 |
| 同进度 80 轮普通读写 + 8 委托（旧委托 → 分叉，秒） | 2.45 → 1.91 | 1.14 → 0.45 |

160 个已退役帧、约 960,000 个正文字符；同一快照派生，首个普通分身原样，后续替换同一帧，均另写入新帧并设检查点。两库 100 密封为 600 行、332,292 字节；100 可写为 14,806 行、31,535,611 字节。后者首支 2,268,861 字节，后续平均约 289 KiB，包含检索页、引用、审计和检查点等专用表内容。主库物理增量另计，含原生业务记录及索引。SQLite 用已分配数据库页，PG 用表及索引总大小；此前可复用空页、重复文本可压缩，不代表真实项目固定成本。分身不是零拷贝。写入省空间不等于 CPU 增量，尤其可写分身仍在内存中构造、校验逻辑 AST 和生成索引。

| 后端 / 普通操作（µs，p50 / p95 / p99） | 关闭 | 开启未分叉 | 分叉后空闲 | 并发旧委托 | 并发分叉 | 同进度旧委托 | 同进度分叉 | 并发后空闲 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite 读头 | 24 / 29 / 92 | 25 / 40 / 82 | 32 / 82 / 143 | 36 / 282 / 2884 | 34 / 94 / 488 | 39 / 94 / 408 | 38 / 120 / 250 | 36 / 87 / 127 |
| SQLite 读 Mind | 268 / 350 / 495 | 294 / 355 / 429 | 329 / 412 / 534 | 340 / 764 / 1702 | 357 / 770 / 1202 | 384 / 883 / 1509 | 383 / 771 / 1289 | 335 / 460 / 646 |
| SQLite 组装视图 | 4370 / 4863 / 7546 | 5015 / 5735 / 6524 | 5666 / 8804 / 14099 | 7411 / 35564 / 65919 | 6468 / 43186 / 67059 | 8431 / 33314 / 52864 | 8822 / 44478 / 65095 | 5645 / 9138 / 19717 |
| SQLite 提交一帧 | 662 / 860 / 1314 | 814 / 1849 / 2447 | 3424 / 4934 / 7692 | 4939 / 78829 / 153905 | 4887 / 19682 / 75872 | 6869 / 80246 / 142964 | 7108 / 20688 / 53894 | 5388 / 7902 / 14629 |
| SQLite 完整一轮 | 5351 / 5977 / 8677 | 6189 / 7820 / 9346 | 9985 / 13517 / 21579 | 13377 / 94359 / 213603 | 13237 / 62147 / 118119 | 17501 / 86818 / 161193 | 18047 / 54612 / 88092 | 11461 / 21837 / 32068 |
| PostgreSQL 读头 | 29 / 34 / 58 | 31 / 37 / 63 | 34 / 47 / 61 | 41 / 82 / 243 | 41 / 66 / 117 | 45 / 105 / 160 | 44 / 71 / 124 | 33 / 51 / 119 |
| PostgreSQL 读 Mind | 219 / 286 / 320 | 210 / 271 / 330 | 222 / 286 / 322 | 279 / 378 / 14941 | 255 / 333 / 379 | 281 / 386 / 4363 | 265 / 346 / 485 | 234 / 306 / 382 |
| PostgreSQL 组装视图 | 522 / 3420 / 6851 | 557 / 642 / 764 | 651 / 922 / 1065 | 999 / 4880 / 23981 | 790 / 1637 / 4686 | 907 / 8405 / 29061 | 1017 / 4003 / 9191 | 696 / 1117 / 5874 |
| PostgreSQL 提交一帧 | 553 / 903 / 1775 | 565 / 1050 / 2067 | 658 / 896 / 1874 | 867 / 4000 / 23328 | 751 / 1536 / 6104 | 915 / 5525 / 32775 | 831 / 1278 / 4684 | 665 / 1147 / 7829 |
| PostgreSQL 完整一轮 | 1454 / 4440 / 7913 | 1394 / 2768 / 4584 | 1549 / 1978 / 2918 | 2343 / 17699 / 35491 | 1906 / 3164 / 7893 | 2326 / 22933 / 49269 | 2212 / 5776 / 10668 | 1651 / 2443 / 9159 |

**判定**：同进度时，两库整批耗时和普通完整一轮 p95 均低于旧委托。不能称普通路径零退化：SQLite 视图 p95 在连续压力组从 35.56 增至 43.19 ms，在同进度组从 33.31 增至 44.48 ms；上一轮相同内核的连续压力组也从 34.37 增至 47.91 ms。普通提交 p95 则明显降低。相较关闭，启用但未派生时 SQLite 一轮 p50 从 5.35 到 6.19 ms，PG 从 1.45 到 1.39 ms；先后顺序固定，不能把全部差值归因于开关。可评审，尚不能按“各项均无退化”通过上线门槛。建议下一步单独取 SQLite 视图各阶段耗时和连接池等待，避免无依据改变主库或一致性校验。

Release 上述两组各 81 项通过，有重叠。脚本清单 14 项通过。生产库 `cargo clippy --offline --locked -p morphz --lib --features remote-store -- -D warnings` 通过；含测试的严格检查仍有起点已有的常量断言和两个测试模块排序诊断，涉及 `memory/sqlite/tests/message_admission.rs`、`cognitive_version/rewind.rs` 和 `orchestrator/attempt.rs`，三文件与起点相同。未执行全仓 CI 或真实部署。

<details><summary>逐轮对照原始数据（µs）；存储量单位为字节</summary>

```text
pg=true core=disabled round=0 op=head n=80 p50=29 p95=33 p99=39
pg=true core=disabled round=0 op=load n=80 p50=223 p95=289 p99=320
pg=true core=disabled round=0 op=view n=80 p50=522 p95=3447 p99=7499
pg=true core=disabled round=0 op=commit n=80 p50=553 p95=903 p99=2112
pg=true core=disabled round=0 op=cycle n=80 p50=1454 p95=4518 p99=9942
pg=true core=disabled round=1 op=head n=80 p50=29 p95=34 p99=58
pg=true core=disabled round=1 op=load n=80 p50=217 p95=286 p99=345
pg=true core=disabled round=1 op=view n=80 p50=511 p95=3420 p99=6851
pg=true core=disabled round=1 op=commit n=80 p50=527 p95=915 p99=1235
pg=true core=disabled round=1 op=cycle n=80 p50=1431 p95=4440 p99=7913
pg=true core=disabled round=2 op=head n=80 p50=30 p95=37 p99=74
pg=true core=disabled round=2 op=load n=80 p50=219 p95=279 p99=287
pg=true core=disabled round=2 op=view n=80 p50=570 p95=3277 p99=6196
pg=true core=disabled round=2 op=commit n=80 p50=609 p95=864 p99=1775
pg=true core=disabled round=2 op=cycle n=80 p50=1463 p95=4361 p99=7697
pg=true core=enabled round=0 op=head n=80 p50=31 p95=49 p99=63
pg=true core=enabled round=0 op=load n=80 p50=249 p95=318 p99=376
pg=true core=enabled round=0 op=view n=80 p50=671 p95=4326 p99=6084
pg=true core=enabled round=0 op=commit n=80 p50=696 p95=1050 p99=1883
pg=true core=enabled round=0 op=cycle n=80 p50=1661 p95=5687 p99=7474
pg=true core=enabled round=1 op=head n=80 p50=31 p95=37 p99=63
pg=true core=enabled round=1 op=load n=80 p50=210 p95=271 p99=330
pg=true core=enabled round=1 op=view n=80 p50=550 p95=642 p99=701
pg=true core=enabled round=1 op=commit n=80 p50=561 p95=983 p99=2067
pg=true core=enabled round=1 op=cycle n=80 p50=1394 p95=1876 p99=2892
pg=true core=enabled round=2 op=head n=80 p50=31 p95=34 p99=37
pg=true core=enabled round=2 op=load n=80 p50=203 p95=262 p99=318
pg=true core=enabled round=2 op=view n=80 p50=557 p95=614 p99=764
pg=true core=enabled round=2 op=commit n=80 p50=565 p95=1908 p99=3800
pg=true core=enabled round=2 op=cycle n=80 p50=1393 p95=2768 p99=4584
pg=true capture samples=5 p50=358648us p95=372262us
pg=true capture_tx samples=5 p50=3848us p95=6370us
pg=true n=1 private=3322 records=6 db_physical_delta=1114112 dir_delta=0
pg=true n=10 private=33221 records=60 db_physical_delta=2613248 dir_delta=0
pg=true n=100 private=332292 records=600 db_physical_delta=14368768 dir_delta=0
pg=true admission samples=100 p50=14225us p95=17872us
pg=true first_audit_page samples=100 p50=635us p95=1337us
pg=true writable=1 private=2268861 records=262 db_physical_delta=491520 dir_delta=0
pg=true writable=10 private=4978585 records=1588 db_physical_delta=4653056 dir_delta=0
pg=true writable=100 private=31535611 records=14806 db_physical_delta=40075264 dir_delta=0
pg=true normal_admit samples=100 p50=70730us p95=77008us
pg=true normal_tx samples=100 p50=13401us p95=18004us
pg=true normal_read samples=100 p50=15571us p95=20194us
pg=true normal_write_checkpoint samples=100 p50=153440us p95=160091us
pg=true normal_audit samples=100 p50=148979us p95=154153us
pg=true core=idle round=0 op=head n=80 p50=42 p95=86 p99=118
pg=true core=idle round=0 op=load n=80 p50=290 p95=386 p99=446
pg=true core=idle round=0 op=view n=80 p50=3303 p95=5112 p99=5778
pg=true core=idle round=0 op=commit n=80 p50=844 p95=1268 p99=1874
pg=true core=idle round=0 op=cycle n=80 p50=4364 p95=6803 p99=8189
pg=true core=busy round=0 op=head n=80 p50=43 p95=66 p99=83
pg=true core=busy round=0 op=load n=80 p50=246 p95=311 p99=360
pg=true core=busy round=0 op=view n=80 p50=790 p95=1094 p99=6362
pg=true core=busy round=0 op=commit n=80 p50=709 p95=1098 p99=6104
pg=true core=busy round=0 op=cycle n=80 p50=1789 p95=2905 p99=7893
pg=true finished=busy round=0 cycles=80 delegated=8 elapsed_us=412512
pg=true core=legacy round=0 op=head n=80 p50=38 p95=76 p99=22162
pg=true core=legacy round=0 op=load n=80 p50=289 p95=378 p99=14941
pg=true core=legacy round=0 op=view n=80 p50=999 p95=4880 p99=23981
pg=true core=legacy round=0 op=commit n=80 p50=867 p95=4000 p99=23328
pg=true core=legacy round=0 op=cycle n=80 p50=2343 p95=17699 p99=25332
pg=true finished=legacy round=0 cycles=80 delegated=8 elapsed_us=1023455
pg=true core=paired_fork round=0 op=head n=80 p50=45 p95=72 p99=132
pg=true core=paired_fork round=0 op=load n=80 p50=265 p95=338 p99=485
pg=true core=paired_fork round=0 op=view n=80 p50=1078 p95=4270 p99=10264
pg=true core=paired_fork round=0 op=commit n=80 p50=875 p95=1239 p99=5316
pg=true core=paired_fork round=0 op=cycle n=80 p50=2464 p95=5780 p99=12896
pg=true finished=paired_fork round=0 cycles=80 delegated=8 elapsed_us=437983
pg=true core=paired_legacy round=0 op=head n=80 p50=43 p95=69 p99=299
pg=true core=paired_legacy round=0 op=load n=80 p50=264 p95=386 p99=4363
pg=true core=paired_legacy round=0 op=view n=80 p50=869 p95=8405 p99=24017
pg=true core=paired_legacy round=0 op=commit n=80 p50=817 p95=3907 p99=47245
pg=true core=paired_legacy round=0 op=cycle n=80 p50=2047 p95=17466 p99=52530
pg=true finished=paired_legacy round=0 cycles=80 delegated=8 elapsed_us=1134151
pg=true core=idle_after round=0 op=head n=80 p50=31 p95=39 p99=57
pg=true core=idle_after round=0 op=load n=80 p50=225 p95=310 p99=1165
pg=true core=idle_after round=0 op=view n=80 p50=577 p95=956 p99=7000
pg=true core=idle_after round=0 op=commit n=80 p50=594 p95=943 p99=1721
pg=true core=idle_after round=0 op=cycle n=80 p50=1446 p95=2200 p99=8644
pg=true core=idle round=1 op=head n=80 p50=31 p95=36 p99=60
pg=true core=idle round=1 op=load n=80 p50=214 p95=273 p99=322
pg=true core=idle round=1 op=view n=80 p50=562 p95=779 p99=1065
pg=true core=idle round=1 op=commit n=80 p50=558 p95=839 p99=1879
pg=true core=idle round=1 op=cycle n=80 p50=1374 p95=1901 p99=2918
pg=true core=legacy round=1 op=head n=80 p50=41 p95=108 p99=151
pg=true core=legacy round=1 op=load n=80 p50=264 p95=435 p99=22727
pg=true core=legacy round=1 op=view n=80 p50=823 p95=1347 p99=19195
pg=true core=legacy round=1 op=commit n=80 p50=852 p95=7024 p99=42701
pg=true core=legacy round=1 op=cycle n=80 p50=1987 p95=16228 p99=43673
pg=true finished=legacy round=1 cycles=80 delegated=8 elapsed_us=1015574
pg=true core=busy round=1 op=head n=80 p50=40 p95=87 p99=133
pg=true core=busy round=1 op=load n=80 p50=255 p95=348 p99=379
pg=true core=busy round=1 op=view n=80 p50=789 p95=1637 p99=4132
pg=true core=busy round=1 op=commit n=80 p50=751 p95=1902 p99=7371
pg=true core=busy round=1 op=cycle n=80 p50=1906 p95=3164 p99=11853
pg=true finished=busy round=1 cycles=80 delegated=8 elapsed_us=438606
pg=true core=paired_legacy round=1 op=head n=80 p50=47 p95=139 p99=160
pg=true core=paired_legacy round=1 op=load n=80 p50=281 p95=374 p99=460
pg=true core=paired_legacy round=1 op=view n=80 p50=1039 p95=4346 p99=47441
pg=true core=paired_legacy round=1 op=commit n=80 p50=998 p95=5525 p99=32775
pg=true core=paired_legacy round=1 op=cycle n=80 p50=2507 p95=22933 p99=49269
pg=true finished=paired_legacy round=1 cycles=80 delegated=8 elapsed_us=1148244
pg=true core=paired_fork round=1 op=head n=80 p50=43 p95=62 p99=70
pg=true core=paired_fork round=1 op=load n=80 p50=268 p95=346 p99=392
pg=true core=paired_fork round=1 op=view n=80 p50=884 p95=3912 p99=7456
pg=true core=paired_fork round=1 op=commit n=80 p50=795 p95=1697 p99=3165
pg=true core=paired_fork round=1 op=cycle n=80 p50=1985 p95=5052 p99=8938
pg=true finished=paired_fork round=1 cycles=80 delegated=8 elapsed_us=453913
pg=true core=idle_after round=1 op=head n=80 p50=36 p95=51 p99=158
pg=true core=idle_after round=1 op=load n=80 p50=240 p95=300 p99=382
pg=true core=idle_after round=1 op=view n=80 p50=696 p95=2328 p99=3923
pg=true core=idle_after round=1 op=commit n=80 p50=709 p95=1147 p99=7829
pg=true core=idle_after round=1 op=cycle n=80 p50=1684 p95=4860 p99=9159
pg=true core=idle round=2 op=head n=80 p50=34 p95=47 p99=61
pg=true core=idle round=2 op=load n=80 p50=222 p95=286 p99=305
pg=true core=idle round=2 op=view n=80 p50=651 p95=922 p99=986
pg=true core=idle round=2 op=commit n=80 p50=658 p95=896 p99=1270
pg=true core=idle round=2 op=cycle n=80 p50=1549 p95=1978 p99=2229
pg=true core=busy round=2 op=head n=80 p50=41 p95=59 p99=117
pg=true core=busy round=2 op=load n=80 p50=257 p95=333 p99=534
pg=true core=busy round=2 op=view n=80 p50=842 p95=3532 p99=4686
pg=true core=busy round=2 op=commit n=80 p50=792 p95=1536 p99=2811
pg=true core=busy round=2 op=cycle n=80 p50=1953 p95=4558 p99=6046
pg=true finished=busy round=2 cycles=80 delegated=8 elapsed_us=433461
pg=true core=legacy round=2 op=head n=80 p50=42 p95=82 p99=243
pg=true core=legacy round=2 op=load n=80 p50=279 p95=377 p99=537
pg=true core=legacy round=2 op=view n=80 p50=1592 p95=11841 p99=32920
pg=true core=legacy round=2 op=commit n=80 p50=972 p95=3294 p99=18955
pg=true core=legacy round=2 op=cycle n=80 p50=2982 p95=18565 p99=35491
pg=true finished=legacy round=2 cycles=80 delegated=8 elapsed_us=1036509
pg=true core=paired_fork round=2 op=head n=80 p50=44 p95=71 p99=124
pg=true core=paired_fork round=2 op=load n=80 p50=254 p95=423 p99=2100
pg=true core=paired_fork round=2 op=view n=80 p50=1017 p95=4003 p99=9191
pg=true core=paired_fork round=2 op=commit n=80 p50=831 p95=1278 p99=4684
pg=true core=paired_fork round=2 op=cycle n=80 p50=2212 p95=5776 p99=10668
pg=true finished=paired_fork round=2 cycles=80 delegated=8 elapsed_us=461991
pg=true core=paired_legacy round=2 op=head n=80 p50=45 p95=105 p99=140
pg=true core=paired_legacy round=2 op=load n=80 p50=291 p95=414 p99=15172
pg=true core=paired_legacy round=2 op=view n=80 p50=907 p95=8660 p99=29061
pg=true core=paired_legacy round=2 op=commit n=80 p50=915 p95=8093 p99=31683
pg=true core=paired_legacy round=2 op=cycle n=80 p50=2326 p95=23088 p99=33226
pg=true finished=paired_legacy round=2 cycles=80 delegated=8 elapsed_us=1142984
pg=true core=idle_after round=2 op=head n=80 p50=33 p95=65 p99=119
pg=true core=idle_after round=2 op=load n=80 p50=234 p95=306 p99=346
pg=true core=idle_after round=2 op=view n=80 p50=706 p95=1117 p99=5874
pg=true core=idle_after round=2 op=commit n=80 p50=665 p95=1324 p99=8621
pg=true core=idle_after round=2 op=cycle n=80 p50=1651 p95=2443 p99=14786
pg=false core=disabled round=0 op=head n=80 p50=24 p95=28 p99=29
pg=false core=disabled round=0 op=load n=80 p50=255 p95=350 p99=507
pg=false core=disabled round=0 op=view n=80 p50=4192 p95=4372 p99=7783
pg=false core=disabled round=0 op=commit n=80 p50=612 p95=672 p99=1692
pg=false core=disabled round=0 op=cycle n=80 p50=5119 p95=5344 p99=9074
pg=false core=disabled round=1 op=head n=80 p50=25 p95=29 p99=92
pg=false core=disabled round=1 op=load n=80 p50=268 p95=347 p99=495
pg=false core=disabled round=1 op=view n=80 p50=4370 p95=4863 p99=7223
pg=false core=disabled round=1 op=commit n=80 p50=662 p95=860 p99=1275
pg=false core=disabled round=1 op=cycle n=80 p50=5351 p95=5977 p99=8403
pg=false core=disabled round=2 op=head n=80 p50=24 p95=38 p99=116
pg=false core=disabled round=2 op=load n=80 p50=272 p95=362 p99=451
pg=false core=disabled round=2 op=view n=80 p50=4639 p95=5428 p99=7546
pg=false core=disabled round=2 op=commit n=80 p50=751 p95=1012 p99=1314
pg=false core=disabled round=2 op=cycle n=80 p50=5725 p95=6690 p99=8677
pg=false core=enabled round=0 op=head n=80 p50=25 p95=55 p99=103
pg=false core=enabled round=0 op=load n=80 p50=294 p95=355 p99=413
pg=false core=enabled round=0 op=view n=80 p50=5052 p95=5735 p99=8403
pg=false core=enabled round=0 op=commit n=80 p50=814 p95=2227 p99=2447
pg=false core=enabled round=0 op=cycle n=80 p50=6233 p95=7820 p99=9811
pg=false core=enabled round=1 op=head n=80 p50=24 p95=30 p99=64
pg=false core=enabled round=1 op=load n=80 p50=285 p95=355 p99=429
pg=false core=enabled round=1 op=view n=80 p50=4898 p95=5631 p99=6524
pg=false core=enabled round=1 op=commit n=80 p50=775 p95=1483 p99=2355
pg=false core=enabled round=1 op=cycle n=80 p50=6021 p95=6849 p99=8205
pg=false core=enabled round=2 op=head n=80 p50=25 p95=40 p99=82
pg=false core=enabled round=2 op=load n=80 p50=300 p95=366 p99=789
pg=false core=enabled round=2 op=view n=80 p50=5015 p95=5904 p99=6489
pg=false core=enabled round=2 op=commit n=80 p50=828 p95=1849 p99=2489
pg=false core=enabled round=2 op=cycle n=80 p50=6189 p95=8244 p99=9346
pg=false capture samples=5 p50=353501us p95=355480us
pg=false capture_tx samples=5 p50=1218us p95=2680us
pg=false n=1 private=3322 records=6 db_physical_delta=0 dir_delta=96
pg=false n=10 private=33221 records=60 db_physical_delta=442368 dir_delta=417888
pg=false n=100 private=332292 records=600 db_physical_delta=6877184 dir_delta=6873184
pg=false admission samples=100 p50=14225us p95=20185us
pg=false first_audit_page samples=100 p50=1282us p95=2165us
pg=false writable=1 private=2268861 records=262 db_physical_delta=2695168 dir_delta=2469888
pg=false writable=10 private=4978585 records=1588 db_physical_delta=7548928 dir_delta=7614464
pg=false writable=100 private=31535611 records=14806 db_physical_delta=56254464 dir_delta=56078336
pg=false normal_admit samples=100 p50=71605us p95=78306us
pg=false normal_tx samples=100 p50=16031us p95=22215us
pg=false normal_read samples=100 p50=16263us p95=17323us
pg=false normal_write_checkpoint samples=100 p50=149310us p95=156078us
pg=false normal_audit samples=100 p50=146955us p95=151403us
pg=false core=idle round=0 op=head n=80 p50=26 p95=33 p99=137
pg=false core=idle round=0 op=load n=80 p50=287 p95=371 p99=443
pg=false core=idle round=0 op=view n=80 p50=4791 p95=6421 p99=9511
pg=false core=idle round=0 op=commit n=80 p50=1000 p95=2830 p99=7692
pg=false core=idle round=0 op=cycle n=80 p50=6185 p95=9096 p99=13412
pg=false core=busy round=0 op=head n=80 p50=27 p95=89 p99=1408
pg=false core=busy round=0 op=load n=80 p50=312 p95=828 p99=1709
pg=false core=busy round=0 op=view n=80 p50=5368 p95=43186 p99=53282
pg=false core=busy round=0 op=commit n=80 p50=1192 p95=33949 p99=75872
pg=false core=busy round=0 op=cycle n=80 p50=7097 p95=62147 p99=118119
pg=false finished=busy round=0 cycles=80 delegated=8 elapsed_us=1393091
pg=false core=legacy round=0 op=head n=80 p50=31 p95=97 p99=118
pg=false core=legacy round=0 op=load n=80 p50=339 p95=824 p99=8737
pg=false core=legacy round=0 op=view n=80 p50=7411 p95=42100 p99=74829
pg=false core=legacy round=0 op=commit n=80 p50=2439 p95=74903 p99=153905
pg=false core=legacy round=0 op=cycle n=80 p50=10773 p95=96874 p99=213603
pg=false finished=legacy round=0 cycles=80 delegated=8 elapsed_us=2117755
pg=false core=paired_fork round=0 op=head n=80 p50=36 p95=111 p99=250
pg=false core=paired_fork round=0 op=load n=80 p50=370 p95=771 p99=1068
pg=false core=paired_fork round=0 op=view n=80 p50=8822 p95=48203 p99=65095
pg=false core=paired_fork round=0 op=commit n=80 p50=2928 p95=14428 p99=28740
pg=false core=paired_fork round=0 op=cycle n=80 p50=15064 p95=52081 p99=71931
pg=false finished=paired_fork round=0 cycles=80 delegated=8 elapsed_us=1706055
pg=false core=paired_legacy round=0 op=head n=80 p50=34 p95=83 p99=278
pg=false core=paired_legacy round=0 op=load n=80 p50=360 p95=732 p99=931
pg=false core=paired_legacy round=0 op=view n=80 p50=8431 p95=33314 p99=52864
pg=false core=paired_legacy round=0 op=commit n=80 p50=3864 p95=71587 p99=386063
pg=false core=paired_legacy round=0 op=cycle n=80 p50=14179 p95=84886 p99=392418
pg=false finished=paired_legacy round=0 cycles=80 delegated=8 elapsed_us=2252230
pg=false core=idle_after round=0 op=head n=80 p50=32 p95=48 p99=127
pg=false core=idle_after round=0 op=load n=80 p50=325 p95=440 p99=646
pg=false core=idle_after round=0 op=view n=80 p50=5661 p95=8340 p99=9231
pg=false core=idle_after round=0 op=commit n=80 p50=3376 p95=4809 p99=5509
pg=false core=idle_after round=0 op=cycle n=80 p50=9483 p95=12191 p99=14252
pg=false core=idle round=1 op=head n=80 p50=32 p95=82 p99=143
pg=false core=idle round=1 op=load n=80 p50=329 p95=412 p99=671
pg=false core=idle round=1 op=view n=80 p50=5763 p95=9304 p99=16784
pg=false core=idle round=1 op=commit n=80 p50=3424 p95=4934 p99=6190
pg=false core=idle round=1 op=cycle n=80 p50=9985 p95=13517 p99=23491
pg=false core=legacy round=1 op=head n=80 p50=36 p95=282 p99=2897
pg=false core=legacy round=1 op=load n=80 p50=340 p95=714 p99=1702
pg=false core=legacy round=1 op=view n=80 p50=6794 p95=35052 p99=65919
pg=false core=legacy round=1 op=commit n=80 p50=4939 p95=80610 p99=297270
pg=false core=legacy round=1 op=cycle n=80 p50=13377 p95=94359 p99=307712
pg=false finished=legacy round=1 cycles=80 delegated=8 elapsed_us=2207945
pg=false core=busy round=1 op=head n=80 p50=34 p95=94 p99=372
pg=false core=busy round=1 op=load n=80 p50=357 p95=758 p99=1202
pg=false core=busy round=1 op=view n=80 p50=7253 p95=54205 p99=83827
pg=false core=busy round=1 op=commit n=80 p50=4887 p95=17265 p99=50243
pg=false core=busy round=1 op=cycle n=80 p50=13237 p95=63006 p99=107846
pg=false finished=busy round=1 cycles=80 delegated=8 elapsed_us=1893094
pg=false core=paired_legacy round=1 op=head n=80 p50=39 p95=114 p99=408
pg=false core=paired_legacy round=1 op=load n=80 p50=384 p95=883 p99=1670
pg=false core=paired_legacy round=1 op=view n=80 p50=8437 p95=44858 p99=60822
pg=false core=paired_legacy round=1 op=commit n=80 p50=6869 p95=80482 p99=121135
pg=false core=paired_legacy round=1 op=cycle n=80 p50=17501 p95=89685 p99=151110
pg=false finished=paired_legacy round=1 cycles=80 delegated=8 elapsed_us=2452033
pg=false core=paired_fork round=1 op=head n=80 p50=38 p95=134 p99=490
pg=false core=paired_fork round=1 op=load n=80 p50=383 p95=752 p99=1520
pg=false core=paired_fork round=1 op=view n=80 p50=8830 p95=44478 p99=78090
pg=false core=paired_fork round=1 op=commit n=80 p50=7108 p95=20688 p99=55684
pg=false core=paired_fork round=1 op=cycle n=80 p50=18237 p95=57210 p99=88092
pg=false finished=paired_fork round=1 cycles=80 delegated=8 elapsed_us=1946739
pg=false core=idle_after round=1 op=head n=80 p50=75 p95=87 p99=107
pg=false core=idle_after round=1 op=load n=80 p50=335 p95=568 p99=1121
pg=false core=idle_after round=1 op=view n=80 p50=5481 p95=11428 p99=19717
pg=false core=idle_after round=1 op=commit n=80 p50=5388 p95=7902 p99=31667
pg=false core=idle_after round=1 op=cycle n=80 p50=11461 p95=22402 p99=38008
pg=false core=idle round=2 op=head n=80 p50=78 p95=117 p99=151
pg=false core=idle round=2 op=load n=80 p50=349 p95=480 p99=534
pg=false core=idle round=2 op=view n=80 p50=5666 p95=8804 p99=14099
pg=false core=idle round=2 op=commit n=80 p50=5622 p95=8139 p99=11873
pg=false core=idle round=2 op=cycle n=80 p50=11765 p95=15792 p99=21579
pg=false core=busy round=2 op=head n=80 p50=38 p95=114 p99=488
pg=false core=busy round=2 op=load n=80 p50=365 p95=770 p99=1174
pg=false core=busy round=2 op=view n=80 p50=6468 p95=34556 p99=67059
pg=false core=busy round=2 op=commit n=80 p50=5781 p95=19682 p99=185847
pg=false core=busy round=2 op=cycle n=80 p50=13781 p95=51265 p99=191889
pg=false finished=busy round=2 cycles=80 delegated=8 elapsed_us=1801987
pg=false core=legacy round=2 op=head n=80 p50=36 p95=297 p99=2884
pg=false core=legacy round=2 op=load n=80 p50=383 p95=764 p99=1039
pg=false core=legacy round=2 op=view n=80 p50=8560 p95=35564 p99=55926
pg=false core=legacy round=2 op=commit n=80 p50=7879 p95=78829 p99=146078
pg=false core=legacy round=2 op=cycle n=80 p50=17990 p95=86217 p99=182128
pg=false finished=legacy round=2 cycles=80 delegated=8 elapsed_us=2442324
pg=false core=paired_fork round=2 op=head n=80 p50=38 p95=120 p99=168
pg=false core=paired_fork round=2 op=load n=80 p50=391 p95=925 p99=1289
pg=false core=paired_fork round=2 op=view n=80 p50=7354 p95=35542 p99=62797
pg=false core=paired_fork round=2 op=commit n=80 p50=7860 p95=21003 p99=53894
pg=false core=paired_fork round=2 op=cycle n=80 p50=18047 p95=54612 p99=90131
pg=false finished=paired_fork round=2 cycles=80 delegated=8 elapsed_us=1906848
pg=false core=paired_legacy round=2 op=head n=80 p50=40 p95=94 p99=538
pg=false core=paired_legacy round=2 op=load n=80 p50=384 p95=913 p99=1509
pg=false core=paired_legacy round=2 op=view n=80 p50=7431 p95=29915 p99=43754
pg=false core=paired_legacy round=2 op=commit n=80 p50=8621 p95=80246 p99=142964
pg=false core=paired_legacy round=2 op=cycle n=80 p50=18364 p95=86818 p99=161193
pg=false finished=paired_legacy round=2 cycles=80 delegated=8 elapsed_us=2528029
pg=false core=idle_after round=2 op=head n=80 p50=36 p95=87 p99=139
pg=false core=idle_after round=2 op=load n=80 p50=350 p95=460 p99=594
pg=false core=idle_after round=2 op=view n=80 p50=5645 p95=9138 p99=20815
pg=false core=idle_after round=2 op=commit n=80 p50=8195 p95=11406 p99=14629
pg=false core=idle_after round=2 op=cycle n=80 p50=15520 p95=21837 p99=32068
```

</details>

### 早期密封分支基准（更新前，2026-12-15）

代码 `247b3048`，包含独立的交付快照竞争修复 `bad9b767`。本地 `--release --features remote-store`，上述 75 项筛选测试全部通过，另跑 Context/Recall 组合 81 项通过（有重叠，不相加），私有 PostgreSQL 15 schema 和临时 SQLite；CI 测试清单检查 14 项通过。对抗夹具验证过期队列使用 `mz_fork_expiry`，单条查找使用主键；33 条过期记录按 16、16、1 回收并核对计数。没有在真实桌面用户库或线上运行。

| 测量（毫秒，p50 / p95） | SQLite | PostgreSQL |
| --- | ---: | ---: |
| 显式捕获（5 次） | 397.1 / 509.4 | 371.8 / 426.9 |
| 同快照改一帧，密封委托受理（100 次） | 23.9 / 43.1 | 16.9 / 21.8 |
| 首次审计查询 16 帧（100 次） | 3.0 / 5.1 | 0.9 / 2.1 |
| 100 支后主库空间增量 | 8.67 MiB | 12.48 MiB |

私有记录正文：第 1/10/100 支累计 3,310 / 33,101 / 331,092 字节。两库均为 600 条，约 3.23 KiB/支。SQLite 主库按已分配页计，PG 按当前 schema 表及其索引总大小计；二者都不含 WAL，不把总增量算成单纯快照大小。样本是 960,000 字符的退役帧正文，复用一份快照，顺序派生、异步回传；捕获只测 5 次且有其他构建负载，不能据此推断常规并发性能、真实模型开销或普通分身零拷贝。
