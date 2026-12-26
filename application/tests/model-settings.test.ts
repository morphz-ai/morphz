import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeModelSettings } from "../packages/application/src/model-settings.js";
import {
  Application,
  applicationFailure,
} from "../packages/application/src/application.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";

async function fixture() {
  const secret = "fixture-never-render-this-key";
  const calls: { path: string; method: string; body: any }[] = [];
  const state = {
    model: "first",
    agentModels: [] as string[],
    policyReceipt: "evaluation-model-policy",
    effort: "high",
    fail: false,
    completed: false,
    delay: false,
    failureStatus: 400,
    missingCredential: false,
    annotations: "on",
    deleted: false,
    deleteStatus: 200,
    deleteCommitsBeforeError: false,
    deleteReceiptId: "existing",
  };
  const providers = {
    auth_adapters: [
      { id: "codex-oauth", stability: "stable" },
      { id: "xai-oauth", stability: "experimental" },
    ],
    provider_instances: {
      original: {
        models: {
          first: {
            context_window_tokens: 32000,
            prompt_cache_strategy: "disabled",
          },
          second: {},
        },
        headers: { Authorization: secret },
      },
    },
    auth_accounts: {
      existing: {
        config: {
          provider: "original",
          label: "Existing account",
          credential_ref: secret,
        },
        effective_enabled: true,
        oauth: false,
        authenticated: true,
      },
      pending: {
        config: { provider: "original", label: "Not an account yet" },
        effective_enabled: true,
        oauth: true,
        authenticated: false,
      },
    },
    model_routes: {
      first: {
        display_alias: "First label",
        candidates: [
          { provider: "original", model: "first", account: "existing" },
        ],
      },
    },
    discovered_models: [
      { auth_account_id: "existing", physical_model: "second" },
    ],
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({
      path: req.url!,
      method: req.method!,
      body: body ? JSON.parse(body) : undefined,
    });
    res.setHeader("Content-Type", "application/json");
    if (state.delay) return;
    if (state.missingCredential && req.url?.endsWith("/refresh-models")) {
      res.writeHead(424);
      res.end(
        JSON.stringify({
          error: { code: "credential_missing", message: secret },
        }),
      );
      return;
    }
    if (state.fail) {
      res.writeHead(state.failureStatus);
      res.end(JSON.stringify({ error: secret }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(401);
      res.end("{}");
      return;
    }
    const json = (value: unknown) => res.end(JSON.stringify(value));
    if (req.url === "/api/admin/providers") {
      const { existing: _removed, ...remaining } = providers.auth_accounts;
      return json({
        ...providers,
        selected_model_alias: state.model,
        allowed_evaluation_models: state.agentModels,
        auth_accounts: state.deleted ? remaining : providers.auth_accounts,
      });
    }
    if (
      req.url === "/api/admin/providers/accounts/existing" &&
      req.method === "DELETE"
    ) {
      if (state.deleteStatus !== 200) {
        if (state.deleteCommitsBeforeError) state.deleted = true;
        res.writeHead(state.deleteStatus);
        return json({ error: secret });
      }
      state.deleted = true;
      return json({
        kind: "auth_account",
        id: state.deleteReceiptId,
        managed_config_path: secret,
        restart_required: false,
        credential: secret,
      });
    }
    if (req.url === "/api/admin/response-annotations") {
      if (body) {
        const data = JSON.parse(body);
        if (
          data.mode !== state.annotations &&
          data.expected_mode !== state.annotations
        ) {
          res.writeHead(409);
          return json({ error: "conflict" });
        }
        state.annotations = data.mode;
        return json({
          mode: state.annotations,
          scope: "new_executions",
          persistent: true,
        });
      }
      return json({ mode: state.annotations });
    }
    if (req.url === "/api/admin/providers/accounts/existing/connection")
      return json({
        account_id: "existing",
        base_url: "https://example.com/v1",
        protocol: "openai-responses",
        version: "connection-v2",
        key_editable: true,
        key_unavailable_reason: null,
        endpoint_accounts: ["Existing account"],
        key_accounts: ["Existing account"],
        api_key: secret,
        credential_ref: secret,
      });
    if (req.url === "/api/admin/providers/oauth/services")
      return json({
        services: [
          { id: "codex", auth_adapter: "codex-oauth" },
          { id: "xai", auth_adapter: "xai-oauth" },
        ],
      });
    if (req.url === "/api/admin/evaluation-model-policy" && req.method === "PUT") {
      const data = JSON.parse(body);
      if (data.expected_policy.primary_model !== state.model ||
          JSON.stringify(data.expected_policy.allowed_evaluation_models) !== JSON.stringify(state.agentModels)) {
        res.writeHead(409);
        return json({ error: secret });
      }
      state.agentModels = data.allowed_evaluation_models;
      return json({
        kind: "evaluation_model_policy", id: state.policyReceipt, restart_required: false,
        managed_config_path: secret,
      });
    }
    if (req.url === "/api/admin/inference") {
      if (body) {
        const data = JSON.parse(body);
        state.model = data.model;
        if (data.reasoning_effort) state.effort = data.reasoning_effort;
      }
      return json({
        model: state.model,
        models: ["first", "second"],
        reasoning_effort: state.effort,
        model_options: [
          {
            id: "first",
            label: "First",
            supported_reasoning_efforts: ["high"],
          },
          { id: "second", label: "Second", supported_reasoning_efforts: [] },
        ],
      });
    }
    if (req.url === "/api/admin/providers/discover-models")
      return json({ models: ["second", "first", "second"] });
    if (req.url === "/api/admin/providers/oauth/start")
      return json({
        login_id: "login-1",
        account_id: "new-account",
        authorization_url: "https://example.com/authorize?state=test",
        expires_at: new Date(Date.now() + 60000).toISOString(),
        poll_interval_secs: 2,
        flow: "authorization_code_pkce",
      });
    if (req.url === "/api/admin/providers/oauth/login-1/continue") {
      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      return json(
        state.completed
          ? {
              status: "complete",
              account: { account_id: "new-account", access_token: secret },
            }
          : { status: "pending", retry_after_secs: 3 },
      );
    }
    return json({
      managed_config_path: "/private/runtime/config",
      credential: secret,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    token: secret,
    namespace: randomUUID(),
  };
  const settings = new RuntimeModelSettings(() => config);
  const apply = (action: unknown) =>
    settings.apply(action, AbortSignal.timeout(5000), () => {});
  const read = () => settings.read(AbortSignal.timeout(5000), () => {});
  return {
    settings,
    config,
    providers,
    state,
    calls,
    secret,
    apply,
    read,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test("Agent model grants use the existing Runtime policy without changing the primary, probing models or hiding conflicts", async () => {
  const f = await fixture();
  try {
    assert.deepEqual((await f.read()).agentModels, []);
    assert.equal(f.calls.length, 4);
    const action = { action: "agent-models", models: ["second", "first", "second"], expectedCurrent: "first", expectedModels: [] };
    await assert.rejects(f.apply({ ...action, models: ["unavailable"] }), /不可用/);
    await assert.rejects(f.apply({ ...action, expectedCurrent: "stale" }), /默认模型/);
    assert.ok(f.calls.every((c) => c.method === "GET"));
    assert.deepEqual(await f.apply(action), { kind: "saved" });
    assert.deepEqual(f.calls.filter((c) => c.method !== "GET"), [
      { path: "/api/admin/evaluation-model-policy", method: "PUT", body: {
        primary_model: "first", allowed_evaluation_models: ["second"],
        expected_policy: { primary_model: "first", allowed_evaluation_models: [] },
      } },
    ]);
    const after = await f.read();
    assert.deepEqual(after.agentModels, ["second"]);
    assert.equal(after.catalog.current, "first");
    assert.equal(f.state.effort, "high");
    await assert.rejects(f.apply({ ...action, models: [] }), /授权或默认模型已变更/);
    assert.deepEqual(f.state.agentModels, ["second"]);
    await f.apply({ ...action, expectedModels: ["second"], models: [] });
    assert.deepEqual(f.state.agentModels, []);
    f.state.policyReceipt = "other";
    await assert.rejects(f.apply(action));
    assert.ok(f.calls.every((c) => !c.path.includes("/completions")));
  } finally {
    await f.close();
  }
});

test("response annotation setting reads and saves the Runtime default, detects stale windows and never calls a model", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.read()).responseAnnotations, "on");
    await f.apply({
      action: "response-annotations",
      mode: "off",
      expectedMode: "on",
    });
    assert.equal((await f.read()).responseAnnotations, "off");
    await assert.rejects(
      f.apply({
        action: "response-annotations",
        mode: "on",
        expectedMode: "on",
      }),
    );
    assert.equal((await f.read()).responseAnnotations, "off");
    await f.apply({
      action: "response-annotations",
      mode: "on",
      expectedMode: "off",
    });
    assert.equal((await f.read()).responseAnnotations, "on");
    assert.ok(
      f.calls.every(
        (call) =>
          !call.path.includes("/completions") &&
          !call.path.includes("/responses"),
      ),
    );
    assert.equal(f.state.model, "first");
  } finally {
    await f.close();
  }
});

test("model settings return only sanitized real accounts, actual services and enabled models", async () => {
  const f = await fixture();
  try {
    const result = await f.read();
    assert.equal(result.accounts.length, 1);
    assert.equal(result.accounts[0]!.label, "Existing account");
    assert.deepEqual(result.accounts[0]!.models, [
      { id: "first", enabled: true },
      { id: "second", enabled: false },
    ]);
    assert.equal(result.services.length, 2);
    assert.equal(result.services[1]!.experimental, true);
    assert.ok(!JSON.stringify(result).includes(f.secret));
    assert.ok(!JSON.stringify(result).includes("credential_ref"));
  } finally {
    await f.close();
  }
});
test("API connection edits are bounded, redact secrets, preserve accounts and expose conflicts", async () => {
  const f = await fixture();
  try {
    const read = await f.apply({
      action: "api-connection-read",
      accountId: "existing",
    });
    assert.equal(read.kind, "connection");
    assert.ok(!JSON.stringify(read).includes(f.secret));
    assert.ok(!JSON.stringify(read).includes("credential_ref"));
    await f.apply({
      action: "api-endpoint",
      accountId: "existing",
      expectedVersion: "v1",
      baseUrl: "https://example.com/next/",
    });
    await f.apply({
      action: "api-key",
      accountId: "existing",
      expectedVersion: "v2",
      apiKey: "replacement-fixture",
    });
    assert.deepEqual(
      f.calls.filter((c) => c.method !== "GET").map((c) => c.body),
      [
        {
          kind: "endpoint",
          expected_version: "v1",
          base_url: "https://example.com/next",
        },
        {
          kind: "credential",
          expected_version: "v2",
          api_key: "replacement-fixture",
        },
      ],
    );
    assert.ok(f.calls.every((c) => c.path.endsWith("/connection")));
    await assert.rejects(
      f.apply({
        action: "api-endpoint",
        accountId: "existing",
        expectedVersion: "v1",
        baseUrl: "https://example.com?token=secret",
      }),
      /API 地址/,
    );
    f.state.fail = true;
    f.state.failureStatus = 409;
    await assert.rejects(
      f.apply({
        action: "api-key",
        accountId: "existing",
        expectedVersion: "stale",
        apiKey: f.secret,
      }),
      /重新载入/,
    );
  } finally {
    await f.close();
  }
});
test("missing provider credentials name the recovery without exposing Runtime or upstream details", async () => {
  const f = await fixture();
  try {
    f.state.missingCredential = true;
    await assert.rejects(
      f.apply({ action: "account-refresh", accountId: "existing" }),
      (error: Error) => {
        assert.match(error.message, /API 连接缺少密钥/);
        assert.match(error.message, /编辑连接/);
        assert.ok(!error.message.includes(f.secret));
        return true;
      },
    );
    assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
    assert.equal(f.state.model, "first");
    assert.equal(f.state.effort, "high");
    assert.equal((await f.read()).accounts[0]?.models.length, 2);
  } finally {
    await f.close();
  }
});
test("account deletion verifies the selected snapshot, uses the existing Runtime deletion and is idempotent without touching other settings", async () => {
  const f = await fixture();
  try {
    const account = (await f.read()).accounts[0]!;
    const action = {
      action: "account-delete",
      accountId: account.id,
      expectedVersion: account.version,
    };
    await assert.rejects(
      f.apply({ ...action, expectedVersion: "stale" }),
      /账号.*更新.*刷新/,
    );
    assert.ok(!f.calls.some((call) => call.method === "DELETE"));
    assert.deepEqual(await f.apply(action), {
      kind: "removed",
      accountId: account.id,
    });
    assert.equal((await f.read()).accounts.length, 0);
    assert.deepEqual(await f.apply(action), {
      kind: "removed",
      accountId: account.id,
    });
    const writes = f.calls.filter((call) => call.method !== "GET");
    assert.deepEqual(writes, [
      {
        method: "DELETE",
        path: "/api/admin/providers/accounts/existing",
        body: undefined,
      },
    ]);
    assert.equal(f.state.model, "first");
    assert.equal(f.state.effort, "high");
    assert.ok(f.providers.auth_accounts.pending);
    assert.ok(!JSON.stringify(await f.apply(action)).includes(f.secret));
  } finally {
    await f.close();
  }
});
test("rejected account deletion preserves the original account, names recovery and never leaks provider details", async () => {
  const f = await fixture();
  try {
    const account = (await f.read()).accounts[0]!;
    f.state.deleteStatus = 409;
    await assert.rejects(
      f.apply({
        action: "account-delete",
        accountId: account.id,
        expectedVersion: account.version,
      }),
      (error: Error) => {
        assert.match(error.message, /无法删除.*账号/);
        assert.match(error.message, /共用|可用模型/);
        assert.ok(!error.message.includes(f.secret));
        return true;
      },
    );
    assert.equal(f.state.deleted, false);
    assert.equal((await f.read()).accounts[0]!.id, account.id);
    assert.equal(f.calls.filter((call) => call.method === "DELETE").length, 1);
  } finally {
    await f.close();
  }
});
test("account deletion rechecks live authority after its snapshot read and refuses an aborted request", async () => {
  const f = await fixture();
  try {
    const account = (await f.read()).accounts[0]!;
    const action = {
      action: "account-delete",
      accountId: account.id,
      expectedVersion: account.version,
    };
    let checks = 0;
    await assert.rejects(
      f.settings.apply(action, AbortSignal.timeout(5000), () => {
        if (++checks >= 4) throw new Error("revoked");
      }),
      /revoked/,
    );
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(f.settings.apply(action, cancelled.signal, () => {}));
    assert.ok(!f.calls.some((call) => call.method === "DELETE"));
    assert.equal(f.state.deleted, false);
  } finally {
    await f.close();
  }
});
test("an uncertain deletion is recovered from authoritative absence without issuing a second delete", async () => {
  const f = await fixture();
  try {
    const account = (await f.read()).accounts[0]!;
    const action = {
      action: "account-delete",
      accountId: account.id,
      expectedVersion: account.version,
    };
    f.state.deleteStatus = 503;
    f.state.deleteCommitsBeforeError = true;
    await assert.rejects(f.apply(action), /未确认操作成功/);
    assert.equal(f.state.deleted, true);
    assert.deepEqual(await f.apply(action), {
      kind: "removed",
      accountId: account.id,
    });
    assert.equal(f.calls.filter((call) => call.method === "DELETE").length, 1);
  } finally {
    await f.close();
  }
});
test("a mismatched deletion receipt is not a successful removal and never exposes its private fields", async () => {
  const f = await fixture();
  try {
    const account = (await f.read()).accounts[0]!;
    f.state.deleteReceiptId = f.secret;
    await assert.rejects(
      f.apply({
        action: "account-delete",
        accountId: account.id,
        expectedVersion: account.version,
      }),
      (error: Error) => {
        assert.match(error.message, /未确认账号删除.*刷新/);
        assert.ok(!error.message.includes(f.secret));
        return true;
      },
    );
  } finally {
    await f.close();
  }
});
test("default model writes only the requested setting, is retry safe, and rejects stale/unavailable selections", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.apply({ action: "default", model: "second", expectedCurrent: "stale" }),
      /刷新/,
    );
    await assert.rejects(
      f.apply({
        action: "default",
        model: "missing",
        expectedCurrent: "first",
      }),
      /不可用/,
    );
    await f.apply({
      action: "default",
      model: "second",
      expectedCurrent: "first",
    });
    assert.deepEqual(f.calls.find((c) => c.method === "PUT")?.body, {
      model: "second",
      reasoning_effort: "",
    });
    await f.apply({
      action: "default",
      model: "second",
      expectedCurrent: "first",
    });
    assert.equal(f.calls.filter((c) => c.method === "PUT").length, 1);
  } finally {
    await f.close();
  }
});

test("switching default model clamps reasoning effort to a concrete supported level without sending default", async () => {
  const calls: { url: string; method: string; body: any }[] = [];
  let model = "astra";
  let effort = "xhigh";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({
      url: req.url!,
      method: req.method!,
      body: body ? JSON.parse(body) : undefined,
    });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/admin/inference") {
      if (req.method === "PUT") {
        const data = JSON.parse(body);
        model = data.model;
        if (typeof data.reasoning_effort === "string") effort = data.reasoning_effort;
      }
      return res.end(
        JSON.stringify({
          model,
          models: ["astra", "compact"],
          reasoning_effort: effort,
          model_options: [
            {
              id: "astra",
              label: "gpt-6.3-astra",
              supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
            },
            {
              id: "compact",
              label: "Compact",
              supported_reasoning_efforts: ["low", "medium"],
            },
          ],
        }),
      );
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const config = {
      url: `http://127.0.0.1:${port}`,
      token: "test",
      namespace: randomUUID(),
    };
    const settings = new RuntimeModelSettings(() => config);
    await settings.apply(
      { action: "default", model: "compact", expectedCurrent: "astra" },
      new AbortController().signal,
      () => {},
    );
    assert.deepEqual(calls.find((c) => c.method === "PUT")?.body, {
      model: "compact",
      reasoning_effort: "medium",
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("model-settings read exposes catalog.reasoning and default-reasoning enforces CAS, capability, and idempotency", async () => {
  const calls: { url: string; method: string; body: any }[] = [];
  let model = "astra";
  let effort = "low";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({
      url: req.url!,
      method: req.method!,
      body: body ? JSON.parse(body) : undefined,
    });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/admin/providers") {
      return res.end(
        JSON.stringify({
          selected_model_alias: model,
          allowed_evaluation_models: [],
          auth_adapters: [],
          provider_instances: {},
          auth_accounts: {},
          model_routes: {},
          discovered_models: [],
        }),
      );
    }
    if (req.url === "/api/admin/providers/oauth/services") {
      return res.end(JSON.stringify({ services: [] }));
    }
    if (req.url === "/api/admin/response-annotations") {
      return res.end(JSON.stringify({ mode: "off" }));
    }
    if (req.url === "/api/admin/inference") {
      if (req.method === "PUT") {
        const data = JSON.parse(body);
        model = data.model;
        if (typeof data.reasoning_effort === "string") effort = data.reasoning_effort;
      }
      return res.end(
        JSON.stringify({
          model,
          models: ["astra", "compact"],
          reasoning_effort: effort,
          model_options: [
            {
              id: "astra",
              label: "gpt-6.3-astra",
              supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
            },
            {
              id: "compact",
              label: "Compact",
              supported_reasoning_efforts: ["low", "medium"],
            },
          ],
        }),
      );
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const config = {
      url: `http://127.0.0.1:${port}`,
      token: "test",
      namespace: randomUUID(),
    };
    const settings = new RuntimeModelSettings(() => config);
    const snapshot = await settings.read(AbortSignal.timeout(5000), () => {});
    assert.equal(snapshot.catalog.reasoning?.current, "low");
    assert.deepEqual(snapshot.catalog.reasoning?.levels, [
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    await assert.rejects(
      settings.apply(
        {
          action: "default-reasoning",
          reasoningEffort: "high",
          expectedCurrentModel: "stale-model",
          expectedReasoningEffort: "low",
        },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /默认模型已被修改/,
    );
    await assert.rejects(
      settings.apply(
        {
          action: "default-reasoning",
          reasoningEffort: "high",
          expectedCurrentModel: "astra",
          expectedReasoningEffort: "medium",
        },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /默认思考强度已被修改/,
    );
    // Idempotent no-op when matching current level.
    assert.deepEqual(
      await settings.apply(
        {
          action: "default-reasoning",
          reasoningEffort: "low",
          expectedCurrentModel: "astra",
          expectedReasoningEffort: "low",
        },
        AbortSignal.timeout(5000),
        () => {},
      ),
      { kind: "saved" },
    );
    assert.equal(calls.filter((c) => c.method === "PUT").length, 0);
    // Valid update sends model + reasoning_effort.
    assert.deepEqual(
      await settings.apply(
        {
          action: "default-reasoning",
          reasoningEffort: "xhigh",
          expectedCurrentModel: "astra",
          expectedReasoningEffort: "low",
        },
        AbortSignal.timeout(5000),
        () => {},
      ),
      { kind: "saved" },
    );
    assert.deepEqual(calls.find((c) => c.method === "PUT")?.body, {
      model: "astra",
      reasoning_effort: "xhigh",
    });
    // Unsupported level on compact is rejected.
    model = "compact";
    effort = "medium";
    await assert.rejects(
      settings.apply(
        {
          action: "default-reasoning",
          reasoningEffort: "xhigh",
          expectedCurrentModel: "compact",
          expectedReasoningEffort: "medium",
        },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /不支持该思考强度/,
    );
    assert.equal(calls.filter((c) => c.method === "PUT").length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("account-refresh preserves discovered_model_profiles and account-models persists supported_reasoning_efforts", async () => {
  const calls: { url: string; method: string; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({
      url: req.url!,
      method: req.method!,
      body: body ? JSON.parse(body) : undefined,
    });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/admin/providers") {
      return res.end(
        JSON.stringify({
          provider_instances: {
            codex: { models: {} },
          },
          auth_accounts: {
            "acc-1": {
              config: { provider: "codex", label: "Codex" },
              effective_enabled: true,
              oauth: true,
              authenticated: true,
            },
          },
          model_routes: {},
          discovered_models: [
            { auth_account_id: "acc-1", physical_model: "gpt-6.3-astra" },
          ],
        }),
      );
    }
    if (req.url === "/api/admin/providers/accounts/acc-1/refresh-models") {
      return res.end(
        JSON.stringify({
          catalog_error: null,
          discovered_model_profiles: {
            "gpt-6.3-astra": {
              supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
              context_window_tokens: 262144,
            },
          },
        }),
      );
    }
    if (req.url === "/api/admin/response-annotations") {
      return res.end(JSON.stringify({ mode: "off" }));
    }
    if (req.url === "/api/admin/inference") {
      return res.end(
        JSON.stringify({
          model: "",
          models: [],
          model_options: [],
          reasoning_effort: null,
        }),
      );
    }
    if (req.url === "/api/admin/providers/oauth/services") {
      return res.end(JSON.stringify({ services: [] }));
    }
    if (req.url === "/api/admin/providers/accounts/acc-1/models") {
      return res.end(JSON.stringify({ ok: true }));
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const config = {
      url: `http://127.0.0.1:${port}`,
      token: "test",
      namespace: randomUUID(),
    };
    const settings = new RuntimeModelSettings(() => config);
    await settings.apply(
      { action: "account-refresh", accountId: "acc-1" },
      new AbortController().signal,
      () => {},
    );
    const snapshot = await settings.read(new AbortController().signal, () => {});
    const version = snapshot.accounts[0]!.version;
    await settings.apply(
      {
        action: "account-models",
        accountId: "acc-1",
        expectedVersion: version,
        models: ["gpt-6.3-astra"],
      },
      new AbortController().signal,
      () => {},
    );
    const putBody = calls.find(
      (c) => c.url === "/api/admin/providers/accounts/acc-1/models",
    )?.body;
    assert.deepEqual(putBody.models[0].supported_reasoning_efforts, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    assert.equal(putBody.models[0].context_window_tokens, 262144);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("API onboarding reuses Runtime atomic setup with stable identities and never returns the secret", async () => {
  const f = await fixture();
  try {
    const action = {
      action: "connect-api",
      requestId: randomUUID(),
      protocol: "openai-responses",
      baseUrl: "https://example.com/v1",
      apiKey: f.secret,
      label: "My account",
      model: "gpt-test",
    };
    const first = await f.apply(action),
      second = await f.apply(action);
    assert.deepEqual(first, second);
    assert.ok(!JSON.stringify(first).includes(f.secret));
    const writes = f.calls.filter((c) => c.method === "PUT");
    assert.deepEqual(writes[0]!.body, writes[1]!.body);
    assert.equal(writes[0]!.body.managed_secret.value, f.secret);
    assert.ok(writes[0]!.body.provider_id.startsWith("desktop-"));
    assert.equal(writes[0]!.body.account.secret_backend, "morphz_env_file");
    assert.ok(
      writes[0]!.body.route.aliases.includes(
        writes[0]!.body.route.display_alias,
      ),
    );
    assert.deepEqual(
      await f.apply({
        action: "discover",
        protocol: "openai-chat",
        baseUrl: "https://example.com/v1",
        apiKey: f.secret,
      }),
      { kind: "discovered", models: ["first", "second"] },
    );
    for (const baseUrl of [
      "http://example.com",
      "https://user:key@example.com",
      "https://example.com?token=x",
      "file:///private/key",
    ]) {
      await assert.rejects(f.apply({ ...action, baseUrl }));
    }
  } finally {
    await f.close();
  }
});
test("model enablement preserves model profiles and aliases and rejects stale account versions", async () => {
  const f = await fixture();
  try {
    const account = (await f.read()).accounts[0]!;
    await assert.rejects(
      f.apply({
        action: "account-models",
        accountId: account.id,
        models: ["first"],
        expectedVersion: "old",
      }),
      /刷新/,
    );
    await f.apply({
      action: "account-models",
      accountId: account.id,
      models: ["first", "second"],
      expectedVersion: account.version,
    });
    const first = f.calls.find((c) => c.method === "PUT")!.body.models[0];
    assert.equal(first.alias, "First label");
    assert.equal(first.context_window_tokens, 32000);
    assert.equal(first.prompt_cache_strategy, "disabled");
    await assert.rejects(
      f.apply({
        action: "account-models",
        accountId: account.id,
        models: ["unknown"],
        expectedVersion: account.version,
      }),
      /请选择/,
    );
  } finally {
    await f.close();
  }
});
test("OAuth keeps login capability in host, supports poll/callback/cancel, and strips token metadata", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.apply({ action: "oauth-poll", loginId: "someone-else" }),
      /失效/,
    );
    await assert.rejects(
      f.apply({ action: "oauth-start", service: "unregistered" }),
      /不可用/,
    );
    const start = await f.apply({ action: "oauth-start", service: "codex" });
    assert.equal(start.kind, "login");
    assert.deepEqual(
      await f.apply({ action: "oauth-poll", loginId: "login-1" }),
      { kind: "pending", retrySeconds: 3 },
    );
    f.state.completed = true;
    assert.deepEqual(
      await f.apply({
        action: "oauth-complete",
        loginId: "login-1",
        response: "fixture-code",
      }),
      { kind: "saved", accountId: "new-account" },
    );
    assert.equal(f.calls.at(-1)!.body.kind, "authorization_response");
    await assert.rejects(f.apply({ action: "oauth-poll", loginId: "login-1" }));
    await f.apply({ action: "oauth-start", service: "codex" });
    assert.deepEqual(
      await f.apply({ action: "oauth-cancel", loginId: "login-1" }),
      { kind: "cancelled" },
    );
  } finally {
    await f.close();
  }
});
test("provider error bodies, credentials and callbacks never escape; identity is rechecked before writes", async () => {
  const f = await fixture();
  try {
    f.state.fail = true;
    await assert.rejects(
      f.read(),
      (error) => !JSON.stringify(applicationFailure(error)).includes(f.secret),
    );
    f.state.fail = false;
    let checks = 0;
    await assert.rejects(
      f.settings.apply(
        { action: "default", model: "second", expectedCurrent: "first" },
        AbortSignal.timeout(5000),
        () => {
          checks++;
          if (checks >= 4) throw Error("revoked");
        },
      ),
      /revoked/,
    );
    assert.ok(!f.calls.some((c) => c.method === "PUT"));
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      f.settings.apply(
        { action: "oauth-start", service: "codex" },
        cancelled.signal,
        () => {},
      ),
    );
    assert.ok(!f.calls.some((c) => c.method === "POST"));
  } finally {
    await f.close();
  }
});
test("remote and non-owner sessions cannot use host model management", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-model-permissions-"));
  const store = new WorkspaceStore(join(directory, "workspace.sqlite"));
  try {
    const application = new Application(store);
    await assert.rejects(
      application
        .session(localAccess)
        .modelSettings(undefined, AbortSignal.timeout(1000)),
      /本机/,
    );
    await assert.rejects(
      application
        .session({ ...localAccess, principalId: "another-user" })
        .modelSettings(undefined, AbortSignal.timeout(1000)),
      /本机/,
    );
    for (const access of [
      localAccess,
      { ...localAccess, principalId: "another-user" },
      { ...localAccess, actantId: "another-agent" },
    ]) {
      await assert.rejects(
        application.session(access).modelSettings(
          {
            action: "account-delete",
            accountId: "existing",
            expectedVersion: "v1",
          },
          AbortSignal.timeout(1000),
          true,
        ),
        /本机/,
      );
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("expired OAuth cancellation is idempotent and does not trap the dialog", async () => {
  const f = await fixture();
  try {
    await f.apply({ action: "oauth-start", service: "codex" });
    f.state.fail = true;
    f.state.failureStatus = 404;
    assert.deepEqual(
      await f.apply({ action: "oauth-cancel", loginId: "login-1" }),
      { kind: "cancelled" },
    );
  } finally {
    await f.close();
  }
});

test("connect-api uses Runtime default_value_backend and cloud owner Codex uses codex-device", async () => {
  const requests: { url: string; method: string; body: any }[] = [];
  let oauthFailure: { status: number; message: string } | null = null;
  let backendUnavailable = false;
  const secret = "cloud-fixture-secret";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = body ? JSON.parse(body) : undefined;
    requests.push({ url: req.url ?? "", method: req.method ?? "", body: parsed });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/admin/secrets?collection=backends&limit=1") {
      if (backendUnavailable) return res.end(JSON.stringify({ collection: "backends" }));
      return res.end(
        JSON.stringify({
          collection: "backends",
          default_value_backend: "cloud_agent_cell",
          backends: [{ id: "cloud_agent_cell" }],
        }),
      );
    }
    if (req.url === "/api/admin/providers/setup" && req.method === "PUT") {
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/api/admin/providers/oauth/services") {
      return res.end(
        JSON.stringify({
          services: [{ id: "codex", auth_adapter: "codex-oauth" }],
        }),
      );
    }
    if (req.url === "/api/admin/providers/oauth/start" && req.method === "POST") {
      if (oauthFailure) {
        res.writeHead(oauthFailure.status);
        return res.end(
          JSON.stringify({
            error: {
              message: oauthFailure.message,
            },
          }),
        );
      }
      res.writeHead(201);
      return res.end(
        JSON.stringify({
          login_id: "device-login-1",
          account_id: "new-codex-account",
          verification_uri: "https://auth.openai.com/codex/device",
          user_code: "ABCD-1234",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          poll_interval_secs: 5,
          flow: "device_code",
        }),
      );
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = {
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      token: secret,
      namespace: randomUUID(),
    };
    const settings = new RuntimeModelSettings(
      () => config,
      undefined,
      true,
    );
    const request = {
      action: "connect-api",
      requestId: "11111111-1111-4111-8111-111111111111",
      label: "DeepSeek",
      protocol: "openai-chat",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-test-value",
      model: "deepseek-chat",
    } as const;
    const saved = await settings.apply(
      request,
      AbortSignal.timeout(5000),
      () => {},
    );
    assert.equal(saved.kind, "saved");
    const setupReq = requests.find((r) => r.url === "/api/admin/providers/setup");
    assert.ok(setupReq);
    assert.equal(setupReq.body.account.secret_backend, "cloud_agent_cell");
    assert.equal(setupReq.body.managed_secret.value_backend, "cloud_agent_cell");

    requests.length = 0;
    backendUnavailable = true;
    await assert.rejects(
      settings.apply(request, AbortSignal.timeout(5000), () => {}),
      /未能确认运行服务的凭据存储/,
    );
    assert.deepEqual(requests.map((r) => r.method), ["GET"]);

    requests.length = 0;
    const local = new RuntimeModelSettings(() => config);
    assert.equal((await local.apply(request, AbortSignal.timeout(5000), () => {})).kind, "saved");
    assert.deepEqual(requests.map((r) => r.method), ["PUT"]);
    const localSetup = requests[0];
    assert.ok(localSetup);
    assert.equal(localSetup.body.account.secret_backend, "morphz_env_file");
    assert.equal(localSetup.body.managed_secret.value_backend, "morphz_env_file");

    const login = await settings.apply(
      { action: "oauth-start", service: "codex" },
      AbortSignal.timeout(5000),
      () => {},
    );
    assert.equal(login.kind, "login");
    if (login.kind === "login") {
      assert.equal(login.login.userCode, "ABCD-1234");
      assert.equal(login.login.manualResponse, false);
    }
    const startReq = requests.find(
      (r) => r.url === "/api/admin/providers/oauth/start",
    );
    assert.equal(startReq?.body.service, "codex-device");

    oauthFailure = {
      status: 400,
      message:
        "the current ChatGPT account or workspace has not enabled Codex device-code login",
    };
    await assert.rejects(
      settings.apply(
        { action: "oauth-start", service: "codex" },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /未开启 Codex 设备码登录/,
    );

    oauthFailure = {
      status: 503,
      message:
        "OAuth provider rejected login because the Runtime server's region is not supported (unsupported_country_region_territory)",
    };
    await assert.rejects(
      settings.apply(
        { action: "oauth-start", service: "codex" },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /所在地区不受该服务商支持/,
    );

    oauthFailure = {
      status: 503,
      message:
        "OAuth provider rejected the login request (HTTP 403); the Runtime server IP or region may be blocked by the provider",
    };
    await assert.rejects(
      settings.apply(
        { action: "oauth-start", service: "codex" },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /拒绝了当前运行服务的登录请求（HTTP 403）/,
    );

    oauthFailure = {
      status: 503,
      message:
        "OAuth provider could not be reached from the Runtime server; check outbound network or proxy settings",
    };
    await assert.rejects(
      settings.apply(
        { action: "oauth-start", service: "codex" },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /暂时无法连接到授权服务商/,
    );

    oauthFailure = {
      status: 503,
      message:
        "OAuth local callback port is already in use on this machine; close the conflicting process and retry",
    };
    await assert.rejects(
      settings.apply(
        { action: "oauth-start", service: "codex" },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /回调端口被占用/,
    );

    oauthFailure = {
      status: 403,
      message:
        "OAuth provider rejected login because the Runtime server's region is not supported (unsupported_country_region_territory)",
    };
    await assert.rejects(
      settings.apply(
        { action: "oauth-start", service: "codex" },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /连接凭据无效或没有模型管理权限/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("runtime callback_mode skips manual paste and OAuth continue maps closed-category errors", async () => {
  const secret = "cloud-fixture-secret";
  let continueError: { status: number; message: string } | null = null;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/admin/providers/oauth/services") {
      return res.end(
        JSON.stringify({
          services: [
            { id: "kimi-ai", auth_adapter: "kimi-ai-oauth" },
            { id: "anthropic", auth_adapter: "claude-oauth" },
          ],
        }),
      );
    }
    if (req.url === "/api/admin/providers/oauth/start" && req.method === "POST") {
      res.writeHead(201);
      return res.end(
        JSON.stringify({
          login_id: "runtime-login-1",
          account_id: "new-claude-account",
          authorization_url: "https://claude.ai/oauth/authorize?state=s1",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          poll_interval_secs: 2,
          flow: "authorization_code_pkce",
          callback_mode: "runtime",
        }),
      );
    }
    if (
      req.url === "/api/admin/providers/oauth/runtime-login-1/continue" &&
      req.method === "POST"
    ) {
      if (continueError) {
        res.writeHead(continueError.status);
        return res.end(JSON.stringify({ error: { message: continueError.message } }));
      }
      return res.end(JSON.stringify({ status: "pending", retry_after_secs: 2 }));
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = {
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      token: secret,
      namespace: randomUUID(),
    };
    const settings = new RuntimeModelSettings(() => config);
    const servicesRes = await settings.apply(
      { action: "oauth-start", service: "anthropic" },
      AbortSignal.timeout(5000),
      () => {},
    );
    assert.equal(servicesRes.kind, "login");
    if (servicesRes.kind === "login") {
      assert.equal(servicesRes.login.manualResponse, false);
    }
    continueError = { status: 400, message: "token expired or invalid_grant" };
    await assert.rejects(
      settings.apply(
        { action: "oauth-poll", loginId: "runtime-login-1" },
        AbortSignal.timeout(5000),
        () => {},
      ),
      /授权已失效、被拒绝或超时/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
