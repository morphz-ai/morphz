# 左侧栏认知应用化与动态导航架构设计

## 1. 设计目标与核心定位

Morphz 是一款面向专业场景的效率工具，而不是桌面操作系统壳。早期左侧栏固定硬编码了「对话 / 事项 / 内容库 / 工作台 / 项目」五个核心视图入口以及独立区块「项目」，导致扩展边界割裂：

1. 内置功能入口、内置扩展应用（如阅读、写作、剧本工作室、浏览器、终端）、传统 `ui-only` 沙盒应用以及第三方认知应用无法共享统一的入口模型。
2. 底部输入区上方的 Dock（`ApplicationDock`）已经具备「全部应用」启动台弹窗及快捷入口固定能力，左侧栏中永久占位的「工作台」入口与之重叠。
3. 以「项目」为代表的入口同时需要顶部点击进入总览（目录）以及就地展开子菜单（项目对话树），而传统静态导航与区块标题形成了重复入口。
4. 未来「对话」需要从单一会话自然演进为多通道（微信、飞书等）与私密会话的可展开入口，并在所有快捷入口均被移出后退化为极简纯净对话窗口。

本次重构确立统一原则：**左侧栏不是固定页面按钮栏，而是用户可自定义固定的「认知应用与工作空间快捷入口宿主」**。所有应用均以统一标识接入，左侧栏、底部 Dock 与工作台启动台共享同一套应用目录（Presentation Directory），各司其职且互不越权。

---

## 2. 统一应用标识与零特例显示规则

### 2.1 应用目录与唯一键

左侧栏、Dock 与工作台应用列表复用 `ApplicationPresentationEntry`：

- **核心表面内置应用（Web 宿主级核心视图）**，定义于 [core-surface-applications.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/core-surface-applications.ts)：
  - `morphz.dialogue@1.0.0`：对话（对应 `WorkSurfaceView = "dialogue"`）
  - `morphz.inbox@1.0.0`：事项（对应 `WorkSurfaceView = "inbox"`）
  - `morphz.objects@1.0.0`：内容库（复用 `objectsApplication` ID `morphz.objects`，对应 `WorkSurfaceView = "content"`）
  - `morphz.projects@1.0.0`：项目（对应 `WorkSurfaceView = "projects"`）
- **内置可启动应用**：`morphz.browser@1.0.0`、`morphz.reader@1.0.0`、`morphz.script-studio@1.0.0`、`morphz.writing@1.0.0`、`morphz.terminal@1.0.0`。
- **传统沙盒应用（`ui-only`）**：`${app.id}@${app.version}`。
- **第三方认知应用（Phase 2，GUI 能力）**：`cognitive:${appId}@${version}#${definitionHash}`。

每款核心内置应用都在 [application-identity.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/application-identity.ts) 与 [ApplicationIcon.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ApplicationIcon.tsx) 中拥有独立于宿主强调色的专属圆角方标插画（Squircle Emblem），确保在 Dock、「全部应用」启动台、工作台与标签页中具备清晰的多彩品牌辨识度；作者自定义 `iconImage` 始终优先显示。

而一旦应用固定到左侧栏（[PinnedSidebarNav.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/PinnedSidebarNav.tsx)，含展开态与 80px 只显图标窄栏），则采用类似 macOS 菜单栏的**单色模板图标（Template Icon）**规范：所有核心及内置应用与无自备位图的第三方应用统一收敛为继承 `--studio-muted` / `--studio-ink` / `--studio-accent` 的简洁 `currentColor` 线框图标；第三方彩色位图 `iconImage` 通过去色与对比度过滤归一化为克制的单色形态（Phase 3 协议可扩展可选 `sidebarTemplateIcon` 矢量槽位），避免彩色角标与花哨方块喧宾夺主。

### 2.2 零特例显示规则（`visibleSidebarApps.length > 0`）

左侧栏是否渲染仅取决于唯一布尔条件：

```ts
const sidebarVisible = visibleSidebarApps.length > 0;
```

- **绝不因仅剩「对话」而自动隐藏左侧栏**：如果用户移除了事项、内容库和项目，仅保留「对话」，左侧栏依然可见，以承接后续「对话」的多通道 / 私密会话展开能力。
- **只有当用户把包含「对话」在内的全部入口都移出左侧栏（有效固定数为 `0`）时**，左侧栏才整体隐藏，窗口进入纯净单栏对话布局。
- **工作台（`desk`）不再占默认左侧栏位置**：工作台应用管理与总览继续通过底部 `ApplicationDock`「全部应用 -> 在工作台管理应用」直达（`⌘K` / `Ctrl+K` 保持为全局资料搜索）。

### 2.3 偏好持久化与状态保留

`InterfacePreferences`（[interface-preferences.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/interface-preferences.ts)）新增两项与 `dockApplications` 严格正交的偏好字段：

- `sidebarApplications?: string[]`
  - 当值为 `undefined` 时，使用默认 4 项：`["morphz.dialogue@1.0.0", "morphz.inbox@1.0.0", "morphz.objects@1.0.0", "morphz.projects@1.0.0"]`。
  - 当值为显式空数组 `[]` 时**严格保留空状态**，不得回退为默认 4 项。
- `sidebarExpandedApps?: Record<string, boolean>`
  - 记录支持展开的应用的展开/收起状态；未设置时仅 `morphz.projects@1.0.0` 默认为 `true`。

**固定是展示偏好，不是权限授予**：对无权访问、已停用（`installation-inactive`）、未连接数据（`no-active-connection`）、或跨端不可用（例如未配对桌面浏览器时的 `morphz.browser@1.0.0`）的键，调整其他可见应用顺序或增删固定项时，使用 `placeDockApplication` / `removeDockApplication` 机制在原数组位置上**完整保留不可见键**，确保在 Web 端编辑固定列表不会误删桌面端配置。

---

## 3. 四种布局形态与移动端行为

| 形态 | 触发条件 | 视觉与交互表现 |
| --- | --- | --- |
| **1. 展开态** | `sidebarVisible && prefs.sidebar && !leftSidebar.compact`（宽 200–360px）或移动端抽屉打开 | 左侧完整展示 `[品牌与全局工具]`、`[工作空间标题 + 搜索]`、`PinnedSidebarNav` 主导航行（`[圆角图标] [名称] [未读/计数?] [右对齐 展开箭头 / + 操作?]`）及展开态子树、`[底部用户菜单]`。 |
| **2. 只显图标窄栏** | `sidebarVisible && prefs.sidebar && leftSidebar.compact`（80px 紧凑宽度，`min-width: 561px`） | 所有固定应用（含核心内置、扩展内置、`ui-only`、第三方 GUI 认知应用）均呈现为居中 `40×40px`、`24px` 图标瓷砖；保留 `title` 悬浮提示与 `aria-label`，计数使用右上角紧凑徽标（如 `99+`），不可用认知应用显示状态角点；**隐藏**文字标签、展开箭头、`+` 按钮及内联子树（同时跳过子树挂载）。 |
| **3. 收起态** | `sidebarVisible && !prefs.sidebar` | `<aside className="sidebar">` 隐藏并由 `WorkspaceTopbar` 中的 `SidebarToggle`（桌面）或 `.mobile-nav-trigger`（窄屏 `≤560px`）控制呼出；桌面端从 Dock 拖拽支持左栏固定的应用靠近视口左边缘时，滑出半透明毛玻璃幽灵放置区（`.sidebar-ghost-dropzone`），松手即固定并自动展开左侧栏。 |
| **4. 空侧栏（零固定纯净对话态）** | `!sidebarVisible`（`visibleSidebarApps.length === 0`） | 移除 `<aside>`、`SidebarResizeHandle`、`SidebarToggle` 与移动端抽屉触发按钮；全局控件单实例无缝迁移至 [WorkspaceTopbar.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/shell/WorkspaceTopbar.tsx)：左侧放置 `SubjectLogo` 与（离开对话表面时显示的）「对话」一键返回按钮，右侧放置搜索（`⌘K`）、官网/桌面云连接入口、外观设置、通知与紧凑 `ProfileMenu`；macOS Electron 下保留左上红黄绿灯安全内边距；从 Dock 拖拽应用至左边缘幽灵区或右键/长按菜单选择「固定到左侧栏」可随时恢复左侧栏。 |

---

## 4. 声明式扩展槽协议（`sidebarNavigation`）与受控读取边界

### 4.1 宿主渲染与严格隔离

左侧栏所有节点和子树均由宿主组件 [PinnedSidebarNav.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/PinnedSidebarNav.tsx) 渲染，**严禁在左侧栏嵌入任何 `<iframe>` 或第三方可执行代码**。模型契约定义在 [sidebar-navigation-model.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/sidebar-navigation-model.ts)：

- `SidebarNavigationCapability`：`expandable`、`maxDepth: 1 | 2`、可选单主操作 `primaryAction`（如项目行的 `+ 新建项目`）。
- `SidebarNavigationNode`：`id`、`title`、`badge?`、`hasChildren?`、`active?`、`target`（不可变宿主导航定位符，点击后交由宿主履行现有鉴权与视图状态校验）。

### 4.2 遵守 `AGENTS.md` 有界读取约定

- **零隐藏读取**：当应用处于收起状态（`!expanded`）、被移出左侧栏、左侧栏处于只显图标窄栏、或整个侧栏处于收起态（且移动端抽屉未打开）时，`PinnedSidebarNav` 不调用 `renderChildren`，不挂载 `.sidebar-project-list`，从而不触发任何列表展开或按需读取。
- **有界分页（Phase 3 约束）**：任何动态子项数据源（项目对话、多通道对话、第三方目录节点）必须自带上限 `limit` 与稳定游标 `cursor`，不得为绘制侧栏一次拉取全量历史。

### 4.3 第一消费方：`morphz.projects@1.0.0`

此前「主导航 -> 项目」与 `.sidebar-section -> 项目` 导致侧栏出现两个「项目」。重构后合并为 `morphz.projects@1.0.0` 单行：

- 点击图标或标题区域：打开「项目」总览页（`ProjectDirectory`）。
- 点击行尾折叠箭头 `>`：切换 `prefs.sidebarExpandedApps["morphz.projects@1.0.0"]`，展开或收起活跃项目列表与 `ProjectConversations` 子树。
- 点击行尾 `+`：直接触发新建项目弹窗（`setCreating("project")`）。

---

## 5. 无图钉的交互体系（直接操作 + 克制上下文菜单）

彻底移除 `ApplicationDock` 中每张卡片右上角常驻/悬停显示的 `.application-dock-pin` 图钉按钮，消除视觉噪音并避免移动端窄屏布局拥挤。

1. **桌面端指针拖拽**（基于 [use-application-dock.ts](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/use-application-dock.ts) 扩展，仅精准指针生效，`6px` 启动阈值，`Escape` 取消）：
   - **从启动台往下 / 往 Dock 拖**：插入或重排 `prefs.dockApplications`。
   - **从启动台或 Dock 往左侧栏拖**：计算垂直插入位置线（`data-drop-before` / `data-drop-end`）并写入 `prefs.sidebarApplications`；当左侧栏处于收起态或空态时，视口左边缘滑出 `.sidebar-ghost-dropzone`，拖入松手即固定并自动显露侧栏。
   - **在左侧栏内部上下拖**：重排可见应用顺序（保留不可见键）。
   - **从左侧栏或 Dock 往外拖出**：浮现提示「松开移除快捷入口（保留应用）」，松手仅移除快捷入口。
2. **统一顶层静默上下文菜单（[AppShortcutMenu.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/AppShortcutMenu.tsx)）**：
   - 使用 `<PopoverSurface popover="manual" role="menu">` 与原生 Top Layer `showPopover()`，确保右键 Dock「全部应用」弹窗内部卡片时能稳定叠放于弹窗之上，且与 [ComposerOptions.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ComposerOptions.tsx) 的外部点击收起逻辑协调配合。
   - **触发方式**：桌面端鼠标右键（`contextmenu`）、键盘 `ContextMenu` / `Shift+F10`、移动端触控长按（`useLongPress` `~450ms`，移动超过 `8px` 或滚动即取消，抑制长按后的幽灵点击与 Safari 系统选区气泡；**不在移动端依赖左缘拖拽**，以免与 iOS Safari 左滑返回手势冲突）。
   - **菜单项按需克制展示（2–4 项）**：
     - 固定到左侧栏 / 从左侧栏移除（仅对支持 GUI 能力的应用展示；无界面认知应用自动省略）。
     - 固定到 Dock / 从 Dock 移除（按原有可选资格判断）。
     - 仅在左侧栏唤起时附加：上移 / 下移（便于触屏和键盘精调顺序）。
3. **键盘无障碍与工作台管理可发现性**：
   - 聚焦左侧栏触发项支持 `Alt+ArrowUp` / `Alt+ArrowDown` 排序、`Delete` / `Backspace` 移出。
   - 工作台（[ApplicationHost.tsx](file:///Users/shafreeck/Codes/Morphz/application/apps/web/src/ApplicationHost.tsx)）每张应用卡片右上角提供轻量 `…` 菜单按钮，使快捷键、屏幕阅读器与新用户同样有明确的入口管理「固定到左侧栏 / 固定到 Dock」。

---

## 6. 分阶段演进路线（Phase 1 – Phase 3）

- **Phase 1（本次实现）**：
  - 定义 4 个核心表面应用描述符与独立 Squircle 图标，完成统一 `PinnedSidebarNav`、单展开 `项目`、左侧栏 3+1 种形态（含空侧栏顶栏接管）、无图钉 Dock 拖拽与顶层上下文菜单。
  - **保持底层 `WorkSurfaceView` 与 `contextKey` 草稿键完全不变**，既有已保存草稿、路由历史与鉴权零破坏。
- **Phase 2（本次同步实现）**：
  - 允许全部内置可启动应用（阅读、写作、剧本工作室、浏览器、终端）、`ui-only` 沙盒应用以及具备 GUI 的第三方认知应用（`metadata.ui !== null && gui !== "absent"`）固定至左侧栏。
  - 严格遵守「无界面认知应用（`gui === "absent"`）不可固定到左侧栏」与「不可用状态（未授权、已停用、未激活连接）仅做安全降级展示与引导，绝不自动授权、绝不预取可执行 HTML/JS、绝不降级回 `ui-only` 桥接」。
- **Phase 3（协议预留，本次不实现业务后端）**：
  - 第三方扩展通过 `cognitive-app-sdk` 声明有界只读 `sidebarNavigation` 数据源（受宿主白名单能力审查、有界游标拉取与深链权限校验约束）。

---

## 7. 未来规划：「对话」多通道展开与私密会话（设计预留，本次不落地代码）

> 本节仅用于架构预留与风险边界说明，**本次重构不包含 IM 通道接入、加密存储或解锁鉴权实现**。

### 7.1 多通道接入展开

当 `morphz.dialogue` 未来支持微信、飞书、本地桌面等外部通信通道时：

1. **按需显示展开箭头**：仅存在单一默认会话时隐藏折叠箭头；接入 ≥1 条外部通道或存在多个活跃会话时显示展开开关与未读总角标。
2. **有界通道列表**：主通道与最近会话按有界游标分页渲染（例如首屏 ≤ 20 项，超出折叠或按需加载）。
3. **防误发强制标识**：每一条外部通道子节点必须在名称旁明确展示通道徽标（如微信 / 飞书），并在激活对应通道会话时在顶栏与输入区明确提示当前发送目标，避免用户误将私人分析发往外部群聊。

### 7.2 私密会话（L1 / L2 安全模型）

为满足个人高敏感私密讨论场景，未来可在 `morphz.dialogue` 子树中提供独立「私密会话」能力，分级明确安全假设：

- **L1（隔离与 UI 防窥）**：
  - 拥有独立 `sessionId`，严格禁止写入全局长期记忆（Mind）与跨会话检索索引。
  - 彻底排除出 `⌘K` 全局搜索结果与系统通知正文摘要（锁定时仅显示通用占位提示）。
  - 离开私密会话、切后台或空闲超时后自动上锁；macOS 桌面端接入系统生物识别（Touch ID）或系统密码校验，Web / iOS Safari 端使用 WebAuthn Passkey 或设备本地 PIN。
- **L2（静态加密与云端模型披露边界）**：
  - 本地或云端持久化静态加密需配合端侧密钥派生实现，在未启用全端到端加密且会话密钥由服务端托管前不得宣称「零知识不可解密」。
  - 调用第三方云端大模型推理时，消息正文仍受模型服务商 API 隐私与保留策略约束，需在开启私密会话前向用户诚实披露该边界。

---

## 8. 核心安全与兼容性不变量总结

1. **`WorkSurfaceView` 与草稿键不变**：`dialogue / inbox / content / desk / projects` 的路由、草稿、引用定位键（`contextKey` / `exchangeKey`）保持 100% 向后兼容。
2. **核心包契约不受冲击**：`authorizedApplications` 与 `packages/core/src/applications.ts` 保持既有运行与校验结构，不引入未授权后端实例执行。
3. **单实例全局控件**：`SubjectLogo`、`Notifications`、`ProfileMenu` 在任意时刻 DOM 中只存在唯一实例，在侧栏存在与空侧栏模式间条件切换而不重叠订阅或状态丢失。
4. **可回滚与向后兼容**：老用户的本地存储中未设置 `sidebarApplications` 时自动呈现与原先一致的核心入口秩序（仅移除冗余的 `工作台` 与重复的 `项目` 标题），零迁移数据损坏。
