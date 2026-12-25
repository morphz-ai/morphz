import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  navigateWorkspace,
  openExecutionPanel,
  openInput,
  openLegacyReader,
  openWorkspaceDesk,
} from "./interaction-helpers.js";
import { humanTask, seedLibraryArtifact } from "./artifact-fixtures.js";
import { openLibrary } from "./application-helpers.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { httpFixtureClient } from "./http-fixture-client.js";

test("生产编译 CSS 覆盖自审回归项（划词浮窗、快速搜索、深色对比度、无 outline 冲突、SubjectSidebar、Dialog lightDismiss）", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".app")).toBeVisible();

  // 1. 确认全站加载的生产样式下没有任何按钮被 Tailwind .outline utility 意外加上 1px 常态轮廓
  const outlinedButtons = await page.evaluate(() =>
    Array.from(document.querySelectorAll("button")).filter((btn) => {
      if (btn === document.activeElement) return false;
      const s = getComputedStyle(btn);
      return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
    }).length,
  );
  expect(outlinedButtons).toBe(0);

  // 2. .reader-selection 挂在 document.body（.app 外部）时，亮暗模式均拥有有效背景与高对比度文字
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveCSS("color-scheme", colorScheme);
    const readerSelectionPaint = await page.evaluate(() => {
      const host = document.createElement("div");
      host.className = "reader-selection popover-surface";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "提问";
      host.appendChild(btn);
      document.body.appendChild(host);
      try {
        const s = getComputedStyle(host);
        const bs = getComputedStyle(btn);
        return {
          bg: s.backgroundColor,
          color: s.color,
          border: s.borderTopColor,
          btnColor: bs.color,
        };
      } finally {
        host.remove();
      }
    });
    expect(readerSelectionPaint.bg).not.toBe("rgba(0, 0, 0, 0)");
    expect(readerSelectionPaint.bg).not.toBe("transparent");
    expect(readerSelectionPaint.color).toBe(
      colorScheme === "light" ? "rgb(24, 24, 27)" : "rgb(244, 244, 245)",
    );
    expect(readerSelectionPaint.btnColor).not.toBe("rgb(0, 0, 0)");
  }

  // 3. 深色模式下 button.needs-input 背景保持深色 #101010，不退化为浅灰 #b3b3bc
  await page.emulateMedia({ colorScheme: "dark" });
  const needsInputPaint = await page.evaluate(() => {
    const app = document.querySelector(".app")!;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "needs-input";
    btn.textContent = "补充";
    app.appendChild(btn);
    try {
      const s = getComputedStyle(btn);
      return { bg: s.backgroundColor, color: s.color };
    } finally {
      btn.remove();
    }
  });
  expect(needsInputPaint.bg).toBe("rgb(16, 16, 16)");
  expect(needsInputPaint.color).toBe("rgb(244, 244, 245)");
  await page.emulateMedia({ colorScheme: "light" });

  // 4. SubjectSidebar 打开时，.inspector-header > .inspector-context 隐藏（display: none）
  await openExecutionPanel(page);
  await expect(page.locator(".subject-sidebar")).toBeVisible();
  await expect(
    page.locator(".subject-sidebar .inspector-header > .inspector-context"),
  ).toHaveCSS("display", "none");
  await page.getByRole("button", { name: "隐藏右侧栏" }).click();

  // 5. 快速搜索弹窗 .search-dialog[open] 为 flex column 布局
  await page.locator(".sidebar-search").click();
  const searchDialog = page.locator(".search-dialog[open]");
  await expect(searchDialog).toBeVisible();
  await expect(searchDialog).toHaveCSS("display", "flex");
  await expect(searchDialog).toHaveCSS("flex-direction", "column");
  await page.keyboard.press("Escape");
  await expect(searchDialog).toHaveCount(0);

  // 6. 文档划词工具栏 .selection-actions 按钮为 inline-flex（图标与文字同行）且 z-index > 106
  await openLibrary(page);
  await seedLibraryArtifact(page, "审核用样本文档", {
    kind: "document",
    markdown: "审核用样本正文，支持划词讨论与阅读提问。",
  });
  await page.getByText("审核用样本文档").first().click();
  await page.getByText("审核用样本正文，支持划词讨论与阅读提问。").first().waitFor();
  await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll("p, .document-body")).find(
      (n) => n.textContent?.includes("审核用样本正文"),
    );
    if (!el?.firstChild) throw new Error("document text node missing");
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });
  const selectionBar = page.locator(".selection-actions");
  await expect(selectionBar).toBeVisible();
  const selectionMetrics = await selectionBar.evaluate((el) => {
    const style = getComputedStyle(el);
    const firstBtn = el.querySelector("button")!;
    const btnStyle = getComputedStyle(firstBtn);
    return {
      zIndex: Number.parseInt(style.zIndex || "0", 10),
      btnDisplay: btnStyle.display,
      btnWhiteSpace: btnStyle.whiteSpace,
      btnHeight: firstBtn.getBoundingClientRect().height,
      dotBox: el.querySelector(".selection-color-dot")?.getBoundingClientRect() ?? null,
    };
  });
  expect(selectionMetrics.zIndex).toBeGreaterThan(106);
  expect(["flex", "inline-flex"]).toContain(selectionMetrics.btnDisplay);
  expect(selectionMetrics.btnWhiteSpace).toBe("nowrap");
  expect(selectionMetrics.btnHeight).toBeLessThanOrEqual(48);
  if (selectionMetrics.dotBox) {
    expect(Math.abs(selectionMetrics.dotBox.width - selectionMetrics.dotBox.height)).toBeLessThanOrEqual(1);
    expect(selectionMetrics.dotBox.width).toBeLessThanOrEqual(14);
  }

  // 7. 浏览器地址栏内层 input 保持透明无边框，不盖住外层圆角胶囊形成左右色块
  await openWorkspaceDesk(page);
  await page.getByRole("button", { name: "浏览器 1.0.0", exact: true }).click();
  const browserAddress = page.locator('.browser-toolbar form input[aria-label="网站地址"]');
  await expect(browserAddress).toBeVisible();
  const addressStyle = await browserAddress.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      bg: s.backgroundColor,
      borderTopWidth: s.borderTopWidth,
      paddingTop: s.paddingTop,
      outlineStyle: s.outlineStyle,
    };
  });
  expect(addressStyle.bg).toBe("rgba(0, 0, 0, 0)");
  expect(addressStyle.borderTopWidth).toBe("0px");
  expect(addressStyle.paddingTop).toBe("0px");
  expect(addressStyle.outlineStyle).toBe("none");
});

test("指针焦点抑制、三大内置应用单层顶栏融合、阅读边缘划词统一浮层与事项 Markdown 渲染", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".app")).toBeVisible();

  // A. 指针点选排序 <select> 后不残留亮框，仅键盘聚焦时显现
  await openLibrary(page);
  const sortSelect = page.getByLabel("内容排序", { exact: true });
  const sortPill = page.locator(".library-select-pill").first();
  await sortSelect.click();
  await sortSelect.selectOption("title");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.uiFocus))
    .toBe("pointer");
  const pointerPillOutline = await sortPill.evaluate(
    (el) => getComputedStyle(el).outlineStyle,
  );
  expect(pointerPillOutline).toBe("none");
  // Dismiss any native <select> popup (e.g. under Linux Xvfb) without sending
  // a synthetic keystroke so uiFocus stays "pointer" until Tab is pressed.
  await sortSelect.blur();
  await page.keyboard.press("Tab");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.uiFocus))
    .toBe("keyboard");

  // B. 事项详情长标题自动换行 + Markdown 完整渲染（不截断） + 编辑保存
  const longTaskTitle =
    "TEST 长标题验证事项：确保超长标题在详情面板中完整换行而不发生单行截断";
  await seedLibraryArtifact(
    page,
    longTaskTitle,
    humanTask("## 核心目标\n\n- 第一项要点\n- 第二项要点\n\n```ts\nconst ok = true;\n```"),
  );
  await navigateWorkspace(page, /^事项/);
  await page
    .getByRole("button", { name: `打开事项：${longTaskTitle}`, exact: true })
    .click();
  const titleHeading = page.locator(".task-detail-title");
  await expect(titleHeading).toBeVisible();
  const titleTag = await titleHeading.evaluate((el) => el.tagName);
  expect(titleTag).toBe("H2");
  const mdBody = page.locator(".task-detail-desc-markdown");
  await expect(mdBody.getByRole("heading", { name: "核心目标" })).toBeVisible();
  await expect(mdBody.getByRole("listitem")).toHaveCount(2);
  await expect(mdBody.locator("pre code")).toContainText("const ok = true;");
  await page.getByRole("button", { name: "编辑事项", exact: true }).click();
  await expect(page.locator("textarea.task-detail-desc-input")).toBeVisible();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(mdBody).toBeVisible();

  // C. 开启实验性应用后检查写作工作台单层顶栏融合与 RichMarkdownEditor 原生画布（无底栏 .status-bar / 无 Shadow DOM）
  await page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("group", { name: "用户菜单", exact: true })
    .getByRole("button", { name: "设置", exact: true })
    .click();
  const labSettings = page.getByRole("dialog", { name: "设置", exact: true });
  await labSettings.getByRole("button", { name: "高级", exact: true }).click();
  await labSettings.getByRole("switch", { name: "显示实验性应用" }).click();
  await labSettings.getByRole("button", { name: "关闭设置" }).click();

  await openWorkspaceDesk(page);
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "写作 1.0.0" })
    .click();
  await expect(page.locator(".topbar .writing-topbar-tools")).toBeVisible();
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
  await expect(page.locator(".topbar .toolbar-project-title")).toHaveCount(0);
  for (const label of ["在资料中打开", "在阅读模式中打开", "关联到项目"]) {
    await expect(
      page.locator(".topbar").getByRole("button", { name: label, exact: true }),
    ).toHaveCount(0);
  }
  await expect(page.locator(".writing-workspace .rich-markdown-prosemirror")).toBeVisible();
  await expect(page.locator(".writing-workspace .status-bar")).toHaveCount(0);
  const titleInput = page.locator(".writing-workspace .writing-title-input");
  const titleIdleStyles = await titleInput.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      backgroundColor: s.backgroundColor,
      borderTopWidth: s.borderTopWidth,
      borderLeftWidth: s.borderLeftWidth,
      borderRightWidth: s.borderRightWidth,
      borderRadius: s.borderRadius,
    };
  });
  expect(titleIdleStyles.backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(titleIdleStyles.borderTopWidth).toBe("0px");
  expect(titleIdleStyles.borderLeftWidth).toBe("0px");
  expect(titleIdleStyles.borderRightWidth).toBe("0px");
  expect(titleIdleStyles.borderRadius).toBe("0px");
  await titleInput.focus();
  const titleFocusStyles = await titleInput.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      outlineStyle: s.outlineStyle,
      boxShadow: s.boxShadow,
      backgroundColor: s.backgroundColor,
      borderTopWidth: s.borderTopWidth,
    };
  });
  expect(titleFocusStyles.outlineStyle).toBe("none");
  expect(titleFocusStyles.boxShadow).toBe("none");
  expect(titleFocusStyles.backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(titleFocusStyles.borderTopWidth).toBe("0px");
  const writingMainHeight = await page
    .locator(".writing-workspace .writing-main-layout")
    .evaluate((el) => el.getBoundingClientRect().height);
  expect(writingMainHeight).toBeGreaterThan(300);
  await expect(
    page
      .locator(".topbar .writing-topbar-tools")
      .getByRole("button", { name: "补全", exact: true }),
  ).toBeVisible();

  // C.1 写作弹窗（文稿 & 写作设置）Studio 样式与轻触/Esc 关闭验证
  await page
    .locator(".topbar .writing-topbar-tools")
    .getByRole("button", { name: "文稿", exact: true })
    .click();
  const libraryDialog = page.getByRole("dialog", { name: "文稿", exact: true });
  await expect(libraryDialog).toBeVisible();
  const libraryDialogAudit = await libraryDialog.evaluate((dlg) => {
    const heading = dlg.querySelector('[data-slot="dialog-title"]') as HTMLElement | null;
    const search = dlg.querySelector('input[type="search"]') as HTMLInputElement | null;
    const firstRow = dlg.querySelector(".writing-library-list li") as HTMLElement | null;
    const closeBtn = dlg.querySelector(
      'button[aria-label="关闭文稿目录"]',
    ) as HTMLButtonElement | null;
    const dlgRect = dlg.getBoundingClientRect();
    const searchVisible = Boolean(search && getComputedStyle(search).display !== "none");
    const searchRect = searchVisible ? search!.getBoundingClientRect() : null;
    return {
      open: (dlg as HTMLDialogElement).open,
      headingFontSize: heading ? getComputedStyle(heading).fontSize : null,
      searchVisible,
      searchOutlineStyle: searchVisible ? getComputedStyle(search!).outlineStyle : null,
      searchFitsDialog: searchRect ? searchRect.right <= dlgRect.right + 1 : true,
      firstRowBorderBottom: firstRow ? getComputedStyle(firstRow).borderBottomWidth : null,
      hasCloseBtn: Boolean(closeBtn),
    };
  });
  expect(libraryDialogAudit.open).toBe(true);
  expect(libraryDialogAudit.headingFontSize).toBe("15px");
  expect(libraryDialogAudit.hasCloseBtn).toBe(true);
  if (libraryDialogAudit.searchVisible) {
    expect(libraryDialogAudit.searchOutlineStyle).toBe("none");
    expect(libraryDialogAudit.searchFitsDialog).toBe(true);
  }
  if (libraryDialogAudit.firstRowBorderBottom !== null) {
    expect(libraryDialogAudit.firstRowBorderBottom).toBe("0px");
  }
  await libraryDialog.getByRole("button", { name: "关闭文稿目录", exact: true }).click();
  await expect(libraryDialog).toHaveCount(0);

  await page
    .locator(".topbar .writing-topbar-tools")
    .getByRole("button", { name: "写作设置", exact: true })
    .click();
  const settingsDialog = page.getByRole("dialog", { name: "写作设置", exact: true });
  await expect(settingsDialog).toBeVisible();
  const settingsDialogAudit = await settingsDialog.evaluate((dlg) => {
    const track = dlg.querySelector('[data-slot="switch"] > span') as HTMLElement | null;
    const rect = track?.getBoundingClientRect();
    return {
      open: (dlg as HTMLDialogElement).open,
      switchWidth: rect ? Math.round(rect.width) : 0,
      switchHeight: rect ? Math.round(rect.height) : 0,
    };
  });
  expect(settingsDialogAudit.open).toBe(true);
  expect(settingsDialogAudit.switchWidth).toBe(32);
  expect(settingsDialogAudit.switchHeight).toBe(20);
  await page.keyboard.press("Escape");
  await expect(settingsDialog).toHaveCount(0);

  // D. 认知图谱顶部极简无统计数字 + 画布顶部轻量化毛玻璃筛选与视图控制 HUD + 左图例右数字单行信息带
  await openWorkspaceDesk(page);
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "认知 1.0.0" })
    .click();
  await expect(page.locator(".topbar .cognition-hud-top.is-merged")).toBeVisible();
  await expect(page.locator(".topbar .cognition-stats-inline")).toHaveCount(0);
  await expect(page.locator(".topbar .cognition-version-tag")).toHaveCount(0);
  await expect(page.locator(".topbar .cognition-metrics")).toHaveCount(0);
  await expect(page.locator(".cognition-info-popover")).toHaveCount(0);
  await expect(
    page.locator(".topbar .cognition-hud-top .cognition-segmented"),
  ).toHaveCount(0);
  await expect(
    page.locator(".topbar .cognition-hud-top .cognition-session-select"),
  ).toHaveCount(0);
  await expect(
    page.locator(".cognition-hud-filter .cognition-segmented"),
  ).toBeVisible();
  await expect(page.locator(".cognition-hud-view")).toBeVisible();
  await expect(page.locator(".cognition-hud-meta-row .cognition-legend")).toBeVisible();
  const cogStyles = await page.evaluate(() => {
    const input = document.querySelector(".cognition-search-input")!;
    const filterCapsule = document.querySelector(".cognition-hud-filter")!;
    const viewCapsule = document.querySelector(".cognition-hud-view")!;
    const metaRow = document.querySelector(".cognition-hud-meta-row")!;
    const composer = document.querySelector(".composer-dock, .collapsed-composer-entry");
    const filterRect = filterCapsule.getBoundingClientRect();
    const viewRect = viewCapsule.getBoundingClientRect();
    const metaRect = metaRow.getBoundingClientRect();
    return {
      inputBorder: getComputedStyle(input).borderTopWidth,
      filterTop: filterRect.top,
      filterBottom: filterRect.bottom,
      filterHeight: filterRect.height,
      viewTop: viewRect.top,
      viewBottom: viewRect.bottom,
      viewHeight: viewRect.height,
      metaTop: metaRect.top,
      metaBorder: getComputedStyle(metaRow).borderTopWidth,
      metaBackground: getComputedStyle(metaRow).backgroundColor,
      filterBackdrop: getComputedStyle(filterCapsule).backdropFilter,
      viewBackdrop: getComputedStyle(viewCapsule).backdropFilter,
      composerTop: composer ? composer.getBoundingClientRect().top : null,
    };
  });
  expect(cogStyles.inputBorder).toBe("0px");
  expect(cogStyles.filterTop).toBeLessThan(160);
  expect(cogStyles.viewTop).toBeLessThan(160);
  expect(cogStyles.filterHeight).toBeLessThanOrEqual(30);
  expect(cogStyles.viewHeight).toBeLessThanOrEqual(30);
  expect(Math.abs(cogStyles.filterTop - cogStyles.viewTop)).toBeLessThan(4);
  expect(cogStyles.filterBackdrop).not.toBe("none");
  expect(cogStyles.viewBackdrop).not.toBe("none");
  expect(cogStyles.metaTop).toBeGreaterThanOrEqual(cogStyles.filterBottom);
  expect(cogStyles.metaBorder).toBe("0px");
  expect(cogStyles.metaBackground).toBe("rgba(0, 0, 0, 0)");
  if (cogStyles.composerTop !== null) {
    expect(cogStyles.filterBottom).toBeLessThan(cogStyles.composerTop);
    expect(cogStyles.viewBottom).toBeLessThan(cogStyles.composerTop);
  }

  // E. 阅读器单层顶栏 + 上传图标对齐资料 + 拖选边缘可靠弹出选文操作 + 内联批注弹窗
  await openLegacyReader(page);
  const library = page.getByRole("region", { name: "阅读书库" });
  const backLib = page.getByRole("button", { name: "全部读物", exact: true });
  await expect(library.or(backLib)).toBeVisible();
  if (await backLib.isVisible()) await backLib.click();
  await expect(library).toBeVisible();
  await expect(
    page.locator(".topbar .reader-library-header-merged"),
  ).toBeVisible();
  const importBtn = page.locator(".topbar .reader-import-btn");
  await expect(importBtn).toBeVisible();
  expect(await importBtn.innerText()).toBe("");
  const picker = page.waitForEvent("filechooser");
  await importBtn.click();
  await (await picker).setFiles({
    name: "TEST-边缘划词验证.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# 测试章节\n\n这里是一段测试边界拖选的正文内容。"),
  });
  await expect(page.locator(".topbar .reader-toolbar-merged")).toBeVisible();
  const readerText = page.locator(".reading-app:visible .reader-text");
  await expect(readerText).toContainText("测试边界拖选");
  const textRect = await readerText.evaluate((root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const idx = node.textContent?.indexOf("测试边界拖选") ?? -1;
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + 6);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        // Expand end slightly to parent element edge to verify boundary clamping
        range.setEnd(root, root.childNodes.length);
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return range.getBoundingClientRect();
      }
    }
    return null;
  });
  expect(textRect).toBeTruthy();
  const readerSel = page.getByRole("toolbar", { name: "阅读选文操作" });
  await expect(readerSel).toBeVisible();
  await readerSel.getByRole("button", { name: "批注选文", exact: true }).click();
  const inlinePopover = page.locator(".reader-note-popover[role='dialog']");
  await expect(inlinePopover).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await inlinePopover.getByLabel("批注内容", { exact: true }).fill("内联批注测试");
  await inlinePopover
    .getByRole("button", { name: "保存批注", exact: true })
    .click();
  await expect(inlinePopover).toHaveCount(0);
});

test("全局应用保持独立不挂在项目下、阅读与写作严格隔离并在资料显示来源、浏览器保留主题", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 6);
  const projectTitle = `TEST 所属项目-${suffix}`;
  const projectId = randomUUID();
  const projectDocTitle = `TEST 归属读物-${suffix}`;
  const deskDocTitle = `TEST 个人读物-${suffix}`;
  const plainDocTitle = `TEST 普通资料-${suffix}`;
  const writingDocTitle = `TEST 写作文稿-${suffix}`;

  await page.goto("/");
  const boot = (await (
    await page.request.get("/api/platform/bootstrap")
  ).json()) as {
    csrfToken: string;
  };
  const origin = new URL(page.url()).origin;
  const authHeaders = { Origin: origin, "X-Morphz-Token": boot.csrfToken };
  const client = await PlatformClient.connect(httpFixtureClient());
  const { deskId } = await client.ensurePersonalSpaces();
  await client.createProject(projectTitle, randomUUID(), projectId);

  const importBook = async (targetProjectId: string, title: string, md: string) => {
    const res = await page.request.post("/api/import/reading", {
      headers: {
        ...authHeaders,
        "X-Command-Id": randomUUID(),
        "X-Project-Id": targetProjectId,
        "X-Source-Path": encodeURIComponent(`${title}.md`),
      },
      data: Buffer.from(md, "utf8"),
    });
    expect(res.ok(), await res.text()).toBeTruthy();
  };

  await importBook(
    projectId,
    projectDocTitle,
    "# 归属项目正文\n\n测试在全局阅读器中打开项目归属读物。",
  );
  await importBook(
    deskId,
    deskDocTitle,
    "# 个人读物正文\n\n用于验证按项目筛选过滤。",
  );
  await client.createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId,
    title: plainDocTitle,
    markdown: "# 普通资料正文\n\n不应混入阅读书库与写作列表。",
  });

  // 1. 先进入某项目主页，确认此时确实位于项目上下文
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "项目", exact: true })
    .click();
  await page
    .getByRole("button", { name: `打开项目：${projectTitle}`, exact: true })
    .click();
  await expect(page.getByLabel(`${projectTitle}项目主页`)).toBeVisible();

  // 2. 默认关闭「实验室」开关时：Dock 默认不显示剧本工作室，「全部应用」隐藏阅读/写作/剧本工作室/终端/Code
  await openInput(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await expect(page.getByRole("button", { name: "打开活动监视器", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "打开阅读", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "打开写作", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "打开剧本工作室", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "打开Terminal", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "打开Code", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // 打开「设置 → 实验室」开启显示实验性应用，确认四个应用恢复并带有「实验版」标记
  await page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("group", { name: "用户菜单", exact: true })
    .getByRole("button", { name: "设置", exact: true })
    .click();
  const settingsDialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole("button", { name: "高级", exact: true }).click();
  await settingsDialog.getByRole("switch", { name: "显示实验性应用" }).click();
  await expect(
    settingsDialog.getByRole("switch", { name: "显示实验性应用" }),
  ).toBeChecked();
  await settingsDialog.getByRole("button", { name: "关闭设置" }).click();

  // 开启实验室后，在项目内从 Dock「全部应用」打开「写作」-> 独立进入全局写作，不得被挂到该项目下
  await openInput(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const appChooser = page.getByRole("group", { name: "选择应用", exact: true });
  await expect(appChooser.getByRole("button", { name: "打开写作", exact: true })).toContainText("实验版");
  await expect(appChooser.getByRole("button", { name: "打开剧本工作室", exact: true })).toContainText("实验版");
  await expect(appChooser.getByRole("button", { name: "打开Terminal", exact: true })).toContainText("实验版");
  await expect(appChooser.getByRole("button", { name: "打开Code", exact: true })).toContainText("实验版");
  await appChooser.getByRole("button", { name: "打开写作", exact: true }).click();
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
  await expect(page.locator(".topbar .toolbar-project-title")).toHaveCount(0);
  await expect(
    page.locator(".topbar").getByRole("button", { name: "项目操作", exact: true }),
  ).toHaveCount(0);

  // 打开旧版内置阅读器验证阅读书库隔离契约（不重新暴露启动器入口）
  await openLegacyReader(page);
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("阅读");
  await expect(page.locator(".topbar .toolbar-project-title")).toHaveCount(0);
  await expect(
    page.locator(".topbar").getByRole("button", { name: "项目操作", exact: true }),
  ).toHaveCount(0);

  // 3. 阅读书库仅列阅读器导入读物（不含普通资料），支持按项目筛选且打开后无项目前缀
  const backLib = page.getByRole("button", { name: "全部读物", exact: true });
  const projectFilter = page.getByLabel("按项目筛选读物", { exact: true });
  await expect(projectFilter.or(backLib)).toBeVisible();
  if (await backLib.isVisible()) await backLib.click();
  await expect(projectFilter).toBeVisible();
  await expect(
    page.getByRole("button", { name: `阅读：${projectDocTitle}`, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: `阅读：${deskDocTitle}`, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: `阅读：${plainDocTitle}`, exact: true }),
  ).toHaveCount(0);

  await projectFilter.selectOption(projectId);
  await expect(
    page.getByRole("button", { name: `阅读：${projectDocTitle}`, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: `阅读：${deskDocTitle}`, exact: true }),
  ).toHaveCount(0);

  await page
    .getByRole("button", { name: `阅读：${projectDocTitle}`, exact: true })
    .click();
  await expect(page.locator(".topbar .reader-toolbar-merged")).toBeVisible();
  await expect(page.locator(".topbar .toolbar-project-title")).toHaveCount(0);
  await expect(
    page.locator(".topbar").getByRole("button", { name: "项目操作", exact: true }),
  ).toHaveCount(0);

  // 4. 切换到「写作」：普通资料不混入文稿列表，在写作中新建并保存的文稿可见
  await openInput(page);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await page.getByRole("button", { name: "打开写作", exact: true }).click();
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
  await expect(page.locator(".topbar .toolbar-project-title")).toHaveCount(0);

  const newWritingBtn = page
    .locator(".topbar .writing-topbar-tools")
    .getByRole("button", { name: "新建文稿", exact: true });
  await expect(newWritingBtn).toBeVisible();
  const writingTitleInput = page.getByRole("textbox", {
    name: "文稿标题",
    exact: true,
  });
  const writingBodyEditor = page.getByRole("textbox", {
    name: "正文",
    exact: true,
  });
  await expect(writingTitleInput).not.toHaveValue(plainDocTitle);
  await expect(writingBodyEditor).not.toContainText("普通资料内容");

  await page
    .locator(".topbar .writing-topbar-tools")
    .getByRole("button", { name: "文稿", exact: true })
    .click();
  const writingLibDlg = page.getByRole("dialog", { name: "文稿", exact: true });
  await expect(writingLibDlg).toBeVisible();
  await expect(writingLibDlg).not.toContainText(plainDocTitle);

  await page.keyboard.press("Escape");
  await expect(writingLibDlg).toHaveCount(0);

  // 通过顶栏「新建」按钮新建并保存一篇写作文稿，验证写入 sourceAppId = 'morphz.writing'
  await newWritingBtn.click();
  await expect(writingTitleInput).toHaveValue("");
  await writingTitleInput.fill(writingDocTitle);
  await writingBodyEditor.click();
  await writingBodyEditor.fill("写作正文内容，用于验证资料页显示来自写作。");
  await expect(page.locator(".topbar .writing-topbar-tools")).toContainText("已保存");

  // 5. 返回「资料」，验证导入读物标注「来自阅读」，写作文稿标注「来自写作」，普通资料无此来源标签
  await openLibrary(page);
  const bookOpenBtn = page.getByRole("button", {
    name: `打开内容：${projectDocTitle}`,
    exact: true,
  });
  await expect(bookOpenBtn).toBeVisible();
  await expect(bookOpenBtn.locator(".library-source-badge")).toHaveText("来自阅读");

  const writingOpenBtn = page.getByRole("button", {
    name: `打开内容：${writingDocTitle}`,
    exact: true,
  });
  await expect(writingOpenBtn).toBeVisible();
  await expect(writingOpenBtn.locator(".library-source-badge")).toHaveText("来自写作");

  const plainOpenBtn = page.getByRole("button", {
    name: `打开内容：${plainDocTitle}`,
    exact: true,
  });
  await expect(plainOpenBtn).toBeVisible();
  await expect(plainOpenBtn.locator(".library-source-badge")).toHaveCount(0);

  // 6. 打开浏览器时保留应用主题（不卸载 backdrop / 不删 data-ambient-backdrop）
  await openWorkspaceDesk(page);
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  await page.getByRole("button", { name: "光影", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).toHaveAttribute("data-ambient-backdrop", "scenery");
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "浏览器 1.0.0" })
    .click();
  await expect(page.locator(".app.application-browser-workspace")).toBeVisible();
  await expect(page.locator(".app.application-browser-workspace")).toHaveAttribute(
    "data-ambient-backdrop",
    "scenery",
  );
  await expect(page.locator('[data-testid="cosmic-backdrop"]')).toBeVisible();
});
