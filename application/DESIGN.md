# Morphz Desktop 前端视觉与组件架构指南

本文档是 Morphz Desktop (`apps/web`) 的**视觉规范、Design Token 与 UI 原语治理单一权威说明**，配合 [`control-role-ownership.test.ts`](tests/control-role-ownership.test.ts) 与 [`design-system-governance.test.ts`](tests/design-system-governance.test.ts) 共同约束所有样式与组件演进。

---

## 右侧栏：四个系统页签，至多一个应用位

- 活动、授权、定时任务、设定由宿主提供。应用只能通过 `SubjectSidebar.contribution` 共用一个位置；内置应用也不例外。没有适用面板时不占位。
- **切走不是关闭**。打开活动监视器时显示监控。切换对话、项目、交流记录或没有右栏的应用，不清空已有应用位。只有另一个提供右栏的应用（例如打开文档或阅读原件时的批注）才能替换它，不叠加。关闭当前持有者时撤下应用位并释放订阅；关闭别的应用不影响当前持有者。
- 只保留持有者标识，恢复时核对当前主体可用的打开实例。监控跟随当前工作区和对话，不复用上一项目的读数；批注绑定原件和版本，不改变当前输入目标。无独立实例的资料页关闭原件时结束该页的贡献。
- 正在查看应用位时，替换后显示新面板；持有者关闭且没有新面板时回到活动。普通导航不抢回用户手动切换的系统页签或重新展开手动收起的右栏。
- 验收须覆盖对话、应用互换、关闭、刷新和跨项目恢复，检查实际面板、选中项和订阅，不能只数图标。

## 1. 样式架构与层叠契约

Morphz Desktop 构建于 **Vite 8 + React 19 + Tailwind CSS v4 (`@tailwindcss/postcss`) + 自研 `@layer components` 原语体系**。

### 1.1 11 个核心样式文件与固定加载顺序

[`main.tsx`](apps/web/src/main.tsx) 必须严格按以下 **10 个业务入口** 顺序引入 CSS（`tokens.css` 由 `app.css` 首行之后通过 `@import "./tokens.css";` 注入，共 11 个核心样式文件；另 `shell.css` 首行通过 `@import "./computer-view.css";` 引入同样位于 `@layer components` 内的桌面视图样式）：

1. [`app.css`](apps/web/src/styles/app.css) — `@import "tailwindcss";`、`@import "./tokens.css";`、`@source "../";`、`@theme inline` 映射、`@layer base` 基础重置
2. [`views.css`](apps/web/src/styles/views.css) — `@layer components` 工作区视图、表单、任务、设置、消息共享与分段控件样式
3. [`markdown.css`](apps/web/src/styles/markdown.css) — `@layer components` Markdown 正文、表格与代码块排版
4. [`reader.css`](apps/web/src/styles/reader.css) — `@layer components` 阅读器、PDF 查看器、查找条与划线浮层
5. [`script-studio.css`](apps/web/src/styles/script-studio.css) — `@layer components` 剧本工作室布局、导航与分集页签
6. [`terminal.css`](apps/web/src/styles/terminal.css) — `@layer components` 内置终端页签与视口容器
7. [`code.css`](apps/web/src/styles/code.css) — `@layer components` Code 编程工作区、变更审阅与 Worktree 布局
8. [`exchange.css`](apps/web/src/styles/exchange.css) — `@layer components` 底部 Composer、选项浮层、权限确认与容量条
9. [`dialogs.css`](apps/web/src/styles/dialogs.css) — `@layer components` 对话框尺寸档位、页脚对齐、控件高度与移动端适配
10. [`shell.css`](apps/web/src/styles/shell.css) — `@layer components` 窗口壳层、侧栏、悬浮画布、顶栏与右栏

### 1.2 分层与 Tailwind v4 规则

- **所有除 `app.css` 与 `tokens.css` 外的业务样式文件必须包裹在 `@layer components { ... }` 内**，严禁编写裸顶层样式覆盖 Tailwind `@layer utilities`（否则 `p-*`、`gap-*`、`h-*` 等工具类失效）。
- `@theme inline` 在 [`app.css`](apps/web/src/styles/app.css) 中将 `--studio-*`、字体、圆角、阴影映射为 Tailwind 工具类（如 `bg-surface`、`text-ink-secondary`、`rounded-control`、`shadow-popover`）。

### 1.3 内置写作应用视图

- 内置写作应用 [`WritingWorkspace.tsx`](apps/web/src/features/writing/WritingWorkspace.tsx) 直接运行于 Morphz Studio 主 DOM 中，正文编辑器与资料详情统一复用 [`RichMarkdownEditor.tsx`](apps/web/src/features/content/RichMarkdownEditor.tsx)，弹窗与辅助控件均使用 `components/ui/` 原语与 `--studio-*` 语义令牌，自动同步浅/暗色模式、4 种强调色与对比度模式。

---

## 2. Design Token 体系（`tokens.css`）

所有颜色、材质、排版、尺寸、层级与动效 Token 均定义于 [`tokens.css`](apps/web/src/styles/tokens.css)。

### 2.1 字体、字号与排版阶梯

- **字体族**：`--font-ui`（系统 UI 无衬线）、`--font-editorial`（阅读器衬线体）、`--font-mono`（等宽字体）。
- **严格整数像素字号阶梯**（严禁 `.5px` 等小数像素 `font-size`）：
  - `--text-xs: 11px`（角标、辅助徽章）
  - `--text-sm: 12px`（次级说明、表单提示、元数据）
  - `--text-base: 13px`（正文 UI、按钮、输入框、列表项默认字号）
  - `--text-md: 14px`（详情正文 `--ui-detail-body-font-size: 14px`、卡片标题、面板小标题）
  - `--text-lg: 15px`（对话框标题 `--ui-dialog-heading-size: 15px`）
  - `--text-xl: 18px`（主展示标题）
- **注意**：`--text-secondary` 是颜色兼容别名（指向 `var(--studio-ink-secondary)`），**不是字号 Token**，切勿误作 `font-size` 使用。

### 2.2 间距、控件高度、圆角与层级

- **间距**：`--ui-space-1: 4px`、`--ui-space-2: 8px`、`--ui-space-3: 12px`、`--ui-space-4: 16px`、`--ui-space-6: 24px`。
- **控件与正文尺寸**：
  - 桌面控件与对话框标题标准高度：`--ui-dialog-control-height: 32px`、`--ui-dialog-heading-height: 32px`、`--ui-dialog-control-font-size: 13px`。
  - 阅读区最大行宽：`--ui-reading-width: 760px`；详情行高：`--ui-detail-body-line-height: 1.6`，段落间距 `--ui-detail-paragraph-gap: 0.65em`。
  - 粗指针/触控设备（`@media (pointer: coarse)`）：交互控件最小高度提升至 `44px`。
- **圆角**：`--radius-xs: 5px`、`--radius-control: 8px`、`--radius-card: 12px`、`--radius-canvas: 14px`、`--radius-dialog: 16px`、`--radius-pill: 999px`。
- **z-index 阶梯**：`--z-base: 1`、`--z-sticky: 10`、`--z-inspector: 28`、`--z-resizer: 30`、`--z-controls: 32`、`--z-floating: 40`、`--z-popover: 110`、`--z-toast: 160`、`--z-shield: 1000`。
- **动效曲线**：`--motion-feedback: 110ms`、`--motion-surface: 180ms`、`--motion-reveal: 220ms`、`--motion-ease: cubic-bezier(0.16, 1, 0.3, 1)`、`--motion-exit: cubic-bezier(0.4, 0, 1, 1)`。

### 2.3 表面材质（macOS Liquid Glass）与语义色板

- **基础层级**：
  - 外框与侧栏：`--studio-shell`（浅 `#f3f3f6` / 深 `#121214`）、原生材质混合 `--studio-shell-native`
  - 悬浮主画布：`--studio-canvas`（浅 `#ffffff` / 深 `#1b1b1f`）
  - 卡片与次级容器：`--studio-surface`、`--studio-surface-subtle`、`--studio-surface-raised`、`--studio-hover`、`--studio-selection`
  - 分段开关通用基底：`--studio-segment-track`、`--studio-segment-active`
  - 状态与代码块表面：`--studio-needs-input-surface`、`--studio-code-surface`
- **玻璃质感与阴影层级**：
  - 玻璃表面与边缘：`--studio-surface-glass`、`--studio-glass-composer`、`--studio-card-glass` / `--studio-card-glass-hover`、`--studio-control-glass` / `--studio-control-glass-hover`、`--studio-inspector-card-glass` / `--studio-inspector-card-glass-hover`、`--studio-glass-specular-edge`、`--studio-glass-rim`、`--studio-popover-sheen`、`--studio-ambient-wash`、`--studio-top-highlight`
  - 浮层与弹窗表面：`--studio-surface-popover`、`--studio-surface-floating`、`--studio-surface-menu`、`--studio-surface-dialog`、`--studio-popup-solid`、`--studio-popup-line`、`--studio-popup-hairline`、`--studio-popup-control-border`、`--studio-popup-backdrop`
  - 模糊滤镜：`--studio-material-blur`、`--studio-popup-blur`、`--studio-backdrop-blur`
  - 海拔阴影：`--studio-elevation-small`、`--studio-elevation-card` / `--studio-elevation-card-hover`、`--studio-elevation-composer`、`--studio-elevation-canvas`、`--studio-elevation-floating`、`--studio-elevation-popover`、`--studio-elevation-modal`、`--studio-composer-focus-ring`
- **文字与语义色**：
  - 文本：`--studio-ink`、`--studio-ink-secondary`、`--studio-muted`、`--studio-faint`
  - 状态：`--studio-success-ink`、`--studio-approval-ink`、`--studio-danger`、`--studio-on-danger`
  - 边框：`--studio-border`、`--studio-hairline`、`--studio-border-strong`、`--studio-control-fill`、`--studio-control-border`
- **4 种校准强调色（`data-accent`）**：
  - 默认青蓝（Teal）：`--studio-accent` / `--studio-accent-strong` / `--studio-on-accent` / `--studio-accent-soft`
  - `data-accent="iris"`（鸢尾紫）
  - `data-accent="coral"`（珊瑚红）
  - `data-accent="mono"`（单色石墨）
- **6 类系统与无障碍降级属性**：
  1. `data-appearance="light" | "dark"` 与 `light-dark(...)`
  2. `data-window-active="false"`（失焦窗口选中态降噪）
  3. `data-reduced-transparency="true"` / `@media (prefers-reduced-transparency: reduce)`（关闭模糊改用不透明表面）
  4. `data-native-contrast="more"` / `@media (prefers-contrast: more)` / `@media (forced-colors: active)`（强对比边框与无透明实心表面）
  5. `data-app-motion="reduce"` / `@media (prefers-reduced-motion: reduce)`（禁用动画、过渡与按压缩放）
  6. `data-text-size="large" | "larger"`（增大阅读文字阶梯）

---

## 3. UI 原语清单与控件角色契约

所有可复用 UI 原语均从 [`apps/web/src/components/ui/index.ts`](apps/web/src/components/ui/index.ts) 统一导出，共 **16 个原语模块**（外加图标按钮直通组件 `ui/IconButton.tsx`）：

| 模块 | 主要导出组件 | 职责与规范 |
| :--- | :--- | :--- |
| [`badge.tsx`](apps/web/src/components/ui/badge.tsx) | `Badge`, `badgeVariants` | 状态标签、计数徽章，统一高度与字体对比度 |
| [`button.tsx`](apps/web/src/components/ui/button.tsx) | `Button`, `buttonVariants` | `variant`（`default` / `primary` / `secondary` / `outline` / `ghost` / `destructive` / `destructive-ghost` / `link`）、`size`（`default` / `sm` / `xs` / `lg` / `icon` / `icon-sm` / `icon-xs`）。仅在 `@layer components` 明确接管几何布局的特殊场景使用 `unstyled` |
| [`card.tsx`](apps/web/src/components/ui/card.tsx) | `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardAction`, `CardContent`, `CardFooter` | 面板、设置分组、运行态卡片容器 |
| [`checkbox.tsx`](apps/web/src/components/ui/checkbox.tsx) | `Checkbox` | 多选框原语，支持 `aria-invalid` 与可访问焦点环 |
| [`dialog.tsx`](apps/web/src/components/ui/dialog.tsx) | `Dialog`, `DialogHeader`, `DialogTitle`, `DialogDescription`, `DialogBody`, `DialogFooter`, `DialogClose` | 基于原生 `<dialog>` + `useModal`；通过 `size`、`lightDismiss`、`managedModal`、`busy` 控制行为。**不存在 `DialogContent` 包装组件** |
| [`empty-state.tsx`](apps/web/src/components/ui/empty-state.tsx) | `EmptyState` | 空列表/空状态统一占位组件 |
| [`field.tsx`](apps/web/src/components/ui/field.tsx) | `Field`, `FieldGroup`, `FieldError` | 单控件标签包裹（`<Field>`）、多控件分组（`<FieldGroup role="group">`）与表单错误提示（`<FieldError role="alert">`） |
| [`input.tsx`](apps/web/src/components/ui/input.tsx) | `Input` | 标准 32px 单行文本/数字/密码输入框 |
| [`popover.tsx`](apps/web/src/components/ui/popover.tsx) | `PopoverSurface` | 浮层/弹出菜单毛玻璃表面容器（`data-slot="popover"`） |
| [`radio.tsx`](apps/web/src/components/ui/radio.tsx) | `Radio` | 单选按钮原语 |
| [`select.tsx`](apps/web/src/components/ui/select.tsx) | `Select` | 下拉选择器原语 |
| [`separator.tsx`](apps/web/src/components/ui/separator.tsx) | `Separator` | 水平/垂直 hairline 分隔线 |
| [`slider.tsx`](apps/web/src/components/ui/slider.tsx) | `Slider` | 范围滑块（如语速、上下文容量调节） |
| [`switch.tsx`](apps/web/src/components/ui/switch.tsx) | `Switch` | 二态开关原语 |
| [`tabs.tsx`](apps/web/src/components/ui/tabs.tsx) | `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` | 分段页签与局部视图切换容器 |
| [`textarea.tsx`](apps/web/src/components/ui/textarea.tsx) | `Textarea` | 多行文本输入原语 |
| [`IconButton.tsx`](apps/web/src/ui/IconButton.tsx) | `IconButton` | 原生 `<button>` 直通组件，仅绑定已注册的 `controlRole` 与 `iconId` |

### 强制控件约束

- 业务 TSX 中**严禁**直接渲染可视化裸 `<button>`、`<input>`、`<select>` 或 `<textarea>`（`components/ui/` 与 `ui/IconButton.tsx` 除外）。
- 例外仅限**隐藏文件选择器** `<input type="file">`，且必须携带 `hidden` 属性或包含 `hidden-file` / `visually-hidden` / `sr-only` 的 `className`。
- 禁止为非原语业务按钮扩散 `Button unstyled`；仅在已有结构锁定或特殊全宽导航项使用，并受静态测试基线棘轮上限（`<= 341`）约束。

---

## 4. 对话框、浮层与分段控件交互规范

### 4.1 对话框（Dialog）

- **必须显式声明**：所有 `<Dialog>` 调用点必须提供 `size`（`sm: 380px`、`md: 460px`、`lg: 600px`、`xl: 760px`、`full: min(960px, calc(100vw - 40px))`）与无障碍名称（`aria-label` 或 `aria-labelledby`）。
- **macOS 按钮顺序**：`<DialogFooter>` 中固定为 **`[次要操作 / 取消]` 在左，`[主操作]`（`variant="primary"` 或 `variant="destructive"`）在最右侧**。
- **结构组合**：标题区使用 `<DialogHeader>` + `<DialogTitle>` + 可选 `<DialogDescription>` + `<DialogClose>`，滚动正文放入 `<DialogBody>`，表单错误优先使用 `<FieldError>`。

### 4.2 浮层、菜单与浮动工具栏（Popover & Floating Toolbars）

- **表面复用 `<PopoverSurface>`**：菜单、日期选择器、上下文容量设置、划词预览与阅读器浮层统一使用 `<PopoverSurface>`，保持 `--radius-card`（`12px`）或对话浮层圆角与 `--studio-popup-blur` / `--studio-elevation-popover` 质感；菜单内部条目圆角跟随 `--radius-control`（`8px`）。
- **文本阶梯**：浮层主体文本为 `12px`–`13px`，标题/选中状态强调 `13px`，图标尺寸统一为 `14px` / `16px`。
- **危险操作高亮**：所有删除、丢弃、取消计划任务、退出账号类菜单项通过 [`ComposerOptions.tsx`](apps/web/src/ComposerOptions.tsx) 的 `destructive: true` 属性输出 `data-destructive="true"`，使用 `--studio-danger` 高亮并与常规项通过分割线间隔。
- **键盘 Escape 隔离**：浮层与浮动条（如划词操作条 `.selection-actions`、阅读/PDF 查找条 `.reader-find-bar` / `.pdf-find-bar`、阅读器批注面板 `.reader-selection`）在打开且焦点位于其内部时优先捕获 `Escape`，调用 `stopPropagation()` 防止误关外层视图或对话框。

### 4.3 分段切换器（Segmented Controls）与卡片表面

- 视图筛选、布局切换、任务视角、模型连接模式等 Segmented Controls 统一共享 **`--studio-segment-track`** 轨道底色、`--radius-control` / `--radius-pill` 几何体及 **`--studio-segment-active`** 激活浮片质感。
- 工作区可交互卡片统一采用 `--radius-card`（`12px`）、`--studio-border` 细边及 `--studio-elevation-card` / `--studio-elevation-card-hover` 阴影阶梯；面板小节标题统一使用 `14px`。

---

## 5. 架构锁定文件（AST / SSR / SHA 契约）

以下文件受专门的 ownership / boundary / SHA 回归测试保护，重构时不得破坏其 DOM 结构、属性透传、图标角色绑定或 CSS 类名契约：

- 窗口顶栏与壳层：[`WorkspaceTopbar.tsx`](apps/web/src/shell/WorkspaceTopbar.tsx)、[`ExecutionSidebar.tsx`](apps/web/src/ExecutionSidebar.tsx)、[`SidebarToggle.tsx`](apps/web/src/SidebarToggle.tsx)、[`ExchangePanel.tsx`](apps/web/src/ExchangePanel.tsx)
- 模态框基础设施：[`StudioDialog.tsx`](apps/web/src/features/script/StudioDialog.tsx)、[`CreateDialog.tsx`](apps/web/src/features/creation/CreateDialog.tsx)、[`useModal.ts`](apps/web/src/useModal.ts)、[`local-preferences.ts`](apps/web/src/local-preferences.ts)
- 宿主、通知与图标边界：[`BrowserHost.tsx`](apps/web/src/BrowserHost.tsx)、[`ProfileEditor.tsx`](apps/web/src/ProfileEditor.tsx)、[`Notifications.tsx`](apps/web/src/Notifications.tsx)、[`ComposerToolButtons.tsx`](apps/web/src/ComposerToolButtons.tsx)、[`ExecutionStatusIcon.tsx`](apps/web/src/ExecutionStatusIcon.tsx)、[`RunningActivityIcon.tsx`](apps/web/src/RunningActivityIcon.tsx)、[`ObjectIcon.tsx`](apps/web/src/ui/ObjectIcon.tsx)
- 浮层与特殊语义色保护：[`popover.tsx`](apps/web/src/components/ui/popover.tsx) 仅导出 `PopoverSurface`（禁止耦合 `MenuSurface`/`MenuItem`）；[`views.css`](apps/web/src/styles/views.css) 中录音指示色 `light-dark(#ae3535, #ee8d8d)` 不可修改；[`exchange.css`](apps/web/src/styles/exchange.css) 保留 `.theme-menu` 与 `.workspace-options-menu` 类名归属。

---

## 6. 治理护栏与核心校验命令

```bash
cd application

# 1. 构建与静态质量检测
npm run build
npx impeccable detect --json apps/web/src/styles/views.css apps/web/src/styles/shell.css apps/web/src/styles/exchange.css apps/web/src/styles/reader.css apps/web/src/styles/script-studio.css apps/web/src/styles/terminal.css apps/web/src/styles/code.css apps/web/src/styles/dialogs.css

# 2. 控件归属与设计系统治理测试
node --import tsx --test tests/control-role-ownership.test.ts tests/design-system-governance.test.ts

# 3. 完整单测与端到端回归
npm run typecheck
npm test
npm run test:e2e
```
