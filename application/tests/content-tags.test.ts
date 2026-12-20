import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import {
  PlatformStore,
  PlatformStorageError,
  type PlatformActor,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import {
  platformV29Hash,
  platformV29Sql,
} from "./fixtures/platform-schema-history.js";

function makeVerifier(tenantId = "t1"): PlatformAuthorityVerifier {
  return {
    async resolveActor(actor: PlatformActor) {
      const cred = actor.credential;
      if (cred === "human:alice") {
        return {
          tenantId,
          principalId: "p-alice",
          actantId: "alice",
          kind: "human" as const,
          runtimeInputId: null,
        };
      }
      if (cred === "human:bob") {
        return {
          tenantId,
          principalId: "p-bob",
          actantId: "bob",
          kind: "human" as const,
          runtimeInputId: null,
        };
      }
      if (cred === "agent:input:desk") {
        return {
          tenantId,
          principalId: "p-alice",
          actantId: "morphz-agent",
          kind: "agent" as const,
          runtimeInputId: "input-desk-1",
          scopeProjectId: deskIdRef.alice,
        };
      }
      if (cred === "agent:task-run:proj1") {
        return {
          tenantId,
          principalId: "p-alice",
          actantId: "morphz-agent",
          kind: "agent" as const,
          runtimeInputId: null,
          scopeProjectId: "proj-1",
          runtimeTaskRun: {
            sessionId: "sess-1",
            scheduleId: "sched-1",
            eventId: "evt-1",
          },
        };
      }
      throw new PlatformStorageError("forbidden", `未知凭据: ${cred}`);
    },
    async resolveActant({ actantId }: { tenantId: string; actantId: string }) {
      if (actantId === "alice")
        return { principalId: "p-alice", kind: "human" as const };
      if (actantId === "bob")
        return { principalId: "p-bob", kind: "human" as const };
      return { principalId: "p-alice", kind: "agent" as const };
    },
    async resolveProjectAgent() {
      return { principalId: "p-agent", actantId: "morphz-agent" };
    },
    async verifyApplicationObject() {
      return true;
    },
  };
}

const deskIdRef = { alice: "desk-alice", bob: "desk-bob" };

function makeTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function seedBaseWorkspace(store: PlatformStore) {
  const alice: PlatformActor = { credential: "human:alice" };
  const bob: PlatformActor = { credential: "human:bob" };
  await store.provisionTenant("t1", "2026-12-01T00:00:00.000Z");
  const aliceSpaces = await store.ensurePersonalSpaces(alice);
  const bobSpaces = await store.ensurePersonalSpaces(bob);
  deskIdRef.alice = aliceSpaces.deskId;
  deskIdRef.bob = bobSpaces.deskId;
  await store.createProject(alice, {
    commandId: "cmd-p1",
    projectId: "proj-1",
    title: "项目一",
    now: "2026-12-01T01:00:00.000Z",
  });
  await store.createProject(bob, {
    commandId: "cmd-p2",
    projectId: "proj-bob",
    title: "Bob 私有项目",
    now: "2026-12-01T01:00:00.000Z",
  });
  await store.registerApplication("t1", {
    appId: "morphz.objects",
    installationId: "install-obj",
    instanceId: "inst-obj",
    routeKind: "service",
    routeRef: "objects",
    now: "2026-12-01T01:00:00.000Z",
  });
  return {
    alice,
    bob,
    aliceDeskId: aliceSpaces.deskId,
    bobDeskId: bobSpaces.deskId,
  };
}

async function recordDoc(
  store: PlatformStore,
  actor: PlatformActor,
  id: string,
  projectId: string,
  title: string,
  updatedAt: string,
) {
  await store.recordContent(
    actor,
    { instanceId: "inst-obj", proof: "proof-ok" },
    {
      commandId: `cmd-rec-${id}`,
      appReceiptId: `rcpt-${id}`,
      contentId: id,
      objectId: `obj-${id}`,
      projectId,
      kind: "document",
      title,
      observedVersionRef: `v1-${id}`,
      previewExcerpt: `${title} 摘要`,
      byteLength: 100,
      now: updatedAt,
    },
  );
  return store.content(actor, id);
}

test("v29 -> 最新版本迁移保留已有资料并创建 content_tags 表与覆盖索引", async () => {
  const dir = makeTempDir("morphz-tags-mig-");
  const dbPath = join(dir, "platform.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.exec(
      "CREATE TABLE platform_schema_version (version INTEGER PRIMARY KEY, schema_sha256 TEXT NOT NULL)",
    );
    raw.exec(platformV29Sql);
    raw
      .prepare(
        "INSERT INTO platform_schema_version(version, schema_sha256) VALUES(29, ?)",
      )
      .run(platformV29Hash);
    const now = "2026-12-01T00:00:00.000Z";
    raw
      .prepare("INSERT INTO tenants(tenant_id, created_at) VALUES('t1', ?)")
      .run(now);
    raw
      .prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('t1',1,1,0,0,1,0,1)",
      )
      .run();
    raw
      .prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('t1','proj-old','project','p-alice','旧项目',1,?,?)",
      )
      .run(now, now);
    raw
      .prepare(
        "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES('t1','proj-old','p-alice',?)",
      )
      .run(now);
    raw
      .prepare(
        "INSERT INTO app_installations(tenant_id,app_id,installation_id,state,installed_at) VALUES('t1','morphz.objects','install-obj','active',?)",
      )
      .run(now);
    raw
      .prepare(
        "INSERT INTO app_instances(tenant_id,app_id,instance_id,route_kind,node_id,route_ref,revision,state,created_at) VALUES('t1','morphz.objects','inst-obj','service',NULL,'objects',1,'active',?)",
      )
      .run(now);
    raw
      .prepare(
        "INSERT INTO content_entries(tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,observed_at,availability,revision,created_at,updated_at) VALUES('t1','c-old','morphz.objects','inst-obj','obj-old','proj-old','document','迁移前资料','v1',?,'available',1,?,?)",
      )
      .run(now, now, now);
    raw.close();

    const store = await PlatformStore.sqlite(dbPath, makeVerifier("t1"));
    try {
      const oldItem = await store.content(
        { credential: "human:alice" },
        "c-old",
      );
      assert.equal(oldItem.title, "迁移前资料");
      assert.deepEqual(oldItem.tags, []);
    } finally {
      await store.close();
    }

    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = check
        .prepare("SELECT version, schema_sha256 FROM platform_schema_version")
        .get() as { version: number; schema_sha256: string };
      assert.ok(ver.version >= 30);
      assert.equal(ver.schema_sha256, schemaHash(platformSchemaSql));
      const indexes = (
        check
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='content_tags' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(indexes.includes("content_tags_by_tag"));
      assert.ok(indexes.includes("content_tags_by_content"));
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("多标签增删规范化、updated_at 不变式、CAS/幂等、归档只读与未归项目筛选", async () => {
  const dir = makeTempDir("morphz-tags-core-");
  const dbPath = join(dir, "platform.sqlite");
  try {
    const store = await PlatformStore.sqlite(dbPath, makeVerifier("t1"));
    try {
      const { alice, aliceDeskId } = await seedBaseWorkspace(store);
      const older = await recordDoc(
        store,
        alice,
        "c-older",
        aliceDeskId,
        "较早的零散笔记",
        "2026-12-01T10:00:00.000Z",
      );
      const newer = await recordDoc(
        store,
        alice,
        "c-newer",
        "proj-1",
        "较新的项目资料",
        "2026-12-01T12:00:00.000Z",
      );

      // 打标签 + 空白折叠 + 大小写去重
      const tagged = await store.updateContentTags(alice, {
        commandId: "cmd-tag-1",
        contentId: "c-older",
        expectedRevision: older.revision,
        tags: ["  Design  ", "design", "架构   草稿", "Q4"],
        now: "2026-12-05T08:00:00.000Z",
      });
      assert.deepEqual(tagged.tags, ["Design", "架构 草稿", "Q4"]);
      assert.equal(tagged.revision, older.revision + 1);

      // 幂等重放不重复递增 revision
      const replayed = await store.updateContentTags(alice, {
        commandId: "cmd-tag-1",
        contentId: "c-older",
        expectedRevision: older.revision,
        tags: ["  Design  ", "design", "架构   草稿", "Q4"],
        now: "2026-12-05T09:00:00.000Z",
      });
      assert.equal(replayed.revision, tagged.revision);
      assert.deepEqual(replayed.tags, ["Design", "架构 草稿", "Q4"]);

      // 核心不变式：project_id、observed_version_ref、updated_at 严格不变，顺序未被打乱
      const afterOlder = await store.content(alice, "c-older");
      assert.equal(afterOlder.project_id, aliceDeskId);
      assert.equal(afterOlder.observed_version_ref, "v1-c-older");
      assert.equal(afterOlder.updated_at, "2026-12-01T10:00:00.000Z");

      const ordered = await store.listContent(alice, { sort: "updated" });
      assert.deepEqual(
        ordered.map((row) => row.content_id),
        ["c-newer", "c-older"],
      );

      // CAS 冲突检测
      await assert.rejects(
        () =>
          store.updateContentTags(alice, {
            commandId: "cmd-tag-conflict",
            contentId: "c-older",
            expectedRevision: older.revision, // stale
            tags: ["Conflict"],
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "conflict",
      );

      // 校验上限：超过 40 字符与超过 20 个标签均报错
      await assert.rejects(
        () =>
          store.updateContentTags(alice, {
            commandId: "cmd-tag-long",
            contentId: "c-older",
            expectedRevision: tagged.revision,
            tags: ["a".repeat(41)],
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "invalid",
      );
      await assert.rejects(
        () =>
          store.updateContentTags(alice, {
            commandId: "cmd-tag-many",
            contentId: "c-older",
            expectedRevision: tagged.revision,
            tags: Array.from({ length: 21 }, (_, idx) => `t${idx}`),
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "invalid",
      );

      // 复用已有标签到第二份资料，验证多标签 AND 筛选与 counts
      await store.updateContentTags(alice, {
        commandId: "cmd-tag-2",
        contentId: "c-newer",
        expectedRevision: newer.revision,
        tags: ["design", "复盘"],
        now: "2026-12-05T08:05:00.000Z",
      });

      const byDesign = await store.listContent(alice, { tag: "DESIGN" });
      assert.deepEqual(
        byDesign.map((r) => r.content_id),
        ["c-newer", "c-older"],
      );
      const byBoth = await store.listContent(alice, {
        tags: ["design", "Q4"],
      });
      assert.deepEqual(
        byBoth.map((r) => r.content_id),
        ["c-older"],
      );
      const counts = await store.contentCounts(alice, { tags: ["design"] });
      assert.deepEqual(
        counts.map((c) => ({ projectId: c.projectId, count: c.count })),
        [
          { projectId: aliceDeskId, count: 1 },
          { projectId: "proj-1", count: 1 },
        ].sort((a, b) => a.projectId.localeCompare(b.projectId)),
      );

      // 移除标签
      const removed = await store.updateContentTags(alice, {
        commandId: "cmd-tag-rm",
        contentId: "c-older",
        expectedRevision: tagged.revision,
        tags: ["Design"],
      });
      assert.deepEqual(removed.tags, ["Design"]);

      // 归档资料禁止改标签，但在 archived 视图保留并可按标签筛选
      const archived = await store.archiveContent(alice, {
        commandId: "cmd-arch",
        contentId: "c-older",
        expectedRevision: removed.revision,
      });
      await assert.rejects(
        () =>
          store.updateContentTags(alice, {
            commandId: "cmd-tag-archived",
            contentId: "c-older",
            expectedRevision: archived.revision,
            tags: ["New"],
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "conflict",
      );
      const archivedFiltered = await store.listContent(alice, {
        archived: "only",
        tag: "design",
      });
      assert.deepEqual(
        archivedFiltered.map((r) => r.content_id),
        ["c-older"],
      );
      assert.deepEqual(archivedFiltered[0]!.tags, ["Design"]);

      // 彻底删除（硬删路径）清除 content_tags
      await store.purgeContent(alice, {
        commandId: "cmd-purge-older",
        contentId: "c-older",
        expectedRevision: archived.revision,
      });
      const tagsAfterPurge = await store.listContentTags(alice, {
        archived: "all",
      });
      const designSummary = tagsAfterPurge.items.find(
        (item) => item.tagKey === "design",
      );
      assert.equal(designSummary?.count, 1);

      // 彻底删除（tombstone 软删路径）也清除 content_tags
      const newerRow = await store.content(alice, "c-newer");
      const newerArch = await store.archiveContent(alice, {
        commandId: "cmd-arch-newer",
        contentId: "c-newer",
        expectedRevision: newerRow.revision,
      });
      await store.createTask(alice, {
        commandId: "cmd-task-ref",
        taskId: "task-ref",
        projectId: "proj-1",
        title: "引用任务",
        description: "",
        assigneeId: "alice",
        now: "2026-12-05T09:00:00.000Z",
      });
      await store.linkWork(alice, {
        commandId: "cmd-link-ref",
        fromId: "task-ref",
        toId: "c-newer",
        kind: "references",
      });
      const purgeNewer = await store.purgeContent(alice, {
        commandId: "cmd-purge-newer",
        contentId: "c-newer",
        expectedRevision: newerArch.revision,
      });
      assert.equal(purgeNewer.tombstoneRetained, true);
    } finally {
      await store.close();
    }

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const remaining = db
        .prepare("SELECT COUNT(*) AS count FROM content_tags")
        .get() as { count: number };
      assert.equal(remaining.count, 0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("权限隔离与 Agent 前台/后台权威边界", async () => {
  const dir = makeTempDir("morphz-tags-auth-");
  const dbPath = join(dir, "platform.sqlite");
  try {
    const store = await PlatformStore.sqlite(dbPath, makeVerifier("t1"));
    try {
      const { alice, bob, aliceDeskId } = await seedBaseWorkspace(store);
      const aliceDoc = await recordDoc(
        store,
        alice,
        "c-alice",
        "proj-1",
        "Alice 私密文档",
        "2026-12-01T10:00:00.000Z",
      );
      const deskDoc = await recordDoc(
        store,
        alice,
        "c-desk",
        aliceDeskId,
        "Alice 桌面文档",
        "2026-12-01T11:00:00.000Z",
      );
      const bobDoc = await recordDoc(
        store,
        bob,
        "c-bob",
        "proj-bob",
        "Bob 私密文档",
        "2026-12-01T11:00:00.000Z",
      );

      await store.updateContentTags(alice, {
        commandId: "cmd-a1",
        contentId: "c-alice",
        expectedRevision: aliceDoc.revision,
        tags: ["机密战略"],
      });
      await store.updateContentTags(bob, {
        commandId: "cmd-b1",
        contentId: "c-bob",
        expectedRevision: bobDoc.revision,
        tags: ["Bob专用"],
      });

      // Bob 看不到 Alice 的标签，也无法修改
      const bobTags = await store.listContentTags(bob);
      assert.deepEqual(
        bobTags.items.map((item) => item.label),
        ["Bob专用"],
      );
      await assert.rejects(
        () =>
          store.updateContentTags(bob, {
            commandId: "cmd-bob-attack",
            contentId: "c-alice",
            expectedRevision: aliceDoc.revision + 1,
            tags: ["入侵"],
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "forbidden",
      );

      // 前台 Agent (input) 允许修改未归项目资料标签，并如实记录 author_actant_id / runtime_input_id
      const agentInput: PlatformActor = { credential: "agent:input:desk" };
      const updated = await store.updateContentTags(agentInput, {
        commandId: "cmd-agent-tag",
        contentId: "c-desk",
        expectedRevision: deskDoc.revision,
        tags: ["整理完成"],
      });
      assert.deepEqual(updated.tags, ["整理完成"]);

      // 后台自主任务 (task-run) 严格禁止修改用户资料标签
      const agentTaskRun: PlatformActor = { credential: "agent:task-run:proj1" };
      await assert.rejects(
        () =>
          store.updateContentTags(agentTaskRun, {
            commandId: "cmd-taskrun-tag",
            contentId: "c-alice",
            expectedRevision: aliceDoc.revision + 1,
            tags: ["自主标签"],
          }),
        (err: unknown) =>
          err instanceof PlatformStorageError && err.code === "forbidden",
      );
    } finally {
      await store.close();
    }

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const receipt = db
        .prepare(
          "SELECT actor_actant_id, runtime_input_id, operation FROM command_receipts WHERE command_id='cmd-agent-tag'",
        )
        .get() as {
        actor_actant_id: string;
        runtime_input_id: string;
        operation: string;
      };
      assert.deepEqual(
        { ...receipt },
        {
          actor_actant_id: "morphz-agent",
          runtime_input_id: "input-desk-1",
          operation: "update-content-tags",
        },
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("250+ 条资料大夹具下有界分页与 SQLite EXPLAIN QUERY PLAN 命中索引", async () => {
  const dir = makeTempDir("morphz-tags-scale-");
  const dbPath = join(dir, "platform.sqlite");
  try {
    const store = await PlatformStore.sqlite(dbPath, makeVerifier("t1"));
    try {
      const { alice, aliceDeskId } = await seedBaseWorkspace(store);
      for (let i = 0; i < 260; i++) {
        const ts = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 1000).toISOString();
        const cid = `c-bulk-${String(i).padStart(4, "0")}`;
        const row = await recordDoc(
          store,
          alice,
          cid,
          i % 2 === 0 ? aliceDeskId : "proj-1",
          `批量资料 ${i}`,
          ts,
        );
        const tag = `tag-${String(i % 65).padStart(2, "0")}`;
        const tags = i % 3 === 0 ? ["common", tag] : [tag];
        await store.updateContentTags(alice, {
          commandId: `cmd-bulk-tag-${i}`,
          contentId: cid,
          expectedRevision: row.revision,
          tags,
        });
      }

      // 验证 listContentTags 有界翻页完整覆盖 66 个唯一标签
      const seenKeys = new Set<string>();
      let after: { tagKey: string } | undefined;
      let pages = 0;
      do {
        const page = await store.listContentTags(alice, { limit: 25, after });
        pages++;
        for (const item of page.items) {
          assert.ok(!seenKeys.has(item.tagKey), "游标不得重复返回标签");
          seenKeys.add(item.tagKey);
        }
        after = page.nextCursor ?? undefined;
      } while (after);
      assert.equal(seenKeys.size, 66);
      assert.equal(pages, 3);

      // 验证前缀搜索有界筛选
      const filteredTags = await store.listContentTags(alice, {
        query: "tag-0",
        limit: 20,
      });
      assert.equal(filteredTags.items.length, 10);

      // 验证 listContent 按 common 标签游标分页完整无重复
      const seenIds = new Set<string>();
      let before: { key: string; contentId: string } | undefined;
      do {
        const rows = await store.listContent(alice, {
          tag: "common",
          sort: "updated",
          limit: 30,
          before,
        });
        for (const row of rows) {
          assert.ok(!seenIds.has(row.content_id));
          seenIds.add(row.content_id);
        }
        if (rows.length < 30) break;
        const last = rows[rows.length - 1]!;
        before = { key: last.updated_at, contentId: last.content_id };
      } while (before);
      assert.equal(seenIds.size, Math.ceil(260 / 3));
    } finally {
      await store.close();
    }

    // 检查 SQLite 查询计划
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const listPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT c.content_id
           FROM content_entries c
           JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id
           JOIN project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id
           JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id
           WHERE c.tenant_id='t1' AND m.principal_id='p-alice' AND c.deleted_at IS NULL AND p.deleted_at IS NULL AND c.archived_at IS NULL AND c.pinned_at IS NULL
             AND EXISTS (SELECT 1 FROM content_tags ct WHERE ct.tenant_id=c.tenant_id AND ct.content_id=c.content_id AND ct.tag_key='common')
           ORDER BY c.updated_at DESC, c.content_id DESC
           LIMIT 30`,
        )
        .all() as Array<{ detail: string }>;
      const listPlanText = listPlan.map((r) => r.detail).join("\n");
      assert.ok(
        !/SCAN\s+content_tags\b/i.test(listPlanText),
        `listContent tag EXISTS 不应全表扫描 content_tags:\n${listPlanText}`,
      );

      const tagsPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT t.tag_key, MIN(t.tag_label) AS tag_label, COUNT(*) AS item_count
           FROM content_tags t
           JOIN content_entries c ON c.tenant_id=t.tenant_id AND c.content_id=t.content_id
           JOIN app_instances i ON i.tenant_id=c.tenant_id AND i.instance_id=c.instance_id AND i.app_id=c.app_id
           JOIN project_members m ON m.tenant_id=c.tenant_id AND m.project_id=c.project_id
           JOIN projects p ON p.tenant_id=c.tenant_id AND p.project_id=c.project_id
           WHERE t.tenant_id='t1' AND c.tenant_id='t1' AND m.principal_id='p-alice' AND c.deleted_at IS NULL AND p.deleted_at IS NULL AND c.archived_at IS NULL
           GROUP BY t.tag_key
           ORDER BY t.tag_key ASC
           LIMIT 51`,
        )
        .all() as Array<{ detail: string }>;
      const tagsPlanText = tagsPlan.map((r) => r.detail).join("\n");
      assert.ok(
        tagsPlanText.includes("content_tags_by_tag"),
        `listContentTags 应使用覆盖索引 content_tags_by_tag:\n${tagsPlanText}`,
      );
      assert.ok(
        !/USE TEMP B-TREE FOR GROUP BY/i.test(tagsPlanText),
        `listContentTags 不应触发 TEMP B-TREE FOR GROUP BY:\n${tagsPlanText}`,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
