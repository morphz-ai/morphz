# Browser Edge 架构设计 v1

- **日期**：2026-12-11
- **状态**：架构设计草案 v1
- **适用仓库**：`Morphz`（Runtime 与 Web App）、`MorphzCloud`（网关代理与 Standard Cloud 协同）
- **文档定位**：以**方向 A（Web App 内置零安装 Browser Edge —— Browser-as-an-Edge-OS）**为战略核心，用现代浏览器原生能力替换 80%–90% 轻量云端沙盒需求，并在协议与能力层为**方向 B（Chrome 扩展版 Browser Use 控制节点）**及**远期多端浏览器分布式边缘计算**预留平滑演进位。

### 当前实现

- Web App 为每个登录用户、浏览器配置和普通对话建立工作区。消息经 Session IO v16 携带类型化文件或工作区引用，原话原样保存。处理一律显式使用引用上的执行节点 ID。
- 浏览器支持按需读文件、列目录、创建、精确编辑和 CSV 汇总。使用已有 `transfer` 和审批把选中的字节流交给另一节点。浏览器历史文件和产物链接可在原浏览器打开、预览、下载。
- 单页 HTML 产物复用已有不透明来源的预览框，显示净化后的静态内容。独立预览域名、多文件交互应用及 WASM 能力包仍属于后续路线图。
- 浏览器标签页用 Web Locks 交接。已建立的绑定可在原对话恢复，收任务走 SSE 提示和现有租约。维护请求可在云端休眠时退避。

---

## 1. 背景与目标

### 1.1 问题背景与「Browser-as-an-Edge-OS」战略定位
当前 Morphz 的物理执行能力主要依赖两类环境：
1. **桌面 / CLI Edge Node（`morphz-edge`）**：功能完整，但要求用户下载安装守护进程并完成终端配对，C 端新用户上手门槛较高。
2. **云端沙盒（Cloud Sandbox）**：开箱即用，但业界普遍把所有任务都塞进昂贵的 Linux 容器。实际上，**80%–90% 的日常任务并不需要 Linux 内核与原生 Shell**——整理文档、清洗 CSV/Excel、SQL 聚合、画交互图表、生成多文件 HTML 活体微应用、图片/音视频轻处理，现代浏览器自己就能扛。

直接把纯出站的轻量化 Edge Node 放进 `morphz.ai` 网页中，将浏览器本身变成一个**天然的边缘执行沙盒与轻量操作系统（Browser-as-an-Edge-OS）**：
- **零云端容器边际成本**：计算与存储完全下沉到用户自己的终端浏览器，免费或轻量用户无需在服务端常驻 Docker 容器（也彻底消除了空闲沙盒对 Cell Runtime 的保活内存开销）；
- **选一次文件，按需就地处理或转云端。** 浏览器可直接读取和处理已导入的文件，减少大文件传输和等待。任务需要云端沙盒时，Agent 沿用同一个文件引用移交，并在原对话继续任务。
- **一步到位的隔离域名安全基座**：从 Phase 1 起即规划接入独立无认证隔离预览域名（如 `morphzusercontent.com`），以最低运维成本直接打通安全的多文件活体应用预览。

### 1.2 三层执行节点分工

| 执行节点层级 | 载体与生命周期 | 核心适用场景 | 文件存储与算力归属 |
| :--- | :--- | :--- | :--- |
| **Browser Edge（浏览器节点）** | 内嵌于 Web App（关闭标签页即离线） | C 端零门槛体验、轻量文件读写、授权本机目录直接落盘、页内 0ms HTML 预览、隔离 JS/WASM 数据分析；未来扩展至真实浏览器 DOM 操控（方向 B） | OPFS / File System Access API；算力在用户浏览器端，云端零沙盒成本 |
| **Desktop / CLI Edge（本机节点）** | 用户本机常驻 `morphz-edge` | 完整本地开发、真实 Shell、Git、编译构建、访问系统级路径与本地常驻服务 | 本机全量文件系统与本机进程 |
| **Cloud Sandbox（云端沙盒）** | 托管容器（如 Standard Cloud ECS / Cloudflare Containers） | 7×24 云端 Linux 环境、后台定时/长周期任务、移动端/跨设备连续访问、无本地执行环境兜底 | 云端容器盘 + OSS 加密快照；按空闲策略休眠 |

### 1.3 设计目标（Goals）
1. **协议零分叉**：完全复用 Morphz 既有 Edge Node 出站协议、`ExecutionTarget` 安全边界、`CapabilityLease` 审批流与跨节点 `transfer` 机制。
2. **用户零切换**：彻底解决“浏览器节点如果做成普通 Edge Node，用户不得不在下拉框里来回切节点”的痛点，既保留现有主力节点不漂移，又让 Agent 自动感知用户此刻正在使用的浏览器屏幕。
3. **OPFS 为主角 + 轻量交互桥接**：以全平台通用的 OPFS 私有工作区作为默认主力，配合拖放、剪贴板、导出/打印 PDF 及 Chromium 可选本地目录挂载，覆盖 80%–90% 日常文件与计算场景。
4. **按需懒加载算力**：通过按需懒加载的 WASM 能力包（DuckDB/SQLite/Pyodide/多媒体）释放端侧本地算力，绝不拖慢首屏加载。
5. **空闲零空转与严守隔离**：严格对齐休眠友好协议与有界按需读取规范，浏览器端不做高频空轮询；Agent 生成代码与 HTML 预览严格隔离在独立无认证域名，绝不接触 Web App 主域登录态。

### 1.4 非目标（Non-Goals）
- **不替代 7×24 后台或无人值守任务**：网页关闭、设备休眠或浏览器冻结后台标签页时，Browser Edge 必然离线；定时调度与长跑后台任务仍交由 Cloud Sandbox 或本机常驻 `morphz-edge`。
- **不模拟完整 Linux Shell**：v1 不在浏览器内实现 `bash`/`exec` 原生系统命令环境，不试图取代开发型沙盒。
- **v1 不包含 Chrome 扩展跨站 DOM 控制**：浏览器自动化（方向 B，Browser Use）将在复用本方案通信底座后于后续阶段通过独立扩展宿主接入。
- **不绕过浏览器安全模型**：Web App 沙盒受限于标准 CORS 与浏览器权限弹窗机制，跨域站点抓取继续依赖云端 `web_fetch` 或未来扩展端能力。

---

## 2. 核心架构决策：底层统一 Edge Node + 上层隐式会话绑定

核心结论：**不把“选做 Edge Node 还是内置 Tool”当成二选一，而是将「底层执行架构」与「上层交互/模型调用层」拆开——底层坚定复用 Edge Node，上层让当前会话隐式感知它，浏览器专属交互再封装为自动绑定它的内置 Tool。**

### 2.1 底层为什么必须复用 Edge Node（`ExecutionTarget`）
Morphz 现有的 Edge 体系（参见 `morphz/src/edge_node.rs`、`morphz/src/web.rs` 与 `morphz/src/execution_target/dispatcher_and_tools.rs`）已经打磨了完整的远端执行原语，Browser Edge 作为一等 `ExecutionTargetKind::EdgeNode` 接入可直接继承：
1. **跨节点 `transfer` 原生互通**：本机 `mini-m4` 或 Cloud Sandbox 产出的分析结果、页面产物，可通过现有 `transfer` 直接写入用户浏览器挂载的本地目录；反之，用户浏览器目录里的本地素材也能直接 `transfer` 上云处理。若做成孤立的内置 Tool，跨节点数据通道会直接断裂。
2. **标准工具体系直接复用**：`read`、`write`、`edit`、`list_files`、`grep`、`glob` 无需额外发明 `browser_read` / `browser_write`，Runtime 通过 `target.capabilities` 白名单（`morphz/src/execution_target/dispatcher_and_tools.rs`）即可精确校验当前 Browser Target 是否支持对应工具。
3. **文件链接精准溯源**：依托 `morphz/src/runtime/target_file_links.rs` 的 `target_id` 路径溯源与消息回执，点击气泡里的文件路径可直接定位到对应 Browser Target 并做本端快速打开/预览。
4. **统一权限与持久语义**：授权、审批升级、`ExecutionJob` 与 `EdgeCommand` 状态机全链路复用，浏览器断连由既有租约与状态收口规则处理，避免多套状态机并存。

### 2.2 上层如何解决“节点来回切换”痛点：`active_browser_target`

为避免把 Browser Edge 塞进默认节点选择器造成用户频频切换，引入独立于 `session.default_target_id` 的会话运行时角色——**当前活跃客户端节点（`active_browser_target`）**：

- **两类角色完全解耦**：
  - `session.default_target_id`（主力计算节点）：保持为用户的本机 `morphz-edge` 或 Cloud Sandbox，承担编译、Shell 与持久后台任务，**Browser Edge 不抢占此字段**。
  - `active_browser_target`（当前屏幕伴随节点）：随每次前端发消息请求自动注入，代表“此时此刻发消息的这个浏览器标签页”，**不进入“所有设备”下拉切换列表**，关闭即消失，不污染用户的主力设备视图。
- **发消息自动附带上下文**：
  - Web App 经平台投递链路调用 Session IO `POST /api/sessions/:session_id/io/messages`。当前页面已连接 Browser Edge 时，类型化请求携带可选的伴随浏览器绑定（暂称 `client_target_id`）和本次使用的文件引用。重复投递沿用原请求绑定。
  - Runtime 校验该 `target_id` 的 Principal 归属权与在线状态后，仅对**当前 Turn** 冻结 `active_browser_target` 并注入模型上下文；**不篡改持久化的 `session.default_target_id`**。
- **行为矩阵**：
  1. **用户没有任何其他可用节点**：当前浏览器自动作为本轮执行兜底目标（无需手动去下拉框点选，新用户打开网页直接可用）。
  2. **用户已有本机或云端主力节点**：主力计算仍留在 `default_target`，模型同时感知 `active_browser_target`（可就近读写 OPFS / 本地挂载目录 / 页内预览），按任务性质自然路由或用 `transfer` 落盘预览。
  3. **同一用户跨设备切换屏幕**：MacBook 发消息时注入 MacBook 的 `client_target_id`，手机端发消息时注入手机端的 `client_target_id`，绝不会把任务错派到另一台已经不用的电脑网页上。
- **UI 极简呈现**：不在节点切换器里制造冗余选项，仅在输入框旁或工作区顶栏展示轻量状态胶囊（`工作区：OPFS 就绪` / `挂载本地目录`）。

### 2.3 工具与路由边界表

| 能力类别 | 模型可见的工具接口 | `target` 指定方式 | 底层执行通道 | 备注 |
| :--- | :--- | :--- | :--- | :--- |
| **文件读/写/改/检索** | `read` / `write` / `edit` / `list_files` / `grep` / `glob` | 无其他节点时默认走 Browser；有主力节点时显式传 `active_browser_target` | Browser Edge Node（`EdgeCommand`） | 受 `target.capabilities` 约束，缺 `exec` 不暴露 Shell |
| **跨节点文件同步** | 现有 `transfer` | `source` / `destination` 之一填 `active_browser_target` | Runtime 双端 `ArtifactTransfer` 通道 | 打通 Cloud / 本机 ↔ 浏览器目录 |
| **浏览器专属交互能力**（页内实时预览 HTML、隔离 JS/Pyodide 运行、未来方向 B DOM 操控） | 封装为独立内置 Tool（如 `browser_preview`、`browser_eval`、未来 `browser_dom_*`） | **隐式自动绑定**当前 Turn 的 `active_browser_target`，模型无需填 `target` | **依然走同一个 Browser Edge Node 下发** | 仅当当前 Turn 存在在线且声明了对应能力的 `active_browser_target` 时对模型可见 |

### 2.4 架构总览图

```mermaid
flowchart TB
    subgraph Client["当前交互端浏览器 Web App"]
        UI["Chat UI / 输入框状态胶囊"]
        Leader["Leader Election (SharedWorker + Web Locks)"]
        EdgeWorker["Browser Edge Client (TS + WebCrypto Ed25519)"]
        FS["存储与算力层 (OPFS 主角 / 可选 FSA / 懒加载 WASM)"]
        UI --> Leader
        Leader --> EdgeWorker
        EdgeWorker --> FS
    end

    subgraph PreviewDomain["独立无认证隔离预览域 (如 morphzusercontent.com)"]
        PreviewSW["隔离源 Service Worker + 沙盒 iframe"]
    end

    subgraph Cloud["Morphz Cloud / Gateway"]
        APIProxy["同源 API 代理 (/api/sessions/*, /api/edge/*)"]
        EventStream["会话事件流 (/ws 与 /api/sessions/:id/io/stream)"]
    end

    subgraph Core["Morphz Runtime (Rust)"]
        Ingress["消息入口 (解析 default_target + active_browser_target)"]
        Dispatcher["ExecutionTargetDispatcher (capabilities 裁剪与路由)"]
        EdgeStore["EdgeCommand & ExecutionJob 持久队列"]
        Ingress --> Dispatcher
        Dispatcher --> EdgeStore
    end

    EdgeWorker -- "MessageChannel 只读文件块桥接" --> PreviewSW
    UI -- "Session IO 输入（附带浏览器绑定及文件引用）" --> APIProxy
    APIProxy --> Ingress
    EdgeStore -- "轻量 edge_command 唤醒信号" --> EventStream
    EventStream -- "按需触发 claim" --> EdgeWorker
    EdgeWorker -- "Ed25519 签名 claim / output / finish" --> APIProxy
    APIProxy --> EdgeStore
```

---

## 3. 浏览器边缘操作系统能力矩阵：OPFS 主角、交互桥接与懒加载算力

把浏览器当作真正的“边缘操作系统”，不需要依赖任何浏览器扩展即可覆盖 80%–90% 的非系统级计算需求。整个端侧运行环境由**“默认 OPFS 主文件系统 + 轻量 OS 交互桥 + 按需懒加载能力包”**三层构成。

### 3.1 存储主角与轻量系统交互桥（无需扩展）
- **默认绝对主角：OPFS（Origin Private File System）**：
  - **100% 现代浏览器兼容**：Chrome、Edge、Safari（含 iOS）、Firefox 全部原生支持，零弹窗、零权限摩擦、跨刷新持久化。
  - **就地文件 I/O。** 在 Worker 内使用 `FileSystemFileHandle.createSyncAccessHandle()`，支撑本地数据库索引、大表格扫描与多文件工程读写。端侧操作直接使用暂存文件，任务需要时可按现有授权转交云端。
  - **与操作系统交互的零门槛桥接**：用户不需要开放系统目录权限即可完成高频闭环——**拖放（Drag & Drop）**直接把本地文件导入 OPFS；分析结果与图表直接走 **Clipboard API** 复制；成品 HTML 支持在侧边栏实时交互并**一键导出或调用浏览器原生打印存 PDF**。
- **进阶可选增强：File System Access API（挂载本机真实文件夹）**：
  - 仅在 Chrome / Edge / Arc 等桌面 Chromium 浏览器中作为可选增强开放：用户点击「挂载本地文件夹」并通过 `showDirectoryPicker({ mode: "readwrite" })` 授权一次后，Agent 的 `write` / `edit` 即可**静默原地改写真实硬盘文件**（无下载弹窗和 `(1)` 副本）。
  - 目录句柄持久化在 IndexedDB 中，刷新后可通过 `requestPermission` 单次恢复；若只授只读权限，Browser Edge 在注册/心跳中自动收敛 `capabilities`（移除 `write` / `edit`）。Safari、Firefox 与手机端优雅隐藏或提示仅用 OPFS 主工作区。

| 维度 | 模式 A：OPFS（默认主角） | 模式 B：File System Access（Chromium 可选增强） |
| :--- | :--- | :--- |
| **定位与兼容** | 全平台通用、免弹窗即开即用 | 桌面 Chromium 进阶模式（直接改写已有本地目录） |
| **系统可见性** | 浏览器私有区（侧边栏 0ms 预览 + 拖入/导出） | Finder / 资源管理器直接可见，原地覆盖 |
| **安全隔离** | 源级私有沙盒隔离 | 浏览器内核强锁死在用户选中的单一根目录 |

**路径映射约定**：建议区分 `/workspace/...`（默认 OPFS 私有工作区）与 `/local/<目录名>/...`（挂载后的本地真实目录），避免用户误覆盖或混淆两个世界的文件归属（具体策略见第 8 节）。

### 3.2 按需懒加载能力包矩阵（纯浏览器无扩展）

| 能力包 | 底层浏览器原生 / WASM 技术 | 典型日常 Agent 任务 | 算力/隐私收益 |
| :--- | :--- | :--- | :--- |
| **本地结构化数据引擎** | **SQLite-WASM** / **DuckDB-WASM**（直连 OPFS） | 拖入几十 MB 的 CSV/Excel/Parquet/账单，直接跑 SQL 聚合、去重、透视分析 | 就地生成汇总，节省整份文件的传输时间 |
| **轻量脚本与文档计算** | 隔离 **JS Worker** + 懒加载 **Pyodide（WASM Python）** | `pandas`/`openpyxl`/`pypdf`/`matplotlib` 清洗数据、生成带公式 Excel、拆合 PDF、画统计图 | 替代绝大部分常规 Python 云端沙盒需求 |
| **原生多媒体轻处理** | **Canvas / OffscreenCanvas** + **WebCodecs** + 懒加载 **ffmpeg.wasm** | 图片批量裁切/压缩/加水印、PDF 转图片、SVG 转高清图、短视频裁剪/提音频/转 GIF | 直接调用用户本机硬件编解码器 |
| **活体微应用交付** | 独立隔离域 + **Service Worker 虚拟站点** | 交付可读写当前工作区数据的多文件 HTML+CSS+JS 小工具（看板、标注器、交互课件） | 0ms 打开即用，不再只是一段死代码或静态截图 |
| **中长期：端侧小模型** | **WebGPU** + ONNX Runtime Web / Transformers.js | 本地 OCR、文档向量切分检索、语音本地转写、图片背景抠除 | 零推理 API 成本、极致离线隐私保护 |

### 3.3 包体控制、缓存与内存红线
- **严禁阻塞首屏**：Pyodide、DuckDB-WASM、ffmpeg.wasm 等均在 10–30 MB 量级，**绝不打入 `morphz.ai` 首屏 Bundle**；一律做成“能力包声明 + 首次工具调用时按需拉取 + Cache Storage 永久本地缓存”。
- **单标签页内存与超时边界**：浏览器单页 WASM 堆通常受限于 1–4 GB；每个计算任务强制带字节预算与超时熔断。遇到超出端侧承受边界的超大视频、重编译或 7×24 长任务时，明确提示并通过 `transfer` 平滑把数据送往本机 `morphz-edge` 或 Cloud Sandbox 接力。

---

## 4. 协议复用、多标签页单主与休眠友好通信

### 4.1 身份与无感自动配对
- **非对称密钥存储**：在浏览器端通过 WebCrypto API 生成 `Ed25519` 密钥对（现代 Chrome 113+ / Safari 17+ / Firefox 129+ 原生支持），设置 `extractable: false`，将 `CryptoKey` 持久化至 IndexedDB，私钥永不以明文形式出现在 JS 内存或网络请求中。
- **浏览器身份模型**：每个“浏览器 Profile（当前源的 IndexedDB）”对应一个稳定的浏览器设备实例（`browser-<profile-fp>`），名称附带清晰标识（如 `Chrome · macOS`）与 `metadata.node_class = "browser"`，与桌面端常驻 `morphz-edge` 在管理面板上明确区分。
- **复用现有配对状态机**：用户已登录 Web App 态下，客户端自动向同源后端申请一次性配对码（`/api/edge/pairing-codes`），随即在本地用 Ed25519 公钥完成 `/api/edge/pair` → `challenge` → `connect`（复用 `morphz/src/web.rs` 现有路由与签名验证逻辑 `execution_node_connection_proof_message`），全程**对用户零命令行、零配对码粘贴动作**。

### 4.2 多标签页单主选举（Single-Leader）
用户同时在同一个浏览器打开 3 个 `morphz.ai` 标签页时，绝不允许注册出 3 个重复的 Browser Edge 节点争抢同一条命令：
1. **传输与状态协调**：首选 `SharedWorker` 作为单一协议守护协程，所有同源标签页通过 `MessagePort` 与其共享状态；对于不支持 `SharedWorker` 的环境（如部分移动端 Safari 视图），自动回退到 `BroadcastChannel` 协调。
2. **互斥锁选举**：配合浏览器原生的 **Web Locks API（`navigator.locks.request("morphz-browser-edge-leader", ...)`）** 确保同一时刻全局有且仅有 1 个 Leader 实例持有一个 `node_id` 与 Runtime 建连。
3. **无感故障转移**：当 Leader 所在标签页被关闭，浏览器会自动释放对应的 Web Lock，另一个在线标签页毫秒级接管 Lock、复用 IndexedDB 中的同一把 `Ed25519` 私钥重新 `connect` 并继承同一个 `node_id` 与 `target_id`。

### 4.3 事件驱动按需领取（严禁空轮询）
根据 `AGENTS.md`（健康空闲零周期性刷新）与既有文档 `docs/architecture/agent_cell_edge_idle.md` 的硬约束，Browser Edge **绝不允许**照搬早期 CLI 的高频率长轮询 `POST /api/edge/nodes/:node_id/jobs/claim`，否则会把云端按需休眠的 Cell Runtime 永远保活：
1. **推送唤醒替代空轮询**：复用 Web App 现有的会话长连接（`/ws` 或 `/api/sessions/:session_id/io/stream`）。当服务端在该用户归属的 Browser `node_id` 上落库一条新的待执行 `EdgeCommand` 时，通过现有事件流向在线前端推送一条轻量化信号（`edge_command_pending: { node_id, command_id, hint }`）。
2. **按需精准认领**：浏览器 Leader 收到唤醒信号、或标签页刚建立连接 / 从后台恢复 `visible` 时，才发起**单次有界**的 `POST /api/edge/nodes/:node_id/jobs/claim`（`wait_seconds = 0` 即领即走）；认领并执行完成后通过 `/output` 与 `/finish` 回传。
3. **休眠兼容与安静退避**：严格处理 `503 edge_runtime_sleeping`（参见 `morphz/src/edge_node.rs` 的 `is_runtime_sleep_response`），在无活跃任务期间绝不因保活心跳主动唤醒已休眠的 Cloud Cell；仅在网络断开重连时执行单次校验与有界状态同步。

### 4.4 页面关闭、冻结与异常降级
- **主动退场**：监听 `pagehide` / `beforeunload` 事件（使用 `fetch(..., { keepalive: true })` 或 `navigator.sendBeacon` 的受限兼容通道），尝试提前上报节点离线/暂停状态。
- **执行期中断**：若用户在任务执行中途关闭网页或系统将标签页深度冻结，正在执行的 `EdgeCommand` 不会收到 `/finish`；等待 Runtime 侧 `ExecutionJob` 租约自然到期失败收口。**严禁**私自将本应在浏览器执行的写操作回退到云端沙盒或伪造完成回执。

---

## 5. 安全与隔离边界

Browser Edge 直接运行在用户已登录的 Web App 中，安全边界必须把“**防主域 XSS 窃权**”与“**防越权读盘/无限内存膨胀**”放在首位：

### 5.1 异源隔离红线与独立预览域名设计（一步到位）
Agent 在 OPFS 或本地目录里写出的 HTML、JavaScript 或活体交互应用极可能包含不可信脚本（或间接提示词注入产物），因此从 Phase 1 起就一步到位采用**独立无认证隔离预览域名**架构：

1. **严禁主域及同父域子域加载**：
   - 绝对禁止把浏览器节点里的 `.html` / `.js` 文件直接以 `morphz.ai` 同源 `blob:` URL、同源 Service Worker 或带 `allow-same-origin` 的 iframe 挂载，否则恶意脚本可直接窃取 `localStorage`、IndexedDB 中的 Ed25519/登录凭据或冒用主站 API；
   - 也不采用 `preview.morphz.ai` 之类的同父域子域，避免泛域名 Cookie（`Domain=.morphz.ai`）与 Same-Site 边界风险。
2. **独立隔离域 + Service Worker 内存桥接完整链路**：
   - **独立域名宿主（如 `morphzusercontent.com`）**：只部署一个极薄的纯静态壳页面 + 专属 Service Worker（可直接托管于 Cloudflare Pages，零后端服务器成本，永远不设登录态、不存业务 Cookie、不挂业务 API）。
   - **侧边栏加载与通道握手**：`morphz.ai` 侧边栏打开 `<iframe src="https://morphzusercontent.com/preview/<session_nonce>/index.html" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads">`，并与内部页建立点对点的 `MessageChannel` / `postMessage` 通信（严格校验 `event.origin`）。*(注：在此独立域名上加 `allow-same-origin` 仅赋予 iframe 访问 `morphzusercontent.com` 自己这个零权限空域内 Service Worker 的权限，对 `morphz.ai` 依然受到浏览器底层硬同源策略的 100% 隔离保护。)*
   - **本机零网络流量吐文件**：iframe 内的页面发出 `<script src="./app.js">`、`import` 或 `fetch("./data.csv")` 时，请求直接被独立域自己的 Service Worker 在本地拦住（**不会真正发往公网**），通过 `MessageChannel` 向 `morphz.ai` 请求对应 `<session_nonce>` 授权目录内的只读文件字节；主页面校验相对路径无越界后直接从 OPFS / 本地目录分块返回给 Service Worker 包装成 HTTP 响应。
   - **防外泄 CSP 收口**：独立预览域默认下发严格 CSP（如限制 `connect-src 'none'` 或仅允许明确静态库），阻断恶意脚本读完预览数据后偷偷外传给第三方服务器。
3. **跨浏览器兼容性降级（Safari 等限制跨站第三方 iframe SW 的场景）**：
   - 部分浏览器（如 Safari）默认限制在第三方跨站 iframe 中注册 Service Worker。检测到此类环境时自动采取双路优雅降级：**单文件 HTML / 图表**走 `<iframe sandbox="allow-scripts" srcdoc="...">`（无同源隔离孤岛）；**多文件完整微应用**则提供「在独立隔离标签页中打开预览」按钮，在新开的一方上下文加载独立预览域并继续通过 `window.opener` / `MessageChannel` 取本地字节。
4. **计算沙盒隔离（Phase 2）**：浏览器内跑 JS 沙盒或 Pyodide（WASM Python）同样必须在隔离 Web Worker + 无状态源内执行，严格禁用主域凭据与 DOM 访问，并通过内存上限与执行超时强制熔断。

### 5.2 路径校验与有界读取预算（对齐 `AGENTS.md`）
- **路径规范化防逃逸**：虚拟文件系统层对所有路径强制执行规范化（禁止 `..` 逃逸、规范处理前导斜杠、拒绝符号链接越界或特殊隐藏系统文件）。
- **强制有界预算**：单次 `list_files`（默认分批上限，例如 200 条 + 游标）、`read`（按行/字节分段读取，大文件只读取请求窗口）、`grep`（命中条数与扫描字节上限）以及跨节点 `transfer` 均携带明确预算上限，禁止浏览器端把数百 MB 大文件一次性 `arrayBuffer()` 塞进内存。

### 5.3 网络与 CORS 边界
- 网页环境下的 Browser Edge 不拥有系统级 Raw Socket，所有出站网络仍受浏览器同源策略（CORS）与混用内容（Mixed Content）限制；
- 若隔离代码沙盒需要阻断任意外呼（防止数据渗漏），在隔离预览域的 CSP 中默认限制 `connect-src 'none'`（或仅放行明确白名单静态 CDN），外部网页抓取统一由云端 `web_fetch` 承担。

---

## 6. 跨仓库改造清单

### 6.1 Morphz 主仓库 Runtime（`/Users/shafreeck/Codes/Morphz/morphz/src/`）

| 模块路径 | 改造内容说明 |
| :--- | :--- |
| `application/packages/application/src/runtime.ts`<br>`morphz/src/web_session_io.rs`<br>`morphz/src/session_io/mod.rs` | 将伴随浏览器绑定和文件引用接入类型化投递。Runtime 核验当前 Principal、页面与节点绑定，把它作为本次输入的执行上下文，独立于持久化的 `session.default_target_id`。 |
| `morphz/src/runtime/handles.rs`（及相关 Turn 构建模块） | 在创建 Turn / Thread 上下文时保留 `active_browser_target` 元信息；当 Session 没有绑定其它可用节点且未启用 `local_enabled` 时，允许将其作为本次 Turn 的默认物理目标兜底（而不固化进 `session.default_target_id`）。 |
| `morphz/src/execution_target/dispatcher_and_tools.rs` | 增强模型侧工具可见性裁剪：根据当前 `default_target` 与 `active_browser_target` 的 `capabilities` 决定暴露哪些工具；实现浏览器专属内置工具（如 `browser_preview`、`browser_eval`）向 `active_browser_target` 对应 `EdgeNodeBackend` 的透明转发。 |
| `morphz/src/memory/contract/execution_and_edge.rs` & 存储层 | 为浏览器节点约定标准化 `metadata` 字段（`node_class = "browser"`、`storage_mode`、`local_root_name`、`capability_packs`），并补充离线过期临时浏览器节点与 Target 的**有界定期清理（GC）**机制，防止用户长期使用积累大量僵尸浏览器节点记录。 |
| `morphz/src/web.rs` / 会话事件流广播 | 在有新的 `EdgeCommand` 入队且目标 Node `node_class == "browser"` 时，向对应会话/用户事件流发出轻量 `edge_command_pending` 通知，避免前端做空轮询。 |
| `morphz/src/execution_target/`（Phase 3 预留） | 在 `ExecutionTargetRegistration` / 心跳协议中预留可选自定义工具 Schema 宣告位，便于未来浏览器或扩展端动态注册 `browser_dom_*` 等专属工具。 |

### 6.2 Morphz Web App（`/Users/shafreeck/Codes/Morphz/application/`）

> **包路径注意**：仓库内已存在 `/Users/shafreeck/Codes/Morphz/application/packages/browser/`（用于个人书签存储模型），因此新包命名为 **`application/packages/browser-edge/`**，避免命名冲突。

- **`application/packages/browser-edge/` 模块划分**：
  - `edge-client`：WebCrypto Ed25519 密钥管理、IndexedDB 持久凭证、无感配对、`challenge/connect/heartbeat/claim/output/finish` 纯出站 TS 协议实现（含 `503 edge_runtime_sleeping` 退避）。
  - `leader-election`：`SharedWorker` + `Web Locks API`（降级 `BroadcastChannel`）单主调度器。
  - `fs-opfs`：基于 OPFS 的主虚拟文件系统实现，提供有界 `read` / `write` / `edit` / `list_files` / `grep` / `glob` 与 `transfer` 流式分块上传/下载。
  - `fs-local-fsa`：基于 File System Access API 的本机文件夹挂载、IndexedDB 句柄保存、`requestPermission` 恢复、只读降级检测与路径防逃逸封装。
  - `capability-packs`（Phase 2）：按需懒加载 WASM 能力包管理器（DuckDB-WASM / SQLite-WASM / Pyodide / ffmpeg.wasm + Cache Storage 缓存与内存/超时熔断）。
  - `preview-host`：部署到独立无认证预览域名（如 `morphzusercontent.com`）的极薄静态壳页与隔离源 Service Worker，通过 `MessageChannel` 向主域按需读取只读文件块，附带 Safari 降级方案。
  - `tools`：面向 Browser Edge 的执行分发器（包含文件工具适配器、`browser_preview` 与算力包工具适配器）。
- **Web App UI 轻量化接入**：
  - 输入框沿用原文件条与「添加」入口。工作区提供导出文件、挂载目录和恢复访问。
  - 侧边栏隔离预览器：识别指向当前 `active_browser_target` 的 `target_id` 文件链接或 `browser_preview` 指令，直接通过独立隔离预览域名实时渲染多文件应用与导出。

#### 对话中的文件交互

1. 拖入文件时，消息区提示上传到云端或会话，并说明完整文件将成为消息附件。输入框提示「供 AI 读取本地文件」，同时说明浏览器暂存或本机路径引用。拖拽期间，整个消息区和输入框各自显示遮罩，指针所在区域高亮。文件都进入当前草稿，用户可以继续写消息再发送。
2. Web 的本地文件暂存在当前浏览器。Desktop 引用已连接的本机执行节点及文件路径，选择与会话默认节点独立。桌面节点断开时，在草稿区提示错误。
3. 「＋」菜单同时提供本地读取和上传。已添加的本地文件可逐个「转为附件」，上传成功后草稿中显示附件，失败时保留原引用。
4. 浏览器工作区仍可从「＋」使用。支持文件夹授权的浏览器可以将目录挂载到 `/workspace/local/<mount_id>`，每次授权有独立的路径。任务需要把本地文件交给其他执行节点时，沿用已有 `transfer` 和审批。

### 6.3 MorphzCloud（`/Users/shafreeck/Codes/MorphzCloud/`）
- **API 网关同源代理**：确保面向 Web App 的控制面网关正确透传并鉴权 `/api/edge/pairing-codes`、`/api/edge/pair` 及 `/api/edge/nodes/*`（包括签名请求头与上传/下载流），保持零额外 CORS 阻断。
- **Standard Cloud 休眠配合**：在 `apps/cell-agent/` 中补齐 `docs/architecture/agent_cell_edge_idle.md` 定义的被动维护路由边界（`challenge`、`connect`、`heartbeat`、`jobs/claim` 不刷新 Cell 的 `lastActivityAtMs`），确保任何 Edge 节点（无论 CLI 还是 Browser）在线时都不会误把闲置的云端 Cell Runtime 永久吊在内存里。

---

## 7. 分阶段实施路线图与验收门槛

### Phase 1：MVP — OPFS 主工作区、独立隔离域雏形与双端互通

**首个开发切片。** 在当前 Web App 输入框拖入 CSV，经 Session IO 发送文件引用，由同一浏览器执行一个有界的统计操作，再让云端沙盒用同一份文件接手。用网络记录验证拖入和浏览器处理期间原文件的上传字节为零，以及云端接手时可直接沿用原文件。另验收主动选择「对话附件」时的上传和跨端打开。

- **交付范围**：
  - 实现 `application/packages/browser-edge` 核心：`Ed25519` 无感配对、多 Tab 单主选举、OPFS 默认主工作区（含拖入与一键导出）、Chromium 可选本地目录挂载（`File System Access API`）、基础文件工具集 + 跨节点 `transfer`；
  - 一步到位接入独立无认证隔离预览域名（部署 `preview-host` 静态壳页 + `MessageChannel` 文件桥接与 Safari 降级，先跑通隔离单页及基础多文件预览）；
  - Runtime 支持 `client_target_id` 每 Turn 注入 `active_browser_target`、按 `capabilities` 裁剪工具、通过既有事件流触发按需 `claim`，并实现离线临时浏览器节点有界清理。
- **验收门槛**：
  1. 新用户零安装打开网页，直接让 Agent 生成 HTML/文本至 `/workspace` 并在侧边栏独立隔离域 0ms 打开；
  2. Chrome 桌面端授权本地文件夹后，Agent `write`/`edit` 静默原地改写真实硬盘文件，无下载弹窗；
  3. 同一用户同时拥有 `mini-m4` 与浏览器节点时，发消息无需切换默认节点，可将主力节点的产物 `transfer` 到当前浏览器工作区；
  4. **单测/集成与安全门禁**：多 Tab 并发打开仅注册 1 个在线 `node_id`，关闭 Leader Tab 后 3 秒内无缝切换；健康空闲 5 分钟内浏览器与网关之间 **0 次** `jobs/claim` 空轮询请求；恶意构造的预览 HTML 试图读取 `window.parent` / 主站 Cookie / `localStorage` 时 100% 被拦截；大文件读取严格按页/字节窗口截断。

### Phase 2：懒加载算力 OS 与多文件活体微应用预览
- **交付范围**：
  - 上线 `capability-packs` 按需懒加载能力矩阵：隔离 JS Worker、DuckDB-WASM / SQLite-WASM、Pyodide（WASM Python）与多媒体 WebCodecs/Canvas/ffmpeg.wasm，配合 Cache Storage 缓存；
  - 完善多文件 Service Worker 虚拟站点预览闭环（支持带 `fetch("./data.csv")` 的活体微应用增量刷新与导出）；
  - 封装自动绑定当前 `active_browser_target` 的 `browser_preview` 与隔离 `browser_eval` 内置工具。
- **验收门槛**：
  1. 懒加载能力包首次调用前，Web App 首屏 JS 增量可控且不下载 WASM 引擎；二次调用命中 Cache Storage 秒开；
  2. 多文件 HTML+CSS+JS 应用可直接读取 OPFS 内本地数据并增量刷新渲染，恶意脚本无法触及主站任何凭据或发起未授权外连。

### Phase 3：协议泛化与 Chrome 扩展版（衔接方向 B）
- **交付范围**：
  - 扩展 Edge 注册/心跳支持节点动态宣告自定义工具 Schema；
  - 复用 `edge-client` 打包为 Chrome Extension Manifest V3 Service Worker 宿主，注册 `browser_tab_list` / `browser_snapshot` / `browser_click` 等 Browser Use 工具，复用 Morphz 既有审批确认流保护高风险页面操作（提交/删除/支付）。
- **验收门槛**：
  1. 未装扩展时 Web App 正常提供方向 A 能力；安装扩展配对后，扩展节点与网页沙盒节点职责清晰并存、多设备不串台；
  2. 高风险浏览器操作触发既有 `WaitingApproval` 挂起与用户显式授权后方可执行。

---

## 8. 已确认决策与开放问题

### 已确认方向
- **底层统一 Edge Node + 上层 `active_browser_target`**：避免来回切节点，同时继承跨节点 `transfer` 与审批流。
- **Browser-as-an-Edge-OS（OPFS 主角 + 按需懒加载算力包）**：覆盖 80%–90% 轻量场景，保留隐私与云端零沙盒成本。
- **独立无认证隔离预览域名（一步到位）**：直接申请并启用独立隔离域 + Cloudflare Pages 极薄静态壳与 Service Worker 内存桥接（具体域名待注册后填入配置）。

### 待拍板的 2 个实施细节
1. **OPFS 与挂载本机目录的路径呈现策略**：
   - **选项 A（显式分根）**：OPFS 固定 `/workspace`，本地挂载固定 `/local/<目录名>`，两套目录可同时存在并互相拷贝。
   - **选项 B（单一工作区切换）**：当前浏览器节点始终只有一个 `/workspace`，未挂载时指向 OPFS，挂载本地目录后 `/workspace` 直接映射到本机目录（切换前提示未导出文件）。
   - *需确认*：更倾向“双根并存减少状态切换丢失感（A）”，还是“模型视角始终只有一个 `/workspace`（B）”。
2. **离线临时浏览器节点的保留时长（TTL）与清理策略**：
   - 浏览器标签页关闭后，节点会处于 `Offline` 状态。考虑到用户可能是刷新页面（几秒后复用同一个 `node_id`）也可能是换了设备再也不回来，需要确定离线保留窗口（例如连续离线超过 7 天自动逻辑归档，或按单用户最多保留最近 N 个浏览器节点做 LRU 清理），以及清理后历史上引用该 `target_id` 的聊天气泡链接的失效展示方式。

---

## 9. 远景展望（Future Vision）

> **当前定位**：本节仅作远期架构思考留档，**Phase 1–3 不投入具体研发精力**，现阶段全力聚焦单浏览器零安装工作区与端侧懒加载沙盒闭环。之所以在架构上提前坚持「底层统一 Edge Node 协议」，正是为了未来无需推翻重来即可平滑打开这扇门。

### 9.1 多浏览器跨设备协同与分布式边缘算力池
由于 Browser Edge 本身就是一套标准的 `ExecutionTarget` + 异步 `ExecutionJob` 协议，未来在产品时机成熟时，可将浏览器的参与模式从单纯的“当前屏幕伴随节点（`session_companion`）”演进扩展出“主动开放算力的节点（`remote_worker`）”：
1. **手机遥控个人多端浏览器**：用户在电脑端显式开启托管后，外出用手机访问 Web App 即可将文件/WASM 计算任务精准调度到家中或办公室开着的桌面浏览器执行，算完经 `transfer` 回传手机预览。
2. **Map-Reduce 式个人/群体边缘算力池**：Runtime 利用多 `ExecutionTarget` 并行下发 `ExecutionJob` 的既有能力，把可分片任务（批量文档抽取、图片/音视频分片转码、离线数据集分析或分布式 WebGPU 轻量推理）同时派发给多个在线浏览器节点并行执行后汇总。
3. **跨用户空闲算力众包（更远期探索）**：当大量用户同时在线使用网页端产品时，可在用户知情同意的前提下，通过加密/脱敏分片或差分隐私隔离计算，把在线浏览器的空闲算力聚合成轻量化分布式边缘网络。

### 9.2 未来落地时需同步补齐的关键边界
- **后台标签页节流与息屏冻结**：需结合页面可见性上报 `worker_eligible` 状态与 `Screen Wake Lock API`，防止把远程任务派给已被系统冻结的后台标签页。
- **数据局部性与授权一致性**：有本地 OPFS/FSA 数据依赖的任务就近调度，无状态纯算力分片才任意并发；桌面本地目录授权失效时自动收敛 `capabilities`。
- **隐私加密与资源知情权**：跨设备/跨节点数据分片需走受控加密与脱敏边界；任何承接远程算力的标签页必须提供显式运行提示、并发上限保护与一键暂停开关。
