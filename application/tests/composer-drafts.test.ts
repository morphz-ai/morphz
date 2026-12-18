import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  consumeComposerDraft,
  replaceComposerSurface,
  updateComposerDraft,
} from "../apps/web/src/composer-drafts.js";
import type { TextQuote } from "../packages/core/src/text-quotes.js";
import { parseCognitiveAppApplicationTarget } from "../packages/core/src/cognitive-app-application-target.js";

type Draft = {
  body: string;
  selection: string;
  textQuotes?: TextQuote[];
  model?: string;
  reasoningEffort?: import("../packages/core/src/inference.js").ReasoningEffort;
  cognitiveApplication?: import("../packages/core/src/cognitive-app-application-target.js").CognitiveAppApplicationTarget;
};
const empty: Draft = { body: "", selection: "" };
const target = (connectionId = "connection-A") =>
  parseCognitiveAppApplicationTarget({
    connectionId,
    authority: {
      appId: "author.notes",
      version: "1.0.0",
      definitionHash: "a".repeat(64),
      instanceId: "instance-one",
      serviceId: "service-one",
      dataAuthorityId: "data-one",
    },
  });
const conversation = "conversation-1";
const surface = `${conversation}:desk`;
const otherSurface = `${conversation}:artifact-1`;
const quotesKey = `${conversation}:quotes`;
const quote = (index: number): TextQuote => ({
  id: randomUUID(),
  source: {
    kind: "message",
    messageId: `publication:fixture-${index}`,
    inputId: randomUUID(),
    projectId: randomUUID(),
    conversationId: conversation,
    title: "Morphz",
    createdAt: "2026-09-24T00:00:00.000Z",
  },
  text: `选文 ${index}`,
  comment: `评论 ${index}`,
});

test("普通输入的旧快照不能清空同一会话的四条待发引用", () => {
  const quotes = [quote(1), quote(2), quote(3), quote(4)];
  const current = {
    [surface]: { ...empty, body: "原有输入" },
    [quotesKey]: { ...empty, textQuotes: quotes },
  };
  const stale = { ...empty, body: "原有输入", textQuotes: [] };
  const next = replaceComposerSurface(current, surface, empty, stale);
  assert.deepEqual(next[quotesKey]!.textQuotes, quotes);
  assert.equal(next[surface]!.body, "原有输入");
  assert.equal(next[surface]!.textQuotes, undefined);
});

test("连续跨页面输入只更新正文；显式编辑和移除引用仍然生效", () => {
  const quotes = [quote(1), quote(2), quote(3), quote(4)];
  const current = {
    [surface]: { ...empty },
    [otherSurface]: { ...empty },
    [quotesKey]: { ...empty, textQuotes: quotes },
  };
  const changed = replaceComposerSurface(current, otherSurface, empty, {
    ...empty,
    body: "另一页的输入",
    textQuotes: [],
  });
  assert.deepEqual(changed[quotesKey]!.textQuotes, quotes);
  const edited = updateComposerDraft(changed, otherSurface, empty, (draft) => ({
    ...draft,
    textQuotes: draft.textQuotes?.map((item, index) =>
      index === 0 ? { ...item, comment: "已修改" } : item,
    ),
  }));
  assert.equal(edited[quotesKey]!.textQuotes?.[0]!.comment, "已修改");
  const removed = updateComposerDraft(edited, surface, empty, (draft) => ({
    ...draft,
    textQuotes: draft.textQuotes?.filter((item) => item.id !== quotes[1]!.id),
  }));
  assert.deepEqual(
    removed[quotesKey]!.textQuotes?.map((item) => item.id),
    [quotes[0]!.id, quotes[2]!.id, quotes[3]!.id],
  );
  const sent = updateComposerDraft(removed, surface, empty, () => ({
    ...empty,
    textQuotes: [],
  }));
  assert.deepEqual(sent[quotesKey]!.textQuotes, []);
});

test("接收输入只消费正文和来源，保留最高推理与模型供后续输入", () => {
  const admitted = {
    ...empty,
    body: "已接收的输入",
    requestEvaluation: { model: "only-this-input", reasoningEffort: "low" as const },
    selection: "已经消费的选区",
    textQuotes: [quote(1)],
    model: "my-route",
    reasoningEffort: "max" as const,
    attachments: [{ id: "consumed-attachment" }],
    continuation: { inputId: "old-input" },
  };
  const next = consumeComposerDraft(admitted, empty);
  assert.deepEqual(next, {
    ...empty,
    textQuotes: [],
    model: "my-route",
    reasoningEffort: "max",
  });
  assert.equal(admitted.body, "已接收的输入");
  assert.equal(Object.hasOwn(next, "requestEvaluation"), false);
  assert.equal(admitted.requestEvaluation.reasoningEffort, "low");
  assert.equal(admitted.reasoningEffort, "max");
});

test("发送回执不从旧输入恢复effort；显式默认和独立surface仍保留", () => {
  const admitted = {
    ...empty,
    model: "my-route",
    reasoningEffort: "max" as const,
  };
  const current = { ...admitted, reasoningEffort: undefined };
  const next = consumeComposerDraft(current, empty);
  assert.equal(next.reasoningEffort, undefined);
  assert.equal(next.model, "my-route");
  const other = {
    ...empty,
    body: "另一范围草稿",
    reasoningEffort: "low" as const,
  };
  const surfaces = { [surface]: admitted, [otherSurface]: other };
  const sent = updateComposerDraft(surfaces, surface, empty, (draft) =>
    consumeComposerDraft(draft, empty),
  );
  assert.equal(sent[surface]!.reasoningEffort, "max");
  assert.deepEqual(sent[otherSurface], other);
  assert.equal(admitted.reasoningEffort, "max");
});

test("首次设置承接legacy草稿，随后functional设置不覆盖更新正文或共享引用", () => {
  const legacy = { ...empty, body: "迁移前未发送的正文", model: "my-route" };
  const quotes = [quote(1)];
  const first = updateComposerDraft(
    { [quotesKey]: { ...empty, textQuotes: quotes } },
    surface,
    empty,
    (current) => ({ ...current, reasoningEffort: "max" as const }),
    legacy,
  );
  assert.equal(first[surface]!.body, legacy.body);
  assert.equal(first[surface]!.model, "my-route");
  assert.equal(first[surface]!.reasoningEffort, "max");
  assert.deepEqual(first[quotesKey]!.textQuotes, quotes);
  const edited = {
    ...first,
    [surface]: { ...first[surface]!, body: "新正文" },
  };
  const changed = updateComposerDraft(
    edited,
    surface,
    empty,
    (current) => ({ ...current, model: "new-route" }),
    legacy,
  );
  assert.equal(changed[surface]!.body, "新正文");
  assert.equal(changed[surface]!.reasoningEffort, "max");
  assert.equal(changed[surface]!.model, "new-route");
});

test("UNIT old A acknowledgement consumes contents but preserves actual latest B application choice", () => {
  const admitted = { ...empty, body: "sent A", cognitiveApplication: target() };
  const current = { ...admitted, cognitiveApplication: target("connection-B") };
  const next = consumeComposerDraft(current, empty);
  assert.deepEqual(next.cognitiveApplication, target("connection-B"));
  assert.equal(next.body, "");
  assert.deepEqual(admitted.cognitiveApplication, target());
  const cleared = consumeComposerDraft(
    { ...current, cognitiveApplication: undefined },
    empty,
  );
  assert.equal(cleared.cognitiveApplication, undefined);
});
