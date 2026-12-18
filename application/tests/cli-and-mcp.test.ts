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
import {
  LEGACY_FOCUSED_COLLABORATOR_SCOPES,
  defaultCollaboratorScopes,
} from "../packages/core/src/collaborators.js";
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
import { createMcpHandler, runMcpServer } from "../apps/cli/src/mcp.js";
import { readResource } from "../apps/cli/src/resources.js";
import { resourceAddress } from "../packages/core/src/resource-address.js";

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
    setProjectContextMode() {},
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
      projectAccess: "none",
      scopes: [...LEGACY_FOCUSED_COLLABORATOR_SCOPES, "docs:write"],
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
          arguments: { taskId: resourceAddress({ kind: "task", id: taskId }) },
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
    assert.ok(toolNames.includes("morphz_resource_read"));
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

    // Duplicate titles and mutable heads must never influence a copied address.
    const duplicate = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: "cli_doc_other",
      projectId: spaces.deskId,
      title: updatedDoc.title,
      markdown: "同名资料，不能读到这份",
    });
    const uri = resourceAddress({ kind: "content", id: docRes.contentId });
    const first = uri + "?revision=1";
    const requestsSeen: string[] = [];
    const scoped = new MorphzApiClient({
      url: baseUrl,
      token: collab.plaintext,
      fetchImpl: (url, init) => {
        requestsSeen.push(new URL(String(url)).pathname);
        return fetch(url, init);
      },
    });
    const rpc = createMcpHandler(scoped);
    const read = (value: string) =>
      rpc({ id: 8, method: "resources/read", params: { uri: value } });
    const viaTool = (name: string, args: Record<string, unknown>) =>
      rpc({ id: 9, method: "tools/call", params: { name, arguments: args } });
    const pinned = await read(first);
    const contents = (
      pinned?.result as { contents: { uri: string; text: string }[] }
    ).contents;
    assert.equal(contents[0]?.uri, first);
    assert.equal(
      JSON.parse(contents[0]!.text).markdown,
      "# 初稿\n\n第一部分\n",
    );
    assert.deepEqual(requestsSeen, [
      "/api/platform/content/" + docRes.contentId,
      "/api/platform/documents/" + docRes.contentId,
    ]);
    const direct = await viaTool("morphz_resource_read", { uri });
    assert.ok(JSON.stringify(direct).includes("MCP 精确修订"));
    assert.ok(!JSON.stringify(direct).includes(duplicate.contentId));
    const pinnedDoc = await viaTool("morphz_doc_read", { contentId: first });
    assert.ok(JSON.stringify(pinnedDoc).includes("初稿"));
    assert.ok(!JSON.stringify(pinnedDoc).includes("精确修订"));
    const bad = await viaTool("morphz_doc_read", {
      contentId: first,
      revision: 2,
    });
    assert.equal((bad?.result as { isError?: boolean }).isError, true);
    assert.ok((await read(uri + "?revision=9999"))?.error);
    const taskUri = resourceAddress({ kind: "task", id: taskId });
    const fromCli = collectStream();
    assert.equal(
      await runCli(["resources", "read", taskUri, "--json"], {
        stdout: fromCli.stream,
        stderr: collectStream().stream,
        env,
      }),
      0,
    );
    assert.equal(JSON.parse(fromCli.text()).task.id, taskId);
    const convo = resourceAddress({
      kind: "conversation",
      projectId: spaces.dialogueId,
      id: collab.collaborator.conversationId,
    });
    assert.ok((await read(convo))?.result);
    const projectUri = resourceAddress({ kind: "project", id: spaces.deskId });
    assert.ok((await read(projectUri))?.error);
    assert.equal(
      ((await readResource(ownerMcp, projectUri)) as { id: string }).id,
      spaces.deskId,
    );
    const templates = await rpc({ id: 10, method: "resources/templates/list" });
    assert.match(JSON.stringify(templates), /morphz:\/\/content/);
    assert.doesNotMatch(JSON.stringify(templates), /morphz:\/\/project\//);
    assert.deepEqual(
      (await rpc({ id: 11, method: "resources/list" }))?.result,
      { resources: [] },
    );
    const before = requestsSeen.length;
    for (const invalid of [
      "https://example.test/",
      "morphz://file/other?path=/tmp/a",
      uri + "?token=x",
    ]) {
      assert.ok((await read(invalid))?.error);
    }
    assert.equal(requestsSeen.length, before);

    // Verify API error mapping keeps structured code
    await assert.rejects(
      () => collabClient.reviewTask(taskId, "accept"),
      (err: unknown) => err instanceof MorphzApiError && err.status === 403,
    );
    // The default external collaborator sees only linked documents. Copying
    // an address is not a share operation, even if they saw the original earlier.
    await owner.updateCollaborator(collab.collaborator.id, {
      scopes: [...LEGACY_FOCUSED_COLLABORATOR_SCOPES],
      unfiledDocAccess: "linked",
    });
    assert.ok((await read(uri))?.error);
    await owner.linkPlatformWork({
      commandId: randomUUID(),
      fromId: taskId,
      toId: docRes.contentId,
      kind: "references",
      reason: "任务资料",
    });
    assert.ok((await read(uri))?.result);
    assert.ok(
      (
        await read(
          resourceAddress({ kind: "content", id: duplicate.contentId }),
        )
      )?.error,
    );
    await owner.updateCollaborator(collab.collaborator.id, {
      scopes: ["tasks:read"],
    });
    assert.ok((await read(uri))?.error);
    assert.ok((await read(taskUri))?.result);
    await owner.revokeCollaborator(collab.collaborator.id);
    assert.ok((await read(taskUri))?.error);
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MorphzApiClient 与 MCP 在桌面端重启换端口及延迟启动时自动重发现 local-api.json，显式 URL 不回退", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-cli-reconnect-"));
  const dataDir = join(dir, "data");
  const configFile = join(dir, "cli.json");
  mkdirSync(dataDir);

  const transport = new WorkspaceStore(join(dataDir, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(dataDir, transport);
  const app = new Application(transport, {
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
  });

  let serverA: ReturnType<typeof createAppServer> | null = null;
  let serverB: ReturnType<typeof createAppServer> | null = null;

  try {
    const owner = app.session(localAccess);
    const spaces = await owner.ensurePlatformSpaces();
    const collab = await owner.createCollaborator({
      name: "Reconnect Agent",
      kind: "agent",
      role: "开发",
      scopes: [...defaultCollaboratorScopes],
      unfiledTaskAccess: "assigned",
    });
    const taskId = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: "task_reconnect_1",
      projectId: spaces.inboxId,
      title: "验证端口变化自动重连",
      assigneeId: collab.collaborator.actantId,
    });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MORPHZ_APP_DATA_DIR: dataDir,
      MORPHZ_CLI_CONFIG: configFile,
      MORPHZ_TOKEN: collab.plaintext,
    };

    const writeLocalApi = (url: string) => {
      writeFileSync(
        join(dataDir, "local-api.json"),
        JSON.stringify({
          url,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
    };

    // Scenario 2: Start MCP BEFORE Desktop writes local-api.json -> does not crash, prompts clearly, then auto-connects once live
    const mcpIn = new PassThrough();
    const mcpOut = collectStream();
    const mcpErr = collectStream();
    const mcpPromise = runCli(["mcp"], {
      stdin: mcpIn,
      stdout: mcpOut.stream,
      stderr: mcpErr.stream,
      env,
    });

    const sendRpc = async (req: Record<string, unknown>) => {
      const beforeLines = mcpOut
        .text()
        .split(/\r?\n/)
        .filter((l) => l.trim()).length;
      mcpIn.write(`${JSON.stringify(req)}\n`);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const lines = mcpOut
          .text()
          .split(/\r?\n/)
          .filter((l) => l.trim());
        if (lines.length > beforeLines) {
          return JSON.parse(lines[lines.length - 1]!) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: Record<string, unknown>;
          };
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for MCP response to ${JSON.stringify(req)}`);
    };

    const initResp = await sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {} },
    });
    assert.ok(initResp.result);

    // Calling tool before desktop exists -> clear中文 error
    const pendingCallResp = await sendRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "morphz_whoami", arguments: {} },
    });
    assert.equal(pendingCallResp.result?.isError, true);
    assert.match(
      ((pendingCallResp.result?.content as Array<{ text: string }>)[0]!).text,
      /未检测到正在运行的 Morphz 桌面端本地 API 网关/,
    );

    // Start Server A & write local-api.json -> same MCP process auto-connects
    serverA = createAppServer(transport, {
      port: 0,
      webRoot: "",
      application: app,
      bearerOnly: true,
    });
    await new Promise<void>((resolve) => serverA!.listen(0, "127.0.0.1", () => resolve()));
    const addrA = serverA.address();
    assert.ok(addrA && typeof addrA === "object");
    const urlA = `http://127.0.0.1:${addrA.port}`;
    writeLocalApi(urlA);

    const whoAResp = await sendRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "morphz_whoami", arguments: {} },
    });
    assert.equal(whoAResp.result?.isError, undefined);
    assert.match(
      ((whoAResp.result?.content as Array<{ text: string }>)[0]!).text,
      /Reconnect Agent/,
    );

    // Scenario 1: Stop Server A and start Server B on a NEW port + update local-api.json
    serverA.closeStreams();
    await new Promise<void>((resolve) => serverA!.close(() => resolve()));
    serverA = null;

    serverB = createAppServer(transport, {
      port: 0,
      webRoot: "",
      application: app,
      bearerOnly: true,
    });
    await new Promise<void>((resolve) => serverB!.listen(0, "127.0.0.1", () => resolve()));
    const addrB = serverB.address();
    assert.ok(addrB && typeof addrB === "object");
    const urlB = `http://127.0.0.1:${addrB.port}`;
    assert.notEqual(urlB, urlA);
    writeLocalApi(urlB);

    const whoBResp = await sendRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "morphz_whoami", arguments: {} },
    });
    assert.equal(whoBResp.result?.isError, undefined);
    assert.match(
      ((whoBResp.result?.content as Array<{ text: string }>)[0]!).text,
      /Reconnect Agent/,
    );

    const tasksBResp = await sendRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "morphz_tasks_list", arguments: {} },
    });
    assert.equal(tasksBResp.result?.isError, undefined);
    const listedTasks = JSON.parse(
      ((tasksBResp.result?.content as Array<{ text: string }>)[0]!).text,
    ) as Array<{ id: string }>;
    assert.deepEqual(
      listedTasks.map((t) => t.id),
      [taskId],
    );

    mcpIn.end();
    assert.equal(await mcpPromise, 0);

    // Scenario 3: Explicit --url must NOT fall back to local-api.json when unreachable
    const explicitOut = collectStream();
    const explicitErr = collectStream();
    const explicitCode = await runCli(["--url", urlA, "whoami"], {
      stdout: explicitOut.stream,
      stderr: explicitErr.stream,
      env,
    });
    assert.equal(explicitCode, 1);
    assert.equal(explicitOut.text(), "");
    assert.ok(explicitErr.text().trim().length > 0);
  } finally {
    if (serverA) {
      serverA.closeStreams();
      await new Promise<void>((resolve) => serverA!.close(() => resolve()));
    }
    if (serverB) {
      serverB.closeStreams();
      await new Promise<void>((resolve) => serverB!.close(() => resolve()));
    }
    await domains.close();
    transport.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP 长驻会话在协作者权限升级后动态刷新 tools/list 与资源模板", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-mcp-live-upgrade-"));
  const transport = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(dir, transport);
  const app = new Application(transport, {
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const owner = app.session(localAccess);
    await owner.ensurePlatformSpaces();
    const projectId = await owner.createPlatformProject({
      commandId: randomUUID(),
      projectId: "proj_live_upgrade",
      title: "动态升级测试项目",
    });
    const createdDoc = await owner.createPlatformDocument({
      commandId: randomUUID(),
      objectId: "doc_live_upgrade",
      projectId,
      title: "项目文档",
      markdown: "# 内容\n",
    });

    const restricted = await owner.createCollaborator({
      name: "Legacy Partner",
      kind: "agent",
      projectAccess: "none",
      unfiledTaskAccess: "assigned",
      unfiledDocAccess: "linked",
      scopes: [...LEGACY_FOCUSED_COLLABORATOR_SCOPES],
    });

    const client = new MorphzApiClient({
      url: baseUrl,
      token: restricted.plaintext,
    });
    const notifications: string[] = [];
    const rpc = createMcpHandler(client, {
      notify: (method) => notifications.push(method),
    });

    const beforeToolsResp = await rpc({ id: 1, method: "tools/list" });
    const beforeResult = beforeToolsResp?.result as
      | { tools?: Array<{ name: string }> }
      | undefined;
    const beforeTools = (beforeResult?.tools ?? []).map((t) => t.name);
    assert.equal(beforeTools.includes("morphz_projects_list"), false);
    assert.equal(beforeTools.includes("morphz_doc_create"), false);
    assert.equal(beforeTools.includes("morphz_doc_revise"), false);

    const beforeTemplatesResp = await rpc({
      id: 2,
      method: "resources/templates/list",
    });
    assert.doesNotMatch(
      JSON.stringify(beforeTemplatesResp),
      /morphz:\/\/project\//,
    );

    // Upgrade collaborator to full-collab WITHOUT minting a new token or recreating MCP handler
    await owner.updateCollaborator(restricted.collaborator.id, {
      projectAccess: "all",
      unfiledTaskAccess: "all",
      unfiledDocAccess: "write",
      scopes: [...defaultCollaboratorScopes],
    });

    // Triggering morphz_whoami detects changed scopes and emits list_changed notifications
    await rpc({
      id: 201,
      method: "tools/call",
      params: { name: "morphz_whoami", arguments: {} },
    });
    assert.ok(notifications.includes("notifications/tools/list_changed"));
    assert.ok(notifications.includes("notifications/resources/list_changed"));

    const afterToolsResp = await rpc({ id: 3, method: "tools/list" });
    const afterResult = afterToolsResp?.result as
      | { tools?: Array<{ name: string }> }
      | undefined;
    const afterTools = (afterResult?.tools ?? []).map((t) => t.name);
    assert.ok(afterTools.includes("morphz_projects_list"));
    assert.ok(afterTools.includes("morphz_doc_create"));
    assert.ok(afterTools.includes("morphz_doc_revise"));

    const afterTemplatesResp = await rpc({
      id: 4,
      method: "resources/templates/list",
    });
    assert.match(JSON.stringify(afterTemplatesResp), /morphz:\/\/project\//);

    const projectsResp = await rpc({
      id: 5,
      method: "tools/call",
      params: { name: "morphz_projects_list", arguments: {} },
    });
    const projectsResult = projectsResp?.result as
      | { content?: Array<{ text: string }>; isError?: boolean }
      | undefined;
    assert.equal(projectsResult?.isError, undefined);
    const listedProjects = JSON.parse(
      (projectsResult?.content ?? [])[0]!.text,
    ) as Array<{ id: string }>;
    assert.equal(
      listedProjects.some((p) => p.id === projectId),
      true,
    );

    const docReadResp = await rpc({
      id: 6,
      method: "tools/call",
      params: {
        name: "morphz_doc_read",
        arguments: { contentId: createdDoc.contentId },
      },
    });
    assert.equal(
      (docReadResp?.result as { isError?: boolean } | undefined)?.isError,
      undefined,
    );
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    transport.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
