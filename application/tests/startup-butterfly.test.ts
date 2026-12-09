import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import { resourceMime } from "../packages/core/src/resource-policy.js";
import { isColdStartErrorCode } from "../apps/web/src/startup-preload.js";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";

test("resourceMime serves .webp wing textures with image/webp and isColdStartErrorCode covers transient wake errors", () => {
  assert.equal(resourceMime[".webp"], "image/webp");

  for (const coldCode of [
    "runtime_parking",
    "cloud_runtime_unavailable",
    "edge_runtime_sleeping",
    "runtime_not_ready",
    "workspace_unavailable",
    "runtime_response_lost",
    "startup_timeout",
  ]) {
    assert.equal(
      isColdStartErrorCode(coldCode),
      true,
      `expected ${coldCode} to trigger seamless cold-start auto-retry`,
    );
  }

  for (const nonColdCode of ["", "unauthorized", "forbidden", "invalid", undefined]) {
    assert.equal(isColdStartErrorCode(nonColdCode), false);
  }
});

function stageFixtureSource(): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { StartupButterflyStage } from "/src/StartupButterflyStage.tsx";
import { DesktopCloudMenu } from "/src/DesktopCloudMenu.tsx";
${currentAppCSSImports()}

window.morphzDesktop = {
  cloud: {
    state: async () => ({
      mode: "local",
      lockedToArgs: false,
      hasSession: true,
      cloudApiOrigin: "https://morphz.cloud",
      workspaceOrigin: "https://morphz.ai",
      account: {
        githubLogin: "shafreeck",
        githubId: 418483,
        inviteRequired: false,
        workspaceAgentId: "u-418483",
      },
      expiresAt: "2027-01-01T00:00:00.000Z",
      loginFlow: null,
      error: null,
      edge: {
        state: "off",
        enabled: true,
        workspaceDir: "/Users/test/.morphz/workspace",
        lockWorkspace: false,
        credentialPath: null,
        nodeId: null,
        holderPid: null,
        holderWorkspace: null,
        error: null,
      },
    }),
    onState: () => () => {},
  },
};

function Fixture() {
  const [mounted, setMounted] = useState(true);
  const [status, setStatus] = useState("正在加载工作空间…");
  const [mode, setMode] = useState("cloud");
  return (
    <div className="app" data-color-mode="dark" data-appearance="dark" style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", gap: 8, padding: 8 }}>
        <button type="button" onClick={() => setMounted((v) => !v)}>切换挂载</button>
        <button type="button" onClick={() => setStatus("正在唤醒云端工作空间，请稍候…")}>切换唤醒文案</button>
        <button type="button" onClick={() => setMode((m) => (m === "cloud" ? "local" : "cloud"))}>切换图标模式</button>
        <DesktopCloudMenu
          state={{
            mode,
            lockedToArgs: false,
            hasSession: true,
            cloudApiOrigin: "https://morphz.cloud",
            workspaceOrigin: "https://morphz.ai",
            account: { githubLogin: "shafreeck", githubId: 418483, inviteRequired: false, workspaceAgentId: "u-418483" },
            expiresAt: "2027-01-01T00:00:00.000Z",
            loginFlow: null,
            error: null,
            edge: {
              state: "off",
              enabled: true,
              workspaceDir: "/Users/test/.morphz/workspace",
              lockWorkspace: false,
              credentialPath: null,
              nodeId: null,
              holderPid: null,
              holderWorkspace: null,
              error: null,
            },
          }}
          onOpenSettings={() => {}}
          onHide={() => {}}
        />
      </div>
      <div className="primary-panel startup-primary-panel" style={{ flex: 1 }}>
        {mounted && <StartupButterflyStage statusText={status} />}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test(
  "StartupButterflyStage renders cleanly with fallback/reduced-motion safety and DesktopCloudMenu uses MinimalCloudIcon + Monitor",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-startup-butterfly-"));
    let server: ViteDevServer | undefined;
    let browser: Browser | undefined;
    try {
      server = await createServer({
        configFile: false,
        css: { postcss: mountedAppPostcss() },
        root: resolve("apps/web"),
        cacheDir: cache,
        logLevel: "error",
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: [
            {
              find: /^react$/,
              replacement: resolve("node_modules/react/index.js"),
            },
            {
              find: /^react\/jsx-runtime$/,
              replacement: resolve("node_modules/react/jsx-runtime.js"),
            },
            {
              find: /^react\/jsx-dev-runtime$/,
              replacement: resolve("node_modules/react/jsx-dev-runtime.js"),
            },
          ],
        },
        optimizeDeps: {
          entries: [
            resolve("apps/web/src/StartupButterflyStage.tsx"),
            resolve("apps/web/src/DesktopCloudMenu.tsx"),
          ],
          include: [
            "react",
            "react-dom",
            "react-dom/client",
            "react/jsx-runtime",
            "react/jsx-dev-runtime",
          ],
        },
        plugins: [
          {
            name: "startup-butterfly-fixture",
            resolveId(id) {
              if (id === "/__startup-butterfly.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__startup-butterfly.tsx") {
                return transformWithOxc(stageFixtureSource(), id.slice(1));
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (request, response, next) => {
                if (request.url !== "/__startup-butterfly") return next();
                response.setHeader("Content-Type", "text/html");
                response.end(
                  await vite.transformIndexHtml(
                    request.url,
                    '<!doctype html><html data-color-mode="dark" data-appearance="dark"><head><base href="/"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__startup-butterfly.tsx"></script></body></html>',
                  ),
                );
              });
            },
          },
          react(),
        ],
        server: {
          host: "127.0.0.1",
          port: 0,
          hmr: false,
          fs: { allow: [resolve("..")] },
        },
      });
      await server.listen();
      await server.environments.client!.transformRequest(
        "/__startup-butterfly.tsx",
      );
      await server.environments.client!.waitForRequestsIdle();
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");
      browser = await chromium.launch({
        headless: true,
        executablePath: executable || undefined,
      });

      const pageErrors: string[] = [];
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`http://127.0.0.1:${address.port}/__startup-butterfly`);
      const stage = page.locator(".startup-butterfly-stage");
      await expect(stage).toBeVisible();
      await expect(page.getByRole("status")).toContainText("正在加载工作空间…");

      // DesktopCloudMenu shows bespoke MinimalCloudIcon for cloud mode and Monitor for local mode
      const trigger = page.locator(".desktop-cloud-trigger");
      await expect(trigger.locator('svg[data-icon="minimal-cloud"]')).toHaveCount(1);
      await page.getByRole("button", { name: "切换图标模式" }).click();
      await expect(trigger.locator('svg[data-icon="minimal-cloud"]')).toHaveCount(0);
      await expect(trigger.locator("svg")).toHaveCount(1);

      // Update status caption cleanly (as during silent cold-start retry)
      await page.getByRole("button", { name: "切换唤醒文案" }).click();
      await expect(page.getByRole("status")).toContainText(
        "正在唤醒云端工作空间，请稍候…",
      );

      // Reduced motion switches cleanly to BrandMark fallback without errors
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(stage).toHaveAttribute("data-fallback", "true");
      await expect(stage.locator(".startup-butterfly-fallback .brand-mark")).toBeVisible();

      // Unmounts cleanly with zero uncaught errors
      await page.getByRole("button", { name: "切换挂载" }).click();
      await expect(stage).toHaveCount(0);
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
