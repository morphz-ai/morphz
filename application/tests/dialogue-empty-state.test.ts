import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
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

const SCRATCH_SHOT_DIR = resolve("test-results", "dialogue-empty-state");

test("use-workspace-navigation-host defaults new profiles to dialogue view", () => {
  const source = readFileSync(
    resolve("apps/web/src/host/use-workspace-navigation-host.ts"),
    "utf8",
  );
  assert.match(
    source,
    /const\s+defaultPrefs:\s*Preferences\s*=\s*\{[\s\S]*view:\s*"dialogue"/,
  );
});

test(
  "Conversation empty state renders centered glass guidance in dialogueCanvas and stays compact otherwise",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    mkdirSync(SCRATCH_SHOT_DIR, { recursive: true });
    const cache = mkdtempSync(join(tmpdir(), "morphz-dialogue-empty-"));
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
          entries: [resolve("apps/web/src/Conversation.tsx")],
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
            name: "dialogue-empty-fixture",
            resolveId(id) {
              if (id === "/__dialogue-empty.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__dialogue-empty.tsx") {
                return transformWithOxc(
                  `
                  import React, { useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import { Conversation } from "/src/Conversation.tsx";
                  ${currentAppCSSImports()}
                  const workspace = {
                    centerId: "center-1",
                    principalId: "p-1",
                    actantId: "a-1",
                    projects: [
                      {
                        id: "dialogue-1",
                        title: "对话",
                        kind: "dialogue",
                        ownerPrincipalId: "p-1",
                        status: "active",
                        createdAt: "2026-12-10T00:00:00.000Z",
                      },
                    ],
                    conversations: [
                      {
                        id: "dialogue-1",
                        projectId: "dialogue-1",
                        title: "对话",
                        createdAt: "2026-12-10T00:00:00.000Z",
                        updatedAt: "2026-12-10T00:00:00.000Z",
                      },
                    ],
                    inputs: [],
                    artifacts: [],
                    applications: [],
                    applicationInstances: [],
                  };
                  const runtime = {
                    connected: true,
                    deliveries: [],
                    activity: { threads: [], toolCalls: [] },
                    attention: { available: true, approvals: [] },
                  };
                  const mockClient = {
                    online: true,
                    boot: {
                      centerId: "center-1",
                      principalId: "p-1",
                      actantId: "a-1",
                      csrfToken: "csrf-1",
                      outputs: [],
                      scriptOutputs: [],
                      localSavedInputIds: [],
                      localInputSubmissions: {},
                      runtime,
                      capabilities: { directedInput: false },
                    },
                    getSnapshot: () => workspace,
                  };
                  function Fixture() {
                    const [theme, setTheme] = useState("dark");
                    const [dialogueCanvas, setDialogueCanvas] = useState(true);
                    const [draftText, setDraftText] = useState("");
                    return (
                      <div
                        className="app"
                        data-testid="fixture-app"
                        data-color-mode={theme}
                        data-appearance={theme}
                        data-ambient-backdrop="scenery"
                        data-ambient-theme={theme}
                        style={{ width: "100vw", height: "100vh", display: "flex", overflow: "hidden" }}
                      >
                        <div className="workspace" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
                        <div className="workspace-canvas" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
                          <div style={{ padding: "12px 20px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                            <strong>Morphz</strong>
                            <div style={{ display: "flex", gap: 8 }}>
                              <button type="button" onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}>
                                切主题
                              </button>
                              <button type="button" onClick={() => setDialogueCanvas((v) => !v)}>
                                切模式
                              </button>
                            </div>
                          </div>
                          <div
                            className="primary-panel"
                            data-dialogue-canvas={dialogueCanvas ? "true" : undefined}
                            data-interaction="history"
                            style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, position: "relative" }}
                          >
                            <div className="exchange-surface" style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
                              <div className="exchange-panel" data-open="true" style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
                                <Conversation
                                  dialogueCanvas={dialogueCanvas}
                                  inputs={[]}
                                  state={workspace}
                                  runtime={runtime}
                                  messages={[]}
                                  streamConnected
                                  seenReplies={{}}
                                  onRead={() => {}}
                                  conversationId="dialogue-1"
                                  client={mockClient}
                                  onOpen={() => {}}
                                  onRetry={async () => {}}
                                  positions={new Map()}
                                  revealInputId={null}
                                  onPickStarterPrompt={(prompt) => setDraftText(prompt)}
                                />
                                <div className="composer-dock">
                                  <section className="composer">
                                    <textarea
                                      aria-label="AI 输入内容"
                                      placeholder="提出想法，或让工作继续..."
                                      value={draftText}
                                      onChange={(e) => setDraftText(e.target.value)}
                                      rows={2}
                                      style={{ background: "transparent", border: 0, color: "var(--studio-ink)", width: "100%", resize: "none", outline: "none" }}
                                    />
                                  </section>
                                </div>
                              </div>
                            </div>
                          </div>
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
                if (req.url?.split("?")[0] !== "/__dialogue-empty")
                  return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__dialogue-empty.tsx"></script></body></html>',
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
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");
      browser = await chromium.launch({
        headless: true,
        executablePath: executable || undefined,
      });
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
      });
      const cdp = await page.context().newCDPSession(page);
      const media = (
        transparency: "no-preference" | "reduce",
        contrast: "no-preference" | "more",
      ) =>
        cdp.send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-reduced-transparency", value: transparency },
            { name: "prefers-contrast", value: contrast },
            { name: "forced-colors", value: "none" },
          ],
        });
      // Ordinary glass is a specific appearance, not whatever accessibility
      // preferences Chromium inherits from the runner. Exercise both below.
      await media("no-preference", "no-preference");
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`http://127.0.0.1:${address.port}/__dialogue-empty`);
      const preferences = () =>
        page.evaluate(() => ({
          reducedTransparency: matchMedia(
            "(prefers-reduced-transparency: reduce)",
          ).matches,
          highContrast: matchMedia("(prefers-contrast: more)").matches,
        }));
      assert.deepEqual(await preferences(), {
        reducedTransparency: false,
        highContrast: false,
      });
      const empty = page.getByTestId("dialogue-empty-state");
      await expect(empty).toBeVisible();
      await expect(
        empty.getByRole("heading", { name: "今天想推进什么？" }),
      ).toBeVisible();
      await expect(
        empty.getByRole("button", { name: "拆解一份工作方案" }),
      ).toBeVisible();
      await expect(
        empty.getByRole("button", { name: "一起起草或润色文档" }),
      ).toBeVisible();
      await expect(
        empty.getByRole("button", { name: "梳理手头资料与待办" }),
      ).toBeVisible();

      const convBox = (await page
        .locator(".exchange-panel > .conversation")
        .boundingBox())!;
      const emptyBox = (await empty.boundingBox())!;
      assert.ok(
        convBox.height > 400,
        `dialogue canvas should fill height, got ${convBox.height}`,
      );
      const horizontalCenterDelta = Math.abs(
        emptyBox.x + emptyBox.width / 2 - (convBox.x + convBox.width / 2),
      );
      assert.ok(
        horizontalCenterDelta < 4,
        `empty state not centered horizontally: delta=${horizontalCenterDelta}`,
      );

      const darkConvBg = await page
        .locator(".exchange-panel > .conversation")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(
        darkConvBg,
        "rgba(0, 0, 0, 0)",
        "full dialogue canvas must stay transparent in dark ambient mode",
      );

      await page.screenshot({
        path: join(SCRATCH_SHOT_DIR, "dialogue-empty-desktop-dark.png"),
      });

      await page.getByRole("button", { name: "切主题" }).click();
      await expect(page.getByTestId("fixture-app")).toHaveAttribute(
        "data-appearance",
        "light",
      );
      const lightConvBg = await page
        .locator(".exchange-panel > .conversation")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(
        lightConvBg,
        "rgba(0, 0, 0, 0)",
        "full dialogue canvas must stay transparent in light ambient mode",
      );
      await page.screenshot({
        path: join(SCRATCH_SHOT_DIR, "dialogue-empty-desktop-light.png"),
      });

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(empty).toBeVisible();
      const mobileOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      assert.equal(
        mobileOverflow,
        false,
        "mobile dialogue empty state must not overflow horizontally",
      );
      await page.screenshot({
        path: join(SCRATCH_SHOT_DIR, "dialogue-empty-mobile-light.png"),
      });

      await empty.getByRole("button", { name: "拆解一份工作方案" }).click();
      await expect(page.getByLabel("AI 输入内容")).toHaveValue(
        "帮我把接下来的目标拆解成清晰的工作方案和优先级：",
      );

      // Non-dialogueCanvas compact mode keeps single-line empty hint without canvas hero.
      await page.getByRole("button", { name: "切模式" }).click();
      await expect(page.getByTestId("dialogue-empty-state")).toHaveCount(0);
      await expect(page.locator(".conversation-empty")).toHaveText(
        "暂无交流记录",
      );
      const overlayConvBg = await page
        .locator(".exchange-panel > .conversation")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.notEqual(
        overlayConvBg,
        "rgba(0, 0, 0, 0)",
        "non-dialogue overlay should keep tinted glass surface",
      );

      // High-opacity frosted overlay when non-dialogue floating exchange overlays workbench cards
      await page.setViewportSize({ width: 1120, height: 760 });
      await page.evaluate(() => {
        const panel = document.querySelector(".primary-panel");
        if (!panel) return;
        panel.setAttribute("data-interaction", "recent");
        const underlay = document.createElement("div");
        underlay.className = "library-results";
        underlay.setAttribute("data-testid", "mock-workbench-underlay");
        underlay.style.cssText =
          "position:absolute;inset:24px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-content:start;z-index:1;";
        underlay.innerHTML = [
          `<div style="padding:20px;border-radius:14px;border:1px solid var(--studio-border);background:var(--studio-surface-glass);min-height:190px;"><h3 style="margin:0 0 8px;font-size:18px;">Terminal</h3><p style="margin:0;color:var(--studio-ink-secondary);line-height:1.5;">让 Morphz 操作内置终端，查看真实命令、输出与会话状态。</p></div>`,
          `<div style="padding:20px;border-radius:14px;border:1px solid var(--studio-border);background:var(--studio-surface-glass);min-height:190px;"><h3 style="margin:0 0 8px;font-size:18px;">Browser</h3><p style="margin:0;color:var(--studio-ink-secondary);line-height:1.5;">高对比度背景卡片文字，用于验证悬浮消息框不会透出底层内容。</p></div>`,
        ].join("");
        panel.prepend(underlay);
        const conv = document.querySelector(".exchange-panel > .conversation");
        if (conv) {
          conv.innerHTML = `<div class="conversation-messages" style="display:flex;flex-direction:column;gap:12px;"><article class="conversation-message agent-reply reply" style="color:var(--studio-ink);line-height:1.6;"><p>这台机器上的超长 <code>du</code> 会让 Edge worker 租约过期（25–30 秒就被切），全盘扫在中途丢失。</p><p>要不要我现在就动手？你说一句「按 A 档清」，我就按顺序来：先 Docker 回收 → 缓存残留。</p></article><article class="conversation-message human-message"><p style="margin:0;color:var(--studio-ink);">1 大单项。先 docker system prune -a --volumes 回收镜像/缓存；</p></article></div>`;
        }
      });

      const parseAlpha = (color: string) => {
        const match =
          /rgba?\(\s*[\d.]+\s*[,\s]\s*[\d.]+\s*[,\s]\s*[\d.]+\s*(?:[,/]\s*([\d.]+))?\s*\)/i.exec(
            color,
          );
        if (!match) return 0;
        return match[1] === undefined ? 1 : Number(match[1]);
      };

      const readOverlay = () =>
        page.evaluate(() => {
          const conv = document.querySelector(
            ".exchange-panel > .conversation",
          );
          const composer = document.querySelector(".composer");
          if (!conv || !composer) throw new Error("missing overlay elements");
          const csConv = getComputedStyle(conv);
          const csComp = getComputedStyle(composer);
          return {
            convBg: csConv.backgroundColor,
            convBlur:
              csConv.backdropFilter ||
              csConv.getPropertyValue("-webkit-backdrop-filter") ||
              "",
            compBg: csComp.backgroundColor,
          };
        });
      const lightOverlay = await readOverlay();
      assert.ok(
        parseAlpha(lightOverlay.convBg) >= 0.9,
        `light overlay conversation alpha should be >= 0.90, got ${lightOverlay.convBg}`,
      );
      assert.match(
        lightOverlay.convBlur,
        /\bblur\([1-9]/,
        "light overlay conversation must preserve backdrop blur",
      );
      assert.ok(
        parseAlpha(lightOverlay.compBg) >= 0.9,
        `light overlay composer alpha should be >= 0.90, got ${lightOverlay.compBg}`,
      );
      await page.screenshot({
        path: join(SCRATCH_SHOT_DIR, "exchange-overlay-light-lighting.png"),
      });

      await page.getByRole("button", { name: "切主题" }).click();
      await expect(page.getByTestId("fixture-app")).toHaveAttribute(
        "data-appearance",
        "dark",
      );
      const darkOverlay = await readOverlay();
      assert.ok(
        parseAlpha(darkOverlay.convBg) >= 0.9,
        `dark overlay conversation alpha should be >= 0.90, got ${darkOverlay.convBg}`,
      );
      assert.match(
        darkOverlay.convBlur,
        /\bblur\([1-9]/,
        "dark overlay conversation must preserve backdrop blur",
      );
      assert.ok(
        parseAlpha(darkOverlay.compBg) >= 0.9,
        `dark overlay composer alpha should be >= 0.90, got ${darkOverlay.compBg}`,
      );
      await page.screenshot({
        path: join(SCRATCH_SHOT_DIR, "exchange-overlay-dark-lighting.png"),
      });

      for (const [transparency, contrast] of [
        ["reduce", "no-preference"],
        ["no-preference", "more"],
      ] as const) {
        await media(transparency, contrast);
        assert.deepEqual(await preferences(), {
          reducedTransparency: transparency === "reduce",
          highContrast: contrast === "more",
        });
        const accessible = await readOverlay();
        const mode =
          transparency === "reduce" ? "reduced transparency" : "high contrast";
        assert.equal(
          accessible.convBlur,
          "none",
          `${mode}: overlay must disable backdrop blur`,
        );
        assert.equal(
          parseAlpha(accessible.convBg),
          1,
          `${mode}: overlay must be opaque`,
        );
        assert.equal(
          parseAlpha(accessible.compBg),
          1,
          `${mode}: composer must be opaque`,
        );
        await expect(page.getByLabel("AI 输入内容")).toHaveValue(
          "帮我把接下来的目标拆解成清晰的工作方案和优先级：",
        );
      }
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
