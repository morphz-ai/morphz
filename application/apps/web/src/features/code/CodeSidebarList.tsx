import { useMemo, useState } from "react";
import {
  Folder,
  FolderPlus,
  Plus,
  X,
} from "lucide-react";
import type { CodeWorkspaceEntry } from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
import type { Project } from "../../../../../packages/core/src/projects.js";
import type { WorkspaceClient } from "../../client.js";
import type { ProjectAction } from "../../ProjectManagement.js";
import { ProjectConversations } from "../../ProjectConversations.js";
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
} from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import {
  CodeProjectPickerList,
  type CodeAvailableProject,
} from "./CodeAddProjectDialog.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

/**
 * Code left sidebar under `CODE_SIDEBAR_KEY` (`morphz.code@1.0.0`):
 * Mirrors the Projects sidebar (`ProjectConversations`) so each pinned project
 * exposes its shared default conversation + named project sessions while keeping
 * navigation inside Code. Worktree management stays internal to Agent & runtime.
 */
export function CodeSidebarList({
  controller,
  codeAppSelected,
  client,
  selectedConversationId,
  startedIds,
  conversationDrafts,
  discardedDrafts,
  hasConversationDraft,
  defaultDialogueId,
  teamAuthentication,
  availableProjects = [],
  onSelectWorkspace,
  onOpenProject,
  onSelectConversation,
  onCreateConversation,
  onManageProject,
  onDiscardDraft,
  onRestoreDraft,
}: {
  controller: CodeWorkspaceController;
  codeAppSelected: boolean;
  client: WorkspaceClient;
  selectedConversationId: string;
  startedIds: Set<string>;
  conversationDrafts: Readonly<
    Record<string, { id: string; projectId: string; title: string }>
  >;
  discardedDrafts: Readonly<
    Record<
      string,
      { conversation: { id: string; projectId: string; title: string } }
    >
  >;
  hasConversationDraft: (id: string) => boolean;
  defaultDialogueId?: string;
  teamAuthentication: boolean;
  availableProjects?: ReadonlyArray<CodeAvailableProject>;
  onSelectWorkspace: (grantId: string | null) => void;
  onOpenProject: (projectId: string) => void;
  onSelectConversation: (projectId: string, conversationId: string) => void;
  onCreateConversation: (projectId: string, title: string) => Promise<void>;
  onManageProject: (project: Project, action: ProjectAction) => void;
  onDiscardDraft: (id: string) => void;
  onRestoreDraft: (id: string) => void;
}) {
  const [promoteTarget, setPromoteTarget] = useState<CodeWorkspaceEntry | null>(
    null,
  );
  const [promoteMode, setPromoteMode] = useState<"create" | "bind">("create");
  const [promoteTitle, setPromoteTitle] = useState("");
  const [promoteProjectId, setPromoteProjectId] = useState("");
  const [promoteContextMode, setPromoteContextMode] = useState<
    "shared" | "isolated"
  >("shared");
  const [promoteSubmitting, setPromoteSubmitting] = useState(false);
  const [promoteError, setPromoteError] = useState("");

  const state = client.boot?.workspace;

  const fallbackEntries: CodeWorkspaceEntry[] = useMemo(() => {
    const workspaceByProjectId = new Map(
      controller.workspaces
        .filter((entry) => entry.kind === "project")
        .map((entry) => [entry.projectId, entry]),
    );
    const projectById = new Map(availableProjects.map((p) => [p.id, p]));
    const result: CodeWorkspaceEntry[] = [];
    const seenProjectIds = new Set<string>();

    for (const pinnedId of controller.pinnedProjectIds) {
      if (seenProjectIds.has(pinnedId)) continue;
      const meta = projectById.get(pinnedId);
      const ws = workspaceByProjectId.get(pinnedId);
      if (availableProjects.length > 0 && !meta) continue;
      if (!meta && !ws) continue;
      seenProjectIds.add(pinnedId);
      const grants =
        ws?.grants && ws.grants.length > 0
          ? ws.grants
          : pinnedId === controller.projectId && controller.grants.length > 0
            ? controller.grants.map((g) => ({
                grantId: g.grantId,
                name: g.name,
                path: g.path,
                scope: g.scope ?? "project",
                projectId: pinnedId,
                conversationId: controller.conversationId ?? pinnedId,
              }))
            : [];
      result.push({
        kind: "project",
        projectId: pinnedId,
        projectTitle: meta?.title ?? ws!.projectTitle,
        contextMode: meta?.contextMode ?? ws?.contextMode ?? "shared",
        conversationId: pinnedId,
        grants,
      });
    }

    const quickEntries = controller.workspaces.filter(
      (entry) => entry.kind === "quick",
    );
    if (quickEntries.length > 0) {
      result.push(...quickEntries);
    } else if (
      !controller.isProjectWorkspace &&
      controller.workspaces.length === 0 &&
      controller.grants.length > 0
    ) {
      result.push({
        kind: "quick",
        projectId: controller.projectId,
        projectTitle: controller.grants[0]!.name,
        contextMode: "shared",
        conversationId: controller.conversationId ?? controller.projectId,
        grants: controller.grants.map((g) => ({
          grantId: g.grantId,
          name: g.name,
          path: g.path,
          scope: g.scope ?? "project",
          projectId: controller.projectId,
          conversationId: controller.conversationId ?? null,
        })),
      });
    }
    return result;
  }, [
    controller.workspaces,
    controller.grants,
    controller.projectId,
    controller.conversationId,
    controller.isProjectWorkspace,
    controller.pinnedProjectIds,
    availableProjects,
  ]);

  if (!controller.supported) {
    return (
      <div
        className="sidebar-channel-list"
        role="region"
        aria-label="Code 工作区"
      >
        <p className="px-2 py-1 text-[12px] text-ink-secondary">
          当前连接节点暂不支持浏览本机目录。
        </p>
      </div>
    );
  }

  async function submitPromote() {
    if (!promoteTarget) return;
    const grant = promoteTarget.grants[0];
    if (!grant) return;
    setPromoteSubmitting(true);
    setPromoteError("");
    try {
      const res = await controller.promoteToProject({
        grantId: grant.grantId,
        mode: promoteMode,
        ...(promoteMode === "create"
          ? {
              title: promoteTitle.trim() || grant.name,
              contextMode: promoteContextMode,
            }
          : { projectId: promoteProjectId }),
      });
      setPromoteTarget(null);
      onSelectWorkspace(res.grantId);
    } catch (err) {
      setPromoteError(err instanceof Error ? err.message : "关联项目失败。");
    } finally {
      setPromoteSubmitting(false);
    }
  }

  return (
    <div
      className="sidebar-channel-list"
      role="region"
      aria-label="Code 工作区"
    >
      {fallbackEntries.map((entry) => {
        if (entry.kind === "project" && state) {
          const projectRecord = state.projects.find(
            (p) => p.id === entry.projectId && !p.deletedAt && !p.archivedAt,
          );
          if (!projectRecord) return null;
          const sharedDefault =
            !teamAuthentication && projectRecord.contextMode !== "isolated";
          const defaultConversationId = sharedDefault
            ? (defaultDialogueId ?? entry.projectId)
            : entry.projectId;
          const projectDrafts = [
            ...state.conversations.filter(
              (c) =>
                c.projectId === entry.projectId &&
                c.id !== entry.projectId &&
                !startedIds.has(c.id) &&
                hasConversationDraft(c.id),
            ),
            ...Object.values(conversationDrafts).filter(
              (c) =>
                c.projectId === entry.projectId &&
                !startedIds.has(c.id) &&
                hasConversationDraft(c.id),
            ),
          ];
          const projectDiscardedDrafts = Object.values(discardedDrafts)
            .filter((d) => d.conversation.projectId === entry.projectId)
            .map((d) => d.conversation);
          const extraMenuOptions = [
            ...(controller.canChooseDirectory
              ? [
                  {
                    label: `为 ${entry.projectTitle} 添加目录`,
                    text: "添加目录",
                    icon: <FolderPlus />,
                    disabled: controller.choosingDirectory,
                    onSelect: () =>
                      void controller.addProjectDirectory(entry.projectId),
                  },
                ]
              : []),
            {
              label: `从 Code 移除 ${entry.projectTitle}`,
              text: "从 Code 移除",
              icon: <X />,
              onSelect: () =>
                controller.removeCodeProject(
                  entry.projectId,
                  entry.projectTitle,
                ),
            },
          ];

          return (
            <ProjectConversations
              key={entry.projectId}
              client={client}
              projectId={entry.projectId}
              title={projectRecord.title}
              active={codeAppSelected && entry.projectId === controller.projectId}
              selectedId={selectedConversationId}
              startedIds={startedIds}
              drafts={projectDrafts}
              defaultConversationId={defaultConversationId}
              onOpen={() => onOpenProject(entry.projectId)}
              onSelect={(convId) => onSelectConversation(entry.projectId, convId)}
              onCreate={(title) => onCreateConversation(entry.projectId, title)}
              onManage={onManageProject}
              onDiscardDraft={onDiscardDraft}
              discardedDrafts={projectDiscardedDrafts}
              onRestoreDraft={onRestoreDraft}
              extraMenuOptions={extraMenuOptions}
            />
          );
        }

        const primaryGrant = entry.grants[0];
        const isEntryScope =
          entry.projectId === controller.projectId &&
          (entry.grants.length === 0 ||
            entry.grants.some((g) => g.grantId === controller.selectedGrantId));

        return (
          <div
            key={`${entry.kind}:${entry.projectId}:${primaryGrant?.grantId ?? "empty"}`}
            className="code-sidebar-group"
          >
            <div className="code-sidebar-item-row">
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={cn(
                  "sidebar-channel-item h-auto min-h-8 flex-1 min-w-0 justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[13px] font-normal text-ink-secondary hover:bg-hover hover:text-ink",
                  codeAppSelected &&
                    isEntryScope &&
                    "bg-[var(--nav-selected)] font-medium text-ink [box-shadow:var(--nav-selected-outline)] hover:bg-[var(--nav-selected)]",
                )}
                onClick={() => {
                  controller.selectWorkspace(entry, primaryGrant?.grantId);
                  onSelectWorkspace(primaryGrant?.grantId ?? null);
                }}
                title={primaryGrant?.path ?? entry.projectTitle}
              >
                <Folder size={14} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {entry.projectTitle}
                </span>
              </Button>
              {primaryGrant && (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  title="关联到项目"
                  onClick={() => {
                    setPromoteTarget(entry);
                    setPromoteMode("create");
                    setPromoteTitle(primaryGrant.name);
                    setPromoteProjectId(availableProjects[0]?.id ?? "");
                    setPromoteContextMode("shared");
                    setPromoteError("");
                  }}
                >
                  <FolderPlus size={13} aria-hidden="true" />
                  <span>关联</span>
                </Button>
              )}
            </div>
          </div>
        );
      })}

      <Button
        variant="ghost"
        size="sm"
        type="button"
        disabled={controller.choosingDirectory}
        className="h-auto min-h-8 w-full justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[12px] font-normal text-ink-secondary hover:bg-hover hover:text-ink"
        onClick={() => controller.openAddProjectDialog("create")}
      >
        <Plus size={14} className="shrink-0" aria-hidden="true" />
        <span className="truncate">添加项目</span>
      </Button>

      <Dialog
        open={Boolean(promoteTarget)}
        onClose={() => setPromoteTarget(null)}
        busy={promoteSubmitting}
        size="sm"
        className="code-dialog"
        aria-label="关联目录到项目"
      >
        <DialogHeader>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle>关联到项目</DialogTitle>
            <DialogDescription className="code-dialog-description">
              将本机目录升级为独立编程项目或并入已有项目，以便长期保留对话历史与工作区状态。
            </DialogDescription>
          </div>
          <DialogClose
            onClick={() => setPromoteTarget(null)}
            disabled={promoteSubmitting}
          />
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
          <div className="flex gap-2">
            <Button
              variant={promoteMode === "create" ? "secondary" : "ghost"}
              size="xs"
              type="button"
              onClick={() => setPromoteMode("create")}
            >
              新建项目
            </Button>
            <Button
              variant={promoteMode === "bind" ? "secondary" : "ghost"}
              size="xs"
              type="button"
              disabled={availableProjects.length === 0}
              onClick={() => setPromoteMode("bind")}
            >
              绑定已有项目
            </Button>
          </div>

          {promoteMode === "create" ? (
            <>
              <Field>
                <span>项目名称</span>
                <Input
                  value={promoteTitle}
                  onChange={(e) => setPromoteTitle(e.target.value)}
                  placeholder="输入项目名称"
                />
              </Field>
              <details className="project-advanced-options">
                <summary>高级选项</summary>
                <div className="project-advanced-body">
                  <label className="project-option-row">
                    <Checkbox
                      aria-label="使用独立上下文"
                      checked={promoteContextMode === "isolated"}
                      disabled={promoteSubmitting}
                      onChange={(e) =>
                        setPromoteContextMode(
                          e.target.checked ? "isolated" : "shared",
                        )
                      }
                    />
                    <span className="project-option-copy">
                      <strong>使用独立上下文</strong>
                      <small>
                        默认与主对话共享上下文；仅在需要隔离记忆与版本线时开启。
                      </small>
                    </span>
                  </label>
                </div>
              </details>
            </>
          ) : (
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-ink">目标项目</span>
              <CodeProjectPickerList
                projects={availableProjects}
                workspaces={controller.workspaces}
                selectedId={promoteProjectId}
                disabled={promoteSubmitting}
                onSelect={(project) => setPromoteProjectId(project.id)}
                ariaLabel="选择目标项目"
              />
            </div>
          )}
          {promoteError && <FieldError role="alert">{promoteError}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={promoteSubmitting}
            onClick={() => setPromoteTarget(null)}
          >
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="button"
            disabled={
              promoteSubmitting ||
              (promoteMode === "bind" && !promoteProjectId)
            }
            onClick={() => void submitPromote()}
          >
            {promoteSubmitting ? "处理中…" : "确认关联"}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
