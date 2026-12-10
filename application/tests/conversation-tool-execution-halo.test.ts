import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright";
import { createServer, transformWithOxc } from "vite";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";
import {
  conversationRuntimeSchema,
  type ConversationRuntime,
} from "../packages/core/src/conversation.js";
import {
  liveMessageSchema,
  type LiveMessage,
} from "../packages/core/src/live-conversation.js";
import { initialWorkspace, type Workspace } from "../packages/core/src/model.js";

const stamp = "2026-12-08T10:00:00.000Z";
const scope = { projectId: "first-project", conversationId: "first-project" };

function baseInput() {
  return {
    id: "input-tool-halo",
    projectId: scope.projectId,
    conversationId: scope.conversationId,
    artifactId: null,
    artifactRevision: null,
    selection: "",
    body: "帮我检查一下今天的日记",
    author: { principalId: "local-owner", actantId: "local-human" },
    targetActantId: "morphz-agent",
    createdAt: stamp,
    status: "recorded" as const,
  };
}

function baseRuntime(overrides: Partial<ConversationRuntime> = {}): ConversationRuntime {
  return conversationRuntimeSchema.parse({
    configured: true,
    connected: true,
    model: "deepseek-flash",
    error: "",
    deliveries: [
      {
        inputId: "input-tool-halo",
        state: "running",
        error: null,
        retryable: false,
        cancelRequested: false,
        cancellable: true,
      },
    ],
    messages: [],
    activity: {
      available: true,
      truncated: false,
      threads: [],
    },
    ...overrides,
  });
}

function toolMessage(
  status: "running" | "generating" | "pending" | "completed",
  name = "exec",
): LiveMessage {
  return liveMessageSchema.parse({
    id: `tool-${name}-${status}`,
    projectId: scope.projectId,
    conversationId: scope.conversationId,
    artifactId: null,
    inputId: "input-tool-halo",
    rootId: "root-1",
    createdAt: "2026-12-08T10:00:05.000Z",
    text: "",
    kind: "tool",
    tool: {
      name,
      arguments: '{"cmd":"ls"}',
      status,
    },
  });
}

test(
  "live physical tool execution activates data-tool-execution halo even before thread promotes to execution",
  { timeout: 60_000 },
  async (context) => {
    const cache = mkdtempSync(join(tmpdir(), "morphz-tool-halo-vite-"));
    context.after(() => rmSync(cache, { recursive: true, force: true }));
    const server = await createServer({
      configFile: false,
      root: resolve("apps/web"),
      cacheDir: cache,
      plugins: [react()],
      server: { host: "127.0.0.1", port: 0, fs: { allow: [resolve(".")] } },
    });
    context.after(() => server.close());
    await server.listen();
    const { Conversation } = await server.ssrLoadModule("/src/Conversation.tsx");

    function render(
      rt: ConversationRuntime,
      messages: LiveMessage[],
      streamConnected = true,
      online = true,
    ) {
      const state: Workspace = initialWorkspace(stamp);
      state.inputs.push(baseInput());
      return renderToStaticMarkup(
        createElement(Conversation, {
          inputs: state.inputs,
          state,
          runtime: rt,
          messages,
          streamConnected,
          seenReplies: {},
          onRead: () => {},
          conversationId: scope.conversationId,
          onRetry: async () => {},
          client: {
            online,
            boot: {
              workspace: state,
              runtime: rt,
              actantId: "local-human",
              outputs: [],
              scriptOutputs: [],
              localSavedInputIds: [],
              localInputSubmissions: {},
              capabilities: { teamAuthentication: true },
            },
            contentCatalog: [],
            contentVersionTitle: () => "原对象",
          },
          onOpen: () => {},
          positions: new Map(),
          revealInputId: null,
          onInspect: () => {},
        }),
      );
    }

    // 1. Running physical tool while thread is still dialogue_turn -> data-tool-execution="true" AND inspectable.
    const runningHtml = render(baseRuntime(), [toolMessage("running")]);
    assert.ok(runningHtml.includes('data-tool-execution="true"'));
    assert.ok(!runningHtml.includes('data-background-execution="true"'));
    assert.ok(runningHtml.includes('data-execution-inspectable="true"'));
    assert.ok(runningHtml.includes("查看执行活动：执行中"));
    assert.ok(!runningHtml.includes("data-execution-record="));

    // 2. Context-maintenance tool (context_tx) alone does not enable background halo.
    const contextTxHtml = render(baseRuntime(), [
      toolMessage("running", "context_tx"),
    ]);
    assert.ok(!contextTxHtml.includes("data-tool-execution"));
    assert.ok(!contextTxHtml.includes("data-execution-inspectable"));

    // 3. Offline or disconnected runtime does not fabricate tool execution halo.
    const offlineHtml = render(
      baseRuntime({ connected: false }),
      [toolMessage("running")],
      false,
      false,
    );
    assert.ok(!offlineHtml.includes("data-tool-execution"));
    assert.ok(!offlineHtml.includes("data-execution-inspectable"));

    // 4. Terminal completed delivery clears tool execution halo even if historical tool message stays.
    const completedHtml = render(
      baseRuntime({
        deliveries: [
          {
            inputId: "input-tool-halo",
            state: "completed",
            error: null,
            retryable: false,
            cancelRequested: false,
            cancellable: false,
          },
        ],
      }),
      [toolMessage("completed")],
    );
    assert.ok(!completedHtml.includes("data-tool-execution"));
    assert.ok(!completedHtml.includes("data-execution-inspectable"));

    // 5. Once promoted to an active execution thread, data-background-execution takes over cleanly.
    const promotedHtml = render(
      baseRuntime({
        activity: {
          available: true,
          truncated: false,
          threads: [
            {
              id: "thread-promoted",
              kind: "execution",
              lifecycle: "open",
              phase: "running",
              controlState: "active",
              projectId: scope.projectId,
              conversationId: scope.conversationId,
              inputId: "input-tool-halo",
              rootId: "root-1",
              sessionId: "sess-1",
              contextId: "ctx-1",
              title: "检查日记",
              revision: 1,
              createdAt: stamp,
              updatedAt: stamp,
            },
          ],
        },
      }),
      [toolMessage("running")],
    );
    assert.ok(promotedHtml.includes('data-background-execution="true"'));
    assert.ok(!promotedHtml.includes('data-tool-execution="true"'));
    assert.ok(promotedHtml.includes('data-execution-inspectable="true"'));
  },
);

test(
  "ambient/butterfly backdrop keeps opaque halo cutout mask and clicking running tool message triggers onInspect",
  { timeout: 60_000 },
  async (context) => {
    const tokensCss = readFileSync(resolve("apps/web/src/styles/tokens.css"), "utf8");
    const viewsCss = readFileSync(resolve("apps/web/src/styles/views.css"), "utf8");
    assert.match(tokensCss, /--studio-mask-solid:\s*#000000;/);
    const haloBlock = viewsCss.match(
      /\.conversation\s+\.human-message:is\(\[data-background-execution\],\s*\[data-tool-execution\]\)::before\s*\{[\s\S]*?\}/,
    )?.[0];
    assert.ok(haloBlock, "expected execution halo CSS rule");
    assert.match(haloBlock, /linear-gradient\(var\(--studio-mask-solid\) 0 0\)/);
    assert.doesNotMatch(haloBlock, /linear-gradient\(var\(--studio-canvas\) 0 0\)/);

    const cache = mkdtempSync(join(tmpdir(), "morphz-tool-halo-browser-"));
    context.after(() => rmSync(cache, { recursive: true, force: true }));
    const fixtureCode = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Conversation } from "/src/Conversation.tsx";
${currentAppCSSImports()}

const state = {
  id: "ws-1",
  name: "Morphz",
  projects: [{ id: "first-project", name: "Default", createdAt: "${stamp}" }],
  conversations: [{ id: "first-project", projectId: "first-project", title: "对话", createdAt: "${stamp}" }],
  inputs: [{
    id: "input-tool-halo",
    projectId: "first-project",
    conversationId: "first-project",
    artifactId: null,
    artifactRevision: null,
    selection: "",
    body: "帮我检查一下今天的日记并总结重点",
    author: { principalId: "local-owner", actantId: "local-human" },
    targetActantId: "morphz-agent",
    createdAt: "${stamp}",
    status: "recorded",
  }],
  artifacts: [],
  actants: [],
  schedules: [],
  permissions: {},
};
const runtime = {
  configured: true,
  connected: true,
  model: "deepseek-flash",
  error: "",
  deliveries: [{
    inputId: "input-tool-halo",
    state: "running",
    error: null,
    retryable: false,
    cancelRequested: false,
    cancellable: true,
  }],
  messages: [],
  activity: { available: true, truncated: false, threads: [] },
};
const messages = [{
  id: "tool-exec-running",
  projectId: "first-project",
  conversationId: "first-project",
  artifactId: null,
  inputId: "input-tool-halo",
  rootId: "root-1",
  createdAt: "2026-12-08T10:00:05.000Z",
  text: "",
  kind: "tool",
  tool: { name: "exec", arguments: '{"cmd":"ls"}', status: "running" },
}];

function Fixture() {
  const [inspected, setInspected] = useState("");
  const [theme, setTheme] = useState("dark");
  const [backdrop, setBackdrop] = useState("scenery");
  return (
    <div
      className="app"
      data-ambient-backdrop={backdrop}
      data-ambient-theme={theme}
      data-accent="cyan"
      style={{ padding: 24, minHeight: "100vh" }}
    >
      <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        <button id="toggle-light" onClick={() => {
          document.documentElement.dataset.colorMode = "light";
          document.documentElement.dataset.appearance = "light";
          setTheme("light");
          setBackdrop("butterfly");
        }}>light-butterfly</button>
        <output id="inspected-id">{inspected}</output>
      </div>
      <div className="primary-panel" data-dialogue-canvas="true">
        <div className="exchange-panel">
          <Conversation
            inputs={state.inputs}
            state={state}
            runtime={runtime}
            messages={messages}
            streamConnected={true}
            seenReplies={{}}
            onRead={() => {}}
            conversationId="first-project"
            onRetry={async () => {}}
            client={{
              online: true,
              boot: {
                workspace: state,
                runtime,
                actantId: "local-human",
                outputs: [],
                scriptOutputs: [],
                localSavedInputIds: [],
                localInputSubmissions: {},
                capabilities: { teamAuthentication: true },
              },
              contentCatalog: [],
              contentVersionTitle: () => "原对象",
            }}
            onOpen={() => {}}
            positions={new Map()}
            revealInputId={null}
            onInspect={(id) => setInspected(id)}
          />
        </div>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
`;
    const fixturePlugin = {
      name: "tool-halo-browser-fixture",
      resolveId(id: string) {
        if (id === "/__tool-halo-fixture.tsx") return "\0" + id;
      },
      load(id: string) {
        if (id === "\0/__tool-halo-fixture.tsx") {
          return transformWithOxc(fixtureCode, "/__tool-halo-fixture.tsx", {
            lang: "tsx",
            jsx: { runtime: "automatic" },
          });
        }
      },
      configureServer(server: {
        middlewares: {
          use: (
            fn: (
              req: { url?: string },
              res: { setHeader: (k: string, v: string) => void; end: (b: string) => void },
              next: () => void,
            ) => void,
          ) => void;
        };
      }) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__tool-halo-fixture") {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(`<!doctype html>
<html data-color-mode="dark" data-appearance="dark">
<head><meta charset="utf-8"></head>
<body><div id="root"></div><script type="module" src="/__tool-halo-fixture.tsx"></script></body>
</html>`);
            return;
          }
          next();
        });
      },
    };
    const server = await createServer({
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
      plugins: [fixturePlugin],
      server: { host: "127.0.0.1", port: 0, hmr: false, fs: { allow: [resolve(".")] } },
    });
    context.after(() => server.close());
    await server.listen();
    const addr = server.httpServer?.address();
    assert.ok(addr && typeof addr === "object");

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || undefined,
    });
    context.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.goto(`http://127.0.0.1:${addr.port}/__tool-halo-fixture`, {
      waitUntil: "networkidle",
    });
    assert.deepEqual(pageErrors, []);

    const msg = page.locator('.human-message[data-tool-execution="true"]');
    await msg.waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await msg.getAttribute("data-execution-inspectable"), "true");

    const darkTokens = await msg.evaluate((el) => {
      const app = el.closest(".app")!;
      const appStyle = getComputedStyle(app);
      const pseudoStyle = getComputedStyle(el, "::before");
      return {
        canvas: appStyle.getPropertyValue("--studio-canvas").trim(),
        maskSolid: appStyle.getPropertyValue("--studio-mask-solid").trim(),
        maskImage: pseudoStyle.maskImage,
        maskComposite: pseudoStyle.maskComposite,
        cursor: getComputedStyle(el).cursor,
      };
    });
    assert.match(darkTokens.canvas, /rgba\(14,\s*18,\s*28,\s*0\.58\)/);
    assert.equal(darkTokens.maskSolid, "#000000");
    assert.equal(darkTokens.cursor, "pointer");

    if (process.env.MORPHZ_HALO_SCREENSHOT_DIR) {
      await msg.screenshot({
        path: join(process.env.MORPHZ_HALO_SCREENSHOT_DIR, "tool-halo-dark-scenery.png"),
      });
    }

    await msg.locator("p[data-quotable]").click();
    assert.equal(await page.locator("#inspected-id").textContent(), "input-tool-halo");

    await page.locator("#toggle-light").click();
    await page.waitForTimeout(150);
    const lightMask = await msg.evaluate((el) => {
      const app = el.closest(".app")!;
      const appStyle = getComputedStyle(app);
      return {
        canvas: appStyle.getPropertyValue("--studio-canvas").trim(),
        maskSolid: appStyle.getPropertyValue("--studio-mask-solid").trim(),
      };
    });
    assert.match(lightMask.canvas, /rgba\(255,\s*255,\s*255,\s*0\.72\)/);
    assert.equal(lightMask.maskSolid, "#000000");

    if (process.env.MORPHZ_HALO_SCREENSHOT_DIR) {
      await msg.screenshot({
        path: join(process.env.MORPHZ_HALO_SCREENSHOT_DIR, "tool-halo-light-cosmos.png"),
      });
    }
  },
);
