import { useEffect, useState } from "react";
import { AlertTriangle, GitBranch, RotateCcw, ShieldAlert } from "lucide-react";
import type {
  CodeRewindMode,
  CodeTurnCheckpoint,
  CodeConflictingThread,
} from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
} from "../../components/ui/index.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

function modeTitle(mode: CodeRewindMode): string {
  if (mode === "fork") return "从此步分叉到新 Worktree";
  if (mode === "files-only") return "仅回滚工作区文件";
  return "回滚到此步前";
}

export function CodeRewindDialog({
  open,
  checkpoint,
  initialMode,
  turnTitle,
  controller,
  onClose,
}: {
  open: boolean;
  checkpoint: CodeTurnCheckpoint | null;
  initialMode: CodeRewindMode;
  turnTitle: string;
  controller: CodeWorkspaceController;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<CodeRewindMode>(initialMode);
  const [forkBranch, setForkBranch] = useState("");
  const [forkDestinationPath, setForkDestinationPath] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [conflicts, setConflicts] = useState<CodeConflictingThread[]>([]);

  useEffect(() => {
    if (!open || !checkpoint) return;
    const conflictDetected = checkpoint.concurrentConflict;
    const defaultMode: CodeRewindMode =
      conflictDetected && checkpoint.isGitRepo
        ? "fork"
        : initialMode === "dual" && !checkpoint.cognitiveAvailable && checkpoint.isGitRepo
          ? "files-only"
          : initialMode;
    setMode(defaultMode);
    setConflicts(checkpoint.conflictingThreads ?? []);
    setForkBranch(`fork-${checkpoint.inputId.slice(0, 8)}`);
    setForkDestinationPath("");
    setError("");
    setSubmitting(false);
  }, [open, checkpoint, initialMode]);

  if (!checkpoint) return null;

  const hasConflict = conflicts.length > 0;
  const cognitiveBlocked = !checkpoint.cognitiveAvailable;
  const cannotRunInPlace = hasConflict && (mode === "dual" || mode === "files-only");
  const cannotRunDual = mode === "dual" && cognitiveBlocked;
  const cannotRunFork = mode === "fork" && !checkpoint.isGitRepo;
  const cannotRunFilesOnly = mode === "files-only" && !checkpoint.isGitRepo;
  const submitDisabled =
    submitting ||
    cannotRunInPlace ||
    cannotRunDual ||
    cannotRunFork ||
    cannotRunFilesOnly ||
    (mode === "fork" && !forkBranch.trim());

  async function handleConfirm() {
    if (!checkpoint) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await controller.rewindTurn({
        grantId: checkpoint.grantId,
        checkpointId: checkpoint.checkpointId,
        mode,
        ...(mode === "fork"
          ? {
              forkBranch: forkBranch.trim(),
              ...(forkDestinationPath.trim()
                ? { forkDestinationPath: forkDestinationPath.trim() }
                : {}),
            }
          : {}),
      });
      if (!res.ok) {
        if (res.conflictForkRequired) {
          setConflicts(res.conflictingThreads ?? []);
          if (checkpoint.isGitRepo) setMode("fork");
        }
        setError(res.message ?? "当前无法执行该操作。");
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "执行回滚失败。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      busy={submitting}
      size="md"
      aria-label={modeTitle(mode)}
    >
      <DialogHeader>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <DialogTitle>{modeTitle(mode)}</DialogTitle>
          <DialogDescription className="code-dialog-description">
            目标轮次：{turnTitle || checkpoint.inputId}
          </DialogDescription>
        </div>
        <DialogClose onClick={onClose} disabled={submitting} />
      </DialogHeader>

      <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
        <div className="code-rewind-summary-bar">
          {checkpoint.isGitRepo ? (
            <>
              <Badge variant="default">修改 {checkpoint.filesChanged} 个文件</Badge>
              <Badge variant="success">+{checkpoint.addedLines}</Badge>
              <Badge variant="destructive">-{checkpoint.removedLines}</Badge>
            </>
          ) : (
            <Badge variant="default">非 Git 目录</Badge>
          )}
        </div>

        <div className="code-segmented-pair self-start" role="group" aria-label="回滚方式">
          <Button
            variant={mode === "dual" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={hasConflict || cognitiveBlocked}
            onClick={() => setMode("dual")}
          >
            回滚认知与文件
          </Button>
          <Button
            variant={mode === "fork" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={!checkpoint.isGitRepo}
            onClick={() => setMode("fork")}
          >
            从此步分叉
          </Button>
          <Button
            variant={mode === "files-only" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={hasConflict || !checkpoint.isGitRepo}
            onClick={() => setMode("files-only")}
          >
            仅回滚文件
          </Button>
        </div>

        {hasConflict && (
          <div className="code-rewind-notice is-warning" role="alert">
            <AlertTriangle size={16} className="shrink-0" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <strong>检测到并发或后续改动，已锁定原地覆盖</strong>
              <p>
                同一目录在当前轮次之后存在其他线程写入或运行中的任务，原地回滚会覆盖其它工作。请改用「从此步分叉」，在新 Worktree 与独立上下文中继续。
              </p>
              <ul className="code-conflict-list">
                {conflicts.map((item) => (
                  <li key={item.inputId}>
                    <span>{item.title}</span>
                    <Badge variant="default">
                      {item.status === "running" ? "运行中" : "已修改文件"}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {!checkpoint.cognitiveAvailable && (
          <div className="code-rewind-notice">
            <ShieldAlert size={16} className="shrink-0" aria-hidden="true" />
            <div>
              <strong>认知版本不可用</strong>
              <p>
                {checkpoint.cognitiveReason ??
                  "该轮次已超出认知版本保留窗口，仅支持回滚文件快照。"}
              </p>
            </div>
          </div>
        )}

        {!checkpoint.isGitRepo && (
          <div className="code-rewind-notice">
            <ShieldAlert size={16} className="shrink-0" aria-hidden="true" />
            <div>
              <strong>当前目录不是 Git 仓库</strong>
              <p>本次回滚仅还原智能体认知记忆，不会改动磁盘文件。</p>
            </div>
          </div>
        )}

        {mode !== "fork" && checkpoint.isGitRepo && !hasConflict && (
          <div className="code-rewind-notice">
            <RotateCcw size={16} className="shrink-0" aria-hidden="true" />
            <div>
              <strong>回滚前自动保存安全备份</strong>
              <p>回滚后可在顶部点击「撤销回滚」，一键恢复回滚前的文件与对话。</p>
            </div>
          </div>
        )}

        {mode === "fork" && checkpoint.isGitRepo && (
          <div className="flex flex-col gap-3">
            <Field>
              <span>分叉分支名</span>
              <Input
                value={forkBranch}
                onChange={(e) => setForkBranch(e.target.value)}
                placeholder="例如 feat/fork-step-1"
              />
            </Field>
            <Field>
              <span>目标目录（可选绝对路径）</span>
              <Input
                value={forkDestinationPath}
                onChange={(e) => setForkDestinationPath(e.target.value)}
                placeholder="留空则放在默认 Worktrees 目录"
              />
            </Field>
          </div>
        )}

        {error && <FieldError role="alert">{error}</FieldError>}
      </DialogBody>

      <DialogFooter>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          disabled={submitting}
          onClick={onClose}
        >
          取消
        </Button>
        <Button
          variant="primary"
          size="sm"
          type="button"
          disabled={submitDisabled}
          onClick={() => void handleConfirm()}
        >
          {mode === "fork" && <GitBranch size={14} aria-hidden="true" />}
          {mode !== "fork" && <RotateCcw size={14} aria-hidden="true" />}
          <span>
            {submitting
              ? "处理中…"
              : mode === "fork"
                ? "创建分叉 Worktree"
                : mode === "files-only"
                  ? "恢复工作区文件"
                  : "确认回滚到此步前"}
          </span>
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
