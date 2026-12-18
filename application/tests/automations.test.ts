import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { AutomationRepository } from "../packages/platform/src/automation-store.js";
import type { SqlQuery } from "../packages/storage/src/sql.js";
import { Pool } from "pg";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import {
  AutomationService,
  type AutomationRuntime,
} from "../packages/application/src/automation-service.js";
import {
  automationPageSchema,
  automationResultSchema,
  automationItemSchema,
  automationHistorySchema,
} from "../packages/core/src/automation.js";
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
  await new AutomationRepository(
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
        SELECT tenant_id,'morphz.automations','owner','commands','cmd_'||i,'{}',1,'2030-01-01' FROM tenants CROSS JOIN generate_series(1,4096) i`);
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
  const runtime: AutomationRuntime = {
    checkModel: async () => {},
    session: async (id) => ({ sessionId: id, contextId: "ctx" }),
    async request(path, _, body) {
      const key = path.split("/").at(-1)!;
      if (path.includes("/events?")) {
        const url = new URL(path, "http://localhost");
        assert.equal(url.searchParams.get("limit"), "32");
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
    operationId: "automations." + action,
    parameters,
  },
});
test("automation schema stays on demand; stable tool surface only advertises routing and compact lookups", () => {
  assert.ok(workModelProjection.omit_properties.includes("automations"));
  const description = workModelProjection.compact.description;
  assert.match(description, /automations.create/);
  assert.ok(
    Buffer.byteLength(
      description.match(/User reminders[^.]+\.create.*?schedule_tx\./)![0],
    ) < 170,
  );
});
for (const pg of [false, true]) {
  test(
    "automations · foreground Host → durable rule → Human UI controls, exact receipts and recovery " +
      (pg ? "Postgres" : "SQLite"),
    { skip: pg && !process.env.MORPHZ_TEST_POSTGRES_URL },
    async () => {
      const s = scheduler();
      const schema = "automation_" + randomUUID().replaceAll("-", "");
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
        automationRuntime: s.runtime,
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
            new AutomationService(f.domains.content.platform, s.runtime).call(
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
        const a = automationResultSchema.parse(
          await f.tools.call(original),
        ).item;
        assert.equal(a.status, "queued");
        assert.ok(a.inputId);
        assert.equal(
          automationResultSchema.parse(await f.tools.call(original)).item.id,
          a.id,
        );
        assert.equal(s.rows.size, 1);
        await assert.rejects(
          f.domains.work.authority.withSession(
            { principalId: "alice", actantId: "alice-human" },
            () => {},
            (actor) =>
              new AutomationService(f.domains.content.platform, s.runtime).call(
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
        assert.equal(page[a.inputId!]!.items[0]?.kind, "automation");
        assert.equal(
          await f.withHuman((actor) =>
            f.domains.work.service.creationInput(actor, {
              kind: "automation",
              id: a.id,
            }),
          ),
          a.inputId,
        );
        await assert.rejects(
          f.withHuman((actor) =>
            f.domains.content.platform.setAppPrivateStoreEntry(actor, {
              appId: "morphz.automations",
              scopeKey: "rules",
              storeKey: a.id,
              valueJson: "{}",
            }),
          ),
        );
        const history = automationHistorySchema.parse(
          await human({ action: "history", id: a.id }),
        );
        assert.deepEqual(
          history.steps.map((step) => step.id),
          ["evt9", "evt6", "evt5"],
        );
        const earlier = automationHistorySchema.parse(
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
              return await store.projectRetirementAutomations(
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
        const paused = automationResultSchema.parse(
          await human({ action: "pause", id: a.id, revision: a.revision }),
        ).item;
        assert.equal(paused.status, "paused");
        await assert.rejects(
          human({ action: "cancel", id: a.id, revision: a.revision }),
        );
        const resumed = automationResultSchema.parse(
          await f.call(
            invoke("resume", { id: a.id, revision: paused.revision }),
          ),
        ).item;
        assert.equal(resumed.status, "queued");
        const single = automationResultSchema.parse(
          await human({ action: "run", id: a.id, revision: resumed.revision }),
        ).item;
        assert.equal(single.nextAt, a.nextAt);
        assert.deepEqual(
          [...s.rows.values()].map((r) => r.interval_seconds),
          [86400, null],
        );
        const edit = automationResultSchema.parse(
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
        const cancelled = automationResultSchema.parse(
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
          automationItemSchema.parse(await human({ action: "get", id: a.id }))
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
        const recovered = automationResultSchema.parse(
          await human({ action: "create", ...spec }, cmd),
        ).item;
        assert.equal(s.rows.size, before);
        await assert.rejects(
          human({ action: "create", ...spec, title: "不一致" }, cmd),
        );
        await f.reopen();
        const list = automationPageSchema.parse(
          await human({ action: "list", limit: 1 }),
        );
        assert.ok(list.next);
        const another = automationPageSchema.parse(
          await human({ action: "list", limit: 1, after: list.next }),
        );
        assert.deepEqual(
          new Set([list.items[0]!.id, another.items[0]!.id]),
          new Set([a.id, recovered.id]),
        );
        assert.equal(
          automationItemSchema.parse(await human({ action: "get", id: a.id }))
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
