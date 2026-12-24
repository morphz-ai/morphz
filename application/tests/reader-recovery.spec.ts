import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import {
  enableExperimentalApps,
  settleTransitions,
  openWorkspaceDesk,
} from "./interaction-helpers.js";

async function openTestBook(page: Page, paragraphs = 80) {
  await page.goto("/");
  await enableExperimentalApps(page);
  await openWorkspaceDesk(page);
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "阅读 1.0.0" })
    .click();
  const back = page.getByRole("button", { name: "全部读物", exact: true });
  await expect(
    page.getByRole("region", { name: "阅读书库" }).or(back),
  ).toBeVisible();
  if (await back.isVisible()) await back.click();
  const title = `TEST 阅读现场恢复 ${randomUUID().slice(0, 8)}`;
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "导入读物", exact: true }).click();
  const importStarted = Date.now();
  await (
    await picker
  ).setFiles({
    name: `${title}.md`,
    mimeType: "text/markdown",
    buffer: Buffer.from(
      "# 第一章\n\n" +
        Array.from(
          { length: paragraphs },
          (_, i) =>
            `第 ${i + 1} 段：合成原文，用于核对切换应用与快速离开时，是否保留当前阅读位置。`,
        ).join("\n\n"),
    ),
  });
  await expect(page.locator(".reading-app:visible .reader-text")).toContainText(
    `第 ${Math.min(paragraphs, 80)} 段`,
    { timeout: 60_000 },
  );
  const importMs = Date.now() - importStarted;
  const platform = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const entries = await platform.content({
    appId: "morphz.reader",
    query: title,
  });
  const entry = entries.items.find((item) => item.title === title);
  expect(entry, "导入的读物应登记在 Platform 目录").toBeDefined();
  const book = (await platform.readReaderBook(entry!.id, 1)) as {
    title: string;
    sections: Array<{ id: string; title: string; characters: number }>;
  };
  const position = async () => {
    const response = await page.request.get(
      `/api/reader/state?artifactId=${entry!.id}&revision=1`,
    );
    expect(response.ok()).toBeTruthy();
    const state = (await response.json()) as {
      position: { location: { start: number } } | null;
    };
    return state.position?.location.start ?? 0;
  };
  return {
    title,
    book,
    importMs,
    position,
    view: page.locator(".reading-app:visible .reader-viewport"),
  };
}

test("阅读导入的读物在内容库中显示格式和章节，避免被误认成空白文档", async ({
  page,
}) => {
  const { title } = await openTestBook(page, 6);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await page.getByRole("button", { name: "卡片视图", exact: true }).click();
  const card = page.getByRole("button", {
    name: `打开内容：${title}`,
    exact: true,
  });
  await expect(card.locator(".publication-preview")).toContainText("Markdown");
  await expect(card).toContainText("第一章");
  await expect(card).toContainText("导入副本");
  await expect(card).not.toContainText("空白文档");
  const types = page.getByRole("group", { name: "内容类型" });
  const publications = types.getByRole("button", { name: "读物", exact: true });
  await types.getByRole("button", { name: "文档", exact: true }).click();
  await expect(card).toHaveCount(0);
  await publications.click();
  await expect(card).toContainText("第一章");
  await page.reload();
  await expect(publications).toHaveAttribute("aria-pressed", "true");
  await expect(card).toContainText("第一章");
});

test("本机偏好保存失败提示不遮挡阅读工具，也不挤动原文画布", async ({
  page,
}, info) => {
  const { view } = await openTestBook(page, 8);
  const reader = page.locator(".reading-app:visible");
  const settings = page.getByRole("button", {
    name: "阅读设置",
    exact: true,
  });
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Reflect.set(window, "noticeOriginalSetItem", original);
    Reflect.set(
      window,
      "noticeReaderBody",
      document.querySelector(".reader-text"),
    );
    Storage.prototype.setItem = function (key, value) {
      if (key.endsWith(":preferences"))
        throw new DOMException(
          "TEST preference storage full",
          "QuotaExceededError",
        );
      return original.call(this, key, value);
    };
  });
  try {
    await page.getByRole("button", { name: "隐藏侧边栏", exact: true }).click();
    const notice = page.locator(".workspace-notice");
    await expect(notice.getByRole("alert")).toHaveText(
      "设置暂时无法持久保存。",
    );
    await expect(
      page.locator(".exchange-panel > .conversation:visible"),
    ).toHaveCount(0);
    await settleTransitions(page);
    const before = await view.boundingBox();
    const hit = await settings.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      const target = document.elementFromPoint(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
      );
      return {
        clickable: !!target && button.contains(target),
        target: target?.outerHTML.slice(0, 500),
      };
    });
    await page.screenshot({
      path: info.outputPath("reader-persistence-notice.png"),
      animations: "disabled",
    });
    expect(hit, "提示不应拦截阅读设置按钮的实际中心命中").toMatchObject({
      clickable: true,
    });
    await settings.click();
    await expect(
      reader.getByRole("complementary", { name: "阅读设置", exact: true }),
    ).toBeVisible();
    await settings.click();
    await expect(view).toHaveJSProperty("scrollTop", 0);
    await notice.getByRole("button", { name: "关闭提示", exact: true }).click();
    await expect(notice).toHaveCount(0);
    expect(await view.boundingBox()).toEqual(before);
    expect(
      await page.evaluate(
        () =>
          Reflect.get(window, "noticeReaderBody") ===
          document.querySelector(".reader-text"),
      ),
    ).toBe(true);
  } finally {
    await page.evaluate(() => {
      Storage.prototype.setItem = Reflect.get(window, "noticeOriginalSetItem");
    });
  }
});

test("阅读中切到启动台再回来，保留原文位置而不是回到章节开头", async ({
  page,
}) => {
  const { view, position } = await openTestBook(page);
  await view.evaluate((el) => {
    el.scrollTop = 1600;
  });
  await expect.poll(position).toBeGreaterThan(500);
  const before = await view.evaluate((el) => el.scrollTop);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await page
    .getByRole("region", { name: "运行中的应用", exact: true })
    .getByRole("button", { name: "阅读", exact: true })
    .click();
  await expect(view).toBeVisible();
  await expect(page.locator(".reading-app:visible .reader-text")).toContainText(
    "第 80 段",
  );
  await expect
    .poll(() => view.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(before - 80);
  await expect.poll(position).toBeGreaterThan(500);
});

test("长读物按段加载，连续滚动和保存进度不阻塞原文阅读", async ({
  page,
}, info) => {
  const { book, view, position } = await openTestBook(page, 2400);
  // Long imports are deliberately split into bounded sections. Check that all
  // source text is cataloged, while measuring the actual visible section.
  expect(book.sections.length).toBeGreaterThan(1);
  expect(
    book.sections.reduce(
      (sum: number, section: { characters: number }) =>
        sum + section.characters,
      0,
    ),
  ).toBeGreaterThan(90_000);
  const timings = await view.evaluate(async (el) => {
    const frames: number[] = [];
    for (let i = 1; i <= 24; i++) {
      const start = performance.now();
      el.scrollTop = i * 160;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      frames.push(performance.now() - start);
    }
    return frames.sort((a, b) => a - b);
  });
  await info.attach("reader-scroll-frame-times", {
    body: JSON.stringify({
      paragraphs: 2400,
      medianMs: timings[12],
      p95Ms: timings[22],
    }),
    contentType: "application/json",
  });
  // Includes two animation frames, source-offset alignment and the shared
  // reading context update; no synthetic model/network timing is measured.
  expect(timings[12]).toBeLessThan(65);
  expect(timings[22]).toBeLessThan(150);
  await expect.poll(position).toBeGreaterThan(800);
});

test("百万字读物有界加载，末章可达且刷新保留末章位置", async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const paragraphs = 25_000;
  const { book, view, position, importMs } = await openTestBook(
    page,
    paragraphs,
  );
  const characters = book.sections.reduce(
    (sum: number, section: { characters: number }) => sum + section.characters,
    0,
  );
  expect(characters).toBeGreaterThan(1_000_000);
  expect(book.sections.length).toBeGreaterThan(80);
  // Reader returns a bounded overview, never the million-character body.
  expect(JSON.stringify(book).length).toBeLessThan(100_000);
  for (const section of book.sections) {
    expect(section.characters).toBeLessThan(12_100);
    expect(section).not.toHaveProperty("text");
    expect(section).not.toHaveProperty("html");
  }
  const text = page.locator(".reading-app:visible .reader-text");
  // innerText also includes browser-generated blank lines between paragraphs.
  expect((await text.innerText()).length).toBeLessThan(13_000);
  await page.getByRole("button", { name: "目录", exact: true }).click();
  const last = book.sections.at(-1)!;
  const search = page.getByRole("textbox", { name: "查找章节" });
  await search.fill("没有这个章节");
  await expect(page.getByText("没有匹配的章节")).toBeVisible();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await search.fill(last.title);
  await page
    .getByRole("complementary", { name: "阅读目录", exact: true })
    .getByRole("button", { name: last.title, exact: true })
    .click();
  await expect(text).toContainText(`第 ${paragraphs} 段`);
  const close = page.getByRole("button", { name: "关闭阅读侧栏", exact: true });
  if (await close.isVisible()) await close.click();
  const timings = await view.evaluate(async (el) => {
    const frames: number[] = [];
    for (let i = 1; i <= 24; i++) {
      const start = performance.now();
      el.scrollTop = i * 100;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      frames.push(performance.now() - start);
    }
    return frames.sort((a, b) => a - b);
  });
  const metrics = info.outputPath("million-character-reader.json");
  await writeFile(
    metrics,
    JSON.stringify({
      paragraphs,
      characters,
      sections: book.sections.length,
      importMs,
      medianMs: timings[12],
      p95Ms: timings[22],
    }),
  );
  await info.attach("million-character-reader", {
    path: metrics,
    contentType: "application/json",
  });
  expect(timings[12]).toBeLessThan(65);
  expect(timings[22]).toBeLessThan(150);
  await expect.poll(position).toBeGreaterThan(500);
  const before = await view.evaluate((el) => el.scrollTop);
  await page.reload();
  await expect(text).toContainText(`第 ${paragraphs} 段`);
  await expect
    .poll(() => view.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(before - 80);
  await page.screenshot({
    path: info.outputPath("million-character-last-section.png"),
  });
});

test("滚动后立即返回书库，最后看到的位置仍被保存，重开和刷新可以接续", async ({
  page,
}) => {
  const { title, view, position } = await openTestBook(page);
  // Stay inside the save debounce: ordinary navigation must flush the latest
  // observed viewport before its DOM is removed, not wait for the user to pause.
  await view.evaluate((el) => {
    el.scrollTop = 1800;
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
    document
      .querySelector<HTMLButtonElement>('button[aria-label="全部读物"]')!
      .click();
  });
  await expect(page.getByRole("region", { name: "阅读书库" })).toBeVisible();
  await expect.poll(position).toBeGreaterThan(600);
  await page
    .getByRole("button", { name: `阅读：${title}`, exact: true })
    .click();
  await expect
    .poll(() => view.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(1600);
  await page.reload();
  await expect(view).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => view.evaluate((el) => el.scrollTop), { timeout: 15_000 })
    .toBeGreaterThan(1600);
});

test("在目录再次点击当前章节，回到章首并保存一致的位置", async ({ page }) => {
  const { view, position } = await openTestBook(page);
  await view.evaluate((el) => {
    el.scrollTop = 1500;
  });
  await expect.poll(position).toBeGreaterThan(500);
  await page.getByRole("button", { name: "目录", exact: true }).click();
  await page
    .getByRole("complementary", { name: "阅读目录", exact: true })
    .getByRole("button", { name: "第一章", exact: true })
    .click();
  await expect.poll(() => view.evaluate((el) => el.scrollTop)).toBe(0);
  await expect.poll(position).toBe(0);
  await page.reload();
  await expect.poll(() => view.evaluate((el) => el.scrollTop)).toBe(0);
});

test("书库标题、搜索和导入共用紧凑操作行，说明按需展开，窄窗不挤掉操作", async ({
  page,
}, info) => {
  const { title } = await openTestBook(page);
  await page.getByRole("button", { name: "全部读物", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "查找读物", exact: true });
  const header = page.locator(".reader-library-header");
  const titleBox = (await page
    .locator(".topbar")
    .getByRole("heading", { name: "阅读", exact: true })
    .boundingBox())!;
  const searchBox = (await search.boundingBox())!;
  expect(
    Math.abs(
      titleBox.y + titleBox.height / 2 - searchBox.y - searchBox.height / 2,
    ),
  ).toBeLessThan(3);
  const privacy = page.locator(".reader-privacy");
  await expect(privacy.locator("p").first()).not.toBeVisible();
  await privacy.getByText("文件与阅读数据", { exact: true }).click();
  await expect(privacy).toContainText("文件会上传至该中心");
  await privacy.getByText("文件与阅读数据", { exact: true }).click();
  await search.fill("没有这份读物" + title);
  await expect(
    page.getByText("没有找到相关读物。", { exact: true }),
  ).toBeVisible();
  await search.fill(title);
  await expect(
    page.getByRole("button", { name: `阅读：${title}`, exact: true }),
  ).toBeVisible();
  for (const width of [1440, 760, 390]) {
    await page.setViewportSize({ width, height: 760 });
    await expect(
      page.getByRole("button", { name: "导入读物", exact: true }),
    ).toBeInViewport();
    expect((await header.boundingBox())!.height).toBeLessThanOrEqual(44);
    expect(
      await header.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await page.screenshot({
      path: info.outputPath(`reader-library-${width}.png`),
    });
  }
});
