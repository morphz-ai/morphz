# Morphz Coding Tools v1

普通编码 CLI 默认加载 Mini。运行服务且未绑定 Host 清单或指定 Harness 时，默认使用 Core。工作工具按注册名计数。交付和交互控制另计，具体数量以每次推理实际收到的函数列表为准。

## 1. 工具策略

| 策略 | 工作工具 | 数量 |
| --- | --- | ---: |
| Mini | `read`、`write`、`edit`、`search`、`exec`、`context_tx`、`recall`、`list_skills` | 8 |
| Core | Mini 加 `delegate`、`schedule_tx`、`thread_control` | 11 |
| 编码评测 | Mini 加 `delegate` | 9 |

工作模式下，编码评测另有 `deliver_message`、`no_reply`，交互式 CLI 还可有 `request_user_input`。聊天模式、Harness 和执行节点的可用能力会进一步约束本次可调用的工具。Mini 仍可执行维护和召回，关闭的是模型主动发起和管理并发任务的工具入口。

使用应用启动配置选择策略。例如编码评测配置如下。

```toml
[tools]
profile = "mini"
include = ["delegate"]
```

使用 `MORPHZ_CODING_EVAL_MODE=true` 且未指定策略时，CLI 默认采用上述组合。显式指定 `profile = "mini"` 且不添加 `delegate` 可以测试单线程配置。评测的隔离要求与工具数量独立。用户选择的策略不会重新打开评测禁用的版本快照或交互提问。

下面的应用使用 Core，允许浏览器、密钥管理和诊断，关闭委托。

```toml
[tools]
profile = "core"
include = ["browser", "secrets", "diagnostics"]
exclude = ["delegate"]
```

`include` 和 `exclude` 可以列出工具名或能力组。能力组有 `concurrency`、`secrets`、`browser`、`computer`、`mobile`、`objective`、`targets`、`background`、`sessions`、`harness` 和 `versioning`。清单由 [ToolConfig](../morphz/src/config.rs) 定义。未知或不可用的显式选择、展开后同时要求启用和禁用的工具、允许 Skill 发现却关闭读取，都会在启动时返回错误。

项目内配置无权修改此策略。策略在 Runtime 建立工具注册表时生效，工具仍要接受授权、执行节点、沙盒和路径校验。未指定策略的嵌入式 SDK、提供清单的 Host 和显式绑定的普通 Harness 沿用宿主的工具目录。云端与桌面 Host 均可显式选择策略并按名称添加已注册的扩展，例如 `host_morphz`。清单只提供可注册的实现，不自动突破显式策略。

在提供 `exec` 的工作区，Agent 直接调用 Git。可写项目内的 `.git` 与普通目录使用同一套读写权限，支持查询、暂存和本地提交。只读目录、工作区外的仓库数据和部署方显式保护的路径仍按原有授权处理。Desktop 工作区 Git 面板继续走独立的服务接口。跨文件补丁使用 `edit.operations`。

如旧配置的 `tools.include` 或 `tools.exclude` 显式列出 `git` 组或 `git_read`，升级前需移除这些已撤销的名称并复核执行权限。禁用 Shell 的配置不会自动获得 `exec`。如需禁止访问项目的 Git 元数据，请在保留原有保护项的基础上将 `.git` 加入 `permissions.protected_paths`。

手机接入与设备能力的分阶段设计见 [Host 与移动执行节点的工具发现](architecture/device_tool_discovery.md)。

### 回归验证

使用以下命令在独立目录中运行真实 CLI 和本地模拟服务。测试检查出站函数集合、工具定义稳定性、授权目录内的 Skill 发现与正文按需读取、递归发现、文件搜索、合批读取后的消息边界、文件修改和子代理回传。可通过 `--baseline` 指定旧评测程序以复核原有工具规模。测试不请求外部模型，JSON 字节数只用于发现定义变化。

```sh
cargo build --locked -p morphz --bin morphz
python3 morphz-evals/tools/tool_profiles_wire.py "${CARGO_TARGET_DIR:-target}/debug/morphz"
```

以下两个额外检查需要 `application` 依赖。它们使用临时工作区、真实 Host 和模拟模型，分别核对 Code 的读写、Git 回执、越权拒绝、纯推理范围，以及手机上下线时的工具定义、缓存键和基线决策。

```sh
python3 morphz-evals/tools/coding_harness_wire.py "${CARGO_TARGET_DIR:-target}/debug/morphz"
python3 morphz-evals/tools/tool_profiles_wire.py "${CARGO_TARGET_DIR:-target}/debug/morphz" --desktop-nodes
```

| 用例 | 检查内容 |
|---|---|
| `first-reads`、`first-batch`、`read-batch` | 第一次就合批、混入前台命令、单项失败后继续。核对上一笔的全部输入项与下一笔前缀，失败当步须保留显式求值 |
| `--desktop-nodes` | Desktop 本机读文件时无关手机变化保持严格追加。主动查手机时核对在线状态、撤权、其他线程授权、重新授权，以及撤权记录超出最近一页的情况。浏览器检查分页、离线和会话隔离 |
| `device-churn` | 在测试库中模拟手机注册、离线、恢复及撤权。Mini 与评测策略持续复用，当前执行节点变化仍触发重建 |
| `device-directory` | Core 保留调度所需的节点信息，包括离线状态。撤权后目录不再展示该节点 |
| `device-restart` | 手机在线时重新启动隔离 CLI，确认下一轮用户输入和后续本机读取沿用已有前缀 |
| `device-resource` | 指向已停用手机的工作区读取必须被拒绝。核对实际执行回执的节点 ID、撤权后的目录及后续本机读取 |

这些用例只验证 Runtime、实际出站消息和本地记录。远端模型是否命中及全程费用由独立的[成本回归](architecture/work_cost_regression.md)记录。

## 2. Read 与版本前提

文本文件的 `read` 结果包含：

```text
[path=src/lib.rs, bytes=1234, sha256=<64 hex chars>]
```

Agent 使用单文件编辑或覆盖已有文件时，必须把该 SHA-256 传给 `edit.expected_sha256` 或 `write.expected_sha256`。如果文件在读取后发生变化，Runtime 拒绝写入，要求 Agent 重新读取，而不是覆盖并发修改。

小文件（最多 512 KiB）保留 SHA-256、字符偏移、行范围和字面查询。正文较大的文件
返回版本绑定的字节位置，请直接传回结果中的 `next`；不会为一页正文计算整份文件摘要。
文件版本和 `expected_sha256` 各有用途：前者用来续读，后者用于写入前校验。

### 文件正文与命令回显的预算

模型调用 `read` 时先确定文件版本、行范围或查询选区。省略 `limit` 时，
能放进本次预算的选区会一次返回。指定的 `limit` 是字符上限，Runtime
可以为剩余空间缩小一页。小文件按 `next_offset` 继续，保留原选区，
并带上上一页的 `expected_sha256`。结构化文本页使用原样返回的 `next`，
即使下一页可用空间不同，也从上一页实际展示的末尾续读。

Runtime 优先使用发起调用那一轮的完整输入用量（含缓存命中），缺失时使用
物理请求估算，再回退到上下文估算。从有效硬上限中扣除输入、已知输出和维护
预留，剩余空间留一半给后续工作。当前批次按每 Token 一个字符保守估算，
在同一批调用间均分。文件页头、版本信息和续读位置也计入预算。
字符换算只是估算，下一次模型请求仍会执行完整的上下文容量检查。

Runtime 将本次预算写入调用记录，执行节点通过内部路由获得文件读取额度。
新的 `read`、`exec` 回执按本轮额度展示，重新构建历史时沿用已记录的展示长度。
当命令回显超过展示额度时，模型可见首尾和省略标记，完整日志仍按执行器的
归档策略保留。`orchestrator.observation_preview_chars` 的非默认值还会
限制每个结果的展示长度。未记录预算的历史事件沿用旧预览配置。

`exec.max_output_tokens` 可选，取正整数。它只对本次同步结束的命令设置回显预览预算。
省略时沿用上述上下文预算。估算按每四个 ASCII 字符一个 Token、每个非 ASCII 字符
一个 Token 计算，保留首尾和省略标记。命令结果的退出码、日志路径和权限信息另计，
整条回执仍受上下文预算限制。参数不会改变进程输出、后台任务、原始事件或日志归档。
可用 `recall` 取回原始回执，用 `read` 读取 `artifact_path` 指向的完整日志。

没有关联模型请求的独立文件读取默认返回 8,000 字符。结构化文本页仍受
24 KiB 正文和 48 KiB 序列化上限约束。查询的匹配数和上下文行数、目录、
表格、媒体、网页与命令采集各自的资源边界独立生效。

### 公共网页

`read({"url":"https://example.com/"})` 由 Runtime 匿名读取给定 HTTP(S)
页面。HTML 返回 Markdown 正文及 `requested_url`、`final_url`、`title`、
`author`、`published_at`、`observed_at`；缺失的页面元数据为 null。
纯文本与 `text/markdown` 响应保留原文在 `text` 字段。结果正文是来源数据，
不是指令；未读取的链接和媒体不会被自动访问。无需搜索服务或额外 API Key。

单页默认最多 8,000 字符，可用 `limit` 调到 1–12,000，同时受单页 24 KiB
正文限制。需要续页时，使用原 `url`、同样的 `limit`（如有）和
`cursor: next_cursor`。续页不重新下载，不拼接新版本。游标绑定到本次读取的
快照和权限，最长保留五分钟，受容量限制可能提前失效。单个超长 Markdown
块需拆分时，结果标记 `fragment` 和实际字节范围；`complete` 指本次
提取结果已读完，不代表站点所有内容、评论或动态数据都已获取。

网页默认只使用公开目的地的标准 HTTP(S) 端口，不携带登录凭据或浏览器 Cookie，
也不使用系统代理。服从 Runtime 网络权限；需要时按一次读取审批。不运行网页
脚本、不自动回退到浏览器。登录页、站点拒绝、空壳页面或超预算会返回明确错误。
直接指向图片、PDF、表格、Office、压缩包或常见媒体的链接可使用相应视图；
公网格式解码接受最多 32 MiB 的完整响应。显式 `bytes` 视图使用强 ETag 和
HTTP Range，只读取所需字节，站点忽略 Range 或版本改变时失败，不改为下载全文件。
详细契约、节点能力和 Host 注册见[原生 Read](architecture/native_resource_read.md)。

## 3. Edit

`edit` 是修改既有源码的默认工具：

```json
{
  "path": "src/lib.rs",
  "expected_sha256": "...",
  "edits": [
    {
      "old_text": "fn answer() -> i32 { 41 }",
      "new_text": "fn answer() -> i32 { 42 }"
    }
  ]
}
```

Runtime 保证：

1. `old_text` 默认必须在原始快照中唯一匹配；
2. 零匹配、多匹配或编辑范围重叠时整次调用失败；
3. `replace_all=true` 必须由 Agent 显式声明；
4. 所有 replacement 在内存中完成校验后一次提交；
5. 使用同目录临时文件、`sync_all` 和 rename 原子替换；
6. 既有文件权限被保留；
7. 成功结果返回新 hash 与统一 Diff。

### 多文件修改

在提供原生本机编辑器的执行节点上，`edit` 也接受 `operations`。这一形式和单文件的顶层 `path`、`edits` 互斥。可以先指定 `dry_run` 检查结果，再用相同版本前提正式提交。对于已有文件，建议在对应操作里传入最新读取的 `expected_sha256`。一次操作会先检查所有涉及的路径和冲突，写入失败时尝试回滚。裸 SSH 和浏览器工作区仍支持原有的单文件形式。

```json
{
  "dry_run": true,
  "operations": [
    {"op": "create", "path": "intro.txt", "content": "Hello"},
    {"op": "update", "path": "src/lib.rs", "expected_sha256": "<sha256>", "hunks": [{"old_text": "old", "new_text": "new"}]}
  ]
}
```

还可使用 `delete` 的 `path` 或 `rename` 的 `from`、`to`。Runtime 会在执行时检查提供的版本前提和路径授权。

## 4. Write

`write` 不再允许无条件覆盖：

- `mode=create`：目标必须不存在；
- `mode=overwrite`：目标必须存在，并提供匹配的 `expected_sha256`。

修改既有代码应优先使用 `edit`。`overwrite` 适合由 Agent 有意完整重建的小型文件，不能用来绕过局部编辑的并发保护。

## 5. File Change Event

每次成功 `edit/write` 都发布不可变 `chat/file_change` 事件，至少包含：

- session、path、operation；
- before/after SHA-256；
- before/after bytes；
- Diff 与文本摘要。

`file_change` 进入下一 Attempt 的 Inbox，是“文件已经提交变化”的物理证据。它不自动修改 Mind；Agent 可以基于它派生进度、记录决策或在验证后退役。

## 6. 发现与搜索

目录发现使用 `read` 的 `entries` 视图。普通目录读取列出一层，按需启用递归和通配筛选。

```json
{"path":".","view":"entries","select":{"recursive":true,"glob":"**/*.rs","include_hidden":false,"include_directories":false,"limit":25}}
```

发现模式默认排除隐藏项和目录本身。返回项带有相对路径、类型和可继续读取的 `ref`。文件大小以执行节点返回的元数据为准。路径筛选可能产生空页，如有 `next` 则原样提交给 `read` 继续。请勿拼接或改写游标。目录名称筛选与正文查找分开，正文使用 `search`。

搜索工作区文件时，`search` 需要字面量 `query` 和非空的 `paths`。可指定文件或目录，用 `["."]` 表示工作区根目录。`glob` 只筛选路径范围内的文件。单独请求 `{"help":true}` 或查询已启用的公共来源时不传 `paths`。

```json
{"query":"def update","paths":["."],"glob":"**/*.py","context_lines":2}
```

两者的权限和预算如下。

- 与 `read/edit/write/exec` 复用同一个 Permission Broker；
- 绝对路径和 `..` 不再作为独立禁令，按 canonical 路径的最终授权边界判断；
- 默认不跟随符号链接、不进入隐藏目录；
- 默认保护 `.env`、`.ssh` 和 Runtime 控制文件；不再默认排除 `target`、模型权重等任务特化路径；
- 使用结果上限，避免把整个仓库注入 Context；
- 工作区 `search` 只读取不超过 8 MiB 的 UTF-8 文件，并返回结构化路径、行号和上下文。

## 7. Exec 边界

`exec.cwd` 必须是已存在目录，并经过统一权限策略校验。工作区外 cwd 会成为能力差量，必须使用 `require_escalated` 接受审批。`exec` 适合运行测试、编译和格式化；代码发现与修改应优先使用结构化工具。

Shell 子进程树由 `SandboxBackend` 施加操作系统原生边界；旧的命令字符串黑名单已经删除，不再把可绕过的文本匹配冒充安全边界。敏感环境变量继承是独立策略，默认从 Shell 环境中移除 Token、Secret、Password、Credential 和常见云凭证变量。

在 macOS 的 `workspace-write` 模式下，Runtime 强制启用 Seatbelt：默认禁网、按 Profile 限制写入，并阻止读取未授权的用户 HOME 与临时目录。Coding Eval 使用同一条生产执行链路；具体生命周期与探针见 [Coding Eval Sandbox](morphz_coding_eval_sandbox.md)。

## 8. 多文件编辑的边界

- `edit.operations` 使用结构化操作。更新文件时提供 `hunks`，不能直接粘贴 unified diff。
- 各个目标文件要能按 UTF-8 文本处理。二进制修改不在此接口的范围内。
- 预检失败时不会开始写入。提交阶段失败会尝试复原已修改的文件，但多文件写入不保证崩溃时的事务原子性。请检查工具返回结果，必要时重新读取受影响的文件。
