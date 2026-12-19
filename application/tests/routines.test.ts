import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { RoutineRepository } from "../packages/platform/src/routine-store.js";
import type { SqlQuery } from "../packages/storage/src/sql.js";
import { Pool } from "pg";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import {
  RoutineService,
  type RoutineRuntime,
} from "../packages/application/src/routine-service.js";
import {
  routineFeedSchema,
  routinePageSchema,
  routineResultSchema,
  routineItemSchema,
  routineHistorySchema,
} from "../packages/core/src/routine.js";
import { workModelProjection } from "../packages/application/src/agent-tools.js";

async function assertDirectoryPlan(
  directory: string,
  postgres?: { connectionString: string; schema: string },
) {
  // Exercise the production seek query with a long unrelated command history.
  let sql = "";
  let parameters: (string | number | null)[] = [];
  const capture: SqlQuery = {
    async all(statement, args) {
      sql = statement;
      parameters = args ?? [];
      return [];
    },
    async change() {
      throw Error("read only");
    },
    async exec() {
      throw Error("read only");
    },
  };
  await new RoutineRepository(
    capture,
    {
      tenantId: "tenant",
      principalId: "owner",
      actantId: "user",
      runtimeInputId: null,
    },
    !!postgres,
    async () => {},
  ).list("cursor", 4);
  assert.equal(parameters.at(-1), 5);
  if (postgres) {
    const pool = new Pool({ connectionString: postgres.connectionString });
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query('SET LOCAL search_path TO "' + postgres.schema + '"');
      await c.query(`INSERT INTO app_private_store(tenant_id,app_id,principal_id,scope_key,store_key,value_json,revision,updated_at)
        SELECT tenant_id,'morphz.routines','owner','commands','cmd_'||i,'{}',1,'2030-01-01' FROM tenants CROSS JOIN generate_series(1,4096) i`);
      await c.query("ANALYZE app_private_store");
      let i = 0;
      const result = await c.query(
        "EXPLAIN " + sql.replaceAll("?", () => "$" + ++i),
        parameters,
      );
      const lines = result.rows
        .map((line) => String(line["QUERY PLAN"]))
        .join("\n");
      assert.match(lines, /Index (Only )?Scan .* on app_private_store a/);
      assert.match(lines, /Index Cond: .*store_key >/);
      assert.doesNotMatch(lines, /Seq Scan on app_private_store/);
    } finally {
      await c.query("ROLLBACK");
      c.release();
      await pool.end();
    }
  } else {
    const db = new DatabaseSync(join(directory, "platform.sqlite"), {
      readOnly: true,
    });
    try {
      const plan = JSON.stringify(
        db.prepare("EXPLAIN QUERY PLAN " + sql).all(...parameters),
      );
      assert.match(plan, /SEARCH a USING INDEX .*store_key>\?/);
      assert.doesNotMatch(plan, /TEMP B-TREE|SCAN a\b/);
    } finally {
      db.close();
    }
  }
}
function scheduler() {
  type Event = {
    id: string;
    thread_id: string;
    source_turn_id: string;
    not_before: string;
    interval_seconds: number | null;
    revision: number;
    status: string;
  };
  const rows = new Map<string, Event>(),
    stopped = new Set<string>();
  let lost = false;
  const runtime: RoutineRuntime = {
    checkModel: async () => {},
    session: async (id) => ({ sessionId: id, contextId: "ctx" }),
    async request(path, _, body) {
      const key = path.split("/").at(-1)!;
      if (path.includes("/events?")) {
        const url = new URL(path, "http://localhost");
        assert.equal(url.searchParams.get("limit"), "100");
        const entry = (
          sequence: number,
          topic: string,
          text: string,
          extra = {},
        ) => ({
          sequence,
          topic,
          id: "evt" + sequence,
          timestamp: "2035-10-01T08:00:00Z",
          payload: { text, ...extra },
        });
        if (url.searchParams.has("before_sequence")) {
          assert.equal(url.searchParams.get("before_sequence"), "5");
          return {
            events: [
              entry(1, "chat/reply", "早安"),
              entry(2, "chat/assistant_call", "早安"),
              entry(3, "runtime/thread_result", "早安"),
            ],
            next_before_sequence: null,
          };
        }
        return {
          events: [
            entry(5, "chat/reply", "早安", { result_event_ids: ["evt3"] }),
            entry(6, "chat/schedule_due", "工作"),
            entry(7, "chat/assistant_call", "早安"),
            entry(8, "runtime/thread_result", "早安"),
            entry(9, "chat/reply", "早安", { result_event_ids: ["evt8"] }),
            entry(10, "chat/reply", "私有", {
              model_output_visibility: "internal",
            }),
          ],
          next_before_sequence: 5,
        };
      }
      if (key === "schedules") {
        const data = body as Event;
        if (!rows.has(data.id))
          rows.set(data.id, {
            ...data,
            thread_id: "thread_" + data.id,
            source_turn_id: "client-schedule-" + data.id,
            revision: 1,
            status: "queued",
          });
        if (lost) {
          lost = false;
          throw Error("lost receipt");
        }
        return rows.get(data.id)!;
      }
      if (path.includes("/threads/")) {
        stopped.add(key);
        return {};
      }
      if (path.includes("/turns/")) {
        const root = path.split("/").at(-2)!;
        const r = rows.get(root.slice("client-schedule-".length))!;
        return {
          thread_id: r.thread_id,
          session_id: path.split("/")[3],
          root_turn_id: root,
          revision: 1,
          lifecycle: stopped.has(r.thread_id) ? "cancelled" : "open",
        };
      }
      const row = rows.get(key)!;
      if (!body) return row;
      const change = body as {
        expected_revision: number;
        action: string;
        not_before: string;
        interval_seconds: number | null;
      };
      assert.equal(change.expected_revision, row.revision);
      row.revision++;
      if (change.action === "reschedule") {
        row.not_before = change.not_before;
        row.interval_seconds = change.interval_seconds;
      } else
        row.status =
          change.action === "cancel"
            ? "cancelled"
            : change.action === "pause"
              ? "paused"
              : "queued";
      return row;
    },
  };
  return {
    runtime,
    stopped,
    rows,
    lose: () => {
      lost = true;
    },
  };
}
const spec = {
  title: "清晨简报",
  intent: "整理行业简报",
  notBefore: "2035-10-01T08:00:00+08:00",
  intervalSeconds: 86400,
};
const invoke = (action: string, parameters: unknown) => ({
  action: "operations",
  operations: {
    action: "invoke",
    operationId: "routines." + action,
    parameters,
  },
});
test("routine schema stays on demand; stable tool surface only advertises routing and compact lookups", () => {
  assert.ok(workModelProjection.omit_properties.includes("routines"));
  const description = workModelProjection.compact.description;
  assert.match(description, /routines.create/);
  assert.ok(
    Buffer.byteLength(
      description.match(/User reminders[^.]+\.create.*?schedule_tx\./)![0],
    ) < 170,
  );
});
for (const pg of [false, true]) {
  test(
    "routines · foreground Host → durable rule → Human UI controls, exact receipts and recovery " +
      (pg ? "Postgres" : "SQLite"),
    { skip: pg && !process.env.MORPHZ_TEST_POSTGRES_URL },
    async () => {
      const s = scheduler();
      const schema = "routine_" + randomUUID().replaceAll("-", "");
      const connectionString = process.env.MORPHZ_TEST_POSTGRES_URL!;
      if (pg) {
        const pool = new Pool({ connectionString });
        try {
          await pool.query('CREATE SCHEMA "' + schema + '"');
        } finally {
          await pool.end();
        }
      }
      const f = await agentDomainFixture({
        additionalHumans: [{ principalId: "alice", actantId: "alice-human" }],
        routineRuntime: s.runtime,
        ...(pg
          ? {
              storage: {
                platform: { kind: "postgres", connectionString, schema },
              },
            }
          : {}),
      });
      try {
        const human = (request: unknown, commandId = randomUUID()) =>
          f.withHuman((actor) =>
            new RoutineService(f.domains.content.platform, s.runtime).call(
              actor,
              { projectId: f.projectId, commandId, request },
            ),
          );
        await assert.rejects(
          human({
            action: "create",
            ...spec,
            notBefore: "2000-01-01T00:00:00Z",
          }),
          /未来/,
        );
        assert.equal(s.rows.size, 0);
        const original = f.envelope(invoke("create", spec));
        const a = routineResultSchema.parse(
          await f.tools.call(original),
        ).item;
        assert.equal(a.status, "queued");
        assert.ok(a.inputId);
        assert.equal(
          routineResultSchema.parse(await f.tools.call(original)).item.id,
          a.id,
        );
        assert.equal(s.rows.size, 1);
        await assert.rejects(
          f.domains.work.authority.withSession(
            { principalId: "alice", actantId: "alice-human" },
            () => {},
            (actor) =>
              new RoutineService(f.domains.content.platform, s.runtime).call(
                actor,
                { request: { action: "history", id: a.id } },
              ),
          ),
          /不存在|无权/,
        );
        await assertDirectoryPlan(
          f.directory,
          pg ? { connectionString, schema } : undefined,
        );
        const page = await f.withHuman((actor) =>
          f.domains.work.service.objectReferences(actor, [a.inputId!]),
        );
        assert.equal(page[a.inputId!]!.items[0]?.kind, "routine");
        assert.equal(
          await f.withHuman((actor) =>
            f.domains.work.service.creationInput(actor, {
              kind: "routine",
              id: a.id,
            }),
          ),
          a.inputId,
        );
        await assert.rejects(
          f.withHuman((actor) =>
            f.domains.content.platform.setAppPrivateStoreEntry(actor, {
              appId: "morphz.routines",
              scopeKey: "rules",
              storeKey: a.id,
              valueJson: "{}",
            }),
          ),
        );
        const history = routineHistorySchema.parse(
          await human({ action: "history", id: a.id }),
        );
        assert.deepEqual(
          history.steps.map((step) => step.id),
          ["evt9", "evt6", "evt5"],
        );
        const earlier = routineHistorySchema.parse(
          await human({ action: "history", id: a.id, before: history.next }),
        );
        assert.deepEqual(
          earlier.steps.map((step) => step.id),
          ["evt1"],
        );
        assert.equal(earlier.next, null);
        const gate = {
          projectId: f.projectId,
          expectedRevision: 1,
          state: "archived" as const,
          commandId: randomUUID(),
        };
        const fenced = async () =>
          f.withHuman(async (actor) => {
            const store = f.domains.content.platform;
            assert.equal(
              await store.beginProjectRetirement(actor, gate),
              "fenced",
            );
            try {
              return await store.projectRetirementRoutines(
                actor,
                f.projectId,
                gate.commandId,
              );
            } finally {
              await store.abortProjectRetirement(actor, gate);
            }
          });
        const links = await fenced();
        assert.equal(links.length, 1);
        assert.equal(links[0]?.runtime?.scheduleId, [...s.rows.keys()][0]);
        const paused = routineResultSchema.parse(
          await human({ action: "pause", id: a.id, revision: a.revision }),
        ).item;
        assert.equal(paused.status, "paused");
        await assert.rejects(
          human({ action: "cancel", id: a.id, revision: a.revision }),
        );
        const resumed = routineResultSchema.parse(
          await f.call(
            invoke("resume", { id: a.id, revision: paused.revision }),
          ),
        ).item;
        assert.equal(resumed.status, "queued");
        const single = routineResultSchema.parse(
          await human({ action: "run", id: a.id, revision: resumed.revision }),
        ).item;
        assert.equal(single.nextAt, a.nextAt);
        assert.deepEqual(
          [...s.rows.values()].map((r) => r.interval_seconds),
          [86400, null],
        );
        const edit = routineResultSchema.parse(
          await human({
            ...spec,
            action: "update",
            intent: "修订后的工作",
            id: a.id,
            revision: single.revision,
          }),
        ).item;
        assert.equal(edit.id, a.id);
        assert.equal(s.stopped.size, 1);
        const cancelled = routineResultSchema.parse(
          await human({ action: "cancel", id: a.id, revision: edit.revision }),
        ).item;
        assert.equal(cancelled.status, "cancelled");
        assert.equal(s.stopped.size, 2);
        const remaining = await fenced();
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0]?.runtime?.scheduleId, [...s.rows.keys()][1]);
        await assert.rejects(
          human({ action: "resume", id: a.id, revision: cancelled.revision }),
          /不能暂停或恢复/,
        );
        assert.equal(
          routineItemSchema.parse(await human({ action: "get", id: a.id }))
            .revision,
          cancelled.revision,
        );
        const cmd = randomUUID();
        s.lose();
        await assert.rejects(
          human({ action: "create", ...spec }, cmd),
          /lost receipt/,
        );
        assert.ok((await fenced()).some((entry) => entry.runtime === null));
        const before = s.rows.size;
        const recovered = routineResultSchema.parse(
          await human({ action: "create", ...spec }, cmd),
        ).item;
        assert.equal(s.rows.size, before);
        await assert.rejects(
          human({ action: "create", ...spec, title: "不一致" }, cmd),
        );
        await f.reopen();
        const list = routinePageSchema.parse(
          await human({ action: "list", limit: 1 }),
        );
        assert.ok(list.next);
        const another = routinePageSchema.parse(
          await human({ action: "list", limit: 1, after: list.next }),
        );
        assert.deepEqual(
          new Set([list.items[0]!.id, another.items[0]!.id]),
          new Set([a.id, recovered.id]),
        );
        assert.equal(
          routineItemSchema.parse(await human({ action: "get", id: a.id }))
            .status,
          "cancelled",
        );
      } finally {
        await f.close();
        if (pg) {
          const pool = new Pool({ connectionString });
          try {
            await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
          } finally {
            await pool.end();
          }
        }
      }
    },
  );
}

test("routines · multi-page run aggregation, silent Mind updates, bounded paging and feed isolation", async () => {
  type Event = {
    id: string;
    thread_id: string;
    source_turn_id: string;
    not_before: string;
    interval_seconds: number | null;
    revision: number;
    status: string;
  };
  const rows = new Map<string, Event>();
  const eventPagesBySession = new Map<
    string,
    { pages: Array<{ events: unknown[]; next: number | null }>; calls: number; byCursor?: boolean }
  >();
  const runtime: RoutineRuntime = {
    checkModel: async () => {},
    session: async (id) => ({ sessionId: "sess_" + id, contextId: "ctx" }),
    async request(path, _, body) {
      if (path.includes("/events?")) {
        const sid = path.split("/")[3]!;
        const url = new URL(path, "http://localhost");
        assert.equal(url.searchParams.get("limit"), "100");
        const cfg = eventPagesBySession.get(sid);
        if (!cfg) return { events: [], next_before_sequence: null };
        const idx = cfg.calls++;
        let page = cfg.pages[Math.min(idx, cfg.pages.length - 1)]!;
        if (cfg.byCursor) {
          const before = url.searchParams.get("before_sequence");
          page = !before
            ? cfg.pages[0]!
            : cfg.pages[1]!;
        }
        return {
          events: page.events,
          next_before_sequence: page.next,
        };
      }
      if (path.endsWith("/schedules")) {
        const data = body as Event;
        const created: Event = {
          ...data,
          thread_id: "thread_" + data.id,
          source_turn_id: "client-schedule-" + data.id,
          revision: 1,
          status: "queued",
        };
        rows.set(data.id, created);
        return created;
      }
      const key = path.split("/").at(-1)!;
      if (path.includes("/turns/")) {
        const root = path.split("/").at(-2)!;
        const r = rows.get(root.slice("client-schedule-".length))!;
        return {
          thread_id: r.thread_id,
          session_id: path.split("/")[3],
          root_turn_id: root,
          revision: 1,
          lifecycle: "open",
        };
      }
      return rows.get(key)!;
    },
  };

  const f = await agentDomainFixture({
    additionalHumans: [{ principalId: "alice", actantId: "alice-human" }],
    routineRuntime: runtime,
  });
  try {
    const human = (request: unknown, commandId = randomUUID()) =>
      f.withHuman((actor) =>
        new RoutineService(f.domains.content.platform, runtime).call(actor, {
          projectId: f.projectId,
          commandId,
          request,
        }),
      );

    const reportRoutine = routineResultSchema.parse(
      await human({ action: "create", ...spec, title: "商业机会调研" }),
    ).item;
    const silentRoutine = routineResultSchema.parse(
      await human({ action: "create", ...spec, title: "每日新闻阅读" }),
    ).item;
    const noisyRoutine = routineResultSchema.parse(
      await human({ action: "create", ...spec, title: "高频噪点" }),
    ).item;

    // 1. Multi-page replied run (100+ noise events across 2 pages)
    const reportNoise1 = Array.from({ length: 95 }, (_, i) => ({
      id: `rn_${i}`,
      sequence: 100 + i,
      timestamp: "2035-10-01T09:00:00Z",
      topic: "runtime/model_usage",
      payload: {},
    }));
    eventPagesBySession.set("sess_" + reportRoutine.id, {
      calls: 0,
      byCursor: true,
      pages: [
        {
          next: 99,
          events: [
            ...reportNoise1,
            {
              id: "r_tx",
              sequence: 196,
              timestamp: "2035-10-01T09:01:00Z",
              topic: "chat/context_tx_committed",
              payload: {
                activation_id: "act_r",
                before_version: 1424,
                after_version: 1425,
                changes: [
                  { operation: "derive", target: "market-signal" },
                ],
              },
            },
            {
              id: "r_result",
              sequence: 197,
              timestamp: "2035-10-01T09:02:00Z",
              topic: "runtime/thread_result",
              payload: {
                thread_id: "t_report",
                root_turn_id: "sched_report",
                text: "## 今日简报\n\n- [来源](https://example.com)",
              },
            },
            {
              id: "r_term",
              sequence: 198,
              timestamp: "2035-10-01T09:02:01Z",
              topic: "runtime/thread_terminal",
              payload: {
                thread_id: "t_report",
                terminal_kind: "completed",
              },
            },
            {
              id: "r_reply",
              sequence: 199,
              timestamp: "2035-10-01T09:02:02Z",
              topic: "chat/reply",
              payload: {
                root_turn_id: "delivery_reply_abc",
                result_event_ids: ["r_result"],
                text: "## 今日简报\n\n- [来源](https://example.com)",
              },
            },
            {
              id: "r_internal",
              sequence: 200,
              timestamp: "2035-10-01T09:02:03Z",
              topic: "chat/reply",
              payload: {
                model_output_visibility: "internal",
                text: "SECRET_INTERNAL",
              },
            },
          ],
        },
        {
          next: null,
          events: [
            {
              id: "r_due",
              sequence: 10,
              timestamp: "2035-10-01T08:59:00Z",
              topic: "chat/schedule_due",
              payload: {
                root_turn_id: "sched_report",
                scheduled_thread_id: "t_report",
                intent: "排查商业机会",
              },
            },
            {
              id: "r_io",
              sequence: 20,
              timestamp: "2035-10-01T08:59:30Z",
              topic: "session/io_output",
              payload: {
                thread_id: "t_report",
                root_turn_id: "sched_report",
                activation_id: "act_r",
                io_message: {
                  format: { id: "morphz.response.annotations" },
                  content: {
                    value: {
                      type: "object",
                      value: {
                        execution: {
                          type: "object",
                          value: {
                            progress: {
                              type: "string",
                              value: "正在检索今日招采公告",
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        },
      ],
    });

    const reportHistory = routineHistorySchema.parse(
      await human({ action: "history", id: reportRoutine.id }),
    );
    assert.equal(reportHistory.runs?.length, 1);
    const r0 = reportHistory.runs![0]!;
    assert.equal(r0.outcome, "replied");
    assert.equal(r0.replyText, "## 今日简报\n\n- [来源](https://example.com)");
    assert.equal(r0.mindUpdates.length, 1);
    assert.equal(r0.mindUpdates[0]!.beforeVersion, 1424);
    assert.equal(r0.mindUpdates[0]!.afterVersion, 1425);
    assert.deepEqual(r0.mindUpdates[0]!.targets, ["market-signal"]);
    assert.ok(
      r0.traceSteps.some(
        (s) => s.kind !== "trigger" && s.text.includes("招采公告"),
      ),
    );
    assert.ok(!JSON.stringify(reportHistory).includes("SECRET_INTERNAL"));

    // 2. Silent completion with io_output steps + Mind updates
    eventPagesBySession.set("sess_" + silentRoutine.id, {
      calls: 0,
      pages: [
        {
          next: null,
          events: [
            {
              id: "s_due",
              sequence: 10,
              timestamp: "2035-10-01T10:00:00Z",
              topic: "chat/schedule_due",
              payload: {
                root_turn_id: "sched_silent",
                scheduled_thread_id: "t_silent",
                intent: "每日新闻阅读",
              },
            },
            {
              id: "s_io",
              sequence: 12,
              timestamp: "2035-10-01T10:01:00Z",
              topic: "session/io_output",
              payload: {
                thread_id: "t_silent",
                root_turn_id: "sched_silent",
                activation_id: "act_s",
                io_message: {
                  format: { id: "morphz.response.annotations" },
                  content: {
                    value: {
                      type: "object",
                      value: {
                        calls: {
                          type: "array",
                          value: [
                            {
                              type: "object",
                              value: {
                                index: { type: "number", value: 0 },
                                intent: {
                                  type: "string",
                                  value: "阅读科技与政策头条",
                                },
                              },
                            },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            },
            {
              id: "s_tx",
              sequence: 14,
              timestamp: "2035-10-01T10:02:00Z",
              topic: "chat/context_tx_committed",
              payload: {
                activation_id: "act_s",
                before_version: 1422,
                after_version: 1424,
                changes: [
                  {
                    operation: "derive",
                    target: "effective-dated-judgment",
                  },
                ],
              },
            },
            {
              id: "s_noreply",
              sequence: 16,
              timestamp: "2035-10-01T10:02:10Z",
              topic: "chat/no_reply",
              payload: {
                thread_id: "t_silent",
                root_turn_id: "sched_silent",
                text: "",
              },
            },
            {
              id: "s_term",
              sequence: 17,
              timestamp: "2035-10-01T10:02:11Z",
              topic: "runtime/thread_terminal",
              payload: {
                thread_id: "t_silent",
                terminal_kind: "completed",
              },
            },
          ],
        },
      ],
    });

    const silentHistory = routineHistorySchema.parse(
      await human({ action: "history", id: silentRoutine.id }),
    );
    assert.equal(silentHistory.runs?.length, 1);
    const s0 = silentHistory.runs![0]!;
    assert.equal(s0.outcome, "silent");
    assert.equal(s0.replyText, null);
    assert.equal(s0.mindUpdates[0]!.afterVersion, 1424);
    assert.ok(
      s0.traceSteps.some(
        (step) =>
          step.kind !== "trigger" && step.text.includes("阅读科技与政策头条"),
      ),
    );

    // 3. Bounded page cap (max 4 pages of pure noise)
    const noisyCfg = {
      calls: 0,
      pages: [0, 1, 2, 3, 4, 5].map((p) => ({
        next: 500 - p * 100,
        events: [
          {
            id: `noise_${p}`,
            sequence: 600 - p * 100,
            timestamp: "2035-10-01T07:00:00Z",
            topic: "runtime/model_usage",
            payload: {},
          },
        ],
      })),
    };
    eventPagesBySession.set("sess_" + noisyRoutine.id, noisyCfg);
    const noisyHistory = routineHistorySchema.parse(
      await human({ action: "history", id: noisyRoutine.id }),
    );
    assert.equal(noisyCfg.calls, 4);
    assert.equal(noisyHistory.truncated, true);
    assert.equal(noisyHistory.next, 200);
    assert.equal(noisyHistory.runs?.length, 0);

    // 4. Feed merges replied + silent sorted newest-first and respects principal isolation
    const feed = routineFeedSchema.parse(
      await human({ action: "feed", limit: 8 }),
    );
    assert.equal(feed.entries.length, 2);
    assert.equal(feed.entries[0]!.routineTitle, "每日新闻阅读");
    assert.equal(feed.entries[0]!.run.outcome, "silent");
    assert.equal(feed.entries[1]!.routineTitle, "商业机会调研");
    assert.equal(feed.entries[1]!.run.outcome, "replied");

    const aliceFeed = routineFeedSchema.parse(
      await f.domains.work.authority.withSession(
        { principalId: "alice", actantId: "alice-human" },
        () => {},
        (actor) =>
          new RoutineService(f.domains.content.platform, runtime).call(actor, {
            request: { action: "feed", limit: 8 },
          }),
      ),
    );
    assert.equal(aliceFeed.entries.length, 0);
  } finally {
    await f.close();
  }
});
