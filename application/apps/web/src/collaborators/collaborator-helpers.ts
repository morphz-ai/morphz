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
      name: existing?.name ?? "已撤销协作者",
      kind: existing?.kind ?? "agent",
      isCollaborator: true,
      disabled: true,
    });
  }

  return { members, collaborators: collaboratorOptions };
}

export const collaboratorScopeLabels: Record<CollaboratorScope, string> = {
  "tasks:read": "查看事项",
  "tasks:comment": "评论事项",
  "tasks:deliver": "交付事项",
  "tasks:write": "编辑事项",
  "docs:read": "查看资料",
  "docs:write": "编辑资料",
  "chat:send": "发送消息",
  "chat:read": "查看对话",
  "projects:read": "查看项目",
};

export const ownerTokenScopeLabels: Record<OwnerTokenScope, string> = {
  ...collaboratorScopeLabels,
  "tasks:admin": "验收事项",
  "collaborators:admin": "管理伙伴",
  "tokens:admin": "管理令牌",
};

export const unfiledTaskAccessLabels: Record<
  CollaboratorUnfiledTaskAccess,
  string
> = {
  assigned: "仅指派的事项",
  all: "全部未归类事项",
  none: "不开放",
};

export const unfiledDocAccessLabels: Record<
  CollaboratorUnfiledDocAccess,
  string
> = {
  linked: "仅事项关联资料",
  read: "只读未归类资料",
  write: "读写未归类资料",
  none: "不开放",
};

export const projectAccessLabels: Record<CollaboratorProjectAccess, string> = {
  none: "不开放",
  selected: "指定项目",
  all: "全部项目",
};

export const contextSharingLabels: Record<CollaboratorContextSharing, string> = {
  shared: "共享主记忆",
  isolated: "独立记忆",
};

export function summarizeCollaboratorAccess(collab: CollaboratorView): string {
  const parts: string[] = [];
  if (collab.unfiledTaskAccess === "assigned") {
    parts.push("指派事项");
  } else if (collab.unfiledTaskAccess === "all") {
    parts.push("全部未归类事项");
  }
  if (collab.projectAccess === "all") {
    parts.push("全部项目");
  } else if (collab.projectAccess === "selected") {
    parts.push(`${collab.projectIds.length} 个项目`);
  }
  if (collab.unfiledDocAccess === "write") {
    parts.push("读写资料");
  } else if (collab.unfiledDocAccess === "read") {
    parts.push("只读资料");
  } else if (collab.unfiledDocAccess === "linked") {
    parts.push("关联资料");
  }
  if (collab.contextSharing === "isolated") {
    parts.push("独立记忆");
  }
  return parts.join(" · ") || "仅对话";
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

export const COLLABORATOR_PRESETS: readonly CollaboratorPresetSpec[] = [
  {
    id: "full-collab",
    title: "自由协作",
    badge: "推荐",
    description:
      "查看所有项目、主动创建和跟进事项与资料，在共享上下文中自由协同。",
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
    title: "专注执行",
    description:
      "只查看指派事项与关联资料，在专属对话中沟通并交付。",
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
    title: "项目搭档",
    description:
      "读写指定项目中的事项与资料，深度协同推进。",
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
    title: "只读顾问",
    description:
      "查看资料与事项并参与讨论，不修改任何内容。",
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
    ? `环境变量 MORPHZ_URL="${remoteOrigin}" 和 MORPHZ_TOKEN="${token}"`
    : `环境变量 MORPHZ_TOKEN="${token}"`;
  const cliLogin = useRemote
    ? `morphz login --url "${remoteOrigin}" --token "${token}"`
    : `morphz login --token "${token}"`;
  return [
    `请将你自己接入我的 Morphz 工作空间，作为协作者「${partnerName}」与我的 Morphz 协作。`,
    "",
    "接入方式二选一即可，优先配置 MCP：",
    `1. MCP 服务配置：在你的 MCP 配置中添加 morphz 服务，命令为 morphz，参数为 ["mcp"]，${mcpEnv}。`,
    "2. 命令行登录：如果你支持直接执行终端命令，运行：",
    cliLogin,
    "",
    "接入完成后，请立即做两件事确认连通：",
    "1. 调用 morphz_whoami 或运行 morphz whoami 确认当前身份。",
    "2. 调用 morphz_tasks_list 查看指派给你的事项，并用 morphz_chat_send 向 Morphz 打个招呼。",
  ].join("\n");
}

export function buildAntigravityBridgeEnablePrompt(): string {
  return [
    "请帮我在 Antigravity 启用已安装的 Morphz Bridge Sidecar，使 Morphz 可以直接把协作消息发入 Antigravity 桌面端会话：",
    "",
    "1. 检查 ~/.gemini/config/sidecars/morphz-bridge/sidecar.json 是否存在；如果不存在，请提醒我先在 Morphz「协作」页面对 Antigravity 点击「接入」或「同步配置」。",
    "2. 获取我当前 Antigravity 项目的 ANTIGRAVITY_PROJECT_ID；若当前会话未关联项目，请先询问我想绑定到哪个项目。",
    "3. 读取 ~/.gemini/config/config.json，保留其中所有现有配置不变，仅在 sidecars 字段下合并启用：",
    '   "morphz-bridge": { "enabled": true, "projectId": "<ANTIGRAVITY_PROJECT_ID>" }',
    "4. 修改保存后告诉我需要重启一次 Antigravity App 以启动 Morphz Bridge，重启完成后回到 Morphz 即可看到「桌面端已桥接」状态。",
  ].join("\n");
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
  for (const preset of COLLABORATOR_PRESETS) {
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
