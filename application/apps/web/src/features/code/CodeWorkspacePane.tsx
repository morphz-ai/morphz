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

export function CodeWorkspacePane({
  controller,
  narrow,
}: {
  controller: CodeWorkspaceController;
  narrow: boolean;
}) {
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
        setError(err instanceof Error ? err.message : "加载工作区内容失败。");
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
      setError(err instanceof Error ? err.message : "读取后续内容失败。");
    } finally {
      setLoading(false);
    }
  }

  async function saveLightEdit() {
    if (!fileData?.sha256 || !target || !controller.selectedGrantId) return;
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
        err instanceof Error ? err.message : "保存文件失败，请刷新确认版本。",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <aside
      className={cn("code-workspace-pane", narrow && "is-narrow")}
      aria-label={`工作区审阅 ${target.path}`}
    >
      <header className="code-workspace-pane-header">
        <div className="code-workspace-pane-title">
          {narrow && (
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              aria-label="返回执行流"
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
              <div className="code-segmented-pair" role="group" aria-label="Diff 模式">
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
                    {mode === "turn" ? "本轮" : mode === "uncommitted" ? "未提交" : "分支"}
                  </Button>
                ))}
              </div>
              <Button
                variant="ghost"
                size="icon-xs"
                type="button"
                aria-label={diffLayout === "unified" ? "切换分栏 Diff" : "切换统一 Diff"}
                title={diffLayout === "unified" ? "分栏对比" : "统一视图"}
                onClick={() =>
                  setDiffLayout((prev) => (prev === "unified" ? "split" : "unified"))
                }
              >
                {diffLayout === "unified" ? <Columns2 size={13} /> : <Rows3 size={13} />}
              </Button>
              <label className="code-reviewed-toggle">
                <Checkbox
                  aria-label="标记已审阅"
                  checked={reviewed}
                  onChange={() => controller.toggleReviewed(target.path)}
                />
                <span>已审阅</span>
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
                    <span>{confirmRevertFile ? "确认还原" : "还原文件"}</span>
                  </Button>
                  {confirmRevertFile && (
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      disabled={revertingAction}
                      onClick={() => setConfirmRevertFile(false)}
                    >
                      取消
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
                <span>打开文件</span>
              </Button>
            </>
          ) : (
            <>
              {fileData?.editable && !editing && (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  onClick={() => {
                    setDraftContent(fileData.content ?? "");
                    setEditing(true);
                  }}
                >
                  <Edit3 size={12} aria-hidden="true" />
                  <span>编辑</span>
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
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    size="xs"
                    type="button"
                    disabled={saving}
                    onClick={() => void saveLightEdit()}
                  >
                    <Save size={12} aria-hidden="true" />
                    <span>{saving ? "保存中…" : "保存"}</span>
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
            aria-label="关闭工作区面板"
            onClick={controller.closePane}
          >
            <X size={13} />
          </Button>
        </div>
      </header>

      <div className="code-workspace-pane-body">
        {loading && <p className="code-pane-status">读取中…</p>}
        {error && (
          <p className="code-pane-error" role="alert">
            {error}
          </p>
        )}
        {saveError && <FieldError role="alert">{saveError}</FieldError>}

        {!loading && !error && target.kind === "diff" && diffData && (
          diffData.binary ? (
            <p className="code-pane-status">二进制文件不支持文本 Diff 预览。</p>
          ) : hunks.length === 0 ? (
            <p className="code-pane-status">
              {target.diffMode === "turn"
                ? "本轮未对该文件产生文本差异。"
                : target.diffMode === "branch"
                  ? "相对基准分支暂无差异（或尚未发现基准分支）。"
                  : "当前工作区该文件暂无未提交差异。"}
            </p>
          ) : (
            <div className="code-diff-view">
              {diffData.truncated && (
                <p className="code-pane-warning">Diff 过长，已按 256 KiB 安全预算截断显示。</p>
              )}
              {hunks.map((hunk, hunkIdx) => {
                const hunkReviewed = controller.reviewedHunks.has(`${target.path}::${hunkIdx}`);
                const hunkHeaderNode = (
                  <div className="code-diff-hunk-header">
                    <span>{hunk.header}</span>
                    <div className="code-diff-hunk-actions">
                      <label className="code-reviewed-toggle">
                        <Checkbox
                          aria-label={`标记第 ${hunkIdx + 1} 块已审阅`}
                          checked={hunkReviewed}
                          onChange={() => controller.toggleReviewedHunk(target.path, hunkIdx)}
                        />
                        <span>已阅</span>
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
                            {confirmRevertHunkIdx === hunkIdx ? "确认撤销" : "撤销此块"}
                          </Button>
                          {confirmRevertHunkIdx === hunkIdx && (
                            <Button
                              variant="ghost"
                              size="xs"
                              type="button"
                              disabled={revertingAction}
                              onClick={() => setConfirmRevertHunkIdx(null)}
                            >
                              取消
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
            <p className="code-pane-status">二进制文件不支持文本预览。</p>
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
                aria-label={`编辑 ${target.path}`}
                value={draftContent}
                onChange={(e) => setDraftContent(e.target.value)}
                className="code-file-textarea"
                rows={18}
              />
            </div>
          ) : (
            <div className="code-file-preview">
              {fileData.truncated && (
                <p className="code-pane-warning">文件较大，仅展示部分内容。</p>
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
                  加载更多行
                </Button>
              )}
            </div>
          )
        )}
      </div>
    </aside>
  );
}
