# 「项目」认知应用重设计：共享中枢、目录授权与认知应用关联架构设计

> 状态：设计草案（Design Document / Draft）  
> 日期：2026-12-13  
> 所属总纲：[Morphz 认知应用平台开放规范（总纲）](./morphz-cognitive-app-platform-spec.md)  
> 适用范围：Morphz Platform（SQLite / PostgreSQL v17）、Runtime 上下文路由、Desktop 目录授权、Web Project Hub、Cognitive App SDK 及 Host 工具

---

## 1. 第一性原理与设计定位

### 1.1 为什么现有「项目」缺少存在感

在 Morphz 当前的产品结构中，「对话」「事项」「内容库」是按**物件类型横向切开**的三个视图，而现实中人类推进一项持续数天至数月的事情（开发产品、长篇写作、上线发布、客户交付），需要一个**按长期目标纵向收敛的中枢**。

审视现有实现（[WorkspaceViews.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/WorkspaceViews.tsx)、[App.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/App.tsx#L5123-L5194)、[UnderstandingPanel.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/UnderstandingPanel.tsx)）：
- 目前在项目目录页点开一个项目后，主区域直接落入按 `projectId` 过滤的 `<ObjectCollection>`（即“内容库过滤视图”）；
- 项目的核心资产被撕裂在三个地方：公开理解（`project_understanding_versions`）藏在右上角抽屉、项目事项必须跳回全局「事项」再筛选、项目会话列表挤在左侧栏窄树里；
- 缺少**项目级目标简介、长期约束、本地读写目录挂载**，也没有为内置及第三方认知应用提供「新建工程并关联至系统项目」的统一基座能力。

因此，本次重设计确立「项目」的本质定位：

> **项目不是“装文件的文件夹”，而是围绕同一长期目标建立的「共享认知边界 + 纵向推进中枢 + 认知应用宿主聚合器」。**

### 1.2 三条核心产品原则

1. **默认共享个人认知与 Session 复用（守住 Morphz 核心差异化）**
   - 个人模式下，所有常规项目默认**共享同一份个人认知上下文**，不会因为换了一个项目文件夹而“失忆”；
   - 在共享项目主页直接发起对话时，**默认继续复用当前个人主 Session**（参考 [private-project-conversation-scope.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/host/private-project-conversation-scope.ts#L276-L284) 现有策略），仅将当前目标项目、项目简介/约定与项目读写目录作为本次输入上下文带入；
   - 只有在用户**显式点击「新建会话」**或点开某条**具名历史会话**时，才切换到独立的支线 Session。
2. **高门槛逃生舱（默认共享 + 折叠高级选项提供独立隔离）**
   - 如果在新建项目弹窗把「共享上下文 / 独立上下文」做成显眼的二选一，用户容易出于分类洁癖把工作台切碎，失去 Morphz 跨项目融合认知的优势；
   - 但在面对**客户 NDA 隐私隔离、防信息串味测试**等约 5% 的硬隔离需求时，系统应当允许自由创建**独立隔离上下文（`isolated`）**的项目；
   - 因此，新建项目主界面完全不提上下文模式，仅在底部保留默认折叠的 **`▸ 高级选项`**，由确有需要的用户主动勾选「使用独立隔离上下文」，并清晰说明该模式不共享主对话记忆与会话。
3. **彻底废弃 `mw-` 前缀**
   - 历史代码中部分上下文与帧命名使用了 `mw-context-...` / `mw-public-...`（如 [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L4385)、[runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts#L7301)）；
   - 从本设计落地起，**所有新生成的上下文与帧前缀彻底废弃 `mw-`**，统一迁往 `morphz-` 命名体系（如 `morphz-context-...`、`morphz-public-...`）；历史已落盘的 `mw-` 数据保持只读兼容解析，绝不破坏存量项目。

---

## 2. 产品信息架构与交互设计

重设计将「项目」收拢为清晰的**两级结构**：第一级「项目目录」一眼看清所有项目的推进脉搏；第二级「项目主页（Project Hub）」把理解、推进、对话、目录与关联应用收于一屏。

### 2.1 第一级：项目目录（`ProjectDirectory`）

- **顶部工具栏**：
  - 分段状态切换：`进行中` / `已归档` / `已删除`（替代现行下拉选择框）；
  - 即时搜索框 + 排序切换（`最近活跃` / `名称`）；
  - `+ 新建项目` 按钮。
- **新建项目弹窗**：
  - **默认主流程（无冗余决策）**：
    - `项目名称`（必填，1..180 字）；
    - `目标 / 简介`（可选，简短描述这个项目要达成什么）；
    - `本地工作目录`（可选，桌面端可直接在建项目时挂载读写目录）；
  - **底部折叠 `▸ 高级选项`**：
    - 勾选框：`□ 使用独立隔离上下文`（默认未勾选）；
    - 辅助说明：「默认与主对话共享个人认知以实现跨项目协同；开启后本项目拥有独立的认知演进与会话上下文，仅建议用于客户隐私隔离或严防信息串味。创建后暂不支持切换。」
- **增强型项目卡片**：
  - **顶行**：项目名称 + 若为 `isolated` 则显示克制徽标「独立上下文」+ 实时脉搏信号（如「智能体执行中」脉冲点或「待我验收」微标）；
  - **中行（最多 2 行，无内容时自然留白）**：优先展示项目简介（`description`），其次展示已发布「当前理解」首段摘要；
  - **底行**：`N 个会话` · `N 项待推进` · `N 份资料` ·（若挂载目录则显示 `N 个目录`）· `最近活跃时间`（团队/多人项目额外显示极简成员数）。

### 2.2 第二级：项目主页（`ProjectHub`）

从项目目录点击任意活跃项目，或从左侧栏点击**项目名称本身**，统一进入该项目的主页 `ProjectHub`；点击左侧栏项目下展开的具体**具名会话**，则直接进入对话流（并在对话顶部提供返回该 `ProjectHub` 的入口）。

- **Project Hub 顶部锚点区**：
  - 面包屑：`项目 › <项目名称>`；
  - 上下文模式标识：共享上下文标注「共享个人认知」，独立隔离上下文标注「独立上下文」并提供直达对应上下文「认知」应用的入口；
  - 项目操作菜单：重命名、归档、删除（复用 [ProjectManagement.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ProjectManagement.tsx) 并遵守活跃执行阻止退休的保护规则）。
- **顶部 4 个内嵌视图 Tab（默认选中 `概览`）**：

#### Tab 1：`概览`（默认一屏掌控，65% / 35% 主次双栏）
1. **左主栏（约 65% · 行动与推进）**
   - **快捷发起区**：
     - 顶部一行清爽的对话发起入口「围绕『`<项目名>`』接着聊或发起任务…」；
       - 在 **共享上下文项目** 中提交，不强开新会话，继续复用当前个人主 Session 并把目标项目范围与目录带入本次输入；
       - 在 **独立隔离上下文项目** 中提交，路由至该项目的独立隔离上下文与默认项目 Session；
     - 右侧轻量操作：`+ 新建会话`（显式切到新支线 Session）、`+ 新建事项`、`+ 新建文档`。
   - **待推进焦点（Focus Tasks，最多 5 条）**：
     - 由数据库按优先级排序，优先展示本项目的「待验收」「需我处理」「智能体执行中」与置顶待办；
     - 点击任意事项直接从右侧滑出 [TaskInspectorPanel.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/TaskInspectorPanel.tsx) 就地处理、验收或查看执行轨迹；超过 5 条时提供「查看全部 N 项 →」切至 `事项` Tab。
   - **最近会话（Recent Conversations，最多 4~5 条）**：
     - 展示本项目的具名会话、草稿与运行状态；点击进入对应会话，右上角 `+ 新建会话`。
2. **右辅栏（约 35% · 认知边界、工作目录与资产聚合）**
   - **项目设定（Project Brief & Standing Instructions）**：
     - 展示与就地编辑项目的「目标简介（`description`）」与「长期约定 / 规则（`instructions`）」（类似轻量 Project Instructions：决定在本项目范围工作时长期遵守的规范、风格、验收标准与边界）。
   - **当前理解（Public Understanding，默认直接展开）**：
     - 将原有抽屉能力（[UnderstandingPanel.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/UnderstandingPanel.tsx)）内嵌呈现于此：渲染最新版 Markdown 共识、版本号 `vN`、更新时间、可点击跳转原版本的参考内容来源，以及「梳理/更新理解」「纠正或补充」操作按钮。
   - **项目工作目录（Working Directories）**：
     - 管理挂载到本项目的本地读写目录列表（支持桌面端原生目录选择器添加、查看状态、一键撤销）；明确说明“本项目下所有会话自动继承这些读写目录”。
   - **关联的认知应用工程与核心资料（最多 6 条）**：
     - 聚合展示通过平台协议关联到本项目的各类认知应用工程（如剧本工作室作品、未来编程仓库、剪辑工程、第三方认知应用实例）与最新文档/表格/读物；点击工程条目直接拉起对应应用并精准定位，点击「查看全部 →」切至 `资料` Tab。

#### Tab 2：`事项`
- 直接复用现行单页分层 [TaskList.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/TaskList.tsx)，但作用域严格锁定在当前 `projectId`，无需跳转到全局事项再手工筛选。

#### Tab 3：`资料`
- 复用内容目录能力锁定在当前 `projectId`，并在顶部提供按**来源应用**过滤（`全部` / `文档与表格` / `阅读` / `剧本工作室` / 已关联的认知应用），统一呈现分散在不同认知应用内的项目产出。

#### Tab 4：`对话`
- 承接本项目的完整会话列表管理（活跃具名会话、本地草稿、已归档会话、重命名、归档与恢复、一键新开主题），把过重的会话组织操作从左侧栏解放出来。

---

## 3. Platform 数据模型与 Schema v17 迁移（SQLite & PostgreSQL）

基于当前 [platform.sql](file:///Users/shafreeck/Codes/Morphz/application/docs/storage-model-v1/platform.sql) 与 [schema.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/platform/src/schema.ts)（当前版本 `v16`），升级至 **`v17`**。

### 3.1 `projects` 表扩展

在 `projects` 表新增项目设定与上下文模式字段：

```sql
-- v17: 项目设定与隔离边界
ALTER TABLE projects ADD COLUMN description TEXT
  CHECK (description IS NULL OR length(description) BETWEEN 1 AND 500);
ALTER TABLE projects ADD COLUMN instructions TEXT
  CHECK (instructions IS NULL OR length(instructions) BETWEEN 1 AND 12000);
ALTER TABLE projects ADD COLUMN context_mode TEXT NOT NULL DEFAULT 'shared'
  CHECK (context_mode IN ('shared', 'isolated'));
```

- **不可变与兼容原则**：
  - 存量项目与所有个人内置空间（`desk` / `inbox` / `dialogue`）迁移后默认为 `'shared'`；
  - `kind IN ('desk','inbox','dialogue')` 禁止设为 `'isolated'`（在 Store 事务与 Schema 约束中双端校验）；
  - `context_mode` 在创建时确定，创建后禁止就地篡改，避免历史会话、理解帧与目录授权在不同 Context 之间语义错乱。

### 3.2 `project_app_links` 认知应用工程关联表

为支撑认知应用创建/关联系统项目，并由宿主按项目聚合展示，新增轻量元数据关联表（遵循 Platform 不存应用正文原始字节的原则，仅保留标题、摘要、类型与精确资源定位引用）：

```sql
CREATE TABLE project_app_links (
  tenant_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  resource_id TEXT NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 200),
  resource_kind TEXT NOT NULL CHECK (length(resource_kind) BETWEEN 1 AND 80),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  summary TEXT CHECK (summary IS NULL OR length(summary) BETWEEN 1 AND 500),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_by_principal_id TEXT NOT NULL,
  created_by_actant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, link_id),
  UNIQUE (tenant_id, app_id, instance_id, resource_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id),
  FOREIGN KEY (tenant_id, app_id, instance_id) REFERENCES app_instances(tenant_id, app_id, instance_id)
);

CREATE INDEX project_app_links_by_project
  ON project_app_links(tenant_id, project_id, deleted_at, updated_at DESC, link_id);
CREATE INDEX project_app_links_by_app
  ON project_app_links(tenant_id, app_id, instance_id, deleted_at, updated_at DESC, link_id);
```

- **唯一与多对一关系**：一个应用内工程（`(tenant_id, app_id, instance_id, resource_id)`）在同一时刻绑定到一个权威系统项目，通过调整 `project_id` 与递增 `revision` 支持合法的换绑或解绑（软删除 `deleted_at`）；而同一个系统 `project_id` 可以聚合成百上千条来自不同认知应用的工程（编程仓、剪辑工程、剧本、研究工作空间等）。
- **失效 Token**：修改 `projects`、`project_app_links` 时事务性地推进 `navigation_heads.projects_revision`（及 `revision`），使前端仅在真正变更时按需重查，不影响无关视图缓存。

---

## 4. 上下文隔离路由与 `mw-` 前缀退场

### 4.1 统一上下文 ID 解析规则

在 [runtime.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/runtime.ts) 中，将原本硬编码依赖 `this.teamIdentity` 与 `mw-context-` 前缀的 `contextId(projectId)` 及所有监测/认知/理解接口统一抽象为：

1. **团队项目**：保持按项目隔离上下文；新建项目上下文 ID 采用 `morphz-context-${namespace}-${hash(projectId).slice(0, 24)}`（兼容已有 `mw-context-...` 团队空间读取）。
2. **个人共享项目（`context_mode === 'shared'`，默认）**：继续复用默认个人上下文（`morphz-context-${namespace}`，对已有旧中心保留历史 `mw-context-${namespace}` 识别），实现跨项目认知融合与共享主 Session 复用。
3. **个人独立隔离项目（`context_mode === 'isolated'`）**：在个人空间内同样分配独立 Runtime Context：`morphz-context-${namespace}-${sha256(projectId).slice(0, 24)}`。
4. **公开理解 Frame ID**：新生成的项目公开理解帧统一采用 `morphz-public-${projectId}`；`read-understanding` / `publish-understanding` 读取旧项目帧时向后兼容既有的 `mw-public-${projectId}`。

### 4.2 Host 工具清单与凭据平滑升级

在 [agent-tools.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/agent-tools.ts#L828-L906)（`prepareHostTools`）和 [host-tools-ipc.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/host-tools-ipc.ts#L44-L120)（`prepareLocalHostTools`）中，目前个人空间仅注册精确的单个 `context_ids`，一旦个人启用独立上下文项目需要允许 `context_id_prefixes`。

设计升级规则为：
- **严格保留既有的 `token`、IPC 套接字路径与原有精确 `context_id`**：绝不静默轮换凭据或踢断既有中心连接；
- **允许在个人模式下安全扩展同 `namespace` 的前缀白名单**：允许包含 `morphz-context-${namespace}-`（同时保留对旧配置里已有前缀/ID 的识别），使个人用户在创建首个「独立隔离上下文」项目后，无需重置应用数据即可正常调用所有 `host_morphz` 平台工具、目录读写与公开理解发布。

---

## 5. 项目级本地读写目录授权

当前目录授权能力位于 [local-files.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/local-files.ts)、[AgentDirectories.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/AgentDirectories.tsx)、[application.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/application.ts#L6119-L6124) 与 [main.cjs](file:///Users/shafreeck/Codes/Morphz/application/apps/desktop/main.cjs#L1381-L1426)。尽管底层的 `grantSchema` 已有 `projectId`，但目前强制要求绑定具体 `conversationId`，导致切换会话或新建会话后需要重复选目录。

### 5.1 存储与接口演进

1. **区分两种作用域的读写目录授权**：
   - **项目级目录授权**：`conversationId` 缺省（`scope: "project"`），属于 `(centerId, projectId, principalId)`，每个项目最多授权 `8` 个本地目录；
   - **会话级临时授权**：保留现有 `conversationId` 绑定，服务于仅针对单次对话的临时文件夹授权。
2. **不放宽任何安全红线**：
   - 项目级目录只能通过 Electron 原生 `dialog.showOpenDialog`（`directories:choose`）经用户显式选取；
   - 选择器前后均重新校验 `csrfToken` 与 `principalId`（防止身份切换竞态）；
   - 严格沿用 [local-files.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/local-files.ts#L66-L148) 的阻断规则（拒绝根目录、用户主目录、系统目录、`.git`、`.ssh`、`node_modules`、`.env`、密钥与数据库文件，校验 `device + inode`，**授权时不扫描或拷贝目录下文件**）。

### 5.2 运行时继承、UI 区分与即时撤权

- **输入装配与目录工具校验**：
  - 在某个 `projectId` 下的会话读取 `directories.list`、组装 `read-input` 授权列表及校验 `directory` 工具（`list` / `read` / `write`）时，生效授权集合 = **`项目级授权(projectId)` ∪ `当前会话临时授权(projectId, conversationId)`**；
  - 若在 Project Hub 中撤销了某条项目级目录授权，则同一工作空间下所有会话对该目录及 `grantId` 的后续调用立即被拒绝；
  - 共享个人主 Session 复用进入项目时，按本次输入所属的目标 `projectId` 解析有效的项目目录范围。
- **前端展示区分**：
  - 在输入框下方的 [AgentDirectories.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/AgentDirectories.tsx) 浮层中，清晰分组展示「继承自当前项目（去项目主页管理）」与「仅本会话授权」，用户既直观看到智能体当前能碰哪些目录，又不会把两个层级的权限混在一起。

---

## 6. 认知应用项目关联协议（平台生态基座）

无论是未来的「编程」「视频剪辑」内置认知应用，还是现有的「剧本工作室」及第三方认知应用，应用内部往往有自己的“工程 / 作品 / 仓库”概念（例如代码仓目录、剪辑工程文件、剧本剧目）。

**核心目标**：让这些认知应用在创建或管理自己的工程时，能够标准、安全地关联到 Morphz 的系统项目，最终由 `ProjectHub` 将分散在各应用内的工作整合在同一个项目视图下。

### 6.1 两种工程接入形态

1. **平台托管目录型内容**（已存在 `content_entries` 的文档、表格、阅读书目等）：继续直接通过 `project_id` 归属到系统项目；
2. **认知应用独立工程型资源**（剧本工作室 `script_productions`、未来编程应用工作区、剪辑工程、第三方沙盒/域应用业务项目）：通过 `project_app_links` 与系统项目绑定，保留应用自有存储权威与版本结构，只把结构化标识与摘要接入项目宿主。

### 6.2 宿主介导的安全关联协议（`cognitive-app-sdk` + Host UI）

严格遵循认知应用隔离原则：第三方 UI 包或应用代码绝不能擅自跨项目写入，也不能直接读取未授权的项目列表。

1. **SDK 协议扩展**（[browser-wire.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/cognitive-app-sdk/src/browser-wire.ts) & [browser.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/cognitive-app-sdk/src/browser.ts)）：
   - 新增标准方法 `bindProject(request)`：认知应用在新建或整理自有工程（传入 `resourceId`、`resourceKind`、`title`、`summary`）时向宿主发起请求；
   - 当用户从应用内点击「关联到 Morphz 项目」时，**由 Morphz Host 弹出平台级「项目关联弹窗」**（仅人类可见可选）：
     - 选择已有的活跃系统项目并绑定；
     - 或直接在弹窗内「新建系统项目并关联」（同步支持填写目标简介及本地工作目录）；
     - 也可解除当前关联；
   - 人类确认后，由 Host 校验当前操作权限与目标项目受众一致性，原子写入或更新 `project_app_links`，仅向应用返回确认后的最小关联回执（不泄漏用户其他项目的敏感列表）。
2. **Project Hub 双向跳转**：
   - `ProjectHub` 按 `app_id` 分组列出该项目下关联的认知应用工程；
   - 点击列表中的工程卡片，直接启动并聚焦对应认知应用且传入目标 `resourceId` 与 `projectId`，完成从「项目」到「专业认知应用」的无缝跳转。
3. **首期示范接入**：
   - 将内置「剧本工作室（`morphz.script-studio`）」现有剧本生产项目接入 `project_app_links` 视图聚合与关联跳转，作为标准参考实现，后续「编程」「剪辑」及第三方应用直接复用同一协议与组件。

---

## 7. Agent 工具能力与权限边界

### 7.1 工具接口扩展（[agent-tools.ts](file:///Users/shafreeck/Codes/Morphz/application/packages/application/src/agent-tools.ts) & `platform-agent-tools.ts`）

- **`projects.create`**：在 `title` 基础上新增可选参数：
  - `description?: string`（1..500 字）
  - `instructions?: string`（1..12000 字）
  - `contextMode?: "shared" | "isolated"`（默认 `"shared"`；注：不得在无用户明确要求隔离时擅自创建 `"isolated"` 项目）
- **`projects.update`**（新增）：
  - `projectId`, `expectedRevision`（CAS 乐观锁）
  - 可稀疏更新 `description?: string | null`、`instructions?: string | null`
- **`projects.overview`**（新增，有界只读）：
  - 入参 `projectId`；
  - 一次返回该项目在数据库侧有界汇总的概况：项目元信息（含 `contextMode`）、`description` / `instructions`、最新版「当前理解」正文摘要与版本号、待办/执行中/待验收事项统计、已挂载目录名称列表（不返回敏感路径全扫描）、以及各认知应用关联工程计数与 Top N 条目。

### 7.2 权限边界与清单预算约束（对齐 [AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md)）

1. **前台对话 vs. 后台自主运行（`task-run`）**：
   - 仅在 **前台用户输入（`platformSource === "input"`，具名 `runtimeInputId` 与 `initiatingHumanActantId`）** 且用户明确表达意图时，智能体才允许调用 `projects.create` / `projects.rename` / `projects.update` / `projects.archive` / `projects.restore` / `projects.delete`；
   - 后台自主运行（`task-run` / `runtimeTaskRun`）**严禁**修改项目设定（`instructions` / `description`）或变更项目生命周期状态，只能读取 `projects.overview` 以理解目标与约定。
2. **Host 工具描述 UTF-8 字节上限**：
   - Rust Runtime 在 [host_tools.rs](file:///Users/shafreeck/Codes/Morphz/morphz/src/host_tools.rs#L481) 硬限制 `tool.definition.description.len() <= 16_000`，单测 `cognitive-app-tool.test.ts` 要求保持 `<= 15_800` 字节余量；
   - 本次扩展 `projects.*` 操作说明时须精炼表述，确保 `host_morphz` 描述严格落在 `15,800` 字节以内，并同步更新 [script-studio.tools.json](file:///Users/shafreeck/Codes/Morphz/application/harnesses/script-studio.tools.json)。

---

## 8. 有界、按需读取与性能约束（对齐 [AGENTS.md](file:///Users/shafreeck/Codes/Morphz/AGENTS.md)）

为避免项目体量增大后（数百会话、上千资料与事项）拖慢项目目录与主页加载，所有读路径遵循以下约束：

1. **目录聚合算子下沉**：项目目录卡片的事项计数、资料计数、关联工程计数与简介摘要，通过索引与预留字段在单次有界查询中完成，严禁把全租户历史事务拖进内存做统计。
2. **Project Hub 概览切片封顶**：
   - 进入 `概览` Tab 时，仅拉取顶部受限切片：焦点事项 `<= 5` 条、最近会话 `<= 5` 条、关联应用工程与核心资料 `<= 6` 条、公开理解仅读最新 1 版（正文已按 30,000 字符上限封顶）；
   - 不在 `概览` 页预拉全量 `事项`、`资料` 或全部 `对话`；用户切换至对应 Tab 时再按需触发该分页读取，并用独立的游标 continuation。
3. **隐藏零 I/O，空闲零轮询**：`ProjectHub` 各子 Tab 隐藏时不发起后台刷新；仅依赖现有 `navigation_heads.projects_revision` / `tasks_revision` 增量失效按需刷新当前可见 Tab。

---

## 9. 分阶段实施路线与验证门禁

为控制变更半径并确保每个阶段都可独立构建、回归和验收，实施拆分为 4 个里程碑：

| 里程碑 | 核心交付内容 | 关键验证门禁 |
| :--- | :--- | :--- |
| **M1：Platform v17 与 Agent 工具底座** | `projects` 新增 `description` / `instructions` / `context_mode`；新增 `project_app_links` 表；双后端迁移（SQLite + PostgreSQL）；`projects.create/update/overview` 与前台权限校验；`host_morphz` 字节预算与 Harness Schema 同步。 | v1~v16 → v17 迁移测试（SQLite & Postgres）；查询计划/有界分页与越权/后台 `task-run` 拦截测试；`cognitive-app-tool.test.ts` 描述字节 `<= 15800` 与 `--check` 通过。 |
| **M2：独立上下文路由与项目级目录授权** | 彻底切换 `morphz-` 前缀并兼容历史 `mw-` 数据；个人 `isolated` 项目路由至独立 Runtime Context 与独立公开理解帧；`LocalFiles` + Desktop IPC 支持项目级读写目录授权、会话继承及即时撤权。 | 个人 `shared` vs `isolated` 上下文隔离实测；`prepareHostTools` / `prepareLocalHostTools` 存量凭据无损升级测试；项目级授权跨会话继承与撤权即时失效单测。 |
| **M3：项目目录页与 Project Hub 全新 UI** | 重构 `ProjectDirectory`（分段过滤、新建含折叠独立选项、增强卡片）；落地 `ProjectHub` 四大 Tab（`概览` 双栏内嵌当前理解/简介约定/焦点事项/最近会话/工作目录/关联工程、`事项`、`资料`、`对话`）；确保共享项目发起对话复用当前主 Session。 | Playwright E2E（目录筛选、创建普通/独立项目、Project Hub 四 Tab 切换、内嵌当前理解与就地编辑、主 Session 复用与显式新建会话对比、焦点事项直滑开详情、窄窗适配无溢出）。 |
| **M4：认知应用项目关联协议与生态示例** | `cognitive-app-sdk` 新增 Host 介导的 `bindProject` 协议与标准项目关联选择器；`ProjectHub` 聚合呈现并直达关联应用；「剧本工作室」完成示范接入；桌面真机原库无损验收。 | 认知应用权限边界测试（未授权禁止静默跨项目绑定）；剧本工作室绑定系统项目并在 `ProjectHub` 一键跳转 E2E；真机重启保留既有任务/草稿/模型配置验收。 |
