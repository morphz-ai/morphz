# ME-06 和 ME-09 逐笔记录

面向冻结提交 `7c79238be3d3` 的[导出器](../../../../benchmarks/paper_round2/measurements.py)和[合成回归](../../../../benchmarks/paper_round2/test_measurements.py)。导出器只处理实验专用的离线 JSONL，逐行读取，每行最多 1 MiB。不会连接用户数据库、监听日常请求或发起推理。以下事件拼接尚未在真实模型上验收。

## 每个物理请求一行

输入行有两个对象。`record` 是冻结版 [ModelUsageRecord](../../../../morphz/src/runtime/types.rs) 的序列化结果，失败无用量时为 null。`evidence` 由装置从同一批次的路由、请求、交付和维护证据明确关联后提供。一次事件汇总多个物理请求时，须先对齐服务方逐笔记录，无法拆分则保留待核，不能复制汇总填充各次请求。

| 信息 | 取值和要求 |
| --- | --- |
| 批次与身份 | 必填 experiment、batch、arm、case_id、phase、status。experiment 为 ME-06 或 ME-09。保留 event_id、sequence、timestamp、context_id、session_id、thread_id、root_turn_id、activation_id、attempt_id、objective_id。重启后更换 process_epoch。 |
| 请求 | route 来自 model_binding.route_id，保留 route_revision 和 physical_model。request_id 必须来自上游请求回执。重试、子任务单列，用 parent_request_id 追溯。previous_request_id 只按同一比较序列关联。缺少请求 ID 时单列，不借用 attempt_id、日志序号或消息摘要。 |
| 维护 | 记录 context_shadow.view 的 new_seed、delta_reason、maintenance_assignment、retry，以及 maintenance_space 的 total、mind、inbox、protected、partial。数据只代表授权视图的估计空间。protected 是 mind 的一部分。未触发告警或证据不足时可能为 null。partial 为真保留其局限。 |
| 提交和重建 | maintenance_receipt_id、maintenance_result 以持久化的事务或压缩回执为准。pressure、owner 和预算决策不等于提交。rebuild_reason 仅取实际重建证据，delta_reason 单独保留。记录重启、压缩、恢复和新旧版本切换。 |
| 传输 | 若有 `provider.prompt_cache.wire_audit` 与 `wire_outcome`，用同一进程、cohort、序号及请求摘要交叉核验。保留 wire_cohort、wire_sequence、previous_wire_sequence、longest_common_input_items、longest_common_content_blocks、tools_changed、route_changed、cold_start。公共前缀的单位为输入项和内容块，不能换算成命中 tokens。 |
| 用量 | 逐项投影 input、cached、ordinary_input、write、output、reasoning、total。miss 等于 input 减 cached，包括可能的写入量。不要把 write 再加到 miss，也不要把 reasoning 再加到 output。零命中纳入分母，未知为 null。 |
| 费用与失败 | 同一实验、批次、组、币种内以 route 和 request_id 去重。冲突回执挂起。actual_micros 需要 invoice_ref 和 currency，simulated_micros 需要 price_version 和 currency，两项分别按百万分之一币种单位。Runtime 内部 charge 或旧价格投影不自动视为实付。HTTP 503、超时、重试、冷启动、子代理、维护及评审均保留原始状态，未取得用量或账单时留空。 |
| 交付 | checkpoint、progress_unit、delivered、planned、delivery_receipt_id、censored。分母在同组同阶段保持一致。仅以实际交付回执记进度。ME-06 对齐事件和检查点，ME-09 对齐目标、分道、任务进度及重启边界。 |

[空间计量逻辑](../../../../morphz/src/orchestrator/context/space.rs) · [传输计量](../../../../morphz/src/provider/protocol_client.rs) · [用量分类](../../../../morphz/src/llm.rs)。仓库链接是定位入口，复现时使用准备锁的提交。导出字段以允许列表筛选，不复制请求正文、工具参数、账号、端点、密钥或原始响应。内部标识仍须私有保存。对外样本先用批次内稳定化名替代标识。

## 应用与复核

以下为虚构的失败回执，用于验证缺失处理，不是实跑数据。可在仓库根目录用 `python3 -B -m benchmarks.paper_round2.measurements` 从标准输入读取。

```json
{"record":null,"evidence":{"experiment":"ME-06","batch":"example","arm":"morphz","case_id":"example-01","phase":"maintenance","status":"failed","http_status":503,"session_id":"session-a","thread_id":"thread-a","checkpoint":"03","progress_unit":"checkpoint","delivered":2,"planned":12,"censored":true}}
```

离线按组调用 `reconcile_requests(rows, basis="actual")` 与 `basis="simulated"`。identified_only 仅覆盖能定位的请求。unidentified_rows 非零、缺少必要用量或失败清单尚未闭合时不报告完整命中率或每成功任务成本。all_identified_and_priced 只检查已供给的行，无法证明无漏记。另对齐启动清单、路由请求清单和账单，核实请求覆盖后再合并同币种机器费用。传输事件、重复账单和用量事件不得重复收费。

ME-06 观察多个真实维护周期，覆盖修订、图片、延迟回查、重启及交付。不要使用人工整理提示。ME-09 固定同版、同任务流和并发，在跨会话、子代理、广播与定向触发场景分别检查授权边界和隔离。两实验的进度曲线分别计算，未结束周期注明截尾。此前「优化」会话观察到的两笔 503 仅作风险提示，未记入本批。
