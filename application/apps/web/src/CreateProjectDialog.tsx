import { useEffect, useRef, useState, type FormEvent } from "react";
import { FolderPlus } from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import { t, useLocale } from "./i18n/index.js";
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
  client: Pick<WorkspaceClient, "execute"> & {
    boot?: WorkspaceClient["boot"];
  };
  onClose: () => void;
  onCreated: (projectId: string, contextMode: "shared" | "isolated") => void;
  prepareCreated?: () => (id: string, kind: string) => void;
  onNotice?: (message: string) => void;
}) {
  useLocale();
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
    (client.boot ? Boolean(client.boot.capabilities.agentDirectories) : true) &&
    typeof window !== "undefined" &&
    Boolean(window.morphzDesktop?.directories);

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
            t("projects.create.directoryAuthFailed", {
              message: (dirError as Error).message,
            }),
          );
        }
      }
      created?.(result.entityId, "project");
      if (alive.current) onCreated(result.entityId, contextMode);
    } catch (err) {
      if (alive.current) {
        setError((err as Error).message || t("projects.create.error"));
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
      aria-label={t("projects.create.title")}
      size="sm"
    >
      <form className="flex flex-col gap-2 flex-1 min-h-0" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>{t("projects.create.title")}</DialogTitle>
          <DialogClose
            aria-label={t("projects.close")}
            disabled={busy}
            onClick={onClose}
          />
        </DialogHeader>
        <DialogBody className="gap-2">
          <Field>
            {t("projects.nameLabel")}
            <Input
              autoFocus
              aria-label={t("projects.nameLabel")}
              placeholder={t("projects.create.namePlaceholder")}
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
                ? t("projects.create.moreOptionsWithDir")
                : t("projects.create.moreOptions")}
            </summary>
            <div className="project-advanced-body">
              <Field>
                {t("projects.create.descriptionLabel")}
                <Textarea
                  aria-label={t("projects.create.descriptionLabel")}
                  placeholder={t("projects.create.descriptionPlaceholder")}
                  rows={3}
                  maxLength={4000}
                  value={description}
                  disabled={busy}
                  onChange={(event) => setDescription(event.target.value)}
                />
                <span className="text-xs text-muted-foreground">
                  {t("projects.create.descriptionHint")}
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
                      {t("projects.create.attachDirectoryLabel")}
                    </strong>
                    <small>{t("projects.create.attachDirectoryHint")}</small>
                  </span>
                </label>
              )}
              <label className="project-option-row">
                <Checkbox
                  aria-label={t("projects.create.isolatedLabel")}
                  checked={isolated}
                  disabled={busy}
                  onChange={(event) => setIsolated(event.target.checked)}
                />
                <span className="project-option-copy">
                  <strong>{t("projects.create.isolatedLabel")}</strong>
                  <small>{t("projects.create.isolatedHint")}</small>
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
            {t("projects.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="primary"
            disabled={busy || !title.trim()}
          >
            {busy ? t("projects.create.creating") : t("projects.create.submit")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
