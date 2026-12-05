# 六组 API 读取边界整改

范围：`api_review_results_2026_11_16.md` 中的 R1–R6。此文件记录已有接口的修复与验收，
不表示仓库内每一个内部读取方法都经过了此次运行验证。没有新增业务功能，没有更新运行中的应用。

## 查询、权限与续页契约

| 入口 | 读取边界与返回 | 权限及完整性 |
| --- | --- | --- |
| Context Activation 清单 | 数据库按 Context、可选 Session、活跃状态及 `(created_at,id)` seek；每页 1–100 | Operator；`activations/has_more/next_cursor`，不读取 Context 全部活跃行 |
| Session observation snapshot | 先选该 Session 的 Activation 页，再为每条取最新状态头；状态 payload 每条最多 16 KiB | Session 授权前后均校验；返回 `activation_ids/complete/has_more/next_cursor`，部分页不能证明未覆盖的尝试不存在 |
| 会话取消 | Session 主键点读；按 `(context_id,session_id,created_at,id)` 处理 open Thread；批次 64 | 不查询 Session 目录；单线程仍按精确 ID、修订号 CAS 控制；会话命令处理完匹配批次，不把第一批当全部 |
| 取消的关联执行 | 一条 Thread 的指定 generation 的 Activation 页；一条 Activation 的非终态 Job 定位页 | 保留持久取消、修订冲突、历史结果、未来线程及物理执行收尾；不展开其它 Session 或其它 generation 的生命周期历史 |
| Custom / ROM 清单 | 同一权威的元数据页，默认 32、上限 100；正文及作者状态仅按精确 key/revision 打开 | Operator；私有 Principal 范围绑定游标；Thread 冻结 manifest 不分页、不截断规则 |
| 附件暂存清单 | 原生数据库定位索引；按根目录身份、Principal、Session、可选 draft、到期排序 seek；默认 50、上限 100 | SDK 读前、读后授权；只读所选 manifest 和文件 stat，不恢复上传、不 hash/读附件正文 |
| Provider 配置 GET | 读取现有控制面快照；移除未完成 OAuth 账户清理调用 | 未完成记录保留供诊断；不删除账户、路由、凭据或写配置；可执行路由的资格检查保持原样 |
| 托管凭据元数据 | BTree keyset 页，默认 50、上限 100；查一个已知名称走点读 | Operator；打开页面不取密钥值、不做后端 health get、不枚举导入来源 |
| 凭据后端描述 / 导入发现 | 描述单独续页；导入只查明确指定后端；文件发现每次扫描最多 64 KiB，外加续点前的一个边界校验字节 | `available/writable=null, checked=false` 代表未探测；畸形游标为参数错误，来源变化为冲突，不冒充后端故障 |
| 近期凭据审计 | 文件尾部最多 256 KiB、固定最近 N 条；界面只有实际可见时才读 | 明示 `complete_history=false`；不是审计全集。损坏记录与超出尾读预算显式报错 |
| Rust Job 目录 | 原生元数据页，1–100；保留 Principal、Session/Thread/Target/status 等过滤及方向；不加载物理请求参数 | `items/has_more/next_cursor`；`request_loaded=false`。短错误为原有 header 预览，原始错误及参数仍按精确 Job 打开；目录保留工作者和有界进度引用 |
| Rust 租约目录 | 使用现有原生 inventory 页，1–200 | 完整权限不被改成空值或前缀；过大字段显式报错并保留原记录；原生权限判定继续使用授权点读/原有完整记录链 |
| Agent / Context / Session 元数据 | 所有相关原生创建/更新入口统一 title 200 字符；目录 SQL 保护旧大字段；输出页按 256 KiB 项目预算续读 | 历史超限对象按 ID 明确报错，原文点读仍在；超限 lookahead 不阻止其前面的合法页；不静默改写历史标题 |

页字节预算与数据库投影相互补充：返回的元数据项目有 256 KiB 页预算；SQL 先限定行数，
状态、历史标题/attention、租约大 JSON 与进度等字段另有单项保护。预算结束后的续点是最后
实际返回对象，不能跳过尚未返回的对象。游标只决定顺序，不授予访问权限。

### 两项需要明确的设计判断

1. 初审对 Custom 的“无界”表述不准确：生产 Store 原本就强制每个 Agent 最多 32 个 head，
   包括禁用项；单个 Custom 正文也有 8 KiB 限制。本轮修复的是目录分页、元数据与正文分离，
   没有降低或绕过模型 manifest 的完整性约束。
2. Thread family 是针对一个精确 Thread 的有界 BFS 关系快照，上限 64、已有 `has_more`。
   它不是完整后代目录。保留这个明确的快照契约及 SDK 测试，不在本轮增加全图下载或静默
   补全。搜索/事件目录与普通清单仍须使用各自游标。

## 暂存索引的数据所有权与升级

- manifest、已上传字节、offset、摘要和消费绑定继续是原有暂存数据。SQL 中只新增定位元数据，
  不复制附件正文或改成数据库 blob。
- 一个物理暂存根有原子创建、持久保存的随机身份；不把绝对路径当作机器身份。
  因此两台机器采用相同路径、共享 PostgreSQL 时不会混用定位目录；目录移动也保留身份。
- Runtime 启动服务之前完成一次旧 manifest 定位迁移；每次只物化一个最多 16 KiB 的 manifest，
  分批让出执行。完成标记持久化后，健康读和正常重启不再扫描暂存目录。
- 先登记定位，再发布 manifest。未知或中断的发布显式报告冲突，不能返回“没有暂存附件”。
  取消与过期清理在删除原文件之后移除定位；消费幂等性、原草稿和上传恢复保留。
- 过期维护是原有后台维护职责，现按到期索引分批处理，不依赖页面是否订阅。

## 实际查询计划及行为回归

两种生产数据库运行同一组对抗 fixture：75 条目标线程、10,000 条无关 open Thread、
10,000 条旧 generation Activation、10,000 条其它 Job、15,000 条无关 Event，以及
10,000 条其它主体的暂存定位。对默认页及续页、相同时间戳、权限范围、正文排除和完整性
边界分别断言；不是仅检查 SQL 中是否出现 `LIMIT`。

PostgreSQL 最初实际选择了全局 Event sequence 索引倒读，单次查头过滤了 5,002 条事件。
修复改为复合前缀范围 seek，并以 `LATERAL ... LIMIT 1` 固定已选 Event 的点读，防止
优化器改成整段 Session history 的 hash join。测试保留每个相关扫描节点的实际行数要求。

维护的回归入口：

- `morphz/src/memory/product_page/tests.rs` 及 SQLite/PostgreSQL 的 `product_read_pages_*`：
  实际 `EXPLAIN QUERY PLAN` / `EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON)`，页与范围断言。
- `runtime::tests::session_cancellation_uses_exact_session_pages_and_excludes_unrelated_corrupt_history`：
  通过真实 SDK 取消一条，再通过真实 Runtime 取消其余 74 条；无关损坏历史、其它线程与未来线程保留。
- `morphz/src/model_input/stage_catalog_tests.rs`：续页、offset、读取不恢复/不 hash、升级一次、
  重启、物理身份及中断发布。
- `morphz/src/secret_store/pages_tests.rs`：5,000 个已管理名称的 seek；默认目录零 value get /
  零发现；文件字节边界、来源变化、伪造行内游标、固定尾读及损坏诊断。
- `web::tests::provider_snapshot_is_read_only_for_unfinished_oauth_accounts`：配置字节及持久投影
  不因 GET 改变；只排除自然变化的采样时钟 `generated_at`。
- TypeScript SDK pagination 与 application Profile Client 回归：一页一请求、原游标、授权、
  私有范围、原始正文、不可替换命令 ID；Profile 仅用一项元数据探测接口支持，再精确读取两个已知 key。
- Dashboard `modelStream` / `jobPage` 回归与挂载生产 CredentialsPage 的隔离浏览器脚本：
  部分页不清空未覆盖状态、较旧修订不覆盖回执、已加载 Job 页保留；首屏、空但未完的导入页、
  healthy idle、审计可见性和迟到读取均检查真实请求次数。

## 本轮实际执行结果

以下均针对本轮最终源码，在隔离数据和专用临时 PostgreSQL 15 中执行；不是全仓全部测试或
GitHub CI 的通过声明。未放宽既有断言，没有以失败后重跑代替修复。

| 验证 | 结果 |
| --- | --- |
| Rust release 库测试构建，启用 `remote-store` | 通过 |
| Rust release `cargo check --all-targets`，启用 `remote-store` | 通过；包含 CLI、示例及集成测试调用方的类型检查 |
| `secret_store::` | 20 项通过；另有一个隔离子进程测试摘要，不能重复累计为额外用例 |
| `model_input::` | 15 项通过 |
| `cancel` 过滤器 | 46 项通过，包括真实 SDK 单线程取消、Session 批次、子执行、修订冲突与后台物理收尾 |
| `web::tests::` | 91 项通过；专用 PostgreSQL 已配置，两个物理执行节点的受控测试也实际运行 |
| 元数据字节页单元测试 | 1 项通过 |
| 既有 `runtime_directory_keyset_pages_*` | SQLite / PostgreSQL 各通过 1 项 |
| 新 `product_read_pages_*` | SQLite / PostgreSQL 各连续通过 3 遍，均执行实际查询计划及完整行为断言 |
| PostgreSQL 测试归属检查 | 新用例加入现有必跑清单；`test_runtime_postgres_ci.py` 通过，不让 `ignore` 变成永久漏测 |
| TypeScript SDK `npm test` | 25 项通过 |
| Dashboard `npm test` / `npm run lint` / `npm run build` | 302 项通过；lint 和构建通过。保留既有大 bundle 提示，没有调整告警阈值 |
| 挂载生产 CredentialsPage 的浏览器测试 | 通过；共 9 个预期请求，首屏 1 个元数据请求，healthy idle 零读取；删除回执不触发目录重拉，迟到页不恢复已删除记录 |
| application Profile 两文件定向测试 | SQLite / PostgreSQL 均运行，共 16 项通过；另 1 项需独立 Runtime 进程的显式 E2E 能力未启用，没有计作通过 |
| `cargo fmt --all -- --check` / `git diff --check` | 通过 |

Rust 命令统一使用 `--locked --release`、`--config profile.release.package.morphz.opt-level=1`、
`-p morphz --features remote-store`，并设置 `CARGO_BUILD_JOBS=1 CARGO_INCREMENTAL=0`；
先以 `cargo test ... --lib --no-run` 构建，再直接运行该测试产物的上述过滤器。PostgreSQL 的
两项原生测试使用 `--ignored --exact` 显式执行，未把默认跳过视为成功。

SDK 与 Dashboard 分别在 `sdk/typescript/`、`dashboard/` 执行其 npm 命令。Profile 定向命令为
`node --import tsx --test tests/profile-custom-client.test.ts tests/profile-agent-update.test.ts`，
传入专用临时数据库连接，不使用业务数据库。浏览器脚本为
`dashboard/tests/browser/credentials-demand.mjs`，使用本机 Edge 的无头模式与合成 transport；
实际渲染已检查，沿用现有面板、按钮、字体和分页样式。没有调用用户的凭据后端。

测试 PostgreSQL 与其临时数据在验证后清理。本轮不操作业务任务、不发送业务消息、不重新
选择模型、不推送或部署。隔离 fixture 的截图或测试通过，不等于原应用已部署或原用户任务
已人工验收；运行中的应用和 Runtime 保留原进程。
