import { expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { expectRenderedFrameChange } from "./fixtures/rendered-animation.js";
import {
  disconnectedRuntime,
  type ConversationRuntime,
} from "../packages/core/src/conversation.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import { openInput } from "./interaction-helpers.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

async function setup(page: Page) {
  let connected = true;
  let generation = 0;
  const deliveries: ConversationRuntime["deliveries"] = [
    { inputId: "waiting-a", state: "running", error: null, retryable: false },
  ];
  const replies: ConversationRuntime["messages"] = [];
  const threads: NonNullable<ConversationRuntime["activity"]>["threads"] = [];
  const inputs: PlatformHistory["inputs"] = [];
  await page.addInitScript(() => {
    const sources = new Set<any>();
    (window as any).__waitingStreams = sources;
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
  const presentation = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected,
      model: `waiting-fixture-${generation}`,
      error: "",
      deliveries,
      messages: replies,
      activity: { available: true, threads, truncated: false },
      attention: { available: true, approvals: [] },
    },
  }));
  const scope = presentation.scope;
  inputs.push(
    ...["waiting-a", "waiting-b"].map((id, i) =>
      presentation.input(
        id,
        `TEST 首字反馈 ${i + 1}`,
        `2026-09-22T00:00:0${i}Z`,
      ),
    ),
  );
  // This presentation fixture models a connected Runtime with directed input.
  // The isolated service itself deliberately has no Runtime connection.
  await page.route("**/api/platform/bootstrap", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    await route.fulfill({
      response,
      json: {
        ...bootstrap,
        capabilities: { ...bootstrap.capabilities, directedInput: true },
      },
    });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const composer = await openInput(page);
  await composer.fill("TEST 保留未发送草稿");
  return {
    composer,
    inputs,
    deliveries,
    replies,
    threads,
    scope: () => scope,
    async update(online = connected) {
      connected = online;
      generation++;
      await presentation.refresh();
    },
    async streamTool(status: string, threadId?: string) {
      await expect
        .poll(() => page.evaluate(() => (window as any).__waitingStreams.size))
        .toBeGreaterThan(0);
      await page.evaluate(
        ({ scope, status, threadId }) => {
          for (const source of (window as any).__waitingStreams)
            source.onmessage?.({
              data: JSON.stringify({
                connected: true,
                reset: true,
                removed: [],
                messages: [
                  {
                    id: "tool-running",
                    ...scope,
                    inputId: "waiting-a",
                    rootId: "waiting-root",
                    ...(threadId ? { threadId } : {}),
                    artifactId: null,
                    kind: "tool",
                    text: "",
                    createdAt: new Date().toISOString(),
                    tool: { name: "host_morphz", status, arguments: "{}" },
                  },
                ],
              }),
            });
        },
        { scope, status, threadId },
      );
    },
    async stream(text: string, streaming = true, streamConnected = true) {
      await expect
        .poll(() => page.evaluate(() => (window as any).__waitingStreams.size))
        .toBeGreaterThan(0);
      await page.evaluate(
        ({ text, streaming, streamConnected, scope }) => {
          for (const source of (window as any).__waitingStreams) {
            source.onmessage?.({
              data: JSON.stringify({
                connected: streamConnected,
                reset: true,
                removed: [],
                messages: [
                  {
                    id: "waiting-reply",
                    publicationKey: "waiting-attempt",
                    kind: "reply",
                    text,
                    streaming,
                    ...scope,
                    artifactId: null,
                    inputId: "waiting-a",
                    rootId: "waiting-root",
                    createdAt: "2026-09-22T00:01:00Z",
                  },
                ],
              }),
            });
          }
        },
        { text, streaming, streamConnected, scope },
      );
    },
  };
}

const waiting = (page: Page, id = "waiting-a") =>
  page.locator(`[data-waiting-input-id="${id}"]`);

test("真实思考阶段和公开工具进度在原等待区呈现；窄窗不溢出，草稿与另一输入不串线", async ({
  page,
}, testInfo) => {
  const f = await setup(page);
  const state = {
    ...f.scope(),
    id: "observed-model",
    artifactId: null,
    inputId: "waiting-a",
    rootId: "waiting-root",
    threadId: "observed-thread",
    kind: "progress" as const,
    text: "",
    createdAt: new Date().toISOString(),
    modelActivity: "reasoning" as const,
  };
  f.replies.push(state);
  await f.update();
  await expect(waiting(page).getByRole("status")).toHaveText("正在思考…");
  await expect(waiting(page, "waiting-b")).toHaveCount(0);
  await expect(page.locator(".execution-progress-entry")).toHaveCount(0);
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
  await page.screenshot({
    path: testInfo.outputPath("reasoning-desktop.png"),
    fullPage: true,
  });
  f.replies.length = 0;
  f.threads.push({
    id: "observed-thread",
    kind: "execution",
    projectId: f.scope().projectId,
    conversationId: f.scope().conversationId,
    inputId: "waiting-a",
    rootId: "waiting-root",
    sessionId: "s",
    title: "read",
    summary: "正在读取第二章原文并核对已返回的段落范围",
    annotationProtocol: "on",
    phase: "running",
    lifecycle: "open",
    revision: 1,
    updatedAt: new Date().toISOString(),
  });
  await f.update();
  await f.streamTool("running", "observed-thread");
  await expect(waiting(page).getByRole("status")).toHaveText(
    "正在读取第二章原文并核对已返回的段落范围",
  );
  f.threads[0]!.summary =
    "正在读取原文 " + "LongProviderProgressWithoutSpaces".repeat(8);
  await f.update();
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(waiting(page)).toBeVisible();
  expect(
    await waiting(page).evaluate((e) => e.scrollWidth <= e.clientWidth),
  ).toBe(true);
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
  await page.screenshot({
    path: testInfo.outputPath("reasoning-narrow.png"),
    fullPage: true,
  });
});

test("认证、配置和额度问题不伪装成持续重试；同一输入的真实恢复清除旧状态，刷新不复活", async ({
  page,
}) => {
  const f = await setup(page);
  const createdAt = new Date(Date.now() - 37 * 60000).toISOString();
  f.inputs[0]!.createdAt = createdAt;
  const recovery = {
    ...f.scope(),
    id: "provider-wait-a",
    artifactId: null,
    inputId: "waiting-a",
    rootId: "waiting-root",
    kind: "progress" as const,
    text: "",
    createdAt,
    providerRecovery: {
      startedAt: createdAt,
      phase: "waiting" as const,
      reason: "credentials" as
        "credentials" | "configuration" | "capacity" | "unknown" | "service",
    },
  };
  f.replies.push(recovery);
  for (const [reason, label] of [
    ["credentials", "模型认证失败，等待修复"],
    ["configuration", "模型配置不可用，等待修复"],
    ["capacity", "模型额度不足，等待处理"],
    ["unknown", "模型服务不可用，等待恢复"],
  ] as const) {
    recovery.providerRecovery.reason = reason;
    await f.update();
    await expect(waiting(page).getByRole("status")).toHaveText(label);
    await expect(waiting(page)).toHaveAttribute("data-connected", "true");
    await expect(waiting(page)).toHaveAttribute("data-animated", "false");
    await expect(waiting(page).locator(".response-elapsed")).toHaveCount(0);
  }
  recovery.providerRecovery.reason = "service";
  await f.update();
  await expect(waiting(page).getByRole("status")).toHaveText(
    "模型服务暂时中断，自动重试中…",
  );
  await expect(waiting(page)).toHaveAttribute("data-animated", "true");
  await expect(waiting(page).locator(".response-elapsed")).toBeVisible();
  const resumed = {
    ...recovery,
    id: "provider-resumed-a",
    createdAt: new Date().toISOString(),
    providerRecovery: {
      startedAt: new Date().toISOString(),
      phase: "resumed" as const,
      reason: "unknown" as const,
    },
  };
  f.replies.push({
    ...resumed,
    id: "provider-resumed-b",
    inputId: "waiting-b",
  });
  await f.update();
  await expect(waiting(page).getByRole("status")).toContainText("自动重试");
  f.replies.push(resumed);
  await f.update();
  await expect(waiting(page).getByRole("status")).toHaveText("等待回复…");
  await page.reload();
  await expect(waiting(page).getByRole("status")).toHaveText("等待回复…");
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
});

test("被后续批次承接的消息不是取消，不重复等待也不提供后续批次的停止按钮", async ({
  page,
}) => {
  const f = await setup(page);
  Object.assign(f.deliveries[0]!, {
    state: "merged",
    handoff: {
      signalId: "original-signal",
      sourceThreadId: "original-thread",
      destinationThreadId: "next-thread",
      destinationRootId: "next-root",
      destinationGeneration: 1,
    },
  });
  f.deliveries.push({
    inputId: "waiting-b",
    state: "cancelled",
    error: null,
    retryable: false,
  });
  await f.update();
  const merged = page.locator('article[data-input-id="waiting-a"]');
  await expect(merged).toContainText("并入后续处理");
  await expect(merged).not.toContainText("已取消");
  await expect(merged.getByRole("button", { name: /停止/ })).toHaveCount(0);
  await expect(waiting(page)).toHaveCount(0);
  await expect(
    page.locator('article[data-input-id="waiting-b"]'),
  ).toContainText("已取消");
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
});

test("同一输入的真实工具阶段可见，发送后耗时继续推进，断线不伪造模型阶段", async ({
  page,
}) => {
  const f = await setup(page);
  f.inputs[0]!.createdAt = new Date(Date.now() - 62000).toISOString();
  await f.update();
  await f.streamTool("running");
  await expect(waiting(page).getByRole("status")).toHaveText("正在执行工具…");
  const elapsed = waiting(page).locator(".response-elapsed");
  await expect(elapsed).toHaveText(/1 分 \d{2} 秒/);
  const before = await elapsed.textContent();
  await expect(elapsed).not.toHaveText(before!);
  await f.streamTool("success");
  await expect(waiting(page).getByRole("status")).toHaveText("等待回复…");
  await f.update(false);
  await expect(waiting(page).getByRole("status")).toHaveText(
    "连接中断，等待恢复",
  );
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
});

test("后续输入的回复不冒充前条完成；前条收到取消终态后移除等待并保留消息与草稿", async ({
  page,
}) => {
  const f = await setup(page);
  f.deliveries.push({
    inputId: "waiting-b",
    state: "completed",
    error: null,
    retryable: false,
  });
  f.replies.push({
    id: "second-reply",
    publicationKey: "second-reply",
    kind: "reply",
    text: "TEST 第二条输入的独立回复",
    ...f.scope(),
    artifactId: null,
    inputId: "waiting-b",
    rootId: "second-root",
    createdAt: "2026-09-22T00:01:00Z",
  });
  await f.update();
  const logo = page.locator(".sidebar .wordmark.agent-presence");
  const reply = page.locator('[data-message-id="second-reply"]');
  await expect(reply).toContainText("第二条输入的独立回复");
  await expect(waiting(page)).toBeVisible();
  await expect(logo).toHaveAttribute("data-state", "processing");
  f.deliveries[0]!.state = "cancelled";
  await f.update();
  await expect(waiting(page)).toHaveCount(0);
  await expect(waiting(page, "waiting-b")).toHaveCount(0);
  await expect(logo).toHaveAttribute("data-state", "idle");
  await expect(logo.locator(".brand-mark")).toHaveCSS("animation-name", "none");
  await expect(page.locator('[data-message-id="waiting-a"]')).toContainText(
    "TEST 首字反馈 1",
  );
  await expect(reply).toContainText("第二条输入的独立回复");
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
  await f.update();
  await expect(waiting(page)).toHaveCount(0);
  await expect(reply).toHaveCount(1);
});

test("视觉采样允许周期重合，但持续静止的画面必须失败", async () => {
  const frames = [
    Buffer.from("same"),
    Buffer.from("same"),
    Buffer.from("changed"),
  ];
  let captures = 0;
  await expectRenderedFrameChange(
    async () => frames[Math.min(captures++, frames.length - 1)]!,
    { timeout: 500, intervals: [5] },
  );
  expect(captures).toBe(3);
  let staticCaptures = 0;
  await expect(
    expectRenderedFrameChange(
      async () => {
        staticCaptures++;
        return Buffer.from("never changes");
      },
      { timeout: 100, intervals: [5] },
    ),
  ).rejects.toThrow("must change actual rendered pixels");
  expect(staticCaptures).toBeGreaterThan(2);
});

test("首字前的真实输入等待带动Logo，不被长期提醒遮住；首字接替、终态与减少动态正确", async ({
  page,
}, info) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const f = await setup(page);
  f.threads.push({
    id: "future-reminder",
    ...f.scope(),
    inputId: "old-reminder-input",
    rootId: "old-reminder-root",
    sessionId: "waiting-session",
    title: "TEST 下个月提醒",
    kind: "execution",
    lifecycle: "open",
    phase: "waiting",
    revision: 1,
    updatedAt: "2026-09-22T00:00:00Z",
  });
  await f.update();
  const logo = page.locator(".sidebar .wordmark.agent-presence");
  const mark = logo.locator(".brand-mark");
  await expect(waiting(page).getByRole("status")).toHaveText("等待回复…");
  await expect(page.locator(".agent-reply")).toHaveCount(0);
  await expect(logo).toHaveAttribute("data-state", "processing");
  await expect(logo).toHaveAttribute("data-working", "false");
  await expect(logo).toHaveAttribute("data-processing", "true");
  await expect(mark).toHaveCSS("animation-name", "subject-mark-breathe");
  const animation = () =>
    mark.evaluate((node) => {
      const live = node.getAnimations()[0]!;
      return {
        state: live.playState,
        time: Number(live.currentTime),
        transform: getComputedStyle(node).transform,
      };
    });
  const before = await animation();
  expect(before.state).toBe("running");
  await expect
    .poll(async () => (await animation()).time)
    .toBeGreaterThan(before.time + 300);
  await expect
    .poll(async () => (await animation()).transform)
    .not.toBe(before.transform);
  // A breathing animation revisits the same pixels: elapsed time alone cannot
  // guarantee that an arbitrary pair differs. Keep the actual-pixel assertion,
  // sampling across complete natural cycles without seeking or pausing CSS.
  const bounds = (await logo.boundingBox())!;
  const duration = await mark.evaluate((node) =>
    Number(node.getAnimations()[0]!.effect!.getTiming().duration),
  );
  expect(duration).toBeGreaterThan(0);
  expect(duration).toBeLessThanOrEqual(10_000);
  const samples: Array<
    Awaited<ReturnType<typeof animation>> & { sha256: string }
  > = [];
  try {
    await expectRenderedFrameChange(
      async () => {
        const observed = await animation();
        const frame = await page.screenshot({
          animations: "allow",
          clip: bounds,
          path: info.outputPath(
            samples.length ? "pending-later.png" : "pending-first.png",
          ),
        });
        samples.push({
          ...observed,
          sha256: createHash("sha256").update(frame).digest("hex"),
        });
        return frame;
      },
      { timeout: duration * 2 + 1000 },
    );
  } finally {
    await info.attach("pending-rendered-frame-samples", {
      body: JSON.stringify(samples),
      contentType: "application/json",
    });
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(mark).toHaveCSS("animation-name", "none");
  await expect(logo).toHaveAttribute("data-state", "processing");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await f.stream("实际首字");
  await expect(logo).toHaveAttribute("data-state", "working");
  await expect(waiting(page)).toHaveCount(0);
  await f.stream("实际首字", false);
  await f.update();
  // Even a delayed running delivery receipt must not revive the answered input.
  await expect(logo).toHaveAttribute("data-state", "waiting");
  await expect(mark).toHaveCSS("animation-name", "none");
  f.deliveries[0]!.state = "completed";
  await f.update();
  await expect(logo).toHaveAttribute("data-state", "waiting");
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
});

test("首字前有反馈，不依赖停止权限；首字接替提示，增量不缓冲、不清空草稿", async ({
  page,
}) => {
  const f = await setup(page);
  await expect(waiting(page)).toBeVisible();
  await expect(waiting(page).getByRole("status")).toHaveText("等待回复…");
  await expect(waiting(page).getByRole("button")).toHaveCount(0);
  await expect(page.locator(".agent-reply")).toHaveCount(0);
  await f.stream("");
  await expect(waiting(page)).toBeVisible();
  await expect(page.locator(".agent-reply")).toHaveCount(0);
  await f.stream("首字");
  await expect(waiting(page)).toHaveCount(0);
  const reply = page.locator('[data-message-id="waiting-reply"]');
  await expect(reply).toHaveAttribute("data-streaming", "true");
  await expect(reply).toContainText("首字");
  await f.stream("首字已经显示，后续文字继续到达。");
  await expect(reply).toContainText("后续文字继续到达");
  await f.stream("首字已经显示，后续文字继续到达。", false);
  f.deliveries[0]!.state = "completed";
  await f.update();
  await expect(waiting(page)).toHaveCount(0);
  await expect(reply).toContainText("首字已经显示");
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
});

test("等待、发送、断线、停止确认与终态不混淆，亮暗和减少动态均可读", async ({
  page,
}) => {
  const f = await setup(page);
  const delivery = f.deliveries[0]!;
  for (const [state, label] of [
    ["queued", "等待回复…"],
    ["sending", "正在发送…"],
    ["running", "等待回复…"],
  ] as const) {
    delivery.state = state;
    await f.update();
    await expect(waiting(page)).toContainText(label);
    await expect(page.locator(".sidebar .agent-presence")).toHaveAttribute(
      "data-state",
      state === "running" ? "processing" : "waiting",
    );
  }
  delivery.cancellable = true;
  await f.update();
  const stop = page
    .locator('[data-message-id="waiting-a"]')
    .getByRole("button", { name: "停止这次处理" });
  await expect(stop).toBeEnabled();
  for (const theme of ["light", "dark"]) {
    await page
      .locator(".app")
      .evaluate(
        (el, value) => el.setAttribute("data-appearance", value),
        theme,
      );
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 960 });
      await expect(waiting(page)).toBeInViewport();
      expect((await waiting(page).boundingBox())!.height).toBeLessThanOrEqual(
        56,
      );
      const [labelBox, butterflyBox, containerBox] = await Promise.all([
        waiting(page).locator(".response-label").boundingBox(),
        waiting(page).locator(".thinking-butterfly-perched").boundingBox(),
        waiting(page).boundingBox(),
      ]);
      expect(butterflyBox).not.toBeNull();
      expect(labelBox).not.toBeNull();
      expect(containerBox).not.toBeNull();
      expect(butterflyBox!.x).toBeGreaterThanOrEqual(
        labelBox!.x + labelBox!.width - 6,
      );
      expect(butterflyBox!.x + butterflyBox!.width).toBeLessThanOrEqual(
        containerBox!.x + containerBox!.width + 2,
      );
      await page.screenshot({
        path: `test-results/response-waiting-${theme}-${width}.png`,
      });
    }
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(waiting(page).locator(".thinking-butterfly-flight")).toHaveCSS(
    "animation-name",
    "none",
  );
  await expect(waiting(page).locator(".thinking-butterfly-wing-left")).toHaveCSS(
    "animation-name",
    "none",
  );
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(waiting(page).locator(".thinking-butterfly-flight")).toHaveCSS(
    "animation-name",
    "thinking-butterfly-hover",
  );
  await expect(waiting(page).locator(".thinking-butterfly-wing-left")).toHaveCSS(
    "animation-name",
    "thinking-butterfly-flap-left",
  );
  await page.locator("html").evaluate((el) => el.setAttribute("data-app-motion", "reduce"));
  await expect(waiting(page).locator(".thinking-butterfly-wing-left")).toHaveCSS(
    "animation-name",
    "none",
  );
  await page.locator("html").evaluate((el) => el.removeAttribute("data-app-motion"));
  await f.update(false);
  await expect(waiting(page)).toContainText("连接中断，等待恢复");
  await expect(waiting(page).locator(".thinking-butterfly-flight")).toHaveCSS(
    "animation-name",
    "none",
  );
  await expect(waiting(page).locator(".thinking-butterfly-wing-left")).toHaveCSS(
    "animation-name",
    "none",
  );
  await expect(stop).toBeDisabled();
  delivery.cancelRequested = true;
  await f.update(true);
  await expect(waiting(page)).toContainText("已请求停止，等待确认");
  await expect(
    page
      .locator('[data-message-id="waiting-a"]')
      .getByRole("button", { name: "已请求停止，等待确认" }),
  ).toBeDisabled();
  for (const state of ["cancelled", "failed", "completed"] as const) {
    delivery.state = state;
    await f.update();
    await expect(waiting(page)).toHaveCount(0);
  }
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
});

test("输出间歇末尾三点继续运动，结束与断线撤下；减少动态保留清晰静态提示", async ({
  page,
}) => {
  const f = await setup(page);
  await f.stream("已收到的正文，正在继续生成。");
  const reply = page.locator('[data-message-id="waiting-reply"]');
  const tail = reply.locator(".reply-content > p:last-child");
  const style = () =>
    tail.evaluate((el) => {
      const css = getComputedStyle(el, "::after");
      return {
        content: css.content,
        animation: css.animationName,
        position: css.backgroundPosition,
        width: css.width,
        height: css.height,
        background: css.backgroundImage,
      };
    });
  for (const theme of ["light", "dark"]) {
    await page
      .locator(".app")
      .evaluate(
        (el, value) => el.setAttribute("data-appearance", value),
        theme,
      );
    const before = await style();
    expect(before).toMatchObject({
      content: '""',
      animation: "stream-activity",
      width: "27px",
      height: "14px",
    });
    expect(before.background.match(/radial-gradient/g)).toHaveLength(3);
    // No new stream event: CSS motion must continue without a React update.
    await expect
      .poll(async () => (await style()).position)
      .not.toBe(before.position);
    await expect(tail).toHaveText("已收到的正文，正在继续生成。");
    await page.screenshot({
      path: `test-results/stream-activity-${theme}.png`,
    });
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await style()).toMatchObject({ content: '""', animation: "none" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page
    .locator("html")
    .evaluate((el) => el.setAttribute("data-app-motion", "reduce"));
  expect(await style()).toMatchObject({ content: '""', animation: "none" });
  await page
    .locator("html")
    .evaluate((el) => el.removeAttribute("data-app-motion"));
  await f.stream("已收到的正文，正在继续生成。", true, false);
  await f.update(false);
  await expect(reply).not.toHaveAttribute("data-stream-active", "true");
  expect((await style()).content).toBe("none");
  await expect(tail).toHaveText("已收到的正文，正在继续生成。");
  await f.update(true);
  await f.stream("已收到的正文，正在继续生成。", true, true);
  await expect(reply).toHaveAttribute("data-stream-active", "true");
  for (const [source, selector] of [
    ["- 列表末尾", ".reply-content > ul:last-child > li:last-child"],
    ["> 引用末尾", ".reply-content > blockquote:last-child > p:last-child"],
    [
      "```txt\n代码末尾\n```",
      ".reply-content > .markdown-code-block:last-child > pre > code",
    ],
    [
      "| 列 |\n| --- |\n| 表格末尾 |",
      ".reply-content > .markdown-table-scroll:last-child",
    ],
  ]) {
    await f.stream(source!);
    await expect
      .poll(
        () =>
          reply
            .locator(selector!)
            .evaluate((el) => getComputedStyle(el, "::after").animationName),
        { message: `真实流式标记：${source}` },
      )
      .toBe("stream-activity");
  }
  await f.stream("生成已经结束。", false);
  await expect(reply).not.toHaveAttribute("data-stream-active", "true");
  expect((await style()).content).toBe("none");
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
});

test("并发等待各自归属，补充送达不冒充新回复，结束线程没有补充入口", async ({
  page,
}) => {
  const f = await setup(page);
  f.deliveries.push({
    inputId: "waiting-b",
    state: "queued",
    error: null,
    retryable: false,
  });
  f.threads.push({
    ...f.scope(),
    id: "waiting-thread",
    kind: "dialogue_turn",
    inputId: "waiting-a",
    rootId: "waiting-root",
    sessionId: "fixture-session",
    title: "TEST 首字反馈 1",
    phase: "running",
    lifecycle: "open",
    revision: 1,
    updatedAt: "2026-09-22T00:00:00Z",
    continuation: {
      mode: "supplement",
      inputId: "waiting-a",
      threadId: "waiting-thread",
      generation: 1,
    },
  });
  await f.update();
  await expect(page.locator(".response-placeholder")).toHaveCount(2);
  const supplement = page
    .locator('[data-message-id="waiting-a"]')
    .getByRole("button", { name: "补充要求", exact: true });
  await expect(supplement).toHaveCount(0);
  f.threads[0]!.kind = "execution";
  await f.update();
  await expect(supplement).toBeEnabled();
  await page.locator('[data-message-id="waiting-a"]').hover();
  await supplement.hover();
  await expect(page.getByRole("tooltip")).toHaveText("补充要求");
  await supplement.click();
  await expect(page.getByRole("group", { name: "补充目标" })).toContainText(
    "TEST 首字反馈 1",
  );
  await expect(f.composer).toHaveValue("TEST 保留未发送草稿");
  await page.getByRole("button", { name: "取消补充，改为普通输入" }).click();
  f.deliveries[1]!.supplement = "delivered";
  f.threads[0]!.lifecycle = "closed";
  await f.update();
  await expect(supplement).toHaveCount(0);
  await expect(waiting(page, "waiting-b")).toHaveCount(0);
  await expect(waiting(page)).toBeVisible();
  // Only A's real text ends A's waiting; this is not a global spinner.
  await f.stream("A 的回复");
  await expect(waiting(page)).toHaveCount(0);
});

test("等待文案变长或变短时，栖蝶惊飞划弧跃迁至新位置并受减少动态约束", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const f = await setup(page);
  const butterfly = waiting(page).locator(".thinking-butterfly-perched");
  await expect(waiting(page).getByRole("status")).toHaveText("等待回复…");
  const initialBox = (await butterfly.boundingBox())!;

  const inspectScriptAnimations = () =>
    butterfly.evaluate((node) =>
      node
        .getAnimations()
        .filter((anim) => !(anim instanceof CSSAnimation))
        .map((anim) => ({
          playState: anim.playState,
          duration: Number(anim.effect?.getTiming().duration ?? 0),
          transforms:
            anim.effect && "getKeyframes" in anim.effect
              ? (anim.effect as KeyframeEffect)
                  .getKeyframes()
                  .map((kf) => String(kf.transform ?? ""))
              : [],
        })),
    );

  const scope = f.scope();
  f.threads.push({
    id: "hop-thread",
    kind: "execution",
    projectId: scope.projectId,
    conversationId: scope.conversationId,
    inputId: "waiting-a",
    rootId: "waiting-root",
    sessionId: "s",
    title: "read",
    summary: "正在读取第二章原文并核对已返回的段落范围",
    annotationProtocol: "on",
    phase: "running",
    lifecycle: "open",
    revision: 1,
    updatedAt: new Date().toISOString(),
  });
  await f.update();
  await f.streamTool("running", "hop-thread");
  await expect(waiting(page).getByRole("status")).toHaveText(
    "正在读取第二章原文并核对已返回的段落范围",
  );

  let forwardAnim: { duration: number; transforms: string[] } = {
    duration: 0,
    transforms: [],
  };
  await expect
    .poll(async () => {
      const anims = await inspectScriptAnimations();
      if (anims.length > 0 && anims[0]!.playState === "running") {
        forwardAnim = {
          duration: anims[0]!.duration,
          transforms: anims[0]!.transforms,
        };
        return true;
      }
      return false;
    })
    .toBe(true);
  expect(forwardAnim.duration).toBeGreaterThanOrEqual(1300);
  const ys = forwardAnim.transforms
    .map((t) => t.match(/translate3d\([^,]+,\s*(-?\d+(?:\.\d+)?)px/))
    .filter((m): m is RegExpMatchArray => Boolean(m))
    .map((m) => Number(m[1]));
  const minY = Math.min(...ys);
  expect(minY).toBeLessThanOrEqual(-24);
  const earlyQuarter = Math.max(1, Math.floor(ys.length * 0.25));
  const lateThreeQuarters = Math.floor(ys.length * 0.75);
  expect(ys.slice(0, earlyQuarter).some((y) => y <= minY * 0.75)).toBe(true);
  const dropIdx = ys.findIndex((y, idx) => idx > earlyQuarter && y >= minY * 0.15);
  expect(dropIdx).toBeGreaterThan(lateThreeQuarters);

  await expect
    .poll(async () => (await inspectScriptAnimations()).length, {
      timeout: 4500,
    })
    .toBe(0);
  const expandedBox = (await butterfly.boundingBox())!;
  const expandedLabelBox = (await waiting(page)
    .locator(".response-label")
    .boundingBox())!;
  expect(expandedBox.x).toBeGreaterThan(initialBox.x + 15);
  expect(expandedBox.x).toBeGreaterThanOrEqual(
    expandedLabelBox.x + expandedLabelBox.width - 6,
  );

  f.threads[0]!.summary = "正在读取…";
  f.threads[0]!.revision = 2;
  await f.update();
  await expect(waiting(page).getByRole("status")).toHaveText("正在读取…");
  await expect
    .poll(async () => {
      const anims = await inspectScriptAnimations();
      return anims.some((a) => a.playState === "running");
    })
    .toBe(true);
  await expect
    .poll(async () => (await inspectScriptAnimations()).length, {
      timeout: 4500,
    })
    .toBe(0);
  const returnedBox = (await butterfly.boundingBox())!;
  const returnedLabelBox = (await waiting(page)
    .locator(".response-label")
    .boundingBox())!;
  expect(returnedBox.x).toBeLessThan(expandedBox.x - 15);
  expect(returnedBox.x).toBeGreaterThanOrEqual(
    returnedLabelBox.x + returnedLabelBox.width - 6,
  );

  await page.emulateMedia({ reducedMotion: "reduce" });
  f.threads[0]!.summary = "正在读取第二章原文并核对已返回的段落范围";
  f.threads[0]!.revision = 3;
  await f.update();
  await expect(waiting(page).getByRole("status")).toHaveText(
    "正在读取第二章原文并核对已返回的段落范围",
  );
  expect(await inspectScriptAnimations()).toHaveLength(0);
});
