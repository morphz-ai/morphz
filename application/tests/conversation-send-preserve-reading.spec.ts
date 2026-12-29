import { expect, type Locator, type Page } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  LiveConversationProjection,
  type StreamEvent,
} from "../packages/core/src/live-conversation.js";
import { commandSchema } from "../packages/core/src/model.js";
import type { LocalSavedInput } from "../apps/web/src/local-saved-inputs.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

const dialogueNav = (page: Page) =>
  page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true });

const latestButton = (page: Page) =>
  page.locator(".conversation .new-exchange");

async function selectTextInPlace(locator: Locator, text: string) {
  await locator.evaluate((element, targetText) => {
    const full = element.textContent ?? "";
    const offset = full.indexOf(targetText);
    if (offset < 0) {
      throw new Error(`Selection text not found: ${targetText}`);
    }
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let count = 0;
    let started = false;
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const length = node.textContent?.length ?? 0;
      const end = count + length;
      if (!started && offset < end) {
        range.setStart(node, offset - count);
        started = true;
      }
      if (started && offset + targetText.length <= end) {
        range.setEnd(node, offset + targetText.length - count);
        break;
      }
      count = end;
    }
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }, text);
}

async function setupLongDialogueFixture(page: Page) {
  await page.addInitScript(() => {
    const sources = new Set<any>();
    (window as any).__readStreams = sources;
    (window as any).EventSource = class {
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        sources.add(this);
      }
      close() {
        sources.delete(this);
      }
    };
  });

  const submitted: PlatformHistory["inputs"] = [];
  const deliveries: PlatformHistory["runtime"]["deliveries"] = [];
  const baseInputs: PlatformHistory["inputs"] = [];
  let holdNextSend = false;
  const pendingPosts: Array<{ resolve: () => void }> = [];

  const presentation = await mockPlatformConversation(page, () => ({
    inputs: [...baseInputs, ...submitted],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "preserve-reading-fixture",
      deliveries: [...deliveries],
      messages: baseInputs.map((input, i) => ({
        id: `history-reply-${i}`,
        ...presentation.scope,
        inputId: input.id,
        rootId: null,
        artifactId: null,
        kind: "reply" as const,
        createdAt: new Date(
          new Date(input.createdAt).getTime() + 1000,
        ).toISOString(),
        text:
          `第 ${i} 轮回复摘要。\n\n` +
          `第 ${i} 轮关键段落：理解问题之后再评估多种路径。` +
          "这一段用于验证长对话上翻阅读时发送消息的锚定精度。".repeat(6) +
          `\n\n第 ${i} 轮补充细节：确保流式输出与确认回执不打断当前阅读。` +
          "补充用于拉长页面滚动高度的文本内容。".repeat(4),
      })),
    },
  }));

  for (let i = 0; i < 24; i++) {
    const id = `history-input-${i}`;
    baseInputs.push(
      presentation.input(
        id,
        `第 ${i} 轮历史提问：请展开说明方案 ${i}`,
        new Date(Date.UTC(2026, 8, 10, 9, i)).toISOString(),
      ),
    );
    deliveries.push({
      inputId: id,
      state: "completed",
      error: null,
      retryable: false,
    });
  }

  let sequence = 0;
  const projection = new LiveConversationProjection((event) => ({
    ...presentation.scope,
    artifactId: null,
    inputId:
      typeof event.payload.root_turn_id === "string"
        ? event.payload.root_turn_id
        : null,
    rootId:
      typeof event.payload.root_turn_id === "string"
        ? event.payload.root_turn_id
        : null,
  }));

  const sentCommandIds: string[] = [];

  await page.route("**/api/platform/messages", async (route) => {
    const { commandId, operation } = commandSchema.parse(
      route.request().postDataJSON(),
    );
    if (operation.type !== "record-input") {
      throw new Error(`Unexpected operation type: ${operation.type}`);
    }
    sentCommandIds.push(commandId);
    const createdAt = new Date(
      Date.UTC(2026, 8, 10, 12, sentCommandIds.length),
    ).toISOString();

    if (holdNextSend) {
      await new Promise<void>((resolve) => {
        pendingPosts.push({ resolve });
      });
    }

    if (!submitted.some((item) => item.id === commandId)) {
      const savedOp = operation as LocalSavedInput["operation"];
      submitted.push({
        ...presentation.input(commandId, savedOp.body, createdAt),
        ...(savedOp.textQuotes?.length
          ? { textQuotes: savedOp.textQuotes }
          : {}),
      });
      deliveries.push({
        inputId: commandId,
        state: "running",
        error: null,
        retryable: false,
      });
    }
    await route.fulfill({
      status: 202,
      json: { commandId, entityId: commandId },
    });
  });

  await page.goto("/");
  await dialogueNav(page).click();
  await expect(page.locator('[data-message-id="history-reply-23"]')).toBeVisible();

  await expect
    .poll(() =>
      page
        .locator(".conversation")
        .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThanOrEqual(2);

  async function emit(topic: string, payload: StreamEvent["payload"]) {
    await expect
      .poll(() => page.evaluate(() => (window as any).__readStreams.size))
      .toBeGreaterThan(0);
    projection.consume({
      id: `stream-evt-${++sequence}`,
      sequence,
      timestamp: new Date(Date.UTC(2026, 8, 10, 12, 30, sequence)).toISOString(),
      topic,
      payload,
    });
    await page.evaluate(
      ({ messages, scope }) => {
        for (const source of (window as any).__readStreams) {
          source.onmessage?.({
            data: JSON.stringify({
              connected: true,
              reset: true,
              removed: [],
              messages: messages.map((m) => ({
                ...m,
                id:
                  m.kind !== "tool" && m.kind !== "progress" && m.publicationKey
                    ? `publication:${m.publicationKey}`
                    : m.id,
                ...scope,
              })),
            }),
          });
        }
      },
      { messages: projection.snapshot(), scope: presentation.scope },
    );
  }

  function completeDelivery(inputId: string) {
    const target = deliveries.find((d) => d.inputId === inputId);
    if (target) target.state = "completed";
  }

  return {
    presentation,
    sentCommandIds,
    setHoldNextSend(value: boolean) {
      holdNextSend = value;
    },
    releasePendingPost() {
      const next = pendingPosts.shift();
      next?.resolve();
    },
    emit,
    completeDelivery,
  };
}

async function installMaxScrollSpy(page: Page) {
  await page.evaluate(() => {
    const el = document.querySelector(".conversation")!;
    (window as any).__scrollMaxSeen = el.scrollTop;
    const controller = new AbortController();
    el.addEventListener(
      "scroll",
      () => {
        if (el.scrollTop > ((window as any).__scrollMaxSeen ?? 0)) {
          (window as any).__scrollMaxSeen = el.scrollTop;
        }
      },
      { signal: controller.signal },
    );
    (window as any).__scrollMaxAbort = controller;
  });
}

async function readAndClearMaxScrollSpy(page: Page) {
  return page.evaluate(() => {
    const max = (window as any).__scrollMaxSeen as number;
    ((window as any).__scrollMaxAbort as AbortController | undefined)?.abort();
    return max;
  });
}

async function scrollMessageIntoViewport(page: Page, selector: string, topOffset = 120) {
  const scroller = page.locator(".conversation");
  await expect(scroller.locator(selector)).toBeAttached();
  await scroller.evaluate(
    (el, { sel, offset }) => {
      const target = el.querySelector(sel);
      if (!target) throw new Error(`Missing target ${sel}`);
      el.scrollTop +=
        target.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        offset;
    },
    { sel: selector, offset: topOffset },
  );
  await expect(latestButton(page)).toBeVisible();
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeGreaterThan(200);
}

test("普通发送立即跟随最新，回看历史时保留位置，再次发送恢复跟随", async ({
  page,
}) => {
  const fixture = await setupLongDialogueFixture(page);
  const scroller = page.locator(".conversation");
  const composer = page.getByLabel("AI 输入内容", { exact: true });

  // 1. 上翻阅读第 5 轮关键段落
  const round5Paragraph = page
    .locator('[data-message-id="history-reply-5"] .reply-content p')
    .nth(1);
  await scrollMessageIntoViewport(
    page,
    '[data-message-id="history-reply-5"] .reply-content p:nth-of-type(2)',
    140,
  );
  await expect(latestButton(page)).toHaveText("返回最新");

  // 多行输入撑高输入框，发送清空时会释放高度
  await composer.fill("针对第 5 轮方案的问题：\n第一点细节怎么验证？\n第二点风险如何控制？");
  const expectFollowing = async () => {
    await expect(latestButton(page)).toHaveCount(0);
    await expect
      .poll(() =>
        scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
      )
      .toBeLessThanOrEqual(1.5);
  };

  // 挂起第一次 POST 响应，先检查乐观插入 + 输入框清空瞬间的稳定度
  fixture.setHoldNextSend(true);
  try {
    await composer.press("Enter");
    await expect(composer).toHaveValue("");
    await expect(composer).toBeFocused();
    await expect(
      page.getByText("针对第 5 轮方案的问题：", { exact: false }),
    ).toBeAttached();
    await expect.poll(() => fixture.sentCommandIds.length).toBe(1);
    await expectFollowing();
    // An explicit scroll after sending must win over the delayed 202 and stream.
    await scrollMessageIntoViewport(
      page,
      '[data-message-id="history-reply-5"] .reply-content p:nth-of-type(2)',
      140,
    );
    await installMaxScrollSpy(page);
  } finally {
    fixture.setHoldNextSend(false);
    fixture.releasePendingPost();
  }

  // 2. 服务端 202 回执到达并刷新状态
  const beforeTop = (await round5Paragraph.boundingBox())!.y;
  const firstInputId = fixture.sentCommandIds[0]!;
  await fixture.presentation.refresh();

  const afterAckTop = (await round5Paragraph.boundingBox())!.y;
  expect(Math.abs(afterAckTop - beforeTop)).toBeLessThanOrEqual(1.5);

  // 3. 推送执行状态更新与流式回复第一段
  const progressAttempt = {
    attempt_id: "attempt-scroll-0",
    activation_id: "attempt-scroll-0",
    root_turn_id: firstInputId,
  };
  await fixture.emit("chat/assistant_call", {
    ...progressAttempt,
    tool_calls: [{ id: "call-1", name: "read", arguments: "{}" }],
  });
  await fixture.emit("chat/progress", {
    ...progressAttempt,
    text: "正在核对第 5 轮方案上下文",
  });
  expect(Math.abs((await round5Paragraph.boundingBox())!.y - beforeTop)).toBeLessThanOrEqual(
    1.5,
  );
  const attempt1 = {
    attempt_id: "attempt-scroll-1",
    activation_id: "attempt-scroll-1",
    root_turn_id: firstInputId,
  };
  await fixture.emit("runtime/model_stream", {
    ...attempt1,
    stream: { kind: "started" },
  });
  await fixture.emit("runtime/model_stream", {
    ...attempt1,
    stream: {
      kind: "text_delta",
      text: "第一条回复的流式正文开始输出。\n\n" + "流式内容段落。".repeat(25),
    },
  });

  await expect(
    page.locator('[data-message-id="publication:attempt-scroll-1"]'),
  ).toBeAttached();
  await expect(latestButton(page)).toHaveText("正在回复 · 返回最新");
  const afterStreamTop = (await round5Paragraph.boundingBox())!.y;
  expect(Math.abs(afterStreamTop - beforeTop)).toBeLessThanOrEqual(1.5);

  const maxScrollDuringFirst = await readAndClearMaxScrollSpy(page);
  const maxPossibleScroll = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight,
  );
  expect(maxScrollDuringFirst).toBeLessThan(maxPossibleScroll - 100);

  // 4. 在回复生成期间继续向下滚动到第 12 轮（仍未回到底部），再次发送消息
  const round12Paragraph = page
    .locator('[data-message-id="history-reply-12"] .reply-content p')
    .nth(1);
  await scrollMessageIntoViewport(
    page,
    '[data-message-id="history-reply-12"] .reply-content p:nth-of-type(2)',
    150,
  );
  const round12BeforeTop = (await round12Paragraph.boundingBox())!.y;

  // 第一条流式继续追加并在稍后完成，确认不会拉回第 5 轮也不跳底
  await fixture.emit("runtime/model_stream", {
    ...attempt1,
    stream: {
      kind: "text_delta",
      text: "\n\n继续补充流式内容。" + "追加细节。".repeat(20),
    },
  });
  await fixture.emit("chat/reply", {
    ...attempt1,
    text: "第一条回复最终完成，请查阅验证步骤。",
  });
  fixture.completeDelivery(firstInputId);
  await fixture.presentation.refresh();

  expect(
    Math.abs((await round12Paragraph.boundingBox())!.y - round12BeforeTop),
  ).toBeLessThanOrEqual(1.5);

  // 在第 12 轮位置发送第二条消息
  await composer.fill("接着看第 12 轮：这里也补充一个问题");
  await composer.press("Enter");
  await expect.poll(() => fixture.sentCommandIds.length).toBe(2);
  const secondInputId = fixture.sentCommandIds[1]!;
  await fixture.presentation.refresh();
  await expectFollowing();
  await scrollMessageIntoViewport(
    page,
    '[data-message-id="history-reply-12"] .reply-content p:nth-of-type(2)',
    150,
  );
  const secondAnchor = (await round12Paragraph.boundingBox())!.y;
  await installMaxScrollSpy(page);

  const attempt2 = {
    attempt_id: "attempt-scroll-2",
    activation_id: "attempt-scroll-2",
    root_turn_id: secondInputId,
  };
  await fixture.emit("runtime/model_stream", {
    ...attempt2,
    stream: { kind: "started" },
  });
  await fixture.emit("runtime/model_stream", {
    ...attempt2,
    stream: { kind: "text_delta", text: "针对第 12 轮问题的流式回答。" },
  });
  await fixture.emit("chat/reply", {
    ...attempt2,
    text: "针对第 12 轮问题的完整回答。",
  });
  fixture.completeDelivery(secondInputId);
  await fixture.presentation.refresh();

  const round12AfterSecondTop = (await round12Paragraph.boundingBox())!.y;
  expect(Math.abs(round12AfterSecondTop - secondAnchor)).toBeLessThanOrEqual(
    1.5,
  );
  const maxScrollDuringSecond = await readAndClearMaxScrollSpy(page);
  const secondMaxScroll = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight,
  );
  expect(maxScrollDuringSecond).toBeLessThan(secondMaxScroll - 80);
  await expect(latestButton(page)).toHaveText("有新内容 · 返回最新");

  // 5. 点击「有新内容 · 返回最新」恢复跟随
  await latestButton(page).click();
  await expect(latestButton(page)).toHaveCount(0);
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThanOrEqual(1.5);
});

test("上翻阅读历史消息时划线引用发送（浮窗直接发送与引用区收起）均保留当前阅读位置", async ({
  page,
}) => {
  const fixture = await setupLongDialogueFixture(page);
  const scroller = page.locator(".conversation");
  const composer = page.getByLabel("AI 输入内容", { exact: true });

  // 上翻至第 4 轮历史回复
  const round4Paragraph = page
    .locator('[data-message-id="history-reply-4"] .reply-content p')
    .nth(1);
  await scrollMessageIntoViewport(
    page,
    '[data-message-id="history-reply-4"] .reply-content p:nth-of-type(2)',
    150,
  );
  const initialTop = (await round4Paragraph.boundingBox())!.y;

  // 场景 A：划选原文 -> 点击加入对话 -> 浮窗内直接 Enter 发送
  await selectTextInPlace(round4Paragraph, "理解问题之后再评估多种路径");
  await page.getByRole("button", { name: "加入对话", exact: true }).click();
  const quoteEditor = page.locator(".text-quote-editor");
  const commentInput = page.getByLabel("引用 1 的评论（可选）");
  await expect(quoteEditor).toBeVisible();
  await expect(commentInput).toBeFocused();
  await expect(
    page.getByRole("group", { name: "选文与评论", exact: true }),
  ).toBeVisible();

  // 打开引用编辑器与引用区后段落仍在同一位置
  expect(Math.abs((await round4Paragraph.boundingBox())!.y - initialTop)).toBeLessThanOrEqual(
    1.5,
  );

  await commentInput.fill("TEST 上翻划线直接发送");
  await installMaxScrollSpy(page);
  fixture.setHoldNextSend(true);
  await commentInput.press("Enter");

  await expect(quoteEditor).toHaveCount(0);
  await expect(
    page.getByRole("group", { name: "选文与评论", exact: true }),
  ).toHaveCount(0);
  expect(Math.abs((await round4Paragraph.boundingBox())!.y - initialTop)).toBeLessThanOrEqual(
    1.5,
  );

  fixture.setHoldNextSend(false);
  fixture.releasePendingPost();
  await expect.poll(() => fixture.sentCommandIds.length).toBe(1);
  const quoteInputId1 = fixture.sentCommandIds[0]!;
  await fixture.presentation.refresh();

  const quoteAttempt1 = {
    attempt_id: "attempt-quote-1",
    activation_id: "attempt-quote-1",
    root_turn_id: quoteInputId1,
  };
  await fixture.emit("runtime/model_stream", {
    ...quoteAttempt1,
    stream: { kind: "started" },
  });
  await fixture.emit("runtime/model_stream", {
    ...quoteAttempt1,
    stream: { kind: "text_delta", text: "针对第 4 轮选文的回复正在生成。" },
  });
  await fixture.emit("chat/reply", {
    ...quoteAttempt1,
    text: "针对第 4 轮选文的完整回复。",
  });
  fixture.completeDelivery(quoteInputId1);
  await fixture.presentation.refresh();

  await expect(latestButton(page)).toHaveText("有新内容 · 返回最新");
  expect(Math.abs((await round4Paragraph.boundingBox())!.y - initialTop)).toBeLessThanOrEqual(
    1.5,
  );
  const maxScrollQuote1 = await readAndClearMaxScrollSpy(page);
  const maxPossible = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight,
  );
  expect(maxScrollQuote1).toBeLessThan(maxPossible - 100);

  // 场景 B：划选另一段、先点主输入框保留引用再从主输入框发送，引用区与多行文本同时收起不抢滚动
  await selectTextInPlace(round4Paragraph, "这一段用于验证长对话上翻阅读时发送消息的锚定精度");
  await page.getByRole("button", { name: "加入对话", exact: true }).click();
  await expect(commentInput).toBeFocused();
  await commentInput.fill("保留这条引用");
  await composer.click();
  await expect(quoteEditor).toHaveCount(0);
  await composer.fill("结合引用继续提问：\n第一行\n第二行");

  await installMaxScrollSpy(page);
  await composer.press("Enter");
  await expect.poll(() => fixture.sentCommandIds.length).toBe(2);
  await fixture.presentation.refresh();
  expect(Math.abs((await round4Paragraph.boundingBox())!.y - initialTop)).toBeLessThanOrEqual(
    1.5,
  );
  const maxScrollQuote2 = await readAndClearMaxScrollSpy(page);
  expect(maxScrollQuote2).toBeLessThan(maxPossible - 100);

  // 点击返回最新后回到底部
  await latestButton(page).click();
  await expect(latestButton(page)).toHaveCount(0);
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThanOrEqual(1.5);
});

test("原本就在底部时发送，普通发送和引用发送仍保持跟随最新消息", async ({
  page,
}) => {
  const fixture = await setupLongDialogueFixture(page);
  const scroller = page.locator(".conversation");
  const composer = page.getByLabel("AI 输入内容", { exact: true });

  // 底部直接发送
  await composer.fill("在底部发送消息：验证继续跟随最新");
  await composer.press("Enter");
  await expect.poll(() => fixture.sentCommandIds.length).toBe(1);
  const bottomInputId = fixture.sentCommandIds[0]!;
  await fixture.presentation.refresh();

  await expect(latestButton(page)).toHaveCount(0);
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThanOrEqual(2);

  const attempt = {
    attempt_id: "attempt-bottom-1",
    activation_id: "attempt-bottom-1",
    root_turn_id: bottomInputId,
  };
  await fixture.emit("runtime/model_stream", {
    ...attempt,
    stream: { kind: "started" },
  });
  await fixture.emit("runtime/model_stream", {
    ...attempt,
    stream: {
      kind: "text_delta",
      text: "底部跟随回复开始。\n\n" + "较长的新增回复文本用于拉高总高度。".repeat(35),
    },
  });
  await expect(
    page.locator('[data-message-id="publication:attempt-bottom-1"]'),
  ).toBeVisible();
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThanOrEqual(2);

  await fixture.emit("chat/reply", {
    ...attempt,
    text: "底部跟随回复完成。\n\n" + "完整结束文本。".repeat(25),
  });
  fixture.completeDelivery(bottomInputId);
  await fixture.presentation.refresh();

  await expect(latestButton(page)).toHaveCount(0);
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThanOrEqual(2);
});
