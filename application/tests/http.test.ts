import test from "node:test";
import assert from "node:assert/strict";
import {
  request as httpRequest,
  createServer as createHttpServer,
} from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { createAppServer } from "../apps/service/src/http.js";
import { WorkspaceStore } from "../apps/service/src/store.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
async function platformHttp(withRuntime = false) {
  const directory = mkdtempSync(join(tmpdir(), "morphz-http-platform-"));
  const filename = join(directory, "workspace.sqlite");
  const store = new WorkspaceStore(filename, { mode: "transport" });
  const domains = await openApplicationDomainsHost(directory, store);
  const modelServer = withRuntime
    ? createHttpServer((request, response) => {
        response.setHeader("Content-Type", "application/json");
        if (request.url !== "/api/admin/status") response.writeHead(404);
        response.end(JSON.stringify({ model: "isolated-http-model" }));
      })
    : undefined;
  if (modelServer)
    await new Promise<void>((resolve) =>
      modelServer.listen(0, "127.0.0.1", resolve),
    );
  const runtime = withRuntime
    ? new RuntimeBridge(store, {
        url: `http://127.0.0.1:${(modelServer!.address() as { port: number }).port}`,
        token: "isolated-test-only",
        namespace: randomUUID(),
      })
    : undefined;
  // This case verifies the real durable local ingress, not model execution.
  // Disable dispatch before any input is accepted; only the controlled default
  // setting is read, and no model endpoint is contacted.
  await runtime?.stop();
  const binding = runtime ? domains.bindRuntime(runtime) : undefined;
  const server = createAppServer(store, {
    port: 0,
    webRoot: "/nonexistent",
    runtime,
    platformWork: domains.work,
    platformDocuments: domains.content,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const client = await PlatformClient.connect(
    new HttpApplicationClient(origin),
  );
  const headers = {
    Origin: origin,
    "Content-Type": "application/json",
    "X-Morphz-Token": client.boot.csrfToken,
  };
  return {
    store,
    client,
    origin,
    headers,
    assertNoLegacyTables() {
      const db = new DatabaseSync(filename, { readOnly: true });
      try {
        assert.deepEqual(
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('workspace', 'assets')",
            )
            .all(),
          [],
        );
      } finally {
        db.close();
      }
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime?.stop();
      if (modelServer)
        await new Promise<void>((resolve) =>
          modelServer.close(() => resolve()),
        );
      if (binding) await domains.unbindRuntime(binding.authority);
      await domains.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
test("健康检查只读取连接状态，不展开旧工作区或会话历史", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  let statusReads = 0;
  const runtime = {
    get isConnected() {
      statusReads++;
      return true;
    },
    snapshot() {
      throw new Error("健康检查不得读取完整会话快照");
    },
  } as unknown as RuntimeBridge;
  const server = createAppServer(store, {
    port: 0,
    webRoot: "/nonexistent",
    runtime,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    for (let index = 0; index < 3; index++) {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        application: "morphz",
        protocol: 1,
        runtimeConnected: true,
        activeChannels: 0,
      });
    }
    assert.equal(statusReads, 3);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
test("系统分配的真实监听端口可连接，零端口和外站仍不能通过 Host／Origin 校验", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const server = createAppServer(store, { port: 0, webRoot: "/nonexistent" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.notEqual(new URL(origin).port, "0");
    assert.equal((await fetch(origin + "/api/health")).status, 200);
    for (const host of ["127.0.0.1:0", "localhost:0", "foreign.invalid"]) {
      const status = await new Promise<number | undefined>(
        (resolve, reject) => {
          const request = httpRequest(
            origin + "/api/health",
            { headers: { Host: host } },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          );
          request.once("error", reject);
          request.end();
        },
      );
      assert.equal(status, 403, host);
    }
    for (const foreignOrigin of [
      "http://127.0.0.1:0",
      "http://localhost:0",
      "https://foreign.invalid",
    ]) {
      assert.equal(
        (
          await fetch(origin + "/api/health", {
            headers: { Origin: foreignOrigin },
          })
        ).status,
        403,
        foreignOrigin,
      );
    }
    assert.equal(
      (await fetch(origin + "/api/health", { headers: { Origin: origin } }))
        .status,
      200,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("首发建会话 HTTP 契约：无效输入不创建，丢回执重试返回同一记录", async () => {
  const f = await platformHttp(true);
  try {
    const projectId = `project_${randomUUID().replaceAll("-", "")}`;
    await f.client.createProject("首发会话", randomUUID(), projectId);
    const request = {
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId,
        conversationId: randomUUID(),
        newConversation: { title: "对话 1" },
        body: "HTTP 首发验收",
        selection: "",
        artifactId: null,
        artifactRevision: null,
        targetActantId: "morphz-agent",
      },
    };
    const post = (data: unknown) =>
      fetch(f.origin + "/api/platform/messages", {
        method: "POST",
        headers: f.headers,
        body: JSON.stringify(data),
      });
    const before = await f.client.conversations(projectId);
    assert.equal(
      (
        await post({
          ...request,
          operation: { ...request.operation, body: " " },
        })
      ).status,
      400,
    );
    assert.deepEqual(await f.client.conversations(projectId), before);
    const queuedInputs = () =>
      z
        .object({ deliveries: z.array(z.unknown()) })
        .parse(f.store.runtimeBridgeState()).deliveries;
    assert.equal(queuedInputs().length, 0);
    const first = await post(request);
    assert.equal(first.status, 202);
    const receipt = await first.json();
    assert.deepEqual(await (await post(request)).json(), receipt);
    const after = await f.client.conversations(projectId);
    assert.equal(after.items.length, before.items.length + 1);
    assert.equal(after.items[0]?.id, request.operation.conversationId);
    assert.equal(queuedInputs().length, 1);
    f.assertNoLegacyTables();
  } finally {
    await f.close();
  }
});
test("语音能力状态由提供方报告，不绑定豆包或暴露配置凭据", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const server = createAppServer(store, {
    port: 0,
    webRoot: "/nonexistent",
    speech: {
      provider: { id: "test-engine", label: "测试语音" },
      configured: () => true,
      synthesize: async () => {
        throw new Error("status must not synthesize");
      },
      transcribe: async () => {
        throw new Error("status must not record");
      },
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/speech/status`);
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(status.configured, true);
    assert.equal(status.provider, "test-engine");
    assert.equal(status.providerLabel, "测试语音");
    assert.deepEqual(Object.keys(status).sort(), [
      "configured",
      "provider",
      "providerLabel",
      "segmentSeconds",
      "streaming",
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
test("本机 API 的请求校验、幂等和 HTTP 修订冲突", async () => {
  const f = await platformHttp();
  const { origin } = f;
  try {
    const spaces = await f.client.ensurePersonalSpaces();
    const request = {
      commandId: randomUUID(),
      objectId: `document_${randomUUID().replaceAll("-", "")}`,
      projectId: spaces.deskId,
      title: "API 对象",
      markdown: "正文",
    };
    const post = (
      value: unknown,
      overrides = {},
      path = "/api/platform/documents",
    ) =>
      fetch(origin + path, {
        method: "POST",
        headers: { ...f.headers, ...overrides },
        body: JSON.stringify(value),
      });
    assert.equal(
      (await post(request, { Origin: "https://evil.example" })).status,
      403,
    );
    assert.equal((await post(request, { "X-Morphz-Token": "" })).status, 403);
    assert.equal(
      (
        await post(
          {},
          { Origin: "https://evil.example" },
          "/api/terminals/commands",
        )
      ).status,
      403,
    );
    assert.equal(
      (await post({}, { "X-Morphz-Token": "" }, "/api/terminals/commands"))
        .status,
      403,
    );
    assert.equal(
      (await post({}, {}, "/api/terminals/commands")).status,
      400,
      "authenticated terminal writes reach strict schema validation, not an unguarded handler",
    );
    assert.equal(
      (
        await post(
          {},
          { Origin: "https://evil.example" },
          "/api/terminals/open",
        )
      ).status,
      403,
    );
    assert.equal(
      (await post({}, { "X-Morphz-Token": "" }, "/api/terminals/open")).status,
      403,
    );
    assert.equal((await post({}, {}, "/api/terminals/open")).status, 400);
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        origin + "/api/platform/bootstrap",
        { headers: { Host: "evil.example" } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHost, 403);
    assert.equal(
      (
        await fetch(origin + "/api/platform/bootstrap", {
          headers: { Origin: "https://evil.example" },
        })
      ).status,
      403,
    );
    const response = await post(request),
      receipt = (await response.json()) as { contentId: string };
    assert.equal(response.status, 200);
    assert.deepEqual(await (await post(request)).json(), receipt);
    const revision = {
      commandId: randomUUID(),
      contentId: receipt.contentId,
      expectedRevision: 1,
      title: "新的",
      markdown: "新正文",
    };
    const revisePath = "/api/platform/documents/revise";
    assert.equal((await post(revision, {}, revisePath)).status, 200);
    assert.equal(
      (await post({ ...revision, commandId: randomUUID() }, {}, revisePath))
        .status,
      409,
    );
    assert.equal(
      (
        await post({
          ...request,
          commandId: randomUUID(),
          principalId: "admin",
        })
      ).status,
      400,
    );
    const original = z
      .object({ title: z.string(), markdown: z.string() })
      .parse(await f.client.readDocument(receipt.contentId, 2));
    assert.equal(original.title, "新的");
    assert.equal(original.markdown, "新正文");
    const snapshot = await fetch(origin + "/api/platform/bootstrap");
    assert.match(
      snapshot.headers.get("content-security-policy")!,
      /object-src 'none'/,
    );
    assert.equal((await fetch(origin + "/%2e%2e%2fpackage.json")).status, 403);
    f.assertNoLegacyTables();
  } finally {
    await f.close();
  }
});

test("没有 Platform 配置也不能恢复旧业务读取、写入或会话订阅 HTTP 入口", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const server = createAppServer(store, { port: 0, webRoot: "/nonexistent" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const boot = await (await fetch(origin + "/api/platform/bootstrap")).json();
    for (const path of [
      "/api/workspace",
      "/api/artifacts/old-object",
      "/api/conversation/stream?projectId=first-project&conversationId=first-project",
    ])
      assert.equal((await fetch(origin + path)).status, 404, path);
    for (const path of ["/api/commands", "/api/messages"])
      assert.equal(
        (
          await fetch(origin + path, {
            method: "POST",
            headers: {
              Origin: origin,
              "Content-Type": "application/json",
              "X-Morphz-Token": boot.csrfToken,
            },
            body: JSON.stringify({ commandId: randomUUID() }),
          })
        ).status,
        404,
      );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("cloudProxyAuth 强制代理密钥鉴权、放行跨站导航并允许个人云端模型配置", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-http-cloud-proxy-"));
  const webRoot = join(dir, "web");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><html><body>ok</body></html>");
  const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtimeServer = createHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/admin/status") {
      response.end(
        JSON.stringify({
          model: "default-model",
          identity_mode: "trusted_gateway",
          default_principal_id: "host-local-operator",
        }),
      );
      return;
    }
    if (request.url === "/api/admin/providers") {
      response.end(
        JSON.stringify({
          auth_adapters: [],
          provider_instances: {},
          auth_accounts: {},
          model_routes: {},
          discovered_models: [],
        }),
      );
      return;
    }
    if (request.url === "/api/admin/inference") {
      if (request.method === "GET") {
        response.end(
          JSON.stringify({
            model: "default-model",
            models: ["default-model"],
          }),
        );
        return;
      }
      response.end(
        JSON.stringify({
          model: "default-model",
          models: ["default-model"],
        }),
      );
      return;
    }
    if (request.url === "/api/admin/providers/oauth/services") {
      response.end(JSON.stringify({ services: [] }));
      return;
    }
    if (request.url === "/api/admin/response-annotations") {
      response.end(JSON.stringify({ mode: "off" }));
      return;
    }
    response.writeHead(404);
    response.end("{}");
  });
  await new Promise<void>((resolve) =>
    runtimeServer.listen(0, "127.0.0.1", resolve),
  );
  const runtimePort = (runtimeServer.address() as { port: number }).port;
  const runtime = new RuntimeBridge(
    store,
    {
      url: `http://127.0.0.1:${runtimePort}`,
      token: "runtime-token",
      namespace: randomUUID(),
    },
    undefined,
    true,
    { allowCloudOwnerModelSettings: true },
  );
  const proxyToken = "c".repeat(48);
  const publicOrigin = "https://my.morphz.ai";
  const server = createAppServer(store, {
    port: 0,
    webRoot,
    publicOrigin,
    runtime,
    allowCloudOwnerModelSettings: true,
    cloudProxyAuth: {
      token: proxyToken,
      internalHosts: ["app.internal"],
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const rawGet = (
    path: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path, method: "GET", headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  try {
    const origin = `http://127.0.0.1:${port}`;
    // 1. /api/health bypasses proxy token
    const health = await fetch(origin + "/api/health");
    assert.equal(health.status, 200);

    // 2. Missing or invalid proxy token returns 401
    const unauth = await fetch(origin + "/api/platform/bootstrap");
    assert.equal(unauth.status, 401);
    const badAuth = await fetch(origin + "/api/platform/bootstrap", {
      headers: { "x-morphz-cloud-proxy-token": "wrong-token" },
    });
    assert.equal(badAuth.status, 401);

    // 3. Valid proxy token + internal host returns deterministic CSRF & modelSettings capability
    const bootRes = await rawGet("/api/platform/bootstrap", {
      Host: "app.internal",
      "x-morphz-cloud-proxy-token": proxyToken,
    });
    assert.equal(bootRes.status, 200);
    const boot = JSON.parse(bootRes.body);
    const expectedCsrf = createHash("sha256")
      .update(`${proxyToken}:csrf`)
      .digest("hex");
    assert.equal(boot.csrfToken, expectedCsrf);
    assert.equal(boot.capabilities.modelSettings, true);

    // 4. Cross-site top-level GET navigation allowed with navigate mode (or Fetch-rewritten document dest); API & subresource calls still blocked
    const navRes = await rawGet("/", {
      Host: "app.internal",
      "x-morphz-cloud-proxy-token": proxyToken,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
    });
    assert.equal(navRes.status, 200);
    const rewrittenDocNav = await rawGet("/", {
      Host: "app.internal",
      "x-morphz-cloud-proxy-token": proxyToken,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "document",
    });
    assert.equal(rewrittenDocNav.status, 200);
    const crossSiteIframe = await rawGet("/", {
      Host: "app.internal",
      "x-morphz-cloud-proxy-token": proxyToken,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "iframe",
    });
    assert.equal(crossSiteIframe.status, 403);
    const crossSiteApi = await rawGet("/api/platform/bootstrap", {
      Host: "app.internal",
      "x-morphz-cloud-proxy-token": proxyToken,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "cors",
    });
    assert.equal(crossSiteApi.status, 403);
    const crossSiteApiNavSpoof = await rawGet("/api/platform/bootstrap", {
      Host: "app.internal",
      "x-morphz-cloud-proxy-token": proxyToken,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    });
    assert.equal(crossSiteApiNavSpoof.status, 403);

    // 5. POST /api/connection/check exposes modelSettingsAvailable=true
    const checkRes = await fetch(origin + "/api/connection/check", {
      method: "POST",
      headers: {
        Origin: publicOrigin,
        "x-morphz-cloud-proxy-token": proxyToken,
        "X-Morphz-Token": expectedCsrf,
      },
    });
    assert.equal(checkRes.status, 200);
    const checkBody = await checkRes.json();
    assert.equal(checkBody.modelSettingsAvailable, true);

    // 6. POST /api/model-settings/read and /api/model-settings/update are permitted (not 403)
    const readSettings = await fetch(origin + "/api/model-settings/read", {
      method: "POST",
      headers: {
        Origin: publicOrigin,
        "x-morphz-cloud-proxy-token": proxyToken,
        "X-Morphz-Token": expectedCsrf,
      },
    });
    assert.equal(readSettings.status, 200);
    const updateSettings = await fetch(origin + "/api/model-settings/update", {
      method: "POST",
      headers: {
        Origin: publicOrigin,
        "Content-Type": "application/json",
        "x-morphz-cloud-proxy-token": proxyToken,
        "X-Morphz-Token": expectedCsrf,
      },
      body: JSON.stringify({ action: "selectModel", model: "default-model" }),
    });
    assert.notEqual(updateSettings.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => runtimeServer.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSE 订阅端点返回 UTF-8 text/event-stream 与 no-transform 防缓冲响应头", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-http-sse-"));
  const store = new WorkspaceStore(join(directory, "workspace.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, store);
  const server = createAppServer(store, {
    port: 0,
    webRoot: "/nonexistent",
    workspaceChanges: domains.workspaceChanges,
    platformWork: domains.work,
    platformDocuments: domains.content,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const controller = new AbortController();
  try {
    const res = await fetch(origin + "/api/platform/workspace/stream", {
      headers: { Origin: origin },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("content-type"),
      "text/event-stream; charset=utf-8",
    );
    assert.equal(
      res.headers.get("cache-control"),
      "no-cache, no-store, no-transform",
    );
    controller.abort();
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
