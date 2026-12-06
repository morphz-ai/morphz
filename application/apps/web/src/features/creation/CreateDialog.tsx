import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import { contentOwnershipTitle } from "../../../../../packages/core/src/content.js";
import type { WorkspaceClient } from "../../client.js";
import { scopedStorage, draftKey } from "../../local-preferences.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  Textarea,
} from "../../components/ui/index.js";

export function CreateDialog({
  kind,
  projectId,
  projects,
  client,
  onClose,
  onCreated,
  prepareCreated,
  toolbarTarget,
}: {
  kind: "document" | "project";
  projectId: string;
  projects?: Workspace["projects"];
  client: Pick<WorkspaceClient, "execute">;
  onClose: () => void;
  onCreated: (id: string, kind: string, targetProjectId?: string) => void;
  prepareCreated?: () => (id: string, kind: string) => void;
  toolbarTarget?: HTMLElement | null;
}) {
  const [storage] = useState(() => scopedStorage());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const eligibleProjects = (projects ?? []).filter(
    (p) =>
      p.id === projectId ||
      (!p.archivedAt &&
        !p.deletedAt &&
        ["project", "desk"].includes(p.kind ?? "project")),
  );
  const draftId = draftKey("create-document:" + projectId);
  const cached =
    kind === "document"
      ? storage.readLocal<{
          title: string;
          markdown: string;
          projectId?: string;
        }>(draftId, {
          title: "",
          markdown: "",
        })
      : { title: "", markdown: "" };
  const [targetProjectId, setTargetProjectId] = useState(() =>
    cached.projectId && eligibleProjects.some((p) => p.id === cached.projectId)
      ? cached.projectId
      : projectId,
  );
  const resolvedProjectId = eligibleProjects.some((p) => p.id === targetProjectId)
    ? targetProjectId
    : projectId;
  const [title, setTitle] = useState(cached.title),
    [markdown, setMarkdown] = useState(cached.markdown),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    if (kind === "document") {
      try {
        storage.writeLocal(draftId, {
          title,
          markdown,
          projectId: resolvedProjectId,
        });
      } catch {
        setError("草稿未能保存，请保留当前页面。\n");
      }
    }
  }, [title, markdown, resolvedProjectId, kind, draftId, storage]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    const created = prepareCreated?.();
    const submitProjectId = resolvedProjectId;
    try {
      const result = await client.execute(
        kind === "project"
          ? { type: "create-project", title }
          : {
              type: "create-artifact",
              projectId: submitProjectId,
              title,
              content: { kind: "document", markdown },
            },
      );
      if (kind === "document") {
        try {
          storage.writeLocal(draftId, { title: "", markdown: "" });
        } catch {
          /* Creation already succeeded; never repeat it on a local storage failure. */
        }
      }
      created?.(result.entityId, kind);
      if (alive.current) onCreated(result.entityId, kind, submitProjectId);
    } catch (e) {
      if (alive.current)
        setError(e instanceof Error ? e.message : "创建失败。");
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  const heading = (
    <DialogHeader className={kind === "document" ? "draft-toolbar items-center" : "items-center"}>
      <DialogTitle id="create-title">
        {kind === "project" ? "新建项目" : "新建文档"}
      </DialogTitle>
      <DialogClose aria-label="关闭新建窗口" disabled={busy} onClick={onClose} />
    </DialogHeader>
  );
  const form = (
    <form
      className={kind === "document" ? "flex flex-col gap-3" : undefined}
      onSubmit={(e) => void submit(e)}
    >
      {kind === "document"
        ? toolbarTarget && createPortal(heading, toolbarTarget)
        : heading}
      {kind === "document" ? (
        <div className="draft-meta-row">
          <label className="field draft-title-field">
            标题
            <Input
              unstyled
              autoFocus
              aria-label="新对象标题"
              maxLength={180}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </label>
          {eligibleProjects.length > 1 && (
            <label className="field draft-project-field">
              归属项目
              <Select
                unstyled
                aria-label="文档归属项目"
                value={resolvedProjectId}
                disabled={busy}
                onChange={(e) => setTargetProjectId(e.target.value)}
              >
                {eligibleProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {contentOwnershipTitle(p)}
                  </option>
                ))}
              </Select>
            </label>
          )}
        </div>
      ) : (
        <div className="dialog-input-row">
          <Input
            aria-label="项目名称"
            placeholder="项目名称"
            maxLength={180}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
          <Button type="submit" variant="primary" className="primary" disabled={busy || !title.trim()}>
            {busy ? "保存中…" : "创建"}
          </Button>
        </div>
      )}
      {kind === "document" && (
        <label className="field">
          正文 · Markdown
          <Textarea
            unstyled
            aria-label="新文档正文"
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            rows={eligibleProjects.length > 1 ? 6 : 8}
            placeholder="开始写作…"
          />
        </label>
      )}
      {error && (
        <div role="alert" className="form-error">
          {error}
        </div>
      )}
      {kind === "document" && (
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" variant="primary" className="primary" disabled={busy || !title.trim()}>
            {busy ? "保存中…" : "创建"}
          </Button>
        </DialogFooter>
      )}
    </form>
  );
  if (kind === "document")
    return (
      <section className="document-draft" aria-label="新建文档编辑区">
        {form}
      </section>
    );
  return (
    <Dialog
      className="project-dialog"
      busy={busy}
      onClose={onClose}
      aria-labelledby="create-title"
      size="sm"
    >
      {form}
    </Dialog>
  );
}
