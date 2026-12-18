import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

type BridgeModule = {
  discoverMorphzUrl: (
    env?: NodeJS.ProcessEnv,
    options?: { dataDirs?: string[]; homeDir?: string; platform?: NodeJS.Platform },
  ) => string | null;
  extractConversationIdFromOutput: (text: unknown) => string | null;
  dispatchToAntigravityUi: (
    invocation: {
      id: string;
      prompt: string;
      cwd?: string | null;
      resumedSessionId?: string | null;
    },
    env?: NodeJS.ProcessEnv,
    deps?: Record<string, unknown>,
  ) => Promise<{ externalSessionId: string; outputText: string }>;
  runBridgeLoop: (options?: Record<string, unknown>) => Promise<void>;
};

const {
  discoverMorphzUrl,
  dispatchToAntigravityUi,
  extractConversationIdFromOutput,
  runBridgeLoop,
} = (await import(
  new URL("../apps/desktop/antigravity-ui-bridge.mjs", import.meta.url).href
)) as BridgeModule;

test("discoverMorphzUrl prefers MORPHZ_URL and falls back to local-api.json discovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bridge-discover-"));
  try {
    writeFileSync(
      join(dir, "local-api.json"),
      JSON.stringify({ host: "127.0.0.1", port: 49123 }),
    );
    assert.equal(
      discoverMorphzUrl({ MORPHZ_URL: "http://127.0.0.1:41000/" }, { dataDirs: [dir] }),
      "http://127.0.0.1:41000",
    );
    assert.equal(
      discoverMorphzUrl({}, { dataDirs: [dir] }),
      "http://127.0.0.1:49123",
    );
    assert.equal(discoverMorphzUrl({}, { dataDirs: [join(dir, "missing")] }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatchToAntigravityUi drives new/resumed sessions via agentapi and ConversationService", async () => {
  assert.equal(
    extractConversationIdFromOutput(
      '{"conversationId":"11111111-2222-3333-4444-555555555555"}',
    ),
    "11111111-2222-3333-4444-555555555555",
  );

  let getCount = 0;
  const mockLs = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/product.v1.ConversationService/GetConversation") {
      getCount += 1;
      res.end(
        JSON.stringify({
          id: "conv-uuid-1",
          state: {
            runState: getCount >= 2 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING",
            summary: "处理完成",
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) =>
    mockLs.listen(0, "127.0.0.1", () => resolve()),
  );

  try {
    const addr = mockLs.address();
    assert.ok(addr && typeof addr === "object");
    const calls: string[][] = [];
    const progressEvents: string[] = [];

    const result = await dispatchToAntigravityUi(
      {
        id: "inv_1",
        prompt: "检查当前仓库状态",
        cwd: "/tmp/repo",
        resumedSessionId: null,
      },
      {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${addr.port}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_test",
      },
      {
        pollIntervalMs: 5,
        onProgress: (p: { progressText?: string }) => {
          if (p.progressText) progressEvents.push(p.progressText);
        },
        execAgentApi: async (args: string[]) => {
          calls.push(args);
          if (args[0] === "new-conversation") {
            return { stdout: "conv-uuid-1\n", stderr: "" };
          }
          return { stdout: "Antigravity 已完成工作区检查。", stderr: "" };
        },
      },
    );

    assert.deepEqual(calls[0], ["new-conversation"]);
    assert.equal(calls[1]?.[0], "send-message");
    assert.equal(calls[1]?.[1], "conv-uuid-1");
    assert.match(calls[1]?.[2] ?? "", /工作目录: \/tmp\/repo/);
    assert.equal(result.externalSessionId, "conv-uuid-1");
    assert.equal(result.outputText, "Antigravity 已完成工作区检查。");
    assert.equal(getCount, 2);
    assert.ok(progressEvents.length >= 1);
  } finally {
    await new Promise<void>((resolve) => mockLs.close(() => resolve()));
  }
});

test("runBridgeLoop polls Morphz bridge endpoint and reports execution result", async () => {
  const reports: Array<Record<string, unknown>> = [];
  let pollCount = 0;

  const mockMorphz = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/api/platform/collaborators/bridge/poll")) {
      pollCount += 1;
      res.end(
        JSON.stringify({
          invocations:
            pollCount === 1
              ? [
                  {
                    id: "inv_bridge_1",
                    prompt: "继续完成接口联调",
                    cwd: "/tmp/project",
                    resumedSessionId: "prev-conv-1",
                  },
                ]
              : [],
        }),
      );
      return;
    }
    if (
      req.url ===
      "/api/platform/collaborators/bridge/invocations/inv_bridge_1/report"
    ) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      reports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.end(JSON.stringify({ id: "inv_bridge_1", status: "completed" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) =>
    mockMorphz.listen(0, "127.0.0.1", () => resolve()),
  );

  try {
    const addr = mockMorphz.address();
    assert.ok(addr && typeof addr === "object");
    await runBridgeLoop({
      env: {},
      token: "mz_col_test",
      morphzUrl: `http://127.0.0.1:${addr.port}`,
      waitSeconds: 0,
      maxPolls: 1,
      dispatchDeps: {
        execAgentApi: async (args: string[]) => {
          assert.equal(args[0], "send-message");
          assert.equal(args[1], "prev-conv-1");
          return { stdout: "联调已通过。", stderr: "" };
        },
      },
    });
    const finalReport = reports.find((r) => r.status === "completed");
    assert.ok(finalReport);
    assert.equal(finalReport.externalSessionId, "prev-conv-1");
    assert.equal(finalReport.outputText, "联调已通过。");
  } finally {
    await new Promise<void>((resolve) => mockMorphz.close(() => resolve()));
  }
});
