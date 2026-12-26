# 冻结版 Mac 检查

2026-12-26。仅作本地实验装置验收。依据「优化」回传的第一阶段基线，使用 `7c79238be3d3bd5675d449345518d78a66ddd9ef` 源码归档，Rust 1.97.1，Apple Silicon。主分支已有新提交，未使用浮动 main。未接入真实模型、日常应用、外部任务或付费评分器。

## 入口和隔离

[独立入口](../../../../benchmarks/paper_round2/mac_gate.py)从指定提交构建 morphz-evals 的 release 二进制。Cargo 使用冻结依赖和临时目标目录。检查进程仅收到临时 HOME、TMPDIR 和系统 PATH。输出按次隔离在 `benchmarks/paper_round2/results/`，已由 Git 忽略。编译临时目录自动回收。不覆盖日常可执行文件。该入口没有实跑命令。

```sh
python3 -B -m benchmarks.paper_round2.mac_gate --frozen 7c79238be3d3bd5675d449345518d78a66ddd9ef
python3 -B -m unittest benchmarks.paper_round2.test_preparation benchmarks.paper_round2.test_measurements benchmarks.paper_round2.test_offline benchmarks.harbor.tests.test_summarize_me08_full89_pair
```

## 已检查的范围

- 23 个本地单元检查通过，涵盖资源与恢复、配对统计、逐笔记录和关闭后的清单验证，含两项旧统计器回归。
- 独立临时目录导出同一提交的旧 Harbor 适配器，使用本地原有 Harbor 0.21.0 环境并阻止测试进程联网。ME-09 的 13 项旧装置检查及 2 项 ATIF 投影检查通过。只说明旧 89 题装置的本地契约，不能证明 4.1 已可实跑。
- 首次 ME-06 构建成功。受控压缩和 Morphz 断言、评分器与夹具检查通过，summary.json 已写入，随后进程因找不到文件退出，未生成 checksums.sha256。首次结果按归档失败处理。异常位于写出 summary 之后，未捕获消失文件的路径，不能断言具体原因。原始失败目录保留。
- 第二次仍从同一提交全新构建，先做模拟适配器回放，再做无模型检查。两进程均正常退出。3 套夹具、每套 120 个事件和 12 个检查点。两组共 6 次模拟回放结果一致，5 个评分器检查用例通过。受控压缩和 Morphz 的恢复与隔离检查均通过。进程关闭后独立枚举文件，分别 22/22 和 19/19 与原始清单相符。二次复核也确认标准输出与归档 summary 一致。首次归档错误未在本次复现，其原因仍未确定。

[已脱敏的构建和校验回执](mac_receipt.json)保留源码树、依赖锁、release 检查程序和两套校验清单的 SHA-256 或 Git 对象标识。本机私有目录位于 `benchmarks/paper_round2/results/`，首次目录尾码 `g0w6rl5j`，第二次为 `2068_vsu`。源码、单独的编译目标和成功运行用的检查程序已从临时空间回收。本轮脚本、记录及私有夹具合计约 8 MiB。

本次有效结论仅覆盖无模型事务、模拟适配器、归档与统计装置。两份 ME-06 回执的 real_model_called 和 ready_for_real_model_smoke 均为 false。未验证真实多轮维护、真实跨会话协作、模型能力或账单。后续回传按[逐笔记录](measurements.md)，没有取得的计量明确保留未知。
