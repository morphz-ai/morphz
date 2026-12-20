import {resource} from "./native-read-fixture.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Application } from "../packages/application/src/application.js";
import {
  AgentTools,
  type HostInvocation,
  type ToolScope,
} from "../packages/application/src/agent-tools.js";
import { PlatformAgentTools } from "../packages/application/src/platform-agent-tools.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { ManagedArtifactStore } from "../packages/managed-artifact-store/src/store.js";
import {
  PlatformStore,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
import {
  platformV17Hash,
  platformV17Sql,
  platformV18Hash,
  platformV18Sql,
  platformV19Hash,
  platformV19Sql,
  platformV20Hash,
  platformV20Sql,
} from "./fixtures/platform-schema-history.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGmQAAAAASUVORK5CYII=",
  "base64",
);

function dummyPlatformVerifier(): PlatformAuthorityVerifier {
  return {
    async resolveActor(actor) {
      return {
        tenantId: "t1",
        principalId: "p1",
        actantId: actor.credential === "agent" ? "morphz-agent" : "alice",
        kind: actor.credential === "agent" ? "agent" : "human",
        runtimeInputId: actor.credential === "agent" ? "input-1" : null,
      };
    },
    async resolveActant() {
      return { principalId: "p1", kind: "human" as const };
    },
    async resolveProjectAgent() {
      return null;
    },
    async verifyApplicationObject() {
      return true;
    },
  };
}

function listAllFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listAllFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

test("M1.1: Platform v17->v18 迁移自动升级并从 work_relations 回填 source_task_id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-v17-v18-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA foreign_keys = ON;");
    rawDb.exec(platformV17Sql);
    rawDb.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK (version > 0), schema_sha256 TEXT NOT NULL);",
    );
    rawDb
      .prepare("INSERT INTO platform_schema_version(version,schema_sha256) VALUES(17,?)")
      .run(platformV17Hash);
    const now = "2026-10-01T00:00:00.000Z";
    rawDb
      .prepare("INSERT INTO tenants(tenant_id,created_at) VALUES('t1',?)")
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision) VALUES('t1',1,1,0,1,1,0)",
      )
      .run();
    rawDb
      .prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('t1','proj-1','project','p1','项目一',1,?,?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES('t1','proj-1','p1',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO app_installations(tenant_id,app_id,installation_id,state,installed_at) VALUES('t1','morphz.objects','install-obj','active',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO app_instances(tenant_id,app_id,instance_id,route_kind,node_id,route_ref,revision,state,created_at) VALUES('t1','morphz.objects','inst-obj','service',NULL,'objects',1,'active',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO tasks(tenant_id,task_id,project_id,title,description,assignee_id,assignment,execution,delivery,order_rank,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at) VALUES('t1','task-src','proj-1','任务一','','alice','accepted','planned','none',1000,1,'p1','alice',?,?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO content_entries(tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,availability,revision,created_at,updated_at,deleted_at) VALUES('t1','cnt-1','morphz.objects','inst-obj','obj-1','proj-1','document','旧版产出','1','available',1,?,?,NULL)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO work_relations(tenant_id,relation_id,source_task_id,source_content_id,target_task_id,target_content_id,kind,created_by_principal_id,created_by_actant_id,created_at) VALUES('t1','rel-1','task-src',NULL,NULL,'cnt-1','produces','p1','alice',?)",
      )
      .run(now);
    rawDb.close();

    const store = await PlatformStore.sqlite(dbPath, dummyPlatformVerifier());
    try {
      const row = await store.content({ credential: "human" }, "cnt-1");
      assert.equal(row.source_task_id, "task-src");
      assert.equal(row.author_kind, "human");
      assert.equal(row.archived_at, null);
      assert.equal(row.pinned_at, null);
      assert.equal(row.starred_at, null);
      assert.equal(row.byte_length, 0);
      const nav = await store.conversationNavigation({ credential: "human" });
      assert.equal(nav.revisions.content, 0);
    } finally {
      await store.close();
    }

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = inspect
        .prepare("SELECT version FROM platform_schema_version")
        .get() as { version: number };
      assert.equal(Number(ver.version), 31);
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1.1b: Platform v18->v19 迁移保留 pinned_at 并补齐 starred_at 与 content_starred_live 索引", async () => {
  const computedV18Hash = schemaHash(platformV18Sql);
  assert.equal(computedV18Hash, platformV18Hash);

  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-v18-v19-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA foreign_keys = ON;");
    rawDb.exec(platformV18Sql);
    rawDb.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK (version > 0), schema_sha256 TEXT NOT NULL);",
    );
    rawDb
      .prepare("INSERT INTO platform_schema_version(version,schema_sha256) VALUES(18,?)")
      .run(platformV18Hash);
    const now = "2026-10-10T00:00:00.000Z";
    const pinnedAt = "2026-10-11T08:00:00.000Z";
    rawDb
      .prepare("INSERT INTO tenants(tenant_id,created_at) VALUES('t1',?)")
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('t1',1,1,0,0,1,0,1)",
      )
      .run();
    rawDb
      .prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('t1','proj-1','project','p1','项目一',1,?,?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES('t1','proj-1','p1',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO app_installations(tenant_id,app_id,installation_id,state,installed_at) VALUES('t1','morphz.objects','install-obj','active',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO app_instances(tenant_id,app_id,instance_id,route_kind,node_id,route_ref,revision,state,created_at) VALUES('t1','morphz.objects','inst-obj','service',NULL,'objects',1,'active',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO content_entries(tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,availability,revision,created_at,updated_at,pinned_at,deleted_at) VALUES('t1','cnt-1','morphz.objects','inst-obj','obj-1','proj-1','document','已置顶资料','1','available',1,?,?,?,NULL)",
      )
      .run(now, now, pinnedAt);
    rawDb.close();

    const store = await PlatformStore.sqlite(dbPath, dummyPlatformVerifier());
    try {
      const row = await store.content({ credential: "human" }, "cnt-1");
      assert.equal(row.pinned_at, pinnedAt);
      assert.equal(row.starred_at, null);
    } finally {
      await store.close();
    }

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = inspect
        .prepare("SELECT MAX(version) AS version FROM platform_schema_version")
        .get() as { version: number };
      assert.equal(Number(ver.version), 31);
      const idx = inspect
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'content_starred_live'")
        .get() as { name: string } | undefined;
      assert.equal(idx?.name, "content_starred_live");
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1.1c: Platform v19->v20 迁移补齐三条 library-hardening-v20 索引并保持 Query Plan 命中", async () => {
  assert.equal(schemaHash(platformV19Sql), platformV19Hash);
  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-v19-v20-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA foreign_keys = ON;");
    rawDb.exec(platformV19Sql);
    rawDb.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK (version > 0), schema_sha256 TEXT NOT NULL);",
    );
    rawDb
      .prepare("INSERT INTO platform_schema_version(version,schema_sha256) VALUES(19,?)")
      .run(platformV19Hash);
    const now = "2026-10-12T00:00:00.000Z";
    rawDb.prepare("INSERT INTO tenants(tenant_id,created_at) VALUES('t1',?)").run(now);
    rawDb
      .prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('t1',1,1,0,0,1,0,1)",
      )
      .run();
    rawDb.close();

    const store = await PlatformStore.sqlite(dbPath, dummyPlatformVerifier());
    await store.close();

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = inspect
        .prepare("SELECT MAX(version) AS version FROM platform_schema_version")
        .get() as { version: number };
      assert.equal(Number(ver.version), 31);

      const expectedIndexes = [
        "project_app_links_active_by_resource",
        "task_run_watch_sources_by_object",
        "content_metadata_backfill",
      ];
      for (const name of expectedIndexes) {
        const row = inspect
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?")
          .get(name) as { name: string } | undefined;
        assert.equal(row?.name, name, `index ${name} should exist after v20 migration`);
      }

      const plan = (sql: string) =>
        inspect
          .prepare(sql)
          .all()
          .map((r) => String((r as { detail?: string }).detail ?? ""))
          .join(" ");
      assert.match(
        plan("EXPLAIN QUERY PLAN SELECT title FROM project_app_links WHERE tenant_id='t1' AND deleted_at IS NULL AND resource_id='cnt-1' LIMIT 5"),
        /project_app_links_active_by_resource/,
      );
      assert.match(
        plan("EXPLAIN QUERY PLAN SELECT task_id FROM task_run_watch_sources WHERE tenant_id='t1' AND source_object_id='cnt-1' LIMIT 5"),
        /task_run_watch_sources_by_object/,
      );
      assert.match(
        plan("EXPLAIN QUERY PLAN SELECT content_id FROM content_entries WHERE tenant_id='t1' AND deleted_at IS NULL AND (preview_excerpt IS NULL OR byte_length = 0) ORDER BY content_id ASC LIMIT 50"),
        /content_metadata_backfill/,
      );
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1.2 & M1.3: 资料归档/置顶/墓碑清理不变量与 SQLite EXPLAIN QUERY PLAN 索引覆盖", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const s = f.session();
    const docA = await s.createPlatformDocument({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: f.projectId,
      title: "被任务引用的文档",
      markdown: "# 成果文档\n包含用于预览摘要的正文段落。",
    });
    const docB = await s.createPlatformDocument({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: f.projectId,
      title: "独立可彻底清除文档",
      markdown: "# 独立文档\n没有任何关联引用，直接清除。",
    });

    const taskId = "task-" + randomUUID();
    await s.createPlatformTask({
      commandId: randomUUID(),
      taskId,
      projectId: f.projectId,
      title: "产出关联任务",
      assigneeId: localAccess.actantId,
    });
    await s.linkPlatformWork({
      commandId: randomUUID(),
      fromId: taskId,
      toId: docA.contentId,
      kind: "produces",
    });

    // Active entry cannot be purged directly
    await assert.rejects(
      s.purgePlatformContent({
        commandId: randomUUID(),
        contentId: docA.contentId,
        expectedRevision: 1,
      }),
      /先将资料归档/,
    );

    // Track navigation_heads.content_revision increments on pin/archive/unarchive/purge
    const nav0 = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.conversationNavigation(actor),
    );

    const pinned = await s.pinPlatformContent({
      commandId: randomUUID(),
      contentId: docA.contentId,
      expectedRevision: 1,
      pinned: true,
    });
    assert.ok(pinned.pinnedAt);
    assert.equal(pinned.revision, 2);

    const starredB = await s.starPlatformContent({
      commandId: randomUUID(),
      contentId: docB.contentId,
      expectedRevision: 1,
      starred: true,
    });
    assert.ok(starredB.starredAt);
    assert.equal(starredB.revision, 2);
    const starredPage = await s.listPlatformContent({
      starredOnly: true,
      archived: "exclude",
      sort: "updated",
    });
    assert.deepEqual(
      starredPage.map((entry) => entry.id),
      [docB.contentId],
    );

    const archivedA = await s.archivePlatformContent({
      commandId: randomUUID(),
      contentId: docA.contentId,
      expectedRevision: 2,
    });
    assert.ok(archivedA.archivedAt);
    assert.equal(archivedA.revision, 3);

    // Pin should have been cleared on archive
    const afterArchiveA = await s.getPlatformContent({
      contentId: docA.contentId,
    });
    assert.equal(afterArchiveA.pinnedAt, null);
    assert.equal(afterArchiveA.archivedAt, archivedA.archivedAt);

    // Unarchive then re-archive
    const unarchivedA = await s.unarchivePlatformContent({
      commandId: randomUUID(),
      contentId: docA.contentId,
      expectedRevision: 3,
    });
    assert.equal(unarchivedA.revision, 4);
    const reArchivedA = await s.archivePlatformContent({
      commandId: randomUUID(),
      contentId: docA.contentId,
      expectedRevision: 4,
    });

    // Archive docB as well
    const archivedB = await s.archivePlatformContent({
      commandId: randomUUID(),
      contentId: docB.contentId,
      expectedRevision: 2,
    });

    // listContent archived modes
    const liveList = (await s.listPlatformContent({
      projectId: f.projectId,
    })) as Array<{ id: string }>;
    assert.deepEqual(liveList, []);
    const archivedList = (await s.listPlatformContent({
      projectId: f.projectId,
      archived: "only",
    })) as Array<{ id: string }>;
    assert.equal(archivedList.length, 2);

    // Purge docA (referenced by task relation -> tombstone retained)
    const purgeCmdA = randomUUID();
    const purgedA = await s.purgePlatformContent({
      commandId: purgeCmdA,
      contentId: docA.contentId,
      expectedRevision: reArchivedA.revision,
    });
    assert.equal(purgedA.tombstoneRetained, true);
    // Idempotent replay of docA purge must preserve tombstoneRetained
    const replayA = await s.purgePlatformContent({
      commandId: purgeCmdA,
      contentId: docA.contentId,
      expectedRevision: reArchivedA.revision,
    });
    assert.deepEqual(replayA, purgedA);

    // Purge docB (unreferenced -> tombstoneRetained: false, physically deleted)
    const purgeCmdB = randomUUID();
    const purgedB = await s.purgePlatformContent({
      commandId: purgeCmdB,
      contentId: docB.contentId,
      expectedRevision: archivedB.revision,
    });
    assert.equal(purgedB.tombstoneRetained, false);
    const replayB = await s.purgePlatformContent({
      commandId: purgeCmdB,
      contentId: docB.contentId,
      expectedRevision: archivedB.revision,
    });
    assert.deepEqual(replayB, purgedB);
    await f.domains.work.authority.withSession(localAccess, () => {}, async (actor) => {
      const tombRead = await f.domains.content.platform.content(actor, docA.contentId, {
        includeDeleted: true,
      });
      assert.equal(tombRead.availability, "deleted");
      await assert.rejects(
        f.domains.content.platform.content(actor, docB.contentId, {
          includeDeleted: true,
        }),
        /内容不存在或无权访问/,
      );
      const rels = await f.domains.content.platform.listWorkRelations(actor, taskId);
      assert.ok(rels.some((r) => r.toId === docA.contentId));
    });

    const nav1 = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.conversationNavigation(actor),
    );
    assert.ok(nav1.revisions.content! > (nav0.revisions.content ?? 0));

    // SQLite EXPLAIN QUERY PLAN assertions on content_entries indexed queries
    const db = new DatabaseSync(join(f.directory, "platform.sqlite"), {
      readOnly: true,
    });
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM content_entries WHERE content_id=?")
        .get(docB.contentId) as { n: number };
      assert.equal(Number(row.n), 0, "unreferenced purge should physically remove row");

      const tombA = db
        .prepare(
          "SELECT availability,deleted_at FROM content_entries WHERE content_id=?",
        )
        .get(docA.contentId) as { availability: string; deleted_at: string | null };
      assert.equal(tombA.availability, "deleted");
      assert.ok(tombA.deleted_at);

      const explainPlans = [
        {
          label: "pinned live",
          sql: "EXPLAIN QUERY PLAN SELECT content_id FROM content_entries WHERE tenant_id=? AND deleted_at IS NULL AND archived_at IS NULL AND pinned_at IS NOT NULL ORDER BY pinned_at DESC,updated_at DESC,content_id DESC LIMIT 20",
          expectedIndex: "content_pinned_live",
        },
        {
          label: "starred live",
          sql: "EXPLAIN QUERY PLAN SELECT content_id FROM content_entries WHERE tenant_id=? AND deleted_at IS NULL AND archived_at IS NULL AND starred_at IS NOT NULL ORDER BY starred_at DESC,updated_at DESC,content_id DESC LIMIT 20",
          expectedIndex: "content_starred_live",
        },
        {
          label: "live by updated",
          sql: "EXPLAIN QUERY PLAN SELECT content_id FROM content_entries WHERE tenant_id=? AND deleted_at IS NULL AND archived_at IS NULL AND pinned_at IS NULL ORDER BY updated_at DESC,content_id DESC LIMIT 20",
          expectedIndex: "content_live_by_updated",
        },
        {
          label: "project live by updated",
          sql: "EXPLAIN QUERY PLAN SELECT content_id FROM content_entries WHERE tenant_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL AND pinned_at IS NULL ORDER BY updated_at DESC,content_id DESC LIMIT 20",
          expectedIndex: "content_project_live_by_updated",
        },
        {
          label: "archived by time",
          sql: "EXPLAIN QUERY PLAN SELECT content_id FROM content_entries WHERE tenant_id=? AND deleted_at IS NULL AND archived_at IS NOT NULL ORDER BY archived_at DESC,content_id DESC LIMIT 20",
          expectedIndex: "content_archived_by_time",
        },
        {
          label: "archived by size (storage candidates)",
          sql: "EXPLAIN QUERY PLAN SELECT content_id FROM content_entries WHERE tenant_id=? AND deleted_at IS NULL AND archived_at IS NOT NULL ORDER BY byte_length DESC,archived_at DESC,content_id DESC LIMIT 30",
          expectedIndex: "content_archived_by_size",
        },
      ];
      for (const plan of explainPlans) {
        const rows = db
          .prepare(plan.sql)
          .all(...(plan.sql.includes("project_id=?") ? ["t", "p"] : ["t"])) as Array<{
          detail: string;
        }>;
        const details = rows.map((r) => r.detail).join("\n");
        assert.ok(
          details.includes(plan.expectedIndex),
          `${plan.label} should use ${plan.expectedIndex}, got:\n${details}`,
        );
        assert.ok(
          !details.includes("USE TEMP B-TREE"),
          `${plan.label} must not use TEMP B-TREE, got:\n${details}`,
        );
      }
    } finally {
      db.close();
    }
  } finally {
    await f.close();
  }
});

test("M1.4: ManagedArtifactStore.purgeDeletedArtifacts 安全跳过活跃记录、保留共享 sha256 并在零引用时物理删除", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-artifact-purge-"));
  try {
    const storeId = "store_test_" + "a".repeat(24);
    const store = await ManagedArtifactStore.sqlite({
      root: dir,
      storeId,
      maxBytes: 10 * 1024 * 1024,
      authorizer: {
        async authorize() {
          return { tenantId: "t1", principalId: "p1" };
        },
      },
    });
    try {
      const sharedBytes = Buffer.from("shared binary payload for purge gc test!");
      const sharedSha = createHash("sha256").update(sharedBytes).digest("hex");
      const uniqueBytes = Buffer.from("active unique payload");
      const uniqueSha = createHash("sha256").update(uniqueBytes).digest("hex");

      await store.put({
        credential: "c",
        commandId: randomUUID(),
        artifactId: "art-active",
        baseRevision: 0,
        mime: "application/octet-stream",
        expectedSha256: uniqueSha,
        bytes: uniqueBytes,
      });
      await store.put({
        credential: "c",
        commandId: randomUUID(),
        artifactId: "art-shared-1",
        baseRevision: 0,
        mime: "application/octet-stream",
        expectedSha256: sharedSha,
        bytes: sharedBytes,
      });
      await store.put({
        credential: "c",
        commandId: randomUUID(),
        artifactId: "art-shared-2",
        baseRevision: 0,
        mime: "application/octet-stream",
        expectedSha256: sharedSha,
        bytes: sharedBytes,
      });

      const sharedBlobPath = join(dir, "blobs", sharedSha.slice(0, 2), sharedSha);
      assert.ok(existsSync(sharedBlobPath));

      // Soft-delete art-shared-1 ONLY; try purging both [art-active, art-shared-1]
      await store.delete({
        credential: "c",
        commandId: randomUUID(),
        artifactId: "art-shared-1",
        baseRevision: 1,
      });
      const firstPurge = await store.purgeDeletedArtifacts([
        "art-active",
        "art-shared-1",
      ]);
      assert.deepEqual(firstPurge.skippedArtifacts, ["art-active"]);
      assert.deepEqual(firstPurge.purgedArtifacts, ["art-shared-1"]);
      assert.deepEqual(firstPurge.removedBlobs, []);
      assert.equal(firstPurge.freedBytes, 0);
      assert.ok(existsSync(sharedBlobPath), "shared blob must stay for art-shared-2");

      // Soft-delete art-shared-2 and purge
      await store.delete({
        credential: "c",
        commandId: randomUUID(),
        artifactId: "art-shared-2",
        baseRevision: 1,
      });
      const secondPurge = await store.purgeDeletedArtifacts(["art-shared-2"]);
      assert.deepEqual(secondPurge.purgedArtifacts, ["art-shared-2"]);
      assert.deepEqual(secondPurge.removedBlobs, [sharedSha]);
      assert.equal(secondPurge.freedBytes, sharedBytes.byteLength);
      assert.ok(!existsSync(sharedBlobPath), "unreferenced blob must be unlinked");

      // Soft-delete and purge art-active as well, verify committed_bytes reaches 0 & integrity is clean
      await store.delete({
        credential: "c",
        commandId: randomUUID(),
        artifactId: "art-active",
        baseRevision: 1,
      });
      await store.purgeDeletedArtifacts(["art-active"]);

      const integrity = await store.inspectIntegrity();
      assert.deepEqual(integrity.damaged, []);
      assert.deepEqual(integrity.orphans, []);
      assert.equal(integrity.usageMismatch, false);

      const db = new DatabaseSync(join(dir, "manifest.sqlite"), {
        readOnly: true,
      });
      try {
        const usage = db
          .prepare("SELECT committed_bytes FROM store_usage WHERE id=1")
          .get() as { committed_bytes: number };
        assert.equal(Number(usage.committed_bytes), 0);
      } finally {
        db.close();
      }
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1.5: Objects 共享图片安全清理 & Reader app_private 书籍硬删除并回收磁盘原件", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const s = f.session();
    const upload = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.images.service.upload(actor, TINY_PNG),
    );
    const img1 = await s.createPlatformImage({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: f.projectId,
      title: "共享图片一",
      assetId: upload.assetId,
      alt: "第一张共享 PNG",
    });
    const img2 = await s.createPlatformImage({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: f.projectId,
      title: "共享图片二",
      assetId: upload.assetId,
      alt: "第二张共享 PNG",
    });

    // Archive & purge img1; img2 MUST remain readable!
    await s.archivePlatformContent({
      commandId: randomUUID(),
      contentId: img1.contentId,
      expectedRevision: 1,
    });
    await s.purgePlatformContent({
      commandId: randomUUID(),
      contentId: img1.contentId,
      expectedRevision: 2,
    });
    const readImg2 = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.images.service.read(actor, upload.assetId),
    );
    assert.deepEqual(readImg2.bytes, TINY_PNG);

    // Archive & purge img2; image store physical blob files must be gone!
    await s.archivePlatformContent({
      commandId: randomUUID(),
      contentId: img2.contentId,
      expectedRevision: 1,
    });
    const purged2 = await s.purgePlatformContent({
      commandId: randomUUID(),
      contentId: img2.contentId,
      expectedRevision: 2,
    });
    assert.equal(purged2.freedBytes, TINY_PNG.byteLength);
    assert.deepEqual(listAllFiles(join(f.directory, "images", "blobs")), []);

    // Import Reader book & purge
    const imported = await s.importReading({
      commandId: randomUUID(),
      projectId: f.projectId,
      relativePath: "reader-purge-target.md",
      data: Buffer.from("# 第一章\n量子图书检索锚点 正文内容。"),
    });
    assert.ok(listAllFiles(join(f.directory, "reader-originals", "blobs")).length === 1);
    const searchBefore = await s.search({
      query: "量子图书检索锚点",
      includeTitles: false,
      appIds: ["morphz.reader"],
    });
    assert.equal(searchBefore.total, 1);

    await s.archivePlatformContent({
      commandId: randomUUID(),
      contentId: imported.entityId,
      expectedRevision: 1,
    });
    const purgedBook = await s.purgePlatformContent({
      commandId: randomUUID(),
      contentId: imported.entityId,
      expectedRevision: 2,
    });
    assert.ok(purgedBook.freedBytes > 0);
    assert.deepEqual(listAllFiles(join(f.directory, "reader-originals", "blobs")), []);

    const readerDb = new DatabaseSync(join(f.directory, "reader.sqlite"), {
      readOnly: true,
    });
    try {
      const booksCount = (
        readerDb.prepare("SELECT COUNT(*) AS n FROM books").get() as {
          n: number;
        }
      ).n;
      const chunksCount = (
        readerDb
          .prepare("SELECT COUNT(*) AS n FROM reader_search_chunks")
          .get() as { n: number }
      ).n;
      assert.equal(Number(booksCount), 0);
      assert.equal(Number(chunksCount), 0);
    } finally {
      readerDb.close();
    }
  } finally {
    await f.close();
  }
});

test("M1.6: 融合搜索 archived 过滤与 content.import-attachment 导入多类型附件", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const s = f.session();
    const humanDoc = await s.createPlatformDocument({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: f.projectId,
      title: "人类笔记",
      markdown: "# 笔记\n统一检索口令alpha 人类手写正文。",
    });
    const importedDoc = await s.importPlatformDocument({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: f.projectId,
      relativePath: "外部摘录.md",
      text: "统一检索口令alpha 导入文档正文。",
    });
    const readerDoc = await s.importReading({
      commandId: randomUUID(),
      projectId: f.projectId,
      relativePath: "书籍片段.md",
      data: Buffer.from("# 第一节\n统一检索口令alpha 书库分片正文。"),
    });

    const activeSearch = await s.search({
      query: "统一检索口令alpha",
      includeTitles: false,
    });
    assert.equal(activeSearch.total, 3);
    assert.deepEqual(
      new Set(activeSearch.hits.map((h) => h.artifactId)),
      new Set([humanDoc.contentId, importedDoc.contentId, readerDoc.entityId]),
    );

    // Archive readerDoc and test exclude/only/all
    await s.archivePlatformContent({
      commandId: randomUUID(),
      contentId: readerDoc.entityId,
      expectedRevision: 1,
    });
    assert.equal(
      (
        await s.search({
          query: "统一检索口令alpha",
          includeTitles: false,
          archived: "exclude",
        })
      ).total,
      2,
    );
    const archivedOnlySearch = await s.search({
      query: "统一检索口令alpha",
      includeTitles: false,
      archived: "only",
    });
    assert.equal(archivedOnlySearch.total, 1);
    assert.equal(archivedOnlySearch.hits[0]?.artifactId, readerDoc.entityId);
    assert.equal(
      (
        await s.search({
          query: "统一检索口令alpha",
          includeTitles: false,
          archived: "all",
        })
      ).total,
      3,
    );

    // Test content.import-attachment via stubbed RuntimeBridge.platformAcceptedAttachment
    const mdBytes = Buffer.from("# 对话附件笔记\n保存自对话附件的 Markdown 内容。");
    const htmlBytes = Buffer.from(
      "<html><head><title>网页长文</title></head><body><h1>第一章</h1><p>转存为阅读书库的正文。</p></body></html>",
    );
    const mdAsset = createHash("sha256")
      .update(`text/markdown\0${createHash("sha256").update(mdBytes).digest("hex")}`)
      .digest("hex");
    const pngAsset = createHash("sha256")
      .update(`image/png\0${createHash("sha256").update(TINY_PNG).digest("hex")}`)
      .digest("hex");
    const htmlAsset = createHash("sha256")
      .update(`text/html\0${createHash("sha256").update(htmlBytes).digest("hex")}`)
      .digest("hex");

    const stubRuntime = {
      async platformAcceptedAttachment(
        _scope: unknown,
        _access: unknown,
        _inputId: string,
        assetId: string,
      ) {
        if (assetId === mdAsset) {
          return {
            mime: "text/markdown",
            bytes: mdBytes,
            name: "meeting-notes.md",
            sha256: createHash("sha256").update(mdBytes).digest("hex"),
          };
        }
        if (assetId === pngAsset) {
          return {
            mime: "image/png",
            bytes: TINY_PNG,
            name: "diagram.png",
            sha256: createHash("sha256").update(TINY_PNG).digest("hex"),
          };
        }
        if (assetId === htmlAsset) {
          return {
            mime: "text/html",
            bytes: htmlBytes,
            name: "article.html",
            sha256: createHash("sha256").update(htmlBytes).digest("hex"),
          };
        }
        return null;
      },
    } as unknown as RuntimeBridge;

    const importApp = new Application(f.store, {
      runtime: stubRuntime,
      platformWork: f.domains.work,
      platformDocuments: f.domains.content,
      platformReader: f.domains.reader,
      images: f.domains.images,
    });
    const importSession = importApp.session(localAccess);
    const resMd = await importSession.importPlatformContentAttachment({
      commandId: randomUUID(),
      projectId: f.projectId,
      conversationId: "conv-1",
      inputId: "input-1",
      assetId: mdAsset,
    });
    assert.equal(resMd.appId, "morphz.objects");
    assert.equal(resMd.kind, "document");
    const entryMd = await s.getPlatformContent({ contentId: resMd.contentId });
    assert.ok(entryMd.previewExcerpt?.includes("对话附件"));
    assert.equal(entryMd.byteLength, mdBytes.byteLength);

    const resImg = await importSession.importPlatformContentAttachment({
      commandId: randomUUID(),
      projectId: f.projectId,
      conversationId: "conv-1",
      inputId: "input-1",
      assetId: pngAsset,
    });
    assert.equal(resImg.appId, "morphz.objects");
    assert.equal(resImg.kind, "image");
    const entryImg = await s.getPlatformContent({ contentId: resImg.contentId });
    assert.equal(entryImg.byteLength, TINY_PNG.byteLength);

    const resHtml = await importSession.importPlatformContentAttachment({
      commandId: randomUUID(),
      projectId: f.projectId,
      conversationId: "conv-1",
      inputId: "input-1",
      assetId: htmlAsset,
    });
    assert.equal(resHtml.appId, "morphz.reader");
    assert.equal(resHtml.kind, "publication");
    const entryHtml = await s.getPlatformContent({ contentId: resHtml.contentId });
    assert.equal(entryHtml.byteLength, htmlBytes.byteLength);
  } finally {
    await f.close();
  }
});

test("M1.7: Agent 权限矩阵（前台可用整理与 Reader 读取；task-run 隐藏并拦截；绝不暴露 purge）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-agent-matrix-"));
  const { WorkspaceStore } = await import("../packages/application/src/store.js");
  const { openApplicationDomainsHost } = await import(
    "../packages/application/src/application-domains-host.js"
  );
  const { createDocument } = await import(
    "../packages/application/src/document-service.js"
  );
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let bound: ReturnType<NonNullable<typeof domains>["bindRuntime"]> | undefined;
  try {
    domains = await openApplicationDomainsHost(dir, workspace);
    const { authority, platform, objects, instanceIds } = domains.content;

    // Seed project, document, task & reader book as Human
    let docContentId = "";
    let readerContentId = "";
    const admission = await authority.withSession(
      localAccess,
      () => {},
      async (actor) => {
        await platform.createProject(actor, {
          commandId: "proj-matrix-cmd",
          projectId: "proj-matrix",
          title: "权限矩阵项目",
        });
        const doc = await createDocument({
          platform,
          objects,
          actor,
          instanceId: instanceIds.objects,
          commandId: "doc-matrix-cmd",
          objectId: "doc-matrix",
          projectId: "proj-matrix",
          title: "Agent 可整理文档",
          markdown: "# 整理目标\n等待归档测试，足够长度的预览内容。",
        });
        docContentId = doc.contentId;
        const book = await domains!.reader.service.import(actor, {
          commandId: "book-matrix-cmd",
          projectId: "proj-matrix",
          name: "agent-read-book.md",
          bytes: Buffer.from("# 第一部分\n阅读器直读校验段落。"),
        });
        readerContentId = book.entityId;
        await platform.createTask(actor, {
          commandId: "task-matrix-cmd",
          taskId: "task-matrix",
          projectId: "proj-matrix",
          title: "后台执行任务",
          assigneeId: "morphz-agent",
        });
        return platform.requestTaskRun(actor, {
          commandId: "start-task-matrix",
          taskId: "task-matrix",
          expectedRevision: 1,
          sessionId: "task-matrix-session",
          intent: "测试后台权限",
          notBefore: "2026-10-01T00:00:00.000Z",
        });
      },
    );

    const inputRoute: HostInvocation = {
      job_id: "job-input",
      tool_call_id: "call-input",
      session_id: "sess-input",
      context_id: "ctx-input",
      principal_id: "human-p",
      agent_id: "agent-a",
      thread_id: "thread-input",
      target_id: "local",
    };
    const taskRoute: HostInvocation = {
      job_id: "job-task",
      tool_call_id: "call-task",
      session_id: admission.sessionId,
      context_id: "ctx-task",
      principal_id: "human-p",
      agent_id: "agent-a",
      thread_id: "thread-task",
      target_id: "local",
    };
    const rootId = `client-schedule-${admission.request.id}`;

    let resolveScope:
      | ((route: HostInvocation, allowDelegatedReader?: boolean) => Promise<ToolScope>)
      | undefined;

    const stubRuntime = {
      teamIdentity: false,
      bindPlatformInputAuthority: () => {},
      bindPlatformReadAuthority: () => {},
      bindMessageAttachments: () => {},
      bindSessionTitleResolver: () => {},
      bindPlatformAgentScope: (fn: typeof resolveScope) => {
        resolveScope = fn;
      },
      inputEvidenceReader: () => ({
        async readThreadInputSource(sessionId: string) {
          if (sessionId === taskRoute.session_id) {
            return {
              thread: {
                id: taskRoute.thread_id,
                session_id: taskRoute.session_id,
                context_id: taskRoute.context_id,
                root_turn_id: rootId,
                initiating_principal_id: taskRoute.principal_id,
                agent_id: taskRoute.agent_id,
                executor_kind: "self",
                executor_id: null,
              },
              source: {
                kind: "schedule",
                schedule_id: admission.request.id,
                source_turn_id: rootId,
                root_thread_id: taskRoute.thread_id,
              },
            };
          }
          return {
            thread: {
              id: inputRoute.thread_id,
              session_id: inputRoute.session_id,
              context_id: inputRoute.context_id,
              root_turn_id: "input-event-1",
              initiating_principal_id: inputRoute.principal_id,
              agent_id: inputRoute.agent_id,
              executor_kind: "self",
              executor_id: null,
            },
            source: {
              kind: "input",
              root_thread_id: inputRoute.thread_id,
              input_event: {
                id: "input-event-1",
                actor: "Session-Client",
                type: "session_message",
                topic: "chat/user_message",
                payload: {
                  session_id: inputRoute.session_id,
                  context_id: inputRoute.context_id,
                  principal_id: inputRoute.principal_id,
                  client_message_id: "input-msg-1",
                  session_io: {
                    request: {
                      io_version: "1",
                      client_message_id: "input-msg-1",
                      message: {
                        format: { id: "morphz.application.input", version: "1" },
                        content: {
                          encoding: "json",
                          value: {
                            type: "object",
                            value: {
                              input_id: { type: "string", value: "input-msg-1" },
                              workspace_id: { type: "string", value: "proj-matrix" },
                              author_actant_id: {
                                type: "string",
                                value: localAccess.actantId,
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          };
        },
        readThread: async (sessionId: string) => ({
          snapshot: {
            thread: {
              id: sessionId === taskRoute.session_id ? taskRoute.thread_id : inputRoute.thread_id,
              session_id: sessionId,
              context_id: "ctx",
              root_turn_id: sessionId === taskRoute.session_id ? rootId : "input-event-1",
              initiating_principal_id: "human-p",
              agent_id: "agent-a",
              executor_kind: "self",
              executor_id: null,
            },
          },
        }),
        readSessionEvent: async () => ({
          id: "input-event-1",
          actor: "Session-Client",
          type: "session_message",
          topic: "chat/user_message",
          payload: {
            session_id: inputRoute.session_id,
            context_id: inputRoute.context_id,
            principal_id: inputRoute.principal_id,
            client_message_id: "input-msg-1",
            session_io: {
              request: {
                io_version: "1",
                client_message_id: "input-msg-1",
                message: {
                  format: { id: "morphz.application.input", version: "1" },
                  content: {
                    encoding: "json",
                    value: {
                      type: "object",
                      value: {
                        input_id: { type: "string", value: "input-msg-1" },
                        workspace_id: { type: "string", value: "proj-matrix" },
                        author_actant_id: {
                          type: "string",
                          value: localAccess.actantId,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
        readSessionSchedule: async () => ({
          id: admission.request.id,
          thread_id: taskRoute.thread_id,
          source_turn_id: rootId,
        }),
      }),
    } as unknown as RuntimeBridge;

    bound = domains.bindRuntime(stubRuntime);
    const platformAgent = new PlatformAgentTools({
      authority: bound.authority,
      work: domains.work.service,
      content: domains.content,
      reader: domains.reader.service,
    });
    const tools = new AgentTools({
      token: "host-token",
      resolveScope: (route, allowDelegatedReader) =>
        resolveScope!(route, allowDelegatedReader),
      platformAgent,
    });

    const inputScope = await resolveScope!(inputRoute);
    assert.equal(inputScope.platformSource, "input");

    // 1. Foreground input discovers content.* lifecycle ops, NEVER content.purge
    const inputOps = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "discover-input" },
      arguments: {
        action: "operations",
        operations: { action: "list", domain: "content", offset: 0, limit: 50, query: "" },
      },
    })) as { operations: Array<{ id: string }> };
    const inputIds = new Set(inputOps.operations.map((o) => o.id));
    for (const opId of [
      "content.organize",
      "content.archive",
      "content.unarchive",
      "content.pin",
      "content.star",
      "content.storage-candidates",
      "content.unlink",
    ]) {
      assert.ok(inputIds.has(opId), `input should list ${opId}`);
    }
    assert.ok(!inputIds.has("content.purge"), "agent must NEVER see content.purge");

    // 2. Foreground agent can pin, archive, list storage candidates, unarchive, and read Reader book
    const pinRes = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-pin" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.pin",
          parameters: { contentId: docContentId, revision: 1, pinned: true },
        },
      },
    })) as { ok: boolean; revision: number };
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.revision, 2);

    const starRes = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-star" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.star",
          parameters: { contentId: docContentId, revision: 2, starred: true },
        },
      },
    })) as { ok: boolean; revision: number };
    assert.equal(starRes.ok, true);
    assert.equal(starRes.revision, 3);

    const archiveRes = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-archive" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.archive",
          parameters: { contentId: docContentId, revision: 3 },
        },
      },
    })) as { ok: boolean; revision: number };
    assert.equal(archiveRes.ok, true);
    assert.equal(archiveRes.revision, 4);

    const candidatesRes = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-candidates" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.storage-candidates",
          parameters: { projectId: "proj-matrix" },
        },
      },
    })) as { ok: boolean; items: Array<{ id: string }>; totalBytes: number };
    assert.equal(candidatesRes.items.length, 1);
    assert.equal(candidatesRes.items[0]?.id, docContentId);
    assert.ok(candidatesRes.totalBytes > 0);

    const unarchiveRes = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-unarchive" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.unarchive",
          parameters: { contentId: docContentId, revision: 4 },
        },
      },
    })) as { ok: boolean; revision: number };
    assert.equal(unarchiveRes.ok, true);
    assert.equal(unarchiveRes.revision, 5);

    const linkRes = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-link" },
      arguments: {
        action: "link",
        artifactId: docContentId,
        toId: readerContentId,
        relation: "references",
      },
    })) as { ok: boolean; relationId: string };
    assert.equal(linkRes.ok, true);
    assert.ok(linkRes.relationId);

    const unlinkRes = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-unlink" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.unlink",
          parameters: { relationId: linkRes.relationId },
        },
      },
    })) as { ok: boolean; relationId: string };
    assert.equal(unlinkRes.ok, true);
    assert.equal(unlinkRes.relationId, linkRes.relationId);

    const { value: readerRead } = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-read-book" },
      arguments: { action:"native-read", read: resource(readerContentId,"text",{page:1}) },
    })) as { value: { kind: string; text: string } };
    assert.equal(readerRead.kind, "section");
    assert.match(readerRead.text, /阅读器直读校验段落/);

    // Foreground agent STILL cannot call PlatformStore.purgeContent directly
    await bound.authority.withInvocation(inputRoute, async (actor) => {
      await assert.rejects(
        platform.purgeContent(actor, {
          commandId: randomUUID(),
          contentId: docContentId,
          expectedRevision: 5,
        }),
        /必须由用户在界面中明确确认/,
      );
    });

    // 3. Background task-run hides all 5 ops AND rejects direct calls with forbidden
    const taskScope = await resolveScope!(taskRoute);
    assert.equal(taskScope.platformSource, "task-run");
    const taskOps = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...taskRoute, tool_call_id: "discover-task" },
      arguments: {
        action: "operations",
        operations: { action: "list", domain: "content", offset: 0, limit: 50, query: "" },
      },
    })) as { operations: Array<{ id: string }> };
    const taskOpIds = new Set(taskOps.operations.map((o) => o.id));
    for (const opId of [
      "content.organize",
      "content.archive",
      "content.unarchive",
      "content.pin",
      "content.star",
      "content.storage-candidates",
      "content.unlink",
    ]) {
      assert.ok(!taskOpIds.has(opId), `task-run must NOT list ${opId}`);
    }

    for (const [idx, callArgs] of (
      [
        {
          action: "organize-content",
          content: { kind: "document", id: docContentId },
          revision: 4,
          metadata: { title: "禁止后台改名" },
        },
        {
          action: "content-archive",
          contentId: docContentId,
          expectedRevision: 4,
        },
        {
          action: "content-unarchive",
          contentId: docContentId,
          expectedRevision: 4,
        },
        {
          action: "content-pin",
          contentId: docContentId,
          expectedRevision: 5,
          pinned: true,
        },
        {
          action: "content-star",
          contentId: docContentId,
          expectedRevision: 5,
          starred: true,
        },
        {
          action: "content-storage-candidates",
          projectId: "proj-matrix",
        },
        {
          action: "content-unlink",
          relationId: linkRes.relationId,
        },
      ] as const
    ).entries()) {
      await assert.rejects(
        platformAgent.call(
          { ...taskRoute, tool_call_id: `forbid-${idx}` },
          taskScope,
          callArgs as Parameters<PlatformAgentTools["call"]>[2],
        ),
        /后台自主任务不能/,
      );
    }
  } finally {
    if (bound && domains) await domains.unbindRuntime(bound.authority);
    await domains?.close();
    workspace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1.1d: Platform v20->v21 迁移补充 source_app_id、回填历史写作关联并保持索引 Query Plan 与崩溃恢复完整", async () => {
  assert.equal(schemaHash(platformV20Sql), platformV20Hash);
  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-v20-v21-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA foreign_keys = ON;");
    rawDb.exec(platformV20Sql);
    rawDb.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK (version > 0), schema_sha256 TEXT NOT NULL);",
    );
    rawDb
      .prepare("INSERT INTO platform_schema_version(version,schema_sha256) VALUES(20,?)")
      .run(platformV20Hash);
    const now = "2026-10-13T00:00:00.000Z";
    rawDb.prepare("INSERT INTO tenants(tenant_id,created_at) VALUES('t1',?)").run(now);
    rawDb
      .prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('t1',1,1,0,0,1,0,1)",
      )
      .run();
    rawDb
      .prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('t1','proj-1','project','p1','项目一',1,?,?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES('t1','proj-1','p1',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO app_installations(tenant_id,app_id,installation_id,state,installed_at) VALUES('t1','morphz.objects','install-obj','active',?),('t1','morphz.writing','install-wr','active',?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO app_instances(tenant_id,app_id,instance_id,route_kind,node_id,route_ref,revision,state,created_at) VALUES('t1','morphz.objects','inst-obj','service',NULL,'objects',1,'active',?),('t1','morphz.writing','inst-wr','service',NULL,'objects:inst-wr',1,'active',?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO content_entries(tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,availability,revision,created_at,updated_at) VALUES('t1','cnt-wr','morphz.objects','inst-obj','obj-wr','proj-1','document','旧写作文稿','1','available',1,?,?),('t1','cnt-doc','morphz.objects','inst-obj','obj-doc','proj-1','document','普通资料','1','available',1,?,?)",
      )
      .run(now, now, now, now);
    rawDb
      .prepare(
        "INSERT INTO project_app_links(tenant_id,link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at) VALUES('t1','lnk-1','proj-1','morphz.writing','inst-wr','cnt-wr','manuscript','旧写作文稿',1,'p1','alice',?,?)",
      )
      .run(now, now);
    rawDb.close();

    const store = await PlatformStore.sqlite(dbPath, dummyPlatformVerifier());
    try {
      const writingRows = await store.listContent(
        { credential: "human" },
        { sourceAppId: "morphz.writing" },
      );
      assert.deepEqual(
        writingRows.map((r) => [r.content_id, r.source_app_id]),
        [["cnt-wr", "morphz.writing"]],
      );
      const plain = await store.content({ credential: "human" }, "cnt-doc");
      assert.equal(plain.source_app_id, null);
    } finally {
      await store.close();
    }

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = inspect
        .prepare("SELECT MAX(version) AS version FROM platform_schema_version")
        .get() as { version: number };
      assert.equal(Number(ver.version), 31);

      const expectedIndexes = [
        "content_source_app_live_by_updated",
        "content_project_source_app_live_by_updated",
        "content_source_app_pinned_live",
      ];
      for (const name of expectedIndexes) {
        const row = inspect
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?")
          .get(name) as { name: string } | undefined;
        assert.equal(row?.name, name, `index ${name} should exist after v21 migration`);
      }

      const plan = (sql: string) =>
        inspect
          .prepare(sql)
          .all()
          .map((r) => String((r as { detail?: string }).detail ?? ""))
          .join(" ");
      assert.match(
        plan(
          "EXPLAIN QUERY PLAN SELECT c.content_id FROM content_entries c WHERE c.tenant_id='t1' AND c.source_app_id='morphz.writing' AND c.archived_at IS NULL AND c.deleted_at IS NULL ORDER BY c.updated_at DESC, c.content_id DESC LIMIT 20",
        ),
        /content_source_app_live_by_updated/,
      );
      assert.match(
        plan(
          "EXPLAIN QUERY PLAN SELECT c.content_id FROM content_entries c WHERE c.tenant_id='t1' AND c.project_id='proj-1' AND c.source_app_id='morphz.writing' AND c.archived_at IS NULL AND c.deleted_at IS NULL ORDER BY c.updated_at DESC, c.content_id DESC LIMIT 20",
        ),
        /content_project_source_app_live_by_updated/,
      );
      assert.match(
        plan(
          "EXPLAIN QUERY PLAN SELECT c.content_id FROM content_entries c WHERE c.tenant_id='t1' AND c.source_app_id='morphz.writing' AND c.pinned_at IS NOT NULL AND c.archived_at IS NULL AND c.deleted_at IS NULL ORDER BY c.pinned_at DESC, c.updated_at DESC, c.content_id DESC LIMIT 20",
        ),
        /content_source_app_pinned_live/,
      );
    } finally {
      inspect.close();
    }

    const f = await platformRuntimeHostFixture();
    try {
      const s = f.session();
      await s.createPlatformDocument({
        commandId: randomUUID(),
        objectId: randomUUID(),
        projectId: f.projectId,
        title: "普通资料文档",
        markdown: "普通资料正文",
      });
      const wr = await s.createPlatformDocument({
        commandId: randomUUID(),
        objectId: randomUUID(),
        projectId: f.projectId,
        title: "写作专用文稿",
        markdown: "写作文稿正文",
        sourceAppId: "morphz.writing",
      });
      const writingList = await s.listPlatformContent({
        sourceAppId: "morphz.writing",
      });
      assert.deepEqual(
        writingList.map((item) => [item.id, item.sourceAppId]),
        [[wr.contentId, "morphz.writing"]],
      );
    } finally {
      await f.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M4: morphz.writing 派生稳定实例并支持不传 instanceId 关联项目与重启幂等", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-writing-link-"));
  const { WorkspaceStore } = await import("../packages/application/src/store.js");
  const { openApplicationDomainsHost } = await import(
    "../packages/application/src/application-domains-host.js"
  );
  const { createDocument } = await import(
    "../packages/application/src/document-service.js"
  );
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let reopened: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let writingInstanceId = "";
  try {
    domains = await openApplicationDomainsHost(dir, workspace);
    const { authority, platform, objects, instanceIds } = domains.content;
    writingInstanceId = instanceIds.writing;
    assert.match(writingInstanceId, /^writing_[0-9a-f]{32}$/);

    await authority.withSession(
      localAccess,
      () => {},
      async (actor) => {
        await platform.createProject(actor, {
          commandId: "proj-writing-link-cmd",
          projectId: "proj-writing-link",
          title: "写作关联测试项目",
        });
        const doc = await createDocument({
          platform,
          objects,
          actor,
          instanceId: instanceIds.objects,
          commandId: "doc-writing-link-cmd",
          objectId: "doc-writing-link",
          projectId: "proj-writing-link",
          title: "关联长篇文稿",
          markdown: "# 正文\n待写作工作台关联到项目。",
        });
        const link = await platform.upsertProjectAppLink(actor, {
          commandId: "upsert-writing-link-cmd",
          linkId: "link-writing-manuscript",
          projectId: "proj-writing-link",
          appId: "morphz.writing",
          resourceId: doc.contentId,
          resourceKind: "manuscript",
          title: "关联长篇文稿",
        });
        assert.equal(link.app_id, "morphz.writing");
        assert.equal(link.instance_id, writingInstanceId);
        assert.equal(link.resource_id, doc.contentId);
        assert.equal(link.resource_kind, "manuscript");

        const links = await platform.listProjectAppLinks(actor, {
          projectId: "proj-writing-link",
        });
        assert.equal(links.length, 1);
        assert.equal(links[0]?.app_id, "morphz.writing");
        assert.equal(links[0]?.instance_id, writingInstanceId);
        assert.equal(links[0]?.resource_id, doc.contentId);
      },
    );

    await domains.close();
    domains = undefined;

    reopened = await openApplicationDomainsHost(dir, workspace);
    assert.equal(reopened.content.instanceIds.writing, writingInstanceId);
  } finally {
    await reopened?.close();
    await domains?.close();
    workspace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 1 Hardening: 历史元数据回填、edits 刷新、归档保护与 confirmProtected、跨项目迁移权限与 Agent archived 筛选", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-stage1-hardening-"));
  const { WorkspaceStore } = await import("../packages/application/src/store.js");
  const { openApplicationDomainsHost } = await import(
    "../packages/application/src/application-domains-host.js"
  );
  const {
    createDocument,
    reviseDocument,
    createInteractive,
    patchInteractiveRows,
  } = await import("../packages/application/src/document-service.js");
  const { backfillHistoricalContentMetadata } = await import(
    "../packages/application/src/content-metadata-backfill.js"
  );
  const { morphzAgentAccess } = await import("../packages/core/src/model.js");
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let bound: ReturnType<NonNullable<typeof domains>["bindRuntime"]> | undefined;
  try {
    domains = await openApplicationDomainsHost(dir, workspace);
    const { authority, platform, objects, instanceIds } = domains.content;
    const readerSvc = domains.reader.service;

    let agentDocId = "";
    let readerDocId = "";
    let tableId = "";
    let editableDocId = "";
    let protectedDocId = "";
    const project2Id = "proj-stage1-dest";
    const project1Id = "proj-stage1-src";

    const admission = await authority.withSession(localAccess, () => {}, async (actor) => {
      await platform.createProject(actor, {
        commandId: randomUUID(),
        projectId: project1Id,
        title: "阶段一源项目",
      });
      await platform.createProject(actor, {
        commandId: randomUUID(),
        projectId: project2Id,
        title: "阶段一目标项目",
      });
      const editableObjectId = randomUUID();
      const editedDoc = await createDocument({
        platform,
        objects,
        actor,
        instanceId: instanceIds.objects,
        commandId: randomUUID(),
        objectId: editableObjectId,
        projectId: project1Id,
        title: "局部编辑刷新元数据",
        markdown: "# 初始标题\n旧段落摘要内容。",
      });
      editableDocId = editedDoc.contentId;
      const revisedEdited = await reviseDocument({
        platform,
        objects,
        actor,
        instanceId: instanceIds.objects,
        commandId: randomUUID(),
        objectId: editableObjectId,
        expectedRevision: 1,
        edits: [
          {
            old_text: "旧段落摘要内容。",
            new_text: "局部修订后的全新正文，应当同步刷新摘要与字节数！",
            replace_all: false,
          },
        ],
      });
      assert.equal(revisedEdited.original.versionRef, "2");
      const afterEditRow = await platform.content(actor, editableDocId);
      assert.match(afterEditRow.preview_excerpt ?? "", /局部修订后的全新正文/);
      assert.ok(afterEditRow.byte_length > 20);

      // Interactive table patchInteractiveRows refreshes byte_length & preview_excerpt
      const tableObjectId = randomUUID();
      const { emptyInteractive } = await import(
        "../packages/core/src/interactive.js"
      );
      const tbl = await createInteractive({
        platform,
        objects,
        actor,
        instanceId: instanceIds.objects,
        commandId: randomUUID(),
        objectId: tableObjectId,
        projectId: project1Id,
        title: "结构化台账",
        content: {
          ...emptyInteractive,
          rows: [{ id: "row1", cells: { name: "初始行", value: 1, done: false } }],
        },
      });
      tableId = tbl.contentId;
      await patchInteractiveRows({
        platform,
        objects,
        actor,
        instanceId: instanceIds.objects,
        commandId: randomUUID(),
        objectId: tableObjectId,
        expectedRevision: 1,
        operations: [
          {
            type: "insert",
            row: {
              id: "row2",
              cells: {
                name: "新增的一行极长说明用于校验字节变化",
                value: 2,
                done: true,
              },
            },
          },
        ],
      });
      const afterPatchRow = await platform.content(actor, tableId);
      assert.match(afterPatchRow.preview_excerpt ?? "", /新增的一行/);
      assert.ok(afterPatchRow.byte_length > 0);

      // Imported Reader book (later corrupted to simulate historical row)
      const importedBook = await readerSvc.import(actor, {
        commandId: randomUUID(),
        projectId: project1Id,
        name: "stage1-history-book.md",
        bytes: Buffer.from("# 第一章\n历史导入书籍摘要回填测试文本。", "utf8"),
      });
      readerDocId = importedBook.entityId;

      // Protected doc: linked in active project_app_links
      const pDoc = await createDocument({
        platform,
        objects,
        actor,
        instanceId: instanceIds.objects,
        commandId: randomUUID(),
        objectId: randomUUID(),
        projectId: project1Id,
        title: "受保护文档",
        markdown: "# 受保护\n正在使用中的文稿。",
      });
      protectedDocId = pDoc.contentId;
      await platform.upsertProjectAppLink(actor, {
        commandId: randomUUID(),
        linkId: "link-stage1-writing",
        projectId: project1Id,
        appId: "morphz.writing",
        resourceId: protectedDocId,
        resourceKind: "manuscript",
        title: "长篇创作关联",
      });

      // Planned task referencing editableDocId MUST still allow archive without confirmProtected
      const plannedTaskId = "task-planned-" + randomUUID();
      await platform.createTask(actor, {
        commandId: randomUUID(),
        taskId: plannedTaskId,
        projectId: project1Id,
        title: "计划中任务",
        assigneeId: localAccess.actantId,
      });
      await platform.linkWork(actor, {
        commandId: randomUUID(),
        fromId: plannedTaskId,
        toId: editableDocId,
        kind: "references",
      });
      await platform.createTask(actor, {
        commandId: randomUUID(),
        taskId: "task-stage1-bg",
        projectId: project1Id,
        title: "后台筛选任务",
        assigneeId: morphzAgentAccess.actantId,
      });
      return platform.requestTaskRun(actor, {
        commandId: randomUUID(),
        taskId: "task-stage1-bg",
        expectedRevision: 1,
        sessionId: "sess-stage1-task",
        intent: "测试后台归档屏蔽",
        notBefore: "2026-10-01T00:00:00.000Z",
      });
    });

    const inputRoute: HostInvocation = {
      job_id: "job-stage1-input",
      tool_call_id: "call-1",
      session_id: "sess-stage1-input",
      context_id: "ctx-stage1",
      principal_id: localAccess.principalId,
      agent_id: "agent-a",
      thread_id: "thread-stage1-input",
      target_id: "local",
    };
    const taskRoute: HostInvocation = {
      job_id: "job-stage1-task",
      tool_call_id: "call-task",
      session_id: "sess-stage1-task",
      context_id: "ctx-stage1-task",
      principal_id: localAccess.principalId,
      agent_id: "agent-a",
      thread_id: "thread-stage1-task",
      target_id: "local",
    };
    const rootId = `client-schedule-`;
    let resolveScope:
      | ((route: HostInvocation, allowDelegatedReader?: boolean) => Promise<ToolScope>)
      | undefined;
    const inputMsgPayload = {
      session_id: inputRoute.session_id,
      context_id: inputRoute.context_id,
      principal_id: inputRoute.principal_id,
      client_message_id: "msg-stage1",
      session_io: {
        request: {
          io_version: "1",
          client_message_id: "msg-stage1",
          message: {
            format: { id: "morphz.application.input", version: "1" },
            content: {
              encoding: "json",
              value: {
                type: "object",
                value: {
                  input_id: { type: "string", value: "msg-stage1" },
                  workspace_id: { type: "string", value: project1Id },
                  author_actant_id: {
                    type: "string",
                    value: localAccess.actantId,
                  },
                },
              },
            },
          },
        },
      },
    };
    const taskRootId = rootId + admission.request.id;
    const stubRuntime = {
      teamIdentity: false,
      bindPlatformInputAuthority: () => {},
      bindPlatformReadAuthority: () => {},
      bindMessageAttachments: () => {},
      bindSessionTitleResolver: () => {},
      bindPlatformAgentScope: (fn: typeof resolveScope) => {
        resolveScope = fn;
      },
      inputEvidenceReader: () => ({
        async readThreadInputSource(sessionId: string) {
          if (sessionId === taskRoute.session_id) {
            return {
              thread: {
                id: taskRoute.thread_id,
                session_id: taskRoute.session_id,
                context_id: taskRoute.context_id,
                root_turn_id: taskRootId,
                initiating_principal_id: taskRoute.principal_id,
                agent_id: taskRoute.agent_id,
                executor_kind: "self",
                executor_id: null,
              },
              source: {
                kind: "schedule",
                schedule_id: admission.request.id,
                source_turn_id: taskRootId,
                root_thread_id: taskRoute.thread_id,
              },
            };
          }
          return {
            thread: {
              id: inputRoute.thread_id,
              session_id: inputRoute.session_id,
              context_id: inputRoute.context_id,
              root_turn_id: "input-ev",
              initiating_principal_id: inputRoute.principal_id,
              agent_id: inputRoute.agent_id,
              executor_kind: "self",
              executor_id: null,
            },
            source: {
              kind: "input",
              root_thread_id: inputRoute.thread_id,
              input_event: {
                id: "input-ev",
                actor: "Session-Client",
                type: "session_message",
                topic: "chat/user_message",
                payload: inputMsgPayload,
              },
            },
          };
        },
        readThread: async (sessionId: string) => ({
          snapshot: {
            thread: {
              id: sessionId === taskRoute.session_id ? taskRoute.thread_id : inputRoute.thread_id,
              session_id: sessionId,
              context_id: "ctx",
              root_turn_id: sessionId === taskRoute.session_id ? taskRootId : "input-ev",
              initiating_principal_id: inputRoute.principal_id,
              agent_id: "agent-a",
              executor_kind: "self",
              executor_id: null,
            },
          },
        }),
        readSessionEvent: async () => ({
          id: "input-ev",
          actor: "Session-Client",
          type: "session_message",
          topic: "chat/user_message",
          payload: inputMsgPayload,
        }),
        readSessionSchedule: async () => ({
          id: admission.request.id,
          thread_id: taskRoute.thread_id,
          source_turn_id: taskRootId,
        }),
      }),
    } as unknown as RuntimeBridge;
    bound = domains.bindRuntime(stubRuntime);
    const platformAgent = new PlatformAgentTools({
      authority: bound.authority,
      work: domains.work.service,
      content: domains.content,
      reader: domains.reader.service,
    });
    const tools = new AgentTools({
      token: "tok",
      resolveScope: (route, allowDelegatedReader) =>
        resolveScope!(route, allowDelegatedReader),
      platformAgent,
    });

    const agentCreated = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "agent-create-history-doc" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.create-document",
          parameters: {
            title: "短期进账机会日报｜2026-10-31",
            markdown: "# 短期进账机会日报\n这是 Agent 自动生成的历史报告正文。",
          },
        },
      },
    })) as { contentId: string };
    agentDocId = agentCreated.contentId;

    const rawPlat = new DatabaseSync(join(dir, "platform.sqlite"));
    let tenantId = "";
    try {
      rawPlat
        .prepare(
          "UPDATE content_entries SET author_kind='human',preview_excerpt=NULL,byte_length=0 WHERE content_id IN (?,?)",
        )
        .run(agentDocId, readerDocId);
      tenantId = (
        rawPlat.prepare("SELECT tenant_id FROM tenants LIMIT 1").get() as {
          tenant_id: string;
        }
      ).tenant_id;
    } finally {
      rawPlat.close();
    }

    const backfill = await backfillHistoricalContentMetadata({
      tenantId,
      platform,
      objects,
      reader: (
        readerSvc as unknown as {
          reader: Parameters<typeof backfillHistoricalContentMetadata>[0]["reader"];
        }
      ).reader,
    });
    assert.ok(backfill.updated >= 2, `expected >= 2 updated rows, got ${backfill.updated}`);

    await authority.withSession(localAccess, () => {}, async (actor) => {
      const fixedAgentRow = await platform.content(actor, agentDocId);
      assert.equal(fixedAgentRow.author_kind, "agent");
      assert.match(fixedAgentRow.preview_excerpt ?? "", /短期进账机会日报/);
      assert.ok(fixedAgentRow.byte_length > 0);

      const fixedReaderRow = await platform.content(actor, readerDocId);
      assert.equal(fixedReaderRow.author_kind, "imported");
      assert.match(fixedReaderRow.preview_excerpt ?? "", /历史导入书籍/);
      assert.ok(fixedReaderRow.byte_length > 0);

      // Planned task reference allows archiving without confirmProtected
      const archEditable = await platform.archiveContent(actor, {
        commandId: randomUUID(),
        contentId: editableDocId,
        expectedRevision: (await platform.content(actor, editableDocId)).revision,
      });
      assert.ok(archEditable.archivedAt);

      // Archived content cannot be moved across projects
      await assert.rejects(
        platform.moveContent(actor, {
          commandId: randomUUID(),
          contentId: editableDocId,
          expectedRevision: archEditable.revision,
          targetProjectId: project2Id,
        }),
        /已归档资料请先恢复后再移动/,
      );

      // Active project_app_links triggers wireCode = 'archive_protected' unless confirmProtected: true
      const protectedRev = (await platform.content(actor, protectedDocId)).revision;
      await assert.rejects(
        platform.archiveContent(actor, {
          commandId: randomUUID(),
          contentId: protectedDocId,
          expectedRevision: protectedRev,
        }),
        (err: unknown) =>
          (err as { wireCode?: string; code?: string })?.wireCode ===
            "archive_protected" &&
          (err as { code?: string })?.code === "conflict",
      );

      // Active project_app_links ALSO blocks moveContent across projects
      await assert.rejects(
        platform.moveContent(actor, {
          commandId: randomUUID(),
          contentId: protectedDocId,
          expectedRevision: protectedRev,
          targetProjectId: project2Id,
        }),
        /应用/,
      );

      const archProtected = await platform.archiveContent(actor, {
        commandId: randomUUID(),
        contentId: protectedDocId,
        expectedRevision: protectedRev,
        confirmProtected: true,
      });
      assert.ok(archProtected.archivedAt);

      // Purging protectedDocId retains tombstone because of active project_app_links
      const purgedProtected = await platform.purgeContent(actor, {
        commandId: randomUUID(),
        contentId: protectedDocId,
        expectedRevision: archProtected.revision,
      });
      assert.equal(purgedProtected.tombstoneRetained, true);

      // createProjectForContent advances navigation_heads.content_revision
      const navBeforeCreateProj = await platform.conversationNavigation(actor);
      const createdProj = await platform.createProjectForContent(actor, {
        commandId: randomUUID(),
        contentId: agentDocId,
        expectedRevision: (await platform.content(actor, agentDocId)).revision,
        projectId: "proj-atomic-created",
        title: "原子新建项目",
      });
      assert.equal(createdProj, "proj-atomic-created");
      const navAfterCreateProj = await platform.conversationNavigation(actor);
      assert.ok(
        navAfterCreateProj.revisions.content! >
          (navBeforeCreateProj.revisions.content ?? 0),
      );
    });

    const fgArchivedList = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "fg-list-archived" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.list",
          parameters: { archived: "only", limit: 20 },
        },
      },
    })) as { items: Array<{ id: string }> };
    assert.ok(
      fgArchivedList.items.some((item) => item.id === editableDocId),
      "foreground content.list archived='only' should include archived editableDocId",
    );

    const fgArchivedSearch = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...inputRoute, tool_call_id: "fg-search-archived" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.search",
          parameters: { query: "局部编辑刷新元数据", archived: "only" },
        },
      },
    })) as { hits: Array<{ artifactId: string }> };
    assert.equal(fgArchivedSearch.hits[0]?.artifactId, editableDocId);

    const taskRunList = (await tools.call({
      protocol: 1,
      tool: "host_morphz",
      invocation: { ...taskRoute, tool_call_id: "bg-list-archived" },
      arguments: {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "content.list",
          parameters: { archived: "only", limit: 20 },
        },
      },
    })) as { items: Array<{ id: string }> };
    assert.ok(
      !taskRunList.items.some((item) => item.id === editableDocId),
      "background task-run MUST force archived='exclude' even if archived='only' is passed",
    );
  } finally {
    if (bound && domains) await domains.unbindRuntime(bound.authority);
    await domains?.close();
    workspace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1.1d: Platform v20->v21 迁移补充 source_app_id、回填历史写作关联并保持索引 Query Plan 与崩溃恢复完整", async () => {
  assert.equal(schemaHash(platformV20Sql), platformV20Hash);
  const dir = mkdtempSync(join(tmpdir(), "morphz-lib-v20-v21-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA foreign_keys = ON;");
    rawDb.exec(platformV20Sql);
    rawDb.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK (version > 0), schema_sha256 TEXT NOT NULL);",
    );
    rawDb
      .prepare("INSERT INTO platform_schema_version(version,schema_sha256) VALUES(20,?)")
      .run(platformV20Hash);
    const now = "2026-10-13T00:00:00.000Z";
    rawDb.prepare("INSERT INTO tenants(tenant_id,created_at) VALUES('t1',?)").run(now);
    rawDb
      .prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('t1',1,1,0,0,1,0,1)",
      )
      .run();
    rawDb
      .prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('t1','proj-1','project','p1','项目一',1,?,?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES('t1','proj-1','p1',?)",
      )
      .run(now);
    rawDb
      .prepare(
        "INSERT INTO app_installations(tenant_id,app_id,installation_id,state,installed_at) VALUES('t1','morphz.objects','install-obj','active',?),('t1','morphz.writing','install-wr','active',?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO app_instances(tenant_id,app_id,instance_id,route_kind,node_id,route_ref,revision,state,created_at) VALUES('t1','morphz.objects','inst-obj','service',NULL,'objects',1,'active',?),('t1','morphz.writing','inst-wr','service',NULL,'objects:inst-wr',1,'active',?)",
      )
      .run(now, now);
    rawDb
      .prepare(
        "INSERT INTO content_entries(tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,availability,revision,created_at,updated_at) VALUES('t1','cnt-wr','morphz.objects','inst-obj','obj-wr','proj-1','document','旧写作文稿','1','available',1,?,?),('t1','cnt-doc','morphz.objects','inst-obj','obj-doc','proj-1','document','普通资料','1','available',1,?,?)",
      )
      .run(now, now, now, now);
    rawDb
      .prepare(
        "INSERT INTO project_app_links(tenant_id,link_id,project_id,app_id,instance_id,resource_id,resource_kind,title,revision,created_by_principal_id,created_by_actant_id,created_at,updated_at) VALUES('t1','lnk-1','proj-1','morphz.writing','inst-wr','cnt-wr','manuscript','旧写作文稿',1,'p1','alice',?,?)",
      )
      .run(now, now);
    rawDb.close();

    const store = await PlatformStore.sqlite(dbPath, dummyPlatformVerifier());
    try {
      const writingRows = await store.listContent(
        { credential: "human" },
        { sourceAppId: "morphz.writing" },
      );
      assert.deepEqual(
        writingRows.map((r) => [r.content_id, r.source_app_id]),
        [["cnt-wr", "morphz.writing"]],
      );
      const plain = await store.content({ credential: "human" }, "cnt-doc");
      assert.equal(plain.source_app_id, null);
    } finally {
      await store.close();
    }

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = inspect
        .prepare("SELECT MAX(version) AS version FROM platform_schema_version")
        .get() as { version: number };
      assert.equal(Number(ver.version), 31);

      const expectedIndexes = [
        "content_source_app_live_by_updated",
        "content_project_source_app_live_by_updated",
        "content_source_app_pinned_live",
      ];
      for (const name of expectedIndexes) {
        const row = inspect
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?")
          .get(name) as { name: string } | undefined;
        assert.equal(row?.name, name, `index ${name} should exist after v21 migration`);
      }

      const plan = (sql: string) =>
        inspect
          .prepare(sql)
          .all()
          .map((r) => String((r as { detail?: string }).detail ?? ""))
          .join(" ");
      assert.match(
        plan(
          "EXPLAIN QUERY PLAN SELECT c.content_id FROM content_entries c WHERE c.tenant_id='t1' AND c.source_app_id='morphz.writing' AND c.archived_at IS NULL AND c.deleted_at IS NULL ORDER BY c.updated_at DESC, c.content_id DESC LIMIT 20",
        ),
        /content_source_app_live_by_updated/,
      );
      assert.match(
        plan(
          "EXPLAIN QUERY PLAN SELECT c.content_id FROM content_entries c WHERE c.tenant_id='t1' AND c.project_id='proj-1' AND c.source_app_id='morphz.writing' AND c.archived_at IS NULL AND c.deleted_at IS NULL ORDER BY c.updated_at DESC, c.content_id DESC LIMIT 20",
        ),
        /content_project_source_app_live_by_updated/,
      );
      assert.match(
        plan(
          "EXPLAIN QUERY PLAN SELECT c.content_id FROM content_entries c WHERE c.tenant_id='t1' AND c.source_app_id='morphz.writing' AND c.pinned_at IS NOT NULL AND c.archived_at IS NULL AND c.deleted_at IS NULL ORDER BY c.pinned_at DESC, c.updated_at DESC, c.content_id DESC LIMIT 20",
        ),
        /content_source_app_pinned_live/,
      );
    } finally {
      inspect.close();
    }

    const f = await platformRuntimeHostFixture();
    try {
      const s = f.session();
      await s.createPlatformDocument({
        commandId: randomUUID(),
        objectId: randomUUID(),
        projectId: f.projectId,
        title: "普通资料文档",
        markdown: "普通资料正文",
      });
      const wr = await s.createPlatformDocument({
        commandId: randomUUID(),
        objectId: randomUUID(),
        projectId: f.projectId,
        title: "写作专用文稿",
        markdown: "写作文稿正文",
        sourceAppId: "morphz.writing",
      });
      const writingList = await s.listPlatformContent({
        sourceAppId: "morphz.writing",
      });
      assert.deepEqual(
        writingList.map((item) => [item.id, item.sourceAppId]),
        [[wr.contentId, "morphz.writing"]],
      );
    } finally {
      await f.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
