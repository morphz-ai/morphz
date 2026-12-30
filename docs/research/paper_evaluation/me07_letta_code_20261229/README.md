# ME-07 · Letta Code 0.34.128 独立复测

[Results by system](export/systems.csv) · [150 paired tasks](export/paired.csv) · [Request ledger](export/me07-letta-code-requests.csv)

Letta Code 0.34.128 passed **116/150** tasks with **32.036M W** of measured usage. In the paired data, `lc_*` denotes this run and `letta_*` denotes the earlier Letta 0.16.8 control.

本报告对应仓库首页与论文的 STATE-Bench 0.8.1 三方对照。2026 年 12 月 29 日 19:14 至 20:55（北京时间），本轮只复测了 Letta Code 0.34.128。三个领域分别从空白状态串行学习 100 条轨迹，再从各领域的学习终点创建 50 个独立副本，每个副本答一道题。三组学习顺序及 150 道题的指纹一致。

Morphz 数据来自[当天下午的布局复测](../me07_layout_20261229/README.md)，OpenClaw + Mem0 数据来自[同日原批次](../full_20261229/README.md)。下午报告中的 Letta 0.16.8 连续历史组（122/150，45.943M W）仅作历史参考。逐题表中，`lc_*` 对应 Letta Code 0.34.128，`letta_*` 对应旧组。

## 结果 · Results

| 系统 | 客服 | 购物 | 旅行 | 通过 | 学习 W | 作答 W | 合计 W | W / 通过 | 缺用量请求 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Morphz 4b04b5051 | 43 | 37 | 42 | 122/150 | 8,605,066.90 | 22,510,290.90 | 31,115,357.80 | 255,043.92 | 20 |
| Letta Code 0.34.128 | 39 | 34 | 43 | 116/150 | 5,476,252.45 | 26,559,458.25 | 32,035,710.70 | 276,169.92 | 0 |
| OpenClaw + Mem0 | 39 | 32 | 43 | 114/150 | 22,235,277.35 | 34,155,337.50 | 56,390,614.85 | 494,654.52 | 41 |

每个领域 50 题。W 按未命中输入 + 0.05 × 命中输入 + 5 × 输出计算，输出已含推理。仅累加已知用量，包括未通过题和系统原生压缩。模拟器与判分开销独立列账。缺失值保留未知，W 不等同于账单。

在配对题中，Morphz 与 Letta Code 共同通过 111 题，仅 Morphz 通过 11 题，仅 Letta Code 通过 5 题，双方均未通过 23 题。按已知用量计算，Morphz 全程少 920,352.90 W（2.87%），每通过一题少 7.65%。剔除各自每题首次 Agent 尝试，单看作答，Morphz 为 18,487,245.70 W，Letta Code 为 18,221,479.25 W，Morphz 高 1.46%。Morphz 学习和答题分别有 9 笔和 11 笔请求缺少用量。若未知支出超过上述差额，全程排序可能变化。

## 本次实测账本

| 阶段 | 请求数 | 输入 | 命中 | 未命中 | 输出 | 其中推理 | W |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 学习 | 635 | 76,790,756 | 75,497,009 | 1,293,747 | 81,531 | 218 | 5,476,252.45 |
| 作答 | 1,265 | 236,528,864 | 221,969,085 | 14,559,779 | 180,245 | 9,417 | 26,559,458.25 |
| 系统合计 | 1,900 | 313,319,620 | 297,466,094 | 15,853,526 | 261,776 | 9,635 | 32,035,710.70 |
| 另列模拟与评分 | 724 | 3,170,503 | 0 | 3,170,503 | 96,994 | 24,337 | 3,655,473.00 |

2,624 笔真实请求全部取得用量。系统命中率 94.94%。原生压缩共 52 次，学习 2 次，旅行答题 50 次，已含 662,231.90 W。旅行每个独立副本都触发压缩，紧随压缩的首笔请求累计未命中 7,056,059 个输入 Token。这是观察值，不能全部视作压缩导致的增量。

349 笔响应包含多个工具调用，共包含 1,237 次调用。全部 2,005 次调用中，342 次在学习期，1,663 次在答题期。每个调用 ID 均在下一个常规 Agent 请求中找到对应输出。两项同名不同参数、两项不同工具均在预检中核对通过。多工具响应不等于同时执行所有有依赖的物理操作。

## 执行与证据边界

- npm 正式包 @letta-ai/letta-code 0.34.128，gitHead d9219f0e84e1dc3473c92d8b74fcca8df069d5ae，校验 npm SHA-512 后核对 CLI 版本。独立 Node 24.22.1，使用官方本地后端与非交互 stream-json。采用官方 provider mod 对接现有本地 Responses 计量器。没有修改官方发行包。
- 采用 gpt-6.3-astra、high、262144 配置，逐笔检查实际出站。常规 Agent 请求以原生模型设置及 sampling_params 显式开启 parallel_tool_calls。模拟器、判分和摘要按自身请求类型核算。禁用额外技能与独立后台反思。原生工具为 Memory、Read、Edit、Write。答题时按领域注册 11、18、17 个题包工具，使用原环境的处理函数。每域 100 条的学习顺序、题目、15 轮规则、模拟和评分脚本保持一致。本次为指定 Astra 模型下的本地复测。
- 训练保留同一会话与 MemFS，不逐条重置，不手工摘要。训练收尾时仅将模型待提交的原生文件改动保存成 MemFS Git 检查点。作答使用独立文件副本，替换副本的学习指令为原题系统指令，并清除副本中派生的系统提示缓存，由 Letta Code 重新编译。原快照哈希保持不变。所有作答请求均检查实际指令及训练指令缺席。首笔可见学习原文条数分别为 71、100、72，已压缩部分以系统原生历史保留。预检确认跨目录读写和非指定外连被阻断。
- 学习与答题分别在独立目录记录。训练从 3 个空白 Agent 开始，各自的 50 个副本从相同终点恢复。无需用户工具审批，无额外 16 轮往返截断。三域正式首条与首题直接计入。初始预检中的配置失败与模拟回执只留在离线工作目录，不计入正式成绩。

## 复核入口

- [冻结版本与配置](release.json) · [三方汇总及历史对照](export/systems.csv) · [逐题配对](export/paired.csv) · [评分分项](export/scores.csv)
- [学习顺序与用量](export/me07-letta-code-train.csv) · [300 条学习记录](export/me07-letta-code-episodes.csv) · [150 题作答](export/me07-letta-code-holdout.csv) · [逐笔用量](export/me07-letta-code-requests.csv)
- [工具与压缩](export/tool-coverage.csv) · [评测开销](export/evaluation.csv) · [Morphz 缺测](export/morphz-unknown.csv) · [原始核验摘要](export/verified.json)

本页整理自当晚的独立复测报告。冻结配置及脱敏数据与原归档逐文件校验一致。公开版省略了私有题面、会话快照和本机预检路径。

在仓库内进入本目录，用 Python 3 运行[离线核算脚本](verify.py)。它按领域、题号和题目摘要匹配各组，核对学习顺序，按记录重算通过数及已计量的 W。无需模型或 API 密钥。

```sh
shasum -a 256 -c SHA256SUMS
python3 -B verify.py
```

W = uncached input + 0.05 × cached input + 5 × output. Measured usage includes training, answers and native compaction. Simulator and judge calls are separate. Usage is missing for 20 Morphz requests and 41 OpenClaw + Mem0 requests. The 2.87% gap may change if missing usage is recovered.
