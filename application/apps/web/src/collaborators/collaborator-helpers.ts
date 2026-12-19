import type {
  CollaboratorContextSharing,
  CollaboratorProjectAccess,
  CollaboratorScope,
  CollaboratorUnfiledDocAccess,
  CollaboratorUnfiledTaskAccess,
  CollaboratorView,
  OwnerTokenScope,
} from "../../../../packages/core/src/collaborators.js";
import type { Project } from "../../../../packages/core/src/projects.js";
import { t } from "../i18n/index.js";

export type CollaboratorWorkbenchTab = "chat" | "tasks" | "settings";

/** Resolve which collaborator workbench tab should remain active after a partner selection change. */
export function resolveNextCollaboratorTab(params: {
  nextCollaboratorId: string | null;
  currentCollaboratorId: string | null;
  currentTab: CollaboratorWorkbenchTab;
  explicitTab?: CollaboratorWorkbenchTab;
}): CollaboratorWorkbenchTab {
  if (params.explicitTab) return params.explicitTab;
  if (
    params.nextCollaboratorId !== null &&
    params.currentCollaboratorId !== null
  ) {
    return params.currentTab;
  }
  return "chat";
}

export function isCollaboratorActantId(actantId: string): boolean {
  return actantId.startsWith("act_collab_");
}

export function isCollaboratorPrincipalId(principalId: string): boolean {
  return principalId.startsWith("collab_");
}

export function isCollaboratorConversationId(
  conversationId: string | null | undefined,
): boolean {
  return Boolean(conversationId && conversationId.startsWith("conv_collab_"));
}

export function isBuiltinMorphzAgent(actantId: string): boolean {
  return actantId === "morphz-agent";
}

export function isCollaboratorAssignableToProject(
  collab: CollaboratorView,
  project: Pick<Project, "id" | "kind"> | undefined,
): boolean {
  if (collab.status !== "active") return false;
  if (!collab.scopes.includes("tasks:read")) return false;
  if (collab.unfiledTaskAccess !== "none") return true;
  if (!project || project.kind === "inbox" || project.kind === "desk") {
    return false;
  }
  if (collab.projectAccess === "all") return true;
  if (collab.projectAccess === "selected") {
    return collab.projectIds.includes(project.id);
  }
  return false;
}

export type TaskAssigneeOption = {
  id: string;
  name: string;
  kind: "human" | "agent";
  isCollaborator: boolean;
  disabled?: boolean;
};

/** Build assignable task owners separated into workspace members and active
 * collaborators, preserving a revoked current assignee only as a disabled item. */
export function buildTaskAssigneeOptions(params: {
  actants: ReadonlyArray<{
    id: string;
    name: string;
    kind: "human" | "agent";
    principalId: string;
  }>;
  collaborators?: readonly CollaboratorView[];
  project:
    | (Pick<Project, "id" | "kind"> & { members: readonly string[] })
    | undefined;
  currentAssigneeId?: string;
  currentActantId?: string;
  restrictNonCollaboratorsToSelfAndBuiltinAgent?: boolean;
}): {
  members: TaskAssigneeOption[];
  collaborators: TaskAssigneeOption[];
} {
  const {
    actants,
    collaborators = [],
    project,
    currentAssigneeId,
    currentActantId,
    restrictNonCollaboratorsToSelfAndBuiltinAgent = false,
  } = params;

  const members: TaskAssigneeOption[] = [];
  for (const actor of actants) {
    if (isCollaboratorActantId(actor.id)) continue;
    const isCurrent = Boolean(currentAssigneeId && actor.id === currentAssigneeId);
    const inProject = !project || project.members.includes(actor.principalId);
    const allowed = restrictNonCollaboratorsToSelfAndBuiltinAgent
      ? isCurrent ||
        ((actor.id === currentActantId || isBuiltinMorphzAgent(actor.id)) &&
          inProject)
      : isCurrent || actor.id === currentActantId || inProject;
    if (!allowed) continue;
    members.push({
      id: actor.id,
      name: actor.name,
      kind: actor.kind,
      isCollaborator: false,
    });
  }

  const collaboratorOptions: TaskAssigneeOption[] = [];
  const seenCollabActants = new Set<string>();
  for (const collab of collaborators) {
    if (!isCollaboratorAssignableToProject(collab, project)) continue;
    if (seenCollabActants.has(collab.actantId)) continue;
    seenCollabActants.add(collab.actantId);
    collaboratorOptions.push({
      id: collab.actantId,
      name: collab.name,
      kind: collab.kind,
      isCollaborator: true,
    });
  }

  if (
    currentAssigneeId &&
    isCollaboratorActantId(currentAssigneeId) &&
    !seenCollabActants.has(currentAssigneeId)
  ) {
    const existing = actants.find((a) => a.id === currentAssigneeId);
    collaboratorOptions.push({
      id: currentAssigneeId,
      name: existing?.name ?? t("collaborators.assignee.revoked"),
      kind: existing?.kind ?? "agent",
      isCollaborator: true,
      disabled: true,
    });
  }

  return { members, collaborators: collaboratorOptions };
}

export function getCollaboratorScopeLabels(): Record<CollaboratorScope, string> {
  return {
    "tasks:read": t("collaborators.scope.tasksRead"),
    "tasks:comment": t("collaborators.scope.tasksComment"),
    "tasks:deliver": t("collaborators.scope.tasksDeliver"),
    "tasks:write": t("collaborators.scope.tasksWrite"),
    "docs:read": t("collaborators.scope.docsRead"),
    "docs:write": t("collaborators.scope.docsWrite"),
    "chat:send": t("collaborators.scope.chatSend"),
    "chat:read": t("collaborators.scope.chatRead"),
    "projects:read": t("collaborators.scope.projectsRead"),
  };
}

export function getOwnerTokenScopeLabels(): Record<OwnerTokenScope, string> {
  return {
    ...getCollaboratorScopeLabels(),
    "tasks:admin": t("collaborators.scope.tasksAdmin"),
    "collaborators:admin": t("collaborators.scope.collaboratorsAdmin"),
    "tokens:admin": t("collaborators.scope.tokensAdmin"),
  };
}

export function getUnfiledTaskAccessLabels(): Record<
  CollaboratorUnfiledTaskAccess,
  string
> {
  return {
    assigned: t("collaborators.access.unfiledTask.assigned"),
    all: t("collaborators.access.unfiledTask.all"),
    none: t("collaborators.access.unfiledTask.none"),
  };
}

export function getUnfiledDocAccessLabels(): Record<
  CollaboratorUnfiledDocAccess,
  string
> {
  return {
    linked: t("collaborators.access.unfiledDoc.linked"),
    read: t("collaborators.access.unfiledDoc.read"),
    write: t("collaborators.access.unfiledDoc.write"),
    none: t("collaborators.access.unfiledDoc.none"),
  };
}

export function getProjectAccessLabels(): Record<
  CollaboratorProjectAccess,
  string
> {
  return {
    none: t("collaborators.access.project.none"),
    selected: t("collaborators.access.project.selected"),
    all: t("collaborators.access.project.all"),
  };
}

export function getContextSharingLabels(): Record<
  CollaboratorContextSharing,
  string
> {
  return {
    shared: t("collaborators.access.context.shared"),
    isolated: t("collaborators.access.context.isolated"),
  };
}

export function summarizeCollaboratorAccess(collab: CollaboratorView): string {
  const parts: string[] = [];
  if (collab.unfiledTaskAccess === "assigned") {
    parts.push(t("collaborators.summary.assignedTasks"));
  } else if (collab.unfiledTaskAccess === "all") {
    parts.push(t("collaborators.summary.allUnfiledTasks"));
  }
  if (collab.projectAccess === "all") {
    parts.push(t("collaborators.summary.allProjects"));
  } else if (collab.projectAccess === "selected") {
    parts.push(
      t(
        collab.projectIds.length === 1
          ? "collaborators.summary.selectedProjectOne"
          : "collaborators.summary.selectedProjects",
        { count: collab.projectIds.length },
      ),
    );
  }
  if (collab.unfiledDocAccess === "write") {
    parts.push(t("collaborators.summary.docsWrite"));
  } else if (collab.unfiledDocAccess === "read") {
    parts.push(t("collaborators.summary.docsRead"));
  } else if (collab.unfiledDocAccess === "linked") {
    parts.push(t("collaborators.summary.docsLinked"));
  }
  if (collab.contextSharing === "isolated") {
    parts.push(t("collaborators.summary.isolatedMemory"));
  }
  return parts.join(" · ") || t("collaborators.summary.chatOnly");
}

export type CollaboratorPresetId =
  | "full-collab"
  | "focused"
  | "project-partner"
  | "readonly-advisor";

export type CollaboratorBoundaryDraft = {
  unfiledTaskAccess: CollaboratorUnfiledTaskAccess;
  unfiledDocAccess: CollaboratorUnfiledDocAccess;
  projectAccess: CollaboratorProjectAccess;
  contextSharing: CollaboratorContextSharing;
  scopes: readonly CollaboratorScope[];
};

export type CollaboratorPresetSpec = {
  id: CollaboratorPresetId;
  title: string;
  badge?: string;
  description: string;
  boundary: CollaboratorBoundaryDraft;
};

export function getCollaboratorPresets(): readonly CollaboratorPresetSpec[] {
  return [
    {
      id: "full-collab",
      title: t("collaborators.preset.fullCollab.title"),
      badge: t("collaborators.preset.fullCollab.badge"),
      description: t("collaborators.preset.fullCollab.description"),
      boundary: {
        unfiledTaskAccess: "all",
        unfiledDocAccess: "write",
        projectAccess: "all",
        contextSharing: "shared",
        scopes: [
          "tasks:read",
          "tasks:write",
          "tasks:comment",
          "tasks:deliver",
          "docs:read",
          "docs:write",
          "chat:send",
          "chat:read",
          "projects:read",
        ],
      },
    },
    {
      id: "focused",
      title: t("collaborators.preset.focused.title"),
      description: t("collaborators.preset.focused.description"),
      boundary: {
        unfiledTaskAccess: "assigned",
        unfiledDocAccess: "linked",
        projectAccess: "none",
        contextSharing: "shared",
        scopes: [
          "tasks:read",
          "tasks:comment",
          "tasks:deliver",
          "docs:read",
          "chat:send",
          "chat:read",
        ],
      },
    },
    {
      id: "project-partner",
      title: t("collaborators.preset.projectPartner.title"),
      description: t("collaborators.preset.projectPartner.description"),
      boundary: {
        unfiledTaskAccess: "assigned",
        unfiledDocAccess: "linked",
        projectAccess: "selected",
        contextSharing: "shared",
        scopes: [
          "tasks:read",
          "tasks:write",
          "tasks:comment",
          "tasks:deliver",
          "docs:read",
          "docs:write",
          "chat:send",
          "chat:read",
          "projects:read",
        ],
      },
    },
    {
      id: "readonly-advisor",
      title: t("collaborators.preset.readonlyAdvisor.title"),
      description: t("collaborators.preset.readonlyAdvisor.description"),
      boundary: {
        unfiledTaskAccess: "assigned",
        unfiledDocAccess: "read",
        projectAccess: "none",
        contextSharing: "shared",
        scopes: [
          "tasks:read",
          "tasks:comment",
          "docs:read",
          "chat:send",
          "chat:read",
          "projects:read",
        ],
      },
    },
  ];
}

function equalScopeSets(
  a: readonly CollaboratorScope[],
  b: readonly CollaboratorScope[],
): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((s) => setA.has(s));
}

export function buildAgentOnboardingPrompt(params: {
  partnerName: string;
  token: string;
  isDesktop: boolean;
  remoteOrigin: string;
}): string {
  const { partnerName, token, isDesktop, remoteOrigin } = params;
  const useRemote = !isDesktop && Boolean(remoteOrigin);
  const mcpEnv = useRemote
    ? t("collaborators.prompt.mcpEnvRemote", { remoteOrigin, token })
    : t("collaborators.prompt.mcpEnvLocal", { token });
  const cliLogin = useRemote
    ? `morphz login --url "${remoteOrigin}" --token "${token}"`
    : `morphz login --token "${token}"`;
  return t("collaborators.prompt.agentOnboarding", {
    partnerName,
    mcpEnv,
    cliLogin,
  });
}

export function buildAntigravityBridgeEnablePrompt(): string {
  return t("collaborators.prompt.antigravityBridgeEnable");
}

export function selectPartnerLocalTools<T extends { id: string; name: string }>(
  partner: Pick<CollaboratorView, "name" | "kind"> | null,
  installedTools: readonly T[],
  connectedTools: readonly T[],
): T[] {
  if (!partner) return [];
  const connectedIds = new Set(connectedTools.map((tool) => tool.id));
  const partnerNameKey = partner.name.trim().toLowerCase();
  return installedTools.filter(
    (tool) =>
      connectedIds.has(tool.id) ||
      (partner.kind === "agent" &&
        tool.name.trim().toLowerCase() === partnerNameKey),
  );
}

export function detectCollaboratorPreset(
  draft: CollaboratorBoundaryDraft,
): CollaboratorPresetId | "custom" {
  for (const preset of getCollaboratorPresets()) {
    const b = preset.boundary;
    if (
      draft.unfiledTaskAccess === b.unfiledTaskAccess &&
      draft.unfiledDocAccess === b.unfiledDocAccess &&
      draft.contextSharing === b.contextSharing &&
      equalScopeSets(draft.scopes, b.scopes) &&
      (preset.id === "project-partner"
        ? draft.projectAccess === "selected" || draft.projectAccess === "all"
        : draft.projectAccess === b.projectAccess)
    ) {
      return preset.id;
    }
  }
  return "custom";
}
