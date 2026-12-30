---
name: repo-onboarding
description: 快速摸底陌生仓库结构、技术栈、工程规范与构建测试基线（首次进入项目或切换工作区时按需加载）。
---

# `repo-onboarding` · 新仓库快速摸底

当首次进入陌生仓库或切换到新工作区开始编码时按需加载：

1. **先看规范入口**：优先读取根目录 `AGENTS.md`、`CLAUDE.md`、`README.md` 与 `package.json` / `Cargo.toml` / `pyproject.toml`。
2. **定位边界**：使用 `read(view="entries")`，在 Git 仓库中用 `git_read` 查看状态和最近 10 条提交，或通过获准的 `exec` 运行 `git status --short`、`git log -10 --oneline` 了解活跃模块与最近提交风格，避免盲扫 `node_modules`、`target`、`dist`、`.git`。
3. **建立验证基线**：识别现有的 typecheck / build / unit test / E2E 命令及前置条件，可用 `diagnostics` 快速探测语言检查器。
4. **交接结论**：只陈述实际读到的路径、符号、脚本命令与约束边界，不臆测未查看的模块行为。
