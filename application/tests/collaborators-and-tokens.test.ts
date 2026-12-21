import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalApplicationConnection } from "../packages/application/src/local-connection.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { openEmbeddedApplication } from "../apps/desktop/application-host.js";
import { createAppServer } from "../apps/service/src/http.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { CollaboratorInvoker } from "../packages/application/src/collaborator-invoker.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess, morphzAgentAccess, quotedText } from "../packages/core/src/model.js";
import {
  LEGACY_FOCUSED_COLLABORATOR_SCOPES,
  defaultCollaboratorScopes,
} from "../packages/core/src/collaborators.js";
import {
  PlatformStore,
  PlatformStorageError,
} from "../packages/platform/src/store.js";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import {
  platformV22Hash,
  platformV22Sql,
  platformV23Hash,
  platformV23Sql,
} from "./fixtures/platform-schema-history.js";

test("Platform SQLite 从 v22 迁移到 v23 创建协作者与令牌表并保留现有项目", async () => {
  assert.equal(schemaHash(platformV22Sql), platformV22Hash);
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-v22-"));
  const filename = join(directory, "platform.sqlite");
  const now = "2026-10-15T00:00:00.000Z";
  try {
    const db = new DatabaseSync(filename);
    try {
      db.exec(platformV22Sql);
      db.exec(
        "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK(version > 0),schema_sha256 TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO platform_schema_version VALUES(22,?)").run(
        platformV22Hash,
      );
      db.prepare("INSERT INTO tenants VALUES('tenant-a',?)").run(now);
      db.prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('tenant-a',1,1,1,1,1,0,1)",
      ).run();
      db.prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('tenant-a','v22-project','project',?,'保留项目',3,?,?)",
      ).run(localAccess.principalId, now, now);
      db.prepare(
        "INSERT INTO project_members(tenant_id,project_id,principal_id) VALUES('tenant-a','v22-project',?)",
      ).run(localAccess.principalId);
    } finally {
      db.close();
    }

    const store = await PlatformStore.sqlite(filename, {
      resolveActor: async () => ({
        tenantId: "tenant-a",
        principalId: localAccess.principalId,
        actantId: localAccess.actantId,
        kind: "human" as const,
        runtimeInputId: null,
      }),
      resolveActant: async () => ({
        principalId: localAccess.principalId,
        kind: "human" as const,
      }),
      resolveProjectAgent: async () => morphzAgentAccess,
      verifyApplicationObject: async () => true,
    });
    try {
      const project = await store.getProject(
        { credential: "owner" },
        "v22-project",
      );
      assert.equal(project.title, "保留项目");
    } finally {
      await store.close();
    }

    const check = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.deepEqual(
        {
          ...check
            .prepare("SELECT version,schema_sha256 FROM platform_schema_version")
            .get(),
        },
        { version: 29, schema_sha256: schemaHash(platformSchemaSql) },
      );
      const tables = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('collaborators','collaborator_invocations','api_tokens') ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      assert.deepEqual(
        tables.map((t) => t.name),
        ["api_tokens", "collaborator_invocations", "collaborators"],
      );
    } finally {
      check.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("协作者与 API Token 全生命周期、无项目隔离与严格权限边界", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-domain-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const owner = app.session(localAccess);

  try {
    const spaces = await owner.ensurePlatformSpaces();
    const projectAId = await owner.createPlatformProject({
      commandId: randomUUID(),
      projectId: "proj_alpha",
      title: "Alpha 项目",
    });
    const projectBId = await owner.createPlatformProject({
      commandId: randomUUID(),
      projectId: "proj_secret",
      title: "机密项目",
    });

    // Owner creates documents in desk (projectless) and proj_alpha
    const docLinkedViaTask = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: `doc_${randomUUID().slice(0, 8)}`,
      projectId: spaces.deskId,
      title: "关联规格说明书",
      markdown: "T1 通过 resultIds 关联的规格文档",
    });
    const docLinkedViaRelation = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: `doc_${randomUUID().slice(0, 8)}`,
      projectId: spaces.deskId,
      title: "关联参考资料",
      markdown: "通过 work_relations 关联到文档的资料",
    });
    const docPrivateDesk = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: `doc_${randomUUID().slice(0, 8)}`,
      projectId: spaces.deskId,
      title: "主人私密笔记",
      markdown: "不应被协作者看到",
    });
    const docProjectA = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: `doc_${randomUUID().slice(0, 8)}`,
      projectId: projectAId,
      title: "Alpha 设计稿",
      markdown: "Alpha 项目内的公开文档",
    });

    // Link docLinkedViaTask <-> docLinkedViaRelation via work_relations
    await owner.linkPlatformWork({
      commandId: randomUUID(),
      fromId: docLinkedViaTask.contentId,
      toId: docLinkedViaRelation.contentId,
      kind: "references",
      reason: "需要一并阅读",
    });

    // Create a collaborator (projectAccess: selected -> [proj_alpha], unfiledTaskAccess: assigned, unfiledDocAccess: linked)
    const created = await owner.createCollaborator({
      name: "Dev Agent",
      kind: "agent",
      role: "developer",
      projectAccess: "selected",
      projectIds: [projectAId],
      unfiledTaskAccess: "assigned",
      unfiledDocAccess: "linked",
    });

    assert.ok(created.collaborator.id.startsWith("col_"));
    assert.ok(created.collaborator.principalId.startsWith("collab_"));
    assert.ok(created.collaborator.actantId.startsWith("act_collab_"));
    assert.ok(created.collaborator.conversationId.startsWith("conv_collab_"));
    assert.equal(created.collaborator.contextSharing, "shared");
    assert.ok(created.plaintext.startsWith("mz_col_"));

    // Verify collaborator was NOT added to project_members (preserves equalAudience)
    const platformDb = new DatabaseSync(join(directory, "platform.sqlite"), {
      readOnly: true,
    });
    try {
      const memberCount = platformDb
        .prepare("SELECT count(*) AS count FROM project_members WHERE principal_id=?")
        .get(created.collaborator.principalId) as { count: number };
      assert.equal(memberCount.count, 0);
    } finally {
      platformDb.close();
    }

    // Create tasks: T1 in inbox assigned to collaborator, T2 in inbox assigned to owner, T3 in proj_alpha, T4 in proj_secret
    const t1Id = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_unfiled_dev",
      projectId: spaces.inboxId,
      title: "无项目待开发事项",
      description: "请实现该需求",
      assigneeId: created.collaborator.actantId,
    });
    // Link unfiled desk docs to T1 via work_relations (cross personal-space) and task_version_refs
    await owner.linkPlatformWork({
      commandId: randomUUID(),
      fromId: t1Id,
      toId: docLinkedViaTask.contentId,
      kind: "references",
      reason: "主需求文档",
    });
    await owner.linkPlatformWork({
      commandId: randomUUID(),
      fromId: t1Id,
      toId: docLinkedViaRelation.contentId,
      kind: "references",
      reason: "背景参考",
    });
    const t2Id = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_unfiled_owner",
      projectId: spaces.inboxId,
      title: "主人私人事项",
      assigneeId: localAccess.actantId,
    });
    const t3Id = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_alpha_dev",
      projectId: projectAId,
      title: "Alpha 事项",
      assigneeId: created.collaborator.actantId,
    });
    const t4Id = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_secret_owner",
      projectId: projectBId,
      title: "机密项目事项",
      assigneeId: localAccess.actantId,
    });

    // Authenticate collaborator token and build bearer session (include projects:read & docs:read & tasks:read & tasks:comment & tasks:deliver)
    await owner.updateCollaborator(created.collaborator.id, {
      scopes: [
        "projects:read",
        "tasks:read",
        "tasks:write",
        "tasks:comment",
        "tasks:deliver",
        "docs:read",
        "docs:write",
        "chat:send",
        "chat:read",
      ],
    });
    const narrowerToken = await owner.createApiToken({
      collaboratorId: created.collaborator.id,
      name: "read-deliver-token",
      scopes: [
        "projects:read",
        "tasks:read",
        "tasks:comment",
        "tasks:deliver",
        "docs:read",
        "chat:read",
        "chat:send",
      ],
    });
    const auth = await app.authenticateApiToken(narrowerToken.plaintext);
    assert.ok(auth?.collaborator);

    const collabSession = app.session(
      {
        principalId: auth.collaborator.principalId,
        actantId: auth.collaborator.actantId,
      },
      () => {},
      {
        authMode: "bearer",
        collaborator: auth.collaborator,
        scopes: auth.scopes,
        tokenId: auth.tokenId,
        tokenPrefix: auth.tokenPrefix,
      },
    );

    // Check whoami
    const whoami = collabSession.whoami();
    assert.equal(whoami.actorType, "collaborator");
    assert.equal(whoami.actantKind, "agent");
    assert.equal(whoami.conversationId, created.collaborator.conversationId);
    assert.equal(whoami.contextSharing, "shared");

    // Project isolation: only proj_alpha visible (NOT proj_secret, NOT inbox/desk)
    const projects = await collabSession.listPlatformProjects({});
    assert.deepEqual(
      projects.map((p) => p.id),
      [projectAId],
    );
    await assert.rejects(
      () => collabSession.getPlatformProject({ projectId: projectBId }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );

    // Task isolation: only T1 (assigned inbox) + T3 (proj_alpha); NEVER T2 or T4
    const visibleTasks = await collabSession.listPlatformTasks({});
    assert.deepEqual(
      visibleTasks.map((t) => t.id).sort(),
      [t1Id, t3Id].sort(),
    );
    await assert.rejects(
      () => collabSession.platformTaskHead({ taskId: t2Id }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
    await assert.rejects(
      () => collabSession.platformTaskHead({ taskId: t4Id }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );

    // Content isolation: sees D1 (resultIds linked), D2 (work_relations linked), D4 (proj_alpha); NEVER D3 (private desk)
    const visibleDocs = await collabSession.listPlatformContent({});
    assert.deepEqual(
      visibleDocs.map((d) => d.id).sort(),
      [docLinkedViaTask.contentId, docLinkedViaRelation.contentId, docProjectA.contentId].sort(),
    );
    await assert.rejects(
      () => collabSession.readPlatformObject({ contentId: docPrivateDesk.contentId }),
      (err: unknown) =>
        err instanceof PlatformStorageError &&
        (err.code === "forbidden" || err.code === "not_found"),
    );
    // Can read linked desk doc & project doc
    const linkedDocRead = await collabSession.readPlatformObject({
      contentId: docLinkedViaTask.contentId,
    });
    assert.match(quotedText(linkedDocRead.content), /规格文档/);
    // Cannot write into desk when unfiledDocAccess === "linked"
    await assert.rejects(
      () =>
        collabSession.createPlatformDocument({
          commandId: randomUUID(),
          objectId: `doc_${randomUUID().slice(0, 8)}`,
          projectId: spaces.deskId,
          title: "越权新建",
          markdown: "should fail",
        }),
      /docs:write|无权写入未归项目资料|forbidden/,
    );

    // Comment and Deliver T1 with real authorActantId
    await collabSession.commentPlatformTask({
      commandId: randomUUID(),
      taskId: t1Id,
      body: "正在实现方案，稍后交付",
    });
    await collabSession.deliverPlatformTask({
      commandId: randomUUID(),
      taskId: t1Id,
      expectedRevision: 1,
      summary: "已完成核心模块并自测通过",
    });

    const t1HeadAfterDeliver = await owner.platformTaskHead({ taskId: t1Id });
    assert.equal(t1HeadAfterDeliver.delivery, "ready");
    assert.equal(t1HeadAfterDeliver.revision, 2);
    const t1Responses = await owner.listPlatformTaskResponses({ taskId: t1Id });
    assert.equal(t1Responses.length, 2);
    assert.equal(t1Responses[1]!.authorActantId, created.collaborator.actantId);
    assert.equal(
      t1Responses[1]!.authorPrincipalId,
      created.collaborator.principalId,
    );
    assert.equal(t1Responses[1]!.kind, "agent_update");

    // Hard forbidden: collaborator cannot review, complete, respond, or cancel/complete via revise
    await assert.rejects(
      () =>
        collabSession.reviewPlatformTask({
          commandId: randomUUID(),
          taskId: t1Id,
          expectedRevision: 2,
          action: "accept",
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        collabSession.completePlatformTask({
          commandId: randomUUID(),
          taskId: t1Id,
          expectedRevision: 2,
          completed: true,
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        collabSession.respondPlatformTask({
          commandId: randomUUID(),
          taskId: t1Id,
          expectedRevision: 2,
          body: "擅自完成",
          mode: "complete",
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );

    // Check Owner can inspect and accept delivery
    await owner.reviewPlatformTask({
      commandId: randomUUID(),
      taskId: t1Id,
      expectedRevision: 2,
      action: "accept",
    });
    const t1Completed = await owner.platformTaskHead({ taskId: t1Id });
    assert.equal(t1Completed.execution, "completed");

    // Token expiration check + cascade revocation
    const tempCollab = await owner.createCollaborator({
      name: "Temp Agent",
      kind: "agent",
    });
    assert.ok(await app.authenticateApiToken(tempCollab.plaintext));
    await owner.revokeCollaborator(tempCollab.collaborator.id);
    assert.equal(await app.authenticateApiToken(tempCollab.plaintext), null);

    // Owner PAT check + revocation
    const ownerPat = await owner.createApiToken({ name: "My CLI PAT" });
    assert.ok(ownerPat.plaintext.startsWith("mz_pat_"));
    const ownerAuth = await app.authenticateApiToken(ownerPat.plaintext);
    assert.equal(ownerAuth?.collaborator, null);
    assert.equal(ownerAuth?.ownerPrincipalId, localAccess.principalId);
    await owner.revokeApiToken(ownerPat.token.id);
    assert.equal(await app.authenticateApiToken(ownerPat.plaintext), null);

    // Narrow scope revocation inside original token too
    await owner.updateCollaborator(created.collaborator.id, {
      scopes: ["tasks:read"],
    });
    const narrowed = await app.authenticateApiToken(narrowerToken.plaintext);
    assert.deepEqual(narrowed?.scopes, ["tasks:read"]);
  } finally {
    await domains.close();
    transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Runtime S_collab 多主体绑定、context_sharing 模式与 Host 验签前缀及 Morphz 防越权", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-runtime-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const namespace = randomUUID();
  const createdSessions: Array<{ id: string; body: Record<string, unknown> }> = [];
  const principalBindings: Array<{ sessionId: string; principal: string }> = [];
  const postedMessages: Array<{
    sessionId: string;
    principal: string;
    body: Record<string, unknown>;
  }> = [];

  const mockRuntimeFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(rawUrl);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const principal = headers.get("x-morphz-principal") ?? "";
    const parsedBody =
      typeof init?.body === "string" && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;

    if (url.pathname === "/api/admin/status" || url.pathname === "/api/admin/inference") {
      return Response.json({ model: "gpt-test", initial_session_evaluation: true });
    }
    if (url.pathname === "/api/session-io/capabilities") {
      return Response.json({
        enabled: true,
        directed_input: true,
        client_metadata: true,
        lanes: true,
        browser_edge: false,
        formats: [
          { definition: { id: "morphz.application.input", version: "17" } },
        ],
      });
    }
    if (url.pathname === "/api/models") {
      return Response.json({ models: [{ alias: "gpt-test", label: "Test" }] });
    }
    if (url.pathname === "/api/events/stream") {
      return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.pathname === "/api/sessions" && method === "GET") {
      return Response.json({ sessions: [] });
    }
    if (url.pathname === "/api/sessions" && method === "POST") {
      const id = String(parsedBody!.id);
      const mount = parsedBody!.mount as { context_id: string };
      createdSessions.push({ id, body: parsedBody! });
      return Response.json({
        id,
        title: String(parsedBody!.title ?? "Morphz"),
        context_id: mount.context_id,
        permission_mode: "request_approval",
        sandbox_mode: null,
        model_alias: "gpt-test",
        reasoning_effort: null,
      });
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (sessionMatch && method === "GET") {
      const existing = createdSessions.find((s) => s.id === sessionMatch[1]);
      if (!existing) return Response.json({ error: "not_found" }, { status: 404 });
      const mount = existing.body.mount as { context_id: string };
      return Response.json({
        id: existing.id,
        title: String(existing.body.title ?? "Morphz"),
        context_id: mount.context_id,
        permission_mode: "request_approval",
        sandbox_mode: null,
      });
    }
    const principalMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(url.pathname);
    if (principalMatch) {
      const existing = createdSessions.find((s) => s.id === principalMatch[1]);
      const contextId = existing
        ? (existing.body.mount as { context_id: string }).context_id
        : "";
      if (method === "POST") {
        principalBindings.push({ sessionId: principalMatch[1]!, principal });
        return Response.json({
          principal_id: principal,
          session_id: principalMatch[1],
          context_id: contextId,
          capabilities: ["session_turn_control", "session_schedules"],
        });
      }
      return Response.json({
        principal_id: principal,
        session_id: principalMatch[1],
        context_id: contextId,
        capabilities: ["session_turn_control", "session_schedules"],
      });
    }
    const policyMatch = /^\/api\/sessions\/([^/]+)\/policy$/.exec(url.pathname);
    if (policyMatch && method === "PATCH") {
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/timeline") && method === "GET") {
      return Response.json({ entries: [], next_before: null, text_only: true });
    }
    const ioMatch = /^\/api\/sessions\/([^/]+)\/io\/messages$/.exec(url.pathname);
    if (ioMatch && method === "POST") {
      postedMessages.push({
        sessionId: ioMatch[1]!,
        principal,
        body: parsedBody!,
      });
      return Response.json({
        accepted: true,
        event_id: `evt_${randomUUID().slice(0, 8)}`,
        root_id: `root_${randomUUID().slice(0, 8)}`,
        client_message_id: String(parsedBody!.client_message_id),
      });
    }
    // Used by RuntimeInputEvidenceReader when verifying Morphz tool invocation on behalf of S_collab
    const inputSourceMatch = /^\/api\/sessions\/([^/]+)\/threads\/([^/]+)\/input-source$/.exec(url.pathname);
    if (inputSourceMatch && method === "GET") {
      const msg = postedMessages.find((m) => m.sessionId === inputSourceMatch[1]);
      const sess = createdSessions.find((s) => s.id === inputSourceMatch[1]);
      const contextId = (sess?.body.mount as { context_id: string } | undefined)?.context_id ?? "";
      const msgReq = msg?.body as
        | {
            io_version: string;
            client_message_id: string;
            message: {
              format: unknown;
              content: { encoding: string; value: Record<string, unknown> };
            };
          }
        | undefined;
      return Response.json({
        thread: {
          id: inputSourceMatch[2],
          session_id: inputSourceMatch[1],
          context_id: contextId,
          root_turn_id: "turn_collab_1",
          initiating_principal_id: msg?.principal ?? null,
          agent_id: "agent-main",
        },
        source: msgReq
          ? {
              kind: "input",
              root_thread_id: inputSourceMatch[2],
              input_event: {
                id: "evt_collab_1",
                actor: "Session-Client",
                type: "session_message",
                topic: "chat/user_message",
                payload: {
                  session_id: inputSourceMatch[1],
                  context_id: contextId,
                  principal_id: msg!.principal,
                  client_message_id: String(msgReq.client_message_id),
                  session_io: {
                    request: {
                      ...msgReq,
                      message: {
                        ...msgReq.message,
                        content: {
                          ...msgReq.message.content,
                          value: {
                            type: "object",
                            value: Object.fromEntries(
                              Object.entries(msgReq.message.content.value).map(([k, v]) => [
                                k,
                                typeof v === "string"
                                  ? { type: "string", value: v }
                                  : { type: "unknown", value: v },
                              ]),
                            ),
                          },
                        },
                      },
                    },
                  },
                },
              },
            }
          : null,
      });
    }
    const threadMatch = /^\/api\/sessions\/([^/]+)\/threads\/([^/]+)$/.exec(url.pathname);
    if (threadMatch && method === "GET") {
      const msg = postedMessages.find((m) => m.sessionId === threadMatch[1]);
      return Response.json({
        id: threadMatch[2],
        root_event_id: "evt_collab_1",
        root: msg
          ? {
              id: "evt_collab_1",
              principal_id: msg.principal,
              client_metadata: msg.body.client_metadata,
            }
          : null,
      });
    }
    const eventMatch = /^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
    if (eventMatch && method === "GET") {
      const msg = postedMessages.find((m) => m.sessionId === eventMatch[1]);
      return Response.json({
        id: eventMatch[2],
        principal_id: msg?.principal ?? "",
        client_metadata: msg?.body.client_metadata ?? null,
      });
    }
    return Response.json({ ok: true });
  };

  const domains = await openApplicationDomainsHost(directory, transport);
  const runtime = new RuntimeBridge(
    transport,
    {
      url: "http://127.0.0.1:49999",
      token: "gw-token",
      namespace,
      identityMode: "trusted_gateway",
    },
    undefined,
    true,
    { request: mockRuntimeFetch },
  );
  const bound = domains.bindRuntime(runtime);
  runtime.start();
  const app = new Application(transport, {
    runtime,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });

  try {
    const owner = app.session(localAccess);
    const spaces = await owner.ensurePlatformSpaces();
    const created = await owner.createCollaborator({
      name: "Dev Agent",
      kind: "agent",
      role: "developer",
      contextSharing: "shared",
    });

    const t1Id = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_for_dev",
      projectId: spaces.inboxId,
      title: "检查脚本并汇报",
      assigneeId: created.collaborator.actantId,
    });

    const auth = await app.authenticateApiToken(created.plaintext);
    assert.ok(auth?.collaborator);

    const collabSession = app.session(
      {
        principalId: auth.collaborator.principalId,
        actantId: auth.collaborator.actantId,
      },
      () => {},
      {
        authMode: "bearer",
        collaborator: auth.collaborator,
        scopes: auth.scopes,
      },
    );

    // Send collaborator message into S_collab (contextSharing: shared)
    const msgReply = await collabSession.platformMessage({
      body: "我这边已经拉取最新需求，开始排查。",
    });
    assert.ok(msgReply.entityId);
    await runtime.tick();
    assert.equal(postedMessages.length, 1);
    const sCollabSessionId = postedMessages[0]!.sessionId;

    // Verify S_collab mounted Owner's dialogue context C_owner!
    const createdSess = createdSessions.find((s) => s.id === sCollabSessionId);
    assert.ok(createdSess);
    assert.equal(
      (createdSess.body.mount as { context_id: string }).context_id,
      `mw-context-${namespace}`,
    );

    // Verify BOTH Owner and Collaborator principals were bound to S_collab
    const boundForSession = principalBindings
      .filter((b) => b.sessionId === sCollabSessionId)
      .map((b) => b.principal);
    assert.ok(boundForSession.includes(runtime.principalId(localAccess.principalId)));
    assert.ok(
      boundForSession.includes(
        runtime.principalId(created.collaborator.principalId),
      ),
    );

    // Verify Host-verified speaker prefix was prepended in posted message to Runtime
    const posted = postedMessages.find((m) => m.sessionId === sCollabSessionId);
    assert.ok(posted);
    const postedText = (
      posted.body.message as { content: { value: { text: string } } }
    ).content.value.text;
    assert.match(
      postedText,
      /^\[Host 已验证发言身份：Dev Agent \(外部协作 Agent · developer, actant=act_collab_/,
    );
    assert.match(postedText, /我这边已经拉取最新需求，开始排查。/);

    // Verify collaborator cannot send into Owner's default dialogue
    await assert.rejects(
      () =>
        collabSession.platformMessage({
          commandId: randomUUID(),
          operation: {
            type: "record-input",
            projectId: spaces.dialogueId,
            conversationId: spaces.dialogueId,
            targetActantId: morphzAgentAccess.actantId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            body: "尝试进入主人私人主对话",
          },
        }),
      /协作者只能发送到自己的专属对话/,
    );

    // Verify collaborator cannot request permissionMode override
    await assert.rejects(
      () =>
        collabSession.platformMessage({
          commandId: randomUUID(),
          operation: {
            type: "record-input",
            projectId: spaces.dialogueId,
            conversationId: created.collaborator.conversationId,
            targetActantId: morphzAgentAccess.actantId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            permissionMode: "full_access",
            body: "尝试提权",
          },
        }),
      /当前身份不能设置本次发送的审批方式|不支持该本机或控制操作/,
    );

    // Simulate Morphz handling S_collab turn and invoking Platform tools via RuntimePlatformAuthority:
    // Morphz CAN list collaborator's tasks and comment, CANNOT accept/complete/cancel them!
    const invocation = {
      job_id: "job_collab_1",
      tool_call_id: "call_collab_1",
      session_id: sCollabSessionId,
      context_id: `mw-context-${namespace}`,
      principal_id: runtime.principalId(created.collaborator.principalId),
      agent_id: "agent-main",
      thread_id: "thread_collab_1",
      target_id: "target-default",
    };
    await bound.authority.withInvocation(invocation, async (morphzActor) => {
      const tasks = await domains.work.service.listTasks(morphzActor, {});
      assert.deepEqual(
        tasks.map((t) => t.id),
        [t1Id],
      );
      await domains.work.service.commentTask(morphzActor, {
        commandId: randomUUID(),
        taskId: t1Id,
        body: "Morphz 转述 Dev Agent 进展",
      });
      await assert.rejects(
        () =>
          domains.work.service.reviewTask(morphzActor, {
            commandId: randomUUID(),
            taskId: t1Id,
            expectedRevision: 1,
            action: "accept",
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "forbidden",
      );
      await assert.rejects(
        () =>
          domains.work.service.completeTask(morphzActor, {
            commandId: randomUUID(),
            taskId: t1Id,
            expectedRevision: 1,
            completed: true,
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "forbidden",
      );
    });

    // Owner can observe S_collab and chime in cleanly
    const readGrant = await domains.work.authority.withSession(
      localAccess,
      () => {},
      (ownerActor) =>
        domains.content.platform.authorizeConversationRead(ownerActor, {
          projectId: spaces.dialogueId,
          conversationId: created.collaborator.conversationId,
        }),
    );
    assert.equal(readGrant.contextMode, "shared");
    await owner.platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: spaces.dialogueId,
        conversationId: created.collaborator.conversationId,
        targetActantId: morphzAgentAccess.actantId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "主人旁观插话：优先修复 P0 问题。",
      },
    });

    // Switch collaborator to isolated contextSharing and verify isolated context ID
    const isolatedCollab = await owner.createCollaborator({
      name: "Isolated Agent",
      kind: "agent",
      contextSharing: "isolated",
    });
    const isolatedAuth = await app.authenticateApiToken(isolatedCollab.plaintext);
    const isolatedSession = app.session(
      {
        principalId: isolatedAuth!.collaborator!.principalId,
        actantId: isolatedAuth!.collaborator!.actantId,
      },
      () => {},
      {
        authMode: "bearer",
        collaborator: isolatedAuth!.collaborator!,
        scopes: isolatedAuth!.scopes,
      },
    );
    const isoReply = await isolatedSession.platformMessage({
      commandId: randomUUID(),
      body: "独立上下文测试",
    });
    assert.ok(isoReply.entityId);
    await runtime.tick();
    assert.equal(createdSessions.length >= 2, true);
    const isoSessionId = createdSessions[1]!.id;
    const isoSess = createdSessions.find((s) => s.id === isoSessionId);
    assert.ok(isoSess);
    assert.equal(
      (isoSess.body.mount as { context_id: string }).context_id,
      `morphz-context-${namespace}-${createHash("sha256")
        .update(isolatedCollab.collaborator.conversationId)
        .digest("hex")
        .slice(0, 24)}`,
    );
  } finally {
    await bound.channels.stop();
    await bound.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Desktop openEmbeddedApplication 挂载 bearerOnly 本地 API 网关、写 local-api.json 并严格隔离鉴权", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-desktop-"));
  const profile = join(directory, "profile");
  mkdirSync(profile);
  const localApiFile = join(directory, "local-api.json");

  let host: Awaited<ReturnType<typeof openEmbeddedApplication>> | undefined;
  try {
    host = await openEmbeddedApplication(directory, profile);
    const localUrl = host.localApiUrl();
    assert.ok(localUrl?.startsWith("http://127.0.0.1:"));

    // Verify local-api.json permissions and schema (no plaintext token!)
    assert.equal(existsSync(localApiFile), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(localApiFile).mode & 0o777, 0o600);
    }
    const rawManifest = readFileSync(localApiFile, "utf8");
    const parsedManifest = JSON.parse(rawManifest) as {
      url: string;
      pid: number;
      startedAt: string;
    };
    assert.equal(parsedManifest.url, localUrl);
    assert.equal(parsedManifest.pid, process.pid);
    assert.doesNotMatch(rawManifest, /mz_col_|mz_pat_|token/i);

    // Health works without auth
    const healthRes = await fetch(`${localUrl}/api/health`);
    assert.equal(healthRes.status, 200);

    // Protected route without Bearer -> 401
    const unauthRes = await fetch(`${localUrl}/api/platform/whoami`);
    assert.equal(unauthRes.status, 401);

    // Non-API path on bearerOnly gateway -> 404
    const staticRes = await fetch(`${localUrl}/index.html`);
    assert.equal(staticRes.status, 404);

    // Create PAT & Collaborator via Owner IPC connection
    const boot = (await host.connection.call("platform.bootstrap")) as unknown as {
      csrfToken: string;
    };
    const spaces = (await host.connection.call("spaces.ensure", undefined, {
      identityGeneration: boot.csrfToken,
    })) as unknown as {
      inboxId: string;
      deskId: string;
    };
    const patRes = await fetch(`${localUrl}/api/platform/api-tokens`, {
      method: "POST",
      headers: {
        Authorization: "Bearer invalid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "bad" }),
    });
    assert.equal(patRes.status, 401);

    // Also verify local-api via standalone store/app with Bearer + HTTP roundtrip
    // First test browser Origin/Sec-Fetch-Site rejection on bearerOnly gateway
    const originRes = await fetch(`${localUrl}/api/platform/whoami`, {
      headers: {
        Authorization: "Bearer mz_col_00000000000000000000000000000000",
        Origin: "https://evil.example",
      },
    });
    assert.equal(originRes.status, 403);
    const secFetchRes = await fetch(`${localUrl}/api/platform/whoami`, {
      headers: {
        Authorization: "Bearer mz_col_00000000000000000000000000000000",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.equal(secFetchRes.status, 403);

    assert.ok(spaces.inboxId);
  } finally {
    await host?.close();
    assert.equal(existsSync(localApiFile), false);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("HTTP bearerOnly 网关按 Scope 白名单放行交付并阻止管理与决策端点", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-http-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const server = createAppServer(transport, {
    port: 0,
    webRoot: "",
    application: app,
    bearerOnly: true,
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const owner = app.session(localAccess);
    const spaces = await owner.ensurePlatformSpaces();
    const collab = await owner.createCollaborator({
      name: "HTTP Agent",
      kind: "agent",
    });
    const taskId = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "http_task_1",
      projectId: spaces.inboxId,
      title: "HTTP 交付测试",
      assigneeId: collab.collaborator.actantId,
    });
    const pat = await owner.createApiToken({ name: "Owner CLI" });

    // 1. Collaborator whoami
    const whoamiRes = await fetch(`${baseUrl}/api/platform/whoami`, {
      headers: { Authorization: `Bearer ${collab.plaintext}` },
    });
    assert.equal(whoamiRes.status, 200);
    const whoamiBody = (await whoamiRes.json()) as {
      actorType: string;
      actantId: string;
    };
    assert.equal(whoamiBody.actorType, "collaborator");
    assert.equal(whoamiBody.actantId, collab.collaborator.actantId);

    // 2. Collaborator blocked from admin/decision routes (403)
    for (const [method, path, body] of [
      ["GET", "/api/platform/collaborators", undefined],
      ["GET", "/api/platform/api-tokens", undefined],
      ["GET", "/api/model-settings/read", undefined],
      ["GET", "/api/platform/web-search-settings", undefined],
      [
        "POST",
        "/api/platform/tasks/complete",
        { commandId: randomUUID(), taskId, expectedRevision: 1, completed: true },
      ],
      [
        "POST",
        "/api/platform/tasks/review",
        {
          commandId: randomUUID(),
          taskId,
          expectedRevision: 1,
          action: "accept",
        },
      ],
      [
        "POST",
        "/api/platform/tasks/run-request",
        { commandId: randomUUID(), taskId, expectedRevision: 1 },
      ],
    ] as const) {
      const denied = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${collab.plaintext}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(denied.status, 403, `${method} ${path} should be 403`);
    }

    // 3. Collaborator delivers task via HTTP API -> succeeds & records collaborator author
    const deliverRes = await fetch(`${baseUrl}/api/platform/tasks/deliver`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${collab.plaintext}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        taskId,
        expectedRevision: 1,
        summary: "HTTP API 交付完成",
      }),
    });
    assert.equal(deliverRes.status, 200);

    const taskAfter = await owner.platformTaskHead({ taskId });
    assert.equal(taskAfter.delivery, "ready");
    const responses = await owner.listPlatformTaskResponses({ taskId });
    assert.equal(responses[0]!.authorActantId, collab.collaborator.actantId);
    assert.equal(responses[0]!.kind, "agent_update");

    // 4. Owner PAT can inspect collaborators & accept task
    const listCollabRes = await fetch(`${baseUrl}/api/platform/collaborators`, {
      headers: { Authorization: `Bearer ${pat.plaintext}` },
    });
    assert.equal(listCollabRes.status, 200);
    const collabs = (await listCollabRes.json()) as Array<{ id: string }>;
    assert.equal(collabs.some((c) => c.id === collab.collaborator.id), true);

    const reviewRes = await fetch(`${baseUrl}/api/platform/tasks/review`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pat.plaintext}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        taskId,
        expectedRevision: 2,
        action: "accept",
      }),
    });
    assert.equal(reviewRes.status, 200);

    // 5. Documents write tolerates Content-Type: application/json; charset=utf-8
    const docCreateRes = await fetch(`${baseUrl}/api/platform/documents`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pat.plaintext}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        objectId: "charset_doc_1",
        projectId: spaces.deskId,
        title: "Charset 兼容测试",
        markdown: "# ok",
      }),
    });
    assert.equal(docCreateRes.status, 200);

    // 6. LocalApplicationConnection + HttpApplicationClient expose all 9 logical methods
    const localConn = new LocalApplicationConnection(app);
    const bootInfo = (await localConn.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const genOpts = { identityGeneration: bootInfo.csrfToken };
    const whoLocal = (await localConn.call(
      "platform.whoami",
      undefined,
      genOpts,
    )) as { actorType: string };
    assert.equal(whoLocal.actorType, "owner");

    const createdViaConn = (await localConn.call(
      "collaborators.create",
      { name: "IPC Agent", kind: "agent" },
      genOpts,
    )) as { collaborator: { id: string; actantId: string } };
    const listedViaConn = (await localConn.call(
      "collaborators.list",
      {},
      genOpts,
    )) as Array<{ id: string }>;
    assert.equal(
      listedViaConn.some((c) => c.id === createdViaConn.collaborator.id),
      true,
    );
    await localConn.call(
      "collaborators.update",
      { collaboratorId: createdViaConn.collaborator.id, role: "qa" },
      genOpts,
    );
    const issuedTok = (await localConn.call(
      "api-tokens.create",
      { collaboratorId: createdViaConn.collaborator.id, name: "IPC Extra" },
      genOpts,
    )) as { token: { id: string } };
    const tokList = (await localConn.call(
      "api-tokens.list",
      { collaboratorId: createdViaConn.collaborator.id },
      genOpts,
    )) as Array<{ id: string }>;
    assert.equal(
      tokList.some((t) => t.id === issuedTok.token.id),
      true,
    );
    await localConn.call(
      "api-tokens.revoke",
      { tokenId: issuedTok.token.id },
      genOpts,
    );
    await localConn.call(
      "collaborators.revoke",
      { collaboratorId: createdViaConn.collaborator.id },
      genOpts,
    );

    const bearerHttp = new HttpApplicationClient(baseUrl, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete("origin");
      headers.set("Authorization", `Bearer ${pat.plaintext}`);
      return fetch(input, { ...init, headers });
    });
    const whoHttp = (await bearerHttp.call("platform.whoami")) as {
      actorType: string;
    };
    assert.equal(whoHttp.actorType, "owner");
    const deliveredTaskId = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "http_client_deliver_1",
      projectId: spaces.inboxId,
      title: "HttpApplicationClient deliver",
      assigneeId: collab.collaborator.actantId,
    });
    const collabBearerHttp = new HttpApplicationClient(baseUrl, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete("origin");
      headers.set("Authorization", `Bearer ${collab.plaintext}`);
      return fetch(input, { ...init, headers });
    });
    await collabBearerHttp.call("tasks.deliver", {
      commandId: randomUUID(),
      taskId: deliveredTaskId,
      expectedRevision: 1,
      summary: "Delivered via HttpApplicationClient",
    });
    const deliveredAfter = await owner.platformTaskHead({
      taskId: deliveredTaskId,
    });
    assert.equal(deliveredAfter.delivery, "ready");

    // Verify indexed assigneeId filter in tasks.list returns only collaborator's tasks
    const ownerOnlyTaskId = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "owner_only_filter_check",
      projectId: spaces.inboxId,
      title: "Owner personal task",
      assigneeId: "local-human",
    });
    const collabTasks = (await bearerHttp.call("tasks.list", {
      assigneeId: collab.collaborator.actantId,
      limit: 20,
    })) as Array<{ id: string; assigneeId: string }>;
    assert.equal(
      collabTasks.some((t) => t.id === deliveredTaskId),
      true,
    );
    assert.equal(
      collabTasks.some((t) => t.id === ownerOnlyTaskId),
      false,
    );
    assert.ok(
      collabTasks.every((t) => t.assigneeId === collab.collaborator.actantId),
    );
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Platform SQLite 从 v23 迁移到 v25：自动回填常见驱动并支持调用记录键集分页与异常清理", async () => {
  assert.equal(schemaHash(platformV23Sql), platformV23Hash);
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-v23-"));
  const filename = join(directory, "platform.sqlite");
  const now = "2026-12-15T00:00:00.000Z";
  try {
    const db = new DatabaseSync(filename);
    try {
      db.exec(platformV23Sql);
      db.exec(
        "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK(version > 0),schema_sha256 TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO platform_schema_version VALUES(23,?)").run(
        platformV23Hash,
      );
      db.prepare("INSERT INTO tenants VALUES('tenant-a',?)").run(now);
      db.prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('tenant-a',1,1,1,1,1,0,1)",
      ).run();
      db.prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('tenant-a','proj-dlg','dialogue',?,'对话',1,?,?)",
      ).run(localAccess.principalId, now, now);
      db.prepare(
        "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES('tenant-a','conv_cx','proj-dlg','named','Codex',1,?,?)",
      ).run(now, now);
      db.prepare(
        "INSERT INTO collaborators(collaborator_id,tenant_id,owner_principal_id,principal_id,actant_id,conversation_id,name,kind,role,status,scopes_json,project_access,project_ids_json,unfiled_task_access,unfiled_doc_access,context_sharing,created_at,updated_at,revoked_at) VALUES('col_cx','tenant-a',?,'collab_cx','act_collab_cx','conv_cx','Codex','agent','开发','active','[\"tasks:read\"]','none','[]','assigned','linked','shared',?,?,NULL)",
      ).run(localAccess.principalId, now, now);
    } finally {
      db.close();
    }

    const store = await PlatformStore.sqlite(filename, {
      resolveActor: async () => ({
        tenantId: "tenant-a",
        principalId: localAccess.principalId,
        actantId: localAccess.actantId,
        kind: "human" as const,
        runtimeInputId: null,
      }),
      resolveActant: async () => ({
        principalId: localAccess.principalId,
        kind: "human" as const,
      }),
      resolveProjectAgent: async () => morphzAgentAccess,
      verifyApplicationObject: async () => true,
    });
    try {
      const migrated = await store.getCollaborator(
        { credential: "owner" },
        "col_cx",
      );
      assert.equal(migrated.outbound_driver, "codex");
      assert.equal(migrated.outbound_enabled, true);
      assert.equal(migrated.outbound_permission_policy, "inherit");
      assert.equal(migrated.outbound_allow_background, false);

      await store.createCollaboratorInvocation(
        { credential: "owner" },
        {
          invocationId: "inv_1",
          collaboratorId: "col_cx",
          conversationId: "conv_cx",
          driver: "codex",
          prompt: "检查 v1",
          cwd: "/tmp/repo",
          permissionMode: "readonly",
          startedAt: "2026-12-15T01:00:00.000Z",
        },
      );
      await store.createCollaboratorInvocation(
        { credential: "owner" },
        {
          invocationId: "inv_2",
          collaboratorId: "col_cx",
          conversationId: "conv_cx",
          driver: "codex",
          prompt: "检查 v2",
          cwd: "/tmp/repo",
          permissionMode: "workspace-write",
          startedAt: "2026-12-15T02:00:00.000Z",
        },
      );
      await store.updateCollaboratorInvocationInternal("tenant-a", "inv_2", {
        status: "completed",
        externalSessionId: "thr_abc",
        outputText: "已完成排查",
        exitCode: 0,
      });

      const page1 = await store.listCollaboratorInvocations(
        { credential: "owner" },
        { collaboratorId: "col_cx", limit: 1 },
      );
      assert.equal(page1.length, 1);
      assert.equal(page1[0]!.invocation_id, "inv_2");
      assert.equal(page1[0]!.external_session_id, "thr_abc");

      const page2 = await store.listCollaboratorInvocations(
        { credential: "owner" },
        {
          collaboratorId: "col_cx",
          limit: 1,
          after: {
            createdAt: page1[0]!.created_at,
            invocationId: page1[0]!.invocation_id,
          },
        },
      );
      assert.equal(page2.length, 1);
      assert.equal(page2[0]!.invocation_id, "inv_1");
      assert.equal(page2[0]!.status, "running");

      const fixedCount = await store.failOrphanedRunningInvocations("tenant-a");
      assert.equal(fixedCount, 1);
      const orphanAfter = await store.getCollaboratorInvocation(
        { credential: "owner" },
        "inv_1",
      );
      assert.equal(orphanAfter.status, "failed");
      assert.match(orphanAfter.error_message ?? "", /服务重启/);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("专注执行协作者（projectAccess=none）可读写指派给自己的项目内事项与关联资料，隔离同项目其他记录且查询走索引", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-focused-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const owner = app.session(localAccess);

  try {
    await owner.ensurePlatformSpaces();
    const projectId = await owner.createPlatformProject({
      commandId: randomUUID(),
      projectId: "proj_morphz_focused",
      title: "Morphz",
    });

    const created = await owner.createCollaborator({
      name: "Focused Agent",
      kind: "agent",
      role: "开发",
      projectAccess: "none",
      unfiledTaskAccess: "assigned",
      unfiledDocAccess: "linked",
      scopes: [
        "tasks:read",
        "tasks:comment",
        "tasks:deliver",
        "docs:read",
        "chat:send",
        "chat:read",
      ],
    });

    const tAssigned1 = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_proj_assigned_1",
      projectId,
      title: "指派给协作者的项目事项 1",
      description: "需要协作者处理",
      assigneeId: created.collaborator.actantId,
    });
    const tAssigned2 = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_proj_assigned_2",
      projectId,
      title: "指派给协作者的项目事项 2",
      assigneeId: created.collaborator.actantId,
    });
    const tOther = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_proj_other",
      projectId,
      title: "同项目未指派事项",
      assigneeId: localAccess.actantId,
    });

    const docLinked = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: "doc_proj_linked",
      projectId,
      title: "指派事项关联文档",
      markdown: "项目内关联设计说明书",
    });
    const docPrivate = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: "doc_proj_private",
      projectId,
      title: "同项目私密文档",
      markdown: "未关联到指派事项，不应可见",
    });

    await owner.linkPlatformWork({
      commandId: randomUUID(),
      fromId: tAssigned1,
      toId: docLinked.contentId,
      kind: "references",
      reason: "任务参考资料",
    });

    const auth = await app.authenticateApiToken(created.plaintext);
    assert.ok(auth?.collaborator);
    const makeSession = (collabView = auth!.collaborator!) =>
      app.session(
        {
          principalId: collabView.principalId,
          actantId: collabView.actantId,
        },
        () => {},
        {
          authMode: "bearer",
          collaborator: collabView,
          scopes: auth!.scopes,
          tokenId: auth!.tokenId,
          tokenPrefix: auth!.tokenPrefix,
        },
      );
    const collabSession = makeSession();

    // 1. Task visibility across listPlatformTasks({}), listPlatformTasks({ projectId }), taskCounts, platformTaskHead
    const listedAll = await collabSession.listPlatformTasks({});
    assert.deepEqual(
      listedAll.map((t) => t.id).sort(),
      [tAssigned1, tAssigned2].sort(),
    );
    const listedProj = await collabSession.listPlatformTasks({ projectId });
    assert.deepEqual(
      listedProj.map((t) => t.id).sort(),
      [tAssigned1, tAssigned2].sort(),
    );
    const counts = await collabSession.platformTaskCounts();
    assert.equal(counts.find((c) => c.projectId === projectId)?.total, 2);

    // Pagination advancement (limit=1 + after cursor)
    const page1 = await collabSession.listPlatformTasks({ limit: 1 });
    assert.equal(page1.length, 1);
    const page2 = await collabSession.listPlatformTasks({
      limit: 1,
      after: { orderRank: page1[0]!.orderRank, taskId: page1[0]!.id },
    });
    assert.equal(page2.length, 1);
    assert.notEqual(page2[0]!.id, page1[0]!.id);

    const head = await collabSession.platformTaskHead({ taskId: tAssigned1 });
    assert.equal(head.id, tAssigned1);
    await assert.rejects(
      () => collabSession.platformTaskHead({ taskId: tOther }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
    // Project metadata itself remains hidden without projects:read / projectAccess
    assert.deepEqual(await collabSession.listPlatformProjects({}).catch(() => []), []);

    // 2. Comment & Deliver allowed on assigned project task; create/review/complete forbidden
    await collabSession.commentPlatformTask({
      commandId: randomUUID(),
      taskId: tAssigned1,
      body: "正在处理项目内指派事项",
    });
    await collabSession.deliverPlatformTask({
      commandId: randomUUID(),
      taskId: tAssigned1,
      expectedRevision: 1,
      summary: "已完成项目内指派事项并自测",
    });
    const afterDeliver = await owner.platformTaskHead({ taskId: tAssigned1 });
    assert.equal(afterDeliver.delivery, "ready");
    assert.equal(afterDeliver.revision, 2);

    await assert.rejects(
      () =>
        collabSession.createPlatformTask({
          commandId: randomUUID(),
          taskId: "task_proj_illegal_create",
          projectId,
          title: "越权在未开放项目新建",
          assigneeId: created.collaborator.actantId,
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        collabSession.reviewPlatformTask({
          commandId: randomUUID(),
          taskId: tAssigned1,
          expectedRevision: 2,
          action: "accept",
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        collabSession.completePlatformTask({
          commandId: randomUUID(),
          taskId: tAssigned1,
          expectedRevision: 2,
          completed: true,
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );

    // 3. Linked project content readable; unlinked project content forbidden; project content write forbidden
    const docsAll = await collabSession.listPlatformContent({});
    assert.deepEqual(
      docsAll.map((d) => d.id),
      [docLinked.contentId],
    );
    const docsInProj = await collabSession.listPlatformContent({ projectId });
    assert.deepEqual(
      docsInProj.map((d) => d.id),
      [docLinked.contentId],
    );
    const readLinked = await collabSession.readPlatformObject({
      contentId: docLinked.contentId,
    });
    assert.match(quotedText(readLinked.content), /关联设计说明书/);
    await assert.rejects(
      () =>
        collabSession.readPlatformObject({
          contentId: docPrivate.contentId,
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError &&
        (err.code === "forbidden" || err.code === "not_found"),
    );
    await assert.rejects(
      () =>
        collabSession.createPlatformDocument({
          commandId: randomUUID(),
          objectId: "doc_proj_illegal_write",
          projectId,
          title: "越权新建项目资料",
          markdown: "forbidden",
        }),
      /docs:write|协作者无权访问这个项目|forbidden/,
    );

    // 4. Updating collaborator to unfiledTaskAccess=none & unfiledDocAccess=none revokes project-task visibility
    await owner.updateCollaborator(created.collaborator.id, {
      unfiledTaskAccess: "none",
      unfiledDocAccess: "none",
      projectAccess: "none",
    });
    const reAuth = await app.authenticateApiToken(created.plaintext);
    assert.ok(reAuth?.collaborator);
    const lockedSession = makeSession(reAuth.collaborator);
    assert.deepEqual(await lockedSession.listPlatformTasks({}), []);
    await assert.rejects(
      () => lockedSession.platformTaskHead({ taskId: tAssigned1 }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
    assert.deepEqual(await lockedSession.listPlatformContent({}), []);

    // 5. Verify SQLite EXPLAIN QUERY PLAN uses indexes for the new collaboratorTaskWhere query
    const checkDb = new DatabaseSync(join(directory, "platform.sqlite"), {
      readOnly: true,
    });
    try {
      const planRows = checkDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT t.task_id
           FROM tasks t
           JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id
           JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id
           WHERE t.tenant_id=? AND m.principal_id=? AND t.deleted_at IS NULL
             AND p.archived_at IS NULL AND p.deleted_at IS NULL
             AND ((p.kind='project' AND t.assignee_id=?) OR (p.kind IN ('inbox','desk') AND p.owner_principal_id=? AND t.assignee_id=?))
           ORDER BY t.order_rank,t.task_id LIMIT 50`,
        )
        .all(
          created.collaborator.tenantId,
          localAccess.principalId,
          created.collaborator.actantId,
          localAccess.principalId,
          created.collaborator.actantId,
        ) as Array<{ detail: string }>;
      const planText = planRows.map((r) => r.detail).join("\n");
      assert.match(planText, /USING (?:COVERING )?INDEX/);
      assert.doesNotMatch(planText, /\bSCAN t\b/);

      // Verify updated collaboratorTaskWhere predicate with OR t.created_by_actant_id=? still avoids table scan
      const selfPlanRows = checkDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT t.task_id
           FROM tasks t
           JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id
           JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id
           WHERE t.tenant_id=? AND m.principal_id=? AND t.deleted_at IS NULL
             AND p.archived_at IS NULL AND p.deleted_at IS NULL
             AND ((p.kind='project' AND (t.assignee_id=? OR t.created_by_actant_id=?)) OR (p.kind IN ('inbox','desk') AND p.owner_principal_id=? AND (t.assignee_id=? OR t.created_by_actant_id=?)))
           ORDER BY t.order_rank,t.task_id LIMIT 50`,
        )
        .all(
          created.collaborator.tenantId,
          localAccess.principalId,
          created.collaborator.actantId,
          created.collaborator.actantId,
          localAccess.principalId,
          created.collaborator.actantId,
          created.collaborator.actantId,
        ) as Array<{ detail: string }>;
      const selfPlanText = selfPlanRows.map((r) => r.detail).join("\n");
      assert.match(selfPlanText, /USING (?:COVERING )?INDEX/);
      assert.doesNotMatch(selfPlanText, /\bSCAN t\b/);
    } finally {
      checkDb.close();
    }
  } finally {
    await domains.close();
    await transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("受限协作者可读取、评论和修改自己创建的无项目事项但不可越权交付或查看他人事项", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-self-task-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });

  try {
    const owner = app.session(localAccess, () => {});
    const spaces = await owner.ensurePlatformSpaces();
    const created = await owner.createCollaborator({
      name: "Codex Creator",
      kind: "agent",
      unfiledTaskAccess: "assigned",
      unfiledDocAccess: "linked",
      projectAccess: "none",
      scopes: [
        "tasks:read",
        "tasks:write",
        "tasks:comment",
        "tasks:deliver",
        "chat:read",
        "chat:send",
      ],
    });
    const auth = await app.authenticateApiToken(created.plaintext);
    assert.ok(auth?.collaborator);
    const collabSession = app.session(
      {
        principalId: auth.collaborator.principalId,
        actantId: auth.collaborator.actantId,
      },
      () => {},
      {
        authMode: "bearer",
        collaborator: auth.collaborator,
        scopes: auth.scopes,
        tokenId: auth.tokenId,
        tokenPrefix: auth.tokenPrefix,
      },
    );

    // Owner creates an task assigned to owner — restricted collaborator still cannot read it
    const otherTaskId = "task_other_unassigned";
    await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: otherTaskId,
      projectId: spaces.inboxId,
      title: "主人个人事项",
      assigneeId: localAccess.actantId,
    });

    // Restricted collaborator creates a task in inbox assigned to owner
    const selfTaskId = "task_self_created";
    await collabSession.createPlatformTask({
      commandId: randomUUID(),
      taskId: selfTaskId,
      projectId: spaces.inboxId,
      title: "协作者自建待办",
      assigneeId: localAccess.actantId,
    });

    const listed = await collabSession.listPlatformTasks({});
    assert.deepEqual(
      listed.map((t) => t.id),
      [selfTaskId],
    );

    const head = await collabSession.platformTaskHead({ taskId: selfTaskId });
    assert.equal(head.title, "协作者自建待办");

    await collabSession.revisePlatformTask({
      commandId: randomUUID(),
      taskId: selfTaskId,
      expectedRevision: 1,
      title: "协作者自建待办（已补充）",
    });

    await collabSession.commentPlatformTask({
      commandId: randomUUID(),
      taskId: selfTaskId,
      body: "补充记录上下文",
    });

    // Self-created unassigned task still cannot be delivered unless assigned
    await assert.rejects(
      () =>
        collabSession.deliverPlatformTask({
          commandId: randomUUID(),
          taskId: selfTaskId,
          expectedRevision: 2,
          summary: "越权交付",
        }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );

    // Other owner task stays forbidden
    await assert.rejects(
      () => collabSession.platformTaskHead({ taskId: otherTaskId }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );
  } finally {
    await domains.close();
    await transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("HTTP 接口支持直接发起协作者调用并隔离桌面桥接轮询与回传权限", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-http-bridge-"));
  const repoDir = join(directory, "repo");
  mkdirSync(repoDir, { recursive: true });
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const invoker = new CollaboratorInvoker({
    platform: domains.content.platform,
  });
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    collaboratorInvoker: invoker,
  });
  const webRoot = join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  const server = createAppServer(transport, {
    port: 0,
    webRoot,
    application: app,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    collaboratorInvoker: invoker,
  });

  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const owner = app.session(localAccess, () => {});
    const agyCollab = await owner.createCollaborator({
      name: "Antigravity",
      kind: "agent",
      outboundDriver: "agy",
      outboundDefaultCwd: repoDir,
      outboundPermissionPolicy: "workspace-write",
    });
    const codexCollab = await owner.createCollaborator({
      name: "Codex",
      kind: "agent",
      outboundDriver: "codex",
      outboundDefaultCwd: repoDir,
    });
    const ownerToken = await owner.createApiToken({ name: "owner-cli" });

    // Initial bridge poll by Antigravity marks bridge online cleanly
    const poll1 = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: { Authorization: `Bearer ${agyCollab.plaintext}` },
      },
    );
    assert.equal(poll1.status, 200);
    const poll1Json = (await poll1.json()) as { invocations: unknown[] };
    assert.deepEqual(poll1Json.invocations, []);

    // Codex token cannot poll for agy driver
    const codexPoll = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: { Authorization: `Bearer ${codexCollab.plaintext}` },
      },
    );
    assert.equal(codexPoll.status, 403);

    // Bridge status reports ui-bridge connected
    const statusRes = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/bridge-status`,
      {
        headers: { Authorization: `Bearer ${ownerToken.plaintext}` },
      },
    );
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      connected: boolean;
      mode: string;
    };
    assert.equal(statusJson.connected, true);
    assert.equal(statusJson.mode, "ui-bridge");

    // Collaborator cannot invoke itself via owner-only direct invoke endpoint
    const illegalInvoke = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/invoke`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: "forbidden" }),
      },
    );
    assert.equal(illegalInvoke.status, 403);

    // Owner triggers direct invocation -> returns immediately in running state and wakes bridge poll
    const invokeRes = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/invoke`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "检查桥接状态",
          workingDirectory: repoDir,
          permissionMode: "readonly",
        }),
      },
    );
    assert.equal(invokeRes.status, 200);
    const inv = (await invokeRes.json()) as {
      id: string;
      status: string;
      initiatedByInputId: string | null;
    };
    assert.equal(inv.status, "running");
    assert.equal(inv.initiatedByInputId, null);

    // Polling receives the queued bridge invocation exactly once
    const poll2 = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: { Authorization: `Bearer ${agyCollab.plaintext}` },
      },
    );
    assert.equal(poll2.status, 200);
    const poll2Json = (await poll2.json()) as {
      invocations: Array<{ id: string }>;
    };
    assert.deepEqual(
      poll2Json.invocations.map((i) => i.id),
      [inv.id],
    );

    const poll3 = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: { Authorization: `Bearer ${agyCollab.plaintext}` },
      },
    );
    const poll3Json = (await poll3.json()) as { invocations: unknown[] };
    assert.deepEqual(poll3Json.invocations, []);

    // Codex cannot report Antigravity's invocation
    const illegalReport = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/invocations/${inv.id}/report`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${codexCollab.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "completed", outputText: "hack" }),
      },
    );
    assert.equal(illegalReport.status, 403);

    // Antigravity bridge reports completion
    const reportRes = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/invocations/${inv.id}/report`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          status: "completed",
          externalSessionId: "agy_conv_42",
          outputText: "桌面端已完成执行。",
          exitCode: 0,
        }),
      },
    );
    assert.equal(reportRes.status, 200);
    const reported = (await reportRes.json()) as {
      status: string;
      externalSessionId: string;
      outputText: string;
    };
    assert.equal(reported.status, "completed");
    assert.equal(reported.externalSessionId, "agy_conv_42");
    assert.equal(reported.outputText, "桌面端已完成执行。");

    // Antigravity bridge pushes live sessions -> owner reads merged sessions -> collaborator token is denied GET /sessions
    const syncSessionsRes = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/sessions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          driver: "agy",
          sessions: [
            { id: "agy_conv_42", title: "桌面协作窗口", updatedAt: "2026-12-18T03:00:00.000Z" },
            { id: "agy_conv_99", title: "云端设计讨论", updatedAt: "2026-12-18T02:00:00.000Z" },
          ],
        }),
      },
    );
    assert.equal(syncSessionsRes.status, 200);

    const listSessionsRes = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/sessions`,
      {
        headers: { Authorization: `Bearer ${ownerToken.plaintext}` },
      },
    );
    assert.equal(listSessionsRes.status, 200);
    const sessionsJson = (await listSessionsRes.json()) as {
      sessions: Array<{ id: string; title: string; source: string }>;
    };
    assert.deepEqual(
      sessionsJson.sessions.map((s) => `${s.id}:${s.title}:${s.source}`),
      ["agy_conv_42:桌面协作窗口:bridge", "agy_conv_99:云端设计讨论:bridge"],
    );

    const forbiddenSessionsRes = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/sessions`,
      {
        headers: { Authorization: `Bearer ${codexCollab.plaintext}` },
      },
    );
    assert.equal(forbiddenSessionsRes.status, 403);

    // An idle bridge can reuse a socket forever unless a draining server
    // closes the long-poll response after delivering it.
    const pendingPoll = fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=1`,
      { headers: { Authorization: `Bearer ${agyCollab.plaintext}` } },
    );
    server.closeStreams();
    const draining = await pendingPoll;
    assert.equal(draining.status, 200);
    assert.equal(draining.headers.get("connection"), "close");
    assert.deepEqual(await draining.json(), { invocations: [] });
  } finally {
    invoker.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    await transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("协作房间 @Morphz 仅在 Runtime 请求中单向注入最近外部对话摘录，保持持久化输入干净、重试幂等且不回流给外部伙伴", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-mention-rt-"));
  const repoDir = join(directory, "repo");
  mkdirSync(repoDir, { recursive: true });
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const namespace = "collab-mention-ns";

  const postedMessages: Array<{
    sessionId: string;
    body: Record<string, unknown>;
  }> = [];
  const polledExternalPrompts: string[] = [];

  const createdSessions: Array<{ id: string; body: Record<string, unknown> }> = [];
  const mockRuntimeFetch = async (
    rawUrl: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(
      typeof rawUrl === "string"
        ? rawUrl
        : rawUrl instanceof URL
          ? rawUrl.toString()
          : rawUrl.url,
    );
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const principal = headers.get("x-morphz-principal") ?? "";
    const parsedBody = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    if (url.pathname === "/api/session-io/capabilities") {
      return Response.json({
        enabled: true,
        directed_input: true,
        client_metadata: true,
        lanes: true,
        browser_edge: false,
        initial_postures: ["work"],
        formats: [
          { definition: { id: "morphz.application.input", version: "17" } },
          { definition: { id: "morphz.application.collaborator", version: "18" } },
        ],
      });
    }
    if (url.pathname === "/api/models") {
      return Response.json({ models: [{ alias: "gpt-test", label: "Test" }] });
    }
    if (url.pathname === "/api/events/stream") {
      return new Response("", {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (
      url.pathname === "/api/admin/status" ||
      url.pathname === "/api/admin/inference"
    ) {
      return Response.json({
        started: true,
        model: "gpt-test",
        initial_session_evaluation: true,
        ready: true,
      });
    }
    if (url.pathname === "/api/sessions" && method === "GET") {
      return Response.json({ sessions: [] });
    }
    if (url.pathname === "/api/sessions" && method === "POST") {
      const id = String(parsedBody!.id);
      const mount = parsedBody!.mount as { context_id: string };
      createdSessions.push({ id, body: parsedBody! });
      return Response.json({
        id,
        title: String(parsedBody!.title ?? "Morphz"),
        context_id: mount.context_id,
        permission_mode: "request_approval",
        sandbox_mode: null,
        model_alias: "gpt-test",
        reasoning_effort: null,
      });
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (sessionMatch && method === "GET") {
      const existing = createdSessions.find((s) => s.id === sessionMatch[1]);
      if (!existing) return Response.json({ error: "not_found" }, { status: 404 });
      const mount = existing.body.mount as { context_id: string };
      return Response.json({
        id: existing.id,
        title: String(existing.body.title ?? "Morphz"),
        context_id: mount.context_id,
        permission_mode: "request_approval",
        sandbox_mode: null,
      });
    }
    const principalMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(
      url.pathname,
    );
    if (principalMatch) {
      const existing = createdSessions.find((s) => s.id === principalMatch[1]);
      const contextId = existing
        ? (existing.body.mount as { context_id: string }).context_id
        : "";
      return Response.json({
        principal_id: principal,
        session_id: principalMatch[1],
        context_id: contextId,
        capabilities: ["session_turn_control", "session_schedules"],
      });
    }
    const policyMatch = /^\/api\/sessions\/([^/]+)\/policy$/.exec(url.pathname);
    if (policyMatch && method === "PATCH") {
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/timeline") && method === "GET") {
      return Response.json({ entries: [], next_before: null, text_only: true });
    }
    const ioMatch = /^\/api\/sessions\/([^/]+)\/io\/messages$/.exec(url.pathname);
    if (ioMatch && method === "POST") {
      postedMessages.push({ sessionId: ioMatch[1]!, body: parsedBody! });
      return Response.json({
        accepted: true,
        event_id: `evt_m_${postedMessages.length}`,
        root_id: `root_m_${postedMessages.length}`,
        client_message_id: String(parsedBody!.client_message_id),
      });
    }
    return Response.json({ ok: true });
  };

  const domains = await openApplicationDomainsHost(directory, transport);
  const runtime = new RuntimeBridge(
    transport,
    {
      url: "http://127.0.0.1:49998",
      token: "gw-token",
      namespace,
      identityMode: "trusted_gateway",
    },
    undefined,
    true,
    { request: mockRuntimeFetch },
  );
  const bound = domains.bindRuntime(runtime);
  const invoker = new CollaboratorInvoker({
    platform: domains.content.platform,
    binaryResolver: () => null,
  });
  runtime.start();
  const app = new Application(transport, {
    runtime,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    collaboratorInvoker: invoker,
    localFiles: {
      storagePath: join(directory, "local-files.sqlite"),
      allDirectoriesForPrincipal: () => [
        { root: repoDir, name: "repo", projectId: "p1", mode: "read-write" },
      ],
    } as never,
  });
  const server = createAppServer(transport, {
    port: 0,
    webRoot: "",
    application: app,
    platformWork: domains.work,
    bearerOnly: false,
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const owner = app.session(localAccess);
    const spaces = await owner.ensurePlatformSpaces();
    const agyCollab = await owner.createCollaborator({
      name: "Antigravity",
      kind: "agent",
      outboundDriver: "agy",
      outboundEnabled: true,
      outboundDefaultCwd: repoDir,
    });
    const codexCollab = await owner.createCollaborator({
      name: "Codex",
      kind: "agent",
      outboundDriver: "codex",
      outboundEnabled: true,
      outboundDefaultCwd: repoDir,
    });
    const ownerToken = await owner.createApiToken({ name: "Owner UI" });

    // Bring Antigravity bridge online and record an external invocation in Agy room
    const poll1 = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      { headers: { Authorization: `Bearer ${agyCollab.plaintext}` } },
    );
    assert.equal(poll1.status, 200);

    const firstInvoke = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/invoke`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          conversationId: agyCollab.collaborator.conversationId,
          prompt: "检查登录接口超时原因",
          workingDirectory: repoDir,
          permissionMode: "readonly",
        }),
      },
    );
    assert.equal(firstInvoke.status, 200);
    const firstInv = (await firstInvoke.json()) as { id: string };

    const pollWork1 = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      { headers: { Authorization: `Bearer ${agyCollab.plaintext}` } },
    );
    const pollWork1Json = (await pollWork1.json()) as {
      invocations: Array<{ id: string; prompt: string }>;
    };
    assert.equal(pollWork1Json.invocations.length, 1);

    await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/invocations/${firstInv.id}/report`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          status: "completed",
          outputText: "发现 auth/login.ts 缺少数据库连接池超时释放。",
          exitCode: 0,
        }),
      },
    );

    // Owner sends @Morphz inside Antigravity room
    const morphzCommandId = randomUUID();
    const morphzOperation = {
      type: "record-input" as const,
      projectId: spaces.dialogueId,
      conversationId: agyCollab.collaborator.conversationId,
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body: "@Morphz 你觉得 Antigravity 刚才的排查方向靠谱吗？",
      application: {
        id: "morphz.collaborators",
        version: "1.0.0",
        collaboratorId: agyCollab.collaborator.id,
      },
      targetActantId: morphzAgentAccess.actantId,
    };
    await owner.platformMessage({
      commandId: morphzCommandId,
      operation: morphzOperation,
    });
    await runtime.tick();

    // 1. Runtime payload received recent room invocation context one-way
    assert.equal(postedMessages.length, 1);
    const runtimeText = (
      postedMessages[0]!.body.message as { content: { value: { text: string } } }
    ).content.value.text;
    assert.match(runtimeText, /\[当前协作房间最近外部对话记录\]/);
    assert.match(runtimeText, /检查登录接口超时原因/);
    assert.match(runtimeText, /auth\/login\.ts 缺少数据库连接池超时释放/);
    assert.match(runtimeText, /@Morphz 你觉得 Antigravity 刚才的排查方向靠谱吗？/);

    // 2. Persisted platformSource.body (recorded in client_metadata.source and runtime state) stayed clean (no injected system context)
    const clientMetadata = postedMessages[0]!.body.client_metadata as {
      source?: { body?: string };
    };
    assert.equal(
      clientMetadata?.source?.body,
      "@Morphz 你觉得 Antigravity 刚才的排查方向靠谱吗？",
    );
    const runtimeDeliveries = (
      runtime as unknown as {
        state: { deliveries: Array<{ inputId: string; platformSource?: { body: string } }> };
      }
    ).state.deliveries;
    const delivery = runtimeDeliveries.find((d) => d.inputId === morphzCommandId);
    assert.equal(
      delivery?.platformSource?.body,
      "@Morphz 你觉得 Antigravity 刚才的排查方向靠谱吗？",
    );

    // 3. Even if a second external invocation is added, retrying the SAME commandId stays idempotent (no conflict!)
    const extraInv = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/invoke`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          conversationId: agyCollab.collaborator.conversationId,
          prompt: "另外再查一下 Redis 连接配置",
          workingDirectory: repoDir,
          permissionMode: "readonly",
        }),
      },
    );
    assert.equal(extraInv.status, 200);
    const extraInvJson = (await extraInv.json()) as { id: string };
    const pollWork2 = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      { headers: { Authorization: `Bearer ${agyCollab.plaintext}` } },
    );
    const pollWork2Json = (await pollWork2.json()) as {
      invocations: Array<{ id: string; prompt: string }>;
    };
    polledExternalPrompts.push(...pollWork2Json.invocations.map((i) => i.prompt));

    // Retry same Morphz commandId -> must NOT throw DomainError("conflict")
    const retryReceipt = await owner.platformMessage({
      commandId: morphzCommandId,
      operation: morphzOperation,
    });
    assert.equal(retryReceipt.commandId, morphzCommandId);

    // 4. External partner prompt NEVER receives Morphz's conversation text or room context header
    assert.equal(polledExternalPrompts.length, 1);
    assert.equal(polledExternalPrompts[0], "另外再查一下 Redis 连接配置");
    assert.doesNotMatch(polledExternalPrompts[0]!, /Antigravity 刚才的排查方向/);

    // 5. Room-scoped GET /api/platform/collaborators/invocations?conversationId=... also accessible via HTTP
    await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/invocations/${extraInvJson.id}/report`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "completed", outputText: "ok", exitCode: 0 }),
      },
    );
    const roomListRes = await fetch(
      `${baseUrl}/api/platform/collaborators/invocations?conversationId=${encodeURIComponent(
        agyCollab.collaborator.conversationId,
      )}&limit=10`,
      { headers: { Authorization: `Bearer ${ownerToken.plaintext}` } },
    );
    assert.equal(roomListRes.status, 200);
    const roomListJson = (await roomListRes.json()) as Array<{
      id: string;
      conversationId: string;
    }>;
    assert.equal(roomListJson.length, 2);
    assert.ok(
      roomListJson.every(
        (item) => item.conversationId === agyCollab.collaborator.conversationId,
      ),
    );

    const forbiddenRoomListRes = await fetch(
      `${baseUrl}/api/platform/collaborators/invocations?conversationId=${encodeURIComponent(
        agyCollab.collaborator.conversationId,
      )}&limit=10`,
      { headers: { Authorization: `Bearer ${agyCollab.plaintext}` } },
    );
    assert.equal(forbiddenRoomListRes.status, 403);

    // Codex reference just to ensure codexCollab created cleanly
    assert.ok(codexCollab.collaborator.id);
  } finally {
    invoker.dispose();
    await bound.channels.stop();
    await bound.dispatcher.stop();
    await runtime.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    await transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("默认创建协作者即为自由协作（all/write/全部9项权限）且保持管理员接口隔离", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-default-full-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const server = createAppServer(transport, {
    port: 0,
    webRoot: "",
    application: app,
    bearerOnly: true,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const owner = app.session(localAccess);
    await owner.ensurePlatformSpaces();
    const projectId = await owner.createPlatformProject({
      commandId: randomUUID(),
      projectId: "proj_free_collab",
      title: "自由协作项目",
    });

    const created = await owner.createCollaborator({
      name: "Free Partner",
    });
    assert.equal(created.collaborator.projectAccess, "all");
    assert.equal(created.collaborator.unfiledTaskAccess, "all");
    assert.equal(created.collaborator.unfiledDocAccess, "write");
    assert.deepEqual(
      new Set(created.collaborator.scopes),
      new Set(defaultCollaboratorScopes),
    );

    const auth = await app.authenticateApiToken(created.plaintext);
    assert.ok(auth);
    assert.deepEqual(new Set(auth.scopes), new Set(defaultCollaboratorScopes));

    // Collaborator can list projects over HTTP
    const projectsRes = await fetch(`${baseUrl}/api/platform/projects`, {
      headers: { Authorization: `Bearer ${created.plaintext}` },
    });
    assert.equal(projectsRes.status, 200);
    const projectsBody = (await projectsRes.json()) as Array<{ id: string }>;
    assert.equal(
      projectsBody.some((p) => p.id === projectId),
      true,
    );

    // Collaborator can create, read, and revise documents inside the project
    const createDocRes = await fetch(`${baseUrl}/api/platform/documents`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${created.plaintext}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        objectId: "doc_free_partner_1",
        projectId,
        title: "自由协作文档",
        markdown: "# 初始正文\n",
      }),
    });
    assert.equal(createDocRes.status, 200);
    const createdDoc = (await createDocRes.json()) as { contentId: string };

    const readDocRes = await fetch(
      `${baseUrl}/api/platform/documents/${encodeURIComponent(createdDoc.contentId)}`,
      { headers: { Authorization: `Bearer ${created.plaintext}` } },
    );
    assert.equal(readDocRes.status, 200);
    const readDocBody = (await readDocRes.json()) as {
      headRevision: number;
      title: string;
    };

    const reviseDocRes = await fetch(`${baseUrl}/api/platform/documents/revise`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${created.plaintext}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        contentId: createdDoc.contentId,
        expectedRevision: readDocBody.headRevision,
        title: readDocBody.title,
        markdown: "# 修订后正文\n",
      }),
    });
    assert.equal(reviseDocRes.status, 200);

    // Owner-only admin endpoints remain strictly blocked (403)
    for (const path of ["/api/platform/collaborators", "/api/platform/api-tokens"]) {
      const deniedRes = await fetch(`${baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${created.plaintext}` },
      });
      assert.equal(deniedRes.status, 403, `GET ${path} should remain 403`);
    }
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("升级旧版受限协作者到自由协作时自动同步已有标准令牌权限并保留显式窄权限令牌", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-token-sync-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const server = createAppServer(transport, {
    port: 0,
    webRoot: "",
    application: app,
    bearerOnly: true,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const owner = app.session(localAccess);
    await owner.ensurePlatformSpaces();
    const projectId = await owner.createPlatformProject({
      commandId: randomUUID(),
      projectId: "proj_upgrade_sync",
      title: "令牌自动同步项目",
    });
    const projectDoc = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: "doc_upgrade_sync",
      projectId,
      title: "项目内部资料",
      markdown: "# 初版\n",
    });

    // Legacy restricted collaborator + default legacy 6-scope token
    const legacy = await owner.createCollaborator({
      name: "Legacy Codex",
      kind: "agent",
      projectAccess: "none",
      unfiledTaskAccess: "assigned",
      unfiledDocAccess: "linked",
      scopes: [...LEGACY_FOCUSED_COLLABORATOR_SCOPES],
    });
    // Explicitly narrowed sub-token
    const narrowToken = await owner.createApiToken({
      name: "Read-only Tasks Subtoken",
      collaboratorId: legacy.collaborator.id,
      scopes: ["tasks:read"],
    });

    // Before upgrade: standard token gets 403 on projects & project docs
    const beforeProjects = await fetch(`${baseUrl}/api/platform/projects`, {
      headers: { Authorization: `Bearer ${legacy.plaintext}` },
    });
    assert.equal(beforeProjects.status, 403);
    const beforeDoc = await fetch(
      `${baseUrl}/api/platform/documents/${encodeURIComponent(projectDoc.contentId)}`,
      { headers: { Authorization: `Bearer ${legacy.plaintext}` } },
    );
    assert.equal(beforeDoc.status, 403);

    // Upgrade collaborator to full-collab WITHOUT minting a new token
    await owner.updateCollaborator(legacy.collaborator.id, {
      projectAccess: "all",
      unfiledTaskAccess: "all",
      unfiledDocAccess: "write",
      scopes: [...defaultCollaboratorScopes],
    });

    // Existing standard token immediately works for projects + project doc read/revise!
    const afterProjects = await fetch(`${baseUrl}/api/platform/projects`, {
      headers: { Authorization: `Bearer ${legacy.plaintext}` },
    });
    assert.equal(afterProjects.status, 200);
    const projectsJson = (await afterProjects.json()) as Array<{ id: string }>;
    assert.equal(
      projectsJson.some((p) => p.id === projectId),
      true,
    );

    const afterDoc = await fetch(
      `${baseUrl}/api/platform/documents/${encodeURIComponent(projectDoc.contentId)}`,
      { headers: { Authorization: `Bearer ${legacy.plaintext}` } },
    );
    assert.equal(afterDoc.status, 200);
    const docMeta = (await afterDoc.json()) as {
      headRevision: number;
      title: string;
    };

    const reviseDoc = await fetch(`${baseUrl}/api/platform/documents/revise`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${legacy.plaintext}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        contentId: projectDoc.contentId,
        expectedRevision: docMeta.headRevision,
        title: docMeta.title,
        markdown: "# 升级后直接可修订\n",
      }),
    });
    assert.equal(reviseDoc.status, 200);

    // Explicitly narrowed sub-token must remain strictly ["tasks:read"] and still 403 on projects
    const narrowAuth = await app.authenticateApiToken(narrowToken.plaintext);
    assert.ok(narrowAuth);
    assert.deepEqual(narrowAuth.scopes, ["tasks:read"]);
    const narrowProjects = await fetch(`${baseUrl}/api/platform/projects`, {
      headers: { Authorization: `Bearer ${narrowToken.plaintext}` },
    });
    assert.equal(narrowProjects.status, 403);
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("旧版升级后遗留的6权限令牌在首次鉴权时自动自愈补齐，而窄权限子令牌保持不变", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-collab-token-selfheal-"));
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const server = createAppServer(transport, {
    port: 0,
    webRoot: "",
    application: app,
    bearerOnly: true,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const owner = app.session(localAccess);
    await owner.ensurePlatformSpaces();
    const projectId = await owner.createPlatformProject({
      commandId: randomUUID(),
      projectId: "proj_self_heal",
      title: "自愈验证项目",
    });

    // Collaborator is already full-collab (9 scopes), simulating save done on an older app build
    const fullPartner = await owner.createCollaborator({
      name: "Stranded Codex",
      kind: "agent",
    });
    const narrowSubtoken = await owner.createApiToken({
      name: "Narrow Tasks Only",
      collaboratorId: fullPartner.collaborator.id,
      scopes: ["tasks:read"],
    });

    // Force the collaborator's standard token back to the stranded 6 legacy scopes in SQLite
    const db = new DatabaseSync(join(directory, "platform.sqlite"));
    try {
      db.prepare(
        "UPDATE api_tokens SET scopes_json=? WHERE token_id=?",
      ).run(JSON.stringify(LEGACY_FOCUSED_COLLABORATOR_SCOPES), fullPartner.token.id);
    } finally {
      db.close();
    }

    // First HTTP/auth call self-heals the stranded token to all 9 collaborator scopes
    const projectsRes = await fetch(`${baseUrl}/api/platform/projects`, {
      headers: { Authorization: `Bearer ${fullPartner.plaintext}` },
    });
    assert.equal(projectsRes.status, 200);
    const projectsJson = (await projectsRes.json()) as Array<{ id: string }>;
    assert.equal(
      projectsJson.some((p) => p.id === projectId),
      true,
    );

    const checkDb = new DatabaseSync(join(directory, "platform.sqlite"), {
      readOnly: true,
    });
    try {
      const healedRow = checkDb
        .prepare("SELECT scopes_json FROM api_tokens WHERE token_id=?")
        .get(fullPartner.token.id) as { scopes_json: string };
      assert.deepEqual(
        new Set(JSON.parse(healedRow.scopes_json) as string[]),
        new Set(defaultCollaboratorScopes),
      );
      const narrowRow = checkDb
        .prepare("SELECT scopes_json FROM api_tokens WHERE token_id=?")
        .get(narrowSubtoken.token.id) as { scopes_json: string };
      assert.deepEqual(JSON.parse(narrowRow.scopes_json), ["tasks:read"]);
    } finally {
      checkDb.close();
    }

    const narrowRes = await fetch(`${baseUrl}/api/platform/projects`, {
      headers: { Authorization: `Bearer ${narrowSubtoken.plaintext}` },
    });
    assert.equal(narrowRes.status, 403);
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("HTTP bridge endpoints enforce single-active lease via instance headers", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-bridge-lease-http-"));
  const repoDir = join(directory, "repo");
  mkdirSync(repoDir, { recursive: true });
  const transport = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, transport);
  const invoker = new CollaboratorInvoker({
    platform: domains.content.platform,
    binaryResolver: () => null,
  });
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    collaboratorInvoker: invoker,
  });
  const webRoot = join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  const server = createAppServer(transport, {
    port: 0,
    webRoot,
    application: app,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    collaboratorInvoker: invoker,
  });

  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const owner = app.session(localAccess, () => {});
    const agyCollab = await owner.createCollaborator({
      name: "Antigravity",
      kind: "agent",
      outboundDriver: "agy",
      outboundDefaultCwd: repoDir,
    });
    const ownerToken = await owner.createApiToken({ name: "owner-lease-http" });

    // Start older instance poll
    const pOld = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "X-Morphz-Bridge-Instance": "inst-old",
          "X-Morphz-Bridge-Started-At": "1000",
        },
      },
    );
    assert.equal(pOld.status, 200);
    assert.deepEqual(await pOld.json(), { invocations: [] });

    // Newer instance takes over the lease
    const pNew = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "X-Morphz-Bridge-Instance": "inst-new",
          "X-Morphz-Bridge-Started-At": "2000",
        },
      },
    );
    assert.equal(pNew.status, 200);
    assert.deepEqual(await pNew.json(), { invocations: [] });

    // Session sync from stale instance is ignored
    const syncNew = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/sessions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "Content-Type": "application/json",
          "X-Morphz-Bridge-Instance": "inst-new",
          "X-Morphz-Bridge-Started-At": "2000",
        },
        body: JSON.stringify({
          driver: "agy",
          sessions: [{ id: "conv-live", title: "Live" }],
        }),
      },
    );
    assert.equal(syncNew.status, 200);
    assert.deepEqual(await syncNew.json(), { ok: true, count: 1 });

    const syncOld = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/sessions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "Content-Type": "application/json",
          "X-Morphz-Bridge-Instance": "inst-old",
          "X-Morphz-Bridge-Started-At": "1000",
        },
        body: JSON.stringify({
          driver: "agy",
          sessions: [{ id: "conv-stale", title: "Stale" }],
        }),
      },
    );
    assert.equal(syncOld.status, 200);
    assert.deepEqual(await syncOld.json(), { ok: true, count: 0 });

    // Invoke and verify old/unidentified get superseded: true while new gets the invocation
    const invRes = await fetch(
      `${baseUrl}/api/platform/collaborators/${agyCollab.collaborator.id}/invoke`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "hello lease",
          workingDirectory: repoDir,
          permissionMode: "readonly",
        }),
      },
    );
    assert.equal(invRes.status, 200);
    const inv = (await invRes.json()) as { id: string };

    const pOldAfter = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "X-Morphz-Bridge-Instance": "inst-old",
          "X-Morphz-Bridge-Started-At": "1000",
        },
      },
    );
    assert.equal(pOldAfter.status, 200);
    assert.deepEqual(await pOldAfter.json(), { invocations: [], superseded: true });

    const pUnidentified = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
        },
      },
    );
    assert.equal(pUnidentified.status, 200);
    assert.deepEqual(await pUnidentified.json(), { invocations: [], superseded: true });

    const pNewAfter = await fetch(
      `${baseUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=0`,
      {
        headers: {
          Authorization: `Bearer ${agyCollab.plaintext}`,
          "X-Morphz-Bridge-Instance": "inst-new",
          "X-Morphz-Bridge-Started-At": "2000",
        },
      },
    );
    assert.equal(pNewAfter.status, 200);
    const pNewJson = (await pNewAfter.json()) as { invocations: Array<{ id: string }> };
    assert.deepEqual(
      pNewJson.invocations.map((item) => item.id),
      [inv.id],
    );
  } finally {
    invoker.dispose();
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
