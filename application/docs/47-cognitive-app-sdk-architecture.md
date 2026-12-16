# 认知应用 SDK 与隔离架构规范（v1 规划）

日期：2026-12-16  
状态：已确认架构方向（设计规范。本文严格区分 `@morphz/cognitive-app-sdk@0.3.0` 与现行代码已实现行为，以及 v1 演进目标，不将规划目标视作已落地能力。）

本文确立 Morphz 认知应用的统一分层边界、第三方应用部署形态与安全信任模型、UI 布局扩展槽位、受控消息流／失效订阅协议，以及 `@morphz/cognitive-app-sdk` 从当前实验性 `0.3.0` 协议包演进为完整开发套件的路线图。

---

## 1. 定位与第一性原理

Morphz 的认知应用不是运行在通用桌面里的任意第三方插件，也不是彼此割裂、各自复制对话与存储的小孤岛。所有内置与第三方认知应用共享以下四条第一性原理：

1. **数据主权与有界按需读取（对齐 `AGENTS.md`）**  
   Platform、Runtime 与所属权威应用各自拥有真实数据主权；任何读取、查询、订阅必须携带游标、分页与行/字节预算，隐藏页零订阅与零 I/O，严禁在打开应用时把全库历史一次灌入内存或 DOM。
2. **双主体对等与来源权威（Human / Foreground Agent / Background Task-Run）**  
   Human 界面交互与 Agent 工具调用共用同一套声明式操作契约，但执行权威严格取决于 Host 与 Runtime 验证后的调用来源（前台用户输入 `input` vs 后台自主调度 `task-run`），绝不依赖模型参数或客户端自报声明。
3. **Air-Gapped 数据封闭安全（Confinement over Checkbox Fatigue）**  
   数据泄露风险等于「读到隐私数据」加上「存在外传通道」。与其给用户弹出二十个看不懂的权限勾选项，不如提供物理／协议双层断网封锁的纯离线执行环境——只要外传通道被彻底切断，用户就可以放心地向本地离线应用开放全量个人记忆、消息流与资料。
4. **壳层统一、内容自由与同契约双传输**  
   桌面／Web 窗口壳层（左栏、顶栏、右栏单槽与底部输入框）由宿主统一渲染以保证视觉、无障碍、窄窗与键盘导航秩序；主画布自由承载专业场景 UI。第一方内置应用与第三方应用共享同一逻辑契约，但通过传输层差异避免不必要的序列化与打包妥协。

---

## 2. 内置应用三层分层模型（13 个内置应用映射）

**结论：并非所有内置应用都应该塞进第三方沙箱 SDK。** 全部 13 个内置应用按照在系统中的权限根基划分为三层，与「核心四应用不可卸载，其余应用均可卸载与重装」的产品边界完全对齐：

| 层级 | 包含应用 | 是否走 SDK | 卸载规则 | 架构职责与现行宿主位置 |
|---|---|---|---|---|
| **Layer 0：平台内核基座** | `对话`（`morphz.dialogue`）、`事项`（`morphz.inbox`）、`资料`（`morphz.objects`）、`项目`（`morphz.projects`） | **不走第三方 SDK**；作为宿主底座暴露底层原语，仅严格遵守同一 UI 槽位规范 | **不可卸载**（核心 4 应用） | 承载 Platform 真相与权限门禁；SDK 向外提供的对象目录、事项、项目与对话消息流正是由这 4 个内核面供给，强行自举会造成循环依赖。详见 [`core-surface-applications.ts`](../apps/web/src/core-surface-applications.ts) |
| **Layer 1：系统特权应用** | `浏览器`（`morphz.browser`）、`终端`（`morphz.terminal`）、`活动监视器`（`morphz.monitor`）、`认知`（`morphz.cognition`）、`协作`（`morphz.collaborators`） | **UI 槽位与数据投影对齐 SDK 契约**；底层使用宿主受控特权驱动（不走 1 MB iframe / 外部 HTTP） | **可卸载／重装** | 相当于操作系统的「浏览器 / 终端 / 活动监视器 / 系统协作」。强依赖 Electron guest WebContentsView、本机 PTY、Runtime 管理员遥测/图谱直连或本机 CLI 发现与 Token 签发 |
| **Layer 2：标准认知应用** | `Code`（`morphz.code`）、`写作`（`morphz.writing`）、`阅读`（`morphz.reader`）、`剧本工作室`（`morphz.script-studio`） | **v1 演进目标：全面迁移至 SDK**，作为第一方标杆实现 | **可卸载／重装** | `Code` 检验多线程编程流、右栏单槽变更/文件树、受控工作区与认知版本能力，以及随包 Coding Harness（详见 [`48-code-cognitive-application-architecture.md`](./48-code-cognitive-application-architecture.md)）；`写作` 检验文档读写、顶栏动作与 AI 辅助；`阅读` 检验原件分块、划词引用与右栏批注；`剧本工作室` 检验独立领域存储与声明式 Harness |

### 同契约、双传输机制（Same Contract, Two Transports）

为避免 Layer 2 内置应用迁移到 SDK 后被迫经由本地回环 HTTP 序列化或退化到 1 MB 单文件 `srcdoc` iframe，SDK v1 将**逻辑契约**与**物理传输**解耦为两种档位：

1. **In-Process Transport（第一方同进程适配器）**：面向仓库内的 Layer 2 内置应用。UI 可直接使用宿主 Vite 模块与 React/`--studio-*` 原语，但必须通过 SDK 定义的强类型 Capability Adapter 访问宿主数据、消息流、UI 槽位与 AI 辅助，禁止直接触碰内部未声明状态或绕过授权门（先自吃狗粮，检验 SDK 表达力）。
2. **Isolated Sandbox Transport（第三方隔离传输）**：面向所有外部作者应用。UI 强制运行于双层隔离 `srcdoc` iframe + 信用背压 `MessagePort`（见 [`cognitive-document-bootstrap.ts`](../packages/application/src/cognitive-document-bootstrap.ts)），后端按部署形态分别走内存纯客户端代理、受管本地进程通道或远端 HTTPS 网关。

---

## 3. 第三方认知应用的三种部署形态与两档信任模型

早期文档 [`42-third-party-cognitive-app-contract.md`](./42-third-party-cognitive-app-contract.md)（v0.3）仅落地了「独立外部后端服务」一种接入路径。按第一性原理，第三方认知应用实际包含三种独立形态：

### 3.1 三种部署形态

| 形态 | 架构组成 | 通信链路 | 典型场景 | 当前实现状态 |
|---|---|---|---|---|
| **形态 A：纯前端离线沙箱应用**<br>（Air-Gapped / Zero-Backend） | 仅含前端静态资产包 + 宿主机托管的 App-Private Store；**无后端进程、零网络** | `iframe ↔ Host` 纯内存 `MessagePort` 双向调用；私有数据落宿主机本地隔离库 | 只读消息视角看板、记忆图谱浏览器、复盘/统计仪表盘、私人笔记/卡片、交互式阅读增强视图 | **v1 升级为第一等公民**（待实现离线全读授权与 App-Private Store） |
| **形态 B：本机工具进程应用**<br>（Local Process） | 受沙箱约束的前端 UI（可选）+ 本机运行的可执行服务／MCP 式适配进程 | 前端走 `MessagePort` → 宿主受权代理 → **stdio / Unix Socket / Named Pipe** 连接本机子进程 | 本地 Python 数据分析、音视频处理、本机 Git 仓库分析、本地模型工作流 | **v1 规划目标**（替代手改 0600 JSON 与 `127.0.0.1` 例外配置，同时兼容 Windows） |
| **形态 C：外部服务连接型应用**<br>（Remote HTTPS / Connected） | 可选沙箱 UI + 作者独立运行在云端／企业内网的 HTTPS 领域服务与数据库 | `MessagePort` → Host `CognitiveAppGateway` → **HTTPS + Host Delegation / 托管凭据**（OAuth2 PKCE 或 API Key Vault） | Notion、Linear、GitHub、飞书多维表格、企业内部系统同步与工作流对接 | **v0.3 已落地原型闭环**（目前需通过绑定文件接入；OAuth2/自助 Vault 列为后续演进） |

### 3.2 面向用户的两档信任模型

安装、授权与「应用管理」界面不向普通用户暴露晦涩的协议术语，而是聚合为两个清晰直观的信任档位：

| 信任档位 | 网络、进程与外部链接 | 默认可开放的数据读取范围 | 适合心智预期 |
|---|---|---|---|
| **🔒 纯离线本地应用**<br>（Air-Gapped Sandbox） | **零网络、零外部后端、零本机任意文件读写、禁止静默外链跳转** | 允许在用户显式一键授权下，**只读访问全部个人本地隐私数据**（完整记忆图谱、全量对话消息流、全部资料与事项）+ 读写自己的独立私有本地存储 | 「我的全部记忆与聊天记录绝不会离开这台设备，可放心用来渲染任何个人专属视图」 |
| **🌐 联网 / 外部连接应用**<br>（Connected App） | 允许连接指定远端 HTTPS 服务或受管本机工具进程 | **严格最小授权**：默认禁止全量读取记忆与全量对话流；只能访问本应用自身投影对象、显式授权项目内的资料与事项，以及默认 `app-scoped`（仅关联本应用的轮次）对话上下文 | 「数据会经过外部服务或本机外部程序，只给与手头项目直接相关的最小上下文」 |

> 若一个应用同时声明需要**外部后端／网络**又申请**全量记忆或全量全局消息**，Platform 在安装校验与授权阶段直接视为**策略冲突并拒绝**（或强制要求降级到最小项目范围，仅由用户作为极高风险特例在专门高级选项中手动解锁并审计记录）。

---

## 4. Air-Gapped 纯离线沙箱的四道安全防线与私有存储

**核心安全铁律**：即使沙箱内部被完全攻破或代码本身就是恶意的，只要四道防线共同成立，它既无法直接通过网络传出隐私数据，也无法借 Morphz Agent 间接外传，更无法通过版本更新偷渡。

### 防线 1：网络层双保险彻底断网（不只是前端 CSP）
1. **沙箱与浏览器策略**：保留 [`cognitive-document-bootstrap.ts`](../packages/application/src/cognitive-document-bootstrap.ts) 与 [`resource-policy.ts`](../packages/core/src/resource-policy.ts) 的强隔离策略：
   - 外层受信任 Wrapper + 内层 `sandbox="allow-scripts"`（**不赋予** `allow-same-origin`、`allow-popups`、`allow-top-navigation`、`allow-forms`、`allow-modals`）。
   - CSP 锁定 `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`，**v1 显式补全 `worker-src 'none'`**（若允许离线 WASM 运算，单独用受控 `'wasm-unsafe-eval'` 策略并禁止 Worker 绕过网络拦截）。
   - `Permissions-Policy` 全禁用：`camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), clipboard-write=()`。
2. **Electron 主进程硬封锁（v1 新增）**：
   - Desktop 宿主为纯离线认知应用提供独立 Partition / 网络策略钩子，在主进程 `session.webRequest.onBeforeRequest` 层无条件拦截除宿主持有静态资产协议外的一切出站请求，同时关闭 WebRTC、禁用 DNS prefetch。即使渲染引擎未来出现 CSP 边缘缺陷，也无法发出任何字节。
3. **外链诱骗防护**：
   - 纯离线沙箱禁止调用 `openExternal`，禁止渲染可点击自动跳转外部 URL 的伪装链接（`href="https://evil.com/?leak=..."`）；若展示来自原件或消息的 URL，交由宿主解析并在安全提示下打开，或截断／剥离来自不可信 UI 的构造链接。

### 防线 2：单向数据二极管——堵死 AI 间接提示词注入
这是 Agent 时代最隐蔽的数据外传通道：**断网的恶意应用如果能把窃取的记忆 + 恶意指令写进「会被主 Agent 读取的共享记忆或项目文档」，就能借拥有联网权限的主 Agent 之手把隐私外传到公网。**

因此，Air-Gapped 全读沙箱必须遵守**单向数据二极管（Data Diode）原则**：
- **高敏只读与公共写隔离**：当应用拥有「全量记忆 / 全量消息 / 跨项目全量资料」读取权限时，**不允许它静默往主记忆系统、通用资料库（`content_entries`）或公共事项里自动写入内容**。
- **输入框 `compose()` 人类最终确认**：调用 `compose()` 只能把明文草稿填入底部 Composer 输入框，**宿主负责剥离零宽字符、不可见控制符及伪装系统标记**，100% 明文可见展示给用户，且永远不能替用户点击发送。
- **导出与剪贴板人工门禁**：禁止后台静默读取或写入系统剪贴板；导出文件必须经宿主系统弹窗（由用户亲手指定目标文件名与目录后写入）。

### 防线 3：堵死跨版本权限偷渡（Trust-Tier Storage Isolation）
- **升级断库铁律**：若某个应用在 `v1.x` 时是 **🔒 纯离线**（曾拿到全量记忆只读并拥有本地私有存储），而作者发布的 `v2.0` 变更为 **🌐 联网 / 外部连接**：
  1. Platform **禁止 `v2.0` 继承 `v1.x` 的 App-Private Store**（强制隔离新建空库或要求用户显式清除旧私有数据后重新接入）；
  2. 安装确认界面用高风险警告标明信任档位升格，从根本上消灭「v1 先离线囤隐私、v2 改联网发走」的跨版本偷渡攻击。

### 防线 4：有界按需读取（严守 `AGENTS.md`）
- 授权「全量可读」绝不意味着打开应用就把数 GB 的 `runtime.sqlite` 与消息历史倒进 iframe：
  - 所有记忆（`memory.*`）与消息（`conversation.*`）接口均强制带检索词／过滤条件、单页行数与字节上限（例如单次分页 ≤ 50–100 条，单次载荷 ≤ 256 KiB）和稳定游标；
  - 大正文（长文档、工具完整输出、执行输入/结果）仅返回摘要，必须由用户点击展开后二次点读，严禁列表预取。

### 4.1 离线应用私有本地存储（App-Private Store）
为解决形态 A 没有自己的数据库后端、但仍需持久化看板分组、自定义标签或本地工作状态的问题，v1 由 Morphz 宿主统一托管 **App-Private Store**：
- **隔离键维度**：`(tenantId, principalId, appId, trustTier)`（同应用跨信任档位强制隔离）。
- **数据模型**：提供受限结构化记录／KV CRUD（带 CAS `expectedRevision`、单应用容量配额与键数上限、单值 JSON 校验与字节上限）。
- **不可变与生命周期**：应用卸载时默认提示用户是否保留或同步清理其私有数据；该私有存储默认**不自动进入主 Agent 对话上下文**（仅在应用显式通过 `OperationDefinition` 或用户显式引用时受控暴露），防止成为间接提示词注入的隐蔽缓冲区。

---

## 5. 权限模型、作用域与来源权威

### 5.1 作用域（Scopes）：补齐「无项目」轻量场景
在 v0.3 的 `scope: "project" | "objects"` 基础上，SDK v1 增加 **`workspace`** 作用域：
- `workspace`：面向不归属具体项目的全局／个人能力（对应轻量日常场景——用户不开项目也能用认知、监视器、协作、个人复盘、阅读／写作工作区）。
- `project`：限定在单个已授权项目内。
- `objects`：限定在精确列举的一组 `{ objectId, versionRef }` 上。

### 5.2 来源权威（Authority Provenance）上升为声明式硬门禁
对应 `AGENTS.md` 中的**「认知应用权威：前台用户输入 vs 后台自主执行」**规则，SDK v1 将权限判定从“由第三方服务端自觉检查 `delegation.actor.source`”提升为 **Platform 与 Gateway 层的强制声明门禁**：

在 `OperationDefinition` 中新增必填/默认严格的 **`authority`** 字段：

| `authority` 取值 | 允许调用主体 | 平台 Gateway 拦截行为 | 适用操作示例 |
|---|---|---|---|
| `"human-only"`（最严默认安全值之一） | 仅直接操作界面的当前认证 **Human** | 凡来源为 `agent(input)` 或 `agent(task-run)` 一律拒绝 `403` | 卸载应用、授权变更、危险破坏性清空、最终资金/外部发布确认 |
| `"foreground-delegable"` | **Human**，或经 Host 验证源自**前台用户对话输入**（`source.kind === "input"` 且含 `initiatingHumanActantId`）的主 Agent | 拦截并拒绝所有后台自主执行（`task-run`）与外部协作者（`collaborator`）越权代决 | 替发起人完成/重开自有事项、验收交付、调整本人日程或执行明确的交互式创作 |
| `"autonomous-allowed"` | **Human**、前台 **Agent**，以及已准入项目的后台自主 **Agent**（`task-run`） | 按项目与授权策略放行执行步骤类操作，仍不允许冒充 Human 审批 | 查询状态、写入草稿/候选/进度注释、生成中间产物、提交待验收交付 |

### 5.3 正交能力表（Capabilities & Trust-Tier Matrix）

| 能力域 | 能力标识 | `🔒 纯离线（Air-Gapped）` | `🌐 联网 / 外部连接` | 说明 |
|---|---|---|---|---|
| **记忆** | `memory:read` | 支持全量（受限分页检索） | **默认禁止**（仅高危特例或禁跨项目） | 只读认知图谱 Frames / Observations / 脉络 |
| **消息流** | `conversation:read` | 支持 `none / app-scoped / project / all` | 仅支持 `none / app-scoped / project` | 脱敏投影流，含历史游标与增量订阅 |
| **输入草稿** | `conversation:compose` | 支持（只填草稿，明文可见） | 支持（只填草稿，明文可见） | 含 `TextQuote` 选文/网页引用，永不代发 |
| **执行记录** | `execution:read` | 支持按授权范围只读 | 仅 `project` 或关联 `inputId` | 只读 Thread / Job 列表与按需详情 |
| **资料对象** | `objects:read` / `objects:project` | 全量只读；私有回写隔离 | 限授权项目或本应用投影对象 | 支持分块读原件与目录投影，不复制正文进 Platform |
| **事项与项目** | `projects:read` / `tasks:read` / `tasks:write` | 只读全量；写受单向二极管约束 | 按项目授权读写（遵守 `authority`） | 创建事项、读取状态（禁止借此越权启动执行） |
| **私有存储** | `storage:private` | 支持（本地隔离库） | 仅自身远端/本机库，跨档不继承 | 结构化 KV/对象持久化 |
| **UI 槽位** | `ui:sidebar-tree` / `ui:inspector` / `ui:topbar` | 支持 | 支持 | 宿主原生渲染左栏子树／顶栏，右栏单槽竞争 |
| **AI 与 Harness** | `ai:harness` / `ai:assist` | 禁第三方自带外网模型；仅可申请宿主受控 Harness | 按声明绑定已安装 Runtime Harness | 轻量辅助请求经宿主路由到当前工作区模型 |
| **桌面代理** | `desktop:file-pick` / `desktop:export` | 仅用户显式交互触发弹窗 | 仅用户显式交互触发弹窗 | 沙箱永不触及任意本地路径 |

---

## 6. UI 布局规范与四大宿主扩展槽位（对齐 `DESIGN.md`）

为保持 Morphz 整体一致的 macOS 质感与窗口秩序，**只有「主工作画布」与「按需懒加载的复杂右栏」跑在沙箱 iframe 中**；左侧栏二级树、顶部工具栏与底部输入关联区全部采用**声明式数据结构 + 宿主原生组件渲染**（完美继承 Liquid Glass、明暗/强调色、减透明/强对比、80px 图标窄栏与移动端抽屉）。

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│  左上：应用/工作区          中：单层 48px 顶栏（宿主 + 至多 3-5 声明式动作）      右上 │
├──────────────┬────────────────────────────────────────────────┬───────────────┤
│ 左侧栏        │ 中间主画布                                      │ 右侧栏         │
│ （280px）    │                                                │ （固有4页签     │
│              │   第三方沙箱 iframe / 第一方适配器               │  + 至多1应用位） │
│ • 核心 4 项   │   • 自动注入 --studio-* Design Tokens          │               │
│ • 已固定应用  │   • 沉浸态或标准态自适应布局                     │ [活动][授权]   │
│   └ 声明式    │                                                │ [定时][设定]   │
│     下拉子树  │                 ┌──────────────────────┐       │ |[应用位:1]    │
│ • 运行中应用  │                 │ 底部悬浮 Composer      │       │  ├声明式或    │
│              │                 │（关联标签 + TextQuote） │       │  └懒加载沙箱  │
└──────────────┴─────────────────┴──────────────────────┴───────┴───────────────┘
```

### ① 左侧栏：声明式可展开下拉子树
- **禁令**：严禁在左侧栏嵌入 iframe 或由第三方注入任意 DOM。
- **能力声明**：应用可在 Manifest 中声明 `sidebar: { expandable: true, maxDepth: 2, primaryAction?: { label, icon, operationId } }`，替代目前 [`sidebar-navigation-model.ts`](../apps/web/src/sidebar-navigation-model.ts) 中仅限 `对话 / 项目 / 协作` 3 个 Key 的硬编码白名单。
- **按需加载协议**：仅当用户把该应用固定在左栏且处于**展开态**时，宿主调用应用的 `sidebar.list({ cursor, limit: 30 })`，得到标准节点 `{ id, title, subtitle?, badge?, statusDot?, target }`，由宿主 [`PinnedSidebarNav.tsx`](../apps/web/src/PinnedSidebarNav.tsx) 统一渲染；点击条目时宿主把 `target` 作为导航意图切入该应用主视图。
- 收到 `AppInvalidationStream` 变更且当前子树处于可见展开状态时，才做有界局部刷新。

### ② 中间主画布与单层 48px 顶栏
- **Design Token 镜像**：宿主将 [`tokens.css`](../apps/web/src/styles/tokens.css) 的核心语义变量（`--studio-canvas`、`--studio-surface`、`--studio-ink`、`--studio-muted`、`--studio-accent`、`--studio-border`、字号/圆角阶梯及 `data-appearance` / `data-accent` / `data-reduced-transparency` / `data-native-contrast` / `data-app-motion`）同步进沙箱 `:root`，第三方界面零适配成本即可自然融入 Morphz 主题。
- **声明式顶栏动作**：在 [`WorkspaceTopbar.tsx`](../apps/web/src/shell/WorkspaceTopbar.tsx) 与 [`ApplicationHost.tsx`](../apps/web/src/ApplicationHost.tsx) 原有 `appToolbarTarget` 基础上，向第三方开放声明式 `toolbarActions`（最多 3–5 个项，支持 `button`、`segmented`、`search`、`status`，图标仅限宿主注册表图标集）；点击动作通过 `MessagePort` 事件路由给沙箱内应用处理，**不允许第三方在顶栏自由插 DOM**。

### ③ 右侧栏（严格遵守 `DESIGN.md` 单槽位规则）
- **单槽铁律**：系统永久持有 4 个固有页签（`activity` 活动、`permissions` 授权、`schedules` 定时任务、`settings` 设定），至多允许当前 1 个应用占据右侧栏独立应用位（`MAX_APP_INSPECTOR_TABS = 1`）。
- **所有权生命周期（抽象当前 [`use-inspector-owner.ts`](../apps/web/src/host/use-inspector-owner.ts) 的硬编码实现为通用槽位协议）**：
  - 打开提供右栏贡献的应用时，注册／替换该单槽；
  - 切换到对话、项目或没有右栏的应用时**保留当前持有者**（「切走不是关闭」）；
  - 打开另一个也提供右栏的应用时**替换占用者**（不叠加、不并排两槽）；
  - 关闭当前持有应用（或卸载/撤权）时**立即撤下并释放订阅**，若用户当时正在看该槽位则回退至 `activity`。
- **两种渲染形态**：
  1. **轻量声明式面板**（结构化 Key-Value 摘要、分组列表、只读徽章、带操作按钮的行）：宿主直接原生渲染，零 iframe 成本。
  2. **独立沙箱小视图**（如自定义图谱检查器、批注时间线）：仅当**右侧栏处于展开态且该页签被选中**时才加载挂载并建立订阅；右侧栏收起或切到系统页签时立即暂停订阅（严格执行隐藏页零 I/O）。

### ④ 底部悬浮输入框（Composer 关联与引用）
- **上下文关联策略**：应用声明 `composer.association`：
  - `"none"`：不关联当前应用（如 `活动监视器`、`认知`，直接作为全局对话入口）；
  - `"app"`：关联当前应用、选中线程/Worktree 或数据连接（如 `Code`、`写作`、`协作` 选中伙伴后）；
  - `"object"`：关联当前打开的原件对象与版本（如 `资料`、`阅读`）。
- **富选区引用（TextQuote & Anchor）**：将 `compose()` 从纯文字草稿扩展为支持可选结构化 `TextQuote`（含可审计只读摘录文本、评论草稿、结构化来源定位，对齐现有阅读器批注与网页划词，同样接受控制字符净化且绝不自动发送）。

---

## 7. 消息流与实时状态架构：拒绝自由 PubSub，采用两类受控宿主流

> **核心架构决策**：Morphz **不向认知应用开放自由的应用间 PubSub（发布-订阅）事件总线**；而是提供两类严格受权、宿主托管、支持断点续追的受控流原语——**`ConversationStream`（复用权威消息数据）** 与 **`AppInvalidationStream`（宿主单向失效提示）**。

### 7.1 为什么不做通用自由 PubSub？
1. **断线丢失与数据副本反模式**：自由 PubSub 本质上是易失的（Ephemeral）。应用新打开、页面刷新或从后台恢复时拿不到历史事件，必然诱导每个应用自己再缓存一份聊天记录副本——这违背「平台唯一权威真相」。现有内置 `Code` 应用已经验证了这一原则：不另建聊天记录副本库，直接将权威会话消息与工具步骤实时投影成编程步骤视图（迁移后的新版 `Code` 在 `App-Private Store` 中也仅保存 Worktree、检查点索引与未发送批注等轻量应用元数据，同样绝不复制聊天正文）。
2. **违背「隐藏页零订阅」铁律**：依赖 PubSub 维护本地状态的应用切到后台后不敢断开连接，否则会漏事件，造成浏览器／Runtime 内存与连接数爆炸。
3. **安全与权限边界失控**：任意 Topic 互通很容易在已授权应用与低信任应用之间形成隐蔽通道（Covert Channel），让 `accessChanged` 权限回收与 Air-Gapped 隔离形同虚设。
4. **跨应用协同已有更干净的锚点**：Morphz 内应用之间的正式协作本来就应该经由**可追溯的版本化对象（`content_entries`）、事项（`tasks`）与 Agent 工具编排**完成，每一步都有命令账本与回执可核查，不需要脆弱的前端内存广播。

### 7.2 受控流原语 1：`ConversationStream`（复用权威消息投影）

第三方应用（或迁移后的 `Code`）需要用自己的 UI 视角展现对话与执行过程，不需要自建聊天体系，直接按「**有界历史 Pull + 先订后追 Push**」消费平台托管的消息投影：

1. **两段式消费契约（复用已验证的 [`ConversationFeed`](../packages/application/src/conversation-feed.ts) 与 `MonitorSource` 模式）**：
   - **有界历史拉取**：`conversation.listItems({ scope, beforeCursor?, limit })`（单页 `limit ≤ 50`，只返回索引窗口内的投影摘要；超大工具参数、完整命令输出、执行日志均保留懒加载指针，点击展开再按需点读）。
   - **实时增量订阅**：`conversation.subscribe({ scope, afterCursor })`——宿主先建立游标订阅、再追平中间缺口、然后以批处理/节流帧（20–100 ms）推送 `delta` 与 `upsert` 帧。
   - **可见性与自动停流**：当应用所在标签／iframe 处于隐藏状态时，**宿主自动暂停推送（或优雅释放实时订阅）**；用户重新打开或切换回来时，仅凭最后一个已确认的 `cursor` 增量拉平缺口，做到隐藏零空转。
2. **稳定脱敏投影模型（绝不透传 Runtime 原始 WebSocket 包）**：
   - 宿主对外暴露版本稳定的 `ConversationProjectionItem`（隔离 Runtime 内部协议演化），仅包含：
     - 发言者与来源标识（Human / Agent / Collaborator）；
     - 文本内容与流式状态（`streaming` / `completed` / `interrupted` / `error`）；
     - 关联引用摘要（对象、选区、应用引用）；
     - **工具执行步骤摘要**（tool name、语义分类 `read | write | command | other`、受控摘要参数、状态、产出对象引用、可按需点读标记）；
     - 可选的 **`appBlocks`**（应用自定义工具产出并经宿主核验的结构化轻量渲染提示，例如 SQL 图表摘要或结构化对比元数据，供专属应用 View 精确渲染）。
3. **四档消息流访问权限**（与第 3 节两档信任模型严格联动）：
   - `conversation:none`（默认，绝大多数工具型应用无需阅读对话）；
   - `conversation:app-scoped`（**联网档推荐最高常规级**——仅可读取「发起时关联了本应用」或「调用了本应用操作／产出引用了本应用对象」的那些轮次，屏蔽用户其他日常对话）；
   - `conversation:project`（读取已显式授权的单个项目内对话，适合项目专属看板）；
   - `conversation:all`（读取工作空间全量对话流，如 `Code` 全局视图——**高敏感权限，联网/外接服务应用默认禁止申请，仅 🔒 纯离线应用或平台内置层可安全开启**）。

### 7.3 受控流原语 2：`AppInvalidationStream`（宿主单向变更失效流）

专门解决现有 `0.3.0` 沙箱「后台 Agent 调用作者 Service 写入了新数据，但已打开的 GUI 画面不会自动刷新」的问题：
- 当与该应用绑定的命令回执在 Platform 完成提交、授权状态变更或当前活跃项目切换时，宿主仅向当前**可见**的该应用 `MessagePort` 推送极简失效通知：
  `{ type: "invalidated", reason, domains, objectIds?, expectedRevision?, accessChanged }`。
- 不携带大体积业务正文，应用界面收到后按需调用有界读取接口局部更新列表或当前视图；同时在 `accessChanged: true` 时强制清空本地内存敏感投影并复核权限门禁。

### 7.4 远期扩展方向：主对话内受控应用摘要块（Message Inline View）
- 未来若要让应用以更原生的方式把交互式片段（例如结构化卡片、可折叠执行步骤或结果对比）嵌回主对话流中，仍不走自由 DOM 注入，而是由工具结果返回经过契约校验的 **`appBlocks` 声明结构**，在主对话内按受限卡片或受控小沙箱呈现，并遵守隐藏视口按需加载原则。

---

## 8. SDK 包结构、现网 `0.3.0` 已知缺口与演进路线

### 8.1 SDK 模块与 CLI 规划

将目前单一协议校验包 [`@morphz/cognitive-app-sdk`](../packages/cognitive-app-sdk/package.json)（`0.3.0`）演进为清晰的四子包架构与配套 CLI：

| 入口 | 定位与依赖 | 负责内容 |
|---|---|---|
| `@morphz/cognitive-app-sdk/protocol` | 零运行时副作用（仅 Zod） | 不可变定义解析（新增 `trustTier` / `scopes` / `authority` / `sidebar` / `inspector` / `toolbar` / `composer`）、放宽后的 JSON Schema 子集校验、请求身份规范化 |
| `@morphz/cognitive-app-sdk/browser` | 仅浏览器沙箱（MessagePort） | `connectMorphz()`、强类型 `invoke` 泛型封装、托管 `saveState`（自动跟踪与冲突重协调）、`AppPrivateStore` 客户端、`ConversationStream` 与 `AppInvalidationStream` Hooks、左/右/顶栏扩展注册与 `bindProject` |
| `@morphz/cognitive-app-sdk/server` | **v1 新增（形态 B/C 后端开发套件）** | `defineCognitiveApp` / `defineOperation`、统一请求预算限制与 `HostDelegation` 验签中间件、内置幂等命令账本与回执状态机助手（将当前 [`examples/cognitive-notes/service.mjs`](../examples/cognitive-notes/service.mjs) ~800 行样板压缩至 ~80 行）、本机 Socket/Stdio 适配 |
| `@morphz/cognitive-app-sdk/tokens` | **v1 新增（纯 CSS Tokens / 轻量主题适配）** | 对齐 `tokens.css` 的无副作用语义变量表与自动主题切换工具，让第三方 GUI 直接拥有 Morphz 的排版、圆角与明暗对比度质感 |
| `morphz app` CLI 工具 | 独立开发调试工具 | `morphz app dev`（本地 Mock Host 热重载面板 + 消息流模拟器）、`morphz app validate`（静态检查有界读取、Schema 预算、幂等回执与权限合规）、`morphz app pack` |

### 8.2 现网 `0.3.0` 工程缺口与明确待修清单

除上文新规划能力外，结合代码实查，以下既有缺陷与紧约束应在实施前／第一阶段优先解决：

1. **已发现现网接线 Bug（须优先修复）**：
   - `browser-wire.ts`、`browser.ts`、`cognitive-browser-router.ts` 与 `App.tsx` 均已实现第 9 个客户端方法 `bindProject`，但 [`apps/web/src/host/cognitive-document-consumer.ts`](../apps/web/src/host/cognitive-document-consumer.ts#L134-L144) 在实例化 `createCognitiveBrowserRouter` 时**漏传了 `bindProject` 处理端口**，导致沙箱内调用 `app.bindProject()` 目前稳定失败并返回 `unavailable`。
2. **突破 1 MB 单文件 HTML 与 UI/Domain 强绑定限制**：
   - 目前作者 HTML 内联所有前端代码、框架与样式上限仅 `1,000,000` 字节，且 `ui.packageVersion` 必须与业务 `definition.version` 一致。v1 改为支持受限哈希校验的多静态资源 Asset 包（从私有静态协议加载，仍保持 `connect-src 'none'`），并允许仅纯视觉／交互修复的 UI 补丁在不改变领域 Schema 时免去用户重签业务授权。
3. **放宽过度狭窄的 JSON Schema 与导航状态约束**：
   - 当前 [`src/protocol.ts`](../packages/cognitive-app-sdk/src/protocol.ts) 禁用 `$ref`、`oneOf/anyOf` 与 `pattern`，且 [`src/browser-wire.ts`](../packages/cognitive-app-sdk/src/browser-wire.ts) 把 `BrowserNavigationState` 写死为 `{ object?, view? }`（连内置 `阅读`、`剧本工作室`、`终端`、`协作` 的导航指针都无法表达）。
   - v1 在保持深/节点数/字节数硬预算不变的前提下，开放受限本地 `$ref`（非递归）、标签联合（`discriminatedUnion` / 确定性 `oneOf`）与安全正则表达式检验，并将 `NavigationState` 放宽为任意有界纯 JSON（上限 `4 KiB`，继续禁止存放正文与未提交草稿）。
4. **错误语义精细化与流式/异步长任务支持**：
   - 领域拒绝回执除了固定安全码（如 `conflict`、`forbidden`），应允许附带结构化业务 `reason.code` 与有限字段级提示给 GUI 与 Agent 自动纠错，不再全部糊成笼统报错；
   - 放开领域操作 30s 同步往返唯一模式，增加基于 `accepted -> async progress -> committed/rejected` 的长任务执行状态推进与局部流式增量，使 `写作`（AI 流式续写/校对）和耗时分析型应用不必强行切分成碎片操作。

### 8.3 分阶段演进路线与验收门槛

#### Phase 1：宿主扩展基座与「先自吃狗粮」验证（Layer 2 先行）
- **核心交付**：
  1. 修复 `cognitive-document-consumer.ts` 漏传 `bindProject` 的现网接线缺陷；
  2. 抽象左侧栏声明式子树接口、右侧栏通用单槽所有权机制（解除对 `monitor` / `annotations` 的硬编码）与顶栏声明式动作槽；
  3. 定义并实现 `ConversationStream`（四档权限与隐藏自动停流）与 `AppInvalidationStream`，并在 Gateway 层落地声明式 `authority` 硬拦截；
  4. 建立 In-Process Transport，优先将 **`Code`**（对齐 [`48-code-cognitive-application-architecture.md`](./48-code-cognitive-application-architecture.md)，验证多线程编程流、右栏单槽、`TextQuote` 与随包 Coding Harness，并同步反向沉淀 `workspace:fs/git/checkpoint` 与 `runtime:cognitive-version` 两类受控能力域）和 **`写作`**（验证文档读写 + 顶栏声明动作 + `workspace`/全局作用域）迁移对齐 SDK 契约。
- **验收标准**：迁移前后行为、有界请求数、隐藏零 I/O 与 E2E 回归零退化；`Code` 隐藏即释放实时订阅，私有元数据严禁复制对话正文。

#### Phase 2：Air-Gapped 第一等公民与开发者套件发布
- **核心交付**：
  1. 落地 **形态 A（纯离线零后端）** 安装流、Electron 主进程硬断网、`compose()` 控制字符净化、`App-Private Store` 及跨信任档位升级强制隔离；
  2. 落地 **形态 B（本机受管进程 / Unix Socket）** 连接器（同步解决 Windows 可用性并淘汰手配 `0600` JSON）与 **形态 C** 的凭据托管 UX；
  3. 推出 `@morphz/cognitive-app-sdk/server`、`@morphz/cognitive-app-sdk/tokens` 与 `morphz app dev/validate` CLI，放宽 Schema 子集与多资产包并解耦 UI/Domain 版本；将 [`examples/cognitive-notes`](../examples/cognitive-notes/README.md) 与官方纯离线示例重写为标杆模板。
- **验收标准**：对抗安全测试覆盖主进程强断网、间接提示词注入净化、离线升联网不继承旧私有库、以及高历史数据下的有界游标与 SQLite/PostgreSQL 查询计划验证。

#### Phase 3：高阶桌面协同与生态完善
- **核心交付**：
  1. 开放受控桌面代理能力（用户显式弹窗选文件/导出、富媒体与大原件分块读取），推动 **`阅读`** 与 **`剧本工作室`** 完成向 SDK 的迁移；
  2. 为远端 **形态 C** 补齐云端／自托管团队级 OAuth2 PKCE 连接与授权生命周期面板；
  3. 按需开放主对话内受控 `appBlocks` 渲染，完善应用包发布校验流程。
