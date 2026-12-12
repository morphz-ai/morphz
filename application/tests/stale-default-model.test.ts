import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";

test("陈旧默认模型在读取 inference 或修改默认模型后立即同步并触发状态广播", async () => {
  let currentModel = "old-model";
  let availableModels = ["old-model", "new-model", "third-model"];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("Content-Type", "application/json");
    const path = req.url?.split("?")[0] ?? "";
    if (path === "/api/admin/status") {
      res.end(JSON.stringify({ model: currentModel }));
    } else if (path === "/api/session-io/capabilities") {
      res.end(
        JSON.stringify({
          enabled: true,
          directed_input: false,
          client_metadata: false,
          lanes: false,
          browser_edge: false,
          formats: [],
        }),
      );
    } else if (path === "/api/admin/inference") {
      if (req.method === "PUT") {
        const parsed = JSON.parse(body || "{}") as { model?: string };
        if (parsed.model) currentModel = parsed.model;
        res.end(JSON.stringify({ model: currentModel }));
        return;
      }
      res.end(
        JSON.stringify({
          model: currentModel,
          models: availableModels,
          model_options: availableModels.map((id) => ({ id, label: id })),
        }),
      );
    } else if (path === "/api/admin/providers") {
      res.end(
        JSON.stringify({
          auth_adapters: [],
          provider_instances: {},
          auth_accounts: {},
          model_routes: {},
          discovered_models: [],
        }),
      );
    } else if (path === "/api/admin/response-annotations") {
      res.end(JSON.stringify({ mode: "off" }));
    } else if (path === "/api/approvals") {
      res.end(JSON.stringify({ approvals: [] }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const fixture = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${port}`,
      token: "stale-default-model-test",
      namespace: randomUUID(),
    },
    { paused: false },
  );

  try {
    fixture.runtime.start();
    await fixture.runtime.tick();
    assert.equal(fixture.runtime.platformStatus().model, "old-model");

    // 1. 模拟 models.toml 热更新：默认模型改为 new-model，且 old-model 已移除
    currentModel = "new-model";
    availableModels = ["new-model", "third-model"];

    let statusNotifications = 0;
    const unsubscribe = fixture.runtime.observeRuntimeStatusChanges(() => {
      statusNotifications++;
    });

    try {
      await assert.rejects(
        fixture.session().platformMessage({
          commandId: randomUUID(),
          operation: {
            type: "record-input",
            projectId: fixture.projectId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            body: "ping",
            targetActantId: "morphz-agent",
            model: "old-model",
          },
        }),
        /所选模型当前不可用/,
      );

      // 异步 microtask 通知在事件循环后生效
      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      assert.equal(fixture.runtime.platformStatus().model, "new-model");
      assert.equal(
        (fixture.store.runtimeState() as { model?: string }).model,
        "new-model",
      );
      assert.ok(statusNotifications >= 1);

      // 使用同步后的新默认模型发送成功
      await fixture.session().platformMessage({
        commandId: randomUUID(),
        operation: {
          type: "record-input",
          projectId: fixture.projectId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "ping",
          targetActantId: "morphz-agent",
          model: fixture.runtime.platformStatus().model,
        },
      });

      // 2. 通过 modelSettings 修改默认模型为 third-model，立刻同步并通知
      const prevNotifications = statusNotifications;
      await fixture.runtime.modelSettings.apply(
        {
          action: "default",
          model: "third-model",
          expectedCurrent: "new-model",
        },
        AbortSignal.timeout(5000),
        () => {},
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      assert.equal(fixture.runtime.platformStatus().model, "third-model");
      assert.equal(
        (fixture.store.runtimeState() as { model?: string }).model,
        "third-model",
      );
      assert.ok(statusNotifications > prevNotifications);
    } finally {
      unsubscribe();
    }
  } finally {
    await fixture.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
