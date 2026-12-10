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

const SCRATCH_SHOT_DIR = resolve("test-results", "cloud-login-and-connection");

test(
  "ProfileMenu opens direct CloudLoginDialog with '登录' label and ConnectionDetails dialog actions have >=8px spacing",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    mkdirSync(SCRATCH_SHOT_DIR, { recursive: true });
    const cache = mkdtempSync(join(tmpdir(), "morphz-login-conn-"));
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
            resolve("apps/web/src/ProfileMenu.tsx"),
            resolve("apps/web/src/CloudLoginDialog.tsx"),
            resolve("apps/web/src/ConnectionDetails.tsx"),
          ],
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
            name: "login-connection-fixture",
            resolveId(id) {
              if (id === "/__login-connection.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__login-connection.tsx") {
                return transformWithOxc(
                  `
                  import React, { useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import { ProfileMenu } from "/src/ProfileMenu.tsx";
                  import { CloudLoginDialog } from "/src/CloudLoginDialog.tsx";
                  import { ConnectionDetails } from "/src/ConnectionDetails.tsx";
                  ${currentAppCSSImports()}
                  const baseEdge = {
                    enabled: true,
                    state: "off",
                    nodeId: null,
                    targetId: null,
                    workspaceDir: "/Users/test/.morphz/workspace",
                    lockWorkspace: false,
                    credentialPath: null,
                    binaryPath: null,
                    holderPid: null,
                    holderOwner: null,
                    holderWorkspace: null,
                    error: null,
                  };
                  const initialCloudState = {
                    mode: "local",
                    lockedToArgs: false,
                    hasSession: false,
                    welcomeCompleted: true,
                    tourCompleted: true,
                    cloudApiOrigin: "https://morphz.cloud",
                    workspaceOrigin: "https://morphz.ai",
                    account: null,
                    accounts: [],
                    loginFlow: null,
                    edge: baseEdge,
                    error: null,
                  };
                  let currentCloud = structuredClone(initialCloudState);
                  const listeners = new Set();
                  const notify = (next) => {
                    currentCloud = next;
                    for (const fn of listeners) fn(next);
                  };
                  window.morphzDesktop = {
                    openExternal: async (url) => { window.__openedUrl = url; },
                    cloud: {
                      state: async () => currentCloud,
                      onState: (cb) => {
                        listeners.add(cb);
                        return () => listeners.delete(cb);
                      },
                      startLogin: async () => {
                        const next = {
                          ...currentCloud,
                          loginFlow: {
                            flowId: "flow-1",
                            authorizeUrl: "https://github.com/login/device",
                            userCode: "ABCD-1234",
                            expiresAt: new Date(Date.now() + 300000).toISOString(),
                          },
                        };
                        notify(next);
                        return next;
                      },
                      cancelLogin: async () => {
                        const next = { ...currentCloud, loginFlow: null };
                        notify(next);
                        return next;
                      },
                      redeemInvite: async (code) => {
                        window.__redeemedCode = code;
                        const next = {
                          ...currentCloud,
                          mode: "cloud",
                          hasSession: true,
                          activeAccountId: "acct-1",
                          account: {
                            githubId: 1,
                            githubLogin: "octocat",
                            workspaceAgentId: "acct-1",
                            inviteRequired: false,
                          },
                          loginFlow: null,
                        };
                        notify(next);
                        return next;
                      },
                    },
                  };
                  const mockClient = {
                    online: true,
                    error: "",
                    boot: {
                      runtime: { connected: false, configured: false, error: "", model: "" },
                      capabilities: { cloudWorkspaceProjection: false },
                    },
                    refresh: async () => true,
                    checkConnection: async () => ({
                      state: "not-configured",
                      modelState: "not-configured",
                      model: "",
                      endpoint: "",
                      configurable: true,
                      modelSettingsAvailable: true,
                      version: "unconfigured",
                      checkedAt: new Date().toISOString(),
                      message: "尚未连接智能体。连接后才能发送给智能体处理。",
                    }),
                    configureConnection: async () => {
                      throw new Error("not used in spacing test");
                    },
                  };
                  function Fixture() {
                    const [theme, setTheme] = useState("dark");
                    const [cloud, setCloud] = useState(currentCloud);
                    const [loginOpen, setLoginOpen] = useState(false);
                    const [connOpen, setConnOpen] = useState(false);
                    React.useEffect(() => window.morphzDesktop.cloud.onState(setCloud), []);
                    return (
                      <div
                        className="app"
                        data-testid="fixture-root"
                        data-color-mode={theme}
                        data-appearance={theme}
                        data-ambient-backdrop="scenery"
                        data-ambient-theme={theme}
                        style={{ width: "100vw", height: "100vh", display: "flex", alignItems: "flex-start", gap: 12, padding: 24 }}
                      >
                        <aside className="sidebar" style={{ width: 240, padding: 12 }}>
                          <ProfileMenu
                            name="我"
                            status="尚未连接智能体"
                            connected={false}
                            cloudActionKind={!cloud.hasSession ? "login" : "cloud"}
                            cloudLabel={!cloud.hasSession ? "登录" : "云端账号"}
                            onCloudWorkspace={() => setLoginOpen(true)}
                            onSettings={() => {}}
                          />
                        </aside>
                        <div style={{ display: "flex", gap: 8 }}>
                          <button type="button" onClick={() => setConnOpen(true)}>打开连接详情</button>
                          <button type="button" onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}>切换外观</button>
                          <button
                            type="button"
                            onClick={() =>
                              notify({
                                ...currentCloud,
                                hasSession: true,
                                activeAccountId: "acct-1",
                                loginFlow: null,
                                account: { githubId: 1, githubLogin: "octocat", workspaceAgentId: "acct-1", inviteRequired: true },
                              })
                            }
                          >
                            模拟待激活账号
                          </button>
                        </div>
                        {loginOpen && (
                          <CloudLoginDialog
                            open={loginOpen}
                            state={cloud}
                            onClose={() => setLoginOpen(false)}
                          />
                        )}
                        {connOpen && (
                          <ConnectionDetails
                            client={mockClient}
                            onClose={() => setConnOpen(false)}
                          />
                        )}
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
                if (req.url?.split("?")[0] !== "/__login-connection") return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__login-connection.tsx"></script></body></html>',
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
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");
      browser = await chromium.launch({
        headless: true,
        executablePath: executable || undefined,
      });
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        colorScheme: "dark",
      });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`http://127.0.0.1:${address.port}/__login-connection`);
      await page.getByRole("button", { name: "用户菜单" }).click();
      const loginItem = page
        .getByRole("group", { name: "用户菜单" })
        .getByRole("button", { name: "登录", exact: true });
      await expect(loginItem).toBeVisible();
      await loginItem.click();

      const loginDialog = page.getByRole("dialog", { name: "登录 Morphz" });
      await expect(loginDialog).toBeVisible();
      await page.screenshot({ path: join(SCRATCH_SHOT_DIR, "cloud-login-dialog-dark.png") });

      await loginDialog.getByRole("button", { name: "使用 GitHub 登录" }).click();
      await expect(loginDialog.getByText("ABCD-1234")).toBeVisible();
      await expect(loginDialog.getByRole("button", { name: "重新打开浏览器" })).toBeVisible();
      const codeActions = loginDialog.locator(".dialog-actions > button");
      const secondary = codeActions.nth(0);
      await expect(secondary).toHaveCSS("color", "rgb(244, 244, 245)");
      const codeLeft = (await codeActions.nth(0).boundingBox())!;
      const codeRight = (await codeActions.nth(1).boundingBox())!;
      assert.ok(
        codeRight.x - (codeLeft.x + codeLeft.width) >= 7.5,
        `expected >=8px gap between login flow buttons, got ${codeRight.x - (codeLeft.x + codeLeft.width)}`,
      );

      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === "切换外观",
        );
        btn?.click();
      });
      await expect(page.getByTestId("fixture-root")).toHaveAttribute("data-appearance", "light");
      // An appearance attribute can update before Chromium paints or
      // completes the button's color transition, especially in loaded CI.
      await expect(secondary, "expected dark ink on light dialog secondary button").toHaveCSS(
        "color",
        "rgb(24, 24, 27)",
      );
      await page.screenshot({ path: join(SCRATCH_SHOT_DIR, "cloud-login-dialog-light.png") });

      await loginDialog.getByRole("button", { name: "取消登录" }).click();
      await expect(loginDialog.getByRole("button", { name: "使用 GitHub 登录" })).toBeVisible();

      // Switch back dark for ConnectionDetails inspection.
      await loginDialog.getByRole("button", { name: "取消" }).click();
      await expect(loginDialog).toHaveCount(0);

      // Re-open login and test invite activation auto-close.
      await page.getByRole("button", { name: "用户菜单" }).click();
      await page
        .getByRole("group", { name: "用户菜单" })
        .getByRole("button", { name: "登录", exact: true })
        .click();
      await expect(loginDialog).toBeVisible();
      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === "模拟待激活账号",
        );
        btn?.click();
      });
      await expect(loginDialog.getByLabel("内测邀请码")).toBeVisible();
      await loginDialog.getByLabel("内测邀请码").fill("MZ-TEST-2026");
      await loginDialog.getByRole("button", { name: "激活并进入云端" }).click();
      await expect(loginDialog).toHaveCount(0);

      // Test ConnectionDetails action buttons spacing (>= 8px gap).
      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === "切换外观",
        );
        btn?.click();
      });
      await page.getByRole("button", { name: "打开连接详情" }).click();
      const connDialog = page.getByRole("dialog", { name: "连接详情" });
      await expect(connDialog).toBeVisible();
      await connDialog.getByRole("button", { name: "连接智能体" }).click();
      const cancelBtn = connDialog.getByRole("button", { name: "取消设置" });
      const submitBtn = connDialog.getByRole("button", { name: "验证并连接" });
      await expect(cancelBtn).toBeVisible();
      await expect(submitBtn).toBeVisible();

      const cancelBox = (await cancelBtn.boundingBox())!;
      const submitBox = (await submitBtn.boundingBox())!;
      const actionGap = submitBox.x - (cancelBox.x + cancelBox.width);
      assert.ok(
        actionGap >= 7.5,
        `expected >=8px gap between 取消设置 and 验证并连接, got ${actionGap}`,
      );
      await page.screenshot({ path: join(SCRATCH_SHOT_DIR, "connection-details-actions-dark.png") });

      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
