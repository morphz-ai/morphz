import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { chromium } from "@playwright/test";
import { browserActionSchema } from "../packages/core/src/browser.js";

const executablePath = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
const gate = {
  skip: existsSync(executablePath || chromium.executablePath())
    ? false
    : "set MORPHZ_TEST_BROWSER_EXECUTABLE or install Playwright Chromium",
};
const { pageAction } = createRequire(import.meta.url)(
  "../apps/desktop/browser-page.cjs",
);
async function setup(t: TestContext, html: string) {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("https://check.invalid/**", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: html }),
  );
  await page.goto("https://check.invalid/");
  const run = async (action: unknown) => {
    const value = browserActionSchema.parse(action);
    const result = (await page.evaluate(
      "(" +
        pageAction.toString() +
        ")(" +
        JSON.stringify(value) +
        "," +
        JSON.stringify(randomUUID()) +
        ")",
    )) as {
      text: string;
      complete: boolean;
      nextCursor?: string;
      snapshotId: string;
      elements: { ref: string; role: string; label: string }[];
      dispatched?: boolean;
      filled?: boolean;
    };
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 45000);
    return result;
  };
  return { page, run };
}
test("browser snapshot vocabulary is bounded, typed and closed", () => {
  for (const invalid of [
    { limit: 0 },
    { cursor: "1" },
    { limit: 101 },
    { selector: "*" },
    { filesAllowed: true },
    { content: "script" },
  ]) {
    assert.equal(
      browserActionSchema.safeParse({ type: "snapshot", ...invalid }).success,
      false,
    );
  }
});
test(
  "find, page and operate beyond control 150, including links and an open shadow root",
  gate,
  async (t) => {
    const { page, run } = await setup(
      t,
      '<a href="/a">首页</a><section></section><div id="target"></div><button hidden>hidden</button><input type=password value="secret">',
    );
    await page.evaluate(() => {
      for (let i = 1; i <= 180; i++) {
        const el = document.createElement("button");
        el.textContent = "报价 " + i;
        el.onclick = () => {
          document.title = "已选 " + i;
        };
        document.querySelector("section")!.append(el);
      }
      document
        .querySelector("#target")!
        .attachShadow({ mode: "open" }).innerHTML = "<button>影子</button>";
    });
    const first = await run({ type: "snapshot", role: "button", limit: 75 });
    assert.equal(first.elements.length, 75);
    assert.equal(first.complete, false);
    const second = await run({ type: "snapshot", cursor: first.nextCursor });
    const third = await run({ type: "snapshot", cursor: second.nextCursor });
    assert.equal(third.elements[0]?.label, "报价 151");
    assert.equal(third.elements.at(-1)?.label, "影子");
    assert.equal(third.complete, true);
    assert.doesNotMatch(JSON.stringify(third), /secret|hidden/);
    await assert.rejects(
      run({ type: "click", snapshotId: first.snapshotId, ref: "e0" }),
      /过期/,
    );
    assert.equal(
      (await run({ type: "click", snapshotId: third.snapshotId, ref: "e0" }))
        .dispatched,
      true,
    );
    assert.equal(await page.title(), "已选 151");
    await assert.rejects(
      run({ type: "click", snapshotId: third.snapshotId, ref: "e0" }),
      /过期/,
    );
    const target = await run({
      type: "snapshot",
      name: "报价 151",
      role: "button",
    });
    assert.equal(target.elements.length, 1);
  },
);
test(
  "UTF-8 budget preserves long text and quotes; sparse pages provide continuation",
  gate,
  async (t) => {
    const { page, run } = await setup(
      t,
      "<p></p><section></section><button>最后一项</button>",
    );
    const text = '测试😊"\n'.repeat(5800) + "结束";
    await page.evaluate((value) => {
      document.querySelector("p")!.textContent = value;
      document.querySelector("section")!.innerHTML = "<i></i>".repeat(3000);
    }, text);
    let read = await run({ type: "snapshot", content: "text" }),
      value = read.text,
      n = 0;
    while (!read.complete && ++n < 20) {
      read = await run({ type: "snapshot", cursor: read.nextCursor });
      value += read.text;
    }
    assert.equal(read.complete, true);
    assert.equal(value, text + "\n最后一项\n");
    const search = await run({ type: "snapshot", name: "最后" });
    assert.equal(search.complete, false);
    assert.deepEqual(search.elements, []);
    assert.equal(
      (await run({ type: "snapshot", cursor: search.nextCursor })).elements[0]
        ?.label,
      "最后一项",
    );
  },
);
test(
  "snapshot rejects invalid continuations, changed destinations and human edits",
  gate,
  async (t) => {
    const { page, run } = await setup(
      t,
      '<input aria-label="说明"><a href="/a">下一步</a>',
    );
    const first = await run({ type: "snapshot", limit: 1 });
    await assert.rejects(
      run({ type: "snapshot", cursor: first.nextCursor, role: "button" }),
      /筛选/,
    );
    await page.evaluate(() => document.body.append("updated"));
    await assert.rejects(
      run({ type: "snapshot", cursor: first.nextCursor }),
      /过期/,
    );
    const input = await run({ type: "snapshot", name: "说明" });
    await page.locator("input").fill("人工");
    await assert.rejects(
      run({
        type: "fill",
        snapshotId: input.snapshotId,
        ref: "e0",
        value: "覆盖",
      }),
      /变化/,
    );
    assert.equal(await page.locator("input").inputValue(), "人工");
    const link = await run({ type: "snapshot", role: "link" });
    await page.evaluate(() => {
      document.querySelector("a")!.href = "/different";
    });
    await assert.rejects(
      run({ type: "click", snapshotId: link.snapshotId, ref: "e0" }),
      /变化/,
    );
    assert.equal(page.url(), "https://check.invalid/");
  },
);
