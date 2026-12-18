import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { profileActualTransportFixture } from "./profile-actual-transport-fixture.js";

test(
  "actual Runtime: a parent waits for its remaining search child and source revocation takes effect immediately",
  {
    skip: process.env.MORPHZ_DELEGATED_SEARCH_RUNTIME_E2E !== "1",
    timeout: 90_000,
  },
  async () => {
    const parent = "TEST_SEARCH_PRIVATE_PARENT";
    const slow = "TEST_SEARCH_CHILD";
    const fast = "TEST_LOCAL_CHILD";
    const key = "synthetic-" + randomUUID();
    const outbound: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waits: boolean[] = [];
    let started = false,
      finished = false,
      searches = 0;
    const f = await profileActualTransportFixture({
      responseAnnotations: "off",
      permissionNetwork: true,
      async searchProvider(provider, credential, query, limit) {
        outbound.push({ provider, credential, query, limit });
        await gate;
        return {
          protocol: 1,
          source: `host:${provider}`,
          status: "ok",
          hits: [
            {
              title: "Public",
              url: "https://example.com/",
              snippet: "TEST_SEARCH_HIT",
            },
          ],
        };
      },
      deterministicTool(request) {
        const wire = JSON.stringify(request.messages);
        if (wire.includes(parent)) {
          if (!started) {
            started = true;
            return [slow, fast].map((task) => ({
              name: "delegate",
              arguments: { task, context_scope: "blank", mode: "attached" },
            }));
          }
          if (!wire.includes("TEST_SEARCH_DONE") && waits.length < 3) {
            waits.push(wire.includes("TEST_LOCAL_DONE"));
            return { name: "no_reply", arguments: { mode: "wait" } };
          }
          finished = wire.includes("TEST_SEARCH_DONE");
          return { text: "TEST parent finished." };
        }
        if (wire.includes(slow) && searches++ < 3)
          return {
            name: "search",
            arguments: {
              source: searches === 3 ? "host:exa" : "host:firecrawl",
              query: "public query " + searches,
              limit: 2,
            },
          };
        return {
          text: wire.includes(slow) ? "TEST_SEARCH_DONE" : "TEST_LOCAL_DONE",
        };
      },
    });
    try {
      const settings = (enabled: boolean, expectedRevision: number) =>
        f.client.call(
          "web-search-settings.update",
          {
            action: "toggle",
            commandId: randomUUID(),
            provider: "firecrawl",
            enabled,
            expectedRevision,
          },
          f.options,
        );
      await f.client.call(
        "web-search-settings.update",
        {
          action: "save-key",
          provider: "firecrawl",
          commandId: randomUUID(),
          apiKey: key,
          expectedRevision: 0,
        },
        f.options,
      );
      await settings(true, 1);
      const projectId = "search_" + randomUUID().replaceAll("-", "");
      await f.client.call(
        "projects.create",
        {
          commandId: randomUUID(),
          projectId,
          title: "TEST delegated search",
        },
        f.options,
      );
      await f.client.call(
        "platform.message",
        {
          commandId: randomUUID(),
          operation: {
            type: "record-input",
            projectId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            body: parent,
            targetActantId: "morphz-agent",
          },
        },
        f.options,
      );
      const waiting = () =>
        f.sql(
          "SELECT 1 FROM events WHERE topic='runtime/thread_waiting' AND json_extract(payload,'$.waiting_on_delegation')=1 LIMIT 3",
        ).length;
      const states = () =>
        f.sql<{ task: string; status: string; child_session_id: string }>(
          "SELECT task,status,child_session_id FROM delegations ORDER BY rowid LIMIT 2",
        );
      const outputs = () =>
        f
          .sql<{ payload: string }>(
            "SELECT payload FROM events WHERE session_id=? AND topic='chat/tool_output' ORDER BY rowid LIMIT 4",
            states().find((row) => row.task === slow)?.child_session_id ?? "",
          )
          .map((row) => JSON.parse(row.payload).text as string);
      for (
        let i = 0;
        i < 200 &&
        !(
          outbound.length &&
          waits.includes(true) &&
          waiting() === waits.length
        ) &&
        !finished;
        i++
      )
        await delay(50);
      assert.ok(
        waits.includes(true) && waiting() === waits.length,
        JSON.stringify({ states: states(), waits, outputs: outputs() }),
      );
      assert.equal(
        states().find((row) => row.task === fast)?.status,
        "completed",
      );
      assert.equal(
        states().find((row) => row.task === slow)?.status,
        "running",
      );
      assert.equal(outbound.length, 1, JSON.stringify(outputs()));
      await settings(false, 2);
      release();
      for (let i = 0; i < 300 && !finished; i++) await delay(50);
      const results = outputs();
      assert.equal(
        finished,
        true,
        JSON.stringify({ states: states(), waits, results }),
      );
      // Dispatch settlement may wake the parent before the first child.
      // Each distinct result can cause one wait, never a protocol retry.
      assert.deepEqual(waits, waits.length === 2 ? [false, true] : [true]);
      assert.equal(waiting(), waits.length);
      assert.deepEqual(
        f.sql(
          "SELECT 1 FROM events WHERE topic='runtime/response_protocol_error' AND json_extract(payload,'$.response_state')='invalid_wait' LIMIT 1",
        ),
        [],
      );
      assert.equal(results.length, 3);
      assert.match(results[0]!, /TEST_SEARCH_HIT/);
      assert.match(results[1]!, /SEARCH_SOURCE_DISABLED: host:firecrawl/);
      assert.match(results[2]!, /SEARCH_SOURCE_DISABLED: host:exa/);
      assert.deepEqual(outbound, [
        {
          provider: "firecrawl",
          credential: key,
          query: "public query 1",
          limit: 2,
        },
      ]);
      assert.ok(!JSON.stringify(f.requests).includes(key));
      assert.ok(!JSON.stringify(results).includes(parent));
      const session = states().find(
        (row) => row.task === slow,
      )!.child_session_id;
      const [job] = f.sql<{ thread_id: string }>(
        "SELECT thread_id FROM execution_jobs WHERE session_id=? ORDER BY rowid LIMIT 1",
        session,
      );
      assert.ok(job);
      const ended = (await f.runtime
        .inputEvidenceReader()
        .readThreadInputSource(
          session,
          job.thread_id,
          undefined,
          "web-search",
        )) as {
        source: { kind: string } | null;
      };
      assert.notEqual(ended.source?.kind, "delegated-input");
    } finally {
      release();
      await f.close();
    }
  },
);
