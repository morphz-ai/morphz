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
import { t, useLocale } from "./i18n/index.js";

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
  useLocale();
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
    ? (projectLabels.get(targetProjectId) ??
      t("common.batchMove.targetProjectFallback"))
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
            projectLabels.get(item.sourceProjectId) ??
            t("common.batchMove.unknownProject"),
          message:
            e instanceof Error ? e.message : t("common.batchMove.moveFailed"),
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
      aria-label={t("common.batchMove.dialogTitle")}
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
          <DialogTitle>{t("common.batchMove.dialogTitle")}</DialogTitle>
        </div>
        <DialogClose
          aria-label={t("common.batchMove.close")}
          disabled={busy}
          onClick={onClose}
        />
      </DialogHeader>

      <DialogBody className="gap-3 pt-1">
        {phase !== "result" ? (
          <>
            <DialogDescription className="text-[12px] text-muted-foreground">
              {t("common.batchMove.description")}
            </DialogDescription>

            <label className="field">
              {t("common.batchMove.targetProjectLabel")}
              <Select
                ref={targetSelectRef}
                aria-label={t("common.batchMove.targetProjectLabel")}
                value={targetProjectId}
                disabled={busy}
                onChange={(e) => setTargetProjectId(e.target.value)}
              >
                <option value="">
                  {t("common.batchMove.selectPlaceholder")}
                </option>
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
                  {t("common.batchMove.targetProjectSummaryPrefix")}
                  <strong>{targetTitle}</strong>
                </span>
                <span className="library-batch-move-summary-counts">
                  {movableItems.length > 0
                    ? t("common.batchMove.willMoveCount", {
                        count: movableItems.length,
                      })
                    : t("common.batchMove.allAlreadyInTarget")}
                  {skippedItems.length > 0
                    ? t("common.batchMove.skippedInTarget", {
                        count: skippedItems.length,
                      })
                    : ""}
                </span>
              </div>
            )}

            <div className="library-batch-move-section">
              <div className="library-batch-move-section-head">
                <span>
                  {t("common.batchMove.pendingListHeading", {
                    count: snapshotItems.length,
                  })}
                </span>
              </div>
              <ul
                className="library-batch-move-list"
                aria-label={t("common.batchMove.pendingListAriaLabel")}
              >
                {snapshotItems.map((item) => {
                  const sourceLabel =
                    projectLabels.get(item.sourceProjectId) ??
                    t("common.batchMove.unknownProject");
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
                          {t("common.batchMove.itemMeta", {
                            kind: item.kindLabel,
                            source: sourceLabel,
                          })}
                        </span>
                      </div>
                      <div className="library-batch-move-item-badges">
                        {item.archived && (
                          <span className="library-batch-move-badge is-warn">
                            {t("common.batchMove.archivedBadge")}
                          </span>
                        )}
                        {alreadyInTarget && (
                          <span className="library-batch-move-badge is-skip">
                            {t("common.batchMove.skipBadge")}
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
                  {t("common.batchMove.movingProgress", {
                    current: progress.done + 1,
                    total: progress.total,
                    title: progress.currentTitle,
                  })}
                </span>
              </div>
            )}
          </>
        ) : (
          outcome && (
            <>
              <div className="library-batch-move-summary">
                <span>
                  {t("common.batchMove.resultSummaryPrefix")}
                  <strong>{outcome.targetProjectTitle}</strong>
                </span>
                <span className="library-batch-move-summary-counts">
                  {t("common.batchMove.resultCounts", {
                    succeeded: outcome.succeededIds.length,
                    failed: outcome.failed.length,
                  })}
                  {outcome.skippedIds.length > 0
                    ? t("common.batchMove.resultSkippedSuffix", {
                        skipped: outcome.skippedIds.length,
                      })
                    : ""}
                </span>
              </div>

              <div role="alert" className="library-batch-move-failures">
                <div className="library-batch-move-failures-head">
                  <AlertTriangle
                    className="w-3.5 h-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {t("common.batchMove.failuresHeading", {
                      count: outcome.failed.length,
                    })}
                  </span>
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
                          {t("common.batchMove.sourceProjectPrefix", {
                            source: failure.sourceProjectTitle,
                          })}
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
                    {t("common.batchMove.movedOthersNote", {
                      count: outcome.succeededIds.length,
                      target: outcome.targetProjectTitle,
                    })}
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
            {t("common.batchMove.done")}
          </Button>
        ) : (
          <>
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              {t("common.batchMove.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || !targetProjectId || movableItems.length === 0}
              onClick={() => void confirmBatchMove()}
            >
              {busy
                ? t("common.batchMove.moving")
                : movableItems.length > 0 && targetProjectId
                  ? t("common.batchMove.confirmMoveCount", {
                      count: movableItems.length,
                    })
                  : t("common.batchMove.confirmMove")}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
