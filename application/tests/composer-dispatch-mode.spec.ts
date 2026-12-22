import { test, expect } from "./project-conversation-fixture.js";
import { openInput } from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";

test("按住修饰键实时预览发送方式，松开和切走窗口都恢复，不改变草稿", async ({
  page,
  messageHost,
}, info) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true }).click();
  const input = await openInput(page);
  const draft = "再查一下周末的天气。";
  await input.fill(draft);
  const send = page.locator("button.send[data-dispatch-mode]");
  await send.hover();
  await expect(page.getByRole("tooltip")).toHaveText("发送");
  const before = await send.boundingBox();
  await page.keyboard.down("Alt");
  await expect(send).toHaveAccessibleName("并发发送");
  await expect(send.locator(".send-parallel path")).toHaveCount(2);
  await expect(page.getByRole("tooltip")).toHaveText("并发发送");
  await expect(input).toBeFocused();
  expect(await send.boundingBox()).toEqual(before);
  await page.screenshot({ path: info.outputPath("parallel.png"), animations: "disabled" });
  await page.keyboard.up("Alt");
  await expect(send).toHaveAccessibleName("发送消息");
  await expect(page.getByRole("tooltip")).toHaveText("发送");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.down("Alt");
  await expect(send).toHaveAccessibleName("并发发送");
  await expect(send.locator(".send-parallel path").first()).toHaveCSS("animation-name", "none");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(send).toHaveAccessibleName("发送消息");
  await page.keyboard.up("Alt");
  await expect(input).toHaveValue(draft);
  expect(messageHost.deliveries()).toHaveLength(0);
  await input.press("Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(1);
  const first = structuredClone(messageHost.deliveries()[0]);
  await input.fill("等这轮回复结束后再整理。");
  await page.keyboard.down("ControlOrMeta");
  await expect(send).toHaveAccessibleName("跟进发送");
  await send.click();
  await page.keyboard.up("ControlOrMeta");
  await expect.poll(() => messageHost.deliveries().length).toBe(2);
  await input.fill("再给一份清单。");
  await input.press("ControlOrMeta+Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(3);
  expect(messageHost.deliveries()[0]).toEqual(first);
  for (const item of messageHost.deliveries().slice(1)) {
    expect(item.request.activation.dispatch_mode).toBe("follow_up");
    expect(item.request.activation).not.toHaveProperty("interrupt_if_pending");
  }
});

test("输入设置对调按键后，刷新仍按同一规则预览、点击和回车发送", async ({
  page,
  messageHost,
}, info) => {
  await page.goto("/");
  await page.getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true }).click();
  const input = await openInput(page);
  await input.fill("改快捷键时保留这条草稿");
  const settings = await openSettings(page, "输入");
  await expect(settings.getByLabel("打断快捷键")).toHaveValue("primary");
  await expect(settings.getByLabel("并发快捷键")).toHaveValue("option");
  await expect(settings.getByLabel("跟进快捷键")).toHaveValue("modifier");
  await settings.screenshot({ path: info.outputPath("settings.png"), animations: "disabled" });
  await settings.getByLabel("跟进快捷键").selectOption("option");
  await expect(settings.getByLabel("并发快捷键")).toHaveValue("modifier");
  await page.setViewportSize({ width: 375, height: 800 });
  await page.emulateMedia({ colorScheme: "dark" });
  await settings.getByLabel("跟进快捷键").evaluate((el) =>
    el.scrollIntoView({ block: "center", behavior: "instant" }),
  );
  await expect(settings.getByLabel("跟进快捷键")).toBeInViewport({ ratio: 1 });
  expect(await settings.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await settings.screenshot({ path: info.outputPath("narrow.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(input).toHaveValue("改快捷键时保留这条草稿");
  const send = page.locator("button.send[data-dispatch-mode]");
  await page.keyboard.down("Alt");
  await expect(send).toHaveAccessibleName("跟进发送");
  await send.click();
  await page.keyboard.up("Alt");
  await expect.poll(() => messageHost.deliveries().length).toBe(1);
  await input.fill("下一条也跟进");
  await input.press("Alt+Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(2);
  await input.fill("独立进行");
  await input.press("ControlOrMeta+Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(3);
  expect(messageHost.deliveries().map((item) => item.request.activation.dispatch_mode))
    .toEqual(["follow_up", "follow_up", "parallel"]);
});

test("普通发送默认打断，Option/Alt 手势显式并发且不改变下一次默认", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const input = await openInput(page);
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  const expected: string[] = [];
  for (const [gesture, mode, interruptPrevious] of [
    ["Enter", "interrupt", false],
    ["Enter", "interrupt", true],
    ["Alt+Enter", "parallel", false],
    ["Enter", "interrupt", false],
    ["alt-click", "parallel", false],
    ["click", "interrupt", false],
    ["click", "interrupt", true],
  ] as const) {
    const body = `TEST ${gesture} ${expected.length} 只记录输入不执行外部工作`;
    await input.fill(body);
    if (!expected.length) {
      // The shared tooltip replaced native title hints. Keep the actual
      // dispatch assertions below; adapting the hint must not skip them.
      await expect(send).not.toHaveAttribute("title", /.+/);
      await send.hover();
      await expect(page.getByRole("tooltip")).toHaveText("发送");
      await input.hover();
      await input.focus();
      await expect(page.getByRole("tooltip")).not.toBeVisible();
    }
    if (gesture === "click") await send.click();
    else if (gesture === "alt-click") await send.click({ modifiers: ["Alt"] });
    else await input.press(gesture);
    expected.push(mode);
    await expect(input).toBeEmpty();
    await expect
      .poll(() => messageHost.deliveries().length)
      .toBe(expected.length);
    const admitted = messageHost.deliveries();
    expect(
      admitted.map((item) => item.requestedDispatchMode),
    ).toEqual(expected);
    const current = admitted.at(-1)!.request.activation;
    expect(current.dispatch_mode).toBe(
      mode === "parallel" ? "parallel" : interruptPrevious ? "interrupt" : undefined,
    );
    if (interruptPrevious) {
      expect(current).toHaveProperty("interrupt_if_pending", {
        client_message_id: admitted.at(-2)!.inputId,
      });
    } else {
      expect(current).not.toHaveProperty("interrupt_if_pending");
    }
    expect(admitted.at(-1)!.platformSource.body).toBe(body);
  }
  const before = structuredClone(messageHost.deliveries());
  await input.fill("TEST 后续草稿不被旧消息或刷新改写");
  await page.reload();
  await expect(input).toHaveValue("TEST 后续草稿不被旧消息或刷新改写");
  expect(messageHost.deliveries()).toEqual(before);
});

test("发送偏好保留 Enter 换行；Alt Enter 并发和 Mod Enter 打断都走真实 Host", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const input = await openInput(page);
  await input.fill("TEST 设置快捷键时保留草稿");
  const settings = await openSettings(page, "输入");
  await settings.getByLabel("发送快捷键").selectOption("mod-enter");
  await page.keyboard.press("Escape");
  await openInput(page);
  await input.press("Enter");
  await input.press("Shift+Enter");
  await expect(input).toHaveValue("TEST 设置快捷键时保留草稿\n\n");
  expect(messageHost.deliveries()).toHaveLength(0);
  await input.press("Alt+Enter");
  await expect(input).toBeEmpty();
  await expect.poll(() => messageHost.deliveries().length).toBe(1);
  expect(messageHost.deliveries()[0]!.request.activation.dispatch_mode).toBe(
    "parallel",
  );
  await input.fill("TEST 尊重 Mod Enter 发送偏好");
  await input.press("ControlOrMeta+Enter");
  await expect(input).toBeEmpty();
  await expect.poll(() => messageHost.deliveries().length).toBe(2);
  const next = messageHost.deliveries()[1]!;
  expect(next.requestedDispatchMode).toBe("interrupt");
  expect(next.request.activation.dispatch_mode).toBeUndefined();
  expect(next.request.activation).not.toHaveProperty("interrupt_if_pending");
  await input.fill("TEST 连续 Mod Enter 只打断前一条普通输入");
  await input.press("ControlOrMeta+Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(3);
  expect(messageHost.deliveries()[2]!.request.activation).toMatchObject({
    dispatch_mode: "interrupt",
    interrupt_if_pending: { client_message_id: next.inputId },
  });
  await input.fill("TEST 跟进在 Enter 换行时仍有独立快捷键");
  await input.press("ControlOrMeta+Shift+Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(4);
  const follow = messageHost.deliveries()[3]!.request.activation;
  expect(follow.dispatch_mode).toBe("follow_up");
  expect(follow).not.toHaveProperty("interrupt_if_pending");
});

test("并发手势也保留输入法、重复键及多修饰键守门，断线不发送", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const input = await openInput(page);
  const body = "TEST 并发快捷键不可误发输入法正文";
  await input.fill(body);
  for (const guard of [
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
  ]) {
    await input.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      altKey: true,
      ...guard,
    });
    await expect(input).toHaveValue(body);
    expect(messageHost.deliveries()).toHaveLength(0);
  }
  await page.context().setOffline(true);
  try {
    // A browser network flag / lost change-hint stream is not proof that the
    // Host RPC channel is unavailable (Desktop can still use its local bridge).
    // Foreground reconciliation performs the actual failed HTTP read first;
    // it must preserve this draft and gate subsequent keyboard submissions.
    const failedHostRead = page.waitForEvent("requestfailed", {
      predicate: (request) =>
        new URL(request.url()).pathname === "/api/platform/bootstrap",
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await failedHostRead;
    await expect(
      page.getByRole("button", { name: "发送消息", exact: true }),
    ).toBeDisabled();
    await input.press("Alt+Enter");
    await expect(input).toHaveValue(body);
    expect(messageHost.deliveries()).toHaveLength(0);
  } finally {
    await page.context().setOffline(false);
  }
});

async function openQueuedInputComment(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const input = await openInput(page);
  const original = "TEST 前一条仍在排队，评论不得取消它";
  await input.fill(original);
  await input.press("Enter");
  const text = page.locator("[data-message-id] [data-quotable]").filter({
    hasText: original,
  });
  await expect(text).toBeVisible();
  await text.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.getByRole("button", { name: "加入对话", exact: true }).click();
  const comment = page.getByLabel("引用 1 的评论（可选）");
  await expect(comment).toBeFocused();
  return { input, comment, original };
}

test("评论框 Option Enter 通过原 Host 并发发送，前一条输入与投递保持不变", async ({
  page,
  messageHost,
}) => {
  const { input, comment, original } = await openQueuedInputComment(page);
  const before = structuredClone(messageHost.deliveries()[0]!);
  const text = "TEST 评论直接并发发送，不取消前一条";
  await comment.fill(text);
  await comment.press("Alt+Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(2);
  const after = messageHost.deliveries();
  expect(after[0]).toEqual(before);
  expect(after[1]!.request.activation.dispatch_mode).toBe("parallel");
  expect(after[1]!.platformSource).toMatchObject({
    body: "",
    textQuotes: [{ text: original, comment: text }],
  });
  await expect(comment).toHaveCount(0);
  await input.fill("TEST 下一条普通发送不继承并发");
  await input.press("Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(3);
  const next = messageHost.deliveries()[2]!;
  expect(next.requestedDispatchMode).toBe("interrupt");
  expect(next.request.activation.dispatch_mode).toBeUndefined();
  expect(next.request.activation).not.toHaveProperty("interrupt_if_pending");
});

test("评论 Shift+Enter 保留换行，输入法/重复键/混合修饰键不误发，默认 Enter 直接发送", async ({
  page,
  messageHost,
}) => {
  const { comment, original } = await openQueuedInputComment(page);
  await comment.fill("TEST 多行评论");
  await comment.press("Shift+Enter");
  const body = "TEST 多行评论\n";
  await expect(comment).toHaveValue(body);
  for (const guard of [
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
    { ctrlKey: true, altKey: true },
    { metaKey: true, altKey: true },
    { shiftKey: true, altKey: true },
  ]) {
    await comment.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      ...guard,
    });
    await expect(comment).toHaveValue(body);
    expect(messageHost.deliveries()).toHaveLength(1);
  }
  await comment.press("Enter");
  await expect.poll(() => messageHost.deliveries().length).toBe(2);
  const sent = messageHost.deliveries()[1]!;
  expect(sent.requestedDispatchMode).toBe("interrupt");
  expect(sent.platformSource.textQuotes?.[0]).toMatchObject({
    text: original,
    comment: body,
  });
});
