import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "../../application/node_modules/playwright/index.mjs";
import { mkdir } from "node:fs/promises";
import { startServer } from "./server.mjs";

test("Chinese writing surface: first-text feedback, real Tab/undo, IME, stale input and narrow layout", async (t) => {
  let prepareCalls = 0;
  const requestedThinking = [];
  const firstDraft = Promise.withResolvers();
  const commits = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => {
    firstDraft.resolve();
    for (const commit of commits) commit.resolve();
  });
  const client = {
    async prepare() {
      prepareCalls++;
      return { sourceVersion: 1016, model: "current-model", effort: "max" };
    },
    async cancel() {
      return { confirmed: true };
    },
    async complete(input, emit) {
      const index = requestedThinking.push(input.thinking) - 1;
      emit({ type: "accepted", root: "fixture", id: input.id });
      if (index === 0) await firstDraft.promise;
      emit({
        type: "candidate",
        text: "放进衣袋，推门走向巷子深处。",
        committed: false,
      });
      await commits[index].promise;
      const result = {
        id: input.id,
        status: "completed",
        effort: input.thinking ? "max" : "none",
        candidate: "放进衣袋，推门走向巷子深处。",
        metrics: { firstTextMs: 160, firstUsableMs: 160, commitMs: 260 },
        usage: {
          records: [{ usage: { input_tokens: 100, output_tokens: 30 } }],
        },
        draftUpdates: 1,
      };
      emit({ type: "result", result });
      return result;
    },
  };
  const { server, origin } = await startServer(client);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });
  const page = await browser.newPage({
    viewport: { width: 1160, height: 850 },
    colorScheme: "dark",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin);
  const editor = page.getByRole("textbox", { name: "中文文稿" });
  const thinking = page.getByRole("checkbox", { name: "思考", exact: true });
  const original = await editor.inputValue();
  await page.getByRole("button", { name: "连接现有 Agent" }).click();
  assert.equal(await thinking.isChecked(), false);
  await page.getByRole("button", { name: "补全", exact: true }).click();
  assert.equal(
    await page.getByRole("status").textContent(),
    "等待 Agent 生成候选…",
  );
  assert.equal(await page.locator("#activity").isVisible(), true);
  firstDraft.resolve();
  await page.getByRole("status").filter({ hasText: "候选正在生成" }).waitFor();
  assert.equal(await editor.inputValue(), original);
  commits[0].resolve();
  await page.getByRole("status").filter({ hasText: "Tab 接受" }).waitFor();
  assert.equal(
    await editor.inputValue(),
    original,
    "preview must not mutate the author document",
  );
  assert.equal(
    await page.locator(".ghost").textContent(),
    "放进衣袋，推门走向巷子深处。",
  );
  await editor.press("Tab");
  assert.equal(
    await editor.inputValue(),
    original + "放进衣袋，推门走向巷子深处。",
  );
  await editor.press("ControlOrMeta+z");
  assert.equal(await editor.inputValue(), original);
  await thinking.check();
  assert.deepEqual(requestedThinking, [false]);
  assert.equal(await editor.inputValue(), original);
  await page.getByRole("button", { name: "补全", exact: true }).click();
  await editor.press("End");
  await editor.press("x");
  commits[1].resolve();
  await page.getByRole("status").filter({ hasText: "文稿已变化" }).waitFor();
  assert.equal(await page.locator(".ghost").count(), 0);
  await editor.dispatchEvent("compositionstart");
  assert.equal(
    await page.getByRole("button", { name: "补全", exact: true }).isDisabled(),
    true,
  );
  await editor.dispatchEvent("compositionend");
  await page.getByText("测量记录", { exact: true }).click();
  assert.match(await page.locator("#memory").textContent(), /内部状态修订号/);
  assert.match(await page.locator("#metrics").textContent(), /本次思考设置max/);
  assert.equal(prepareCalls, 1);
  assert.deepEqual(requestedThinking, [false, true]);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(requestedThinking.length, 2, "healthy idle must not request");
  await mkdir("/tmp/morphz-writing-completion/visual-fixtures", {
    recursive: true,
    mode: 0o700,
  });
  await page.screenshot({
    path: "/tmp/morphz-writing-completion/visual-fixtures/wide-dark.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  const geometry = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    viewport: innerWidth,
    font: getComputedStyle(document.querySelector("textarea")).fontSize,
  }));
  assert.ok(geometry.scroll <= geometry.viewport, "no horizontal overflow");
  assert.equal(geometry.font, "16px");
  await page.screenshot({
    path: "/tmp/morphz-writing-completion/visual-fixtures/narrow-light.png",
    fullPage: true,
  });
  assert.deepEqual(errors, []);
  await page.reload();
  assert.equal(await thinking.isChecked(), true);
  assert.equal(requestedThinking.length, 2);
});
