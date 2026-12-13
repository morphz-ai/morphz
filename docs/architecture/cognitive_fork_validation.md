# 认知分叉：实现边界与复验记录

2026-12-14 · [设计与验收条件](cognitive_fork.md) · 分支起点 `906186e0`

## 可用入口

- 在有持久化 Context Store、已绑定主体、启用认知事务的 Runtime，用 `context_snapshot` 的 `{"op":"capabilities"}` 查询 `cognitive_fork/v1`，`{"op":"help"}` 获取示例。操作包括 `capture`、`list`、`release`、`audit`。同一调用身份重放不创建第二个快照；快照为有期限的引用清单，**不是一份模型请求**。请求一个 ID 不等于有权使用它。
- `delegate.initial_context` 选材、`execution.profile` 选环境。详见[调用示例](cognitive_fork.md#32-从同一快照派生)。只有后者时将旧范围编译为选择；只传前者、混传 `context_scope`、显式空值及不支持的能力均拒绝。普通委托不新增显式快照。工具返回 `queued` 只说明请求入队；`runtime/cognitive_branch_committed` 才证明初始状态与启动意图已提交。
- 父侧 `context_snapshot` 示例：`{"op":"audit","delegation_id":"delegation_…","collection":"sources","limit":20}`。分页集合包括 `mind`、`inbox`、`relations`、`sources`、`patch`、`execution`。选择与补丁分开记录；关系页能查自动裁剪，补丁页可查显式变更，正文换成摘要。来源映射只覆盖快照可见的来源。执行页的载荷摘要是发送意图，非上游收讫凭证；用量和价格不明时不做零值推断。TaskCosts 仍负责按绑定的任务根归集费用。
- `normal` 共享原授权允许的外界，不能用来证明持续盲测。`sealed` 仅允许本分支认知操作与结果返回。`independent` 只接受由宿主 `MorphzRuntime::pin_yao_project` 固定的 Yao 工程，配合 `fork_workspace` 读取、编译、测试、修改和返回补丁。可显式 `revoke_yao_project`。文件集仅含只读 `deps.lock`、`tests.json` 与私有可写 `main.yao`。编译器版本参与材料身份；执行纯 Int/Bool 表达式，不启动任意进程。网络仅允许关闭或已冻结材料；实时出口、任意宿主目录、Shell、Git、SSH、Edge 及通用 Rust 项目均未开放。**这不等于通用编程沙箱通过验收。**
- 目前只允许冻结可重建文本，不把附件句柄、外部授权或已分叉的材料桩冒充正文。无效引用、来源摘要变化、无法证明的执行环境和超过上限的分支拒绝构造。协议发现以当前 Runtime 工具表为准，不要向未声明这些参数的旧版发送分叉请求。

## 实现与保留

| 位置 | 职责 |
| --- | --- |
| [快照引擎](../../morphz/src/orchestrator/context/cognitive_snapshot.rs) / [Store](../../morphz/src/memory/cognitive_snapshot.rs) | 固定版本、水位、可见事务、实际 Inbox 成员、顺序与绑定代次；按已有锚点回放。观察首次引用时核算版本，后续选择时按需核验 |
| [构造器](../../morphz/src/orchestrator/context/cognitive_fork.rs) / [委托](../../morphz/src/tool/tasks_and_discovery.rs) | 先选择、再顺序补丁；切断隐藏来源；在子域重编号；预检；命令去重与交付 |
| [AST](../../morphz/src/context_db_fork.rs) / [分支索引](../../morphz/src/memory/fork_recall.rs) | 按固定基线物理序号保存区间。语义排序键可以相同，不能充当物理主键。首次修改时脱离，检查点按脱离版本重建 |
| [启动及审计](../../morphz/src/memory/cognitive_branch.rs) / [执行节点](../../morphz/src/memory/fork_workspace.rs) | 原子创建子上下文、会话、委托、选择、审计和持久化 Signal；提交后唤醒。工作区命令 CAS，结果不回写父 Mind |
| [请求](../../morphz/src/orchestrator/orchestrator/model_request.rs) / [适配](../../morphz/src/provider/protocol_client.rs) | 工具过滤、首轮 Full、路由校验、适配器最终请求摘要；不含 HTTP 凭据 |

单会话至多 64 个未过期句柄，期限 24 小时；主清单最多 16,384 个成员，另有来源映射上限，描述符总计不超过 8 MiB，单项不超过 4 KiB。普通推理不会周期性捕获。句柄释放后禁止新派生；已提交分支的清单仍由审计引用固定。宿主可通过 `end_branch_retention` 对已终态、会话已归档、无在途工作及新快照引用的受限分支按页清理；以委托 ID 与预期初始摘要作条件，重复至 `complete`。首批后不可再重建，最后一个使用者解除引用后回收共享块。原始事件、仍被引用的观察正文、审计与终态事实保留。清理派生表不等于删除历史，SQLite 可复用空页不等于文件缩小。

### 恢复和消息语义

显式捕获可复用。只传执行策略时，Runtime 给委托私有捕获的命令单独加前缀，提交时把其保留引用转交分支，释放自动句柄，不动父侧显式句柄。准备期间父 Activation 被取消或线程换代，事务会拒绝启动；已正常结束的父线程允许已发出的 detached 请求启动。父侧可用 `environment_digest` 对比策略和授权材料身份；它不是容器或主机镜像的独立证明。

提交后的唤醒通知允许按同一 Event ID 重发。恢复优先使用已提交的助手决定或工具回执。分叉在请求被准许发送时按 Context 和 Activation 建立持久化记录，不因旧 Attempt 的回执解锁。未确认的传输、失去请求结果或重启遇到未结记录，保守停止并记录 `FORK_OUTCOME_UNKNOWN`，不替用户重新采样；即使请求可能尚未真正离开本机也如此。明确的 HTTP 错误仍按适用的 Provider 策略处理。该机制约束 Runtime 自身，不能约束第三方客户端内部的透明重试。

## 存储复验：独立工作树 59a7f2e4

在 macOS 临时 SQLite 库运行 release 二进制，非线上用户数据。256 个原始帧，128 个已退役，另有 1 个后继、253 条关系、98,304 字节观察，65 次后续修订，父 Mind v67。两次显式捕获后，100 支交替全选、排除一帧、替换一帧，每支执行一次本地修改及从检查点恢复。两组只改变未修改文字长度。下列数字是这一版存储实现的留档；后续加入的父侧来源映射与审计字段未计入此表。

| 输入 / 分支 | 共享 AST / 检索正文 B | 分支本地 AST / 事件 / 检查点 / 索引 B | 测试目录逻辑增量 B | 数据库在用页 B |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB / 1 | 1,131,091 / 1,185,329 | 792 / 2,125 / 3,375 / 13 | 4,874,240 | 12,537,856 |
| 1 MiB / 10 | 同上 | 11,385 / 21,250 / 39,381 / 13,213 | 5,058,560 | 12,894,208 |
| 1 MiB / 100 | 同上 | 117,315 / 212,500 / 399,441 / 145,213 | 9,998,336 | 17,793,024 |
| 2 MiB / 1 | 2,174,551 / 2,228,789 | 792 / 2,125 / 3,375 / 13 | 5,787,648 | 19,857,408 |
| 2 MiB / 10 | 同上 | 11,385 / 21,250 / 39,381 / 13,213 | 5,971,968 | 20,213,760 |
| 2 MiB / 100 | 同上 | 117,315 / 212,500 / 399,441 / 145,213 | 10,911,744 | 25,112,576 |

1 / 10 / 100 支下审计差异计量分别为 0 / 549 / 6,039 B；两组共享观察都是 98,304 B，倒排词键均为 98,048 B。目录 43,646 B。共享正文、词键、选择、局部记录和索引各自口径不同，不应相加当作数据库大小。目录逻辑增量包括测试数据库及 WAL、SHM 文件长度变化，不是精确设备写入量；在用页是包含父侧数据的全库页数扣减 freelist。每支没有增加一份完整基线，但第一次读写及恢复仍有重建和哈希 CPU 开销。

| 100 支 / 输入 | 捕获 / 重复捕获 ms（各一次） | 派生 p50 / p95 ms | 首读 | 首写 | 恢复 | 进程最大 RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,053,330 B | 80.66 / 79.33 | 247.94 / 267.07 | 15.41 / 17.40 | 47.62 / 51.68 | 53.70 / 56.70 | 190,857,216 B |
| 2,100,882 B | 137.03 / 137.06 | 429.48 / 445.06 | 28.88 / 33.15 | 82.26 / 89.18 | 90.90 / 99.06 | 280,379,392 B |

旧自包含 Seed 对照（256 帧、1,053,330 B、无额外历史/观察/修改）1 / 10 / 100 支目录增量分别 5,955,584 / 59,629,568 / 596,463,616 B。旧路径为历史写法对照，和压力组的操作量不同，不用两者之比推断线上节省比例或延时改善。

### 加入来源映射、授权代次和调度检查后（982aad1c）

| 输入 | 1 / 10 / 100 支目录增量 B | 100 支派生 p50 / p95 ms | 首读 | 首写 | 恢复 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,053,330 B | 4,927,488 / 5,120,000 / 10,260,480 | 252.38 / 273.64 | 15.90 / 20.74 | 48.49 / 55.69 | 54.79 / 58.27 |
| 2,100,882 B | 5,840,896 / 6,033,408 / 11,173,888 | 429.70 / 471.11 | 29.22 / 41.88 | 83.28 / 94.25 | 91.83 / 100.80 |

两组清单均为 53,593 B，审计差异 0 / 561 / 6,171 B；上表中分支本地的四类记录未变，100 支合计 874,469 B（不含数据库元数据、WAL、审计及共享基础）。不能把它当作全部写入量。1 MiB 首次 / 再次捕获分别 82.99 / 83.61 ms，2 MiB 分别 508.15 / 409.50 ms；本机同时有构建负载，单次用时不是延时保证。

单独的 1 MiB 单写者日志采样：20 次相同视图、不同命令身份捕获，清单字节数不变，p50 / p95 为 82.53 / 84.12 ms，累计观察到 195 个 4096 B 的 WAL 页帧。随后分别在 1 / 10 / 100 支阶段累计观察到 49 / 2,092 / 28,759 个页帧。采样在每组操作后显式做 RESTART 检查点，仅用于临时库；自动检查点可能使计数少于实际写入，不能等同于设备写入或目录增量。日志采样进程峰值 RSS 200,474,624 B，2 MiB 非采样轮为 300,220,416 B。

### 查询与迁移

8,192 行合成历史，在非空尾部读取；其他会话的过期句柄排在目标会话之前。SQLite 检查 `EXPLAIN QUERY PLAN` 的范围、排序和索引；PostgreSQL 16 用实际 `EXPLAIN (ANALYZE,BUFFERS)`，以下是 982aad1c 的一次记录，缓冲命中不含规划器。每行一次有界 SQL，不是整次委托的查询总量。

| SQL | 返回行 | PG 缓冲命中 | 访问键 |
| --- | ---: | ---: | --- |
| 清单尾页 | 9 | 6 | 清单摘要、集合、顺序 |
| 清单回收候选 | 128 | 3 | 清单摘要、集合、顺序 |
| 词项尾区间 | 4 | 3 | 共享版本、词、顺序 |
| 会话句柄过期 | 16 | 4 | 会话、释放位、到期时间、ID |
| Mind 重放步 | 1 | 3 | 事件序号限定区间 |

测试还检查共享节点点读及旧锚点。PG 查询测试在临时事务中填充并回滚；不在请求里建表或执行 ANALYZE。分支关键词页内最多 8 轮，每轮共享段最多覆盖 128 个序号，合计最多打开 128 个候选、8 MiB 原始内容，最多返回 100 个命中。多段都为空也可能有下一页；以 `next_cursor` 为准。后续游标使用分支共享段局部进度，不持有父侧排除项 ID。访问授权和版本均重验。时间检索沿用原事件路径。

SQLite / PostgreSQL 增量建表，旧自包含 Seed 仍按原格式读取。远程存储只允许识别出的直接前代结构升级，其余未知结构拒绝。先备份再升级所有读写方，未升级节点不要混用；开发过程的中间分支数据库不是迁移起点。回退先停止新派生，保留能读取现有分支数据的执行者；不可交由旧二进制读取新记录。

## 可复验的行为

测试分别在[Context Engine](../../morphz/src/orchestrator/context/tests/cognitive_fork.rs)、[存储](../../morphz/src/orchestrator/context/tests/fork_storage.rs)、[Runtime](../../morphz/src/runtime/tests/cognitive_fork.rs)、[PostgreSQL](../../morphz/tests/postgres_context_db_conformance.rs)和原有[委托回归](../../morphz/src/orchestrator/delegation_tests.rs)中。表内是被检查的断言，不把单项检查扩展为所有产品入口认证。

| 编号 | 检查点 |
| --- | --- |
| T1 | 只新增观察不改 Mind、退役、改帧、捕获后修改正文、PG 较小序号事务晚提交。旧清单不自动跟随新投影；同一定位正文被改写则拒绝 |
| T2 | 查找前序锚点，恢复旧版本、复用与分页；篡改、过期、部分清理重捕获、解绑再绑定不能重新获得权限。已有分支持有独立保留引用 |
| T3 | 在 A 首次模型调用中暂停、父侧写入带标记的纠正后继续；A 单独改 F。核对子侧后续请求、查询、关系和回滚；540 帧同版本分页、局部覆盖、驻留和排除项不重复返回。旧游标不能沿用到另一查询或版本 |
| T4 | 空集构造两帧、建边、断边、替换、移除、模拟观察；检查来源、顺序和保护。末项非法在纯构造阶段拒绝，另在 Signal 插入处故障注入核对整个事务回滚 |
| T5 | 同命令并发提交、异参冲突、提交前父侧取消或换代、提交后丢通知、冷启动双 Worker 争用、传输中断、旧回执、重复结算。按原线程结算，不以进度回复代替结果 |
| T6 | 直接调用、Plan、Job、消息、挂载、宿主保留名、嵌套委托、节点能力及撤销。固定初始请求被拒绝时，不用维护后的替代视图重试 |
| T7 | 旧三个范围、原有继承和模型授权、attached / detached、交付归属、重放及原有 Delta 组。不传新参数仍走既有协作语义；原生 Store 共享 Seed 和大观察；仅事件存储保留原自包含表示 |
| T8 | 分页核对选择、来源、裁边、变更、执行和消耗；Runtime 发送摘要与本地 HTTP 收件端重算比对，导出不复制实验正文，再验轨迹完整性；保留终止后明确不可重建 |

A–D 的共同任务是 `identical-K-matter`。在本机回环地址上使用真实 OpenAI Chat 协议适配器和脚本化 HTTP 服务，分别接收流式、非流式请求。按请求独立检查标记 E/F 的组合为 `11,10,01,00`，不含父侧任务、验收条件或快照 ID；普通分支保留授权内的原工具，密封分支只保留认知和返回工具。另用脚本化客户端请求 Delta，覆盖本地改帧、父侧纠正与多轮工程任务。请求了 Delta 不保证每一步选中 Delta，更不证明线上缓存命中率。

独立执行在同一个固定项目上启动两支，实际读取 `main.yao`，写入两种不同的修复，编译、测试、返回各自补丁；重启后还原私有修改，撤销后拒绝访问。这里只测试编译器允许的表达式；没有外部进程、临时目录、联网依赖或共享登录态。测试材料可比较，不意味着对任意仓库或所有硬件执行节点做了隔离认证。

连续三次构建普通 Context，快照、清单、观察版本、引用、基础索引及请求闸门计数为零。将当前 `delegate` 去掉两个新增属性作为对照，序列化这两项工具定义后从 974 B 增至 1,748 B；Runtime 启发式估算从 244 增至 437 token（不是某个供应商的计费 tokenizer）。工作区工具只在独立分支出现，补丁手册和清单不常驻。

## 复跑入口

从仓库根目录运行。下列命令依赖隔离的 PostgreSQL 16 测试实例（`MORPHZ_TEST_POSTGRES_URL`），会创建和清理各自的测试 schema。不要将变量指向产品数据库。`--include-ignored` 只配合下列过滤条件使用。查看 1 / 10 / 100 支的完整输出时用 `--nocapture`。每轮新建临时库，不使用用户数据。

```sh
cargo fmt -p morphz -- --check
cargo test --locked -p morphz --lib --features remote-store -- \
  cognitive_fork fork_storage:: delegation_tests:: memory::remote:: \
  mind_seed_inherits_cognition delegation_seed_copies trajectory::tests:: \
  delivery_tests:: structured_context_delta_ delegate_dedup_preserves_separate_model_and_effort_experiments \
  attached_delegation_preserves_the_exact_causal_return_route \
  model_recall_search_excludes_resident_content_without_principal_isolation \
  recall_event_query_keeps_the_existing_view_and_context_fences \
  context_db_periodic_snapshot_boundary_is_atomic_sparse_and_restartable \
  model_frame_recall_fails_closed_when_mind_changes_after_the_view \
  frame_retirement_uses_cognitive_ticks_and_successor_fast_path --include-ignored --nocapture
cargo test --locked -p morphz --features remote-store --test postgres_context_db_conformance -- postgres_
cargo test --locked -p morphz --lib --features remote-store -- activation_fencing:: activation_recovery_tests:: \
  automatic_reviewer approval_wait claim_thread_signal delegation_result_ delegated_input_ objective_delegation_ \
  --include-ignored --test-threads=3
MORPHZ_FORK_STORAGE_PROBE=1 MORPHZ_FORK_STRESS=1 cargo test --locked --release -p morphz --lib \
  --features remote-store -- cognitive_fork fork_storage:: delegation_tests:: --include-ignored --test-threads=1 --nocapture
```

最后一行是独立跑压力组的简写。完整 release 回归以第一条 `cargo test` 的过滤条件执行，带相同压力变量并限定 `--test-threads=1`。加 `MORPHZ_FORK_DOUBLE=1` 可复验正文翻倍，加 `MORPHZ_FORK_LOG_PROBE=1` 可在另一轮量日志；两者分别执行。旧 Seed 测量和新分叉的样本操作不同。以上不会验证付费上游、原应用或线上部署。

### 运行记录与限制

- Runtime 代码 `82b6eba1`：开发版专项 160/160，release 专项 160/160（含 1/10/100 支、真实双后端和原有 Delta 用例），PostgreSQL 一致性 10/10。租约接管、取消与审批恢复 49 项通过，默认忽略的 PostgreSQL 租约用例在专用库另跑通过。不同批次有重叠，不相加计数。
- 上述 release 复测 1 MiB 组，1 / 10 / 100 支目录增量 4,927,488 / 5,120,000 / 10,276,864 B。100 支的分支本地四项合计仍为 874,469 B，派生 p50 / p95 为 250.69 / 263.53 ms，首次读取 15.99 / 17.11 ms，首次修改 48.39 / 52.05 ms，恢复 54.69 / 56.66 ms。没有按分支重写每份完整基线。
- 后续 `b1cd6a2d` 仅新增测试。开发版 `cognitive_fork::` 26/26：在真实委托入口验证末项非法的补丁零子模型调用、零初始提交，另验超预算拒绝和受保护帧可排除不可改写。开发版以 `orchestrator::context::tests:: model_and_cache:: recall_service:: context_tools::tests:: recall_projection:: --include-ignored --test-threads=5` 跑 216/216。该两条新增用例没有计入上述 release 数据。格式、差异检查通过。
- 额外 PostgreSQL 产品读和并发测试 15 项：首次 13 项通过。Session IO fence 用例要求单独的新空库且变量名为 `MORPHZ_SESSION_IO_FENCE_TEST_POSTGRES_URL`，另建空库后通过。时间线文本次页首次用了通用分页索引而非指定部分索引（返回 0 行、过滤 0 行），单独复跑通过；该 SQL、两索引定义和测试与基线相同，保留计划选择波动记录。
- 曾在 A–D 用例观察到同一委托的第二次总线通知。原断言没有记录两个事件 ID，不能倒推当次通知是不是两个持久化结果。现在强制重派已提交回执，重复通知要求同 ID、同内容，另查持久回执数、父线程、Signal 及重复提交的返回值。未改变总线的重放语义。
- 仓库范围：开发过程中 `148daf1c` 的 `cargo test --locked -p morphz --lib --features remote-store` 为 2,333 通过、2 失败、36 忽略。两处均为 macOS 独立 Edge 额外包含 `browser`、主 CLI 和旧命令清单不同步（`cli.rs`、`edge_cli.rs`）。严格 `cargo clippy --locked -p morphz --features remote-store --lib --tests -- -D warnings` 报 `host_tools/browser.rs:71` 的 `collapsible_match`。上述文件与基线相同，未通过跳过用例或豁免告警处理。不是最新全仓通过声明。
