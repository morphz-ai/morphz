import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { writingMemory } from "./desktop-runtime.mjs";
import { createWritingEngine } from "./engine.mjs";
import { LatestWork } from "./latest-work.mjs";
import {
  parseReview,
  reviewRequest,
  writeRequest,
  writerInput,
} from "./requests.mjs";
import {
  completionRange,
  completionText,
  rebaseCompletion,
  reviewRange,
} from "./public/writing-range.mjs";

test("supersession leaves one latest snapshot and cancels only its own active request", async () => {
  const cancelled = [],
    started = [],
    ignored = [];
  const latest = new LatestWork({ cancel: async (id) => cancelled.push(id) });
  const first = Promise.withResolvers();
  const submit = (scope, id, run) =>
    latest.submit(
      scope,
      id,
      async () => {
        started.push(id);
        await run?.();
      },
      () => ignored.push(id),
    );
  const active = submit("editor-a", "first", () => first.promise);
  const older = submit("editor-a", "old");
  const sibling = submit("editor-b", "sibling");
  const swapped = submit("editor-a", "new");
  latest.disconnect("editor-b", "new");
  latest.disconnect("editor-a", "old");
  assert.deepEqual(started, ["first"]);
  assert.deepEqual(cancelled, ["first"]);
  assert.deepEqual(ignored, ["first", "old"]);
  await older;
  first.resolve();
  await Promise.all([active, sibling, swapped]);
  assert.deepEqual(started, ["first", "new", "sibling"]);
  assert.deepEqual(cancelled, ["first"]);
});

test("a disconnected pending request is never dispatched and does not block another editor", async () => {
  const latest = new LatestWork(
    { cancel: () => assert.fail("should not cancel active sibling") },
    1,
  );
  const hold = Promise.withResolvers();
  const active = latest.submit(
    "a",
    "first",
    () => hold.promise,
    () => assert.fail(),
  );
  let abandoned = false;
  const old = latest.submit(
    "b",
    "old",
    () => assert.fail(),
    () => {
      abandoned = true;
    },
  );
  assert.throws(
    () =>
      latest.submit(
        "c",
        "new",
        () => assert.fail(),
        () => {},
      ),
    /写作页面/,
  );
  latest.disconnect("b", "old");
  await old;
  assert.equal(abandoned, true);
  const next = latest.submit(
    "c",
    "new",
    () => {},
    () => assert.fail(),
  );
  hold.resolve();
  await Promise.all([active, next]);
});

test("writing requests stay local to a range, preserve UTF-16 boundaries and explicit model modes", () => {
  const text = "👀".repeat(2300) + "终";
  const clipped = completionRange(text, 4001);
  assert.equal(clipped.text.length, 3401);
  assert.ok(Buffer.byteLength(clipped.text) < 12_000);
  assert.equal(clipped.text.codePointAt(0), "👀".codePointAt(0));
  assert.equal(clipped.text.at(-1), "终");
  const models = new Map([
    ["one", { on: "high", off: true }],
    ["two", { on: "low", off: false }],
  ]);
  const source = {
    id: "writing-" + randomUUID(),
    scope: randomUUID() + "/" + randomUUID(),
    model: "one",
    thinking: false,
    metrics: false,
    revision: 3,
    ...clipped,
  };
  const input = writerInput(source, "complete", models);
  const command = writeRequest({ ...input, effort: "none" });
  assert.equal(command.activation.model_alias, "one");
  assert.equal(command.activation.reasoning_effort, "none");
  assert.equal(command.activation.harness.id, "chinese-writing");
  assert.equal(command.message.content.value.language, "match-caret");
  assert.equal(command.message.content.value.insertion.kind, "continuation");
  assert.equal(
    writerInput(
      { ...source, scope: "writer-window/content_ab2" },
      "complete",
      models,
    ).scope,
    "writer-window/content_ab2",
  );
  assert.throws(
    () => writerInput({ ...source, model: "two" }, "complete", models),
    /思考模式/,
  );
  assert.throws(
    () => writerInput({ ...source, model: "off-route" }, "complete", models),
    /已配置/,
  );
});

test("only the current paragraph is the insertion anchor and it keeps exact surrounding whitespace", () => {
  const earlier = "客栈的木床很硬，昨夜他翻来覆去睡不着。\n\n";
  const before = '“阿青，等一等。”他走到门外，又问：“ ';
  const after = '”她没有回头。';
  const request = writeRequest({
    id: "writing-" + randomUUID(),
    revision: 7,
    text: earlier + before + after,
    caret: earlier.length + before.length,
    model: "one",
    effort: "none",
  });
  assert.deepEqual(request.message.format, {
    id: "writing.completion.input",
    version: "2",
  });
  const { earlier_text, insertion } = request.message.content.value;
  assert.equal(earlier_text, earlier);
  assert.deepEqual(insertion, { before, after, kind: "quoted_speech" });
});

test("completion and review use author memory and only the current manuscript's frames", () => {
  const selectMemory = writingMemory({
    author: ["author-style"],
    manuscripts: {
      content_lane: ["lane-scene", "author-style"],
      content_key: ["old-book-and-key"],
    },
  });
  const input = {
    id: "writing-" + randomUUID(),
    revision: 1,
    text: "她回头，窗外是运河。",
    caret: 5,
    end: 9,
    model: "one",
    effort: "none",
  };
  const scene = selectMemory("first/content_lane");
  assert.deepEqual(scene, ["author-style", "lane-scene"]);
  assert.deepEqual(selectMemory("second/content_lane"), scene);
  assert.deepEqual(selectMemory("first/content_key"), ["author-style", "old-book-and-key"]);
  assert.deepEqual(selectMemory("first/content_unbound"), ["author-style"]);
  assert.deepEqual(writingMemory()("first/content_unbound"), []);
  assert.deepEqual(writeRequest(input, scene).activation.input_context, { frame_ids: scene });
  assert.deepEqual(reviewRequest(input, scene).activation.input_context, { frame_ids: scene });
  assert.throws(() => writingMemory({ author: ["人".repeat(86)] }), /记忆设置无效/);
});

test("completion hides copies, preserves the existing close quote, and streams new text", async () => {
  const earlier = "火车经过盐碱地，卧铺车厢的玻璃映出一排歪歪斜斜的路灯。";
  const before = earlier + '\n\n她把手电照向门缝，问他：“';
  const after = '”He placed the last spare lantern on the stone bench by the empty shed.';
  const copied = earlier.replace("，", "，\n").slice(0, 24) + "，雨还在下。";
  const continuation = "门后的灯为什么还亮着？";
  const commits = [
    copied,
    "he placed the last spare lantern on the stone bench",
    "门后的灯为什么还亮着？”",
    "”楼下有人敲响了门。",
    continuation,
  ];
  const completion = {
    async complete(_input, emit) {
      const candidate = commits.shift();
      emit({ type: "candidate", text: candidate.slice(0, 7) });
      emit({ type: "candidate", text: candidate });
      emit({ type: "committed", text: candidate });
      return { status: "completed", candidate };
    },
  };
  const engine = createWritingEngine({
    completion,
    review: {},
    models: new Map([["one", { on: "high", off: true }]]),
  });
  const send = async () => {
    const frames = [];
    await engine.send("complete", {
      id: "writing-" + randomUUID(),
      scope: "window/document",
      revision: 3,
      model: "one",
      thinking: false,
      metrics: false,
      text: before + after,
      caret: before.length,
    }, (frame) => frames.push(frame));
    return frames;
  };
  assert.deepEqual((await send()).map((event) => event.type), ["empty"]);
  assert.deepEqual((await send()).map((event) => event.type), ["empty"]);
  const repeatsQuote = await send();
  assert.equal(repeatsQuote.at(-1)?.type, "empty");
  assert.ok(repeatsQuote.every((event) => !event.text?.endsWith("”")));
  assert.deepEqual((await send()).map((event) => event.type), ["empty"]);
  const accepted = await send();
  assert.ok(accepted.some((event) => event.type === "preview" && event.text));
  assert.deepEqual(
    accepted.filter((event) => event.type === "candidate").map((event) => event.text),
    [continuation],
  );
});

test("a candidate follows compatible document edits and retains only the untyped text", () => {
  const source = "前文，仍在。\n\n她推开门。";
  const initial = {
    body: source,
    caret: source.length,
    text: "  灯还亮着。",
    typedPrefix: "",
  };
  const earlierEdit = source.replace("，", "");
  const shifted = {
    ...initial,
    ...rebaseCompletion(initial, earlierEdit, [3, 3], 2),
  };
  assert.equal(shifted.caret, earlierEdit.length);
  const spaced = {
    ...shifted,
    ...rebaseCompletion(shifted, earlierEdit + " ", [shifted.caret, shifted.caret], shifted.caret + 1),
  };
  assert.equal(completionText(spaced), "灯还亮着。");
  const typed = {
    ...spaced,
    ...rebaseCompletion(spaced, spaced.body + "灯还", [spaced.caret, spaced.caret], spaced.caret + 2),
  };
  assert.equal(typed.caret, typed.body.length);
  assert.equal(completionText(typed), "亮着。");
  assert.equal(completionText({ ...typed, text: "她回头。" }), "");
  assert.equal(rebaseCompletion(typed, typed.body + "新", [typed.caret, typed.caret], typed.caret + 1), null);
});

test("a rebased candidate stays with its insertion point in repeated text", () => {
  const initial = {
    body: "甲。\n\n甲。\n\n后文",
    caret: 6,
    text: "她抬起头。",
    typedPrefix: "",
  };
  const later = rebaseCompletion(initial, initial.body + "新增", [10, 10], 12);
  assert.equal(later?.caret, initial.caret);
  const before = rebaseCompletion(initial, "甲。\n\n" + initial.body, [0, 0], 4);
  assert.equal(before?.caret, initial.caret + 4);
  assert.equal(rebaseCompletion(initial, "甲。\n\n甲后文", [5, 8], 5), null);
});

test("review only validates citations against focus; repeated quotes never pick an arbitrary location", () => {
  const text =
    "前文：她听见了钟声。\n凌晨两点，钥匙还在原地。钥匙上有刮痕。\n后文：夜里开始下雨。";
  const caret = text.indexOf("凌晨");
  const range = reviewRange(text, caret, caret);
  const make = (quote) =>
    `校对\t时间线\t${quote}\t核对发生时间\t明确日期\n灵感\t门里\t让钟声带出另一条时间线。`;
  const raw = reviewRequest({
    ...range,
    id: "local",
    revision: 1,
    effort: "none",
    model: "one",
  });
  assert.equal(
    raw.message.content.value.focus,
    "凌晨两点，钥匙还在原地。钥匙上有刮痕。",
  );
  assert.equal(
    parseReview(make("凌晨两点"), range).findings[0].start + range.offset,
    caret,
  );
  assert.equal(parseReview(make("钥匙"), range).findings[0].start, null);
  assert.equal(parseReview(make("钟声"), range).unmatched, 1);
  assert.deepEqual(parseReview(make("钟声"), range).findings, []);
  const english =
    "On the same night, Claire found the only key at 2 a.m. At 1 a.m. she used that key to unlock the station.";
  const englishReview = parseReview(
    `时间线\tTimeline\t${english}\tThe key is used before it is found.\tMake the times consistent.\n灵感\tA missing key\tLet Claire discover the lock has changed.`,
    { text: english, caret: 0, end: english.length },
  );
  assert.equal(englishReview.findings[0].quote, english);
  assert.equal(englishReview.ideas[0].title, "A missing key");
  const withHeadline = make("凌晨两点").replace(
    "校对\t时间线",
    "时间线\t顺序倒置",
  );
  assert.equal(parseReview(withHeadline, range).findings[0].kind, "时间线");
  assert.throws(() => reviewRange("雨".repeat(3201), 1, 1), /较长/);
});
