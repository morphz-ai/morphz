import { useEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  MessageCircle,
  Pencil,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { ProjectMenu, type ProjectAction } from "./ProjectManagement.js";
import type { Project } from "../../../packages/core/src/projects.js";
import {
  discussionId,
  type Discussion,
} from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { ComposerOptions, type ComposerOption } from "./ComposerOptions.js";
import { Button, Input } from "./components/ui/index.js";
import { useCopyReference } from "./resource-actions.js";
import { t, useLocale } from "./i18n/index.js";

/** Project-local conversations live next to the project they belong to. */
export function ProjectConversations({
  client,
  projectId,
  title: projectTitle,
  active,
  selectedId,
  onOpen,
  onSelect,
  onCreate,
  defaultConversationId,
  startedIds,
  drafts,
  onManage,
  onDiscardDraft,
  discardedDrafts,
  onRestoreDraft,
  extraMenuOptions,
}: {
  client: WorkspaceClient;
  projectId: string;
  title: string;
  active: boolean;
  selectedId: string;
  onOpen: () => void;
  onSelect: (id: string) => void;
  onCreate: (title: string) => Promise<void>;
  defaultConversationId: string;
  startedIds: Set<string>;
  drafts: { id: string; title: string }[];
  onManage: (project: Project, action: ProjectAction) => void;
  onDiscardDraft: (id: string) => void;
  discardedDrafts: { id: string; title: string }[];
  onRestoreDraft: (id: string) => void;
  extraMenuOptions?: ComposerOption[];
}) {
  const [expanded, setExpanded] = useState(active);
  useLocale();
  const copy = useCopyReference();
  const [archived, setArchived] = useState(false);
  const [showDiscarded, setShowDiscarded] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const state = client.boot!.workspace;
  // The project row is the default conversation entry. Legacy default records
  // stay in the store for history/routing, but are never extra sidebar children.
  // Filter by identity, not title: a user may name a Session "持续对话".
  const conversations = state.conversations.filter(
    (c) =>
      c.projectId === projectId &&
      c.id !== projectId &&
      c.id !== defaultConversationId &&
      startedIds.has(c.id),
  );
  const hasNamed =
    conversations.length > 0 || drafts.length > 0 || discardedDrafts.length > 0;
  const defaultSelected = active && selectedId === defaultConversationId;
  const ProjectFolder = active ? FolderOpen : Folder;
  const archivedCount = conversations.filter((c) => c.archivedAt).length;
  useEffect(() => {
    if (active) setExpanded(true);
  }, [active, selectedId]);
  function focusChoice(id: string) {
    requestAnimationFrame(() =>
      root.current
        ?.querySelector<HTMLButtonElement>(
          '[data-conversation-id="' + id + '"] .conversation-choice',
        )
        ?.focus(),
    );
  }
  async function create() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      let ordinal = conversations.length + 1;
      while (
        conversations.some(
          (c) => c.title === t("projects.conversations.defaultTitle", { ordinal }),
        )
      )
        ordinal++;
      await onCreate(t("projects.conversations.defaultTitle", { ordinal }));
      setExpanded(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function update(
    c: Discussion,
    change: { title?: string; archived?: boolean },
  ) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await client.execute({
        type: "update-conversation",
        conversationId: c.id,
        expectedRevision: c.revision,
        ...change,
      });
      setEditing(null);
      if (change.archived)
        requestAnimationFrame(() =>
          root.current
            ?.querySelector<HTMLButtonElement>(".project-archived-toggle")
            ?.focus(),
        );
      else focusChoice(c.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <div
      ref={root}
      className="sidebar-project"
      data-project-id={projectId}
      data-active={active}
      aria-label={t("projects.conversations.groupAriaLabel", {
        title: projectTitle,
      })}
      role="group"
    >
      <div className="sidebar-project-heading" data-active={defaultSelected}>
        <Button
          unstyled
          className="project-link"
          aria-label={projectTitle}
          aria-current={defaultSelected ? "true" : undefined}
          onClick={() => {
            setExpanded(true);
            onOpen();
          }}
          title={projectTitle}
        >
          <ProjectFolder
            data-folder-state={active ? "open" : "closed"}
            aria-hidden="true"
            focusable="false"
          />
          <span>{projectTitle}</span>
        </Button>
        {hasNamed && (
          <Button
            unstyled
            className="project-disclosure icon-button"
            aria-label={
              expanded
                ? t("projects.conversations.collapseAriaLabel", {
                    title: projectTitle,
                  })
                : t("projects.conversations.expandAriaLabel", {
                    title: projectTitle,
                  })
            }
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronRight />
          </Button>
        )}
        <Button
          unstyled
          className="project-new-conversation icon-button"
          aria-label={t("projects.conversations.newInProjectAriaLabel", {
            title: projectTitle,
          })}
          title={t("projects.conversations.newTitle")}
          disabled={busy}
          onClick={() => void create()}
        >
          <SquarePen />
        </Button>
        <ProjectMenu
          project={state.projects.find((p) => p.id === projectId)!}
          onAction={onManage}
          extraOptions={extraMenuOptions}
        />
      </div>
      {hasNamed && expanded && (
        <div className="project-conversation-list">
          {drafts.map((draft) => (
            <div
              key={draft.id}
              className="project-conversation-row"
              data-conversation-id={draft.id}
              data-draft="true"
              data-selected={active && draft.id === selectedId}
            >
              <Button
                unstyled
                className="conversation-choice"
                aria-label={t("projects.conversations.resumeDraftAriaLabel", {
                  title: draft.title,
                })}
                aria-current={
                  active && draft.id === selectedId ? "true" : undefined
                }
                onClick={() => onSelect(draft.id)}
              >
                <Pencil />
                <span>{draft.title}</span>
                <small>{t("projects.conversations.draftBadge")}</small>
              </Button>
              <ComposerOptions
                label={t("projects.conversations.draftActionsAriaLabel", {
                  title: draft.title,
                })}
                menuLabel={t("projects.conversations.draftActionsMenu")}
                below
                options={[
                  {
                    label: t("projects.conversations.discardDraftAriaLabel", {
                      title: draft.title,
                    }),
                    text: t("projects.conversations.discardDraft"),
                    icon: <Trash2 />,
                    destructive: true,
                    disabled: busy,
                    onSelect: () => onDiscardDraft(draft.id),
                  },
                ]}
              />
            </div>
          ))}
          {[false, true].map((archivedSection) => (
            <div
              key={String(archivedSection)}
              className={
                archivedSection ? "archived-conversation-group" : undefined
              }
            >
              {archivedSection && archivedCount > 0 && (
                <Button
                  unstyled
                  className="project-archived-toggle"
                  aria-expanded={archived}
                  onClick={() => setArchived(!archived)}
                >
                  {t("projects.conversations.archivedGroup", {
                    count: archivedCount,
                  })}
                </Button>
              )}
              {conversations
                .filter(
                  (c) =>
                    !!c.archivedAt === archivedSection &&
                    (!archivedSection || archived),
                )
                .map((c) => {
                  const running = client.boot!.runtime.deliveries.some(
                    (d) =>
                      ["queued", "sending", "running"].includes(d.state) &&
                      state.inputs.some(
                        (i) => i.id === d.inputId && discussionId(i) === c.id,
                      ),
                  );
                  return (
                    <div
                      key={c.id}
                      className="project-conversation-row"
                      data-conversation-id={c.id}
                      data-selected={active && c.id === selectedId}
                    >
                      {editing === c.id ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            const trimmed = title.trim();
                            if (!trimmed) return;
                            if (trimmed === c.title) {
                              setEditing(null);
                              focusChoice(c.id);
                              return;
                            }
                            void update(c, { title: trimmed });
                          }}
                          onKeyDown={(e) => {
                            if (
                              e.nativeEvent.isComposing ||
                              e.keyCode === 229
                            )
                              return;
                            if (e.key === "Escape") {
                              e.stopPropagation();
                              setEditing(null);
                              focusChoice(c.id);
                            }
                          }}
                        >
                          <Input
                            unstyled
                            autoFocus
                            aria-label={t("projects.conversations.nameAriaLabel")}
                            value={title}
                            maxLength={180}
                            onChange={(e) => setTitle(e.target.value)}
                          />
                          <Button
                            unstyled
                            type="submit"
                            aria-label={t("projects.conversations.saveNameAriaLabel")}
                            disabled={busy || !title.trim()}
                          >
                            <Check />
                          </Button>
                          <Button
                            unstyled
                            type="button"
                            className="icon-button"
                            aria-label={t("projects.conversations.cancelRename")}
                            title={t("projects.conversations.cancelRename")}
                            onClick={() => {
                              setEditing(null);
                              focusChoice(c.id);
                            }}
                          >
                            <X size={14} aria-hidden="true" />
                          </Button>
                        </form>
                      ) : (
                        <>
                          <Button
                            unstyled
                            className="conversation-choice"
                            aria-label={t(
                              "projects.conversations.openAriaLabel",
                              { title: c.title },
                            )}
                            title={c.title}
                            aria-current={
                              active && c.id === selectedId ? "true" : undefined
                            }
                            onClick={() => onSelect(c.id)}
                          >
                            <MessageCircle />
                            <span>{c.title}</span>
                            {running && (
                              <span
                                className="conversation-running"
                                role="img"
                                aria-label={t("projects.conversations.running")}
                                title={t("projects.conversations.running")}
                              />
                            )}
                            {c.archivedAt && (
                              <small>{t("projects.status.archived")}</small>
                            )}
                          </Button>
                          {c.id !== defaultConversationId && (
                            <ComposerOptions
                              label={t(
                                "projects.conversations.actionsAriaLabel",
                                { title: c.title },
                              )}
                              menuLabel={t(
                                "projects.conversations.optionsMenu",
                              )}
                              below
                              options={[
                                {
                                  label: t(
                                    "projects.conversations.renameAriaLabel",
                                    { title: c.title },
                                  ),
                                  text: t("projects.action.renameShort"),
                                  icon: <Pencil />,
                                  disabled: busy || !client.online,
                                  onSelect: () => {
                                    setEditing(c.id);
                                    setTitle(c.title);
                                  },
                                },
                                {
                                  label: c.archivedAt
                                    ? t(
                                        "projects.conversations.restoreAriaLabel",
                                        { title: c.title },
                                      )
                                    : t(
                                        "projects.conversations.archiveAriaLabel",
                                        { title: c.title },
                                      ),
                                  text: c.archivedAt
                                    ? t("projects.action.restoreShort")
                                    : t("projects.action.archiveShort"),
                                  icon: c.archivedAt ? (
                                    <ArchiveRestore />
                                  ) : (
                                    <Archive />
                                  ),
                                  disabled: busy || !client.online,
                                  onSelect: () =>
                                    void update(c, { archived: !c.archivedAt }),
                                },
                                copy({ kind: "conversation", projectId, id: c.id }),
                              ]}
                            />
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
            </div>
          ))}
          {discardedDrafts.length > 0 && (
            <div className="discarded-drafts">
              <Button
                unstyled
                className="project-archived-toggle"
                aria-expanded={showDiscarded}
                onClick={() => setShowDiscarded(!showDiscarded)}
              >
                {t("projects.conversations.discardedDraftsGroup", {
                  count: discardedDrafts.length,
                })}
              </Button>
              {showDiscarded &&
                discardedDrafts.map((d) => (
                  <Button
                    unstyled
                    key={d.id}
                    className="conversation-choice"
                    aria-label={t(
                      "projects.conversations.restoreDraftAriaLabel",
                      { title: d.title },
                    )}
                    onClick={() => onRestoreDraft(d.id)}
                  >
                    <ArchiveRestore />
                    <span>{d.title}</span>
                    <small>{t("projects.action.restoreShort")}</small>
                  </Button>
                ))}
            </div>
          )}
        </div>
      )}
      {error && (
        <p className="project-conversation-error" role="alert">
          <span>{error}</span>
          <Button
            unstyled
            type="button"
            className="icon-button"
            aria-label={t("projects.conversations.dismissError")}
            title={t("projects.conversations.dismissError")}
            onClick={() => setError("")}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </p>
      )}
    </div>
  );
}
