import { openSettings } from "./settings-helpers.js";
import type { Page } from "@playwright/test";
import {
  test,
  expect,
  conversationState,
  seedConversationDocument,
} from "./project-conversation-fixture.js";
import {
  hoverProjectHeading,
  openInput,
  openExecutionPanel,
  openExchangeReading,
  openWorkspaceDesk,
  reloadWorkspace,
  waitForWorkspaceMount,
} from "./interaction-helpers.js";
import { openLibrary } from "./application-helpers.js";
import { applicationTokenHeader } from "../packages/core/src/application-names.js";

test("新建只开草稿：反复点击与刷新不建空会话，首发失败可重试，迟到回执不抢导航", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  const title = `延迟创建验收-${crypto.randomUUID().slice(0, 8)}`;
  await newProject(page, title);
  const initial = await conversationState(page);
  const initialInputs = messageHost.deliveries().length;
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "对话", exact: true }).click();
  await (await openInput(page)).fill("保留全局草稿");
  const group = page.getByRole("group", {
    name: title + "的会话",
    exact: true,
  });
  const create = group.getByRole("button", {
    name: "新建项目对话：" + title,
    exact: true,
  });
  await expect(create.locator("svg.lucide-square-pen")).toBeVisible();
  await expect(create.locator("svg.lucide-plus")).toHaveCount(0);
  let creates = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/platform/conversations/start")
    )
      creates++;
  });
  await hoverProjectHeading(group);
  await create.click();
  await expect(page).toHaveTitle(title + " — Morphz");
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("");
  await hoverProjectHeading(group);
  await create.dblclick();
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await expect(group.locator(".conversation-choice")).toHaveCount(0);
  expect((await conversationState(page)).conversations).toEqual(
    initial.conversations,
  );
  await (await openInput(page)).fill("首条独立消息");
  await expect(group.getByLabel("继续草稿：对话 1")).toBeVisible();
  await hoverProjectHeading(group);
  await create.click();
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await expect(await openInput(page)).toHaveValue("首条独立消息");
  await page.reload();
  await expect(await openInput(page)).toHaveValue("首条独立消息");
  expect((await conversationState(page)).conversations).toEqual(
    initial.conversations,
  );
  const sendIds: string[] = [];
  await page.route("**/api/platform/messages", async (route) => {
    sendIds.push(route.request().postDataJSON().commandId);
    await route.fulfill({
      status: 503,
      json: { message: "测试：发送暂不可用" },
    });
  });
  await expect(page.getByLabel("发送消息", { exact: true })).toBeEnabled();
  await page.getByLabel("AI 输入内容").press("Enter");
  const firstBubble = page
    .locator(".human-message")
    .filter({ hasText: "首条独立消息" });
  const retry = firstBubble.getByRole("button", {
    name: "重新发送消息",
    exact: true,
  });
  await expect(firstBubble).toHaveAttribute("data-submission-state", "failed");
  await expect(retry).toHaveAttribute("title", /发送暂不可用/);
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("");
  expect((await conversationState(page)).conversations).toEqual(
    initial.conversations,
  );
  expect(messageHost.deliveries()).toHaveLength(initialInputs);
  await page.unroute("**/api/platform/messages");
  await page.route("**/api/platform/messages", async (route) => {
    sendIds.push(route.request().postDataJSON().commandId);
    await route.continue();
  });
  await retry.click();
  await expect(
    group.getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("");
  await expect(page.locator(".topbar .conversation-switch")).toHaveCount(0);
  const first = await conversationState(page);
  expect(messageHost.deliveries()).toHaveLength(initialInputs + 1);
  expect(first.conversations).toHaveLength(initial.conversations.length + 1);
  expect(sendIds).toHaveLength(2);
  expect(sendIds[1]).toBe(sendIds[0]);
  expect(creates).toBe(0);
  await nav.getByRole("button", { name: "对话", exact: true }).click();
  await expect(await openInput(page)).toHaveValue("保留全局草稿");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived = false;
  await page.unroute("**/api/platform/messages");
  await page.route("**/api/platform/messages", async (route) => {
    arrived = true;
    await gate;
    await route.continue();
  });
  await hoverProjectHeading(group);
  await create.dblclick();
  await (await openInput(page)).fill("迟到的首条消息");
  await page.getByLabel("AI 输入内容").press("Enter");
  await expect.poll(() => arrived).toBe(true);
  await nav.getByRole("button", { name: /^事项/ }).click();
  release();
  await expect(
    group.getByLabel("打开对话：对话 2", { exact: true }),
  ).toBeVisible();
  await expect(page).toHaveTitle("事项 — Morphz");
  const after = await conversationState(page);
  expect(after.conversations.length).toBe(first.conversations.length + 1);
  expect(messageHost.deliveries()).toHaveLength(initialInputs + 2);
  await group.getByLabel("打开对话：对话 2", { exact: true }).click();
  await expect(
    group.getByLabel("打开对话：对话 2", { exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await group.getByLabel("对话操作：对话 2", { exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByLabel("重命名：对话 2", { exact: true }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByLabel("归档：对话 2", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    group.getByLabel("对话操作：对话 2", { exact: true }),
  ).toBeFocused();
});

async function newProject(page: Page, title: string) {
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await page.getByLabel("项目名称", { exact: true }).fill(title);
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await expect(
    page.locator('.sidebar-project[data-active="true"] .project-link'),
  ).toHaveText(title);
  await expect(page.locator(".topbar .conversation-switch")).toHaveCount(0);
}
const projectGroup = (page: Page) =>
  page.locator('.sidebar-project[data-active="true"]');
async function choose(page: Page, title: string) {
  await projectGroup(page)
    .getByRole("button", { name: `打开对话：${title}`, exact: true })
    .click();
}
test("从项目搜索打开其他空间对象后，点击项目或草稿回到正确工作范围", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  const title = "跨空间草稿返回-" + crypto.randomUUID().slice(0, 8);
  await newProject(page, title);
  const group = page.getByRole("group", {
    name: title + "的会话",
    exact: true,
  });
  await (await openInput(page)).fill("默认项目草稿，不发送");
  await hoverProjectHeading(group);
  await group.getByLabel("新建项目对话：" + title, { exact: true }).click();
  await (await openInput(page)).fill("命名会话草稿，不发送");
  const draft = group.getByLabel("继续草稿：对话 1", { exact: true });
  await expect(draft).toBeVisible();
  const boot = await conversationState(page);
  const before = messageHost.deliveries();
  const workspaceId = (await boot.source.ensurePersonalSpaces()).deskId;
  const objectTitle = "其他空间的阅读对象-" + crypto.randomUUID().slice(0, 8);
  await seedConversationDocument(
    messageHost,
    workspaceId,
    objectTitle,
    "只读验收原文，不修改。",
  );
  const openOtherObject = async () => {
    await page.getByRole("button", { name: "搜索资料", exact: true }).click();
    await page.getByLabel("全文搜索", { exact: true }).fill(objectTitle);
    await page
      .getByRole("dialog", { name: "搜索资料", exact: true })
      .locator(".search-result-open")
      .click();
    await expect(page).toHaveTitle(objectTitle + " — Morphz");
    await expect(page.locator(".object-paper > h1")).toHaveText(objectTitle);
  };
  await openOtherObject();
  await draft.click();
  await expect(page).toHaveTitle(title + " — Morphz");
  await expect(await openInput(page)).toHaveValue("命名会话草稿，不发送");
  await expect(page.locator(".composer .composer-scope-label")).toHaveText(
    title,
  );
  await expect(page.locator(".object-paper > h1")).toHaveCount(0);
  await openOtherObject();
  await group.locator(".project-link").click();
  await expect(page).toHaveTitle(title + " — Morphz");
  await expect(await openInput(page)).toHaveValue("默认项目草稿，不发送");
  const after = await conversationState(page);
  expect(messageHost.deliveries()).toEqual(before);
  expect(after.conversations).toEqual(boot.conversations);
});
test("未发送草稿不建空会话，可恢复；附件首发丢回执后由权威历史确认，重复命令不重复", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  await newProject(page, "首发边界验收");
  const boot = await conversationState(page);
  const group = projectGroup(page);
  await (await openInput(page)).fill("默认会话的未发送草稿");
  await hoverProjectHeading(group);
  await group.getByLabel("新建项目对话：首发边界验收").click();
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("");
  await reloadWorkspace(page);
  await expect(group.locator(".conversation-choice")).toHaveCount(0);
  expect((await conversationState(page)).conversations).toEqual(
    boot.conversations,
  );
  await page.getByLabel("消息附件文件").setInputFiles({
    name: "首发附件.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("只有附件的首条消息"),
  });
  await expect(page.getByLabel("消息附件", { exact: true })).toContainText(
    "首发附件.txt",
  );
  await group.locator(".project-link").click();
  await group.getByLabel("继续草稿：对话 1").click();
  await page.reload();
  await openInput(page);
  await expect(page.getByLabel("消息附件", { exact: true })).toContainText(
    "首发附件.txt",
  );
  const before = await conversationState(page);
  const beforeInputs = messageHost.deliveries().length;
  let dropped = false;
  const sendIds: string[] = [];
  let firstCommand: { commandId: string; operation: unknown } | undefined;
  await page.route("**/api/platform/messages", async (route) => {
    sendIds.push(route.request().postDataJSON().commandId);
    firstCommand ??= route.request().postDataJSON();
    if (
      route.request().postDataJSON().operation.type !== "record-input" ||
      dropped
    )
      return route.continue();
    dropped = true;
    const committed = await route.fetch();
    expect(committed.status()).toBe(202);
    await route.fulfill({
      status: 503,
      json: { message: "测试：已提交但回执丢失" },
    });
  });
  await page.getByLabel("发送消息", { exact: true }).click();
  await expect(group.getByLabel("打开对话：对话 1")).toHaveAttribute(
    "aria-current",
    "true",
  );
  const confirmed = page.locator(
    `.human-message[data-input-id="${firstCommand!.commandId}"]`,
  );
  await expect(
    confirmed.getByRole("button", {
      name: "预览附件 首发附件.txt",
      exact: true,
    }),
  ).toBeVisible();
  // Once authoritative history confirms acceptance, do not show a false
  // failure or move the already-submitted attachment back into the composer.
  await expect(confirmed).not.toHaveAttribute(
    "data-submission-state",
    "failed",
  );
  await expect(
    confirmed.getByRole("button", { name: "重新发送消息", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.locator(".composer").getByLabel("消息附件", { exact: true }),
  ).toHaveCount(0);
  expect(sendIds).toHaveLength(1); // No implicit resend to learn the receipt.
  await hoverProjectHeading(group);
  await group.getByLabel("新建项目对话：首发边界验收").click();
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("");
  await expect(
    page.locator(".composer").getByLabel("消息附件", { exact: true }),
  ).toHaveCount(0);
  // Exercise the real Host's retry boundary using the exact captured command,
  // even though the UI correctly no longer asks the user to retry acceptance.
  const duplicate = await page.request.post(
    `${messageHost.origin}/api/platform/messages`,
    {
      headers: {
        Origin: messageHost.origin,
        [applicationTokenHeader]: before.source.boot.csrfToken,
      },
      data: firstCommand,
    },
  );
  expect(duplicate.status(), await duplicate.text()).toBe(202);
  expect(await duplicate.json()).toMatchObject({
    commandId: firstCommand!.commandId,
    entityId: firstCommand!.commandId,
  });
  const after = await conversationState(page);
  expect(messageHost.deliveries()).toHaveLength(beforeInputs + 1);
  expect(after.conversations).toHaveLength(before.conversations.length + 1);
  expect(sendIds).toHaveLength(1);
  const sent = messageHost.input(messageHost.deliveries().at(-1)!.inputId);
  expect(sent.body).toBe("");
  expect(sent.attachments).toHaveLength(1);
  await group.locator(".project-link").click();
  await expect(await openInput(page)).toHaveValue("默认会话的未发送草稿");
});
test("项目本身选默认会话，子项只列显式 Session；折叠不切换，刷新保留，目录进入回默认", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  const title = "项目入口与会话选择验收";
  await newProject(page, title);
  const group = page.getByRole("group", {
    name: title + "的会话",
    exact: true,
  });
  const parent = group.locator(".project-link");
  await expect(parent).toHaveAttribute("aria-current", "true");
  await expect(group.locator(".conversation-choice")).toHaveCount(0);
  let box = await openInput(page);
  await box.fill("入口默认消息");
  await box.press("Enter");
  await openExchangeReading(page);
  await expect(page.getByRole("log")).toContainText("入口默认消息");
  await box.fill("项目默认草稿");
  await hoverProjectHeading(group);
  await group.getByLabel("新建项目对话：" + title, { exact: true }).click();
  const child = group.getByLabel("打开对话：对话 1", { exact: true });
  await expect(child).toHaveCount(0);
  await expect(group.locator(".conversation-choice")).toHaveCount(0);
  await expect(
    group.getByLabel("打开对话：持续对话", { exact: true }),
  ).toHaveCount(0);
  await expect(parent).not.toHaveAttribute("aria-current", "true");
  box = await openInput(page);
  await box.fill("入口独立消息");
  await box.press("Enter");
  await openExchangeReading(page);
  await expect(page.getByRole("log")).toContainText("入口独立消息");
  await expect(child).toHaveAttribute("aria-current", "true");
  await box.fill("独立会话草稿");
  const before = await conversationState(page);
  const beforeInputs = messageHost.deliveries();
  const project = before.projects.find((p) => p.title === title)!;
  const defaultId = (await before.source.ensurePersonalSpaces()).dialogueId;
  const named = before.conversations.find(
    (c: any) => c.projectId === project.id && c.id !== project.id,
  )!;
  expect(
    beforeInputs
      .map((i) => messageHost.input(i.inputId))
      .find((i) => i.body === "入口默认消息"),
  ).toMatchObject({
    projectId: project.id,
    conversationId: defaultId,
  });
  expect(
    beforeInputs
      .map((i) => messageHost.input(i.inputId))
      .find((i) => i.body === "入口独立消息"),
  ).toMatchObject({
    projectId: project.id,
    conversationId: named.id,
  });
  // Project-default navigation metadata is retained. It is not a separate
  // personal Runtime Session and must not be listed as a named child.
  expect(before.conversations.find((c) => c.id === project.id)).toMatchObject({
    projectId: project.id,
    kind: "default",
  });
  await group.getByLabel("收起项目会话：" + title).click();
  await expect(group.locator(".conversation-choice")).toHaveCount(0);
  await expect(await openInput(page)).toHaveValue("独立会话草稿");
  await openExchangeReading(page);
  await expect(page.getByRole("log")).toContainText("入口独立消息");
  await group.getByLabel("展开项目会话：" + title).click();
  await expect(child).toHaveAttribute("aria-current", "true");
  await reloadWorkspace(page);
  await expect(child).toHaveAttribute("aria-current", "true");
  await expect(await openInput(page)).toHaveValue("独立会话草稿");
  await parent.click();
  await expect(parent).toHaveAttribute("aria-current", "true");
  await expect(child).not.toHaveAttribute("aria-current", "true");
  await expect(await openInput(page)).toHaveValue("项目默认草稿");
  await openExchangeReading(page);
  await expect(page.getByRole("log")).toContainText("入口默认消息");
  await expect(page.getByRole("log")).not.toContainText("入口独立消息");
  await reloadWorkspace(page);
  await expect(parent).toHaveAttribute("aria-current", "true");
  await child.click();
  await expect(await openInput(page)).toHaveValue("独立会话草稿");
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: /^事项/ }).click();
  await parent.click();
  await expect(parent).toHaveAttribute("aria-current", "true");
  await expect(await openInput(page)).toHaveValue("项目默认草稿");
  await child.click();
  await nav.getByRole("button", { name: "项目", exact: true }).click();
  await page.getByLabel("搜索项目", { exact: true }).fill(title);
  await page.locator(".project-card").click();
  await expect(parent).toHaveAttribute("aria-current", "true");
  await expect(await openInput(page)).toHaveValue("项目默认草稿");
  const after = await conversationState(page);
  expect(messageHost.deliveries()).toEqual(beforeInputs);
  expect(after.conversations).toEqual(before.conversations);
  // A real named Session with this title is not mistaken for the old default.
  await child.click();
  await group.getByLabel("对话操作：对话 1", { exact: true }).click();
  await page.getByLabel("重命名：对话 1", { exact: true }).click();
  await page.getByLabel("对话名称", { exact: true }).fill("持续对话");
  await page.getByLabel("保存对话名称", { exact: true }).click();
  await expect(
    group.getByLabel("打开对话：持续对话", { exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await expect(group.locator(".conversation-choice")).toHaveCount(1);
});
test("首位对话与工作台共享历史，场景草稿可恢复且没有全局新建入口", async ({
  page,
}) => {
  await page.goto("/");
  await waitForWorkspaceMount(page);
  const nav = page.getByRole("navigation", { name: "主导航" });
  await expect(nav.getByRole("button").first()).toHaveText("对话");
  await expect(page.getByRole("region", { name: "当前对话" })).toBeVisible();
  await openWorkspaceDesk(page);
  await (await openInput(page)).fill("未发送的工作台草稿");
  await nav.getByRole("button", { name: "对话", exact: true }).click();
  await expect(page).toHaveTitle("对话 — Morphz");
  await expect(page.getByRole("region", { name: "当前对话" })).toBeVisible();
  const box = await openInput(page);
  await expect(box).toHaveValue("");
  await box.fill("全局讨论，独立保存");
  await box.press("Enter");
  await expect(page.getByRole("log", { name: "对话消息" })).toContainText(
    "全局讨论，独立保存",
  );
  await box.fill("全局待发送草稿");
  await openWorkspaceDesk(page);
  await expect(await openInput(page)).toHaveValue("未发送的工作台草稿");
  await openExchangeReading(page);
  // A restored object can scope the workbench history; explicitly inspect the shared history.
  const allExchanges = page.getByRole("button", {
    name: "全部交流",
    exact: true,
  });
  if (await allExchanges.isVisible()) await allExchanges.click();
  // Views share one continuous conversation; unsent drafts remain scoped to the work surface.
  await expect(
    page.locator(".human-message").filter({ hasText: "全局讨论，独立保存" }),
  ).toHaveCount(1);
  await nav.getByRole("button", { name: "对话", exact: true }).click();
  await page.reload();
  await expect(await openInput(page)).toHaveValue("全局待发送草稿");
  await expect(
    nav.getByRole("button", { name: /^新建对话$|^新对话$/ }),
  ).toHaveCount(0);
  await expect(
    nav
      .locator(".sidebar-app-item")
      .first()
      .getByRole("button", { name: /新建.*对话|新对话/ }),
  ).toHaveCount(0);
  await expect(page.getByRole("log")).toContainText("全局讨论，独立保存");
  await page.screenshot({ path: "test-results/global-dialogue.png" });
});

test("项目多对话：不切应用，独立草稿、引用和消息，重命名、归档、恢复及重启", async ({
  page,
}) => {
  await page.goto("/");
  await newProject(page, "多对话界面验收");
  await expect(page.locator(".project-hub")).toBeVisible();
  await openLibrary(page);
  const libraryTab = page
    .locator(".project-hub")
    .getByRole("tab", { name: /^资料/ });
  await expect(libraryTab).toHaveAttribute("aria-selected", "true");
  let box = await openInput(page);
  await box.fill("默认记录");
  await box.press("Enter");
  await box.fill("默认未发送草稿");
  await hoverProjectHeading(projectGroup(page));
  await projectGroup(page)
    .getByRole("button", { name: /^新建项目对话：/ })
    .click();
  await expect(
    projectGroup(page).getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveCount(0);
  await expect(projectGroup(page).locator(".conversation-choice")).toHaveCount(
    0,
  );
  await expect(projectGroup(page).getByLabel("打开对话：持续对话")).toHaveCount(
    0,
  );
  await expect(projectGroup(page).locator(".project-link")).not.toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(libraryTab).toHaveAttribute("aria-selected", "true");
  box = await openInput(page);
  await expect(box).toHaveValue("");
  await expect(page.getByRole("log")).toHaveCount(0);
  await box.fill("第二条记录");
  await box.press("Enter");
  await expect(
    projectGroup(page).getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await box.fill("第二条未发送草稿");
  await projectGroup(page).locator(".project-link").click();
  await expect(projectGroup(page).locator(".project-link")).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(
    projectGroup(page).locator(
      '.project-conversation-row[data-selected="true"]',
    ),
  ).toHaveCount(0);
  await expect(await openInput(page)).toHaveValue("默认未发送草稿");
  await openExchangeReading(page);
  await expect(page.getByRole("log")).toContainText("默认记录");
  await expect(page.getByRole("log")).not.toContainText("第二条记录");
  await choose(page, "对话 1");
  await expect(await openInput(page)).toHaveValue("第二条未发送草稿");
  await projectGroup(page).getByLabel("对话操作：对话 1").click();
  await page.getByLabel("重命名：对话 1").click();
  await page.getByLabel("对话名称", { exact: true }).fill("架构讨论");
  await page.getByLabel("保存对话名称").click();
  await expect(
    projectGroup(page).getByLabel("打开对话：架构讨论"),
  ).toHaveAttribute("aria-current", "true");
  await projectGroup(page).getByLabel("对话操作：架构讨论").click();
  await page.getByLabel("归档：架构讨论").click();
  await expect(page.getByLabel("AI 输入内容")).toHaveCount(0);
  await expect(page.getByRole("log")).toContainText("第二条记录");
  await expect(libraryTab).toHaveAttribute("aria-selected", "true");
  await reloadWorkspace(page);
  await expect(
    page.getByRole("button", { name: "恢复对话", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "恢复对话", exact: true }).click();
  await expect(await openInput(page)).toHaveValue("第二条未发送草稿");
  await expect(projectGroup(page).getByLabel("对话操作：持续对话")).toHaveCount(
    0,
  );
  await openSettings(page, "外观");
  await page.getByRole("button", { name: "暗色", exact: true }).click();
  await page.getByRole("button", { name: "电光青", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.screenshot({
    path: "test-results/project-conversations-dark.png",
  });
  await page.keyboard.press("Escape");
  for (const width of [1440, 1000, 760]) {
    await page.setViewportSize({ width, height: 800 });
    await projectGroup(page).getByLabel("对话操作：架构讨论").click();
    const bounds = (await page
      .getByRole("group", { name: "对话选项", exact: true })
      .boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
  }
});

test("迟到回复与执行记录按独立 Session 归属，默认 Session 不按项目过滤", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  await newProject(page, "迟到回复验收");
  const boot = await conversationState(page);
  const p = boot.projects.find((p) => p.title === "迟到回复验收")!.id;
  const defaultId = (await boot.source.ensurePersonalSpaces()).dialogueId;
  await (await openInput(page)).fill("默认会话的原始输入");
  await page.getByLabel("AI 输入内容").press("Enter");
  await openExchangeReading(page);
  await expect(page.getByRole("log")).toContainText("默认会话的原始输入");
  const inputId = messageHost.deliveries().at(-1)!.inputId;
  let c = "";
  await hoverProjectHeading(projectGroup(page));
  await projectGroup(page)
    .getByRole("button", { name: /^新建项目对话：/ })
    .click();
  // A named conversation exists only after the real Host accepts its first input.
  await (await openInput(page)).fill("独立会话的首条输入");
  await page.getByLabel("AI 输入内容").press("Enter");
  await expect(
    projectGroup(page).getByRole("button", {
      name: "打开对话：对话 1",
      exact: true,
    }),
  ).toHaveAttribute("aria-current", "true");
  const next = await conversationState(page);
  c = next.conversations.find((x) => x.projectId === p && x.id !== p)!.id;
  await openInput(page);
  // Only this late reply is controlled presentation data. Identity, queued
  // input and both Session catalogs remain real, and history is scoped by Session.
  const messages = [
    {
      id: "delayed-fixture",
      projectId: p,
      conversationId: defaultId,
      artifactId: null,
      inputId,
      text: "默认对话的迟到回复",
      createdAt: new Date().toISOString(),
      kind: "reply",
    },
  ];
  await page.route(
    /\/api\/platform\/projects\/[^/]+\/conversations\/[^/]+\/history(?:\?.*)?$/,
    async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const conversationId = new URL(route.request().url()).pathname
        .split("/")
        .at(-2);
      await route.fulfill({
        response,
        json: {
          ...data,
          runtime: {
            ...data.runtime,
            messages: conversationId === defaultId ? messages : [],
          },
        },
      });
    },
  );
  await reloadWorkspace(page);
  await expect(
    projectGroup(page).getByRole("button", {
      name: "打开对话：对话 1",
      exact: true,
    }),
  ).toHaveAttribute("aria-current", "true");
  await openExchangeReading(page);
  await expect(page.getByRole("log")).not.toContainText("默认对话的迟到回复");
  await projectGroup(page).locator(".project-link").click();
  await openExchangeReading(page);
  await expect(page.getByRole("log")).toContainText("默认对话的迟到回复");
  await choose(page, "对话 1");
  await openInput(page);
  let scope = "";
  await page.route("**/api/executions?*", async (route) => {
    scope =
      new URL(route.request().url()).searchParams.get("conversationId") ?? "";
    await route.fulfill({ json: { jobs: [], approvals: [], limit: 100 } });
  });
  await openExecutionPanel(page);
  await page.getByText("工具执行记录", { exact: true }).click();
  await expect.poll(() => scope).toBe(c);
  // Drain active history handlers before the real HTTP fixture is closed.
  await page.unrouteAll({ behavior: "wait" });
});

test("对象引用随对话草稿保存，切换不会把选区带到另一条对话", async ({
  page,
  messageHost,
}) => {
  await page.goto("/");
  await newProject(page, "引用归属验收");
  const seedBoot = await conversationState(page);
  const project = seedBoot.projects.find((p) => p.title === "引用归属验收")!;
  await seedConversationDocument(
    messageHost,
    project.id,
    "跨对话引用原文",
    "上下文事务维护当前认知，保留可追溯的历史。",
  );
  // The secondary fixture Host cannot publish through this UI Host's live
  // change feed. Open the real directory after seeding so it reads the head.
  await expect(page.locator(".project-hub")).toBeVisible();
  await openLibrary(page);
  await page
    .locator(".artifact-card")
    .filter({ hasText: "跨对话引用原文" })
    .click();
  await hoverProjectHeading(projectGroup(page));
  await projectGroup(page)
    .getByRole("button", { name: /^新建项目对话：/ })
    .click();
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await expect(
    projectGroup(page).getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "搜索资料", exact: true }).click();
  await page.getByLabel("全文搜索").fill("可追溯的历史");
  await page.getByLabel("搜索项目范围").selectOption({ label: "引用归属验收" });
  await page
    .getByRole("button", { name: "AI 交互：跨对话引用原文", exact: true })
    .click();
  await expect(page.locator(".selection-quote")).toContainText("可追溯的历史");
  await page.getByLabel("AI 输入内容").fill("解释这段引用，尚未发送");
  await projectGroup(page).locator(".project-link").click();
  await openInput(page);
  await expect(page.locator(".selection-quote")).toHaveCount(0);
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("");
  await expect(page.locator(".object-paper > h1")).toHaveText("跨对话引用原文");
  await projectGroup(page)
    .getByLabel("继续草稿：对话 1", { exact: true })
    .click();
  await page.reload();
  await openInput(page);
  await expect(page.locator(".selection-quote")).toContainText("可追溯的历史");
  await expect(page.getByLabel("AI 输入内容")).toHaveValue(
    "解释这段引用，尚未发送",
  );
  await page.getByLabel("AI 输入内容").press("Enter");
  await expect(
    projectGroup(page).getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveAttribute("aria-current", "true");
  const boot = await conversationState(page);
  const sent = messageHost
    .deliveries()
    .map((i) => messageHost.input(i.inputId))
    .find((i) => i.body === "解释这段引用，尚未发送")!;
  const c = boot.conversations.find(
    (c) => c.projectId === sent.projectId && c.title === "对话 1",
  )!;
  expect(sent.conversationId).toBe(c.id);
  expect(sent.artifactRevision).toBe(1);
  expect(sent.selection).toContain("可追溯的历史");
});
