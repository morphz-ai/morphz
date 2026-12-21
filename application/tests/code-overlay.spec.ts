import { expect } from "@playwright/test";
import {
  test,
  mockPlatformConversation,
} from "./platform-conversation-fixture.js";
import { enableExperimentalApps, openInput } from "./interaction-helpers.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";

test("Code 跟随末行避让悬浮输入，翻看历史时不被抢回底部", async ({
  page,
}, info) => {
  const inputs: PlatformHistory["inputs"] = [];
  const messages: PlatformHistory["runtime"]["messages"] = [];
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      messages,
    },
  }));
  const now = Date.now() - 5000;
  inputs.push(
    fixture.input("overlay-input", "检查执行结果", new Date(now).toISOString()),
  );
  const last = "最后一行：回归测试已结束。";
  messages.push({
    id: "overlay-result",
    ...fixture.scope,
    inputId: inputs[0]!.id,
    artifactId: null,
    kind: "reply",
    createdAt: new Date(now + 1000).toISOString(),
    text: Array.from({ length: 48 }, (_, i) => `检查第 ${i + 1} 项。`)
      .concat(last)
      .join("\n\n"),
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await enableExperimentalApps(page);
  await openInput(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开Code", exact: true }).click();
  const view = page.locator(".code-view");
  const tail = view.getByText(last, { exact: true });
  const scroll = view.locator(".code-scroll");
  const hide = page.getByRole("button", { name: "收起 AI 输入框" });
  await expect(tail).toBeVisible();
  await openInput(page);
  await hide.click();
  await expect(page.locator(".composer-reopen")).toBeVisible();
  const clearance = () =>
    tail.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const top = Math.min(
        ...Array.from(
          node
            .closest(".primary-panel")!
            .querySelectorAll(
              ".composer-reopen, .composer, .application-dock, .exchange-controls-slot, .exchange-panel > .conversation",
            ),
          (el) => el.getBoundingClientRect(),
        )
          .filter((r) => r.height && r.width)
          .map((r) => r.top),
      );
      const viewport = node.closest(".code-scroll")!.getBoundingClientRect();
      return Number.isFinite(top) && rect.top >= viewport.top
        ? Math.round(top - rect.bottom)
        : -1;
    });
  async function check(label: string) {
    await expect.poll(clearance).toBeGreaterThanOrEqual(8);
    console.log(label, "末行净距(px)", await clearance());
    await page.screenshot({ path: info.outputPath(`${label}.png`) });
  }
  await check("collapsed");
  const height = await view.evaluate((el) => el.clientHeight);
  const input = await openInput(page);
  await check("input");
  const before = await input.evaluate((el) => el.clientHeight);
  await input.fill("第一行\n第二行\n第三行\n第四行\n第五行\n第六行");
  await expect
    .poll(() => input.evaluate((el) => el.clientHeight))
    .toBeGreaterThan(before);
  await check("multiline");
  expect(await view.evaluate((el) => el.clientHeight)).toBe(height);
  await hide.click();
  await expect(page.locator(".composer-reopen")).toBeVisible();
  await page.setViewportSize({ width: 1120, height: 610 });
  await check("short");
  await scroll.evaluate((el) => {
    el.scrollTop = 120;
  });
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(120);
  await openInput(page);
  await expect(hide).toBeVisible();
  await expect(scroll).toHaveJSProperty("scrollTop", 120);
});
