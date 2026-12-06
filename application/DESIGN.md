# Morphz Desktop 前端视觉与组件架构指南

## 1. 架构总览

Morphz Desktop (`apps/web`) 采用 **Tailwind CSS v4 + shadcn/ui + 浮层画布（macOS Studio）** 设计系统，构建在 Vite 8 (`@tailwindcss/postcss`) 之上。

- **单一数据源与分层级联**：所有颜色、字体、圆角、阴影、动效与无障碍变量统一定义于 [`tokens.css`](apps/web/src/styles/tokens.css)（使用 `--studio-*` 命名空间），由 [`app.css`](apps/web/src/styles/app.css) 通过 `@import "tailwindcss"`、`@import "./tokens.css"`、`@theme inline` 和 `@layer base` 映射为 Tailwind 工具类与 shadcn 语义别名。
- **零未分层 CSS**：[`main.tsx`](apps/web/src/main.tsx) 按固定顺序加载 9 个分层样式入口（`app.css` -> `views.css` -> `markdown.css` -> `reader.css` -> `script-studio.css` -> `terminal.css` -> `exchange.css` -> `dialogs.css` -> `shell.css`），所有业务样式均包裹在 `@layer components` 内，确保 `@layer utilities` 与控件原语不会被全局样式覆盖。
- **受控组件原语目录**：所有交互原语集中在 [`apps/web/src/components/ui/`](apps/web/src/components/ui/index.ts)：
  - `badge.tsx`
  - `button.tsx`
  - `card.tsx`
  - `dialog.tsx`
  - `empty-state.tsx`
  - `input.tsx`
  - `popover.tsx`
  - `select.tsx`
  - `separator.tsx`
  - `switch.tsx`
  - `tabs.tsx`
  - `textarea.tsx`
- **配置文件**：[`components.json`](components.json) 使用 `new-york` 风格约定，路径工具 [`utils.ts`](apps/web/src/lib/utils.ts) 提供 `cn(...)`。

## 2. 视觉方向：浮层画布（macOS Studio）

1. **中性外框与居中浮层画布**：
   - 外层窗口与侧边栏使用中性极低饱和度外框底色 `--studio-shell`（浅色 `#ececef` / 深色 `#121214`）。
   - 主工作区由 `.workspace-canvas` 承托（浅色 `#ffffff` / 深色 `#1b1b1f`），具备 `14px` 圆角、极细边框和柔和环境阴影；[`App.tsx`](apps/web/src/App.tsx) 将 `<WorkspaceTopbar />` 与 `.workspace-body` 放入 `.workspace-canvas`，同时将右侧检视面板控件与侧栏开关保留在画布外侧并与顶栏对齐。
2. **完整主题、强调色与自适应无障碍**：
   - 支持 Light / Dark 双色板，并通过 `light-dark(...)` 动态切换。
   - 支持 4 种品牌强调色主题（青蓝默认、`iris`、`coral`、`mono`）。
   - 支持 Electron 与系统级无障碍属性：`data-reduced-transparency`、`data-native-contrast`、`prefers-contrast: more`、`data-app-motion` / `prefers-reduced-motion`、`data-text-size` 以及粗指针设备的 44px 最小触控目标。

## 3. 对话框与 Shadow DOM 约束

- **禁止裸 `<dialog>`**：业务代码必须使用 [`dialog.tsx`](apps/web/src/components/ui/dialog.tsx) 提供的 `<Dialog>` / `<DialogContent>` / `<DialogHeader>` / `<DialogTitle>` / `<DialogFooter>` 等原语（基于原生 `<dialog>` + `useModal` 封装，保留 `managedModal`、键盘导航与 `lightDismiss` 行为）。
- **Shadow DOM Token 继承**：内置写作应用 [`WritingWorkspace.tsx`](apps/web/src/features/writing/WritingWorkspace.tsx) 在 Shadow DOM 中将 `:root` 替换为 `:host`，并通过 `--studio-*` 宿主变量映射 `--canvas`、`--panel`、`--accent`、`--ink` 等内部变量，避免与全局 `--canvas` 产生自引用死循环，同时完整同步亮暗模式与强调色。

## 4. 关键构建与测试命令

```bash
npm run typecheck
npm run build
npm test
npm run test:e2e
```
