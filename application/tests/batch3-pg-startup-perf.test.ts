import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  createDocument,
  reviseDocument,
} from "../packages/application/src/document-service.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { ObjectsStore } from "../packages/objects/src/store.js";
import {
  PlatformStore,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";

function testAuthority(objectCreator?: {
  tenantId: string;
  principalId: string;
  actantId: string;
}): PlatformAuthorityVerifier {
  return {
    async resolveActor({ credential }) {
      const parts = credential.split(":");
      if (parts.length === 3 && parts[0] === "human") {
        const [, tenantId, principalId] = parts;
        if (!tenantId || !principalId) return null;
        return {
          tenantId,
          principalId,
          actantId: principalId,
          kind: "human" as const,
          runtimeInputId: null,
        };
      }
      if (parts.length === 3 && parts[0] === "agent") {
        const [, tenantId, projectId] = parts;
        if (!tenantId || !projectId) return null;
        return {
          tenantId,
          principalId: "morphz-service",
          actantId: "agent-one",
          kind: "agent" as const,
          runtimeInputId: "inp-1",
          initiatingHumanActantId: "alice",
          scopeProjectId: projectId,
        };
      }
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === "alice" || actantId === "bob")
        return { principalId: actantId, kind: "human" as const };
      if (actantId === "agent-one")
        return { principalId: "morphz-service", kind: "agent" as const };
      return null;
    },
    async resolveProjectAgent() {
      return { principalId: "morphz-service", actantId: "agent-one" };
    },
    async resolveProfileAgent() {
      return { agentId: "agent-one", editable: true };
    },
    async verifyApplicationObject(req) {
      return (
        !!objectCreator &&
        req.tenantId === objectCreator.tenantId &&
        req.principalId === objectCreator.principalId
      );
    },
  };
}

test("PlatformStore PostgreSQL directRead 绕过事务仅发单次查询，覆盖 content / avatars / workspaceChangeVersion / getProjectOverview", async () => {
  const store = await PlatformStore.sqlite(":memory:", testAuthority());
  const originalBackend = (store as unknown as { backend: unknown }).backend;
  try {
    const alice = { credential: "human:tenant-pg:alice" };
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    let connectCount = 0;

    const fakePool = {
      async connect() {
        connectCount += 1;
        throw new Error("human directRead path must not call pool.connect()");
      },
      async query(sql: string, values: unknown[] = []) {
        calls.push({ sql, values });
        if (sql.includes("app_link_total")) {
          return {
            rows: [
              {
                total: 0,
                open: 0,
                active: 0,
                waiting: 0,
                review_ready: 0,
                completed: 0,
                app_link_total: 0,
                content_total: 0,
              },
            ],
          };
        }
        if (sql.includes(" LIMIT 6")) {
          return { rows: [] };
        }
        if (sql.includes('"tenant_test"."content_entries" c')) {
          return {
            rows: [
              {
                content_id: "c_1",
                app_id: "morphz.objects",
                instance_id: "inst_1",
                provider_revision: 1,
                app_object_id: "doc_1",
                project_id: "proj_1",
                kind: "document",
                title: "PG 直读文档",
                observed_version_ref: "1",
                availability: "available",
                revision: 1,
                created_at: "2026-12-14T00:00:00.000Z",
                updated_at: "2026-12-14T00:00:00.000Z",
                archived_at: null,
                pinned_at: null,
                starred_at: null,
                author_kind: "human",
                source_task_id: null,
                preview_excerpt: "正文摘要",
                byte_length: 12,
                source_app_id: null,
              },
            ],
          };
        }
        if (sql.includes('"tenant_test"."profile_avatar_heads" h')) {
          const base = {
            original_store_id: null,
            poster_store_id: null,
            width: null,
            height: null,
            frames: null,
            duration_ms: null,
            revision: 2,
            head_revision: 2,
          };
          if (sql.includes("head_subject_kind")) {
            return {
              rows: [
                { ...base, head_subject_kind: "human", head_subject_id: "alice" },
                {
                  ...base,
                  revision: 3,
                  head_revision: 3,
                  head_subject_kind: "agent",
                  head_subject_id: "agent-one",
                },
              ],
            };
          }
          return { rows: [base] };
        }
        if (sql.includes("projects_json")) {
          return {
            rows: [
              {
                projects_json: [
                  {
                    project_id: "proj_1",
                    revision: 1,
                    archived_at: null,
                    deleted_at: null,
                    joined_at: "2026-12-14T00:00:00.000Z",
                  },
                ],
                content_refs_json: [
                  {
                    app_id: "morphz.objects",
                    instance_id: "inst_1",
                    app_object_id: "doc_1",
                  },
                ],
                members_sig: "proj_1:alice",
                conversations_agg: "1:1:0::",
                tasks_agg: "",
                content_agg: "1:1:0::::1",
                runs_agg: "0:0:0:0:0:",
                views_agg: "0:0:0:",
                installations_agg: "0:0:",
                routes_agg: "0:0",
                packages_agg: "0::",
                cognitive_versions_agg: "0:0:0:0",
                cognitive_connections_agg: "0:0:0:",
                notifications_agg: "none:0|0:0",
                avatars_agg: "0:0",
                channels_agg: "0:0::0:0",
                understanding_agg: "0:0:",
              },
            ],
          };
        }
        if (sql.includes('FROM "tenant_test"."projects" WHERE')) {
          return {
            rows: [
              {
                project_id: "proj_1",
                kind: "project",
                owner_principal_id: "alice",
                title: "测试项目",
                description: null,
                instructions: null,
                context_mode: "shared",
                revision: 1,
                created_at: "2026-12-14T00:00:00.000Z",
                updated_at: "2026-12-14T00:00:00.000Z",
                archived_at: null,
                deleted_at: null,
              },
            ],
          };
        }
        if (sql.includes('FROM "tenant_test"."project_members" WHERE')) {
          return { rows: [{ principal_id: "alice" }] };
        }
        return { rows: [] };
      },
    };

    (store as unknown as { backend: unknown }).backend = {
      kind: "postgres",
      pool: fakePool,
      schema: "tenant_test",
      releasePool: async () => {},
    };

    calls.length = 0;
    const item = await store.content(alice, "c_1");
    assert.equal(item.content_id, "c_1");
    assert.equal(connectCount, 0);
    assert.equal(calls.length, 2);
    assert.match(calls[0]!.sql, /"tenant_test"\."content_entries"/);
    assert.match(calls[0]!.sql, /\$3/);
    assert.match(calls[1]!.sql, /"tenant_test"\."content_tags"/);

    calls.length = 0;
    const byObj = await store.contentByAppObject(alice, {
      appId: "morphz.objects",
      appObjectId: "doc_1",
    });
    assert.equal(byObj.app_object_id, "doc_1");
    assert.equal(connectCount, 0);
    assert.equal(calls.length, 2);
    assert.match(calls[0]!.sql, /"tenant_test"\."content_entries"/);
    assert.match(calls[1]!.sql, /"tenant_test"\."content_tags"/);

    calls.length = 0;
    const singleAvatar = await store.readProfileAvatar(alice, "human");
    assert.equal(singleAvatar.revision, 2);
    assert.equal(connectCount, 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /"tenant_test"\."profile_avatar_heads"/);

    calls.length = 0;
    const bothAvatars = await store.readProfileAvatars(alice, "agent-one");
    assert.equal(bothAvatars.human.revision, 2);
    assert.equal(bothAvatars.agent.revision, 3);
    assert.equal(connectCount, 0);
    assert.equal(calls.length, 1);

    calls.length = 0;
    const changes = await store.workspaceChangeVersion(alice, {
      cachedAgentId: "agent-one",
    });
    assert.equal(connectCount, 0);
    assert.equal(calls.length, 1);
    assert.equal(changes.projectIds[0], "proj_1");
    assert.equal(changes.contentRefs[0]?.objectId, "doc_1");
    assert.equal(calls[0]!.values.length, 32);
    assert.ok(calls[0]!.sql.includes("$32"));

    calls.length = 0;
    const overview = await store.getProjectOverview(alice, "proj_1");
    assert.equal(connectCount, 0);
    assert.equal(calls.length, 8);
    assert.equal(overview.project.project_id, "proj_1");
    assert.deepEqual(overview.focusTasks, []);
  } finally {
    (store as unknown as { backend: unknown }).backend = originalBackend;
    await store.close();
  }
});

test("ObjectsStore.readObject 返回 rev1 无 initialAuthor / rev2 带 initialAuthor，且 PG 使用单次 2-JOIN directRead", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-batch3-objects-"));
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let pgObjects: ObjectsStore | undefined;
  let origMockBackend: unknown;
  try {
    domains = await openApplicationDomainsHost(dir, workspace);
    const activeDomains = domains;
    const tenantId = workspace.identity();
    const objectsInstanceId = activeDomains.content.instanceIds.objects;

    const { rev1CreatedAt, projectId } = await activeDomains.content.authority.withSession(
      localAccess,
      () => {},
      async (actor) => {
        const createdProj = await activeDomains.content.platform.createProject(
          actor,
          {
            commandId: "batch3-obj-proj",
            projectId: "proj-obj",
            title: "对象测试项目",
          },
        );
        await createDocument({
          platform: activeDomains.content.platform,
          objects: activeDomains.content.objects,
          actor,
          instanceId: objectsInstanceId,
          commandId: "batch3-doc-create",
          objectId: "doc-obj-1",
          projectId: createdProj,
          title: "第一版标题",
          markdown: "第一版正文",
        });
        const rev1 = await activeDomains.content.objects.readObject({
          credential: actor.credential,
          objectId: "doc-obj-1",
        });
        assert.equal(rev1.revision, 1);
        assert.equal("initialAuthor" in rev1, false);
        assert.equal("initialCreatedAt" in rev1, false);

        await reviseDocument({
          platform: activeDomains.content.platform,
          objects: activeDomains.content.objects,
          actor,
          instanceId: objectsInstanceId,
          commandId: "batch3-doc-revise",
          objectId: "doc-obj-1",
          expectedRevision: 1,
          title: "第二版标题",
          markdown: "第二版正文",
        });
        const rev2 = await activeDomains.content.objects.readObject({
          credential: actor.credential,
          objectId: "doc-obj-1",
        });
        assert.equal(rev2.revision, 2);
        assert.deepEqual(rev2.initialAuthor, {
          principalId: localAccess.principalId,
          actantId: localAccess.actantId,
        });
        assert.equal(rev2.initialCreatedAt, rev1.createdAt);
        return { rev1CreatedAt: rev1.createdAt, projectId: createdProj };
      },
    );
    assert.ok(rev1CreatedAt);

    // Mock PostgreSQL backend on ObjectsStore to assert single 2-JOIN query via pool.query
    const payload = JSON.stringify({ kind: "document", markdown: "# PG 对象" });
    const sha256 = createHash("sha256").update(payload).digest("hex");
    let pgConnectCount = 0;
    const pgQueries: Array<{ sql: string; values: unknown[] }> = [];
    const fakeAuthDoc = {
      tenantId,
      principalId: localAccess.principalId,
      actantId: localAccess.actantId,
      kind: "human" as const,
      runtimeInputId: null,
      objectKind: "document" as const,
      contentId: "content_pg",
      projectId,
      observedVersionRef: "2",
      catalogRevision: 1,
    };
    pgObjects = await ObjectsStore.sqlite(":memory:", {
      async authorizeCreate() {
        return fakeAuthDoc;
      },
      async authorizeDocumentRevision() {
        return fakeAuthDoc;
      },
      async authorizeObjectRead() {
        return fakeAuthDoc;
      },
      async authorizeByteRead() {
        return fakeAuthDoc;
      },
    });
    origMockBackend = (pgObjects as unknown as { backend: unknown }).backend;
    (pgObjects as unknown as { backend: unknown }).backend = {
      kind: "postgres",
      pool: {
        async connect() {
          pgConnectCount += 1;
          throw new Error("readObject non-interactive must not call pool.connect()");
        },
        async query(sql: string, values: unknown[] = []) {
          pgQueries.push({ sql, values });
          return {
            rows: [
              {
                object_kind: "document",
                head_revision: 2,
                source_body: null,
                deleted_at: null,
                version_revision: 2,
                title: "第二版标题",
                version_kind: "document",
                payload_body: payload,
                payload_sha256: sha256,
                author_principal_id: localAccess.principalId,
                author_actant_id: localAccess.actantId,
                created_at: "2026-12-14T01:00:00.000Z",
                initial_author_principal_id: localAccess.principalId,
                initial_author_actant_id: localAccess.actantId,
                initial_created_at: "2026-12-14T00:00:00.000Z",
              },
            ],
          };
        },
      },
      schema: "tenant_test",
      releasePool: async () => {},
    };
    const pgObj = await pgObjects.readObject({
      credential: "human:local",
      objectId: "doc-obj-1",
    });
    assert.equal(pgConnectCount, 0);
    assert.equal(pgQueries.length, 1);
    assert.match(pgQueries[0]!.sql, /"tenant_test"\."objects"/);
    assert.match(pgQueries[0]!.sql, /"tenant_test"\."object_versions"/);
    assert.equal(pgObj.title, "第二版标题");
    assert.equal(pgObj.initialCreatedAt, "2026-12-14T00:00:00.000Z");
  } finally {
    if (pgObjects && origMockBackend) {
      (pgObjects as unknown as { backend: unknown }).backend = origMockBackend;
      await pgObjects.close();
    }
    await domains?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notificationCandidatesQuery 使用部分索引查询且 readNotificationsSnapshot 返回精确 rev1 / rev2 候选", async () => {
  const store = await PlatformStore.sqlite(":memory:", testAuthority());
  try {
    await store.provisionTenant("tenant-n");
    const alice = { credential: "human:tenant-n:alice" };
    await store.createProject(alice, {
      commandId: "notif-proj",
      projectId: "proj-n",
      title: "通知索引测试",
    });

    const db = (store as unknown as {
      backend: { kind: "sqlite"; database: import("node:sqlite").DatabaseSync };
    }).backend.database;
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
        WITH scope AS (SELECT ? AS tenant_id, ? AS principal_id, ? AS actant_id),
        matched_tasks AS (
          SELECT t.tenant_id, t.task_id
          FROM tasks t
          JOIN scope s ON s.tenant_id=t.tenant_id
          WHERE t.deleted_at IS NULL AND t.assignee_id=s.actant_id AND t.execution NOT IN ('completed','cancelled')
          UNION
          SELECT t.tenant_id, t.task_id
          FROM tasks t
          JOIN scope s ON s.tenant_id=t.tenant_id
          WHERE t.deleted_at IS NULL AND t.delivery='ready' AND t.created_by_principal_id=s.principal_id
        )
        SELECT * FROM matched_tasks`,
      )
      .all("tenant-n", "alice", "alice") as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail);
    assert.ok(
      details.some((d) => d.includes("tasks_active_by_assignee_state")),
      `预期命中 tasks_active_by_assignee_state，实际: ${details.join(" | ")}`,
    );
    assert.ok(
      details.some((d) => d.includes("tasks_active_by_delivery")),
      `预期命中 tasks_active_by_delivery，实际: ${details.join(" | ")}`,
    );

    await store.createTask(alice, {
      commandId: "notif-t1",
      taskId: "task-human",
      projectId: "proj-n",
      title: "指派给我的事项",
      assigneeId: "alice",
      now: "2026-12-14T00:00:00.000Z",
    });
    await store.reviseTask(alice, {
      commandId: "notif-t1-rev",
      taskId: "task-human",
      expectedRevision: 1,
      title: "指派给我的事项（已改标题）",
      now: "2026-12-14T00:01:00.000Z",
    });
    await store.createTask(alice, {
      commandId: "notif-t2",
      taskId: "task-delivery",
      projectId: "proj-n",
      title: "Agent 待验收事项",
      assigneeId: "agent-one",
      now: "2026-12-14T00:02:00.000Z",
    });
    await store.deliverTask(
      { credential: "agent:tenant-n:proj-n" },
      {
        commandId: "notif-t2-deliver",
        taskId: "task-delivery",
        expectedRevision: 1,
        summary: "交付验收",
        now: "2026-12-14T00:03:00.000Z",
      },
    );

    const snap = await store.readNotificationsSnapshot(alice);
    assert.equal(snap.saved.mode, "all");
    assert.equal(snap.candidates.length, 2);
    const byId = new Map(snap.candidates.map((c) => [c.task_id, c]));
    assert.equal(byId.get("task-human")?.phase_kind, "human");
    assert.equal(byId.get("task-human")?.entered_revision, 1);
    assert.equal(byId.get("task-human")?.revision, 2);
    assert.equal(byId.get("task-delivery")?.phase_kind, "delivery");
    assert.equal(byId.get("task-delivery")?.entered_revision, 2);
  } finally {
    await store.close();
  }
});

test("workspaceChangeVersion 摘要在空闲时稳定、变更后实时更新，且多应用并行冷启动幂等", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-batch3-startup-"));
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  try {
    domains = await openApplicationDomainsHost(dir, workspace);
    const activeDomains = domains;
    const platform = activeDomains.content.platform;
    const tenantId = workspace.identity();
    const db = (platform as unknown as {
      backend: { kind: "sqlite"; database: import("node:sqlite").DatabaseSync };
    }).backend.database;
    const registeredApps = db
      .prepare(
        "SELECT app_id, state FROM app_instances WHERE tenant_id=? ORDER BY app_id",
      )
      .all(tenantId) as Array<{ app_id: string; state: string }>;
    assert.deepEqual(
      registeredApps.map((r) => r.app_id),
      [
        "morphz.browser",
        "morphz.objects",
        "morphz.reader",
        "morphz.script-studio",
        "morphz.terminal",
        "morphz.writing",
      ],
    );
    assert.ok(registeredApps.every((r) => r.state === "active"));

    await activeDomains.content.authority.withSession(
      localAccess,
      () => {},
      async (actor) => {
        const idle1 = await platform.workspaceChangeVersion(actor, {
          cachedAgentId: null,
        });
        const idle2 = await platform.workspaceChangeVersion(actor, {
          cachedAgentId: null,
        });
        assert.equal(idle1.version, idle2.version);
        assert.equal(idle1.accessVersion, idle2.accessVersion);

        const projectId = await platform.createProject(actor, {
          commandId: "batch3-wc-proj",
          projectId: "proj-wc",
          title: "变更探测项目",
        });
        const afterProj = await platform.workspaceChangeVersion(actor, {
          cachedAgentId: null,
        });
        assert.notEqual(
          afterProj.domainVersions.platform,
          idle1.domainVersions.platform,
        );
        assert.notEqual(afterProj.accessVersion, idle1.accessVersion);

        await platform.createTask(actor, {
          commandId: "batch3-wc-task",
          projectId,
          taskId: "task-wc",
          title: "变更探测事项",
          assigneeId: localAccess.actantId,
        });
        const afterTask = await platform.workspaceChangeVersion(actor, {
          cachedAgentId: null,
        });
        assert.notEqual(
          afterTask.domainVersions.platform,
          afterProj.domainVersions.platform,
        );
        assert.notEqual(
          afterTask.domainVersions.notifications,
          afterProj.domainVersions.notifications,
        );

        await createDocument({
          platform,
          objects: activeDomains.content.objects,
          actor,
          instanceId: activeDomains.content.instanceIds.objects,
          commandId: "batch3-wc-doc",
          objectId: "doc-wc",
          projectId,
          title: "变更探测资料",
          markdown: "正文内容",
        });
        const afterDoc = await platform.workspaceChangeVersion(actor, {
          cachedAgentId: null,
        });
        assert.notEqual(
          afterDoc.domainVersions.platform,
          afterTask.domainVersions.platform,
        );
        assert.equal(
          afterDoc.contentRefs.some((r) => r.objectId === "doc-wc"),
          true,
        );

        await platform.updateNotificationState(actor, {
          commandId: "batch3-wc-notif",
          expectedRevision: 0,
          action: "settings",
          mode: "off",
        });
        const afterNotif = await platform.workspaceChangeVersion(actor, {
          cachedAgentId: null,
        });
        assert.notEqual(
          afterNotif.domainVersions.notifications,
          afterDoc.domainVersions.notifications,
        );
      },
    );

    // Reopen host to assert registerApplications + startup remain idempotent
    await domains.close();
    domains = undefined;
    const workspaceReopen = new WorkspaceStore(join(dir, "workspace.sqlite"));
    domains = await openApplicationDomainsHost(dir, workspaceReopen);
    const db2 = (domains.content.platform as unknown as {
      backend: { kind: "sqlite"; database: import("node:sqlite").DatabaseSync };
    }).backend.database;
    const reopenedApps = db2
      .prepare("SELECT app_id FROM app_instances WHERE tenant_id=? ORDER BY app_id")
      .all(tenantId) as Array<{ app_id: string }>;
    assert.equal(reopenedApps.length, 6);
  } finally {
    await domains?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
