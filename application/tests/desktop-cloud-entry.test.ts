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
import { SettingsDialog } from "/src/SettingsDialog.tsx";
import { ProfileMenu } from "/src/ProfileMenu.tsx";
import { useShowDesktopCloudEntry } from "/src/desktop-cloud-entry.ts";
import { interfacePreferences } from "/src/interface-preferences.ts";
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
    startLogin: async (options) => {
      calls.push(["startLogin", options ?? null]);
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
    redeemInvite: async (_code, accountId) => {
      calls.push(["redeemInvite", accountId ?? null]);
      return currentState;
    },
    logout: async (accountId) => {
      calls.push(["logout", accountId ?? null]);
      const list = Array.isArray(currentState.accounts) ? currentState.accounts : [];
      const targetId = accountId ?? currentState.activeAccountId;
      const remaining = list.filter((item) => item.id !== targetId);
      const removingActive = targetId === currentState.activeAccountId;
      const nextActive = removingActive ? (remaining[0] ?? null) : (remaining.find((i) => i.id === currentState.activeAccountId) ?? null);
      pushState({
        ...currentState,
        mode: removingActive ? "local" : currentState.mode,
        hasSession: Boolean(nextActive),
        activeAccountId: nextActive?.id ?? null,
        account: nextActive?.account ?? null,
        accounts: remaining,
      });
      return currentState;
    },
    switchMode: async (mode, accountId) => {
      calls.push(["switchMode", mode, accountId ?? null]);
      const list = Array.isArray(currentState.accounts) ? currentState.accounts : [];
      const nextActive = accountId ? (list.find((item) => item.id === accountId) ?? null) : null;
      const next = {
        ...currentState,
        mode,
        ...(nextActive
          ? { activeAccountId: nextActive.id, account: nextActive.account }
          : {}),
      };
      pushState(next);
      return next;
    },
    switchAccount: async (accountId) => {
      calls.push(["switchAccount", accountId]);
      const list = Array.isArray(currentState.accounts) ? currentState.accounts : [];
      const fallbackSingle =
        currentState.account &&
        (currentState.account.workspaceAgentId === accountId ||
          "u-" + currentState.account.githubId === accountId)
          ? {
              id: accountId,
              account: currentState.account,
              edge: currentState.edge,
            }
          : null;
      const nextActive =
        list.find((item) => item.id === accountId) ?? fallbackSingle;
      if (!nextActive) return currentState;
      const next = {
        ...currentState,
        mode: "cloud",
        hasSession: true,
        activeAccountId: nextActive.id,
        account: nextActive.account,
        edge: { ...currentState.edge, ...nextActive.edge },
      };
      pushState(next);
      return next;
    },
    refreshState: async (accountId) => {
      calls.push(["refreshState", accountId ?? null]);
      return currentState;
    },
    setEdgeEnabled: async (enabled, accountId) => {
      calls.push(["setEdgeEnabled", enabled, accountId ?? null]);
      const list = Array.isArray(currentState.accounts) ? currentState.accounts : [];
      const targetId = accountId ?? currentState.activeAccountId;
      const nextAccounts = list.map((item) =>
        item.id === targetId ? { ...item, edge: { ...item.edge, enabled } } : item,
      );
      const isActive = targetId === currentState.activeAccountId;
      pushState({
        ...currentState,
        accounts: nextAccounts,
        edge: isActive ? { ...currentState.edge, enabled } : currentState.edge,
      });
      return currentState;
    },
    chooseEdgeWorkspace: async (accountId) => {
      calls.push(["chooseEdgeWorkspace", accountId ?? null]);
      return currentState;
    },
    setEdgeLockWorkspace: async (locked, accountId) => {
      calls.push(["setEdgeLockWorkspace", locked, accountId ?? null]);
      return currentState;
    },
    takeOverEdge: async () => currentState,
    listEdgeNodes: async (_cursor, accountId) => {
      calls.push(["listEdgeNodes", accountId ?? null]);
      return {
        nodes: [
          {
            id: accountId === "u-900" ? "node-work" : "node-shafreeck",
            name: accountId === "u-900" ? "Work Mac" : "Personal Mac",
            status: "online",
            revision: 1,
          },
        ],
        nextCursor: null,
        sandboxNodeId: null,
      };
    },
    getSandboxStatus: async () => ({ available: true, enabled: false, running: false }),
    sandboxAction: async () => ({ available: true, enabled: false, running: false }),
    createEdgePairing: async () => ({}),
    renameEdgeNode: async (nodeId, name, accountId) => {
      calls.push(["renameEdgeNode", nodeId, name, accountId ?? null]);
      return { nodeId, name };
    },
    revokeEdgeNode: async (nodeId, _rev, accountId) => {
      calls.push(["revokeEdgeNode", nodeId ?? null, accountId ?? null]);
      return currentState;
    },
    listEdgeLocalLeases: async () => [],
    revokeEdgeLocalLease: async () => [],
    listAgents: async (_cursor, accountId) => {
      calls.push(["listAgents", accountId ?? null]);
      return { agents: [], defaultAgentId: null };
    },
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

const mockSettingsClient = {
  online: true,
  workspaceConnection: "connected",
  boot: {
    capabilities: {
      teamAuthentication: false,
      modelSettings: false,
      cloudWorkspaceProjection: false,
      webSearchSettings: false,
      runtime: false,
    },
  },
  domainChangeRevisions: { notifications: 0 },
  workspaceChangeRevision: 0,
  refresh: async () => {},
};

function Fixture() {
  const [cloudState, setCloudState] = React.useState(currentState);
  const [showEntry, setShowEntry] = useShowDesktopCloudEntry();
  const [settingsSection, setSettingsSection] = React.useState(null);
  const [prefs, setPrefs] = React.useState(() =>
    interfacePreferences({ appearance: "dark" }),
  );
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
              setSettingsSection("cloud");
            }}
            onHide={() => setShowEntry(false)}
          />
        )}
        <button
          type="button"
          data-testid="open-general-settings"
          onClick={() => setSettingsSection("general")}
        >
          打开通用设置
        </button>
        <button
          type="button"
          data-testid="open-cloud-settings"
          onClick={() => setSettingsSection("cloud")}
        >
          打开云端设置
        </button>
      </div>
      {settingsSection && (
        <SettingsDialog
          client={mockSettingsClient}
          initialSection={settingsSection}
          prefs={prefs}
          onPreference={(update) =>
            setPrefs((prev) => interfacePreferences({ ...prev, ...update }))
          }
          onClose={() => setSettingsSection(null)}
        />
      )}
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
            resolve("apps/web/src/SettingsDialog.tsx"),
            resolve("apps/web/src/CloudWorkspaceSettings.tsx"),
            resolve("apps/web/src/features/settings/ExecutionNodesSettings.tsx"),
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
      await expect(trigger).toHaveAttribute("aria-label", "Morphz 云端");
      await expect(trigger).toHaveCSS(
        "background-color",
        /^(?:rgba\(\d+, \d+, \d+, 0\)|transparent)$/,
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

      // 3. Hide from topbar via signed-out popover, then restore via SettingsDialog General tab switch.
      await menu.getByRole("button", { name: "在顶栏隐藏此入口" }).click();
      await expect(trigger).toHaveCount(0);
      assert.equal(
        await page.evaluate(
          (k) => window.localStorage.getItem(k),
          DESKTOP_CLOUD_ENTRY_STORAGE_KEY,
        ),
        "false",
      );

      await page.getByTestId("open-general-settings").click();
      const settingsSwitch = page.getByRole("switch", {
        name: "在侧边栏顶部显示云端入口",
      });
      await expect(settingsSwitch).not.toBeChecked();
      await settingsSwitch.click();
      await expect(settingsSwitch).toBeChecked();
      await page.getByRole("button", { name: "关闭设置" }).click();
      await expect(page.locator(".settings-content")).toHaveCount(0);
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
      await expect(trigger).toHaveAttribute("aria-label", "当前：@shafreeck");
      await expect(trigger).toHaveCSS(
        "background-color",
        /^(?:rgba\(\d+, \d+, \d+, 0\)|transparent)$/,
      );
      await trigger.click();
      await expect(menu).toBeVisible();
      await expect(menu.getByText("morphz.ai")).toHaveCount(0);

      const cloudRadio = menu.getByRole("radio", { name: /@shafreeck/ });
      const localRadio = menu.getByRole("radio", { name: /本地/ });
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
      await expect(trigger).toHaveAttribute("aria-label", "当前：本地");
      await expect(trigger).toHaveCSS(
        "background-color",
        /^(?:rgba\(\d+, \d+, \d+, 0\)|transparent)$/,
      );
      await trigger.click();
      await expect(
        menu.getByRole("radio", { name: /本地/ }),
      ).toHaveAttribute("aria-checked", "true");
      await menu.getByRole("radio", { name: /@shafreeck/ }).click();
      await expect(trigger).toHaveAttribute("aria-label", "当前：@shafreeck");

      // Popover no longer renders a redundant "云端设置" link.
      await trigger.click();
      await expect(menu.getByRole("button", { name: "云端设置" })).toHaveCount(
        0,
      );
      await menu.getByRole("radio", { name: /@shafreeck/ }).click();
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
          ["switchMode", "local", null],
          ["switchMode", "cloud", "u-418483"],
        ],
      );

      // 4b. Single account "添加账号" triggers login flow with prompt=select_account, copy link & cancel.
      await trigger.click();
      await menu.getByRole("button", { name: "添加账号" }).click();
      await expect(menu.getByText("正在添加账号")).toBeVisible();
      await expect(menu.getByRole("button", { name: "复制" })).toBeVisible();
      const loginCalls = await page.evaluate(
        () =>
          (
            window as unknown as {
              __desktopCloudTest: { calls: Array<[string, ...unknown[]]> };
            }
          ).__desktopCloudTest.calls.filter(([name]) => name === "startLogin"),
      );
      assert.deepEqual(loginCalls, [
        ["startLogin", null],
        ["startLogin", { prompt: "select_account" }],
      ]);
      await menu.getByRole("button", { name: "取消" }).click();
      await expect(menu.getByRole("radio", { name: /@shafreeck/ })).toBeVisible();
      await menu.getByRole("radio", { name: /@shafreeck/ }).click();

      // 4c. Multi-account switcher + per-account CloudWorkspaceSettings management.
      await page.evaluate(() => {
        (
          window as unknown as {
            __desktopCloudTest: { setState(s: unknown): void };
          }
        ).__desktopCloudTest.setState({
          mode: "cloud",
          lockedToArgs: false,
          hasSession: true,
          activeAccountId: "u-418483",
          cloudApiOrigin: "https://morphz.cloud",
          workspaceOrigin: "https://morphz.ai",
          account: {
            githubLogin: "shafreeck",
            githubId: 418483,
            inviteRequired: false,
            workspaceAgentId: "u-418483",
          },
          accounts: [
            {
              id: "u-418483",
              account: {
                githubLogin: "shafreeck",
                githubId: 418483,
                inviteRequired: false,
                workspaceAgentId: "u-418483",
              },
              expiresAt: "2027-01-01T00:00:00.000Z",
              edge: {
                enabled: true,
                workspaceDir: "/Users/test/.morphz/personal",
                lockWorkspace: false,
                credentialPath: "/tmp/cred-personal.json",
              },
            },
            {
              id: "u-900",
              account: {
                githubLogin: "work",
                githubId: 900,
                inviteRequired: false,
                workspaceAgentId: "u-900",
              },
              expiresAt: "2027-01-01T00:00:00.000Z",
              edge: {
                enabled: true,
                workspaceDir: "/Users/test/.morphz/work",
                lockWorkspace: true,
                credentialPath: "/tmp/cred-work.json",
              },
            },
          ],
          expiresAt: "2027-01-01T00:00:00.000Z",
          loginFlow: null,
          error: null,
          edge: {
            state: "managed_online",
            enabled: true,
            workspaceDir: "/Users/test/.morphz/personal",
            lockWorkspace: false,
            credentialPath: "/tmp/cred-personal.json",
            nodeId: "node-shafreeck",
            holderPid: null,
            holderWorkspace: null,
            error: null,
          },
        });
      });

      await expect(trigger).toHaveAttribute("aria-label", "当前：@shafreeck");
      await trigger.click();
      await expect(menu.getByText("morphz.ai")).toHaveCount(0);
      await expect(menu.getByText("2 个账号")).toHaveCount(0);
      await expect(menu.getByRole("radio", { name: /@shafreeck/ })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await menu.getByRole("radio", { name: /@work/ }).click();
      await expect(trigger).toHaveAttribute("aria-label", "当前：@work");

      // In SettingsDialog Cloud tab (CloudWorkspaceSettings), inspect @shafreeck without switching workspace,
      // logout @shafreeck while @work stays active, then verify Devices tab (ExecutionNodesSettings) loads
      // active @work nodes and toggles edge auto-connect.
      await page.getByTestId("open-cloud-settings").click();
      const settingsPanel = page.locator(".settings-content");
      const shafreeckSelect = settingsPanel.getByRole("button", {
        name: /^@shafreeck/,
      });
      const workSelect = settingsPanel.getByRole("button", {
        name: /^@work/,
      });
      await expect(workSelect).toHaveAttribute("aria-pressed", "true");
      await shafreeckSelect.click();
      await expect(shafreeckSelect).toHaveAttribute("aria-pressed", "true");
      await expect(trigger).toHaveAttribute("aria-label", "当前：@work");

      await settingsPanel.getByRole("button", { name: "退出 @shafreeck" }).click();
      await expect(shafreeckSelect).toHaveCount(0);
      await expect(workSelect).toHaveAttribute("aria-pressed", "true");
      await expect(trigger).toHaveAttribute("aria-label", "当前：@work");

      await page
        .locator(".settings-navigation")
        .getByRole("button", { name: "执行节点" })
        .click();
      await expect(settingsPanel.getByText("Work Mac")).toBeVisible();
      await settingsPanel
        .getByRole("switch", { name: "自动连接当前电脑" })
        .click();
      await page.getByRole("button", { name: "关闭设置" }).click();
      await expect(page.locator(".settings-content")).toHaveCount(0);

      const postMultiCalls = await page.evaluate(
        () =>
          (
            window as unknown as {
              __desktopCloudTest: { calls: Array<[string, ...unknown[]]> };
            }
          ).__desktopCloudTest.calls,
      );
      assert.ok(
        postMultiCalls.some(
          ([name, arg]) => name === "switchAccount" && arg === "u-900",
        ),
      );
      assert.ok(
        postMultiCalls.some(
          ([name, arg1, arg2]) =>
            name === "setEdgeEnabled" && arg1 === false && arg2 === "u-900",
        ),
      );
      assert.ok(
        postMultiCalls.some(
          ([name, arg]) => name === "logout" && arg === "u-418483",
        ),
      );
      const listAgentsCount = postMultiCalls.filter(
        ([name]) => name === "listAgents",
      ).length;
      assert.ok(
        listAgentsCount >= 1 && listAgentsCount <= 20,
        `listAgents must stay bounded on popover/settings opens, got ${listAgentsCount}`,
      );

      // 4d. Multi-account popover hover-revealed logout with inline cancel + confirm.
      await page.evaluate(() => {
        (
          window as unknown as {
            __desktopCloudTest: { setState(s: unknown): void };
          }
        ).__desktopCloudTest.setState({
          mode: "cloud",
          lockedToArgs: false,
          hasSession: true,
          activeAccountId: "u-900",
          cloudApiOrigin: "https://morphz.cloud",
          workspaceOrigin: "https://morphz.ai",
          account: {
            githubLogin: "work",
            githubId: 900,
            inviteRequired: false,
            workspaceAgentId: "u-900",
          },
          accounts: [
            {
              id: "u-418483",
              account: {
                githubLogin: "shafreeck",
                githubId: 418483,
                inviteRequired: false,
                workspaceAgentId: "u-418483",
              },
              expiresAt: "2027-01-01T00:00:00.000Z",
              edge: {
                enabled: true,
                workspaceDir: "/Users/test/.morphz/personal",
                lockWorkspace: false,
                credentialPath: "/tmp/cred-personal.json",
              },
            },
            {
              id: "u-900",
              account: {
                githubLogin: "work",
                githubId: 900,
                inviteRequired: false,
                workspaceAgentId: "u-900",
              },
              expiresAt: "2027-01-01T00:00:00.000Z",
              edge: {
                enabled: true,
                workspaceDir: "/Users/test/.morphz/work",
                lockWorkspace: true,
                credentialPath: "/tmp/cred-work.json",
              },
            },
          ],
          expiresAt: "2027-01-01T00:00:00.000Z",
          loginFlow: null,
          error: null,
          edge: {
            state: "managed_online",
            enabled: true,
            workspaceDir: "/Users/test/.morphz/work",
            lockWorkspace: true,
            credentialPath: "/tmp/cred-work.json",
            nodeId: "node-work",
            holderPid: null,
            holderWorkspace: null,
            error: null,
          },
        });
      });

      await trigger.click();
      await expect(menu.getByRole("button", { name: "云端设置" })).toHaveCount(
        0,
      );
      const personalRow = menu
        .locator(".desktop-cloud-mode-row")
        .filter({ hasText: "@shafreeck" });
      await personalRow.hover();
      const logoutBtn = personalRow.getByRole("button", {
        name: "退出 @shafreeck",
      });
      await expect(logoutBtn).toBeVisible();
      await logoutBtn.click();
      const confirmLogoutBtn = personalRow.getByRole("button", {
        name: "确认退出 @shafreeck",
      });
      await expect(confirmLogoutBtn).toBeVisible();

      // Moving pointer away cancels the pending confirmation without logging out.
      const logoutCallsBeforeCancel = await page.evaluate(
        () =>
          (
            window as unknown as {
              __desktopCloudTest: { calls: Array<[string, ...unknown[]]> };
            }
          ).__desktopCloudTest.calls.filter(([name]) => name === "logout")
            .length,
      );
      await menu.getByRole("radio", { name: /本地/ }).hover();
      await expect(confirmLogoutBtn).toHaveCount(0);

      // Hover again -> click logout -> click inline confirm actually logs out @shafreeck.
      await personalRow.hover();
      await personalRow.getByRole("button", { name: "退出 @shafreeck" }).click();
      await personalRow
        .getByRole("button", { name: "确认退出 @shafreeck" })
        .click();
      await expect(menu.getByRole("radio", { name: /@shafreeck/ })).toHaveCount(
        0,
      );
      await expect(trigger).toHaveAttribute("aria-label", "当前：@work");
      const logoutCallsAfterConfirm = await page.evaluate(
        () =>
          (
            window as unknown as {
              __desktopCloudTest: { calls: Array<[string, ...unknown[]]> };
            }
          ).__desktopCloudTest.calls.filter(([name]) => name === "logout")
            .length,
      );
      assert.equal(logoutCallsAfterConfirm, logoutCallsBeforeCancel + 1);
      await page.keyboard.press("Escape");
      await expect(menu).not.toBeVisible();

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
      await page.getByTestId("open-general-settings").click();
      await expect(page.locator(".settings-content")).toBeVisible();
      await expect(settingsSwitch).toHaveCount(0);
      await page.getByRole("button", { name: "关闭设置" }).click();
      await expect(page.locator(".settings-content")).toHaveCount(0);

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
