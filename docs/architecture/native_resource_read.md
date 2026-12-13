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

表中是协议上限，不代表每个模型都有这些能力。默认只给已知直连模型启用原生音频和视频，
例如 OpenAI Responses 的 `gpt-6.3-astra` 和 Gemini 原生的 `gemini-2.5-flash`。
API 代理、订阅转发和未知模型不能只靠模型名推断。可在确切物理模型配置中声明，
例如在已有服务 `development` 的模型表里增加一项（不要重复声明同一表）：

```toml
[services.development.models."gpt-6.3-astra"]
input_modalities = ["image", "audio", "pdf"]
```

列表是允许的非文本输入全集，文本始终可用；`[]` 明确只用文本。省略时使用默认策略，
保留协议原有的图片和 PDF 支持。模型发现返回的输入类型是候选信息，保存启用的模型时
已配置的列表优先。老客户端保存时省略此字段会保留现有配置。配置不能绕过协议、格式
或授权限制。模型不能接收的媒体只返回文字说明，原资源仍按原有权限和期限访问。
主机仍限制完整附件集合；物理模型的附件上限对实际选中的输入生效。

## Host 扩展

可信 Host 可以通过运行时 Builder `read_source` 注册 `ReadSource`，也可在私有
`MORPHZ_HOST_TOOLS_FILE` 声明 `read_sources`：每项含 `namespace`（独占的
`host:*`）、`protocol: 1`、`views` 和沿用既有 Host 传输的 `transport`。扩展
不是一个新模型工具，不占用内置来源，不接收模型提供的地址或认证。只接受 Runtime Job
冻结的调用身份，读确切对象，逐页重查授权。Host 可返回小结构化片段，也可提供受限字节
让内置格式读取器解码；返回的对象、版本、视图和预算都由 Runtime 复核。

Platform 当前注册 `host:morphz-objects`，提供项目文档、保存的 PDF 页文本和图片说明，
复用 Objects 的确切版本与权限；不是原图片视图。Reader 的书和其他领域对象可独立注册。
用户已接收的聊天附件由 Runtime 按 Session / Event 精确读取，不经 Platform 适配器。
登录页面仍交给内置浏览器或经 Host 明确注册的授权读取能力。

## 格式扩展

Runtime 的嵌入方可通过 Builder `read_decoder` 注册 `ReadDecoder`。它声明精确的非内置
后缀与支持的视图，只处理本次已授权的有界字节，不接收文件路径、资源客户端或凭据。
本机文件、Runtime 附件、公开下载与返回字节的 Host 可使用同一个解码器；公开下载的
通用二进制类型只在最终 URL 的后缀有精确注册时接受。所有输出和续读位置由 Runtime 核对。
这是对受信任的嵌入代码的接口，不能通过模型请求或项目配置加载代码，也不向远端节点分发。
