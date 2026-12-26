# Runtime 认知版本管理（Cognitive Versioning）：使用和存储契约

> 初次了解请读[认知版本管理总览](../morphz_cognitive_versioning.md)。这里记录 Runtime 接口、启用成本和回归证据。[云端产品方案](../roadmap/cognitive_versioning_cloud.md)另列，不是当前 HTTP 接口。

这是 Runtime 的可选原生存储能力。**版本不是撤销操作**：不改当前 Mind，不删除消息，不回滚文件，不派生 Agent，不触发推理。它回答某次用户输入进入会话前，Runtime 能验证的共享 Mind 和该会话的有序活跃观察引用是什么。

## 开启与使用

**不指定配置时，Runtime 内建的文件型 SQLite 和 PostgreSQL 默认记录输入前版本。** 这也适用于没有写该配置的旧部署。首次启用需要迁移权限，升级前请核对[数据库变更和备份](#实际数据库影响)。只记录启用后的新输入，不补录旧消息。若要暂缓迁移或停止记录，在已有 `[storage]` 中显式关闭：

```toml
[storage]
cognitive_versions = false
```

Runtime 按构建时实际选用的存储判断。SQLite `:memory:` 和注入式/远程 Store 默认不记录，显式设置 `true` 时拒绝启动。Rust 嵌入方的 `config.storage.cognitive_versions` 为 `Option<bool>`：保留 `None` 使用上述默认策略，`Some(true)` 要求存储支持，`Some(false)` 关闭。

关闭时不安装版本结构、不启动版本工作任务、不做额外的捕获查询。关闭不是卸载：已经安装的字段、索引、触发器及清单仍保留，已安装的失效守卫继续使权限变化生效，后台回收在重新启用后恢复。不要手工改 Fence 或删除主线数据。

通过受信任宿主的 `SessionHandle` 读取。普通消息用原回执的两个键；Session IO 用原请求的 `client_message_id` 和已接受事件的 `id`。下例中 receipt 是之前完成的受理回执，不代表后台已经落盘。

```rust
let before = session.cognitive_version(&receipt.client_message_id, &receipt.event_id).await?;
let mind = before.mind;
let live = before.inbox; // BTreeMap<事件序号, 事件 ID>，没有消息正文
```

多主体宿主应使用 `cognitive_version_as_principal` 并从已认证身份取主体，不能相信消息参数或客户端声称的主体。调用会先走 SDK 授权，读取时再次验证原始会话、绑定、事件、原始请求、版本范围和来源；返回前使用新的事务复核。不要把返回对象当成未来的访问凭证，也不要跨主体缓存。此接口是 Rust 宿主 API，不是 Dashboard、HTTP 或给模型的工具。

接受活跃的单主体共享根会话和原生回退工作线（无父会话、无 Lane，SQLite 要求第一代挂载）。一般的种子、委托、额外挂载不在此范围。共享的是 Mind，不是其他会话的 Inbox。其他范围、超预算、权限变化、来源不全、历史未提交或验证失败一律不能用当前值替代。首次启用前的输入不补录。新建同 Context 的 B 并绑定主体不会改变 A 的绑定代次。A 失权、归档或策略变更会使 A 的旧点失效，恢复权限不自动恢复 A 旧点。对于共享 Mind，重放所需的其他会话事件必须仍可访问；共享原件被修改或删除时保守作废该 Context 的全部旧点。

个人版 Desktop 由本机托管 Host 提供工作区命名空间。只有当前工作区经过可信网关验证的 owner，可以在本人会话同时保留旧 owner、内建默认绑定和新旧服务绑定时使用版本管理。历史别名只用于核对同会话的旧事件来源，不可代替本人登录、发起分叉或读取结果；服务身份不代表本人。发现其他主体、已撤销的绑定或不符的认证来源即拒绝，不按微信号、昵称或请求字段合并身份。团队及独立部署保留单绑定规则。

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
4. 总量限制是每库 256 MiB **清单净载荷**，不含主键、索引和日志。SQLite 写连接另设 131,072 页上限；4 KiB 页时主文件约 512 MiB，不限制活跃 WAL。不是整个磁盘的配额。每点最多 512 个成员，头 4 KiB、成员 48 KiB、合计 52 KiB。显式读取时单个原生 Mind 基点（含检查点）最多 64 MiB，新回退线及分身修改的 Mind 仍限 4 MiB。重放至多 63 笔，事件最多 1,024 次点读、每份正文 128 KiB、合计 8 MiB。仅追溯工具调用或输出的来源时，单条原件最多 8 MiB，数据库仅返回最多 4 KiB 的判定字段，不取得工具参数或结果全文。超限拒绝，绝不裁剪结果。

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

### 按历史输入或求值定位分叉

例如一条消息受理前 Mind 是 v0，排队期间变成 v1，回复后又变成 v2。`before_input` 和 Rewind 使用 v0，`before_evaluation` 使用 v1，`capture` 使用 v2。前两种历史分叉都返回可复用的私有快照，不会改动主线；Rewind 则创建一条可继续交互的新线。

在启用认知版本的 Work 会话中，以下是各次原生工具的参数：

1. 重新处理某条消息：用 `{"op":"inputs","limit":10}` 分页查可用的受理记录（不含正文），或直接用已知 ID：`{"op":"before_input","input_event_id":"msg_…"}`。单次一致读校验版本、来源和原始输入；原文在 Inbox 之外单独提交一次。即使消息没有产生任何模型请求、后来重试或经历了多轮工具调用也不依赖这些记录。
2. 比较某次具体求值：用 `{"op":"evaluations","limit":10}` 查调用。两个目录都支持把 `next_cursor` 作为 `cursor` 续读，目录存在不保证所有来源仍可用。`context_snapshot`：`{"op":"before_evaluation","call_event_id":"call_…"}`。返回普通快照字段及 `evaluation`，包括物理尝试 ID、原始输入和触发事件的 ID 与序号、输入摘要和投影差异。用现有 `list` 分页核对 Mind、Inbox、关系和来源。不要为不同模型重新捕获。
3. `delegate`：复用同一快照，只改模型别名。例如以下别名必须在该 Agent 的求值授权和可用的提供商账户范围内。服务已配置路由不等于授权。未授权、无法确认物理模型、候选会换模型或执行中路由改变均不改用默认模型。

```json
{
  "mode": "detached", "task": "@original",
  "model": "deepseek-flash", "reasoning_effort": "provider_default",
  "initial_context": {
    "snapshot_id": "snap_…", "mind": {"base": "all"}, "inbox": {"base": "all"}
  },
  "execution": {"profile": "sealed"}
}
```

4. 密封分支通过 `context_snapshot`：`{"op":"result","delegation_id":"delegation_sealed_…","limit":8}`。按需读取状态、请求别名、绑定的物理模型及完成后的原文；按 `next_cursor` 拼接 UTF-8 片段，`result_digest` 对应完整文本。结果正文只留在私有记录中。`mode: "attached"`（默认）让父线程等到完成，只传状态和取结果的提示；`detached` 不唤醒父线程。主动调用工具读取结果会把这一页交给调用者；需要盲评时由宿主单独读取、隐藏模型信息。宿主接口分别是 `SessionHandle::list_cognitive_versions_as_principal`、`capture_before_input_as_principal`、`evaluations_as_principal`、`capture_before_evaluation_as_principal` 和 `historical_fork_result_as_principal`。

**证据边界。** 保留版本有效期、主体授权、来源租约和容量限制。求值按实际物理请求匹配排队记录、路由和视图清单，再用当时的 Mind 版本、事件上界和数据库可见性重建。重试、合并信号和工具续接不再按类别拒绝。同一 Context 的其他会话只有确实被列入当时视图、能验证同一主体且租约仍有效时才能读。历史工具结果只恢复当时的回执；捕获快照不打开文件、不执行命令、不沿 Recall 继续翻页。现有排队事件按需记录预览长度、校验值与额外输入 ID，不写预览正文、不增加表或 SQL 写次数。无法验证的预览、缺失的版本明确报错；不自动改用其他时刻。

**个人版模型选择。** 未明确指定 `llm.allowed_evaluation_models` 时，个人 Desktop 允许 Agent 选择已启用的逻辑模型路由，减去用户显式排除项。仅发现、未启用的上游模型不自动授权。显式白名单（包括空列表）、账号限制和物理模型一致性校验仍生效。个人微信的纯文本输入按应用协议解包，不把通道标识或账号资料当作原始问题。缺少历史证据时，只能另取当前快照或选择有记录的新输入。

**比较边界。** `before_input_text_v1`、`sealed_text_v1` 和 `continuation_text_v1` 是消息前、求值前和续接前的逻辑材料投影，不重放供应商内部状态。保留驻留帧、可见关系和来源，使用本地 ID。`@original` 保留原始提问；若有已核验的并发回复前缀，单独作为未完成材料提供。两组均选 `all`、无补丁是原样对照；也可以显式选择、排除和打补丁构造变体，查看父侧审计核对差异。原始输入只剩预览或已不驻留时可指定新问题；要重放原文用 `before_input`。密封模式禁用外部写入、主线 Recall、后续消息、供应商续接及验收提示。

**从同一点换问题。** 把示例里的 `task` 换成新问题原文即可，换行和首尾空格保留。原消息及其附带的并发回复前缀不会再作为本次输入，原消息也不进入分支 Recall。若要排除原问题已引起的认知变化或工具结果，请用 `before_input`；`before_evaluation` 不会抹掉在该求值前已经发生的变化。父侧可核对 `input_mode`、`task_digest` 和原快照摘要。

**选择执行方式。** 历史快照也可选 `{"profile":"normal"}`：以同一份初始投影创建普通子线程，工具、授权、上下文编码、结果和执行记录走原生委托链路。文件和其他外部资源是现在的，不是历史快照，授权范围内的写操作会实际生效。需要只读对照时选 `sealed`，不自动切换模式。

**执行节点。** 普通分叉和普通委托跟随发起委托的线程，优先使用它已绑定的执行节点，其次保留本次输入明确指定但尚未上线的节点，最后才继承会话默认值。历史快照恢复认知，不决定当前工作区。继承节点不转移授权；工具执行时仍检查分身自身权限和节点可用性，不自动换机。

**只读材料。** 历史观察中有图不阻止恢复。分身可对选入且归属本会话、本主体的完整附件回执按需调用 `read`，不按 URI 回查主线。不自动重发历史多媒体字节。密封模式另可在 `execution` 加入 `"files":[{"path":"docs/BP.md","sha256":"…"}]`（实际填写 64 位十六进制摘要）。路径相对发起线程本机执行节点的工作区，逐次核验授权、路由与文件摘要；不跟随符号链接、不开放网络、目录枚举或写入。不归档工作区，文件版本改变或附件已不可用时，不能用新内容替代。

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

密封 `sealed` 提供分身内的 `context_tx` 和 `recall`，以及按授权材料开放的 `read`，不挂载父侧工具、消息转发、个性化或外部资源。可按局部 ID/别名分段读取、在本地观察文本内查找或按 JSON 指针读取局部视图；按时间区间和标准化关键词查观察、按关键词查已退役帧，按方向/深度查帧关系及来源。非驻留不等于不可读；排除项不进本地索引。不会把成功标准或组别注入子请求。

密封分支和历史重放遵循所选模型路由的 Delta 设置。首次请求固定当前分支可见的完整投影。每轮只新增帧或关系时，Runtime 将本轮的新增内容合并成一条独立的 `append_mind` 消息。只读调用不会增加这类消息。最新工具回执单独刷新，旧的不可变读取页按内容去重，放在稳定前缀之后，不复制进持久化快照，历史重放的原始用户输入始终单独放在最后。每个分支使用独立的缓存范围。

只要一批操作中有一次改变了旧帧、旧关系、顺序、保护或退役状态，就丢弃原前缀并按当前可见投影重新生成基线。恢复时用已提交的私有步骤还原同样的消息边界。若增量表示超出输入预算，先淘汰可重读旧页并告知模型淘汰数，再在本地按完整投影重新计量，仍超限则停止。轮次审计的 `delta_messages` 记录当前基线后保留的增量条数。支持出站审计的 Responses 请求另有 `cache_wire`，用于比较相邻请求的缓存标识和消息前缀摘要。实际命中量以服务商返回的用量为准。

- 密封事务：在提交前验证来源、选择、补丁、路由和预算。通过后，原生委托、仅用于身份的归档子 Context/Session、父路由和启动清单同一事务提交。全局委托锁不覆盖模型计数或生成。没有普通子会话 Activation。不同原生调用 ID 是不同样本，不按任务文本去重；同一次模型尝试的同一调用只能绑定一个意图。
- 密封运行：仅在显式设置正整数 `max_rounds` 或 `timeout_secs` 时按其停止；不传时受私有日志有效期、配额、授权和模型预算约束。单批工具指令按序列化字节计（64 KiB），不按调用个数截断。执行详情按最新请求优先展示最近 64 次、每次最多 32 项操作预览并标明总数；回执中的用量明细以 `usage_start_round` 标明起点，完整用量通过 `audit` 的 `rounds` 分页读取。重启用基线和已完成的私有事务重建，核对摘要。只有请求记录而无已保存结果时以 `outcome_unknown` 失败，不自动重发。恢复只在开启版本功能的 Runtime 内执行。取消沿用委托树；父侧撤权、授权代次或不可变来源改变会阻止继续。已交给服务商的请求无法追溯撤回。
- 快照：24 小时内可反复使用；`{"op":"release","snapshot_id":"snap_…"}` 或 `release_snapshot_as_principal` 立即禁止新读取和派生，不打断已有委托。不是授权令牌。清单只存有序观察引用、版本/可见性锚点和授权代次，不复制整份上下文。继承现有 512 条活跃观察、48 KiB 引用和最多 63 条 Mind 事务重建限制；分身帧、关系、观察合计至多 4096 项。超限、不可还原或选中依赖外部资源的材料报错，不摘要或截断。
- 存储：在版本管理之上，两个后端各新增 **1 张主库表 `mz_fork_records`**，主键 `(owner,kind,ordinal)` 和 1 个到期索引 `(expires_at,owner,kind,ordinal)`。沿用 Session IO Fence：已有 Fence 的 SQLite 增加 3 个触发器，PostgreSQL 增加 1 个语句级触发器（包括 TRUNCATE）；全新无 Fence 库不强行安装。不改普通 ContextDB 节点读取。未启用版本的库不建表。主库永久事实只保留快照/委托身份、投影及任务摘要、原生调度、回传和用量等业务记录。补丁正文、快照目录、运行日志放在受限表，不能以释放快照代替删除业务历史。
- 配额：单条私有记录最多 768 KiB，按序列化正文计算，每库至多 256 MiB 和 131072 条（不计配额行）；不含索引、文件余量、WAL、原生工作线或输入前版本。写入、配额及同次启动意图共同提交。未指定超时的私有日志保留 7 天，显式指定时保留到执行期限后 7 天；目录延至最后一个分支期限。释放未引用的快照立即安排清理。启动、写入通知或最近过期时按索引回收，每事务至多 16 条，清理同时退还配额。空闲无到期任务不轮询；数据库重用空页不等于操作系统立即收回空间。
- 父侧审计：`{"op":"audit","delegation_id":"delegation_…","collection":"summary"}` 或 `SessionHandle::fork_audit_as_principal`。选用 `mind`、`inbox`、`sources`、`patch`、`pruned_edges` 和 `rounds`。前三者是初选和父侧原始来源，之后按序应用补丁；补丁不返回正文。每次最多 50 项、32 KiB、5 个块；筛选后可能是空页，须以 next_cursor 是否为空为准。主体或版本失效后拒绝查阅。原生轨迹通过委托 ID、快照和投影摘要关联。密封分身逐轮用量进入父侧 TaskCosts，未报告不算零，普通分身沿用原生任务用量、历史和权限。
- 重建：同一版本记录器只缓存最近一个已经校验的 Mind 基线，按授权、代次、版本摘要和来源区分；不缓存授权决定。子分身按需构造内存投影，改动仅写入私有步骤。普通分身必须保留自身可独立读写、回放和索引的原生状态，不保证其存储也是常数。旧三种委托不创建快照，Mind Seed 继续写入 source_state、state_after 和双哈希，回放从实际导入的观察核验保护映射。只读当前 Session 投影，超过 4096 个活跃项、单项 8 MiB 或总载荷 16 MiB 时明确拒绝，不截断。

### 显式普通分身：存储和执行边界

- 只有显式分叉的普通可写子 Context 使用 `delegate-context-cow_<摘要>`。同一调用重试时，执行类型不参与委托身份；变更模式或意图冲突，不生成第二个分身。普通根 Context 和旧委托不加表联查、视图或额外查询。分支路由有内存判断，不能据此承诺零耗时。
- 初始 Mind 与检查点只保存私有根，根绑定 Context、版本、原生状态承诺与事件。正文按内容寻址、分桶分页，头部与正文分开；观察按本地事件绑定不可变正文。共享限定来源和主体，不跟随父侧最新状态。读取前验证本分身持有引用，读取后验证摘要。原生变更在内存校验逻辑 AST，持写锁前准备页面和索引，在事务内再次比较逻辑版本、哈希和物理根。只写新增内容，**不是**只计算被修改的一帧。
- 分身内检索共享不可变词项页与文档页，新增的原生事件仍走普通索引。每个读批至多 8 个地址；观察仅匹配本地 ID，最多 768 条已选或构造的观察，查询候选文本上限 16 MiB。观察退役随本地 Mind 更新。重建普通 Recall 时不会把共享材料复制进原生全文表。缺页、损坏或配额不足均报错，不回源检索。
- 未被检查点引用的中间页在其最后一个引用消失时回收。分身存续期间，初始页、检查点和当前投影留在同一张受配额约束的表内；归档或释放源快照不等于删除可写 Context。当前没有物理删除这类 Context 的产品入口，不承诺可写分身随七天私有日志过期自动销毁。达到限额后拒绝新增，不静默丢弃旧历史。
- 原生普通分身沿用普通工作区、文件和网络权限。密封分身只提供分支本地认知工具；本轮核验的最终 HTTP 请求限 Chat Completions 和 Responses 流式协议。逐轮回执的 `wire` 是序列化请求正文的首次、末次 SHA-256 和尝试数，并非服务商签收证明；无此观测的客户端显示空值。没有调用线上模型或记录额外请求正文。

**兼容性边界**：现有三种入口的参数、模型继承和交付方式不变。不使用实验性的压缩 Seed 协议，不修改 Context Delta。分叉私有记录不适用于早期未发布的多表实验库，不自动搬运实验数据。新分身专属根需要支持该类型的读取器。含这些根的库不能交还给不识别它们的旧二进制直接写入；停发新委托也不等于撤销已落盘的分身。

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

使用独立 PostgreSQL 测试实例，预先设置 `MORPHZ_TEST_REQUIRED_CAPABILITIES=postgres` 和 `MORPHZ_TEST_POSTGRES_URL`。子进程用一次性 schema，SQLite 只用临时目录。运行功能测试可用 `--skip fork_scaling --skip fork_isolated_scaling` 排除计时；完整检验不排除。

不要使用业务数据库。若与不同接口版本的工作树共用 target，先检查 remote_store_impls.rs 的参数签名。可在本次构建设置 MORPHZ_BUILD_GIT_COMMIT 为当前分支短提交号触发生成器重跑，不必清空 target。

```sh
cargo test --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --skip fork_scaling --skip fork_isolated_scaling --test-threads=1 message_claim_locks_session cognitive_fork delegation delegate delivery_snapshot delivery_flush mind_seed seed_context context_economics::tests trajectory::tests --nocapture
cargo test --release --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1 cognitive_fork seed_context mind_seed delegation context_economics::tests delegate delivery_snapshot delivery_flush trajectory::tests message_claim_locks_session runtime_directory_snapshot_seeks runtime_directory_keyset scheduler_and_projection_hot_paths context_db_is_authoritative --nocapture
cargo test --release --locked -p morphz --lib --features remote-store orchestrator::context::tests::concurrency_and_projections -- orchestrator::context::tests::encoding_and_recall --test-threads=2
python3 -B -m unittest discover -s scripts/tests -p test_runtime_postgres_ci.py
```

[运行时回归](../../morphz/src/runtime/tests/cognitive_versions.rs)覆盖旧库升级、未启用、重复输入、共享 Mind 修改前后正文、同根会话隔离、错误回执、归档和重新激活、重启、清单空间用尽以及错配。授权、重放与写入均在原生 Runtime 和测试数据库上执行，验证连续三次回退、并发重试、独立修改、Recall、重启和撤权。

[认知分叉回归](../../morphz/src/runtime/tests/cognitive_fork.rs)使用可捕获输入的模型替身，覆盖同快照四组、父侧变化、历史观察退役、补丁、撤权、重启和不确定派发；Work 工具到 attached 原线程的完整路径在 SQLite 验证。数据库用例在 SQLite 和独立 PostgreSQL schema 上运行。

[历史分叉回归](../../morphz/src/runtime/tests/historical_fork.rs)把受理、求值、分叉分置于 v0、v1、v2。通过真实路由和回环 HTTP 替身检查 Chat / Responses 请求中的模型、首轮消息、关系、原话、下一轮私有 Recall、分段原文还原，以及授权撤销和禁止回退到其他模型。测试不需要线上凭据，不证明第三方实际使用了何种模型。

### 2026-12-15 独立分支复审

起点 `b8157983`，内核截至 `d7feb490`，隔离对照 `0ed52641`，并发夹具 `fe3bb598`。该轮没有新 DDL，不动业务库，不合并或部署。旧委托仍写旧 Seed；降本限显式分叉，不把设计稿 P5（独立工作区）和 P6（为旧委托切换存储）列为已实现。

- 快照在一致性读事务里固定并还原，短写事务重新核对调用身份、授权与有效期。同调用并发捕获返回同一份，释放后重试拒绝。两个子分支独立检索和回放，两个写者竞争同一版本仅一人成功；幂等重放不增加记录。释放后退出整个执行器，重开库验证可写分身能继续更新；密封分身竞速恢复已保存步骤，派发结果未知时不重发。
- 本轮复审修复了继承观察退役后检索标记错误、相同调用更换执行类型绕过幂等、普通分身预算误用密封工具和 PostgreSQL 交付定时器锁顺序问题。并发对照还暴露旧委托仅靠时间戳生成 ID 的碰撞，旧入口单独改为十进制随机后缀，不要求分叉配置。
- 双库实际查询计划在 12,000 条无关记录下检查了到期清理、精确读取和共享页及其归属的联合查找。SQLite 两个复合键 SEARCH；PostgreSQL 由请求的地址列表驱动两次带 owner 的索引查找。覆盖首个/末个引用释放和配额归还，不能把模拟最后引用释放等同于产品有物理删除接口。
- HTTP 本地捕获两库 × 两种协议 × A/B/C/D，核对 E 与 F 及禁止项、工具集合、实际请求体 SHA-256；没有远程推理、实机应用验收或服务商质量结论。独立复审是变更后的另一次代码检查和反例验证，未经外部评审。

**普通路径的单独修复 `d7feb490`**：早一轮同进度 SQLite 视图 p95 为旧委托 33.31 ms、并发分叉 44.48 ms，原始记录见 `04f5ca47`。临时诊断用缩小的开发夹具，每块只看最慢 7 次，不能当作完整延迟分布。189 个样本里有 167 个已缓存语句，189 个都重新编译；只改上下文/会话 ID 和 LIMIT 的参数表达式，重编译归零，但全扫描最多仍有 427 步。小库生成统计后再扩容，计划出现会话、绑定、ContextDB 与 Runtime 头表扫描。让选中会话驱动绑定查找，给关键等值条件加选择性提示后，同样抽样未再出现全扫描或重编译。未改授权谓词、分页上限、事务边界、节点读取或全局 SQLite 设置。正式测试用 10,000 个无关会话，在更新统计前后核对实际目录 SQL 执行计划，并核对正常结果、分页上限、切换成员和空授权。Release 无临时探针。

**对照方法**：同一 Release 测试二进制、同一测试库，先关后开认知版本；普通 Context 读头、读状态、组装视图、修改一帧。每轮每项 80 次，三轮分位数取中位数，非合并样本分位数。空闲、两路各 4 次普通 `mind_only` 委托、两路各 4 次显式可写派生，后两者交替顺序，共用调度和数据库，均等待终态。连续压力组普通请求与委托同时开始，结束时间不强制相同；同进度组每 20 轮普通操作与两个委托同步起跑，等待三方完成再进入下一批。完整一轮直接计时，不将分位数相加。每组 80 个样本的 p99 实际对应该组最慢一次。模型为替身；不是与历史二进制的同机交错 A/B，也不是零耗时证明。

| 场景（中位数） | SQLite | PostgreSQL 15 |
| --- | ---: | ---: |
| 快照捕获总计 / 其中写事务（5 次，ms） | 358.66 / 1.19 | 358.25 / 3.48 |
| 密封受理 / 可写受理（100 次，ms） | 14.71 / 73.45 | 13.87 / 69.28 |
| 可写提交含检查点 / 回放校验（ms） | 150.86 / 148.26 | 155.14 / 151.79 |
| 100 密封 / 100 可写主库实际增量（MiB，不含 WAL） | 8.70 / 53.83 | 13.24 / 39.62 |
| 同进度 80 轮普通读写 + 8 委托（旧委托 → 分叉，秒） | 1.87 → 1.43 | 1.14 → 0.45 |

160 个已退役帧、约 960,000 个正文字符；同一快照派生，首个普通分身原样，后续替换同一帧，均另写入新帧并设检查点。两库 100 密封为 600 行、332,292 字节；100 可写为 14,806 行、31,535,611 字节。后者首支 2,268,861 字节，后续平均约 289 KiB，包含检索页、引用、审计和检查点等专用表内容。主库物理增量另计，含原生业务记录及索引。SQLite 用已分配数据库页，PG 用表及索引总大小；此前可复用空页、重复文本可压缩，不代表真实项目固定成本。分身不是零拷贝。写入省空间不等于 CPU 增量，尤其可写分身仍在内存中构造、校验逻辑 AST 和生成索引。

| 后端 / 普通操作（µs，p50 / p95 / p99） | 关闭 | 开启未分叉 | 分叉后空闲 | 并发旧委托 | 并发分叉 | 同进度旧委托 | 同进度分叉 | 并发后空闲 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite 读头 | 24 / 27 / 28 | 25 / 29 / 50 | 31 / 86 / 123 | 35 / 107 / 164 | 36 / 102 / 157 | 36 / 91 / 146 | 39 / 102 / 438 | 73 / 98 / 131 |
| SQLite 读 Mind | 251 / 311 / 331 | 258 / 322 / 364 | 280 / 365 / 432 | 345 / 637 / 1251 | 346 / 622 / 999 | 354 / 679 / 851 | 349 / 864 / 4192 | 319 / 430 / 852 |
| SQLite 组装视图 | 1284 / 1384 / 4691 | 1330 / 1616 / 4938 | 1755 / 2418 / 6628 | 2006 / 6474 / 10583 | 2380 / 10237 / 24674 | 2101 / 6557 / 34479 | 2095 / 7608 / 12541 | 1857 / 3968 / 8345 |
| SQLite 提交一帧 | 614 / 698 / 1206 | 669 / 1364 / 2411 | 3223 / 5673 / 9890 | 4532 / 75242 / 283949 | 5410 / 26555 / 144103 | 5699 / 81494 / 134495 | 6291 / 33303 / 143231 | 5796 / 10300 / 17566 |
| SQLite 完整一轮 | 2188 / 2348 / 5831 | 2301 / 3849 / 5884 | 5212 / 8400 / 16958 | 7027 / 78574 / 286927 | 8591 / 32161 / 147030 | 9259 / 85572 / 139777 | 9322 / 36240 / 145999 | 8099 / 13122 / 22107 |
| PostgreSQL 读头 | 29 / 33 / 45 | 28 / 34 / 39 | 33 / 48 / 94 | 40 / 102 / 185 | 38 / 61 / 162 | 37 / 79 / 152 | 44 / 86 / 172 | 34 / 55 / 151 |
| PostgreSQL 读 Mind | 197 / 276 / 316 | 214 / 290 / 349 | 242 / 301 / 354 | 282 / 381 / 966 | 259 / 348 / 461 | 291 / 393 / 6845 | 285 / 384 / 425 | 238 / 323 / 430 |
| PostgreSQL 组装视图 | 524 / 615 / 4010 | 538 / 640 / 863 | 657 / 3207 / 3818 | 1051 / 5577 / 19650 | 797 / 1795 / 4141 | 936 / 8560 / 32521 | 955 / 4347 / 6223 | 694 / 1589 / 8061 |
| PostgreSQL 提交一帧 | 519 / 937 / 1875 | 577 / 769 / 1128 | 719 / 990 / 2028 | 985 / 1835 / 25709 | 728 / 1657 / 7384 | 893 / 1937 / 47273 | 828 / 1259 / 4202 | 716 / 1197 / 2177 |
| PostgreSQL 完整一轮 | 1314 / 3188 / 4859 | 1363 / 1608 / 2439 | 1690 / 4092 / 5097 | 2565 / 14986 / 50862 | 1871 / 3358 / 12481 | 2136 / 21429 / 48659 | 2297 / 5565 / 8258 | 1655 / 3175 / 12110 |

**判定**：两轮 Release 的同进度对照均显示普通整轮 p95 和整批耗时低于旧委托。末次普通整轮 p95：SQLite 85.57 → 36.24 ms，PostgreSQL 21.43 → 5.57 ms。前一次（`d7feb490`，同一产品代码）的整轮 p95 为 SQLite 81.13 → 39.70 ms、PG 17.95 → 5.01 ms；整批时间为 SQLite 1.97 → 1.23 秒、PG 1.12 → 0.45 秒。

**不是每项都更快**：SQLite 同进度组的普通视图 p95 连续两次略高于当次旧委托（5.74 → 6.82、6.56 → 7.61 ms），但没有复现原先 44.48 ms 的量级。连续压力组两次分别为 7.43 → 6.51、6.47 → 10.24 ms；结束时间不同，不能与同进度组混算。末次 SQLite 同进度整轮 p99 为 139.78 → 146.00 ms，每组只有 80 个样本。开启但未分叉对比关闭的普通整轮 p50：SQLite 两次分别为 2.43 → 2.25、2.19 → 2.30 ms；PG 为 1.35 → 1.35、1.31 → 1.36 ms。不据此推断开关零开销或承诺每项不变。

**SQLite 分库对照**（测试提交 `0ed52641`）：各组独立执行器和临时库，先关闭版本功能读写、重启后开启，用相同的 160 个退役帧。只有显式分叉组请求一次快照；普通 Context 每轮测 80 次。每组在首轮后做三批，旧委托与分叉每批依次执行 16 次、等各自完成，不额外改帧或检查点。对照组不派发。以下物理增量从首轮结束后计到第 3 批派发结束，含中间两轮普通读写，不含 WAL。不可与上面每支都有改动与检查点的 100 支实验直接比较。

| SQLite 场景 | 普通提交 p50，四轮（ms） | 末轮提交 p95 / 整轮 p95（ms） | 主库增量 MiB | 分叉表净正文 B |
| --- | ---: | ---: | ---: | ---: |
| 无委托 | 0.76 / 0.75 / 0.81 / 0.81 | 2.35 / 4.32 | 0.55 | 0 |
| 仅旧 mind_only | 0.93 / 3.06 / 5.74 / 7.43 | 11.21 / 14.30 | 275.95 | 0 |
| 仅显式普通分叉 | 0.77 / 0.83 / 0.83 / 0.84 | 2.54 / 5.75 | 14.11 | 2482055 |

开发构建中对一次重开后的隔离夹具做额外只读诊断。用相同 bundled SQLite 3.54.1 对 [recompute_dirty_hashes](../../morphz/src/context_db.rs#L1470) 的递归祖先查询（三个候选节点，使用独立只读连接，非运行时逐条跟踪）执行 EXPLAIN QUERY PLAN。统计仍按 10 个节点估算时，最终的节点连接出现 `SCAN n`。旧委托复制原生节点，新可写分支仅增加一个物理根。该计划提供了旧委托增长的线索，并非逐次写入都做了扫描的证明。这个已有查询和哈希算法未改；若单独调整，应以旧委托大历史和不同统计状态下的提交延迟、查询计划与哈希一致性独立验收。

Release：`d7feb490` 主组 86 项通过；`0ed52641` 只调整夹具，复跑 cognitive_fork 15 项（含 3 项性能测试）、去除 3 项性能测试的主组 84 项和 Context/Recall 组 81 项通过。分组重叠，不相加。脚本清单 14 项通过。Rust 库 `cargo clippy --offline --locked -p morphz --lib --features remote-store -- -D warnings` 通过；含测试的严格检查仍有起点已有的常量断言和两个测试模块排序诊断，涉及 `memory/sqlite/tests/message_admission.rs`、`cognitive_version/rewind.rs` 和 `orchestrator/attempt.rs`，三文件与起点相同。未执行全仓 CI 或真实部署。

<details><summary>逐轮对照原始数据（µs）；存储量单位为字节</summary>

```text
pg=true core=disabled round=0 op=head n=80 p50=29 p95=33 p99=80
pg=true core=disabled round=0 op=load n=80 p50=207 p95=280 p99=308
pg=true core=disabled round=0 op=view n=80 p50=528 p95=3386 p99=5289
pg=true core=disabled round=0 op=commit n=80 p50=585 p95=792 p99=1700
pg=true core=disabled round=0 op=cycle n=80 p50=1361 p95=4383 p99=6712
pg=true core=disabled round=1 op=head n=80 p50=29 p95=31 p99=33
pg=true core=disabled round=1 op=load n=80 p50=197 p95=269 p99=318
pg=true core=disabled round=1 op=view n=80 p50=502 p95=580 p99=4010
pg=true core=disabled round=1 op=commit n=80 p50=519 p95=937 p99=3692
pg=true core=disabled round=1 op=cycle n=80 p50=1293 p95=3188 p99=4859
pg=true core=disabled round=2 op=head n=80 p50=29 p95=33 p99=45
pg=true core=disabled round=2 op=load n=80 p50=197 p95=276 p99=316
pg=true core=disabled round=2 op=view n=80 p50=524 p95=615 p99=696
pg=true core=disabled round=2 op=commit n=80 p50=492 p95=986 p99=1875
pg=true core=disabled round=2 op=cycle n=80 p50=1314 p95=1718 p99=2627
pg=true core=enabled round=0 op=head n=80 p50=29 p95=35 p99=39
pg=true core=enabled round=0 op=load n=80 p50=227 p95=289 p99=544
pg=true core=enabled round=0 op=view n=80 p50=612 p95=4260 p99=5813
pg=true core=enabled round=0 op=commit n=80 p50=636 p95=884 p99=1128
pg=true core=enabled round=0 op=cycle n=80 p50=1512 p95=5422 p99=6864
pg=true core=enabled round=1 op=head n=80 p50=28 p95=34 p99=51
pg=true core=enabled round=1 op=load n=80 p50=214 p95=290 p99=322
pg=true core=enabled round=1 op=view n=80 p50=538 p95=640 p99=863
pg=true core=enabled round=1 op=commit n=80 p50=546 p95=755 p99=976
pg=true core=enabled round=1 op=cycle n=80 p50=1363 p95=1608 p99=1838
pg=true core=enabled round=2 op=head n=80 p50=28 p95=32 p99=35
pg=true core=enabled round=2 op=load n=80 p50=201 p95=290 p99=349
pg=true core=enabled round=2 op=view n=80 p50=529 p95=621 p99=667
pg=true core=enabled round=2 op=commit n=80 p50=577 p95=769 p99=1512
pg=true core=enabled round=2 op=cycle n=80 p50=1329 p95=1579 p99=2439
pg=true capture samples=5 p50=358251us p95=360114us
pg=true capture_tx samples=5 p50=3482us p95=4254us
pg=true n=1 private=3322 records=6 db_physical_delta=1171456 dir_delta=0
pg=true n=10 private=33221 records=60 db_physical_delta=2621440 dir_delta=0
pg=true n=100 private=332292 records=600 db_physical_delta=13885440 dir_delta=0
pg=true admission samples=100 p50=13870us p95=16185us
pg=true first_audit_page samples=100 p50=595us p95=1165us
pg=true writable=1 private=2268861 records=262 db_physical_delta=516096 dir_delta=0
pg=true writable=10 private=4978585 records=1588 db_physical_delta=4866048 dir_delta=0
pg=true writable=100 private=31535611 records=14806 db_physical_delta=41541632 dir_delta=0
pg=true normal_admit samples=100 p50=69284us p95=75532us
pg=true normal_tx samples=100 p50=10694us p95=14670us
pg=true normal_read samples=100 p50=15936us p95=19620us
pg=true normal_write_checkpoint samples=100 p50=155144us p95=160096us
pg=true normal_audit samples=100 p50=151788us p95=156335us
pg=true core=idle round=0 op=head n=80 p50=40 p95=70 p99=94
pg=true core=idle round=0 op=load n=80 p50=276 p95=401 p99=428
pg=true core=idle round=0 op=view n=80 p50=4109 p95=5220 p99=6219
pg=true core=idle round=0 op=commit n=80 p50=872 p95=1365 p99=2310
pg=true core=idle round=0 op=cycle n=80 p50=5271 p95=6870 p99=9026
pg=true core=busy round=0 op=head n=80 p50=38 p95=58 p99=81
pg=true core=busy round=0 op=load n=80 p50=259 p95=348 p99=461
pg=true core=busy round=0 op=view n=80 p50=797 p95=1795 p99=4141
pg=true core=busy round=0 op=commit n=80 p50=727 p95=1657 p99=10182
pg=true core=busy round=0 op=cycle n=80 p50=1871 p95=3358 p99=12481
pg=true finished=busy round=0 cycles=80 delegated=8 elapsed_us=458873
pg=true core=legacy round=0 op=head n=80 p50=40 p95=102 p99=212
pg=true core=legacy round=0 op=load n=80 p50=304 p95=381 p99=503
pg=true core=legacy round=0 op=view n=80 p50=1151 p95=5577 p99=19650
pg=true core=legacy round=0 op=commit n=80 p50=1000 p95=1835 p99=24522
pg=true core=legacy round=0 op=cycle n=80 p50=2672 p95=18050 p99=44320
pg=true finished=legacy round=0 cycles=80 delegated=8 elapsed_us=1089175
pg=true core=paired_fork round=0 op=head n=80 p50=44 p95=92 p99=172
pg=true core=paired_fork round=0 op=load n=80 p50=285 p95=384 p99=425
pg=true core=paired_fork round=0 op=view n=80 p50=1128 p95=4347 p99=5801
pg=true core=paired_fork round=0 op=commit n=80 p50=828 p95=1379 p99=4202
pg=true core=paired_fork round=0 op=cycle n=80 p50=2340 p95=5565 p99=8258
pg=true finished=paired_fork round=0 cycles=80 delegated=8 elapsed_us=464641
pg=true core=paired_legacy round=0 op=head n=80 p50=44 p95=79 p99=771
pg=true core=paired_legacy round=0 op=load n=80 p50=291 p95=393 p99=23139
pg=true core=paired_legacy round=0 op=view n=80 p50=1027 p95=4335 p99=32521
pg=true core=paired_legacy round=0 op=commit n=80 p50=929 p95=6778 p99=20074
pg=true core=paired_legacy round=0 op=cycle n=80 p50=2442 p95=22735 p99=48608
pg=true finished=paired_legacy round=0 cycles=80 delegated=8 elapsed_us=1134231
pg=true core=idle_after round=0 op=head n=80 p50=33 p95=55 p99=3388
pg=true core=idle_after round=0 op=load n=80 p50=219 p95=279 p99=365
pg=true core=idle_after round=0 op=view n=80 p50=603 p95=972 p99=6998
pg=true core=idle_after round=0 op=commit n=80 p50=643 p95=972 p99=1507
pg=true core=idle_after round=0 op=cycle n=80 p50=1479 p95=2036 p99=12110
pg=true core=idle round=1 op=head n=80 p50=31 p95=36 p99=50
pg=true core=idle round=1 op=load n=80 p50=203 p95=275 p99=347
pg=true core=idle round=1 op=view n=80 p50=567 p95=777 p99=1714
pg=true core=idle round=1 op=commit n=80 p50=616 p95=831 p99=1051
pg=true core=idle round=1 op=cycle n=80 p50=1424 p95=1796 p99=2672
pg=true core=legacy round=1 op=head n=80 p50=36 p95=66 p99=185
pg=true core=legacy round=1 op=load n=80 p50=250 p95=326 p99=1414
pg=true core=legacy round=1 op=view n=80 p50=784 p95=1067 p99=19010
pg=true core=legacy round=1 op=commit n=80 p50=817 p95=1476 p99=47380
pg=true core=legacy round=1 op=cycle n=80 p50=1929 p95=2560 p99=66630
pg=true finished=legacy round=1 cycles=80 delegated=8 elapsed_us=1026797
pg=true core=busy round=1 op=head n=80 p50=43 p95=69 p99=162
pg=true core=busy round=1 op=load n=80 p50=282 p95=372 p99=992
pg=true core=busy round=1 op=view n=80 p50=906 p95=4256 p99=10855
pg=true core=busy round=1 op=commit n=80 p50=864 p95=2125 p99=7384
pg=true core=busy round=1 op=cycle n=80 p50=2168 p95=5842 p99=12902
pg=true finished=busy round=1 cycles=80 delegated=8 elapsed_us=451128
pg=true core=paired_legacy round=1 op=head n=80 p50=37 p95=70 p99=138
pg=true core=paired_legacy round=1 op=load n=80 p50=292 p95=384 p99=6845
pg=true core=paired_legacy round=1 op=view n=80 p50=936 p95=8560 p99=32843
pg=true core=paired_legacy round=1 op=commit n=80 p50=788 p95=1326 p99=47600
pg=true core=paired_legacy round=1 op=cycle n=80 p50=2095 p95=10127 p99=48943
pg=true finished=paired_legacy round=1 cycles=80 delegated=8 elapsed_us=1141937
pg=true core=paired_fork round=1 op=head n=80 p50=40 p95=60 p99=155
pg=true core=paired_fork round=1 op=load n=80 p50=273 p95=347 p99=402
pg=true core=paired_fork round=1 op=view n=80 p50=897 p95=4001 p99=8141
pg=true core=paired_fork round=1 op=commit n=80 p50=781 p95=1200 p99=4404
pg=true core=paired_fork round=1 op=cycle n=80 p50=2050 p95=5196 p99=9509
pg=true finished=paired_fork round=1 cycles=80 delegated=8 elapsed_us=454178
pg=true core=idle_after round=1 op=head n=80 p50=34 p95=57 p99=86
pg=true core=idle_after round=1 op=load n=80 p50=242 p95=323 p99=4040
pg=true core=idle_after round=1 op=view n=80 p50=694 p95=3585 p99=8061
pg=true core=idle_after round=1 op=commit n=80 p50=716 p95=1197 p99=2177
pg=true core=idle_after round=1 op=cycle n=80 p50=1655 p95=4721 p99=13562
pg=true core=idle round=2 op=head n=80 p50=33 p95=48 p99=142
pg=true core=idle round=2 op=load n=80 p50=242 p95=301 p99=354
pg=true core=idle round=2 op=view n=80 p50=657 p95=3207 p99=3818
pg=true core=idle round=2 op=commit n=80 p50=719 p95=990 p99=2028
pg=true core=idle round=2 op=cycle n=80 p50=1690 p95=4092 p99=5097
pg=true core=busy round=2 op=head n=80 p50=38 p95=61 p99=175
pg=true core=busy round=2 op=load n=80 p50=253 p95=327 p99=444
pg=true core=busy round=2 op=view n=80 p50=748 p95=1097 p99=2124
pg=true core=busy round=2 op=commit n=80 p50=728 p95=1403 p99=4198
pg=true core=busy round=2 op=cycle n=80 p50=1786 p95=2695 p99=6516
pg=true finished=busy round=2 cycles=80 delegated=8 elapsed_us=430595
pg=true core=legacy round=2 op=head n=80 p50=41 p95=139 p99=167
pg=true core=legacy round=2 op=load n=80 p50=282 p95=413 p99=966
pg=true core=legacy round=2 op=view n=80 p50=1051 p95=5980 p99=48171
pg=true core=legacy round=2 op=commit n=80 p50=985 p95=2593 p99=25709
pg=true core=legacy round=2 op=cycle n=80 p50=2565 p95=14986 p99=50862
pg=true finished=legacy round=2 cycles=80 delegated=8 elapsed_us=1039975
pg=true core=paired_fork round=2 op=head n=80 p50=45 p95=86 p99=218
pg=true core=paired_fork round=2 op=load n=80 p50=285 p95=397 p99=533
pg=true core=paired_fork round=2 op=view n=80 p50=955 p95=4347 p99=6223
pg=true core=paired_fork round=2 op=commit n=80 p50=864 p95=1259 p99=2456
pg=true core=paired_fork round=2 op=cycle n=80 p50=2297 p95=5680 p99=7600
pg=true finished=paired_fork round=2 cycles=80 delegated=8 elapsed_us=452828
pg=true core=paired_legacy round=2 op=head n=80 p50=37 p95=111 p99=152
pg=true core=paired_legacy round=2 op=load n=80 p50=289 p95=419 p99=539
pg=true core=paired_legacy round=2 op=view n=80 p50=839 p95=9774 p99=25211
pg=true core=paired_legacy round=2 op=commit n=80 p50=893 p95=1937 p99=47273
pg=true core=paired_legacy round=2 op=cycle n=80 p50=2136 p95=21429 p99=48659
pg=true finished=paired_legacy round=2 cycles=80 delegated=8 elapsed_us=1154361
pg=true core=idle_after round=2 op=head n=80 p50=34 p95=48 p99=151
pg=true core=idle_after round=2 op=load n=80 p50=238 p95=331 p99=430
pg=true core=idle_after round=2 op=view n=80 p50=703 p95=1589 p99=8530
pg=true core=idle_after round=2 op=commit n=80 p50=716 p95=1748 p99=2801
pg=true core=idle_after round=2 op=cycle n=80 p50=1687 p95=3175 p99=11722
pg=false core=disabled round=0 op=head n=80 p50=24 p95=27 p99=31
pg=false core=disabled round=0 op=load n=80 p50=251 p95=312 p99=327
pg=false core=disabled round=0 op=view n=80 p50=1294 p95=1397 p99=4691
pg=false core=disabled round=0 op=commit n=80 p50=606 p95=696 p99=1654
pg=false core=disabled round=0 op=cycle n=80 p50=2189 p95=2353 p99=5831
pg=false core=disabled round=1 op=head n=80 p50=24 p95=27 p99=28
pg=false core=disabled round=1 op=load n=80 p50=249 p95=311 p99=331
pg=false core=disabled round=1 op=view n=80 p50=1284 p95=1384 p99=4815
pg=false core=disabled round=1 op=commit n=80 p50=614 p95=785 p99=1124
pg=false core=disabled round=1 op=cycle n=80 p50=2188 p95=2348 p99=5901
pg=false core=disabled round=2 op=head n=80 p50=24 p95=27 p99=28
pg=false core=disabled round=2 op=load n=80 p50=252 p95=298 p99=351
pg=false core=disabled round=2 op=view n=80 p50=1257 p95=1345 p99=4509
pg=false core=disabled round=2 op=commit n=80 p50=619 p95=698 p99=1206
pg=false core=disabled round=2 op=cycle n=80 p50=2167 p95=2288 p99=5443
pg=false core=enabled round=0 op=head n=80 p50=24 p95=27 p99=28
pg=false core=enabled round=0 op=load n=80 p50=269 p95=327 p99=367
pg=false core=enabled round=0 op=view n=80 p50=1307 p95=1616 p99=5034
pg=false core=enabled round=0 op=commit n=80 p50=636 p95=1291 p99=2478
pg=false core=enabled round=0 op=cycle n=80 p50=2249 p95=4298 p99=6278
pg=false core=enabled round=1 op=head n=80 p50=25 p95=30 p99=124
pg=false core=enabled round=1 op=load n=80 p50=253 p95=301 p99=330
pg=false core=enabled round=1 op=view n=80 p50=1330 p95=1528 p99=4938
pg=false core=enabled round=1 op=commit n=80 p50=669 p95=1364 p99=2327
pg=false core=enabled round=1 op=cycle n=80 p50=2301 p95=3849 p99=5884
pg=false core=enabled round=2 op=head n=80 p50=25 p95=29 p99=50
pg=false core=enabled round=2 op=load n=80 p50=258 p95=322 p99=364
pg=false core=enabled round=2 op=view n=80 p50=1343 p95=1623 p99=1928
pg=false core=enabled round=2 op=commit n=80 p50=687 p95=2197 p99=2411
pg=false core=enabled round=2 op=cycle n=80 p50=2312 p95=3823 p99=4675
pg=false capture samples=5 p50=358662us p95=366501us
pg=false capture_tx samples=5 p50=1188us p95=2566us
pg=false n=1 private=3322 records=6 db_physical_delta=118784 dir_delta=94304
pg=false n=10 private=33221 records=60 db_physical_delta=2793472 dir_delta=2801760
pg=false n=100 private=332292 records=600 db_physical_delta=9121792 dir_delta=9097312
pg=false admission samples=100 p50=14710us p95=24419us
pg=false first_audit_page samples=100 p50=1076us p95=2052us
pg=false writable=1 private=2268861 records=262 db_physical_delta=2772992 dir_delta=2560000
pg=false writable=10 private=4978585 records=1588 db_physical_delta=7733248 dir_delta=7544832
pg=false writable=100 private=31535611 records=14806 db_physical_delta=56446976 dir_delta=56205312
pg=false normal_admit samples=100 p50=73449us p95=82126us
pg=false normal_tx samples=100 p50=17114us p95=24074us
pg=false normal_read samples=100 p50=15754us p95=17444us
pg=false normal_write_checkpoint samples=100 p50=150858us p95=157934us
pg=false normal_audit samples=100 p50=148260us p95=154301us
pg=false core=idle round=0 op=head n=80 p50=26 p95=31 p99=92
pg=false core=idle round=0 op=load n=80 p50=251 p95=332 p99=353
pg=false core=idle round=0 op=view n=80 p50=1445 p95=1688 p99=6628
pg=false core=idle round=0 op=commit n=80 p50=911 p95=1136 p99=9890
pg=false core=idle round=0 op=cycle n=80 p50=2665 p95=3301 p99=16958
pg=false core=busy round=0 op=head n=80 p50=39 p95=123 p99=221
pg=false core=busy round=0 op=load n=80 p50=346 p95=663 p99=999
pg=false core=busy round=0 op=view n=80 p50=2802 p95=10237 p99=24674
pg=false core=busy round=0 op=commit n=80 p50=2291 p95=26555 p99=44238
pg=false core=busy round=0 op=cycle n=80 p50=7069 p95=32161 p99=49180
pg=false finished=busy round=0 cycles=80 delegated=8 elapsed_us=829749
pg=false core=legacy round=0 op=head n=80 p50=35 p95=107 p99=164
pg=false core=legacy round=0 op=load n=80 p50=324 p95=606 p99=1304
pg=false core=legacy round=0 op=view n=80 p50=2231 p95=11945 p99=16946
pg=false core=legacy round=0 op=commit n=80 p50=2388 p95=81096 p99=283949
pg=false core=legacy round=0 op=cycle n=80 p50=5646 p95=89288 p99=286927
pg=false finished=legacy round=0 cycles=80 delegated=8 elapsed_us=1580494
pg=false core=paired_fork round=0 op=head n=80 p50=44 p95=94 p99=539
pg=false core=paired_fork round=0 op=load n=80 p50=345 p95=864 p99=1334
pg=false core=paired_fork round=0 op=view n=80 p50=2255 p95=7608 p99=11455
pg=false core=paired_fork round=0 op=commit n=80 p50=3609 p95=25415 p99=55772
pg=false core=paired_fork round=0 op=cycle n=80 p50=6942 p95=28802 p99=58435
pg=false finished=paired_fork round=0 cycles=80 delegated=8 elapsed_us=978651
pg=false core=paired_legacy round=0 op=head n=80 p50=38 p95=88 p99=696
pg=false core=paired_legacy round=0 op=load n=80 p50=362 p95=810 p99=1500
pg=false core=paired_legacy round=0 op=view n=80 p50=2864 p95=13464 p99=34479
pg=false core=paired_legacy round=0 op=commit n=80 p50=4493 p95=83230 p99=134495
pg=false core=paired_legacy round=0 op=cycle n=80 p50=9259 p95=85572 p99=139777
pg=false finished=paired_legacy round=0 cycles=80 delegated=8 elapsed_us=1652484
pg=false core=idle_after round=0 op=head n=80 p50=73 p95=86 p99=141
pg=false core=idle_after round=0 op=load n=80 p50=311 p95=421 p99=744
pg=false core=idle_after round=0 op=view n=80 p50=1730 p95=4448 p99=8345
pg=false core=idle_after round=0 op=commit n=80 p50=3314 p95=5872 p99=12014
pg=false core=idle_after round=0 op=cycle n=80 p50=5468 p95=9961 p99=15141
pg=false core=idle round=1 op=head n=80 p50=31 p95=86 p99=181
pg=false core=idle round=1 op=load n=80 p50=280 p95=365 p99=432
pg=false core=idle round=1 op=view n=80 p50=1755 p95=2418 p99=4408
pg=false core=idle round=1 op=commit n=80 p50=3223 p95=5673 p99=9277
pg=false core=idle round=1 op=cycle n=80 p50=5212 p95=8400 p99=11556
pg=false core=legacy round=1 op=head n=80 p50=34 p95=124 p99=670
pg=false core=legacy round=1 op=load n=80 p50=359 p95=637 p99=1251
pg=false core=legacy round=1 op=view n=80 p50=1959 p95=4921 p99=10583
pg=false core=legacy round=1 op=commit n=80 p50=4532 p95=16045 p99=705342
pg=false core=legacy round=1 op=cycle n=80 p50=7027 p95=25092 p99=707692
pg=false finished=legacy round=1 cycles=80 delegated=8 elapsed_us=1870032
pg=false core=busy round=1 op=head n=80 p50=36 p95=79 p99=144
pg=false core=busy round=1 op=load n=80 p50=346 p95=622 p99=1035
pg=false core=busy round=1 op=view n=80 p50=2380 p95=12586 p99=34526
pg=false core=busy round=1 op=commit n=80 p50=5410 p95=53319 p99=144103
pg=false core=busy round=1 op=cycle n=80 p50=8991 p95=66938 p99=147030
pg=false finished=busy round=1 cycles=80 delegated=8 elapsed_us=1467618
pg=false core=paired_legacy round=1 op=head n=80 p50=34 p95=91 p99=146
pg=false core=paired_legacy round=1 op=load n=80 p50=343 p95=679 p99=851
pg=false core=paired_legacy round=1 op=view n=80 p50=2015 p95=5905 p99=9510
pg=false core=paired_legacy round=1 op=commit n=80 p50=5699 p95=28104 p99=100632
pg=false core=paired_legacy round=1 op=cycle n=80 p50=8679 p95=30935 p99=103108
pg=false finished=paired_legacy round=1 cycles=80 delegated=8 elapsed_us=1870550
pg=false core=paired_fork round=1 op=head n=80 p50=39 p95=102 p99=438
pg=false core=paired_fork round=1 op=load n=80 p50=375 p95=960 p99=4192
pg=false core=paired_fork round=1 op=view n=80 p50=2095 p95=7615 p99=14679
pg=false core=paired_fork round=1 op=commit n=80 p50=6291 p95=33672 p99=207431
pg=false core=paired_fork round=1 op=cycle n=80 p50=9322 p95=36240 p99=213410
pg=false finished=paired_fork round=1 cycles=80 delegated=8 elapsed_us=1651983
pg=false core=idle_after round=1 op=head n=80 p50=75 p95=98 p99=115
pg=false core=idle_after round=1 op=load n=80 p50=319 p95=430 p99=852
pg=false core=idle_after round=1 op=view n=80 p50=1857 p95=3968 p99=10149
pg=false core=idle_after round=1 op=commit n=80 p50=5796 p95=10300 p99=17566
pg=false core=idle_after round=1 op=cycle n=80 p50=8099 p95=13122 p99=22107
pg=false core=idle round=2 op=head n=80 p50=43 p95=86 p99=123
pg=false core=idle round=2 op=load n=80 p50=340 p95=546 p99=770
pg=false core=idle round=2 op=view n=80 p50=1941 p95=3130 p99=7731
pg=false core=idle round=2 op=commit n=80 p50=6448 p95=10495 p99=18393
pg=false core=idle round=2 op=cycle n=80 p50=8967 p95=13499 p99=21287
pg=false core=busy round=2 op=head n=80 p50=36 p95=102 p99=157
pg=false core=busy round=2 op=load n=80 p50=342 p95=527 p99=761
pg=false core=busy round=2 op=view n=80 p50=1934 p95=3938 p99=13548
pg=false core=busy round=2 op=commit n=80 p50=6006 p95=17848 p99=220483
pg=false core=busy round=2 op=cycle n=80 p50=8591 p95=22800 p99=222821
pg=false finished=busy round=2 cycles=80 delegated=8 elapsed_us=1513949
pg=false core=legacy round=2 op=head n=80 p50=39 p95=101 p99=158
pg=false core=legacy round=2 op=load n=80 p50=345 p95=671 p99=836
pg=false core=legacy round=2 op=view n=80 p50=2006 p95=6474 p99=9981
pg=false core=legacy round=2 op=commit n=80 p50=6451 p95=75242 p99=116908
pg=false core=legacy round=2 op=cycle n=80 p50=9086 p95=78574 p99=126802
pg=false finished=legacy round=2 cycles=80 delegated=8 elapsed_us=2298752
pg=false core=paired_fork round=2 op=head n=80 p50=38 p95=129 p99=327
pg=false core=paired_fork round=2 op=load n=80 p50=349 p95=727 p99=4945
pg=false core=paired_fork round=2 op=view n=80 p50=2076 p95=5245 p99=12541
pg=false core=paired_fork round=2 op=commit n=80 p50=7559 p95=33303 p99=143231
pg=false core=paired_fork round=2 op=cycle n=80 p50=10199 p95=36404 p99=145999
pg=false finished=paired_fork round=2 cycles=80 delegated=8 elapsed_us=1426175
pg=false core=paired_legacy round=2 op=head n=80 p50=36 p95=91 p99=146
pg=false core=paired_legacy round=2 op=load n=80 p50=354 p95=611 p99=783
pg=false core=paired_legacy round=2 op=view n=80 p50=2101 p95=6557 p99=74487
pg=false core=paired_legacy round=2 op=commit n=80 p50=8277 p95=81494 p99=155564
pg=false core=paired_legacy round=2 op=cycle n=80 p50=11064 p95=86951 p99=157700
pg=false finished=paired_legacy round=2 cycles=80 delegated=8 elapsed_us=2170648
pg=false core=idle_after round=2 op=head n=80 p50=42 p95=111 p99=131
pg=false core=idle_after round=2 op=load n=80 p50=351 p95=484 p99=926
pg=false core=idle_after round=2 op=view n=80 p50=1999 p95=3882 p99=6196
pg=false core=idle_after round=2 op=commit n=80 p50=8131 p95=12138 p99=53597
pg=false core=idle_after round=2 op=cycle n=80 p50=10547 p95=17380 p99=56223
```

</details>

<details><summary>SQLite 分库对照原始记录（µs、字节）</summary>

```text
fork_scaling pg=false core=control round=0 op=head n=80 p50=24 p95=28 p99=33
fork_scaling pg=false core=control round=0 op=load n=80 p50=267 p95=327 p99=372
fork_scaling pg=false core=control round=0 op=view n=80 p50=1339 p95=1633 p99=1872
fork_scaling pg=false core=control round=0 op=commit n=80 p50=762 p95=1974 p99=2743
fork_scaling pg=false core=control round=0 op=cycle n=80 p50=2411 p95=3693 p99=4578
isolated load=control round=1 delegates=0 elapsed_us=0 private=0 db_physical_delta=0
fork_scaling pg=false core=control round=1 op=head n=80 p50=24 p95=28 p99=35
fork_scaling pg=false core=control round=1 op=load n=80 p50=251 p95=335 p99=380
fork_scaling pg=false core=control round=1 op=view n=80 p50=1332 p95=1507 p99=1805
fork_scaling pg=false core=control round=1 op=commit n=80 p50=753 p95=1629 p99=3157
fork_scaling pg=false core=control round=1 op=cycle n=80 p50=2363 p95=3216 p99=4831
isolated load=control round=2 delegates=0 elapsed_us=0 private=0 db_physical_delta=299008
fork_scaling pg=false core=control round=2 op=head n=80 p50=24 p95=33 p99=64
fork_scaling pg=false core=control round=2 op=load n=80 p50=272 p95=348 p99=398
fork_scaling pg=false core=control round=2 op=view n=80 p50=1409 p95=1865 p99=2021
fork_scaling pg=false core=control round=2 op=commit n=80 p50=805 p95=2336 p99=2570
fork_scaling pg=false core=control round=2 op=cycle n=80 p50=2541 p95=4218 p99=4893
isolated load=control round=3 delegates=0 elapsed_us=0 private=0 db_physical_delta=581632
fork_scaling pg=false core=control round=3 op=head n=80 p50=24 p95=30 p99=55
fork_scaling pg=false core=control round=3 op=load n=80 p50=265 p95=336 p99=389
fork_scaling pg=false core=control round=3 op=view n=80 p50=1429 p95=1901 p99=2079
fork_scaling pg=false core=control round=3 op=commit n=80 p50=805 p95=2349 p99=2483
fork_scaling pg=false core=control round=3 op=cycle n=80 p50=2527 p95=4315 p99=4896
fork_scaling pg=false core=isolated_legacy round=0 op=head n=80 p50=25 p95=34 p99=112
fork_scaling pg=false core=isolated_legacy round=0 op=load n=80 p50=263 p95=316 p99=398
fork_scaling pg=false core=isolated_legacy round=0 op=view n=80 p50=1426 p95=1730 p99=2083
fork_scaling pg=false core=isolated_legacy round=0 op=commit n=80 p50=933 p95=2003 p99=2491
fork_scaling pg=false core=isolated_legacy round=0 op=cycle n=80 p50=2652 p95=3690 p99=4503
isolated load=isolated_legacy round=1 delegates=16 elapsed_us=2820591 private=0 db_physical_delta=95412224
fork_scaling pg=false core=isolated_legacy round=1 op=head n=80 p50=28 p95=51 p99=90
fork_scaling pg=false core=isolated_legacy round=1 op=load n=80 p50=292 p95=376 p99=3470
fork_scaling pg=false core=isolated_legacy round=1 op=view n=80 p50=1761 p95=2805 p99=5511
fork_scaling pg=false core=isolated_legacy round=1 op=commit n=80 p50=3061 p95=5049 p99=15116
fork_scaling pg=false core=isolated_legacy round=1 op=cycle n=80 p50=5360 p95=8706 p99=17937
isolated load=isolated_legacy round=2 delegates=32 elapsed_us=2834873 private=0 db_physical_delta=193462272
fork_scaling pg=false core=isolated_legacy round=2 op=head n=80 p50=40 p95=91 p99=168
fork_scaling pg=false core=isolated_legacy round=2 op=load n=80 p50=348 p95=488 p99=598
fork_scaling pg=false core=isolated_legacy round=2 op=view n=80 p50=2000 p95=6213 p99=25843
fork_scaling pg=false core=isolated_legacy round=2 op=commit n=80 p50=5742 p95=8653 p99=18876
fork_scaling pg=false core=isolated_legacy round=2 op=cycle n=80 p50=8679 p95=12817 p99=34841
isolated load=isolated_legacy round=3 delegates=48 elapsed_us=2687706 private=0 db_physical_delta=289353728
fork_scaling pg=false core=isolated_legacy round=3 op=head n=80 p50=42 p95=94 p99=130
fork_scaling pg=false core=isolated_legacy round=3 op=load n=80 p50=327 p95=538 p99=690
fork_scaling pg=false core=isolated_legacy round=3 op=view n=80 p50=1910 p95=3573 p99=9735
fork_scaling pg=false core=isolated_legacy round=3 op=commit n=80 p50=7426 p95=11211 p99=19380
fork_scaling pg=false core=isolated_legacy round=3 op=cycle n=80 p50=9861 p95=14296 p99=23617
fork_scaling pg=false core=isolated_fork round=0 op=head n=80 p50=24 p95=28 p99=32
fork_scaling pg=false core=isolated_fork round=0 op=load n=80 p50=266 p95=348 p99=450
fork_scaling pg=false core=isolated_fork round=0 op=view n=80 p50=1355 p95=1540 p99=1945
fork_scaling pg=false core=isolated_fork round=0 op=commit n=80 p50=772 p95=1978 p99=2405
fork_scaling pg=false core=isolated_fork round=0 op=cycle n=80 p50=2424 p95=3906 p99=4350
isolated load=isolated_fork round=1 delegates=16 elapsed_us=1912493 private=2255131 db_physical_delta=5492736
fork_scaling pg=false core=isolated_fork round=1 op=head n=80 p50=38 p95=62 p99=195
fork_scaling pg=false core=isolated_fork round=1 op=load n=80 p50=270 p95=377 p99=735
fork_scaling pg=false core=isolated_fork round=1 op=view n=80 p50=1423 p95=5311 p99=7874
fork_scaling pg=false core=isolated_fork round=1 op=commit n=80 p50=828 p95=2541 p99=3212
fork_scaling pg=false core=isolated_fork round=1 op=cycle n=80 p50=2552 p95=6744 p99=9448
isolated load=isolated_fork round=2 delegates=32 elapsed_us=1589753 private=2368593 db_physical_delta=11026432
fork_scaling pg=false core=isolated_fork round=2 op=head n=80 p50=25 p95=34 p99=43
fork_scaling pg=false core=isolated_fork round=2 op=load n=80 p50=263 p95=341 p99=463
fork_scaling pg=false core=isolated_fork round=2 op=view n=80 p50=1445 p95=2825 p99=6280
fork_scaling pg=false core=isolated_fork round=2 op=commit n=80 p50=835 p95=2454 p99=6303
fork_scaling pg=false core=isolated_fork round=2 op=cycle n=80 p50=2586 p95=5448 p99=13090
isolated load=isolated_fork round=3 delegates=48 elapsed_us=1660618 private=2482055 db_physical_delta=14794752
fork_scaling pg=false core=isolated_fork round=3 op=head n=80 p50=26 p95=35 p99=89
fork_scaling pg=false core=isolated_fork round=3 op=load n=80 p50=266 p95=344 p99=941
fork_scaling pg=false core=isolated_fork round=3 op=view n=80 p50=1435 p95=1961 p99=15367
fork_scaling pg=false core=isolated_fork round=3 op=commit n=80 p50=844 p95=2539 p99=4956
fork_scaling pg=false core=isolated_fork round=3 op=cycle n=80 p50=2575 p95=5752 p99=17654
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
