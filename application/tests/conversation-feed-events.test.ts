import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import { ConversationFeed } from "../packages/application/src/conversation-feed.js";
import type {
  ConversationStream,
  StreamEvent,
} from "../packages/core/src/live-conversation.js";

const pause = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
async function wait(check: () => boolean) {
  const until = Date.now() + 7000;
  while (!check()) {
    if (Date.now() > until) throw new Error("feed event fixture timed out");
    await pause(10);
  }
}
const reply = (
  id: string,
  sequence: number,
  session = "owned",
): StreamEvent => ({
  id,
  sequence,
  timestamp: "2026-10-02T13:00:00.000Z",
  topic: "chat/reply",
  payload: { session_id: session, root_turn_id: "root", text: id },
});
async function fixture() {
  const io = new Set<ServerResponse>();
  let ioOpened = 0;
  const server = createServer((request, response) => {
    if (!request.url?.includes("/io/stream")) {
      response.end("{}");
      return;
    }
    assert.equal(request.headers.authorization, "Bearer fixture-credential");
    assert.ok(!request.url.includes("fixture-credential"));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write('data: {"type":"stream.opened"}\n\n');
    ioOpened++;
    io.add(response);
    response.on("close", () => io.delete(response));
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    assert.equal(request.headers.authorization, "Bearer fixture-credential");
    assert.equal(
      new URL(request.url!, "http://localhost").searchParams.get("session_id"),
      "owned",
    );
    sockets.handleUpgrade(request, socket, head, (ws) =>
      sockets.emit("connection", ws),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const requests: string[] = [],
    accepted: string[] = [];
  let snapshot: ConversationStream = { connected: false, messages: [] };
  let sessions = ["owned"],
    authorized = true,
    failed = false;
  const durable: StreamEvent[] = [];
  let gate: (() => Promise<void>) | undefined;
  const feed = new ConversationFeed({
    sessions: () => sessions,
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    headers: () => ({ Authorization: "Bearer fixture-credential" }),
    request: async (path) => {
      requests.push(path);
      const events = [...durable];
      const pending = gate;
      gate = undefined;
      if (pending) await pending();
      return path.includes("/events") ? { events } : {};
    },
    authorize: () => {
      if (!authorized) throw new Error("revoked");
    },
    route: () => ({
      projectId: "p",
      conversationId: "c",
      artifactId: null,
      inputId: "input",
      rootId: "root",
    }),
    onEvent: (_id, event) => accepted.push(event.id),
    changed: (value) => {
      snapshot = value;
    },
    failed: () => {
      failed = true;
    },
  });
  await wait(() => sockets.clients.size === 1 && snapshot.connected);
  return {
    feed,
    requests,
    accepted,
    durable,
    sockets,
    ioSend: (value: unknown) => {
      for (const response of io)
        response.write(`data: ${JSON.stringify(value)}\n\n`);
    },
    ioOpened: () => ioOpened,
    snapshot: () => snapshot,
    failed: () => failed,
    sessions: (value: string[]) => {
      sessions = value;
    },
    authorize: (value: boolean) => {
      authorized = value;
    },
    gate: (value: () => Promise<void>) => {
      gate = value;
    },
    async close() {
      feed.close();
      for (const ws of sockets.clients) ws.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("健康连接不再每1.2秒查history，WS变化直接呈现，变更hint按需修复", async () => {
  const f = await fixture();
  try {
    const initialReads = f.requests.filter((path) =>
      path.includes("/events"),
    ).length;
    for (const ws of f.sockets.clients)
      ws.send(JSON.stringify(reply("websocket-result", 1)));
    await wait(() =>
      f
        .snapshot()
        .messages.some((message) => message.text === "websocket-result"),
    );
    await pause(1400);
    assert.equal(
      f.requests.filter((path) => path.includes("/events")).length,
      initialReads,
    );
    f.durable.push(
      reply("hint-result", 2),
      reply("foreign-result", 3, "foreign"),
    );
    await f.feed.sync();
    await wait(() =>
      f.snapshot().messages.some((message) => message.text === "hint-result"),
    );
    assert.equal(
      f.requests.filter((path) => path.includes("/events")).length,
      initialReads + 1,
    );
    assert.ok(!f.accepted.includes("foreign-result"));
  } finally {
    await f.close();
  }
});

test("上下文用量复用授权WS，不额外拉取历史，拒绝其他会话并保留最后一次测量", async () => {
  const f = await fixture();
  const measured = (sequence: number, session = "owned"): StreamEvent => ({
    ...reply("capacity-" + sequence, sequence, session),
    topic: "runtime/model_attempt_state",
    payload: {
      context_id: "context",
      session_id: session,
      attempt_id: "req-" + sequence,
      context_token_budget: { model: "model" },
      pressure: {
        token_scope: "full-work-prompt",
        estimated_tokens: sequence * 100,
        token_model: "physical-model",
        token_accuracy: "heuristic-estimate",
      },
      detail: "private model prompt",
    },
  });
  try {
    const reads = f.requests.length;
    const send = (e: StreamEvent) => {
      for (const ws of f.sockets.clients) ws.send(JSON.stringify(e));
    };
    send(measured(10));
    await wait(() => f.snapshot().contextUsages?.[0]?.inputTokens === 1000);
    send(measured(9));
    send(measured(11, "foreign"));
    send({ ...measured(12), payload: { session_id: "owned", terminal: true } });
    send(reply("usage-fence", 13));
    await wait(() =>
      f.snapshot().messages.some((m) => m.text === "usage-fence"),
    );
    assert.equal(f.snapshot().contextUsages?.length, 1);
    assert.equal(f.snapshot().contextUsages?.[0]?.inputTokens, 1000);
    const receipt = (
      attempt: number,
      seq: number,
      count: number,
      session = "owned",
    ) => ({
      ...reply("usage-" + seq, seq, session),
      topic: "runtime/model_usage",
      payload: {
        context_id: "context",
        session_id: session,
        attempt_id: "req-" + attempt,
        requested_model: "model",
        model: "physical-model",
        usage: {
          input_tokens: count,
          output_tokens: 351,
          raw: { secret: "private model prompt" },
        },
      },
    });
    send(receipt(10, 14, 998));
    await wait(() => f.snapshot().contextUsages?.[0]?.inputTokens === 998);
    send(receipt(9, 15, 920));
    send(receipt(10, 16, 9000, "foreign"));
    send(reply("settled-fence", 17));
    await wait(() =>
      f.snapshot().messages.some((m) => m.text === "settled-fence"),
    );
    assert.equal(f.snapshot().contextUsages?.[0]?.inputTokens, 998);
    assert.equal(f.snapshot().contextUsages?.[0]?.accuracy, "exact");
    assert.equal(f.requests.length, reads);
    assert.doesNotMatch(JSON.stringify(f.snapshot()), /private model prompt/);
  } finally {
    await f.close();
  }
});

test("真实WS与持久补读使用同一等待投影，不输出no_reply假工具且保留拒绝原因", async () => {
  const f = await fixture();
  let sequence = 0;
  const send = (topic: string, payload: StreamEvent["payload"]) => {
    const value: StreamEvent = {
      id: `wait-event-${++sequence}`,
      timestamp: "2026-10-09T00:00:00.000Z",
      topic,
      payload: {
        session_id: "owned",
        root_turn_id: "root",
        thread_id: "execution",
        ...payload,
      },
    };
    for (const ws of f.sockets.clients) ws.send(JSON.stringify(value));
    return value;
  };
  try {
    send("runtime/model_stream", {
      attempt_id: "wait",
      stream: { kind: "started" },
    });
    send("runtime/model_stream", {
      attempt_id: "wait",
      stream: { kind: "text_delta", text: "公开进度" },
    });
    f.ioSend({
      type: "output.started",
      snapshot: true,
      output_id: "io_text_wait",
      session_id: "owned",
      root_turn_id: "root",
      thread_id: "execution",
      activation_id: "wait",
      model_attempt_id: "wait",
      model_output_visibility: "public",
      timestamp: "2026-10-09T00:00:00Z",
      delta_seq: 1,
      text: "公开进度",
    });
    send("runtime/model_stream", {
      attempt_id: "wait",
      stream: {
        kind: "tool_call_started",
        index: 0,
        id: "wait-call",
        name: "no_reply",
      },
    });
    send("runtime/model_stream", {
      attempt_id: "wait",
      stream: { kind: "tool_call_completed", index: 0 },
    });
    await wait(() => f.snapshot().messages.some((m) => m.text === "公开进度"));
    const outcome = send("runtime/thread_waiting", { attempt_id: "wait" });
    await wait(() =>
      f
        .snapshot()
        .messages.some((m) => m.text === "公开进度" && m.streaming === false),
    );
    assert.equal(
      f.snapshot().messages.filter((m) => m.kind === "tool").length,
      0,
    );
    f.durable.push({ ...outcome, sequence: 1 });
    const rejection = {
      ...reply("wait-rejected", 2),
      topic: "runtime/response_protocol_error",
      payload: {
        session_id: "owned",
        root_turn_id: "root",
        thread_id: "execution",
        attempt_id: "retry",
        response_state: "invalid_wait",
        reason: "原始等待拒绝原因",
      },
    };
    f.durable.push(rejection);
    await f.feed.sync();
    await wait(() =>
      f.snapshot().messages.some((m) => m.text === "原始等待拒绝原因"),
    );
    assert.equal(
      f.snapshot().messages.filter((m) => m.kind === "tool").length,
      0,
    );
    assert.equal(
      f.snapshot().messages.find((m) => m.kind === "error")!.publicationKey,
      undefined,
    );
    assert.equal(
      f.snapshot().messages.find((m) => m.kind === "error")!.threadId,
      "execution",
    );
    assert.equal(
      f.snapshot().messages.filter((m) => m.text === "公开进度").length,
      1,
    );
  } finally {
    await f.close();
  }
});

test("最后一次读取完成的微任务边界收到hint仍会再读，不丢尾部变更", async () => {
  const f = await fixture();
  try {
    await f.feed.sync();
    await Promise.resolve();
    // Keep real authorization/history/WS handling. Only control when the next
    // committed-change hint reaches the production single-flight drain.
    const controlled = f.feed as unknown as {
      synchronizeOnce(): Promise<void>;
    };
    const read = controlled.synchronizeOnce.bind(f.feed);
    let passes = 0;
    controlled.synchronizeOnce = async () => {
      await read();
      passes++;
      if (passes === 1)
        queueMicrotask(() =>
          queueMicrotask(() => {
            f.durable.push(reply("tail-commit", 1));
            void f.feed.sync();
          }),
        );
    };
    const initial = f.requests.filter((path) =>
      path.includes("/events"),
    ).length;
    await f.feed.sync();
    await wait(() =>
      f.snapshot().messages.some((message) => message.text === "tail-commit"),
    );
    assert.equal(passes, 2);
    assert.equal(
      f.requests.filter((path) => path.includes("/events")).length,
      initial + 2,
    );
    assert.ok(f.accepted.includes("tail-commit"));
  } finally {
    await f.close();
  }
});

test("读取期间的变更hint合并后再读一次，不漏晚到提交，也不并发扫描", async () => {
  const f = await fixture();
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    f.gate(async () => {
      started = true;
      await held;
    });
    const before = f.requests.length;
    const first = f.feed.sync();
    await wait(() => started);
    f.durable.push(reply("late-result", 1));
    const second = f.feed.sync(),
      third = f.feed.sync();
    assert.equal(f.requests.length, before + 1);
    release();
    await Promise.all([first, second, third]);
    await wait(() =>
      f.snapshot().messages.some((message) => message.text === "late-result"),
    );
    assert.equal(f.requests.length, before + 2);
  } finally {
    await f.close();
  }
});

test("Session移除时丢弃在途历史与WS结果，后续不会重连旧Session", async () => {
  const f = await fixture();
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    f.durable.push(reply("removed-result", 1));
    f.gate(async () => {
      started = true;
      await held;
    });
    const pending = f.feed.sync();
    await wait(() => started);
    f.sessions([]);
    for (const ws of f.sockets.clients)
      ws.send(JSON.stringify(reply("removed-websocket", 2)));
    const removed = f.feed.sync();
    release();
    await Promise.all([pending, removed]);
    await wait(() => f.sockets.clients.size === 0);
    assert.ok(!f.accepted.includes("removed-result"));
    assert.ok(!f.accepted.includes("removed-websocket"));
    const requests = f.requests.length;
    await pause(2100);
    assert.equal(f.requests.length, requests);
  } finally {
    await f.close();
  }
});

test("健康Feed在撤权hint后关闭，关闭后的在途请求不再发布", async () => {
  const f = await fixture();
  try {
    f.authorize(false);
    await f.feed.sync();
    await wait(() => f.failed() && f.sockets.clients.size === 0);
    const requests = f.requests.length;
    await f.feed.sync();
    assert.equal(f.requests.length, requests);
  } finally {
    await f.close();
  }
});

test("IO 序列缺口只从完整快照恢复，重复增量与 WS 后缀不能冒充正文", async () => {
  const f = await fixture();
  const draft = {
    type: "output.started",
    snapshot: true,
    output_id: "io_text_value",
    session_id: "owned",
    root_turn_id: "root",
    thread_id: "thread",
    activation_id: "value",
    model_attempt_id: "value",
    model_output_visibility: "public",
    timestamp: "2026-10-02T13:00:00Z",
    delta_seq: 5,
    text: "完整前缀",
  };
  try {
    f.ioSend(draft);
    await wait(() => f.snapshot().messages.some((m) => m.text === draft.text));
    f.ioSend({
      ...draft,
      type: "output.delta",
      snapshot: false,
      delta_seq: 6,
      text: "＋增量",
    });
    f.ioSend({
      ...draft,
      type: "output.delta",
      snapshot: false,
      delta_seq: 6,
      text: "重复不应出现",
    });
    await wait(() =>
      f.snapshot().messages.some((m) => m.text === "完整前缀＋增量"),
    );
    const opened = f.ioOpened();
    f.ioSend({
      ...draft,
      type: "output.delta",
      snapshot: false,
      delta_seq: 8,
      text: "缺失前缀的后缀",
    });
    await wait(() => f.ioOpened() > opened && f.snapshot().connected);
    f.ioSend({ ...draft, delta_seq: 8, text: "完整恢复前缀" });
    await wait(() =>
      f.snapshot().messages.some((m) => m.text === "完整恢复前缀"),
    );
    for (const ws of f.sockets.clients)
      ws.send(
        JSON.stringify({
          id: "ws-suffix",
          topic: "runtime/model_stream",
          timestamp: draft.timestamp,
          payload: {
            session_id: "owned",
            attempt_id: "value",
            activation_id: "value",
            root_turn_id: "root",
            stream: { kind: "text_delta", text: "WS 后缀不应出现" },
          },
        }),
      );
    await pause(80);
    assert.deepEqual(
      f
        .snapshot()
        .messages.filter((m) => m.kind !== "tool")
        .map((m) => m.text),
      ["完整恢复前缀"],
    );
  } finally {
    await f.close();
  }
});

test("原生消息阶段更正使用同一 IO 完整前缀，提交后晚到快照不得覆盖正文", async () => {
  const f = await fixture();
  const draft = {
    type: "output.started",
    snapshot: true,
    output_id: "io_text_native",
    session_id: "owned",
    root_turn_id: "root",
    thread_id: "thread",
    activation_id: "native",
    model_attempt_id: "native",
    model_output_visibility: "public",
    timestamp: "2026-10-20T00:00:00Z",
    delta_seq: 1,
    text: "暂定正文",
  };
  try {
    f.ioSend(draft);
    await wait(() => f.snapshot().messages.some((m) => m.text === draft.text));
    f.ioSend({
      ...draft,
      type: "output.delta",
      operation: "text.replace",
      delta_seq: 2,
      text: "",
    });
    await wait(() => !f.snapshot().messages.some((m) => m.text === draft.text));
    f.ioSend({
      ...draft,
      type: "output.delta",
      operation: "text.append",
      snapshot: false,
      delta_seq: 3,
      text: "真正正文",
    });
    await wait(() => f.snapshot().messages.some((m) => m.text === "真正正文"));
    const committed = {
      ...reply("native-result", 1),
      payload: {
        session_id: "owned",
        root_turn_id: "root",
        activation_id: "native",
        model_attempt_id: "native",
        text: "真正正文",
      },
    };
    f.durable.push(committed);
    await f.feed.sync();
    await wait(() =>
      f.snapshot().messages.some((m) => m.text === "真正正文" && !m.streaming),
    );
    f.ioSend({
      ...draft,
      type: "output.delta",
      delta_seq: 4,
      text: "过期更正",
    });
    await pause(80);
    assert.deepEqual(
      f
        .snapshot()
        .messages.filter((m) => m.kind !== "tool")
        .map((m) => m.text),
      ["真正正文"],
    );
  } finally {
    await f.close();
  }
});

test("ConversationFeed evicts aborted and durably-completed IO drafts so streams survive past 64 outputs", async () => {
  const f = await fixture();
  try {
    for (let i = 1; i <= 70; i++) {
      const rootId = `root_${i}`;
      const outputId = `io_text_turn_${i}`;
      const base = {
        output_id: outputId,
        session_id: "owned",
        root_turn_id: rootId,
        thread_id: "thread",
        activation_id: `act_${i}`,
        model_attempt_id: `att_${i}`,
        model_output_visibility: "public",
        timestamp: "2026-10-20T00:00:00Z",
      };
      f.ioSend({
        ...base,
        type: "output.started",
        delta_seq: 0,
        text: "",
      });
      f.ioSend({
        ...base,
        type: "output.delta",
        delta_seq: 1,
        text: `turn-${i}`,
      });
      if (i % 2 === 0) {
        f.ioSend({
          ...base,
          type: "output.aborted",
          delta_seq: 2,
          text: "",
        });
      } else {
        f.durable.push({
          ...reply(`reply_${i}`, i),
          payload: {
            session_id: "owned",
            root_turn_id: rootId,
            activation_id: `act_${i}`,
            model_attempt_id: `att_${i}`,
            text: `turn-${i}`,
          },
        });
        await f.feed.sync();
      }
    }
    await wait(() => f.snapshot().messages.some((m) => m.text === "turn-70"));
    assert.equal(f.snapshot().connected, true);
  } finally {
    await f.close();
  }
});
