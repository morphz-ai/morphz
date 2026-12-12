import test from "node:test";
import assert from "node:assert/strict";
import { internalModelOutput } from "../packages/core/src/model-publication.js";
import {
  contextUsageFromEvent,
  latestContextUsage,
} from "../packages/core/src/session-context-budget.js";
import {
  LiveConversationProjection,
  sessionIoDraftSchema,
  type StreamEvent,
} from "../packages/core/src/live-conversation.js";
let sequence = 0;
function event(topic: string, payload: Record<string, unknown>): StreamEvent {
  return {
    id: `event-${++sequence}`,
    timestamp: `2026-09-09T00:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
    topic,
    payload,
  };
}
function projection() {
  return new LiveConversationProjection((e) => ({
    projectId: "p",
    conversationId: "c",
    artifactId: null,
    inputId:
      typeof e.payload.root_turn_id === "string"
        ? `input:${e.payload.root_turn_id}`
        : null,
    rootId:
      typeof e.payload.root_turn_id === "string"
        ? e.payload.root_turn_id
        : null,
  }));
}
test("上下文用量只保留数值元数据；按会话和模型取最新值，乱序不会回退", () => {
  const p = projection();
  const measurement = (
    sequence: number,
    tokens: number,
    model = "model-a",
  ) => ({
    ...event("runtime/model_attempt_state", {
      context_id: "context",
      session_id: "owned",
      context_token_budget: { model },
      pressure: {
        token_scope: "full-work-prompt",
        estimated_tokens: tokens,
        token_model: model,
        token_accuracy: "heuristic-estimate",
      },
      detail: "private request body",
    }),
    timestamp: "2026-10-28T01:00:00Z",
    sequence,
  });
  p.consume(measurement(10, 800));
  p.consume(measurement(9, 200));
  p.consume(measurement(11, 900, "model-b"));
  const scope = { contextId: "context", sessionId: "owned", model: "model-a" };
  assert.equal(
    latestContextUsage(p.latestContextUsages(), scope)?.inputTokens,
    800,
  );
  assert.equal(p.latestContextUsages().length, 2);
  assert.equal(
    latestContextUsage(p.latestContextUsages(), {
      ...scope,
      sessionId: "foreign",
    }),
    null,
  );
  assert.equal(
    latestContextUsage(p.latestContextUsages(), { ...scope, model: "model-b" })
      ?.inputTokens,
    900,
  );
  assert.doesNotMatch(
    JSON.stringify(p.latestContextUsages()),
    /private request body|detail/,
  );
  p.reconnect();
  assert.equal(
    latestContextUsage(p.latestContextUsages(), scope)?.inputTokens,
    800,
  );
  const valid = measurement(12, 1000);
  const pressure = {
    token_scope: "full-work-prompt",
    estimated_tokens: 1000,
    token_model: "model-a",
    token_accuracy: "heuristic-estimate",
  };
  assert.equal(contextUsageFromEvent({ ...valid, topic: "chat/reply" }), null);
  assert.equal(
    contextUsageFromEvent({
      ...valid,
      payload: {
        ...valid.payload,
        pressure: { ...pressure, estimated_tokens: -1 },
      },
    }),
    null,
  );
  assert.equal(
    contextUsageFromEvent({
      ...valid,
      payload: {
        ...valid.payload,
        pressure: { ...pressure, token_scope: "tool-result" },
      },
    }),
    null,
  );
});

test("模型阶段按同一输入的持久序号更新；终态、取消和断线清除，隐藏内容不成为回复", () => {
  const p = projection();
  const phase = (sequence: number, state: string, terminal = false) => ({
    ...event("runtime/model_attempt_state", {
      attempt_id: "model-a",
      activation_id: "activation-a",
      root_turn_id: "a",
      thread_id: "thread-a",
      state,
      terminal,
      text: "private reasoning must not appear",
      detail: "request snapshot must not appear",
    }),
    sequence,
    timestamp: `2026-10-21T00:00:${String(sequence).padStart(2, "0")}Z`,
  });
  p.consume(phase(1, "queued"));
  p.consume(phase(2, "reasoning"));
  p.consume(phase(1, "queued"));
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.inputId, "input:a");
  assert.equal(p.snapshot()[0]!.modelActivity, "reasoning");
  assert.equal(p.snapshot()[0]!.kind, "progress");
  assert.equal(p.snapshot()[0]!.text, "");
  assert.doesNotMatch(
    JSON.stringify(p.snapshot()),
    /private reasoning|request snapshot/,
  );
  p.consume(phase(3, "completed", true));
  p.consume(phase(2, "reasoning"));
  assert.deepEqual(p.snapshot(), []);
  p.consume(phase(4, "streaming"));
  p.reconnect();
  assert.deepEqual(p.snapshot(), []);
  p.consume(phase(5, "reasoning"));
  p.consume({
    ...event("chat/reply", {
      root_turn_id: "a",
      thread_id: "thread-a",
      text: "真正回答",
    }),
    sequence: 6,
    timestamp: "2026-10-21T00:00:06Z",
  });
  p.consume(phase(5, "reasoning"));
  assert.deepEqual(
    p.snapshot().map((m) => m.text),
    ["真正回答"],
  );
  p.consume(phase(7, "reasoning"));
  p.consume(event("runtime/thread_cancelled", { root_turn_id: "a" }));
  p.consume(phase(8, "reasoning"));
  assert(!p.snapshot().some((m) => m.modelActivity));
});

test("未知状态、内部推理和无输入来源不能生成思考反馈", () => {
  const p = projection();
  for (const payload of [
    { root_turn_id: "a", state: "invented", terminal: false },
    { state: "reasoning", terminal: false },
    {
      root_turn_id: "a",
      state: "reasoning",
      terminal: false,
      model_output_visibility: "internal",
    },
  ])
    p.consume(event("runtime/model_attempt_state", payload));
  assert(!p.snapshot().some((m) => m.modelActivity));
});

test("IO 完整草稿恢复不依赖 started，迟到开始与终态不会重置或复活正文", () => {
  const p = projection();
  const draft = sessionIoDraftSchema.parse({
    type: "output.started",
    snapshot: true,
    output_id: "io_text_a",
    session_id: "s",
    root_turn_id: "a",
    thread_id: "t",
    activation_id: "a",
    model_attempt_id: "a",
    model_output_visibility: "public",
    timestamp: "2026-09-09T00:00:00Z",
    delta_seq: 5,
    text: "已生成的完整前缀",
  });
  p.consumeIoDraft(draft, draft.text);
  assert.equal(p.snapshot()[0]!.text, draft.text);
  assert.equal(p.snapshot()[0]!.streaming, true);
  p.consume(
    event("runtime/model_stream", {
      attempt_id: "a",
      activation_id: "a",
      root_turn_id: "a",
      stream: { kind: "started" },
    }),
  );
  assert.equal(p.snapshot()[0]!.text, draft.text);
  p.consume(
    event("chat/reply", {
      attempt_id: "a",
      activation_id: "a",
      root_turn_id: "a",
      text: "最终正文",
    }),
  );
  p.consumeIoDraft({ ...draft, delta_seq: 9 }, "迟到草稿");
  assert.deepEqual(
    p.snapshot().map((m) => m.text),
    ["最终正文"],
  );
});

test("Runtime-proven parent draft keeps physical child identity and settles once in either replay order", () => {
  const draft = sessionIoDraftSchema.parse({
    type: "output.started",
    output_id: "projected",
    session_id: "s",
    root_turn_id: "parent-root",
    thread_id: "parent-thread",
    activation_id: "parent",
    model_attempt_id: "physical-child",
    publication_key: "infer_reply_physical-child",
    model_output_visibility: "public",
    timestamp: "2026-10-19T12:00:00Z",
    delta_seq: 3,
    text: "确定的正文",
    result_source: {
      plan_execution_id: "plan",
      effect_sequence: 2,
      path: ["answer"],
    },
  });
  for (const finalFirst of [false, true]) {
    const p = projection();
    const final = event("chat/reply", {
      attempt_id: "parent",
      publication_key: "infer_reply_physical-child",
      activation_id: "parent",
      root_turn_id: "parent-root",
      text: "确定的正文",
      result_source: draft.result_source,
    });
    if (finalFirst) p.consume(final);
    p.consumeIoDraft(draft, draft.text);
    if (!finalFirst) {
      assert.equal(p.snapshot().length, 1);
      assert.equal(p.snapshot()[0]!.modelAttemptId, "physical-child");
      assert.equal(
        p.snapshot()[0]!.publicationKey,
        "infer_reply_physical-child",
      );
      assert.equal(p.snapshot()[0]!.resultSource?.path?.[0], "answer");
      p.reconnect();
      p.consumeIoDraft(draft, draft.text);
      p.consume(final);
    }
    p.consume(
      event("runtime/model_public_output", {
        attempt_id: "physical-child",
        model_attempt_id: "physical-child",
        publication_key: "infer_reply_physical-child",
        activation_id: "parent",
        root_turn_id: "parent-root",
        text: "late prefix",
        first_visible_at: draft.timestamp,
        complete: true,
      }),
    );
    p.consumeIoDraft(draft, "late prefix");
    assert.deepEqual(
      p.snapshot().map((m) => m.text),
      ["确定的正文"],
    );
  }
});

test("IO infer 草稿保持真实类型来源，已接纳值不被迟到快照覆盖", () => {
  const p = projection();
  const source = { plan_execution_id: "plan", effect_sequence: 1 };
  const draft = sessionIoDraftSchema.parse({
    type: "output.started",
    snapshot: true,
    output_id: "io_text_child",
    session_id: "s",
    root_turn_id: "infer",
    thread_id: "child",
    activation_id: "child",
    model_attempt_id: "model",
    model_output_visibility: "internal",
    inference_source: source,
    timestamp: "2026-09-09T00:00:00Z",
    delta_seq: 7,
    text: '{"reply":"前缀',
  });
  p.consumeIoDraft(draft, draft.text);
  assert.equal(p.snapshot()[0]!.kind, "evaluation");
  assert.deepEqual(p.snapshot()[0]!.evaluation?.source, source);
  assert.equal(p.snapshot()[0]!.streaming, true);
  p.consume(
    event("runtime/inference_value", {
      activation_id: "child",
      model_attempt_id: "model",
      root_turn_id: "infer",
      model_output_visibility: "internal",
      inference_source: source,
      validation: "accepted",
      value: { reply: "完成" },
      text: '{"reply":"完成"}',
    }),
  );
  const before = p.snapshot();
  p.consumeIoDraft(draft, "迟到快照");
  assert.deepEqual(p.snapshot(), before);
});
test("internal infer JSON and prose stay out of publications; public JSON remains valid user content", () => {
  const p = projection();
  for (const text of [
    '{"execute":false,"reply":"内部值"}',
    "内部创作草稿",
    "内部检查结果",
  ])
    for (const topic of [
      "runtime/model_stream",
      "runtime/model_public_output",
      "chat/progress",
    ])
      p.consume(
        event(topic, {
          model_output_visibility: "internal",
          attempt_id: "opaque-child",
          root_turn_id: "opaque-root",
          first_visible_at: "2026-10-16T00:00:00Z",
          text,
          stream: { kind: "text_delta", text },
        }),
      );
  assert.deepEqual(p.snapshot(), []);
  p.consume(
    event("chat/reply", {
      attempt_id: "outer",
      root_turn_id: "real-input",
      text: '{"requested":"public JSON"}',
    }),
  );
  assert.equal(p.snapshot()[0]!.text, '{"requested":"public JSON"}');
  assert.equal(
    internalModelOutput(
      { topic: "runtime/model_public_output", payload: {} },
      { topic: "chat/infer_request" },
    ),
    true,
  );
  assert.equal(
    internalModelOutput(
      { topic: "runtime/model_public_output", payload: {} },
      { topic: "chat/user_message" },
    ),
    false,
  );
});
function delta(
  p: LiveConversationProjection,
  id: string,
  stream: Record<string, unknown>,
  activation = id,
) {
  p.consume(
    event("runtime/model_stream", {
      attempt_id: id,
      activation_id: activation,
      root_turn_id: id,
      stream,
    }),
  );
}
test("真实增量在终结前可见，持久回复替换草稿，迟到增量不复活", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", { kind: "text_delta", text: "正在" });
  assert.equal(p.snapshot()[0]!.text, "正在");
  assert.equal(p.snapshot()[0]!.streaming, true);
  delta(p, "a", { kind: "text_delta", text: "生成" });
  assert.equal(p.snapshot()[0]!.text, "正在生成");
  const reply = event("chat/reply", {
    attempt_id: "a",
    root_turn_id: "a",
    text: "完整回复",
  });
  p.consume(reply);
  p.consume(reply);
  delta(p, "a", { kind: "started" });
  delta(p, "a", { kind: "text_delta", text: "迟到" });
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.text, "完整回复");
});

test("Session IO 终态与快照一致：失败说明可见、清除流式草稿且迟到增量不复活", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", { kind: "text_delta", text: "未完成的正文" });
  p.consume({
    ...event("session/io_state", {
      attempt_id: "a",
      root_turn_id: "a",
      terminal_kind: "failed",
      text: "结构化输出未完成，请检查结果",
    }),
    sequence: 471,
  });
  delta(p, "a", { kind: "text_delta", text: "迟到文本" });
  const messages = p.snapshot();
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.kind, "error");
  assert.equal(messages[0]!.text, "结构化输出未完成，请检查结果");
  assert.equal((messages[0] as { sequence?: number }).sequence, 471);
});

test("单次模型流失败不是任务最终失败；诊断不生成正文，持久恢复状态仍可见", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", {
    kind: "failed",
    message: '{"error":{"code":"request_timeout"}}',
  });
  p.consume(
    event("runtime/model_attempt_state", {
      attempt_id: "a",
      root_turn_id: "a",
      state: "failed",
      terminal: true,
      detail: "底层错误 JSON",
    }),
  );
  assert.deepEqual(p.snapshot(), []);
  p.consume(
    event("chat/progress", {
      attempt_id: "a",
      root_turn_id: "a",
      thread_id: "thread-a",
      disposition: "provider_wait",
      runtime_failure_kind: "transient_network",
      text: "等待模型服务恢复",
    }),
  );
  assert.equal(p.snapshot()[0]!.kind, "progress");
  assert.equal(typeof p.snapshot()[0]!.providerRecovery?.startedAt, "string");
  p.reconnect();
  assert.equal(p.snapshot()[0]!.text, "等待模型服务恢复");
  delta(p, "a", { kind: "text_delta", text: "迟到诊断" });
  assert.equal(p.snapshot().length, 1);
});

test("Runtime 恢复回执是可重连的状态证明，不伪造回复或工具，伪造回执不能清除等待", () => {
  const p = projection();
  p.consume(
    event("chat/progress", {
      root_turn_id: "a",
      disposition: "provider_wait",
      runtime_failure_kind: "authentication",
      text: "等待模型服务恢复",
    }),
  );
  const resumed = {
    ...event("runtime/provider_recovered", {
      root_turn_id: "a",
      thread_id: "thread-a",
      dependency_id: "dependency-a",
      recovery_event_id: "resource-available-a",
      runtime_force_evaluation: true,
    }),
    actor: "Runtime-ProviderRecovery",
    type: "tool_output",
  };
  p.consume({ ...resumed, id: "forged", actor: "Model" });
  assert.equal(p.snapshot().length, 1);
  p.consume(resumed);
  assert.equal(p.snapshot().length, 2);
  const state = p.snapshot().find((message) => message.id === resumed.id)!;
  assert.equal(state.kind, "progress");
  assert.equal(state.text, "");
  assert.equal(state.providerRecovery?.phase, "resumed");
  assert.equal(state.inputId, "input:a");
  p.reconnect();
  assert.equal(
    p.snapshot().find((message) => message.id === resumed.id)?.providerRecovery
      ?.phase,
    "resumed",
  );
});

test("中断的已显示正文保留为未完成内容；最后的真实失败仍显示，其他输入不被改写", () => {
  const p = projection();
  for (const id of ["a", "b"]) {
    delta(p, id, { kind: "started" });
    delta(p, id, { kind: "text_delta", text: `${id} 已显示正文` });
  }
  delta(p, "a", { kind: "failed", message: "底层错误 JSON" });
  const failed = p.snapshot().find((m) => m.publicationKey === "a")!;
  assert.equal(failed.kind, "reply");
  assert.equal(failed.text, "a 已显示正文");
  assert.equal(failed.incomplete, true);
  assert.equal(failed.streaming, false);
  assert.equal(
    p.snapshot().find((m) => m.publicationKey === "b")!.streaming,
    true,
  );
  p.consume(
    event("chat/runtime_error", {
      attempt_id: "a",
      root_turn_id: "a",
      text: "请求最终终止，请检查模型配置。",
    }),
  );
  assert.equal(
    p.snapshot().find((m) => m.publicationKey === "a")!.kind,
    "error",
  );
  assert.equal(
    p.snapshot().find((m) => m.publicationKey === "a")!.text,
    "请求最终终止，请检查模型配置。",
  );
  assert.equal(
    p.snapshot().find((m) => m.publicationKey === "b")!.text,
    "b 已显示正文",
  );
});

test("工具调用及最终发布间正文始终可见，最终回执只替换同一次流式输出", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", { kind: "text_delta", text: "我先核对原文。" });
  const visible = p.snapshot()[0]!;
  for (const topic of [
    "chat/assistant_call",
    "runtime/tool_calls_selected",
    "chat/progress",
  ]) {
    p.consume(
      event(topic, { attempt_id: "a", activation_id: "a", text: "正在核对" }),
    );
    assert.ok(
      p.snapshot().some((m) => m.id === visible.id && m.text === visible.text),
    );
  }
  p.consume(
    event("chat/reply", {
      attempt_id: "a",
      root_turn_id: "a",
      text: "我先核对原文。已经核对完成。",
    }),
  );
  assert.equal(p.snapshot().filter((m) => m.kind === "reply").length, 1);
  assert.equal(
    p.snapshot().find((m) => m.kind === "reply")!.text,
    "我先核对原文。已经核对完成。",
  );
});

test("断线保留读到的前缀，但不拼接缺失前缀的后缀；最终正文原位替换", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", { kind: "text_delta", text: "读到这里" });
  p.reconnect();
  assert.equal(p.snapshot()[0]!.text, "读到这里");
  assert.equal(p.snapshot()[0]!.streaming, false);
  delta(p, "a", { kind: "text_delta", text: "中间未知的后缀" });
  assert.equal(p.snapshot()[0]!.text, "读到这里");
  p.consume(
    event("chat/reply", {
      attempt_id: "a",
      text: "读到这里，以及完整的最后一段。",
    }),
  );
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.text, "读到这里，以及完整的最后一段。");
});
test("并发同 activation 的 attempt 分别终结；重连不拼接丢失前缀", () => {
  const p = projection();
  for (const id of ["a", "b"]) {
    delta(p, id, { kind: "started" }, "shared");
    delta(p, id, { kind: "text_delta", text: id }, "shared");
  }
  p.consume(
    event("chat/reply", {
      attempt_id: "a",
      activation_id: "shared",
      text: "A",
    }),
  );
  assert.ok(p.snapshot().some((m) => m.id === "stream:b"));
  p.reconnect();
  delta(p, "b", { kind: "text_delta", text: "不完整后缀" }, "shared");
  assert.ok(!p.snapshot().some((m) => m.text.includes("后缀")));
});
test("工具参数生成不是执行成功，持久调用和回执去重并保留丰富参数", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", {
    kind: "tool_call_started",
    index: 0,
    id: "call",
    name: "exec",
  });
  delta(p, "a", {
    kind: "tool_arguments_delta",
    index: 0,
    delta: '{"command":"ls"}',
  });
  delta(p, "a", { kind: "tool_call_completed", index: 0 });
  assert.equal(p.snapshot()[0]!.tool!.status, "pending");
  p.consume(
    event("chat/assistant_call", {
      attempt_id: "a",
      tool_calls: [
        {
          id: "call",
          function: { name: "exec", arguments: '{"command":"ls"}' },
        },
      ],
    }),
  );
  p.consume(
    event("runtime/tool_calls_selected", {
      attempt_id: "a",
      calls: [
        { id: "call", name: "exec", arguments: '{"comm', truncated: true },
      ],
    }),
  );
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.tool!.status, "running");
  assert.equal(p.snapshot()[0]!.tool!.arguments, '{"command":"ls"}');
  p.consume({
    ...event("custom/output", {
      tool_call_id: "call",
      tool_name: "exec",
      tool_status: "failed",
      text: "失败详情",
    }),
    type: "tool_output",
  });
  assert.equal(p.snapshot()[0]!.tool!.status, "failed");
  assert.equal(p.snapshot()[0]!.tool!.result, "失败详情");
});
test("后台工具启动回执仍显示运行，终结回到原调用", () => {
  const p = projection();
  p.consume(
    event("chat/tool_output", {
      tool_call_id: "call",
      tool_name: "exec",
      execution: "background",
      task_id: "job",
      task_status: "running",
      tool_status: "success",
    }),
  );
  assert.equal(p.snapshot()[0]!.tool!.status, "running");
  p.consume(
    event("chat/tool_output", {
      tool_call_id: "call:background",
      tool_name: "exec/background",
      task_id: "job",
      task_status: "succeeded",
      text: "done",
    }),
  );
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.tool!.status, "succeeded");
});
test("取消 tombstone 拒绝迟到 started；不展示推理和模型请求", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", { kind: "reasoning_summary_delta", text: "hidden" });
  p.consume(event("runtime/model_request_snapshot", { text: "secret" }));
  assert.deepEqual(p.snapshot(), []);
  p.consume(event("chat/cancelled", { activation_id: "a" }));
  delta(p, "new", { kind: "started" }, "a");
  delta(p, "new", { kind: "text_delta", text: "late" }, "a");
  assert.deepEqual(p.snapshot(), []);
});

test("公开流快照跨刷新恢复半段回复，取消与快照乱序不改变原来源", () => {
  const snapshot = event("runtime/model_public_output", {
    attempt_id: "a",
    activation_id: "act",
    root_turn_id: "root",
    text: "已显示的半段原文",
    first_visible_at: "2026-09-09T00:00:01.000Z",
    complete: false,
    truncated: false,
  });
  const cancelled = event("runtime/thread_cancelled", {
    root_turn_id: "root",
    terminal_kind: "cancelled",
  });
  for (const events of [
    [snapshot, cancelled],
    [cancelled, snapshot],
  ]) {
    const p = projection();
    for (const e of events) p.consume(e);
    p.consume(snapshot);
    delta(p, "a", { kind: "started" }, "act");
    delta(p, "a", { kind: "text_delta", text: "迟到" }, "act");
    assert.equal(p.snapshot().length, 1);
    assert.deepEqual(p.snapshot()[0], {
      id: "stream:a",
      projectId: "p",
      conversationId: "c",
      artifactId: null,
      inputId: "input:root",
      rootId: "root",
      publicationKey: "a",
      createdAt: snapshot.payload.first_visible_at,
      text: "已显示的半段原文",
      kind: "reply",
      streaming: false,
      incomplete: true,
      truncated: false,
    });
  }
});

test("公开流快照原位接替直播；完整发布优先于快照，无重复或时间跳动", () => {
  const p = projection();
  delta(p, "a", { kind: "started" });
  delta(p, "a", { kind: "text_delta", text: "公开前缀" });
  const visible = p.snapshot()[0]!;
  const snapshot = event("runtime/model_public_output", {
    attempt_id: "a",
    root_turn_id: "a",
    text: "公开前缀",
    first_visible_at: visible.createdAt,
    complete: true,
  });
  p.consume(snapshot);
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.id, visible.id);
  assert.equal(p.snapshot()[0]!.createdAt, visible.createdAt);
  assert.equal(p.snapshot()[0]!.incomplete, false);
  const reply = event("chat/reply", {
    attempt_id: "a",
    root_turn_id: "a",
    text: "公开前缀和正式结果",
  });
  p.consume(reply);
  const replay = projection();
  replay.consume(reply);
  replay.consume(snapshot);
  assert.deepEqual(p.snapshot(), replay.snapshot());
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.incomplete, undefined);
});

test("同一根多个尝试不互相覆盖；截断标记明确，取消不影响另一根", () => {
  const p = projection();
  for (const [id, root] of [
    ["a", "root"],
    ["b", "root"],
    ["c", "other"],
  ])
    p.consume(
      event("runtime/model_public_output", {
        attempt_id: id,
        root_turn_id: root,
        text: id,
        first_visible_at: "2026-09-09T00:00:01.000Z",
        complete: true,
        truncated: id === "b",
      }),
    );
  p.consume(event("runtime/thread_cancelled", { root_turn_id: "root" }));
  assert.equal(p.snapshot().length, 3);
  assert.ok(
    p
      .snapshot()
      .filter((m) => m.rootId === "root")
      .every((m) => m.incomplete),
  );
  assert.equal(
    p.snapshot().find((m) => m.publicationKey === "b")!.truncated,
    true,
  );
  assert.equal(
    p.snapshot().find((m) => m.publicationKey === "c")!.incomplete,
    false,
  );
});

test("先收到根取消时，未知尝试的迟到流不能复活", () => {
  const p = projection();
  p.consume(event("runtime/thread_cancelled", { root_turn_id: "a" }));
  delta(p, "a", { kind: "started" }, "unseen-activation");
  delta(p, "a", { kind: "text_delta", text: "不可复活" }, "unseen-activation");
  assert.deepEqual(p.snapshot(), []);
});

test("静默与等待是响应控制，不生成普通工具卡片；等待回执终结对应流", () => {
  for (const mode of ["wait", "silent"]) {
    const p = projection();
    delta(p, "control", { kind: "started" });
    delta(p, "control", { kind: "text_delta", text: "已经显示的进度" });
    delta(p, "control", {
      kind: "tool_call_started",
      index: 0,
      id: "control-call",
      name: "no_reply",
    });
    delta(p, "control", {
      kind: "tool_arguments_delta",
      index: 0,
      delta: JSON.stringify({ mode, wait_secs: 60 }),
    });
    delta(p, "control", { kind: "tool_call_completed", index: 0 });
    assert.equal(p.snapshot().filter((m) => m.kind === "tool").length, 0);
    assert.equal(p.snapshot()[0]!.streaming, true);
    p.consume(
      event(mode === "wait" ? "runtime/thread_waiting" : "chat/no_reply", {
        attempt_id: "control",
        activation_id: "control",
        thread_id: "execution",
        root_turn_id: "control",
        tool_calls: [
          {
            id: "control-call",
            function: { name: "no_reply", arguments: JSON.stringify({ mode }) },
          },
        ],
      }),
    );
    delta(p, "control", { kind: "started" });
    delta(p, "control", { kind: "text_delta", text: "迟到" });
    assert.equal(p.snapshot().length, 1);
    assert.equal(p.snapshot()[0]!.text, "已经显示的进度");
    assert.equal(p.snapshot()[0]!.streaming, false);
  }
});

test("同一执行连续八次等待不堆积卡片，真正的工具仍按回执更新", () => {
  const p = projection();
  delta(p, "read", { kind: "started" });
  delta(p, "read", {
    kind: "tool_call_started",
    index: 0,
    id: "real-read",
    name: "read",
  });
  delta(p, "read", { kind: "tool_call_completed", index: 0 });
  for (let index = 0; index < 8; index++) {
    const id = `wait-${index}`;
    delta(p, id, { kind: "started" });
    delta(p, id, {
      kind: "tool_call_started",
      index: 0,
      id: `${id}-call`,
      name: "no_reply",
    });
    delta(p, id, { kind: "tool_call_completed", index: 0 });
    p.consume(event("runtime/thread_waiting", { attempt_id: id }));
  }
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.tool!.name, "read");
  assert.equal(p.snapshot()[0]!.tool!.status, "pending");
  p.consume(
    event("chat/tool_output", {
      tool_call_id: "real-read",
      tool_name: "read",
      tool_status: "failed",
      text: "原始读取失败",
    }),
  );
  assert.equal(p.snapshot().length, 1);
  assert.equal(p.snapshot()[0]!.tool!.status, "failed");
  assert.equal(p.snapshot()[0]!.tool!.result, "原始读取失败");
});

test("等待回执按真实模型尝试绑定，断线及乱序不复活控制或串到并发尝试", () => {
  const outcome = event("runtime/thread_waiting", {
    attempt_id: "activation",
    activation_id: "activation",
    model_attempt_id: "retry",
    thread_id: "execution",
    root_turn_id: "root",
  });
  for (const reconnect of [false, true]) {
    const p = projection();
    for (const id of ["retry", "other"]) {
      delta(p, id, { kind: "started" }, "activation");
      delta(p, id, { kind: "text_delta", text: id }, "activation");
    }
    if (reconnect) p.reconnect();
    p.consume(outcome);
    delta(p, "retry", { kind: "started" }, "activation");
    delta(p, "retry", { kind: "text_delta", text: "迟到" }, "activation");
    assert.equal(
      p.snapshot().find((m) => m.id === "stream:retry")!.text,
      "retry",
    );
    assert.equal(
      p.snapshot().find((m) => m.id === "stream:retry")!.streaming,
      false,
    );
    assert.equal(
      p.snapshot().find((m) => m.id === "stream:other")!.text,
      "other",
    );
    assert.equal(
      p.snapshot().find((m) => m.id === "stream:other")!.streaming,
      !reconnect,
    );
  }
  const replay = projection();
  replay.consume(outcome);
  delta(replay, "retry", { kind: "started" }, "activation");
  delta(replay, "retry", { kind: "text_delta", text: "迟到" }, "activation");
  assert.deepEqual(replay.snapshot(), []);
});

test("持久调用中的响应控制不伪造工具；拒绝原因可见且不泄露模型快照", () => {
  const p = projection();
  for (const topic of ["runtime/tool_calls_selected", "chat/assistant_call"]) {
    const call = {
      id: "control-call",
      name: "no_reply",
      arguments: '{"mode":"wait"}',
    };
    p.consume(
      event(topic, { attempt_id: "a", calls: [call], tool_calls: [call] }),
    );
  }
  assert.deepEqual(p.snapshot(), []);
  delta(p, "a", { kind: "started" });
  // The previous durable handoff already resolved a; use the rejected retry's
  // own physical identity, just as Runtime does for protocol corrections.
  delta(p, "retry", { kind: "started" });
  delta(p, "retry", { kind: "text_delta", text: "公开进度仍应保留" });
  const rejection = event("runtime/response_protocol_error", {
    attempt_id: "retry",
    thread_id: "execution",
    root_turn_id: "root",
    response_state: "invalid_wait",
    reason: "no_reply(mode=wait) was rejected: no pending Runtime event",
    response_content_preview: "private model response",
    response_tool_calls: [
      { id: "control-call", name: "no_reply", arguments: '{"mode":"wait"}' },
    ],
  });
  p.consume(rejection);
  p.consume(rejection);
  assert.equal(p.snapshot().length, 2);
  const error = p.snapshot().find((m) => m.kind === "error")!;
  assert.equal(error.threadId, "execution");
  assert.equal(error.text, rejection.payload.reason);
  assert.equal(error.publicationKey, undefined);
  assert.equal(
    p.snapshot().find((m) => m.id === "stream:retry")!.text,
    "公开进度仍应保留",
  );
  assert.ok(!JSON.stringify(p.snapshot()).includes("private model response"));
});

test("最终回复按 Runtime 明示的物理尝试替换重试流，乱序及断线不复活，其他尝试保留", () => {
  const output = event("runtime/model_public_output", {
    attempt_id: "physical-retry",
    activation_id: "logical-attempt",
    root_turn_id: "goal-root",
    text: "实际最终正文",
    complete: true,
    first_visible_at: "2026-10-13T06:08:28.276677Z",
  });
  const reply = event("chat/reply", {
    attempt_id: "logical-attempt",
    model_attempt_id: "physical-retry",
    activation_id: "logical-attempt",
    root_turn_id: "goal-root",
    text: "实际最终正文",
  });
  for (const reverse of [false, true]) {
    const p = projection();
    for (const item of reverse ? [reply, output] : [output, reply])
      p.consume(item);
    p.reconnect();
    p.consume(output);
    assert.equal(p.snapshot().length, 1);
    assert.equal(p.snapshot()[0]!.id, reply.id);
    assert.equal(p.snapshot()[0]!.modelAttemptId, "physical-retry");
    p.consume({
      ...output,
      id: "independent-output",
      payload: { ...output.payload, attempt_id: "independent-attempt" },
    });
    assert.equal(p.snapshot().length, 2);
  }
});

test("持久进度替换同一尝试已显示的文字，Provider 等待不抹掉原前缀", () => {
  for (const waiting of [false, true]) {
    const p = projection();
    const output = event("runtime/model_public_output", {
      attempt_id: "one-attempt",
      root_turn_id: "one-root",
      text: "公开进度",
      complete: true,
      first_visible_at: "2026-10-13T05:33:32.865084Z",
    });
    const progress = event("chat/progress", {
      attempt_id: "one-attempt",
      root_turn_id: "one-root",
      text: waiting ? "正在重试" : "公开进度",
      ...(waiting ? { disposition: "provider_wait" } : {}),
    });
    p.consume(output);
    p.consume(progress);
    p.consume(output);
    assert.equal(p.snapshot().length, waiting ? 2 : 1);
    assert.equal(p.snapshot().filter((m) => m.id === progress.id).length, 1);
  }
});

test("chat/assistant_call 仅将通过 scope 与协议校验的 intent 绑定到运行中工具，并在后续事件与后台启动后保留", () => {
  const validBundle = (
    overrides: Record<string, unknown> = {},
    recordOverrides: Record<string, unknown> = {},
  ) => ({
    protocol: "on",
    scope: { execution_id: "exec-1", generation: 2 },
    records: [
      {
        kind: "intent",
        call_id: "call-1",
        effective: true,
        protocol: "on",
        scope: { execution_id: "exec-1", generation: 2 },
        value: "核对高清主图的打包路径。",
        ...recordOverrides,
      },
    ],
    ...overrides,
  });

  const p = projection();
  delta(p, "attempt-1", { kind: "started" });
  delta(p, "attempt-1", {
    kind: "tool_call_started",
    index: 0,
    id: "call-1",
    name: "exec",
  });
  delta(p, "attempt-1", {
    kind: "tool_arguments_delta",
    index: 0,
    delta:
      '{"command":"pwd","_morphz":{"intent":"未校验的原始流参数不得直接采信"}}',
  });
  // Streaming arguments alone must never populate verified intent.
  assert.equal(p.snapshot()[0]!.tool?.intent, undefined);

  p.consume({
    ...event("chat/assistant_call", {
      attempt_id: "attempt-1",
      thread_id: "exec-1",
      thread_generation: 2,
      response_annotations: "on",
      tool_calls: [
        {
          id: "call-1",
          function: { name: "exec", arguments: '{"command":"pwd"}' },
        },
      ],
      response_annotation_bundle: validBundle(),
    }),
    type: "agent_call",
  });
  assert.equal(p.snapshot()[0]!.tool?.intent, "核对高清主图的打包路径。");

  // runtime/tool_calls_selected & background execution handoff must keep the intent.
  p.consume(
    event("runtime/tool_calls_selected", {
      attempt_id: "attempt-1",
      calls: [{ id: "call-1", name: "exec", arguments: '{"command":"pwd"}' }],
    }),
  );
  assert.equal(p.snapshot()[0]!.tool?.intent, "核对高清主图的打包路径。");

  p.consume(
    event("chat/tool_output", {
      tool_call_id: "call-1",
      tool_name: "exec",
      execution: "background",
      task_id: "task-1",
      task_status: "running",
      text: "",
    }),
  );
  assert.equal(p.snapshot()[0]!.tool?.status, "running");
  assert.equal(p.snapshot()[0]!.tool?.intent, "核对高清主图的打包路径。");

  // Fail-closed guards: off protocol, wrong generation/scope, effective: false, wrong event type, or duplicate records.
  const badCases: Array<StreamEvent> = [
    event("chat/assistant_call", {
      attempt_id: "a-off",
      thread_id: "exec-1",
      thread_generation: 2,
      response_annotations: "off",
      tool_calls: [{ id: "c-off", name: "exec", arguments: "{}" }],
      response_annotation_bundle: validBundle({}, { call_id: "c-off" }),
    }),
    event("chat/assistant_call", {
      attempt_id: "a-gen",
      thread_id: "exec-1",
      thread_generation: 2,
      response_annotations: "on",
      tool_calls: [{ id: "c-gen", name: "exec", arguments: "{}" }],
      response_annotation_bundle: validBundle(
        { scope: { execution_id: "exec-1", generation: 1 } },
        { call_id: "c-gen" },
      ),
    }),
    event("chat/assistant_call", {
      attempt_id: "a-thread",
      thread_id: "exec-1",
      thread_generation: 2,
      response_annotations: "on",
      tool_calls: [{ id: "c-thread", name: "exec", arguments: "{}" }],
      response_annotation_bundle: validBundle(
        {},
        { call_id: "c-thread", scope: { execution_id: "other", generation: 2 } },
      ),
    }),
    event("chat/assistant_call", {
      attempt_id: "a-eff",
      thread_id: "exec-1",
      thread_generation: 2,
      response_annotations: "on",
      tool_calls: [{ id: "c-eff", name: "exec", arguments: "{}" }],
      response_annotation_bundle: validBundle(
        {},
        { call_id: "c-eff", effective: false },
      ),
    }),
    {
      ...event("chat/assistant_call", {
        attempt_id: "a-type",
        thread_id: "exec-1",
        thread_generation: 2,
        response_annotations: "on",
        tool_calls: [{ id: "c-type", name: "exec", arguments: "{}" }],
        response_annotation_bundle: validBundle({}, { call_id: "c-type" }),
      }),
      type: "unexpected_type",
    },
    event("chat/assistant_call", {
      attempt_id: "a-dup",
      thread_id: "exec-1",
      thread_generation: 2,
      response_annotations: "on",
      tool_calls: [{ id: "c-dup", name: "exec", arguments: "{}" }],
      response_annotation_bundle: {
        protocol: "on",
        scope: { execution_id: "exec-1", generation: 2 },
        records: [
          {
            kind: "intent",
            call_id: "c-dup",
            effective: true,
            protocol: "on",
            scope: { execution_id: "exec-1", generation: 2 },
            value: "第一个注解",
          },
          {
            kind: "intent",
            call_id: "c-dup",
            effective: true,
            protocol: "on",
            scope: { execution_id: "exec-1", generation: 2 },
            value: "第二个冲突注解",
          },
        ],
      },
    }),
  ];
  for (const bad of badCases) {
    const bp = projection();
    bp.consume(bad);
    const tool = bp.snapshot().find((m) => m.kind === "tool")?.tool;
    assert.ok(tool, `expected tool message for ${bad.payload.attempt_id}`);
    assert.equal(
      tool.intent,
      undefined,
      `expected fail-closed undefined intent for ${bad.payload.attempt_id}`,
    );
  }
});
