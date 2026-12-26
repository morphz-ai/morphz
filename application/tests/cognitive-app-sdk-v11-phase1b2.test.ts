import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  cognitiveSurfaceContextBytes,
  declarativeInspectorPanelBytes,
  parseBrowserContext,
  parseBrowserMessage,
  parseBrowserRequest,
  parseBrowserResult,
  parseBrowserSurfaceContextInput,
  parseDeclarativeInspectorPanel,
  type DeclarativeInspectorPanel,
} from "../packages/cognitive-app-sdk/src/browser-wire.js";
import { canonicalJsonBytes } from "../packages/cognitive-app-sdk/src/domain-wire.js";
import {
  parseCognitiveAppManifestV1,
  type CognitiveAppManifestV1,
} from "../packages/cognitive-app-sdk/src/protocol.js";
import {
  defineCognitiveApp,
  withProjectedObjects,
} from "../packages/cognitive-app-sdk/src/server.js";
import {
  coherentCognitiveSurfaceInput,
  parseCognitiveSurfaceContext,
  type CognitiveSurfaceContext,
} from "../packages/core/src/cognitive-app-surface-context.js";
import { commentDiscussionSourceKey } from "../packages/core/src/comment-discussions.js";
import { parseCognitiveAppViewResponse } from "../packages/core/src/cognitive-app-view-api.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import {
  quotedInputText,
  quoteSourceKey,
  quoteSourceLabel,
  textQuoteSchema,
  type TextQuote,
} from "../packages/core/src/text-quotes.js";
import {
  cognitiveApplicationInputFormat,
  cognitiveApplicationObjectInputFormat,
  cognitiveSurfaceInputFormat,
  cognitiveSurfaceObjectInputFormat,
  serializeCognitiveSurfaceForSessionIo,
  workInputData,
  workInputFormats,
  workInputRequest,
} from "../packages/application/src/session-io.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { createAppServer } from "../apps/service/src/http.js";
import { IdentityCenter } from "../apps/service/src/identity.js";
import { createCognitiveBrowserChannel } from "../apps/web/src/host/cognitive-browser-channel.js";
import { createCognitiveBrowserRouter } from "../apps/web/src/host/cognitive-browser-router.js";
import { composeCognitiveViewDraft } from "../apps/web/src/host/cognitive-compose-preparation.js";
import { resolveGenericInspectorOwner } from "../apps/web/src/host/use-inspector-owner.js";
import {
  composeDraft,
  composeScope,
  composeSource,
} from "./fixtures/cognitive-compose-data.js";

function sha256(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function makeViewUi(appId = "example.surface-app", viewId = "view-surface-1") {
  return parseCognitiveAppViewResponse("readUi", {
    view: {
      id: viewId,
      workspaceId: "proj-1",
      applicationId: appId,
      applicationVersion: "1.0.0",
      revision: 1,
      state: {},
      status: "open",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
    },
    binding: {
      appId,
      version: "1.0.0",
      instanceId: "inst-surface-1",
      serviceId: appId,
      dataAuthorityId: appId,
      viewId,
      projectId: "proj-1",
      connectionId: "conn-surface-1",
      revision: 1,
      viewRevision: 1,
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
    },
    manifest: {
      format: "morphz-app/v1",
      id: appId,
      version: "1.0.0",
      title: "Surface App",
      description: "Phase 1B-2 test app",
      icon: "book",
      harness: null,
      permissions: ["input.compose"],
      ui: { type: "sandbox", html: "<html></html>" },
    },
    definition: parseCognitiveAppManifestV1({
      format: "morphz-cognitive-app/v1.1",
      protocol: "morphz-domain/v1",
      id: appId,
      version: "1.0.0",
      title: "Surface App",
      description: "Phase 1B-2 test app",
      icon: "book",
      harness: null,
      capabilities: [],
      runtimeMode: "sandbox-only",
      trustTier: "air-gapped",
      ui: { packageVersion: "1.0.0", sha256: "a".repeat(64) },
      operations: [],
    }),
    authority: {
      appId,
      version: "1.0.0",
      definitionHash: "b".repeat(64),
      instanceId: "inst-surface-1",
      serviceId: appId,
      dataAuthorityId: appId,
    },
    grantRevision: 1,
    connectionRevision: 1,
  });
}

test("Phase 1B-2 (1): setSurfaceContext validates bounds, forbids body payloads, and stamps appId/viewId in router", async () => {
  // Valid surface context passes
  const valid = parseBrowserSurfaceContextInput({
    label: "资治通鉴 · 卷一",
    summary: "周威烈王二十三年",
    object: { objectId: "book_zztj", versionRef: "v1" },
    locator: { volume: 1, offset: 120 },
  });
  assert.ok(valid);
  assert.equal(valid.label, "资治通鉴 · 卷一");

  // Null clears surface context
  assert.equal(parseBrowserSurfaceContextInput(null), null);

  // Forbidden body keys are rejected
  for (const key of ["body", "text", "content", "quote", "raw", "draft", "secret"]) {
    assert.throws(() =>
      parseBrowserSurfaceContextInput({
        label: "Test",
        locator: { [key]: "must not pass" },
      }),
    );
  }

  // Oversized payload > 2 KiB is rejected
  assert.throws(() =>
    parseBrowserSurfaceContextInput({
      label: "Oversized",
      locator: { pad: "x".repeat(cognitiveSurfaceContextBytes) },
    }),
  );

  // Router forcibly stamps appId and viewId from the fixed view
  let received: CognitiveSurfaceContext | null | undefined;
  const source = makeViewUi("example.stamped", "view-stamped");
  const router = createCognitiveBrowserRouter(source, {
    call: async (method) => {
      if (method === "cognitive-app-views.read-ui") return source;
      throw new Error(`unexpected ${method}`);
    },
    openObject: async (p) => ({ opened: true, object: p.object }),
    compose: async () => ({ prepared: true }),
    setSurfaceContext: (ctx) => {
      received = ctx;
    },
  });
  const browserCtx = parseBrowserContext(
    router.context({
      active: true,
      theme: { appearance: "dark", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  const req = parseBrowserRequest(
    {
      method: "setSurfaceContext",
      surfaceContext: {
        label: "卷三 · 秦紀",
        summary: "第 3 页",
        locator: { section: "s3", offset: 42 },
      },
    },
    browserCtx,
  );
  const ack = await router.request(req, browserCtx, new AbortController().signal);
  assert.deepEqual(ack, { updated: true });
  assert.equal(received?.appId, "example.stamped");
  assert.equal(received?.viewId, "view-stamped");
  assert.equal(received?.label, "卷三 · 秦紀");

  // Clear call delivers null
  await router.request(
    parseBrowserRequest({ method: "setSurfaceContext", surfaceContext: null }, browserCtx),
    browserCtx,
    new AbortController().signal,
  );
  assert.equal(received, null);
});

test("Phase 1B-2 (2): session-io v19/v20 are registered without altering v11/v12 and route accurately", () => {
  assert.equal(cognitiveApplicationInputFormat.version, "11");
  assert.equal(cognitiveApplicationObjectInputFormat.version, "12");
  assert.equal(cognitiveSurfaceInputFormat.version, "19");
  assert.equal(cognitiveSurfaceObjectInputFormat.version, "20");
  assert.ok(workInputFormats.includes(cognitiveSurfaceInputFormat));
  assert.ok(workInputFormats.includes(cognitiveSurfaceObjectInputFormat));

  const target = {
    connectionId: "conn-1",
    authority: {
      appId: "example.reader",
      version: "1.0.0",
      definitionHash: "c".repeat(64),
      instanceId: "inst-1",
      serviceId: "example.reader",
      dataAuthorityId: "example.reader",
    },
  };
  const locator = {
    contentId: "cnt-1",
    projectId: "proj-1",
    connectionId: "conn-1",
    authority: target.authority,
    object: { objectId: "obj-1", versionRef: "ver-1" },
  };
  const surface = parseCognitiveSurfaceContext({
    appId: "example.reader",
    viewId: "view-1",
    label: "资治通鉴 · 卷一",
    summary: "司马光",
    object: { objectId: "obj-1", versionRef: "ver-1" },
    locator: { offset: 9, chapter: 1 },
  });

  const baseInput = {
    id: randomUUID(),
    projectId: "proj-1",
    conversationId: "proj-1",
    artifactId: null,
    artifactRevision: null,
    selection: "",
    body: "解释一下这段",
    author: { principalId: "alice", actantId: "alice-human" },
    targetActantId: "morphz-agent",
    status: "recorded" as const,
    createdAt: "2026-10-05T00:00:00.000Z",
  };

  // Without cognitiveSurface: stays v11 / v12
  assert.equal(
    workInputRequest({ ...baseInput, cognitiveApplication: target }).message.format.version,
    "11",
  );
  assert.equal(
    workInputRequest({
      ...baseInput,
      cognitiveApplication: target,
      cognitiveObject: locator,
    }).message.format.version,
    "12",
  );

  // With cognitiveSurface: routes to v19 (no object) / v20 (with object)
  const req19 = workInputRequest({
    ...baseInput,
    cognitiveApplication: target,
    cognitiveSurface: surface,
  });
  assert.equal(req19.message.format.version, "19");
  assert.deepEqual(
    req19.message.content.value.cognitiveSurface,
    serializeCognitiveSurfaceForSessionIo(surface),
  );
  assert.equal(
    req19.message.content.value.cognitiveSurface?.locator_json,
    new TextDecoder().decode(canonicalJsonBytes({ offset: 9, chapter: 1 })),
  );

  const req20 = workInputRequest({
    ...baseInput,
    cognitiveApplication: target,
    cognitiveObject: locator,
    cognitiveSurface: surface,
  });
  assert.equal(req20.message.format.version, "20");
  assert.deepEqual(workInputData({ ...baseInput, cognitiveApplication: target, cognitiveSurface: surface }).cognitiveSurface, serializeCognitiveSurfaceForSessionIo(surface));

  // Coherence check rejects mismatched appId or mixed artifact/reading
  assert.equal(
    coherentCognitiveSurfaceInput({
      cognitiveSurface: surface,
      cognitiveApplication: {
        ...target,
        authority: { ...target.authority, appId: "example.other" },
      },
    }),
    false,
  );
  assert.equal(
    coherentCognitiveSurfaceInput({
      cognitiveSurface: surface,
      cognitiveApplication: target,
      artifactId: "art-1",
    }),
    false,
  );
});

test("Phase 1B-2 (3): cognitive-object TextQuoteSource, quote helpers, and composeCognitiveViewDraft quotes", () => {
  const verifiedSource = {
    kind: "cognitive-object" as const,
    projectId: "proj-1",
    title: "资治通鉴",
    appId: "example.reader",
    contentId: "cnt-book-1",
    objectId: "book-zztj",
    versionRef: "v1",
    label: "卷一",
    locator: { offset: 12 },
  };
  const unverifiedSource = {
    kind: "cognitive-object" as const,
    projectId: "proj-1",
    title: "临时笔记",
    appId: "example.reader",
    objectId: "temp-1",
    versionRef: "v1",
  };

  assert.equal(
    quoteSourceKey(verifiedSource),
    JSON.stringify(["cognitive-object", "proj-1", "example.reader", "book-zztj", "v1"]),
  );
  assert.equal(quoteSourceLabel(verifiedSource), "资治通鉴 · 卷一");
  assert.equal(quoteSourceLabel(unverifiedSource), "临时笔记");
  assert.equal(
    commentDiscussionSourceKey(verifiedSource),
    "cognitive:example.reader:book-zztj",
  );

  const qVerified: TextQuote = textQuoteSchema.parse({
    id: randomUUID(),
    source: verifiedSource,
    text: "初命晉大夫魏斯、趙籍、韓虔為諸侯。",
    comment: "三家分晋",
  });
  const qUnverified: TextQuote = textQuoteSchema.parse({
    id: randomUUID(),
    source: unverifiedSource,
    text: "未投影摘录",
    comment: "",
  });

  assert.match(quotedInputText("请分析", [qVerified]), /用户选中的外部内容/);
  assert.match(
    quotedInputText("请分析", [qUnverified]),
    /用户提供的选文，服务端未核验来源原文/,
  );

  // Forbidden key inside locator is rejected
  assert.throws(() =>
    textQuoteSchema.parse({
      id: randomUUID(),
      source: { ...verifiedSource, locator: { body: "forbidden" } },
      text: "abc",
      comment: "",
    }),
  );

  // composeCognitiveViewDraft atomically merges & deduplicates quotes
  const source = composeSource();
  const scope = composeScope();
  const baseDraft = composeDraft();
  const composed = composeCognitiveViewDraft(
    { ...baseDraft, textQuotes: [qVerified] },
    { source, text: "比较一下", quotes: [qVerified, qUnverified] },
    scope,
  );
  assert.ok(composed.ok);
  assert.equal(composed.draft.textQuotes?.length, 2);
  assert.equal(composed.bodyChanged, true);
});

test("Phase 1B-2 (4): setInspectorPanel bounds, inspectorAction forwarding, and resolveGenericInspectorOwner priority", async () => {
  const validPanel: DeclarativeInspectorPanel = {
    id: "reader-notes",
    label: "目录与笔记",
    tooltip: "查看当前书籍目录",
    icon: "outline",
    badgeCount: 3,
    headerActions: [
      { id: "add-mark", label: "记笔记", kind: "button", icon: "plus" },
    ],
    sections: [
      {
        id: "toc",
        title: "章节",
        items: [
          {
            id: "ch-1",
            title: "卷一 周紀一",
            subtitle: "威烈王二十三年",
            excerpt: "初命晉大夫魏斯、趙籍、韓虔為諸侯。",
            badge: "当前",
            active: true,
            actionId: "jump-ch",
            secondaryAction: { actionId: "quote-ch", label: "引用" },
          },
        ],
      },
    ],
  };
  assert.deepEqual(parseDeclarativeInspectorPanel(validPanel), validPanel);
  assert.equal(parseDeclarativeInspectorPanel(null), null);

  // Built-in panel IDs are rejected
  for (const reserved of ["activity", "permissions", "schedules", "settings"]) {
    assert.throws(() =>
      parseDeclarativeInspectorPanel({ ...validPanel, id: reserved }),
    );
  }

  // Oversized panel > 128 KiB is rejected
  assert.throws(() =>
    parseDeclarativeInspectorPanel({
      ...validPanel,
      sections: [
        {
          id: "big",
          items: Array.from({ length: 100 }, (_, i) => ({
            id: `i-${i}`,
            title: "t".repeat(180),
            subtitle: "s".repeat(240),
            excerpt: "e".repeat(600),
          })),
        },
        {
          id: "big2",
          items: Array.from({ length: 60 }, (_, i) => ({
            id: `j-${i}`,
            title: "t".repeat(180),
            subtitle: "s".repeat(240),
            excerpt: "e".repeat(600),
          })),
        },
      ],
    }),
  );
  assert.ok(declarativeInspectorPanelBytes === 131_072);

  // Router forwards setInspectorPanel
  let storedPanel: DeclarativeInspectorPanel | null | undefined;
  const source = makeViewUi("example.insp", "view-insp");
  const router = createCognitiveBrowserRouter(source, {
    call: async (method) => {
      if (method === "cognitive-app-views.read-ui") return source;
      throw new Error(`unexpected ${method}`);
    },
    openObject: async (p) => ({ opened: true, object: p.object }),
    compose: async () => ({ prepared: true }),
    setInspectorPanel: (panel) => {
      storedPanel = panel;
    },
  });
  const ctx = parseBrowserContext(
    router.context({
      active: true,
      theme: { appearance: "dark", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  const req = parseBrowserRequest(
    { method: "setInspectorPanel", panel: validPanel },
    ctx,
  );
  const res = parseBrowserResult(
    req,
    await router.request(req, ctx, new AbortController().signal),
    ctx,
  );
  assert.deepEqual(res, { updated: true });
  assert.deepEqual(storedPanel, validPanel);

  // Channel emits inspectorAction and parses via parseBrowserMessage
  const sent: unknown[] = [];
  const frame = { postMessage: (msg: unknown) => sent.push(msg) };
  const channel = createCognitiveBrowserChannel(ctx, {
    frame,
    current: () => true,
    authorize: async () => {},
    authorizedRequest: async () => ({}),
  });
  await channel.loaded();
  await channel.receive({
    source: frame,
    origin: "null",
    data: { type: "morphz-cognitive-ui/v1:connect" },
  });
  await new Promise((r) => setTimeout(r, 10));
  channel.emitInspectorAction("jump-ch", "ch-1");
  const evt = sent.find(
    (m) =>
      typeof m === "object" &&
      m !== null &&
      (m as { type?: string }).type === "morphz-cognitive-ui/v1:inspectorAction",
  );
  assert.ok(evt);
  const parsedEvt = parseBrowserMessage(evt);
  assert.equal(parsedEvt.type, "morphz-cognitive-ui/v1:inspectorAction");
  if (parsedEvt.type === "morphz-cognitive-ui/v1:inspectorAction") {
    assert.equal(parsedEvt.actionId, "jump-ch");
    assert.equal(parsedEvt.itemId, "ch-1");
  }

  // resolveGenericInspectorOwner single-slot precedence
  assert.equal(
    resolveGenericInspectorOwner({
      activeAppId: "example.insp",
      activeAppDeclaresInspector: true,
      preferredOwner: "app:example.insp",
      monitorOpen: false,
      annotationsAvailable: false,
      annotationsOpen: false,
    }),
    "app:example.insp",
  );
  assert.equal(
    resolveGenericInspectorOwner({
      activeAppId: "example.insp",
      activeAppDeclaresInspector: true,
      preferredOwner: "monitor",
      monitorOpen: true,
      annotationsAvailable: false,
      annotationsOpen: false,
    }),
    "monitor",
  );
  assert.equal(
    resolveGenericInspectorOwner({
      activeAppId: "example.insp",
      activeAppDeclaresInspector: false,
      preferredOwner: "app:example.insp",
      monitorOpen: false,
      annotationsAvailable: false,
      annotationsOpen: false,
    }),
    null,
  );
});

test("Phase 1B-2 (5): Application record-input validates cognitiveSurface & cognitive-object quote authorization end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-phase1b2-e2e-"));
  const token = "e".repeat(64);
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const identity = new IdentityCenter(
    workspace,
    {
      version: 1,
      members: [
        {
          principalId: "alice",
          actantId: "alice-human",
          enabled: true,
          loginTokenHash: sha256(token),
        },
      ],
    },
    Date.now,
    [
      {
        principalId: "alice",
        actantId: "alice-human",
        name: "Alice",
        projectIds: [],
        enabled: true,
      },
    ],
  );
  const domains = await openApplicationDomainsHost(dir, workspace, identity, {
    bundledCognitiveApps: false,
  });
  const application = new Application(workspace, {
    identity,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    platformWork: domains.work,
    platformDocuments: domains.content,
    workspaceChanges: domains.workspaceChanges,
  });
  const port = await freePort();
  const server = createAppServer(workspace, {
    port,
    webRoot: "/nonexistent",
    application,
    identity,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    platformWork: domains.work,
    platformDocuments: domains.content,
    workspaceChanges: domains.workspaceChanges,
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));

  try {
    const origin = `http://127.0.0.1:${port}`;
    const loginRes = await fetch(`${origin}/api/identity/login`, {
      method: "POST",
      headers: { Origin: origin, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const client = new HttpApplicationClient(origin, (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookie);
      return fetch(input, { ...init, headers });
    });
    const boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    const opts = { identityGeneration: boot.csrfToken };
    const spaces = (await client.call("spaces.ensure", undefined, opts)) as {
      deskId: string;
    };

    const manifest: CognitiveAppManifestV1 = parseCognitiveAppManifestV1({
      format: "morphz-cognitive-app/v1.1",
      protocol: "morphz-domain/v1",
      id: "example.reader-e2e",
      version: "1.0.0",
      title: "Reader E2E",
      description: "E2E test app for Phase 1B-2",
      icon: "book",
      harness: null,
      capabilities: [],
      runtimeMode: "sandbox-only",
      trustTier: "air-gapped",
      ui: null,
      operations: [
        {
          id: "books.create",
          title: "Create Book",
          description: "Creates a projected book object.",
          effect: "write",
          scope: "project",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
      ],
    });
    const app = await defineCognitiveApp({
      manifest,
      operations: [
        {
          definition: manifest.operations[0]!,
          handler: async () =>
            withProjectedObjects({ ok: true }, [
              {
                objectId: "book_1",
                versionRef: "v1",
                kind: "book",
                title: "资治通鉴",
              },
            ]),
        },
      ],
    });
    domains.cognitiveApps.managedBindings!.registerInProcess({
      tenantId: domains.cognitiveApps.authority.tenantId,
      appId: manifest.id,
      serviceId: manifest.id,
      dataAuthorityId: manifest.id,
      handler: app,
    });

    const definitionHash = sha256(canonicalJsonBytes(manifest));
    let contentId = "";
    let authorityRef: {
      appId: string;
      version: string;
      definitionHash: string;
      instanceId: string;
      serviceId: string;
      dataAuthorityId: string;
    } | undefined;
    await domains.cognitiveApps.authority.withSession(
      { principalId: "alice", actantId: "alice-human" },
      () => {},
      async (actor) => {
        await domains.cognitiveApps.service.install(actor, { definition: manifest });
        await domains.cognitiveApps.service.grant(actor, {
          appId: manifest.id,
          version: manifest.version,
          expectedRevision: 0,
          state: "active",
        });
        const conn = await domains.cognitiveApps.service.connect(actor, {
          appId: manifest.id,
          version: manifest.version,
          expectedDefinitionHash: definitionHash,
          expectedGrantRevision: 1,
          connectionId: "conn_r_1",
          expectedRevision: 0,
          serviceId: manifest.id,
          dataAuthorityId: manifest.id,
        });
        authorityRef = {
          appId: manifest.id,
          version: manifest.version,
          definitionHash,
          instanceId: conn.instanceId,
          serviceId: manifest.id,
          dataAuthorityId: manifest.id,
        };
        const created = await domains.cognitiveApps.service.invoke(actor, {
          projectId: spaces.deskId,
          appId: manifest.id,
          version: manifest.version,
          connectionId: "conn_r_1",
          expectedDefinitionHash: definitionHash,
          expectedGrantRevision: 1,
          expectedConnectionRevision: 1,
          operationId: "books.create",
          commandId: "cmd_book_1",
          parameters: {},
          resources: [],
        });
        contentId = ("contentIds" in created && created.contentIds?.[0]) || "";
        assert.ok(contentId);
      },
    );

    const session = application.session({
      principalId: "alice",
      actantId: "alice-human",
    });

    // Rejects mismatched cognitiveSurface.appId
    await assert.rejects(() =>
      session.sendInput({
        commandId: randomUUID(),
        operation: {
          type: "record-input",
          projectId: spaces.deskId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "mismatch test",
          targetActantId: "morphz-agent",
          cognitiveApplication: {
            connectionId: "conn_r_1",
            authority: authorityRef!,
          },
          cognitiveSurface: {
            appId: "example.wrong-app",
            viewId: "view_1",
            label: "Wrong",
          },
        },
      }),
    );

    // Rejects bogus contentId on cognitive-object quote
    await assert.rejects(() =>
      session.sendInput({
        commandId: randomUUID(),
        operation: {
          type: "record-input",
          projectId: spaces.deskId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "bad content quote",
          targetActantId: "morphz-agent",
          textQuotes: [
            {
              id: randomUUID(),
              source: {
                kind: "cognitive-object",
                projectId: spaces.deskId,
                title: "Fake",
                appId: manifest.id,
                contentId: "cnt_does_not_exist",
                objectId: "book_1",
                versionRef: "v1",
              },
              text: "quote",
              comment: "",
            },
          ],
        },
      }),
    );

    // Verify valid cognitive-object quote and surface context pass schema & platform content lookup
    const verifiedQuote = textQuoteSchema.parse({
      id: randomUUID(),
      source: {
        kind: "cognitive-object",
        projectId: spaces.deskId,
        title: "资治通鉴",
        appId: manifest.id,
        contentId,
        objectId: "book_1",
        versionRef: "v1",
        label: "卷一",
      },
      text: "初命晉大夫",
      comment: "好句",
    });
    assert.equal(verifiedQuote.source.kind, "cognitive-object");

    // Verify valid sendInput with matching cognitiveApplication + cognitiveSurface + verified quote
    // (When Runtime is not connected, sendInput validates all admission checks before runtime dispatch.)
    await assert.rejects(
      () =>
        session.sendInput({
          commandId: randomUUID(),
          operation: {
            type: "record-input",
            projectId: spaces.deskId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            body: "解读这一卷",
            targetActantId: "morphz-agent",
            cognitiveApplication: {
              connectionId: "conn_r_1",
              authority: authorityRef!,
            },
            cognitiveSurface: {
              appId: manifest.id,
              viewId: "view_1",
              label: "资治通鉴 · 卷一",
              summary: "周威烈王二十三年",
              object: { objectId: "book_1", versionRef: "v1" },
              locator: { offset: 0 },
            },
            textQuotes: [verifiedQuote],
          },
        }),
      (err: Error & { code?: string }) =>
        // Must NOT fail with validation/forbidden/conflict on surface or quote!
        err.code !== "invalid" && err.code !== "forbidden" && err.code !== "conflict",
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await domains.close();
    workspace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1B-2 (discussions): generic discussions wire bridge parses list/open, validates bounds, and forwards through router", async () => {
  const source = makeViewUi("io.morphz.reader", "view-disc-1");
  const received: unknown[] = [];

  // Enabled router exposes ui.discussions === true and forwards list/open.
  const enabledRouter = createCognitiveBrowserRouter(source, {
    call: async (method) => {
      if (method === "cognitive-app-views.read-ui") return source;
      throw new Error(`unexpected ${method}`);
    },
    openObject: async (p) => ({ opened: true, object: p.object }),
    compose: async () => ({ prepared: true }),
    discussionsEnabled: true,
    discussions: async (req) => {
      received.push(req);
      if (req.action === "list") {
        return {
          enabled: true,
          items: [
            {
              id: "disc_001",
              title: "为什么说才胜德也",
              preview: "智伯之亡也，才胜德也。",
              createdAtMicros: 1700000000000000,
              publishToConversation: false,
              unread: true,
              label: "卷一 周纪一",
              locator: { sectionId: "sec_1", sectionIndex: 1, start: 42, end: 52 },
              anchor: {
                start: 42,
                end: 52,
                prefix: "臣光曰：",
                suffix: "夫才与德异",
                field: "sec_1",
              },
            },
          ],
          nextCursor: { createdAtMicros: 1700000000000000, id: "disc_001" },
        };
      }
      return { opened: true };
    },
  });

  const enabledCtx = parseBrowserContext(
    enabledRouter.context({
      active: true,
      theme: { appearance: "light", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  assert.equal(enabledCtx.ui.discussions, true);

  const listReq = parseBrowserRequest(
    {
      method: "discussions",
      action: "list",
      objectId: "book_zztj",
      versionRef: "1",
      title: "资治通鉴",
      limit: 50,
    },
    enabledCtx,
  );
  const listRes = await enabledRouter.request(
    listReq,
    enabledCtx,
    new AbortController().signal,
  );
  const parsedList = parseBrowserResult(listReq, listRes, enabledCtx) as {
    enabled: boolean;
    items: Array<{ id: string; unread: boolean; locator?: Record<string, unknown> }>;
    nextCursor: { createdAtMicros: number; id: string } | null;
  };
  assert.equal(parsedList.enabled, true);
  assert.equal(parsedList.items.length, 1);
  assert.equal(parsedList.items[0]?.id, "disc_001");
  assert.equal(parsedList.items[0]?.unread, true);
  assert.equal(parsedList.items[0]?.locator?.sectionId, "sec_1");

  const openReq = parseBrowserRequest(
    {
      method: "discussions",
      action: "open",
      objectId: "book_zztj",
      versionRef: "1",
      title: "资治通鉴",
      label: "卷一 周纪一",
      text: "智伯之亡也，才胜德也。",
      locator: { sectionId: "sec_1", sectionIndex: 1, start: 42, end: 52 },
      anchor: {
        start: 42,
        end: 52,
        prefix: "臣光曰：",
        suffix: "夫才与德异",
        field: "sec_1",
      },
      rect: { left: 100, top: 200, width: 120, height: 24 },
    },
    enabledCtx,
  );
  const openRes = await enabledRouter.request(
    openReq,
    enabledCtx,
    new AbortController().signal,
  );
  assert.deepEqual(openRes, { opened: true });
  assert.equal(received.length, 2);

  // Forbidden body keys in locator and limit > 50 are rejected.
  assert.throws(() =>
    parseBrowserRequest(
      {
        method: "discussions",
        action: "open",
        objectId: "book_zztj",
        locator: { body: "not allowed" },
      },
      enabledCtx,
    ),
  );
  assert.throws(() =>
    parseBrowserRequest(
      {
        method: "discussions",
        action: "list",
        objectId: "book_zztj",
        limit: 51,
      },
      enabledCtx,
    ),
  );

  // Disabled router omits ui.discussions (backward compatible) and degrades cleanly.
  const disabledRouter = createCognitiveBrowserRouter(source, {
    call: async (method) => {
      if (method === "cognitive-app-views.read-ui") return source;
      throw new Error(`unexpected ${method}`);
    },
    openObject: async (p) => ({ opened: true, object: p.object }),
    compose: async () => ({ prepared: true }),
  });
  const disabledCtx = parseBrowserContext(
    disabledRouter.context({
      active: true,
      theme: { appearance: "light", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  assert.equal(disabledCtx.ui.discussions, undefined);
  assert.deepEqual(
    await disabledRouter.request(
      parseBrowserRequest(
        { method: "discussions", action: "list", objectId: "book_zztj" },
        disabledCtx,
      ),
      disabledCtx,
      new AbortController().signal,
    ),
    { enabled: false, items: [], nextCursor: null },
  );
  assert.deepEqual(
    await disabledRouter.request(
      parseBrowserRequest(
        { method: "discussions", action: "open", objectId: "book_zztj" },
        disabledCtx,
      ),
      disabledCtx,
      new AbortController().signal,
    ),
    { opened: false },
  );
});
