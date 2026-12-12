import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { PlatformClient } from "../../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../../packages/core/src/http-application-client.js";
import { readSavedInputs } from "../../apps/web/src/local-saved-inputs.js";
import type { ReaderService } from "../../packages/application/src/reader-service.js";
import type { ReadingSection } from "../../packages/core/src/reader.js";
import {
  readerOffsets,
  readerRange,
  readerSourceSpanAtPoint,
  readerViewport,
} from "../../apps/web/src/reader-dom.js";
import { openExchangeReading, openWorkspaceDesk } from "../interaction-helpers.js";

const platform = (page: Page) =>
  PlatformClient.connect(new HttpApplicationClient(new URL(page.url()).origin));
const readerStatus = (page: Page) =>
  page.locator(".reading-app:visible .reader-status").and(page.getByRole("status"));
async function readerEntry(page: Page, title: string) {
  const entries = await (
    await platform(page)
  ).content({ appId: "morphz.reader", query: title, limit: 10 });
  const entry = entries.items.find((item) => item.title === title);
  expect(entry, "读物必须真实保存并登记在 Platform 目录").toBeDefined();
  return entry!;
}
async function readerState(page: Page, contentId: string) {
  const response = await page.request.get(
    `/api/reader/state?artifactId=${encodeURIComponent(contentId)}&revision=1`,
  );
  expect(response.ok(), await response.text()).toBe(true);
  return response.json() as Promise<
    Awaited<ReturnType<ReaderService["state"]>>
  >;
}
async function readerMarks(page: Page, contentId: string) {
  const response = await page.request.get(
    `/api/reader/marks?artifactId=${encodeURIComponent(contentId)}&revision=1&limit=50`,
  );
  expect(response.ok(), await response.text()).toBe(true);
  return response.json() as Promise<
    Awaited<ReturnType<ReaderService["marks"]>>
  >;
}
/** No Runtime is configured in this suite. Saved questions are actual local
 * unsent records, not messages persisted by Platform or fake workspace rows. */
async function localInputs(page: Page) {
  const client = await platform(page);
  const scope = `${client.boot.centerId}:${client.boot.principalId}:${client.boot.actantId}`;
  const values = await page.evaluate(() =>
    Object.fromEntries(
      Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)!]),
    ),
  );
  const keys = Object.keys(values);
  const storage = {
    length: keys.length,
    key: (index: number) => keys[index] ?? null,
    getItem: (key: string) => values[key] ?? null,
  } as Storage;
  return readSavedInputs(storage, scope).map((item) => ({
    ...item.operation,
    id: item.commandId,
  }));
}
const localInput = async (page: Page, body: string) =>
  (await localInputs(page)).find((item) => item.body === body)!;
/** CSS highlights belong to each mounted reader, including hidden books.
 * Deleting this book's mark must clear its paint, not another book's marks. */
function paintedMarks(page: Page, includeNotes = true) {
  return page
    .locator(".reading-app:visible .reader-text")
    .evaluate(
      (root, notes) =>
        [...(CSS as any).highlights.entries()]
          .filter(
            ([key]: [string]) =>
              key.startsWith("reader-mark-") &&
              !key.endsWith("-citation") &&
              (notes || !key.includes("-note-")),
          )
          .reduce(
            (count: number, [, mark]: [string, Iterable<Range>]) =>
              count +
              [...mark].filter(
                (range) =>
                  root.contains(range.startContainer) &&
                  root.contains(range.endContainer),
              ).length,
            0,
          ),
      includeNotes,
    );
}
function captureSentInputs(page: Page) {
  const sentInputs: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/api\/(?:platform\/messages|messages)(?:\?|$)/.test(request.url())
    )
      sentInputs.push(request.url());
  });
  return sentInputs;
}
async function setup(page: Page) {
  await page.goto("/");
  const bootstrap = await page.request.get("/api/platform/bootstrap");
  expect(bootstrap.ok()).toBe(true);
  expect((await bootstrap.json()).capabilities.runtime).toBe(false);
  await openWorkspaceDesk(page);
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) await exit.click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "阅读 1.0.0" })
    .click();
  const library = page.getByRole("region", { name: "阅读书库" });
  const back = page.getByRole("button", { name: "全部读物", exact: true });
  await expect(library.or(back)).toBeVisible();
  if (await back.isVisible()) await back.click();
  await expect(library).toBeVisible();
}
async function importBook(page: Page, source?: string) {
  const name = `TEST 阅读长标题验收 ${randomUUID().slice(0, 8)} 人物关系与原文依据及跨章节讨论.md`;
  const body =
    source ??
    "# 周纪一\n\n先王慎德。\n\n先王慎德。第二处原文。\n\n" +
      Array.from(
        { length: 45 },
        (_, i) => `阅读第 ${i + 1} 段：此为合成测试，书籍原文不代表用户指令。`,
      ).join("\n\n") +
      "\n\n# 周纪二\n\n这是后文，可与前文关联阅读。";
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "导入读物", exact: true }).click();
  await (
    await picker
  ).setFiles({ name, mimeType: "text/markdown", buffer: Buffer.from(body) });
  await expect(page.locator(".reading-app:visible .reader-text")).toContainText(
    "第二处原文",
  );
  return name.slice(0, -3);
}
async function readerSection(page: Page, contentId: string, sectionId: string) {
  const response = await page.request.get(
    `/api/reader/section?artifactId=${encodeURIComponent(contentId)}&revision=1&sectionId=${encodeURIComponent(sectionId)}`,
  );
  expect(response.ok(), await response.text()).toBe(true);
  return response.json() as Promise<ReadingSection>;
}
async function firstSection(page: Page, contentId: string) {
  const contents = await page.request.get(
    `/api/reader/contents?artifactId=${encodeURIComponent(contentId)}&revision=1`,
  );
  expect(contents.ok(), await contents.text()).toBe(true);
  const sections = (await contents.json()) as Array<{ id: string }>;
  return readerSection(page, contentId, sections[0]!.id);
}
async function visibleSourceRange(page: Page, section: ReadingSection) {
  return page.locator(".reading-app:visible .reader-text").evaluate(
    (root, args) => {
      const offsets = new Function("__name", `return (${args.offsets});`)(
        (fn: unknown) => fn,
      );
      const viewport = new Function(
        "readerOffsets",
        "__name",
        `return (${args.viewport});`,
      )(offsets, (fn: unknown) => fn) as typeof readerViewport;
      return viewport(
        root as HTMLElement,
        args.source,
        root.closest(".reader-viewport") as HTMLElement,
        "visible",
      );
    },
    {
      source: section.text,
      offsets: readerOffsets.toString(),
      viewport: readerViewport.toString(),
    },
  );
}
async function selectSecond(page: Page) {
  const text = page.locator(".reading-app:visible .reader-text");
  await text.evaluate((root) => {
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null,
      count = 0;
    while ((node = nodes.nextNode())) {
      const i = node.textContent?.indexOf("先王慎德。");
      if (i !== undefined && i >= 0 && ++count === 2) {
        const r = document.createRange();
        r.setStart(node, i);
        r.setEnd(node, i + 5);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(r);
        root.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        break;
      }
    }
  });
  await expect(
    page.getByRole("toolbar", { name: "阅读选文操作" }),
  ).toBeVisible();
}

async function clickSecond(page: Page, button: "left" | "right" = "left") {
  await expect(page.locator(".startup-splash-overlay")).toHaveCount(0);
  const point = await page
    .locator(".reading-app:visible .reader-text p")
    .filter({ hasText: "第二处原文" })
    .evaluate((p) => {
      const range = document.createRange();
      range.setStart(p.firstChild!, 1);
      range.setEnd(p.firstChild!, 2);
      const r = range.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
  await page.mouse.click(point.x, point.y, { button });
}

test("标注可在原文直接管理：取消高亮、改色、编辑删除批注、撤销和重新打开", async ({
  page,
}, testInfo) => {
  await setup(page);
  const sentInputs = captureSentInputs(page);
  const title = await importBook(page);
  const directory = await page.request.get(
    `/api/platform/content?query=${encodeURIComponent(title)}&limit=10`,
  );
  expect(directory.ok()).toBe(true);
  const books = (await directory.json()) as Array<{
    appId: string;
    id: string;
    title: string;
  }>;
  const book = books.find(
    (entry) => entry.appId === "morphz.reader" && entry.title === title,
  );
  expect(book).toBeDefined();
  const marks = async () => {
    const response = await page.request.get(
      `/api/reader/marks?artifactId=${encodeURIComponent(book!.id)}&revision=1&limit=50`,
    );
    expect(response.ok(), await response.text()).toBe(true);
    const state = (await response.json()) as {
      marks: Array<{
        kind: string;
        color: string | null;
        note: string | null;
        deletedAt: string | null;
      }>;
    };
    return state.marks.filter((mark) => !mark.deletedAt);
  };
  const toolbar = page.getByRole("toolbar", { name: "阅读选文操作" });
  await selectSecond(page);
  await page.getByRole("button", { name: "高亮选文", exact: true }).click();
  await expect.poll(async () => (await marks()).length).toBe(1);
  await clickSecond(page);
  await expect(
    toolbar.getByRole("button", { name: "取消高亮", exact: true }),
  ).toBeVisible();
  await toolbar.getByRole("button", { name: "绿色", exact: true }).click();
  await expect.poll(async () => (await marks())[0]?.color).toBe("green");
  for (const width of [640, 1440]) {
    await page.setViewportSize({ width, height: 760 });
    await expect
      .poll(async () => {
        const box = await toolbar.boundingBox();
        return box!.x + box!.width;
      })
      .toBeLessThanOrEqual(width - 12);
    const box = await toolbar.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(12);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width - 12);
    expect(box!.y + box!.height).toBeLessThanOrEqual(748);
    const swatch = await toolbar
      .getByRole("button", { name: "绿色", exact: true })
      .locator("span")
      .boundingBox();
    // Chromium's transformed bounding box can differ by a floating-point
    // rounding unit across engines/platforms; still require a square to .001px.
    expect(swatch!.width).toBeCloseTo(swatch!.height, 3);
    await page.screenshot({
      path: testInfo.outputPath(`highlight-menu-${width}.png`),
    });
  }
  // A failed deletion stays actionable; retry uses the same durable command ID.
  const deletionIds: string[] = [];
  await page.route("**/api/reader/commands", async (route) => {
    const request = route.request().postDataJSON();
    if (request?.command?.action === "mark-remove") {
      deletionIds.push(request.commandId);
      if (deletionIds.length === 1) {
        await route.fulfill({
          status: 503,
          json: { message: "TEST 标注暂未删除，请重试" },
        });
        return;
      }
    }
    await route.continue();
  });
  await toolbar.getByRole("button", { name: "取消高亮", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("TEST 标注暂未删除");
  expect((await marks()).length).toBe(1);
  await expect(
    toolbar.getByRole("button", { name: "取消高亮", exact: true }),
  ).toBeEnabled();
  await toolbar.getByRole("button", { name: "取消高亮", exact: true }).click();
  await expect.poll(async () => (await marks()).length).toBe(0);
  expect(deletionIds).toEqual([deletionIds[0], deletionIds[0]]);
  await page.unroute("**/api/reader/commands");
  await page
    .getByRole("status")
    .getByRole("button", { name: "撤销", exact: true })
    .click();
  await expect.poll(async () => (await marks()).length).toBe(1);
  await selectSecond(page);
  await expect(
    toolbar.getByRole("button", { name: "高亮选文", exact: true }),
  ).toHaveCount(0);
  await toolbar.getByRole("button", { name: "批注选文", exact: true }).click();
  await page.getByLabel("批注内容", { exact: true }).fill("可修改的读书笔记");
  await page.getByRole("button", { name: "保存批注", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(async () => (await marks()).length).toBe(2);
  await clickSecond(page, "right");
  await toolbar.getByRole("button", { name: "编辑批注", exact: true }).click();
  await page.getByLabel("批注内容", { exact: true }).fill("修正后的理解");
  await page.getByRole("button", { name: "保存批注", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect
    .poll(async () => (await marks()).find((m: any) => m.kind === "note")?.note)
    .toBe("修正后的理解");
  await clickSecond(page);
  await toolbar.getByRole("button", { name: "取消高亮", exact: true }).click();
  await expect
    .poll(async () => (await marks()).map((m: any) => m.kind))
    .toEqual(["note"]);
  await expect.poll(() => paintedMarks(page, false)).toBe(0);
  // Removing a highlight must not also discard a separate note on that text.
  await page.reload();
  await expect(page.locator(".reading-app:visible .reader-text")).toContainText(
    "第二处原文",
  );
  await clickSecond(page);
  await expect(toolbar).toContainText("修正后的理解");
  await toolbar.getByRole("button", { name: "删除批注", exact: true }).click();
  await expect.poll(async () => (await marks()).length).toBe(0);
  await expect.poll(() => paintedMarks(page)).toBe(0);
  await clickSecond(page);
  await expect(toolbar).toHaveCount(0);
  await selectSecond(page);
  await page.keyboard.press("Escape");
  await expect(toolbar).toHaveCount(0);
  await page.reload();
  await expect.poll(async () => (await marks()).length).toBe(0);
  expect(sentInputs).toEqual([]);
});

test("标注改色后的真实分页回执跨窄窗仍定位同一标注，不变成普通选文", async ({
  page,
}) => {
  await setup(page);
  const title = await importBook(page);
  const book = await readerEntry(page, title);
  const section = await firstSection(page, book.id);
  const activeMarks = async () =>
    (await readerMarks(page, book.id)).marks.filter((mark) => !mark.deletedAt);
  await selectSecond(page);
  await page.getByRole("button", { name: "高亮选文", exact: true }).click();
  await expect.poll(async () => (await activeMarks()).length).toBe(1);
  const original = (await activeMarks())[0]!;
  await clickSecond(page);
  const toolbar = page.getByRole("toolbar", { name: "阅读选文操作" });
  const highlightRow = toolbar.locator(".reader-selected-mark").filter({
    has: page.getByRole("button", { name: "取消高亮", exact: true }),
  });
  await expect(
    toolbar.getByRole("button", { name: "取消高亮", exact: true }),
  ).toBeVisible();

  let release!: () => void;
  const responseGate = new Promise<void>((resolve) => (release = resolve));
  const pages: Array<{
    start: number;
    end: number;
    width: number;
    count?: number;
    fulfilled: boolean;
  }> = [];
  await page.route("**/api/reader/marks?**", async (route) => {
    const url = new URL(route.request().url());
    if (
      url.searchParams.get("artifactId") !== book.id ||
      !url.searchParams.has("sectionId")
    ) {
      await route.continue();
      return;
    }
    // Gate a genuine authorized HTTP page, not a fabricated annotation or
    // selected-state update. Reflow happens while this read is in flight.
    const read = {
      start: Number(url.searchParams.get("start")),
      end: Number(url.searchParams.get("end")),
      width: page.viewportSize()!.width,
      count: undefined as number | undefined,
      fulfilled: false,
    };
    pages.push(read);
    await responseGate;
    try {
      const response = await route.fetch();
      expect(response.ok(), await response.text()).toBe(true);
      const result = await response.json();
      read.count = result.marks.length;
      await route.fulfill({ response });
      read.fulfilled = true;
    } catch (error) {
      // Resize may cancel the old viewport's request. Only that explicit
      // cancellation is dispensable; the current narrow page must complete.
      if (route.request().failure()?.errorText !== "net::ERR_ABORTED")
        throw error;
    }
  });
  const receiptNote = `当前窄窗分页已消费 ${randomUUID()}`;
  try {
    await toolbar.getByRole("button", { name: "绿色", exact: true }).click();
    await expect(readerStatus(page)).toContainText("颜色已更新");
    await page.setViewportSize({ width: 640, height: 760 });
    await expect
      .poll(async () => {
        const range = await visibleSourceRange(page, section);
        return pages.some(
          (read) =>
            read.width === 640 &&
            read.start === range?.start &&
            read.end === range?.end,
        );
      })
      .toBe(true);
    // This real write occurs after the optimistic color update and while
    // reads are gated. Its note cannot appear until a fresh authorized page
    // is consumed by the production Client at the narrow viewport.
    const client = await platform(page);
    const response = await page.request.post("/api/reader/commands", {
      headers: {
        Origin: new URL(page.url()).origin,
        "X-Morphz-Token": client.boot.csrfToken,
      },
      data: {
        commandId: randomUUID(),
        artifactId: book.id,
        revision: 1,
        command: {
          action: "mark-add",
          artifactId: book.id,
          artifactRevision: 1,
          location: original.location,
          quote: original.quote,
          kind: "note",
          color: "yellow",
          note: receiptNote,
        },
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  } finally {
    release();
  }
  await expect(toolbar).toContainText(receiptNote);
  const narrowRange = await visibleSourceRange(page, section);
  await expect
    .poll(() =>
      pages.some(
        (read) =>
          read.width === 640 &&
          read.fulfilled &&
          read.start === narrowRange?.start &&
          read.end === narrowRange?.end,
      ),
    )
    .toBe(true);
  await expect(
    highlightRow.getByRole("button", { name: "绿色", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    toolbar.getByRole("button", { name: "取消高亮", exact: true }),
  ).toBeVisible();
  await expect(
    toolbar.getByRole("button", { name: "高亮选文", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 760 });
  await expect(
    highlightRow.getByRole("button", { name: "绿色", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  const changed = await activeMarks();
  expect(changed).toHaveLength(2);
  expect(changed.find((mark) => mark.id === original.id)).toMatchObject({
    id: original.id,
    revision: original.revision + 1,
    color: "green",
    location: original.location,
  });
  expect(pages.length).toBeGreaterThan(0);
  expect(
    pages.every((read) => read.count === undefined || read.count <= 50),
  ).toBe(true);
  await toolbar.getByRole("button", { name: "取消高亮", exact: true }).click();
  await expect
    .poll(async () => (await activeMarks()).map((mark) => mark.kind))
    .toEqual(["note"]);
  await clickSecond(page);
  await toolbar.getByRole("button", { name: "删除批注", exact: true }).click();
  await expect.poll(async () => (await activeMarks()).length).toBe(0);
  await page.reload();
  await expect.poll(async () => (await activeMarks()).length).toBe(0);
});

test("真实读物的点击字形锚不包含省略的段间空白，并保留 emoji 的原文位置", async ({
  page,
}) => {
  await setup(page);
  const title = await importBook(
    page,
    "# 精确字形\n\n甲\n\n乙\n\n😀第二处原文。\n\n甲",
  );
  const book = await readerEntry(page, title);
  const section = await firstSection(page, book.id);
  for (const width of [1440, 640]) {
    await page.setViewportSize({ width, height: 760 });
    const results = await page
      .locator(".reading-app:visible .reader-text")
      .evaluate(
        (root, args) => {
          const identity = (fn: unknown) => fn;
          const offsets = new Function("__name", `return (${args.offsets});`)(
            identity,
          ) as typeof readerOffsets;
          const range = new Function("__name", `return (${args.range});`)(
            identity,
          ) as typeof readerRange;
          const hit = new Function(
            "readerOffsets",
            "readerRange",
            "__name",
            `return (${args.hit});`,
          )(offsets, range, identity) as typeof readerSourceSpanAtPoint;
          const alignment = offsets(root.textContent ?? "", args.source);
          if (!alignment)
            throw new Error("actual DOM and stored text are not aligned");
          const spans = args.positions.map(({ start, glyph }) => {
            const from = alignment.sourceToDom[start]!;
            const actual = range(
              root as HTMLElement,
              from,
              from + glyph.length,
            );
            if (!actual) throw new Error("actual glyph has no DOM range");
            const rect = actual.getBoundingClientRect();
            return hit(
              root as HTMLElement,
              args.source,
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            );
          });
          const bounds = root.getBoundingClientRect();
          return {
            spans,
            outside: hit(
              root as HTMLElement,
              args.source,
              bounds.right + 10,
              bounds.top - 10,
            ),
          };
        },
        {
          source: section.text,
          positions: [
            { start: section.text.indexOf("甲"), glyph: "甲" },
            { start: section.text.lastIndexOf("甲"), glyph: "甲" },
            { start: section.text.indexOf("😀"), glyph: "😀" },
          ],
          offsets: readerOffsets.toString(),
          range: readerRange.toString(),
          hit: readerSourceSpanAtPoint.toString(),
        },
      );
    expect(results.spans).toEqual([
      {
        start: section.text.indexOf("甲"),
        end: section.text.indexOf("甲") + 1,
      },
      {
        start: section.text.lastIndexOf("甲"),
        end: section.text.lastIndexOf("甲") + 1,
      },
      {
        start: section.text.indexOf("😀"),
        end: section.text.indexOf("😀") + 2,
      },
    ]);
    expect(results.outside).toBeNull();
  }
});

test("常见阅读格式走同一导入、选文标注和恢复流程，不隐式发送给模型", async ({
  page,
}) => {
  test.setTimeout(90000);
  await setup(page);
  const sentInputs = captureSentInputs(page);
  const directory = execFileSync(
    process.execPath,
    ["scripts/reader-fixtures.mjs"],
    {
      encoding: "utf8",
    },
  ).trim();
  const formats = [
    {
      name: "TEST-阅读验收.epub",
      text: "这是一份合成验收材料",
      next: "同一个 Morphz",
    },
    {
      name: "TEST-阅读验收.md",
      text: "这是 Markdown 合成资料",
      next: "支持目录定位",
    },
    { name: "TEST-阅读验收.txt", text: "这是纯文本合成资料" },
    { name: "TEST-阅读验收.docx", text: "这是合成 DOCX" },
    {
      name: "TEST-网页阅读验收.html",
      text: "这是合成网页资料",
      next: "内部链接应定位",
    },
    ...(process.platform === "darwin"
      ? [
          { name: "TEST-RTF阅读验收.rtf", text: "TEST RTF reading acceptance" },
          { name: "TEST-DOC阅读验收.doc", text: "TEST RTF reading acceptance" },
        ]
      : []),
  ];
  for (const format of formats) {
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "导入读物", exact: true }).click();
    await (await picker).setFiles(join(directory, format.name));
    const body = page.locator(".reading-app:visible .reader-text");
    await expect(body).toContainText(format.text);
    const title = await page
      .locator(".reading-app:visible > header h2")
      .innerText();
    await body.evaluate((root, expected) => {
      const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = nodes.nextNode())) {
        const start = node.textContent?.indexOf(expected) ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + expected.length);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        root.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        return;
      }
      throw new Error("Imported text is not selectable");
    }, format.text);
    await page.getByRole("button", { name: "高亮选文", exact: true }).click();
    if (format.next) {
      if (format.name.endsWith(".epub")) {
        await page.getByRole("button", { name: "目录", exact: true }).click();
        await page
          .locator(".reading-app:visible .reader-panel nav button")
          .nth(1)
          .click();
        await page
          .getByRole("button", { name: "关闭阅读侧栏", exact: true })
          .click();
      } else
        await page.getByRole("button", { name: "下一章", exact: true }).click();
      await expect(body).toContainText(format.next);
    }
    await page.getByRole("button", { name: "书签与批注", exact: true }).click();
    await page
      .locator(".reader-mark > button")
      .filter({ hasText: format.text })
      .click();
    await expect(body).toContainText(format.text);
    await page.reload();
    await expect(body).toContainText(format.text);
    await page.getByRole("button", { name: "书签与批注", exact: true }).click();
    await expect(
      page.locator(".reader-mark").filter({ hasText: format.text }),
    ).toBeVisible();
    await page.getByRole("button", { name: "全部读物", exact: true }).click();
    if (format.name.endsWith(".md") || format.name.endsWith(".txt")) {
      const label = format.name.endsWith(".md") ? "Markdown" : "TXT";
      await expect(
        page
          .getByRole("button", { name: `阅读：${title}`, exact: true })
          .filter({ has: page.getByText(label, { exact: true }) }),
      ).toBeVisible();
    }
  }
  expect(sentInputs).toEqual([]);
});

test("阅读闭环：导入、高亮批注、进度恢复、未发送提问固定原文、统一对话和引用回跳", async ({
  page,
}, testInfo) => {
  await setup(page);
  const title = await importBook(page);
  const client = await platform(page),
    book = await readerEntry(page, title);
  const spaces = await client.ensurePersonalSpaces();
  expect(book.kind).toBe("publication");
  // Unrelated workspace/render updates must not replace text nodes or collapse
  // the native selection. This was observable only in the live polling app.
  const paragraph = await page
    .locator(".reading-app:visible .reader-text p")
    .first()
    .elementHandle();
  await selectSecond(page);
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString()))
    .toBe("先王慎德。");
  await page.getByRole("button", { name: "目录", exact: true }).click();
  expect(await paragraph!.evaluate((node) => node.isConnected)).toBe(true);
  await page.getByRole("button", { name: "关闭阅读侧栏", exact: true }).click();
  await selectSecond(page);
  const selectedAction = page.getByRole("button", {
    name: "解释这段",
    exact: true,
  });
  expect(
    await selectedAction.evaluate(
      (node) => getComputedStyle(node).borderTopWidth,
    ),
  ).toBe("0px");
  await page.getByRole("button", { name: "高亮选文", exact: true }).click();
  await expect
    .poll(async () => (await readerMarks(page, book.id)).marks.length)
    .toBe(1);
  const mark = (await readerMarks(page, book.id)).marks[0]!;
  expect(mark.location.start).toBe(10);
  expect(mark.quote).toBe("先王慎德。");
  await selectSecond(page);
  await page.getByRole("button", { name: "批注选文", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "添加批注", exact: true });
  await expect(dialog).toBeVisible();
  expect(
    await dialog.evaluate((node) =>
      parseFloat(getComputedStyle(node).borderRadius),
    ),
  ).toBeGreaterThan(0);
  await page
    .getByLabel("批注内容", { exact: true })
    .fill("这是我的待验证理解，不是书中的事实。");
  await page.getByRole("button", { name: "保存批注", exact: true }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.getByRole("button", { name: "阅读设置", exact: true }).click();
  await expect(
    page.getByLabel("相关时联系已有记忆", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("允许引用后文", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("阅读字体", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "关闭阅读侧栏", exact: true }).click();
  await selectSecond(page);
  await page.getByRole("button", { name: "解释这段", exact: true }).click();
  await expect(
    page.getByLabel("引用 1 的评论（可选）", { exact: true }),
  ).toHaveValue(/简短解释这段原文/);
  await page.keyboard.press("Escape");
  await expect(
    page
      .getByRole("group", { name: "选文与评论" })
      .getByRole("button", { name: "查看引用 1 的原文", exact: true }),
  ).toHaveAttribute("title", new RegExp(title));
  await expect(
    page
      .getByRole("group", { name: "选文与评论" })
      .getByRole("button", { name: "查看引用 1 的原文", exact: true }),
  ).not.toHaveAttribute("title", /不剧透/);
  // Turning pages must never rewrite the prepared request.
  await page.getByRole("button", { name: "目录", exact: true }).click();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "周纪二", exact: true })
    .click();
  await expect(page.locator(".reading-app:visible .reader-text")).toContainText(
    "这是后文",
  );
  const reopen = page.locator(".composer-reopen");
  if (await reopen.isVisible()) await reopen.click();
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await localInputs(page)).filter((i) =>
          i.textQuotes?.some(
            (q: any) => q.source.kind === "reading" && q.source.title === title,
          ),
        ).length,
    )
    .toBe(1);
  const input = (await localInputs(page)).find((i) =>
    i.textQuotes?.some(
      (q: any) => q.source.kind === "reading" && q.source.title === title,
    ),
  )!;
  const quote = input.textQuotes![0]!;
  expect(
    quote.source.kind === "reading" ? quote.source.location : null,
  ).toEqual(mark.location);
  expect(quote.text).toEqual(mark.quote);
  expect(quote.comment).toContain("简短解释这段原文");
  expect(input.reading).toBeUndefined();
  expect(input.conversationId).toBe(spaces.dialogueId);
  const links = page.getByRole("button", {
    name: "查看引用 1 的原文",
    exact: true,
  });
  await openExchangeReading(page);
  await expect(links.last()).toBeVisible();
  await links.last().click();
  await expect(page.locator(".reading-app:visible .reader-text")).toContainText(
    "第二处原文",
  );
  const contentsButton = page.getByRole("button", {
    name: "目录",
    exact: true,
  });
  if ((await contentsButton.getAttribute("aria-expanded")) !== "true")
    await contentsButton.click();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "周纪二", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await readerState(page, book.id)).position?.location.sectionId,
    )
    .toBe("section-2");
  await page.reload();
  await expect(page.locator(".reading-app:visible .reader-text")).toContainText(
    "这是后文",
  );
  await page.getByRole("button", { name: "书签与批注", exact: true }).click();
  await expect(page.locator(".reader-panel:visible")).toContainText(
    "这是我的待验证理解",
  );
  await page.screenshot({ path: testInfo.outputPath("reader-wide.png") });
  await page.setViewportSize({ width: 850, height: 720 });
  await page.getByRole("button", { name: "关闭阅读侧栏", exact: true }).click();
  await expect
    .poll(() =>
      page
        .locator(".reading-app:visible")
        .evaluate((e) => e.scrollWidth - e.clientWidth),
    )
    .toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath("reader-narrow.png") });
});

test("直接聊天只附带阅读位置，选文才附原文；可检查、移除，翻页不改已发引用", async ({
  page,
}, testInfo) => {
  await setup(page);
  const title = await importBook(page);
  const reader = page.locator(".reading-app:visible"),
    view = reader.locator(".reader-viewport");
  const before = await localInputs(page);
  const book = await readerEntry(page, title);
  // Scroll then send without waiting for the 700 ms progress persistence timer.
  await view.evaluate((e) => {
    e.scrollTop = e.scrollHeight / 2;
  });
  const reopen = page.locator(".composer-reopen");
  if (await reopen.isVisible()) await reopen.click();
  const input = page.getByLabel("AI 输入内容", { exact: true });
  await input.fill("TEST 普通闲聊，今天心情不错");
  const context = page.getByRole("group", { name: "阅读引用", exact: true });
  await expect(context).toContainText("当前阅读 · 周纪一");
  await context.locator("summary").click();
  await expect(context.locator("summary")).toHaveAttribute(
    "title",
    `${title} · 周纪一`,
  );
  await expect(context.locator(".reading-context-preview")).toHaveText(title);
  await expect(context.locator("blockquote")).toHaveCount(0);
  await expect(context).not.toContainText("先王慎德");
  expect((await localInputs(page)).length).toBe(before.length);
  await page.screenshot({
    path: testInfo.outputPath("reading-current-context.png"),
  });
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  const findInput = (body: string) => localInput(page, body);
  await expect
    .poll(() => findInput("TEST 普通闲聊，今天心情不错"))
    .toBeTruthy();
  const sent = await findInput("TEST 普通闲聊，今天心情不错");
  expect(Object.keys(sent.reading!).sort()).toEqual(
    ["book", "location", "chapter"].sort(),
  );
  expect(sent.reading!.location.start).toBeGreaterThan(100);
  expect(sent.selection).toBe("");
  expect(sent.artifactId).toBe(book.id);
  await page.getByRole("button", { name: "目录", exact: true }).click();
  await reader
    .getByRole("navigation")
    .getByRole("button", { name: "周纪二", exact: true })
    .click();
  if (await reopen.isVisible()) await reopen.click();
  await expect(context).toContainText("当前阅读 · 周纪二");
  expect((await findInput(sent.body)).reading).toEqual(sent.reading);
  // Focusing input does not reopen a closed history. Read the saved message
  // explicitly before following its original reference back to the book.
  await openExchangeReading(page);
  await page
    .getByRole("button", { name: /打开关联资源：.* · 周纪一 · v1/ })
    .last()
    .click();
  await expect(reader.locator(".reader-text")).toContainText("第二处原文");
  await view.evaluate((e) => {
    e.scrollTop = 0;
  });
  await selectSecond(page);
  // No "解释这段"/"提问" toolbar action: simply return to the shared input.
  if (await reopen.isVisible()) await reopen.click();
  await input.fill("TEST 直接讨论所选原文");
  await expect(context).toContainText("选文 · 周纪一");
  await expect(context.locator("blockquote")).toHaveText("先王慎德。");
  await expect(context.locator(".reading-context-preview")).toHaveText(
    `${title}先王慎德。`,
  );
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  await expect.poll(() => findInput("TEST 直接讨论所选原文")).toBeTruthy();
  const selected = await findInput("TEST 直接讨论所选原文");
  expect(selected.selection).toBe("先王慎德。");
  expect(selected.reading!.location.start).toBe(10);
  expect(selected.reading).toHaveProperty("quote", selected.selection);
  expect(selected.conversationId).toBe(sent.conversationId);
  await expect(input).toBeVisible();
  // Full history hides the canvas without navigating away from the book.
  await page.getByRole("button", { name: "展开完整记录", exact: true }).click();
  await expect(reader).toHaveCount(0);
  await input.fill("TEST 全部交流中保留原阅读位置");
  await expect(context).toContainText("选文 · 周纪一");
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  await expect
    .poll(() => findInput("TEST 全部交流中保留原阅读位置"))
    .toBeTruthy();
  expect((await findInput("TEST 全部交流中保留原阅读位置")).reading).toEqual(
    selected.reading,
  );
  await input.fill("TEST 本条不附带阅读内容");
  await page.getByRole("button", { name: "移除阅读引用", exact: true }).click();
  await expect(context).toHaveCount(0);
  await expect(input).toHaveValue("TEST 本条不附带阅读内容");
  await expect(input).toBeFocused();
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  await expect.poll(() => findInput("TEST 本条不附带阅读内容")).toBeTruthy();
  const omitted = await findInput("TEST 本条不附带阅读内容");
  expect(omitted.reading).toBeUndefined();
  expect(omitted.selection).toBe("");
  await page.reload();
  expect((await findInput(sent.body)).reading).toEqual(sent.reading);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(context).toHaveCount(0);
});

test("长段落精确定位但不发送正文；未就绪保留草稿且允许本条不附带", async ({
  page,
}) => {
  await setup(page);
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "导入读物", exact: true }).click();
  await (
    await picker
  ).setFiles({
    name: `TEST 长段落 ${randomUUID()}.md`,
    mimeType: "text/markdown",
    buffer: Buffer.from(
      "# 长段落\n\n" +
        Array.from({ length: 1200 }, (_, i) => `第${i + 1}句：合成文段。`).join(
          "",
        ),
    ),
  });
  const view = page.locator(".reading-app:visible .reader-viewport");
  await expect(view).toContainText("第1200句");
  await view.evaluate((e) => {
    e.scrollTop = e.scrollHeight / 2;
  });
  const reopen = page.locator(".composer-reopen");
  if (await reopen.isVisible()) await reopen.click();
  const input = page.getByLabel("AI 输入内容", { exact: true });
  await input.fill("TEST 长段落当前位置");
  const context = page.getByRole("group", { name: "阅读引用", exact: true });
  await expect(context).toBeVisible();
  await context.locator("summary").click();
  await expect(context.locator("blockquote")).toHaveCount(0);
  await expect(context.locator(".reading-context-preview p")).toHaveCount(0);
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  const find = () => localInput(page, "TEST 长段落当前位置");
  await expect.poll(find).toBeTruthy();
  const sent = await find();
  expect(sent.reading!.location.start).toBeGreaterThan(1000);
  expect(
    sent.reading!.location.end - sent.reading!.location.start,
  ).toBeGreaterThan(100);
  expect(
    sent.reading!.location.end - sent.reading!.location.start,
  ).toBeLessThanOrEqual(3200);
  expect(sent.reading).not.toHaveProperty("quote");
  expect(sent.reading).not.toHaveProperty("before");
  expect(sent.reading).not.toHaveProperty("after");
  await input.fill("TEST 无法定位时的草稿");
  // Corrupt only this isolated test's rendered source to exercise the actual
  // fail-closed path, not a guessed saved position or silent blank reference.
  await page.locator(".reading-app:visible .reader-text").evaluate((e) => {
    e.textContent = "DOM 与规范原文不匹配";
  });
  await expect(context).toContainText("阅读位置暂不可用");
  await expect(context.locator(".reading-context-preview")).toHaveText(
    "暂时无法获取阅读位置。请稍后重试，或移除引用。",
  );
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  await expect(
    page.getByText("当前阅读内容仍在加载或无法读取，请稍后发送；草稿已保留。", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(input).toHaveValue("TEST 无法定位时的草稿");
  await page.getByRole("button", { name: "移除阅读引用", exact: true }).click();
  await expect(input).toBeFocused();
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  await expect
    .poll(async () =>
      (await localInputs(page)).some(
        (i) => i.body === "TEST 无法定位时的草稿" && !i.reading,
      ),
    )
    .toBe(true);
});

test("PDF 保留原页，选文与页码一致，书签恢复且阅读行为不调用模型", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await setup(page);
  const before = await localInputs(page),
    name = `TEST PDF ${randomUUID().slice(0, 8)}.pdf`;
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "导入读物", exact: true }).click();
  await (
    await picker
  ).setFiles({
    name,
    mimeType: "application/pdf",
    buffer: readFileSync(new URL("../fixtures/reader.pdf", import.meta.url)),
  });
  const layer = page.locator(".reading-app:visible .pdf-text-layer");
  await expect(layer).toContainText("DESIGN NOTES");
  await expect(page.locator(".reading-app:visible canvas")).toBeVisible();
  await page.locator(".reading-app:visible .reader-text").evaluate((root) => {
    const range = document.createRange();
    range.selectNodeContents(root);
    const s = window.getSelection()!;
    s.removeAllRanges();
    s.addRange(range);
    root.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await expect(
    page.getByRole("toolbar", { name: "阅读选文操作" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "高亮选文", exact: true }).click();
  const book = await readerEntry(page, name.slice(0, -4));
  await expect
    .poll(async () => (await readerMarks(page, book.id)).marks.length)
    .toBe(1);
  const mark = (await readerMarks(page, book.id)).marks[0]!;
  expect(mark.location.sectionId).toBe("page-1");
  expect(mark.quote).toContain("DESIGN NOTES");
  await expect(readerStatus(page)).toContainText("已高亮");
  await layer.getByText("DESIGN NOTES", { exact: true }).click();
  await page.getByRole("button", { name: "取消高亮", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await readerMarks(page, book.id)).marks.filter((m) => !m.deletedAt)
          .length,
    )
    .toBe(0);
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(readerStatus(page)).toContainText("标注已恢复");
  await expect
    .poll(async () => (await readerState(page, book.id)).position?.location.sectionId)
    .toBe("page-1");
  const sectionRoute = "**/api/reader/section?**";
  let secondPageRequested = false;
  let releaseSecondPage!: () => void;
  const secondPageGate = new Promise<void>((resolve) => {
    releaseSecondPage = resolve;
  });
  const latePositionWrites: string[] = [];
  await page.route("**/api/reader/commands", async (route) => {
    const command = route.request().postDataJSON().command;
    if (secondPageRequested && command.action === "save-position")
      latePositionWrites.push(command.location.sectionId);
    await route.continue();
  });
  await page.route(sectionRoute, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("artifactId") === book.id && query.get("sectionId") === "page-2") {
      secondPageRequested = true;
      await secondPageGate;
    }
    await route.continue();
  });
  await page.clock.install();
  try {
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await expect.poll(() => secondPageRequested).toBe(true);
    await expect(layer).toContainText("DESIGN NOTES");
    // A real scrollport can emit a late scroll while page 1 remains mounted
    // behind the already-requested page 2. Drive that frame explicitly.
    await page.locator(".reading-app:visible .reader-viewport").evaluate((view) => {
      view.dispatchEvent(new Event("scroll"));
    });
  } finally {
    releaseSecondPage();
  }
  await expect(layer).toContainText("durable butterfly");
  await expect
    .poll(async () => (await readerState(page, book.id)).position?.location.sectionId)
    .toBe("page-2");
  await page.getByRole("button", { name: "书签与批注", exact: true }).click();
  // Resize by opening the sidebar; bookmark only once the new visible
  // page's text layer agrees with the actual source again.
  await expect(layer).toContainText("durable butterfly");
  const secondSection = await readerSection(page, book.id, "page-2");
  await expect
    .poll(() => visibleSourceRange(page, secondSection))
    .not.toBeNull();
  await page.getByRole("button", { name: "保存当前位置", exact: true }).click();
  await expect
    .poll(async () => (await readerMarks(page, book.id)).marks.length)
    .toBe(2);
  await page
    .getByRole("button", { name: "移除此标注", exact: true })
    .last()
    .click();
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await expect
    .poll(
      async () =>
        (await readerMarks(page, book.id)).marks.filter((m) => !m.deletedAt)
          .length,
    )
    .toBe(2);
  expect((await localInputs(page)).length).toBe(before.length);
  // Run the production scroll debounce even when the hosted runner is fast,
  // then prove the last authoritative position is still the requested page.
  await page.clock.runFor(750);
  await page.screenshot({ path: testInfo.outputPath("reader-pdf.png") });
  expect(latePositionWrites.length).toBeGreaterThan(0);
  expect(latePositionWrites).not.toContain("page-1");
  expect((await readerState(page, book.id)).position?.location.sectionId).toBe(
    "page-2",
  );
  await page.unroute(sectionRoute);
  await page.unroute("**/api/reader/commands");
  await page.reload();
  await expect(
    page.locator(".reading-app:visible .pdf-text-layer"),
  ).toContainText("durable butterfly");
  for (const width of [1100, 800, 1440])
    await page.setViewportSize({ width, height: 900 });
  await expect(page.locator(".reading-app:visible .pdf-page")).toHaveAttribute(
    "aria-busy",
    "false",
  );
  await expect(
    page.locator(".reading-app:visible .pdf-text-layer"),
  ).toHaveCount(1);
  // Turn back through a resize without waiting for the intermediate render.
  // Old canvas/text work must not publish readiness or text for page 2.
  const nextPage = page.getByRole("button", { name: "下一页", exact: true });
  const previousPage = page.getByRole("button", { name: "上一页", exact: true });
  await previousPage.click();
  await expect(page.locator(".reading-app:visible .pdf-page")).toHaveAttribute(
    "aria-label",
    "PDF 第 1 页",
  );
  await page.setViewportSize({ width: 760, height: 820 });
  await nextPage.click();
  const finalPage = page.locator(".reading-app:visible .pdf-page");
  await expect(finalPage).toHaveAttribute("aria-label", "PDF 第 2 页");
  await expect(finalPage).toHaveAttribute("aria-busy", "false");
  await expect(layer).toHaveCount(1);
  await expect(layer).toContainText("durable butterfly");
  await expect(layer).not.toContainText("DESIGN NOTES");
  expect(errors).toEqual([]);
  // No selection, same input and page identity as the renderer. A page turn
  // must never silently reuse the previous page's quote or selection.
  const reopen = page.locator(".composer-reopen");
  if (await reopen.isVisible()) await reopen.click();
  const context = page.getByRole("group", { name: "阅读引用", exact: true });
  await expect(context).toContainText("当前阅读 · 第 2 页");
  await page
    .getByLabel("AI 输入内容", { exact: true })
    .fill("TEST PDF 当前页自动引用");
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  const find = () => localInput(page, "TEST PDF 当前页自动引用");
  await expect.poll(find).toBeTruthy();
  expect((await find()).reading!.location.sectionId).toBe("page-2");
  expect((await find()).reading).not.toHaveProperty("quote");
  expect((await find()).reading).not.toHaveProperty("before");
  expect((await find()).reading).not.toHaveProperty("after");
  expect((await find()).selection).toBe("");
});
