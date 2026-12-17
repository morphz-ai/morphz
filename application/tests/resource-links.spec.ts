import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

async function prepare(page: Page, extra = "") {
  let text = "";
  const fixture = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      deliveries: [],
      messages: [
        {
          id: "TEST-old-resource-message",
          ...fixture.scope,
          inputId: null,
          rootId: null,
          artifactId: null,
          kind: "reply" as const,
          createdAt: "2026-09-01T00:00:00Z",
          text,
        },
      ],
    },
  }));
  const target = (await fixture.client.createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId: fixture.spaces.deskId,
    title: `TEST 资源目标 ${randomUUID()}`,
    markdown: "TEST 原始第一版",
  })) as { contentId: string };
  await fixture.client.reviseDocument({
    commandId: randomUUID(),
    contentId: target.contentId,
    expectedRevision: 1,
    title: "TEST 资源目标第二版",
    markdown: "TEST 当前第二版",
  });
  text = [
    extra,
    `旧消息原 ID：${target.contentId}。`,
    `代码形式：\`${target.contentId}\`。`,
    `[确切第一版](morphz://content/${target.contentId}?revision=1)`,
    `[不可用内容](morphz://content/content_0000000000000000000000000000000000000000)`,
    "[本机测试文件](</tmp/TEST 资源 中文.md>) 与 `/tmp/TEST 100% #?.txt`。",
    "[不存在文件](file:///tmp/TEST-missing-resource.txt)",
  ].filter(Boolean).join("\n\n");
  let inputs = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/inputs(?:\?|$)/.test(request.url()))
      inputs++;
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const root = page.locator(
    '[data-message-id="TEST-old-resource-message"] .reply-content',
  );
  await expect(root).toBeVisible();
  return { fixture, target, root, inputs: () => inputs, text };
}

test("资源地址：复制、按权限直达和历史版本在桌面和窄屏一致", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          Reflect.set(window, "copiedLink", value);
        },
      },
    });
  });
  const copied = () => page.evaluate(() => Reflect.get(window, "copiedLink"));
  const shot = async (name: string) => {
    await expect(page.locator(".workspace-toast")).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath("address-" + name + ".png"),
      animations: "disabled",
    });
  };
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const taskId = randomUUID();
  const taskUri = "morphz://task/" + taskId;
  const { target, root, inputs, fixture } = await prepare(
    page,
    "请核对 " + taskUri + "。",
  );
  const uri = "morphz://content/" + target.contentId;
  await button("切换或接入通道").click();
  await expect(button("复制对话链接")).toBeVisible();
  await shot("conversation");
  await button("复制对话链接").click();
  const conversationUri =
    "morphz://conversation/" +
    fixture.scope.projectId +
    "/" +
    fixture.scope.conversationId;
  await expect.poll(copied).toBe(conversationUri);
  const searches: string[] = [];
  page.on("request", (request) => {
    if (
      /search/.test(request.url()) &&
      /morphz/i.test(decodeURIComponent(request.url()))
    )
      searches.push(request.url());
  });
  await fixture.client.createTask({
    commandId: randomUUID(),
    projectId: fixture.spaces.inboxId,
    taskId,
    title: "测试交付清单",
    assigneeId: null,
  });
  await root.getByRole("button", { name: taskUri, exact: true }).click();
  const detail = page.locator(".task-detail-pane");
  await expect(detail).toContainText("测试交付清单");
  await detail.getByRole("button", { name: "复制链接", exact: true }).click();
  await expect.poll(copied).toBe(taskUri);
  await shot("task");
  await button("资料").click();
  const row = button("打开内容：TEST 资源目标第二版").first();
  await expect(row).toBeVisible();
  await row.click({ button: "right" });
  const menu = page.getByRole("menuitem", { name: "复制链接", exact: true });
  await expect(menu).toBeVisible();
  await shot("context");
  await menu.click();
  await expect.poll(copied).toBe(uri);
  await row.click();
  await expect(page.locator(".object-paper .document-body")).toHaveText(
    "TEST 当前第二版",
  );
  await button("资料操作：TEST 资源目标第二版").click();
  await expect(button("复制此版本链接")).toBeVisible();
  await shot("document");
  const options = page.getByRole("group", { name: "资料操作" });
  expect(
    await options.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await button("复制此版本链接").click();
  await expect.poll(copied).toBe(uri + "?revision=2");
  await button("资料操作：TEST 资源目标第二版").click();
  await button("复制资料 ID").click();
  await expect.poll(copied).toBe(target.contentId);
  await button("搜索资料").click();
  const input = page.getByRole("textbox", { name: "全文搜索" });
  await input.fill(target.contentId);
  await expect(page.getByRole("button", { name: /打开资料/ })).toBeVisible();
  await input.fill(uri + "?revision=1");
  await expect(
    page.getByRole("button", { name: /打开资料 · v1/ }),
  ).toBeVisible();
  await shot("search");
  await input.press("Enter");
  await expect(page.locator(".object-paper .document-body")).toHaveText(
    "TEST 原始第一版",
  );
  await button("复制此版本链接").click();
  await expect.poll(copied).toBe(uri + "?revision=1");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("history-mobile");
  const overlapping = await page.locator(".object-toolbar").evaluate((el) => {
    const other = document.querySelector(".topbar .top-actions");
    return (
      !!other &&
      el.getBoundingClientRect().right > other.getBoundingClientRect().left + 1
    );
  });
  expect(overlapping).toBe(false);
  await page.setViewportSize({ width: 1440, height: 960 });
  await button("搜索资料").click();
  await input.fill(uri + "?revision=0");
  await expect(page.getByText(/无法识别这个 Morphz 链接/)).toBeVisible();
  await input.press("Enter");
  await expect(input).toBeVisible();
  await input.fill(taskUri);
  await input.press("Enter");
  await expect(detail).toContainText("测试交付清单");
  const projectId = randomUUID();
  await fixture.client.createProject(
    "资料链接测试项目",
    randomUUID(),
    projectId,
  );
  await button("搜索资料").click();
  const projectUri = "morphz://project/" + projectId;
  await input.fill(projectUri);
  await input.press("Enter");
  await expect(page.getByLabel("资料链接测试项目项目主页")).toBeVisible();
  await page
    .locator(".topbar")
    .getByRole("button", { name: "项目操作：资料链接测试项目" })
    .click();
  await shot("project");
  await page
    .getByRole("group", { name: "项目操作", exact: true })
    .getByRole("button", { name: "复制链接", exact: true })
    .click();
  await expect.poll(copied).toBe(projectUri);
  await button("搜索资料").click();
  await input.fill(conversationUri);
  await input.press("Enter");
  await expect(root).toBeVisible();
  expect(searches).toEqual([]);
  expect(inputs()).toBe(0);
});

test("old message raw/inline IDs resolve authorized current content; exact revision is not silently replaced", async ({
  page,
}) => {
  const { target, root, inputs, text } = await prepare(page);
  const sourceURL = page.url();
  const original = await root.innerText();
  const id = root.getByRole("button", { name: target.contentId, exact: true });
  await expect(id).toHaveCount(2);
  await id.first().click();
  await expect(page.locator(".object-paper .document-body")).toHaveText(
    "TEST 当前第二版",
  );
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await root.getByRole("button", { name: "确切第一版", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".object-paper .document-body")).toHaveText(
    "TEST 原始第一版",
  );
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await root.getByRole("button", { name: "不可用内容", exact: true }).click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: /无法读取|不存在|不可用|无权/ })
      .first(),
  ).toBeVisible();
  expect(await root.innerText()).toBe(original);
  expect(text).toContain(target.contentId);
  expect(page.url()).toBe(sourceURL);
  expect(inputs()).toBe(0);
});

test("native path bridge is click-only, decodes once, reports errors, and preserves the composer and page", async ({
  page,
}, info) => {
  const fileReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/session-files/read")
      fileReads.push(request.method());
  });
  await page.addInitScript(() => {
    const calls: string[] = [];
    Reflect.set(window, "resourceFileCalls", calls);
    window.morphzDesktop = {
      openLocalFile: async (path: string) => {
        calls.push(path);
        if (path.includes("missing"))
          throw new Error(
            "Error invoking remote method 'open-local-file': Error: TEST 文件不存在或已移动，请核对路径后重试。",
          );
        return { action: "opened" };
      },
    } as typeof window.morphzDesktop;
  });
  const { root, inputs } = await prepare(page);
  const sourceURL = page.url();
  // Use the actual shared composer, not a test-only input.
  const input = page.locator("textarea").filter({ visible: true }).last();
  await input.fill("TEST 未发送草稿必须保持");
  expect(
    await page.evaluate(() => Reflect.get(window, "resourceFileCalls")),
  ).toEqual([]);
  await root.getByRole("button", { name: "本机测试文件", exact: true }).click();
  await root
    .getByRole("button", { name: "/tmp/TEST 100% #?.txt", exact: true })
    .click();
  expect(
    await page.evaluate(() => Reflect.get(window, "resourceFileCalls")),
  ).toEqual(["/tmp/TEST 资源 中文.md", "/tmp/TEST 100% #?.txt"]);
  await root.getByRole("button", { name: "不存在文件", exact: true }).click();
  await expect(root.getByRole("alert")).toContainText("文件不存在或已移动");
  await expect(root.getByRole("alert")).not.toContainText("remote method");
  await expect(root.getByRole("dialog")).toHaveCount(0);
  expect(
    await page.evaluate(() => Reflect.get(window, "resourceFileCalls")),
  ).toEqual([
    "/tmp/TEST 资源 中文.md",
    "/tmp/TEST 100% #?.txt",
    "/tmp/TEST-missing-resource.txt",
  ]);
  expect(fileReads).toEqual([]);
  await expect(input).toHaveValue("TEST 未发送草稿必须保持");
  expect(page.url()).toBe(sourceURL);
  expect(inputs()).toBe(0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 960 });
    await root
      .getByRole("button", { name: "本机测试文件", exact: true })
      .scrollIntoViewIfNeeded();
    expect(
      await root.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: info.outputPath(`resource-links-${width}.png`),
    });
  }
});
