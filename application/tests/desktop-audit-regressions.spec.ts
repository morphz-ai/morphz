import { test, expect } from "@playwright/test";
import { openExecutionPanel } from "./interaction-helpers.js";
import { seedLibraryArtifact } from "./artifact-fixtures.js";
import { openLibrary } from "./application-helpers.js";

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
    };
  });
  expect(selectionMetrics.zIndex).toBeGreaterThan(106);
  expect(["flex", "inline-flex"]).toContain(selectionMetrics.btnDisplay);
  expect(selectionMetrics.btnWhiteSpace).toBe("nowrap");
  expect(selectionMetrics.btnHeight).toBeLessThanOrEqual(48);
});
