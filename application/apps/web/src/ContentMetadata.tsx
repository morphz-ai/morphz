import { useEffect, useRef, useState } from "react";
import type { Workspace } from "../../../packages/core/src/model.js";
import { buildProjectOptionLabels } from "./project-option-labels.js";
import {
  listingKind,
  type CatalogContentEntry,
} from "./catalog-content-entries.js";
import type { WorkspaceClient } from "./client.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function ContentMetadata({
  entry,
  projects,
  client,
  mode,
  onClose,
  onSaved,
}: {
  entry: CatalogContentEntry;
  projects: Workspace["projects"];
  client: WorkspaceClient;
  mode: "rename" | "move";
  onClose: () => void;
  onSaved: (old: CatalogContentEntry, revision: number) => void;
}) {
  useLocale();
  // Keep the version captured at opening; never adopt a background edit silently.
  const [savedEntry] = useState(entry);
  const original = savedEntry.value;
  const [title, setTitle] = useState(original.title);
  const [projectId, setProjectId] = useState(original.projectId);
  const [newProjectTitle, setNewProjectTitle] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const projectLabels = buildProjectOptionLabels(projects);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const newProjectInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (mode !== "rename") return;
    requestAnimationFrame(() => renameInputRef.current?.select());
  }, [mode]);
  useEffect(() => {
    if (mode === "move" && projectId === "new") {
      requestAnimationFrame(() => newProjectInputRef.current?.focus());
    }
  }, [mode, projectId]);
  async function save() {
    setBusy(true);
    setError("");
    try {
      const catalogRevision =
        savedEntry.kind === "catalog"
          ? savedEntry.value.revision
          : savedEntry.value.catalogRevision;
      if (!catalogRevision)
        throw new Error(t("common.contentMetadata.catalogNotReady"));
      await client.execute({
        type: "organize-content",
        target: {
          kind:
            savedEntry.kind === "catalog"
              ? listingKind(savedEntry) === "script"
                ? "script"
                : "artifact"
              : savedEntry.kind,
          id:
            savedEntry.kind === "catalog" && listingKind(savedEntry) === "script"
              ? savedEntry.value.appObjectId
              : original.id,
        },
        expectedRevision: catalogRevision,
        changes:
          mode === "rename"
            ? { title: title.trim() }
            : projectId === "new"
              ? { newProjectTitle: newProjectTitle.trim() }
              : { projectId },
      });
      onSaved(savedEntry, catalogRevision + 1);
      onClose();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("common.contentMetadata.saveFailed"),
      );
    } finally {
      setBusy(false);
    }
  }
  const actions = (
    <DialogFooter>
      <Button
        variant="secondary"
        className="secondary-action"
        disabled={busy}
        onClick={onClose}
      >
        {t("common.contentMetadata.cancel")}
      </Button>
      <Button
        type="submit"
        variant="primary"
        className="primary"
        disabled={
          busy ||
          (mode === "rename"
            ? !title.trim() || title.trim() === original.title
            : projectId === original.projectId ||
              (projectId === "new" && !newProjectTitle.trim()))
        }
      >
        {busy
          ? t("common.contentMetadata.saving")
          : t("common.contentMetadata.save")}
      </Button>
    </DialogFooter>
  );
  return (
    <Dialog
      className="content-metadata-dialog"
      aria-label={
        mode === "rename"
          ? t("common.contentMetadata.renameAriaLabel")
          : t("common.contentMetadata.moveAriaLabel")
      }
      busy={busy}
      onClose={onClose}
      size="sm"
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <DialogHeader className="items-center">
          <DialogTitle>
            {mode === "rename"
              ? t("common.contentMetadata.renameTitle")
              : t("common.contentMetadata.moveTitle")}
          </DialogTitle>
          <DialogClose
            aria-label={t("common.contentMetadata.close")}
            disabled={busy}
            onClick={onClose}
          />
        </DialogHeader>
        {mode === "rename" ? (
          <label className="field">
            {t("common.contentMetadata.nameField")}
            <Input
              ref={renameInputRef}
              aria-label={t("common.contentMetadata.nameAriaLabel")}
              placeholder={t("common.contentMetadata.namePlaceholder")}
              value={title}
              maxLength={180}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
        ) : (
          <>
            <p className="content-move-title text-[13px] font-medium text-foreground">{original.title}</p>
            <label className="field">
              {t("common.contentMetadata.projectField")}
              <Select
                aria-label={t("common.contentMetadata.projectAriaLabel")}
                value={projectId}
                disabled={busy}
                onChange={(e) => setProjectId(e.target.value)}
              >
                {projects
                  .filter(
                    (p) =>
                      p.id === original.projectId ||
                      (!p.archivedAt &&
                        !p.deletedAt &&
                        ["project", "desk"].includes(p.kind ?? "project")),
                  )
                  .map((p) => (
                    <option value={p.id} key={p.id}>
                      {projectLabels.get(p.id) ?? p.title}
                    </option>
                  ))}
                <option value="new">
                  {t("common.contentMetadata.newProjectOption")}
                </option>
              </Select>
            </label>
            {projectId === "new" && (
              <label className="field">
                {t("common.contentMetadata.newProjectField")}
                <Input
                  ref={newProjectInputRef}
                  aria-label={t("common.contentMetadata.newProjectField")}
                  placeholder={t("common.contentMetadata.newProjectPlaceholder")}
                  value={newProjectTitle}
                  maxLength={180}
                  disabled={busy}
                  onChange={(e) => setNewProjectTitle(e.target.value)}
                />
              </label>
            )}
          </>
        )}
        {error && (
          <p className="form-error error" role="alert">
            {error}
          </p>
        )}
        {actions}
      </form>
    </Dialog>
  );
}
