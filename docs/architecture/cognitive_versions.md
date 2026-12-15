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

目前仅接受活跃的单主体共享根会话（无父会话、无种子、无 Lane，SQLite 要求第一代挂载）。共享的是 Mind，不是其他会话的 Inbox。其他范围、超预算、权限变化、来源不全、历史未提交或验证失败一律不能用当前值替代。首次启用前的输入不补录。新建同 Context 的 B 并绑定主体不会改变 A 的绑定代次。A 失权、归档或策略变更会使 A 的旧点失效，恢复权限不自动恢复 A 旧点。对于共享 Mind，重放所需的其他会话事件必须仍可访问；共享原件被修改或删除时保守作废该 Context 的全部旧点。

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

## 回归

仅对专用测试实例设置 `MORPHZ_TEST_POSTGRES_URL`；PG 回归创建并清理自己的 schema。不要使用业务数据库。

```sh
cargo test --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1
cargo test --release --locked -p morphz --lib --features remote-store cognitive_versions -- --include-ignored --test-threads=1
python3 -B -m unittest discover -s scripts/tests -p test_runtime_postgres_ci.py
```

[运行时回归](../../morphz/src/runtime/tests/cognitive_versions.rs)覆盖旧库升级、未启用、重复输入、共享 Mind 修改前后正文、同根会话隔离、错误回执、归档和重新激活、重启、清单空间用尽以及错配。授权、重放与写入均在原生 Runtime 和测试数据库上执行，模型使用测试替身。
