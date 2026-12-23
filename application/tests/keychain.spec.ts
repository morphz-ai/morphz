import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvalSchema,
  isBatchableFileApproval,
  isSecretInputApproval,
  reusableApprovalScopes,
  secretInputAlias,
} from "../packages/core/src/execution.js";
import {
  keychainFulfillSecretRequestInputSchema,
  keychainPutInputSchema,
} from "../packages/core/src/keychain.js";
import { writableBackends } from "../apps/web/src/features/keychain/keychain-helpers.js";
import { RuntimeKeychainService } from "../packages/application/src/keychain-service.js";
import { ChannelRouter } from "../packages/application/src/channel-router.js";
import { approvalFingerprint } from "../packages/application/src/execution.js";
import { Application } from "../packages/application/src/application.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import type { RuntimeConfig } from "../packages/application/src/runtime.js";

test("execution helpers classify request_secret and exclude reuse or batch approval", () => {
  const approval = approvalSchema.parse({
    status: "pending_human",
    requested_at: "2026-12-23T00:00:00Z",
    request: {
      approval_id: "apr_secret_1",
      session_id: "sess_1",
      context_id: "ctx_1",
      thread_id: "thr_1",
      justification: "Need OpenAI key to call API",
      action: {
        kind: "tool_operation",
        tool: "request_secret",
        operation: "provide_secret",
        target: "OPENAI_API_KEY",
      },
      requested: {},
      secret_request: {
        name: "OPENAI_API_KEY",
        label: "OpenAI API Key",
        kind: "api_key",
        suggested_scope: "session",
        replace_existing: false,
      },
      lease_offer: {
        principal_id: "p1",
        agent_id: "a1",
        session_id: "sess_1",
        thread_id: "thr_1",
        scope: "session",
        scope_id: "sess_1",
        target_id: "local",
        capability: "request_secret",
        capabilities: ["request_secret"],
        requested: {},
        policy_digest: "digest",
        duration_secs: 3600,
      },
    },
  });

  assert.equal(isSecretInputApproval(approval), true);
  assert.equal(secretInputAlias(approval), "OPENAI_API_KEY");
  assert.deepEqual(reusableApprovalScopes(approval), []);
  assert.equal(isBatchableFileApproval(approval), false);
});

test("keychain schemas validate provide vs use_existing invariants", () => {
  assert.throws(() =>
    keychainPutInputSchema.parse({
      name: "bad-alias",
      value: "v",
      scopeKind: "runtime",
    }),
  );
  assert.throws(() =>
    keychainPutInputSchema.parse({
      name: "GOOD_ALIAS",
      value: "v",
      scopeKind: "session",
    }),
  );
  assert.throws(() =>
    keychainFulfillSecretRequestInputSchema.parse({
      scope: { projectId: "p1", artifactId: null },
      approvalId: "a1",
      fingerprint: "fp1",
      mode: "use_existing",
      name: "OPENAI_API_KEY",
      value: "should-not-be-here",
    }),
  );
  assert.throws(() =>
    keychainFulfillSecretRequestInputSchema.parse({
      scope: { projectId: "p1", artifactId: null },
      approvalId: "a1",
      fingerprint: "fp1",
      mode: "provide",
      name: "OPENAI_API_KEY",
      scopeKind: "session",
    }),
  );
});

test("RuntimeKeychainService enforces owner auth, sanitizes errors, and uses exact inspect", async () => {
  const requests: { url: string; method: string; body: any }[] = [];
  let failLocked = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : undefined;
      requests.push({ url: req.url ?? "", method: req.method ?? "GET", body });
      res.setHeader("Content-Type", "application/json");
      if (failLocked) {
        res.statusCode = 500;
        res.end("macOS keychain is locked: secret-canary-999");
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/admin/secrets") {
        if (url.searchParams.get("name") === "OPENAI_API_KEY") {
          res.end(
            JSON.stringify({
              collection: "secrets",
              secrets: [
                {
                  name: "OPENAI_API_KEY",
                  secret_ref: "secret://runtime/OPENAI_API_KEY",
                  scope_kind: "session",
                  scope_id: "sess_1",
                  value_backend: "macos_keychain",
                  created_at: "2026-12-23T00:00:00Z",
                  updated_at: "2026-12-23T00:00:00Z",
                },
              ],
              backends: [],
              import_candidates: [],
              recent_usage: [],
              default_value_backend: "macos_keychain",
              has_more: false,
              next_cursor: null,
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            collection: url.searchParams.get("collection") ?? "secrets",
            secrets: [],
            backends: [
              {
                id: "macos_keychain",
                storage_kind: "native_keyring",
                supports_import: false,
                available: null,
                writable: null,
                checked: false,
                detail: "macOS Keychain (unchecked)",
              },
            ],
            import_candidates: [],
            recent_usage: [],
            default_value_backend: "macos_keychain",
            has_more: false,
            next_cursor: null,
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/admin/secrets") {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            name: body.name,
            secret_ref: `secret://runtime/${body.name}`,
            scope_kind: body.scope_kind,
            ...(body.scope_id ? { scope_id: body.scope_id } : {}),
            value_backend: body.value_backend ?? "macos_keychain",
            created_at: "2026-12-23T00:00:00Z",
            updated_at: "2026-12-23T00:00:00Z",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseConfig: RuntimeConfig = {
    url: `http://127.0.0.1:${address.port}`,
    token: "local-op-token",
    namespace: "test",
  };
  let currentConfig = baseConfig;
  let cloudOwner = false;
  const service = new RuntimeKeychainService(
    () => currentConfig,
    globalThis.fetch,
    () => cloudOwner,
  );
  try {
    // Cloud non-owner rejected
    currentConfig = {
      ...baseConfig,
      identityMode: "trusted_gateway",
      operatorToken: undefined,
    };
    await assert.rejects(
      () => service.read({ collection: "secrets" }, new AbortController().signal, () => {}),
      /仅工作空间所有者可管理钥匙串/,
    );

    // Cloud owner allowed with operatorToken
    cloudOwner = true;
    currentConfig = {
      ...baseConfig,
      identityMode: "trusted_gateway",
      operatorToken: "cloud-op",
    };
    const inspected = await service.inspect(
      { name: "OPENAI_API_KEY" },
      new AbortController().signal,
      () => {},
    );
    assert.equal(inspected.exists, true);
    assert.equal(inspected.secret?.name, "OPENAI_API_KEY");
    assert.match(requests.at(-1)!.url, /name=OPENAI_API_KEY/);

    // Runtime reports available/writable as null before probing OS keychain prompts
    const listPage = await service.read(
      { collection: "secrets" },
      new AbortController().signal,
      () => {},
    );
    assert.equal(listPage.backends.length, 1);
    assert.equal(listPage.backends[0]?.available, null);
    assert.equal(listPage.backends[0]?.writable, null);
    assert.equal(listPage.backends[0]?.checked, false);
    assert.equal(writableBackends(listPage.backends).length, 1);

    // Put returns metadata only (no plaintext)
    const saved = await service.put(
      {
        name: "GITHUB_TOKEN",
        value: "ghp_super_secret_canary",
        scopeKind: "session",
        scopeId: "sess_1",
      },
      new AbortController().signal,
      () => {},
    );
    assert.equal(JSON.stringify(saved).includes("ghp_super_secret_canary"), false);

    // Upstream errors never leak raw secrets
    failLocked = true;
    await assert.rejects(
      () => service.read({ collection: "secrets" }, new AbortController().signal, () => {}),
      (error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        return msg.includes("钥匙串当前不可用或已锁定") && !msg.includes("secret-canary-999");
      },
    );
  } finally {
    server.close();
  }
});

test("keychainFulfillSecretRequest validates alias, scope, and never approves when save fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-keychain-app-"));
  const store = new WorkspaceStore(join(dir, "workspace.json"));
  const events: string[] = [];
  const approvalBase = approvalSchema.parse({
    status: "pending_human",
    requested_at: "2026-12-23T00:00:00Z",
    request: {
      approval_id: "apr_req_1",
      session_id: "sess_1",
      context_id: "ctx_1",
      thread_id: "thr_1",
      justification: "Need API key",
      action: {
        kind: "tool_operation",
        tool: "request_secret",
        operation: "provide_secret",
        target: "OPENAI_API_KEY",
      },
      requested: {},
      secret_request: {
        name: "OPENAI_API_KEY",
        kind: "api_key",
        suggested_scope: "session",
        replace_existing: false,
      },
    },
  });
  const fingerprint = approvalFingerprint(approvalBase);
  let putShouldFail = false;
  let inspectedSecret: any = null;
  let lastPut: any = null;
  const fakeRuntime = {
    isConnected: true,
    teamIdentity: false,
    supportsDirectedInput: false,
    supportsCommentDiscussions: false,
    supportsBrowserEdge: false,
    canAuthorizeRequestApproval: true,
    keychain: {
      async put(input: any) {
        events.push("put");
        if (putShouldFail) throw new Error("钥匙串当前不可用或已锁定");
        lastPut = input;
        return {
          name: input.name,
          secret_ref: `secret://runtime/${input.name}`,
          scope_kind: input.scopeKind,
          ...(input.scopeId ? { scope_id: input.scopeId } : {}),
          value_backend: input.valueBackend ?? "macos_keychain",
          created_at: "2026-12-23T00:00:00Z",
          updated_at: "2026-12-23T00:00:00Z",
        };
      },
      async inspect() {
        events.push("inspect");
        return { exists: !!inspectedSecret, secret: inspectedSecret };
      },
    },
  } as any;

  const app = new Application(store, {
    runtime: fakeRuntime,
    allowCloudOwnerModelSettings: true,
  });
  const session = app.session(localAccess);
  const scope = { projectId: "proj_1", artifactId: null, conversationId: "conv_1" };
  let controlCalls = 0;
  (session as any).executionApproval = async () => ({
    status: "pending",
    approval: { ...approvalBase, fingerprint },
  });
  (session as any).executionControl = async () => {
    events.push("control");
    controlCalls += 1;
  };

  try {
    // Alias mismatch rejected before writing or approving
    await assert.rejects(
      () =>
        session.keychainFulfillSecretRequest(
          {
            scope,
            approvalId: "apr_req_1",
            fingerprint,
            mode: "provide",
            name: "OTHER_KEY",
            value: "sk-123",
            scopeKind: "session",
          },
          new AbortController().signal,
        ),
      /别名与智能体请求的别名不一致/,
    );
    assert.equal(controlCalls, 0);

    // Put failure MUST NOT approve
    putShouldFail = true;
    await assert.rejects(
      () =>
        session.keychainFulfillSecretRequest(
          {
            scope,
            approvalId: "apr_req_1",
            fingerprint,
            mode: "provide",
            name: "OPENAI_API_KEY",
            value: "sk-123",
            scopeKind: "session",
          },
          new AbortController().signal,
        ),
      /钥匙串当前不可用/,
    );
    assert.equal(controlCalls, 0);

    // use_existing with wrong session scope rejected
    inspectedSecret = {
      name: "OPENAI_API_KEY",
      secret_ref: "secret://runtime/OPENAI_API_KEY",
      scope_kind: "session",
      scope_id: "sess_other",
      value_backend: "macos_keychain",
      created_at: "2026-12-23T00:00:00Z",
      updated_at: "2026-12-23T00:00:00Z",
    };
    await assert.rejects(
      () =>
        session.keychainFulfillSecretRequest(
          {
            scope,
            approvalId: "apr_req_1",
            fingerprint,
            mode: "use_existing",
            name: "OPENAI_API_KEY",
          },
          new AbortController().signal,
        ),
      /作用域未覆盖当前会话或项目/,
    );
    assert.equal(controlCalls, 0);

    // Provide binds Runtime session_id automatically and omits plaintext from response
    putShouldFail = false;
    events.length = 0;
    const res = await session.keychainFulfillSecretRequest(
      {
        scope,
        approvalId: "apr_req_1",
        fingerprint,
        mode: "provide",
        name: "OPENAI_API_KEY",
        value: "sk-never-return-me",
        scopeKind: "session",
      },
      new AbortController().signal,
    );
    assert.equal(lastPut.scopeId, "sess_1");
    assert.deepEqual(events, ["put", "control"]);
    assert.equal(res.status, "fulfilled");
    assert.equal(JSON.stringify(res).includes("sk-never-return-me"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChannelRouter blocks interactive approval challenges for request_secret across channels", async () => {
  for (const channel of ["wechat", "feishu"] as const) {
    const delivered: any[] = [];
    let approvalChallengeRegistered = false;
    let capturedHandlers: any = null;
    const account = {
      accountId: `acc_${channel}`,
      channel,
      externalAccountId: `ext_${channel}`,
      conversationId: "conv_1",
      projectId: "proj_1",
      ownerPrincipalId: localAccess.principalId,
      ownerPeerId: "peer_owner",
      accountRole: "owner" as const,
      status: "active" as const,
      autoReply: true,
      syncUiReplies: true,
    };
    const router = new ChannelRouter({
      tenantId: "t1",
      dataDir: tmpdir(),
      platform: {
        findActiveChannelAccountByConversationInternal: async () => account,
        getLatestOutboundSequenceInternal: async () => 0,
      } as any,
      runtime: {
        channelSessionId: () => "sess_1",
        observeChannelSession: async (_s: any, _p: any, handlers: any) => {
          capturedHandlers = handlers;
          return () => {};
        },
        readChannelSessionApproval: async () => ({
          id: "apr_secret_1",
          revision: 1,
          status: "pending_human",
          action: {
            kind: "tool_operation",
            tool: "request_secret",
            operation: "provide_secret",
            target: "OPENAI_API_KEY",
          },
          requested: {},
          justification: "Need API key",
          thread_id: "thr_1",
          target_id: "local",
          requested_scope: "once",
          available_scopes: ["once"],
        }),
      } as any,
      supervisor: {
        dataDir: tmpdir(),
        deliverOutbound: async (payload: any) => {
          delivered.push(payload);
          return { ok: true };
        },
      } as any,
      approvalChallenges: {
        hasActiveChannelApprovalChallengeForApproval: () => false,
        createChannelApprovalChallenge: async () => {
          approvalChallengeRegistered = true;
        },
      } as any,
      resolveOwnerAccess: () => localAccess,
      humanIsCurrent: async () => true,
    } as any);

    await (router as any).attachRuntimeOutboundListener(account);
    assert.ok(
      capturedHandlers?.onApprovalRequired,
      `expected onApprovalRequired listener for ${channel}`,
    );
    await capturedHandlers.onApprovalRequired({
      eventId: `evt_${channel}`,
      sessionId: "sess_1",
      approvalId: "apr_secret_1",
      origin: "im",
    });
    assert.equal(approvalChallengeRegistered, false);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].mode, "proactive_text");
    assert.match(delivered[0].text, /OPENAI_API_KEY/);
    assert.match(delivered[0].text, /请勿在聊天窗口发送明文密钥/);
  }
});
