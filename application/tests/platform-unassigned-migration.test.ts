import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import {
  PlatformStore,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";
import {
  postgresQuery,
  schemaHash,
  sqliteQuery,
  type SqlQuery,
} from "../packages/storage/src/sql.js";

import {
  platformV24Hash as v24Hash,
  platformV24Sql as v24Sql,
} from "./fixtures/platform-schema-history.js";

const owner = { credential: "owner" };
const verifier: PlatformAuthorityVerifier = {
  resolveActor: async () => ({
    tenantId: "tenant",
    principalId: "owner",
    actantId: "human",
    kind: "human",
    runtimeInputId: null,
  }),
  resolveActant: async ({ actantId }) =>
    actantId === "human" ? { principalId: "owner", kind: "human" } : null,
  resolveProjectAgent: async () => null,
  verifyApplicationObject: async () => false,
};

async function checkMigration(
  q: SqlQuery,
  open: () => Promise<PlatformStore>,
  backend: "sqlite" | "postgres",
) {
  assert.equal(schemaHash(v24Sql), v24Hash);
  const now = "2026-12-01T00:00:00.000Z";
  await q.exec(`${v24Sql}
    CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK(version>0), schema_sha256 TEXT NOT NULL);
    INSERT INTO platform_schema_version VALUES(24,'${v24Hash}');
    INSERT INTO tenants VALUES('tenant','${now}');
    INSERT INTO navigation_heads(tenant_id,revision) VALUES('tenant',1);
    INSERT INTO task_order_heads VALUES('tenant',2);
    INSERT INTO projects(tenant_id,project_id,kind,title,revision,created_at,updated_at)
      VALUES('tenant','project','project','迁移测试',1,'${now}','${now}');
    INSERT INTO project_members(tenant_id,project_id,principal_id) VALUES('tenant','project','owner');
    INSERT INTO tasks(tenant_id,task_id,project_id,title,assignee_id,execution,order_rank,revision,
                      created_by_principal_id,created_by_actant_id,created_at,updated_at)
      VALUES('tenant','first','project','前置','human','planned',1024,1,'owner','human','${now}','${now}'),
            ('tenant','kept','project','修订后','human','planned',2048,2,'owner','human','${now}','${now}');
    INSERT INTO task_versions(tenant_id,task_id,revision,project_id,title,description,assignee_id,
                              legacy_priority,assignment,execution,delivery,run_requested,
                              author_principal_id,author_actant_id,created_at)
      SELECT tenant_id,task_id,revision,project_id,title,description,assignee_id,'normal',assignment,
             execution,delivery,0,created_by_principal_id,created_by_actant_id,created_at FROM tasks;
    INSERT INTO task_versions(tenant_id,task_id,revision,project_id,title,description,assignee_id,
                              legacy_priority,assignment,execution,delivery,run_requested,
                              author_principal_id,author_actant_id,created_at)
      VALUES('tenant','kept',1,'project','初稿','旧说明','agent','normal','proposed','planned','none',0,
             'owner','human','${now}');
    INSERT INTO task_version_refs VALUES('tenant','kept',2,'dependency',0,'first');
    INSERT INTO task_responses VALUES('tenant','reply','kept',1,'comment','旧留言','owner','human','${now}');`);

  const snapshot = async () => ({
    tasks: await q.all("SELECT * FROM tasks WHERE task_id IN ('first','kept') ORDER BY task_id"),
    versions: await q.all("SELECT * FROM task_versions WHERE task_id IN ('first','kept') ORDER BY task_id,revision"),
    refs: await q.all("SELECT * FROM task_version_refs"),
    responses: await q.all("SELECT * FROM task_responses"),
    indexes: await q.all(
      backend === "sqlite"
        ? `SELECT name,replace(sql,'"','') AS definition FROM sqlite_master
           WHERE type='index' AND tbl_name IN ('tasks','task_versions') AND sql IS NOT NULL ORDER BY name`
        : `SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema()
           AND tablename IN ('tasks','task_versions') ORDER BY indexname`,
    ),
  });
  const before = await snapshot();
  const store = await open();
  try {
    assert.deepEqual(await snapshot(), before);
    await store.createTask(owner, {
      commandId: "create-free",
      taskId: "free",
      projectId: "project",
      title: "待分配",
      assigneeId: null,
    });
  } finally {
    await store.close();
  }
  const reopened = await open();
  try {
    const versions = await q.all("SELECT version,schema_sha256 FROM platform_schema_version");
    assert.equal(versions.length, 1);
    assert.equal(Number(versions[0]!.version), 29);
    assert.equal(versions[0]!.schema_sha256, schemaHash(platformSchemaSql));
    assert.deepEqual(await snapshot(), before);
    assert.equal((await reopened.taskHead(owner, "free")).assignee_id, null);
    assert.equal((await reopened.taskVersion(owner, "free")).assignee_id, null);
    for (const table of ["tasks", "task_versions"]) {
      const rows = await q.all(`SELECT task_id FROM ${table} WHERE assignee_id IS NULL`);
      assert.deepEqual(rows.map((row) => row.task_id), ["free"]);
    }
    if (backend === "sqlite") assert.deepEqual(await q.all("PRAGMA foreign_key_check"), []);
    // Existing rows alone would not detect a lost FK during a table rebuild.
    for (const sql of [
      "UPDATE tasks SET project_id='missing' WHERE task_id='first'",
      "DELETE FROM tasks WHERE task_id='first'",
      "DELETE FROM task_versions WHERE task_id='kept' AND revision=1",
      "DELETE FROM task_versions WHERE task_id='kept' AND revision=2",
    ]) {
      await assert.rejects(q.exec(sql), /foreign key|23503/i);
    }
  } finally {
    await reopened.close();
  }
}

test("SQLite: v24 → v25 preserves assigned history, indexes and FKs and accepts NULL", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-task-migration-"));
  const file = join(directory, "platform.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys=ON");
    await checkMigration(sqliteQuery(db), () => PlatformStore.sqlite(file, verifier), "sqlite");
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite: 未知历史列导致 v25 迁移失败时回滚两张表与版本记录", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-task-rollback-"));
  const file = join(directory, "platform.sqlite");
  const db = new DatabaseSync(file);
  try {
    const q = sqliteQuery(db);
    let firstOpen = true;
    await checkMigration(q, async () => {
      if (!firstOpen) return PlatformStore.sqlite(file, verifier);
      firstOpen = false;
      await q.exec(`ALTER TABLE task_versions ADD COLUMN extra TEXT;
        UPDATE task_versions SET extra='保留' WHERE task_id='kept' AND revision=1`);
      const snapshot = async () => ({
        schema: await q.all("SELECT name,sql FROM sqlite_master ORDER BY name"),
        version: await q.all("SELECT * FROM platform_schema_version"),
        tasks: await q.all("SELECT * FROM tasks ORDER BY task_id"),
        versions: await q.all("SELECT * FROM task_versions ORDER BY task_id,revision"),
      });
      const before = await snapshot();
      await assert.rejects(PlatformStore.sqlite(file, verifier), /旧库 task_versions 的列与预期不符/);
      assert.deepEqual(await snapshot(), before);
      assert.deepEqual(await q.all("PRAGMA foreign_key_check"), []);
      await q.exec("ALTER TABLE task_versions DROP COLUMN extra");
      return PlatformStore.sqlite(file, verifier);
    }, "sqlite");
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const postgresUrl = process.env.MORPHZ_TEST_POSTGRES_URL;
test(
  "PostgreSQL: v24 → v25 preserves assigned history, indexes and FKs and accepts NULL",
  { skip: postgresUrl ? false : "MORPHZ_TEST_POSTGRES_URL not set" },
  async () => {
    const schema = `task_migration_${randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({ connectionString: postgresUrl });
    try {
      const client = await pool.connect();
      try {
        await client.query(`CREATE SCHEMA "${schema}"`);
        try {
          await client.query(`SET search_path TO "${schema}", pg_catalog`);
          await checkMigration(
            postgresQuery(client),
            () => PlatformStore.postgres({ connectionString: postgresUrl!, schema }, verifier),
            "postgres",
          );
        } finally {
          await client.query(`DROP SCHEMA "${schema}" CASCADE`);
        }
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  },
);
