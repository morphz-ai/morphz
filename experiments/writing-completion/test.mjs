import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RuntimeCompletion,
  completionRequest,
  assess,
  headCursor,
} from "./runtime-client.mjs";
import { EditorState } from "./public/editor.mjs";
import { startServer } from "./server.mjs";
import { request as httpRequest } from "node:http";

test("opening a saved preview seeks an exact native head and never drains old history", () => {
  assert.deepEqual(
    JSON.parse(
      Buffer.from(
        headCursor("own", { events: [], latest_sequence: 42 }),
        "base64url",
      ).toString(),
    ),
    ["own", 42],
  );
  assert.throws(
    () => headCursor("own", { events: [{}], latest_sequence: 42 }),
    /不会回放/,
  );
  assert.throws(() =>
    headCursor("own", {
      events: [],
      latest_sequence: Number.MAX_SAFE_INTEGER + 1,
    }),
  );
  assert.deepEqual(
    JSON.parse(
      Buffer.from(
        headCursor("new", { events: [], latest_sequence: null }),
        "base64url",
      ),
    ),
    ["new", 0],
  );
});

function fixture({
  chunks,
  beforeReceipt,
  close = true,
  timeoutMs = 1000,
} = {}) {
  const calls = [];
  let stream;
  const input = {
    id: "writing-test-12345678",
    text: "她把信折好，",
    caret: 6,
    revision: 0,
  };
  const send = (data) =>
    stream.enqueue(
      new TextEncoder().encode(
        `id: cursor\ndata: ${JSON.stringify({ root_turn_id: "root", model_attempt_id: "attempt", ...data })}\n\n`,
      ),
    );
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, init });
    if (path.endsWith("/stream"))
      return new Response(
        new ReadableStream({
          start(c) {
            stream = c;
          },
          cancel() {},
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (path.endsWith("/messages")) {
      assert.ok(stream, "subscription must precede POST");
      await beforeReceipt?.(send);
      setTimeout(() => {
        for (const chunk of chunks ?? [
          { type: "output.started", output_id: "o", delta_seq: 0, text: "" },
          {
            type: "output.delta",
            output_id: "o",
            delta_seq: 1,
            operation: "text.append",
            text: "放进贴身的口袋里。",
          },
          {
            type: "output.committed",
            message: {
              content: { encoding: "utf8", value: "放进贴身的口袋里。" },
            },
          },
        ])
          send(chunk);
        if (close) stream.close();
      }, 2);
      return Response.json({ accepted: true, event_id: "root" });
    }
    if (path.endsWith("/model-usage"))
      return Response.json({
        records: [
          {
            attempt_id: "attempt",
            usage: { input_tokens: 1000, output_tokens: 30 },
          },
        ],
        next_before_sequence: null,
      });
    if (
      (path.endsWith("/thread") && (!init?.method || init.method === "GET")) ||
      (path.endsWith("/cancel") && init?.method === "POST")
    )
      return Response.json({
        revision: 3,
        lifecycle: init?.method === "POST" ? "cancelled" : "open",
      });
    throw new Error("Unexpected path " + path);
  };
  const client = new RuntimeCompletion({
    config: { url: "http://127.0.0.1:1", token: "PRIVATE_TOKEN" },
    sourceSession: "source",
    model: "current",
    effort: "max",
    fetcher,
    timeoutMs,
    maxCalls: 2,
  });
  client.session = { id: "own", context_id: "snapshot" };
  client.prepared = Promise.resolve({});
  return { client, input, calls, send };
}

test("structured input preserves prefix, suffix, current model and original author text", () => {
  const request = completionRequest({
    id: "writing-test-12345678",
    text: "前文后文",
    caret: 2,
    revision: 2,
    model: "current",
    effort: "max",
  });
  assert.deepEqual(request.message.content.value.prefix, "前文");
  assert.equal(request.message.content.value.suffix, "后文");
  assert.equal(request.activation.model_alias, "current");
  assert.equal(request.activation.reasoning_effort, "max");
  assert.equal(request.delivery.required_formats[0].encoding, "utf8");
  assert.throws(() =>
    completionRequest({
      ...request,
      id: "../../private",
      text: "a",
      caret: 0,
      revision: 0,
    }),
  );
  assert.throws(() =>
    completionRequest({
      id: "writing-test-12345678",
      text: "字".repeat(9000),
      caret: 0,
      revision: 0,
    }),
  );
});
test("the writing setting sends an explicit off or configured effort per completion", async () => {
  const { client, input, calls } = fixture();
  await assert.rejects(
    client.complete({ ...input, thinking: "false" }),
    /思考设置无效/,
  );
  assert.equal(calls.length, 0);

  const off = await client.complete(input);
  const on = await client.complete({
    ...input,
    id: input.id + "-on",
    thinking: true,
  });
  assert.deepEqual(
    calls
      .filter(({ path }) => path.endsWith("/messages"))
      .map(({ init }) => {
        const { model_alias, reasoning_effort } = JSON.parse(
          init.body,
        ).activation;
        return [model_alias, reasoning_effort];
      }),
    [
      ["current", "none"],
      ["current", "max"],
    ],
  );
  assert.deepEqual([off.effort, on.effort], ["none", "max"]);
  assert.equal(client.effort, "max");
});
test("native streaming, subscription order, one bounded terminal usage read, idle silence", async () => {
  const { client, calls, input } = fixture();
  const updates = [];
  const result = await client.complete(input, (value) => updates.push(value));
  assert.equal(result.status, "completed");
  assert.equal(result.candidate, "放进贴身的口袋里。");
  assert.equal(result.draftUpdates, 1);
  assert.equal(result.usage.records[0].usage.input_tokens, 1000);
  assert.equal(updates.filter((v) => v.type === "candidate").length, 1);
  assert.ok(result.metrics.firstTextMs <= result.metrics.commitMs);
  assert.deepEqual(
    calls.map((v) => v.path.split("/").at(-1)),
    ["stream", "messages", "model-usage"],
  );
  assert.match(calls.at(-1).init.headers.Authorization, /^Bearer /);
  const n = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, n);
  await assert.rejects(client.complete(input), /已提交/);
  assert.equal(calls.length, n);
});
test("pre-receipt frames retained; unrelated roots ignored; snapshots replace and duplicates do not append", async () => {
  const { client, input } = fixture({
    beforeReceipt(send) {
      send({
        root_turn_id: "other",
        type: "output.committed",
        message: { content: { encoding: "utf8", value: "错误线程" } },
      });
    },
    chunks: [
      { type: "output.started", output_id: "o", delta_seq: 0, text: "" },
      { type: "output.delta", output_id: "o", delta_seq: 1, text: "错误" },
      { type: "output.delta", output_id: "o", delta_seq: 1, text: "错误" },
      {
        type: "output.delta",
        output_id: "o",
        delta_seq: 3,
        snapshot: true,
        text: "放进衣袋。",
      },
      {
        type: "output.committed",
        message: { content: { encoding: "utf8", value: "放进衣袋。" } },
      },
    ],
  });
  const result = await client.complete(input);
  assert.equal(result.candidate, "放进衣袋。");
  assert.equal(result.draftUpdates, 2);
});
test("a transport gap never becomes successful completion or zero token usage", async () => {
  const { client, input, calls } = fixture({
    chunks: [
      { type: "output.delta", output_id: "o", delta_seq: 2, text: "缺口" },
    ],
  });
  const result = await client.complete(input);
  assert.equal(result.status, "failed");
  assert.match(result.error, /缺口/);
  assert.equal(result.candidate, "");
  assert.equal(result.cancellation.confirmed, true);
  assert.deepEqual(
    calls
      .filter((v) => v.path.endsWith("/thread") || v.path.endsWith("/cancel"))
      .map((v) => `${v.init.method ?? "GET"} ${v.path.split("/").at(-1)}`),
    ["GET thread", "POST cancel"],
  );
  assert.equal(
    JSON.parse(
      calls.find((v) => v.path.endsWith("/cancel") && v.init.method === "POST")
        .init.body,
    ).expected_revision,
    3,
  );
  assert.ok(calls.every((v) => !v.path.includes("source")));
});
test("unknown acknowledgement is not resent; no model switch or broad cancel", async () => {
  const { client, input, calls } = fixture();
  const original = client.fetcher;
  client.fetcher = async (url, init) => {
    if (url.includes("/messages")) {
      calls.push({ path: "/messages", init });
      throw new Error("lost receipt");
    }
    return original(url, init);
  };
  const result = await client.complete(input);
  assert.equal(result.cancellation.unknownAcceptance, true);
  await assert.rejects(client.complete(input), /结果未知/);
  assert.equal(calls.filter((v) => v.path.endsWith("/messages")).length, 1);
  assert.equal(
    calls.filter((v) => v.path.endsWith("/thread") || v.path.endsWith("/cancel"))
      .length,
    0,
  );
});
test("a normal Agent model receipt is not mistaken for tool execution", async () => {
  const { client, input } = fixture({
    chunks: [
      {
        type: "execution.event",
        event: {
          topic: "chat/assistant_call",
          payload: {
            root_turn_id: "root",
            configured_reasoning_effort: "max",
            tool_calls: [],
          },
        },
      },
      {
        type: "output.committed",
        message: { content: { encoding: "utf8", value: "放进衣袋。" } },
      },
    ],
  });
  const result = await client.complete(input);
  assert.equal(result.status, "completed");
  assert.equal(result.toolEvents, 0);
  assert.equal(result.effectiveEffort, "max");
});
test("snapshot mounts the same Agent without an illegal cross-Context parent; only exact source reads", async () => {
  const paths = [];
  let creation;
  const client = new RuntimeCompletion({
    config: { url: "http://127.0.0.1:1", token: "secret" },
    sourceSession: "source",
    model: "current",
    effort: "max",
    fetcher: async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path.endsWith("/capabilities"))
        return Response.json({ enabled: true, generic_json: true });
      if (path.endsWith("/overview")) {
        assert.equal(
          new URL(url).searchParams.get("include_scheduler_summary"),
          "false",
        );
        return Response.json({ context: { id: "real" }, mind_revision: 42 });
      }
      if (path === "/api/admin/contexts") {
        assert.equal(new URL(url).searchParams.get("limit"), "1");
        return Response.json({
          contexts: [
            {
              id: "independent",
              seed_context_id: "real",
              seed_context_version: 42,
              seed_snapshot_hash: "native-hash",
            },
          ],
        });
      }
      if (path.endsWith("/source"))
        return Response.json({
          id: "source",
          agent_id: "real-agent",
          context_id: "real",
        });
      if (path === "/api/sessions") {
        creation = JSON.parse(init.body);
        return Response.json({
          id: creation.id,
          agent_id: "real-agent",
          context_id: "independent",
        });
      }
      throw new Error("unexpected read");
    },
  });
  const info = await client.prepare();
  await client.prepare();
  assert.equal(creation.agent_id, "real-agent");
  assert.equal(creation.parent_session_id, undefined);
  assert.equal(creation.mount.source_context_id, "real");
  assert.equal(creation.mount.source_version, 42);
  assert.equal(info.snapshot, true);
  assert.equal(info.sourceVersion, 42);
  assert.equal(info.seedSnapshotHash, "native-hash");
  assert.equal(paths.length, 5);
});
test("editing, selection, stale revision and IME cannot accept a candidate", () => {
  const state = new EditorState(),
    anchor = state.begin("作者正文", 4);
  state.show(anchor, "，继续。", true, "作者正文", 4);
  assert.equal(state.acceptance("作者正文", 4, 4), "，继续。");
  assert.equal(state.acceptance("作者正文", 4, 3), null);
  state.composing = true;
  assert.equal(state.acceptance("作者正文", 4, 4), null);
  state.composing = false;
  state.invalidate();
  assert.equal(state.show(anchor, "迟到", true, "作者正文", 4), false);
  const next = state.begin("新正文", 3);
  state.show(next, "流式草稿", false, "新正文", 3);
  assert.equal(state.acceptance("新正文", 3, 3), null);
});
test("loopback server rejects foreign origins, DNS rebinding and exposed credentials", async (t) => {
  const client = {
    calls: 0,
    async prepare() {
      this.calls++;
      return { model: "current" };
    },
  };
  const { server, origin } = await startServer(client);
  t.after(() => server.close());
  const page = await (await fetch(origin)).text();
  assert.ok(!page.includes("PRIVATE_TOKEN"));
  const key = /name="writing-key" content="([^"]+)"/u.exec(page)[1];
  assert.equal(
    (
      await fetch(origin + "/prepare", {
        method: "POST",
        headers: {
          Origin: "https://evil.test",
          "Content-Type": "application/json",
          "X-Writing-Key": key,
        },
        body: "{}",
      })
    ).status,
    403,
  );
  assert.equal(client.calls, 0);
  const headers = {
    Origin: origin,
    "Content-Type": "application/json",
    "X-Writing-Key": key,
  };
  assert.equal(
    (await fetch(origin + "/prepare", { method: "POST", headers, body: "{}" }))
      .status,
    200,
  );
  const status = await new Promise((resolve) => {
    httpRequest(origin, { headers: { Host: "evil.test" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).end();
  });
  assert.equal(status, 403);
  assert.equal(client.calls, 1);
});
test("quality checks report violations, not invented human quality scores", () => {
  assert.equal(assess("以下：``` 很长的解释", "前文").checksPassed, false);
  assert.equal(assess("自然的下一句。", "前文").humanReviewRequired, true);
});

test("internal Agent evaluation text never becomes a visible or acceptable candidate", async () => {
  const { client, input } = fixture({
    chunks: [
      {
        type: "output.started",
        output_id: "hidden",
        delta_seq: 0,
        text: "内部内容",
        model_output_visibility: "internal",
      },
      {
        type: "output.delta",
        output_id: "hidden",
        delta_seq: 1,
        text: "更多内部内容",
        model_output_visibility: "evaluation",
      },
      {
        type: "output.committed",
        model_output_visibility: "internal",
        message: { content: { encoding: "utf8", value: "不可见结果" } },
      },
      {
        type: "output.committed",
        message: { content: { encoding: "utf8", value: "公开续写。" } },
      },
    ],
  });
  const updates = [];
  const result = await client.complete(input, (item) => updates.push(item));
  assert.equal(result.candidate, "公开续写。");
  assert.equal(result.draftUpdates, 0);
  assert.equal(updates.filter((item) => item.type === "candidate").length, 0);
});

test("UTF-8 Chinese remains intact across HTTP chunk boundaries", async (t) => {
  let received;
  const client = {
    async complete(input, emit) {
      received = input.text;
      const result = { id: "writing-utf8-12345678", status: "completed" };
      emit({ type: "result", result });
      return result;
    },
  };
  const { server, origin } = await startServer(client);
  t.after(() => server.close());
  const page = await (await fetch(origin)).text();
  const key = /name="writing-key"\s+content="([^"]+)"/u.exec(page)[1];
  const body = Buffer.from(JSON.stringify({ text: "汉字补全" }));
  const split = body.indexOf(Buffer.from("汉")) + 1;
  await new Promise((resolve, reject) => {
    const request = httpRequest(
      origin + "/complete",
      {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "X-Writing-Key": key,
        },
      },
      (response) => {
        response.resume();
        response.on("end", resolve);
      },
    );
    request.on("error", reject);
    request.write(body.subarray(0, split));
    setTimeout(() => request.end(body.subarray(split)), 10);
  });
  assert.equal(received, "汉字补全");
});
