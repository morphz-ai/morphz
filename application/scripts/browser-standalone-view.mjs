import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { join } from "node:path";

// Real connector, tab driver and Runtime. Only the task site and model are fixtures.
export async function runStandaloneView({
  context,
  front,
  tabs,
  engine,
  continueOtherTabs,
}) {
  await front.bringToFront();
  await front.setViewportSize({ width: 1440, height: 900 });
  await front
    .getByText("MZ_EXTENSION_PURCHASE", { exact: true })
    .last()
    .click({ timeout: 7000 });
  await front
    .getByRole("button", { name: "并排查看 3 页", exact: true })
    .first()
    .click({ timeout: 9500 });
  let stage;
  await expect
    .poll(
      async () => {
        for (const page of context.pages()) {
          if ((await page.locator(".computer-tile").count()) === 3) {
            stage = page;
            return true;
          }
        }
        return false;
      },
      { timeout: 9500 },
    )
    .toBe(true);
  const tiles = stage.locator(".computer-tile");
  const selected = tiles.filter({ hasText: "独立报价 42" });
  const button = (name) => selected.getByRole("button", { name, exact: true });
  for (const price of [41, 42, 43]) {
    const img = tiles.filter({ hasText: "独立报价 " + price }).locator("img");
    await expect(img).toBeVisible({ timeout: 10000 });
    await img.evaluate((el) => el.decode());
  }
  await button("接管").click({ timeout: 6000 });
  await expect(selected.getByText("由我控制")).toBeVisible({ timeout: 7500 });
  assert.equal(await tiles.getByText("由 Agent 控制").count(), 2);
  assert.equal(await button("切到前台").count(), 0);
  const point = await tabs[1].locator("input").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      w: innerWidth,
      h: innerHeight,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    };
  });
  const img = selected.locator("img[tabindex]");
  await img.evaluate((el) => el.decode());
  const r = await img.boundingBox();
  const scale = Math.min(r.width / point.w, r.height / point.h);
  await img.click({
    position: {
      x: (r.width - point.w * scale) / 2 + scale * point.x,
      y: (r.height - point.h * scale) / 2 + scale * point.y,
    },
  });
  await stage.keyboard.type("42");
  await expect(tabs[1].locator("input")).toHaveValue("42");
  await button("全选").click();
  await selected.getByRole("textbox").fill("人工核对 42");
  await button("输入文字").click();
  await expect(tabs[1].locator("input")).toHaveValue("人工核对 42");
  for (const n of [0, 2])
    await expect(tabs[n].locator("input")).toHaveValue("");
  const frame = (n) =>
    tiles.filter({ hasText: "独立报价 " + (41 + n) }).locator("img");
  const seen = await Promise.all(
    [0, 2].map((n) => frame(n).getAttribute("src")),
  );
  await continueOtherTabs();
  for (const [i, n] of [0, 2].entries()) {
    await expect(tabs[n].locator("input")).toHaveValue("自动核对 " + (41 + n));
    await expect
      .poll(async () => (await frame(n).getAttribute("src")) !== seen[i])
      .toBe(true);
    await frame(n).evaluate((el) => el.decode());
  }
  await expect(tabs[1].locator("input")).toHaveValue("人工核对 42");
  await expect(selected.getByText("由我控制")).toBeVisible();
  assert.equal(await tiles.getByText("由 Agent 控制").count(), 2);
  await expect(button("交还")).toBeEnabled();
  if (process.env.MZ_EVIDENCE)
    await stage.screenshot({
      path: join(process.env.MZ_EVIDENCE, "standalone-" + engine + ".png"),
    });
  await button("交还").click();
  await expect(button("接管")).toBeVisible();
  for (let i = 3; i > 0; i--) {
    await expect(tiles).toHaveCount(i);
    await tiles.first().getByRole("button", { name: "关闭画面" }).click();
  }
}
