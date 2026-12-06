import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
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
  Textarea,
} from "../../components/ui/index.js";

export function CreateDialog({
  kind,
  projectId,
  client,
  onClose,
  onCreated,
  prepareCreated,
  toolbarTarget,
}: {
  kind: "document" | "project";
  projectId: string;
  client: Pick<WorkspaceClient, "execute">;
  onClose: () => void;
  onCreated: (id: string, kind: string) => void;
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
  const draftId = draftKey("create-document:" + projectId);
  const cached =
    kind === "document"
      ? storage.readLocal<{ title: string; markdown: string }>(draftId, {
          title: "",
          markdown: "",
        })
      : { title: "", markdown: "" };
  const [title, setTitle] = useState(cached.title),
    [markdown, setMarkdown] = useState(cached.markdown),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    if (kind === "document") {
      try {
        storage.writeLocal(draftId, { title, markdown });
      } catch {
        setError("草稿未能保存，请保留当前页面。\n");
      }
    }
  }, [title, markdown, kind, draftId, storage]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    const created = prepareCreated?.();
    try {
      const result = await client.execute(
        kind === "project"
          ? { type: "create-project", title }
          : {
              type: "create-artifact",
              projectId,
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
      if (alive.current) onCreated(result.entityId, kind);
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
        <div>
          <label className="field">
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
            rows={8}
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
