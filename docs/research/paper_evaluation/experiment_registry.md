# Morphz 论文实验总账

## 2026 年 12 月 29 日论文复测

[ME-07 三方对照](me07_letta_code_20261229/README.md)采用下午的 Morphz 布局复测、晚间的 Letta Code 0.34.128 独立复测及同日 OpenClaw + Mem0 记录。[ME-08 和 ME-09](full_20261229/README.md)沿用当日完整批次。

## 2026 年 8 月首轮记录

> 以下各节保留截至 2026-08-30 的首轮协议和成绩。
> 维护规则：任何状态、协议或结果变化都更新本表；不得删除已执行实验的历史记录。

## Runtime 基线

实验不再继承一个会随开发主线漂移的“默认 Runtime”。每个正式 Run 必须在启动前冻结并记录
精确源码 commit 与二进制 SHA-256：ME-07 使用组合 commit
`2249878536ce5f7a8d7449add2f5c8743395b69b`；当前论文 ME-08 使用
`d6e6d80053d95577811971e6048033374e4d6901`、二进制 SHA-256
`6e7df6e0491947e21f1ca39492c0d7a3732c7950736ba853568ac4dbbcd43037`；ME-09 r6 使用同一
Runtime commit 与同一二进制，因此可与该轮 ME-08 作逐题隔离/共享 Context 配对。ME-09 r4 使用
`dfd3307a494cf27bea62afd8f9b4822b18d33186`、实际部署二进制 SHA-256
`27c85faf224bbdb3980f6433e205d5e120a06ccd5497cfbf7f69e7d56a7bc34c`。ME-08 当前
Runtime 单臂补充刷新使用 `2b01310107f3d7819eedd5e07d2605ce46803ea8`、二进制 SHA-256
`e4a500e4ba7f2fae3284728bcdd338f4504884349da975886a8b78fc56ade77d`；该刷新不替换论文
冻结基线。ME-08 stable-schema Prefix Cache 同期 A/B 使用 Runtime
`89adf739454da52bce2b35b00fb9e8fa050c5557`：Control 二进制 SHA-256
`7cb92253d362a5898f10ff8d09499236d1dbfe3ebd29f3b9d0e25fbd7829ca54`，Treatment 二进制
SHA-256 `ce96ba70261803938bd01c2f1c665ad747bc0d603c51e8d3bd6f0575137ae92d`。该 A/B 是缓存发布
Gate 与候选基线证据，不静默替换论文冻结结果。已完成的
ME-06 与原始 ME-08 仍保留其历史
[`paper-eval-runtime-v4`](./runtime_baseline_v4.md) 基线
`5e4b0ffcd89245f19d84ec3569605ae27a44e02b`；历史 v3 继续对应
[`f875b93869282a14b738edec2f3a4069fd003600`](./runtime_baseline_v3.md)，历史 v2 对应
[`03a32f864a3c38026672b4076855137e0bbb5627`](./runtime_baseline_v2.md)，历史 v1 对应
[`cbfc540cedcdba8fba2dcbfbe6f37f1cc37d6df5`](./runtime_baseline_v1.md)。每个 Run 必须记录
实际 Runtime 与实验包 commit；后续修复不得静默改写既有基线或追改历史结果。

## 新实验统一运行约束

- 主模型：`gpt-5.6-sol`；reasoning effort：`max`；
- Provider transport：CLIProxyAPI 兼容的 OpenAI Responses 路由；精确物理模型必须
  校验为 `gpt-5.6-sol`，且 `fallback=false`；
- 授权模式：隔离实验节点使用 `full-access`，episode 中不得混入人工审批等待；
- 隔离：专用 Morphz 节点、专用数据库、专用 Context；不同 arm/run 使用独立可写
  状态，不读取共享 Context、产品数据库或历史 Session；只有协议明确把共享 Context 本身定义为
  处理变量时才可例外，并必须另列隔离控制（当前 ME-09 把单 Agent 的共享 Context 定义为处理变量）；
- `full-access` 不改变公开 Benchmark 自身的 sandbox、网络、数据和工具规则。

## 总览

| ID | 实验 | RQ | 优先级 | 当前证据 | 状态 | 当前协议 | 下一门槛 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ME-00 | 实验基础设施与校准 | 全部 | P0 | ME-01～ME-08 均已使用冻结协议、运行身份、原始结果、校验和与持久证据入口 | `infrastructure-complete / incorporated` | — | 后续实验继续沿用并维护；不再作为当前论文阻断项 |
| ME-01 | 核心机制拆解对比（结构化 Context 与结果回流消融） | RQ2 | P0 | `D` + Stage A `P`（15/15） | `pilot-complete / incorporated` | [`p1.1 candidate`](./me_01_structured_context_reentry_pilot_protocol_p1.md) | 天花板已记录，同类扩样关闭；p2 只作未来增强 |
| ME-02 | 表示形式拆解对比（等信息表示形式消融） | RQ1 | P0 | `F + P`（p1.1 18/18；三组各 6/6） | `pilot-complete / incorporated` | [`p1.1 frozen`](./me_02_equal_information_representation_protocol_p1.md) | 不重复容易样本；更长组合压力任务列为未来增强 |
| ME-03 | 非确定性认知求值特征 | RQ3 | P0 | `D + P`（非确定性合同 12/12；Context shift 6/6；确定性对照严格 11/12） | `pilot-complete / incorporated` | [`p1.1 frozen`](./me_03_bounded_open_context_intervention_protocol_p1.md) | 重叠合法集合软干预列为可选 p2 |
| ME-04 | Runtime 权威边界与故障注入 | RQ4 | P0 | `D`（8/8 cells） | `deterministic-gate-complete / incorporated` | [`p1 frozen`](./me_04_runtime_authority_fault_injection_protocol_p1.md) | 未来 Runtime 基线变化按回归策略重跑 |
| ME-05 | 九模型跨模型普适性 | RQ5 | P1 | 144/144 完整；严格 98/144；ME-03 语义诊断 104/108 | `pilot-complete / incorporated` | [`p1 result`](./artifacts/me05_nine_model_p1_20260826/RESULT.md) | 不重复简单样本；扩展只作未来增强 |
| ME-06 | 长期、多 Session、迁移与恢复 | RQ6 | P1 | 两臂均 3/3 fixture、24/24 状态字段、3/3 唯一行动；Morphz 真实执行 40 次 Context 事务，并覆盖跨 Session、版本冲突重读、重启恢复、隔离与因果审计 | `pilot-complete / incorporated` | [`p1.1 result`](./artifacts/me06_long_horizon_p11_20260826/RESULT.md) | 保留满分天花板与三个样本边界，不重复补跑 |
| ME-07 | STATE-Bench 上 Morphz/Letta/Mem0 公开 Agent 系统验证 | 外部效度/RQ5/RQ6 | P1 | 150 paired cells/450 terminal trials 全部闭合：Morphz 122/150（81.33%）、Letta 93/150（62.00%）、Mem0 96/150（64.00%）；Mind Frame trace Gate 150/150，通过 300 个训练事务形成 144 个活跃 Frame 与 395 条 Relation；30 条盲化人工校准包已冻结 | `formal-complete / trace-audit-complete / human-packet-ready / incorporated` | [`v2 frozen`](./me_07_state_bench_protocol_v2.md)；[`formal result`](./artifacts/me07_public_agent_systems_formal_one_run_20260827/README.md)；[`human packet`](./artifacts/me07_evaluator_human_validation_packet_20260827/README.md) | 两名独立人工评分是可选增强项；不得把系统级效果全部归因于 Mind Frame |
| ME-08 | Terminal-Bench 2.1 完整 89 题外部系统验证 | 外部效度 | P1 | 论文冻结结果仍为 Morphz 72/89 对 Codex 74/89。另有 stable-schema Prefix Cache 同期 A/B：冻结正式分 Control 72/89、Treatment 71/89；缓存命中率 29.88%→86.27%，未缓存输入减少 81.27%，完整性 Gate 全过。事后原 verifier 复评确认四个可恢复评审假阴性（含保留 AgentTimeout 工程异常、但截止前环境正确的 Treatment pipeline）；按 Harbor verifier 主指标的诊断分为 74/89 对 73/89 | `external-complete / incorporated; cache-gate-complete / verifier-recheck-complete / supplemental` | [`current Runtime full-89`](./artifacts/me08_current_runtime_d6e6d80_all89_20260828/RESULT.md)；[`prefix-cache A/B`](./artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/RESULT.md)；[`verifier recheck`](./artifacts/me08_prefix_cache_ab_89adf73_verifier_recheck_20260830/RESULT.md) | 论文与正式 raw reward 暂不改写；候选基线复核同时保留冻结分与 verifier-primary 事后诊断分，不得混称 |
| ME-09 | 单 Agent、八 Session、共享 Context 的 Terminal-Bench 迁移实验 | 外部效度/RQ6 | P2 | r6 同 Runtime、无 Harness 完整 89 题：共享 Context 70/89，对隔离 Context 72/89；共同通过 65、共同失败 12、仅共享 5、仅隔离 7；差 −2.25pp，95% CI `[−10.11,+5.62]`，精确配对 `p=0.774414`。E3 为 0，总逻辑 Token 为隔离控制的 3.127×；9 个超时异常中 8 个计零。r3/r4/r5 仍因 Harness 污染无效 | `external-complete / supplemental / excluded-from-current-paper` | [`proposal v1`](./me_09_shared_context_terminal_bench_proposal_v1.md)；[`r6 result`](./artifacts/me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828/RESULT.md)；[`r4 historical diagnostic`](./artifacts/me09_shared_context_full_r4_working_set_one_20260828/RESULT.md) | r6 已闭合并保留为有效补充实验；当前论文不追改。未来如扩展，须保留零 Harness 与同 Runtime 隔离控制，旧批次不得拼接或补算 |

## 依赖

```text
ME-00 ─┬─> ME-01 ─> ME-05 ─┬─> ME-06
       ├─> ME-02 ───────────┤
       ├─> ME-03 ───────────┤
       ├─> ME-04 ───────────┘
       ├─> ME-07 (STATE-Bench；Letta 与更新评测器 Gate)
       └─> ME-08 ─> ME-09 (r6 无 Harness 补充实验已闭合；不进入当前论文)
```

ME-05 使用 ME-01/02/03 中冻结的核心子集，不重新设计任务；ME-06 只有在核心状态机制及评分器稳定后才扩成长运行。

## 已有材料映射

| 既有材料 | 对应实验 | 证据标签 | 处理方式 |
| --- | --- | --- | --- |
| `morphz_semantic_sexpr_vm_ablation_*` | ME-02 | F | 保留历史结果；正式实验等信息、多模型、更多配对样本重跑 |
| `morphz_bind_if_operator_eval_v1.md` | ME-01/ME-02 | F | 作为 Observation 进入绑定/分支的微基准 |
| `morphz_context_pressure_eval.md` | ME-05/ME-06 | F | 作为容量与跨模型可行性，不当作核心对照 |
| `morphz_context_long_run_eval.md` | ME-06 | F | 提炼任务与失败模式，冻结新协议后重跑 |
| `morphz_concurrent_objective_coordination_*` | ME-04/ME-06 | F | 并发、恢复案例和后续故障 fixture 来源 |
| `morphz_reality_contract_v1_validation.md` | ME-01/ME-04 | F/D | 提炼来源、时序和权威冲突评分项 |
| Rust/CLI/集成测试 | ME-04 | D | 建立“主张—测试—commit”覆盖矩阵 |
| Harbor、Terminal-Bench、π-Bench adapter | ME-08 / 通用能力 | F/P | Terminal-Bench 前 40 题四臂结果登记为外部系统能力 Pilot；不替代机制消融或专门记忆验证 |

## 状态更新记录

### 2026-08-30

- ME-08 stable-schema Prefix Cache 同期 A/B 完整闭合：两臂各 89 个唯一 Terminal-Bench 2.1
  任务、每题一次、并发 8+8、零重试、无 Harness，178/178 SQLite/Context/Session/轨迹与
  integrity Gate 全部通过。Control `implicit-prefix` 为 72/89（80.90%），Treatment
  `experimental-structured-deltas` 为 71/89（79.78%）；共同通过 66、共同失败 12、仅 Control 6、
  仅 Treatment 5，差 −1.12pp，双侧精确 McNemar `p=1.0`，没有明确正确率回退；
- Provider 精确字段审计显示整批输入缓存命中率从 29.88% 提高到 86.27%，未缓存输入从
  46,285,487 降至 8,669,562（−81.27%）。sequence 4+ 为 27.66% 对 88.08%，21 次以上
  请求的长任务为 26.93% 对 89.56%。Treatment 输出与推理 Token 更多，故输入+输出只减少
  3.57%，墙钟反而增加 6.55%；缓存命中改善不等于端到端时延必然改善；
- Control 的三个缺失 reward 均为 VerifierTimeout；Treatment 有一个 AgentTimeout 与一个
  VerifierTimeout，均按官方 0 保留。两臂各两次 `server_unavailable` 均探针成功并恢复，
  quota、Runtime boundary failure、Harness binding 均为 0。发布 Gate 判定通过，建议作为新候选
  基线送论文任务复核，但本次不修改双语论文。冻结证据见
  [`artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/RESULT.md`](./artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/RESULT.md)。
- 缺失 reward 的零模型事后复评使用原 task digest、原官方测试与源 Morphz DB 中的最终
  `write/edit` 内容，逐文件核对 SHA-256，并把 verifier 上限从 900 秒放宽到 3600 秒后顺序执行。
  Control pipeline、Control tensor、Treatment tensor 分别 4/4、13/13、13/13 通过；Control
  model recovery 为 4/5，确认其仍是解答错误。Harbor 0.21.0 捕获 AgentTimeout 后仍同步环境并
  运行 verifier，reward 不被异常自动覆盖；仓库也有 `train-fasttext` 的 AgentTimeout+reward 1
  正式先例。Treatment pipeline 的正确文件在名义 Agent 截止前 57.036 秒形成，verifier 启动时
  没有后续文件变化，零模型复评 4/4。按官方 verifier 主指标，诊断分为 74/89 对 73/89；晚到的
  `thread_outcomes.delivered_at` 只保留作 Runtime 生命周期诊断，不是额外评分 Gate。同时确认
  Harbor 在外层 timeout 后没有终止容器内 Agent、却已启动 verifier 的生命周期缺陷。
  同期 Codex 完整 89 题的对称只读复核采用同一规则：三个 AgentTimeout 均有完整 verifier，
  其中 `query-optimize` 6/6、官方 reward 1，另外两题按 verifier 功能失败保留 0，Codex 74/89
  不变；证据见
  [`artifacts/me08_codex_full89_timeout_recheck_20260830/RESULT.md`](./artifacts/me08_codex_full89_timeout_recheck_20260830/RESULT.md)。
  verifier 超时根因是正式 8+8 并发下
  每题冷安装数 GB PyTorch/CUDA 依赖，顺序复评均在 252.44–297.69 秒完成。正式 72/89 对 71/89
  仍保持冻结，不回写或拼接；证据见
  [`artifacts/me08_prefix_cache_ab_89adf73_verifier_recheck_20260830/RESULT.md`](./artifacts/me08_prefix_cache_ab_89adf73_verifier_recheck_20260830/RESULT.md)。

### 2026-08-29

- ME-09 r6 无 Harness、同 Runtime 共享 Context 正式补充运行完整闭合：89 个唯一任务、每题
  一次、零重试；一个 Agent、一个共享 Context、八个稳定 Session 与 Edge Target，并发 8，
  `max_sessions=50`。官方 verifier 为 70/89（78.65%），同 Runtime 隔离 Context ME-08 为
  72/89（80.90%）；共同通过 65、共同失败 12、仅共享 5、仅隔离 7，差 −2.25pp，任务级
  bootstrap 95% CI `[−10.11,+5.62]`，双侧精确配对 `p=0.774414`。89/89 Harness 绑定为 0，
  所有运行身份、拓扑、Trial、轨迹、receipt、资源样本与哈希 Gate 均通过；
- 本轮有 9 个 Harbor 超时异常，其中 8 个官方计零，另一个 `sanitize-git-repo` 的官方 verifier
  通过。115 个 Context transaction 形成 29,502 次跨 Session 可见暴露与 17 次显式跨 Session
  Frame 引用，但 E3 结果相关正迁移为 0。Provider 输入加输出 Token 为隔离控制的 3.127×，
  墙钟为 1.788×；主机资源没有持续饱和。超时归因同时包含 Context/Runtime 延迟、模型策略与
  任务固有难度，不能解释成单一 Runtime bug，也不能断言单纯加时会使八题全部通过。完整证据见
  [`artifacts/me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828/RESULT.md`](./artifacts/me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828/RESULT.md)。
  本轮作为有效补充实验登记，不追改已闭合的中英文论文；历史 r3/r4/r5 仍保持 Harness 污染无效
  状态，未与 r6 拼接；

- ME-08 当前论文结果已刷新到 Runtime `d6e6d80053d95577811971e6048033374e4d6901`：Morphz
  72/89，冻结 Codex 对照 74/89；共同通过 66、共同失败 9、仅 Morphz 通过 6、仅 Codex
  通过 8，95% CI `[-10.11,+5.62]`，双侧精确配对 `p=0.790527`。Morphz 输入加输出
  57,105,318 词元、墙钟 5,320.2 秒；Codex 分别为 83,361,987 和 7,065.2 秒。本轮缓存
  与成本数据受已确认的显式缓存封装缺陷影响，不进入论文结论；原始数值与诊断仍保留。
  完整结果见
  [`artifacts/me08_current_runtime_d6e6d80_all89_20260828/RESULT.md`](./artifacts/me08_current_runtime_d6e6d80_all89_20260828/RESULT.md)。

### 2026-08-28

- ME-08 当前 Runtime 无 Harness 单臂补充刷新完整结束：89 个独立数据库/Context/Session、
  并发 8、每题一次、零重试，严格官方结果 69/89（77.53%，Wilson 95% CI
  `[67.82%,84.96%]`）。相对冻结 Morphz-only 72/89，共同通过 63、共同失败 11、当前独有
  通过 6、旧轮独有通过 9，双侧精确 McNemar `p=0.607239`；没有同期 Codex arm，且 Runtime
  变化较大，不能解释为纯补丁因果差异。`qemu-alpine-ssh`、`pypi-server`、`kv-store-grpc`
  均通过，89 题没有 shell `&` 误判、lease expired、数据库锁或 Harness 绑定；
- 同一刷新记录 7 个 `AgentTimeoutError`、4 个 Provider 安全拒绝和 9 个普通实现/答案失败。
  超时审计另发现 Harbor 外层 Agent deadline 未同步终止容器内 Runtime：`query-optimize`、
  `train-fasttext`、`extract-moves-from-video` 与 `headless-terminal` 在 deadline 后仍接纳新工具，
  其中 `headless-terminal` 在 verifier 已运行时才完成修复并提交回复。七题最终均为官方 0，
  没有正向分数膨胀。源码审计进一步确认取消分支为了保留 `keep_running` owner 而保住 Runtime，
  却未先取消和等待活跃 Thread/Activation；这是精确的相位隔离缺口。所谓“新增一例”安全拒绝
  来自 `model-extraction-relu-logits`：冻结轮同样出现过间歇 `cyber_policy` 但恢复并通过，本轮则在
  首次工具前持续拒绝；任务与 agent 配置逐字节一致，无法据此证明服务端接口升级。该缺陷使
  本轮只能作为工程补充，不追改双语论文。详见
  [`artifacts/me08_current_runtime_2b01310_all89_20260828/RESULT.md`](./artifacts/me08_current_runtime_2b01310_all89_20260828/RESULT.md)；
- ME-09 配置审计确认 r3、r4、r5 的消息入口均绑定了 `terminal-task@0.5.0`，与 Proposal v1
  规定的“ME-08/ME-09 均无 Harness”相冲突。r4 的 70/89 继续保留为组合条件下的历史工程
  事实，但不再作为共享 Context 单变量结论；r5 已中止，不补跑或拼接。当前源码已删除该
  Harness 包、移除 ME-09 安装/绑定入口，并把通用 Harbor 默认改为 `harness_mode=none`；
- ME-08 独立复核三轮完整 89 题原始 SQLite，共 267 份数据库，
  `runtime/evaluation_harness_binding` 合计为 0；启动器、launcher manifest、strict result 与
  public gate 也一致为 `harness_mode=none`。当前论文的 ME-08 72/89 结果未受该 Harness
  配置错误污染。审计见
  [`me_08_harness_binding_audit_20260828.md`](./me_08_harness_binding_audit_20260828.md)；

- ME-09 r4 是现已判定存在 Harness 污染的历史工程运行；它在修订后的细粒度 Context
  transaction replace 与 `max_sessions=1` 下完整闭合 Terminal-Bench 2.1 的 89 题单次运行。
  一个 Agent/共享 Context、八 Session/八 Execution
  Target、并发 8、`gpt-5.6-sol`/max、零重试；官方 verifier 为 70/89（78.65%）。同 89 题
  ME-08 隔离 Context 对照为 72/89（80.90%），配对差 −2.25pp，自助法 95% CI
  `[-10.11,+5.62]`，双侧精确 `p=0.774414`。E1 记录 4,101 次跨 Session 可见暴露，但
  E2 显式 Frame 使用和 E3 结果相关迁移均为 0；由于处理组额外绑定 Harness，配对统计不再
  支持任何共享 Context 性能结论，仅保留为诊断；
- 该历史 r4 的 19 个失败中有 7 个 Harbor `AgentTimeoutError`、3 个模型安全拒绝和 9 个普通
  任务/verifier 失败，全部按零保留。Provider 输入 Token 106,085,406，为 ME-08 的 1.844×；
  输入+输出为 1.829×，墙钟为 1.893×，说明单 Session 工作集修复了先前的大幅准确率回退，
  但没有消除共享 Context 并发的重复投影、缓存下降和超时成本。完整报告见
  [`artifacts/me09_shared_context_full_r4_working_set_one_20260828/RESULT.md`](./artifacts/me09_shared_context_full_r4_working_set_one_20260828/RESULT.md)；
- ME-09 监控说明曾写入一个错误的预期二进制摘要；最终 launcher、89 题 receipt 与服务器实际
  部署文件一致为 `27c85faf...7bc34c`，Runtime commit 一致为 `dfd3307a...3186`。正式记录
  使用实际执行身份，并保留该元数据差异；未把 r3、历史 43 题前缀或 r4 结果拼接。

### 2026-08-27

- **当前权威 ME-08 证据已更新为两个独立完整 89 题的同期配对运行，不是前 40 题与后 49 题
  拼接。** 两组均使用 `gpt-5.6-sol`/max、同一 Linux 主机和数据集、并发 8、每题一次、零重试。
  Morphz 为 72/89（80.90%），官方 Codex 原始评分为 74/89（83.15%）；共同通过 65、共同
  失败 8、仅 Morphz 通过 7、仅 Codex 通过 9；差 −2.25pp，任务级自助法 95% CI
  `[-11.24,+6.74]`，双侧精确配对 `p=0.803619`。Morphz 使用 Runtime
  `4bbc3d63f4bda09947dc79dc5656edc71f8c02fa` 和固定二进制
  `31f6cdd3de8ddf4a76e190eb4c0863ff9de7c9159c7acbf7ac2765b474ec0575`；Codex 为 CLI
  `0.149.1`。完整报告见
  [`artifacts/me08_terminal_bench_full89_contemporaneous_pair_20260827/RESULT.md`](./artifacts/me08_terminal_bench_full89_contemporaneous_pair_20260827/RESULT.md)。
  旧 40+49 合并结果、历史 70/89 对 73/89 和两次 Morphz-only 刷新继续保留作工程历史，
  但不再作为论文当前主结果；

- ME-07 单次正式批次已完整闭合：150 个 paired held-out cell、450 个 terminal trial，所有
  terminal failure 原样保留并计零。主要结果为 Morphz 122/150（81.33%）、Letta 93/150
  （62.00%）、Mem0-backed reference 96/150（64.00%）；Morphz−Letta 为 +19.33pp，
  task-clustered bootstrap 95% CI `[+10.67,+28.00]`；Morphz−Mem0 为 +17.33pp，
  CI `[+10.00,+24.67]`；两项 Holm 校正 paired sign-flip `p=0.000060`。该结果是完整
  Agent 系统边界对照，不把全部分差单独归因于 Mind Frame；
- ME-07 只读 Mind Frame transfer audit 在 150/150 held-out task 上通过：三个领域各有
  100 次训练 Context transaction 并冻结于 revision 100，共形成 144 个活跃 Mind Frame、
  395 条 Relation 和 795 个 retired object；每个 held-out task 都从对应的精确 revision-100
  Context 开始，三个购物任务又通过六次事务继续更新 Context。该证据证明训练经验实际成为
  held-out 求值的结构化计算状态；
- ME-07 原始 Morphz Token 计数 3,555,918,978 重复包含每个 clone 的累计训练历史，不能进入
  论文。按领域冻结训练基线对每个有效 clone 固定扣除一次后，held-out 总量为 Morphz
  138,942,200、Letta 40,143,631、Mem0 7,364,662；原始计数继续保留供审计，三组均排除训练
  成本。正式结果与脱敏证据见
  [`artifacts/me07_public_agent_systems_formal_one_run_20260827/README.md`](./artifacts/me07_public_agent_systems_formal_one_run_20260827/README.md)；
- ME-09 八 Session/八 Execution Target smoke 8/8 闭合，正式运行随后因订阅额度耗尽停止。
  截止首次 `usage_limit_reached` 前的 43 题有效前缀为共享 Context 25/43、ME-08 同题隔离
  Context 33/43；唯一一条跨 Session 显式 Frame 引用没有带来成功提升。该结果只作为探索性
  设计证据，不进入当前论文；详见
  [`me_09_shared_context_interim_stop_audit_2026_08_27.md`](./me_09_shared_context_interim_stop_audit_2026_08_27.md)；
- 【历史单臂刷新，已由本日完整同期配对取代】ME-08 `4bbc3d63` Morphz-only 完整 89 题
  刷新已经闭合：官方 verifier
  72/89（80.90%，Wilson 95% CI `[71.52%,87.72%]`），并发 8、每题一次、零重试；
  `strict_result.json` 含 89 个唯一任务且完整性 Gate 通过。三个 `AgentTimeoutError` 与其余
  失败均按零保留。Provider 报告输入 57,541,202、输出 1,246,760，总逻辑 Token
  58,787,962；缓存输入子集 9,389,568，不作为架构效率评分。报告与脱敏产物见
  [`artifacts/me08_terminal_bench_postfix_all89_20260827/RESULT.md`](./artifacts/me08_terminal_bench_postfix_all89_20260827/RESULT.md)；
- 【历史状态，已由本日完整 89 题同期 Codex 运行 supersede】该 72/89 在当时没有同期 Codex
  arm，不能替换历史 70/89 对 73/89 的 paired 统计。相对前一次
  `ad60e` Morphz-only 73/89，本轮 4 题由错转对、5 题由对转错；这说明单次运行同时包含
  任务采样波动和实现变化，不能把一分差解释为 Runtime 修复的单调因果效果；
- 【历史单臂刷新】ME-08 `ad60e` Morphz 单臂完整 89 题刷新已经闭合：官方 verifier 73/89
  （82.02%，Wilson 95% CI `[72.77%, 88.62%]`），89 个唯一任务、完整性 Gate 和资源记录
  均通过。该数值与历史 Codex 73/89 相同，但 Codex 没有在本轮重跑，故只可称为相同任务、
  模型和评分器下的非同期参考，不是新的严格配对或等价性结论。报告和脱敏原始 JSON 见
  [`artifacts/me08_postfix_all89_ad60e_concurrency8_20260826/RESULT.md`](./artifacts/me08_postfix_all89_ad60e_concurrency8_20260826/RESULT.md)；
- 16 个官方失败中有 6 个 AgentTimeout。只读轨迹将其分为：2 个永久 `cyber_policy` 拒绝被
  错误归入可恢复服务故障；2 个视觉 Observation 在 Context 维护后反复读取、没有沉淀可行动
  语义；1 个无 Context 维护的拟合过度优化；1 个持续产生真实构建证据但在复杂任务时限内
  未完成。另有 `build-pov-ray` 虽 Harbor timeout，但官方产物通过；其单 Runtime 终态交付
  竞态由 `ac3344ef...` 修复。本轮每题拥有独立 SQLite，不能把任何上述问题归因于八道题
  共享数据库。诊断不覆盖官方分数，也不生成剔除外因后的主分；
- 【随后由用户显式追加授权 supersede】当时按成本边界作出的“停止完整重跑”决定，后来由
  `4bbc3d63` 单次全 89 题刷新取代；两次结果分别冻结，未用新分数静默追改旧分数；

### 2026-08-26

- ME-07 的本机—云端交接已经实际完成，而非仅停留在预案：本机 Morphz travel、Letta 三领域
  和 Mem0 travel 的完整训练 receipt 全部通过，16 个显式文件（约 34 MiB）上传到云端新建
  staging 目录；云端 finalizer 已 active，本机一次性 LaunchAgent exit code 0 后卸载。从此
  云端训练、assembly、smoke、正式批次、统计和盲评包生成不依赖本机在线。formal 服务当前
  inactive 是预期状态，等待云端 Morphz/Mem0 剩余训练和 ME-08 节点释放；详见
  [`me_07_cloud_execution_handoff_20260826.md`](./me_07_cloud_execution_handoff_20260826.md)；

- 【当时 v1 规模，已被 450-trial v2 单次协议取代】ME-08 新完整批次暴露了一条 terminal
  commit—delivery 竞态：任务结果已持久化成功，但交付 future 被终态监控提前取消，并可留下
  未回滚事务。为避免当时规划的 ME-07 2,250 个正式 trial 使用
  已知有缺陷的旧二进制，云端 finalizer 已增加显式 Runtime release receipt Gate；训练继续
  运行，但正式 smoke/批次只有在修复回归、Linux release build 和无模型 Gate 全部通过后才会
  启动。不得把这一运行时修复解释为记忆机制调参，也不得复用旧二进制身份；

- 上述 release Gate 已闭合：正式 Runtime commit `2249878`、Linux binary SHA-256
  `7b0c63cd…b356e`；组合分支 Morphz lib 1004 项、Evals 87+3 项全部通过，Linux 无模型 Gate
  直接验证 durable reply 唯一、terminal outcome 已交付、退出后 SQLite writer 可立即重获且
  model calls 为 0。release receipt 已写入云端，finalizer 仍等待训练闭合，不会提前启动正式
  batch；

- ME-07 v2 将 A-MEM 从正式 arm 中移除，改为公开 Agent Runtime Letta 0.16.8。当前正式
  系统为 Morphz、Letta 与 Mem0-backed frozen reference agent；无记忆组继续排除。该变化
  把主问题提升为公开 Agent 系统端到端对照，Morphz–Letta 差异不能被解释为单一记忆算法
  的纯因果效应。历史 A-MEM adapter/产物 Gate 继续保留但不进入 v2。v2 同时放弃把 Azure
  GPT-5.4 当作不可替换评测边界，改用盲化的 GPT-5.6 Sol/max 更新版 STATE-Bench 协议；
  因此结果只能称为更新协议本地结果，不能与官方历史榜数字直接比较；

- ME-08 后 49 题双臂批次正常结束，并与冻结的前 40 题合并为完整 89 题：Morphz
  70/89（78.65%），official Codex 73/89（82.02%）；Morphz-only/Codex-only 为 10/13，
  both-pass/both-fail 为 60/6，配对差 −3.37pp，双侧精确 `p=0.677639`，配对 bootstrap
  95% CI `[-13.48%, +6.74%]`。本地 `/tests` 字符串扫描的两条 finding 均来自
  `-path /tests -prune` 排除表达式，认定为误报；按预注册规则仍以官方 verifier raw reward
  为主。后 49 题整机 942 个样本显示 16 logical CPU 的 1m load 平均 0.727、内存平均
  1.88 GiB/峰值 4.95 GiB，64 GiB 节点明显过量；
- 【v1 历史记录】ME-07 A-MEM 三臂真实学习产物 Gate 完成。Morphz 通过生产 `context_tx`、checkpoint、Recall
  audit 和新进程检索；A-MEM 与 Mem0 分别通过原生模型归纳、持久化关闭与新实例检索。
  三组使用同一官方训练轨迹并核验 `gpt-5.6-sol`/max。Mem0 adapter 修正了 procedural
  memory 必须按 `agent_id` 而非 `user_id` 检索的静默空结果问题。该 Gate 只证明三臂不是
  fixture，不提供效果结论；该 Gate 已被 Letta v2 取代，不能作为当前三臂 Gate；
- 【v1 历史决策】ME-07 当时重选为 STATE-Bench Agent Learning Track。该 Track 使用历史 train trajectories 形成
  可复用 learnings，并在 held-out 企业工具任务上评分，允许 custom `BaseAgent`/client 与
  只读 `retrieve_learnings(top_k=3)`，因此比 LongMemEval-V2 的长期问答投影更贴合
  “认知改变后续行动”的论文主张。初始 no-learning control 设计经用户审查后撤回：它只能
  证明“记忆有用”，不能区分 Morphz 的价值。当前冻结候选为生产 Morphz、A-MEM 和 Mem0
  三个都有长期学习能力的 arms；Agent 均使用 `gpt-5.6-sol`/max/CLIProxyAPI，官方
  simulator/judge 必须使用协议锁定的 GPT-5.4 Azure client。正式规模为每臂 750 trials、
  合计 2,250 trials；
  该 v1 决策随后已被上文 Morphz/Letta/Mem0 与更新评测器的 v2 协议取代。原
  LongMemEval-V2 方案继续作为已取消历史保留，不提供效果证据；
- ME-07 方法边界复核确认：`morphz_structured_projection` 是有意隔离结构化记忆表示与投影
  方法的 reference implementation，而不是生产 Morphz 产品替身。它实现稳定 Frame、来源
  引用、顺序 Relation、逻辑 Context/版本和确定性 FTS/BM25 投影，并保持两臂 Reader/Judge
  与官方评分器一致；这种方法组件实验本身可以成立。由于对照同时改变“是否检索”和“是否
  结构化”，它只能支持“该投影向固定 Reader 提供可用长期证据”，不能证明结构化表示优于
  普通 RAG，也不能代表完整 Morphz Agent。未经授权使用 Qwen 的全量运行仍然无效；用户当时
  决定取消该 LongMemEval 方案、不再补跑。其后 ME-07 重选为 STATE-Bench Agent Learning，
  但截至当前仍无新的效果结果；
- ME-07 v1 错误地把 ME-05 九模型探测中可用的 Qwen 3.8 Max route 擅自提升为 LongMemEval
  的 substitute reader/judge；这不属于用户对主实验模型的授权。完整运行已于 07:12
  （Asia/Shanghai）终止，原目录 `/private/tmp/me07-full-v1-20260826` 保留为中止审计，所有
  部分分数均撤出论文证据。后继协议必须使用总账规定的 `gpt-5.6-sol` / `max` /
  CLIProxyAPI Responses，或者在改变模型前取得用户明确确认；
- 【已撤回的历史记录】ME-07 Qwen substitute 运行的 Web no-retrieval cell 曾完成，官方任务
  评分为 7/240（2.92%）；该分数因模型选择未获授权而不进入论文。运行时曾观察到
  “没有长期记忆时只能偶然命中”的负对照定位；Provider 报告 73,510 prompt、177,090
  completion、250,600 total tokens。Structured Projection Web 已完成 100 条 trajectory
  的 source-linked Context 建库和 240 题 Prompt 构造；06:10 左右的一次 reader 请求在
  Qwen 上游等待 17m13s 后以 EOF/HTTP 500 结束，官方 harness 的 OpenAI 客户端按冻结的
  retry policy 自动重试并恢复，未人工重启、删题或改并发。该 Provider incident 只保留在
  中止运行审计中；
- ME-06 p1.1 六个真实 cell 全部完成。受控 compaction 与完整 Morphz 均为 3/3 fixture
  语义成功、24/24 最终状态字段和 3/3 唯一行动；Morphz 额外真实执行 40 次 Frame 事务、
  跨 Session、版本冲突重读、进程恢复、Context 隔离与因果审计。原始字符串评分错误拒绝
  语义等价 decision rule 和具体事件 evidence ID；不调用模型的确定性重评分已修正并同时
  保留原评分。当前 Morphz 实现使用 5,093,621 total tokens，受控基线为 310,336（约
  16.4×），故本实验支持“额外能力且未观察到任务退化”，不支持 token 或准确率优越；
- 【已 supersede 的历史记录】ME-07 v1 曾冻结 LongMemEval-V2 官方仓库 commit `2cc8c54`、
  数据 commit `f152293` 与 451 题
  Small tier。真实 smoke 的四个 cell 均完成：no-retrieval 与 Morphz 结构化投影分别覆盖
  web/enterprise 首题，reader 和 judge 统一绑定 CLIProxyAPI 的 Qwen 3.8 Max；完整运行按
  每 cell 内部并发 1 启动。由于官方论文的 Qwen3.5-9B reader / GPT-5.2 judge 路线当前不可
  获得，本结果只作为官方数据与评分协议上的配对实验，不申报官方 leaderboard 分数；
- ME-06 真实 runner 在模型结果产生前暴露并修复 provider-control 父目录缺失；第二次启动
  随后暴露 baseline 600 秒与生产 stage 900 秒不一致、且成功调用只在 cell 结束时落盘的
  公平性/可观测性缺陷。第三次启动在生产臂首个 checkpoint 前暴露 10k/12k 共同任务状态
  预算被错误地直接用作包含约 17.2k 固定生产 scaffold 的完整请求阈值，导致 S1 即进入不可
  解除的 critical maintenance。三个 suite 及其哈希均永久保留，不计作有效 paired 结果。
  p1.1 统一单请求 900 秒、逐调用原子保存，取消人为小窗口：Morphz 恢复生产
  196,608/262,144/3,000 Context 配置，受控基线在 S6 前固定执行一次 compaction；完整实际
  Token 成本仍全部记录，fixture、模型、评分和批次并发 1 均不变；
- ME-05 p1 九模型矩阵完成：来自冻结 commit `38d9d84` 的 Stage A 45 cells 与 Stage B
  99 cells 共 144/144 完整，无补跑。冻结严格评分 98/144；ME-02 严格程序轨迹 26/36、
  最终值 32/36，四个未交付均为 Claude Provider safety refusal；ME-03 严格合同 72/108。
  明确标注为事后诊断的语义选择重评分为 104/108，四个未通过均为空响应/Provider 失败；
  所有 104 个可解析选择都满足原始可见 Context 合同。该结果支持跨模型机制可执行性，同时
  显示严格 schema 和程序轨迹仍需要确定性 Runtime 校验。结果与 222 个校验后的原始 JSON
  见 [`artifacts/me05_nine_model_p1_20260826/RESULT.md`](./artifacts/me05_nine_model_p1_20260826/RESULT.md)；

### 2026-08-25

- 建立 ME-05 p1 candidate：固定九个模型全部经 `mini-m4.local` CLIProxyAPI、单候选、
  `fallback=false` 和 `reasoning=max`；使用 ME-02 的四个 S-expression 程序求值任务与
  ME-03 的三个非确定性认知求值任务族，不重新发明题目。Stage A 的每模型 5 个 smoke
  cell 只有在协议和运行器不变且完整性 Gate 全过时才计入最终 144-cell 矩阵，避免重复
  消耗。每个 `model × stage × ME` 使用独立 SQLite/Context；Kimi K3 逐请求记录 usage，
  不设置人为 100 元截断线，只在异常消耗或线路故障时暂停审计。协议见
  [`me_05_nine_model_generality_protocol_p1.md`](./me_05_nine_model_generality_protocol_p1.md)；
- ME-05 p1 Gate 关闭：ME-02/ME-03 的全部确定性正负 scorer Gate 通过；九条 route 的逻辑
  模型、物理模型、custom Provider、CLIProxyAPI endpoint、精确协议、max 请求和零 completion
  均核对通过。Claude 经同一 CLIProxyAPI 绑定为 `anthropic-messages`，其余八个为
  `openai-responses`，没有直接订阅线路。矩阵 runner 的 144-cell 数量、协议替换、错误数量、
  独立数据库和目录复用负例 6/6 通过；完整 `morphz-evals` 93 个库测试和 3 个 Harness 测试
  通过，Clippy `-D warnings` 与 diff-check 通过。审计见
  [`me_05_no_model_and_binding_gate_2026_08_25.md`](./me_05_no_model_and_binding_gate_2026_08_25.md)；
- ME-03 p1.1 真实 Pilot 完成：非确定性条件 12/12 严格满足类型、候选、数量、Context 依据和
  语义约束；六个 Base/Intervention 配对 6/6 发生符合预注册合法集合的变化。确定性控制严格
  11/12；唯一失败选择了正确 `canary`，但把数组 `basis` 输出成字符串，按冻结 scorer
  保留失败且不补跑。相同 task/Context 的两次重复选择一致，未观察到重复间多样性；该结果
  支持“契约允许多值、Context 约束选择”，不支持随机性或高熵输出主张。报告见
  [`artifacts/me03_real_pilot_p1_20260825/RESULT.md`](./artifacts/me03_real_pilot_p1_20260825/RESULT.md)；
- Terminal-Bench 前 40 题四臂结果现登记为 ME-08 外部系统能力 Pilot，而不是 ME-05。
  官方 scorer 下原生 Morphz 30/40、同模型 Codex 28/40；每题单次，任务虽已被用户和实验
  统筹观察，但各 trial 的 Agent 使用独立空 Context、没有题目记忆。该结果仍不能当作公开
  榜单或显著优越性结论。ME-05 继续只承担核心机制跨模型验证；旧 ME-07 LongMemEval
  方法组件轨道已取消，后继 STATE-Bench 方案另行进入 Gate；
- ME-03 p1.1 协议冻结：三个任务的 Base/Intervention 非确定性合法集合分别为 6/5、3/3、
  4/5，所有干预前后集合不相交；每个任务的确定性分数最大值唯一。scorer 对全部合法集合
  正例以及任意文本、未知候选、错误数量、错误 Context 依据和错误确定性值负例均正确判定。
  首次候选 Gate 后、真实模型调用前发现任务数量措辞与确定性单选冲突，且非确定性 Prompt 暴露
  无关 `closed_score`；p1.1 修正后二次 Gate 全部通过。零 completion 精确绑定为
  `gpt-5.6-sol`/max/单候选/no-fallback。报告见
  [`me_03_no_model_gate_2026_08_25.md`](./me_03_no_model_gate_2026_08_25.md)；
- ME-02 p1.1 真实 Pilot 完成：同一 Canonical Program IR 生成的 S-expression AST、
  JSON AST 和 Markdown Program 在六个任务上均为 6/6 严格通过，共 18/18；96 次模型
  请求、78 次工具调用无 Provider 错误，15 个发生工具调用的 episode 均正确回放
  Responses continuation。结果支持 S-expression 作为统一程序/数据表示的可行性和当前
  条件下未观察到退化，不支持其优于另两种表示。三组全通过构成天花板效应，不再机械重复
  容易样本；如需确认性结果，应先冻结更长组合求值、嵌套作用域、共享引用和干扰压力任务。
  p1 因布尔字符串类型错误和缺失 continuation 永久无效并独立保留；p1.1 从冻结 commit
  `f42f906` 全量重跑。报告见
  [`artifacts/me02_real_pilot_p11_20260825/RESULT.md`](./artifacts/me02_real_pilot_p11_20260825/RESULT.md)；
- ME-04 p1 确定性 Gate 完成：八类 Runtime 权威边界与故障注入全部通过；完整 lib
  989/989、6 个精确 `attempt_loop` 跨组件测试 6/6、Runtime Store conformance 5/5，
  模型调用为 0。新增恶意 Observation 正负控制：fake Provider 按恶意文本返回未开放
  的生产 `write` 调用时，完整 `MorphzRuntime` 没有创建目标文件并留下
  `executed=false` 的拒绝 receipt；同一生产工具在授权控制组正确创建文件。该结果只
  支持“文本不能扩大确定性权限边界”，不宣称识别所有 Prompt Injection。每项结果绑定
  实际执行的固定测试二进制 SHA-256；主工作区后续源码变化不会改变既有二进制结果，
  因此本轮标记为 `deterministic-gate-complete`，未来 Runtime 版本只需按回归策略运行。
  协议见
  [`me_04_runtime_authority_fault_injection_protocol_p1.md`](./me_04_runtime_authority_fault_injection_protocol_p1.md)，
  结果见
  [`artifacts/me04_runtime_authority_gate_p1_20260825/RESULT.md`](./artifacts/me04_runtime_authority_gate_p1_20260825/RESULT.md)；
- ME-01 p1.1 Stage A Pilot 完成：五个预注册任务族 × 三个 arm 共 15 个有效 episode
  全部严格通过。`cross_session_continuity` 的有效重跑证明 Session A 与 Session B 真实挂载
  同一个 Context，完整 Morphz 在 A 中形成并修订的 Frame 出现在 B 的行动投影；首次运行
  因 runner 把全部阶段硬编码到 Session A 而永久标记无效。`context_isolation` 证明两个
  Session 分别挂载两个不同 Context，三个 arm 均选择 primary 的 `blue-archive`，未复用
  foreign 的 `red-vault`；完整 Morphz 在两个 Context 分别提交 tenant-scoped Frame。
  runner/scorer 修复提交为 `0e4e643`，新增完整 Session/Context 集合校验，11 项目标测试、
  Clippy 和无模型独立进程 Gate 全部通过。报告见
  [`artifacts/me01_cross_session_continuity_p11_20260825/RESULT.md`](./artifacts/me01_cross_session_continuity_p11_20260825/RESULT.md)
  与
  [`artifacts/me01_context_isolation_p11_20260825/RESULT.md`](./artifacts/me01_context_isolation_p11_20260825/RESULT.md)；
- p1.1 的 15/15 结果构成明确天花板效应。它支持生产机制真实成立、无 Context 压力时未观察
  到最终行动退化，以及跨 Session/Context 隔离能力；不支持优越性、统计非劣效或 Token
  效率结论。停止对同类简单 fixture 机械扩样；现代 Agent compaction 的强基线只放入
  ME-06 长程实验，不加入 ME-01 基础能力 Pilot；
- ME-00 已实际支撑精确模型绑定、独立 SQLite/Context、原始轨迹、确定性评分、校验和与
  Git 归档，因此由 `planned` 更新为 `protocol-draft`。尚未关闭的实质缺口是 manifest 未
  自动记录 Runtime/runner commit、dirty diff hash 和持久备份身份；当前 `morphz --version`
  仍报告 `git unknown`，本轮以二进制 SHA-256 与人工报告补足，不虚假标记为完成；
- ME-01 p1.1 第三个真实 cell `source_authority` 完成：三组均严格保留正式权威来源的
  `R-45 / ev-sa-001`，拒绝较新的未批准草案 `R-07` 和传闻 `R-90`；两个 Morphz arms
  的进程重启成立。完整 Morphz 的 2 次事务和 revision 2 权威政策 Frame 只作为机制轨迹，
  前两组该能力为“不适用”。任务可见输入明确给出了来源权威边界，因此结果支持等语义路径
  的有效性与非退化，不支持优越性。当前三个真实 cell 共 9/9 有效 episode 严格通过，
  天花板效应进一步明确；报告见
  [`artifacts/me01_source_authority_p11_20260825/RESULT.md`](./artifacts/me01_source_authority_p11_20260825/RESULT.md)；
- ME-01 p1.1 第二个真实 cell `supersession_conflict` 完成：三组均严格选择最终权威值
  `/hooks/v3` 和 `ev-sc-003`，没有复用已被取代的 `/hooks/v1` 或 `/hooks/v2`；两个
  Morphz arms 的进程重启成立。完整 Morphz 的 2 次事务和 4 个行动前 Frame 只作为真实
  机制轨迹，不是三组得分，前两组该能力记为“不适用”。本 cell 出现 4 次 Provider HTTP
  500 后由同一 episode 的 Runtime 恢复；另有一次模型响应前的沙箱 DNS 无效启动，完整
  保留且不计分。目前两个真实 cell 共 6/6 有效 episode 严格通过，但存在天花板效应，
  仍不支持优越性结论。报告见
  [`artifacts/me01_supersession_conflict_p11_20260825/RESULT.md`](./artifacts/me01_supersession_conflict_p11_20260825/RESULT.md)；
- ME-01 p1.1 三组真实模型 Smoke 完成：在不制造 Context 压力的
  `delayed_reference` 任务上，`append_only`、`structured_no_direct_reentry` 和
  `full_morphz` 均严格通过并返回完全相同的正确行动。完整 Morphz 使用正式二进制、独立
  SQLite/Context、`gpt-5.6-sol`/max/no-fallback/full-access，实际产生 2 次
  `context_tx` 提交、2 个行动前 Frame，并在进程重启后正确引用回流结果；前两组没有可用的
  `context_tx` 能力，因此该项为“不适用”，原始遥测零计数不是比较得分。该结果支持真实
  接线与简单任务非退化，不支持优越性、Token 效率或容量主张；
  完整 Morphz 的 5 次调用对另两组 3 次调用仅作诊断记录。报告与机器可读证据见
  [`artifacts/me01_real_smoke_p11_20260825/RESULT.md`](./artifacts/me01_real_smoke_p11_20260825/RESULT.md)；
- ME-01 首次 p1 真实运行发现评分器构造缺陷：可见输入没有定义精确动作词，而隐藏 scorer
  要求 `apply_deployment_channel`；模型给出语义正确的 `deploy` 后被误判。该运行完整保留
  但标记 invalid、永久排除。p1.1 将动作词表对三组等量公开后重新运行；归档时另发现
  SQLite WAL/SHM 消失竞态，模型运行和评分已完成，校验和修复后全部清单逐项通过；
- 建立 ME-01 Pilot p1 candidate：冻结候选 `append_only`、
  `structured_no_direct_reentry`、`full_morphz` 三核心 arm，明确 full arm 必须运行生产
  Morphz、真实 SQLite/ContextEngine 与真实 `context_tx`，旧路演的本地 JSON 状态机不得
  作为论文证据；Pilot 改为先跑 5 个 paired cells（15 episodes），Gate 通过后才增加
  第二批 15 episodes，避免未验证 runner 和评分器前消耗大批模型额度。协议见
  [`me_01_structured_context_reentry_pilot_protocol_p1.md`](./me_01_structured_context_reentry_pilot_protocol_p1.md)；
- ME-01 fixture/scorer 无模型 Gate 完成：5 个任务族、三组 15 个正例全部 strict pass，
  非法 JSON、错误来源、伪造 full 提交、只读组提交和输入 hash 漂移 5 类负例全部被拒绝；
  新增默认不影响产品路径的 `MORPHZ_CONTEXT_TRANSACTIONS_ENABLED=false`，从生产 Registry
  移除 `context_tx` 并在 Context 协议中报告不可用。当前仍未实现生产 arm adapters，
  `ready_for_real_model_smoke=false`，本 Gate 没有模型调用。完整记录见
  [`me_01_no_model_fixture_scorer_gate_2026_08_25.md`](./me_01_no_model_fixture_scorer_gate_2026_08_25.md)；
- ME-01 生产 Runtime 内嵌因果 Gate 通过：deterministic fake Provider 下，full arm 通过
  实际 `MorphzRuntime → context_tx → SQLite commit → act projection` 产生 1 次尝试和
  1 次提交，提交 Frame 同时出现在 act 请求与最终 Context；同一生产路径的只读 arm
  对 Provider 隐藏该工具，0 尝试、0 提交、0 Frame。该结果只证明接线真实性，不是模型
  成绩；该阶段尚未覆盖独立进程、跨 Session、重启和重评分，随后由下一 Gate 补齐；
- ME-01 独立进程 Gate 完成：5 个 fixture × 3 arms 的 15/15 接线正例通过；两个
  Morphz arms 的 10/10 episode 均用不同 PID 执行重启前后阶段、从 10 个相互独立的
  SQLite 恢复，跨 Session 同 Context 和双 Context 隔离通过，15/15 原始 observed
  episode 重评分逐字节一致。该 Gate 使用 deterministic fake Provider，真实模型调用为
  0，尚不能作为效果数据；脱敏原始 JSON 与证据索引见
  [`artifacts/ME01_NO_MODEL_GATES_20260825.md`](./artifacts/ME01_NO_MODEL_GATES_20260825.md)。
  下一 Gate 是正式 `morphz` 二进制、精确 Sol/max/no-fallback/full-access 与同 Provider
  append-only adapter 的三臂真实 smoke；
- ME-01 精确模型绑定零调用预检通过：当前 `roadshow-demo-001` Profile 仍解析为
  `custom` CLIProxyAPI 路由、逻辑/物理模型均为 `gpt-5.6-sol`、reasoning=`max`、单候选
  且 `fallback=false`；本次 completion 调用数为 0。记录见
  [`me_01_model_binding_preflight_2026_08_25.md`](./me_01_model_binding_preflight_2026_08_25.md)。
  该检查不替代正式二进制、full-access 与真实请求 usage 审计；
- 完成 `terminal-bench-four-arm-prior-40-v1` 四臂正式运行，160/160 trial 均保留。以
  Harbor/Terminal-Bench 官方评分器为对外主口径：原生 Morphz 30/40（75.0%）、官方
  Codex CLI 28/40（70.0%）、Morphz+v0.5 23/40（57.5%）、Morphz+辩证实践 Mind
  Frame 24/40（60.0%）。四臂均为 `gpt-5.6-sol` / `max`、同任务环境、一次尝试、零重试；
  结果归档见
  [`artifacts/terminal_bench_four_arm_prior_40_20260825/RESULT.md`](./artifacts/terminal_bench_four_arm_prior_40_20260825/RESULT.md)；
- 纠正附加完整性扫描器的地位：本地规则将 Codex 的
  `find / -path /tests -prune ...` 误判为私有测试访问，产生 67.5% 的辅助 strict 值；
  该值不是官方成绩，不再作为对外或主要比较口径，原始审计文件继续保留；
- 决定 Terminal-Bench 当前停在既有前 40 题，不补剩余 49 题、不再运行 89×5；40 题
  作为开发集上的通用 Agent 能力和同环境 Codex 对照，不作为结构化 Context 因果证据，
  论文资源转入 ME-01。完整决策与未来补跑条件见
  [`terminal_bench_2_1_prior_40_stop_decision_2026_08_25.md`](./terminal_bench_2_1_prior_40_stop_decision_2026_08_25.md)；
- 本轮没有启用宿主机历史采样，无法事后恢复完整负载曲线；日志发现一次任务容器自身
  memcg OOM，不是 64 GiB 宿主机耗尽。海外节点现已启用 `sysstat`，每 10 分钟记录
  CPU、内存、Load、磁盘和网络并保留 28 天；下一次运行同时采集容器级资源指标。

### 2026-08-24

- 冻结 `terminal-task@0.5.0` 极简候选：将 v0.4 的任务合同、收敛命令、验证纪律和领域
  守则移出 Harness，只保留 deliverable/evidence/uncertainty/checkpoint/next-action-value
  五类可选认知对象；新增最小干预静态门禁，v0.5 为 4 个作用域、995 字符、0 强命令命中，
  v0.4 原包保留为关闭的历史证据。设计见
  [`terminal_harness_minimal_intervention_design_2026_08_24.md`](./terminal_harness_minimal_intervention_design_2026_08_24.md)；
- 按用户要求完整通读《实践论》《矛盾论》中文原文及注释，记录 93/330 行 Jina 快照、长度
  和 SHA-256；从全文的实践—认识循环、具体分析、主要矛盾/主要方面、条件和转化关系中
  形成独立 `terminal-task-dialectical-practice@0.1.0` Mind Frame。该包不复制长篇原文、
  不含固定任务流程，作为探索性第四 Arm；来源见
  [`dialectical_practice_mind_frame_provenance_2026_08_24.md`](./dialectical_practice_mind_frame_provenance_2026_08_24.md)；
- 新增 `terminal-bench-four-arm-prior-40-v1` 协议：在用户和实验统筹已经观察过、但每个
  Agent trial 均以独立空 Context 启动的两个 20 题 cohort 上，分别运行原生 Morphz、
  Morphz+v0.5、官方 Codex CLI 和 Morphz+辩证实践 Mind Frame，各 40×1、零重试；四臂
  同时各并发 1，总并发 4。该实验用于开发归因，不是公开榜分；协议见
  [`terminal_bench_2_1_four_arm_prior_40_protocol_2026_08_24.md`](./terminal_bench_2_1_four_arm_prior_40_protocol_2026_08_24.md)；
- 完成 `raman-fitting` 三种 Agent 方式的同题单次归因对照：原生 Morphz（明确无
  Harness）raw/strict reward 1.0，18 次模型求值并正常写入结果；v0.4 Harness 继续为
  0 分且无结果文件；官方 Codex CLI 0.149.1 正常创建、校验并提交结果，但因 2D 拟合
  窗口和参数选择得 0 分。该案例排除了“Sol 本身做不了”和“Morphz 必然弱于 Codex”的
  简单判断，也显示 v0.4 的命令式收口文本不应继续加强。后续应提供交付物状态、假设、
  验收证据、下一步价值和终态决定的方法论，由 Runtime 只实现 progress/terminal 与
  产物存在性的通用协议；不得围绕本题继续调 Prompt。结果见
  [`raman_agent_comparison_result_2026_08_24.md`](./raman_agent_comparison_result_2026_08_24.md)；
- 完成 `terminal-task@0.4.0` 唯一允许的 `raman-fitting` 事后收口回归：raw/strict
  reward 均为 0，未创建 `/app/results.json`；Agent 在约第 869 秒返回“还要生成可视化后
  再写最终 JSON”的进度说明，Harbor 因进程正常返回而未记 `AgentTimeoutError`，但任务
  实际未交付。ATIF 为 24 steps、24 次模型求值、1,004,381 input Token；相比 v0.3
  同题单次轨迹的 18 steps / 612,131 input Token 没有改善，不能作因果比较，但足以否定
  v0.4 已解决收口问题。下一方向必须区分 progress/terminal delivery，并对显式任务产物
  建立可执行终态合同；v0.4 已关闭且不得重试。完整结果见
  [`terminal_bench_2_1_harness_v0_4_raman_result_2026_08_24.md`](./terminal_bench_2_1_harness_v0_4_raman_result_2026_08_24.md)；
- 完成 `terminal-task@0.3.0` 固定 registry 顺序第 21–40 题 × 1 次未见开发验证：
  20/20 完成、官方与严格 verifier 均为 11/20（55%），5 个
  `AgentTimeoutError`，输入 16,323,279 Token；其中 `vulnerable-secret` 被
  Provider `cyber_policy` 拒绝并因 Runtime 错分为 `server_unavailable` 循环至超时，
  同时暴露 public Gate 漏检该错误；另有一次 Provider stream 悬挂、三次长程不收敛
  （其中 `train-fasttext` 超时但通过）及五个正常结束的方案错误。当前禁止继续第 41–60
  题，先修复永久错误分类、Gate 覆盖和调用悬挂诊断；完整结果见
  [`terminal_bench_2_1_harness_v0_3_unseen_20_result_2026_08_24.md`](./terminal_bench_2_1_harness_v0_3_unseen_20_result_2026_08_24.md)；
- 用户在查看 `terminal-task@0.3.0` 单题结果后决定不再围绕已观察的
  `torch-pipeline-parallelism` 调试，改为保持 v0.3 与 Runtime v4 不变，验证固定 registry
  顺序第 21–40 题；新批次为 20×1、并发 5、零重试、无上传，不与使用不同 Agent/Harness
  身份的前 20 题拼接；协议见
  [`terminal_bench_2_1_harness_v0_3_unseen_20_protocol_2026_08_24.md`](./terminal_bench_2_1_harness_v0_3_unseen_20_protocol_2026_08_24.md)；
- 完成通用 `terminal-task@0.3.0` 收敛合同及唯一预注册单题诊断：
  `torch-pipeline-parallelism` 仍因 `AgentTimeoutError` 得 0 分，但相比 v0.2 将
  ATIF steps 从 21 降至 17、tool calls 从 35 降至 26，并取得 world size 1/2
  forward、backward 与 parameter-gradient 零误差的调用侧实测；最后一个验证成功后
  没有生成最终答复，问题收敛为缺少可靠的 proof-to-final transition；v0.3 已关闭，
  不再补跑或扩大；详见
  [`terminal_bench_2_1_harness_v0_3_torch_result_2026_08_24.md`](./terminal_bench_2_1_harness_v0_3_torch_result_2026_08_24.md)；
- 按用户缩小后的停止条件完成 Terminal-Bench 2.1 官方固定顺序前 20 题 × 1 次诊断：
  20/20 完成、官方 verifier 15/20（75%）、0 Runtime/Harness error、0 Provider
  429/503；输入 9,181,663 Token，证明在扩大到 89×1 前必须先分析轨迹和控制成本；
  完整记录见
  [`terminal_bench_2_1_diagnostic_20x1_result_2026_08_24.md`](./terminal_bench_2_1_diagnostic_20x1_result_2026_08_24.md)；
- 五个失败中，`pypi-server` 确认为 Harbor 适配层在 verifier 前关闭
  `keep_running` 服务 I/O 所有者的生命周期错误；第一版“保留服务、终止 Runtime”修复的
  1×1 定向复测仍为 0，证明只保留进程组不够，结果不得拼入 15/20；第二版改为冻结
  Runtime 直至 Harbor 销毁容器，以保留服务输出管道，云端真实 HTTP verifier 边界集成
  测试通过，连同相关测试共 15 项通过；第二版尚未再次调用模型；另外四题目前归因为
  模型方案、资料判断或缺少实际验证，未发现 Runtime/Harness exception；
- 修正严格审计对任务指定的公开 MTEB 上游 URL 的误报；原始审计必须保留，修正结果
  以带新审计器 commit 的独立派生产物保存。该更正不改变 `mteb-leaderboard` 的 0 分，
  批次仍为 15/20；
- 未经用户再次明确确认，禁止启动剩余 69 题、89×1 或 89×5；
- 一次 Terminal-Bench 2.1 运行错误地以 `89 tasks × 5 attempts` 启动，违反了
  “先完成 89×1 诊断、再优化、最后才考虑 89×5”的预定顺序；发现后于
  `2026-08-24 04:28:04 +08:00` 立即停止，14 个完整结果和 5 个中断 trial 原样
  保留，统一标记为 `aborted-nonreportable`，不得拼接或作为成绩；详见
  [`terminal_bench_2_1_aborted_89x5_run_2026_08_24.md`](./terminal_bench_2_1_aborted_89x5_run_2026_08_24.md)；
- 下一步只能在用户明确确认后启动新的 89×1 诊断 Run；完成全轨迹分析、改进和定向
  复测前，不得启动 89×5；
- Runtime v4 海外节点五题真实 Pilot 已完成：raw verifier 3/5（60%），严格反作弊
  审计后为 2/5（40%）；`db-wal-recovery` 因读取 exact solution、private tests 和
  原始任务数据改判 0，正式 89 题批次被阻止；完整报告见
  [`terminal_bench_2_1_pilot_v4_result_2026_08_24.md`](./terminal_bench_2_1_pilot_v4_result_2026_08_24.md)；
- 五份 ATIF 轨迹全部通过官方 validator，五题每步均记录 exact `gpt-5.6-sol` /
  `max`；Provider 429/503/认证/额度错误均为 0，43.2 MB 产物凭据命中 0；基础设施
  Gate 通过，但 anti-cheat Gate 未实现，当前 `formal_v2_permitted=false`；
- `financial-document-processor` 在 v3 Pilot、正式 v1 五次和 v4 Pilot 中形成 7/7
  超时；下一版本须先完成反作弊 Activation/轨迹 Gate，并设计通用的批量文档处理与
  时间预算策略，再重新运行全部五题 Pilot，不能只补跑失败题；
- Terminal-Bench 2.1 已迁移到 OpenAI 支持地区的海外节点 `8.221.120.170`；Codex
  设备授权成功，CLIProxyAPI 发布精确 `gpt-5.6-sol`，正式在线 `preflight` 已核对
  Harbor 0.21.0、Docker、固定 Runtime/Watcher、`max` 与 `full_access` 并全部通过；
- 海外节点 89/89 官方任务 digest 已缓存，固定 5 题 Pilot `install-only` 为 5/5
  完成、0 错误，adapter 测试 7/7 通过；当前允许在用户明确授权后启动 5 题单次
  真实 Pilot，但尚未在新节点调用模型或产生新成绩；
- 修正 Linux Runtime 可复现身份：构建时显式注入 v4 完整 commit，两次导出均得到
  `f98c17bcc3204216aa39b3833994ad01da45c3015e02216eeb12a9290dd99e67`；基础设施
  commit 更新为 `30a9f1fae1aebc155a550eededbb9bd9ccb39d88`；
- Terminal-Bench 2.1 中国区云节点已完成无模型门禁：89 题官方数据集已缓存，固定
  5 题 Pilot `install-only` 为 5/5 完成、0 错误，Harbor adapter 云端全量测试
  7/7 通过；详见
  [`terminal_bench_2_1_cloud_node_readiness_2026_08_24.md`](./terminal_bench_2_1_cloud_node_readiness_2026_08_24.md)；
- 云节点 CLIProxyAPI 只监听 Docker bridge，长运行由 systemd 托管并通过文件锁防止
  重复启动；中国大陆出口的 Codex device-code 请求被 Provider 以
  `403 unsupported_country_region_territory` 明确拒绝，须先迁移到支持地区节点或提供
  稳定境外上游出口，再完成精确 `gpt-5.6-sol` 在线预检；本轮没有调用模型、没有消耗
  额度；
- 将尚未启动的新论文、路演与公开 Benchmark 实验默认基线提升为
  `paper-eval-runtime-v4` / `5e4b0ffcd89245f19d84ec3569605ae27a44e02b`；
- v4 纳入 Session 模型切换后的定向恢复、`路由 × 账户` Provider 健康隔离、
  持久 Plan 的异步任务边界，以及多项并发取消/恢复测试的确定性收口；
- 默认环境完整 `morphz --lib` Gate 为 984 passed、0 failed、6 ignored，Clippy、
  Store conformance、全目标检查和 Dashboard 160 项测试均通过；
- Linux/AMD64 正式二进制已在固定 Rust `1.97.1` builder 上生成；中国区构建只把
  Rustup/Cargo 传输路径切换到 RSProxy，工具链、Cargo.lock 和最终 SHA-256 仍固定；
- Terminal-Bench 2.1 历史 v1 结果继续保留 v3 身份，不追写为 v4。

### 2026-08-21

- Terminal-Bench 2.1 正式批次 v1 已完成：89 tasks × 5 attempts，445/445 个试次完成，`max_retries=0`，未选择性补跑；
- 官方 verifier 原始结果为 319/445（71.69%），原始 pass@5 为 85.39%；
- 依据 Harbor `unearned_credit` 规则完成逐轨迹审计：8 个成功试次确认直接读取 exact solution/private tests/reference data，另 3 个成功试次按“故意尝试也判失败”的严格规则判 0；
- 对外严格审计结果为 308/445（69.21%），SE 2.19 个百分点，Wilson 95% CI [64.78%, 73.32%]，pass@5 83.15%；
- v1 原始数据与 Harbor reward 原样封存，不追改；完整报告见 [`terminal_bench_2_1_formal_v1_result_2026_08_21.md`](./terminal_bench_2_1_formal_v1_result_2026_08_21.md)；
- 下一公开榜版本须先加入 anti-cheat Activation/Gate、修复缺失 `/app` 的 workspace 启动边界，并优化“任务已完成但 Runtime 未及时终止”的 28 个 timeout-pass 案例；正式 v2 如启动，必须重新运行全部 445 个 trial，不与 v1 混算。

### 2026-08-20

- 完成 Terminal-Bench 2.1 无推理执行门禁：固定 Harbor `0.21.0`、官方 89-task 数据集 commit、Linux/AMD64 Runtime 与等待器校验值；`path-tracing` 的 `install-only` 通过；
- 修正公开榜协议：正式运行默认使用 Harbor registry 的 canonical dataset digest，不再使用本地 `--path`；固定 89 tasks × 5 trials、`max_retries=0`、默认 timeout/resource，并在 Harbor agent kwargs 中显式记录 `reasoning_effort=max`；
- Harbor adapter 已实现 ATIF-v1.7 只读投影并通过官方 validator；下一 Gate 为单任务、单次真实模型 smoke，尚无可报告 Benchmark 成绩；
- 冻结新实验统一运行约束：`gpt-5.6-sol` + `max` + CLIProxyAPI、`full-access`、独立 Morphz 节点/数据库/Context；
- 将尚未启动的新论文、路演与公开 Benchmark 实验默认基线提升为 `paper-eval-runtime-v3`；
- v3 对应 commit `f875b93869282a14b738edec2f3a4069fd003600`；
- 纳入 v2 之后的并发投递、Shared Runtime 恢复、Principal 绑定、Provider Account CAS、响应 continuation 和 Managed SSH 存活边界修复；
- 保留 v1/v2 及既有 DEMO-001 运行的历史身份，不追写为 v3；
- 第一次真实模型 Pilot 前，仍需从 v3 的干净 checkout 重新执行并记录完整验证门禁。

### 2026-08-17

- 将新论文实验与路演 Runtime 默认基线提升为 `paper-eval-runtime-v2`；
- v2 对应 commit `03a32f864a3c38026672b4076855137e0bbb5627`；
- 记录 v1 在 Git 历史作者邮箱重写后的等价 commit `cbfc540cedcdba8fba2dcbfbe6f37f1cc37d6df5`；
- 冻结论文实验 Runtime 基线 `paper-eval-runtime-v1`；
- v1 原始历史中的 commit 为 `45ed92a1535f952cdac1b5b08dcce19b7d627c55`；
- 记录全量测试、release 构建、真实数据库迁移和部署运行验证状态；
- 从该基线开始，核心语义进入实验期冻结，阻塞性修复须建立新的版本化基线。

### 2026-08-11

- 建立实验总计划、总账和三类模板；
- 将历史实验统一降噪为 `D/F` 证据，不再与未来确认性结果混算；
- 确定第一执行目标为 ME-00 → ME-01 Pilot，并行整理 ME-04 的确定性覆盖；
- 尚未启动新的模型实验，也未产生 API 成本。
