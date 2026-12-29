/** Complete production App/main/styles against the existing isolated real
 * center and author. No renderer bridge, controlled boot DTO, routed API,
 * fixture business reply or second manual application is used here. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build } from "vite";
import { waitForNotesGuiInteraction } from "./cognitive-notes-gui-package.js";
import {
  chromium,
  expect,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Frame,
} from "@playwright/test";
import { createAppServer } from "../../apps/service/src/http.js";
import { ProfileService } from "../../packages/application/src/profile-service.js";
import { Notifications } from "../../packages/application/src/notifications.js";
import type { NotesGuiTransports } from "./cognitive-notes-gui-transports.js";
import {
  applicationStoragePrefix,
  applicationWindowKey,
} from "../../packages/core/src/application-names.js";
import type { InputDraft } from "../../apps/web/src/host/exchange-drafts.js";
import { platformContentSchema } from "../../apps/web/src/platform-client.js";
import { parseCognitiveAppViewResponse } from "../../packages/core/src/cognitive-app-view-api.js";
import { retainCognitiveNetworkResponses } from "./cognitive-network-observer.js";
import { openInput } from "../interaction-helpers.js";

/** Public automatic-fixture login configuration. The frozen transport fixture
 * initializes its real IdentityCenter member from SHA256 of this synthetic
 * value. Native acceptance must submit it through the actual login form, not
 * manufacture a cookie/session/actor or read a user's credentials. */
export const notesProductionLoginToken = "a".repeat(64);

/** Controlled delivery timing ONLY, after the unchanged real HTTP handler has
 * completed its SQL/HPA operation and supplied its successful original JSON.
 * No request/DTO/header/API/author reply is manufactured or browser API patched.
 * A retired App's real abort may discard this body; release does not bypass it. */
function notesResolutionResponseHolds(
  server: ReturnType<typeof createAppServer>,
  f: NotesGuiTransports,
) {
  type Gate = {
    objectId: string;
    instanceId: string;
    capture(value: {
      path: string;
      query: Record<string, string>;
      status: number;
      body: string;
      source: ReturnType<typeof platformContentSchema.parse>;
      at: number;
    }): void;
    fail(error: Error): void;
    markClosed(value: { at: number; destroyed: boolean }): void;
    failClosed(error: Error): void;
    deliver?: () => void;
    restore?: () => void;
    releaseCount: number;
    events: { at: number; event: string; destroyed?: boolean }[];
  };
  let next: Gate | undefined;
  const gates = new Set<Gate>();
  const observe = (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://isolated.invalid");
    const gate = next;
    if (
      !gate ||
      request.method !== "GET" ||
      url.pathname !== "/api/platform/content/resolve" ||
      url.searchParams.size !== 3 ||
      url.searchParams.get("appId") !== f.target.appId ||
      url.searchParams.get("instanceId") !== gate.instanceId ||
      url.searchParams.get("appObjectId") !== gate.objectId
    )
      return;
    next = undefined;
    gate.events.push({ at: Date.now(), event: "real-request" });
    const end = response.end;
    const writeHead = response.writeHead;
    let contentType: unknown;
    let contentEncoding: unknown;
    response.writeHead = ((...args: unknown[]) => {
      const headers = (typeof args[1] === "string" ? args[2] : args[1]) as
        | OutgoingHttpHeaders
        | undefined;
      for (const [name, value] of Object.entries(headers ?? {})) {
        if (name.toLowerCase() === "content-type") contentType = value;
        if (name.toLowerCase() === "content-encoding") contentEncoding = value;
      }
      return Reflect.apply(writeHead, response, args);
    }) as typeof response.writeHead;
    const restore = () => {
      response.end = end;
      response.writeHead = writeHead;
      gate.restore = undefined;
    };
    gate.restore = restore;
    response.once("close", () => {
      restore();
      const at = Date.now();
      gate.events.push({
        at,
        event: "response-close",
        destroyed: response.destroyed,
      });
      gate.markClosed({ at, destroyed: response.destroyed });
    });
    response.once("finish", () => {
      gate.events.push({ at: Date.now(), event: "real-finish" });
    });
    response.end = ((...args: unknown[]) => {
      // The production JSON writer passes through the real wire bytes.
      // Decode a separate copy for inspection; release the unchanged response.
      restore();
      const payload = args[0];
      if (
        response.statusCode !== 200 ||
        (typeof payload !== "string" && !Buffer.isBuffer(payload))
      ) {
        gate.fail(
          new Error(`The actual resolver did not return JSON HTTP200 (status ${response.statusCode}).`),
        );
        return Reflect.apply(end, response, args);
      }
      let body: string;
      let source: ReturnType<typeof platformContentSchema.parse>;
      try {
        assert.match(String(contentType ?? ""), /^application\/json; charset=utf-8$/i);
        const coding = contentEncoding;
        assert.ok(coding === undefined || coding === "br" || coding === "gzip");
        const wire = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        const decoded =
          coding === "br" ? brotliDecompressSync(wire) :
          coding === "gzip" ? gunzipSync(wire) : wire;
        body = decoded.toString("utf8");
        source = platformContentSchema.parse(JSON.parse(body));
        assert.equal(source.appId, f.target.appId);
        assert.equal(source.instanceId, gate.instanceId);
        assert.equal(source.appObjectId, gate.objectId);
        assert.equal(source.projectId, f.projectId);
      } catch (error) {
        gate.fail(error instanceof Error ? error : new Error(String(error)));
        return Reflect.apply(end, response, args);
      }
      gate.deliver = () => {
        gate.events.push({
          at: Date.now(),
          event: "release-original-end",
          destroyed: response.destroyed,
        });
        // Same response, exact same args/bytes and original writer, once. A
        // closed socket is not rescued or replaced with a successful reply.
        Reflect.apply(end, response, args);
      };
      response.flushHeaders();
      gate.events.push({ at: Date.now(), event: "real-200-body-held" });
      gate.capture({
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        status: response.statusCode,
        body,
        source,
        at: Date.now(),
      });
      return response;
    }) as typeof response.end;
  };
  server.prependListener("request", observe);
  return {
    next(objectId: string, instanceId: string) {
      assert.equal(next, undefined, "only one explicitly armed resolver slot");
      let capture!: Gate["capture"], fail!: Gate["fail"];
      const captured = new Promise<Parameters<Gate["capture"]>[0]>(
        (done, reject) => {
          capture = done;
          fail = reject;
        },
      );
      // Observe cleanup rejection, preserving the original required promise.
      void captured.catch(() => undefined);
      let markClosed!: Gate["markClosed"], failClosed!: Gate["failClosed"];
      const closed = new Promise<Parameters<Gate["markClosed"]>[0]>(
        (done, reject) => {
          markClosed = done;
          failClosed = reject;
        },
      );
      void closed.catch(() => undefined);
      const gate: Gate = {
        objectId,
        instanceId,
        capture,
        fail,
        markClosed,
        failClosed,
        releaseCount: 0,
        events: [],
      };
      next = gate;
      gates.add(gate);
      return {
        captured,
        closed,
        events: gate.events,
        release() {
          assert.ok(gate.deliver, "real successful resolver response was held");
          assert.equal(gate.releaseCount, 0, "original response releases once");
          gate.releaseCount++;
          gate.deliver();
        },
      };
    },
    close() {
      server.removeListener("request", observe);
      next = undefined;
      const errors: unknown[] = [];
      for (const gate of gates) {
        // A failed delivery cannot leave another isolated response patched or
        // held. Owner cleanup outside this helper remains nested finally.
        try {
          gate.restore?.();
        } catch (error) {
          errors.push(error);
        }
        try {
          if (!gate.releaseCount && gate.deliver) {
            gate.releaseCount++;
            gate.deliver();
          } else if (!gate.deliver) {
            const error = new Error(
              "Isolated resolver hold was closed before capture.",
            );
            gate.fail(error);
            gate.failClosed(error);
          }
        } catch (error) {
          errors.push(error);
        }
      }
      gates.clear();
      if (errors.length)
        throw new AggregateError(
          errors,
          "Isolated resolver hold cleanup failed.",
        );
    },
  };
}

export async function buildNotesProductionUi() {
  const root = await mkdtemp(resolve(tmpdir(), "morphz-notes-production-ui-"));
  const webRoot = resolve(root, "web");
  try {
    // Actual production entry, CSS order, lazy chunks and PDF asset loader.
    // Do not read the user's environment files or write the repository dist.
    await build({
      configFile: resolve("vite.config.ts"),
      mode: "test",
      envDir: root,
      build: { outDir: webRoot, emptyOutDir: true },
    });
    assert.ok(existsSync(resolve(webRoot, "index.html")));
    return { webRoot, close: () => rm(root, { recursive: true, force: true }) };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function openNotesProductionCenter(
  f: NotesGuiTransports,
  webRoot: string,
) {
  const authority = f.local.application.options.platformWork!.authority;
  const versions: {
    version: string;
    accessVersion: string;
    projectIds: string[];
  }[] = [];
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((done, fail) =>
    probe.close((error) => (error ? fail(error) : done())),
  );
  const server = createAppServer(f.local.application.store, {
    ...f.local.application.options,
    profiles: {
      authority,
      service: new ProfileService(() => undefined, f.platform),
    },
    notifications: new Notifications(f.platform, authority),
    workspaceChanges: {
      sources: [f.platform.changeSource()],
      async readVersion(access, assertActive) {
        // Access comes from the real authenticated HTTP session, never a
        // fixture actor. Version/access hashes come from the actual SQL read.
        return authority.withSession(access, assertActive, async (actor) => {
          assertActive();
          const value = await f.platform.workspaceChangeVersion(actor);
          assertActive();
          versions.push({
            version: value.version,
            accessVersion: value.accessVersion,
            projectIds: [...value.projectIds],
          });
          return value;
        });
      },
    },
    port,
    webRoot,
  });
  const resolutionHolds = notesResolutionResponseHolds(server, f);
  const requests: {
    method: string;
    path: string;
    status: number;
    elapsedMs: number;
  }[] = [];
  server.on("request", (request, response) => {
    const started = performance.now();
    const path = new URL(request.url || "/", "http://127.0.0.1").pathname;
    response.once("finish", () => {
      requests.push({
        method: request.method || "GET",
        path,
        status: response.statusCode,
        elapsedMs: Math.round(performance.now() - started),
      });
      if (requests.length > 128) requests.shift();
    });
  });
  const close = async () => {
    try {
      resolutionHolds.close();
    } finally {
      if (server.listening)
        await new Promise<void>((done, fail) =>
          server.close((error) => (error ? fail(error) : done())),
        );
    }
  };
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    return {
      server,
      resolutionHolds,
      versions,
      origin: `http://127.0.0.1:${port}`,
      close,
      async diagnostics(label: string) {
        console.log(
          JSON.stringify({
            label,
            requests,
            versions,
            grants: await f.rows("cognitive_app_grants"),
            connections: await f.rows("cognitive_app_connections"),
          }),
        );
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openNotesProductionApp(
  f: NotesGuiTransports,
  webRoot: string,
) {
  const { server, origin, resolutionHolds, versions } =
    await openNotesProductionCenter(f, webRoot);
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let network: CDPSession | undefined;
  const close = async () => {
    try {
      resolutionHolds.close();
    } finally {
      await network?.detach().catch(() => undefined);
      try {
        await context?.close();
      } finally {
        try {
          await browser?.close();
        } finally {
          if (server.listening)
            await new Promise<void>((done, fail) =>
              server.close((error) => (error ? fail(error) : done())),
            );
        }
      }
    }
  };
  try {
    const executablePath =
      process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
    assert.ok(
      existsSync(executablePath),
      "formal entry requires actual Chromium",
    );
    browser = await chromium.launch({
      headless: true,
      executablePath,
      // These integration cases own the real HTTP/SQL, sandbox frame, draft,
      // and receipt paths. Keep the real compositor/paint on CPU, without
      // competing for virtual GPU resources. Startup owns real WebGL checks.
      args: ["--disable-gpu"],
    });
    context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      // The SQL/receipt/UI scenarios do not test the opening animation. Use
      // the real accessibility mode so Intel runners need not composite
      // WebGL during data setup. Normal-motion startup has its own coverage.
      reducedMotion: "reduce",
    });
    const cookie = f.local.authenticationCookie();
    assert.ok(
      cookie,
      "existing actual IdentityCenter login must have a cookie",
    );
    const cookiePrefix = f.identity.cookieName + "=";
    assert.ok(cookie.startsWith(cookiePrefix));
    await context.addCookies([
      {
        name: f.identity.cookieName,
        value: cookie.slice(cookiePrefix.length),
        url: origin,
      },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors: string[] = [];
    const requests: { method: string; path: string; body: string | null }[] =
      [];
    const responses: { method: string; path: string; status: number }[] = [];
    const trace: { at: number; event: string; path: string; value: unknown }[] =
      [];
    // Observe actual browser endpoint/parser lifetime without lending a peer
    // authority, replacing a response, or adding a readiness retry.
    const lifecycle = (event: string) => (frame: Frame) =>
      trace.push({
        at: Date.now(),
        event: `frame-lifecycle:${event}`,
        path: frame.url(),
        value: {
          detached: frame.isDetached(),
          parent: frame.parentFrame()?.url() ?? null,
        },
      });
    page.on("frameattached", lifecycle("frameattached"));
    page.on("framenavigated", lifecycle("framenavigated"));
    page.on("framedetached", lifecycle("framedetached"));
    page.on("console", (message) => {
      if (message.type() === "error")
        trace.push({
          at: Date.now(),
          event: "browser-console-error",
          path: message.location().url,
          value: message.text(),
        });
    });
    // Read-only actual Chromium wire observation. No request interception,
    // response fixture, EventSource replacement or browser API monkey patch.
    network = await context.newCDPSession(page);
    const responseReads = new Set<Promise<void>>();
    const readUiSources: Omit<
      ReturnType<typeof parseCognitiveAppViewResponse<"readUi">>,
      "manifest"
    >[] = [];
    const observedSources = new Set<string>();
    const observeReadUi = (value: unknown) => {
      // Both observers read the same physical response, never another fetch.
      // Playwright can retain a complete body even when a later abort produces
      // loadingFailed on our CDP session; CDP retains it across renderer disposal.
      const { manifest: _manifest, ...source } = parseCognitiveAppViewResponse(
        "readUi",
        value,
      );
      const key = JSON.stringify(source);
      if (!observedSources.has(key)) {
        observedSources.add(key);
        readUiSources.push(source);
      }
      return source;
    };
    const readUiPath = "/api/platform/cognitive-app-views/read-ui";
    const readUiRequests = new Set<string>();
    const readUiFallbacks: (() => Promise<unknown>)[] = [];
    let readUiResponses = 0;
    network.on("Network.responseReceived", (event) => {
      if (
        new URL(event.response.url).pathname === readUiPath &&
        event.response.status === 200
      ) {
        readUiRequests.add(event.requestId);
        trace.push({
          at: Date.now(),
          event: "wire-read-ui-response",
          path: readUiPath,
          value: { requestId: event.requestId, frameId: event.frameId },
        });
      }
    });
    network.on("Network.loadingFailed", (event) => {
      if (readUiRequests.delete(event.requestId))
        trace.push({
          at: Date.now(),
          event: "wire-read-ui-failed",
          path: readUiPath,
          value: { requestId: event.requestId, error: event.errorText },
        });
    });
    network.on("Network.loadingFinished", (event) => {
      if (!readUiRequests.delete(event.requestId)) return;
      const read = (async () => {
        let body;
        try {
          body = await network!.send("Network.getResponseBody", {
            requestId: event.requestId,
          });
        } catch (error) {
          trace.push({
            at: Date.now(),
            event: "wire-read-ui-body-unavailable",
            path: readUiPath,
            value: String(error),
          });
          return;
        }
        try {
          const text = body.base64Encoded
            ? Buffer.from(body.body, "base64").toString("utf8")
            : body.body;
          const source = observeReadUi(JSON.parse(text));
          // Validate the complete real response, then retain only metadata.
          // The immutable author bundle is already verified by the Host.
          trace.push({
            at: Date.now(),
            event: "wire-read-ui-parsed",
            path: readUiPath,
            value: {
              requestId: event.requestId,
              grantRevision: source.grantRevision,
            },
          });
        } catch (error) {
          errors.push(`Invalid actual read-ui response: ${String(error)}`);
        }
      })();
      responseReads.add(read);
      void read.finally(() => responseReads.delete(read));
    });
    const streams = new Set<string>();
    const resolutions = new Set<string>();
    const streamPath = "/api/platform/workspace/stream";
    network.on("Network.requestWillBeSent", (event) => {
      const path = new URL(event.request.url).pathname;
      if (path === "/api/platform/content/resolve") {
        resolutions.add(event.requestId);
        trace.push({
          at: Date.now(),
          event: "resolver-request",
          path,
          value: event.requestId,
        });
      }
      if (path !== streamPath) return;
      streams.add(event.requestId);
      trace.push({
        at: Date.now(),
        event: "sse-request",
        path: streamPath,
        value: event.requestId,
      });
    });
    network.on("Network.eventSourceMessageReceived", (event) => {
      if (!streams.has(event.requestId)) return;
      let value: unknown;
      try {
        value = JSON.parse(event.data);
      } catch {
        value = event.data;
      }
      trace.push({
        at: Date.now(),
        event: "sse-message",
        path: streamPath,
        value,
      });
    });
    network.on("Network.loadingFailed", (event) => {
      if (resolutions.delete(event.requestId))
        trace.push({
          at: Date.now(),
          event: "resolver-closed",
          path: "/api/platform/content/resolve",
          value: {
            requestId: event.requestId,
            error: event.errorText,
            cancelled: event.canceled,
          },
        });
      if (!streams.delete(event.requestId)) return;
      trace.push({
        at: Date.now(),
        event: "sse-closed",
        path: streamPath,
        value: {
          requestId: event.requestId,
          error: event.errorText,
          cancelled: event.canceled,
        },
      });
    });
    network.on("Network.loadingFinished", (event) => {
      if (resolutions.delete(event.requestId))
        trace.push({
          at: Date.now(),
          event: "resolver-finished",
          path: "/api/platform/content/resolve",
          value: event.requestId,
        });
      if (!streams.delete(event.requestId)) return;
      trace.push({
        at: Date.now(),
        event: "sse-finished",
        path: streamPath,
        value: event.requestId,
      });
    });
    // Keep this observer's bounded response bodies outside retired renderers.
    // Playwright's independent response.json() session may lose them during
    // the exact real Document replacement that this fixture must exercise.
    await retainCognitiveNetworkResponses(network);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/"))
        requests.push({
          method: request.method(),
          path,
          body: request.postData(),
        });
      if (path.includes("/cognitive-app"))
        trace.push({
          at: Date.now(),
          event: "request",
          path,
          value: request.postData(),
        });
    });
    page.on("response", (response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith("/api/"))
        responses.push({
          method: response.request().method(),
          path,
          status: response.status(),
        });
      if (path === readUiPath && response.status() === 200) {
        // Keep a bounded, lazy fallback for a completed real body. Do not
        // parse (or copy for diagnostics) another half-megabyte reply in
        // Playwright while Chromium is still starting the opaque document.
        readUiResponses++;
        readUiFallbacks.push(() => response.json());
        if (readUiFallbacks.length > 16) readUiFallbacks.shift();
        return;
      }
      if (path.startsWith("/api/platform/cognitive-app")) {
        const read = response.json().then(
          (value: unknown) => {
            trace.push({
              at: Date.now(),
              event: `response:${response.status()}`,
              path,
              // Immutable installed HTML is already hash-verified by the real
              // pipeline. Retain all response metadata/CAS, not megabytes of
              // repeated author bundles in a failure diagnostic.
              value: JSON.parse(
                JSON.stringify(value, (key, field: unknown) =>
                  key === "html" && typeof field === "string"
                    ? `[omitted ${new TextEncoder().encode(field).byteLength} installed UTF-8 bytes]`
                    : field,
                ),
              ),
            });
          },
          () => undefined,
        );
        responseReads.add(read);
        void read.finally(() => responseReads.delete(read));
      }
    });
    await page.goto(origin + "/");
    const project = page.getByRole("button", {
      name: "TEST isolated actual notes GUI",
      exact: true,
    });
    try {
      await project.waitFor();
    } catch (error) {
      const screenshot = `/tmp/morphz-production-notes-boot-${f.tenantId}-oct06.png`;
      const capture = await page.screenshot({ path: screenshot, timeout: 2500 })
        .then(() => ({ screenshot }), (failure: unknown) => ({
          screenshotError: String(failure),
        }));
      const body = await page.locator("body").innerText({ timeout: 2500 })
        .then((text) => text.slice(0, 2000), (failure: unknown) => String(failure));
      throw new Error(
        JSON.stringify({ ...capture, errors, responses, body }),
        { cause: error },
      );
    }
    if (
      !responses.some(
        (r) => r.path === "/api/platform/workspace/stream" && r.status === 200,
      )
    )
      await page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
            "/api/platform/workspace/stream" && response.status() === 200,
      );
    assert.ok(
      versions.length,
      "real HPA/SQL change observer must have read its first version",
    );
    return {
      page,
      origin,
      errors,
      requests,
      responses,
      versions,
      trace,
      readUiSources,
      async findObservedReadUiAfter(
        offset: number,
        predicate: (source: (typeof readUiSources)[number]) => boolean,
      ) {
        await Promise.all([...responseReads]);
        const already = readUiSources.slice(offset).find(predicate);
        if (already) return already;
        // Access-recovery assertions run after the actual Document has become
        // usable, not on the connect/authorize path. Look at existing physical
        // responses only; do not issue an additional network read.
        for (let left = readUiFallbacks.length; left > 0; left--) {
          const read = readUiFallbacks.shift();
          if (!read) break;
          let value: unknown;
          try {
            value = await read();
          } catch {
            // An aborted response has no observable body.
            continue;
          }
          const source = observeReadUi(value);
          if (predicate(source)) return source;
        }
        return undefined;
      },
      holdNextResolution: resolutionHolds.next,
      close,
      async diagnostics(label: string, failure?: unknown) {
        // Read-only evidence, not a renderer lifecycle hook or authority. Never
        // seed preferences, rescue an old Document or suppress the real SSE.
        await Promise.all([...responseReads]);
        const screenshot = `/tmp/morphz-production-notes-${label}-${f.tenantId}-oct06.png`;
        await page.screenshot({ path: screenshot });
        console.log(
          JSON.stringify({
            label,
            failure:
              failure instanceof Error
                ? {
                    name: failure.name,
                    message: failure.message,
                    stack: failure.stack,
                  }
                : failure,
            screenshot,
            errors,
            responses,
            versions,
            readUiSources: readUiSources.map((source) => ({
              grantRevision: source.grantRevision,
              workspaceId: source.view.workspaceId,
              connectionId: source.binding.connectionId,
              appId: source.definition.id,
              version: source.definition.version,
            })),
            pendingReadUiRequests: [...readUiRequests],
            readUiResponseCount: readUiResponses,
            trace,
            // Exact isolated SQL facts disambiguate a lost projection/hint
            // from an uncommitted grant. Never query a user's business store.
            grants: await f.rows("cognitive_app_grants"),
            connections: await f.rows("cognitive_app_connections"),
            body: (await page.locator("body").innerText()).slice(0, 4000),
            location: await page.evaluate(
              ({ prefix, center, principal }) =>
                JSON.parse(
                  localStorage.getItem(
                    `${prefix}${center}:${principal}:preferences`,
                  ) || "{}",
                ).cognitiveLocation,
              {
                prefix: applicationStoragePrefix,
                center: f.tenantId,
                principal: f.principalId,
              },
            ),
          }),
        );
      },
      async stored() {
        return page.evaluate(
          ({ prefix, windowKey, center, principal }) => {
            const owner = sessionStorage.getItem(windowKey);
            if (!owner)
              throw new Error("actual persistent window owner is missing");
            const key = `${prefix}${center}:${principal}:draft:${owner}:inputs`;
            return JSON.parse(localStorage.getItem(key) || "{}");
          },
          {
            prefix: applicationStoragePrefix,
            windowKey: applicationWindowKey,
            center: f.tenantId,
            principal: f.principalId,
          },
        ) as Promise<Record<string, InputDraft>>;
      },
      async preferences() {
        return page.evaluate(
          ({ prefix, center, principal }) =>
            JSON.parse(
              localStorage.getItem(
                `${prefix}${center}:${principal}:preferences`,
              ) || "{}",
            ),
          {
            prefix: applicationStoragePrefix,
            center: f.tenantId,
            principal: f.principalId,
          },
        );
      },
      async recentContent() {
        return page.evaluate(
          ({ prefix, center, principal }) =>
            JSON.parse(
              localStorage.getItem(
                `${prefix}${center}:${principal}:recent-content`,
              ) || "[]",
            ) as { artifactId: string; openedAt: number }[],
          {
            prefix: applicationStoragePrefix,
            center: f.tenantId,
            principal: f.principalId,
          },
        );
      },
      async appearance(mode: "light" | "dark") {
        // The original Human settings controls and preference writer. No local
        // storage seed, media-query override or author-context fixture update.
        await page
          .getByRole("button", { name: "用户菜单", exact: true })
          .click();
        await page
          .getByRole("group", { name: "用户菜单", exact: true })
          .getByRole("button", { name: "外观设置", exact: true })
          .click();
        const settings = page.getByRole("dialog", {
          name: "设置",
          exact: true,
        });
        await settings
          .getByRole("group", { name: "外观模式", exact: true })
          .getByRole("button", {
            name: mode === "light" ? "亮色" : "暗色",
            exact: true,
          })
          .click();
        await settings
          .getByRole("button", { name: "关闭设置", exact: true })
          .click();
        await settings.waitFor({ state: "hidden" });
      },
      async openGui() {
        await page
          .locator(".sidebar-project-list")
          .getByRole("button", {
            name: "TEST isolated actual notes GUI",
            exact: true,
          })
          .click();
        const launcher = page.getByRole("button", {
          name: "打开界面：独立笔记 1.1.0",
          exact: true,
        });
        if (!(await launcher.isVisible())) {
          await openInput(page);
          const expandDock = page.getByRole("button", {
            name: "展开应用 Dock",
            exact: true,
          });
          const allApps = page.getByRole("button", {
            name: "全部应用",
            exact: true,
          });
          if (!(await allApps.isVisible()) && (await expandDock.isVisible())) {
            await expandDock.click();
          }
          await expect(allApps).toBeVisible();
          await allApps.click();
        }
        await expect(launcher).toBeVisible();
        await launcher.click();
        const picker = page.getByRole("dialog", {
          name: "打开应用界面",
          exact: true,
        });
        await picker
          .getByRole("button", {
            name: `打开独立笔记 1.1.0，数据连接 ${f.target.connectionId}`,
            exact: true,
          })
          .click();
        const outerElement = page.locator("iframe.cognitive-application-frame");
        const readyDeadline = Date.now() + 12_000;
        const remaining = () => {
          const timeout = readyDeadline - Date.now();
          assert.ok(timeout > 0, "actual published GUI readiness timed out");
          return timeout;
        };
        await outerElement.waitFor({ timeout: remaining() });
        // Choosing is a real async Human operation; click delivery alone does
        // not publish its final Document. Resolve readiness against the current
        // DOM before borrowing a Frame, rather than retaining an initial or
        // previously restoring WindowProxy. This is no read/click retry.
        await outerElement
          .contentFrame()
          .locator("iframe")
          .waitFor({ timeout: remaining() });
        await outerElement
          .contentFrame()
          .frameLocator("iframe")
          .locator("#connection")
          .filter({ hasText: /^工作区已连接$/ })
          .waitFor({ timeout: remaining() });
        const handle = await outerElement.elementHandle({
          timeout: remaining(),
        });
        const outer = await handle!.contentFrame();
        assert.ok(outer);
        const currentOuter = await handle!.evaluate((node) => ({
          src: (node as HTMLIFrameElement).src,
          connected: node.isConnected,
        }));
        assert.equal(currentOuter.connected, true);
        assert.equal(outer.isDetached(), false);
        assert.equal(
          await outerElement.evaluate(
            (node, captured) => node === captured,
            handle,
          ),
          true,
          "captured outer is still the actual published DOM element",
        );
        assert.equal(outer.url(), currentOuter.src);
        const proof = new URL(currentOuter.src).searchParams.get(
          "documentProof",
        );
        assert.ok(proof);
        trace.push({
          at: Date.now(),
          event: "gui-published-frame",
          path: outer.url(),
          value: {
            elementSrc: currentOuter.src,
            capturedUrl: outer.url(),
            proof,
            connected: currentOuter.connected,
            elapsedMs: 12_000 - remaining(),
          },
        });
        try {
          await outer.waitForFunction(
            () => document.querySelector("iframe") !== null,
            undefined,
            { timeout: remaining() },
          );
        } catch (error) {
          trace.push({
            at: Date.now(),
            event: "outer-parser-readiness-failed",
            path: outer.url(),
            value: {
              capturedOuterDetached: outer.isDetached(),
              capturedOuterChildren: outer.childFrames().map((frame) => ({
                url: frame.url(),
                detached: frame.isDetached(),
              })),
              currentFrames: page.frames().map((frame) => ({
                url: frame.url(),
                parent: frame.parentFrame()?.url() ?? null,
                detached: frame.isDetached(),
              })),
              currentElements: await page
                .locator("iframe.cognitive-application-frame")
                .evaluateAll((frames) =>
                  frames.map((frame) => ({
                    src: (frame as HTMLIFrameElement).src,
                    connected: frame.isConnected,
                    hidden: (frame as HTMLIFrameElement).hidden,
                  })),
                ),
              parser: await outer
                .evaluate(() => ({
                  href: location.href,
                  readyState: document.readyState,
                  htmlLength: document.documentElement?.outerHTML.length,
                  bodyText: document.body?.textContent?.slice(0, 1000),
                  innerCount: document.querySelectorAll("iframe").length,
                  scripts: [...document.scripts].map((script) => ({
                    source: script.src,
                    bytes: script.textContent?.length,
                  })),
                }))
                .catch((error: unknown) => ({ error: String(error) })),
            },
          });
          throw error;
        }
        // A real DOM iframe can precede Chromium's frameattached publication.
        // Wait for the actual author connection, not an arbitrary duration or
        // an immediately sampled childFrames array during fresh restore.
        await outer
          .frameLocator("iframe")
          .locator("#connection")
          .filter({ hasText: /^工作区已连接$/ })
          .waitFor({ timeout: remaining() });
        const guest = outer.childFrames()[0];
        assert.ok(guest);
        await guest.waitForFunction(
          () =>
            document.getElementById("connection")?.textContent ===
            "工作区已连接",
          undefined,
          { timeout: remaining() },
        );
        const started = Date.now();
        page.on("framedetached", (frame) => {
          if (frame === guest || frame === outer)
            trace.push({
              at: Date.now(),
              event: "frame-detached",
              path: frame.url(),
              value: { afterOpenMs: Date.now() - started },
            });
        });
        await waitForNotesGuiInteraction(page, [page.mainFrame(), outer, guest]);
        return { guest, outer, outerElement };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type NotesProductionApp = Awaited<
  ReturnType<typeof openNotesProductionApp>
>;
