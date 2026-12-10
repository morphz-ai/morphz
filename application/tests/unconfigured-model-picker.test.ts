import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";

const SCRATCH_SHOT_DIR = resolve("test-results", "unconfigured-model-picker");

test(
  "ComposerExecutionSettings displays 未配置模型 and guides setup across all unconfigured scenarios",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    mkdirSync(SCRATCH_SHOT_DIR, { recursive: true });
    const cache = mkdtempSync(join(tmpdir(), "morphz-unconfigured-model-"));
    let server: ViteDevServer | undefined;
    let browser: Browser | undefined;
    let failCatalogRead = false;
    let currentCatalog = {
      current: "",
      options: [] as Array<{
        id: string;
        label: string;
        physical_models?: string[];
        supported_reasoning_efforts?: string[];
      }>,
      reasoning: {
        current: null as string | null,
        levels: ["low", "medium", "high"],
      },
    };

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
          entries: [resolve("apps/web/src/ComposerExecutionSettings.tsx")],
          include: [
            "react",
            "react-dom",
            "react-dom/client",
            "react/jsx-runtime",
            "react/jsx-dev-runtime",
            "lucide-react",
          ],
        },
        plugins: [
          {
            name: "unconfigured-model-fixture",
            resolveId(id) {
              if (id === "/__unconfigured-model.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__unconfigured-model.tsx") {
                return transformWithOxc(
                  `
                  import React, { useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import { ComposerExecutionSettings } from "/src/ComposerExecutionSettings.tsx";
                  ${currentAppCSSImports()}
                  function Fixture() {
                    const [theme, setTheme] = useState("dark");
                    const [connected, setConnected] = useState(true);
                    const [model, setModel] = useState("");
                    const [reasoning, setReasoning] = useState(undefined);
                    const [actionLog, setActionLog] = useState("");
                    return (
                      <div
                        data-testid="fixture-app"
                        className="app"
                        data-appearance={theme}
                        data-color-theme="aurora"
                        style={{
                          minHeight: "100vh",
                          padding: 32,
                          display: "grid",
                          alignContent: "space-between",
                          gap: 16,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                          <button type="button" onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}>
                            切主题
                          </button>
                          <button type="button" onClick={() => setConnected((c) => !c)}>
                            切连接
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              window.dispatchEvent(new CustomEvent("morphz:models-changed"));
                            }}
                          >
                            刷新模型
                          </button>
                        </div>
                        <p data-testid="action-log">{actionLog}</p>
                        <div
                          className="composer-actions composer-action-bar"
                          style={{
                            padding: 12,
                            borderRadius: 12,
                            border: "1px solid var(--line)",
                            background: "var(--glass)",
                            display: "flex",
                            justifyContent: "flex-end",
                          }}
                        >
                          <div className="composer-action-trailing">
                            <ComposerExecutionSettings
                              sessionIdentity="test-csrf"
                              runtimeConnected={connected}
                              current=""
                              model={model}
                              reasoning={reasoning}
                              onModelChange={setModel}
                              onReasoningChange={setReasoning}
                              onConfigureModels={() => setActionLog("opened:models")}
                              onOpenConnection={() => setActionLog("opened:connection")}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  }
                  createRoot(document.getElementById("root")).render(<Fixture />);
                  `,
                  id.slice(1),
                );
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (req, res, next) => {
                const path = req.url?.split("?")[0];
                if (path === "/__unconfigured-model") {
                  res.setHeader("Content-Type", "text/html");
                  res.end(
                    await vite.transformIndexHtml(
                      req.url!,
                      '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__unconfigured-model.tsx"></script></body></html>',
                    ),
                  );
                  return;
                }
                if (path === "/api/models") {
                  res.setHeader("Content-Type", "application/json");
                  if (failCatalogRead) {
                    res.statusCode = 503;
                    res.end(
                      JSON.stringify({ message: "TEST 模型目录暂不可用" }),
                    );
                    return;
                  }
                  res.end(JSON.stringify(currentCatalog));
                  return;
                }
                next();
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
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");
      browser = await chromium.launch({
        headless: true,
        executablePath: executable || undefined,
      });
      const page = await browser.newPage({
        viewport: { width: 960, height: 700 },
      });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // Scenario 1: Connected runtime with 0 configured models
      await page.goto(`http://127.0.0.1:${address.port}/__unconfigured-model`);
      const summary = page.locator(".composer-settings-summary");
      await expect(summary).toHaveText("未配置模型");
      await expect(summary).toHaveAttribute("data-unconfigured", "true");
      await expect(page.locator(".composer-settings-effort")).toHaveCount(0);

      await page.locator(".composer-settings-trigger").click();
      await expect(page.locator(".model-picker-unconfigured")).toBeVisible();
      await expect(
        page.locator(".model-picker-unconfigured-title"),
      ).toContainText("尚未配置模型");
      await expect(
        page.getByRole("button", { name: "配置模型" }),
      ).toBeVisible();
      await expect(page.locator(".composer-settings-section")).toHaveCSS(
        "opacity",
        "1",
      );
      await page.screenshot({
        path: join(SCRATCH_SHOT_DIR, "unconfigured-model-dark.png"),
        animations: "disabled",
      });

      await page.getByRole("button", { name: "切主题" }).click();
      await expect(page.getByTestId("fixture-app")).toHaveAttribute(
        "data-appearance",
        "light",
      );
      // Reopen popover in light mode so screenshot shows both trigger & guidance card in light mode
      await page.locator(".composer-settings-trigger").click();
      await expect(page.locator(".model-picker-unconfigured")).toBeVisible();
      await expect(page.locator(".composer-settings-section")).toHaveCSS(
        "opacity",
        "1",
      );
      await page.screenshot({
        path: join(SCRATCH_SHOT_DIR, "unconfigured-model-light.png"),
        animations: "disabled",
      });

      await page.getByRole("button", { name: "配置模型" }).click();
      await expect(page.getByTestId("action-log")).toHaveText("opened:models");

      // Scenario 2: Options exist, but no default configured
      currentCatalog = {
        current: "",
        options: [
          {
            id: "deepseek-flash",
            label: "DeepSeek Flash",
            physical_models: ["deepseek-flash"],
            supported_reasoning_efforts: ["low", "medium", "high"],
          },
        ],
        reasoning: {
          current: null as string | null,
          levels: ["low", "medium", "high"],
        },
      };
      await page.getByRole("button", { name: "刷新模型" }).click();
      await expect(summary).toHaveText("未配置模型");
      await page.locator(".composer-settings-trigger").click();
      await expect(page.locator(".model-picker-default-hint")).toContainText(
        "尚未设置默认模型",
      );
      await page.getByLabel("本次输入模型").selectOption("deepseek-flash");
      await expect(summary).toHaveText("deepseek-flash");
      await expect(page.locator(".composer-settings-effort")).toHaveText(
        "默认",
      );

      // Reset explicit selection and test Scenario 3: Disconnected runtime
      await page.getByLabel("本次输入模型").selectOption("");
      await expect(summary).toHaveText("未配置模型");
      // No known default plus a failed catalog read is unknown, not empty.
      // Losing the connection must not hide that failure or enable a picker.
      failCatalogRead = true;
      await page.getByRole("button", { name: "刷新模型" }).click();
      await page.locator(".composer-settings-trigger").click();
      const catalogError = page.getByRole("alert").filter({
        hasText: "模型列表暂不可用。",
      });
      await expect(catalogError).toBeVisible();
      await page.getByRole("button", { name: "切连接" }).click();
      await page.locator(".composer-settings-trigger").click();
      await expect(catalogError).toBeVisible();
      await expect(page.getByLabel("本次输入模型")).toBeDisabled();
      await expect(page.getByLabel("本次输入推理强度")).toBeDisabled();
      await expect(page.locator(".model-picker-unconfigured")).toHaveCount(0);

      currentCatalog = {
        current: "",
        options: [],
        reasoning: {
          current: null as string | null,
          levels: ["low", "medium", "high"],
        },
      };
      failCatalogRead = false;
      await catalogError
        .getByRole("button", { name: "重试", exact: true })
        .click();
      await expect(summary).toHaveText("未配置模型");
      await expect(
        page.locator(".model-picker-unconfigured-title"),
      ).toContainText("尚未连接智能体");
      await page.getByRole("button", { name: "连接详情" }).click();
      await expect(page.getByTestId("action-log")).toHaveText(
        "opened:connection",
      );

      // Scenario 4: Reconnect and populate default model -> auto syncs real model name
      await page.getByRole("button", { name: "切连接" }).click();
      currentCatalog = {
        current: "deepseek-flash",
        options: [
          {
            id: "deepseek-flash",
            label: "DeepSeek Flash",
            physical_models: ["deepseek-flash"],
            supported_reasoning_efforts: ["low", "medium", "high"],
          },
        ],
        reasoning: { current: "medium", levels: ["low", "medium", "high"] },
      };
      await page.getByRole("button", { name: "刷新模型" }).click();
      await expect(summary).toHaveText("deepseek-flash");
      await expect(summary).not.toHaveAttribute("data-unconfigured", "true");
      await expect(page.locator(".composer-settings-effort")).toHaveText(
        "默认",
      );

      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close();
      await server?.close();
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
