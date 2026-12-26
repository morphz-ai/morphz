# 第二轮 P0 准备和复核记录

2026-12-26。本文续接[第一阶段的离线核对](README.md)，只记录云端准备和 Mac 无模型检查。尚无第二轮模型成绩、正式试跑或账单。旧协议、旧锁、原始成绩和用户日常环境均独立保留。

[机器可读版本锁](../../../../benchmarks/paper_round2/p0.preparation.lock.json) · [逐笔记录说明](measurements.md) · [冻结版 Mac 入口](../../../../benchmarks/paper_round2/mac_gate.py) · [原始交接](../second_round_handoff_20261226.md)

## 目前能做什么

| 模块 | 已完成 | 正式评测前还缺什么 |
| --- | --- | --- |
| Mac | 已取得「优化」回传的第一阶段基线 `7c79238be3d3bd5675d449345518d78a66ddd9ef`。以该对象导出源码，单独构建 release，保持原有维护策略。 | 机器检查与真实模型成绩分列。后续要验证实际模型、路由、档位、容量和逐笔回执。 |
| 东京 ECS | 8 vCPU、标称 32 GiB、200 GiB。系统识别约 30 GiB 内存。准备目录约 1.7 GiB，核验后磁盘可用约 183 GiB。 | 未启动 Docker 服务和任务容器。实测主机预留、磁盘峰值、冷启动、限流和并发。 |
| ME-08 | 已核对 63 题 CPU 子集与 66 题全集，准备 63 对顺序及资源清单。 | 冻结 Linux 二进制和 watcher，适配新版 CLI，核实有效权限、定价、额度，分层试跑。 |
| ME-07 | 固定协议文件、三个领域各 100 个训练轨迹的 Git 对象和嵌套次序。 | 尚未抽取经验、生成训练快照或运行评审。参考系统的版本和行为仍需验证。 |
| ME-06 / 09 | 准备脱敏投影、独立费用口径、交付与维护证据字段。 | 真实请求关联、跨压力周期和交付复核。缺失计量不得填零。 |

## 云端工作区

仅在新购东京实例的 `/opt/morphz-paper-r2` 操作。管理通道为阿里云云助手，未配置新登录密钥、模型密钥或入站端口。没有把用户的 Mac 个人目录、数据库、凭证或日常会话传上去。服务器处于按量运行状态。下单页当时估算每小时 2.616945 元，连续运行 24 小时约 62.81 元，公网出流量另计。空闲也要计时，实际开支以账单为准。没有设置定时释放或关机。

| 路径 | 作用 |
| --- | --- |
| `locks/phase`、`locks/paired.resources.json` | 准备标志 PREP_ONLY，所有 63 对均关闭。标志用于验收，不能替代权限控制。 |
| `metadata/{cpu,full,patch,old-pinned}.registry.json` | 保留不同版本的注册摘要与任务包映射。原始预览保存在 `metadata/v410.cpu-preview.json`，不得拿预览做正式输入。 |
| `metadata/file-summary/`、`metadata/hub-resources/`、`locks/compose/` | 官方文件清单摘要、生效资源和已核对的多服务声明。 |
| `metadata/state.training-order.json` | 训练清单以每个领域内路径排序后取前缀，只含路径和 Git 对象。训练排序键为 SHA-256 的输入字节 `20261226`、一个 NUL、完整相对路径。 |
| `tools/harbor/`、`tools/reference/`、`tools/docker/` | Python 3.12.16 隔离环境、Codex CLI 与独立 Buildx 插件目录。Harbor 0.31.0 和 Codex CLI 0.180.0 均已实际读取版本，115 个 Python 包的依赖关系检查通过。 |
| `scratch/rust-1.97.1-oci/` | 按仓库 Dockerfile 中的 Rust 索引摘要缓存 linux/amd64 的清单、配置及 5 层。首次下载工具缺系统策略文件，改用官方 crane 下载并逐层验证。未修改安全策略，尚未导入 Docker 或构建 Linux Runtime。 |
| `pilot/`、`formal/`、`raw/` | 分隔预试、正式和私有原始资料。封存时文件总数为 0。 |

云端只读复核命令如下。先比对本地准备锁的 `seal_sha256` 再校验下层文件。两层分别 14 和 227 条。工具版本的读取没有检验运行任务所需的登录态。

```sh
cd /opt/morphz-paper-r2
sha256sum locks/seal.sha256
sha256sum -c --quiet locks/seal.sha256
sha256sum -c --quiet locks/metadata.sha256
cat locks/phase
find pilot formal raw -type f | wc -l
```

## ME-08 数据集和资源

[4.1.0 发布说明](https://github.com/harbor-framework/terminal-bench/releases/tag/v4.1.0)写作 `terminal-bench-cpu`。该名称在 Harbor 0.31.0 返回 404。使用 [Harbor Hub 的正式登记名](https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench-cpu-only/latest/versions)成功解析，并锁定实际摘要。所有版本均避免使用浮动 latest。

| 记录 | 范围与核对结论 |
| --- | --- |
| `terminal-bench/terminal-bench-cpu-only@4.1.0` | 63 个任务，逐一比对名称和包内容摘要，63/63 与 4.1.0 全集一致。 |
| `terminal-bench/terminal-bench@4.1.0` | 66 题。多出的 3 题声明 H100，未采购或运行。 |
| [全集 4.1.1](https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench/latest/versions) | 从版本目录按内容摘要读取。66/66 包相同，数据集总摘要不同，保留作参照，未切换。 |
| 2.1 旧锁 | 按旧内容摘要恢复 89 个任务标识。与新版全集同名数为 0，同名且同摘要数为 0。 |

核对了总部署清单中的 2,869 个文件条目。每题独立聚合 environment 和 tests 相对路径及内容摘要。Git 标签中的 task.toml 原始字节摘要与注册包对上的数量为 0/66，不能把 Git 目录视为正式分发包。用同版 Harbor 对两端分别解析主环境、独立评分环境的 CPU、内存、磁盘、GPU 类型与数量、构建和执行时限，66/66 的这些字段相同。11 份 Compose 也有字节差异。已从正式归档独立提取并验证这 11 份文件，服务资源字段全部一致。没有宣称全部任务文件已逐字节重建，也没有执行题目、测试脚本或参考解。

63 题主容器分别为 2 核 44 题、4 核 13 题、8 核 5 题、16 核 1 题。全部采用独立评分环境，缺省时复制主环境，CPU 组 5 题显式覆盖，其中一题从 4 核升至 8 核。Agent 声明时限都是 28,800 秒，评分器 60–7,200 秒。时限是上界，不能用来报价。

| 互斥分组 | 题数 | 准备决策 |
| --- | ---: | --- |
| 普通候选 | 47 | 主容器和评分器均小于 8 核，未发现 Compose。先单题测量，再决定总并发 2 或 3 是否可行。 |
| 需核服务 | 9 | 核数低于 8，另含 Compose。先核对附属服务峰值。 |
| 缺宿主余量 | 6 | 任一阶段达到 8 核，含 2 道 Compose 题。实测前不能保证本机满足时限。 |
| 需更大节点 | 1 | 声明 16 核，保留缺项，不缩减资源或放宽时限。 |

11 份 Compose 共 27 个附属服务，仅 1 个显式指定 CPU 限额，均未明确给出内存或磁盘限额。未给出的字段保留未知。先实测阶段是否重叠，再决定预留，不把峰值的较大者当成可并发证明。配对沿用草案种子 20261226，按任务排序交替首发，Morphz 先 32 对、Codex 先 31 对，合计 126 次计划尝试。尚未启动任何一对。

## ME-07 协议边界

当前 [Agent Learning 协议](https://github.com/microsoft/STATE-Bench/blob/9f947e10e4be541535548e0b95651225afbafa1d/docs/AGENT_LEARNING_TRACK.md)和[评审设置](https://github.com/microsoft/STATE-Bench/blob/9f947e10e4be541535548e0b95651225afbafa1d/state_bench/configs/eval_protocols/gpt54.json)均已核对。版本仍标为 0.8.1，源码提交和旧实验不同。三领域各 100 条训练、50 个留出，正式协议要求 5 轮、只读检索 top-k 为 3、模拟器和评审使用锁定的 GPT-5.4。旧实验只执行一轮并更新过评分器，保留独立分母。若每系统按官方轮数完整运行则有 750 次留出尝试，三系统合计 2,250 次，属于工作量计算。

PyPI 观察到 Letta 0.34.12 与 mem0ai 2.2.1，旧参照为 0.16.8 和 2.0.19。新版本尚未确认为对等参照。先按同一 Runtime、训练顺序和独立克隆比较 0/100，再扩到 10/30。学习资料仅取训练轨迹。分开记录训练、推理、评分和克隆开销。没有调用评审模型。

## 实跑前的顺序

1. 固定以上提交和独立结果根。使用 release 产物，比较实际启动的哈希。Mac 检查见[本地记录](mac.md)。
2. 确认两端原生工具、权限、上下文上限、实际模型、物理路由、推理档位和价表。准备值沿用旧锁的 max，未核实际能力前不得静默降档。旧 ME-06 实跑入口有固定压缩点、旧容量和默认 profile，旧 ME-08/09 启动器有旧版本及 89 题假设，均不直接用于第二轮实跑。
3. 先测中断恢复、记录完整性和运行装置，明确可用额度、单批预算与停止条件。保存失败尝试，任务重试与请求重试分开。若维护策略、运行二进制或协议发生变化，另建批次。
4. 依次安排普通、多服务和重资源预试。核实限流、内存峰值、磁盘、水位、排队、模型等待、评分和交付耗时。没有足额资源的样本保持缺失，试跑不混入正式配对。未启动付费评测或新增资源。
