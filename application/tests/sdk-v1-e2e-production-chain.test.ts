import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseAnyCognitiveAppDefinition,
  parseCognitiveAppManifestV1,
  resolveOperationAuthority,
} from "../packages/cognitive-app-sdk/src/protocol.js";
import { createUnixSocketCognitiveAppServer } from "../packages/cognitive-app-sdk/src/server.js";
import { CognitiveAppBindings } from "../packages/application/src/cognitive-app-bindings.js";
import { CognitiveAppTransport } from "../packages/application/src/cognitive-app-transport.js";
import { inlinePackageHtmlAssets } from "../packages/application/src/package-html-inliner.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  appPrivateStoreApplicationRoutes,
  cognitiveAppSdkApplicationRoutes,
  sharingApplicationRoutes,
} from "../packages/core/src/application-api.js";
import { parseCognitiveAppCatalog } from "../packages/core/src/cognitive-app-api.js";
import { parseCognitiveAppViewResponse } from "../packages/core/src/cognitive-app-view-api.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { createAppServer } from "../apps/service/src/http.js";
import { packCognitiveAppDir } from "../apps/cli/src/app-commands.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { createServer } from "node:net";

test("sharing-sdk-app 保持 100% 第三方纯度（零 Morphz 内部包依赖）且包体完备", () => {
  const appDir = join(process.cwd(), "apps/sharing-sdk-app");
  const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ["@morphz/cognitive-app-sdk"]);

  const manifest = parseCognitiveAppManifestV1(
    JSON.parse(readFileSync(join(appDir, "manifest.json"), "utf8")),
  );
  assert.equal(manifest.id, "io.morphz.sharing");
  assert.equal(manifest.format, "morphz-cognitive-app/v1.1");
  assert.equal(manifest.runtimeMode, "sandbox-only");
  assert.equal(manifest.trustTier, "air-gapped");
  assert.deepEqual([...manifest.capabilities], [
    "sharing:manage",
    "channels:bind",
    "storage:private",
  ]);
  assert.equal(manifest.operations.length, 0);

  for (const rel of ["ui/index.html", "ui/app.css", "ui/app.js"]) {
    const content = readFileSync(join(appDir, rel), "utf8");
    assert.doesNotMatch(
      content,
      /apps\/web|packages\/platform|packages\/application|packages\/core/,
    );
  }

  // Pack deterministically via the canonical CLI packer so clean checkouts are self-contained.
  const packDir = mkdtempSync(join(tmpdir(), "morphz-sharing-pack-"));
  let bundle: { format: string; appId: string; version: string; assets: Array<{ path: string; mimeType: string; byteLength: number; sha256: string; contentBase64: string }> };
  try {
    const outPath = join(packDir, "io.morphz.sharing.morphzapp.json");
    const packed = packCognitiveAppDir(appDir, { outPath });
    assert.equal(packed.appId, "io.morphz.sharing");
    assert.equal(packed.version, "1.0.7");
    assert.equal(packed.assetCount, 3);
    bundle = JSON.parse(readFileSync(outPath, "utf8"));
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
  assert.equal(bundle.format, "morphz-cognitive-app-package/v1");
  assert.equal(bundle.appId, "io.morphz.sharing");
  assert.equal(bundle.assets.length, 3);
  const verified = bundle.assets.map((a) => {
    const buf = Buffer.from(a.contentBase64, "base64");
    assert.equal(buf.byteLength, a.byteLength);
    assert.equal(createHash("sha256").update(buf).digest("hex"), a.sha256);
    return { ...a, buffer: buf };
  });
  const entry = verified.find((a) => a.path === "ui/index.html")!;
  const inlined = inlinePackageHtmlAssets(entry.path, entry.buffer.toString("utf8"), verified);
  assert.ok(inlined.includes('<style data-inlined-from="ui/app.css">'));
  assert.ok(inlined.includes('<script data-inlined-from="ui/app.js">'));
  assert.ok(Buffer.byteLength(inlined, "utf8") < 1_000_000);
  // Zero chat transcript fields or bracketed English developer terms in UI text.
  assert.doesNotMatch(inlined, /\(Air-Gapped\)|\(SDK|\(human-only\)/i);
});

test("inlinePackageHtmlAssets 严格拒绝路径穿越与外链重写", () => {
  const css = Buffer.from("body { color: red; }", "utf8");
  const html = `
    <link rel="stylesheet" href="./app.css" />
    <link rel="stylesheet" href="../secret.css" />
    <link rel="stylesheet" href="https://evil.example/a.css" />
    <script src="./ok.js"></script>
    <script src="https://evil.example/a.js"></script>
  `;
  const js = Buffer.from("window.__ok = true;", "utf8");
  const out = inlinePackageHtmlAssets("ui/index.html", html, [
    { path: "ui/app.css", mimeType: "text/css", byteLength: css.byteLength, sha256: "0".repeat(64), buffer: css },
    { path: "ui/ok.js", mimeType: "application/javascript", byteLength: js.byteLength, sha256: "1".repeat(64), buffer: js },
    { path: "secret.css", mimeType: "text/css", byteLength: css.byteLength, sha256: "2".repeat(64), buffer: css },
  ]);
  assert.ok(out.includes("data-inlined-from=\"ui/app.css\""));
  assert.ok(out.includes("data-inlined-from=\"ui/ok.js\""));
  assert.ok(out.includes('href="../secret.css"'));
  assert.ok(out.includes('href="https://evil.example/a.css"'));
  assert.ok(out.includes('src="https://evil.example/a.js"'));
});

test("parseAnyCognitiveAppDefinition 保留 v1.1 完整字段且 resolveOperationAuthority 默认严格", () => {
  const notesManifest = JSON.parse(
    readFileSync(join(process.cwd(), "examples/cognitive-notes-sdk-v1/manifest.json"), "utf8"),
  );
  const parsed = parseAnyCognitiveAppDefinition(notesManifest);
  assert.equal(parsed.format, "morphz-cognitive-app/v1.1");
  assert.equal(resolveOperationAuthority({ effect: "read" }), "autonomous-allowed");
  assert.equal(resolveOperationAuthority({ effect: "write" }), "foreground-delegable");
  assert.equal(
    resolveOperationAuthority({ effect: "write", authority: "human-only" }),
    "human-only",
  );
  // Notes example UI uses real morphz-cognitive-ui/v1 facade, not legacy postMessage.
  const notesHtml = readFileSync(
    join(process.cwd(), "examples/cognitive-notes-sdk-v1/ui/index.html"),
    "utf8",
  );
  assert.ok(notesHtml.includes("window.__morphzCognitiveDocument"));
  assert.ok(notesHtml.includes("morphz-cognitive-ui/v1:connect"));
  assert.doesNotMatch(notesHtml, /morphzCognitiveApp:\s*true/);
});

test("Mode B Unix Socket 经 CognitiveAppBindings + CognitiveAppTransport 端到端跑通 cognitive-notes-sdk-v1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-modeb-e2e-"));
  const socketPath = join(dir, "notes.sock");
  const dbPath = join(dir, "notes.sqlite");
  const token = "modeb-secret-token-for-e2e";
  const secretEnv = "MORPHZ_APP_COGNITIVE_CREDENTIAL_NOTES_E2E";
  const serviceUrl = "../examples/cognitive-notes-sdk-v1/service.mjs";
  const { createCognitiveNotesSdkV1App } = (await import(serviceUrl)) as {
    createCognitiveNotesSdkV1App: (opts: { dbPath: string }) => Promise<{
      app: Parameters<typeof createUnixSocketCognitiveAppServer>[0] & { definitionHash: string };
      close: () => void;
    }>;
  };
  const instance = await createCognitiveNotesSdkV1App({ dbPath });
  const server = await createUnixSocketCognitiveAppServer(instance.app, {
    socketPath,
    bearerToken: token,
  });
  const bindingsFile = join(dir, "bindings.json");
  const tuple = {
    tenantId: "tenant-modeb",
    principalId: localAccess.principalId,
    appId: "example.cognitive-notes-v1",
    serviceId: "notes-local",
    dataAuthorityId: "notes-auth-1",
  };
  writeFileSync(
    bindingsFile,
    JSON.stringify({
      format: "morphz-host-cognitive-bindings/v1",
      issuer: "https://morphz.local",
      bindings: [
        {
          ...tuple,
          baseUrl: "http://127.0.0.1:1",
          credentialEnv: secretEnv,
          current: true,
          approvedLoopback: {
            host: "127.0.0.1",
            port: 1,
          },
          transport: {
            kind: "unix-socket",
            socketPath,
          },
        },
      ],
    }),
  );
  chmodSync(bindingsFile, 0o600);
  const bindings = new CognitiveAppBindings({
    filename: bindingsFile,
    readSecret: (name) => (name === secretEnv ? token : undefined),
  });
  const transport = new CognitiveAppTransport();

  try {
    // Verify sandbox aliases are strictly forbidden from external/IPC binding resolution.
    assert.throws(() => bindings.resolveConnection(tuple, "sandbox:local"));
    assert.throws(() => bindings.resolveConnection(tuple, "sandbox.local"));

    const setup = bindings.prepareConnection(tuple);
    const lease1 = transport.tryAcquire("notes-desc")!;
    const definitionRef = {
      appId: tuple.appId,
      version: "1.1.0",
      definitionHash: instance.app.definitionHash,
    };
    const described = (await setup.describe(lease1, {
      protocol: "morphz-domain/v1",
      definition: definitionRef,
    })) as {
      protocol?: string;
      definition?: { appId: string; version: string; definitionHash: string };
      serviceId: string;
      dataAuthorityId: string;
    };
    assert.equal(described.protocol, "morphz-domain/v1");
    assert.equal(described.definition?.appId, "example.cognitive-notes-v1");
    assert.ok(described.serviceId.length > 0);
    assert.ok(described.dataAuthorityId.length > 0);

    const conn = bindings.resolveConnection(tuple, setup.hostBindingId);
    const authority = {
      ...definitionRef,
      instanceId: "inst-1",
      serviceId: described.serviceId,
      dataAuthorityId: described.dataAuthorityId,
    };
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const actor = {
      tenantId: tuple.tenantId,
      principalId: tuple.principalId,
      actantId: localAccess.actantId,
      kind: "human" as const,
      source: { kind: "human" as const },
    };

    const lease2 = transport.tryAcquire("notes-create")!;
    const cmdId = "cmd_modeb_create_001";
    const created = (await conn.invoke(lease2, {
      protocol: "morphz-domain/v1",
      delegation: {
        issuer: "https://morphz.local",
        expiresAt,
        authority,
        actor,
        projectId: "proj-1",
        purpose: "invoke",
        operationId: "notes.create",
        resources: [],
        command: {
          commandId: cmdId,
          requestHash: "a".repeat(64),
        },
      },
      parameters: { title: "来自 Mode B", body: "真实 Unix Socket 往返成功" },
    })) as { status: string; result?: { title: string } };
    assert.equal(created.status, "committed");
    assert.equal(created.result?.title, "来自 Mode B");

    const lease3 = transport.tryAcquire("notes-list")!;
    const listed = (await conn.invoke(lease3, {
      protocol: "morphz-domain/v1",
      delegation: {
        issuer: "https://morphz.local",
        expiresAt,
        authority,
        actor,
        projectId: "proj-1",
        purpose: "invoke",
        operationId: "notes.list",
        resources: [],
        command: null,
      },
      parameters: { limit: 10 },
    })) as { result?: { items: Array<{ title: string }> } };
    assert.equal(listed.result?.items.length, 1);
    assert.equal(listed.result?.items[0]?.title, "来自 Mode B");
  } finally {
    bindings.close();
    await server.close();
    instance.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP 客户端映射全部 38 个新增路由且无不支持报错", async () => {
  const seenPaths: string[] = [];
  const client = new HttpApplicationClient("http://127.0.0.1:18804", async (input) => {
    seenPaths.push(new URL(String(input)).pathname);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const allMethods = [
    ...Object.keys(appPrivateStoreApplicationRoutes),
    ...Object.keys(cognitiveAppSdkApplicationRoutes),
    ...Object.keys(sharingApplicationRoutes),
  ] as Parameters<HttpApplicationClient["call"]>[0][];
  assert.equal(allMethods.length, 38);
  for (const method of allMethods) {
    await client.call(method, {});
  }
  assert.equal(seenPaths.length, 38);
  assert.ok(seenPaths.includes("/api/platform/sharing/members/list"));
  assert.ok(seenPaths.includes("/api/platform/sharing/members/delete"));
  assert.ok(seenPaths.includes("/api/platform/sharing/channels/wechat/verify"));
  assert.ok(seenPaths.includes("/api/platform/cognitive-app-sdk/package/install"));
  assert.ok(seenPaths.includes("/api/platform/app-private-store/set"));
});

test("ensureSandboxCognitiveConnection 建立本地受控绑定并打通安装→目录→启动→readUi 全链路", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-sbx-conn-"));
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let server: ReturnType<typeof createAppServer> | undefined;
  try {
    domains = await openApplicationDomainsHost(dir, workspace);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    server = createAppServer(workspace, {
      port,
      webRoot: "/nonexistent",
      uiPackages: domains.uiPackages,
      cognitiveApps: domains.cognitiveApps,
      platformWork: domains.work,
      platformDocuments: domains.content,
      workspaceChanges: domains.workspaceChanges,
    });
    await new Promise<void>((resolve) =>
      server!.listen(port, "127.0.0.1", resolve),
    );
    const client = new HttpApplicationClient(`http://127.0.0.1:${port}`);
    const boot = (await client.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const opts = { identityGeneration: boot.csrfToken };

    const bundlePath = join(dir, "io.morphz.sharing.morphzapp.json");
    packCognitiveAppDir(join(process.cwd(), "apps/sharing-sdk-app"), {
      outPath: bundlePath,
    });
    const bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
    const installed = (await client.call(
      "cognitive-app-sdk.package.install",
      bundle,
      opts,
    )) as { appId: string; version: string; registeredInCatalog: boolean; runtimeMode: string };
    assert.equal(installed.appId, "io.morphz.sharing");
    assert.equal(installed.version, "1.0.7");
    assert.equal(installed.registeredInCatalog, true);
    assert.equal(installed.runtimeMode, "sandbox-only");

    // Verify catalog parses strictly with v1.1 fields, active grant, and morphz-sandbox connection.
    const catalogRaw = await client.call("cognitive-apps.list", { limit: 20 }, opts);
    const catalog = parseCognitiveAppCatalog(catalogRaw);
    const entry = catalog.versions.find((v) => v.appId === "io.morphz.sharing");
    assert.ok(entry, "io.morphz.sharing must appear in cognitive-apps.list");
    assert.equal(entry.format, "morphz-cognitive-app/v1.1");
    assert.equal(entry.runtimeMode, "sandbox-only");
    assert.deepEqual(entry.capabilities, [
      "sharing:manage",
      "channels:bind",
      "storage:private",
    ]);
    assert.equal(entry.grant?.state, "active");
    assert.deepEqual(Object.keys(entry.ui!).sort(), ["packageVersion", "sha256"]);

    const conn = catalog.connections.find(
      (c) => c.appId === "io.morphz.sharing" && c.serviceId === "morphz-sandbox",
    );
    assert.ok(conn, "sandbox connection must exist in catalog");
    assert.equal(conn.state, "active");

    // Create a project via formal API, launch view, and readUi strictly.
    const projectId = (await client.call(
      "projects.create",
      {
        commandId: "cmd_proj_sharing_01",
        projectId: "proj_sharing_01",
        title: "测试工作区",
      },
      opts,
    )) as string;
    const launched = parseCognitiveAppViewResponse(
      "launch",
      await client.call(
        "cognitive-app-views.launch",
        {
          projectId,
          appId: entry.appId,
          version: entry.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: entry.definitionHash,
          expectedGrantRevision: entry.grant!.revision,
          expectedConnectionRevision: conn.revision,
          commandId: "cmd_launch_sharing_01",
          expectedViewRevision: 0,
          expectedBindingRevision: 0,
        },
        opts,
      ),
    );
    const ui = parseCognitiveAppViewResponse(
      "readUi",
      await client.call("cognitive-app-views.read-ui", {
        viewId: launched.receipt.viewId,
        expectedViewRevision: launched.receipt.viewRevision,
        expectedBindingRevision: launched.receipt.bindingRevision,
      }, opts),
    );
    assert.equal(ui.definition.id, "io.morphz.sharing");
    assert.equal((ui.definition as { format?: string }).format, "morphz-cognitive-app/v1.1");
    assert.equal(ui.manifest.ui.type, "sandbox");
    assert.ok(ui.manifest.ui.html.includes('<style data-inlined-from="ui/app.css">'));
    assert.ok(ui.manifest.ui.html.includes('<script data-inlined-from="ui/app.js">'));
    assert.equal(ui.authority.serviceId, "morphz-sandbox");
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await domains?.close();
    workspace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
