import { expect, type Page } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import { openInput } from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";

const error =
  "TEST 附件暂时不能添加；草稿与执行设置必须保持不变。".repeat(35) +
  "全文末尾校验。";

async function prepare(page: Page) {
  let connected = true;
  const fixture = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected,
      model: "status-fixture-model",
      error: connected ? "" : "TEST 连接已断开，未发送内容保留",
    },
  }));
  await page.route("**/api/attachments", (route) =>
    route.fulfill({ status: 503, json: { message: error } }),
  );
  await page.route("**/api/speech/status", (route) =>
    route.fulfill({ json: { configured: false, provider: null } }),
  );
  let messages = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/platform/messages")
    )
      messages++;
  });
  await page.goto("/");
  await expect(page.locator(".topbar")).toBeVisible({ timeout: 20_000 });
  const mobileMenu = page.getByRole("button", {
    name: "打开导航菜单",
    exact: true,
  });
  if (await mobileMenu.isVisible()) {
    await mobileMenu.click();
  }
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const input = await openInput(page);
  await input.fill("TEST 错误、连接提示不挤动输入；不发送");
  return {
    input,
    sent: () => messages,
    async disconnect() {
      connected = false;
      await fixture.refresh();
      await expect(page.locator(".model-status")).toContainText(
        "智能体连接异常",
      );
    },
    async failUpload() {
      await page.getByLabel("消息附件文件", { exact: true }).setInputFiles({
        name: "TEST-attachment.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("fixture failure only; no stored upload"),
      });
      await expect(page.locator(".composer-error")).toContainText(
        "全文末尾校验。",
      );
    },
    async reconnect() {
      connected = true;
      await fixture.refresh();
    },
  };
}

for (const appearance of ["亮色", "暗色"])
  for (const view of [
    { width: 1440, zoom: 1 },
    { width: 390, zoom: 1 },
    { width: 320, zoom: 1 },
    { width: 1440, zoom: 2 },
  ])
    test(`${appearance} ${view.width}px ${view.zoom * 100}%：提示同工具栏、全文可读、不增高或丢草稿`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: view.width, height: 960 });
      const f = await prepare(page);
      const settings = await openSettings(page, "外观");
      await settings
        .getByRole("button", { name: appearance, exact: true })
        .click();
      await page.keyboard.press("Escape");
      await page.locator(".app").evaluate((element, zoom) => {
        (element as HTMLElement).style.zoom = String(zoom);
      }, view.zoom);
      await openInput(page);
      await expect(page.locator(".composer-status-slot")).toHaveCount(0);
      const before = (await page.locator(".composer").boundingBox())!;
      const writing = (await f.input.boundingBox())!;
      const tools = (await page.locator(".composer-action-bar").boundingBox())!;
      await f.disconnect();
      const disconnected = (await page.locator(".composer").boundingBox())!;
      const connection = page
        .locator(".composer-action-bar .model-status")
        .getByRole("button", { name: "连接详情", exact: true });
      await expect(connection).toBeVisible();
      await sameRow(page, connection, view.zoom);
      await connection.click();
      await expect(
        page.getByRole("dialog", { name: "连接详情", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await openInput(page);
      await f.failUpload();
      const failed = (await page.locator(".composer").boundingBox())!;
      await info.attach("composer-status-geometry", {
        body: JSON.stringify({ before, disconnected, failed }),
        contentType: "application/json",
      });
      expect(Math.abs(disconnected.height - before.height)).toBeLessThanOrEqual(
        1,
      );
      expect(Math.abs(failed.height - before.height)).toBeLessThanOrEqual(1);
      expect(
        Math.abs((await f.input.boundingBox())!.height - writing.height),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(
          (await page.locator(".composer-action-bar").boundingBox())!.height -
            tools.height,
        ),
      ).toBeLessThanOrEqual(1);
      await expect(
        page.locator(".composer-action-bar .composer-error"),
      ).toContainText("全文末尾校验。");
      const notice = page.getByRole("button", {
        name: "输入错误详情",
        exact: true,
      });
      await sameRow(page, notice, view.zoom);
      await expect(notice).toHaveAttribute(
        "title",
        `输入错误详情 · TEST-attachment.txt：${error}`,
      );
      const summary = notice.locator(".composer-error");
      expect(
        await summary.evaluate((element) => ({
          nowrap: getComputedStyle(element).whiteSpace,
          overflow: getComputedStyle(element).textOverflow,
        })),
      ).toEqual({ nowrap: "nowrap", overflow: "ellipsis" });
      await f.input.focus();
      await page.keyboard.press("Tab");
      await expect(
        page.getByRole("button", { name: "新建或添加", exact: true }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(notice).toBeFocused();
      await page.keyboard.press("Enter");
      const details = page.getByRole("group", {
        name: "输入错误详情",
        exact: true,
      });
      await expect(details).toBeVisible();
      await expect(details).toBeFocused();
      await expect(details.locator("p")).toHaveText(
        `TEST-attachment.txt：${error}`,
      );
      if (
        await details.evaluate(
          (element) => element.scrollHeight > element.clientHeight,
        )
      ) {
        await page.keyboard.press("PageDown");
        await expect
          .poll(() => details.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(0);
      }
      const full = (await details.boundingBox())!;
      expect(full.x).toBeGreaterThanOrEqual(0);
      expect(full.y).toBeGreaterThanOrEqual(0);
      expect(full.x + full.width).toBeLessThanOrEqual(view.width + 1);
      expect(full.y + full.height).toBeLessThanOrEqual(961);
      await expect(details.locator(".model-status")).toContainText(
        "智能体连接异常",
      );
      await details
        .getByRole("button", { name: "连接详情", exact: true })
        .click();
      await expect(
        page.getByRole("dialog", { name: "连接详情", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await openInput(page);
      await notice.click();
      await expect(details).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(notice).toBeFocused();
      await expect(details).toBeHidden();
      await f.reconnect();
      await expect(page.locator(".model-status")).toHaveCount(0);
      await expect(notice).toBeVisible();
      await page.getByRole("button", { name: "执行设置", exact: true }).click();
      await expect(
        page.getByRole("group", { name: "执行设置", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "语音输入", exact: true }).click();
      await expect(
        page.getByRole("region", { name: "听写", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "关闭听写", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "语音输入", exact: true }),
      ).toBeFocused();
      await expect(
        page.getByRole("button", { name: "发送消息", exact: true }),
      ).toBeEnabled();
      await page.locator(".composer").screenshot({
        path: info.outputPath("composer-status.png"),
        animations: "disabled",
      });
      await expect(f.input).toHaveValue(
        "TEST 错误、连接提示不挤动输入；不发送",
      );
      expect(f.sent()).toBe(0);
    });

async function sameRow(
  page: Page,
  notice: import("@playwright/test").Locator,
  zoom: number,
) {
  const row = (await page.locator(".composer-action-bar").boundingBox())!;
  const bounds = (await notice.boundingBox())!;
  expect(bounds.height / zoom).toBeGreaterThanOrEqual(32);
  expect(bounds.y).toBeGreaterThanOrEqual(row.y - 1);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(row.y + row.height + 1);
  const targets = [bounds];
  for (const name of ["新建或添加", "执行设置", "语音输入", "发送消息"]) {
    const control = page.getByRole("button", { name, exact: true });
    await expect(control).toBeVisible();
    const rect = (await control.boundingBox())!;
    targets.push(rect);
    expect(rect.y).toBeGreaterThanOrEqual(row.y - 1);
    expect(rect.y + rect.height).toBeLessThanOrEqual(row.y + row.height + 1);
    expect(rect.x).toBeGreaterThanOrEqual(row.x - 1);
    expect(rect.x + rect.width).toBeLessThanOrEqual(row.x + row.width + 1);
  }
  for (let index = 0; index < targets.length; index++)
    for (let other = index + 1; other < targets.length; other++) {
      const a = targets[index]!,
        b = targets[other]!;
      expect(a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1).toBe(true);
    }
  expect(
    await page
      .locator(".composer-action-bar")
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).toBe(true);
}

test.describe("触控错误详情", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 960 } });
  test("320px保持44px触控入口，错误全文点按可读并可返回草稿", async ({
    page,
  }) => {
    const f = await prepare(page);
    await f.disconnect();
    await f.failUpload();
    const notice = page.getByRole("button", {
      name: "输入错误详情",
      exact: true,
    });
    await sameRow(page, notice, 1);
    expect((await notice.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await notice.tap();
    const details = page.getByRole("group", {
      name: "输入错误详情",
      exact: true,
    });
    await expect(details).toBeVisible();
    await expect(details).toContainText("全文末尾校验。");
    await page.keyboard.press("Escape");
    await expect(notice).toBeFocused();
    await page.getByRole("button", { name: "执行设置", exact: true }).tap();
    await expect(
      page.getByRole("group", { name: "执行设置", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "语音输入", exact: true }).tap();
    await expect(
      page.getByRole("region", { name: "听写", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "关闭听写", exact: true }).tap();
    await expect(
      page.getByRole("button", { name: "发送消息", exact: true }),
    ).toBeEnabled();
    await expect(f.input).toHaveValue("TEST 错误、连接提示不挤动输入；不发送");
    expect(f.sent()).toBe(0);
  });
});

test.describe("触控执行节点与工具栏不重叠", () => {
  test.use({ hasTouch: true });

  for (const width of [390, 320]) {
    test(`${width}px 触控下在线执行节点图标不与加号重叠且无巨型箭头`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.route("**/api/session-permissions*", (route) => {
        const url = new URL(route.request().url());
        return route.fulfill({
          json: {
            scope: {
              projectId: url.searchParams.get("projectId") ?? "default",
              conversationId:
                url.searchParams.get("conversationId") ?? "global",
              kind: "global",
            },
            runtimeSessionId: "sess-edge-1",
            permissionMode: "request_approval",
            sandboxMode: "workspace-write",
            reviewer: "user",
            source: "runtime",
            canUpdate: true,
            readOnlyReason: null,
            fingerprint: "a".repeat(64),
            workspace: {
              targetId: "edge-mbp",
              targetName: "mbp-m4pro",
              workspaceRoot: "/Users/test/Codes/Morphz",
              ready: true,
              reason: null,
            },
            targets: [
              {
                id: "edge-mbp",
                name: "mbp-m4pro",
                kind: "edge_node",
                providerNodeId: "node-mbp",
                status: "online",
                workspaceRoot: "/Users/test/Codes/Morphz",
              },
              {
                id: "cloud-1",
                name: "Cloud Sandbox",
                kind: "cloud",
                status: "online",
                workspaceRoot: "/workspace",
              },
            ],
          },
        });
      });
      const f = await prepare(page);
      const targetBtn = page.getByRole("button", {
        name: "默认执行节点",
        exact: true,
      });
      await expect(targetBtn).toBeVisible();
      const row = (await page.locator(".composer-action-bar").boundingBox())!;
      const controls = [
        page.getByRole("button", { name: "新建或添加", exact: true }),
        targetBtn,
        page.getByRole("button", { name: "执行设置", exact: true }),
        page.getByRole("button", { name: "语音输入", exact: true }),
        page.getByRole("button", { name: "发送消息", exact: true }),
      ];
      const rects: NonNullable<Awaited<ReturnType<typeof targetBtn.boundingBox>>>[] = [];
      for (const control of controls) {
        await expect(control).toBeVisible();
        const rect = (await control.boundingBox())!;
        rects.push(rect);
        expect(rect.height).toBeGreaterThanOrEqual(44);
        expect(rect.y).toBeGreaterThanOrEqual(row.y - 1);
        expect(rect.y + rect.height).toBeLessThanOrEqual(row.y + row.height + 1);
        expect(rect.x).toBeGreaterThanOrEqual(row.x - 1);
        expect(rect.x + rect.width).toBeLessThanOrEqual(row.x + row.width + 1);
      }
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i]!;
          const b = rects[j]!;
          expect(a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1).toBe(
            true,
          );
        }
      }
      expect(
        await page
          .locator(".composer-action-bar")
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
      const svgBoxes = await targetBtn.locator("svg").evaluateAll((svgs) =>
        svgs.map((svg) => {
          const r = svg.getBoundingClientRect();
          return { w: r.width, h: r.height };
        }),
      );
      expect(svgBoxes.length).toBe(2);
      for (const box of svgBoxes) {
        expect(box.w).toBeLessThanOrEqual(16);
        expect(box.h).toBeLessThanOrEqual(16);
      }
      await page.locator(".app").evaluate((el) => {
        el.setAttribute("data-appearance", "dark");
      });
      await f.input.focus();
      await page.waitForTimeout(200);
      if (width === 390) {
        await page.screenshot({
          path: info.outputPath("mobile-composer-edge-node-dark.png"),
          animations: "disabled",
        });
        await page
          .getByRole("button", { name: "展开应用 Dock", exact: true })
          .tap();
        await expect(
          page.getByRole("button", { name: "收起应用 Dock", exact: true }),
        ).toBeVisible();
        await page.waitForTimeout(200);
        await page.screenshot({
          path: info.outputPath("mobile-dock-expanded-dark.png"),
          animations: "disabled",
        });
        await page
          .getByRole("button", { name: "收起应用 Dock", exact: true })
          .tap();
      } else {
        await page.screenshot({
          path: info.outputPath("mobile-composer-edge-node-320-dark.png"),
          animations: "disabled",
        });
      }
    });
  }
});
