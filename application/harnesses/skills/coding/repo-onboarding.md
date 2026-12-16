# `repo-onboarding` · 新仓库快速摸底

当首次进入陌生仓库或切换到新工作区开始编码时按需加载：

1. **先看规范入口**：优先读取根目录 `AGENTS.md`、`CLAUDE.md`、`README.md` 与 `package.json` / `Cargo.toml` / `pyproject.toml`。
2. **定位目录边界**：只按需列出顶层目录与关键源码子目录，避免盲扫 `node_modules`、`target`、`dist`、`.git`。
3. **建立验证基线**：识别现有的 typecheck / build / unit test / E2E 命令及前置条件，整理成精简的只读工作备忘。
4. **交接结论**：只陈述实际读到的路径、符号、脚本命令与约束边界，不臆测未查看的模块行为。
