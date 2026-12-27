import test from "node:test";
import assert from "node:assert/strict";
import {
  afterSend,
  afterLeave,
  exchangeView,
  revealInput,
  shouldFollow,
  shouldFollowOnSend,
} from "../apps/web/src/interaction.js";
import {
  conversationGroups,
  conversationRuntimeSchema,
} from "../packages/core/src/conversation.js";

test("交流状态只由显式动作展开；迟到的发送回执不重新打开已隐藏的输入", () => {
  assert.equal(afterSend("input"), "input");
  assert.equal(afterSend("recent"), "recent");
  assert.equal(afterSend("history"), "history");
  assert.equal(afterSend("hidden"), "hidden");
  assert.equal(revealInput("hidden"), "input");
  assert.equal(revealInput("input"), "input");
  assert.equal(revealInput("recent"), "recent");
  assert.equal(revealInput("history"), "history");
  assert.equal(exchangeView("recent-only"), "recent");
  assert.equal(shouldFollow(40), true);
  assert.equal(shouldFollow(120), false);
});

test("按发送意图决定是否自动跟随最新消息", () => {
  assert.equal(
    shouldFollowOnSend({ conversationId: "conv-1" }),
    true,
  );
  assert.equal(
    shouldFollowOnSend({
      conversationId: "conv-1",
      textQuotes: [{ source: { kind: "artifact" } }],
    }),
    true,
  );
  assert.equal(
    shouldFollowOnSend({
      conversationId: "conv-1",
      textQuotes: [{ source: { kind: "reading" } }],
    }),
    true,
  );
  assert.equal(
    shouldFollowOnSend({
      conversationId: "conv-1",
      textQuotes: [{ source: { kind: "web" } }],
    }),
    true,
  );
  assert.equal(
    shouldFollowOnSend({
      conversationId: "conv-1",
      textQuotes: [{ source: { kind: "message", conversationId: "conv-2" } }],
    }),
    true,
  );
  assert.equal(
    shouldFollowOnSend({
      conversationId: "conv-1",
      textQuotes: [{ source: { kind: "message", conversationId: "conv-1" } }],
    }),
    false,
  );
  assert.equal(
    shouldFollowOnSend({
      conversationId: "conv-1",
      preserveReadingPosition: true,
    }),
    false,
  );
  assert.equal(
    shouldFollowOnSend({
      conversationId: "conv-1",
      asAnnotation: true,
    }),
    false,
  );
});

test("固定只保留当前面板；未固定时输入与记录同时收起", () => {
  for (const mode of ["hidden", "input", "recent", "history"] as const) {
    assert.equal(afterLeave(mode, true), mode);
    assert.equal(afterLeave(mode, false), "hidden");
  }
});

test("消息选择与暂时显隐分离，重开恢复选择，回执不改变选择", () => {
  for (const view of ["input", "recent", "history"] as const) {
    assert.equal(revealInput("hidden", view), view);
    assert.equal(afterSend("input", view), view);
    assert.equal(afterSend("hidden", view), "hidden");
    assert.equal(revealInput(afterLeave(view, false), view), view);
  }
  assert.equal(exchangeView("history-only"), "history");
  assert.equal(exchangeView("hidden", "recent"), "recent");
  assert.equal(exchangeView("history", "input"), "input");
  assert.equal(exchangeView("recent", "garbage"), "recent");
  assert.equal(exchangeView("hidden", {}), "input");
});

test("乱序并发回复按输入标识归组，不用时间猜测旧回复归属", () => {
  const base = {
    projectId: "space",
    artifactId: null,
    text: "reply",
    kind: "reply" as const,
  };
  const groups = conversationGroups(
    [
      { id: "a", createdAt: "01" },
      { id: "b", createdAt: "02" },
    ],
    [
      {
        ...base,
        id: "late-a",
        createdAt: "05",
        inputId: "a",
        rootId: "root-a",
      },
      { ...base, id: "b-reply", createdAt: "03", inputId: "b" },
      { ...base, id: "legacy", createdAt: "04" },
    ],
  );
  assert.deepEqual(
    groups.map((g) => [g.inputId, g.messages.map((m) => m.id)]),
    [
      ["a", ["late-a"]],
      ["b", ["b-reply"]],
      [null, ["legacy"]],
    ],
  );
  assert.equal(
    conversationRuntimeSchema.safeParse({
      configured: false,
      connected: false,
      model: "",
      error: "",
      deliveries: [],
      messages: [{ ...base, id: "old", createdAt: "04" }],
    }).success,
    true,
  );
});
