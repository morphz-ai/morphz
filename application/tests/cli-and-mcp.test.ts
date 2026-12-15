import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { defaultCollaboratorScopes } from "../packages/core/src/collaborators.js";
import { localAccess } from "../packages/core/src/model.js";
import { createAppServer } from "../apps/service/src/http.js";
import {
  clearCliConfig,
  discoverLocalApi,
  readCliConfig,
  resolveConnection,
  writeCliConfig,
} from "../apps/cli/src/config.js";
import { MorphzApiClient, MorphzApiError } from "../apps/cli/src/client.js";
import { runCli } from "../apps/cli/src/main.js";
import { runMcpServer } from "../apps/cli/src/mcp.js";

function collectStream() {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  });
  return {
    stream,
    text: () => chunks.join(""),
  };
}

test("CLI 配置读写、local-api.json 活进程自动发现与死进程防错", () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-cli-config-"));
  const dataDir = join(dir, "data");
  const configFile = join(dir, "cli.json");
  mkdirSync(dataDir);

  try {
    const env = {
      ...process.env,
      MORPHZ_APP_DATA_DIR: dataDir,
      MORPHZ_CLI_CONFIG: configFile,
    };

    // Missing local-api.json -> discovery returns not found
    const missing = discoverLocalApi(env);
    assert.equal(missing.found, false);
    assert.equal(missing.stale, false);

    // Live PID (process.pid) -> discovered automatically
    writeFileSync(
      join(dataDir, "local-api.json"),
      JSON.stringify({
        url: "http://127.0.0.1:45678",
        pid: process.pid,
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    const live = discoverLocalApi(env);
    assert.equal(live.found, true);
    if (live.found) {
      assert.equal(live.url, "http://127.0.0.1:45678");
    }

    writeCliConfig({ token: "mz_pat_test_123" }, env);
    assert.equal(readCliConfig(env)?.token, "mz_pat_test_123");

    const resolved = resolveConnection({ env });
    assert.equal(resolved.url, "http://127.0.0.1:45678");
    assert.equal(resolved.token, "mz_pat_test_123");
    assert.equal(resolved.source, "local-api");

    // Override via --url beats local-api.json
    const overridden = resolveConnection({
      url: "https://cloud.morphz.example/",
      env,
    });
    assert.equal(overridden.url, "https://cloud.morphz.example");
    assert.equal(overridden.source, "override");

    // Dead PID -> stale detection throws clear error when no URL override is given
    writeFileSync(
      join(dataDir, "local-api.json"),
      JSON.stringify({
        url: "http://127.0.0.1:45678",
        pid: 9999999,
        startedAt: new Date().toISOString(),
      }),
    );
    const stale = discoverLocalApi(env);
    assert.equal(stale.found, false);
    if (!stale.found) {
      assert.equal(stale.stale, true);
    }
    assert.throws(
      () => resolveConnection({ env }),
      /local-api\.json 对应的桌面进程/,
    );

    assert.equal(clearCliConfig(env), true);
    assert.equal(readCliConfig(env), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Morphz CLI 与 stdio MCP Server 全链路协同：自动发现、文档读写、事项交付、对话与权限隔离", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-cli-mcp-e2e-"));
  const dataDir = join(dir, "data");
  const configFile = join(dir, "cli.json");
  mkdirSync(dataDir);

  const transport = new WorkspaceStore(join(dataDir, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(dataDir, transport);
  const postedToRuntime: Array<{
    id: string;
    projectId: string;
    conversationId: string;
    author: { principalId: string; actantId: string };
    targetActantId: string;
    body: string;
    createdAt: string;
  }> = [];
  const runtime = {
    isConnected() {
      return true;
    },
    async createSession() {},
    async enqueuePlatformInput(input: {
      inputId: string;
      projectId: string;
      conversationId: string;
      author: { principalId: string; actantId: string };
      targetActantId: string;
      body: string;
      createdAt: string;
    }) {
      postedToRuntime.push({
        id: input.inputId,
        projectId: input.projectId,
        conversationId: input.conversationId,
        author: input.author,
        targetActantId: input.targetActantId,
        body: input.body,
        createdAt: input.createdAt,
      });
    },
    async platformConversationHistory(scope: {
      projectId: string;
      conversationId: string;
    }) {
      return {
        inputs: postedToRuntime.filter(
          (item) =>
            item.projectId === scope.projectId &&
            item.conversationId === scope.conversationId,
        ),
        runtime: {
          connected: true,
          running: false,
          messages: [],
        },
        nextCursor: null,
      };
    },
    resolvePrincipal: (id: string) => id,
  };
  const app = new Application(transport, {
    runtime: runtime as never,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });
  const server = createAppServer(transport, {
    port: 0,
    webRoot: "",
    application: app,
    bearerOnly: true,
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Write local-api.json with live PID to exercise automatic discovery
  writeFileSync(
    join(dataDir, "local-api.json"),
    JSON.stringify({
      url: baseUrl,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );

  try {
    const owner = app.session(localAccess);
    const spaces = await owner.ensurePlatformSpaces();
    const pat = await owner.createApiToken({ name: "Owner CLI PAT" });
    const collab = await owner.createCollaborator({
      name: "CLI Dev Agent",
      kind: "agent",
      role: "developer",
      scopes: [...defaultCollaboratorScopes, "docs:write"],
      unfiledTaskAccess: "assigned",
      unfiledDocAccess: "write",
    });

    const docRes = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: "cli_doc_1",
      projectId: spaces.deskId,
      title: "CLI 接口契约",
      markdown: "# 初稿\n\n第一部分\n",
    });
    const taskId = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "cli_task_1",
      projectId: spaces.inboxId,
      title: "按契约补全 CLI 文档并交付",
      assigneeId: collab.collaborator.actantId,
    });

    const env = {
      ...process.env,
      MORPHZ_APP_DATA_DIR: dataDir,
      MORPHZ_CLI_CONFIG: configFile,
    };

    // 1. CLI login without --url auto-discovers local-api.json
    const loginOut = collectStream();
    const loginErr = collectStream();
    const loginCode = await runCli(
      ["login", "--token", collab.plaintext, "--json"],
      { stdout: loginOut.stream, stderr: loginErr.stream, env },
    );
    assert.equal(loginCode, 0, loginErr.text());
    const loginJson = JSON.parse(loginOut.text()) as {
      url: string;
      identity: { actorType: string; name: string };
    };
    assert.equal(loginJson.url, baseUrl);
    assert.equal(loginJson.identity.actorType, "collaborator");

    // 2. CLI tasks list / get / comment / deliver + docs read / revise
    const tasksOut = collectStream();
    assert.equal(
      await runCli(["tasks", "list", "--json"], {
        stdout: tasksOut.stream,
        stderr: collectStream().stream,
        env,
      }),
      0,
    );
    const listedTasks = JSON.parse(tasksOut.text()) as Array<{ id: string }>;
    assert.deepEqual(
      listedTasks.map((t) => t.id),
      [taskId],
    );

    const docOut = collectStream();
    assert.equal(
      await runCli(["docs", "read", docRes.contentId, "--json"], {
        stdout: docOut.stream,
        stderr: collectStream().stream,
        env,
      }),
      0,
    );
    assert.match(docOut.text(), /第一部分/);

    const docRevErr = collectStream();
    assert.equal(
      await runCli(
        [
          "docs",
          "revise",
          docRes.contentId,
          "--body",
          "# 初稿\n\n第一部分（CLI 已完善）\n",
        ],
        { stdout: collectStream().stream, stderr: docRevErr.stream, env },
      ),
      0,
      docRevErr.text(),
    );

    assert.equal(
      await runCli(["tasks", "comment", taskId, "已更新文档内容，准备交付"], {
        stdout: collectStream().stream,
        stderr: collectStream().stream,
        env,
      }),
      0,
    );

    const deliverErr = collectStream();
    assert.equal(
      await runCli(
        [
          "tasks",
          "deliver",
          taskId,
          "CLI 完成契约更新",
        ],
        { stdout: collectStream().stream, stderr: deliverErr.stream, env },
      ),
      0,
      deliverErr.text(),
    );

    // Collaborator attempting Owner review via CLI must fail with exit code 1
    const reviewDeniedErr = collectStream();
    const reviewDeniedCode = await runCli(
      ["tasks", "review", taskId, "--action", "accept", "--json"],
      {
        stdout: collectStream().stream,
        stderr: reviewDeniedErr.stream,
        env,
      },
    );
    assert.equal(reviewDeniedCode, 1);
    assert.match(reviewDeniedErr.text(), /无权|forbidden/);

    // 3. CLI chat history works for collaborator S_collab
    const chatHistOut = collectStream();
    assert.equal(
      await runCli(["chat", "history", "--json"], {
        stdout: chatHistOut.stream,
        stderr: collectStream().stream,
        env,
      }),
      0,
    );
    const histParsed = JSON.parse(chatHistOut.text()) as { inputs: unknown[] };
    assert.ok(Array.isArray(histParsed.inputs));

    // 4. Owner PAT CLI can list collaborators and accept the task
    const patListOut = collectStream();
    assert.equal(
      await runCli(["--token", pat.plaintext, "collaborators", "list", "--json"], {
        stdout: patListOut.stream,
        stderr: collectStream().stream,
        env,
      }),
      0,
    );
    const patCollabs = JSON.parse(patListOut.text()) as Array<{ id: string }>;
    assert.equal(
      patCollabs.some((c) => c.id === collab.collaborator.id),
      true,
    );

    assert.equal(
      await runCli(
        ["--token", pat.plaintext, "tasks", "review", taskId, "--action", "accept"],
        { stdout: collectStream().stream, stderr: collectStream().stream, env },
      ),
      0,
    );

    // 5. stdio MCP Server handshake, scope-filtered tools/list, and tools/call
    const collabClient = new MorphzApiClient({
      url: baseUrl,
      token: collab.plaintext,
    });
    const mcpIn = new PassThrough();
    const mcpOut = collectStream();
    const mcpErr = collectStream();
    const serverPromise = runMcpServer(collabClient, {
      input: mcpIn,
      output: mcpOut.stream,
      stderr: mcpErr.stream,
    });

    const requests = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          clientInfo: { name: "test-agent", version: "1.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "morphz_whoami", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "morphz_task_get",
          arguments: { taskId },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "morphz_doc_revise",
          arguments: {
            contentId: docRes.contentId,
            edits: [
              {
                old_text: "第一部分（CLI 已完善）",
                new_text: "第一部分（MCP 精确修订）",
              },
            ],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "morphz_task_comment",
          arguments: { taskId, body: "MCP 工具已补充修订" },
        },
      },
    ];
    for (const r of requests) {
      mcpIn.write(`${JSON.stringify(r)}\n`);
    }
    mcpIn.end();
    await serverPromise;

    assert.equal(mcpErr.text(), "");
    const lines = mcpOut
      .text()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown>; error?: unknown });
    // Notification idless should produce zero reply -> 7 responses total
    assert.equal(lines.length, 7);

    const initResp = lines.find((l) => l.id === 1)!;
    assert.equal(initResp.result?.protocolVersion, "2025-03-26");

    const pingResp = lines.find((l) => l.id === 2)!;
    assert.deepEqual(pingResp.result, {});

    const listResp = lines.find((l) => l.id === 3)!;
    const tools = (listResp.result?.tools as Array<{ name: string }>) ?? [];
    const toolNames = tools.map((t) => t.name);
    assert.ok(toolNames.includes("morphz_whoami"));
    assert.ok(toolNames.includes("morphz_task_deliver"));
    assert.ok(toolNames.includes("morphz_doc_revise"));
    // Owner-only tools MUST NOT be exposed to collaborator
    assert.equal(toolNames.includes("morphz_task_review"), false);
    assert.equal(toolNames.includes("morphz_task_complete"), false);
    assert.equal(toolNames.includes("morphz_collaborator_create"), false);

    const whoResp = lines.find((l) => l.id === 4)!;
    const whoContent = JSON.parse(
      ((whoResp.result?.content as Array<{ text: string }>)[0]!).text,
    ) as { actorType: string; name: string };
    assert.equal(whoContent.actorType, "collaborator");
    assert.equal(whoContent.name, "CLI Dev Agent");

    const taskGetResp = lines.find((l) => l.id === 5)!;
    const taskGetPayload = JSON.parse(
      ((taskGetResp.result?.content as Array<{ text: string }>)[0]!).text,
    ) as { task: { id: string; delivery: string }; responses: unknown[] };
    assert.equal(taskGetPayload.task.id, taskId);
    assert.equal(taskGetPayload.task.delivery, "accepted");

    const docRevResp = lines.find((l) => l.id === 6)!;
    assert.equal(docRevResp.result?.isError, undefined);
    const updatedDoc = await collabClient.readDocument(docRes.contentId);
    assert.match(updatedDoc.markdown, /MCP 精确修订/);

    const commentResp = lines.find((l) => l.id === 7)!;
    assert.equal(commentResp.result?.isError, undefined);

    // Owner MCP client DOES see owner-only tools
    const ownerMcp = new MorphzApiClient({ url: baseUrl, token: pat.plaintext });
    const ownerIn = new PassThrough();
    const ownerOut = collectStream();
    const ownerPromise = runMcpServer(ownerMcp, {
      input: ownerIn,
      output: ownerOut.stream,
      stderr: collectStream().stream,
    });
    ownerIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    ownerIn.end();
    await ownerPromise;
    const ownerTools = (
      (JSON.parse(ownerOut.text().trim()) as { result: { tools: Array<{ name: string }> } })
        .result.tools
    ).map((t) => t.name);
    assert.ok(ownerTools.includes("morphz_task_review"));
    assert.ok(ownerTools.includes("morphz_collaborator_create"));

    // Verify API error mapping keeps structured code
    await assert.rejects(
      () => collabClient.reviewTask(taskId, "accept"),
      (err: unknown) => err instanceof MorphzApiError && err.status === 403,
    );
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
