import { expect, type Locator } from "@playwright/test";
import {
  assertCompactDialogHeader,
  assertDialogControlMetrics,
} from "./dialog-control-helpers.js";
import {
  test,
  mockPlatformConversation,
} from "./platform-conversation-fixture.js";
import {
  disconnectedRuntime,
  activitySchema,
} from "../packages/core/src/conversation.js";
import { randomUUID } from "node:crypto";
import type { RoutineItem } from "../packages/core/src/routine.js";

async function assertRoutineDialog(dialog: Locator) {
  // The shared reveal animation briefly scales the native dialog.
  await dialog.evaluate(async (node) => {
    await Promise.all(
      node.getAnimations().map((animation) => animation.finished),
    );
  });
  await assertCompactDialogHeader(dialog);
  await assertDialogControlMetrics(dialog);
  await expect(dialog.locator('[data-slot="dialog-body"]')).toBeVisible();
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveCSS(
    "font-size",
    "15px",
  );
  await expect(
    dialog.locator("header").getByRole("button", { name: "关闭", exact: true }),
  ).toHaveCount(1);
  const footer = dialog.locator('[data-slot="dialog-footer"]');
  const bounds = await footer.evaluate((foot) => {
    const boxes = [...foot.querySelectorAll("button")].map((b) =>
      b.getBoundingClientRect(),
    );
    return {
      rightInset: foot.getBoundingClientRect().right - boxes.at(-1)!.right,
      aligned: boxes.every((b) => b.top === boxes[0]!.top),
    };
  });
  expect(Math.abs(bounds.rightInset)).toBeLessThan(1);
  expect(bounds.aligned).toBe(true);
}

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
  const row: RoutineItem = {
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
  const rows: RoutineItem[] = [row];
  const calls: string[] = [];
  await page.route(/\/api\/platform\/routines(?:\?.*)?$/, async (route) => {
    const req = route.request();
    const call =
      req.method() === "GET"
        ? JSON.parse(new URL(req.url()).searchParams.get("request")!)
        : req.postDataJSON();
    const { action } = call.request;
    calls.push(action);
    if (action === "feed")
      return route.fulfill({ json: { runs: [], next: null } });
    if (action === "list")
      return route.fulfill({ json: { items: rows, next: null } });
    if (action === "get")
      return route.fulfill({
        json: rows.find((item) => item.id === call.request.id) ?? row,
      });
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
      const created: RoutineItem = {
        ...row,
        id: "auto_2",
        revision: 1,
        title: call.request.title,
        intent: call.request.intent,
        intervalSeconds: 604800,
        status: "queued",
      };
      rows.push(created);
      return route.fulfill({
        json: { action, confirmed: true, item: created },
      });
    }
    const target = rows.find((item) => item.id === call.request.id) ?? row;
    expect(call.request.revision).toBe(target.revision);
    target.status =
      action === "pause"
        ? "paused"
        : action === "cancel"
          ? "cancelled"
          : "queued";
    target.revision++;
    await route.fulfill({ json: { action, confirmed: true, item: target } });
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
  await side.getByRole("button", { name: "查看全部日常" }).click();
  const area = page.getByRole("region", { name: "日常工作区" });
  await expect(area).toBeVisible();
  await expect(area).toContainText("我的日常");
  await expect(
    page.getByRole("button", { name: "刷新日常", exact: true }),
  ).toBeVisible();
  await expect(area).toContainText("行业晨报");
  const add = page.getByRole("button", { name: "添加日常", exact: true });
  await expect(add).toHaveAttribute("data-variant", "secondary");
  const rightInset = await add.evaluate(
    (button) =>
      button.closest(".application-app-toolbar-slot")!.getBoundingClientRect()
        .right - button.getBoundingClientRect().right,
  );
  expect(Math.abs(rightInset)).toBeLessThan(1);
  await expect(area.getByText("行业晨报", { exact: true })).toHaveCSS(
    "font-size",
    "13px",
  );
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("workspace.png"),
  });
  await area.getByRole("button", { name: /行业晨报/ }).click();
  await expect(area).toContainText("为我整理");
  await expect(area.getByText(row.intent)).toHaveCSS("font-size", "13px");
  const more = area.getByRole("button", { name: "更多日常操作" });
  const history = area.getByRole("region", { name: "运行记录" });
  await expect(history).toContainText("早报已整理。");
  await history.getByRole("button", { name: "刷新运行记录" }).click();
  await expect(history.getByText("早报已整理。")).toHaveCount(1);
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("detail.png"),
  });
  await more.click();
  await expect(
    page.getByRole("button", { name: "取消安排" }),
  ).toHaveAttribute("data-destructive", "true");
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("menu.png"),
  });
  await page.keyboard.press("Escape");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  const dialog = page.getByRole("dialog");
  await area.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(dialog).toHaveAccessibleName("编辑日常");
  await assertRoutineDialog(dialog);
  await expect(dialog.getByRole("textbox", { name: "名称" })).toHaveValue(
    row.title,
  );
  await expect(dialog.getByRole("textbox", { name: "名称" })).toBeFocused();
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("edit.png"),
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(area).toContainText("早报已整理。");
  await area.getByRole("button", { name: "暂停", exact: true }).click();
  await expect(area).toContainText("已暂停");
  await area.getByRole("button", { name: "恢复", exact: true }).click();
  await expect(area).toContainText("下次");
  await page.getByRole("button", { name: "添加日常", exact: true }).click();
  await expect(dialog).toHaveAccessibleName("添加日常");
  await assertRoutineDialog(dialog);
  await expect(dialog.getByRole("textbox", { name: "名称" })).toBeFocused();
  await dialog.getByRole("textbox", { name: "名称" }).fill("周报");
  await dialog
    .getByRole("textbox", { name: "交给 Morphz 的工作" })
    .fill("总结本周产品进展。");
  await dialog
    .getByRole("group", { name: "重复" })
    .getByText("每周", { exact: true })
    .click();
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("form.png"),
  });
  await dialog.getByRole("button", { name: "添加", exact: true }).click();
  await expect(dialog).toHaveAccessibleName("周报");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(area).toContainText("周报");
  await area.getByRole("button", { name: /周报/ }).click();
  const requests = calls.length;
  await page.setViewportSize({ width: 390, height: 806 });
  await expect(area).toContainText("总结本周");
  await expect(
    area.getByRole("button", { name: "运行一次", exact: true }),
  ).toHaveAttribute("data-variant", "primary");
  await expect(
    area.getByRole("button", { name: "返回列表", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("narrow.png"),
  });
  expect(
    await area.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await page.waitForTimeout(900);
  expect(calls.length).toBeLessThanOrEqual(requests + 2);
  const hideInspector = page.getByRole("button", {
    name: "隐藏右侧栏",
    exact: true,
  });
  if (await hideInspector.isVisible()) await hideInspector.click();
  await more.click();
  await page.getByRole("button", { name: "取消安排" }).click();
  await assertRoutineDialog(dialog);
  await expect(dialog).toHaveAttribute("data-size", "sm");
  await expect(dialog.locator("footer button")).toHaveText([
    "保留安排",
    "确认取消",
  ]);
  await expect(dialog.locator("footer button").last()).toHaveAttribute(
    "data-variant",
    "destructive",
  );
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("confirm.png"),
  });
  await dialog.getByRole("button", { name: "保留安排" }).click();
  expect(calls).not.toContain("cancel");
  await more.click();
  await page.getByRole("button", { name: "取消安排" }).click();
  await dialog.getByRole("button", { name: "确认取消" }).click();
  await expect(area).toContainText("已取消");
  expect(
    calls.filter((c) => !["list", "get", "history", "feed"].includes(c)),
  ).toEqual([
    "pause",
    "resume",
    "create",
    "cancel",
  ]);
});

test("打开日常空列表后可以预览表单，未确认不新增安排", async ({
  page,
}, info) => {
  const runtime = { ...disconnectedRuntime, configured: true, connected: true };
  await mockPlatformConversation(page, () => ({ runtime, inputs: [] }));
  const methods: string[] = [];
  await page.route(/\/api\/platform\/routines(?:\?.*)?$/, async (route) => {
    methods.push(route.request().method());
    await route.fulfill({ json: { items: [], next: null } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开日常", exact: true }).click();
  const area = page.getByRole("region", { name: "日常工作区" });
  await expect(area).toContainText("每周五，帮我整理这周的读书笔记");
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("empty.png"),
  });
  await area.getByRole("button", { name: "添加第一项日常" }).click();
  const dialog = page.getByRole("dialog", { name: "添加日常" });
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    area.getByRole("button", { name: "添加第一项日常" }),
  ).toBeFocused();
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
            kind: "routine",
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
  const row: RoutineItem = {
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
  await page.route("**/api/platform/routines?*", (route) => {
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
    expect(req).toMatchObject({ kind: "routine", id });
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
  await page.screenshot({
    animations: "disabled",
    path: info.outputPath("source.png"),
  });
  await dialog.getByRole("button", { name: "回到原消息" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card).toBeVisible();
});

// Check the actual shared control metrics, including constrained heights where
// the body must scroll independently of the primary and cancel buttons.
test("日常与项目的按钮和表单共用样式，窄窗和两倍缩放保留操作区", async ({
  page,
}, info) => {
  const runtime = { ...disconnectedRuntime, configured: true, connected: true };
  await mockPlatformConversation(page, () => ({ runtime, inputs: [] }));
  await page.route("**/api/platform/routines?*", (route) =>
    route.fulfill({ json: { items: [], next: null } }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "项目", exact: true })
    .click();
  const metrics = async (control: Locator) =>
    control.evaluate((el) => {
      const s = getComputedStyle(el);
      return [
        s.fontFamily,
        s.fontSize,
        s.fontWeight,
        s.height,
        s.lineHeight,
        s.borderRadius,
        s.padding,
        s.backgroundColor,
        s.borderWidth,
      ];
    });
  const snapshot = (dialog: Locator) =>
    Promise.all([
      metrics(dialog.locator("header h2")),
      metrics(dialog.locator("input").first()),
      metrics(dialog.locator("footer button").first()),
      metrics(dialog.locator("footer button").last()),
    ]);
  const project = page.getByRole("button", { name: "创建项目", exact: true });
  const projectStyle = await metrics(project);
  await project.click();
  const modal = page.getByRole("dialog");
  await expect(modal.getByLabel("项目名称", { exact: true })).toBeFocused();
  const projectFields = await snapshot(modal);
  await page.keyboard.press("Escape");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开日常", exact: true }).click();
  const add = page.getByRole("button", { name: "添加日常", exact: true });
  expect(await metrics(add)).toEqual(projectStyle);
  await add.click();
  const title = modal.getByRole("textbox", { name: "名称" });
  await expect(title).toBeFocused();
  expect(await snapshot(modal)).toEqual(projectFields);
  await title.fill("每周读书笔记");
  await modal
    .getByRole("textbox", { name: "交给 Morphz 的工作" })
    .fill("整理本周读书笔记，按书名分组。");
  await modal
    .getByRole("radiogroup")
    .getByText("每周", { exact: true })
    .click();
  const app = page.locator(".app");
  for (const accent of ["cyan", "coral", "iris", "mono"]) {
    await app.evaluate((el, value) => {
      el.setAttribute("data-appearance", "dark");
      el.setAttribute("data-accent", value);
    }, accent);
    await title.focus();
    await expect(title).toHaveCSS("outline-offset", "-2px");
    await assertRoutineDialog(modal);
  }
  await page.screenshot({
    path: info.outputPath("dark.png"),
    animations: "disabled",
  });
  for (const [width, height, zoom] of [
    [320, 480, 1],
    [1120, 768, 2],
  ] as const) {
    await page.setViewportSize({ width, height });
    await app.evaluate((el, z) => {
      el.style.zoom = String(z);
      return new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    }, zoom);
    const geometry = await modal.evaluate((d) => {
      const body = d.querySelector<HTMLElement>('[data-slot="dialog-body"]')!;
      const footer = d.querySelector("footer")!.getBoundingClientRect();
      const header = d.querySelector("header")!.getBoundingClientRect();
      const b = body.getBoundingClientRect();
      return {
        withinViewport:
          header.top >= 0 &&
          footer.bottom <= innerHeight &&
          footer.left >= 0 &&
          footer.right <= innerWidth,
        aligned: header.bottom <= b.top && b.bottom <= footer.top,
        scrolls: body.scrollHeight > body.clientHeight,
        fits:
          body.scrollWidth <= body.clientWidth + 1 &&
          d.scrollWidth <= d.clientWidth + 1,
      };
    });
    expect(geometry).toEqual({
      withinViewport: true,
      aligned: true,
      scrolls: true,
      fits: true,
    });
    await expect(title).toHaveValue("每周读书笔记");
    await page.screenshot({
      path: info.outputPath("scale-" + zoom + ".png"),
      animations: "disabled",
    });
  }
  await modal.getByLabel("首次运行").fill("2000-01-01T00:00");
  await modal.getByRole("button", { name: "添加", exact: true }).click();
  await expect(modal.getByRole("alert")).toContainText("请选择未来的时间");
  await expect(modal.getByRole("alert")).toBeInViewport({ ratio: 0.99 });
  await expect(modal.getByLabel("首次运行")).toBeFocused();
  await page.screenshot({
    path: info.outputPath("invalid.png"),
    animations: "disabled",
  });
  await expect(title).toHaveValue("每周读书笔记");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
});

test.describe("日常触屏布局", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 760 } });
  test("长列表底部可继续加载，详情只滚动正文，触屏表单保持控件尺寸", async ({
    page,
  }, info) => {
    const runtime = {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
    };
    const f = await mockPlatformConversation(page, () => ({
      runtime,
      inputs: [],
    }));
    const at = "2033-08-16T00:00:00.000Z";
    const row: RoutineItem = {
      id: "last",
      projectId: f.scope.projectId,
      revision: 1,
      createdAt: at,
      inputId: null,
      title: "每周读书笔记" + "长标题".repeat(28),
      intent: "请逐章整理本周书摘与读书笔记。".repeat(96),
      notBefore: at,
      intervalSeconds: 604800,
      model: null,
      status: "queued",
      nextAt: at,
    };
    const actions: string[] = [];
    await page.route("**/api/platform/routines?*", (route) => {
      const { request } = JSON.parse(
        new URL(route.request().url()).searchParams.get("request")!,
      );
      actions.push(request.after ?? request.action);
      if (request.action === "feed")
        return route.fulfill({ json: { runs: [], next: null } });
      if (request.action === "history")
        return route.fulfill({ json: { steps: [], next: null } });
      if (request.action === "get") return route.fulfill({ json: row });
      return route.fulfill({
        json: request.after
          ? { items: [row], next: null }
          : {
              items: Array.from({ length: 12 }, (_, i) => ({
                ...row,
                id: "item_" + i,
                title: "读书笔记 第" + (i + 1) + "章",
              })),
              next: "page2",
            },
      });
    });
    await page.goto("/");
    await page.getByRole("button", { name: "展开应用 Dock" }).tap();
    await page.getByRole("button", { name: "全部应用", exact: true }).tap();
    await page.getByRole("button", { name: "打开日常", exact: true }).tap();
    const list = page.getByRole("region", { name: "日常工作区" });
    const next = list.getByRole("button", { name: "加载更多" });
    await next.scrollIntoViewIfNeeded();
    await next.tap();
    const last = list.getByRole("button", { name: /每周读书笔记/ });
    await last.scrollIntoViewIfNeeded();
    await last.tap();
    await expect(list.getByRole("button", { name: "返回列表" })).toBeVisible();
    await expect(
      list.getByRole("heading", { name: row.title, exact: true }),
    ).toBeVisible();
    await expect(
      list.getByRole("button", { name: "运行一次", exact: true }),
    ).toBeVisible();
    await expect(
      list.getByRole("button", { name: "暂停", exact: true }),
    ).toBeVisible();
    const intentRegion = list.getByRole("region", { name: "委托说明" });
    await expect(
      intentRegion.getByRole("button", { name: "展开全文", exact: true }),
    ).toBeVisible();
    expect(
      await list.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await page.screenshot({
      path: info.outputPath("touch-detail.png"),
      animations: "disabled",
    });
    await list.getByRole("button", { name: "编辑", exact: true }).tap();
    const edit = page.getByRole("dialog", { name: "编辑日常" });
    await assertDialogControlMetrics(edit, 44);
    await expect(edit.getByLabel("名称", { exact: true })).toHaveCSS(
      "font-size",
      "16px",
    );
    await edit.getByRole("button", { name: "取消", exact: true }).tap();
    await list.getByRole("button", { name: "返回列表" }).tap();
    expect(actions.filter((a) => a !== "feed" && a !== "history")).toEqual([
      "list",
      "page2",
      "get",
    ]);
  });
});
