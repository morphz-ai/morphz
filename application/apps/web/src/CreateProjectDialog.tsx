import { useEffect, useRef, useState, type FormEvent } from "react";
import { FolderPlus } from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
  Textarea,
} from "./components/ui/index.js";

export function CreateProjectDialog({
  client,
  onClose,
  onCreated,
  prepareCreated,
  onNotice,
}: {
  client: Pick<WorkspaceClient, "execute">;
  onClose: () => void;
  onCreated: (projectId: string, contextMode: "shared" | "isolated") => void;
  prepareCreated?: () => (id: string, kind: string) => void;
  onNotice?: (message: string) => void;
}) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [isolated, setIsolated] = useState(false);
  const [attachDirectory, setAttachDirectory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canPickDirectory =
    typeof window !== "undefined" && Boolean(window.morphzDesktop?.directories);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || busy) return;
    setBusy(true);
    setError("");
    const contextMode: "shared" | "isolated" = isolated ? "isolated" : "shared";
    const created = prepareCreated?.();
    try {
      const result = await client.execute({
        type: "create-project",
        title: trimmedTitle,
        ...(description.trim() ? { description: description.trim() } : {}),
        contextMode,
      });
      if (attachDirectory && window.morphzDesktop?.directories) {
        try {
          await window.morphzDesktop.directories.choose(result.entityId, null);
        } catch (dirError) {
          onNotice?.(
            `项目已创建，但工作目录未完成授权：${(dirError as Error).message}`,
          );
        }
      }
      created?.(result.entityId, "project");
      if (alive.current) onCreated(result.entityId, contextMode);
    } catch (err) {
      if (alive.current) {
        setError((err as Error).message || "创建项目失败，请稍后重试。");
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <Dialog
      className="project-dialog create-project-dialog"
      busy={busy}
      onClose={onClose}
      aria-label="新建项目"
      size="sm"
    >
      <form className="flex flex-col gap-2 flex-1 min-h-0" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>新建项目</DialogTitle>
          <DialogClose aria-label="关闭" disabled={busy} onClick={onClose} />
        </DialogHeader>
        <DialogBody className="gap-2">
          <Field>
            项目名称
            <Input
              autoFocus
              aria-label="项目名称"
              placeholder="输入项目名称，如「产品改版」或「论文研究」"
              maxLength={180}
              value={title}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
              required
            />
          </Field>
          <details className="project-advanced-options">
            <summary>
              {canPickDirectory
                ? "更多选项（简述、目录与独立上下文）"
                : "更多选项（简述与独立上下文）"}
            </summary>
            <div className="project-advanced-body">
              <Field>
                项目简述
                <Textarea
                  aria-label="项目简述"
                  placeholder="可选：用一两句话概括这个项目要完成什么…"
                  rows={3}
                  maxLength={4000}
                  value={description}
                  disabled={busy}
                  onChange={(event) => setDescription(event.target.value)}
                />
                <span className="text-xs text-muted-foreground">
                  可选：简要说明项目目标、背景或预期交付物，方便随时回顾与协作。
                </span>
              </Field>
              {canPickDirectory && (
                <label className="project-option-row">
                  <Checkbox
                    checked={attachDirectory}
                    disabled={busy}
                    onChange={(event) => setAttachDirectory(event.target.checked)}
                  />
                  <span className="project-option-copy">
                    <strong className="inline-flex items-center gap-1.5">
                      <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
                      创建后选择本机工作目录
                    </strong>
                    <small>
                      授权后，该项目下的所有对话都能直接读写选定文件夹里的内容，之后也能在项目概览调整。
                    </small>
                  </span>
                </label>
              )}
              <label className="project-option-row">
                <Checkbox
                  aria-label="使用独立上下文"
                  checked={isolated}
                  disabled={busy}
                  onChange={(event) => setIsolated(event.target.checked)}
                />
                <span className="project-option-copy">
                  <strong>使用独立上下文</strong>
                  <small>
                    开启后，此项目拥有独立的对话与上下文记忆，不再与日常主对话互相混入。适合保密、长期隔离或专项研发。
                  </small>
                </span>
              </label>
            </div>
          </details>
          {error && <FieldError>{error}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="primary"
            disabled={busy || !title.trim()}
          >
            {busy ? "创建中…" : "创建"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
