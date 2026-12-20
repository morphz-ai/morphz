import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { Application } from "../packages/application/src/application.js";
import { HumanPlatformAuthority } from "../packages/application/src/human-platform-authority.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { PlatformStore } from "../packages/platform/src/store.js";
import {
  buildOAuthAuthorizeUrl,
  exchangeOAuthCode,
  generatePkcePair,
} from "../packages/application/src/cognitive-app-oauth.js";
import { OAuthSessionManager } from "../packages/application/src/cognitive-app-oauth-session.js";
import {
  packCognitiveAppDir,
  validateCognitiveAppDir,
} from "../apps/cli/src/app-commands.js";
import { runCli } from "../apps/cli/src/main.js";
import { CognitiveAppBindings } from "../packages/application/src/cognitive-app-bindings.js";
import { createUnixSocketCognitiveAppServer } from "../packages/cognitive-app-sdk/src/server.js";
import { canonicalJsonBytes } from "../packages/cognitive-app-sdk/src/domain-wire.js";
import { applicationMethods } from "../packages/core/src/application-api.js";
import {
  parseAppInlineBlocks,
  stripAppInlineBlocks,
} from "../apps/web/src/components/AppInlineBlocks.js";
import { describeTrustTier } from "../apps/web/src/features/applications/TrustTierBadge.js";
import { createBuiltinAppHostContext } from "../apps/web/src/host/builtin-sdk-context.js";

test("application-api registers all 11 cognitive-app-sdk v1 RPCs", () => {
  for (const method of [
    "cognitive-app-sdk.trust-policy.get",
    "cognitive-app-sdk.trust-policy.set",
    "cognitive-app-sdk.privacy-projection.read",
    "cognitive-app-sdk.async-jobs.list",
    "cognitive-app-sdk.async-jobs.cancel",
    "cognitive-app-sdk.transport-config.get",
    "cognitive-app-sdk.transport-config.set",
    "cognitive-app-sdk.package.install",
    "cognitive-app-sdk.oauth.start",
    "cognitive-app-sdk.oauth.complete",
    "cognitive-app-sdk.oauth.status",
  ] as const) {
    assert.ok(applicationMethods.includes(method), `Missing RPC: ${method}`);
  }
});

test("OAuth2 PKCE generates S256 verifier/challenge, builds safe URL, exchanges code, and blocks insecure endpoints", async () => {
  const pkce = generatePkcePair();
  assert.ok(pkce.codeVerifier.length >= 43);
  assert.equal(pkce.codeChallengeMethod, "S256");

  const authUrl = buildOAuthAuthorizeUrl({
    authorizeEndpoint: "https://auth.example.com/oauth/authorize",
    clientId: "morphz-client",
    redirectUri: "http://127.0.0.1:41999/callback",
    state: "state-123",
    codeChallenge: pkce.codeChallenge,
    scope: "read:notes",
  });
  const parsedUrl = new URL(authUrl);
  assert.equal(parsedUrl.searchParams.get("code_challenge"), pkce.codeChallenge);
  assert.equal(parsedUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(parsedUrl.searchParams.get("response_type"), "code");

  assert.throws(() =>
    buildOAuthAuthorizeUrl({
      authorizeEndpoint: "http://remote.example.com/oauth",
      clientId: "c",
      redirectUri: "http://127.0.0.1/cb",
      state: "s",
      codeChallenge: pkce.codeChallenge,
    }),
  );

  let capturedBody = "";
  const token = await exchangeOAuthCode({
    tokenEndpoint: "https://auth.example.com/oauth/token",
    clientId: "morphz-client",
    redirectUri: "http://127.0.0.1:41999/callback",
    code: "auth-code-xyz",
    codeVerifier: pkce.codeVerifier,
    fetchFn: async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          access_token: "tok_abc",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(token.accessToken, "tok_abc");
  assert.equal(token.expiresIn, 3600);
  const form = new URLSearchParams(capturedBody);
  assert.equal(form.get("code_verifier"), pkce.codeVerifier);
  assert.equal(form.get("grant_type"), "authorization_code");
});

test("CLI app validate, pack, and dev --dry-run work cleanly against examples/cognitive-notes-sdk-v1", async () => {
  const exampleDir = resolve("examples/cognitive-notes-sdk-v1");
  const dir = mkdtempSync(join(tmpdir(), "morphz-app-pack-"));
  try {
    const validated = validateCognitiveAppDir(exampleDir);
    assert.equal(validated.appId, "example.cognitive-notes-v1");
    assert.equal(validated.trustTier, "air-gapped");
    assert.equal(validated.assets.length, 1);

    const outBundle = join(dir, "bundle.morphzapp.json");
    const packed = packCognitiveAppDir(exampleDir, { outPath: outBundle });
    assert.equal(packed.assetCount, 1);
    const bundleJson = JSON.parse(readFileSync(outBundle, "utf8")) as {
      format: string;
      assets: { path: string; contentBase64: string }[];
    };
    assert.equal(bundleJson.format, "morphz-cognitive-app-package/v1");
    assert.equal(bundleJson.assets[0]?.path, "ui/index.html");

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let outText = "";
    stdout.on("data", (chunk) => {
      outText += String(chunk);
    });
    const code = await runCli(["app", "validate", exampleDir, "--json"], {
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(outText).appId, "example.cognitive-notes-v1");

    const devOut = new PassThrough();
    let devText = "";
    devOut.on("data", (chunk) => {
      devText += String(chunk);
    });
    const devCode = await runCli(
      ["app", "dev", exampleDir, "--dry-run"],
      { stdout: devOut, stderr },
    );
    assert.equal(devCode, 0);
    assert.equal(JSON.parse(devText).mode, "dev");

    const devFlagFirstOut = new PassThrough();
    let devFlagFirstText = "";
    devFlagFirstOut.on("data", (chunk) => {
      devFlagFirstText += String(chunk);
    });
    const devFlagFirstCode = await runCli(
      ["app", "dev", "--dry-run", exampleDir],
      { stdout: devFlagFirstOut, stderr },
    );
    assert.equal(devFlagFirstCode, 0);
    assert.equal(JSON.parse(devFlagFirstText).mode, "dev");
    assert.equal(JSON.parse(devFlagFirstText).appId, "example.cognitive-notes-v1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("examples/cognitive-notes-sdk-v1 Mode B unix socket roundtrip & bindings.resolveLocalTransport", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-sdk-v1-example-"));
  const socketPath = join(dir, "notes.sock");
  const exampleServiceUrl = new URL(
    "../examples/cognitive-notes-sdk-v1/service.mjs",
    import.meta.url,
  ).href;
  const mod = (await import(exampleServiceUrl)) as {
    createCognitiveNotesSdkV1App(opts?: { dbPath?: string }): Promise<{
      app: Parameters<typeof createUnixSocketCognitiveAppServer>[0];
      close(): void;
    }>;
  };
  const instance = await mod.createCognitiveNotesSdkV1App({
    dbPath: join(dir, "notes.sqlite"),
  });
  const server = await createUnixSocketCognitiveAppServer(instance.app, {
    socketPath,
    bearerToken: "fixture-mode-b-token",
  });

  try {
    const bindingsPath = join(dir, "bindings.json");
    const tmpBindings = join(dir, "bindings.tmp.json");
    const secretName = "MORPHZ_APP_COGNITIVE_CREDENTIAL_SDK_V1_TEST";
    process.env[secretName] = "fixture-mode-b-token";
    writeFileSync(
      tmpBindings,
      JSON.stringify({
        format: "morphz-host-cognitive-bindings/v1",
        issuer: "fixture-host",
        bindings: [
          {
            tenantId: "tenant_a",
            principalId: "human_a",
            appId: "example.cognitive-notes-v1",
            serviceId: "example.cognitive-notes-v1",
            dataAuthorityId: "example.cognitive-notes-v1",
            baseUrl: "https://example.invalid",
            credentialEnv: secretName,
            current: true,
            transport: {
              kind: "unix-socket",
              socketPath,
            },
          },
          {
            tenantId: "tenant_a",
            principalId: "human_a",
            appId: "example.mode-c-http",
            serviceId: "remote-service",
            dataAuthorityId: "remote-authority",
            baseUrl: "https://remote.example",
            credentialEnv: secretName,
            current: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    chmodSync(tmpBindings, 0o600);
    renameSync(tmpBindings, bindingsPath);

    const bindings = new CognitiveAppBindings({ filename: bindingsPath });
    const localTransport = bindings.resolveLocalTransport({
      tenantId: "tenant_a",
      principalId: "human_a",
      appId: "example.cognitive-notes-v1",
      serviceId: "example.cognitive-notes-v1",
      dataAuthorityId: "example.cognitive-notes-v1",
    });
    assert.ok(localTransport, "Mode B entry should resolve local transport");
    const remoteTransport = bindings.resolveLocalTransport({
      tenantId: "tenant_a",
      principalId: "human_a",
      appId: "example.mode-c-http",
      serviceId: "remote-service",
      dataAuthorityId: "remote-authority",
    });
    assert.equal(remoteTransport, null);

    const definitionRef = {
      appId: instance.app.manifest.id,
      version: instance.app.manifest.version,
      definitionHash: instance.app.definitionHash,
    };
    const desc = (await localTransport.post("describe", {
      protocol: "morphz-domain/v1",
      definition: definitionRef,
    })) as { serviceId?: string; dataAuthorityId?: string };
    assert.equal(desc.serviceId, "example.cognitive-notes-v1");
    assert.equal(desc.dataAuthorityId, "example.cognitive-notes-v1");

    const authorityRef = {
      ...definitionRef,
      instanceId: "inst-sdk-v1-1",
      serviceId: "example.cognitive-notes-v1",
      dataAuthorityId: "example.cognitive-notes-v1",
    };

    // Verify background task-run cannot invoke foreground-delegable write operation
    await assert.rejects(
      localTransport.post("invoke", {
        protocol: "morphz-domain/v1",
        delegation: {
          issuer: "fixture-host",
          expiresAt: "2099-01-01T00:00:00.000Z",
          purpose: "invoke",
          authority: authorityRef,
          actor: {
            tenantId: "tenant_a",
            principalId: "human_a",
            actantId: "act_agent_a",
            kind: "agent",
            source: {
              kind: "task-run",
              sessionId: "sess-1",
              scheduleId: "sched-1",
              eventId: "evt-1",
              sourceInputId: null,
              humanActantId: "act_human_a",
            },
          },
          projectId: "proj-1",
          operationId: "notes.create",
          resources: [],
          command: {
            commandId: "cmd-bg-denied",
            requestHash: "a".repeat(64),
          },
        },
        parameters: { title: "Denied", body: "No write allowed" },
      }),
    );

    // Foreground human create + idempotent replay + list
    const { createHash } = await import("node:crypto");
    const commandId = "cmd-fg-note-1";
    const createParams = { title: "第一条笔记", body: "Mode B Unix Socket 内容" };
    const humanActor = {
      tenantId: "tenant_a",
      principalId: "human_a",
      actantId: "act_human_a",
      kind: "human" as const,
      source: { kind: "human" as const },
    };
    const requestHash = createHash("sha256")
      .update(
        canonicalJsonBytes({
          authority: authorityRef,
          actor: humanActor,
          projectId: "proj-1",
          operationId: "notes.create",
          parameters: createParams,
          resources: [],
        }),
      )
      .digest("hex");

    const createPayload = {
      protocol: "morphz-domain/v1" as const,
      delegation: {
        issuer: "fixture-host",
        expiresAt: "2099-01-01T00:00:00.000Z",
        purpose: "invoke" as const,
        authority: authorityRef,
        actor: humanActor,
        projectId: "proj-1",
        operationId: "notes.create",
        resources: [],
        command: {
          commandId,
          requestHash,
        },
      },
      parameters: createParams,
    };

    const first = (await localTransport.post("invoke", createPayload)) as {
      status?: string;
      result?: { id?: string; title?: string };
    };
    const replay = (await localTransport.post("invoke", createPayload)) as {
      status?: string;
      result?: { id?: string };
    };
    assert.equal(first.status, "committed");
    assert.ok(first.result?.id && first.result.id === replay.result?.id);

    const listParams = { limit: 10 };
    const listed = (await localTransport.post("invoke", {
      protocol: "morphz-domain/v1",
      delegation: {
        issuer: "fixture-host",
        expiresAt: "2099-01-01T00:00:00.000Z",
        purpose: "invoke",
        authority: authorityRef,
        actor: humanActor,
        projectId: "proj-1",
        operationId: "notes.list",
        resources: [],
        command: null,
      },
      parameters: listParams,
    })) as { result?: { items?: { id: string; title: string }[] } };
    assert.equal(listed.result?.items?.length, 1);
    assert.equal(listed.result?.items?.[0]?.title, "第一条笔记");
  } finally {
    delete process.env.MORPHZ_APP_COGNITIVE_CREDENTIAL_SDK_V1_TEST;
    await server.close();
    instance.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseAppInlineBlocks safely extracts valid morphz-app-block fences and skips invalid ones", () => {
  const markdown = [
    "普通正文。",
    "```morphz-app-block",
    JSON.stringify({
      kind: "card",
      appId: "example.notes",
      title: "调研摘要",
      summary: "已完成资料归档",
      badge: "已同步",
      fields: [{ label: "条数", value: "3" }],
      action: { label: "打开原件", objectId: "obj_123" },
    }),
    "```",
    "```morphz-app-block",
    "{ invalid json }",
    "```",
    "```morphz-app-block",
    JSON.stringify({ kind: "unknown-kind", appId: "x", title: "y" }),
    "```",
  ].join("\n");

  const blocks = parseAppInlineBlocks(markdown);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.title, "调研摘要");
  assert.equal(blocks[0]?.action?.objectId, "obj_123");

  const stripped = stripAppInlineBlocks(markdown);
  assert.ok(!stripped.includes("调研摘要"));
  assert.ok(stripped.includes("普通正文。"));
  assert.ok(stripped.includes("{ invalid json }"));
});

test("OAuthSessionManager handles loopback callback capture, PKCE code exchange, and single-use cleanup", async () => {
  const mgr = new OAuthSessionManager();
  try {
    const started = await mgr.start({
      appId: "example.notes",
      ownerKey: "tenant_a:human_a",
      authorizeEndpoint: "https://auth.example.com/authorize",
      tokenEndpoint: "https://auth.example.com/token",
      clientId: "client_1",
      scope: "read:notes",
    });
    const authUrl = new URL(started.authorizeUrl);
    const state = authUrl.searchParams.get("state");
    assert.ok(state && started.redirectUri.startsWith("http://127.0.0.1:"));

    // Simulate browser redirect to loopback callback
    const cbRes = await fetch(
      `${started.redirectUri}?code=cb_code_77&state=${encodeURIComponent(state)}`,
    );
    assert.equal(cbRes.status, 200);

    // Wrong owner cannot complete the session
    await assert.rejects(() =>
      mgr.complete({
        appId: "example.notes",
        sessionId: started.sessionId,
        ownerKey: "tenant_a:human_b",
      }),
    );

    const completed = await mgr.complete({
      appId: "example.notes",
      sessionId: started.sessionId,
      ownerKey: "tenant_a:human_a",
      fetchFn: async (_url, init) => {
        const body = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(body.get("code"), "cb_code_77");
        return new Response(
          JSON.stringify({
            access_token: "oauth_access_999",
            token_type: "Bearer",
            expires_in: 7200,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    assert.equal(completed.summary.clientId, "client_1");
    assert.equal(completed.token.accessToken, "oauth_access_999");

    // Session cannot be replayed
    await assert.rejects(() =>
      mgr.complete({
        appId: "example.notes",
        sessionId: started.sessionId,
        ownerKey: "tenant_a:human_a",
      }),
    );
  } finally {
    mgr.closeAll();
  }
});

test("createBuiltinAppHostContext provides isolated privateStore and working invalidation bus", () => {
  const ctx = createBuiltinAppHostContext({
    appId: "writing",
    version: "1.0.0",
    centerId: "center_1",
    principalId: "human_1",
  });
  assert.equal(ctx.appId, "writing");
  assert.equal(ctx.privateStore.get("missing", z.string()), null);

  let seen = "";
  const unsubscribe = ctx.invalidation.subscribe((event) => {
    seen = event.reason;
  });
  ctx.invalidation.publish({
    reason: "command-committed",
    domains: ["writing"],
    accessChanged: false,
    at: new Date().toISOString(),
  });
  assert.equal(seen, "command-committed");
  unsubscribe();

  assert.equal(describeTrustTier("air-gapped").label, "离线运行");
  assert.equal(describeTrustTier("connected").label, "联网运行");
});

test("ApplicationSession OAuth start/complete shares stable principal ownerKey across calls and blocks other principals", async () => {
  const tenantId = `tenant-${randomUUID()}`;
  const otherAccess = {
    principalId: "principal-other",
    actantId: "actant-other",
    label: "Other Human",
    kind: "human" as const,
  };
  const authority = new HumanPlatformAuthority(
    tenantId,
    (access) =>
      (access.principalId === localAccess.principalId &&
        access.actantId === localAccess.actantId) ||
      (access.principalId === otherAccess.principalId &&
        access.actantId === otherAccess.actantId),
  );
  const platform = await PlatformStore.sqlite(
    ":memory:",
    authority.verifier({
      async resolveActor() {
        return null;
      },
      async resolveActant({ tenantId: scope, actantId }) {
        if (scope !== tenantId) return null;
        if (actantId === localAccess.actantId) {
          return { principalId: localAccess.principalId, kind: "human" as const };
        }
        if (actantId === otherAccess.actantId) {
          return { principalId: otherAccess.principalId, kind: "human" as const };
        }
        return null;
      },
      async resolveProjectAgent() {
        return null;
      },
      async verifyApplicationObject() {
        return false;
      },
    }),
  );
  await platform.provisionTenant(tenantId);
  const store = new WorkspaceStore(":memory:");
  const app = new Application(store, {
    platformTaskRuns: {
      store: platform,
      authority,
    },
  });
  const tokenServer = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: "oauth_e2e_token",
        token_type: "Bearer",
        expires_in: 3600,
      }),
    );
  });
  await new Promise<void>((resolveListen) =>
    tokenServer.listen(0, "127.0.0.1", () => resolveListen()),
  );
  const addr = tokenServer.address();
  assert.ok(addr && typeof addr !== "string");
  const tokenEndpoint = `http://127.0.0.1:${addr.port}/token`;
  try {
    const ownerSession = app.session(localAccess, () => {});
    const otherSession = app.session(otherAccess, () => {});
    const started = await ownerSession.cognitiveAppSdkOAuthStart({
      appId: "example.notes",
      authorizeEndpoint: `http://127.0.0.1:${addr.port}/authorize`,
      tokenEndpoint,
      clientId: "morphz-e2e-client",
      scope: "read:notes",
      allowLoopbackHttp: true,
    });
    const state = new URL(started.authorizeUrl).searchParams.get("state");
    assert.ok(state);
    const cbRes = await fetch(
      `${started.redirectUri}?code=e2e_code_1&state=${encodeURIComponent(state)}`,
    );
    assert.equal(cbRes.status, 200);

    await assert.rejects(() =>
      otherSession.cognitiveAppSdkOAuthComplete({
        appId: "example.notes",
        sessionId: started.sessionId,
      }),
    );

    const summary = await ownerSession.cognitiveAppSdkOAuthComplete({
      appId: "example.notes",
      sessionId: started.sessionId,
    });
    assert.equal(summary.clientId, "morphz-e2e-client");
    assert.equal(summary.tokenType, "Bearer");

    const status = await ownerSession.cognitiveAppSdkOAuthStatus({
      appId: "example.notes",
    });
    assert.equal(status.connected, true);
    if (status.connected) {
      assert.equal(status.clientId, "morphz-e2e-client");
    }
  } finally {
    app.oauthSessions.closeAll();
    tokenServer.close();
    store.close();
    await platform.close();
  }
});
