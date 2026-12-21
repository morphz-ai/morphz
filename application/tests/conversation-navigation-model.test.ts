import assert from "node:assert/strict";
import test from "node:test";
import type { LiveMessage } from "../packages/core/src/live-conversation.js";
import type { Workspace } from "../packages/core/src/model.js";
import {
  computeNavBarWidth,
  computeVisibleNavWindow,
  deriveConversationNavAnchors,
  findActiveAnchorIndex,
  plainTextPreview,
  type NavTimelineEntry,
} from "../apps/web/src/features/exchange/conversation-navigation-model.js";

function makeInput(
  id: string,
  body: string,
  createdAt: string,
): Workspace["inputs"][number] {
  return {
    id,
    projectId: "proj_1",
    conversationId: "conv_1",
    body,
    createdAt,
    author: { principalId: "local", actantId: "act_local" },
  } as unknown as Workspace["inputs"][number];
}

function makeReply(
  id: string,
  inputId: string,
  text: string,
  createdAt: string,
  extra: Partial<LiveMessage & { inputPreview?: string }> = {},
): LiveMessage & { inputId: string; inputPreview?: string } {
  return {
    id,
    projectId: "proj_1",
    conversationId: "conv_1",
    artifactId: null,
    inputId,
    kind: "reply",
    text,
    createdAt,
    ...extra,
  } as unknown as LiveMessage & { inputId: string; inputPreview?: string };
}

test("plainTextPreview strips markdown, inline app blocks, and truncates cleanly", () => {
  const input =
    "## **总结**\n请看 [文档](https://example.com) 中的 `core.ts` 代码：\n```ts\nconst x = 1;\n```\n已完成。";
  assert.equal(plainTextPreview(input), "总结 请看 文档 中的 core.ts 代码： 已完成。");
  assert.equal(plainTextPreview("一二三四五六七八九十", 6), "一二三四五六…");
});

test("deriveConversationNavAnchors merges adjacent turns and creates linked delayed-reply ticks", () => {
  const inA = makeInput("in_a", "帮我重构权限校验逻辑", "2026-12-21T01:00:00.000Z");
  const inB = makeInput("in_b", "查一下构建日志", "2026-12-21T01:01:00.000Z");
  const repB = makeReply("rep_b", "in_b", "构建已通过，无警告。", "2026-12-21T01:01:15.000Z");
  const inC = makeInput("in_c", "顺便跑一下测试", "2026-12-21T01:02:00.000Z");
  const repC = makeReply("rep_c", "in_c", "48/48 测试全部通过。", "2026-12-21T01:02:20.000Z");
  // Interleaved late reply for A arriving in two consecutive chunks after C
  const repA1 = makeReply("rep_a1", "in_a", "第一部分进度：已整理调用点。", "2026-12-21T01:03:00.000Z");
  const repA2 = makeReply("rep_a2", "in_a", "第二部分完成：权限重构已上线并验证。", "2026-12-21T01:03:10.000Z");
  const inD = makeInput("in_d", "继续优化启动速度", "2026-12-21T01:04:00.000Z");

  const timeline: NavTimelineEntry[] = [
    { id: inA.id, createdAt: inA.createdAt, input: inA, reply: null },
    { id: inB.id, createdAt: inB.createdAt, input: inB, reply: null },
    { id: repB.id, createdAt: repB.createdAt, input: null, reply: repB },
    { id: inC.id, createdAt: inC.createdAt, input: inC, reply: null },
    { id: repC.id, createdAt: repC.createdAt, input: null, reply: repC },
    { id: repA1.id, createdAt: repA1.createdAt, input: null, reply: repA1 },
    { id: repA2.id, createdAt: repA2.createdAt, input: null, reply: repA2 },
    { id: inD.id, createdAt: inD.createdAt, input: inD, reply: null },
  ];

  const groupMessagesByInputId = new Map<string, LiveMessage[]>([
    ["in_a", [repA1, repA2]],
    ["in_b", [repB]],
    ["in_c", [repC]],
    ["in_d", []],
  ]);
  const stateInputById = new Map([
    [inA.id, inA],
    [inB.id, inB],
    [inC.id, inC],
    [inD.id, inD],
  ]);

  const { anchors, delayedRepliesByInputId } = deriveConversationNavAnchors({
    timeline,
    groupMessagesByInputId,
    stateInputById,
    seenReplies: {},
    waitingInputIds: new Set(["in_d"]),
    streamingInputIds: new Set(),
    fallbackSourceLabel: "来源不可用",
    fallbackUntitledLabel: "消息",
    runningHintLabel: "正在处理…",
  });

  // Adjacent B/C merge into single ticks; consecutive delayed chunks A1+A2 fold into 1 delayed tick.
  assert.deepEqual(
    anchors.map((a) => `${a.kind}:${a.id}`),
    ["input:in_a", "input:in_b", "input:in_c", "delayed-reply:rep_a1", "input:in_d"],
  );

  const anchorA = anchors[0]!;
  assert.equal(anchorA.hasDelayedReply, true);
  assert.equal(anchorA.delayedReplyCount, 1);
  assert.equal(anchorA.linkedTargetMessageId, "rep_a2");
  // Unread on delayed reply belongs to the delayed-reply tick, not duplicated on prompt A.
  assert.equal(anchorA.unread, false);

  const delayedA = anchors[3]!;
  assert.equal(delayedA.kind, "delayed-reply");
  assert.equal(delayedA.inputId, "in_a");
  assert.equal(delayedA.linkedTargetMessageId, "in_a");
  assert.equal(delayedA.title, "帮我重构权限校验逻辑");
  assert.equal(delayedA.preview, "第二部分完成：权限重构已上线并验证。");
  assert.equal(delayedA.unread, true);

  assert.equal(anchors[4]!.active, true);
  assert.equal(anchors[4]!.preview, "正在处理…");

  const metaA = delayedRepliesByInputId.get("in_a");
  assert.ok(metaA);
  assert.equal(metaA.latestMessageId, "rep_a2");
  assert.equal(metaA.count, 1);
});

test("deriveConversationNavAnchors handles delayed reply whose original prompt is not yet loaded", () => {
  const orphanReply = makeReply(
    "rep_old",
    "in_old",
    "更早任务的最终结论已生成。",
    "2026-12-21T02:00:00.000Z",
    { inputPreview: "分析 Q4 留存曲线" },
  );
  const { anchors } = deriveConversationNavAnchors({
    timeline: [
      { id: orphanReply.id, createdAt: orphanReply.createdAt, input: null, reply: orphanReply },
    ],
    groupMessagesByInputId: new Map(),
    stateInputById: new Map(),
    seenReplies: {},
    waitingInputIds: new Set(),
    streamingInputIds: new Set(),
    fallbackSourceLabel: "来源不可用",
    fallbackUntitledLabel: "消息",
    runningHintLabel: "正在处理…",
  });
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0]!.kind, "delayed-reply");
  assert.equal(anchors[0]!.title, "分析 Q4 留存曲线");
  assert.equal(anchors[0]!.linkedTargetMessageId, null);
});

test("computeVisibleNavWindow and findActiveAnchorIndex keep long histories bounded and accurate", () => {
  assert.deepEqual(computeVisibleNavWindow(10, 5, 22), {
    start: 0,
    end: 10,
    hasMoreAbove: false,
    hasMoreBelow: false,
  });
  const win = computeVisibleNavWindow(60, 30, 22);
  assert.equal(win.end - win.start, 22);
  assert.equal(win.hasMoreAbove, true);
  assert.equal(win.hasMoreBelow, true);

  const positions = [
    { top: -400, bottom: -200 },
    { top: -180, bottom: 120 },
    { top: 140, bottom: 400 },
    { top: 420, bottom: 680 },
  ];
  assert.equal(findActiveAnchorIndex(positions, 0, 500), 1);
  assert.equal(findActiveAnchorIndex(positions, 200, 500), 2);
});

test("computeNavBarWidth and deriveConversationNavAnchors scale barWidth monotonically with reply length", () => {
  assert.equal(computeNavBarWidth(0), 6);
  assert.equal(computeNavBarWidth(40), 6);
  assert.equal(computeNavBarWidth(41), 8);
  assert.equal(computeNavBarWidth(160), 8);
  assert.equal(computeNavBarWidth(161), 10);
  assert.equal(computeNavBarWidth(420), 10);
  assert.equal(computeNavBarWidth(421), 13);

  const inShort = makeInput("in_s", "好的", "2026-12-21T01:00:00.000Z");
  const repShort = makeReply("rep_s", "in_s", "收到。", "2026-12-21T01:00:05.000Z");
  const inMed = makeInput("in_m", "帮我说明一下改动", "2026-12-21T01:01:00.000Z");
  const repMed = makeReply("rep_m", "in_m", "说明".repeat(50), "2026-12-21T01:01:10.000Z");
  const inLong = makeInput("in_l", "写一份详细方案", "2026-12-21T01:02:00.000Z");
  const repLong = makeReply("rep_l", "in_l", "方案细节与验证步骤。".repeat(60), "2026-12-21T01:02:20.000Z");
  const repDelayedLong = makeReply(
    "rep_d_long",
    "in_s",
    "补充的延迟长分析内容。".repeat(45),
    "2026-12-21T01:03:00.000Z",
  );

  const { anchors } = deriveConversationNavAnchors({
    timeline: [
      { id: inShort.id, createdAt: inShort.createdAt, input: inShort, reply: null },
      { id: repShort.id, createdAt: repShort.createdAt, input: null, reply: repShort },
      { id: inMed.id, createdAt: inMed.createdAt, input: inMed, reply: null },
      { id: repMed.id, createdAt: repMed.createdAt, input: null, reply: repMed },
      { id: inLong.id, createdAt: inLong.createdAt, input: inLong, reply: null },
      { id: repLong.id, createdAt: repLong.createdAt, input: null, reply: repLong },
      { id: repDelayedLong.id, createdAt: repDelayedLong.createdAt, input: null, reply: repDelayedLong },
    ],
    groupMessagesByInputId: new Map<string, LiveMessage[]>([
      ["in_s", [repShort, repDelayedLong]],
      ["in_m", [repMed]],
      ["in_l", [repLong]],
    ]),
    stateInputById: new Map([
      [inShort.id, inShort],
      [inMed.id, inMed],
      [inLong.id, inLong],
    ]),
    seenReplies: {},
    waitingInputIds: new Set(),
    streamingInputIds: new Set(),
    fallbackSourceLabel: "来源不可用",
    fallbackUntitledLabel: "消息",
    runningHintLabel: "正在处理…",
  });

  assert.equal(anchors[0]!.barWidth, 6);
  assert.equal(anchors[1]!.barWidth, 8);
  assert.equal(anchors[2]!.barWidth, 13);
  assert.equal(anchors[3]!.kind, "delayed-reply");
  assert.equal(anchors[3]!.barWidth, 13);
});
