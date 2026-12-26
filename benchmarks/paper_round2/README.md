# 第二轮实验与复算

[实测总账](../../docs/research/paper_evaluation/second_round_20261227/README.md) | [逐项状态](../../docs/research/paper_evaluation/second_round_20261227/STATUS.md)

## 本地复核

只运行离线测试时，执行 `python3 -B -m unittest discover -s benchmarks/paper_round2 -t .`。该命令不启动模型、容器或云资源。公开摘要和私有运行目录分开保存。`results/` 只将忽略规则纳入版本库。不要把账号、临时令牌、题面、评分器原始输出和 SQLite 库写进论文目录。

- `audit.py`、`offline.py` 和 `measurements.py` 对应前期审计、未执行的草案及其数据契约。历史准备锁和候选构建锁各自保留。
- `control_replay.py`、`training_proof.py`、`reconcile_live.py` 和 `paper_status.py` 分别核对项目原始评分、训练前缀、实际用量和论文分母。`paired_statistics.py` 按任务标识配对，在完整子集上计算统计量。中断、迟到、费用未知和未返回有效分数分别保留。
- `ecs_export.py` 只读处理实验目录内的 Harbor 回执和采样，向标准输出写一个 JSON 对象。容器侧的出站摘要、物理模型、推理深度、HTTP 状态、响应标识和各用量字段一同排序后计算摘要，供另一端核对。结果文件放在私有运行目录的 `analysis/ecs.json`。
- 各评分文件和计量记录须来自同一批次。复算顺序见[复算说明](../../docs/research/paper_evaluation/second_round_20261227/README.md#复算)。`training_proof` 另需三个参数，依次为私有运行目录、上游 STATE-Bench 根目录、含训练顺序的论文证据目录。

## 运行材料

冻结对象是 `b613e38c2a366233dda5a47799e9e2d91f0c15db`。Mac 和 Linux 从同一树分别构建 release。保持其原生策略。全套模型调用使用预先授权的本机 Responses 服务，计量器没有传递真实密钥给执行节点的接口。

1. `mac_gate.py` 以指定提交的独立源码归档运行无模型和模拟检查。只有评测程序导出副本使用 `overlays/` 中的变更。每份补丁可在独立的冻结副本根目录用 `git apply --check` 验证。对 ME-07 的 Python 变更可直接应用 `py-state-v2.patch` 或用 `state_overlay.py` 生成一次，避免重复应用。
2. `runners/` 保留评测参数和工作目录关系。Mac 工作根目录下的 `src` 对应工具导出副本，`upstream` 对应锁定的 STATE-Bench 和独立 Python 3.12 环境，`home` 用于隔离配置，`metadata` 保存任务顺序。将本地启动脚本、`state_cell.py` 和 `session_pairs.py` 放在此工作根。模型服务只从计量器启动环境读取本机 `MORPHZ_EVAL_KEY` 和 `MORPHZ_EVAL_BASE_URL`。归档中的批次包装已去掉特定机器的凭据获取过程。运行试验会产生真实请求。
3. `state_cell.py` 运行单个独立克隆。调度器要求预先冻结领域快照及其完整摘要。已发出请求或存在结果目录的样本禁止自动重做。队列并发上限从工作目录 `state-workers` 读取。训练和留出测试分开，保留每次非成功返回。计分服务器偶发的传输重试归在原尝试内。
4. Linux 运行材料在固定的隔离实验根目录。用 `ecs_queue.py` 校验初始 8 核计划，`ecs_large.py` 和 `ecs_compose.py` 验证大规格补充安排。省略启动参数时只生成或核对清单。运行需要事先准备好锁定的题包、执行程序、每容器独立转接、经验证的临时隧道及宿主服务。三个脚本共用互斥锁，已存在的尝试只读取状态。云端根目录和临时授权均不属于可分发材料。
5. `paired_agent.py` 上传当前臂所需文件，`runners/trial.sh` 走 Harbor 的标准任务入口。`resource_meter.py` 保存 15 秒粒度的 cgroup 数值，`watcher.Dockerfile` 构建与冻结版 SQLite 一致的终态读取工具。脚本不包含购买、变配、发布或提交成绩的动作。
