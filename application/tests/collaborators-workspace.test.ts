import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CollaboratorsWorkspace } from "../apps/web/src/features/collaborators/CollaboratorsWorkspace.js";
import {
  getCollaboratorPresets,
  buildAgentOnboardingPrompt,
  buildAntigravityBridgeEnablePrompt,
  buildTaskAssigneeOptions,
  detectCollaboratorPreset,
  isCollaboratorAssignableToProject,
  resolveNextCollaboratorTab,
  selectPartnerLocalTools,
} from "../apps/web/src/collaborators/collaborator-helpers.js";
import { TaskInspectorPanel } from "../apps/web/src/TaskInspectorPanel.js";
import { TaskFields } from "../apps/web/src/ArtifactEditor.js";
import { TaskProperties } from "../apps/web/src/TaskArrangement.js";
import { CreateTaskFromContentDialog } from "../apps/web/src/features/content/CreateTaskFromContentDialog.js";
import type { TaskArtifact } from "../apps/web/src/task-list.js";
import { deriveWorkSurface } from "../apps/web/src/host/work-surface.js";
import { exchangeVisibility } from "../apps/web/src/host/use-exchange-controller.js";
import { resendRecordedInput } from "../apps/web/src/host/resend-recorded-input.js";
import type { WorkspaceClient } from "../apps/web/src/client.js";
import { collaboratorsApplication } from "../packages/core/src/applications.js";
import {
  inputApplicationSchema,
  stateSchema,
  type RecordedInput,
  type Workspace,
} from "../packages/core/src/model.js";
import {
  collaboratorInputFormat,
  workInputRequest,
} from "../packages/application/src/session-io.js";

test("dialogs.css field width rule excludes checkbox, radio, and range inputs", () => {
  const dialogsCss = readFileSync(
    resolve("apps/web/src/styles/dialogs.css"),
    "utf8",
  );
  assert.match(
    dialogsCss,
    /\.app\s+\.field\s+:is\(\s*input:not\(\[type="checkbox"\],\s*\[type="radio"\],\s*\[type="range"\]\)/,
  );
});

test("human-language boundary presets detect focused, project-partner, readonly-advisor and custom accurately", () => {
  const presets = getCollaboratorPresets();
  for (const preset of presets) {
    assert.equal(detectCollaboratorPreset(preset.boundary), preset.id);
  }
  assert.equal(
    detectCollaboratorPreset({
      ...presets[0]!.boundary,
      contextSharing: "isolated",
    }),
    "custom",
  );
});

test("SettingsDialog no longer contains collaborators tab and CollaboratorsWorkspace renders product workbench", () => {
  const settingsSource = readFileSync(
    resolve("apps/web/src/SettingsDialog.tsx"),
    "utf8",
  );
  assert.equal(settingsSource.includes("SettingsCollaboratorsSection"), false);
  assert.equal(settingsSource.includes('"collaborators"'), false);

  assert.equal(collaboratorsApplication.id, "morphz.collaborators");
  assert.equal(collaboratorsApplication.title, "协作");
  assert.equal(collaboratorsApplication.ui.type, "builtin");
  if (collaboratorsApplication.ui.type === "builtin") {
    assert.equal(collaboratorsApplication.ui.view, "collaborators");
  }

  const fakeClient = {
    online: false,
    boot: {
      centerId: "center-1",
      principalId: "owner-1",
      workspace: { projects: [] },
    },
    refreshCollaborators: async () => {},
  } as unknown as WorkspaceClient;

  const markup = renderToStaticMarkup(
    createElement(CollaboratorsWorkspace, {
      client: fakeClient,
      active: false,
      onOpenConversation() {},
    }),
  );
  assert.match(markup, /class="collab-workspace"/);
  assert.match(markup, /0 位伙伴/);
  assert.match(markup, /个人令牌/);
  assert.match(markup, /添加伙伴/);
  // Secondary rail and admin tabs should no longer exist
  assert.doesNotMatch(markup, /class="collab-rail"/);
  assert.doesNotMatch(markup, /令牌与接入 \(/);

  const partnerClient = {
    online: false,
    boot: {
      centerId: "center-1",
      principalId: "owner-1",
      workspace: { projects: [] },
    },
    collaborators: [
      {
        id: "collab-1",
        workspaceId: "ws-1",
        principalId: "collab_1",
        actantId: "act_collab_1",
        name: "Codex",
        kind: "agent",
        role: "开发",
        status: "active",
        conversationId: "conv_collab_1",
        unfiledTaskAccess: "assigned",
        unfiledDocAccess: "linked",
        projectAccess: "none",
        projectIds: [],
        scopes: ["tasks:read", "chat:read", "chat:send"],
        contextSharing: "shared",
        createdByPrincipalId: "owner-1",
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
        revokedAt: null,
      },
    ],
    refreshCollaborators: async () => {},
  } as unknown as WorkspaceClient;

  const partnerMarkup = renderToStaticMarkup(
    createElement(CollaboratorsWorkspace, {
      client: partnerClient,
      active: false,
      selectedCollaboratorId: "collab-1",
      activeTab: "chat",
    }),
  );
  assert.match(partnerMarkup, /Codex/);
  assert.match(partnerMarkup, /开发/);
  assert.match(partnerMarkup, />对话</);
  assert.match(partnerMarkup, />事项</);
  assert.match(partnerMarkup, />设置</);
  assert.match(partnerMarkup, /class="collab-conversation-shell"/);
  assert.doesNotMatch(partnerMarkup, /data-observation="true"/);
  assert.doesNotMatch(partnerMarkup, /Codex 与 Morphz 的交流记录/);
});

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

test("collaborator UI copy avoids parenthetical explanations and internal developer jargon", () => {
  const files = [
    "apps/web/src/features/collaborators/CollaboratorsWorkspace.tsx",
    "apps/web/src/features/collaborators/CollaboratorConversationView.tsx",
    "apps/web/src/collaborators/collaborator-helpers.ts",
    "apps/web/src/collaborators/CollaboratorsSidebarList.tsx",
    "apps/desktop/local-agent-integrations.cjs",
  ];
  const forbiddenPatterns = [
    /（/,
    /S_collab/,
    /Actant ID/,
    /stdio JSON/,
    /主人身份/,
    /个人 PAT/,
    /外部 Agent/,
    /外部协作成员/,
    /细粒度接口权限/,
    /接口操作权限/,
    /无项目工作台/,
    /有效期至/,
    /（协作者）/,
  ];

  for (const rel of files) {
    const clean = stripComments(readFileSync(resolve(rel), "utf8"));
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(
        clean,
        pattern,
        `${rel} still contains forbidden copy matching ${pattern}`,
      );
    }
  }

  const workspaceSource = readFileSync(
    resolve("apps/web/src/features/collaborators/CollaboratorsWorkspace.tsx"),
    "utf8",
  );
  const messagesSource = readFileSync(
    resolve("apps/web/src/i18n/messages/zh/collaborators.ts"),
    "utf8",
  );
  assert.doesNotMatch(workspaceSource, /<span>人类<\/span>/);
  assert.match(workspaceSource, /t\("collaborators\.secret\.promptHeading"\)/);
  assert.match(workspaceSource, /t\("collaborators\.secret\.advancedOptions"\)/);
  assert.match(messagesSource, /发给智能体的提示词/);
  assert.match(messagesSource, /高级选项/);
});

test("buildAgentOnboardingPrompt generates copyable desktop and remote onboarding instructions", () => {
  const desktopPrompt = buildAgentOnboardingPrompt({
    partnerName: "Codex",
    token: "mz_col_test_123",
    isDesktop: true,
    remoteOrigin: "",
  });
  assert.match(desktopPrompt, /Codex/);
  assert.match(desktopPrompt, /mz_col_test_123/);
  assert.match(desktopPrompt, /morphz login --token "mz_col_test_123"/);
  assert.match(desktopPrompt, /morphz_whoami/);
  assert.match(desktopPrompt, /morphz_tasks_list/);
  assert.match(desktopPrompt, /morphz_chat_send/);
  assert.doesNotMatch(desktopPrompt, /（/);

  const remotePrompt = buildAgentOnboardingPrompt({
    partnerName: "Claude Code",
    token: "mz_col_remote_456",
    isDesktop: false,
    remoteOrigin: "https://morphz.example",
  });
  assert.match(remotePrompt, /MORPHZ_URL="https:\/\/morphz\.example"/);
  assert.match(
    remotePrompt,
    /morphz login --url "https:\/\/morphz\.example" --token "mz_col_remote_456"/,
  );
  assert.doesNotMatch(remotePrompt, /（/);

  const agyEnablePrompt = buildAntigravityBridgeEnablePrompt();
  assert.match(agyEnablePrompt, /morphz-bridge/);
  assert.match(agyEnablePrompt, /ANTIGRAVITY_PROJECT_ID/);
  assert.match(agyEnablePrompt, /config\.json/);
  assert.doesNotMatch(agyEnablePrompt, /（/);
});

test("selectPartnerLocalTools scopes settings local tools to the selected partner only", () => {
  const installed = [
    { id: "codex", name: "Codex" },
    { id: "claude-code", name: "Claude Code" },
    { id: "cursor", name: "Cursor" },
    { id: "antigravity", name: "Antigravity" },
    { id: "claude-desktop", name: "Claude Desktop" },
  ];

  // Bound partner only sees its bound tool, never unrelated installed tools.
  assert.deepEqual(
    selectPartnerLocalTools(
      { name: "Codex", kind: "agent" },
      installed,
      [{ id: "codex", name: "Codex" }],
    ).map((t) => t.id),
    ["codex"],
  );

  // Unbound same-name agent matches case-insensitively with whitespace trimming.
  assert.deepEqual(
    selectPartnerLocalTools(
      { name: "  codex ", kind: "agent" },
      installed,
      [],
    ).map((t) => t.id),
    ["codex"],
  );

  // Renamed partner that still owns a bound tool keeps that bound tool for sync/disconnect.
  assert.deepEqual(
    selectPartnerLocalTools(
      { name: "我的后端搭档", kind: "agent" },
      installed,
      [{ id: "codex", name: "Codex" }],
    ).map((t) => t.id),
    ["codex"],
  );

  // Unbound custom agent or human collaborator (even with matching name) gets none.
  assert.deepEqual(
    selectPartnerLocalTools({ name: "Reviewer", kind: "agent" }, installed, []),
    [],
  );
  assert.deepEqual(
    selectPartnerLocalTools({ name: "Codex", kind: "human" }, installed, []),
    [],
  );

  const workspaceSource = readFileSync(
    resolve("apps/web/src/features/collaborators/CollaboratorsWorkspace.tsx"),
    "utf8",
  );
  const messagesSource = readFileSync(
    resolve("apps/web/src/i18n/messages/zh/collaborators.ts"),
    "utf8",
  );
  const toolsBlockMatch = workspaceSource.match(
    /<section\s+className="collab-block"\s+aria-label=\{t\("collaborators\.settings\.localTools"\)\}\s*>[\s\S]*?<\/section>/,
  );
  assert.ok(toolsBlockMatch, "Expected 本机工具 section in CollaboratorsWorkspace");
  assert.match(messagesSource, /"collaborators\.settings\.localTools":\s*"本机工具"/);
  assert.match(toolsBlockMatch![0], /selectedMatchingLocalTools\.map/);
  assert.doesNotMatch(toolsBlockMatch![0], /installedLocalTools\.map/);
});

test("ApplicationHost wraps clickable app title inside h1.toolbar-title without size=xs and collaborators app keeps global ExchangePanel on personal dialogue", () => {
  const hostSource = readFileSync(
    resolve("apps/web/src/ApplicationHost.tsx"),
    "utf8",
  );
  const clickableTitleBlock = hostSource.match(
    /activeApp && activeAppTitleClickable && onActiveAppTitleClick \? \([\s\S]*?\) : \(/,
  );
  assert.ok(clickableTitleBlock);
  assert.match(clickableTitleBlock![0], /<h1 className="toolbar-title">/);
  assert.doesNotMatch(clickableTitleBlock![0], /size="xs"/);

  const now = "2026-12-15T00:00:00.000Z";
  const fakeWorkspace = {
    projects: [
      {
        id: "desk-1",
        title: "工作台",
        kind: "desk",
        ownerPrincipalId: "owner-1",
        contextMode: "shared",
        archivedAt: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      },
      {
        id: "dialogue-1",
        title: "对话",
        kind: "dialogue",
        ownerPrincipalId: "owner-1",
        contextMode: "shared",
        archivedAt: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
        revision: 1,
      },
    ],
    applicationInstances: [
      {
        id: "app-collab-1",
        workspaceId: "desk-1",
        applicationId: "morphz.collaborators",
        applicationVersion: "1.0.0",
        status: "open",
        state: {},
        createdAt: now,
        updatedAt: now,
      },
    ],
    applications: [],
    artifacts: [],
    conversations: [
      {
        id: "dialogue-1",
        projectId: "dialogue-1",
        title: "对话",
        revision: 1,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      },
      {
        id: "conv_collab_1",
        projectId: "dialogue-1",
        title: "Codex",
        revision: 1,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      },
    ],
    inputs: [],
    messages: [],
    tasks: [],
  } as unknown as Workspace;

  const surface = deriveWorkSurface({
    state: fakeWorkspace,
    prefs: {
      view: "desk",
      projectId: "desk-1",
      projectOpen: false,
      artifactId: null,
      applications: { "desk-1": "app-collab-1" },
    },
    principalId: "owner-1",
    teamAuthentication: false,
    scriptLibrary: [],
    contentScope: "desk-1",
    conversationDrafts: {},
    restoredPlace: null,
  });

  // Collaborators app must keep global ExchangePanel on user's personal dialogue,
  // never hijacking the floating capsule onto a collaborator's conversation.
  assert.equal(surface.dialogueCanvas, false);
  assert.equal(surface.conversationId, "dialogue-1");
  assert.equal(surface.activeInstance?.state.collaboratorId, undefined);

  const codexSurface = deriveWorkSurface({
    state: fakeWorkspace,
    prefs: {
      view: "desk",
      projectId: "desk-1",
      projectOpen: false,
      artifactId: null,
      applications: { "desk-1": "app-collab-1" },
    },
    principalId: "owner-1",
    teamAuthentication: false,
    scriptLibrary: [],
    contentScope: "desk-1",
    conversationDrafts: {},
    restoredPlace: null,
    activeCollaboratorId: "col-1",
  });
  assert.equal(codexSurface.conversationId, "dialogue-1");
  assert.equal(codexSurface.activeInstance?.state.collaboratorId, "col-1");
  assert.equal(codexSurface.defaultExchangeCollapsed, true);
  assert.match(codexSurface.exchangeKey, /:collaborators$/);

  const collapsedDefault = exchangeVisibility(codexSurface, {}, null);
  assert.equal(collapsedDefault.interaction, "hidden");
  assert.equal(collapsedDefault.inputVisible, false);

  const reopenedByUser = exchangeVisibility(
    codexSurface,
    { interactions: { [codexSurface.exchangeKey]: "input" } },
    null,
  );
  assert.equal(reopenedByUser.inputVisible, true);

  const convViewSource = readFileSync(
    resolve("apps/web/src/features/collaborators/CollaboratorConversationView.tsx"),
    "utf8",
  );
  assert.doesNotMatch(convViewSource, /<Select\b/);
  assert.match(convViewSource, /className="composer collab-direct-composer"/);
  assert.match(convViewSource, /ComposerOptions/);
  assert.match(convViewSource, /listCollaboratorSessions/);
  assert.match(convViewSource, /onOpenChange=\{handleSessionMenuOpenChange\}/);

  const claudeSurface = deriveWorkSurface({
    state: fakeWorkspace,
    prefs: {
      view: "desk",
      projectId: "desk-1",
      projectOpen: false,
      artifactId: null,
      applications: { "desk-1": "app-collab-1" },
    },
    principalId: "owner-1",
    teamAuthentication: false,
    scriptLibrary: [],
    contentScope: "desk-1",
    conversationDrafts: {},
    restoredPlace: null,
    activeCollaboratorId: "col-2",
  });
  assert.notEqual(codexSurface.contextKey, surface.contextKey);
  assert.notEqual(codexSurface.contextKey, claudeSurface.contextKey);
});

test("collaboratorInputFormat v18 emits collaborator context, gracefully degrades, and resend preserves collaboratorId", () => {
  const input = {
    id: "input-collab-1",
    projectId: "dialogue-1",
    conversationId: "dialogue-1",
    artifactId: null,
    artifactRevision: null,
    selection: "",
    body: "让 Codex 分析一下缓存方案",
    author: { principalId: "owner-1", actantId: "human-1" },
    targetActantId: "morphz-agent",
    status: "recorded",
    createdAt: "2026-12-15T00:00:00.000Z",
    application: {
      instanceId: "morphz_collaborators",
      id: "morphz.collaborators",
      version: "1.0.0",
      harness: null,
      collaborator: {
        id: "col-1",
        name: "Codex",
        kind: "agent",
        role: "developer",
        outboundDriver: "codex",
        outboundEnabled: true,
      },
    },
  } as unknown as RecordedInput;

  inputApplicationSchema.parse(input.application);
  inputApplicationSchema.parse({
    ...input.application,
    instanceId: "morphz.collaborators",
  });
  stateSchema.shape.inputs.element.parse(input);
  stateSchema.shape.inputs.element.parse({
    ...input,
    application: {
      ...input.application!,
      instanceId: "morphz.collaborators",
    },
  });

  const request = workInputRequest(input);
  assert.equal(request.message.format.version, collaboratorInputFormat.version);
  assert.deepEqual((request.message.content.value as Record<string, unknown>).collaborator, {
    collaborator_id: "col-1",
    name: "Codex",
    kind: "agent",
    role: "developer",
    outbound_driver: "codex",
    outbound_enabled: true,
  });

  const degraded = workInputRequest(input, null, undefined, undefined, {
    collaboratorFormat: false,
  });
  assert.equal(degraded.message.format.version, "1");
  assert.equal(
    "collaborator" in (degraded.message.content.value as Record<string, unknown>),
    false,
  );

  const supplement = workInputRequest({
    ...input,
    continuation: {
      mode: "supplement",
      inputId: "orig-1",
      threadId: "th-1",
      generation: 1,
    },
  } as unknown as RecordedInput);
  assert.equal(supplement.message.format.version, "4");
  assert.equal(
    "collaborator" in (supplement.message.content.value as Record<string, unknown>),
    false,
  );

  const resent = resendRecordedInput(input);
  assert.deepEqual(resent.application, {
    id: "morphz.collaborators",
    version: "1.0.0",
    collaboratorId: "col-1",
  });
});

test("isCollaboratorAssignableToProject, buildTaskAssigneeOptions, and task UI selectors expose active collaborators and block revoked ones", () => {
  const now = "2026-12-16T00:00:00.000Z";
  type CollaboratorView = NonNullable<WorkspaceClient["collaborators"]>[number];
  const makeCollab = (
    overrides: Partial<{
      id: string;
      principalId: string;
      actantId: string;
      name: string;
      status: "active" | "disabled" | "revoked";
      projectAccess: "none" | "selected" | "all";
      projectIds: string[];
      unfiledTaskAccess: "assigned" | "all" | "none";
      scopes: CollaboratorView["scopes"];
    }> = {},
  ): CollaboratorView => ({
    id: overrides.id ?? "col_1",
    tenantId: "tenant-1",
    ownerPrincipalId: "local-owner",
    principalId: overrides.principalId ?? "collab_1",
    actantId: overrides.actantId ?? "act_collab_1",
    name: overrides.name ?? "Codex",
    kind: "agent",
    role: "开发",
    status: overrides.status ?? "active",
    conversationId: "conv_collab_1",
    unfiledTaskAccess: overrides.unfiledTaskAccess ?? "assigned",
    unfiledDocAccess: "linked",
    projectAccess: overrides.projectAccess ?? "none",
    projectIds: overrides.projectIds ?? [],
    scopes: overrides.scopes ?? [
      "tasks:read",
      "tasks:comment",
      "tasks:deliver",
      "docs:read",
      "chat:send",
      "chat:read",
    ],
    contextSharing: "shared",
    outboundDriver: null,
    outboundEnabled: true,
    outboundPermissionPolicy: "inherit",
    outboundAllowBackground: false,
    outboundWakeupOnComplete: true,
    outboundDefaultCwd: null,
    createdAt: now,
    updatedAt: now,
    revokedAt: overrides.status === "revoked" ? now : null,
  });
  const focusedCodex = makeCollab({
    id: "col_codex",
    principalId: "collab_codex",
    actantId: "act_collab_codex",
    name: "Codex",
    projectAccess: "none",
    unfiledTaskAccess: "assigned",
  });
  const focusedAgy = makeCollab({
    id: "col_agy",
    principalId: "collab_agy",
    actantId: "act_collab_agy",
    name: "Antigravity",
    projectAccess: "none",
    unfiledTaskAccess: "assigned",
  });
  const selectedOnlyCollab = makeCollab({
    id: "col_sel",
    principalId: "collab_sel",
    actantId: "act_collab_sel",
    name: "ProjectPartner",
    projectAccess: "selected",
    projectIds: ["proj_morphz"],
    unfiledTaskAccess: "none",
  });
  const lockedCollab = makeCollab({
    id: "col_locked",
    principalId: "collab_locked",
    actantId: "act_collab_locked",
    name: "ChatOnly",
    projectAccess: "none",
    unfiledTaskAccess: "none",
  });
  const noReadScopeCollab = makeCollab({
    id: "col_noread",
    principalId: "collab_noread",
    actantId: "act_collab_noread",
    name: "NoTaskRead",
    scopes: ["chat:send", "chat:read"],
  });
  const revokedCollab = makeCollab({
    id: "col_revoked",
    principalId: "collab_revoked",
    actantId: "act_collab_revoked",
    name: "RevokedPartner",
    status: "revoked",
  });

  const morphzProject = {
    id: "proj_morphz",
    title: "Morphz",
    kind: "project" as const,
    members: ["local-owner", "morphz-agent"],
    createdAt: now,
  };
  const otherProject = {
    id: "proj_other",
    title: "Other",
    kind: "project" as const,
    members: ["local-owner", "morphz-agent"],
    createdAt: now,
  };
  const inboxProject = {
    id: "inbox_1",
    title: "事项",
    kind: "inbox" as const,
    ownerPrincipalId: "local-owner",
    members: ["local-owner", "morphz-agent"],
    createdAt: now,
  };

  assert.equal(isCollaboratorAssignableToProject(focusedCodex, morphzProject), true);
  assert.equal(isCollaboratorAssignableToProject(focusedCodex, inboxProject), true);
  assert.equal(isCollaboratorAssignableToProject(selectedOnlyCollab, morphzProject), true);
  assert.equal(isCollaboratorAssignableToProject(selectedOnlyCollab, otherProject), false);
  assert.equal(isCollaboratorAssignableToProject(selectedOnlyCollab, inboxProject), false);
  assert.equal(isCollaboratorAssignableToProject(lockedCollab, morphzProject), false);
  assert.equal(isCollaboratorAssignableToProject(noReadScopeCollab, morphzProject), false);
  assert.equal(isCollaboratorAssignableToProject(revokedCollab, morphzProject), false);

  const actants: Workspace["actants"] = [
    { id: "local-human", kind: "human", name: "Eric", principalId: "local-owner" },
    { id: "morphz-agent", kind: "agent", name: "Morphz", principalId: "morphz-agent" },
    { id: "act_collab_codex", kind: "agent", name: "Codex", principalId: "collab_codex" },
    { id: "act_collab_agy", kind: "agent", name: "Antigravity", principalId: "collab_agy" },
    { id: "act_collab_revoked", kind: "agent", name: "RevokedPartner", principalId: "collab_revoked" },
  ];
  const collaborators = [focusedCodex, focusedAgy, lockedCollab, revokedCollab];

  const options = buildTaskAssigneeOptions({
    actants,
    collaborators,
    project: morphzProject,
    currentAssigneeId: "morphz-agent",
    currentActantId: "local-human",
  });
  assert.deepEqual(
    options.members.map((m) => m.id),
    ["local-human", "morphz-agent"],
  );
  assert.deepEqual(
    options.collaborators.map((c) => ({ id: c.id, disabled: Boolean(c.disabled) })),
    [
      { id: "act_collab_codex", disabled: false },
      { id: "act_collab_agy", disabled: false },
    ],
  );

  // Existing task assigned to a now-revoked collaborator preserves it only as a disabled current option
  const revokedCurrentOptions = buildTaskAssigneeOptions({
    actants,
    collaborators,
    project: morphzProject,
    currentAssigneeId: "act_collab_revoked",
    currentActantId: "local-human",
  });
  assert.deepEqual(
    revokedCurrentOptions.collaborators.map((c) => ({
      id: c.id,
      disabled: Boolean(c.disabled),
    })),
    [
      { id: "act_collab_codex", disabled: false },
      { id: "act_collab_agy", disabled: false },
      { id: "act_collab_revoked", disabled: true },
    ],
  );

  const taskArtifact: TaskArtifact = {
    id: "task-1",
    projectId: morphzProject.id,
    title: "测试事项选择器",
    revision: 1,
    createdBy: { principalId: "local-owner", actantId: "local-human" },
    createdAt: now,
    updatedAt: now,
    content: {
      kind: "task",
      description: "说明",
      assigneeId: "morphz-agent",
      model: null,
      reasoningEffort: null,
      priority: "normal",
      assignment: "proposed",
      execution: "planned",
      delivery: "none",
      dueDate: null,
      scheduledFor: null,
      snoozeUntil: null,
      notBefore: null,
      everySeconds: null,
      runRequested: 0,
      dependsOnIds: [],
      watchSourceIds: [],
      resultIds: [],
    },
    versions: [],
    source: null,
  };

  const fakeState = {
    schemaVersion: 1,
    id: "center-1",
    name: "工作空间",
    revision: 1,
    principals: [
      { id: "local-owner", name: "Eric" },
      { id: "morphz-agent", name: "Morphz" },
    ],
    actants,
    projects: [inboxProject, morphzProject],
    artifacts: [taskArtifact],
    conversations: [],
    applicationInstances: [],
    applications: [],
    inputs: [],
    messages: [],
    tasks: [],
  } as unknown as Workspace;

  const fakeClient = {
    online: true,
    boot: {
      centerId: "center-1",
      principalId: "local-owner",
      actantId: "local-human",
      displayName: "Eric",
      workspace: fakeState,
      taskRuns: {},
      capabilities: { taskCompletion: true, runtime: true, models: [] },
    },
    collaborators,
    contentCatalog: [],
    execute: async () => ({ entityId: "ok" }),
  } as unknown as WorkspaceClient;

  const inspectorMarkup = renderToStaticMarkup(
    createElement(TaskInspectorPanel, {
      task: taskArtifact,
      state: fakeState,
      client: fakeClient,
      skipRuntimeRead: true,
      onClose() {},
      onOpenHistory() {},
      onOpenArtifact() {},
    }),
  );
  assert.match(inspectorMarkup, /<optgroup label="协作伙伴">/);
  assert.match(inspectorMarkup, />Codex<\/option>/);
  assert.match(inspectorMarkup, />Antigravity<\/option>/);
  assert.doesNotMatch(inspectorMarkup, /RevokedPartner/);

  const propertiesMarkup = renderToStaticMarkup(
    createElement(TaskProperties, {
      artifact: taskArtifact,
      state: fakeState,
      client: fakeClient,
      busy: false,
      onChange: async () => {},
    }),
  );
  assert.match(propertiesMarkup, />Codex<\/option>/);
  assert.match(propertiesMarkup, />Antigravity<\/option>/);
  assert.doesNotMatch(propertiesMarkup, /RevokedPartner/);

  const fieldsMarkup = renderToStaticMarkup(
    createElement(TaskFields, {
      value: taskArtifact.content,
      editable: true,
      state: fakeState,
      collaborators,
      projectId: morphzProject.id,
      onChange() {},
    }),
  );
  assert.match(fieldsMarkup, />Codex<\/option>/);
  assert.match(fieldsMarkup, />Antigravity<\/option>/);
  assert.doesNotMatch(fieldsMarkup, /RevokedPartner/);

  const createDialogMarkup = renderToStaticMarkup(
    createElement(CreateTaskFromContentDialog, {
      open: true,
      content: {
        id: "doc-1",
        title: "设计文档",
        projectId: morphzProject.id,
        kind: "document",
      },
      state: fakeState,
      client: fakeClient,
      onClose() {},
      onCreated() {},
      onNotice() {},
    }),
  );
  assert.match(createDialogMarkup, />Codex<\/option>/);
  assert.match(createDialogMarkup, />Antigravity<\/option>/);
  assert.doesNotMatch(createDialogMarkup, /RevokedPartner/);
});

test("resolveNextCollaboratorTab preserves active tab across partner switches and defaults to chat from overview", () => {
  assert.equal(
    resolveNextCollaboratorTab({
      nextCollaboratorId: "antigravity",
      currentCollaboratorId: "codex",
      currentTab: "tasks",
    }),
    "tasks",
  );
  assert.equal(
    resolveNextCollaboratorTab({
      nextCollaboratorId: "codex",
      currentCollaboratorId: "antigravity",
      currentTab: "settings",
    }),
    "settings",
  );
  assert.equal(
    resolveNextCollaboratorTab({
      nextCollaboratorId: "antigravity",
      currentCollaboratorId: "codex",
      currentTab: "chat",
    }),
    "chat",
  );
  // Entering a collaborator from overview (null -> partner) defaults to chat.
  assert.equal(
    resolveNextCollaboratorTab({
      nextCollaboratorId: "codex",
      currentCollaboratorId: null,
      currentTab: "settings",
    }),
    "chat",
  );
  // Leaving to overview (partner -> null) resets to chat.
  assert.equal(
    resolveNextCollaboratorTab({
      nextCollaboratorId: null,
      currentCollaboratorId: "codex",
      currentTab: "tasks",
    }),
    "chat",
  );
  // Explicit tab override wins.
  assert.equal(
    resolveNextCollaboratorTab({
      nextCollaboratorId: "antigravity",
      currentCollaboratorId: "codex",
      currentTab: "tasks",
      explicitTab: "chat",
    }),
    "chat",
  );
});

test("CollaboratorsWorkspace isolates tasks, drafts, and conversation views per collaborator", () => {
  const workspaceSource = readFileSync(
    resolve("apps/web/src/features/collaborators/CollaboratorsWorkspace.tsx"),
    "utf8",
  );
  const appSource = readFileSync(resolve("apps/web/src/App.tsx"), "utf8");

  // Switching collaborators in App sidebar preserves active tab when already in collaborators app.
  assert.match(
    appSource,
    /onSelectCollaborator=\{\(collab\) =>\s*openCollaboratorInWorkspace\(\s*collab\.id,\s*collabsAppSelected \? undefined : "chat",/,
  );
  // Conversation view is keyed by collaborator.id so rapid switches do not bleed state.
  assert.match(
    workspaceSource,
    /<CollaboratorConversationView[\s\S]*?key=\{selected\.id\}/,
  );
  // Task rows are tagged by collaboratorId and reset when switching partners.
  assert.match(
    workspaceSource,
    /selected && tasksState\.collaboratorId === selected\.id/,
  );
  // Synchronous render-time draft hydration prevents 1-frame flash of previous partner's form state.
  assert.match(
    workspaceSource,
    /hydratedPartnerState\.id !== selectedIdForDraft/,
  );

  // Full-collab preset matches default quick-connect boundary and is detectable.
  const fullCollab = getCollaboratorPresets().find((p) => p.id === "full-collab");
  assert.ok(fullCollab);
  assert.equal(fullCollab.boundary.projectAccess, "all");
  assert.equal(fullCollab.boundary.unfiledTaskAccess, "all");
  assert.equal(fullCollab.boundary.unfiledDocAccess, "write");
  assert.equal(detectCollaboratorPreset(fullCollab.boundary), "full-collab");
  assert.match(
    workspaceSource,
    /preset\.id === "full-collab"/,
  );
  // Creating a collaborator defaults to full-collab, and preset clicks persist immediately.
  assert.match(
    workspaceSource,
    /openCreateCollaborator[\s\S]*?applyCreatePreset\("full-collab"\)/,
  );
  assert.match(
    workspaceSource,
    /async function applyEditPreset[\s\S]*?await updateCollaborator\(targetId,/,
  );
  assert.match(
    workspaceSource,
    /listApiTokens\(\{ limit: 100 \}\)/,
  );
  // Resync reuses existing matching token instead of minting duplicate tokens.
  assert.match(workspaceSource, /reuseExistingToken:\s*true/);
  assert.match(workspaceSource, /function tokenPrefixMatches/);
});
