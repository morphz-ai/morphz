import { expect } from "@playwright/test";
import {
  test,
  mockPlatformConversation,
} from "./platform-conversation-fixture.js";
import {
  disconnectedRuntime,
  activitySchema,
} from "../packages/core/src/conversation.js";
import { randomUUID } from "node:crypto";
import type { AutomationItem } from "../packages/core/src/automation.js";

test("时钟页签打开日常，管理规则与执行共用入口，空闲没有轮询", async ({
  page,
}, info) => {
  const runtime = {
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
  const f = await mockPlatformConversation(page, () => ({
    runtime,
    inputs: [],
  }));
  const at = "2033-08-16T00:00:00.000Z";
  const row: AutomationItem = {
    id: "auto_1",
    projectId: f.scope.projectId,
    revision: 2,
    createdAt: at,
    inputId: null,
    title: "行业晨报",
    intent: "为我整理昨晚的行业新闻，附上来源链接。",
    notBefore: at,
    intervalSeconds: 86400,
    model: null,
    status: "queued",
    nextAt: at,
  };
  const calls: string[] = [];
  await page.route(/\/api\/platform\/automations(?:\?.*)?$/, async (route) => {
    const req = route.request();
    const call =
      req.method() === "GET"
        ? JSON.parse(new URL(req.url()).searchParams.get("request")!)
        : req.postDataJSON();
    const { action } = call.request;
    calls.push(action);
    if (action === "list")
      return route.fulfill({ json: { items: [row], next: null } });
    if (action === "get") return route.fulfill({ json: row });
    if (action === "history")
      return route.fulfill({
        json: {
          steps: [
            {
              id: "example",
              kind: "result",
              title: "运行结果",
              createdAt: at,
              text: "早报已整理。",
              sequence: 12,
            },
          ],
          next: null,
        },
      });
    expect(call.commandId).toBeTruthy();
    if (action === "create") {
      expect(call.projectId).toBeTruthy();
      expect(call.request.intervalSeconds).toBe(604800);
      row.title = call.request.title;
      row.intent = call.request.intent;
      row.intervalSeconds = 604800;
    } else {
      expect(call.request.revision).toBe(row.revision);
      row.status =
        action === "pause"
          ? "paused"
          : action === "cancel"
            ? "cancelled"
            : "queued";
    }
    row.revision++;
    await route.fulfill({ json: { action, confirmed: true, item: row } });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  expect(calls).toEqual([]);
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  if (!(await panel.isVisible()))
    await page.getByRole("button", { name: "显示右侧栏", exact: true }).click();
  await panel.getByRole("tab", { name: "定时任务", exact: true }).click();
  const side = panel.getByRole("region", { name: "定时任务" });
  await expect(
    side.getByRole("heading", { name: "日常", exact: true }),
  ).toBeVisible();
  await expect(
    side.getByRole("heading", { name: "其他定时安排" }),
  ).toBeVisible();
  await expect(side).toContainText("行业晨报");
  await side.getByRole("button", { name: "全部", exact: true }).click();
  const area = page.getByRole("region", { name: "日常工作区" });
  await expect(area).toBeVisible();
  await expect(area).toContainText("我的日常");
  await expect(
    page.getByRole("button", { name: "刷新日常", exact: true }),
  ).toBeVisible();
  await expect(area).toContainText("行业晨报");
  await page.screenshot({ path: info.outputPath("workspace.png") });
  await area.getByRole("button", { name: /行业晨报/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("为我整理");
  await page.screenshot({ path: info.outputPath("detail.png") });
  await dialog.getByRole("button", { name: "运行记录", exact: true }).click();
  await expect(dialog).toContainText("早报已整理。");
  await dialog.getByRole("button", { name: "刷新运行记录" }).click();
  await expect(dialog.getByText("早报已整理。")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("history.png") });
  await dialog.getByRole("button", { name: "返回" }).click();
  await dialog.getByRole("button", { name: "暂停" }).click();
  await expect(dialog).toContainText("已暂停");
  await dialog.getByRole("button", { name: "恢复" }).click();
  await expect(dialog).toContainText("下次");
  await dialog.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "添加日常", exact: true }).click();
  await expect(dialog).toHaveAccessibleName("添加日常");
  await dialog.getByRole("textbox", { name: "名称" }).fill("周报");
  await dialog
    .getByRole("textbox", { name: "交给 Morphz 的工作" })
    .fill("总结本周产品进展。");
  await dialog.getByRole("combobox", { name: "重复" }).selectOption("604800");
  await page.screenshot({ path: info.outputPath("form.png") });
  await dialog.getByRole("button", { name: "添加", exact: true }).click();
  await expect(dialog).toContainText("周报");
  const requests = calls.length;
  await page.setViewportSize({ width: 390, height: 806 });
  await expect(dialog).toContainText("总结本周");
  const buttons = await dialog
    .locator("footer button")
    .evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().top),
    );
  expect(buttons[0]).toBe(buttons[1]);
  expect(buttons[2]).toBe(buttons[3]);
  expect(buttons[2]).toBeGreaterThan(buttons[0]!);
  await page.screenshot({ path: info.outputPath("narrow.png") });
  for (const b of await dialog.getByRole("button").all()) {
    const box = await b.boundingBox();
    if (box) expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await page.waitForTimeout(900);
  expect(calls.length).toBeLessThanOrEqual(requests + 2);
  await dialog.getByRole("button", { name: "取消安排" }).click();
  await dialog.getByRole("button", { name: "确认取消" }).click();
  await expect(dialog).toContainText("已取消");
  expect(calls.filter((c) => !["list", "get", "history"].includes(c))).toEqual([
    "pause",
    "resume",
    "create",
    "cancel",
  ]);
});

test("打开日常空列表后可以预览表单，未确认不新增安排", async ({ page }, info) => {
  const runtime = { ...disconnectedRuntime, configured: true, connected: true };
  await mockPlatformConversation(page, () => ({ runtime, inputs: [] }));
  const methods: string[] = [];
  await page.route(/\/api\/platform\/automations(?:\?.*)?$/, async (route) => {
    methods.push(route.request().method());
    await route.fulfill({ json: { items: [], next: null } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开日常", exact: true }).click();
  const area = page.getByRole("region", { name: "日常工作区" });
  await expect(area).toContainText("每周五，帮我整理这周的读书笔记");
  await page.screenshot({ path: info.outputPath("empty.png") });
  await area.getByRole("button", { name: "添加第一项日常" }).click();
  const dialog = page.getByRole("dialog", { name: "添加日常" });
  await dialog.getByRole("button", { name: "返回" }).click();
  await expect(dialog).toHaveCount(0);
  expect(methods).toEqual(["GET"]);
});

test("从对话里的日常卡片打开详情并返回原消息", async ({ page }, info) => {
  const runtime = { ...disconnectedRuntime, configured: true, connected: true };
  const at = "2026-12-16T03:00:00.000Z",
    inputId = randomUUID(),
    commandId = randomUUID(),
    id = "auto_initial",
    title = "每周阅读摘要";
  const inputs: import("../apps/web/src/platform-client.js").PlatformHistory["inputs"] =
    [];
  const f = await mockPlatformConversation(page, () => ({
    inputs,
    runtime,
    objectReferences: {
      [inputId]: {
        items: [
          {
            kind: "automation",
            id,
            title,
            revision: 2,
            inputId,
            commandId,
            committedAt: at,
          },
        ],
        next: null,
      },
    },
  }));
  inputs.push(f.input(inputId, "每周五为我生成阅读摘要。", at));
  const row: AutomationItem = {
    id,
    title,
    inputId,
    projectId: f.scope.projectId,
    revision: 2,
    createdAt: at,
    intent: "总结本周的书摘。",
    notBefore: at,
    intervalSeconds: 604800,
    model: null,
    status: "paused",
    nextAt: null,
  };
  let reads = 0;
  await page.route("**/api/platform/automations?*", (route) => {
    const call = JSON.parse(
      new URL(route.request().url()).searchParams.get("request")!,
    );
    if (call.request.action === "list")
      return route.fulfill({ json: { items: [row], next: null } });
    expect(call.request).toEqual({ action: "get", id });
    reads++;
    return route.fulfill({ json: row });
  });
  await page.route("**/api/platform/references/source?*", (route) => {
    const req = JSON.parse(
      new URL(route.request().url()).searchParams.get("request")!,
    );
    expect(req).toMatchObject({ kind: "automation", id });
    return route.fulfill({ json: { source: { ...f.scope, inputId } } });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const card = page
    .getByRole("group", { name: "本次成果" })
    .getByRole("button", { name: /每周阅读摘要/ });
  await expect(card).toHaveAccessibleName("打开日常：每周阅读摘要");
  await expect(card).toBeVisible();
  expect(reads).toBe(0);
  await card.click();
  const dialog = page.getByRole("dialog", { name: title });
  await expect(dialog).toContainText("已暂停");
  expect(reads).toBe(1);
  await page.screenshot({ path: info.outputPath("source.png") });
  await dialog.getByRole("button", { name: "回到原消息" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card).toBeVisible();
});
