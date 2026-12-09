import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import {
  DESKTOP_CLOUD_ENTRY_CHANGE_EVENT,
  DESKTOP_CLOUD_ENTRY_STORAGE_KEY,
  readShowDesktopCloudEntry,
  writeShowDesktopCloudEntry,
} from "../apps/web/src/desktop-cloud-entry.js";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";

test("App.tsx removes duplicate onHome from profileMenu while retaining top-left .sidebar-home-link", () => {
  const source = readFileSync(resolve("apps/web/src/App.tsx"), "utf8");
  const profileMenuMatch =
    /const profileMenu = \{[\s\S]*?\n  \};/u.exec(source);
  assert.ok(profileMenuMatch, "expected profileMenu definition in App.tsx");
  assert.ok(
    !profileMenuMatch[0].includes("onHome"),
    "Web App profileMenu must not pass duplicate onHome entry",
  );
  assert.ok(
    source.includes('className="icon-button sidebar-home-link"'),
    "top-left .sidebar-home-link must remain present",
  );
  assert.ok(
    source.includes("<DesktopCloudMenu"),
    "top-left .sidebar-tools must render DesktopCloudMenu when not on website home",
  );
});

test("desktop-cloud-entry helpers default to true, persist updates, and dispatch sync event", () => {
  const store = new Map<string, string>();
  const events: Array<{ type: string; detail: unknown }> = [];
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    },
    dispatchEvent: (event: { type: string; detail?: unknown }) => {
      events.push({ type: event.type, detail: event.detail });
      return true;
    },
  };
  try {
    assert.equal(readShowDesktopCloudEntry(), true);

    writeShowDesktopCloudEntry(false);
    assert.equal(store.get(DESKTOP_CLOUD_ENTRY_STORAGE_KEY), "false");
    assert.equal(readShowDesktopCloudEntry(), false);

    writeShowDesktopCloudEntry(true);
    assert.equal(store.get(DESKTOP_CLOUD_ENTRY_STORAGE_KEY), "true");
    assert.equal(readShowDesktopCloudEntry(), true);

    assert.deepEqual(events, [
      { type: DESKTOP_CLOUD_ENTRY_CHANGE_EVENT, detail: false },
      { type: DESKTOP_CLOUD_ENTRY_CHANGE_EVENT, detail: true },
    ]);
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = originalWindow;
    }
  }
});

function fixtureSource(): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { DesktopCloudMenu } from "/src/DesktopCloudMenu.tsx";
import { CloudWorkspaceSettings } from "/src/CloudWorkspaceSettings.tsx";
import { ProfileMenu } from "/src/ProfileMenu.tsx";
import { useShowDesktopCloudEntry } from "/src/desktop-cloud-entry.ts";
${currentAppCSSImports()}

const calls = [];
let currentState = {
  mode: "local",
  lockedToArgs: false,
  hasSession: false,
  cloudApiOrigin: "https://morphz.cloud",
  workspaceOrigin: "https://morphz.ai",
  account: null,
  expiresAt: null,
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
};

const listeners = new Set();
function pushState(next) {
  currentState = next;
  for (const fn of listeners) fn(currentState);
}

window.morphzDesktop = {
  openExternal: async (href) => {
    calls.push(["openExternal", href]);
  },
  cloud: {
    state: async () => currentState,
    refreshState: async () => currentState,
    startLogin: async () => {
      calls.push(["startLogin"]);
      const next = {
        ...currentState,
        loginFlow: {
          authorizeUrl: "https://morphz.cloud/oauth",
          userCode: "CODE-1234",
        },
      };
      pushState(next);
      return next;
    },
    cancelLogin: async () => {
      calls.push(["cancelLogin"]);
      const next = { ...currentState, loginFlow: null };
      pushState(next);
      return next;
    },
    redeemInvite: async () => currentState,
    logout: async () => currentState,
    switchMode: async (mode) => {
      calls.push(["switchMode", mode]);
      const next = { ...currentState, mode };
      pushState(next);
      return next;
    },
    setEdgeEnabled: async () => currentState,
    chooseEdgeWorkspace: async () => currentState,
    setEdgeLockWorkspace: async () => currentState,
    takeOverEdge: async () => currentState,
    listEdgeNodes: async () => ({ nodes: [], nextCursor: null, sandboxNodeId: null }),
    getSandboxStatus: async () => ({ available: true, enabled: false, running: false }),
    sandboxAction: async () => ({ available: true, enabled: false, running: false }),
    createEdgePairing: async () => ({}),
    renameEdgeNode: async () => ({ nodeId: "n1", name: "n1" }),
    revokeEdgeNode: async () => currentState,
    listEdgeLocalLeases: async () => [],
    revokeEdgeLocalLease: async () => [],
    onState: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  },
};

let openedSettingsCount = 0;

window.__desktopCloudTest = {
  calls,
  setState: pushState,
  openedSettingsCount: () => openedSettingsCount,
};

function Fixture() {
  const [cloudState, setCloudState] = React.useState(currentState);
  const [showEntry, setShowEntry] = useShowDesktopCloudEntry();
  React.useEffect(() => window.morphzDesktop.cloud.onState(setCloudState), []);
  return (
    <div
      className="app"
      data-color-mode="dark"
      data-appearance="dark"
      style={{ minHeight: "100vh", padding: 20 }}
    >
      <div className="sidebar-tools" data-testid="sidebar-tools">
        {showEntry && (
          <DesktopCloudMenu
            state={cloudState}
            onOpenSettings={() => {
              openedSettingsCount += 1;
              calls.push(["openSettings"]);
            }}
            onHide={() => setShowEntry(false)}
          />
        )}
      </div>
      <div className="settings-content" style={{ maxWidth: 680, marginTop: 24 }}>
        <CloudWorkspaceSettings />
      </div>
      <div data-testid="web-profile-menu" style={{ marginTop: 24, width: 220 }}>
        <ProfileMenu
          name="测试用户"
          status="智能体已连接"
          connected={true}
          onSettings={() => {}}
          onLogout={() => {}}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test(
  "DesktopCloudMenu supports direct login, local/cloud switching, topbar hide/restore sync, and ProfileMenu omits home item",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-desktop-cloud-entry-"));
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
            resolve("apps/web/src/DesktopCloudMenu.tsx"),
            resolve("apps/web/src/CloudWorkspaceSettings.tsx"),
            resolve("apps/web/src/ProfileMenu.tsx"),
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
            name: "desktop-cloud-entry-fixture",
            resolveId(id) {
              if (id === "/__desktop-cloud-entry.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__desktop-cloud-entry.tsx") {
                return transformWithOxc(fixtureSource(), id.slice(1));
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (request, response, next) => {
                if (request.url !== "/__desktop-cloud-entry") return next();
                response.setHeader("Content-Type", "text/html");
                response.end(
                  await vite.transformIndexHtml(
                    request.url,
                    '<!doctype html><html data-color-mode="dark" data-appearance="dark"><head><base href="/"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__desktop-cloud-entry.tsx"></script></body></html>',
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
        "/__desktop-cloud-entry.tsx",
      );
      await server.environments.client!.waitForRequestsIdle();
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");
      browser = await chromium.launch({
        headless: true,
        executablePath: executable || undefined,
      });
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/__desktop-cloud-entry`);

      // 1. Signed-out state: trigger visible, neutral transparent resting background; opens popover with GitHub login and hide option.
      const trigger = page.locator(".desktop-cloud-trigger");
      await expect(trigger).toBeVisible();
      await expect(trigger).toHaveAttribute("aria-label", "云端工作空间");
      assert.equal(
        await trigger.evaluate((el) => getComputedStyle(el).backgroundColor),
        "rgba(0, 0, 0, 0)",
      );

      await trigger.click();
      const menu = page.locator(".desktop-cloud-menu");
      await expect(menu).toBeVisible();
      await expect(menu.getByText("Morphz 云端")).toBeVisible();
      await menu.getByRole("button", { name: "使用 GitHub 登录" }).click();

      // 2. Login flow active state: code + cancel.
      await expect(menu.getByText("正在登录云端")).toBeVisible();
      await expect(menu.getByText("CODE-1234")).toBeVisible();
      await expect(trigger).toHaveAttribute("aria-label", "正在登录云端…");
      await menu.getByRole("button", { name: "取消" }).click();
      await expect(menu.getByText("Morphz 云端")).toBeVisible();

      // 3. Hide from topbar via signed-out popover, then restore via Settings switch.
      await menu.getByRole("button", { name: "在顶栏隐藏此入口" }).click();
      await expect(trigger).toHaveCount(0);
      assert.equal(
        await page.evaluate(
          (k) => window.localStorage.getItem(k),
          DESKTOP_CLOUD_ENTRY_STORAGE_KEY,
        ),
        "false",
      );

      const settingsSwitch = page.getByRole("switch", {
        name: "在侧边栏顶部显示云端入口",
      });
      await expect(settingsSwitch).not.toBeChecked();
      await settingsSwitch.click();
      await expect(settingsSwitch).toBeChecked();
      await expect(trigger).toBeVisible();

      // 4. Signed-in cloud mode: active trigger + switcher options + 0 duplicate switch calls when already selected.
      await page.evaluate(() => {
        (
          window as unknown as {
            __desktopCloudTest: { setState(s: unknown): void };
          }
        ).__desktopCloudTest.setState({
          mode: "cloud",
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
            state: "managed_online",
            enabled: true,
            workspaceDir: "/Users/test/.morphz/workspace",
            lockWorkspace: false,
            credentialPath: "/tmp/cred.json",
            nodeId: "node_1",
            holderPid: null,
            holderWorkspace: null,
            error: null,
          },
        });
      });

      await page.mouse.move(0, 0);
      await expect(trigger).toHaveAttribute(
        "aria-label",
        "云端工作空间（点击切换或管理）",
      );
      assert.equal(
        await trigger.evaluate((el) => getComputedStyle(el).backgroundColor),
        "rgba(0, 0, 0, 0)",
      );
      await trigger.click();
      await expect(menu).toBeVisible();
      await expect(menu.getByText("@shafreeck")).toBeVisible();

      const cloudRadio = menu.getByRole("radio", { name: /云端工作空间/ });
      const localRadio = menu.getByRole("radio", { name: /本机工作空间/ });
      await expect(cloudRadio).toHaveAttribute("aria-checked", "true");
      await expect(localRadio).toHaveAttribute("aria-checked", "false");

      // Clicking already-selected radio only closes popover without calling switchMode.
      await cloudRadio.click();
      await expect(menu).not.toBeVisible();
      let recordedCalls = await page.evaluate(
        () =>
          (
            window as unknown as {
              __desktopCloudTest: { calls: Array<[string, ...unknown[]]> };
            }
          ).__desktopCloudTest.calls,
      );
      assert.equal(
        recordedCalls.filter(([name]) => name === "switchMode").length,
        0,
      );

      // Clicking local radio switches to local mode.
      await trigger.click();
      await localRadio.click();
      await page.mouse.move(0, 0);
      await expect(trigger).toHaveAttribute(
        "aria-label",
        "本机工作空间（点击切换云端）",
      );
      assert.equal(
        await trigger.evaluate((el) => getComputedStyle(el).backgroundColor),
        "rgba(0, 0, 0, 0)",
      );
      await trigger.click();
      await expect(
        menu.getByRole("radio", { name: /本机工作空间/ }),
      ).toHaveAttribute("aria-checked", "true");
      await menu.getByRole("radio", { name: /云端工作空间/ }).click();
      await expect(trigger).toHaveAttribute(
        "aria-label",
        "云端工作空间（点击切换或管理）",
      );

      // Settings button delegates to onOpenSettings.
      await trigger.click();
      await menu.getByRole("button", { name: "管理云端与执行节点" }).click();
      recordedCalls = await page.evaluate(
        () =>
          (
            window as unknown as {
              __desktopCloudTest: { calls: Array<[string, ...unknown[]]> };
            }
          ).__desktopCloudTest.calls,
      );
      assert.deepEqual(
        recordedCalls.filter(([name]) => name === "switchMode"),
        [
          ["switchMode", "local"],
          ["switchMode", "cloud"],
        ],
      );
      assert.ok(recordedCalls.some(([name]) => name === "openSettings"));

      // 5. lockedToArgs hides both topbar trigger and settings visibility toggle.
      await page.evaluate(() => {
        (
          window as unknown as {
            __desktopCloudTest: { setState(s: unknown): void };
          }
        ).__desktopCloudTest.setState({
          mode: "cloud",
          lockedToArgs: true,
          hasSession: true,
          cloudApiOrigin: "https://morphz.cloud",
          workspaceOrigin: "https://morphz.ai",
          account: null,
          expiresAt: null,
          loginFlow: null,
          error: null,
          edge: {
            state: "off",
            enabled: false,
            workspaceDir: "/Users/test/.morphz/workspace",
            lockWorkspace: false,
            credentialPath: null,
            nodeId: null,
            holderPid: null,
            holderWorkspace: null,
            error: null,
          },
        });
      });
      await expect(trigger).toHaveCount(0);
      await expect(settingsSwitch).toHaveCount(0);

      // 6. ProfileMenu without onHome renders no "官网" / "返回官网" item.
      await page
        .getByTestId("web-profile-menu")
        .getByRole("button", { name: "用户菜单" })
        .click();
      const profilePopover = page.locator(".profile-menu");
      await expect(profilePopover).toBeVisible();
      await expect(
        profilePopover.getByRole("button", { name: /官网/ }),
      ).toHaveCount(0);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
