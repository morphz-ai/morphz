import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import { interfacePreferences } from "../apps/web/src/interface-preferences.js";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";

test("interfacePreferences sanitizes activityListCompact while preserving default expanded state", () => {
  assert.equal(interfacePreferences({}).activityListCompact, undefined);
  assert.equal(
    interfacePreferences({ activityListCompact: true }).activityListCompact,
    true,
  );
  assert.equal(
    interfacePreferences({ activityListCompact: false }).activityListCompact,
    false,
  );
  assert.equal(
    interfacePreferences({ activityListCompact: "yes" }).activityListCompact,
    undefined,
  );
});

function sidebarCompactFixtureSource(): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ExecutionSidebar } from "/src/ExecutionSidebar.tsx";
${currentAppCSSImports()}

const now = new Date();
const older = new Date(now.getTime() - 48 * 3600 * 1000);
const stampNow = now.toISOString();
const stampOlder = older.toISOString();

const client = {
  online: true,
  contentCatalog: [],
  boot: {
    csrfToken: "csrf-test",
    outputs: [],
    scriptOutputs: [],
    capabilities: { directedInput: true },
    workspace: {
      projects: [{ id: "p1", title: "测试项目", deletedAt: null }],
      conversations: [{ id: "c1", projectId: "p1", title: "对话" }],
      inputs: [],
    },
    runtime: {
      configured: true,
      connected: true,
      deliveries: [],
      attention: { available: true, approvals: [] },
      activity: {
        available: true,
        truncated: false,
        threads: [
          {
            id: "active-t1",
            kind: "execution",
            projectId: "p1",
            conversationId: "c1",
            inputId: "in-1",
            rootId: "root-1",
            sessionId: "s1",
            title: "正在运行的任务",
            phase: "running",
            summary: "正在核对数据",
            lifecycle: "open",
            controlState: "active",
            revision: 1,
            updatedAt: stampNow,
            executionModel: "gpt-6.3-astra",
            executionTarget: { id: "target-default", kind: "in_process_local", name: "Local" },
          },
          {
            id: "today-t1",
            kind: "execution",
            projectId: "p1",
            conversationId: "c1",
            inputId: "in-2",
            rootId: "root-2",
            sessionId: "s1",
            title: "打开宣传片所在目录",
            phase: "settled",
            lifecycle: "completed",
            controlState: "active",
            revision: 1,
            updatedAt: stampNow,
            executionModel: "gpt-6.3-astra",
            executionTarget: { id: "target-default", kind: "in_process_local", name: "Local" },
          },
          {
            id: "older-t1",
            kind: "execution",
            projectId: "p1",
            conversationId: "c1",
            inputId: "in-3",
            rootId: "root-3",
            sessionId: "s1",
            title: "更早的构建任务",
            phase: "settled",
            lifecycle: "completed",
            controlState: "active",
            revision: 1,
            updatedAt: stampOlder,
            executionModel: "gpt-6.2-sol",
            executionTarget: { id: "target-node-mac", kind: "edge_node", name: "MacBook Pro" },
          },
        ],
      },
    },
  },
};

function Fixture() {
  const [compact, setCompact] = useState(false);
  return (
    <div className="app workspace" data-color-mode="dark" data-appearance="dark" style={{ width: 380, minHeight: "100vh", padding: 12 }}>
      <ExecutionSidebar
        embedded
        client={client}
        scope={{ projectId: "p1", conversationId: "c1", artifactId: null }}
        layout={{ open: true, width: 360 }}
        compactRecent={compact}
        onToggleCompactRecent={() => setCompact((v) => !v)}
        onResize={() => {}}
        onClose={() => {}}
        onSelect={() => {}}
        onOpen={() => {}}
      />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test(
  "ExecutionSidebar Today group toggles compact view hiding model & target on recent items while keeping active items detailed",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-sidebar-compact-ui-"));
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
            { find: /^react$/, replacement: resolve("node_modules/react/index.js") },
            { find: /^react\/jsx-runtime$/, replacement: resolve("node_modules/react/jsx-runtime.js") },
            { find: /^react\/jsx-dev-runtime$/, replacement: resolve("node_modules/react/jsx-dev-runtime.js") },
          ],
        },
        optimizeDeps: {
          entries: [resolve("apps/web/src/ExecutionSidebar.tsx")],
          include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
        },
        plugins: [
          {
            name: "sidebar-compact-fixture",
            resolveId(id) {
              if (id === "/__sidebar-compact-fixture.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__sidebar-compact-fixture.tsx") {
                return transformWithOxc(sidebarCompactFixtureSource(), id.slice(1));
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (request, response, next) => {
                if (request.url !== "/__sidebar-compact-fixture") return next();
                response.setHeader("Content-Type", "text/html");
                response.end(
                  await vite.transformIndexHtml(
                    request.url,
                    '<!doctype html><html data-color-mode="dark" data-appearance="dark"><head><base href="/"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__sidebar-compact-fixture.tsx"></script></body></html>',
                  ),
                );
              });
            },
          },
          react(),
        ],
        server: { host: "127.0.0.1", port: 0, hmr: false, fs: { allow: [resolve("..")] } },
      });
      await server.listen();
      await server.environments.client!.transformRequest("/__sidebar-compact-fixture.tsx");
      await server.environments.client!.waitForRequestsIdle();
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");

      browser = await chromium.launch({ headless: true, executablePath: executable || undefined });
      const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
      await page.goto(`http://127.0.0.1:${address.port}/__sidebar-compact-fixture`);

      const activeRow = page.locator('[data-thread-id="active-t1"]');
      const todayRow = page.locator('[data-thread-id="today-t1"]');
      const olderRow = page.locator('[data-thread-id="older-t1"]');

      await expect(todayRow.locator(".execution-activity-meta")).toBeVisible();
      await expect(todayRow.locator(".execution-activity-target")).toBeVisible();
      await expect(todayRow.locator(".execution-activity-compact-time")).toHaveCount(0);
      await expect(olderRow.locator(".execution-activity-target")).toBeVisible();
      await expect(olderRow.locator(".execution-activity-compact-time")).toHaveCount(0);

      const compactBtn = page.getByRole("button", { name: "精简显示" });
      await expect(compactBtn).toBeVisible();
      await expect(compactBtn).toHaveText("");
      await expect(compactBtn).toHaveAttribute("aria-pressed", "false");
      await compactBtn.click();

      const expandBtn = page.getByRole("button", { name: "展开详细信息" });
      await expect(expandBtn).toHaveText("");
      await expect(expandBtn).toHaveAttribute("aria-pressed", "true");

      // Active row stays full detail
      await expect(activeRow.locator(".execution-activity-meta")).toBeVisible();
      await expect(activeRow.locator(".execution-activity-target")).toBeVisible();
      await expect(activeRow.locator(".execution-activity-compact-time")).toHaveCount(0);
      await expect(activeRow).not.toHaveAttribute("data-compact", "true");

      // Recent rows hide model & execution target lines while preserving compact timestamp
      await expect(todayRow).toHaveAttribute("data-compact", "true");
      await expect(todayRow.locator(".execution-activity-meta")).toHaveCount(0);
      await expect(todayRow.locator(".execution-activity-target")).toHaveCount(0);
      await expect(todayRow.locator(".execution-activity-compact-time")).toBeVisible();
      await expect(todayRow.locator(".execution-activity-compact-time")).toHaveText(/\d{1,2}:\d{2}/);
      await expect(olderRow).toHaveAttribute("data-compact", "true");
      await expect(olderRow.locator(".execution-activity-meta")).toHaveCount(0);
      await expect(olderRow.locator(".execution-activity-target")).toHaveCount(0);
      await expect(olderRow.locator(".execution-activity-compact-time")).toBeVisible();
      await expect(olderRow.locator(".execution-activity-compact-time")).toHaveText(/\d{1,2}:\d{2}/);

      // Toggle back to expanded
      await expandBtn.click();
      await expect(todayRow).not.toHaveAttribute("data-compact", "true");
      await expect(todayRow.locator(".execution-activity-meta")).toBeVisible();
      await expect(todayRow.locator(".execution-activity-target")).toBeVisible();
      await expect(todayRow.locator(".execution-activity-compact-time")).toHaveCount(0);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
