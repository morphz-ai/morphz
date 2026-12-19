import assert from "node:assert/strict";
import test from "node:test";
import { conversationTimeline } from "../packages/core/src/conversation.js";

test("conversationTimeline keeps input before reply on same millisecond while preserving late reply chronology", () => {
  const ts = "2026-12-19T01:00:00.000Z";
  const sameMs = conversationTimeline([
    {
      id: "pub-cake-reply",
      createdAt: ts,
      input: null,
      reply: { inputId: "studio-input-cake" },
    },
    {
      id: "studio-input-cake",
      createdAt: ts,
      input: { id: "studio-input-cake" },
      reply: null,
    },
  ]);
  assert.deepEqual(
    sameMs.map((item) => item.id),
    ["studio-input-cake", "pub-cake-reply"],
  );

  // A genuinely late reply MUST remain after an intervening newer input.
  const interleaved = conversationTimeline([
    {
      id: "input-1",
      createdAt: "2026-12-19T01:00:00.000Z",
      input: { id: "input-1" },
      reply: null,
    },
    {
      id: "input-2",
      createdAt: "2026-12-19T01:00:01.000Z",
      input: { id: "input-2" },
      reply: null,
    },
    {
      id: "reply-1-late",
      createdAt: "2026-12-19T01:00:02.000Z",
      input: null,
      reply: { inputId: "input-1" },
    },
  ]);
  assert.deepEqual(
    interleaved.map((item) => item.id),
    ["input-1", "input-2", "reply-1-late"],
  );
});
