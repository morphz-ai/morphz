import assert from "node:assert/strict";
import test from "node:test";
import { createCognitiveDocumentConsumer } from "../apps/web/src/host/cognitive-document-consumer.js";
import { cognitiveDocumentBootstrapProtocol } from "../packages/application/src/cognitive-document-bootstrap.js";
import {
  parseCognitiveAppViewResponse,
  type CognitiveAppViewUi,
} from "../packages/core/src/cognitive-app-view-api.js";
import { cognitiveBrowserProtocol } from "../packages/cognitive-app-sdk/src/browser-wire.js";
import { viewSubmission } from "./fixtures/cognitive-app-view-service-fixture.js";

function makeSource(): CognitiveAppViewUi {
  const { definition, manifest } = viewSubmission();
  const now = "2026-12-16T04:00:00Z";
  return parseCognitiveAppViewResponse("readUi", {
    definition,
    manifest,
    authority: {
      appId: definition.id,
      version: definition.version,
      definitionHash: "a".repeat(64),
      instanceId: "instance",
      serviceId: "author/service",
      dataAuthorityId: "author/original",
    },
    view: {
      id: "view",
      workspaceId: "project",
      applicationId: definition.id,
      applicationVersion: definition.version,
      revision: 1,
      state: { view: "reader" },
      status: "open",
      createdAt: now,
      updatedAt: now,
    },
    binding: {
      appId: definition.id,
      version: definition.version,
      instanceId: "instance",
      serviceId: "author/service",
      dataAuthorityId: "author/original",
      viewId: "view",
      projectId: "project",
      connectionId: "connection",
      revision: 1,
      viewRevision: 1,
      createdAt: now,
      updatedAt: now,
    },
    grantRevision: 1,
    connectionRevision: 1,
  });
}

function createFakeDom() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const contentWindow = { name: "outer-window" } as unknown as Window;
  const fakeWindow = {
    location: { origin: "https://morphz.local", href: "https://morphz.local/" },
    crypto: globalThis.crypto,
    performance: globalThis.performance,
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchMessage(event: unknown) {
      for (const fn of [...(listeners.get("message") ?? [])]) fn(event);
    },
  } as unknown as Window & { dispatchMessage(event: unknown): void };

  const iframeListeners = new Map<string, Set<() => void>>();
  const iframe = {
    title: "",
    referrerPolicy: "",
    src: "",
    parentNode: null as unknown,
    isConnected: false,
    contentWindow,
    hasAttribute: () => false,
    setAttribute(_name: string, _value: string) {},
    addEventListener(type: string, fn: () => void) {
      let set = iframeListeners.get(type);
      if (!set) {
        set = new Set();
        iframeListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      iframeListeners.get(type)?.delete(fn);
    },
    remove() {
      iframe.parentNode = null;
      iframe.isConnected = false;
    },
  };
  const fakeDocument = {
    defaultView: fakeWindow,
    createElement(tag: string) {
      assert.equal(tag, "iframe");
      return iframe;
    },
  } as unknown as Document;
  const container = {
    ownerDocument: fakeDocument,
    isConnected: true,
    append(node: unknown) {
      assert.equal(node, iframe);
      iframe.parentNode = container;
      iframe.isConnected = true;
    },
  } as unknown as HTMLElement;
  Object.defineProperty(fakeWindow, "document", {
    value: fakeDocument,
    configurable: true,
  });
  return {
    fakeWindow,
    container,
    contentWindow,
    getIframe: () => iframe,
  };
}

test("cognitive-document-consumer forwards bindProject with lifecycle guards", async (t) => {
  const source = makeSource();
  const dom = createFakeDom();
  const ac = new AbortController();
  let ownerCurrent = true;
  const receivedBindRequests: unknown[] = [];

  const channel = new MessageChannel();
  t.after(() => {
    ac.abort();
    channel.port1.close();
    channel.port2.close();
  });

  const consumer = createCognitiveDocumentConsumer({
    source,
    container: dom.container,
    current: () => ownerCurrent,
    signal: ac.signal,
    presentation: {
      active: true,
      theme: { appearance: "light", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    },
    routerPorts: {
      async call(method) {
        assert.equal(method, "cognitive-app-views.read-ui");
        return source;
      },
      async openObject() {
        throw new Error("unexpected openObject");
      },
      async compose() {
        throw new Error("unexpected compose");
      },
      async bindProject(request, signal) {
        receivedBindRequests.push({
          appObjectId: request.appObjectId,
          title: request.title,
          aborted: signal.aborted,
        });
        return {
          status: "bound",
          projectId: "proj-bound-1",
          projectTitle: request.title,
          linkId: "link-1",
        };
      },
    },
  });

  const srcUrl = new URL(dom.getIframe().src);
  const proof = srcUrl.searchParams.get("documentProof");
  assert.ok(proof);

  let receivedWireSequence = 0;
  let waitResolver: ((msg: Record<string, unknown>) => void) | null = null;
  channel.port1.onmessage = (event) => {
    const frame = event.data as { kind?: string; text?: string };
    if (frame?.kind !== "wire" || typeof frame.text !== "string") return;
    receivedWireSequence += 1;
    channel.port1.postMessage({ kind: "credit", sequence: receivedWireSequence });
    const parsed = JSON.parse(frame.text) as Record<string, unknown>;
    if (waitResolver) {
      const resolve = waitResolver;
      waitResolver = null;
      resolve(parsed);
    }
  };
  const nextMessage = () =>
    new Promise<Record<string, unknown>>((resolve) => {
      waitResolver = resolve;
    });

  dom.fakeWindow.dispatchMessage({
    source: dom.contentWindow,
    origin: "https://morphz.local",
    data: {
      protocol: cognitiveDocumentBootstrapProtocol,
      proof,
    },
    ports: [channel.port2],
  });

  const initPromise = nextMessage();
  channel.port1.postMessage({ kind: "parser-ready" });
  channel.port1.postMessage({
    kind: "wire",
    text: JSON.stringify({ type: `${cognitiveBrowserProtocol}:connect` }),
  });
  assert.equal(await consumer.ready, true);
  const initMsg = await initPromise;
  assert.equal(initMsg.type, `${cognitiveBrowserProtocol}:init`);
  const channelId = String(initMsg.channel);

  const resultPromise = nextMessage();
  channel.port1.postMessage({
    kind: "wire",
    text: JSON.stringify({
      type: `${cognitiveBrowserProtocol}:request`,
      channel: channelId,
      requestId: crypto.randomUUID(),
      request: {
        method: "bindProject",
        appObjectId: "note-42",
        title: "架构笔记",
        kind: "notes",
        currentProjectId: null,
      },
    }),
  });
  const reply = await resultPromise;
  assert.equal(reply.type, `${cognitiveBrowserProtocol}:response`);
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, {
    status: "bound",
    projectId: "proj-bound-1",
    projectTitle: "架构笔记",
    linkId: "link-1",
  });
  assert.deepEqual(receivedBindRequests, [
    { appObjectId: "note-42", title: "架构笔记", aborted: false },
  ]);

  ownerCurrent = false;
  ac.abort();
});
