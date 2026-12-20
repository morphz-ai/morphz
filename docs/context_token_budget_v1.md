# Context Token Budget v1

## 1. 目标

Morphz 的 Context 是可维护、可换入换出的认知工作集，不应被 Provider 的最大
Context Window 被动决定其大小。Token Budget 因此分成两个层次：

- **Provider + Model 物理容量**：Operator 在配置文件中声明，表示当前端点对该精确
  模型名所允许的输入上限。
- **Context 请求预算**：用户可以为某个 Cognitive Context 单独设置；不设置时使用
  当前模型的物理容量。

核心请求路径不调用远端 token 计数或探测接口。未声明模型容量时，沿用 Runtime
全局 `orchestrator.context_hard_token_limit` 作为固定保底值。

## 2. 配置

模型能力按照 **Provider ID + 精确 Model Name** 配置：

```toml
[llm]
provider = "proxy"
model = "model-large"
models = ["model-large", "model-fast"]

[providers.proxy]
protocol = "openai-responses"
base_url = "http://localhost:8317/v1"

[providers.proxy.models."model-large"]
context_window_tokens = 1000000
max_output_tokens = 32000

[providers.proxy.models."model-fast"]
max_input_tokens = 240000
max_output_tokens = 16000
```

物理输入上限按以下优先级求值：

1. `max_input_tokens`
2. `context_window_tokens - max_output_tokens`
3. `orchestrator.context_hard_token_limit`

三个模型能力字段都必须大于零。若 Context Window 无法扣除 Output Allowance，配置
不会产生有效模型输入容量，Runtime 使用固定保底值。

## 3. Context 预算语义

每个 Cognitive Context 持久化：

```text
requested_hard_token_limit  用户请求值；NULL 表示自动
token_budget_revision       独立的 CAS revision
```

Runtime 在每次求值前，结合当前模型重新计算：

```text
effective_hard = min(requested_hard 或 physical_prompt, physical_prompt)
soft           = effective_hard - floor(effective_hard / 5)
reserve        = clamp(floor(effective_hard / 8), 1, effective_hard - 1)
critical       = effective_hard - reserve
```

`requested` 与 `effective` 必须分开保留。用户可以在大模型下请求 500k，临时切换到
240k 模型时 effective 会被钳制为 240k；切回更大模型后仍恢复为请求的 500k，而不是
丢失偏好。

模型切换和预算修改只影响随后开始构造 Context Encoding 的 Evaluation，不中断已经
发给 Provider 的请求。

### 3.1 提醒与维护

以 262,144 的输入容量为例，209,716 开始评估预警，229,376 进入临界维护。最后
32,768 为临界维护预留。极小窗口的预留最多为硬上限减一。处理顺序如下。

1. 低于预警线时照常执行。写入持久事实、用户明确要求的整理、权限校验和事务预算沿用原有规则。
2. 进入预警区后，使用本会话、模型和计数器下的可比用量。取最近一次实测增长与本次估计
   相对上次实测的增长，两者较大者按两步留出空间，至少留出维护预留的四分之一。
   使用估算时，如果上一笔同一校准条件下的实测输入超过当时的预测，还要保证余量能覆盖
   这次低估。各项取最大值，避免重复累加。预测误差只影响提醒时机。
   距临界线超过这一余量时延后提醒。首次请求或工具、媒体等校准条件不匹配时直接评估维护职责。
3. 同一个 Runtime 进程内的同一 Context 在推理前分配一次容量维护职责。只有取得职责
   且具备 `context_tx` 能力的请求收到普通告警。其他线程继续工作，仍能按原权限写入记忆。
   负责人不维护、失败、取消或请求超时都会释放职责。无需后台扫描、额外模型或新增数据表。
4. 临界维护或模型返回超限时沿用强制恢复。等待者发现其他线程已经成功维护，就从最新
   持久化状态重建自己的视图并重新计量。不同会话看到的观察可能不同，不能用一个线程的水位
   解除所有线程的告警。事务仍由 Agent 决定内容，提交时原有的版本和权限检查继续生效。

完整快照和 Delta 共用同一套预算。使用可替换的状态尾部时，完整快照的延后提醒决定
还要经过 Delta 复核。Runtime 在组装增量以及绑定回执、排列图片之后检查候选大小。
连续工作时，绑定回执后才知道能否省略重复状态。此时即使暂存的内容偏大，也要等
最终请求计量后再决定是否提醒或重建。输入用量缺失或为零时不用于校准，缓存零命中
但输入用量为正的请求照常参与校准。
如果旧基线还能容纳维护请求，但继续增长可能越过临界线，就由已有线程在原基线上收到
提醒。重新计量只发生在本地。事务提交后，Runtime 根据实际变更决定下一次请求能否沿用
基线。例如，新增认知可走增量，退役基线内的观察则必须重建。达到临界线、无法比较
计量或无法保留可见性时，仍走原有回退流程。

诊断中的 `initial_budget` 和 `initial_candidate_tokens` 记录绑定前未通过检查的旧 Delta
及其估值。最终绑定后再作判断时使用 `final_budget` 和 `final_candidate_tokens`。
估值不计入模型实际用量。

预警与临界决策在请求诊断中使用 `maintenance_assignment` 标记。启用影子计量时可在
`context_shadow.view` 中查看，关闭时可查看请求记录本身。取值为 `headroom`（可延后）、
`peer`（已有负责人）、`owner`（本次负责）、`critical`（临界维护）或
`ineligible`（当前阶段不能承担维护）。普通请求可省略该字段。该标记不代表已提交事务。
[经济收益预测](morphz_adaptive_context_maintenance_v1.md)仍只用于观察。

### 3.2 图片输入

本地估算只读取原生图片的有界头部，最多检查 64 KiB Base64 字符。可识别尺寸时，
按向上取整的 32 像素网格数乘 1.25，结果限制在 512 至 16,384 Token。无法取得有效尺寸
时仍按 16,384 估算，不主动获取网络资源。等分辨率、等细节模式的图片不再因文件压缩率
变化而丢失校准。实际请求仍发送原图，统计和成本使用供应商回传的真实用量。

## 4. 并发与一致性

预算拥有独立 revision，不复用 Context/Mind revision。更新使用比较并交换：

```text
PATCH(requested, expected_revision)
  ├─ revision 相同：写入并 revision + 1
  ├─ revision 不同：409，并返回当前预算
  └─ Context 不存在：404
```

SQLite 和 PostgreSQL 使用相同语义。数据库升级会为已有
`cognitive_contexts` 表补齐字段；旧 Context 默认进入自动模式。

## 5. 统一接口

Rust Runtime 与 SDK：

```text
context_token_budget(context_id)
update_context_token_budget(context_id, requested, expected_revision)
```

Operator HTTP API：

```text
GET   /api/admin/contexts/{context_id}/token-budget
PATCH /api/admin/contexts/{context_id}/token-budget
```

PATCH Body：

```json
{
  "requested_hard_token_limit": 128000,
  "expected_revision": 3
}
```

将 `requested_hard_token_limit` 设为 `null` 可恢复自动模式。读取与修改均属于
Runtime Operator 能力，不开放为普通 Principal-scoped 写接口。

## 6. Dashboard 和 Desktop

两端输入框共用 [context-usage.ts](../application/packages/core/src/context-usage.ts)。
显示的分子是最近一次请求的输入，分母是生效的总容量。1K 等于 1024 个 Token。
输入包含缓存命中部分，只计一次。回答、累计费用、未发送的草稿都不计入分子。

容量编辑器沿用总容量。模型声明 256K 窗口和 32K 回答预留时，自动模式显示 256K。
选择 128K 后，保存时扣一次回答预留，向 Runtime 写入 96K 输入上限。
读回仍显示 128K。未声明输出上限时不臆造预留。保存保持原有权限和版本检查，
后续求值采用新的上限。

## 7. 与 Token Usage 的边界

求值前，Runtime 根据完整上下文和实际候选请求判断是否需要维护。发出请求后，两端按
Context、Session、模型和 attempt_id 匹配 `usage.input_tokens`。
请求先后由开始顺序决定。较早开始的请求即使晚返回也不会覆盖新请求。
缺少对应回执时，界面显示本次完整输入测量，估算值带 ≈。两者都缺失时显示 —。
增量编码和恢复请求的实际用量可能与完整上下文压力不同。

- Provider Usage 持久化后用于成本、统计和校准；
- 本地估算用于尚未发送的 Context 分区与压力判断；
- Provider 最终仍有权以 `context_length_exceeded` 拒绝请求，Runtime 应据此触发
  Context Maintenance，而不是把本地估算伪装成精确计数。
