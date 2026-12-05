import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { test } from "node:test";
import { chromium } from "../../node_modules/playwright/index.mjs";
import { startWriter } from "./server.mjs";

const models = new Map([
  ["writer-flash", { on: "high", off: true }],
  ["writer-second", { off: true }],
]);
const source =
  "凌晨两点，阿遥才拿到钥匙。凌晨一点，她用刚拿到的钥匙打开了房门。";
const suggestion = "门缝里的光跟着她的脚步一寸寸退去。";

async function setup(testContext, options = {}, { shadow = false } = {}) {
  const { server, origin } = await startWriter({ models, ...options });
  testContext.after(() => new Promise((resolve) => server.close(resolve)));
  const browser = await chromium.launch();
  testContext.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1280, height: 850 },
  });
  const page = await context.newPage();
  if (shadow) {
    await page.route(origin + "/shadow-writer.mjs", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `
          const host = document.createElement("div");
          const root = host.attachShadow({ mode: "open" });
          const style = document.querySelector('link[rel="stylesheet"]').cloneNode();
          root.append(style, ...document.querySelectorAll("#workspace, dialog"));
          document.body.append(host);
          const { mountWriting } = await import("/app.mjs");
          mountWriting({ root });
        `,
      }),
    );
    await page.route(origin + "/", async (route) => {
      const response = await route.fetch();
      const html = await response.text();
      await route.fulfill({
        response,
        body: html.replace('src="/app.mjs"', 'src="/shadow-writer.mjs"'),
      });
    });
  }
  await page.goto(origin);
  return { context, page, origin };
}

function waitForValue(page, selector, value) {
  return page.waitForFunction(
    ([selector, value]) => document.querySelector(selector).value === value,
    [selector, value],
  );
}
function waitForText(page, selector, content) {
  return page.waitForFunction(
    ([selector, content]) =>
      document.querySelector(selector)?.textContent?.includes(content),
    [selector, content],
  );
}

test("the editor saves exact text, uses the real Tab undo stack, and has quiet idle, IME and stale work", async (t) => {
  const calls = [],
    cancels = [],
    delayed = Promise.withResolvers();
  const { page, context, origin } = await setup(t, {
    completion: {
      cancel: async (id) => cancels.push(id),
      complete: async (input, emit) => {
        calls.push(input);
        if (input.text.endsWith("迟")) await delayed.promise;
        emit({ type: "candidate", text: suggestion.slice(0, 5) });
        emit({ type: "committed", text: suggestion });
        return { status: "completed", candidate: suggestion };
      },
    },
  });
  const document = page.getByRole("textbox", { name: "正文" });
  await page.getByRole("textbox", { name: "文稿标题" }).fill("现场写作");
  await document.fill(source);
  await waitForText(page, "#saved", "已保存");
  await page.reload();
  await waitForValue(page, "#document", source);
  await waitForValue(page, "#title", "现场写作");
  await page.getByRole("button", { name: "写作设置" }).click();
  await page.getByLabel("写作模型").selectOption("writer-second");
  await page.getByRole("switch", { name: "停笔后补全" }).check();
  await page.getByRole("button", { name: "关闭写作设置" }).click();
  await document.focus();
  await page.waitForTimeout(660);
  assert.equal(calls.length, 0, "open and idle do not request generations");
  await document.dispatchEvent("compositionstart");
  await document.press("End");
  await page.keyboard.insertText("字");
  await page.waitForTimeout(660);
  assert.equal(calls.length, 0, "IME composition does not request generations");
  await document.dispatchEvent("compositionend");
  await page.locator("#suggest").click();
  await page.locator("#accept").waitFor({ state: "visible" });
  assert.ok(
    calls.every(
      (request) => request.model === "writer-second" && !request.thinking,
    ),
  );
  const before = await document.inputValue();
  await page.keyboard.press("Tab");
  const after = await document.inputValue();
  assert.ok(after.includes(suggestion));
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+z" : "Control+z",
  );
  assert.equal(await document.inputValue(), before);
  await document.fill(source + "迟");
  await page.locator("#suggest").click();
  await page.waitForFunction(
    () => document.getElementById("ai-loading").hidden === false,
  );
  await page.keyboard.insertText("新");
  delayed.resolve();
  assert.equal(await document.inputValue(), source + "迟新");
  await page.locator("#accept").waitFor({ state: "visible" });
  assert.ok(calls.at(-1).text.endsWith("迟新"));
  assert.ok(
    !(await page.locator("#writing-status").innerText()).includes("尚未结束"),
  );
  await waitForText(page, "#saved", "已保存");
  const sibling = await context.newPage();
  await sibling.goto(origin);
  await waitForValue(sibling, "#document", source + "迟新");
  await document.fill("已保存的改动");
  await waitForText(page, "#saved", "已保存");
  await sibling.getByRole("textbox", { name: "正文" }).fill("另一个窗口的文字");
  await waitForText(sibling, "#saved", "有其他版本");
  await sibling.getByRole("button", { name: "另存草稿" }).click();
  await waitForValue(sibling, "#title", "现场写作（草稿）");
  assert.equal(await document.inputValue(), "已保存的改动");
  assert.equal(
    await sibling.locator("#document").inputValue(),
    "另一个窗口的文字",
  );
});

test("cursor movement, punctuation and typing preserve the same in-flight and confirmed candidate", async (t) => {
  const calls = [];
  const cancels = [];
  const finish = Promise.withResolvers();
  const draft = "The rain stopped, but the street was still wet.\n\nShe opened the door.";
  const candidate = " She listened for footsteps.";
  const { page } = await setup(
    t,
    {
      completion: {
        cancel: async (id) => cancels.push(id),
        async complete(input, emit) {
          calls.push(input);
          emit({ type: "candidate", text: candidate.slice(0, 13) });
          await finish.promise;
          emit({ type: "committed", text: candidate });
          return { status: "completed", candidate };
        },
      },
    },
    { shadow: true },
  );
  const editor = page.getByRole("textbox", { name: "正文" });
  const ghost = page.locator(".ghost");
  const setCaret = (position) =>
    editor.evaluate(
      (element, offset) => element.setSelectionRange(offset, offset),
      position,
    );
  await editor.fill(draft);
  await editor.evaluate((element) => {
    // The native host does not consistently emit this event for keyboard
    // moves in the shadow tree.
    element.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), { capture: true });
  });
  await page.getByRole("button", { name: "写作设置" }).click();
  await page.getByRole("switch", { name: "停笔后补全" }).check();
  await page.getByRole("button", { name: "关闭写作设置" }).click();
  const edited = draft.replace(",", "");
  try {
    await page.locator("#suggest").click();
    await ghost.waitFor({ state: "visible" });
    await editor.press("ArrowLeft");
    await ghost.waitFor({ state: "hidden" });
    await editor.press("Tab");
    assert.equal(await editor.inputValue(), draft);
    await setCaret(draft.indexOf(",") + 1);
    await editor.press("Backspace");
    assert.equal(await editor.inputValue(), edited);
  } finally {
    finish.resolve();
  }
  await setCaret(edited.length);
  await page.locator("#accept").waitFor({ state: "visible" });
  assert.equal(await ghost.textContent(), candidate);

  await editor.press("Space");
  assert.equal(await ghost.textContent(), candidate.trimStart());
  await editor.dispatchEvent("compositionstart");
  await ghost.waitFor({ state: "hidden" });
  await page.keyboard.insertText("She ");
  await editor.dispatchEvent("compositionend");
  await ghost.filter({ hasText: "listened for footsteps." }).waitFor();
  const beforeTab = edited + " She ";
  assert.equal(await editor.inputValue(), beforeTab);
  assert.equal(await ghost.textContent(), "listened for footsteps.");
  await page.waitForTimeout(540);
  assert.equal(calls.length, 1, "preserving a candidate creates no extra model work");
  assert.deepEqual(cancels, []);
  await editor.press("Tab");
  assert.equal(await editor.inputValue(), edited + candidate);
  await ghost.waitFor({ state: "hidden" });
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  assert.equal(await editor.inputValue(), beforeTab);
});

test("two panels share one explicit read, anchor to the right paragraph, and fit light and dark windows", async (t) => {
  const requests = [];
  const { page } = await setup(t, {
    review: {
      cancel: async () => {},
      complete: async (input) => {
        requests.push(input);
        return {
          status: "completed",
          candidate:
            "校对\t时间线\t凌晨一点\t这一句早于拿到钥匙的时间。\t调整顺序或交代是两天。\n灵感\t门没有锁\t他推门才发现原来有人先到了。",
        };
      },
    },
  });
  await page.locator("#title").fill("雨到凌晨");
  await page
    .locator("#document")
    .fill(
      "院里最后一盏灯也灭了。雨顺着瓦缝下来，在青砖边汇成细流。\n\n" + source,
    );
  await page.getByRole("button", { name: "校对" }).click();
  await page.getByRole("button", { name: "校对这段" }).click();
  await page.getByRole("button", { name: "凌晨一点" }).waitFor();
  assert.equal(requests.length, 1);
  if (process.env.WRITING_SCREENSHOTS) {
    await mkdir(process.env.WRITING_SCREENSHOTS, { recursive: true });
    await page.screenshot({
      path: process.env.WRITING_SCREENSHOTS + "/wide-light.png",
    });
  }
  await page.getByRole("button", { name: "凌晨一点" }).click();
  assert.equal(
    await page
      .locator("#document")
      .evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)),
    "凌晨一点",
  );
  await page.getByRole("button", { name: /灵感/ }).click();
  await waitForText(page, "#review-items", "门没有锁");
  assert.equal(requests.length, 1);
  await page.setViewportSize({ width: 390, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  assert.equal(await page.locator("#canvas").isVisible(), false);
  assert.equal(await page.locator("#companion").isVisible(), true);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    390,
  );
  if (process.env.WRITING_SCREENSHOTS)
    await page.screenshot({
      path: process.env.WRITING_SCREENSHOTS + "/narrow-dark.png",
    });
  await page.getByRole("button", { name: "关闭侧栏" }).click();
  assert.equal(await page.locator("#canvas").isVisible(), true);
  assert.equal(await page.locator("#companion").isVisible(), false);
});

test("directory keys advance through metadata pages even when an older manuscript is edited", async (t) => {
  const { page } = await setup(t);
  const result = await page.evaluate(async () => {
    const { openManuscripts } = await import("/manuscripts.mjs");
    const db = await openManuscripts("writing-pagination-test");
    const insertions = [];
    for (let i = 0; i < 27; i++) {
      const id = "fixture-" + String(i).padStart(2, "0");
      const record = await db.save({
        id,
        editor: "fixture",
        revision: 0,
        command: "initial-" + id,
        title: id,
        text: "只在打开文稿时读取的正文",
      });
      insertions.push(record.record);
    }
    const expected = insertions
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
      .map((doc) => doc.id);
    const first = await db.list(null, 10);
    const id = expected[15];
    const amended = await db.save({
      id,
      editor: "fixture",
      revision: 1,
      command: "edit-" + id,
      title: "修订",
      text: "修订正文",
    });
    const second = await db.list(first.next, 10);
    const last = await db.list(second.next, 10);
    const records = [...first.entries, ...second.entries, ...last.entries];
    const opened = await db.read(id);
    db.close();
    return {
      expected,
      order: records.map((row) => row.id),
      lengths: [
        first.entries.length,
        second.entries.length,
        last.entries.length,
      ],
      lastCursor: last.next,
      hasOnlyMetadata: records.every((row) => !Object.hasOwn(row, "text")),
      amendedRevision: amended.record.revision,
      openedText: opened.text,
    };
  });
  assert.deepEqual(result.order, result.expected);
  assert.deepEqual(result.lengths, [10, 10, 7]);
  assert.equal(result.lastCursor, null);
  assert.equal(result.hasOnlyMetadata, true);
  assert.equal(result.amendedRevision, 2);
  assert.equal(result.openedText, "修订正文");
});
