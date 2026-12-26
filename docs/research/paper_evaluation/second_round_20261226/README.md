# 第二轮复测 · P0 离线核对

此页保留第一阶段的离线结论。购机后的状态和官方版本核验见[云端准备记录](preparation.md)、[冻结版 Mac 检查](mac.md)和[逐笔维护与费用记录](measurements.md)。

2026-12-26，旧材料检查基线 `0c7d2457a`。[交接清单](../second_round_handoff_20261226.md)随后在 `21937becb` 入库，两次提交之间基准程序、旧实验产物和论文均未变化。**没有第二轮成绩，尚未冻结实跑配置。** 本次只读旧材料，全部新增输出独立存放。未联网核验、未访问配额或远程节点、未启动模型、容器或评测，未购买、提交或发布。Runtime 缓存诊断与修复仍归「优化」会话。

[离线复算结果](offline_audit.json) · [独立草案锁](../../../../benchmarks/paper_round2/p0.draft.lock.json) · [复算程序](../../../../benchmarks/paper_round2/audit.py) · [合成测试](../../../../benchmarks/paper_round2/test_offline.py)

## 一、可复用材料

| 实验 | 本次核到的记录 | 第二轮可沿用与缺口 |
| --- | --- | --- |
| ME-06 | [p1.1 结果](../artifacts/me06_long_horizon_p11_20260826/RESULT.md)、[汇总](../artifacts/me06_long_horizon_p11_20260826/summary.json)、[装置事故](../me_06_real_smoke_harness_incidents_20260826.md) | 两臂各 3/3、24/24 字段，Morphz 40 次事务。总量 5,093,621 对 310,336 tokens，16.413 倍。可沿用 120 事件、12 检查点、版本冲突、重启、隔离、语义与精确评分分列。旧报告的临时原始目录本机已无，只核摘要。仅参照组固定压缩一次，未覆盖多次真实压力维护。新测试需记录实际生效的容量和维护原因。 |
| ME-07 | [v2 协议](../me_07_state_bench_protocol_v2.md)、[正式清单](../artifacts/me07_public_agent_systems_formal_one_run_20260827/run_manifest.public.json)、[汇总](../artifacts/me07_public_agent_systems_formal_one_run_20260827/formal_summary.json)、[轨迹审计](../artifacts/me07_public_agent_systems_formal_one_run_20260827/mind_frame_transfer_audit.json)、[人工包](../artifacts/me07_evaluator_human_validation_packet_20260827/README.md) | 可沿用三领域拆分、逐题克隆、快照摘要、训练基线扣除、评分规约及盲化方法。每个评分表各 30 行，均未填写。不能据此声称人工校准完成。新一轮需核对当前 Agent Learning 协议、参考实现和评分器，再建同一版本 0/10/30/100 嵌套快照，优先比较 0/100。 |
| ME-08 | [同期原分](../artifacts/me08_terminal_bench_full89_contemporaneous_pair_20260827/paired_summary.json)、[隔离组](../artifacts/me08_current_runtime_d6e6d80_all89_20260828/RESULT.md)、[缓存 A/B](../artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/RESULT.md)、[复评](../artifacts/me08_prefix_cache_ab_89adf73_verifier_recheck_20260830/RESULT.md)、[Codex 复核](../artifacts/me08_codex_full89_timeout_recheck_20260830/RESULT.md) | 可沿用任务键配对、失败保留、原始奖励和本地审计分栏、冻结终态对称复核、主机采样。旧版 89 题与新题集独立报告。同名题也须比对任务、环境和评分器摘要。 |
| ME-09 | [r6 结果](../artifacts/me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828/RESULT.md)、[顺序与分道](../artifacts/me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828/me09_task_manifest_v1.json)、[审计](../artifacts/me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828/RUN_AUDIT.json)、[可见性](../artifacts/me09_shared_context_full_r6_d6e6d80_max_sessions_50_20260828/frontier_audit.json) | 对照组文件摘要、任务顺序、89 个运行版本、8 个会话与目标均对齐。有 9 次 Agent 超时，其中 8 次计零。逻辑 tokens 为隔离组 3.127 倍，结果相关正迁移 E3 为 0。可沿用分道和隔离断言，新增子代理、广播与定向触发覆盖。旧原始数据库未重新读取。 |

**排除记录。** [ME-07 v1 A-MEM](../artifacts/me07_state_bench_artifact_gate_20260826/RESULT.md)只供持久化回归，[Qwen 中止](../artifacts/me07_qwen_substitute_aborted_20260826/RESULT.md)仅留事故记录。ME-08 的 [40+49](../artifacts/me08_terminal_bench_all_89_20260826/RESULT.md)、定向重试和中间版本单列，[d5a5fb8 提前停止](../artifacts/me08_prefix_cache_d5a5fb8_all89_20260830/STOPPED_EARLY.json)禁止拼接。ME-09 [额度中止前 43 题](../me_09_shared_context_interim_stop_audit_2026_08_27.md)仅作诊断，r3/r4/r5 有 Harness 污染，不能作为无 Harness 对照。

## 二、复算与差异

### ME-07 的有效分母

[候选锁 rev.2](../../../../benchmarks/state_bench/protocol_lock_v2_revision_2_candidate.json)写 5 轮、2,250 次。[正式修订](../artifacts/me07_public_agent_systems_formal_one_run_20260827/run_manifest.public.json)改为 1 轮，每领域训练 100 条、留出 50 题，三领域共 150 个配对单元，三臂 450 次终态。旧版本为 STATE-Bench 0.8.1 `5644b18`、Letta 0.16.8、Mem0 2.0.19 向量检索参考组、Linux Morphz `2249878`，采用更新评分器，不能充作官方榜单成绩。

| 系统 | 通过 / 全部 | 有评分 | 终止计零 | 留出 Agent tokens |
| --- | ---: | ---: | ---: | ---: |
| Morphz | 122/150 | 149 | 1 | 138,942,200 |
| Letta | 93/150 | 143 | 7 | 40,143,631 |
| Mem0 参考组 | 96/150 | 146 | 4 | 7,364,662 |

[完成回执](../artifacts/me07_public_agent_systems_formal_one_run_20260827/formal_run_complete.json)显示 439 次 runner 成功、438 条有评分。Morphz 轨迹中客服、购物、旅行分别通过 39、38、45 题，客服有一条评分缺失。按 49、50、50 个有评分克隆扣除训练历史，`3,555,918,978 − 3,416,976,778 = 138,942,200`。该数不含训练和评审开销。Letta 和 Mem0 按公开汇总回算，缺少全量逐题三臂评分行，未独立重建配对自助区间、置换检验与 Holm 校正。

### ME-08、ME-09 逐题对齐

每行独立配对 89 题。四格依次为左独赢、右独赢、共同通过、共同失败。双侧精确 McNemar 只使用不一致题。对有区间的记录沿用旧统计器，按任务重采样 10,000 次，种子 `20260827`，区间单位为百分点。

| 左组对右组 | 通过数 | 四格 | 95% 差值区间 | p |
| --- | --- | --- | --- | ---: |
| `4bbc3d6` 对同期 Codex 0.149.1 | 72 / 74 | 7、9、65、8 | [−11.24, +6.74] | 0.803619 |
| `d6e6d80` 对冻结 Codex | 72 / 74 | 6、8、66、9 | [−10.11, +5.62] | 0.790527 |
| `89adf73` 缓存对照组对增量组，首轮 | 72 / 71 | 6、5、66、12 | — | 1 |
| 同一缓存 A/B，事后复评 | 74 / 73 | 6、5、68、10 | — | 1 |
| `89adf73` 复评对照组对冻结 Codex，跨运行 | 74 / 74 | 7、7、67、8 | [−7.87, +7.87] | 1 |
| ME-09 r6 共享对 `d6e6d80` 隔离 | 70 / 72 | 5、7、65、12 | [−10.11, +5.62] | 0.774414 |

- [实验总账](../experiment_registry.md)记录 `d6e6d80` 的 72/89，与 `4bbc3d6` 相差 12 道逐题判定。仓库[中文预印本第 14 页](../../../../website/public/paper/morphz_nondeterministic_cognitive_symbol_evaluation_preprint_zh.pdf#page=14)和[英文第 17 页](../../../../website/public/paper/morphz_nondeterministic_cognitive_symbol_evaluation_preprint_en.pdf#page=17)采用 `89adf73` 复评后的 74 对 74。两系统运行日期、服务账号不同，差值为零不足以证明等价。
- 缓存 A/B 从 5 条复核记录中恢复 4 个通过。Codex 的 3 次 Agent 超时已有评分，其中 1 次通过，原分不变。独立的本地完整性检查中 `d6e6d80` 和 Codex 各标记 1、2 题，严格分分别为 71、73，仍保留原始奖励 72、74。
- [跨运行汇总](../artifacts/me08_latest_fixed_runtime_vs_frozen_codex_20260830/summary.json)的 Morphz 缓存率字段为 29.7884%，与[缓存审计](../artifacts/me08_prefix_cache_ab_89adf73_all89_20260830/CACHE_AUDIT.json)首题相同。整批为 `19,721,216 / 66,006,703 = 29.8776%`，论文的 29.88% 可复算。增量组为 86.2710%。每臂各 2 题无 usage，仍保留在任务分母。另有 Codex 命中率、总词元降幅和墙钟降幅的小数差异，见 JSON 的 `latest_summary_discrepancies`，不改变论文展示精度。没有用汇总表推断实付账单。

### 归档完整性

23 个目录、245 个已跟踪文件已固定本次内容指纹。16 份历史校验清单共 213 条，209 条直接匹配，含本地存在但未入 Git 的 6 份复评 `trial.log`。只靠全历史 Git 克隆仍可能缺这 6 份日志。其余 4 条按本地 Git 原对象复核，均可还原。这里只固定现状与历史证据，不回写历史摘要。

| 与旧清单不符的文件 | 原摘要匹配的提交 | 后续变化 |
| --- | --- | --- |
| ME-07 `protocol_lock.json` | `7ec9300b4` | `81382311b` 更新 v1 Gate 状态 |
| ME-07 学习产物 Gate 报告 | `04851d5fe` | `e90a833f2` 补充 v1 历史范围 |
| ME-08 早期 40+49 报告 | `04851d5fe` | `712d40e23` 澄清修复前基线 |
| ME-09 r4 报告 | `46b1f97d2` | `54ff5c531` 标注 Harness 污染 |

## 三、P0 状态与下一步

**版本。** [旧锁](../../../../benchmarks/harbor/toolchain.lock.json)的 Harbor 0.21.0、TB 2.1、registry `sha256:7d7bdc1c…a0699a` 与旧试验身份对齐。旧锁当前 Runtime 字段另指实验构建，不能代替各批实际二进制。旧启动器锁定 Harbor 0.21.0、Codex 0.149.1，多次尝试和统计器含 89 题假设。本机静态检查为 Darwin arm64，Harbor 安装元数据 0.21.0、Codex 包 0.177.4、Morphz release 为 arm64 Mach-O，均未启动。未验证未来 Linux 节点实际启动的二进制、模型路由或权限。

本机 Harbor 的 89 个旧题包，题名与旧配对集合完全一致。按 0.21.0 单步包路径和文件摘要重算，89/89 匹配本机缓存目录名。这不能独立证明上游 registry 内容。旧题主容器声明如下，单位沿用 `task.toml`。

| CPU | memory_mb | storage_mb | GPU | 题数 |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 2048 | 10240 | 0 | 68 |
| 1 | 4096 | 10240 | 0 | 10 |
| 1 | 8192 | 10240 | 0 | 5 |
| 2 | 4096 | 10240 | 0 | 3 |
| 4 | 8192 | 10240 | 0 | 3 |

**新题集仍待证实。** 本次可见的 4.1 信息来自交接清单，未找到可验证的本地官方清单。`v4.1.0`、63 个 CPU 任务和另 3 个 H100 任务均为预期。新锁中 registry、任务摘要、环境、评分器和实际工具版本留空。后续取得可信快照后，先单独核 CPU 清单。完整版到位再逐题检查 CPU 子集、资源、时限、评分器和运行设置，匹配后才允许讨论合并。`validate_inventory` 只检查归一化字段与两清单一致性，不能认证来源。未核实 STATE-Bench 当前协议、额度、计价、节点或上游可用性。

**采样与恢复草案。** 首轮每题每臂一次、无任务重试，种子 `20261226`，按任务名与种子确定顺序，交替先启动侧。合成 63 对共 126 条，Morphz 先 32 对、Codex 先 31 对。新批次和元数据变化生成不同身份。初次原始奖励永久保留，复评和异常单列。已记零分不补跑，已启动但结果未知、无评分的项挂起核对，只有未启动项进入待办。缺项未解决时不输出整批配对估计。当前只在内存回放合成回执，未验真实进程中断或持久化。正式批次前还需锁定模型、工具、权限、版本、时限、定价、并发和缺项规则。

**资源。** 重新汇总两份整机采样，均为 16 逻辑 CPU。负载均值不代表 CPU 使用率，采样峰值也不能排除短时限流。

| 历史窗口 | 样本 | 1 分钟负载均值 / P95 / 峰值 | 已用 GiB 均值 / P95 / 峰值 | 运行容器峰值 |
| --- | ---: | --- | --- | ---: |
| ME-08 缓存 A/B，8+8 并发 | 226 | 5.44 / 15.39 / 25.65 | 5.14 / 7.71 / 9.62 | 18 |
| ME-09 r6，8 并发 | 316 | 1.45 / 4.35 / 19.03 | 4.09 / 5.81 / 8.88 | 10 |

Linux/amd64、8 vCPU、32 GB、200 GB SSD 是待验证预算。合成校验按十进制 GB 换算，保守合计主容器、附属服务、评分器与显式宿主预留。两道旧版 4 CPU 题已占满 8 CPU，不能按题数均分。后续先单独试普通、带服务和重题，再从两臂合计 2 并发测至 3；按完整配对分批，超预算题单独排队或换足额节点。保留官方时限。采集容器 CPU 时间和限流、峰值内存、磁盘、冷启动、排队、模型等待、评分和端到端耗时。没有新试跑数据，不能报价或承诺机器容量。

**成本。** 每臂、每批、每币种分账，路由与请求 ID 一起去重。保留冷启动、失败、维护、重试、子任务和评分，按阶段单独对账。首请求计入主结果，显式零命中保留，缺测单列。推理量属于输出子集。每成功任务成本取整批模型费加机器费除以通过数，零成功或费用未对齐时留空。实付和价表模拟分别计算。旧轨迹未覆盖全部请求边界，不能据此反推第二轮训练回本点。

## 四、离线复现

在仓库根目录用 Python 3.11+ 和含上述历史对象的本地 Git 仓库运行。以下命令不调用启动器。默认仅向标准输出打印。无旧缓存时去掉 `--legacy-cache` 及路径，包检查项将为 `null`。

```sh
python3 -B -m benchmarks.paper_round2.audit --legacy-cache "$HOME/.cache/harbor/tasks/packages/terminal-bench"
python3 -B -m unittest benchmarks.paper_round2.test_offline benchmarks.harbor.tests.test_summarize_me08_full89_pair
```

本机通过 12 项合成测试和 2 项旧统计器回归。合成元数据样例见 `test_offline.py`。后续独立结果目录为 `benchmarks/paper_round2/results/`，预留给按批次隔离的试跑及正式记录。原 `artifacts/`、旧锁、论文、实验总账及应用环境保持原样。
