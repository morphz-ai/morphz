import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import { resourceMime } from "../packages/core/src/resource-policy.js";
import { isColdStartErrorCode } from "../apps/web/src/startup-preload.js";
import {
  APPEARANCE_HINT_KEY,
  DESKTOP_CLOUD_MODE_HINT_KEY,
  isLoopbackHost,
  readAppearanceHint,
  resolveSplashTheme,
  shouldShowImmediateSplash,
  writeAppearanceHint,
  writeDesktopCloudModeHint,
} from "../apps/web/src/StartupButterflyStage.js";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";
import { pauseRunningBrowserClock } from "./fixtures/browser-clock.js";

test("shouldShowImmediateSplash differentiates desktop local/cloud hints and remote/loopback web hosts", () => {
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("app.localhost"), true);
  assert.equal(isLoopbackHost("morphz.ai"), false);

  const originalWindow = (globalThis as { window?: unknown }).window;
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  try {
    // Desktop local defaults to false (300ms grace period), desktop cloud returns true (0ms)
    (globalThis as { window: unknown }).window = {
      morphzDesktop: {},
      location: { hostname: "127.0.0.1" },
      localStorage: storage,
    };
    assert.equal(shouldShowImmediateSplash(), false);
    assert.equal(shouldShowImmediateSplash("local"), false);
    assert.equal(shouldShowImmediateSplash("cloud"), true);
    writeDesktopCloudModeHint("cloud");
    assert.equal(store.get(DESKTOP_CLOUD_MODE_HINT_KEY), "cloud");
    assert.equal(shouldShowImmediateSplash(), true);
    writeDesktopCloudModeHint("local");
    assert.equal(shouldShowImmediateSplash(), false);

    // Web mode always uses 0ms immediate splash (no 300ms grace delay)
    (globalThis as { window: unknown }).window = {
      location: { hostname: "127.0.0.1" },
      localStorage: storage,
    };
    assert.equal(shouldShowImmediateSplash(), true);
    (globalThis as { window: unknown }).window = {
      location: { hostname: "morphz.ai" },
      localStorage: storage,
    };
    assert.equal(shouldShowImmediateSplash(), true);
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = originalWindow;
    }
  }
});

test("resourceMime serves .webp wing textures with image/webp, .webmanifest manifest+json, and isColdStartErrorCode covers transient wake errors", () => {
  assert.equal(resourceMime[".webp"], "image/webp");
  assert.equal(resourceMime[".webmanifest"], "application/manifest+json; charset=utf-8");

  const originalWindow = (globalThis as { window?: unknown }).window;
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
  try {
    (globalThis as { window: unknown }).window = {
      localStorage: storage,
      matchMedia: () => ({ matches: false }),
    };
    assert.equal(readAppearanceHint(), null);
    assert.equal(resolveSplashTheme(), "light");
    writeAppearanceHint("dark");
    assert.equal(store.get(APPEARANCE_HINT_KEY), "dark");
    assert.equal(readAppearanceHint(), "dark");
    assert.equal(resolveSplashTheme(), "dark");
    writeAppearanceHint("system");
    assert.equal(resolveSplashTheme(), "light");
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = originalWindow;
    }
  }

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
import {
  StartupSplashOverlay,
  StartupSplashPresence,
  STARTUP_SPLASH_DELAY_MS,
  useStartupSplashActive,
} from "/src/StartupButterflyStage.tsx";
import { CosmicButterflyBackdrop } from "/src/CosmicButterflyBackdrop.tsx";
import { SettingsDialog } from "/src/SettingsDialog.tsx";
import { interfacePreferences } from "/src/interface-preferences.ts";
import { DesktopCloudMenu } from "/src/DesktopCloudMenu.tsx";
import { AppearanceMenu } from "/src/AppearanceControls.tsx";
import { Notifications } from "/src/Notifications.tsx";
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

const mockNotificationsClient = {
  online: false,
  workspaceConnection: "disconnected",
  boot: null,
  domainChangeRevisions: { notifications: 0 },
  workspaceChangeRevision: 0,
};

const mockSettingsClient = {
  online: true,
  workspaceConnection: "connected",
  boot: {
    capabilities: {
      teamAuthentication: false,
      modelSettings: false,
      cloudWorkspaceProjection: false,
    },
  },
  domainChangeRevisions: { notifications: 0 },
  workspaceChangeRevision: 0,
  refresh: async () => {},
};

function Fixture() {
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState("正在加载工作空间…");
  const [mode, setMode] = useState("cloud");
  const [enable3D, setEnable3D] = useState(true);
  const [immediate, setImmediate] = useState(false);
  const [prefs, setPrefs] = useState(() =>
    interfacePreferences({ appearance: "dark", ambientBackdrop: "stars" }),
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [systemReducedMotion, setSystemReducedMotion] = useState(false);
  React.useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const sync = () => setSystemReducedMotion(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const splashActive = useStartupSplashActive();
  const effectiveDark = prefs.appearance !== "light";
  const ambientBackdropMode =
    prefs.ambientBackdrop !== "solid"
      ? prefs.ambientBackdrop
      : undefined;
  const ambientBackdropTheme = ambientBackdropMode
    ? effectiveDark
      ? "dark"
      : "light"
    : undefined;
  return (
    <>
      <div
        className="app"
        data-color-mode={effectiveDark ? "dark" : "light"}
        data-appearance={prefs.appearance}
        data-ambient-backdrop={ambientBackdropMode}
        data-ambient-theme={ambientBackdropTheme}
        style={{ height: "100vh", display: "flex", flexDirection: "column" }}
      >
        <aside className="sidebar" style={{ width: 280 }}>
          <div className="sidebar-header">
            <div className="sidebar-tools">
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
              <AppearanceMenu
                prefs={prefs}
                onPreference={(update) =>
                  setPrefs((prev) => interfacePreferences({ ...prev, ...update }))
                }
                onSettings={() => setSettingsOpen(true)}
              />
              <Notifications
                client={mockNotificationsClient}
                onOpen={() => {}}
                onSettings={() => {}}
              />
            </div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 8 }}>
            <button type="button" onClick={() => setMode((m) => (m === "cloud" ? "local" : "cloud"))}>切换图标模式</button>
            <button
              type="button"
              onClick={() => {
                setReady(false);
                setLoading(true);
                window.setTimeout(() => {
                  setReady(true);
                  setLoading(false);
                }, 80);
              }}
            >
              模拟快开
            </button>
            <button
              type="button"
              onClick={() => {
                setStatus("正在加载工作空间…");
                setEnable3D(true);
                setImmediate(false);
                setReady(false);
                setLoading(true);
              }}
            >
              重新慢速加载
            </button>
            <button
              type="button"
              onClick={() => {
                setStatus("正在唤醒云端工作空间，请稍候…");
                setEnable3D(true);
                setImmediate(true);
                setReady(false);
                setLoading(true);
              }}
            >
              模拟桌面云端即刻开屏
            </button>
            <button
              type="button"
              onClick={() => {
                setStatus("正在唤醒云端工作空间，请稍候…");
                setEnable3D(false);
                setImmediate(true);
                setReady(false);
                setLoading(true);
              }}
            >
              模拟网页云端纯净开屏
            </button>
            <button type="button" onClick={() => setSettingsOpen(true)}>
              打开外观设置
            </button>
          </div>
        </aside>
        {loading && (
          <div className="startup-workspace-shell" data-desktop="mac">
            <StartupSplashPresence
              statusText={status}
              isMacDesktop
              enable3D={enable3D}
              immediate={immediate}
            />
          </div>
        )}
        {settingsOpen && (
          <SettingsDialog
            client={mockSettingsClient}
            initialSection="appearance"
            prefs={prefs}
            onPreference={(update) =>
              setPrefs((prev) => interfacePreferences({ ...prev, ...update }))
            }
            onClose={() => setSettingsOpen(false)}
          />
        )}
        {ambientBackdropMode && (
          <CosmicButterflyBackdrop
            enabled
            variant={ambientBackdropMode}
            theme={ambientBackdropTheme ?? "dark"}
            butterflyScale={prefs.butterflyScale}
            backdropIntensity={prefs.backdropIntensity}
            reducedMotion={prefs.motion === "reduce" || systemReducedMotion}
            suspended={splashActive}
          />
        )}
      </div>
      <div style={{ position: "fixed", top: 12, right: 12, zIndex: 999, display: "flex", gap: 8 }}>
        <button type="button" onClick={() => setStatus("正在唤醒云端工作空间，请稍候…")}>切换唤醒文案</button>
        <button
          type="button"
          onClick={() => {
            setReady(true);
            setLoading(false);
          }}
        >
          数据就绪交叉淡出
        </button>
        <button
          type="button"
          onClick={() => {
            setReady(false);
            setLoading(false);
          }}
        >
          切到阻塞错误
        </button>
      </div>
      <StartupSplashOverlay ready={ready} delayMs={STARTUP_SPLASH_DELAY_MS} minVisibleMs={350} exitMs={280} />
    </>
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

      await page.clock.pauseAt(new Date("2026-10-20T00:00:00Z"));
      await page.goto(`http://127.0.0.1:${address.port}/__startup-butterfly`);
      const shell = page.locator(".startup-workspace-shell");
      const overlay = page.locator(".startup-splash-overlay");
      const stage = page.locator(".startup-butterfly-stage");
      async function showBlockingError() {
        // The error path must release the overlay without a single fade,
        // hold or animation timer. Keep the page clock frozen and measure
        // that contract independently of slow CI IPC and GL teardown.
        await pauseRunningBrowserClock(page);
        try {
          const before = await page.evaluate(() => performance.now());
          await page.getByRole("button", { name: "切到阻塞错误", exact: true }).evaluate(
            (button: HTMLButtonElement) => button.click(),
          );
          await expect(shell).toHaveCount(0);
          await expect(overlay).toHaveCount(0);
          assert.equal(await page.evaluate(() => performance.now()), before);
        } finally {
          await page.clock.resume();
        }
      }

      // 1. Measure the actual 300ms boundary without charging runner or
      // Playwright scheduling delay to the app's own clock.
      await expect(shell).toBeVisible();
      await page.clock.runFor(299);
      await expect(overlay).toHaveCount(0);

      // 2. At 300ms the real fullscreen overlay is mounted; normal frame
      // timing resumes before verifying the painted stage and exit.
      await page.clock.runFor(1);
      await expect(overlay).toHaveAttribute("data-phase", "visible", { timeout: 2000 });
      await page.clock.resume();
      await expect(stage).toBeVisible();
      await expect(stage.locator(".startup-butterfly-hero .brand-mark")).toBeVisible();
      await expect(stage.locator(".startup-butterfly-wordmark")).toHaveText("Morphz");
      const wordmarkFontSize = await stage
        .locator(".startup-butterfly-wordmark")
        .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
      assert.ok(wordmarkFontSize >= 40, `expected hero wordmark >= 40px, got ${wordmarkFontSize}`);
      await expect(page.getByRole("status")).toContainText("正在加载工作空间…");
      const overlayBox = await overlay.boundingBox();
      assert.deepEqual(
        { width: overlayBox?.width, height: overlayBox?.height },
        { width: 1280, height: 800 },
      );
      await expect(overlay.locator(".sidebar, .startup-sidebar-skeleton, .startup-inspector")).toHaveCount(0);

      // Update status caption cleanly (as during silent cold-start retry)
      await page.getByRole("button", { name: "切换唤醒文案" }).click();
      await expect(page.getByRole("status")).toContainText(
        "正在唤醒云端工作空间，请稍候…",
      );

      // 3. Ready crossfade: drops hit testing immediately, freezes the already
      // rendered scene and unmounts. Hold this fixture's clock for the exact
      // fade boundary; the real software/accelerated GL scene still runs.
      await expect(stage).toHaveAttribute("data-ready", "true");
      await pauseRunningBrowserClock(page);
      // Expire the ordinary 350 ms display minimum before opening the data gate.
      await page.clock.runFor(350);
      await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(".startup-butterfly-canvas")!;
        const gl = canvas.getContext("webgl2")!;
        const draw = gl.drawArrays;
        let frames = 0;
        gl.drawArrays = function (...args: Parameters<WebGL2RenderingContext["drawArrays"]>) {
          frames++;
          return draw.apply(this, args);
        };
        const observer = new MutationObserver(() => {
          const node = document.querySelector(
            '.startup-splash-overlay[data-phase="exiting"]',
          );
          if (!node) return;
          Reflect.set(window, "__splashExitPointerEvents", getComputedStyle(node).pointerEvents);
          Reflect.set(window, "__splashFrozenDraws", () => frames);
          observer.disconnect();
        });
        observer.observe(document.body, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ["data-phase"],
        });
      });
      await page.getByRole("button", { name: "数据就绪交叉淡出" }).evaluate(
        (button: HTMLButtonElement) => button.click(),
      );
      await expect.poll(
        () => page.evaluate(() => Reflect.get(window, "__splashExitPointerEvents")),
        { timeout: 2000 },
      ).toBe("none");
      const drawsAtExit = await page.evaluate(() => Reflect.get(window, "__splashFrozenDraws")());
      await page.clock.runFor(240);
      await expect(overlay).toHaveAttribute("data-phase", "exiting");
      assert.equal(
        await page.evaluate(() => Reflect.get(window, "__splashFrozenDraws")()),
        drawsAtExit,
        "the existing WebGL scene must not render again during the fade",
      );
      await expect(stage.locator("canvas")).toHaveCount(1);
      await page.clock.runFor(40);
      await expect(overlay).toHaveCount(0, { timeout: 2000 });
      await page.clock.resume();

      // 4. Fast path (<300ms): overlay never mounts, zero flash
      await pauseRunningBrowserClock(page);
      await page.evaluate(() => {
        (window as unknown as { __splashSeen: number }).__splashSeen = 0;
        const obs = new MutationObserver(() => {
          if (document.querySelector(".startup-splash-overlay")) {
            (window as unknown as { __splashSeen: number }).__splashSeen += 1;
          }
        });
        obs.observe(document.body, { childList: true, subtree: true });
        (window as unknown as { __splashObs: MutationObserver }).__splashObs = obs;
      });
      await page.getByRole("button", { name: "模拟快开" }).click();
      await expect(shell).toHaveCount(1);
      await page.clock.runFor(80);
      await expect(shell).toHaveCount(0);
      await page.clock.runFor(420);
      const splashSeenDuringFastOpen = await page.evaluate(() => {
        (window as unknown as { __splashObs: MutationObserver }).__splashObs.disconnect();
        return (window as unknown as { __splashSeen: number }).__splashSeen;
      });
      assert.equal(splashSeenDuringFastOpen, 0);
      await page.clock.resume();

      // 5. Desktop cloud mode (enable3D=true, immediate=true) renders 0ms immediate 3D overlay
      await page.getByRole("button", { name: "模拟桌面云端即刻开屏" }).click();
      await expect(overlay).toHaveAttribute("data-phase", "visible", { timeout: 250 });
      await expect(overlay).toHaveAttribute("data-immediate", "true");
      await expect(stage).toHaveAttribute("data-mode", "3d");
      await showBlockingError();

      // 6. Web cloud mode (enable3D=false, immediate=true) renders 0ms ambient hero without Three.js canvas
      await page.getByRole("button", { name: "模拟网页云端纯净开屏" }).click();
      await expect(overlay).toHaveAttribute("data-phase", "visible", { timeout: 250 });
      await expect(overlay).toHaveAttribute("data-immediate", "true");
      await expect(stage).toHaveAttribute("data-mode", "ambient");
      await expect(stage.locator("canvas")).toHaveCount(0);
      await expect(stage.locator(".startup-butterfly-hero .brand-mark")).toBeVisible();
      await expect(stage.locator(".startup-butterfly-wordmark")).toBeVisible();
      await showBlockingError();

      // 7. Reduced motion fallback + immediate dismiss on blocking error (ready=false)
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.getByRole("button", { name: "重新慢速加载" }).click();
      await expect(overlay).toHaveAttribute("data-phase", "visible", { timeout: 2000 });
      await expect(stage).toHaveAttribute("data-fallback", "true");
      await expect(stage.locator(".startup-butterfly-hero .brand-mark")).toBeVisible();
      await expect(stage.locator(".startup-butterfly-wordmark")).toBeVisible();
      await showBlockingError();

      // 6. DesktopCloudMenu uses 18x18 CloudWorkspaceIcon + Monitor
      const trigger = page.locator(".desktop-cloud-trigger");
      const cloudSvg = trigger.locator('svg[data-icon="cloud-workspace"]');
      await expect(cloudSvg).toHaveCount(1);
      const cloudBox = await cloudSvg.boundingBox();
      assert.equal(Math.round(cloudBox?.width ?? 0), 18);
      assert.equal(Math.round(cloudBox?.height ?? 0), 18);

      await page.getByRole("button", { name: "切换图标模式" }).click();
      await expect(trigger.locator('svg[data-icon="cloud-workspace"]')).toHaveCount(0);
      const monitorSvg = trigger.locator("svg");
      await expect(monitorSvg).toHaveCount(1);
      const monitorBox = await monitorSvg.boundingBox();
      assert.equal(Math.round(monitorBox?.width ?? 0), 18);
      assert.equal(Math.round(monitorBox?.height ?? 0), 18);

      // 8. Ambient Backdrop + quick AppearanceMenu popover + butterfly scale slider:
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const backdrop = page.locator(".cosmic-backdrop");
      await expect(backdrop).toHaveCount(1);
      await expect(backdrop).toHaveAttribute("data-variant", "scenery");
      await expect(backdrop).toHaveAttribute("data-ready", "true");
      await expect(backdrop).toHaveAttribute("data-reduced-motion", "false");
      await expect(backdrop).toHaveAttribute("data-suspended", "false");
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(1);
      await expect(page.locator(".app")).toHaveAttribute("data-ambient-backdrop", "scenery");

      // Open quick AppearanceMenu popover right from the sidebar trigger
      await page.getByRole("button", { name: "外观设置", exact: true }).click();
      const quickMenu = page.locator(".appearance-menu");
      await expect(quickMenu).toBeVisible();
      const quickBackdropGroup = quickMenu.locator('[role="group"][aria-label="背景"]');
      await expect(quickBackdropGroup.getByRole("button", { name: "光影", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(quickMenu.getByRole("slider", { name: "蝴蝶大小" })).toHaveCount(0);
      await expect(backdrop).toHaveAttribute("data-backdrop-intensity", "1");
      const quickIntensitySlider = quickMenu.getByRole("slider", { name: "背景强度" });
      await expect(quickIntensitySlider).toBeVisible();
      await expect(quickMenu.locator('.appearance-butterfly-scale[data-control="backdrop-intensity"] output')).toHaveText("默认");
      await page.evaluate(() => {
        (window as unknown as { __canvasIntensityRef: Element | null }).__canvasIntensityRef =
          document.querySelector(".cosmic-backdrop-canvas");
      });
      await quickIntensitySlider.fill("0.55");
      await expect(quickMenu.locator('.appearance-butterfly-scale[data-control="backdrop-intensity"] output')).toHaveText("55%");
      const resetIntensityBtn = quickMenu.getByRole("button", { name: "恢复默认背景强度" });
      await expect(resetIntensityBtn).toBeVisible();
      await expect(backdrop).toHaveAttribute("data-backdrop-intensity", "0.55");
      const sameCanvasAfterIntensity = await page.evaluate(() => {
        return (
          document.querySelector(".cosmic-backdrop-canvas") ===
          (window as unknown as { __canvasIntensityRef: Element | null }).__canvasIntensityRef
        );
      });
      assert.equal(sameCanvasAfterIntensity, true, "backdrop intensity slider must update live without remounting WebGL canvas");
      await resetIntensityBtn.click();
      await expect(quickMenu.locator('.appearance-butterfly-scale[data-control="backdrop-intensity"] output')).toHaveText("默认");
      await expect(backdrop).toHaveAttribute("data-backdrop-intensity", "1");
      await expect(resetIntensityBtn).toHaveCount(0);
      const sameCanvasAfterIntensityReset = await page.evaluate(() => {
        return (
          document.querySelector(".cosmic-backdrop-canvas") ===
          (window as unknown as { __canvasIntensityRef: Element | null }).__canvasIntensityRef
        );
      });
      assert.equal(sameCanvasAfterIntensityReset, true, "resetting backdrop intensity must not remount WebGL canvas");

      // Select "蝴蝶" inside quick menu: slider appears immediately at "默认" without reset button
      await quickBackdropGroup.getByRole("button", { name: "蝴蝶", exact: true }).click();
      await expect(backdrop).toHaveAttribute("data-variant", "butterfly");
      await expect(backdrop).toHaveAttribute("data-butterfly-scale", "1");
      const quickSlider = quickMenu.getByRole("slider", { name: "蝴蝶大小" });
      await expect(quickSlider).toBeVisible();
      await expect(quickMenu.locator('.appearance-butterfly-scale[data-control="butterfly-scale"] output')).toHaveText("默认");
      await expect(quickMenu.getByRole("button", { name: "恢复默认蝴蝶大小" })).toHaveCount(0);

      // Adjust butterfly size slider live without remounting the WebGL canvas DOM node
      await page.evaluate(() => {
        (window as unknown as { __canvasRef: Element | null }).__canvasRef =
          document.querySelector(".cosmic-backdrop-canvas");
      });
      await quickSlider.fill("1.45");
      await expect(quickMenu.locator('.appearance-butterfly-scale[data-control="butterfly-scale"] output')).toHaveText("145%");
      await expect(quickMenu.getByRole("button", { name: "恢复默认蝴蝶大小" })).toBeVisible();
      await expect(backdrop).toHaveAttribute("data-butterfly-scale", "1.45");
      const sameCanvasMounted = await page.evaluate(() => {
        return (
          document.querySelector(".cosmic-backdrop-canvas") ===
          (window as unknown as { __canvasRef: Element | null }).__canvasRef
        );
      });
      assert.equal(sameCanvasMounted, true, "butterfly size slider must update live without remounting WebGL canvas");

      // Select "纯色" in quick menu -> hides sliders & removes backdrop; restore "光影" -> close popover
      await quickBackdropGroup.getByRole("button", { name: "纯色", exact: true }).click();
      await expect(quickMenu.getByRole("slider", { name: "背景强度" })).toHaveCount(0);
      await expect(quickMenu.getByRole("slider", { name: "蝴蝶大小" })).toHaveCount(0);
      await expect(page.locator(".cosmic-backdrop")).toHaveCount(0);
      await quickBackdropGroup.getByRole("button", { name: "光影", exact: true }).click();
      await expect(backdrop).toHaveAttribute("data-variant", "scenery");
      await page.keyboard.press("Escape");
      await expect(quickMenu).toBeHidden();

      // Open Appearance Settings dialog and verify synced 3-way segmented control ("背景") + slider
      await page.getByRole("button", { name: "打开外观设置" }).click();
      const settingsDialog = page.getByRole("dialog");
      const backdropGroup = settingsDialog.locator('[role="group"][aria-label="背景"]');
      await expect(backdropGroup.getByRole("button", { name: "光影", exact: true })).toHaveAttribute("aria-pressed", "true");

      // Switch to "纯色": removes backdrop cleanly
      await backdropGroup.getByRole("button", { name: "纯色", exact: true }).click();
      await expect(page.locator(".cosmic-backdrop")).toHaveCount(0);
      await expect(page.locator(".app")).not.toHaveAttribute("data-ambient-backdrop", /.+/);

      // Switch to "蝴蝶": mounts WebGL butterfly variant and synced 145% slider, then one-click reset back to "默认"
      await backdropGroup.getByRole("button", { name: "蝴蝶", exact: true }).click();
      await expect(backdrop).toHaveCount(1);
      await expect(backdrop).toHaveAttribute("data-variant", "butterfly");
      await expect(backdrop).toHaveAttribute("data-butterfly-scale", "1.45");
      await expect(settingsDialog.getByRole("slider", { name: "蝴蝶大小" })).toBeVisible();
      const resetButton = settingsDialog.getByRole("button", { name: "恢复默认蝴蝶大小" });
      await expect(resetButton).toBeVisible();
      await page.evaluate(() => {
        (window as unknown as { __canvasRef2: Element | null }).__canvasRef2 =
          document.querySelector(".cosmic-backdrop-canvas");
      });
      await resetButton.click();
      await expect(settingsDialog.locator('.appearance-butterfly-scale[data-control="butterfly-scale"] output')).toHaveText("默认");
      await expect(backdrop).toHaveAttribute("data-butterfly-scale", "1");
      await expect(resetButton).toHaveCount(0);
      const sameCanvasAfterReset = await page.evaluate(() => {
        return (
          document.querySelector(".cosmic-backdrop-canvas") ===
          (window as unknown as { __canvasRef2: Element | null }).__canvasRef2
        );
      });
      assert.equal(sameCanvasAfterReset, true, "clicking 恢复默认蝴蝶大小 must not remount WebGL canvas");
      await expect(backdrop).toHaveAttribute("data-reduced-motion", "false");
      await expect(backdrop).toHaveAttribute("data-suspended", "false");
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(1);
      await expect(page.locator(".app")).toHaveAttribute("data-ambient-backdrop", "butterfly");

      // Test window blur / focus pause lifecycle without errors
      await page.evaluate(() => {
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });

      // Reduced motion keeps static starfield frosted look without running WebGL canvas loop
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect(backdrop).toHaveAttribute("data-reduced-motion", "true");
      await expect(backdrop.locator(".cosmic-backdrop-nebula")).toHaveCount(1);
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(0);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await expect(backdrop).toHaveAttribute("data-reduced-motion", "false");
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(1);

      // Switching to light mode keeps "蝴蝶" active with daylight theme & zero WebGL remount,
      // and "光影" also remains active in light mode with GPU daylight lighting & zero WebGL remount
      await page.evaluate(() => {
        (window as unknown as { __canvasLightRef: Element | null }).__canvasLightRef =
          document.querySelector(".cosmic-backdrop-canvas");
      });
      await settingsDialog.locator('[role="group"][aria-label="外观模式"]').getByRole("button", { name: "亮色" }).click();
      await expect(backdrop).toHaveCount(1);
      await expect(backdrop).toHaveAttribute("data-variant", "butterfly");
      await expect(backdrop).toHaveAttribute("data-theme", "light");
      await expect(page.locator(".app")).toHaveAttribute("data-ambient-backdrop", "butterfly");
      await expect(page.locator(".app")).toHaveAttribute("data-ambient-theme", "light");
      const sameCanvasLight = await page.evaluate(() => {
        return (
          document.querySelector(".cosmic-backdrop-canvas") ===
          (window as unknown as { __canvasLightRef: Element | null }).__canvasLightRef
        );
      });
      assert.equal(sameCanvasLight, true, "switching to light mode under butterfly must preserve WebGL canvas");

      // Switching to "光影" in light mode renders GPU daylight backdrop with zero WebGL remount back to dark mode
      await backdropGroup.getByRole("button", { name: "光影", exact: true }).click();
      await expect(backdrop).toHaveCount(1);
      await expect(backdrop).toHaveAttribute("data-variant", "scenery");
      await expect(backdrop).toHaveAttribute("data-theme", "light");
      await expect(backdrop).toHaveAttribute("data-ready", "true");
      await expect(page.locator(".app")).toHaveAttribute("data-ambient-backdrop", "scenery");
      await expect(page.locator(".app")).toHaveAttribute("data-ambient-theme", "light");
      await page.evaluate(() => {
        (window as unknown as { __canvasLightStarsRef: Element | null }).__canvasLightStarsRef =
          document.querySelector(".cosmic-backdrop-canvas");
      });
      await settingsDialog.locator('[role="group"][aria-label="外观模式"]').getByRole("button", { name: "暗色" }).click();
      await expect(backdrop).toHaveCount(1);
      await expect(backdrop).toHaveAttribute("data-variant", "scenery");
      await expect(backdrop).toHaveAttribute("data-theme", "dark");
      await expect(page.locator(".app")).toHaveAttribute("data-ambient-theme", "dark");
      const sameCanvasStarsDark = await page.evaluate(() => {
        return (
          document.querySelector(".cosmic-backdrop-canvas") ===
          (window as unknown as { __canvasLightStarsRef: Element | null }).__canvasLightStarsRef
        );
      });
      assert.equal(sameCanvasStarsDark, true, "switching between light and dark under 光影 must preserve WebGL canvas");

      // Selecting "纯色" in light mode removes backdrop cleanly, then restore dark + butterfly
      await settingsDialog.locator('[role="group"][aria-label="外观模式"]').getByRole("button", { name: "亮色" }).click();
      await backdropGroup.getByRole("button", { name: "纯色", exact: true }).click();
      await expect(page.locator(".cosmic-backdrop")).toHaveCount(0);
      await expect(page.locator(".app")).not.toHaveAttribute("data-ambient-backdrop", /.+/);
      await settingsDialog.locator('[role="group"][aria-label="外观模式"]').getByRole("button", { name: "暗色" }).click();
      await backdropGroup.getByRole("button", { name: "蝴蝶", exact: true }).click();
      await expect(backdrop).toHaveAttribute("data-variant", "butterfly");
      await expect(backdrop).toHaveAttribute("data-theme", "dark");

      // Close SettingsDialog before triggering splash overlay
      await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // Suspended while splash overlay is active (unmounts WebGL canvas so splash has sole WebGL context)
      await page.getByRole("button", { name: "模拟桌面云端即刻开屏" }).click();
      await expect(overlay).toHaveAttribute("data-phase", "visible", { timeout: 250 });
      await expect(backdrop).toHaveAttribute("data-suspended", "true");
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(0);
      await showBlockingError();
      await expect(backdrop).toHaveAttribute("data-suspended", "false");
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(1);

      // Switching live from "butterfly" back to "scenery" swaps canvas cleanly without context error
      await page.getByRole("button", { name: "打开外观设置" }).click();
      await backdropGroup.getByRole("button", { name: "光影", exact: true }).click();
      await expect(backdrop).toHaveAttribute("data-variant", "scenery");
      await expect(backdrop).toHaveAttribute("data-ready", "true");
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(1);

      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);

test(
  "Default scenery backdrop reuses exact Three.js starfield without requesting butterfly textures",
  { timeout: 120_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-scenery-only-"));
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
          entries: [resolve("apps/web/src/CosmicButterflyBackdrop.tsx")],
          include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
        },
        plugins: [
          {
            name: "scenery-zero-three-fixture",
            resolveId(id) {
              if (id === "/__scenery-only.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__scenery-only.tsx") {
                return transformWithOxc(
                  `
                  import React from "react";
                  import { createRoot } from "react-dom/client";
                  import { CosmicButterflyBackdrop } from "/src/CosmicButterflyBackdrop.tsx";
                  ${currentAppCSSImports()}
                  createRoot(document.getElementById("root")).render(
                    <div
                      className="app"
                      data-color-mode="light"
                      data-ambient-backdrop="scenery"
                      data-ambient-theme="light"
                      style={{ height: "100vh" }}
                    >
                      <CosmicButterflyBackdrop enabled variant="scenery" theme="light" reducedMotion={false} suspended={false} />
                    </div>
                  );
                  `,
                  id.slice(1),
                );
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (req, res, next) => {
                if (req.url?.split("?")[0] !== "/__scenery-only") return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__scenery-only.tsx"></script></body></html>',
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const requestedUrls: string[] = [];
      page.on("request", (req) => requestedUrls.push(req.url()));
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`http://127.0.0.1:${address.port}/__scenery-only`);
      const backdrop = page.locator(".cosmic-backdrop");
      await expect(backdrop).toHaveAttribute("data-variant", "scenery");
      await expect(backdrop).toHaveAttribute("data-theme", "light");
      await expect(backdrop).toHaveAttribute("data-ready", "true", { timeout: 10_000 });
      await expect(backdrop.locator(".cosmic-backdrop-canvas")).toHaveCount(1);

      const wingTextureRequests = requestedUrls.filter((u) =>
        /wing-fore|wing-hind|RoomEnvironment/i.test(u),
      );
      assert.deepEqual(
        wingTextureRequests,
        [],
        `expected zero butterfly texture/env requests in scenery mode, got ${wingTextureRequests.join(", ")}`,
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);

test(
  "FirstLaunchWelcomeOverlay and ButterflyGuidedTour render 3D butterfly flight and complete cleanly",
  { timeout: 120_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-onboarding-tour-"));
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
          entries: [
            resolve("apps/web/src/OnboardingExperience.tsx"),
            resolve("apps/web/src/CosmicButterflyBackdrop.tsx"),
          ],
          include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime", "lucide-react"],
        },
        plugins: [
          {
            name: "onboarding-tour-fixture",
            resolveId(id) {
              if (id === "/__onboarding-tour.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__onboarding-tour.tsx") {
                return transformWithOxc(
                  `
                  import React, { useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import { CosmicButterflyBackdrop } from "/src/CosmicButterflyBackdrop.tsx";
                  import { FirstLaunchWelcomeOverlay, ButterflyGuidedTour } from "/src/OnboardingExperience.tsx";
                  import { useStartupSplashActive } from "/src/StartupButterflyStage.tsx";
                  ${currentAppCSSImports()}
                  window.morphzDesktop = {
                    cloud: {
                      state: async () => cloudSnapshot,
                      onState: () => () => {},
                      startLogin: async () => cloudSnapshot,
                      completeWelcome: async () => cloudSnapshot,
                      setTourCompleted: async () => cloudSnapshot,
                    },
                  };
                  const cloudSnapshot = {
                    mode: "local",
                    lockedToArgs: false,
                    hasSession: false,
                    welcomeCompleted: false,
                    tourCompleted: false,
                    cloudApiOrigin: "https://morphz.cloud",
                    workspaceOrigin: "https://morphz.ai",
                    account: null,
                    accounts: [],
                    loginFlow: null,
                    edge: {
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
                    },
                    error: null,
                  };
                  function App() {
                    const [welcomeOpen, setWelcomeOpen] = useState(true);
                    const [tourOpen, setTourOpen] = useState(false);
                    const [theme, setTheme] = useState("light");
                    const [visualReadyCount, setVisualReadyCount] = useState(0);
                    const splashActive = useStartupSplashActive();
                    return (
                      <div
                        className="app"
                        data-testid="onboarding-test-app"
                        data-visual-ready-count={String(visualReadyCount)}
                        data-color-mode={theme}
                        data-appearance={theme}
                        data-ambient-backdrop="scenery"
                        data-ambient-theme={theme}
                        style={{ height: "100vh", width: "100vw" }}
                      >
                        <aside className="sidebar" style={{ width: 260 }}>
                          <div className="sidebar-header">
                            <span>Morphz</span>
                            <div className="sidebar-tools">
                              <button type="button" className="icon-button desktop-cloud-trigger" aria-label="云端工作空间">云端</button>
                              <button type="button" className="icon-button appearance-trigger" onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}>外观</button>
                            </div>
                          </div>
                          <div className="sidebar-navigation">
                            <nav aria-label="主导航">
                              <button type="button">对话</button>
                              <button type="button">项目</button>
                            </nav>
                          </div>
                        </aside>
                        <main className="workspace">
                          <div className="workspace-canvas" style={{ justifyContent: "space-between", padding: 24 }}>
                            <div>工作画布</div>
                            <div className="composer-dock" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                              <div className="application-dock-slot" style={{ height: 42, border: "1px solid var(--studio-border)" }}>应用托盘</div>
                              <section id="global-composer" className="composer" style={{ height: 84, border: "1px solid var(--studio-border)" }}>输入框</section>
                            </div>
                          </div>
                        </main>
                        <CosmicButterflyBackdrop enabled variant="scenery" theme={theme} reducedMotion={false} suspended={splashActive} />
                        <FirstLaunchWelcomeOverlay
                          open={welcomeOpen}
                          instantReveal
                          cloudState={cloudSnapshot}
                          enable3D
                          onVisualReady={() => setVisualReadyCount((c) => c + 1)}
                          onChooseLocal={() => {
                            setWelcomeOpen(false);
                            setTourOpen(true);
                          }}
                        />
                        <ButterflyGuidedTour
                          open={tourOpen && !welcomeOpen}
                          theme={theme}
                          onFinish={() => setTourOpen(false)}
                        />
                      </div>
                    );
                  }
                  createRoot(document.getElementById("root")).render(<App />);
                  `,
                  id.slice(1),
                );
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (req, res, next) => {
                if (req.url?.split("?")[0] !== "/__onboarding-tour") return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__onboarding-tour.tsx"></script></body></html>',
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`http://127.0.0.1:${address.port}/__onboarding-tour`);
      const welcome = page.getByTestId("first-launch-welcome");
      await expect(welcome).toBeVisible();
      await expect(welcome.locator('.startup-butterfly-stage[data-ready="true"]')).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(async () => page.getByTestId("onboarding-test-app").getAttribute("data-visual-ready-count"))
        .toBe("1");
      const welcomeBg = await welcome.evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(welcomeBg, "rgb(0, 0, 0)");
      const stageBg = await welcome
        .locator(".startup-butterfly-stage")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(stageBg, "rgb(0, 0, 0)");
      const canvasOpacity = await welcome
        .locator(".startup-butterfly-canvas")
        .evaluate((el) => getComputedStyle(el).opacity);
      assert.equal(canvasOpacity, "1");
      await expect(welcome.getByRole("button", { name: "登录云端账号" })).toBeVisible();
      await expect(welcome.getByRole("button", { name: "先在本地使用" })).toBeVisible();
      // Foreground welcome claims sole WebGL context so ambient backdrop suspends
      await expect(page.locator(".cosmic-backdrop")).toHaveAttribute("data-suspended", "true");

      await welcome.getByRole("button", { name: "先在本地使用" }).click();
      await expect(welcome).toHaveCount(0);

      const tour = page.getByTestId("butterfly-guided-tour");
      await expect(tour).toBeVisible();
      await expect(tour).toHaveAttribute("data-step-id", "cloud-mode");
      await expect(tour).toHaveAttribute("data-ready-3d", "true", { timeout: 10_000 });
      await expect(tour.locator(".butterfly-tour-badge")).toHaveText("1 / 5");
      await expect(page.locator(".cosmic-backdrop")).toHaveAttribute("data-suspended", "true");

      const spotlightBefore = await tour.locator(".butterfly-tour-spotlight").boundingBox();
      await tour.getByRole("button", { name: "下一步" }).click();
      await expect(tour).toHaveAttribute("data-step-id", "appearance");
      await expect(tour.locator(".butterfly-tour-badge")).toHaveText("2 / 5");
      await expect
        .poll(async () => Math.round((await tour.locator(".butterfly-tour-spotlight").boundingBox())?.x ?? 0))
        .not.toBe(Math.round(spotlightBefore?.x ?? 0));

      await tour.getByRole("button", { name: "上一步" }).click();
      await expect(tour).toHaveAttribute("data-step-id", "cloud-mode");

      // Walk through all remaining steps to finish
      for (let i = 0; i < 4; i++) {
        await tour.getByRole("button", { name: "下一步" }).click();
      }
      await expect(tour).toHaveAttribute("data-step-id", "apps-dock");
      await tour.getByRole("button", { name: "开始使用" }).click();
      await expect(tour).toHaveCount(0);

      // Ambient backdrop resumes cleanly after tour completes
      await expect(page.locator(".cosmic-backdrop")).toHaveAttribute("data-suspended", "false");
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);

test(
  "StartupButterflyStage renders Frame 1 and triggers onVisualReady even when document.hidden is true and rAF is suspended",
  { timeout: 180_000 },
  async () => {
    const engineSource = readFileSync(
      resolve("apps/web/src/startup-butterfly-engine.ts"),
      "utf8",
    );
    assert.match(engineSource, /const ensureFirstFrame = \(\) =>[\s\S]*step\(lastNow\)/);
    assert.match(engineSource, /\(document\.hidden \|\| \(isAmbient && windowBlurred\)\) && !firstFrameNotified[\s\S]*ensureFirstFrame\(\)/);
    assert.match(engineSource, /onWindowBlur = \(\) =>[\s\S]*ensureFirstFrame\(\)/);
    assert.match(
      engineSource,
      /disposed \|\| externalPaused \|\| \(firstFrameNotified && isPaused\(\)\)/,
    );

    const appSource = readFileSync(resolve("apps/web/src/App.tsx"), "utf8");
    const stageSource = readFileSync(resolve("apps/web/src/StartupButterflyStage.tsx"), "utf8");
    const preloadSource = readFileSync(resolve("apps/web/src/startup-preload.ts"), "utf8");
    assert.equal(appSource.includes("enable3D={isDesktop}"), false);
    assert.match(stageSource, /StartupSplashPresence\([\s\S]*enable3D\s*=\s*true/);
    assert.match(preloadSource, /preloadStartupButterflyAssets/);

    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-hidden-frame1-"));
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
          entries: [resolve("apps/web/src/StartupButterflyStage.tsx")],
          include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
        },
        plugins: [
          {
            name: "hidden-frame1-fixture",
            resolveId(id) {
              if (id === "/__hidden-frame1.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__hidden-frame1.tsx") {
                return transformWithOxc(
                  `
                  import React, { useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import { StartupButterflyStage } from "/src/StartupButterflyStage.tsx";
                  ${currentAppCSSImports()}
                  function HiddenFrameFixture() {
                    const [readyCount, setReadyCount] = useState(0);
                    return (
                      <div data-testid="hidden-root" data-ready-count={String(readyCount)} style={{ width: "100vw", height: "100vh" }}>
                        <StartupButterflyStage
                          statusText="启动中"
                          enable3D
                          instantReveal
                          onVisualReady={() => setReadyCount((n) => n + 1)}
                        />
                      </div>
                    );
                  }
                  createRoot(document.getElementById("root")).render(<HiddenFrameFixture />);
                  `,
                  id.slice(1),
                );
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (req, res, next) => {
                if (req.url?.split("?")[0] !== "/__hidden-frame1") return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__hidden-frame1.tsx"></script></body></html>',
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
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.addInitScript(`
        (() => {
          Object.defineProperty(document, "hidden", {
            configurable: true,
            get: function () { return true; }
          });
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: function () { return "hidden"; }
          });
          window.requestAnimationFrame = function () { return 0; };
          window.cancelAnimationFrame = function () {};
        })();
      `);
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`http://127.0.0.1:${address.port}/__hidden-frame1`);
      const stage = page.locator(".startup-butterfly-stage");
      await expect(stage).toHaveAttribute("data-ready", "true", { timeout: 10_000 });
      await expect
        .poll(async () => page.getByTestId("hidden-root").getAttribute("data-ready-count"))
        .toBe("1");
      const canvasOpacity = await stage
        .locator(".startup-butterfly-canvas")
        .evaluate((el) => getComputedStyle(el).opacity);
      assert.equal(canvasOpacity, "1");
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);

test(
  "Web startup paints immediately, defers expensive 3D on fast loads, and renders both visual frames on slow loads",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-web-butterfly-"));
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
          entries: [
            resolve("apps/web/src/StartupButterflyStage.tsx"),
            resolve("apps/web/src/CosmicButterflyBackdrop.tsx"),
          ],
          include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
        },
        plugins: [
          {
            name: "web-butterfly-fixture",
            resolveId(id) {
              if (id === "/__web-butterfly.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__web-butterfly.tsx") {
                return transformWithOxc(
                  `
                  import React, { useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import {
                    BROWSER_STARTUP_3D_DELAY_MS,
                    StartupSplashOverlay,
                    StartupSplashPresence,
                    useStartupSplashActive,
                  } from "/src/StartupButterflyStage.tsx";
                  import { CosmicButterflyBackdrop } from "/src/CosmicButterflyBackdrop.tsx";
                  ${currentAppCSSImports()}
                  function WebButterflyFixture() {
                    const [loading, setLoading] = useState(true);
                    const suspended = useStartupSplashActive();
                    React.useEffect(() => {
                      const finish = () => setLoading(false);
                      window.addEventListener("fixture-ready", finish);
                      document.documentElement.dataset.flightDelay = String(BROWSER_STARTUP_3D_DELAY_MS);
                      return () => window.removeEventListener("fixture-ready", finish);
                    }, []);
                    return (
                      <div className="app" data-appearance="dark" data-ambient-backdrop="butterfly" style={{ width: "100vw", height: "100vh", position: "relative" }}>
                        {loading && <StartupSplashPresence defer3D statusText="正在唤醒云端，请稍候…" />}
                        <StartupSplashOverlay ready={!loading} minVisibleMs={1500} exitMs={50} />
                        {!loading && <CosmicButterflyBackdrop
                          enabled
                          variant="butterfly"
                          theme="dark"
                          reducedMotion={false}
                          suspended={suspended}
                        />}
                      </div>
                    );
                  }
                  createRoot(document.getElementById("root")).render(<WebButterflyFixture />);
                  `,
                  id.slice(1),
                );
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (req, res, next) => {
                if (req.url?.split("?")[0] !== "/__web-butterfly") return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__web-butterfly.tsx"></script></body></html>',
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.clock.pauseAt(new Date("2026-10-20T00:00:00Z"));
      await page.goto(`http://127.0.0.1:${address.port}/__web-butterfly`);

      const overlay = page.locator(".startup-splash-overlay");
      const stage = overlay.locator(".startup-butterfly-stage");
      await expect(overlay).toHaveAttribute("data-phase", "visible");
      await expect(overlay).toHaveAttribute("data-immediate", "true");
      await expect(stage).toHaveAttribute("data-mode", "ambient");
      await expect(stage.locator("canvas")).toHaveCount(0);
      const grace = Number(await page.locator("html").getAttribute("data-flight-delay"));
      assert.ok(grace >= 500 && grace <= 1000);
      await page.clock.runFor(grace - 1);
      await expect(stage.locator("canvas")).toHaveCount(0);

      // Complete fast, while the admission timer is due but hasn't fired.
      await page.evaluate(() => {
        const created: string[] = [];
        const observer = new MutationObserver((changes) => {
          for (const change of changes)
            for (const node of change.addedNodes)
              if (node instanceof Element &&
                  (node.matches(".startup-butterfly-canvas") ||
                   node.querySelector(".startup-butterfly-canvas")))
                created.push("splash-canvas");
        });
        observer.observe(document.body, { childList: true, subtree: true });
        Reflect.set(window, "__fastStartupCanvas", created);
        window.dispatchEvent(new Event("fixture-ready"));
      });
      await expect(overlay).toHaveAttribute("data-phase", "exiting");
      await page.clock.runFor(100);
      await expect(overlay).toHaveCount(0);
      assert.deepEqual(await page.evaluate(() => Reflect.get(window, "__fastStartupCanvas")), []);

      await page.reload();
      await expect(overlay).toHaveAttribute("data-phase", "visible");
      await expect(stage.locator("canvas")).toHaveCount(0);
      await page.clock.runFor(grace);
      await expect(stage).toHaveAttribute("data-mode", "3d");
      await page.clock.resume();
      await expect(stage).toHaveAttribute("data-ready", "true", { timeout: 10_000 });
      await page.screenshot({
        path: resolve("test-results", "startup-butterfly", "web-startup-butterfly.png"),
      });

      // Blurred ambient backdrop must still render Frame 1 and set data-ready="true"
      await page.evaluate(() => window.dispatchEvent(new Event("fixture-ready")));
      const backdrop = page.locator('[data-testid="cosmic-backdrop"]');
      await expect(overlay).toHaveCount(0);
      await expect(backdrop).toHaveAttribute("data-ready", "true", { timeout: 10_000 });

      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);

test(
  "Cold-cache wing delay does not flash empty fallback at 450ms and honors full minVisibleMs after butterfly Frame 1",
  { timeout: 120_000 },
  async () => {
    const engineSource = readFileSync(
      resolve("apps/web/src/startup-butterfly-engine.ts"),
      "utf8",
    );
    assert.equal(
      /import\(["']three/.test(engineSource),
      false,
      "startup-butterfly-engine.ts must use static top-level Three.js imports to eliminate multi-hop waterfall",
    );
    assert.equal(
      engineSource.includes("RoomEnvironment"),
      false,
      "startup-butterfly-engine.ts must not fetch external RoomEnvironment",
    );
    assert.match(engineSource, /^import \* as THREE from "three";/m);
    assert.match(
      engineSource,
      /^import \{ EffectComposer \} from "three\/examples\/jsm\/postprocessing\/EffectComposer\.js";/m,
    );

    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-cold-splash-"));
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
          entries: [resolve("apps/web/src/StartupButterflyStage.tsx")],
          include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
        },
        plugins: [
          {
            name: "cold-splash-fixture",
            resolveId(id) {
              if (id === "/__cold-splash.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__cold-splash.tsx") {
                return transformWithOxc(
                  `
                  import React, { useEffect, useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import {
                    StartupSplashOverlay,
                    StartupSplashPresence,
                  } from "/src/StartupButterflyStage.tsx";
                  ${currentAppCSSImports()}
                  function ColdSplashFixture() {
                    const [ready, setReady] = useState(false);
                    useEffect(() => {
                      const timer = window.setTimeout(() => setReady(true), 200);
                      return () => window.clearTimeout(timer);
                    }, []);
                    return (
                      <div style={{ width: "100vw", height: "100vh" }}>
                        {!ready && (
                          <StartupSplashPresence
                            immediate
                            enable3D
                            statusText="正在打开 Morphz…"
                          />
                        )}
                        <StartupSplashOverlay
                          ready={ready}
                          minVisibleMs={600}
                          exitMs={420}
                        />
                      </div>
                    );
                  }
                  createRoot(document.getElementById("root")).render(<ColdSplashFixture />);
                  `,
                  id.slice(1),
                );
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (req, res, next) => {
                if (req.url?.split("?")[0] !== "/__cold-splash") return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__cold-splash.tsx"></script></body></html>',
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
      await server.environments.client!.transformRequest("/__cold-splash.tsx");
      await server.environments.client!.waitForRequestsIdle();
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");
      browser = await chromium.launch({
        headless: true,
        executablePath: executable || undefined,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // Measure exact in-page transition timestamps with zero polling lag
      await page.addInitScript(() => {
        const timing = {
          visibleAt: 0,
          readyAt: 0,
          heroReadyBeforeStageReady: false,
          exitingAt: 0,
          unmountedAt: 0,
        };
        (window as unknown as { __coldSplashTiming: typeof timing }).__coldSplashTiming = timing;
        const obs = new MutationObserver(() => {
          const overlay = document.querySelector(".startup-splash-overlay") as HTMLElement | null;
          const stage = document.querySelector(".startup-butterfly-stage") as HTMLElement | null;
          const now = performance.now();
          if (overlay?.dataset.phase === "visible" && timing.visibleAt === 0) {
            timing.visibleAt = now;
          }
          if (stage?.dataset.heroReady === "true" && timing.readyAt === 0 && stage?.dataset.ready !== "true") {
            timing.heroReadyBeforeStageReady = true;
          }
          if (stage?.dataset.ready === "true" && timing.readyAt === 0) {
            timing.readyAt = now;
          }
          if (overlay?.dataset.phase === "exiting" && timing.exitingAt === 0) {
            timing.exitingAt = now;
          }
          if (!overlay && timing.visibleAt > 0 && timing.unmountedAt === 0) {
            timing.unmountedAt = now;
          }
        });
        obs.observe(document, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["data-phase", "data-ready", "data-hero-ready"],
        });
      });

      // Warm everything except wing textures so Playwright accurately tests a 950ms cold texture delay
      await page.route("**/*wing-*.webp", async (route) => {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 950));
        await route.continue();
      });

      await page.goto(`http://127.0.0.1:${address.port}/__cold-splash`);
      const overlay = page.locator(".startup-splash-overlay");
      const stage = page.locator(".startup-butterfly-stage");
      await expect(overlay).toHaveAttribute("data-phase", "visible", { timeout: 2000 });
      await expect(stage).toHaveAttribute("data-mode", "3d");

      // Past old 450ms fallbackReveal threshold: must still wait for 3D butterfly without exposing empty wordmark
      await page.waitForTimeout(550);
      assert.equal(await stage.getAttribute("data-ready"), "false");
      assert.equal(await stage.getAttribute("data-hero-ready"), "false");

      await expect(stage).toHaveAttribute("data-ready", "true", { timeout: 5000 });
      await expect(overlay).toHaveCount(0, { timeout: 5000 });

      const timing = await page.evaluate(
        () =>
          (
            window as unknown as {
              __coldSplashTiming: {
                visibleAt: number;
                readyAt: number;
                heroReadyBeforeStageReady: boolean;
                exitingAt: number;
                unmountedAt: number;
              };
            }
          ).__coldSplashTiming,
      );
      assert.equal(
        timing.heroReadyBeforeStageReady,
        false,
        "hero must not flash visible before 3D Frame 1 during 950ms wing load",
      );
      const shownDurationMs = timing.exitingAt - timing.readyAt;
      assert.ok(
        shownDurationMs >= 550,
        `expected butterfly splash to stay visible for full ~600ms after Frame 1, exited after ${shownDurationMs.toFixed(1)}ms`,
      );
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
