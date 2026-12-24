import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  activitySchema,
  disconnectedRuntime,
  runtimeScheduleSchema,
  type ConversationRuntime,
} from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import { hoverProjectHeading } from "./interaction-helpers.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import type { ReferencePage } from "../packages/core/src/object-reference.js";

test("消息按已提交对象分组，原回复与实时状态分离，取消提醒跨刷新保留", async ({
  page,
}, info) => {
  const start = "2026-12-01T12:00:00.000Z";
  const inputId = randomUUID();
  const taskId = randomUUID();
  const projectId = randomUUID();
  const runtime: ConversationRuntime = {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    activity: activitySchema.parse({
      available: true,
      truncated: false,
      schedulesAvailable: true,
      schedulesTruncated: false,
      schedules: [],
      threads: [],
    }),
  };
  const inputs: PlatformHistory["inputs"] = [];
  const group: ReferencePage = { items: [], next: null };
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime,
    objectReferences: { [inputId]: group },
  }));
  await fixture.client.createProject(
    "河畔采风 · 新名称",
    randomUUID(),
    projectId,
  );
  await fixture.client.createTask({
    taskId,
    commandId: randomUUID(),
    projectId,
    title: "采集沿途声音",
    assigneeId: null,
  });
  inputs.push(
    fixture.input(inputId, "帮我建一个采风项目，记一件事，再加个提醒。", start),
  );
  const reply = "已建立「河畔采风」，已记下沿途采声的事项，提醒设在周五。";
  runtime.messages = [
    {
      ...fixture.scope,
      id: randomUUID(),
      inputId,
      rootId: null,
      artifactId: null,
      kind: "reply",
      text: reply,
      createdAt: "2026-12-01T12:00:08.000Z",
    },
  ];
  const project = {
    kind: "project" as const,
    id: projectId,
    archived: false,
    revision: 1,
    title: "河畔采风",
    inputId,
    commandId: randomUUID(),
    committedAt: start,
  };
  group.items.push(
    {
      kind: "task",
      id: taskId,
      inputId,
      title: "采集沿途声音",
      commandId: randomUUID(),
      revision: 1,
      execution: "planned",
      assigneeId: null,
      delivery: "none",
      committedAt: "2026-12-01T12:00:01.000Z",
    },
    project,
    project,
  );
  const schedule = runtimeScheduleSchema.parse({
    ...fixture.scope,
    inputId,
    scheduleId: randomUUID(),
    sessionId: "session",
    rootId: "root",
    contextId: "context",
    sourceTurnId: "source",
    sourceRootId: "source",
    threadId: "thread",
    status: "queued",
    revision: 1,
    notBefore: "2026-12-04T08:00:00.000Z",
    intervalSeconds: null,
    dependencyThreadIds: [],
    intent: "周五出发前，记得带录音笔",
    updatedAt: "2026-12-01T12:00:04.000Z",
  });
  runtime.activity!.schedules = [schedule];
  let allowed = true;
  await page.route("**/api/platform/references/source?*", (route) =>
    route.fulfill({
      json: allowed
        ? { source: { ...fixture.scope, inputId }, schedule }
        : null,
    }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const results = page.getByRole("group", { name: "本次成果" });
  const cards = results.locator(".delivery-object");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText("新名称");
  await expect(cards.nth(1)).toContainText("未指派");
  await expect(cards.nth(2)).toContainText("等待触发");
  await expect(page.getByText(reply, { exact: true })).toBeVisible();
  expect(
    await page
      .getByText(reply, { exact: true })
      .evaluate(
        (node) =>
          !!(
            node.compareDocumentPosition(
              document.querySelector(".reference-results")!,
            ) & Node.DOCUMENT_POSITION_FOLLOWING
          ),
      ),
  ).toBe(true);
  for (const width of [1380, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(cards.first()).toBeVisible();
    await expect
      .poll(() =>
        cards.evaluateAll((nodes) =>
          nodes.every(
            (node) =>
              node.scrollWidth <= node.clientWidth + 1 &&
              node.getBoundingClientRect().right <= innerWidth + 1,
          ),
        ),
      )
      .toBe(true);
    await page.screenshot({
      path: info.outputPath("references-" + width + ".png"),
      animations: "disabled",
    });
  }
  await page.setViewportSize({ width: 1380, height: 800 });
  await cards.first().click();
  const projectGroup = page.getByRole("group", {
    name: "河畔采风 · 新名称的会话",
    exact: true,
  });
  await hoverProjectHeading(projectGroup);
  const menu = page
    .getByRole("button", { name: "项目操作：河畔采风 · 新名称", exact: true })
    .last();
  await menu.click();
  await page.getByRole("button", { name: "回到原消息", exact: true }).click();
  await expect(results).toBeVisible();
  schedule.revision++;
  schedule.status = "cancelled";
  runtime.activity!.schedules = [];
  await page.reload();
  await expect(cards.nth(2)).toContainText("已取消");
  await cards.nth(2).click();
  const detail = page.getByRole("dialog", { name: "定时任务详情" });
  await expect(detail).toContainText("已取消");
  await expect(
    detail.getByRole("button", { name: "调整定时任务" }),
  ).toHaveCount(0);
  await detail.getByRole("button", { name: "回到原消息" }).click();
  await expect(detail).toHaveCount(0);
  // A device which missed the live interval can recover via a typed Runtime hint.
  await page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith("morphz:timer-links:"))
      .forEach((k) => localStorage.removeItem(k)),
  );
  group.timerIds = [schedule.scheduleId];
  await page.reload();
  await expect(cards.nth(2)).toContainText("已取消");
  await cards.first().click();
  await hoverProjectHeading(projectGroup);
  await menu.click();
  allowed = false;
  await page.getByRole("button", { name: "回到原消息", exact: true }).click();
  await expect(
    page.getByText("找不到原消息，或当前账号无权查看。"),
  ).toBeVisible();
  await expect(menu).toBeVisible();
  group.items = [
    {
      kind: "unavailable",
      commandId: project.commandId,
      inputId,
      committedAt: start,
    },
  ];
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await page.reload();
  await expect(results).toContainText("对象已删除或无权访问");
  await expect(results).toContainText("定时任务已不可用或无权访问");
  await expect(results).not.toContainText("记得带录音笔");
  await expect(results.getByRole("button")).toHaveCount(0);
  await expect(page.getByText(reply, { exact: true })).toBeVisible();
});
