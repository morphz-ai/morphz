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
import { t, useLocale } from "../../i18n/index.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

function modeTitle(mode: CodeRewindMode): string {
  if (mode === "fork") return t("code.rewind.modeTitleFork");
  if (mode === "files-only") return t("code.rewind.modeTitleFilesOnly");
  return t("code.rewind.modeTitleDual");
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
  useLocale();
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
        setError(res.message ?? t("code.rewind.errorUnavailable"));
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("code.rewind.errorFailed"));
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
            {t("code.rewind.targetTurn", { turn: turnTitle || checkpoint.inputId })}
          </DialogDescription>
        </div>
        <DialogClose onClick={onClose} disabled={submitting} />
      </DialogHeader>

      <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
        <div className="code-rewind-summary-bar">
          {checkpoint.isGitRepo ? (
            <>
              <Badge variant="default">
                {t("code.rewind.modifiedFiles", { count: checkpoint.filesChanged })}
              </Badge>
              <Badge variant="success">+{checkpoint.addedLines}</Badge>
              <Badge variant="destructive">-{checkpoint.removedLines}</Badge>
            </>
          ) : (
            <Badge variant="default">{t("code.common.nonGitDir")}</Badge>
          )}
        </div>

        <div
          className="code-segmented-pair self-start"
          role="group"
          aria-label={t("code.rewind.modeGroupAria")}
        >
          <Button
            variant={mode === "dual" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={hasConflict || cognitiveBlocked}
            onClick={() => setMode("dual")}
          >
            {t("code.rewind.modeDual")}
          </Button>
          <Button
            variant={mode === "fork" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={!checkpoint.isGitRepo}
            onClick={() => setMode("fork")}
          >
            {t("code.rewind.modeFork")}
          </Button>
          <Button
            variant={mode === "files-only" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={hasConflict || !checkpoint.isGitRepo}
            onClick={() => setMode("files-only")}
          >
            {t("code.rewind.modeFilesOnly")}
          </Button>
        </div>

        {hasConflict && (
          <div className="code-rewind-notice is-warning" role="alert">
            <AlertTriangle size={16} className="shrink-0" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <strong>{t("code.rewind.conflictTitle")}</strong>
              <p>{t("code.rewind.conflictBody")}</p>
              <ul className="code-conflict-list">
                {conflicts.map((item) => (
                  <li key={item.inputId}>
                    <span>{item.title}</span>
                    <Badge variant="default">
                      {item.status === "running"
                        ? t("code.rewind.conflictRunning")
                        : t("code.rewind.conflictModified")}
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
              <strong>{t("code.rewind.cognitiveUnavailableTitle")}</strong>
              <p>
                {checkpoint.cognitiveReason ??
                  t("code.rewind.cognitiveUnavailableFallback")}
              </p>
            </div>
          </div>
        )}

        {!checkpoint.isGitRepo && (
          <div className="code-rewind-notice">
            <ShieldAlert size={16} className="shrink-0" aria-hidden="true" />
            <div>
              <strong>{t("code.rewind.notGitTitle")}</strong>
              <p>{t("code.rewind.notGitBody")}</p>
            </div>
          </div>
        )}

        {mode !== "fork" && checkpoint.isGitRepo && !hasConflict && (
          <div className="code-rewind-notice">
            <RotateCcw size={16} className="shrink-0" aria-hidden="true" />
            <div>
              <strong>{t("code.rewind.backupNoticeTitle")}</strong>
              <p>{t("code.rewind.backupNoticeBody")}</p>
            </div>
          </div>
        )}

        {mode === "fork" && checkpoint.isGitRepo && (
          <div className="flex flex-col gap-3">
            <Field>
              <span>{t("code.rewind.forkBranchLabel")}</span>
              <Input
                value={forkBranch}
                onChange={(e) => setForkBranch(e.target.value)}
                placeholder={t("code.rewind.forkBranchPlaceholder")}
              />
            </Field>
            <Field>
              <span>{t("code.rewind.forkDestLabel")}</span>
              <Input
                value={forkDestinationPath}
                onChange={(e) => setForkDestinationPath(e.target.value)}
                placeholder={t("code.rewind.forkDestPlaceholder")}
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
          {t("code.common.cancel")}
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
              ? t("code.common.processing")
              : mode === "fork"
                ? t("code.rewind.submitFork")
                : mode === "files-only"
                  ? t("code.rewind.submitFilesOnly")
                  : t("code.rewind.submitDual")}
          </span>
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
