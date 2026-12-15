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
| 主库表 | 0 | 2，另由原生 Session IO Fence 覆盖 |
| 清单存储 | 另一个文件内 2 表 | 同 schema，无额外文件 |
| 原生字段 | 2 | 2 |
| 原生非唯一部分索引 | 1 | 1 |
| 失效触发器 | 13 | 11，另有对应函数和 2 个新表的 Fence 触发器 |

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

### Cognitive Fork：从同一即时快照派生多个密封分身

与「输入前版本」不同，快照只在显式请求时生成，不要求父侧再发一条消息。使用相同的 `[storage] cognitive_versions`、可见性和主体限制。不启用时不注册快照工具，显式传入新参数报错，不降级成普通委托。当前只开放普通 Work 求值中的原生工具和 SessionHandle 快照 API；不为评测工具集、无可验证请求视图、无持久化调用身份的通道提供隐式替代。

1. 在工作阶段调用 `context_snapshot`，参数为 `{"op":"capture"}`。返回 `snapshot_id`、`mind_version`、`event_watermark`、`manifest_digest`、`expires_at`。以请求时可见的事件上界和数据库可见性为界；若 Mind 已变则拒绝。宿主也可用 `SessionHandle::capture_context` 或 `capture_context_as_principal`，此时以数据库当前一致读点为准。
2. 用 `{"op":"list","snapshot_id":"snap_…","collection":"mind","limit":20}` 选 ID。支持 `mind`、`relations`、`inbox`；上页的 `next_cursor` 原样传为 `cursor`。每页 1–50 项，默认 32 项、条目共至多 32 KiB；不返回正文。宿主使用 `list_snapshot_as_principal`。
3. 复用同一 ID 分别调用 `delegate`。不传下列两个新参数时仍为原来的三种模式。两个新参数须成对提供，禁止同时指定 `context_scope`（包括 null）。`mode` 默认 attached，返回原调用线程；detached 走原会话异步交付。未指定模型时沿用委托模型继承规则。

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

补丁按顺序执行，至多 256 项：`add_frame(id,body)`、`replace_frame(id,expected_revision,body)`、`remove_frame(id)`、`relate(from,type,to)`、`unrelate(from,type,to)`、`append_observation(text)`。每项是带 `op` 的对象，body 是合法帧 S 表达式。替换清空旧出处，新增/替换帧、显式加边和模拟观察标为 constructed，历史观察只映射到局部 ID。不能用补丁覆盖受保护帧；可以在选择时不继承。运行中仅有本地 `context_tx` 和 `recall`（按 ID 或检索非驻留内容），其他调用一律拒绝；不挂载父工作区、用户定制、网络、文件、宿主工具、实时消息或嵌套委托，不合并子 Mind。隔离边界在 Runtime，模型服务仍会收到选中的内容，不隔离模型自身的已有知识和服务商内部状态。没有编程工作区或 Yao 特例。

- 事务：在提交前验证来源、选择、补丁、路由和预算。通过后，原生委托、仅用于身份的归档子 Context/Session、父路由和启动清单同一事务提交。全局委托锁不覆盖模型计数或生成。没有普通子会话 Activation。不同原生调用 ID 是不同样本，不按任务文本去重；同一次模型尝试的同一调用只能绑定一个意图。
- 运行：默认 16 轮、300 秒，可设 1–32 轮、1–1800 秒。每轮最多 8 个本地调用。重启用基线和已完成的私有事务重建，核对摘要。只有请求记录而无已保存结果时以 `outcome_unknown` 失败，不自动重发。恢复只在开启版本功能的 Runtime 内执行。取消沿用委托树；父侧撤权、授权代次或不可变来源改变会阻止继续。已交给服务商的请求无法追溯撤回。
- 快照：24 小时内可反复使用；`{"op":"release","snapshot_id":"snap_…"}` 或 `release_snapshot_as_principal` 立即禁止新读取和派生，不打断已有委托。不是授权令牌。清单只存有序观察引用、版本/可见性锚点和授权代次，不复制整份上下文。继承现有 512 条活跃观察、48 KiB 引用和最多 63 条 Mind 事务重建限制；分身帧、关系、观察合计至多 4096 项。超限、不可还原或选中依赖外部资源的材料报错，不摘要或截断。
- 存储：相对上述版本管理，Fork **额外新增 0 表、0 字段、0 索引、0 触发器**，不修改普通 ContextDB 节点读路径。启动清单、补丁、私有步骤、结果和释放标记复用原生事件，单条 journal 上限 768 KiB。它们随业务历史保留，不计入 256 MiB 输入前版本清单额度，过期/释放不等于物理删除。SQLite 复用分条文件锁；PostgreSQL 每个在跑的分身使用一条单独的会话锁连接，不在生成期间持有数据库事务。
- 回执：最终结果沿用原生委托 CAS 和父侧回传，附 `snapshot_id`、`audit`、版本/投影/最终 Mind 摘要、模型、推理配置、轮次与可用的逐轮消耗。缺失用量不视为零。轨迹中的 `runtime/cognitive_fork` 启动事件记录选中的帧和修订、观察 ID、剪除的边、变更及任务摘要；默认导出隐藏启动正文、工具参数和分身结果正文。摘要用于比较同一输入，不保证模型采样一致。

## 回归

仅对专用测试实例设置 `MORPHZ_TEST_POSTGRES_URL`；PG 回归创建并清理自己的 schema。不要使用业务数据库。

```sh
cargo test --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1 cognitive_fork delegation_tests trajectory::tests
cargo test --release --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1 cognitive_fork delegation_tests trajectory::tests
python3 -B -m unittest discover -s scripts/tests -p test_runtime_postgres_ci.py
```

[运行时回归](../../morphz/src/runtime/tests/cognitive_versions.rs)覆盖旧库升级、未启用、重复输入、共享 Mind 修改前后正文、同根会话隔离、错误回执、归档和重新激活、重启、清单空间用尽以及错配。授权、重放与写入均在原生 Runtime 和测试数据库上执行，验证连续三次回退、并发重试、独立修改、Recall、重启和撤权。

[密封分叉回归](../../morphz/src/runtime/tests/cognitive_fork.rs)使用可捕获输入的模型替身，覆盖同快照四组、父侧变化、历史观察退役、补丁、撤权、重启和不确定派发；Work 工具到 attached 原线程的完整路径在 SQLite 验证。数据库用例在 SQLite 和独立 PostgreSQL schema 上运行。
