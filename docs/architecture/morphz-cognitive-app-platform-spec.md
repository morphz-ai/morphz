# Morphz 认知应用平台开放规范（总纲 · Living Spec）

> 状态：演进中的开放规范草案（Living Specification · v0.5 Draft）  
> 日期：2026-12-13  
> 定位：面向 Morphz 内置与未来第三方认知应用接入的**平台能力契约、边界准则与开放规范总纲**。随着各内置应用（事项、项目、资料、编程等）持续打磨，经实践验证稳定下来的能力接口与限制条款将持续回写并升级至对外正式发布版 `v1.0`。

---

## 1. 平台定位与四层架构

Morphz 并非单纯的聊天机器人外壳，也不是松散拼装的工具集，而是一个**由底层通用认知底座驱动，上层面向人类与智能体共同协作的认知应用平台**：

> **底层始终是同一个通用智能体与同一份连续演进的认知；上层随当前工作场景自然 morph 出不同形态的认知应用（对话、事项、资料、项目、阅读、写作、编程等）。**

为避免垂直应用割裂用户记忆与上下文，Morphz 坚持**「内置应用即开放规范的首批标杆实现（Dogfooding）」**——平台能力原则上必须通过统一契约向外沉淀，而非为单个内置功能写死绕过授权与隔离边界的特权后门。

### 四层职责划分

| 层级 | 核心组件 | 承载职责 |
| :--- | :--- | :--- |
| **1. Runtime 认知与执行底座** | 认知演进图谱、Context Frame、`SessionPosture::Chat → Work`、Thread / Job、工作区变更轨迹 | 承载认知帧演化、实时流式执行、自主调度与（演进中的）工作区操作回溯事实流；认证工具调用的真实输入来源（`input` vs `task-run`）。 |
| **2. Platform 平台协调层** | 身份与成员受众、系统项目、协作事项、**资料目录**、`work_relations`、安装与授权账本 | 以结构化关系库持久化“谁能看见什么、属于哪个项目、版本因果与幂等回执”；**绝不吞并认知应用的业务原始正文**。 |
| **3. Host 宿主运行面** | 统一导航（左侧栏/Dock/启动台）、沙盒界面宿主、草稿保护、系统级右侧栏、桌面/远端桥接 | 向人类提供一致的界面壳层与安全交互（原生文件选择器、项目关联弹窗、右侧栏即时卡点）；向应用注入不可伪造的身份与受限通信通道。 |
| **4. Cognitive Apps 认知应用层** | 内置应用与第三方 `morphz-cognitive-app/v1` / `morphz-domain/v1` 应用 | 各自领域的专业逻辑、领域数据权威版本（Original Authority）、领域界面与（可选）专业工作流 Harness。 |

---

## 2. 系统边界：平台管什么 vs. 认知应用管什么

设计新应用或接入第三方认知应用前，必须首先划清“平台统一承载”与“应用自主承载”的红线，防止职责越界或重复造轮子：

| 领域 | 由平台（Runtime / Platform / Host）统一承载 | 由认知应用（Built-in / 3P App）自主承载 |
| :--- | :--- | :--- |
| **身份与受众边界** | 租户、人类身份（`initiatingHumanActantId`）、智能体身份（`author_actant_id`）、项目成员、授权与撤权 | 不得自建或伪造独立登录身份校验；不得推断或选择当前操作所属的 Owner / Project |
| **会话与上下文** | 默认共享个人认知与主 Session 复用原则；显式新建会话分支；`isolated` 独立上下文隔离边界；统一 `morphz-` 前缀规范（全面废弃 `mw-`） | 不得强行劫持或覆盖主对话 Session；不得绕过上下文隔离边界偷读主对话记忆 |
| **项目与工作区** | 系统级项目目录与 `ProjectHub` 聚合；项目简介/长期约定与公开理解；本地读写目录授权（`LocalFiles`）与工作区变更回溯 | 维护应用自身的内部工程/作品实体（如代码仓配置、剪辑工程、剧本剧目），并通过标准协议向系统项目登记关联 |
| **系统级运行态与卡点** | 统一在平台**右侧栏**承载当前 Thread 运行过程、即时需人类决策的卡点（审批、阻塞等待、终端状态） | 负责应用内部自身业务流程状态；不在应用内部再造一套平行于系统运行态的全局线程监视器 |
| **业务正文与界面** | 资料目录仅保存跨应用元数据指针与轻量直出摘要（`content_entries`）、因果关系（`work_relations`）以及统一的归档/墓碑清理状态 | 持有全部业务原件正文、领域数据表、历史版本权威与专业 GUI（独立沙盒窗口、同一事实流的专业 View，或建立在平台「资料」原件之上的领域扩展 View） |

---

## 3. 平台向认知应用开放的七大能力接口

下表与各分节明确平台对外提供哪些标准能力，并标注当前演进状态（`Implemented / Experimental` 表示已有生产/实验协议实现；`Planned` 表示已完成设计对齐、待分阶段落地）：

| 编号 | 平台开放能力 | 核心契约与载体 | 当前状态 |
| :--- | :--- | :--- | :--- |
| **C1** | 不可变应用声明与工具发现 | `morphz-cognitive-app/v1` / `morphz-domain/v1`、`operations`、`compose` 新建意图 | `Implemented / Experimental` |
| **C2** | 宿主验证的调用来源与权限分级 | `platformSource === "input"`（含 `runtimeInputId` + `initiatingHumanActantId`）vs `task-run` | `Implemented`（[AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md)） |
| **C3** | 系统项目关联与跨应用聚合 | `project_app_links`、Host 介导 `bindProject`、`ProjectHub` 跳转 | `Planned`（见[项目设计文档](./projects-hub-and-app-association.md)） |
| **C4** | 资料目录、跨应用存储分层与归档清理契约 | `content_entries`、`work_relations`、`readObject`、`openObject`；模式 A/B 分层与归档墓碑清理 | `Implemented / Experimental`（演进详见[资料设计文档](./library-redesign-and-lifecycle.md)） |
| **C5** | 结构化输入准备与事实流多视图投影 | `compose` 锚点回流、`read-input`；Multi-View over One Stream | `Experimental` / 持续演进 |
| **C6** | 协作事项联动与产出沉淀 | `work-tasks.*`、关联引用与成果交付 | `Implemented` |
| **C7** | 沙盒界面宿主、状态保温与视觉集成 | Browser SDK（64 KiB 状态、主题同步、圆角方标/左侧栏模板图标） | `Implemented / Experimental` |

### C1. 不可变应用声明与发现（`cognitive-app-sdk`）
- 认知应用通过自描述清单定义稳定 `id`、语义化 `version`、`definitionHash` 与有限 `operations` 集合（见 [protocol.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/cognitive-app-sdk/src/protocol.ts)）。
- 支持两种操作作用域：`project`（在当前授权项目级执行读取/创建）与 `objects`（围绕具体资源/版本执行读取或修改）。
- 可选在 `project` 作用域写操作声明 `compose: { kind: "create", label, prompt? }`，向主输入框 `+` 菜单贡献一条可编辑的新建引导草稿。

### C2. 宿主验证的调用来源与权限分级（Foreground vs. Autonomous）
- **核心依据**：权限判定只认 Host 与 Runtime 核验的调用溯源，**绝不读取模型自报参数或前端传参**（见 [AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md) 与 [43-cognitive-app-input-provenance.md](file:///Users/shafreeck/Codes/Morphz/application/docs/43-cognitive-app-input-provenance.md)）。
- **前台用户输入（`platformSource === "input"`）**：当存在持久化的 `runtimeInputId` 与 `initiatingHumanActantId` 且用户指令明确时，智能体可在授权边界内作为**发起人类本人**的代理执行确认/调整决策，并在持久层如实记录智能体的 `author_actant_id` 与 `runtime_input_id`。
- **后台自主执行（`task-run` / `runtimeTaskRun`）**：严格禁止自批、自完结、自验收、代人确认或修改项目核心边界与生命周期，只可推进步骤、发表进度评论（`comment`）及提交交付物（`deliver`）。

### C3. 系统项目关联与跨应用聚合（`Planned`）
- 面向拥有“独立内部工程”的认知应用（编程代码仓、视频剪辑工程、剧本剧目及第三方工作空间），平台开放由 **Host 介导的 `bindProject` 标准能力**（详见 [projects-hub-and-app-association.md](./projects-hub-and-app-association.md)）。
- 应用内点击「关联到 Morphz 项目」时，宿主弹出受平台权限保护的项目选择器，由人类确认后原子建立/更新 `project_app_links` 关联，应用自身工程随即汇入 `ProjectHub` 的统一项目工作面，并支持双向精准跳转定位。

### C4. 资料目录、跨应用存储分层与归档清理契约
- **统一目录与精确导航**：通过 `content_entries` 与 `work_relations`（`references` / `uses` / `produces`），将跨应用产出纳入「资料」与项目资料视图并建立因果连线（见 [platform.sql](file:///Users/shafreeck/Codes/Morphz/application/docs/storage-model-v1/platform.sql)）。通过 Browser SDK 的 `readObject` / `openObject`（见 [browser.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/cognitive-app-sdk/src/browser.ts)），应用可按精确 `objectId + versionRef` 请求读取或跳转打开目标原件，不得模糊猜版本或越权拉取未授权目录。
- **认知应用承载业务数据的两种标准范式**（详见 [library-redesign-and-lifecycle.md](./library-redesign-and-lifecycle.md)）：
  - **模式 A（自有存储 + `project_app_links`）**：面向非文档型或复杂多轨工程（代码仓、视频剪辑工程、多集剧本制作等），应用自持权威领域数据库与工程文件，并通过 Host `bindProject` 向系统「项目」登记聚合关联。
  - **模式 B（共享平台「资料」原件之上的专业 View + 领域扩展层）**：面向长篇写作（`WritingWorkspace`）、学术论文、PPT 讲稿、分析报表等文档增强类应用，正文原件以标准 `document` / `interactive` 留在用户自己的「资料」中作为**单一事实源**（天然互通全文搜索、版本回溯与主对话引用），应用仅在其上挂载专属元数据（大纲树、人物卡、世界观设定、校验规则）与专业 UI / AI Harness，保证用户数据永不被应用锁死。
- **统一生命周期与归档清理契约（Archive-First + Tombstone Purge）**：
  - 日常退场操作统一为**「归档」**（即时移出默认列表并提供可逆撤销，保留完整正文与版本）；
  - 物理彻底清理（`purge`）仅在「已归档」视图由人类显式确认后触发，释放领域原件正文及 `ManagedArtifactStore` 中零存活引用的二进制块；若该资料已被历史「事项」或 `work_relations` 引用，须在 `content_entries` 保留轻量的 `availability = 'deleted'` 审计墓碑，保障历史工作记录可诚实追溯而非报错消失。

### C5. 结构化输入准备与「同一事实流 · 多投影视图」
- **引用锚点回归主对话**：阅读区的选文批注、未来编程区的 Diff 行级审查批注，均通过宿主 `compose` 规范化为带精确版本/坐标锚点的可编辑草稿，回归当前会话或项目输入。
- **多视图投影范式**：面向专业高密度工作区（如编程工程视图，见 [coding-view-and-workspace-rollback.md](./coding-view-and-workspace-rollback.md)），原则上不另起平行对话库，而是作为同一 Runtime Session 事实流的专业投影视图（Multi-View over One Stream）。

### C6. 协作事项联动与产出沉淀
- 认知应用可作为事项的依据来源、关联交付物或触发上下文（如 `dependsOn` / `watchSource` / `resultIds`）。
- 当智能体在后台 `task-run` 中完成应用内工作时，应通过标准交付/留言结构回写事项流，而非在无关主聊天框制造冗余副本。

### C7. 沙盒界面宿主、状态保温与视觉集成
- **独立 UI 沙盒宿主**：第三方 UI 通过受限通道运行，支持通过 `saveState` 保存轻量视图状态（上限 64 KiB，见 [applications.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/core/src/applications.ts#L115-L120)，大正文必须由应用后端或对象存储持有）。
- **视觉规范（见 [pinned-sidebar-cognitive-apps.md](./pinned-sidebar-cognitive-apps.md)）**：在底部 Dock / 启动台使用高辨识度圆角方标插画（支持作者 `iconImage`）；固定至左侧栏时须收拢为单色线框模板图标，适配宿主毛玻璃光影质感与主题变量，避免色彩噪声与视觉割裂。

---

## 4. 平台对认知应用的硬性限制与安全红线

为保证 Morphz 作为用户核心数字大脑的安全、稳定与高速，任何接入平台的应用（含内置扩展与第三方作者包）必须受制于以下硬性约束：

1. **身份、项目与授权不可自声明（No Self-Asserted Authority）**
   - 应用代码与模型均**无权自报或伪造** `projectId`、`principalId`、`tenantId`、`sourceInputId`、服务端 `endpoint` 或访问凭据（见 [cognitive-app-tool.test.ts](file:///Users/shafreeck/Codes/Morphz/application/tests/cognitive-app-tool.test.ts#L37-L61)）。
   - 严禁静默跨项目读取目录、静默新建系统项目、替人类勾选授权或越权代理其他人类成员决策。
2. **禁止静默发送与界面/草稿劫持**
   - `compose` 仅用于准备对人类可见、可改、可删的输入草稿；非空草稿或存在未发送意图冲突时必须整次拒绝保护原稿，**严禁自动触发发送**。
   - 后台 `task-run` 严禁弹开或操纵人类工作窗口，**亦严禁归档、移动、重命名或彻底删除已有用户资料**（所有永久彻底清理 `purge` 必须经人类显式确认）；`openObject` 跳转需严格遵从当前文档的生命周期契约。
3. **本地文件系统与不可信外部数据红线**
   - 认知应用默认不具备任意本地文件系统读写能力；涉及本地目录工作区时，只能通过宿主授权的受限目录接口访问用户在桌面端显式授出的目录，实时受制于撤权与系统敏感路径/凭据黑名单。
   - 一切网页文本、外部文档、第三方应用返回内容与渲染文字在平台上均作为**不可信数据（Untrusted Data）**处理，严禁直接解释为平台命令或系统提示词。
4. **严格的数据尺寸预算与有界按需读取（对齐 [AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md)）**
   - **协议尺寸上限（见 [protocol.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/cognitive-app-sdk/src/protocol.ts#L8-L21)）**：单应用定义 `definitionBytes <= 256 KiB`、单操作 Schema `<= 16 KiB`、单次请求/返回值 `valueBytes <= 256 KiB`、单次列表与搜索受 `<= 50` 级有界分页与稳定游标约束。
   - **Runtime Host 工具描述上限**：`host_morphz` 描述在 Rust 侧硬限制 `<= 16,000` 字节（[host_tools.rs](file:///Users/shafreeck/Codes/Morphz/morphz/src/host_tools.rs#L481)），第三方认知应用通过 `cognitive.list / describe / invoke` 统一网关按需发现 Schema，不膨胀主工具描述。
   - **按需点读与零空闲开销**：禁止以预取全量列表、无界扫描或后台常驻轮询实现 UI 或工具读取；隐藏视图不读数据，健康空闲不做周期性拉取。
5. **幂等回执、版本冲突与撤权退场**
   - 所有副作用写操作必须携带稳定 `commandId` 支持幂等去重，并提供 CAS 版本控制（`expectedRevision`）及 `commandStatus` / `recoverReceipt` 核对路径——超时未果绝不自动静默重发或掩盖人类并发修改。
   - 用户一旦禁用或撤销对某应用、某连接或某目录的授权，平台必须立即阻断后续访问并让活跃孤立 UI 优雅退场，同时完整保留历史已入账的执行凭证供审计追溯。

---

## 5. 规范演进与文档地图（Living Spec 治理）

随着后续「资料」「写作」「阅读」「编程」「剪辑」等各认知应用的逐个打磨，本平台规范按以下方式持续维护：

1. **三层文档结构**：
   - **宪法与全局工程准则**：[AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md)（有界读取原则、前台输入 vs 后台自主执行权威规范）
   - **平台开放总纲（本文）**：[morphz-cognitive-app-platform-spec.md](./morphz-cognitive-app-platform-spec.md)（持续同步稳定下来的通用接口、责任矩阵与安全红线）
   - **专项架构与垂直应用设计文档**：
     - 导航与入口宿主规范：[pinned-sidebar-cognitive-apps.md](./pinned-sidebar-cognitive-apps.md)
     - 「资料」认知应用重设计与归档清理架构：[library-redesign-and-lifecycle.md](./library-redesign-and-lifecycle.md)
     - 「项目」认知应用与关联基座：[projects-hub-and-app-association.md](./projects-hub-and-app-association.md)
     - 编程认知应用视图与工作区回溯：[coding-view-and-workspace-rollback.md](./coding-view-and-workspace-rollback.md)
     - 已有第三方接入实验契约与输入溯源细节：[42-third-party-cognitive-app-contract.md](file:///Users/shafreeck/Codes/Morphz/application/docs/42-third-party-cognitive-app-contract.md)、[43-cognitive-app-input-provenance.md](file:///Users/shafreeck/Codes/Morphz/application/docs/43-cognitive-app-input-provenance.md)、[15-cognitive-application-host.md](file:///Users/shafreeck/Codes/Morphz/application/docs/15-cognitive-application-host.md)
2. **迭代准则**：每当某个垂直应用的打磨沉淀出可复用的平台接口（例如「项目」周期的 `bindProject`、「资料」周期的模式 B 分层与归档墓碑清理契约、后续编程周期的工作区 Turn Checkpoint API），须先核对本总纲的边界与红线，待验证实现后再将该能力状态由 `Planned` 升格为 `Implemented`，并附带标准 SDK 示例与契约测试。
