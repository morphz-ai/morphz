import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Check, Folder, Plus, Unlink } from "lucide-react";
import {
  projectStatus,
  type Project,
} from "../../../packages/core/src/projects.js";
import { spaceKind, type Workspace } from "../../../packages/core/src/model.js";
import type { BrowserResultMap } from "../../../packages/cognitive-app-sdk/src/browser-wire.js";
import type { WorkspaceClient } from "./client.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Field,
  FieldError,
  Input,
} from "./components/ui/index.js";

export type ProjectAssociationRequest = {
  appId: string;
  instanceId?: string;
  resourceId: string;
  resourceKind: string;
  title: string;
  summary?: string | null;
  currentProjectId?: string | null;
};

export type ProjectAssociationOutcome = BrowserResultMap["bindProject"];

export function ProjectAssociationDialog({
  client,
  state,
  request,
  onDone,
}: {
  client: WorkspaceClient;
  state: Workspace;
  request: ProjectAssociationRequest;
  onDone: (outcome: ProjectAssociationOutcome) => void;
}) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [query, setQuery] = useState("");
  const [creatingTitle, setCreatingTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const activeProjects = useMemo(
    () =>
      state.projects
        .filter(
          (p) => spaceKind(p) === "project" && projectStatus(p) === "active",
        )
        .filter((p) =>
          p.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
        )
        .sort((a, b) => a.title.localeCompare(b.title, "zh-CN")),
    [state.projects, query],
  );

  async function bindToProject(target: Project) {
    if (busy || !client.online) return;
    setBusy(true);
    setError("");
    try {
      const link = await client.upsertProjectAppLink({
        commandId: crypto.randomUUID(),
        linkId: crypto.randomUUID(),
        projectId: target.id,
        appId: request.appId,
        ...(request.instanceId ? { instanceId: request.instanceId } : {}),
        resourceId: request.resourceId,
        resourceKind: request.resourceKind,
        title: request.title,
        ...(request.summary ? { summary: request.summary } : {}),
      });
      onDone({
        status: "bound",
        projectId: target.id,
        projectTitle: target.title,
        linkId: link.id,
      });
    } catch (err) {
      if (alive.current) {
        setError((err as Error).message || "关联项目失败，请重试。");
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function createAndBind(event: FormEvent) {
    event.preventDefault();
    const title = creatingTitle.trim();
    if (!title || busy || !client.online) return;
    setBusy(true);
    setError("");
    try {
      const receipt = await client.execute({
        type: "create-project",
        title,
      });
      const link = await client.upsertProjectAppLink({
        commandId: crypto.randomUUID(),
        linkId: crypto.randomUUID(),
        projectId: receipt.entityId,
        appId: request.appId,
        ...(request.instanceId ? { instanceId: request.instanceId } : {}),
        resourceId: request.resourceId,
        resourceKind: request.resourceKind,
        title: request.title,
        ...(request.summary ? { summary: request.summary } : {}),
      });
      onDone({
        status: "bound",
        projectId: receipt.entityId,
        projectTitle: title,
        linkId: link.id,
      });
    } catch (err) {
      if (alive.current) {
        setError((err as Error).message || "创建并关联项目失败。");
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function unbindCurrent() {
    if (!request.currentProjectId || busy || !client.online) return;
    setBusy(true);
    setError("");
    try {
      const links = await client.listProjectAppLinks(request.currentProjectId);
      const match = links.find(
        (item) =>
          item.appId === request.appId &&
          item.resourceId === request.resourceId,
      );
      if (match) {
        await client.removeProjectAppLink({
          commandId: crypto.randomUUID(),
          projectId: request.currentProjectId,
          linkId: match.id,
        });
      }
      onDone({ status: "unbound" });
    } catch (err) {
      if (alive.current) {
        setError((err as Error).message || "取消关联失败。");
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <Dialog
      className="project-association-dialog"
      busy={busy}
      onClose={() => onDone({ status: "cancelled" })}
      aria-label="关联到项目"
      size="md"
    >
      <DialogHeader>
        <DialogTitle>关联到项目</DialogTitle>
        <DialogClose
          aria-label="关闭"
          disabled={busy}
          onClick={() => onDone({ status: "cancelled" })}
        />
      </DialogHeader>
      <DialogBody className="gap-3">
        <p className="text-sm text-muted-foreground">
          将「{request.title}」关联到一个项目后，在项目主页的「概览」和「资料」中即可随时打开它。
        </p>

        <Field>
          查找已有项目
          <Input
            autoFocus
            aria-label="搜索目标项目"
            placeholder="输入项目名称筛选…"
            value={query}
            disabled={busy}
            onChange={(event) => setQuery(event.target.value)}
          />
        </Field>

        {activeProjects.length > 0 ? (
          <div
            className="project-association-list"
            role="list"
            aria-label="可选项目列表"
          >
            {activeProjects.map((project) => {
              const isCurrent = request.currentProjectId === project.id;
              return (
                <Button
                  key={project.id}
                  type="button"
                  variant={isCurrent ? "secondary" : "ghost"}
                  className="project-association-row justify-between"
                  disabled={busy}
                  onClick={() => void bindToProject(project)}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <Folder className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{project.title}</span>
                  </span>
                  {isCurrent ? (
                    <Badge variant="default" className="gap-1">
                      <Check className="w-3 h-3" aria-hidden="true" />
                      当前已关联
                    </Badge>
                  ) : null}
                </Button>
              );
            })}
          </div>
        ) : (
          <EmptyState
            title={query.trim() ? "没有找到匹配的项目" : "还没有可用项目"}
            description="你可以在下方直接创建一个新项目并完成关联。"
          />
        )}

        <form className="flex items-center gap-2 pt-1" onSubmit={createAndBind}>
          <Input
            className="flex-1 min-w-0"
            aria-label="新项目名称"
            placeholder="或直接新建一个项目并关联…"
            maxLength={180}
            value={creatingTitle}
            disabled={busy}
            onChange={(event) => setCreatingTitle(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            className="shrink-0"
            disabled={busy || !creatingTitle.trim()}
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>新建并关联</span>
          </Button>
        </form>

        {error && <FieldError>{error}</FieldError>}
      </DialogBody>
      <DialogFooter>
        {request.currentProjectId && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => void unbindCurrent()}
          >
            <Unlink className="w-3.5 h-3.5" aria-hidden="true" />
            <span>取消关联</span>
          </Button>
        )}
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => onDone({ status: "cancelled" })}
        >
          关闭
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
