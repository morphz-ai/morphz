import { openSettings } from "./settings-helpers.js";
import { test, expect } from "@playwright/test";

test("通知角标固定高度、数字居中、零隐藏、大数封顶且不撑开工具按钮", async ({
  page,
}) => {
  let unread = 1;
  await page.route("**/api/notifications", (route) =>
    route.fulfill({
      json: {
        mode: "all",
        revision: 0,
        unread,
        items: Array.from({ length: unread }, (_, index) => ({
          id: index.toString(16).padStart(64, "0"),
          artifactId: `task-${index}`,
          title: `TEST 未读事项 ${index}`,
          reason: "需要你参与的事项",
          read: false,
        })),
      },
    }),
  );
  await page.goto("/");
  for (const appearance of ["亮色", "暗色"]) {
    await openSettings(page, "外观");
    await page.getByRole("button", { name: appearance, exact: true }).click();
    await page.keyboard.press("Escape");
    for (const count of [1, 12, 1000, 0]) {
      unread = count;
      // Notification reads are event-driven, not polled. A changed fixture
      // value alone is not a server invalidation. Opening the real panel
      // explicitly requests its snapshot even on a healthy connection.
      const reconciled = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/notifications") &&
          response.request().method() === "GET",
      );
      const trigger = page.locator(".notification-trigger");
      await trigger.click();
      await reconciled;
      const panel = page.getByRole("dialog", { name: "通知", exact: true });
      await panel.getByRole("button", { name: "关闭通知", exact: true }).click();
      await expect(
        page.getByRole("button", {
          name: count ? `通知，${count} 项未读` : "通知",
          exact: true,
        }),
      ).toBeVisible({ timeout: 5000 });
      const badge = trigger.locator(".notification-badge");
      await expect(trigger).toHaveCSS("width", "32px");
      if (!count) {
        await expect(badge).toHaveCount(0);
        continue;
      }
      await expect(badge).toHaveText(count > 99 ? "99+" : String(count));
      await expect(badge).toHaveCSS("align-items", "center");
      await expect(badge).toHaveCSS("justify-content", "center");
      await expect(badge).toHaveCSS("pointer-events", "none");
      const b = (await badge.boundingBox())!,
        t = (await trigger.boundingBox())!;
      expect(b.height).toBe(18);
      if (count === 1) expect(b.width).toBe(b.height);
      expect(b.width).toBeLessThan(34);
      expect(b.y).toBe(t.y - 1);
      expect(b.x + b.width).toBe(t.x + t.width + 3);
      expect(
        await badge.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await page.locator(".sidebar-header").screenshot({
        path: `test-results/notification-badge-${appearance}-${count}.png`,
      });
    }
  }
});
