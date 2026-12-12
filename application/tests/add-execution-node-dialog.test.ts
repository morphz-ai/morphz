import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import {
  buildEdgeCliCommand,
  buildEdgeInstallCommand,
  deriveInstallScriptUrl,
  formatPairingCountdown,
  resolveEdgePairingCommands,
  sanitizePairingOption,
  shellQuote,
  type EdgePairingResult,
} from "../apps/web/src/edge-pairing-commands.js";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";

test("resolveEdgePairingCommands updates flags in real time and removes them when cleared", () => {
  const pairing: EdgePairingResult = {
    code: "pair_abc123",
    expiresAt: "2026-12-10T00:10:00.000Z",
    serverUrl: "https://morphz.cloud/edge",
    agentId: "agent_1",
    installScriptUrl: "https://morphz.cloud/edge/install",
  };

  const base = resolveEdgePairingCommands(pairing, {
    nodeName: "",
    workspace: "",
  });
  assert.equal(
    base.installCommand,
    "curl -fsSL 'https://morphz.cloud/edge/install' | sh -s -- --server-url 'https://morphz.cloud/edge' --code 'pair_abc123'",
  );
  assert.equal(
    base.foregroundCommand,
    "curl -fsSL 'https://morphz.cloud/edge/install' | sh -s -- --server-url 'https://morphz.cloud/edge' --code 'pair_abc123' --foreground",
  );
  assert.equal(
    base.cliCommand,
    `morphz-edge pair --server-url 'https://morphz.cloud/edge' --pairing-code 'pair_abc123' --node-name "$(hostname -s)" && morphz-edge run --target-name "$(hostname -s)"`,
  );

  const customized = resolveEdgePairingCommands(pairing, {
    nodeName: "  Shafreeck's Mac  ",
    workspace: " ~/My Projects/Morphz\r\n",
  });
  assert.equal(
    customized.installCommand,
    "curl -fsSL 'https://morphz.cloud/edge/install' | sh -s -- --server-url 'https://morphz.cloud/edge' --code 'pair_abc123' --name 'Shafreeck'\\''s Mac' --workspace '~/My Projects/Morphz'",
  );
  assert.equal(
    customized.foregroundCommand,
    "curl -fsSL 'https://morphz.cloud/edge/install' | sh -s -- --server-url 'https://morphz.cloud/edge' --code 'pair_abc123' --name 'Shafreeck'\\''s Mac' --workspace '~/My Projects/Morphz' --foreground",
  );
  assert.equal(
    customized.cliCommand,
    "morphz-edge pair --server-url 'https://morphz.cloud/edge' --pairing-code 'pair_abc123' --node-name 'Shafreeck'\\''s Mac' && morphz-edge --workspace '~/My Projects/Morphz' run --target-name 'Shafreeck'\\''s Mac'",
  );

  const cleared = resolveEdgePairingCommands(pairing, {
    nodeName: "   ",
    workspace: "",
  });
  assert.deepEqual(cleared, base);
});

test("edge pairing helpers quote, sanitize, derive install URL, and fall back safely", () => {
  assert.equal(shellQuote("Mac's Studio"), "'Mac'\\''s Studio'");
  assert.equal(sanitizePairingOption("  a\r\nb\0c  ", 4), "abc");
  assert.equal(sanitizePairingOption("abcdef", 4), "abcd");
  assert.equal(
    deriveInstallScriptUrl("https://morphz.cloud/edge"),
    "https://morphz.cloud/edge/install",
  );
  assert.equal(deriveInstallScriptUrl("not-a-url"), "");

  const derived = resolveEdgePairingCommands(
    {
      code: "pair_derived",
      expiresAt: "2026-12-10T00:10:00.000Z",
      serverUrl: "https://morphz.cloud/edge",
      agentId: "agent_1",
    },
    { nodeName: "mini-m4", workspace: "" },
  );
  assert.equal(
    derived.installCommand,
    buildEdgeInstallCommand(
      "https://morphz.cloud/edge/install",
      "https://morphz.cloud/edge",
      "pair_derived",
      { nodeName: "mini-m4" },
    ),
  );
  assert.equal(
    derived.cliCommand,
    buildEdgeCliCommand("https://morphz.cloud/edge", "pair_derived", {
      nodeName: "mini-m4",
    }),
  );

  const rawFallback = resolveEdgePairingCommands(
    {
      code: "",
      expiresAt: "2026-12-10T00:10:00.000Z",
      serverUrl: "",
      agentId: "agent_1",
      installCommand: "raw-install",
      foregroundCommand: "raw-foreground",
      cliCommand: "raw-cli",
    },
    { nodeName: "ignored", workspace: "/tmp" },
  );
  assert.deepEqual(rawFallback, {
    installCommand: "raw-install",
    foregroundCommand: "raw-foreground",
    cliCommand: "raw-cli",
  });
});

test("formatPairingCountdown handles active, expired, and invalid dates", () => {
  const now = Date.parse("2026-12-10T00:00:00.000Z");
  assert.deepEqual(
    formatPairingCountdown("2026-12-10T00:09:34.000Z", now),
    { expired: false, text: "9:34 后过期" },
  );
  assert.deepEqual(
    formatPairingCountdown("2026-12-10T00:00:00.000Z", now),
    { expired: true, text: "配对码已过期" },
  );
  assert.deepEqual(
    formatPairingCountdown("2026-12-09T23:59:00.000Z", now),
    { expired: true, text: "配对码已过期" },
  );
  assert.deepEqual(formatPairingCountdown("invalid-date", now), {
    expired: false,
    text: "10 分钟内有效",
  });
});

function dialogFixtureSource(): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { AddExecutionNodeDialog } from "/src/AddExecutionNodeDialog.tsx";
${currentAppCSSImports()}

const pairingQueue = [];
const fetchCalls = [];
window.__pairingFixture = {
  calls: fetchCalls,
  enqueue(receipt) {
    pairingQueue.push(receipt);
  },
  openDialog: () => {},
  closeDialog: () => {},
};

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (url === "/api/cloud/edge-pairing") {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    fetchCalls.push({ url, body });
    const next = pairingQueue.shift() ?? {
      code: "pair_default_" + fetchCalls.length,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      serverUrl: "https://morphz.cloud/edge",
      agentId: "agent_test",
      installScriptUrl: "https://morphz.cloud/edge/install",
    };
    return new Response(JSON.stringify(next), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }
  return originalFetch(input, init);
};

function Fixture() {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState("cloud");
  window.__pairingFixture.openDialog = (nextMode = "cloud") => {
    setMode(nextMode);
    setOpen(true);
  };
  window.__pairingFixture.closeDialog = () => setOpen(false);
  return (
    <div
      className="app"
      data-color-mode="dark"
      data-appearance="dark"
      style={{ minHeight: "100vh", padding: 16 }}
    >
      <button type="button" onClick={() => { setMode("cloud"); setOpen(true); }}>
        打开弹窗
      </button>
      <button type="button" onClick={() => { setMode("local"); setOpen(true); }}>
        打开本机弹窗
      </button>
      <AddExecutionNodeDialog
        open={open}
        mode={mode}
        initialTab="device"
        onClose={() => setOpen(false)}
      />
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
}

test(
  "AddExecutionNodeDialog live-updates commands without extra pairing requests, disables copy on expiry, and fits mobile viewport",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-add-node-ui-"));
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
          entries: [resolve("apps/web/src/AddExecutionNodeDialog.tsx")],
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
            name: "add-node-ui-fixture",
            resolveId(id) {
              if (id === "/__add-node-fixture.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__add-node-fixture.tsx") {
                return transformWithOxc(dialogFixtureSource(), id.slice(1));
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (request, response, next) => {
                if (request.url !== "/__add-node-fixture") return next();
                response.setHeader("Content-Type", "text/html");
                response.end(
                  await vite.transformIndexHtml(
                    request.url,
                    '<!doctype html><html data-color-mode="dark" data-appearance="dark"><head><base href="/"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/__add-node-fixture.tsx"></script></body></html>',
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
        "/__add-node-fixture.tsx",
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
      await page.goto(`http://127.0.0.1:${address.port}/__add-node-fixture`);

      await page.evaluate(() => {
        (
          window as unknown as {
            __pairingFixture: { enqueue(r: unknown): void };
          }
        ).__pairingFixture.enqueue({
          code: "pair_live_001",
          expiresAt: new Date(Date.now() + 9 * 60_000 + 34_000).toISOString(),
          serverUrl: "https://morphz.cloud/edge",
          agentId: "agent_test",
          installScriptUrl: "https://morphz.cloud/edge/install",
        });
      });

      await page.getByRole("button", { name: "打开弹窗" }).click();
      const dialog = page.locator(".add-node-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText("终端安装命令")).toBeVisible();
      await expect(dialog.locator("pre").first()).toContainText(
        "pair_live_001",
      );
      await expect(
        dialog.getByRole("button", { name: /生成配对命令|更新配对命令/ }),
      ).toHaveCount(0);

      const regenButton = dialog.getByRole("button", { name: "重新生成" });
      await expect(regenButton).toBeVisible();
      await expect(regenButton).toHaveAttribute("data-variant", "ghost");
      await expect(dialog.getByText(/后过期/)).toBeVisible();

      const fetchCountAfterOpen = await page.evaluate(
        () =>
          (
            window as unknown as {
              __pairingFixture: { calls: Array<{ body: unknown }> };
            }
          ).__pairingFixture.calls.length,
      );
      assert.equal(fetchCountAfterOpen, 1);

      // Expand "其他运行方式" to observe foreground and CLI commands live-updating too.
      await dialog.getByText("其他运行方式").click();

      const nameInput = dialog.getByPlaceholder("默认使用电脑名称");
      const workspaceInput = dialog.getByPlaceholder("默认 ~/.morphz/workspace");
      await nameInput.fill("Work Mac");
      await workspaceInput.fill("~/Code/work");

      const commandBlocks = dialog.locator("pre");
      await expect(commandBlocks.nth(0)).toContainText(
        "--code 'pair_live_001' --name 'Work Mac' --workspace '~/Code/work'",
      );
      await expect(commandBlocks.nth(1)).toContainText(
        "--code 'pair_live_001' --name 'Work Mac' --workspace '~/Code/work' --foreground",
      );
      await expect(commandBlocks.nth(2)).toContainText(
        "--pairing-code 'pair_live_001' --node-name 'Work Mac' && morphz-edge --workspace '~/Code/work' run --target-name 'Work Mac'",
      );

      // Typing must not trigger additional /api/cloud/edge-pairing calls.
      const fetchCountAfterEdit = await page.evaluate(
        () =>
          (
            window as unknown as {
              __pairingFixture: { calls: Array<{ body: unknown }> };
            }
          ).__pairingFixture.calls.length,
      );
      assert.equal(fetchCountAfterEdit, 1);

      // Clearing inputs immediately removes --name and --workspace with zero extra requests.
      await nameInput.fill("");
      await workspaceInput.fill("");
      await expect(commandBlocks.nth(0)).not.toContainText("--name");
      await expect(commandBlocks.nth(0)).not.toContainText("--workspace");
      await expect(commandBlocks.nth(2)).toContainText(
        '--node-name "$(hostname -s)"',
      );
      assert.equal(
        await page.evaluate(
          () =>
            (
              window as unknown as {
                __pairingFixture: { calls: Array<{ body: unknown }> };
              }
            ).__pairingFixture.calls.length,
        ),
        1,
      );

      // Verify expired state on a fresh open: copy disabled, primary regenerate CTA, and preserves typed inputs.
      const pageExpired = await context.newPage();
      await pageExpired.goto(
        `http://127.0.0.1:${address.port}/__add-node-fixture`,
      );
      await pageExpired.evaluate(() => {
        const fx = (
          window as unknown as {
            __pairingFixture: { enqueue(r: unknown): void };
          }
        ).__pairingFixture;
        fx.enqueue({
          code: "pair_expired_001",
          expiresAt: new Date(Date.now() - 5_000).toISOString(),
          serverUrl: "https://morphz.cloud/edge",
          agentId: "agent_test",
          installScriptUrl: "https://morphz.cloud/edge/install",
        });
        fx.enqueue({
          code: "pair_fresh_002",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          serverUrl: "https://morphz.cloud/edge",
          agentId: "agent_test",
          installScriptUrl: "https://morphz.cloud/edge/install",
        });
      });

      await pageExpired.getByRole("button", { name: "打开弹窗" }).click();
      const expiredDialog = pageExpired.locator(".add-node-dialog");
      await expect(expiredDialog.getByText("配对码已过期")).toBeVisible();
      const expiredCopyButtons = expiredDialog.getByRole("button", {
        name: "复制命令",
      });
      await expect(expiredCopyButtons.first()).toBeDisabled();
      const expiredRegenButton = expiredDialog.getByRole("button", {
        name: "重新生成",
      });
      await expect(expiredRegenButton).toHaveAttribute("data-variant", "primary");

      await expiredDialog.getByPlaceholder("默认使用电脑名称").fill("Studio Mac");
      await expiredDialog
        .getByPlaceholder("默认 ~/.morphz/workspace")
        .fill("~/Workspace");
      await expiredRegenButton.click();

      await expect(expiredDialog.locator("pre").first()).toContainText(
        "--code 'pair_fresh_002' --name 'Studio Mac' --workspace '~/Workspace'",
      );
      await expect(
        expiredDialog.getByRole("button", { name: "复制命令" }).first(),
      ).toBeEnabled();
      await expect(
        expiredDialog.getByRole("button", { name: "重新生成" }),
      ).toHaveAttribute("data-variant", "ghost");
      assert.equal(
        await pageExpired.evaluate(
          () =>
            (
              window as unknown as {
                __pairingFixture: { calls: Array<{ body: unknown }> };
              }
            ).__pairingFixture.calls.length,
        ),
        2,
      );

      // Verify mobile layout (390x844): no horizontal overflow inside dialog.
      await page.setViewportSize({ width: 390, height: 844 });
      const overflow = await page.evaluate(() => {
        const dlg = document.querySelector(".add-node-dialog");
        if (!dlg) return null;
        return {
          scrollWidth: dlg.scrollWidth,
          clientWidth: dlg.clientWidth,
        };
      });
      assert.ok(overflow);
      assert.ok(
        overflow.scrollWidth <= overflow.clientWidth + 1,
        `mobile dialog overflowed: scrollWidth=${overflow.scrollWidth}, clientWidth=${overflow.clientWidth}`,
      );

      // Verify local mode: hides cloud sandbox tab, displays detected local host chips,
      // requests localEdge.createPairing once, and live-updates --server-url without extra pairing requests.
      const pageLocal = await context.newPage();
      await pageLocal.addInitScript(`(() => {
        const localCalls = [];
        let preferredHost = "192.168.1.42";
        const stateSnapshot = () => ({
          available: true,
          enabled: true,
          running: true,
          port: 48220,
          listeningPort: 48220,
          preferredHost,
          selectedHost: preferredHost || "192.168.1.42",
          serverUrl: "http://" + (preferredHost || "192.168.1.42") + ":48220",
          hosts: [
            { address: "192.168.1.42", interfaceName: "en0", kind: "lan", label: "局域网 · en0", recommended: true },
            { address: "100.88.12.3", interfaceName: "utun4", kind: "tailscale", label: "Tailscale · utun4", recommended: false },
          ],
          error: null,
        });
        window.__localEdgeCalls = localCalls;
        window.morphzDesktop = {
          localEdge: {
            state: async () => stateSnapshot(),
            onState: () => () => {},
            setEnabled: async () => stateSnapshot(),
            setPreferredHost: async (h) => {
              preferredHost = h;
              localCalls.push({ type: "setPreferredHost", value: h });
              return stateSnapshot();
            },
            refreshHosts: async () => stateSnapshot(),
            createPairing: async (opts) => {
              localCalls.push({ type: "createPairing", value: opts });
              return {
                code: "pair_local_001",
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                serverUrl: "http://192.168.1.42:48220",
                agentId: "local",
                installScriptUrl: "https://morphz.cloud/edge/install",
              };
            },
            listNodes: async () => ({ nextCursor: null, nodes: [] }),
            revokeNode: async () => ({ removed: true, nodeId: "n1" }),
          },
        };
      })();`);
      await pageLocal.goto(`http://127.0.0.1:${address.port}/__add-node-fixture`);
      await pageLocal.getByRole("button", { name: "打开本机弹窗", exact: true }).click();
      const localDlg = pageLocal.locator(".add-node-dialog");
      await expect(localDlg).toBeVisible();
      await expect(localDlg.getByRole("tab", { name: /云端沙盒/ })).toHaveCount(0);
      await expect(localDlg.getByText("监听中 :48220")).toBeVisible();
      await expect(localDlg.locator("pre").first()).toContainText(
        "--server-url 'http://192.168.1.42:48220' --code 'pair_local_001'",
      );

      // Click Tailscale host chip: updates --server-url immediately without triggering another createPairing call.
      await localDlg.getByRole("button", { name: /Tailscale · utun4/ }).click();
      await expect(localDlg.locator("pre").first()).toContainText(
        "--server-url 'http://100.88.12.3:48220' --code 'pair_local_001'",
      );
      await localDlg.getByLabel("本机接入地址").fill("https://my-mac.ts.net");
      await expect(localDlg.locator("pre").first()).toContainText(
        "--server-url 'https://my-mac.ts.net' --code 'pair_local_001'",
      );
      const localPairingCount = await pageLocal.evaluate(() => {
        const calls = (window as unknown as { __localEdgeCalls?: Array<{ type: string }> }).__localEdgeCalls ?? [];
        return calls.filter((c) => c.type === "createPairing").length;
      });
      assert.equal(localPairingCount, 1);
    } finally {
      await browser?.close().catch(() => {});
      await server?.close().catch(() => {});
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
