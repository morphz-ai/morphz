import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Columns2,
  Edit3,
  FileText,
  GitCompare,
  Rows3,
  Save,
  X,
} from "lucide-react";
import type {
  WorkspaceFileSlice,
  WorkspaceGitDiff,
  WorkspaceGitDiffMode,
} from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
import { highlightCode } from "../../code-highlight.js";
import {
  Badge,
  Button,
  Checkbox,
  FieldError,
  Textarea,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { quoteSource } from "../../text-quote-dom.js";
import { buildSplitDiffRows, parseUnifiedPatch } from "./unified-diff-parser.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

function selectCodeElementText(el: HTMLElement | null) {
  if (!el) return;
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  selection.removeAllRanges();
  selection.addRange(range);
}

function languageFromPath(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return "";
  return path.slice(dot + 1).toLowerCase();
}

function HighlightedCodeLine({
  text,
  language,
}: {
  text: string;
  language: string;
}) {
  const tokens = useMemo(() => highlightCode(text, language), [text, language]);
  if (!text) return <span>{" "}</span>;
  return (
    <>
      {tokens.map((tok, index) => (
        <span key={index} className={tok.kind === "plain" ? undefined : `tok-${tok.kind}`}>
          {tok.text}
        </span>
      ))}
    </>
  );
}

export function canLightEditFileSlice(
  fileData: Pick<
    WorkspaceFileSlice,
    "editable" | "hasMoreLines" | "truncated" | "startLine"
  > | null,
): boolean {
  return Boolean(
    fileData?.editable &&
      !fileData.hasMoreLines &&
      !fileData.truncated &&
      fileData.startLine === 1,
  );
}

export function CodeWorkspacePane({
  controller,
  narrow,
}: {
  controller: CodeWorkspaceController;
  narrow: boolean;
}) {
  useLocale();
  const target = controller.openedPane;
  const [diffLayout, setDiffLayout] = useState<"unified" | "split">("unified");
  const [diffData, setDiffData] = useState<WorkspaceGitDiff | null>(null);
  const [fileData, setFileData] = useState<WorkspaceFileSlice | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [confirmRevertFile, setConfirmRevertFile] = useState(false);
  const [confirmRevertHunkIdx, setConfirmRevertHunkIdx] = useState<number | null>(null);
  const [revertingAction, setRevertingAction] = useState(false);

  const abortRef = useRef<AbortController | null>(null);

  const loadTarget = useCallback(async () => {
    if (!target || !controller.selectedGrantId || !controller.supported) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError("");
    setEditing(false);
    setSaveError("");
    setConfirmRevertFile(false);
    setConfirmRevertHunkIdx(null);

    try {
      if (target.kind === "diff") {
        const diff = await controller.capability.gitDiff({
          grantId: controller.selectedGrantId,
          relativePath: target.path,
          mode: target.diffMode,
          ...(target.checkpointId ? { checkpointId: target.checkpointId } : {}),
          signal: ac.signal,
        });
        if (!ac.signal.aborted) {
          setDiffData(diff);
          setFileData(null);
        }
      } else {
        const file = await controller.capability.readFile({
          grantId: controller.selectedGrantId,
          relativePath: target.path,
          startLine: 1,
          maxLines: 300,
          signal: ac.signal,
        });
        if (!ac.signal.aborted) {
          setFileData(file);
          setDiffData(null);
          setDraftContent(file.content ?? "");
        }
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        setError(err instanceof Error ? err.message : t("code.pane.errorLoadContent"));
      }
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  }, [target, controller.selectedGrantId, controller.supported, controller.capability]);

  useEffect(() => {
    void loadTarget();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadTarget]);

  const hunks = useMemo(
    () => (diffData?.patch ? parseUnifiedPatch(diffData.patch) : []),
    [diffData?.patch],
  );

  if (!target) return null;

  const lang = languageFromPath(target.path);
  const reviewed = controller.reviewedPaths.has(target.path);

  async function handleRevertFile() {
    if (!target) return;
    if (!confirmRevertFile) {
      setConfirmRevertFile(true);
      return;
    }
    setRevertingAction(true);
    try {
      await controller.revertFile(target.path);
      setConfirmRevertFile(false);
    } finally {
      setRevertingAction(false);
    }
  }

  async function handleRevertHunk(hunkIndex: number) {
    if (!target) return;
    if (confirmRevertHunkIdx !== hunkIndex) {
      setConfirmRevertHunkIdx(hunkIndex);
      return;
    }
    setRevertingAction(true);
    try {
      await controller.revertHunk(target.path, hunkIndex);
      setConfirmRevertHunkIdx(null);
    } finally {
      setRevertingAction(false);
    }
  }

  async function loadMoreFileLines() {
    if (!fileData || !target || !controller.selectedGrantId || !fileData.hasMoreLines) {
      return;
    }
    setLoading(true);
    try {
      const next = await controller.capability.readFile({
        grantId: controller.selectedGrantId,
        relativePath: target.path,
        startLine: fileData.endLine + 1,
        maxLines: 300,
      });
      setFileData((prev: WorkspaceFileSlice | null) => {
        if (!prev) return next;
        const combined = [prev.content ?? "", next.content ?? ""]
          .filter(Boolean)
          .join("\n");
        return {
          ...next,
          startLine: prev.startLine,
          content: combined,
          editable: false,
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("code.pane.errorLoadMoreLines"));
    } finally {
      setLoading(false);
    }
  }

  const canLightEdit = canLightEditFileSlice(fileData);

  async function saveLightEdit() {
    if (!canLightEdit || !fileData?.sha256 || !target || !controller.selectedGrantId) return;
    setSaving(true);
    setSaveError("");
    try {
      const result = await controller.capability.writeFile({
        grantId: controller.selectedGrantId,
        relativePath: target.path,
        content: draftContent,
        expectedSha256: fileData.sha256,
      });
      setFileData((prev: WorkspaceFileSlice | null) =>
        prev
          ? {
              ...prev,
              content: draftContent,
              sha256: result.sha256,
              byteLength: result.byteLength,
            }
          : prev,
      );
      setEditing(false);
      controller.markFileWritten(target.path);
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : t("code.pane.errorSaveFile"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside
      className={cn("code-workspace-pane", narrow && "is-narrow")}
      aria-label={t("code.pane.ariaLabel", { path: target.path })}
    >
      <header className="code-workspace-pane-header">
        <div className="code-workspace-pane-title">
          {narrow && (
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              aria-label={t("code.pane.backToStreamAria")}
              onClick={controller.closePane}
            >
              <ArrowLeft size={14} />
            </Button>
          )}
          <span className="truncate font-mono text-[12px]" title={target.path}>
            {target.path}
          </span>
          {target.kind === "diff" && diffData && (
            <div className="code-diff-counts">
              <Badge variant="success" className="code-git-added">
                +{diffData.added}
              </Badge>
              <Badge variant="destructive" className="code-git-deleted">
                -{diffData.removed}
              </Badge>
            </div>
          )}
        </div>

        <div className="code-workspace-pane-actions">
          {target.kind === "diff" ? (
            <>
              <div
                className="code-segmented-pair"
                role="group"
                aria-label={t("code.pane.diffModeAria")}
              >
                {(
                  target.checkpointId || controller.selectedCheckpointId
                    ? (["turn", "uncommitted", "branch"] as WorkspaceGitDiffMode[])
                    : (["uncommitted", "branch"] as WorkspaceGitDiffMode[])
                ).map((mode) => (
                  <Button
                    key={mode}
                    variant={target.diffMode === mode ? "secondary" : "ghost"}
                    size="xs"
                    type="button"
                    onClick={() =>
                      controller.openDiff(
                        target.path,
                        mode,
                        mode === "turn"
                          ? (target.checkpointId ?? controller.selectedCheckpointId ?? undefined)
                          : undefined,
                      )
                    }
                  >
                    {mode === "turn"
                      ? t("code.pane.diffModeTurn")
                      : mode === "uncommitted"
                        ? t("code.pane.diffModeUncommitted")
                        : t("code.pane.diffModeBranch")}
                  </Button>
                ))}
              </div>
              <Button
                variant="ghost"
                size="icon-xs"
                type="button"
                aria-label={
                  diffLayout === "unified"
                    ? t("code.pane.switchToSplitAria")
                    : t("code.pane.switchToUnifiedAria")
                }
                title={
                  diffLayout === "unified"
                    ? t("code.pane.splitTitle")
                    : t("code.pane.unifiedTitle")
                }
                onClick={() =>
                  setDiffLayout((prev) => (prev === "unified" ? "split" : "unified"))
                }
              >
                {diffLayout === "unified" ? <Columns2 size={13} /> : <Rows3 size={13} />}
              </Button>
              <label className="code-reviewed-toggle">
                <Checkbox
                  aria-label={t("code.pane.markReviewedAria")}
                  checked={reviewed}
                  onChange={() => controller.toggleReviewed(target.path)}
                />
                <span>{t("code.pane.reviewed")}</span>
              </label>
              {target.diffMode === "uncommitted" && controller.capability.revertFile && (
                <>
                  <Button
                    variant={confirmRevertFile ? "destructive" : "ghost"}
                    size="xs"
                    type="button"
                    disabled={revertingAction}
                    onClick={() => void handleRevertFile()}
                  >
                    <span>
                      {confirmRevertFile
                        ? t("code.pane.confirmRevertFile")
                        : t("code.pane.revertFile")}
                    </span>
                  </Button>
                  {confirmRevertFile && (
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      disabled={revertingAction}
                      onClick={() => setConfirmRevertFile(false)}
                    >
                      {t("code.common.cancel")}
                    </Button>
                  )}
                </>
              )}
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() => controller.openFile(target.path)}
              >
                <FileText size={12} aria-hidden="true" />
                <span>{t("code.pane.openFile")}</span>
              </Button>
            </>
          ) : (
            <>
              {canLightEdit && !editing && (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  onClick={() => {
                    setDraftContent(fileData?.content ?? "");
                    setEditing(true);
                  }}
                >
                  <Edit3 size={12} aria-hidden="true" />
                  <span>{t("code.pane.edit")}</span>
                </Button>
              )}
              {editing && (
                <>
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setEditing(false);
                      setSaveError("");
                    }}
                  >
                    {t("code.common.cancel")}
                  </Button>
                  <Button
                    variant="primary"
                    size="xs"
                    type="button"
                    disabled={saving}
                    onClick={() => void saveLightEdit()}
                  >
                    <Save size={12} aria-hidden="true" />
                    <span>
                      {saving ? t("code.pane.saving") : t("code.pane.save")}
                    </span>
                  </Button>
                </>
              )}
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() => controller.openDiff(target.path)}
              >
                <GitCompare size={12} aria-hidden="true" />
                <span>Diff</span>
              </Button>
            </>
          )}

          <Button
            variant="ghost"
            size="icon-xs"
            type="button"
            aria-label={t("code.pane.closeAria")}
            onClick={controller.closePane}
          >
            <X size={13} />
          </Button>
        </div>
      </header>

      <div className="code-workspace-pane-body">
        {loading && <p className="code-pane-status">{t("code.common.loading")}</p>}
        {error && (
          <p className="code-pane-error" role="alert">
            {error}
          </p>
        )}
        {saveError && <FieldError role="alert">{saveError}</FieldError>}

        {!loading && !error && target.kind === "diff" && diffData && (
          diffData.binary ? (
            <p className="code-pane-status">{t("code.pane.binaryDiff")}</p>
          ) : hunks.length === 0 ? (
            <p className="code-pane-status">
              {target.diffMode === "turn"
                ? t("code.pane.emptyTurnDiff")
                : target.diffMode === "branch"
                  ? t("code.pane.emptyBranchDiff")
                  : t("code.pane.emptyUncommittedDiff")}
            </p>
          ) : (
            <div className="code-diff-view">
              {diffData.truncated && (
                <p className="code-pane-warning">{t("code.pane.diffTruncated")}</p>
              )}
              {hunks.map((hunk, hunkIdx) => {
                const hunkReviewed = controller.reviewedHunks.has(`${target.path}::${hunkIdx}`);
                const hunkHeaderNode = (
                  <div className="code-diff-hunk-header">
                    <span>{hunk.header}</span>
                    <div className="code-diff-hunk-actions">
                      <label className="code-reviewed-toggle">
                        <Checkbox
                          aria-label={t("code.pane.markHunkReviewedAria", {
                            index: hunkIdx + 1,
                          })}
                          checked={hunkReviewed}
                          onChange={() => controller.toggleReviewedHunk(target.path, hunkIdx)}
                        />
                        <span>{t("code.pane.hunkReviewed")}</span>
                      </label>
                      {target.diffMode === "uncommitted" && controller.capability.revertHunk && (
                        <>
                          <Button
                            variant={confirmRevertHunkIdx === hunkIdx ? "destructive" : "ghost"}
                            size="xs"
                            type="button"
                            disabled={revertingAction}
                            onClick={() => void handleRevertHunk(hunkIdx)}
                          >
                            {confirmRevertHunkIdx === hunkIdx
                              ? t("code.pane.confirmRevertHunk")
                              : t("code.pane.revertHunk")}
                          </Button>
                          {confirmRevertHunkIdx === hunkIdx && (
                            <Button
                              variant="ghost"
                              size="xs"
                              type="button"
                              disabled={revertingAction}
                              onClick={() => setConfirmRevertHunkIdx(null)}
                            >
                              {t("code.common.cancel")}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
                return diffLayout === "unified" ? (
                  <div key={hunkIdx} className="code-diff-hunk">
                    {hunkHeaderNode}
                    <div
                      className="code-diff-hunk-body"
                      {...quoteSource({
                        kind: "surface",
                        projectId: controller.projectId,
                        title: `${target.path} · ${hunk.header}`,
                      })}
                    >
                      {hunk.lines.map((line, lineIdx) => {
                        const lineNum = line.newLine ?? line.oldLine ?? lineIdx + 1;
                        const isLast = lineIdx === hunk.lines.length - 1;
                        return (
                          <div
                            key={lineIdx}
                            data-line-number={lineNum}
                            className={cn(
                              "code-diff-line",
                              line.kind === "added" && "is-added",
                              line.kind === "removed" && "is-removed",
                            )}
                          >
                            <span
                              className="code-diff-ln"
                              data-ln={line.oldLine ?? ""}
                              data-quote-ignore="true"
                              aria-hidden="true"
                              onClick={(e) =>
                                selectCodeElementText(
                                  e.currentTarget.parentElement?.querySelector<HTMLElement>(
                                    ".code-diff-code",
                                  ) ?? null,
                                )
                              }
                            />
                            <span
                              className="code-diff-ln"
                              data-ln={line.newLine ?? ""}
                              data-quote-ignore="true"
                              aria-hidden="true"
                              onClick={(e) =>
                                selectCodeElementText(
                                  e.currentTarget.parentElement?.querySelector<HTMLElement>(
                                    ".code-diff-code",
                                  ) ?? null,
                                )
                              }
                            />
                            <span
                              className="code-diff-sign"
                              data-sign={
                                line.kind === "added"
                                  ? "+"
                                  : line.kind === "removed"
                                    ? "-"
                                    : " "
                              }
                              data-quote-ignore="true"
                              aria-hidden="true"
                            />
                            <code className="code-diff-code">
                              <HighlightedCodeLine text={line.text} language={lang} />
                            </code>
                            {!isLast && (
                              <span className="code-line-eol" aria-hidden="true">
                                {"\n"}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div key={hunkIdx} className="code-diff-hunk">
                    {hunkHeaderNode}
                    {buildSplitDiffRows(hunk.lines).map((row, rowIdx) => {
                      const leftNum = row.left?.oldLine ?? rowIdx + 1;
                      const rightNum = row.right?.newLine ?? rowIdx + 1;
                      return (
                        <div key={rowIdx} className="code-diff-split-row">
                          <div
                            className={cn(
                              "code-diff-split-cell",
                              row.left?.kind === "removed" && "is-removed",
                            )}
                            {...(row.left
                              ? quoteSource({
                                  kind: "surface",
                                  projectId: controller.projectId,
                                  title: `${target.path}:L${leftNum}`,
                                })
                              : {})}
                          >
                            <span
                              className="code-diff-ln"
                              data-ln={row.left?.oldLine ?? ""}
                              data-quote-ignore="true"
                              aria-hidden="true"
                              onClick={(e) => {
                                if (row.left) {
                                  selectCodeElementText(
                                    e.currentTarget.parentElement?.querySelector<HTMLElement>(
                                      ".code-diff-code",
                                    ) ?? null,
                                  );
                                }
                              }}
                            />
                            <code className="code-diff-code">
                              {row.left ? (
                                <HighlightedCodeLine text={row.left.text} language={lang} />
                              ) : (
                                " "
                              )}
                            </code>
                          </div>
                          <div
                            className={cn(
                              "code-diff-split-cell",
                              row.right?.kind === "added" && "is-added",
                            )}
                            {...(row.right
                              ? quoteSource({
                                  kind: "surface",
                                  projectId: controller.projectId,
                                  title: `${target.path}:L${rightNum}`,
                                })
                              : {})}
                          >
                            <span
                              className="code-diff-ln"
                              data-ln={row.right?.newLine ?? ""}
                              data-quote-ignore="true"
                              aria-hidden="true"
                              onClick={(e) => {
                                if (row.right) {
                                  selectCodeElementText(
                                    e.currentTarget.parentElement?.querySelector<HTMLElement>(
                                      ".code-diff-code",
                                    ) ?? null,
                                  );
                                }
                              }}
                            />
                            <code className="code-diff-code">
                              {row.right ? (
                                <HighlightedCodeLine text={row.right.text} language={lang} />
                              ) : (
                                " "
                              )}
                            </code>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )
        )}

        {!loading && !error && target.kind === "file" && fileData && (
          fileData.binary ? (
            <p className="code-pane-status">{t("code.pane.binaryPreview")}</p>
          ) : editing ? (
            <div
              className="code-file-editor"
              {...quoteSource({
                kind: "surface",
                projectId: controller.projectId,
                title: target.path,
              })}
            >
              <Textarea
                aria-label={t("code.pane.editFileAria", { path: target.path })}
                value={draftContent}
                onChange={(e) => setDraftContent(e.target.value)}
                className="code-file-textarea"
                rows={18}
              />
            </div>
          ) : (
            <div className="code-file-preview">
              {fileData.truncated && (
                <p className="code-pane-warning">{t("code.pane.fileTruncated")}</p>
              )}
              <div
                className="code-file-lines"
                {...quoteSource({
                  kind: "surface",
                  projectId: controller.projectId,
                  title: target.path,
                })}
              >
                {(() => {
                  const lines = (fileData.content ?? "").split("\n");
                  return lines.map((lineText: string, idx: number) => {
                    const lineNum = fileData.startLine + idx;
                    const isLast = idx === lines.length - 1;
                    return (
                      <div
                        key={lineNum}
                        data-line-number={lineNum}
                        className="code-file-line"
                      >
                        <span
                          className="code-diff-ln"
                          data-ln={lineNum}
                          data-quote-ignore="true"
                          aria-hidden="true"
                          onClick={(e) =>
                            selectCodeElementText(
                              e.currentTarget.parentElement?.querySelector<HTMLElement>(
                                ".code-diff-code",
                              ) ?? null,
                            )
                          }
                        />
                        <code className="code-diff-code">
                          <HighlightedCodeLine text={lineText} language={lang} />
                        </code>
                        {!isLast && (
                          <span className="code-line-eol" aria-hidden="true">
                            {"\n"}
                          </span>
                        )}
                      </div>
                    );
                  });
                })()}
              </div>
              {fileData.hasMoreLines && (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => void loadMoreFileLines()}
                >
                  {t("code.pane.loadMoreLines")}
                </Button>
              )}
            </div>
          )
        )}
      </div>
    </aside>
  );
}
