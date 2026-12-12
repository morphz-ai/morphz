// Keep one viewer mounted throughout the task, including the change of surface.
import { expect } from "@playwright/test";
import { join } from "node:path";
import assert from "node:assert/strict";

export async function openSalesView(controller, fixture, narrow) {
  const front = await controller.newPage();
  const marker = "核对十二月销售表";
  const size = narrow ? "phone" : "desktop";
  await front.setViewportSize(
    narrow ? { width: 393, height: 852 } : { width: 1440, height: 900 },
  );
  // Exercise the inline viewer on browsers without document PiP, rather
  // than taking a picture of a separate desktop window at phone width.
  if (narrow)
    await front.addInitScript(() =>
      Object.defineProperty(window, "documentPictureInPicture", {
        value: undefined,
      }),
    );
  await front.goto(fixture.origin);
  const input = front.getByLabel("AI 输入内容");
  await input.fill("MZ_WARMUP");
  await input.press("Enter");
  await front
    .getByText("MZ_SALES_END", { exact: true })
    .last()
    .waitFor({ timeout: 20000 });
  const [session] = fixture.sql(
    "SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1",
  );
  assert.ok((await fixture.setSessionPermission(session.id, "full_access")).ok);
  await front
    .getByRole("button", { name: "默认执行节点", exact: true })
    .click({ timeout: 5000 });
  await front
    .getByRole("menuitemradio", { name: "验收 Mac" })
    .click({ timeout: 5000 });
  const since = fixture.requests.length;
  fixture.hold(marker);
  await input.fill(marker);
  await input.press("Enter");
  const pending = await fixture.waitRequest(marker, since);
  let tile;
  async function save(stage) {
    if (!process.env.MZ_EVIDENCE) return;
    await tile.evaluate(async (t) => {
      const doc = t.ownerDocument;
      await doc.fonts.ready;
      await new Promise((resolve) =>
        doc.defaultView.requestAnimationFrame(() =>
          doc.defaultView.requestAnimationFrame(resolve),
        ),
      );
    });
    await (narrow ? front : tile).screenshot({
      animations: "disabled",
      path: join(
        process.env.MZ_EVIDENCE,
        "handoff-" + size + "-" + stage + ".png",
      ),
    });
  }
  async function verify(heading, stage) {
    await expect(tile).toHaveCount(1, { timeout: 10000 });
    if (narrow) {
      assert.ok(tile.page() === front);
      await expect(tile).toBeInViewport({ ratio: 0.99 });
    }
    await expect(tile.locator("img")).toHaveAttribute("alt", heading, {
      timeout: 12000,
    });
    await expect
      .poll(() => tile.locator("img").evaluate((im) => im.naturalWidth > 0), {
        timeout: 5000,
      })
      .toBe(true);
    await save(stage);
    console.log("PASS single viewer", size, stage);
  }
  async function watch() {
    await front
      .getByText(marker, { exact: true })
      .last()
      .click({ timeout: 6000 });
    await front
      .getByRole("button", { name: "查看任务页", exact: true })
      .first()
      .click({ timeout: 8000 });
    await expect
      .poll(
        async () => {
          for (const page of controller.pages()) {
            const candidate = page.locator(".computer-tile");
            if (await candidate.first().isVisible()) tile = candidate;
          }
          return !!tile;
        },
        { timeout: 7500 },
      )
      .toBe(true);
    await verify(/销售表/, "browser");
  }
  const button = (name) => tile.getByRole("button", { name, exact: true });
  async function typeTitle(value) {
    await expect(tile.locator("img")).toHaveAttribute("alt", /月报验收/);
    await button("切到前台").click({ timeout: 5000 });
    const picture = tile.locator("img[tabindex]");
    await expect(picture).toBeVisible({ timeout: 5000 });
    const point = await picture.evaluate((img) => {
      const { width, height } = img.getBoundingClientRect();
      const k = Math.min(width / img.naturalWidth, height / img.naturalHeight);
      // The disposable AppKit test window has a fixed 456 × 172 point content area.
      return {
        x: width / 2,
        y:
          (height + img.naturalHeight * k) / 2 -
          (136 * img.naturalWidth * k) / 456,
      };
    });
    await picture.click({ position: point, timeout: 5000 });
    await button("全选").click({ timeout: 5000 });
    await tile.getByRole("textbox", { name: "向所选窗口输入" }).fill(value);
    await button("输入文字").click({ timeout: 5000 });
    // Focus, selection and cursor blinks can each change a JPEG before the
    // edit reaches AppKit. Its window title reflects the actual edited field.
    await expect(picture).toHaveAttribute("alt", "Morphz 月报验收 · " + value, {
      timeout: 6500,
    });
    await picture.evaluate((img) => img.decode());
  }
  async function takeover(edit) {
    await verify(/月报验收/, "native");
    await button("接管").click({ timeout: 5000 });
    await tile.getByText("由我控制").waitFor({ timeout: 8500 });
    const frame = () =>
      tile
        .locator("img")
        .getAttribute("src")
        .then((value) => value ?? "");
    const before = await frame();
    await edit(typeTitle);
    await expect
      .poll(
        async () => {
          const jpeg = await frame();
          return jpeg.length > 0 && jpeg !== before;
        },
        { timeout: 6500 },
      )
      .toBe(true);
    await save("takeover");
    await button("交还").click({ timeout: 6000 });
    await button("接管").waitFor({ timeout: 6000 });
  }
  async function back() {
    await verify(/销售表/, "return");
    await button("关闭画面").click({ timeout: 5000 });
  }
  return { marker, pending, watch, takeover, back };
}
