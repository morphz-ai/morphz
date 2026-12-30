import { test, expect, type Page, type FrameLocator } from "@playwright/test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAppServer } from "../apps/service/src/http.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { waitForWorkspaceMount } from "./interaction-helpers.js";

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

async function ensureHudVisible(frame: FrameLocator) {
  const hud = frame.locator("#readerBottomHud");
  const visible = await hud
    .evaluate((el) => el.classList.contains("is-visible"))
    .catch(() => false);
  if (!visible) {
    await frame.locator("#readerPageClip").click({ position: { x: 180, y: 120 } });
    await expect(hud).toHaveClass(/is-visible/, { timeout: 5_000 });
  }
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

test("io.morphz.reader closing a view fences late SDK reads and a failed close keeps the same window usable", async ({ page }) => {
  await page.goto(baseURL);
  await waitForWorkspaceMount(page);
  await openReaderFromLauncher(page);
  const frame = readerFrame(page);
  await expect(frame.locator("#shelfEmpty")).toBeVisible({ timeout: 15_000 });
  const refresh = page.getByRole("button", { name: "刷新", exact: true }).first();
  const close = page.getByRole("button", { name: "关闭应用 阅读" });
  const reads: number[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/cognitive-app-views/read-ui"))
      reads.push(request.postDataJSON().expectedViewRevision);
  });
  for (const success of [false, true]) {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/cognitive-app-views/close", async (route) => {
      await pending;
      if (success) await route.continue();
      else await route.fulfill({ status: 503, json: { code: "unavailable" } });
    }, { times: 1 });
    try {
      await Promise.all([
        page.waitForRequest("**/cognitive-app-views/close"),
        close.click(),
      ]);
      reads.length = 0;
      await refresh.click();
      await expect(frame.locator("#shelfLoading")).toBeVisible();
      // A request from the still-mounted guest must not race the close CAS.
      expect(reads).toEqual([]);
    } finally {
      release();
    }
    if (!success) {
      await expect(frame.locator("#shelfLoading")).toBeHidden();
      await expect(frame.locator("#shelfEmpty")).toBeVisible();
      await expect(close).toBeEnabled();
      expect(reads.length).toBeGreaterThanOrEqual(2);
    }
  }
  await expect(page.locator("iframe.cognitive-application-frame")).toHaveCount(0);
  expect(reads).toEqual([]);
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
  const shelfSearchBtn = page.getByRole("button", { name: "搜索", exact: true }).first();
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

  // Capture immersive clean view (bottom HUD auto-hidden by default)
  await page.waitForTimeout(300);
  await expect(frame.locator("#readerBottomHud")).not.toHaveClass(/is-visible/);
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-read-default.png"),
  });

  // Clicking prose reveals the floating HUD; clicking again hides it cleanly.
  await ensureHudVisible(frame);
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

  // Explicit footer single-page buttons (reveal HUD first since turning pages auto-hides it)
  await ensureHudVisible(frame);
  await frame.locator("#btnFooterNext").click();
  await expect(frame.locator("#footerPageMeta")).toContainText(`本章 3 / ${totalPages} 页`);
  await ensureHudVisible(frame);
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
  await expect(frame.locator("#searchCount")).toContainText("找到");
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

  // Verify TOC dialog readability: no ::backdrop blur smudge, high opacity surface (>= 0.95).
  await ensureHudVisible(frame);
  await frame.locator("#btnFooterChapter").click();
  await expect(frame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  const dialogMetrics = await frame.locator("#tocSheetDialog").evaluate((dlg) => {
    const cs = getComputedStyle(dlg);
    const bd = getComputedStyle(dlg, "::backdrop");
    const bg = cs.backgroundColor;
    let alpha = 1;
    const rgba = bg.match(/rgba?\(([^)]+)\)/);
    if (rgba && rgba[1]) {
      const parts = rgba[1].split(",").map((p) => p.trim());
      if (parts.length === 4) alpha = Number(parts[3]);
    }
    return {
      bg,
      alpha,
      dialogBackdropFilter: cs.backdropFilter || "",
      scrimBackdropFilter: bd.backdropFilter || "",
    };
  });
  expect(dialogMetrics.scrimBackdropFilter, "Dialog ::backdrop must not blur book text").toBe("none");
  expect(dialogMetrics.dialogBackdropFilter, "Dialog surface must not trigger WKWebView blur halo").toBe("none");
  expect(dialogMetrics.alpha, `Expected opaque-enough dialog surface, got ${dialogMetrics.bg}`).toBeGreaterThanOrEqual(0.95);
  await page.screenshot({
    path: join(screenshotDir, "reader-v11-toc-sheet-desktop.png"),
  });
  await frame.locator("#btnSheetClose").click();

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
  await ensureHudVisible(frame);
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

test("io.morphz.reader 锚定讨论与加入对话端到端验证", async ({ page }) => {
  test.setTimeout(90_000);
  const consoleErrors: string[] = [];
  const unexpectedResponses: string[] = [];
  page.on("response", (res) => {
    if (res.status() >= 400) {
      unexpectedResponses.push(`${res.status()} ${res.url()}`);
    }
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      if (
        !msg.text().includes("ERR_") &&
        !msg.text().includes("stream") &&
        !msg.text().includes("Failed to load resource")
      ) {
        consoleErrors.push(msg.text());
      }
    }
  });
  page.on("pageerror", (err) => {
    consoleErrors.push(String(err));
  });

  const shotOutDir = process.env.READER_SHOT_DIR || screenshotDir;
  mkdirSync(shotOutDir, { recursive: true });

  const discussionId = "disc_zztj_001";
  let capturedBookId = "";
  let capturedSectionId = "";
  let capturedProjectId = "";
  let listCalls = 0;

  // Enable commentDiscussions capability on bootstrap so host advertises ui.discussions = true
  await page.route("**/api/platform/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.capabilities = { ...(body.capabilities || {}), commentDiscussions: true };
    body.runtime = { ...(body.runtime || {}), connected: true };
    await route.fulfill({ response, json: body });
  });

  // Also capture a real bookId & sectionId from the first cognitive-apps/invoke read-section response
  // so our mocked discussions.list anchors to the exact rendered chapter DOM.
  page.on("response", async (res) => {
    if (!res.url().includes("/api/platform/cognitive-apps/invoke")) return;
    if (res.request().method() !== "POST") return;
    try {
      const req = res.request().postDataJSON() as { operationId?: string } | null;
      if (req?.operationId === "books.read-section") {
        const json = (await res.json()) as { result?: { bookId?: string; sectionId?: string } };
        if (json?.result?.bookId) capturedBookId = json.result.bookId;
        if (json?.result?.sectionId) capturedSectionId = json.result.sectionId;
      }
    } catch {
      /* Ignore unrelated responses. */
    }
  });

  await page.route("**/api/platform/discussions/list*", async (route) => {
    listCalls++;
    const reqBody = route.request().postDataJSON() as {
      projectId?: string;
      source?: { objectId?: string; appId?: string; versionRef?: string };
    } | null;
    if (reqBody?.projectId) capturedProjectId = reqBody.projectId;
    if (reqBody?.source?.objectId && !capturedBookId) {
      capturedBookId = reqBody.source.objectId;
    }
    const items =
      capturedBookId && capturedSectionId
        ? [
            {
              id: discussionId,
              session_id: "sess_1",
              principal_id: "local",
              source_event_id: "evt_0",
              source_key: `cognitive:io.morphz.reader:${capturedBookId}`,
              title: "为什么说智伯才胜德也？",
              preview: "初命晋大夫魏斯、赵籍、韩虔为诸侯",
              locator: {
                kind: "platform-text",
                quoteId: "00000000-0000-4000-8000-000000000001",
                source: {
                  kind: "cognitive-object",
                  projectId: capturedProjectId || "proj_1",
                  title: "资治通鉴精选",
                  appId: "io.morphz.reader",
                  objectId: capturedBookId,
                  versionRef: reqBody?.source?.versionRef || "1",
                  label: "卷一 周纪一",
                  locator: {
                    sectionId: capturedSectionId,
                    sectionIndex: 1,
                    start: 10,
                    end: 26,
                  },
                },
                anchor: {
                  start: 10,
                  end: 26,
                  prefix: "威烈王二十三年，",
                  suffix: "。臣光曰",
                  field: capturedSectionId,
                },
              },
              publish_to_session: false,
              created_at_micros: 1700000000000000,
            },
          ]
        : [];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items, nextCursor: null }),
    });
  });

  await page.route("**/api/platform/discussions/read*", async (route) => {
    const reqBody = route.request().postDataJSON() as { projectId?: string } | null;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        descriptor: {
          id: discussionId,
          session_id: "sess_1",
          principal_id: "local",
          source_event_id: "evt_0",
          source_key: `cognitive:io.morphz.reader:${capturedBookId}`,
          title: "为什么说智伯才胜德也？",
          preview: "初命晋大夫魏斯、赵籍、韩虔为诸侯",
          locator: { kind: "platform-text" },
          publish_to_session: false,
          created_at_micros: 1700000000000000,
        },
        quote: {
          id: "00000000-0000-4000-8000-000000000001",
          source: {
            kind: "cognitive-object",
            projectId: reqBody?.projectId || capturedProjectId || "proj_1",
            title: "资治通鉴精选",
            appId: "io.morphz.reader",
            objectId: capturedBookId,
            versionRef: "1",
            label: "卷一 周纪一",
            locator: {
              sectionId: capturedSectionId,
              sectionIndex: 1,
              start: 10,
              end: 26,
            },
          },
          text: "初命晋大夫魏斯、赵籍、韩虔为诸侯",
          comment: "",
        },
      }),
    });
  });

  await page.route("**/api/platform/discussions/history*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: discussionId,
        messages: [
          {
            id: "msg_1",
            eventId: "evt_1",
            rootId: "root_1",
            createdAt: "2026-12-26T04:00:00.000Z",
            kind: "input",
            text: "为什么说智伯才胜德也？",
          },
          {
            id: "msg_2",
            eventId: "evt_2",
            entryId: "entry_2",
            rootId: "root_1",
            createdAt: "2026-12-26T04:00:05.000Z",
            kind: "reply",
            text: "司马光认为智伯五贤兼备却不仁，才能越强反而加速祸患。",
          },
        ],
        nextCursor: null,
      }),
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseURL);
  await page.waitForLoadState("networkidle");

  await openReaderFromLauncher(page);
  const frame = readerFrame(page);
  await expect(
    frame
      .locator("#readerView:not([hidden]), #shelfGrid .book-open-area")
      .first(),
  ).toBeVisible({ timeout: 20_000 });
  if (!(await frame.locator("#readerView").isVisible().catch(() => false))) {
    await frame.locator("#shelfGrid .book-open-area").first().click();
  }
  await expect(frame.locator("#readerView")).toBeVisible({ timeout: 15_000 });
  await expect(frame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", {
    timeout: 10_000,
  });

  // Switch back to system paper tone (first test ended on paper) and verify both 讨论 & 加入对话 buttons!
  await page.getByRole("button", { name: "排版", exact: true }).click();
  await expect(frame.locator("#typographyPopover")).toBeVisible();
  await frame.locator('[data-pref-paper="system"]').click();
  await frame.locator("#btnTypoClose").click();

  // Collapse the floating AI composer if expanded so the reader bottom bar & prose are unobstructed.
  const collapseComposer = page.getByRole("button", { name: "收起 AI 输入框" });
  if (await collapseComposer.isVisible().catch(() => false)) {
    await collapseComposer.click();
    await page.waitForTimeout(150);
  }

  // Trigger TOC sheet via topbar 目录 button and verify the anchored discussion card renders.
  await page.getByRole("button", { name: "目录", exact: true }).first().click();
  await expect(frame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  await frame.locator("#sheetTabMarks").click();
  await expect(frame.locator("#sheetBody .sheet-disc-card").first()).toBeVisible({
    timeout: 10_000,
  });
  await expect(frame.locator("#sheetBody .sheet-disc-card").first()).toContainText(
    "为什么说智伯才胜德也？",
  );
  await frame.locator("#btnSheetClose").click();

  // Verify inline discussion highlight renders inside prose and clicking reopens historical thread!
  // Return to page 1 of 卷一 if the previous test left the book on page 2.
  const pageMeta = (await frame.locator("#footerPageMeta").textContent()) ?? "";
  if (!pageMeta.includes("本章 1 /")) {
    await ensureHudVisible(frame);
    await frame.locator("#btnFooterPrev").click();
    await page.waitForTimeout(300);
  }
  const discSpan = frame.locator("mark.reader-discussion-span").first();
  await expect(discSpan).toBeVisible({ timeout: 10_000 });
  await expect(discSpan).toContainText("初命晋大夫魏斯");
  await discSpan.click();
  const discPanel = page.locator(".comment-discussion");
  await expect(discPanel).toBeVisible({ timeout: 10_000 });
  await expect(discPanel).toContainText("司马光认为智伯五贤兼备却不仁");
  await page.screenshot({
    path: join(shotOutDir, "reader-v11-discussion-panel.png"),
  });
  await discPanel.getByRole("button", { name: /关闭/ }).click();
  await expect(discPanel).toBeHidden({ timeout: 5_000 });
  await page.waitForTimeout(150);

  // Select passage (unhighlighted text node) -> verify BOTH 讨论 and 加入对话 buttons appear!
  const selected = await frame.locator("#readerProse").evaluate((prose) => {
    const target = "礼莫大于分";
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while ((node = walker.nextNode() as Text | null)) {
      if (node.nodeValue && node.nodeValue.includes(target)) break;
    }
    if (!node || !node.nodeValue) return false;
    (prose.ownerDocument.defaultView as Window | null)?.focus();
    const start = node.nodeValue.indexOf(target);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + target.length);
    const sel = prose.ownerDocument.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    prose.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    return true;
  });
  expect(selected).toBe(true);
  await expect(frame.locator("#selectionPopover")).toBeVisible({ timeout: 5_000 });
  await expect(frame.locator("#btnSelDiscuss")).toBeVisible({ timeout: 5_000 });
  await expect(frame.locator("#btnSelDiscuss")).toHaveText("讨论");
  await expect(frame.locator("#btnSelAsk")).toBeVisible();
  await expect(frame.locator("#btnSelAsk")).toHaveText("加入对话");

  // Click 讨论 -> native Morphz CommentDiscussionPanel opens next to the selected passage!
  await frame.locator("#btnSelDiscuss").click();
  await expect(discPanel).toBeVisible({ timeout: 10_000 });
  await expect(discPanel).toContainText("礼莫大于分");

  // Close discussion panel
  await discPanel.getByRole("button", { name: /关闭/ }).click();
  await expect(discPanel).toBeHidden({ timeout: 5_000 });
  await page.waitForTimeout(150);

  // Verify 加入对话 places the selected quote into the main composer
  await frame.locator("#readerProse").evaluate((prose) => {
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while ((node = walker.nextNode() as Text | null)) {
      if (node.nodeValue && node.nodeValue.includes("三家分晋")) break;
    }
    if (!node || !node.nodeValue) return;
    (prose.ownerDocument.defaultView as Window | null)?.focus();
    const start = node.nodeValue.indexOf("三家分晋");
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + 4);
    const sel = prose.ownerDocument.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    prose.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await expect(frame.locator("#selectionPopover")).toBeVisible({ timeout: 5_000 });
  await frame.locator("#btnSelAsk").click();
  await expect(page.locator("body")).toContainText("三家分晋", { timeout: 10_000 });

  // Capture desktop TOC sheet screenshot directly into artifacts for visual inspection
  await page.getByRole("button", { name: "目录", exact: true }).first().click();
  await expect(frame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  const tocMetrics = await frame.locator("#tocSheetDialog").evaluate((dlg) => {
    const cs = getComputedStyle(dlg);
    const bd = getComputedStyle(dlg, "::backdrop");
    return {
      bg: cs.backgroundColor,
      dialogBackdropFilter: cs.backdropFilter || "",
      scrimBackdropFilter: bd.backdropFilter || "",
    };
  });
  expect(tocMetrics.scrimBackdropFilter).toBe("none");
  expect(tocMetrics.dialogBackdropFilter).toBe("none");
  await page.waitForTimeout(150);
  await page.screenshot({
    path: join(shotOutDir, "reader-v11-toc-sheet-fixed-light.png"),
  });

  // Switch to dark paper tone behind the TOC sheet to verify readability too
  await frame.locator("#btnSheetClose").click();
  await page.getByRole("button", { name: "排版", exact: true }).click();
  await frame.locator('[data-pref-paper="night"]').click();
  await frame.locator("#btnTypoClose").click();
  await page.getByRole("button", { name: "目录", exact: true }).first().click();
  await expect(frame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  await page.waitForTimeout(150);
  await page.screenshot({
    path: join(shotOutDir, "reader-v11-toc-sheet-fixed-dark.png"),
  });
  await frame.locator("#btnSheetClose").click();

  expect(listCalls).toBeGreaterThanOrEqual(1);
  // In the mocked test (no live Runtime backend), only runtime/discussion stream probes may return 4xx/5xx.
  const readerAppErrors = unexpectedResponses.filter(
    (line) =>
      line.includes("/cognitive-apps/") ||
      line.includes("/discussions/") ||
      line.includes("/app-views"),
  );
  expect(
    readerAppErrors,
    `Unexpected Reader/Discussions HTTP errors: ${readerAppErrors.join("\n")}`,
  ).toEqual([]);
  expect(consoleErrors, `Unexpected console/page errors: ${consoleErrors.join("\n")}`).toEqual([]);
});

test("io.morphz.reader 热保活切页零重载、关闭重开自动续读、章节 LRU 缓存与深夜纸面弹窗暗色协调", async ({ page }) => {
  test.setTimeout(90_000);
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    consoleErrors.push(String(err));
  });

  const shotOutDir = process.env.READER_SHOT_DIR || screenshotDir;
  mkdirSync(shotOutDir, { recursive: true });

  const invokeOps: string[] = [];
  let lastInvokeEnvelope: Record<string, unknown> | null = null;
  page.on("request", (req) => {
    if (req.url().includes("/api/platform/cognitive-apps/invoke") && req.method() === "POST") {
      try {
        const body = req.postDataJSON() as Record<string, unknown> | null;
        if (body && typeof body.operationId === "string") {
          invokeOps.push(body.operationId);
          lastInvokeEnvelope = body;
        }
      } catch {
        /* ignore non-JSON */
      }
    }
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseURL);
  await page.waitForLoadState("networkidle");

  // Open Reader and ensure we are on 卷一 周纪一, page 2, system paper tone.
  await openReaderFromLauncher(page);
  const frame = readerFrame(page);
  await expect(
    frame
      .locator("#readerView:not([hidden]), #shelfGrid .book-open-area")
      .first(),
  ).toBeVisible({ timeout: 20_000 });
  if (!(await frame.locator("#readerView").isVisible().catch(() => false))) {
    await frame.locator("#shelfGrid .book-open-area").first().click();
  }
  await expect(frame.locator("#readerView")).toBeVisible({ timeout: 15_000 });
  await expect(frame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", { timeout: 10_000 });

  // Collapse floating AI composer so footer controls are unobstructed.
  const collapseComposer = page.getByRole("button", { name: "收起 AI 输入框" });
  if (await collapseComposer.isVisible().catch(() => false)) {
    await collapseComposer.click();
    await page.waitForTimeout(150);
  }

  // Ensure page 2 & wait for debounced saveProgress + saveLastSession + saveState to flush.
  const meta0 = (await frame.locator("#footerPageMeta").textContent()) ?? "";
  if (meta0.includes("本章 1 /")) {
    await ensureHudVisible(frame);
    await frame.locator("#btnFooterNext").click();
  }
  await expect(frame.locator("#footerPageMeta")).toContainText("本章 2 /");
  await page.waitForTimeout(800);

  // Plant a unique warm-instance token inside the Reader iframe window.
  await frame.locator("#readerView").evaluate(() => {
    (window as unknown as { __readerWarmToken?: string }).__readerWarmToken = "warm-1";
  });

  // Start tracking requests AFTER initial open is completely settled.
  invokeOps.length = 0;

  // Switch away: 对话 -> 事项 -> back via sidebar 运行中的应用 -> 对话 -> back via 全部应用 Launcher!
  await page.getByRole("button", { name: /^对话$/ }).first().click();
  await page.waitForTimeout(250);
  await page.getByRole("button", { name: /事项/ }).first().click();
  await page.waitForTimeout(250);
  await page.locator('aside [aria-label="运行中的应用"] button, aside button:has-text("阅读")').first().click();
  await expect(frame.locator("#readerView")).toBeVisible({ timeout: 5_000 });

  await page.getByRole("button", { name: /^对话$/ }).first().click();
  await page.waitForTimeout(250);
  await openReaderFromLauncher(page);
  await expect(frame.locator("#readerView")).toBeVisible({ timeout: 5_000 });

  // Assert the EXACT same iframe stayed warm (zero reload, zero books.get / books.read-section)!
  const tokenAfterSwitch = await frame.locator("#readerView").evaluate(() => {
    return (window as unknown as { __readerWarmToken?: string }).__readerWarmToken;
  });
  expect(tokenAfterSwitch, "Reader iframe must remain warm across view switches").toBe("warm-1");
  expect(
    invokeOps.filter((op) => op === "books.get" || op === "books.read-section"),
    `Expected zero reload invoke calls after switching back, got: ${invokeOps.join(",")}`,
  ).toEqual([]);
  await expect(frame.locator("#footerChapterTitle")).toContainText("卷一 周纪一");
  await expect(frame.locator("#footerPageMeta")).toContainText("本章 2 /");

  // Verify chapter LRU cache: jump to 卷二 -> wait for load -> jump back to 卷一 -> zero second read-section!
  await page.getByRole("button", { name: "目录", exact: true }).first().click();
  await expect(frame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  await frame.locator("#sheetTabToc").click();
  await frame.locator(".sheet-toc-btn", { hasText: "卷二 周纪二" }).first().click();
  await expect(frame.locator("#footerChapterTitle")).toContainText("卷二 周纪二", { timeout: 10_000 });
  await page.waitForTimeout(200);
  invokeOps.length = 0;
  await page.getByRole("button", { name: "目录", exact: true }).first().click();
  await expect(frame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  await frame.locator(".sheet-toc-btn", { hasText: "卷一 周纪一" }).first().click();
  await expect(frame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", { timeout: 5_000 });
  expect(
    invokeOps.filter((op) => op === "books.read-section"),
    `Expected cached chapter jump back to make 0 read-section calls, got: ${invokeOps.join(",")}`,
  ).toEqual([]);

  // Move to page 2, wait for privateStore lastSession + progress persistence, then CLOSE Reader!
  const metaBack = (await frame.locator("#footerPageMeta").textContent()) ?? "";
  if (metaBack.includes("本章 1 /")) {
    await ensureHudVisible(frame);
    await frame.locator("#btnFooterNext").click();
  }
  await expect(frame.locator("#footerPageMeta")).toContainText("本章 2 /");
  await page.waitForTimeout(800);

  // Explicit close via sidebar "关闭应用 阅读"
  await page.getByRole("button", { name: "关闭应用 阅读" }).click();
  await page.waitForTimeout(400);
  await expect(page.locator("iframe.cognitive-application-frame")).toHaveCount(0);

  // Reopen Reader from Launcher -> MUST automatically resume 《资治通鉴精选》 卷一 周纪一, page 2!
  await openReaderFromLauncher(page);
  const reopenedFrame = readerFrame(page);
  await expect(reopenedFrame.locator("#readerView")).toBeVisible({ timeout: 15_000 });
  await expect(reopenedFrame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", {
    timeout: 10_000,
  });
  await expect(reopenedFrame.locator("#footerPageMeta")).toContainText("本章 2 /", {
    timeout: 10_000,
  });

  // Verify "night" paper tone harmonizes TOC dialog into a dark surface (not glaring white)!
  await page.getByRole("button", { name: "排版", exact: true }).click();
  await expect(reopenedFrame.locator("#typographyPopover")).toBeVisible();
  await reopenedFrame.locator('[data-pref-paper="night"]').click();
  await reopenedFrame.locator("#btnTypoClose").click();
  await page.getByRole("button", { name: "目录", exact: true }).first().click();
  await expect(reopenedFrame.locator("#tocSheetDialog")).toBeVisible({ timeout: 5_000 });
  const nightDialogBg = await reopenedFrame.locator("#tocSheetDialog").evaluate((dlg) => {
    const bg = getComputedStyle(dlg).backgroundColor;
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    return {
      bg,
      luminance: m ? (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3 : 255,
    };
  });
  expect(
    nightDialogBg.luminance,
    `Expected dark dialog surface in night paper mode, got ${nightDialogBg.bg}`,
  ).toBeLessThan(80);
  await page.waitForTimeout(150);
  await page.screenshot({
    path: join(shotOutDir, "reader-v11-night-sheet-harmonized.png"),
  });

  // Verify clean product copy (zero engineer jargon) and TOC tab scroll-to-top.
  const dialogText = (await reopenedFrame.locator("#tocSheetDialog").textContent()) ?? "";
  for (const banned of ["上一批目录", "下一批目录", "FTS5", "三元索引", "一并回收"]) {
    expect(dialogText, `Found banned copy "${banned}" in TOC dialog`).not.toContain(banned);
  }
  await reopenedFrame.locator("#sheetBody").evaluate((el) => {
    el.scrollTop = 180;
  });
  await reopenedFrame.locator("#sheetTabMarks").click();
  const marksScrollTop = await reopenedFrame.locator("#sheetBody").evaluate((el) => el.scrollTop);
  expect(marksScrollTop, "Expected sheetBody scrollTop to reset to 0 on tab switch").toBe(0);
  await reopenedFrame.locator("#btnSheetClose").click();

  // Verify auto-hide immersive HUD: hidden by default, revealed on prose click.
  await page.getByRole("button", { name: "排版", exact: true }).click();
  await reopenedFrame.locator('[data-pref-paper="system"]').click();
  await reopenedFrame.locator("#btnTypoClose").click();

  const hud = reopenedFrame.locator("#readerBottomHud");
  await expect(hud).not.toHaveClass(/is-visible/);
  await page.waitForTimeout(150);
  await page.screenshot({
    path: join(shotOutDir, "reader-v11-immersive-clean.png"),
  });
  await ensureHudVisible(reopenedFrame);
  await page.waitForTimeout(150);
  await page.screenshot({
    path: join(shotOutDir, "reader-v11-hud-revealed.png"),
  });

  // Verify interactive reading progress scrubber jumps to mid-book & jump-back restores!
  const scrubber = reopenedFrame.locator("#readerProgressRange");
  await expect(scrubber).toBeVisible();
  await scrubber.hover();
  await scrubber.evaluate((input: HTMLInputElement) => {
    input.value = "500";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(reopenedFrame.locator("#progressScrubTip")).toBeVisible();
  await expect(reopenedFrame.locator("#progressScrubTip")).toContainText("50%");
  await page.waitForTimeout(100);
  await page.screenshot({
    path: join(shotOutDir, "reader-v11-progress-scrub.png"),
  });
  await scrubber.evaluate((input: HTMLInputElement) => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(reopenedFrame.locator("#footerChapterTitle")).not.toContainText("卷一 周纪一", {
    timeout: 10_000,
  });
  await expect(reopenedFrame.locator("#btnJumpBack")).toBeVisible();
  await reopenedFrame.locator("#btnJumpBack").click();
  await expect(reopenedFrame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", {
    timeout: 10_000,
  });

  // Verify live foreground Agent control via real domains.cognitiveApps.service.invoke!
  await page.waitForTimeout(300);
  expect(lastInvokeEnvelope, "Expected captured invoke envelope").not.toBeNull();
  const baseEnv = lastInvokeEnvelope as unknown as Record<string, unknown>;
  await domains.cognitiveApps.authority.withSession(
    localAccess,
    () => {},
    async (actor) => {
      const prefRes = await domains.cognitiveApps.service.invoke(actor, {
        ...baseEnv,
        operationId: "books.set-preferences",
        parameters: { paper: "sage", fontSize: 21 },
        resources: [],
        commandId: `cmd_e2e_prefs_${Date.now()}`,
      });
      expect("result" in prefRes).toBe(true);
      const navRes = await domains.cognitiveApps.service.invoke(actor, {
        ...baseEnv,
        operationId: "books.navigate",
        parameters: { query: "商鞅变法", reason: "查看商鞅变法" },
        resources: [],
        commandId: `cmd_e2e_nav_${Date.now()}`,
      });
      expect("result" in navRes).toBe(true);
    },
  );
  await expect(reopenedFrame.locator("#footerChapterTitle")).toContainText("卷三 周纪三", {
    timeout: 10_000,
  });
  await expect(reopenedFrame.locator("#readerView")).toHaveAttribute("data-paper", "sage", {
    timeout: 10_000,
  });
  await ensureHudVisible(reopenedFrame);
  await reopenedFrame.locator("#btnJumpBack").click();
  await expect(reopenedFrame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", {
    timeout: 10_000,
  });

  // Wait for saveState / saveLastSession / saveProgress to settle before closing.
  await page.waitForTimeout(800);

  // Verify fallback resume when reader:lastSession is absent (upgrade/fresh view scenario)!
  await page.getByRole("button", { name: "关闭应用 阅读" }).click();
  await page.waitForTimeout(300);
  await expect(page.locator("iframe.cognitive-application-frame")).toHaveCount(0);
  const pdb = new DatabaseSync(join(tmpDir, "platform.sqlite"));
  try {
    const removed = pdb
      .prepare(
        "DELETE FROM app_private_store WHERE app_id = 'io.morphz.reader' AND store_key = 'reader:lastSession'",
      )
      .run();
    expect(Number(removed.changes)).toBeGreaterThanOrEqual(1);
  } finally {
    pdb.close();
  }
  await openReaderFromLauncher(page);
  const fallbackFrame = readerFrame(page);
  await expect(fallbackFrame.locator("#readerView")).toBeVisible({ timeout: 15_000 });
  await expect(fallbackFrame.locator("#footerChapterTitle")).toContainText("卷一 周纪一", {
    timeout: 10_000,
  });

  expect(consoleErrors, `Unexpected console/page errors: ${consoleErrors.join("\n")}`).toEqual([]);
});
