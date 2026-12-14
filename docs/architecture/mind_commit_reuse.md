# Mind 提交：复用已验证的集合哈希

本次只优化原生 Mind 事务。不依赖 Cognitive Fork，不修改表、索引、快照格式、版本号、哈希算法或 SQL。没有把校验转移到后台。

- 在原有有界工作集内，将不可变 Mind 与从该状态算出的七个集合根一起保留。数据库返回的旧格式哈希只用于核对数据库的头记录。冷加载仍从实际内容算原生哈希并检查版本、身份和存储哈希；多进程模式仍核对数据库头。写冲突使缓存失效，成功提交后才发布新状态和新根。
- 修改时直接使用旧状态的原生哈希。按顺序比较新旧帧、关系、退役、退役中、保护、检查点、变更时钟；仅对发生变化的集合重新编码、计算哈希。复用以实际内容相等为准，不依赖修改清单或记录数量。新版本和七个根仍按原协议生成状态哈希。
- 数据库继续从物理变更独立验证提交。缺少一项的计划无法靠复用掩盖。回滚等整份替换走完整计算；恢复、审计仍可以全量复核。未经验证的状态不会直接提供可复用的旧根。

这不是常数时间算法。事务仍复制一次 Mind，集合比较和退役差集可能遍历历史。退役集合或变更时钟一旦发生变化，相关集合仍要全量计算；周期快照也保留原有成本。

## 2026-12-15 本机结果

严格事务只改一帧。表内为各轮 p50、p95 再取中位数，单位 ms。每轮跳过创建及两次预热，0 条组计 384 次，其他组计 14 次（其 p95 是该轮最大值）。这些是本机合成负载下的提交时间，不是线上端到端响应时间。

| 后端 | 退役条数 | 成对轮数 | p50 原 → 新 | p95 原 → 新 |
| --- | ---: | ---: | ---: | ---: |
| SQLite | 0 | 30 | 0.863 → 0.845 | 1.286 → 1.333 |
| PostgreSQL | 0 | 10 | 0.575 → 0.559 | 0.863 → 0.859 |
| SQLite | 1,000 | 4 | 6.361 → 1.178 | 6.795 → 2.474 |
| PostgreSQL | 1,000 | 4 | 6.910 → 0.965 | 9.067 → 1.414 |
| SQLite | 100,000 | 2 | 605.953 → 26.550 | 625.523 → 28.324 |
| PostgreSQL | 100,000 | 2 | 579.949 → 15.962 | 605.317 → 17.101 |

SQLite 空退役集的 p95，首批 10 轮新版偏高，追加 20 轮方向反转。合计 30 轮双方各快 15 轮，配对差值中位数 +9 微秒，无法据此断言尾延迟零变化。10 万条组的冷创建仍需约 1.3–1.4 秒。

各组同输入终态哈希一致。另从空库独立执行 200 笔 × 500 条退役：SQLite、PostgreSQL 两版全部 200 个版本号及提交前后哈希逐笔相同。末 20 批的每批 p50 分别为 SQLite 1,527 → 1,192 ms，PostgreSQL 1,009 → 719 ms。建库时两个后端并行，部分阶段有其他编译负载；此数据只作量级参考，不用于估算稳定收益。

## 复验

基线 `c2d4cf12` 与改动版使用同一份 `morphz/examples/mind_commit_benchmark.rs`，同一工作树按顺序编译，保留两个可执行文件。只使用一次性目录和单独的测试 PostgreSQL 数据库。不要把 URL 指向服务库。

```sh
cargo build --release --locked -p morphz --features remote-store --example mind_commit_benchmark
MZ_BACKEND=sqlite MZ_SIZE=big MZ_LAB=/tmp/mind-unique-a MZ_PROBE=seed target/release/examples/mind_commit_benchmark
MZ_BACKEND=sqlite MZ_SIZE=big MZ_LAB=/tmp/mind-unique-a MZ_PROBE=native target/release/examples/mind_commit_benchmark
```

- `seed` 要求目录尚不存在。用 `tiny`、`small` 或 `big` 生成有一条普通观察的空退役集、1,000 条、100,000 条。后两者每 500 条真实观察提交一次退役事务，检查数据库退役数、时钟数和全量哈希。PostgreSQL 传 `MZ_BACKEND=postgres` 并为每个测试数据库设置 `MORPHZ_TEST_POSTGRES_URL`，程序会新建固定名测试 schema。
- 对照时先复制尚未执行 `native` 的已关闭种子库（SQLite 用 `.backup`，PostgreSQL 用 `CREATE DATABASE … TEMPLATE …`，每个副本各有目录）。用原版和新版分别在独立副本上执行一次 `native`，交替先后顺序；不要在已修改的库上重复执行。固定三条工作线程，同一时刻只计时一个进程。输出 `native_rev` 是一次完整的严格版本事务，`native_head` / `native_event` 是分别计时的头记录与事件点查，`native_rehash` 是显式全量哈希。冷启动创建单列，不混入热修改。每次运行均核对终态哈希与退役集合、生命周期版本，跨版本比对最终哈希。

本次相关测试：182 项单元与 SQLite 测试、9 项 PostgreSQL 集成测试、1 项 PostgreSQL 语句预算测试。后两项必须设置隔离的 `MORPHZ_TEST_POSTGRES_URL`，否则测试代码会跳过数据库检查。

```sh
cargo test --locked -p morphz --lib --features remote-store -- context_store:: context_ast:: context_db_runtime:: context_db:: orchestrator::context::tests:: memory::sqlite::tests::objectives_and_projections:: --test-threads=4
cargo test --release --locked -p morphz --features remote-store --test postgres_context_db_conformance --test postgres_context_db_statement_budget -- --test-threads=2
```
