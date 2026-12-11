import { expect } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

test.describe("移动端全新浏览与交互体验", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("单行顶栏、抽屉式主导航、底部浮窗、代码高亮与安全 HTML 预览", async ({
    page,
  }) => {
    const htmlCode = [
      "<!doctype html>",
      "<html lang=\"zh-CN\">",
      "  <head>",
      "    <meta charset=\"utf-8\" />",
      "    <title>移动端演示</title>",
      "    <style>",
      "      body {",
      "        margin: 0;",
      "        padding: 16px;",
      "        font-family: sans-serif;",
      "        background: #0f172a;",
      "        color: #f8fafc;",
      "      }",
      "      .card {",
      "        padding: 12px 16px;",
      "        border-radius: 12px;",
      "        border: 1px solid #334155;",
      "      }",
      "    </style>",
      "  </head>",
      "  <body>",
      "    <main class=\"card\">",
      "      <h1>Morphz Mobile Preview</h1>",
      "      <p id=\"status\">ready</p>",
      "    </main>",
      "    <script>",
      "      const status = document.getElementById('status');",
      "      if (status) status.textContent = 'rendered';",
      "    </script>",
      "  </body>",
      "</html>",
    ].join("\n");

    let fixtureScope = { projectId: "default", conversationId: "global" };
    const presentation = await mockPlatformConversation(page, () => ({
      inputs: [
        presentation.input(
          "mobile-input-1",
          "请生成一个移动端 HTML 示例",
          "2026-12-10T09:00:00Z",
        ),
      ],
      runtime: {
        ...disconnectedRuntime,
        configured: true,
        connected: true,
        model: "mobile-preview-model",
        error: "",
        deliveries: [
          {
            inputId: "mobile-input-1",
            state: "completed",
            error: null,
            retryable: false,
          },
        ],
        messages: [
          {
            id: "mobile-reply-1",
            publicationKey: "mobile-reply-key-1",
            ...fixtureScope,
            inputId: "mobile-input-1",
            rootId: "mobile-root-1",
            artifactId: null,
            kind: "reply",
            text: `下面是一个可直接预览与下载的示例：\n\n\`\`\`html\n${htmlCode}\n\`\`\`\n`,
            createdAt: "2026-12-10T09:00:05Z",
            streaming: false,
          },
        ],
      },
    }));
    fixtureScope = presentation.scope;

    await page.route("**/api/platform/bootstrap*", async (route) => {
      const response = await route.fetch();
      const bootstrap = await response.json();
      await route.fulfill({
        response,
        json: {
          ...bootstrap,
          capabilities: { ...bootstrap.capabilities, requestApprovalSettings: true },
        },
      });
    });
    await page.route("**/api/session-permissions*", (route) => {
      const url = new URL(route.request().url());
      return route.fulfill({
        json: {
          scope: {
            projectId: url.searchParams.get("projectId") ?? "default",
            conversationId: url.searchParams.get("conversationId") ?? "global",
            kind: "global",
          },
          runtimeSessionId: "sess-mobile-1",
          permissionMode: "request_approval",
          sandboxMode: "workspace-write",
          reviewer: "user",
          source: "runtime",
          canUpdate: true,
          readOnlyReason: null,
          fingerprint: "b".repeat(64),
          workspace: {
            targetId: "edge-mbp",
            targetName: "mbp-m4pro",
            workspaceRoot: "/Users/test/Codes/Morphz",
            ready: true,
            reason: null,
          },
          targets: [
            {
              id: "edge-mbp",
              name: "mbp-m4pro",
              kind: "edge_node",
              providerNodeId: "node-mbp",
              status: "online",
              workspaceRoot: "/Users/test/Codes/Morphz",
            },
            {
              id: "cloud-1",
              name: "Cloud Sandbox",
              kind: "cloud",
              status: "online",
              workspaceRoot: "/workspace",
            },
          ],
        },
      });
    });

    await page.goto("/");

    // 1. Single-row topbar + drawer closed by default + zero horizontal overflow
    const topbar = page.locator(".topbar");
    await expect(topbar).toBeVisible();
    const topbarBox = (await topbar.boundingBox())!;
    expect(topbarBox.height).toBeLessThanOrEqual(60);

    const sidebar = page.locator(".sidebar");
    await expect(sidebar).toBeHidden();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);

    // Open mobile drawer
    const menuTrigger = page.getByRole("button", {
      name: "打开导航菜单",
      exact: true,
    });
    await menuTrigger.tap();
    await expect(sidebar).toBeVisible();
    for (const label of ["对话", "事项", "内容库", "项目"]) {
      await expect(
        sidebar
          .getByRole("navigation", { name: "主导航" })
          .getByRole("button", {
            name: label === "事项" ? /^事项/ : label,
            exact: label !== "事项",
          }),
      ).toBeVisible();
    }
    await expect(sidebar.locator(".sidebar-bottom")).toBeVisible();
    await expect(
      sidebar
        .getByRole("button", { name: "用户菜单", exact: true })
        .filter({ visible: true }),
    ).toHaveCount(1);

    // Close drawer via scrim backdrop
    const backdrop = page.locator(".mobile-sidebar-backdrop");
    await expect(backdrop).toBeVisible();
    await backdrop.click({ position: { x: 350, y: 400 } });
    await expect(sidebar).toBeHidden();
    await expect(backdrop).toHaveCount(0);

    // Reopen drawer and navigate to 对话 -> auto closes drawer
    await menuTrigger.tap();
    await expect(sidebar).toBeVisible();
    await sidebar
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "对话", exact: true })
      .tap();
    await expect(sidebar).toBeHidden();

    // 2. Composer declutter + floating Bottom Sheet + non-stacking nested menu
    const targetTrigger = page.getByRole("button", {
      name: "默认执行节点",
      exact: true,
    });
    await expect(targetTrigger).toBeVisible();
    await expect(targetTrigger.locator(".composer-target-value")).toBeHidden();
    expect(
      await page
        .locator(".composer-action-bar")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);

    await targetTrigger.tap();
    const targetSheet = page.getByRole("menu", {
      name: "执行节点选项",
      exact: true,
    });
    await expect(targetSheet).toBeVisible();
    await expect(targetSheet).toHaveAttribute("data-mobile-sheet", "true");
    const targetSheetBox = (await targetSheet.boundingBox())!;
    expect(targetSheetBox.x).toBeGreaterThanOrEqual(7);
    expect(targetSheetBox.x + targetSheetBox.width).toBeLessThanOrEqual(383);
    expect(targetSheetBox.y + targetSheetBox.height).toBeGreaterThanOrEqual(
      780,
    );
    await page.keyboard.press("Escape");
    await expect(targetSheet).toBeHidden();

    await page.getByRole("button", { name: "执行设置", exact: true }).tap();
    const settingsSheet = page.getByRole("group", {
      name: "执行设置",
      exact: true,
    });
    await expect(settingsSheet).toBeVisible();
    await expect(settingsSheet).toHaveAttribute("data-mobile-sheet", "true");

    await settingsSheet
      .getByLabel("审批方式", { exact: true })
      .tap();
    const nestedApprovalMenu = page.getByRole("menu", {
      name: "审批方式选项",
      exact: true,
    });
    await expect(nestedApprovalMenu).toBeVisible();
    expect(
      await nestedApprovalMenu.getAttribute("data-mobile-sheet"),
    ).toBeNull();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(settingsSheet).toBeHidden();

    // 3. Full-width AI reply, lossless code highlighting, footer copy & sandboxed HTML Preview
    const reply = page.locator(".conversation .agent-reply").first();
    await expect(reply).toBeVisible();
    const replyBox = (await reply.boundingBox())!;
    expect(replyBox.width).toBeGreaterThanOrEqual(340);

    const codeBlock = reply.locator(".markdown-code-block").first();
    await expect(codeBlock).toBeVisible();
    expect(await codeBlock.locator("pre code [class^='tok-']").count()).toBeGreaterThan(
      10,
    );
    expect(await codeBlock.locator("pre").textContent()).toBe(htmlCode + "\n");

    await expect(
      codeBlock.getByRole("button", { name: "预览", exact: true }),
    ).toBeVisible();
    await expect(
      codeBlock.getByRole("button", { name: "下载 HTML 文件", exact: true }),
    ).toBeVisible();
    await expect(
      codeBlock.getByRole("button", { name: "复制", exact: true }),
    ).toBeVisible();
    await expect(codeBlock.locator(".markdown-code-footer-copy")).toBeVisible();
    await expect(
      codeBlock.getByRole("button", { name: "运行预览", exact: true }),
    ).toBeVisible();

    await codeBlock.getByRole("button", { name: "预览", exact: true }).tap();
    const previewDialog = page.getByRole("dialog", {
      name: "移动端演示",
      exact: true,
    });
    await expect(previewDialog).toBeVisible();
    const iframe = previewDialog.locator("iframe.html-preview-frame");
    await expect(iframe).toBeVisible();
    const sandbox = (await iframe.getAttribute("sandbox")) ?? "";
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).not.toContain("allow-same-origin");
    await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect(iframe.contentFrame().locator("#status")).toHaveText("rendered");
    const initialFrame = await iframe.getAttribute("src");
    await previewDialog.getByRole("button", { name: "重新运行", exact: true }).tap();
    await expect(iframe).not.toHaveAttribute("src", initialFrame!);
    await expect(iframe.contentFrame().locator("#status")).toHaveText("rendered");
    const previewResponse = await page.request.get("/html-preview-frame.html");
    expect(previewResponse.ok()).toBe(true);
    const previewPolicy = previewResponse.headers()["content-security-policy"]!;
    expect(previewPolicy).toContain("sandbox allow-scripts");
    expect(previewPolicy).toContain("connect-src 'none'");
    expect(previewPolicy).toContain("frame-src 'none'");
    expect(previewPolicy).toContain("form-action 'none'");
    expect(previewPolicy).not.toContain("allow-same-origin");
    expect(await iframe.contentFrame().locator("body").evaluate(() => ({
      origin: globalThis.origin,
      hasParentDocument: window.frameElement !== null,
      desktop: typeof window.morphzDesktop,
    }))).toEqual({ origin: "null", hasParentDocument: false, desktop: "undefined" });
    await previewDialog
      .getByRole("button", { name: "关闭", exact: true })
      .tap();
    await expect(previewDialog).toBeHidden();
  });

  for (const mode of ["light", "dark"] as const) {
    test(`${mode} 模式下开屏蝴蝶动画跟随主题融色，并完整提供 PWA standalone 清单与图标`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: mode });

      let releaseBootstrap!: () => void;
      const bootstrapGate = new Promise<void>((resolve) => {
        releaseBootstrap = resolve;
      });
      let intercepted = false;
      await page.route("**/api/platform/bootstrap*", async (route) => {
        if (!intercepted) {
          intercepted = true;
          await bootstrapGate;
        }
        await route.continue();
      });

      await page.goto("/", { waitUntil: "domcontentloaded" });

      const splashOverlay = page.locator(".startup-splash-overlay");
      await expect(splashOverlay).toBeVisible();

      const splashState = await page.evaluate(() => {
        const overlay = document.querySelector(".startup-splash-overlay");
        const rect = overlay?.getBoundingClientRect();
        const manifestLink = document.querySelector<HTMLLinkElement>(
          'link[rel="manifest"]',
        );
        const touchIconLink = document.querySelector<HTMLLinkElement>(
          'link[rel="apple-touch-icon"]',
        );
        const scrim = document.querySelector(".startup-butterfly-scrim");
        return {
          startupPaint: document.documentElement.dataset.startupPaint ?? null,
          splashTheme: document.documentElement.dataset.splashTheme ?? null,
          overlayTheme: overlay?.getAttribute("data-theme") ?? null,
          metaColorScheme:
            document
              .querySelector('meta[name="color-scheme"]')
              ?.getAttribute("content") ?? null,
          computedColorScheme: getComputedStyle(document.documentElement)
            .colorScheme,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          overlayMinHeight: overlay ? getComputedStyle(overlay).minHeight : null,
          overlayBg: overlay ? getComputedStyle(overlay).backgroundColor : null,
          stageMode:
            document
              .querySelector(".startup-butterfly-stage")
              ?.getAttribute("data-mode") ?? null,
          scrimBgImage: scrim ? getComputedStyle(scrim).backgroundImage : "",
          manifestHref: manifestLink?.getAttribute("href") ?? null,
          touchIconHref: touchIconLink?.getAttribute("href") ?? null,
        };
      });

      const expectedRgb =
        mode === "dark" ? "rgb(0, 0, 0)" : "rgb(243, 246, 250)";
      expect(splashState.startupPaint).toBe("splash");
      expect(splashState.splashTheme).toBe(mode);
      expect(splashState.overlayTheme).toBe(mode);
      expect(splashState.metaColorScheme).toBe(mode);
      expect(splashState.computedColorScheme).toContain(mode);
      expect(splashState.width).toBeGreaterThanOrEqual(389);
      expect(splashState.height).toBeGreaterThanOrEqual(843);
      expect(splashState.overlayMinHeight).toBe("0px");
      expect(splashState.overlayBg).toBe(expectedRgb);
      expect(splashState.stageMode).toBe("3d");
      expect(splashState.scrimBgImage).toContain(
        `linear-gradient(${expectedRgb} 0px`,
      );
      expect(splashState.scrimBgImage).toContain(
        mode === "dark" ? "116px)" : "84px)",
      );
      expect(splashState.scrimBgImage).toMatch(/linear-gradient\((?:0deg|to top)/);
      expect(splashState.scrimBgImage).toContain(
        mode === "dark" ? "144px)" : "168px)",
      );
      expect(splashState.scrimBgImage).toContain("radial-gradient(");
      expect(splashState.manifestHref).toBe("/assets/pwa/manifest-v1.webmanifest");
      expect(splashState.touchIconHref).toBe("/assets/pwa/apple-touch-icon.png");

      await page.setViewportSize({ width: 1440, height: 860 });
      const desktopScrimBgImage = await page.evaluate(() => {
        const scrim = document.querySelector(".startup-butterfly-scrim");
        return scrim ? getComputedStyle(scrim).backgroundImage : "";
      });
      expect(desktopScrimBgImage).not.toContain("linear-gradient(");
      expect(desktopScrimBgImage).toContain("radial-gradient(");
      await page.setViewportSize({ width: 390, height: 844 });

      const manifestResponse = await page.request.get(
        "/assets/pwa/manifest-v1.webmanifest",
      );
      expect(manifestResponse.status()).toBe(200);
      const manifestJson = (await manifestResponse.json()) as {
        display?: string;
        start_url?: string;
        icons?: Array<{ src?: string; sizes?: string }>;
      };
      expect(manifestJson.display).toBe("standalone");
      expect(manifestJson.start_url).toBe("/app/");
      expect(manifestJson.icons?.length).toBeGreaterThanOrEqual(2);

      const touchIconResponse = await page.request.get(
        "/assets/pwa/apple-touch-icon.png",
      );
      expect(touchIconResponse.status()).toBe(200);
      expect(touchIconResponse.headers()["content-type"]).toContain("image/png");

      releaseBootstrap();
      await expect(splashOverlay).toHaveCount(0, { timeout: 10000 });
      await expect(page.locator(".topbar")).toBeVisible();

      await expect
        .poll(() =>
          page.evaluate(() => ({
            startupPaint: document.documentElement.dataset.startupPaint ?? null,
            splashTheme: document.documentElement.dataset.splashTheme ?? null,
            metaColorScheme:
              document
                .querySelector('meta[name="color-scheme"]')
                ?.getAttribute("content") ?? null,
          })),
        )
        .toEqual({
          startupPaint: null,
          splashTheme: null,
          metaColorScheme: mode,
        });
    });
  }
});
