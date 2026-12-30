import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  defaultMorphzDataDirs: (
    home?: string,
    platform?: NodeJS.Platform,
    env?: NodeJS.ProcessEnv,
  ) => string[];
  discoverMorphzUrl: (
    env?: NodeJS.ProcessEnv,
    options?: {
      dataDirs?: string[];
      homeDir?: string;
      platform?: NodeJS.Platform;
      checkPid?: boolean;
      isProcessAlive?: (pid: number) => boolean;
    },
  ) => string | null;
  listAntigravityConversations: (
    env?: NodeJS.ProcessEnv,
    deps?: Record<string, unknown>,
  ) => Promise<Array<{ id: string; title: string; projectId: string | null; updatedAt: string | null }> | null>;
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
  watchAntigravityTurn: (
    target: Record<string, unknown>,
    env?: NodeJS.ProcessEnv,
    deps?: Record<string, unknown>,
  ) => Promise<{ externalSessionId: string; outputText: string | null; stoppedRemotely?: boolean }>;
  runBridgeLoop: (options?: Record<string, unknown>) => Promise<{ exitReason: string }>;
};

const {
  defaultMorphzDataDirs,
  discoverMorphzUrl,
  listAntigravityConversations,
  dispatchToAntigravityUi,
  watchAntigravityTurn,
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
    if (req.url === "/product.v1.ConversationService/ListConversations") {
      res.end(JSON.stringify({ conversations: [] }));
      return;
    }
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
      const patch = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      reports.push(patch);
      res.end(JSON.stringify({ id: "inv_bridge_1", status: patch.status ?? "running" }));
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
    for (let i = 0; i < 120; i += 1) {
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

test("discoverMorphzUrl covers center/dev dirs, filters dead PIDs, picks latest startedAt, and runBridgeLoop rediscovers changed port & syncs sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bridge-center-"));
  const fakeHome = join(dir, "home");
  const prodCenterDir = join(fakeHome, "Library", "Application Support", "Morphz", "center");
  const devCenterDir = join(
    fakeHome,
    "Library",
    "Application Support",
    "MorphzWork-development",
    "center",
  );
  mkdirSync(prodCenterDir, { recursive: true });
  mkdirSync(devCenterDir, { recursive: true });

  const darwinDirs = defaultMorphzDataDirs(fakeHome, "darwin", {});
  assert.ok(darwinDirs.includes(prodCenterDir));
  assert.ok(darwinDirs.includes(devCenterDir));

  // Dead PID entry should be skipped even with newer startedAt
  writeFileSync(
    join(prodCenterDir, "local-api.json"),
    JSON.stringify({
      url: "http://127.0.0.1:41111",
      pid: 999999,
      startedAt: "2026-12-18T03:00:00.000Z",
    }),
  );
  writeFileSync(
    join(devCenterDir, "local-api.json"),
    JSON.stringify({
      url: "http://127.0.0.1:42222",
      pid: process.pid,
      startedAt: "2026-12-18T02:25:00.000Z",
    }),
  );
  assert.equal(
    discoverMorphzUrl(
      {},
      {
        homeDir: fakeHome,
        platform: "darwin",
        isProcessAlive: (pid) => pid === process.pid,
      },
    ),
    "http://127.0.0.1:42222",
  );

  // If both are alive, latest startedAt wins
  writeFileSync(
    join(prodCenterDir, "local-api.json"),
    JSON.stringify({
      url: "http://127.0.0.1:43333",
      pid: process.pid,
      startedAt: "2026-12-18T04:00:00.000Z",
    }),
  );
  assert.equal(
    discoverMorphzUrl(
      {},
      {
        homeDir: fakeHome,
        platform: "darwin",
        isProcessAlive: (pid) => pid === process.pid,
      },
    ),
    "http://127.0.0.1:43333",
  );

  // Verify ListConversations extraction
  const mockLs = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/product.v1.ConversationService/ListConversations") {
      res.end(
        JSON.stringify({
          conversations: [
            {
              id: "conv-old",
              annotations: { title: "商业" },
              metadata: { projectId: "proj-1" },
              state: { updateTime: "2026-12-18T01:00:00.000Z" },
            },
            {
              id: "conv-new",
              annotations: { title: "桌面" },
              metadata: { projectId: "proj-1" },
              state: { updateTime: "2026-12-18T02:00:00.000Z" },
            },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => mockLs.listen(0, "127.0.0.1", () => resolve()));

  // Server 2 (new port after restart) receives synced sessions + poll
  const syncedPayloads: Array<{ driver: string; sessions: Array<{ id: string; title: string }> }> = [];
  let server2Polls = 0;
  const server2 = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/platform/collaborators/bridge/sessions" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      syncedPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.end(JSON.stringify({ ok: true, count: 2 }));
      return;
    }
    if (req.url?.startsWith("/api/platform/collaborators/bridge/poll")) {
      server2Polls += 1;
      res.end(JSON.stringify({ invocations: [] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", () => resolve()));

  try {
    const lsAddr = mockLs.address() as { port: number };
    const s2Addr = server2.address() as { port: number };

    const listed = await listAntigravityConversations({
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsAddr.port}`,
      ANTIGRAVITY_CSRF_TOKEN: "csrf_sync",
    });
    assert.deepEqual(
      listed?.map((s) => `${s.id}:${s.title}`),
      ["conv-new:桌面", "conv-old:商业"],
    );

    // Start with missing local-api.json -> wait -> rewrite on Poll 2 -> reconnect to server2 and sync sessions
    rmSync(prodCenterDir, { recursive: true, force: true });
    rmSync(devCenterDir, { recursive: true, force: true });
    mkdirSync(devCenterDir, { recursive: true });

    let discoverCalls = 0;
    let wroteDelayedConfig = false;
    const origPollDirs = [devCenterDir];
    await runBridgeLoop({
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsAddr.port}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_sync",
      },
      token: "mz_col_sync",
      dataDirs: origPollDirs,
      waitSeconds: 0,
      maxPolls: 2,
      retryBackoffMs: 120,
      fetchImpl: async (input: string, init?: RequestInit) => {
        discoverCalls += 1;
        const res = await globalThis.fetch(input, init);
        // Write local-api.json only after poll #1's LS check finishes and
        // its synchronous missing-URL check throws into backoff.
        if (!wroteDelayedConfig && discoverCalls === 1) {
          wroteDelayedConfig = true;
          setTimeout(() => {
            writeFileSync(
              join(devCenterDir, "local-api.json"),
              JSON.stringify({
                url: `http://127.0.0.1:${s2Addr.port}`,
                pid: process.pid,
                startedAt: "2026-12-18T05:00:00.000Z",
              }),
            );
          }, 30);
        }
        return res;
      },
      isProcessAlive: (pid: number) => pid === process.pid,
    });
    assert.equal(server2Polls, 1);
    assert.ok(discoverCalls >= 2);
    assert.equal(syncedPayloads[0]?.sessions[0]?.id, "conv-new");
  } finally {
    await new Promise<void>((resolve) => mockLs.close(() => resolve()));
    await new Promise<void>((resolve) => server2.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spawned antigravity-ui-bridge.mjs stays alive while local-api.json is absent and auto-connects once written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bridge-wait-"));
  const dataDir = join(dir, "center");
  const fakeHome = join(dir, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  let polled = false;
  let pollResolve!: () => void;
  const pollSeen = new Promise<void>((resolve) => {
    pollResolve = resolve;
  });

  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/api/platform/collaborators/bridge/poll")) {
      if (!polled) {
        polled = true;
        pollResolve();
      }
      res.end(JSON.stringify({ invocations: [] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));

  let proc: ReturnType<typeof spawn> | null = null;
  try {
    const addr = server.address() as { port: number };
    proc = spawn(
      process.execPath,
      [resolve("apps/desktop/antigravity-ui-bridge.mjs")],
      {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: fakeHome,
          MORPHZ_APP_DATA_DIR: dataDir,
          MORPHZ_TOKEN: "mz_col_keepalive",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    // Wait 150ms without local-api.json: must stay alive (regression guard against timer.unref exiting 0)
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(proc.exitCode, null);
    assert.equal(proc.signalCode, null);

    // Write local-api.json and verify bridge connects within backoff window (1s)
    writeFileSync(
      join(dataDir, "local-api.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${addr.port}`,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      }),
    );

    await Promise.race([
      pollSeen,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("bridge did not auto-connect after local-api.json appeared")), 4000),
      ),
    ]);
    assert.equal(polled, true);
  } finally {
    if (proc && !proc.killed) {
      proc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc?.kill("SIGKILL");
          resolve();
        }, 1500);
        proc!.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatchToAntigravityUi never returns a stale prior-turn reply on unchanged timeout, error turn, or abort", async () => {
  const output = mkdtempSync(join(tmpdir(), "morphz-bridge-stale-"));
  const row = (step_index: number, type: string, status: string, content: string) =>
    JSON.stringify({ step_index, type, status, content }) + "\n";
  try {
    for (const scenario of ["unchanged", "new-error", "new-reply"] as const) {
      const dir = join(output, scenario, ".system_generated", "logs");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "transcript.jsonl");
      writeFileSync(file, row(1, "PLANNER_RESPONSE", "DONE", "OLD-A"));
      let sent = 0;
      const run = () =>
        dispatchToAntigravityUi(
          {
            id: `inv_${scenario}`,
            resumedSessionId: scenario,
            prompt: "NEW-REQUEST",
          },
          {
            ANTIGRAVITY_LS_ADDRESS: "mock.invalid",
            ANTIGRAVITY_CSRF_TOKEN: "dummy",
          },
          {
            brainDir: output,
            pollIntervalMs: 5,
            pollTimeoutMs: 120,
            execAgentApi: async () => {
              sent += 1;
              if (scenario !== "unchanged") {
                appendFileSync(
                  file,
                  row(2, "USER_INPUT", "DONE", "NEW-REQUEST") +
                    row(
                      3,
                      "PLANNER_RESPONSE",
                      scenario === "new-error" ? "ERROR" : "DONE",
                      scenario === "new-error" ? "" : "NEW-REPLY",
                    ),
                );
              }
              return { stdout: "", stderr: "" };
            },
            fetchImpl: async () => ({
              ok: true,
              json: async () => ({
                state: {
                  runState: "RUN_STATE_IDLE",
                  updateTime:
                    sent && scenario !== "unchanged"
                      ? "2026-01-01T00:01:00Z"
                      : "2026-01-01T00:00:00Z",
                },
              }),
            }),
          },
        );

      if (scenario === "new-reply") {
        const reply = await run();
        assert.equal(sent, 1);
        assert.equal(reply.outputText, "NEW-REPLY");
      } else {
        await assert.rejects(run);
        assert.equal(sent, 1);
      }
    }

    // Aborting during polling must also reject rather than falling through to OLD-A
    const abortDir = join(output, "aborted", ".system_generated", "logs");
    mkdirSync(abortDir, { recursive: true });
    writeFileSync(join(abortDir, "transcript.jsonl"), row(1, "PLANNER_RESPONSE", "DONE", "OLD-A"));
    const ac = new AbortController();
    await assert.rejects(() =>
      dispatchToAntigravityUi(
        { id: "inv_abort", resumedSessionId: "aborted", prompt: "NEW-REQUEST" },
        { ANTIGRAVITY_LS_ADDRESS: "mock.invalid", ANTIGRAVITY_CSRF_TOKEN: "dummy" },
        {
          brainDir: output,
          pollIntervalMs: 50,
          pollTimeoutMs: 5000,
          signal: ac.signal,
          execAgentApi: async () => ({ stdout: "", stderr: "" }),
          fetchImpl: async () => {
            ac.abort();
            return {
              ok: true,
              json: async () => ({
                state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-01-01T00:00:00Z" },
              }),
            };
          },
        },
      ),
    );
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("runBridgeLoop stops immediately when parent process exits (even mid-long-poll)", async () => {
  let currentPpid = 4242;
  let parentAlive = true;
  let abortedDuringPoll = false;
  let pollStarted!: () => void;
  const pollStartedPromise = new Promise<void>((resolve) => {
    pollStarted = resolve;
  });

  const loopPromise = runBridgeLoop({
    env: {},
    token: "mz_col_parent",
    morphzUrl: "http://127.0.0.1:49999",
    waitSeconds: 25,
    watchParent: true,
    parentCheckIntervalMs: 15,
    getPpid: () => currentPpid,
    isParentAlive: () => parentAlive,
    fetchImpl: async (_input: string, init?: RequestInit) => {
      pollStarted();
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedDuringPoll = true;
          reject(new Error("aborted"));
        });
      });
      throw new Error("unreachable");
    },
  });

  await pollStartedPromise;
  parentAlive = false;
  currentPpid = 1;
  const result = await loopPromise;
  assert.equal(result.exitReason, "parent-exited");
  assert.equal(abortedDuringPoll, true);
});

test("runBridgeLoop never polls Morphz while Antigravity LS is unreachable and exits after threshold", async () => {
  let morphzPolls = 0;
  let lsCalls = 0;

  const result = await runBridgeLoop({
    env: {
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:53660",
      ANTIGRAVITY_CSRF_TOKEN: "csrf_dead",
    },
    token: "mz_col_ls_dead",
    morphzUrl: "http://127.0.0.1:49999",
    waitSeconds: 0,
    retryBackoffMs: 5,
    initialLsFailureExitThreshold: 3,
    fetchImpl: async (input: string) => {
      if (input.includes("/product.v1.ConversationService/ListConversations")) {
        lsCalls += 1;
        throw new Error("fetch failed: ECONNREFUSED");
      }
      if (input.includes("/api/platform/collaborators/bridge/poll")) {
        morphzPolls += 1;
      }
      return {
        ok: true,
        json: async () => ({ invocations: [] }),
        text: async () => "",
      };
    },
  });

  assert.equal(result.exitReason, "ls-unreachable");
  assert.equal(lsCalls, 3);
  assert.equal(morphzPolls, 0);
});

test("runBridgeLoop exits cleanly when Morphz reports superseded", async () => {
  let sentInstanceHeader: string | null = null;
  let sentStartedHeader: string | null = null;

  const result = await runBridgeLoop({
    env: {},
    token: "mz_col_superseded",
    morphzUrl: "http://127.0.0.1:49999",
    instanceId: "inst-old",
    startedAtMs: 1700000000000,
    waitSeconds: 0,
    fetchImpl: async (input: string, init?: RequestInit) => {
      if (input.includes("/api/platform/collaborators/bridge/poll")) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        sentInstanceHeader = headers["X-Morphz-Bridge-Instance"] ?? null;
        sentStartedHeader = headers["X-Morphz-Bridge-Started-At"] ?? null;
        return {
          ok: true,
          json: async () => ({ invocations: [], superseded: true }),
          text: async () => "",
        };
      }
      throw new Error(`unexpected fetch: ${input}`);
    },
  });

  assert.equal(result.exitReason, "superseded");
  assert.equal(sentInstanceHeader, "inst-old");
  assert.equal(sentStartedHeader, "1700000000000");
});

test("dispatchToAntigravityUi does not retry send-message without --as-user on RPC transport failure", async () => {
  const calls: string[][] = [];
  const transportError =
    'Warning: failed to record sidecar event: rpc error: code = Unavailable desc = connection error: desc = "transport: Error while dialing: dial tcp [::1]:53660: connect: connection refused"';

  await assert.rejects(
    () =>
      dispatchToAntigravityUi(
        {
          id: "inv_transport",
          prompt: "ping",
          cwd: "/tmp/repo",
          resumedSessionId: "2af49678-74aa-4633-acd0-75b82627144a",
        },
        {},
        {
          execAgentApi: async (args: string[]) => {
            calls.push(args);
            throw new Error(transportError);
          },
        },
      ),
    /connection refused/i,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    "send-message",
    "--as-user",
    "--",
    "2af49678-74aa-4633-acd0-75b82627144a",
    "ping",
  ]);
});

test("runBridgeLoop sends immediate dispatched ack with baseline checkpoint, resumes watch without re-sending, stops on remote terminal, retries terminal report on port change, and anchors queued transcript replies", async () => {
  const brainDir = mkdtempSync(join(tmpdir(), "morphz-bridge-resume-"));
  const convId = "33333333-4444-5555-6666-777777777777";
  const logDir = join(brainDir, convId, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const transcriptPath = join(logDir, "transcript.jsonl");
  writeFileSync(
    transcriptPath,
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "PRIOR-TURN" }) + "\n",
  );

  // 1. Two-phase dispatched ack + no premature timeout while active + transcript prompt anchoring
  const phaseReports: Array<Record<string, unknown>> = [];
  let lsPollCount = 0;
  let sendCalls = 0;
  const mockLs = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/product.v1.ConversationService/ListConversations") {
      res.end(JSON.stringify({ conversations: [] }));
      return;
    }
    if (req.url === "/product.v1.ConversationService/GetConversation") {
      lsPollCount += 1;
      const done = lsPollCount >= 5;
      if (done) {
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "PRIOR-TURN" }),
            JSON.stringify({ step_index: 2, type: "USER_INPUT", status: "DONE", content: "FIRST-QUEUED-TASK" }),
            JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "WRONG-REPLY-A" }),
            JSON.stringify({ step_index: 4, type: "USER_INPUT", status: "DONE", content: "SECOND-TASK-MARKER" }),
            JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "EXACT-REPLY-B" }),
          ].join("\n") + "\n",
        );
      }
      res.end(
        JSON.stringify({
          id: convId,
          state: {
            runState: done ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING",
            updateTime: done ? "2026-12-30T07:05:00Z" : "2026-12-30T07:00:00Z",
            summary: done ? "已完成" : `运行中 #${lsPollCount}`,
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => mockLs.listen(0, "127.0.0.1", () => resolve()));

  const mockMorphz = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/api/platform/collaborators/bridge/poll")) {
      res.end(
        JSON.stringify({
          invocations: [
            {
              id: "inv_two_phase",
              prompt: "SECOND-TASK-MARKER\n详细内容",
              cwd: "/tmp/repo",
              resumedSessionId: convId,
              bridgeAction: "dispatch",
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/api/platform/collaborators/bridge/invocations/inv_two_phase/report") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      phaseReports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.end(JSON.stringify({ id: "inv_two_phase", status: "running" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => mockMorphz.listen(0, "127.0.0.1", () => resolve()));

  // 2. resume_watch NEVER calls execAgentApi and picks up completed output cleanly
  const resumeReports: Array<Record<string, unknown>> = [];
  let resumeSendCalls = 0;
  const resumeMorphz = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/api/platform/collaborators/bridge/poll")) {
      res.end(
        JSON.stringify({
          invocations: [
            {
              id: "inv_resume_1",
              prompt: "SECOND-TASK-MARKER",
              cwd: "/tmp/repo",
              externalSessionId: convId,
              resumedSessionId: convId,
              bridgeAction: "resume_watch",
              watchCheckpoint: {
                baselineByteOffset: 10,
                baselineStepIndex: 1,
                baselineUpdateTime: "2026-12-30T07:00:00Z",
                baselineSummary: null,
              },
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/api/platform/collaborators/bridge/invocations/inv_resume_1/report") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      resumeReports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.end(JSON.stringify({ id: "inv_resume_1", status: "completed" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => resumeMorphz.listen(0, "127.0.0.1", () => resolve()));

  // 3. Remote cancellation reported via progress stops watching cleanly without terminal overwrite
  const cancelReports: Array<Record<string, unknown>> = [];
  let cancelLsPolls = 0;
  const cancelLs = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/product.v1.ConversationService/ListConversations") {
      res.end(JSON.stringify({ conversations: [] }));
      return;
    }
    if (req.url === "/product.v1.ConversationService/GetConversation") {
      cancelLsPolls += 1;
      res.end(JSON.stringify({ id: convId, state: { runState: "RUN_STATE_RUNNING", summary: "工作中" } }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => cancelLs.listen(0, "127.0.0.1", () => resolve()));

  const cancelMorphz = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/api/platform/collaborators/bridge/poll")) {
      res.end(
        JSON.stringify({
          invocations: [
            {
              id: "inv_cancel_remote",
              prompt: "CANCEL-ME",
              cwd: "/tmp/repo",
              externalSessionId: convId,
              resumedSessionId: convId,
              bridgeAction: "resume_watch",
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/api/platform/collaborators/bridge/invocations/inv_cancel_remote/report") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      cancelReports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.end(JSON.stringify({ id: "inv_cancel_remote", status: "cancelled" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => cancelMorphz.listen(0, "127.0.0.1", () => resolve()));

  // 4. Terminal report survives temporary Morphz port change via rediscovery retry
  const dataDir = mkdtempSync(join(tmpdir(), "morphz-bridge-retry-"));
  const retryReports: Array<Record<string, unknown>> = [];
  let firstPortPollSeen = false;
  const morphzA = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/api/platform/collaborators/bridge/poll")) {
      firstPortPollSeen = true;
      res.end(
        JSON.stringify({
          invocations: [
            {
              id: "inv_retry_term",
              prompt: "SECOND-TASK-MARKER",
              cwd: "/tmp/repo",
              externalSessionId: convId,
              resumedSessionId: convId,
              bridgeAction: "resume_watch",
              watchCheckpoint: { baselineByteOffset: 10, baselineStepIndex: 1 },
            },
          ],
        }),
      );
      return;
    }
    // Fail terminal report on old port to simulate Morphz restart
    res.statusCode = 503;
    res.end(JSON.stringify({ error: "restarting" }));
  });
  await new Promise<void>((resolve) => morphzA.listen(0, "127.0.0.1", () => resolve()));

  const morphzB = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/platform/collaborators/bridge/invocations/inv_retry_term/report") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      retryReports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.end(JSON.stringify({ id: "inv_retry_term", status: "completed" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => morphzB.listen(0, "127.0.0.1", () => resolve()));

  try {
    const lsPort = (mockLs.address() as { port: number }).port;
    const mPort = (mockMorphz.address() as { port: number }).port;
    await runBridgeLoop({
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_1",
      },
      token: "mz_col_t",
      morphzUrl: `http://127.0.0.1:${mPort}`,
      waitSeconds: 0,
      maxPolls: 1,
      dispatchDeps: {
        brainDir,
        pollIntervalMs: 5,
        progressReportIntervalMs: 0,
        execAgentApi: async () => {
          sendCalls += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });
    assert.equal(sendCalls, 1);
    assert.equal(phaseReports[0]?.phase, "dispatched");
    assert.equal(
      (phaseReports[0]?.watchCheckpoint as { baselineStepIndex?: number })?.baselineStepIndex,
      1,
    );
    const doneReport = phaseReports.find((r) => r.status === "completed");
    assert.ok(doneReport);
    assert.equal(doneReport.outputText, "EXACT-REPLY-B");

    // 2. resume_watch check
    const rPort = (resumeMorphz.address() as { port: number }).port;
    await runBridgeLoop({
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_1",
      },
      token: "mz_col_t",
      morphzUrl: `http://127.0.0.1:${rPort}`,
      waitSeconds: 0,
      maxPolls: 1,
      dispatchDeps: {
        brainDir,
        pollIntervalMs: 5,
        execAgentApi: async () => {
          resumeSendCalls += 1;
          throw new Error("resume_watch must NEVER call agentapi");
        },
      },
    });
    assert.equal(resumeSendCalls, 0);
    const resumedDone = resumeReports.find((r) => r.status === "completed");
    assert.ok(resumedDone);
    assert.equal(resumedDone.outputText, "EXACT-REPLY-B");

    // 3. remote cancel check
    const cLsPort = (cancelLs.address() as { port: number }).port;
    const cPort = (cancelMorphz.address() as { port: number }).port;
    await runBridgeLoop({
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${cLsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_c",
      },
      token: "mz_col_t",
      morphzUrl: `http://127.0.0.1:${cPort}`,
      waitSeconds: 0,
      maxPolls: 1,
      dispatchDeps: {
        brainDir,
        pollIntervalMs: 5,
        progressReportIntervalMs: 0,
      },
    });
    assert.equal(cancelLsPolls, 1);
    assert.equal(cancelReports.some((r) => r.phase === "terminal"), false);

    // 4. port change rediscovery retry check
    const aPort = (morphzA.address() as { port: number }).port;
    const bPort = (morphzB.address() as { port: number }).port;
    writeFileSync(
      join(dataDir, "local-api.json"),
      JSON.stringify({ url: `http://127.0.0.1:${aPort}`, pid: process.pid, startedAt: new Date().toISOString() }),
    );
    await runBridgeLoop({
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_1",
      },
      token: "mz_col_t",
      dataDirs: [dataDir],
      isProcessAlive: (pid: number) => pid === process.pid,
      waitSeconds: 0,
      maxPolls: 1,
      retryBackoffMs: 25,
      reportRetryMaxMs: 3000,
      fetchImpl: async (input: string, init?: RequestInit) => {
        if (firstPortPollSeen && String(input).includes(`:${aPort}`) && String(input).includes("/report")) {
          writeFileSync(
            join(dataDir, "local-api.json"),
            JSON.stringify({
              url: `http://127.0.0.1:${bPort}`,
              pid: process.pid,
              startedAt: new Date(Date.now() + 5000).toISOString(),
            }),
          );
        }
        return globalThis.fetch(input, init);
      },
      dispatchDeps: {
        brainDir,
        pollIntervalMs: 5,
      },
    });
    const retriedDone = retryReports.find((r) => r.status === "completed");
    assert.ok(retriedDone);
    assert.equal(retriedDone.outputText, "EXACT-REPLY-B");
  } finally {
    await new Promise<void>((resolve) => mockLs.close(() => resolve()));
    await new Promise<void>((resolve) => mockMorphz.close(() => resolve()));
    await new Promise<void>((resolve) => resumeMorphz.close(() => resolve()));
    await new Promise<void>((resolve) => cancelLs.close(() => resolve()));
    await new Promise<void>((resolve) => cancelMorphz.close(() => resolve()));
    await new Promise<void>((resolve) => morphzA.close(() => resolve()));
    await new Promise<void>((resolve) => morphzB.close(() => resolve()));
    rmSync(brainDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("watchAntigravityTurn bounds promptSnippet extraction before a later unrelated user turn", async () => {
  const brainDir = mkdtempSync(join(tmpdir(), "morphz-bridge-window-"));
  const convId = "99999999-8888-7777-6666-555555555555";
  const logDir = join(brainDir, convId, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const transcriptPath = join(logDir, "transcript.jsonl");
  const entry = (step_index: number, type: string, status: string, content: string) =>
    JSON.stringify({ step_index, type, status, content });
  writeFileSync(
    transcriptPath,
    [
      entry(1, "PLANNER_RESPONSE", "DONE", "PRIOR-TURN"),
      entry(2, "USER_INPUT", "DONE", "OUR-TARGET-MARKER"),
      entry(3, "PLANNER_RESPONSE", "DONE", "OUR-EXACT-REPLY"),
      entry(4, "USER_INPUT", "DONE", "LATER-UNRELATED-USER-INPUT"),
      entry(5, "PLANNER_RESPONSE", "DONE", "LATER-UNRELATED-REPLY"),
    ].join("\n") + "\n",
  );
  try {
    const result = await watchAntigravityTurn(
      {
        externalSessionId: convId,
        isResumed: true,
        beforeTranscript: { byteLength: 10, maxStepIndex: 1 },
        beforeUpdateTime: "2026-12-30T07:00:00Z",
        promptSnippet: "OUR-TARGET-MARKER",
      },
      {
        ANTIGRAVITY_LS_ADDRESS: "mock.invalid",
        ANTIGRAVITY_CSRF_TOKEN: "dummy",
      },
      {
        brainDir,
        pollIntervalMs: 5,
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({
            state: {
              runState: "RUN_STATE_IDLE",
              updateTime: "2026-12-30T07:10:00Z",
            },
          }),
        }),
      },
    );
    assert.equal(result.outputText, "OUR-EXACT-REPLY");
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});
