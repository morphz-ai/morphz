import { expect, type Page } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

async function seedDialogueMessage(page: Page) {
  const inputs: PlatformHistory["inputs"] = [];
  const presentation = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "shortcut-fixture-model",
      deliveries: inputs.map((input) => ({
        inputId: input.id,
        state: "completed" as const,
        error: null,
        retryable: false,
      })),
      messages: inputs.map((input, i) => ({
        id: `shortcut-reply-${i}`,
        ...presentation.scope,
        inputId: input.id,
        rootId: null,
        artifactId: null,
        kind: "reply" as const,
        createdAt: new Date(
          new Date(input.createdAt).getTime() + 1000,
        ).toISOString(),
        text: "用于验证查找快捷键的合成回复。",
      })),
    },
  }));
  inputs.push(
    presentation.input(
      "shortcut-fixture-0",
      "第一条测试消息",
      "2026-09-10T10:00:00Z",
    ),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "查找对话", exact: true }),
  ).toBeVisible();
}

test("macOS: Ctrl+F 保留光标前移不触发查找，Cmd+F/Cmd+K 正常触发", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {
      value: "MacIntel",
      configurable: true,
    });
    Object.defineProperty(navigator, "userAgentData", {
      value: { platform: "macOS" },
      configurable: true,
    });
  });

  await seedDialogueMessage(page);
  const input = page.getByLabel("AI 输入内容");
  await input.fill("abcdef");
  await input.focus();
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1));

  const convSearch = page.getByRole("dialog", { name: "查找当前对话" });
  const globalSearch = page.getByRole("dialog", { name: "搜索资料" });

  // Ctrl+F must not be prevented or open conversation search.
  const ctrlFPrevented = await input.evaluate((el: HTMLTextAreaElement) => {
    const event = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(ctrlFPrevented).toBe(false);

  await input.press("Control+f");
  await expect(convSearch).toHaveCount(0);
  if (process.platform === "darwin") {
    expect(
      await input.evaluate((el: HTMLTextAreaElement) => el.selectionStart),
    ).toBe(2);
  }

  // Cmd+F opens conversation search; Escape closes it.
  await input.press("Meta+f");
  await expect(convSearch).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(convSearch).toHaveCount(0);

  // Ctrl+K does not open global search; Cmd+K opens it.
  await input.focus();
  await input.press("Control+k");
  await expect(globalSearch).toHaveCount(0);
  await input.press("Meta+k");
  await expect(globalSearch).toBeVisible();

  // Ctrl+K inside global search does not close it; Cmd+K closes it.
  const searchInput = page.getByLabel("全文搜索");
  await expect(searchInput).toBeFocused();
  await searchInput.press("Control+k");
  await expect(globalSearch).toBeVisible();
  await searchInput.press("Meta+k");
  await expect(globalSearch).toHaveCount(0);
});

test("非 macOS: Meta+F/Meta+K 不触发，Ctrl+F/Ctrl+K 正常触发", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {
      value: "Win32",
      configurable: true,
    });
    Object.defineProperty(navigator, "userAgentData", {
      value: { platform: "Windows" },
      configurable: true,
    });
  });

  await seedDialogueMessage(page);
  const input = page.getByLabel("AI 输入内容");
  await input.fill("abcdef");
  await input.focus();

  const convSearch = page.getByRole("dialog", { name: "查找当前对话" });
  const globalSearch = page.getByRole("dialog", { name: "搜索资料" });

  await input.press("Meta+f");
  await expect(convSearch).toHaveCount(0);
  await input.press("Control+f");
  await expect(convSearch).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(convSearch).toHaveCount(0);

  await input.focus();
  await input.press("Meta+k");
  await expect(globalSearch).toHaveCount(0);
  await input.press("Control+k");
  await expect(globalSearch).toBeVisible();
  const searchInput = page.getByLabel("全文搜索");
  await expect(searchInput).toBeFocused();
  await searchInput.press("Control+k");
  await expect(globalSearch).toHaveCount(0);
});
