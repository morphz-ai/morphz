---
name: git-worktree-workflow
description: Git 分支隔离、多 Worktree 并行开发与安全提交合入规范（使用或管理 Worktree 时按需加载）。
---

# `git-worktree-workflow` · 分支与多 Worktree 协作规范

当用户需要创建/切换/合并 Worktree、拆包提交或排查冲突时按需加载：

1. **隔离优先**：并行推进较大任务时建议独立 Worktree（一目录 + 一分支 + 一任务上下文），避免相互踩文件。
2. **禁止隐式毁坏历史**：未经用户明确要求，严禁执行 `git reset --hard`、`git checkout --`、`git clean -fd` 或 `git push --force`。
3. **提交与合并前检查**：用 `git_status` 与 `git_diff` 确认范围、未冲突测试基线及目标分支合入清单；仅暂存当前任务文件。
4. **清理前盘点**：卸载 Worktree 前务必确认是否存在未提交改动或通过 `dev_server(action="list")` 核对运行中的长驻进程。
