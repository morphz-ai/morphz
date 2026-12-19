import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Check, Folder, Plus, Unlink } from "lucide-react";
import {
  projectStatus,
  type Project,
} from "../../../packages/core/src/projects.js";
import { spaceKind, type Workspace } from "../../../packages/core/src/model.js";
import type { BrowserResultMap } from "../../../packages/cognitive-app-sdk/src/browser-wire.js";
import type { WorkspaceClient } from "./client.js";
import { t, useLocale } from "./i18n/index.js";
import { compareLocaleStrings } from "./i18n/format.js";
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
  const locale = useLocale();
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
        .sort((a, b) => compareLocaleStrings(a.title, b.title, locale)),
    [state.projects, query, locale],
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
        setError((err as Error).message || t("projects.associate.bindError"));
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
        setError(
          (err as Error).message || t("projects.associate.createAndBindError"),
        );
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
        setError((err as Error).message || t("projects.associate.unbindError"));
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
      aria-label={t("projects.associate.title")}
      size="md"
    >
      <DialogHeader>
        <DialogTitle>{t("projects.associate.title")}</DialogTitle>
        <DialogClose
          aria-label={t("projects.close")}
          disabled={busy}
          onClick={() => onDone({ status: "cancelled" })}
        />
      </DialogHeader>
      <DialogBody className="gap-3">
        <p className="text-sm text-muted-foreground">
          {t("projects.associate.description", { title: request.title })}
        </p>

        <Field>
          {t("projects.associate.searchLabel")}
          <Input
            autoFocus
            aria-label={t("projects.associate.searchAriaLabel")}
            placeholder={t("projects.associate.searchPlaceholder")}
            value={query}
            disabled={busy}
            onChange={(event) => setQuery(event.target.value)}
          />
        </Field>

        {activeProjects.length > 0 ? (
          <div
            className="project-association-list"
            role="list"
            aria-label={t("projects.associate.listAriaLabel")}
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
                      {t("projects.associate.currentlyLinked")}
                    </Badge>
                  ) : null}
                </Button>
              );
            })}
          </div>
        ) : (
          <EmptyState
            title={
              query.trim()
                ? t("projects.associate.noMatch")
                : t("projects.associate.empty")
            }
            description={t("projects.associate.emptyHint")}
          />
        )}

        <form className="flex items-center gap-2 pt-1" onSubmit={createAndBind}>
          <Input
            className="flex-1 min-w-0"
            aria-label={t("projects.associate.newNameAriaLabel")}
            placeholder={t("projects.associate.newNamePlaceholder")}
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
            <span>{t("projects.associate.createAndBind")}</span>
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
            <span>{t("projects.associate.unbind")}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => onDone({ status: "cancelled" })}
        >
          {t("projects.close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
