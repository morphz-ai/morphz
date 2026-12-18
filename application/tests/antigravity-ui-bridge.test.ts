import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { CollaboratorInvoker } from "../packages/application/src/collaborator-invoker.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";

type BridgeModule = {
  discoverMorphzUrl: (
    env?: NodeJS.ProcessEnv,
    options?: { dataDirs?: string[]; homeDir?: string; platform?: NodeJS.Platform },
  ) => string | null;
  extractConversationIdFromOutput: (text: unknown) => string | null;
  extractDirectReplyText: (text: unknown) => string | null;
  readTranscriptLastReply: (
    conversationId: string,
    options?: { brainDir?: string; homeDir?: string },
  ) => string | null;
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
  extractDirectReplyText,
  readTranscriptLastReply,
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

test("dispatchToAntigravityUi uses single new-conversation flag form, ignores raw JSON receipts, and extracts transcript reply", async () => {
  assert.equal(
    extractConversationIdFromOutput(
      '{"response":{"conversationId":"11111111-2222-3333-4444-555555555555"}}',
    ),
    "11111111-2222-3333-4444-555555555555",
  );
  assert.equal(
    extractDirectReplyText('{"response":{"conversationId":"abc"}}'),
    null,
  );
  assert.equal(
    extractDirectReplyText("11111111-2222-3333-4444-555555555555"),
    null,
  );
  assert.equal(extractDirectReplyText("直接回复正文"), "直接回复正文");

  const dir = mkdtempSync(join(tmpdir(), "morphz-bridge-transcript-"));
  const convId = "11111111-2222-3333-4444-555555555555";
  const logDir = join(dir, convId, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    join(logDir, "transcript.jsonl"),
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "read_file" }],
        content: "中间思考",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        content: "工作区检查通过，无未提交风险。",
      }),
    ].join("\n") + "\n",
  );

  let getCount = 0;
  const mockLs = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/product.v1.ConversationService/GetConversation") {
      getCount += 1;
      res.end(
        JSON.stringify({
          id: convId,
          state: {
            runState: getCount >= 2 ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING",
            summary: "摘要回退",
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
        prompt: "检查当前仓库状态\n第二行详情",
        cwd: "/tmp/repo",
        resumedSessionId: null,
      },
      {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${addr.port}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_test",
      },
      {
        brainDir: dir,
        pollIntervalMs: 5,
        onProgress: (p: { progressText?: string }) => {
          if (p.progressText) progressEvents.push(p.progressText);
        },
        execAgentApi: async (args: string[]) => {
          calls.push(args);
          return {
            stdout: JSON.stringify({ response: { conversationId: convId } }),
            stderr: "",
          };
        },
      },
    );

    // Single new-conversation call with --title=... and -- <prompt>, never raw JSON in outputText
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[0], "new-conversation");
    assert.equal(calls[0]?.[1], "--title=检查当前仓库状态");
    assert.equal(calls[0]?.[2], "--");
    assert.match(calls[0]?.[3] ?? "", /工作目录: \/tmp\/repo/);
    assert.equal(result.externalSessionId, convId);
    assert.equal(result.outputText, "工作区检查通过，无未提交风险。");
    assert.equal(getCount, 2);
    assert.ok(progressEvents.length >= 1);

    // Resumed conversation uses send-message --as-user -- and falls back cleanly if rejected
    const resumedCalls: string[][] = [];
    const resumed = await dispatchToAntigravityUi(
      {
        id: "inv_2",
        prompt: "继续核对测试",
        cwd: "/tmp/repo",
        resumedSessionId: convId,
      },
      {},
      {
        brainDir: dir,
        execAgentApi: async (args: string[]) => {
          resumedCalls.push(args);
          if (args.includes("--as-user")) {
            throw new Error("--as-user is only available to sidecars");
          }
          return { stdout: "", stderr: "" };
        },
      },
    );
    assert.deepEqual(resumedCalls[0], [
      "send-message",
      "--as-user",
      "--",
      convId,
      "继续核对测试",
    ]);
    assert.deepEqual(resumedCalls[1], [
      "send-message",
      "--",
      convId,
      "继续核对测试",
    ]);
    assert.equal(resumed.outputText, "工作区检查通过，无未提交风险。");
    assert.equal(
      readTranscriptLastReply(convId, { brainDir: dir }),
      "工作区检查通过，无未提交风险。",
    );
  } finally {
    await new Promise<void>((resolve) => mockLs.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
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
          assert.deepEqual(args, [
            "send-message",
            "--as-user",
            "--",
            "prev-conv-1",
            "继续完成接口联调",
          ]);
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

test("spawned antigravity-ui-bridge.mjs connects to real Morphz HTTP server and completes invocation end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bridge-e2e-"));
  const repoDir = join(dir, "repo");
  const fakeHome = join(dir, "home");
  const fakeBin = join(dir, "bin");
  const convId = "22222222-3333-4444-5555-666666666666";
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(
    join(fakeHome, ".gemini", "antigravity", "brain", convId, ".system_generated", "logs"),
    { recursive: true },
  );
  writeFileSync(
    join(
      fakeHome,
      ".gemini",
      "antigravity",
      "brain",
      convId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    ),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "真实进程桥接闭环验证完成。",
    }) + "\n",
  );

  // Fake agentapi binary that prints official JSON receipt on stdout
  const fakeAgentApi = join(fakeBin, "agentapi");
  writeFileSync(
    fakeAgentApi,
    [
      "#!/bin/sh",
      'if [ "$1" = "new-conversation" ]; then',
      `  echo '{"response":{"conversationId":"${convId}"}}'`,
      "  exit 0",
      "fi",
      'echo "unexpected args: $@" >&2',
      "exit 1",
    ].join("\n"),
    "utf8",
  );
  chmodSync(fakeAgentApi, 0o755);

  const transport = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(dir, transport);
  const invoker = new CollaboratorInvoker({
    platform: domains.content.platform,
  });
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    collaboratorInvoker: invoker,
  });
  const webRoot = join(dir, "web");
  mkdirSync(webRoot, { recursive: true });
  const server = createAppServer(transport, {
    port: 0,
    webRoot,
    application: app,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    collaboratorInvoker: invoker,
  });

  let bridgeProc: ReturnType<typeof spawn> | null = null;
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const owner = app.session(localAccess, () => {});
    const collab = await owner.createCollaborator({
      name: "Antigravity",
      kind: "agent",
      outboundDriver: "agy",
      outboundDefaultCwd: repoDir,
    });
    const ownerToken = await owner.createApiToken({ name: "owner-e2e" });

    bridgeProc = spawn(
      process.execPath,
      [resolve("apps/desktop/antigravity-ui-bridge.mjs")],
      {
        env: {
          PATH: `${fakeBin}:/usr/bin:/bin`,
          HOME: fakeHome,
          MORPHZ_URL: baseUrl,
          MORPHZ_TOKEN: collab.plaintext,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    // Wait until bridge-status reports ui-bridge online
    let online = false;
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(
        `${baseUrl}/api/platform/collaborators/${collab.collaborator.id}/bridge-status`,
        { headers: { Authorization: `Bearer ${ownerToken.plaintext}` } },
      );
      const status = (await res.json()) as { connected: boolean; mode: string };
      if (status.connected && status.mode === "ui-bridge") {
        online = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(online, true);

    // Trigger direct invocation via Morphz HTTP API
    const invokeRes = await fetch(
      `${baseUrl}/api/platform/collaborators/${collab.collaborator.id}/invoke`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken.plaintext}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "执行桥接验证",
          workingDirectory: repoDir,
          permissionMode: "workspace-write",
        }),
      },
    );
    assert.equal(invokeRes.status, 200);
    const created = (await invokeRes.json()) as { id: string; status: string };

    // Wait for spawned bridge process to complete execution & report back
    let settled: {
      id: string;
      status: string;
      externalSessionId: string | null;
      outputText: string | null;
    } | null = null;
    for (let i = 0; i < 60; i += 1) {
      const listRes = await fetch(
        `${baseUrl}/api/platform/collaborators/${collab.collaborator.id}/invocations`,
        { headers: { Authorization: `Bearer ${ownerToken.plaintext}` } },
      );
      const items = (await listRes.json()) as Array<{
        id: string;
        status: string;
        externalSessionId: string | null;
        outputText: string | null;
      }>;
      const hit = items.find((item) => item.id === created.id);
      if (hit && hit.status === "completed") {
        settled = hit;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(settled);
    assert.equal(settled.externalSessionId, convId);
    assert.equal(settled.outputText, "真实进程桥接闭环验证完成。");
  } finally {
    if (bridgeProc && !bridgeProc.killed) {
      bridgeProc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          bridgeProc?.kill("SIGKILL");
          resolve();
        }, 1500);
        bridgeProc!.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    invoker.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    await transport.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
