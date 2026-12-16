import { useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FolderOpen } from "lucide-react";
import type { Workspace } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { buildProjectOptionLabels } from "./project-option-labels.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Select,
} from "./components/ui/index.js";

export type BatchMoveItem = {
  contentId: string;
  title: string;
  kindLabel: string;
  sourceProjectId: string;
  expectedRevision: number;
  archived: boolean;
};

export type BatchMoveFailure = {
  contentId: string;
  title: string;
  sourceProjectTitle: string;
  message: string;
};

export type BatchMoveOutcome = {
  targetProjectId: string;
  targetProjectTitle: string;
  succeededIds: string[];
  skippedIds: string[];
  failed: BatchMoveFailure[];
};

export function BatchContentMoveDialog({
  items,
  projects,
  client,
  onClose,
  onCompleted,
}: {
  items: BatchMoveItem[];
  projects: Workspace["projects"];
  client: WorkspaceClient;
  onClose: () => void;
  onCompleted: (outcome: BatchMoveOutcome) => void;
}) {
  // Snapshot the selected list when opening so background updates cannot mutate user confirmation.
  const [snapshotItems] = useState<BatchMoveItem[]>(items);
  const [targetProjectId, setTargetProjectId] = useState("");
  const [phase, setPhase] = useState<"confirm" | "running" | "result">("confirm");
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
    currentTitle: string;
  } | null>(null);
  const [outcome, setOutcome] = useState<BatchMoveOutcome | null>(null);
  const targetSelectRef = useRef<HTMLSelectElement>(null);

  const projectLabels = useMemo(
    () => buildProjectOptionLabels(projects),
    [projects],
  );
  const targetProjects = useMemo(
    () =>
      projects.filter(
        (project) =>
          !project.archivedAt &&
          !project.deletedAt &&
          ["project", "desk"].includes(project.kind ?? "project"),
      ),
    [projects],
  );

  if (!snapshotItems.length) return null;

  const targetTitle = targetProjectId
    ? (projectLabels.get(targetProjectId) ?? "目标项目")
    : "";
  const skippedItems = targetProjectId
    ? snapshotItems.filter((item) => item.sourceProjectId === targetProjectId)
    : [];
  const movableItems = targetProjectId
    ? snapshotItems.filter((item) => item.sourceProjectId !== targetProjectId)
    : snapshotItems;

  const busy = phase === "running";

  async function confirmBatchMove() {
    if (!targetProjectId || !movableItems.length || busy) return;
    setPhase("running");
    setProgress({
      done: 0,
      total: movableItems.length,
      currentTitle: movableItems[0]!.title,
    });

    const succeededIds: string[] = [];
    const failed: BatchMoveFailure[] = [];

    for (let index = 0; index < movableItems.length; index += 1) {
      const item = movableItems[index]!;
      setProgress({
        done: index,
        total: movableItems.length,
        currentTitle: item.title,
      });
      try {
        await client.moveContent(
          {
            commandId: crypto.randomUUID(),
            contentId: item.contentId,
            targetProjectId,
            expectedRevision: item.expectedRevision,
          },
          { skipRefresh: true },
        );
        succeededIds.push(item.contentId);
      } catch (e) {
        failed.push({
          contentId: item.contentId,
          title: item.title,
          sourceProjectTitle:
            projectLabels.get(item.sourceProjectId) ?? "未知项目",
          message: e instanceof Error ? e.message : "移动失败。",
        });
      }
    }

    await client.refreshAfterContentBatch().catch(() => {});

    const result: BatchMoveOutcome = {
      targetProjectId,
      targetProjectTitle: targetTitle,
      succeededIds,
      skippedIds: skippedItems.map((item) => item.contentId),
      failed,
    };

    onCompleted(result);
    setProgress(null);

    if (failed.length === 0) {
      onClose();
      return;
    }
    setOutcome(result);
    setPhase("result");
  }

  return (
    <Dialog
      className="library-dialog library-batch-move-dialog"
      size="md"
      aria-label="批量设置项目"
      initialFocus={phase === "confirm" ? targetSelectRef : undefined}
      busy={busy}
      onClose={onClose}
    >
      <DialogHeader className="items-center">
        <div className="flex items-center gap-2 min-w-0">
          <FolderOpen
            className="w-4 h-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <DialogTitle>批量设置项目</DialogTitle>
        </div>
        <DialogClose aria-label="关闭" disabled={busy} onClick={onClose} />
      </DialogHeader>

      <DialogBody className="gap-3 pt-1">
        {phase !== "result" ? (
          <>
            <DialogDescription className="text-[12px] text-muted-foreground">
              请选择目标项目并核对待移动清单；将逐项校验访问成员权限、归档状态及认知应用关联，未通过校验的资料将保持原项目不变并在结果中逐项说明。
            </DialogDescription>

            <label className="field">
              目标项目
              <Select
                ref={targetSelectRef}
                aria-label="目标项目"
                value={targetProjectId}
                disabled={busy}
                onChange={(e) => setTargetProjectId(e.target.value)}
              >
                <option value="">请选择目标项目…</option>
                {targetProjects.map((project) => (
                  <option value={project.id} key={project.id}>
                    {projectLabels.get(project.id) ?? project.title}
                  </option>
                ))}
              </Select>
            </label>

            {targetProjectId && (
              <div
                className="library-batch-move-summary"
                data-empty={movableItems.length === 0 ? "true" : undefined}
              >
                <span>
                  目标项目：<strong>{targetTitle}</strong>
                </span>
                <span className="library-batch-move-summary-counts">
                  {movableItems.length > 0
                    ? `本次将移动 ${movableItems.length} 项`
                    : "所选资料均已在目标项目中"}
                  {skippedItems.length > 0
                    ? `（跳过 ${skippedItems.length} 项已在目标项目）`
                    : ""}
                </span>
              </div>
            )}

            <div className="library-batch-move-section">
              <div className="library-batch-move-section-head">
                <span>待移动清单（共 {snapshotItems.length} 项）</span>
              </div>
              <ul className="library-batch-move-list" aria-label="待移动资料清单">
                {snapshotItems.map((item) => {
                  const sourceLabel =
                    projectLabels.get(item.sourceProjectId) ?? "未知项目";
                  const alreadyInTarget =
                    Boolean(targetProjectId) &&
                    item.sourceProjectId === targetProjectId;
                  return (
                    <li
                      key={item.contentId}
                      className="library-batch-move-item"
                      data-skipped={alreadyInTarget ? "true" : undefined}
                    >
                      <div className="library-batch-move-item-main">
                        <span className="library-batch-move-item-title">
                          {item.title}
                        </span>
                        <span className="library-batch-move-item-meta">
                          {item.kindLabel} · 当前：{sourceLabel}
                        </span>
                      </div>
                      <div className="library-batch-move-item-badges">
                        {item.archived && (
                          <span className="library-batch-move-badge is-warn">
                            已归档（校验将拦截）
                          </span>
                        )}
                        {alreadyInTarget && (
                          <span className="library-batch-move-badge is-skip">
                            已在目标项目 · 将跳过
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            {progress && (
              <div className="library-status-banner m-0" role="status" aria-live="polite">
                <span>
                  正在移动 ({progress.done + 1}/{progress.total})：
                  {progress.currentTitle}
                </span>
              </div>
            )}
          </>
        ) : (
          outcome && (
            <>
              <div className="library-batch-move-summary">
                <span>
                  批量移动完成 · 目标项目：<strong>{outcome.targetProjectTitle}</strong>
                </span>
                <span className="library-batch-move-summary-counts">
                  成功 {outcome.succeededIds.length} 项 · 失败{" "}
                  {outcome.failed.length} 项
                  {outcome.skippedIds.length > 0
                    ? ` · 跳过 ${outcome.skippedIds.length} 项`
                    : ""}
                </span>
              </div>

              <div role="alert" className="library-batch-move-failures">
                <div className="library-batch-move-failures-head">
                  <AlertTriangle
                    className="w-3.5 h-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>以下 {outcome.failed.length} 项未移动（已保持原项目）：</span>
                </div>
                <ul className="library-batch-move-failure-list">
                  {outcome.failed.map((failure) => (
                    <li
                      key={failure.contentId}
                      className="library-batch-move-failure-item"
                    >
                      <div className="library-batch-move-failure-title">
                        <span>{failure.title}</span>
                        <span className="library-batch-move-failure-source">
                          原项目：{failure.sourceProjectTitle}
                        </span>
                      </div>
                      <p className="library-batch-move-failure-reason">
                        {failure.message}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>

              {outcome.succeededIds.length > 0 && (
                <div className="library-batch-move-success-note">
                  <CheckCircle2
                    className="w-3.5 h-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    另有 {outcome.succeededIds.length} 项资料已成功移至「
                    {outcome.targetProjectTitle}」。
                  </span>
                </div>
              )}
            </>
          )
        )}
      </DialogBody>

      <DialogFooter className="pt-2">
        {phase === "result" ? (
          <Button variant="primary" onClick={onClose}>
            完成
          </Button>
        ) : (
          <>
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={busy || !targetProjectId || movableItems.length === 0}
              onClick={() => void confirmBatchMove()}
            >
              {busy
                ? "正在移动…"
                : movableItems.length > 0 && targetProjectId
                  ? `确认移动 ${movableItems.length} 项`
                  : "确认移动"}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
