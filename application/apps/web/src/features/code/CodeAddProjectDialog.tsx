import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Folder, FolderPlus, Search, Trash2 } from "lucide-react";
import type { PickedDirectoryItem } from "../../desktop.js";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Field,
  FieldError,
  Input,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

export type CodeAvailableProject = {
  id: string;
  title: string;
  description?: string;
  contextMode?: "shared" | "isolated";
  createdAt?: string;
  updatedAt?: string;
};

type PickedBatch = {
  selectionId: string;
  items: PickedDirectoryItem[];
};

function formatShortDate(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${month}/${day}`;
}

export function CodeProjectPickerList({
  projects,
  workspaces,
  pinnedProjectIds = [],
  selectedId,
  disabled = false,
  onSelect,
  ariaLabel,
}: {
  projects: ReadonlyArray<CodeAvailableProject>;
  workspaces: CodeWorkspaceController["workspaces"];
  pinnedProjectIds?: readonly string[];
  selectedId: string;
  disabled?: boolean;
  onSelect: (project: CodeAvailableProject) => void;
  ariaLabel?: string;
}) {
  useLocale();
  const resolvedAriaLabel = ariaLabel ?? t("code.picker.ariaLabel");
  const [query, setQuery] = useState("");

  const codeWorkspaceById = useMemo(
    () =>
      new Map(
        workspaces
          .filter((w) => w.kind === "project")
          .map((w) => [w.projectId, w]),
      ),
    [workspaces],
  );
  const pinnedSet = useMemo(() => new Set(pinnedProjectIds), [pinnedProjectIds]);

  const uniqueProjects = useMemo(() => {
    const map = new Map<string, CodeAvailableProject>();
    for (const p of projects) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    return [...map.values()].sort((a, b) => {
      const aInCode = pinnedSet.has(a.id) ? 1 : 0;
      const bInCode = pinnedSet.has(b.id) ? 1 : 0;
      if (aInCode !== bInCode) return aInCode - bInCode;
      return 0;
    });
  }, [projects, pinnedSet]);

  const titleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of uniqueProjects) {
      const key = p.title.trim();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [uniqueProjects]);

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return uniqueProjects;
    return uniqueProjects.filter(
      (p) =>
        p.title.toLocaleLowerCase().includes(q) ||
        p.description?.toLocaleLowerCase().includes(q) ||
        p.id.toLocaleLowerCase().includes(q),
    );
  }, [uniqueProjects, query]);

  if (uniqueProjects.length === 0) {
    return (
      <EmptyState
        title={t("code.picker.emptyTitle")}
        description={t("code.picker.emptyDescription")}
      />
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="relative flex items-center">
        <Input
          className="!pl-8"
          aria-label={t("code.picker.searchAria")}
          placeholder={t("code.picker.searchPlaceholder")}
          value={query}
          disabled={disabled}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Search
          size={14}
          className="pointer-events-none absolute left-2.5 z-10 text-ink-secondary"
          aria-hidden="true"
        />
      </div>

      {filtered.length === 0 ? (
        <p className="px-1 py-2 text-[12px] text-ink-secondary">
          {t("code.picker.noMatch", { query: query.trim() })}
        </p>
      ) : (
        <div
          className="code-project-picker-list"
          role="listbox"
          aria-label={resolvedAriaLabel}
        >
          {filtered.map((project) => {
            const existingEntry = codeWorkspaceById.get(project.id);
            const isInCode = pinnedSet.has(project.id);
            const selected = selectedId === project.id;
            const duplicateTitle = (titleCounts.get(project.title.trim()) ?? 0) > 1;
            const dateText = formatShortDate(project.createdAt ?? project.updatedAt);
            const grantNames =
              existingEntry?.grants
                .map((g) => g.name)
                .join(t("code.common.listSeparator")) ?? "";
            const metaText = grantNames
              ? t("code.picker.dirMeta", { names: grantNames })
              : project.description?.trim()
                ? project.description.trim()
                : duplicateTitle
                  ? dateText
                    ? t("code.picker.createdMeta", {
                        date: dateText,
                        id: project.id.slice(-6),
                      })
                    : `#${project.id.slice(-6)}`
                  : "";
            return (
              <Button
                key={project.id}
                type="button"
                variant="ghost"
                role="option"
                aria-selected={selected}
                disabled={disabled}
                className={cn(
                  "code-project-picker-item",
                  selected && "is-selected",
                )}
                onClick={() => onSelect(project)}
              >
                <Folder size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                <div className="min-w-0 flex-1 text-left">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-ink">
                      {project.title}
                    </span>
                    {project.contextMode === "isolated" && (
                      <Badge variant="default" className="shrink-0 text-[11px]">
                        {t("code.picker.badgeIsolated")}
                      </Badge>
                    )}
                    {isInCode && (
                      <Badge variant="default" className="shrink-0 text-[11px]">
                        {t("code.picker.badgeInCode")}
                      </Badge>
                    )}
                    {existingEntry && (
                      <Badge variant="default" className="shrink-0 text-[11px]">
                        {t("code.picker.badgeGrants", {
                          count: existingEntry.grants.length,
                        })}
                      </Badge>
                    )}
                  </div>
                  {metaText && (
                    <p className="truncate text-[11px] text-ink-secondary">
                      {metaText}
                    </p>
                  )}
                </div>
                {selected && (
                  <Check size={14} className="shrink-0 text-ink" aria-hidden="true" />
                )}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function CodeAddProjectDialog({
  controller,
  availableProjects,
}: {
  controller: CodeWorkspaceController;
  availableProjects: ReadonlyArray<CodeAvailableProject>;
}) {
  useLocale();
  const [mode, setMode] = useState<"create" | "existing">("create");
  const [title, setTitle] = useState("");
  const [isolated, setIsolated] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [batches, setBatches] = useState<PickedBatch[]>([]);
  const [picking, setPicking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const batchesRef = useRef<PickedBatch[]>([]);
  batchesRef.current = batches;

  const pinnedSet = useMemo(
    () => new Set(controller.pinnedProjectIds),
    [controller.pinnedProjectIds],
  );

  const uniqueProjects = useMemo(() => {
    const map = new Map<string, CodeAvailableProject>();
    for (const p of availableProjects) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    return [...map.values()].sort((a, b) => {
      const aInCode = pinnedSet.has(a.id) ? 1 : 0;
      const bInCode = pinnedSet.has(b.id) ? 1 : 0;
      if (aInCode !== bInCode) return aInCode - bInCode;
      return 0;
    });
  }, [availableProjects, pinnedSet]);

  const pickedItems = useMemo(
    () => batches.flatMap((batch) => batch.items),
    [batches],
  );

  const hasMultiPick = Boolean(
    typeof window !== "undefined" &&
      window.morphzDesktop?.directories?.pick &&
      window.morphzDesktop?.directories?.commitSelection,
  );

  const wasOpenRef = useRef(false);
  useEffect(() => {
    const opening = controller.addProjectDialogOpen && !wasOpenRef.current;
    wasOpenRef.current = controller.addProjectDialogOpen;
    if (!opening) return;
    setMode(controller.addProjectDialogTab);
    setTitle("");
    setIsolated(false);
    setSelectedProjectId(uniqueProjects[0]?.id ?? "");
    setBatches([]);
    setPicking(false);
    setSubmitting(false);
    setError("");
  }, [controller.addProjectDialogOpen, controller.addProjectDialogTab, uniqueProjects]);

  useEffect(() => {
    if (controller.addProjectDialogOpen && !selectedProjectId && uniqueProjects[0]) {
      setSelectedProjectId(uniqueProjects[0].id);
    }
  }, [controller.addProjectDialogOpen, selectedProjectId, uniqueProjects]);

  function handleClose() {
    if (submitting) return;
    const ids = batchesRef.current.map((b) => b.selectionId);
    if (ids.length > 0) {
      void window.morphzDesktop?.directories?.discardSelection?.(ids);
    }
    setBatches([]);
    controller.closeAddProjectDialog();
  }

  async function handlePickDirectories() {
    const pick = window.morphzDesktop?.directories?.pick;
    if (!pick) return;
    setPicking(true);
    setError("");
    try {
      const batch = await pick();
      if (!batch || batch.items.length === 0) return;
      const existingPaths = new Set(
        batchesRef.current.flatMap((b) => b.items.map((item) => item.path)),
      );
      const freshItems = batch.items.filter((item) => !existingPaths.has(item.path));
      if (freshItems.length === 0) {
        void window.morphzDesktop?.directories?.discardSelection?.([batch.selectionId]);
        return;
      }
      setBatches((prev) => [
        ...prev,
        { selectionId: batch.selectionId, items: freshItems },
      ]);
      if (mode === "create" && !title.trim() && freshItems[0]) {
        setTitle(freshItems[0].name);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("code.addProject.errorPickLocalDir"),
      );
    } finally {
      setPicking(false);
    }
  }

  function removePickedItem(selectionId: string, itemId: string) {
    setBatches((prev) => {
      const next: PickedBatch[] = [];
      for (const batch of prev) {
        if (batch.selectionId !== selectionId) {
          next.push(batch);
          continue;
        }
        const remaining = batch.items.filter((item) => item.id !== itemId);
        if (remaining.length > 0) {
          next.push({ ...batch, items: remaining });
        } else {
          void window.morphzDesktop?.directories?.discardSelection?.([batch.selectionId]);
        }
      }
      return next;
    });
  }

  async function handleSubmit() {
    setSubmitting(true);
    setError("");
    const selections =
      mode === "create"
        ? batches
            .map((batch) => ({
              selectionId: batch.selectionId,
              itemIds: batch.items.map((item) => item.id),
            }))
            .filter((entry) => entry.itemIds.length > 0)
        : [];
    try {
      if (mode === "create") {
        await controller.addProjectToCode({
          mode: "create",
          title: title.trim(),
          contextMode: isolated ? "isolated" : "shared",
          selections,
        });
      } else {
        const target = uniqueProjects.find((p) => p.id === selectedProjectId);
        if (!target) {
          setError(t("code.addProject.errorSelectExisting"));
          return;
        }
        const unconsumedIds = batchesRef.current.map((b) => b.selectionId);
        if (unconsumedIds.length > 0) {
          void window.morphzDesktop?.directories?.discardSelection?.(unconsumedIds);
        }
        await controller.addProjectToCode({
          mode: "existing",
          projectId: target.id,
          projectTitle: target.title,
        });
      }
      setBatches([]);
      controller.closeAddProjectDialog();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("code.addProject.errorSubmit"),
      );
    } finally {
      setSubmitting(false);
    }
  }

  const selectedAlreadyInCode = Boolean(
    selectedProjectId && pinnedSet.has(selectedProjectId),
  );
  const submitDisabled =
    submitting ||
    picking ||
    (mode === "create" ? !title.trim() : !selectedProjectId);

  if (!controller.addProjectDialogOpen) return null;

  return (
    <Dialog
      open
      onClose={handleClose}
      busy={submitting}
      size="md"
      className="code-dialog"
      aria-label={t("code.common.addProjectToCode")}
    >
      <DialogHeader>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <DialogTitle>{t("code.common.addProjectToCode")}</DialogTitle>
          <DialogDescription className="code-dialog-description">
            {t("code.addProject.description")}
          </DialogDescription>
        </div>
        <DialogClose onClick={handleClose} disabled={submitting} />
      </DialogHeader>

      <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
        <div
          className="code-segmented-pair self-start"
          role="group"
          aria-label={t("code.addProject.modeAria")}
        >
          <Button
            variant={mode === "create" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={submitting}
            onClick={() => {
              setMode("create");
              setError("");
            }}
          >
            {t("code.common.newProject")}
          </Button>
          <Button
            variant={mode === "existing" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={submitting || uniqueProjects.length === 0}
            onClick={() => {
              setMode("existing");
              if (!selectedProjectId && uniqueProjects[0]) {
                setSelectedProjectId(uniqueProjects[0].id);
              }
              setError("");
            }}
          >
            {t("code.addProject.modeExisting")}
          </Button>
        </div>

        {mode === "create" ? (
          <>
            <Field>
              <span>{t("code.common.projectName")}</span>
              <Input
                autoFocus
                value={title}
                disabled={submitting}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("code.addProject.titlePlaceholder")}
                maxLength={180}
              />
            </Field>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-ink">
                  {t("code.addProject.workDirOptional")}
                  {pickedItems.length > 0 ? ` · ${pickedItems.length}` : ""}
                </span>
                {controller.canChooseDirectory && hasMultiPick && pickedItems.length > 0 && (
                  <Button
                    variant="secondary"
                    size="xs"
                    type="button"
                    disabled={picking || submitting}
                    onClick={() => void handlePickDirectories()}
                  >
                    <FolderPlus size={13} aria-hidden="true" />
                    <span>
                      {picking
                        ? t("code.common.choosing")
                        : t("code.addProject.continueAdding")}
                    </span>
                  </Button>
                )}
              </div>

              {controller.canChooseDirectory && hasMultiPick && (
                pickedItems.length === 0 ? (
                  <div className="code-dir-picker-empty">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium text-ink">
                        {t("code.addProject.chooseLocalDirTitle")}
                      </p>
                      <p className="text-[12px] text-ink-secondary">
                        {t("code.addProject.chooseLocalDirHint")}
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      size="xs"
                      type="button"
                      disabled={picking || submitting}
                      onClick={() => void handlePickDirectories()}
                    >
                      <FolderPlus size={13} aria-hidden="true" />
                      <span>
                        {picking
                          ? t("code.common.choosing")
                          : t("code.addProject.chooseDirEllipsis")}
                      </span>
                    </Button>
                  </div>
                ) : (
                  <ul
                    className="code-picked-dir-list"
                    aria-label={t("code.addProject.selectedDirsAria")}
                  >
                    {batches.flatMap((batch) =>
                      batch.items.map((item) => (
                        <li key={item.id} className="code-picked-dir-item">
                          <Folder size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-ink">
                              {item.name}
                            </span>
                            <p className="truncate font-mono text-[11px] text-ink-secondary" title={item.path}>
                              {item.path}
                            </p>
                          </div>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            type="button"
                            aria-label={t("code.addProject.removeDirAria", {
                              name: item.name,
                            })}
                            disabled={submitting}
                            onClick={() => removePickedItem(batch.selectionId, item.id)}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </Button>
                        </li>
                      )),
                    )}
                  </ul>
                )
              )}
            </div>

            <details className="project-advanced-options">
              <summary>{t("code.common.advancedOptions")}</summary>
              <div className="project-advanced-body">
                <label className="project-option-row">
                  <Checkbox
                    aria-label={t("code.common.isolatedContext")}
                    checked={isolated}
                    disabled={submitting}
                    onChange={(e) => setIsolated(e.target.checked)}
                  />
                  <span className="project-option-copy">
                    <strong>{t("code.common.isolatedContext")}</strong>
                    <small>{t("code.common.isolatedContextHint")}</small>
                  </span>
                </label>
              </div>
            </details>
          </>
        ) : (
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-ink">
              {t("code.picker.ariaLabel")}
            </span>
            <CodeProjectPickerList
              projects={uniqueProjects}
              workspaces={controller.workspaces}
              pinnedProjectIds={controller.pinnedProjectIds}
              selectedId={selectedProjectId}
              disabled={submitting}
              onSelect={(project) => setSelectedProjectId(project.id)}
              ariaLabel={t("code.picker.ariaLabel")}
            />
          </div>
        )}

        {error && <FieldError role="alert">{error}</FieldError>}
      </DialogBody>

      <DialogFooter>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          disabled={submitting}
          onClick={handleClose}
        >
          {t("code.common.cancel")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          type="button"
          disabled={submitDisabled}
          onClick={() => void handleSubmit()}
        >
          {submitting
            ? t("code.common.processing")
            : mode === "create"
              ? t("code.addProject.submitCreate")
              : selectedAlreadyInCode
                ? t("code.addProject.submitOpenExisting")
                : t("code.common.addProjectToCode")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
