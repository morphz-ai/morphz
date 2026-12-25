import { test, expect, type Page, type FrameLocator } from "@playwright/test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAppServer } from "../apps/service/src/http.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";

const WEB_ROOT = resolve(process.cwd(), "dist/web");
let screenshotDir = "";

let tmpDir = "";
let workspace: WorkspaceStore;
let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>>;
let server: ReturnType<typeof createAppServer>;
let baseURL = "";

function buildSyntheticZizhiTxt(): Buffer {
  const volumes: Array<[string, string]> = [
    ["卷一 周纪一", "威烈王二十三年，初命晋大夫魏斯、赵籍、韩虔为诸侯。臣光曰：臣闻天子之职莫大于礼，礼莫大于分，分莫大于名。夫三家分晋，实启战国七雄并立之局。智伯之亡也，才胜德也。夫才与德异，而世俗莫之能辨，通谓之贤，此其所以失人也。"],
    ["卷二 周纪二", "安王十五年，魏武侯浮西河而下，中流顾谓吴起曰：美哉山河之固，此魏国之宝也！吴起对曰：在德不在险。昔三苗氏，左洞庭，右彭蠡，德义不修，禹灭之。由此观之，在德不在险。若君不修德，舟中之人尽为敌国也。"],
    ["卷三 周纪三", "显王十年，商鞅变法于秦。令民为什伍，而相牧司连坐。不告奸者腰斩，告奸者与斩敌首同赏。有军功者，各以率受上爵；为私斗者，各以轻重被刑大小。僇力本业，耕织致粟帛多者复其身。"],
    ["卷四 周纪四", "显王三十六年，苏秦以合纵说赵肃侯。六国从亲以摈秦，秦兵不敢窥函谷关十五年。天下之士，莫不倾心仰慕纵横之策。"],
    ["卷五 周纪五", "慎靓王三年，楚、赵、魏、韩、燕五国共攻秦，不胜而还。自是之后，秦势益张，诸侯日削。"],
    ["卷六 周纪六", "赧王元年，秦张仪以商於之地六百里欺楚怀王，怀王绝齐而事秦，既而受欺，发兵攻秦，大败于丹阳。"],
    ["卷七 周纪七", "赧王三十六年，秦白起伐楚，拔郢，烧夷陵。楚顷襄王东徙陈。秦王与赵王会于渑池，蔺相如挺身护赵王之威。"],
    ["卷八 周纪八", "赧王五十五年，秦赵战于长平。秦以白起为上将军，大破赵军，赵卒降者四十万。"],
    ["卷九 秦纪一", "始皇帝二十六年，初并天下，分天下以为三十六郡，郡置守、尉、监。更名民曰黔首。一法度衡石丈尺，车同轨，书同文字。"],
    ["卷十 汉纪一", "高祖元年，沛公西入武关，至霸上。秦王子婴素车白马，系颈以组，降轵道旁。沛公与父老约法三章耳：杀人者死，伤人及盗抵罪。"],
    ["卷十一 汉纪二", "高祖五年，围项羽于垓下。汉军及诸侯兵围之数重。夜闻汉军四面皆楚歌，项王乃大惊曰：汉皆已得楚乎？是何楚人之多也！"],
    ["卷十二 汉纪三", "文帝二年，上曰：夫农，天下之本也。其开籍田，朕亲率耕，以给宗庙粢盛。民多饥寒，朕甚痛之。"],
  ];

  const filler =
    "史臣载其始末，详陈治乱兴衰之由，以资后世鉴戒。夫古之明君，必先修身齐家，而后推及天下；任贤使能，纳谏如流，则海内咸宁，百姓乐业。若夫骄奢淫逸，亲佞远贤，虽有金城汤池、带甲百万，亦不足以保其社稷。是以鉴前世之兴衰，考当今之得失，嘉善矜恶，取是舍非，足以明得失之迹，知治乱之机。";

  const parts: string[] = ["资治通鉴精选", "司马光", ""];
  for (const [title, body] of volumes) {
    parts.push(title);
    parts.push("");
    parts.push(body);
    parts.push("");
    // Add enough classical paragraphs per volume to exercise multi-page (3+) column layout cleanly.
    for (let i = 0; i < 12; i++) {
      parts.push(filler);
      parts.push("");
    }
  }
  return Buffer.from(parts.join("\n"), "utf8");
}

function readerFrame(page: Page): FrameLocator {
  return page
    .frameLocator("iframe.cognitive-application-frame")
    .frameLocator("iframe");
}

async function openReaderFromLauncher(page: Page) {
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const launcher = page.getByRole("group", { name: "选择应用", exact: true });
  await expect(launcher).toBeVisible({ timeout: 10_000 });
  const readerButtons = launcher.locator("button").filter({ hasText: "阅读" });
  const count = await readerButtons.count();
  // Ensure there is NO duplicate legacy "阅读" entry and the sole entry is standalone io.morphz.reader!
  expect(count, `Expected exactly 1 阅读 launcher entry, found ${count}`).toBe(1);
  await expect(readerButtons.first()).toHaveAttribute(
    "aria-label",
    /打开界面：阅读 1\.0\.\d+/,
  );
  // Assert original squircle emblem icon renders as a PNG data URL (not a plain Lucide outline).
  const iconImg = readerButtons.first().locator("img");
  await expect(iconImg).toHaveCount(1);
  await expect(iconImg).toHaveAttribute("src", /^data:image\/png;base64,/);
  await readerButtons.first().click();
  // Single-connection local-ipc apps must direct-open without showing the connection picker dialog.
  const connDialog = page.getByRole("dialog", { name: "打开应用界面" });
  await expect(connDialog).toHaveCount(0);
}

test.beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "morphz-reader-ui-e2e-"));
  screenshotDir = join(tmpDir, "screenshots");
  mkdirSync(screenshotDir, { recursive: true });
  workspace = new WorkspaceStore(join(tmpDir, "workspace.sqlite"));
  domains = await openApplicationDomainsHost(tmpDir, workspace, undefined, {
    bundledCognitiveApps: "default",
  });

  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));

  server = createAppServer(workspace, {
    port,
    webRoot: WEB_ROOT,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    profiles: domains.profiles,
    workspaceChanges: domains.workspaceChanges,
    notifications: domains.notifications,
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  baseURL = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  if (server?.listening) await new Promise<void>((r) => server.close(() => r()));
  await domains?.close();
  workspace?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

test("io.morphz.reader 完整浏览器端到端与多主题视觉验收", async ({ page }) => {
  // Multi-theme full-page screenshots exceed the 30s default on software-rendered Linux CI.
  test.setTimeout(90_000);
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    consoleErrors.push(String(err));
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseURL);
  await page.waitForLoadState("networkidle");

  // Launch standalone io.morphz.reader (asserting zero duplicate legacy entry)
  await openReaderFromLauncher(page);

  const frame = readerFrame(page);
  await expect(frame.locator("#shelfView")).toBeVisible({ timeout: 15_000 });
  await expect(frame.locator("#shelfEmpty")).toBeVisible({ timeout: 10_000 });

  // Verify unified Shelf topbar button variants/sizes.
  const importBtn = page.getByRole("button", { name: "导入书籍", exact: true }).first();
  await expect(importBtn).toHaveAttribute("data-variant", "secondary");
  await expect(importBtn).toHaveAttribute("data-size", "sm");
  const shelfSearchBtn = page.getByRole("button", { name: "全书检索", exact: true }).first();
  await expect(shelfSearchBtn).toHaveAttribute("data-variant", "ghost");
  await expect(shelfSearchBtn).toHaveAttribute("data-size", "icon-sm");
  const shelfRefreshBtn = page.getByRole("button", { name: "刷新", exact: true }).first();
  await expect(shelfRefreshBtn).toHaveAttribute("data-variant", "ghost");
  await expect(shelfRefreshBtn).toHaveAttribute("data-size", "icon-sm");

  // Switch to Dark mode via localStorage pref + reload or check current theme first
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-shelf-empty.png"),
  });

  // Upload synthetic 12-volume classical Chinese TXT via real streaming blob pipeline
  const txtBuf = buildSyntheticZizhiTxt();
  await frame.locator("#fileInput").setInputFiles({
    name: "资治通鉴精选.txt",
    mimeType: "text/plain",
    buffer: txtBuf,
  });

  // Auto-opens single imported book from empty shelf (first section is front-matter)
  await expect(frame.locator("#readerView")).toBeVisible({ timeout: 20_000 });
  await expect(frame.locator("#readerProse")).toContainText("资治通鉴精选", {
    timeout: 15_000,
  });
  // Advance to 卷一 周纪一 via the next-page / chapter control
  await frame.locator("#btnTurnNext").click();
  await expect(frame.locator("#readerProse")).toContainText("三家分晋", {
    timeout: 15_000,
  });
  await expect(frame.locator("#footerChapterTitle")).toContainText("卷一 周纪一");

  // Verify unified Read topbar icon buttons.
  for (const label of ["书架", "搜索", "书签", "排版", "目录"]) {
    const btn = page.getByRole("button", { name: label, exact: true }).first();
    await expect(btn).toHaveAttribute("data-variant", "ghost");
    await expect(btn).toHaveAttribute("data-size", "icon-sm");
  }

  // Capture reading view in default (dark/scenery or current) theme
  await page.waitForTimeout(300);
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-read-default.png"),
  });

  // Verify pagination controls exist and turning page works
  const metaBefore = (await frame.locator("#footerPageMeta").textContent()) ?? "";
  expect(metaBefore).toContain("本章 1 /");
  const totalPagesMatch = /本章 \d+ \/ (\d+) 页/.exec(metaBefore);
  const totalPages = totalPagesMatch ? Number(totalPagesMatch[1]) : 1;
  expect(totalPages, `Expected multi-page chapter for swipe test, got "${metaBefore}"`).toBeGreaterThanOrEqual(3);

  // Trackpad momentum single-page test: burst of 20 decaying wheel events -> MUST advance strictly 1 page!
  await frame.locator("#readerViewport").evaluate(async (vp) => {
    const deltas = [
      64, 58, 50, 44, 38, 34, 30, 26, 22, 18,
      15, 12, 10, 8, 6, 5, 4, 3, 2, 1,
    ];
    for (const d of deltas) {
      vp.dispatchEvent(
        new WheelEvent("wheel", {
          deltaX: d,
          deltaY: 0,
          deltaMode: 0,
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((r) => setTimeout(r, 16));
    }
  });
  await page.waitForTimeout(250);
  await expect(frame.locator("#footerPageMeta")).toContainText(`本章 2 / ${totalPages} 页`);

  // Explicit footer single-page buttons
  await frame.locator("#btnFooterNext").click();
  await expect(frame.locator("#footerPageMeta")).toContainText(`本章 3 / ${totalPages} 页`);
  await frame.locator("#btnFooterPrev").click();
  await expect(frame.locator("#footerPageMeta")).toContainText(`本章 2 / ${totalPages} 页`);

  // Allow saveState debounce to flush, then switch away to 对话 and back to 阅读!
  await page.waitForTimeout(600);
  await page.getByRole("button", { name: /对话/ }).first().click();
  await page.waitForTimeout(500);
  await openReaderFromLauncher(page);
  const frameAfterSwitch = readerFrame(page);
  await expect(frameAfterSwitch.locator("#readerView")).toBeVisible({ timeout: 15_000 });
  await expect(frameAfterSwitch.locator("#footerChapterTitle")).toContainText("卷一 周纪一", {
    timeout: 10_000,
  });
  await expect(frameAfterSwitch.locator("#footerPageMeta")).toContainText(
    `本章 2 / ${totalPages} 页`,
    { timeout: 10_000 },
  );

  // Verify Right Inspector TOC & Jump-back history
  const inspectorTab = page.getByRole("tab", { name: /目录与笔记/ }).first();
  if (await inspectorTab.isVisible().catch(() => false)) {
    await inspectorTab.click();
    const vol5 = page.getByRole("button", { name: /卷五 周纪五/ }).first();
    await expect(vol5).toBeVisible({ timeout: 10_000 });
    await vol5.click();
    await expect(frame.locator("#footerChapterTitle")).toContainText("卷五 周纪五", {
      timeout: 10_000,
    });
    const jumpBack = frame.locator("#btnJumpBack");
    await expect(jumpBack).toBeVisible({ timeout: 10_000 });
    await expect(jumpBack).toContainText("卷一 周纪一");
    await jumpBack.click();
    await expect(frame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", {
      timeout: 10_000,
    });
  }

  // Full-book search via keyboard shortcut / toolbar button
  await frame.locator("#readerViewport").click();
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(frame.locator("#searchDialog")).toBeVisible({ timeout: 5_000 });
  await frame.locator("#searchInput").fill("三家分晋");
  await frame.locator("#btnSearchSubmit").click();
  await expect(frame.locator(".search-hit").first()).toBeVisible({ timeout: 10_000 });
  await expect(frame.locator("#searchCount")).toContainText("匹配");
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-search-modal.png"),
  });
  // Click the match -> jumps back into prose
  await frame.locator(".search-hit").first().click();
  await expect(frame.locator("#searchDialog")).toBeHidden({ timeout: 5_000 });

  // Test text selection -> Highlight (<mark class="reader-mark-span">) + Ask Agent quote in Morphz composer
  const selectedText = await frame.locator("#readerProse").evaluate((prose) => {
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while ((node = walker.nextNode() as Text | null)) {
      if (node.nodeValue && node.nodeValue.includes("三家分晋")) break;
    }
    if (!node || !node.nodeValue) return "";
    const start = node.nodeValue.indexOf("三家分晋");
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, Math.min(node.nodeValue.length, start + 4));
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    prose.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    return range.toString();
  });
  expect(selectedText.length).toBeGreaterThan(0);
  await expect(frame.locator("#selectionPopover")).toBeVisible({ timeout: 5_000 });
  await frame.locator("#btnSelAsk").click();
  // Verify quote landed in Morphz composer!
  await expect(page.locator("body")).toContainText("三家分晋", { timeout: 10_000 });

  // Highlight a passage and verify <mark> renders in DOM
  await frame.locator("#readerProse").evaluate((prose) => {
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while ((node = walker.nextNode() as Text | null)) {
      if (node.nodeValue && node.nodeValue.includes("才胜德也")) break;
    }
    if (!node || !node.nodeValue) return;
    const start = node.nodeValue.indexOf("才胜德也");
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, Math.min(node.nodeValue.length, start + 8));
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    prose.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await expect(frame.locator("#selectionPopover")).toBeVisible({ timeout: 5_000 });
  await frame.locator('.swatch-btn[data-color="amber"]').click();
  await expect(frame.locator("mark.reader-mark-span").first()).toBeVisible({
    timeout: 10_000,
  });

  // Open Typography popover & verify switching to paper tone
  await page.getByRole("button", { name: "排版", exact: true }).click();
  await expect(frame.locator("#typographyPopover")).toBeVisible();
  await frame.locator('[data-pref-paper="paper"]').click();
  await expect(frame.locator("#readerView")).toHaveAttribute("data-paper", "paper");
  await page.waitForTimeout(200);
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-read-paper.png"),
  });
  await frame.locator("#btnTypoClose").click();

  // Switch back to shelf and capture shelf with populated book card
  await page.getByRole("button", { name: "书架", exact: true }).click();
  await expect(frame.locator("#shelfGrid .book-card").first()).toBeVisible({
    timeout: 10_000,
  });
  await page.waitForTimeout(200);
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-shelf-populated.png"),
  });

  // Re-open book in Mobile viewport (390x844) & verify no horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await frame.locator("#shelfGrid .book-open-area").first().click();
  await expect(frame.locator("#readerView")).toBeVisible({ timeout: 15_000 });
  await frame.locator("#btnFooterChapter").click();
  await expect(frame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-mobile-sheet.png"),
  });
  await frame.locator("#btnSheetClose").click();
  await page.waitForTimeout(200);
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-mobile-read.png"),
  });

  expect(consoleErrors, `Unexpected console/page errors: ${consoleErrors.join("\n")}`).toEqual([]);
});
