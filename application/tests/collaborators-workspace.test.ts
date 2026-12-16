import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CollaboratorsWorkspace } from "../apps/web/src/features/collaborators/CollaboratorsWorkspace.js";
import {
  COLLABORATOR_PRESETS,
  buildAgentOnboardingPrompt,
  detectCollaboratorPreset,
  resolveNextCollaboratorTab,
  selectPartnerLocalTools,
} from "../apps/web/src/collaborators/collaborator-helpers.js";
import { deriveWorkSurface } from "../apps/web/src/host/work-surface.js";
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
  for (const preset of COLLABORATOR_PRESETS) {
    assert.equal(detectCollaboratorPreset(preset.boundary), preset.id);
  }
  assert.equal(
    detectCollaboratorPreset({
      ...COLLABORATOR_PRESETS[0]!.boundary,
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
  assert.doesNotMatch(workspaceSource, /<span>人类<\/span>/);
  assert.match(workspaceSource, /发给智能体的提示词/);
  assert.match(workspaceSource, /高级选项/);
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
  const toolsBlockMatch = workspaceSource.match(
    /<section className="collab-block" aria-label="本机工具">[\s\S]*?<\/section>/,
  );
  assert.ok(toolsBlockMatch, "Expected 本机工具 section in CollaboratorsWorkspace");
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
});
