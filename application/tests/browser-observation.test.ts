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
      elements: {
        ref: string;
        role: string;
        label: string;
        options?: { label: string; value: string | null; disabled?: boolean }[];
        optionOffset?: number;
        optionCount?: number;
        moreOptions?: boolean;
      }[];
      dispatched?: boolean;
      filled?: boolean;
      reason?: string;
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
  "select uses the exact value before a unique label without changing unavailable or ambiguous choices",
  gate,
  async (t) => {
    const { page, run } = await setup(
      t,
      `<select aria-label="月份" onchange="document.title=this.value">
        <option value="04">四月</option>
        <option value="05">五月</option>
        <option value="06">05</option>
        <option value="07">夏季</option><option value="08">夏季</option>
        <option value="09" hidden>隐藏</option>
        <option value="q4">十月</option><option value="q4">十一月</option>
        <optgroup disabled label="冬季"><option value="12">十二月</option></optgroup>
      </select>`,
    );
    async function fill(value: string) {
      const snapshot = await run({ type: "snapshot", name: "月份" });
      return run({
        type: "fill",
        snapshotId: snapshot.snapshotId,
        ref: "e0",
        value,
      });
    }
    assert.ok((await fill("五月")).filled);
    assert.equal(await page.title(), "05");
    assert.ok((await fill("四月")).filled);
    assert.ok((await fill("05")).filled);
    assert.equal(await page.title(), "05");
    assert.equal((await fill("夏季")).reason, "ambiguous_option");
    assert.equal((await fill("q4")).reason, "ambiguous_option");
    assert.equal((await fill("12")).reason, "unavailable_option");
    assert.equal((await fill("隐藏")).reason, "unavailable_option");
    const before = await run({ type: "snapshot" });
    assert.doesNotMatch(JSON.stringify(before), /隐藏/);
    const choices = before.elements[0]!.options!;
    assert.equal(choices[1]?.value, "05");
    assert.equal(choices[1]?.label, "五月");
    assert.equal(choices.at(-1)?.disabled, true);
    await page.evaluate(() => {
      document.querySelector("option")!.value = "changed";
    });
    assert.equal(
      (
        await run({
          type: "fill",
          snapshotId: before.snapshotId,
          ref: "e0",
          value: "04",
        })
      ).reason,
      "options_changed",
    );
    assert.equal(await page.title(), "05");
    assert.equal(await page.locator("select").inputValue(), "05");
  },
);
test(
  "long selects obey the byte budget, advance the page cursor and bind filling to the current slice",
  gate,
  async (t) => {
    const { page, run } = await setup(
      t,
      '<select aria-label="地区"></select><button>确认</button>',
    );
    await page.evaluate(() => {
      const select = document.querySelector("select")!;
      for (let i = 0; i < 155; i++)
        select.add(new Option("城市" + i + "界".repeat(350), "id-" + i));
    });
    const first = await run({ type: "snapshot" });
    const count = first.elements[0]!.options!.length;
    assert.ok(count > 0 && count < 48);
    assert.equal(first.complete, false);
    assert.equal(first.elements[0]?.optionCount, 155);
    const firstValue = first.elements[0]!.options![0]!;
    assert.equal(
      (
        await run({
          type: "fill",
          snapshotId: first.snapshotId,
          ref: "e0",
          value: firstValue.label,
        })
      ).reason,
      "use_value_from_current_options",
    );
    let read = await run({ type: "snapshot" });
    let offset = 0;
    for (;;) {
      const menu = read.elements[0]!;
      assert.equal(menu.optionOffset, offset);
      const options = menu.options!;
      assert.ok(options.length > 0 && options.length <= 48);
      for (const option of options)
        assert.equal(option.value, "id-" + offset++);
      assert.equal(menu.moreOptions, offset < 155);
      if (read.complete) break;
      assert.ok(read.nextCursor);
      read = await run({ type: "snapshot", cursor: read.nextCursor });
    }
    assert.equal(offset, 155);
    assert.equal(read.elements[1]?.label, "确认");
    assert.ok(
      (
        await run({
          type: "fill",
          snapshotId: read.snapshotId,
          ref: "e0",
          value: "id-154",
        })
      ).filled,
    );
    assert.equal(await page.locator("select").inputValue(), "id-154");
  },
);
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
