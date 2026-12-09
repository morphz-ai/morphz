import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  acquireSharedPostgresPool,
  postgresPoolIdleTimeoutMs,
  postgresPoolMax,
  postgresSql,
} from "../packages/storage/src/sql.js";
import {
  observeSqlChanges,
  postgresChangeSource,
  postgresCommitChannel,
  setPostgresListenClientFactoryForTest,
} from "../packages/storage/src/commit-notifications.js";

test("PostgreSQL 参数转换只替换真正的占位符", () => {
  assert.equal(
    postgresSql(
      `SELECT '?' AS literal, "?" AS identifier, $tag$?$tag$ AS body, ? AS first
       -- ? is a comment
       /* ? is another comment */ WHERE name='it''s ?' AND id=?`,
      2,
    ),
    `SELECT '?' AS literal, "?" AS identifier, $tag$?$tag$ AS body, $1 AS first
       -- ? is a comment
       /* ? is another comment */ WHERE name='it''s ?' AND id=$2`,
  );
  assert.throws(() => postgresSql("SELECT ?", 0), /参数数量/);
  assert.throws(() => postgresSql("SELECT 'unfinished", 0), /未闭合/);
  assert.throws(() => postgresSql("SELECT /* unfinished", 0), /未闭合/);
});

test("postgresPoolMax 按 MORPHZ_APP_PG_POOL_MAX 有界配置连接池上限", () => {
  const previous = process.env.MORPHZ_APP_PG_POOL_MAX;
  try {
    delete process.env.MORPHZ_APP_PG_POOL_MAX;
    assert.equal(postgresPoolMax(), 10);
    process.env.MORPHZ_APP_PG_POOL_MAX = "2";
    assert.equal(postgresPoolMax(), 2);
    for (const invalid of ["0", "21", "abc", "-3"]) {
      process.env.MORPHZ_APP_PG_POOL_MAX = invalid;
      assert.equal(postgresPoolMax(), 10);
    }
  } finally {
    if (previous === undefined) delete process.env.MORPHZ_APP_PG_POOL_MAX;
    else process.env.MORPHZ_APP_PG_POOL_MAX = previous;
  }
});

test("postgresPoolIdleTimeoutMs 默认 30_000ms 并按 MORPHZ_APP_PG_IDLE_TIMEOUT_MS 有界配置", () => {
  const previous = process.env.MORPHZ_APP_PG_IDLE_TIMEOUT_MS;
  try {
    delete process.env.MORPHZ_APP_PG_IDLE_TIMEOUT_MS;
    assert.equal(postgresPoolIdleTimeoutMs(), 30_000);
    process.env.MORPHZ_APP_PG_IDLE_TIMEOUT_MS = "15000";
    assert.equal(postgresPoolIdleTimeoutMs(), 15_000);
    for (const invalid of ["4999", "300001", "abc", "-1", "15000.5"]) {
      process.env.MORPHZ_APP_PG_IDLE_TIMEOUT_MS = invalid;
      assert.equal(postgresPoolIdleTimeoutMs(), 30_000);
    }
  } finally {
    if (previous === undefined)
      delete process.env.MORPHZ_APP_PG_IDLE_TIMEOUT_MS;
    else process.env.MORPHZ_APP_PG_IDLE_TIMEOUT_MS = previous;
  }
});

test("acquireSharedPostgresPool 复用同连接池并在引用计数归零时幂等关闭", async () => {
  const dsn = "postgresql://user:pass@127.0.0.1:5432/morphz_shared_test";
  const a = acquireSharedPostgresPool(dsn, 4);
  const b = acquireSharedPostgresPool(dsn, 4);
  assert.equal(a.pool, b.pool);
  assert.equal(a.pool.options.max, 4);
  assert.equal(a.pool.options.idleTimeoutMillis, 30_000);
  let endedCount = 0;
  const originalEnd = a.pool.end.bind(a.pool);
  a.pool.end = (async () => {
    endedCount += 1;
    return originalEnd();
  }) as typeof a.pool.end;

  await a.release();
  await a.release();
  assert.equal(endedCount, 0);

  await b.release();
  await b.release();
  assert.equal(endedCount, 1);

  const c = acquireSharedPostgresPool(dsn, 4);
  assert.notEqual(c.pool, a.pool);
  await c.release();
});

test("observeSqlChanges 多 schema 复用单一 PostgreSQL LISTEN 连接并支持频道隔离与重连", async () => {
  class FakeListenClient extends EventEmitter {
    queries: string[] = [];
    ended = false;
    async connect() {}
    async query(sql: string) {
      this.queries.push(sql);
    }
    async end() {
      this.ended = true;
    }
  }
  const clients: FakeListenClient[] = [];
  setPostgresListenClientFactoryForTest(() => {
    const client = new FakeListenClient();
    clients.push(client);
    return client;
  });
  try {
    const config = {
      connectionString:
        "postgresql://user:pass@127.0.0.1:5432/morphz_listen_multiplex_test",
    };
    const sourceA = postgresChangeSource(config, "schema_a");
    const sourceB = postgresChangeSource(config, "schema_b");
    const hintsA: string[] = [];
    const hintsB: string[] = [];

    const subA = observeSqlChanges(sourceA, (hint) => {
      hintsA.push(hint.reason);
    });
    const subB = observeSqlChanges(sourceB, (hint) => {
      hintsB.push(hint.reason);
    });
    await Promise.all([subA.ready, subB.ready]);
    assert.equal(clients.length, 1);
    const firstClient = clients[0]!;
    assert.ok(
      firstClient.queries.some(
        (sql) =>
          sql.includes(postgresCommitChannel("schema_a")) &&
          sql.includes(postgresCommitChannel("schema_b")),
      ),
    );

    firstClient.emit("notification", {
      channel: postgresCommitChannel("schema_a"),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(hintsA.includes("commit"));
    assert.ok(!hintsB.includes("commit"));

    const sourceC = postgresChangeSource(config, "schema_c");
    const hintsC: string[] = [];
    const subC = observeSqlChanges(sourceC, (hint) => {
      hintsC.push(hint.reason);
    });
    await subC.ready;
    assert.equal(clients.length, 1);
    assert.ok(
      firstClient.queries.some((sql) =>
        sql.includes(`LISTEN "${postgresCommitChannel("schema_c")}"`),
      ),
    );

    await subA.close();
    assert.ok(
      firstClient.queries.some((sql) =>
        sql.includes(`UNLISTEN "${postgresCommitChannel("schema_a")}"`),
      ),
    );
    assert.equal(firstClient.ended, false);

    firstClient.emit("error", new Error("connection lost"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(clients.length, 2);
    assert.ok(
      clients[1]!.queries.some(
        (sql) =>
          sql.includes(postgresCommitChannel("schema_b")) &&
          sql.includes(postgresCommitChannel("schema_c")),
      ),
    );
    assert.equal(hintsB.filter((reason) => reason === "resync").length >= 2, true);
    assert.equal(hintsC.filter((reason) => reason === "resync").length >= 2, true);

    await Promise.all([subB.close(), subC.close()]);
    assert.equal(clients[1]!.ended, true);
  } finally {
    setPostgresListenClientFactoryForTest();
  }
});
