import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Folder } from "lucide-react";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import { contentOwnershipTitle } from "../../../../../packages/core/src/content.js";
import type { WorkspaceClient } from "../../client.js";
import { scopedStorage, draftKey } from "../../local-preferences.js";
import {
  emitStagedDraftChanged,
  STAGED_DRAFT_EXTERNAL_EVENT,
  type StagedDraftExternalDetail,
} from "../content/staged-drafts.js";
import {
  RichMarkdownEditor,
  type RichMarkdownEditorHandle,
} from "../content/RichMarkdownEditor.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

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
  useLocale();
  const [storage] = useState(() => scopedStorage());
  const draftFormId = useId();
  const alive = useRef(true);
  const richEditorRef = useRef<RichMarkdownEditorHandle>(null);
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
        emitStagedDraftChanged(projectId);
      } catch {
        setError(t("common_b.create.draftSaveFailed"));
      }
    }
  }, [title, markdown, resolvedProjectId, kind, draftId, storage]);

  useEffect(() => {
    if (kind !== "document" || typeof window === "undefined") return;
    const onExternal = (event: Event) => {
      const detail = (event as CustomEvent<StagedDraftExternalDetail>).detail;
      if (!detail || detail.draftId !== draftId) return;
      setTitle(detail.title);
      setMarkdown(detail.markdown);
    };
    window.addEventListener(STAGED_DRAFT_EXTERNAL_EVENT, onExternal);
    return () =>
      window.removeEventListener(STAGED_DRAFT_EXTERNAL_EVENT, onExternal);
  }, [kind, draftId]);
  async function submit(e?: FormEvent) {
    e?.preventDefault();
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
          emitStagedDraftChanged(projectId);
        } catch {
          /* Creation already succeeded; never repeat it on a local storage failure. */
        }
      }
      created?.(result.entityId, kind);
      if (alive.current) onCreated(result.entityId, kind, submitProjectId);
    } catch (e) {
      if (alive.current)
        setError(e instanceof Error ? e.message : t("common_b.create.failed"));
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  const currentProjectObj = eligibleProjects.find(
    (p) => p.id === resolvedProjectId,
  );
  const currentProjectTitle = currentProjectObj
    ? contentOwnershipTitle(currentProjectObj)
    : t("common_b.noProject");
  const charCount = useMemo(
    () => markdown.replace(/\s/g, "").length,
    [markdown],
  );
  if (kind === "document") {
    const draftToolbar = (
      <div className="draft-toolbar">
        <span className="draft-toolbar-meta">
          {charCount > 0
            ? t("common_b.create.draftSavedCount", { count: charCount })
            : t("common_b.create.localDraft")}
        </span>
        <span
          className="library-header-divider"
          role="separator"
          aria-orientation="vertical"
          aria-hidden="true"
        />
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2.5 text-[12px] text-ink-secondary hover:bg-hover hover:text-ink"
          disabled={busy}
          onClick={onClose}
        >
          {t("common_b.cancel")}
        </Button>
        <Button
          type="submit"
          form={draftFormId}
          variant="ghost"
          size="sm"
          className="library-header-primary-btn h-7 px-2.5 gap-1.5 text-[12px] font-medium rounded-[7px] text-ink border border-brand/25 [background:color-mix(in_oklab,var(--studio-accent)_12%,var(--studio-segment-active))] hover:[background:color-mix(in_oklab,var(--studio-accent)_18%,var(--studio-segment-active))] hover:border-brand/40 shadow-none"
          disabled={busy || !title.trim()}
          title={t("common_b.create.documentTitleAttr")}
        >
          <Check className="w-3.5 h-3.5 text-brand" aria-hidden="true" />
          <span>{busy ? t("common_b.saving") : t("common_b.create")}</span>
        </Button>
      </div>
    );
    return (
      <section
        className="document-draft"
        aria-label={t("common_b.create.editorAriaLabel")}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape" && !busy) {
            e.preventDefault();
            onClose();
            return;
          }
          if ((e.metaKey || e.ctrlKey) && (e.key === "Enter" || e.key === "s")) {
            e.preventDefault();
            void submit();
          }
        }}
      >
        {toolbarTarget ? createPortal(draftToolbar, toolbarTarget) : draftToolbar}
        <form
          id={draftFormId}
          className="draft-canvas-form"
          onSubmit={(e) => void submit(e)}
        >
          {eligibleProjects.length > 1 && (
            <div className="draft-context-row">
              <span
                className="library-select-pill"
                title={t("common_b.create.projectTitleAttr", {
                  title: currentProjectTitle,
                })}
              >
                <Folder className="library-select-icon" aria-hidden="true" />
                <span className="library-select-value" aria-hidden="true">
                  {currentProjectTitle}
                </span>
                <ChevronDown
                  className="library-select-chevron"
                  aria-hidden="true"
                />
                <Select
                  unstyled
                  className="library-select-native"
                  aria-label={t("common_b.create.projectSelectAriaLabel")}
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
              </span>
            </div>
          )}
          <Input
            unstyled
            autoFocus
            className="draft-title-input"
            aria-label={t("common_b.create.objectTitleAriaLabel")}
            placeholder={t("common_b.create.untitledDocument")}
            maxLength={180}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                richEditorRef.current?.focus();
              }
            }}
            required
          />
          {error && (
            <div role="alert" className="form-error">
              {error}
            </div>
          )}
          <RichMarkdownEditor
            ref={richEditorRef}
            value={markdown}
            onChange={setMarkdown}
            ariaLabel={t("common_b.create.documentBodyAriaLabel")}
          />
        </form>
      </section>
    );
  }
  const heading = (
    <DialogHeader className="items-center">
      <DialogTitle id="create-title">{t("common_b.create.newProject")}</DialogTitle>
      <DialogClose
        aria-label={t("common_b.create.closeDialogAriaLabel")}
        disabled={busy}
        onClick={onClose}
      />
    </DialogHeader>
  );
  const form = (
    <form className="flex flex-col gap-3" onSubmit={(e) => void submit(e)}>
      {heading}
      <label className="field">
        {t("common_b.create.projectNameLabel")}
        <Input
          aria-label={t("common_b.create.projectNameLabel")}
          placeholder={t("common_b.create.projectNamePlaceholder")}
          maxLength={180}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
        />
      </label>
      {error && (
        <div role="alert" className="form-error">
          {error}
        </div>
      )}
      <DialogFooter>
        <Button variant="secondary" onClick={onClose} disabled={busy}>
          {t("common_b.cancel")}
        </Button>
        <Button
          type="submit"
          variant="primary"
          className="primary"
          disabled={busy || !title.trim()}
        >
          {busy ? t("common_b.saving") : t("common_b.create")}
        </Button>
      </DialogFooter>
    </form>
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
