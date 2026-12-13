# 原生 Read：来源、视图与续读

调用一个 `read`，三种入口互斥：`path`（继承线程执行节点）、`url`（匿名公网），
或 `ref`（确切来源与资源）。返回的 `next` 可原样作为下一次 `read` 参数；
`complete` 只表示请求的视图已读完，不表示整个站点、视频或文件内所有信息已读。

Agent 不确定用法时，可单独调用 `read({"help":true})`，相当于 `read --help`。
帮助由 Runtime 就地返回，不选择执行节点、不读取资源；手册不会随普通模型请求发送。

```json
{"ref":{"source":"workspace:target-mac","id":"clips/demo.mov"},"view":"frames","select":{"at_ms":12000}}
```

```json
{"url":"https://example.com/paper.pdf","view":"text","select":{"page":2}}
```

```json
{"ref":{"source":"host:morphz-objects","id":"<已授权目录内容 ID>","revision":"3"},"view":"text"}
```

| 资源 | 默认读法 | 显式视图与定位 |
| --- | --- | --- |
| 文件／目录 | 小文件维持原文本；目录按页列条目，不读子文件正文 | `text`、`metadata`、`entries`、`bytes`；本地大文本按字节续读 |
| JSON、CSV、TSV、XLSX | JSON 原文；表格返回有界行和列 | `json` 的 JSON Pointer，`rows` 的工作表和列范围；XLSX 只读缓存值，不运行公式 |
| PDF、DOCX、PPTX | PDF 第一页文字、DOCX 段落、PPTX 幻灯片正文 | PDF 页图或显式 OCR；扫描页没有文本层时报告；Office 不执行宏、外链和嵌入资源 |
| 图片 | 真实图片及尺寸，不用替代文本冒充像素 | 尺寸、区域、原图或本地显式 OCR |
| 音频／视频 | 时长与轨道等元信息，不默认发送完整媒体 | 真正的指定帧、最多六帧的区间抽样、最多十秒短片、已有字幕／转写文件。取帧回传请求时间和呈现时间，抽样不代表连续覆盖 |
| HTML 和文本 URL | Markdown／原文、来源和版本化续页 | HTML 精确标题；HTML 续页复用快照。其他受支持 URL 按格式读，超预算明确拒绝 |
| ZIP、TAR、未知格式 | 压缩包条目，或显式未知格式的元数据 | ZIP/TAR 精确条目和小字节窗口；不向工作区解包、不跟随包内链接 |

页码和列编号从 1 开始，偏移和毫秒从 0 开始；媒体区间左闭右开。
Windows 未提供隔离的 PDF/媒体/OCR 解码器时返回 `READ_DECODER_UNAVAILABLE`。
macOS / Linux 使用系统的 Poppler、FFmpeg、Tesseract（OCR 需要对应语言包），
并且需要 OS 隔离可用。Linux 容器需要宿主允许创建解码隔离命名空间。
浏览器工作区的文本、图片、CSV/TSV、PDF、Office 文本、ZIP 和音视频由浏览器本地处理，
具体媒体编解码取决于浏览器；TAR、嵌入字幕和 OCR 依赖带相应解码器的节点。
裸 SSH 不加载解码器，只提供受限的原地读取。不会因某节点缺解码器就把原件发给别的节点。
媒体以模型附件交付，只有支持该媒体的模型和线路才能消费像素或音频。

公网 URL 不读取登录态。使用标准 HTTP(S) 端口、受控 DNS、逐跳检查、请求和字节限额；
单独的字节视图可以在提供强 ETag 的公开文件上点读。远程 PDF 页／视频帧目前对
可在 32 MiB 内获取的对象可用；大对象不会隐式下载。没有字幕的媒体不自动触发
云端转写；一次新的转写可由受信的扩展提供并明确标为派生内容。

## 媒体怎样进入模型请求

聊天附件默认只提供资源引用。Agent 明确调用 `read` 后，Runtime 核对会话、权限和预算，
把请求的片段或页面交给当前模型；不会把整份附件、整个历史或麦克风录音自动上传。
音视频先读元信息，再选区间。要听视频原声，用元信息中音轨的实际索引作为 `track`：

```json
{"path":"meeting.mp4","view":"clip","select":{"track":1,"start_ms":12000,"end_ms":18000}}
```

每次最多 10 秒；本机与浏览器执行节点的纯音轨输出为单声道 16 kHz WAV。
不选音轨时，视频片段可能包含画面和声音，容器分别是 MP4、WebM。
返回片段并不证明模型收到了音频。Runtime 不会自动转写、改用另一个模型或把 Base64 写进提示词。

| 实际接口 | 原生音频 | 其他媒体 |
| --- | --- | --- |
| OpenAI Responses | 用户内容块（同级字段 `type: "input_audio"`、`audio_url: "data:…"`） | 图片、PDF；不把视频当普通文件发送 |
| OpenAI Chat 兼容 | `input_audio.data` + `input_audio.format`，限 WAV、MP3 | 图片 |
| Gemini 原生 | `inlineData.mimeType` + `inlineData.data` | 图片、视频、PDF |
| Anthropic Messages | 无 | 图片、PDF |

表中是协议上限，不代表每个模型都有这些能力。正常使用不需要配置 `input_modalities`。
已有的显式列表限定允许的非文本输入全集，`[]` 表示只使用文本。省略时自动解析；
老客户端保存时省略此字段会保留已有的显式限制。不能接收的媒体只返回文字说明，
原资源仍按原有权限和期限访问。
主机仍限制完整附件集合；物理模型的附件上限对实际选中的输入生效。

## 自动解析输入能力

选择模型就是全部常规操作。能力解析由 Runtime 负责；客户端不猜测、不把目录观测值写成长期的操作员覆盖。
显式模型限制（包括空列表）优先，其次是当前服务、账号、物理模型的目录声明，最后按物理模型 ID
和实际协议匹配已知能力。只认确切 ID；代理无需识别 OAuth 类型。未知模型不推断音视频。
模型别名不授予能力，协议和文件格式仍是硬边界。识别不额外发起推理、上传探针或切换账号。

- 目录事实属于 Runtime 的 `provider_model_catalog`。沿用现有主键（服务实例、认证账号、
  物理模型）、权限、目录替换事务和账号删除路径；只持久化非敏感的端点指纹和有界模态枚举。
  SQLite / PostgreSQL 在原表加可空列。存量行的 NULL 表示未知，显式空数组表示仅文本；
  不重写旧数据、不另建工作区快照。成功刷新原子替换；发现失败不清空上一次成功结果。
- 只在已有授权的模型请求携带附件时按主键点读，核对协议、适配器、端点。按请求冻结有效能力，
  限额、编码使用同一份决策。普通文字请求和空闲界面不触发查询。首次连接的临时发现仅在
  同一个管理端、同一协议、端点和凭据匹配时复用；不保存原始 Key，不额外探测。
- 验收包括旧库升级、两种数据库的索引计划、同名账号隔离、代理回退、能力收窄、重启、
  新建连接、现有连接刷新及实际请求报文。

## Host 扩展

可信 Host 可以通过运行时 Builder `read_source` 注册 `ReadSource`，也可在私有
`MORPHZ_HOST_TOOLS_FILE` 声明 `read_sources`。每项包含独占的 `host:*` 命名空间、
`protocol: 1` 和 `views`。用 `transport_tool` 复用已注册的 Host 连接、凭据及范围。
只有独立的只读服务才提供专用 `transport`，二者互斥。适配器依据 Runtime
冻结的调用身份，读确切对象，逐页重查授权。Host 可返回小结构化片段，也可提供受限字节
让内置格式读取器解码；返回的对象、版本、视图和预算都由 Runtime 复核。

Desktop 支持两种本机目录授权。用户在设置中添加的目录在选定范围内持续生效，直到用户移除。用户拖入输入框的文件夹只随本次发送获得读写权限。移除草稿中的文件夹或放弃草稿不会创建授权。下一条独立消息若还需使用该目录，须重新拖入或已在设置中授权。

拖入时，Desktop 使用系统文件对象校验原目录，签发绑定中心、用户、项目、对话、执行节点和目录身份的一次性凭据。草稿可保存凭据，同一消息重试沿用原投递，其他消息不能复用。凭据只保存在本机，不进入消息正文、历史引用或模型请求。普通文件不授权父目录，裸路径、附件和定向补充不授予新的目录权限。

Host 在接收消息和向 Runtime 投递前校验授权。两类目录合并去重后，通过 Session IO 的 `activation.write_roots` 提交，最多 8 个。超出上限时拒绝整条请求。远程和浏览器执行节点不接收本机目录读写权限。

Runtime 负责线程级授权。Agent 直接使用绝对路径调用原生 read、list_files、search、write 和 edit。默认工作目录、沙盒和审批方式不变。每次调用重查租约和目录身份。Reader 导入时使用同一执行任务的 workspace-file 接口，write_root 只用于选择已授权的根，文件路径仍为相对路径。

Desktop 将 write_lease 与原消息的投递回执一起保存。移除目录时，按原身份逐一缩小涉及它的租约，剩余目录继续有效。最后一个目录被移除时撤销整份租约。若回执丢失，按原消息 ID 查询当前租约，避免重发消息。已经启动的进程不会因此终止，其他独立授权仍然有效。

Agent 通过 `read` 读原件。普通文件沿用 `path` 或执行节点引用。Desktop 注册以下来源。

| 来源 | 资源标识 | 读取方式 |
| --- | --- | --- |
| `host:morphz-objects` | 当前项目的内容 ID，版本是十进制字符串 | 文档正文、已保存的 PDF 页文本或图片说明用 `text`。原图片需要相应的图片来源 |
| 同上 | 表格内容 ID | `rows` 按匹配记录分页，`select.query` 筛选，`select.sort` 指定列和方向，`select.columns` 选取连续列。统计覆盖全部匹配记录。大行可按单元格返回 `fragment`，按 `next` 续读 |
| 同上 | 读物内容 ID | `entries` 分页列章节，`text` 通过 `select.entry` 选章节 ID 或 `select.page` 选章节序号。引用保留位置，OCR 保留识别版本及行坐标。委派给子代理的阅读权限只覆盖原项目的读物与文档 |
| `host:morphz-files` | 原输入已打开的只读 localFile.grantId | 仅查看该版本。目录条目使用 entries，文本使用 text，select.entry 选择相对路径。不能访问读写目录 |
| `host:morphz-apps` | `JSON.stringify({appId, version, connectionId, object:{objectId, versionRef}})` | 第三方应用原件由原网关复核。保留不透明的版本标识，默认返回结构化 JSON，超出单页则分页读 JSON 文字 |

```json
{"ref":{"source":"host:morphz-objects","id":"tableId","revision":"3"},"view":"rows","select":{"query":"北京","sort":{"column_id":"sales","descending":true},"columns":[1,3],"limit":20}}
```

```json
{"ref":{"source":"host:morphz-objects","id":"bookId","revision":"1"},"view":"text","select":{"entry":"section-2","offset":0,"limit":200}}
```

直接把完整的 `next` 作为下一次 `read` 参数。每页重新验证权限和来源。目录发现、修改、标注与 OCR 识别仍由各领域执行。
用户已接收的聊天附件由 Runtime 按 Session / Event 精确读取，不经 Platform 适配器。
登录页面仍交给内置浏览器或经 Host 明确注册的授权读取能力。

## 格式扩展

Runtime 的嵌入方可通过 Builder `read_decoder` 注册 `ReadDecoder`。它声明精确的非内置
后缀与支持的视图，只处理本次已授权的有界字节，不接收文件路径、资源客户端或凭据。
本机文件、Runtime 附件、公开下载与返回字节的 Host 可使用同一个解码器；公开下载的
通用二进制类型只在最终 URL 的后缀有精确注册时接受。所有输出和续读位置由 Runtime 核对。
这是对受信任的嵌入代码的接口，不能通过模型请求或项目配置加载代码，也不向远端节点分发。
