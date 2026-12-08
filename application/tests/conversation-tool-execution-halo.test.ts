import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";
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

    // 1. Running physical tool while thread is still dialogue_turn -> data-tool-execution="true".
    const runningHtml = render(baseRuntime(), [toolMessage("running")]);
    assert.ok(runningHtml.includes('data-tool-execution="true"'));
    assert.ok(!runningHtml.includes('data-background-execution="true"'));

    // 2. Context-maintenance tool (context_tx) alone does not enable background halo.
    const contextTxHtml = render(baseRuntime(), [
      toolMessage("running", "context_tx"),
    ]);
    assert.ok(!contextTxHtml.includes("data-tool-execution"));

    // 3. Offline or disconnected runtime does not fabricate tool execution halo.
    const offlineHtml = render(
      baseRuntime({ connected: false }),
      [toolMessage("running")],
      false,
      false,
    );
    assert.ok(!offlineHtml.includes("data-tool-execution"));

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
  },
);
