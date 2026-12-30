import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { build } from "esbuild";
import { chromium, expect, type Page, type Frame } from "@playwright/test";
import { appContentSecurityPolicy } from "../packages/core/src/resource-policy.js";
import type { CognitiveAppViewUi } from "../packages/core/src/cognitive-app-view-api.js";
import { ApplicationRequestError } from "../packages/core/src/application-api.js";
import { withViewTransport } from "./fixtures/cognitive-app-view-transport-fixture.js";
import type { DocumentViewAuthorReceipt } from "./fixtures/cognitive-document-view-mounted.js";

// Protocol acknowledgments and SQL completion are independent of paint. The
// default rAF poll can stop observing an already-delivered acknowledgment when
// Chromium suppresses rendering. Keep the same 5s wall-clock deadline.
const protocolObservation = { polling: 25 } as const;
type ObservedAuthorReceipt = DocumentViewAuthorReceipt & { observedAt: number };
type AuthorWaiter = {
  check(receipt: ObservedAuthorReceipt): void;
};
const authorObservationReceipts = new WeakMap<
  Page,
  { recent: ObservedAuthorReceipt[]; pending: Set<AuthorWaiter> }
>();

async function report(page: Page): Promise<any> {
  return page.evaluate(() =>
    Reflect.get(window, "documentViewFixture").report(),
  );
}
async function action(
  page: Page,
  method: string,
  value?: unknown,
): Promise<any> {
  return page.evaluate(
    ({ method, value }) => {
      const run = Reflect.get(window.documentViewFixture, method);
      if (typeof run !== "function") throw new Error("Unknown fixture action");
      return run(value);
    },
    { method, value },
  );
}
async function authorPhase(
  page: Page,
  phase: DocumentViewAuthorReceipt["phase"],
  accent?: string,
  owner = "owner-1",
  started = performance.now(),
) {
  const budget = phase === "connecting" ? 15_000 : 5_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const receipts = authorObservationReceipts.get(page);
  assert.ok(receipts, "real parent event binding must be installed first");
  let waiter!: AuthorWaiter;
  const accepted = new Promise<ObservedAuthorReceipt>((resolve) => {
    waiter = {
      check(receipt) {
        if (
          receipt.owner === owner &&
          receipt.phase === phase &&
          (accent === undefined || receipt.accent === accent)
        )
          resolve(receipt);
      },
    };
    // The parent has been pushing authenticated test observations since
    // navigation. Subscribe before checking those already received by Node;
    // don't enqueue another Runtime.evaluate on the observed renderer.
    receipts.pending.add(waiter);
    receipts.recent.forEach(waiter.check);
  });
  try {
    const receipt = await Promise.race([
      accepted,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Document author ${phase} acknowledgment missed ${budget}ms wall deadline (${owner}; received ${receipts.recent.map((item) => `${item.owner}:${item.phase}`).join(", ")})`,
              ),
            ),
          Math.max(0, budget - (performance.now() - started)),
        );
      }),
    ]);
    const elapsed = Math.max(0, receipt.observedAt - started);
    assert.ok(
      elapsed <= budget,
      `Document author ${phase} observation exceeded ${budget}ms`,
    );
    return { receipt, elapsed };
  } finally {
    clearTimeout(timer);
    receipts.pending.delete(waiter);
  }
}
async function heldAuthorization(page: Page) {
  // read-ui cannot start until the real sandboxed guest starts its SDK.
  // Use the same source-qualified start and 5s deadline as connected().
  const { receipt: start } = await authorPhase(page, "connecting");
  const remaining = 5_000 - (performance.now() - start.observedAt);
  assert.ok(remaining > 0, "guest authorization observation expired");
  await page.waitForFunction(
    () =>
      Reflect.get(window, "documentViewFixture")
        .report()
        .calls.some(
          (call: any) =>
            call.method === "cognitive-app-views.read-ui" &&
            !call.aborted &&
            !call.done,
        ),
    undefined,
    { ...protocolObservation, timeout: remaining },
  );
}
async function connected(page: Page, owner = "owner-1"): Promise<Frame> {
  // Fetching the authenticated document and starting its sandboxed renderer
  // are setup, like loading the React host. Time the actual SDK handshake
  // from its first source-qualified signal, even when both events are queued.
  const { receipt: start } = await authorPhase(
    page, "connecting", undefined, owner,
  );
  const { receipt } = await authorPhase(
    page, "connected", undefined, owner, start.observedAt,
  );
  assert.ok(receipt.observedAt >= start.observedAt);
  assert.equal(receipt.proof, start.proof);
  assert.equal(receipt.birth, start.birth);
  // Resolve the currently mounted native Frame from its actual iframe element,
  // not an index in asynchronously retiring StrictMode childFrames().
  const outerElement = await page
    .locator(".cognitive-document-container>iframe")
    .elementHandle();
  const outer = await outerElement!.contentFrame();
  assert.ok(outer);
  await outer.waitForFunction(
    () => document.querySelector("iframe"),
    undefined,
    protocolObservation,
  );
  const guestElement = await outer.locator("iframe").elementHandle();
  const guest = await guestElement!.contentFrame();
  assert.ok(guest);
  const actual = await guest.evaluate(() => {
    const author = Reflect.get(window, "documentViewAuthor");
    return {
      connected: author.connected,
      birth: author.birth,
      context: author.context(),
    };
  });
  assert.equal(actual.connected, true);
  const state = await report(page);
  const proof = new URL(state.frames[0].src).searchParams.get("documentProof");
  assert.equal(receipt.proof, proof);
  assert.equal(receipt.birth, actual.birth);
  assert.ok(
    state.authorEvents.some(
      (item: any) =>
        item.proof === proof &&
        item.event.birth === actual.birth &&
        item.event.phase === "connected",
    ),
  );
  return guest;
}
const light = {
  theme: { appearance: "light", accent: "coral" },
  presentation: { mode: "workspace", returnControl: null },
  active: true,
};

test(
  "actual React StrictMode document component + fixed HTTP/SQL resource/native source SDK; controlled parent owner, no production App",
  { timeout: 180_000 },
  async (t) => {
    const host = (
      await build({
        entryPoints: ["tests/fixtures/cognitive-document-view-mounted.tsx"],
        bundle: true,
        platform: "browser",
        format: "esm",
        target: "es2023",
        write: false,
        jsx: "automatic",
        // Keep development React (including StrictMode's mount replay), but
        // don't spend the protocol budget transferring/parsing debug bundles.
        define: { "process.env.NODE_ENV": JSON.stringify("development") },
        minify: true,
      })
    ).outputFiles[0]!.text;
    const author = (
      await build({
        stdin: {
          contents: `import {connectMorphz} from './packages/cognitive-app-sdk/src/browser.ts';
  let client;const outcomes={};
  const notify=phase=>top.postMessage({kind:'document-view-author-observation',phase,birth:window.documentViewAuthor.birth,outcomes,context:client?.context},'*');
  window.documentViewAuthor={birth:crypto.randomUUID(),connected:false,outcomes,context(){return client.context},save(){client.saveState({expectedRevision:1,state:{view:'warm-original'}}).then(value=>{outcomes.save={ok:true,value};notify('saved');},error=>{outcomes.save={ok:false,code:error.code};notify('saved');})}};
  notify('connecting');
  connectMorphz().then(value=>{client=value;window.documentViewAuthor.connected=true;client.onContextChange(()=>notify('context'));notify('connected');},error=>outcomes.connect={code:error.code});`,
          resolveDir: process.cwd(),
          loader: "ts",
        },
        bundle: true,
        platform: "browser",
        format: "iife",
        target: "es2023",
        write: false,
        // Apps ship bundled code. Exercise the same SDK/author and unchanged
        // byte validation with a small package, not a near-limit debug build.
        minify: true,
      })
    ).outputFiles[0]!.text;
    const html = `<!doctype html><meta charset="utf-8"><script>${author.replaceAll("</script", "<\\/script")}</script><p>原作者文档</p>`;
    const executable =
      process.env.MORPHZ_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
    assert.ok(
      existsSync(executable),
      "Formal entry must prepare actual Chromium",
    );
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable,
      timeout: 15_000,
      // Actual layout and sandbox/MessagePort behavior do not depend on the
      // runner's virtual GPU. The native graphics gate lives elsewhere.
      args: ["--disable-gpu"],
    });
    t.after(() => browser.close());
    async function run(
      backend: "sqlite" | "postgres",
      work: (
        page: Page,
        source: CognitiveAppViewUi,
        resourceRequests: string[],
      ) => Promise<void>,
      settings: {
        initiallyValid?: boolean;
        holdAuthorize?: boolean;
        pausePaint?: boolean;
        pollingProbe?: boolean;
      } = {},
    ) {
      await withViewTransport(
        backend,
        async (f) => {
          const { receipt } = await f.local.call(
            "cognitive-app-views.launch",
            f.launch,
            { identityGeneration: f.localCsrf },
          );
          const source = await f.local.call(
            "cognitive-app-views.read-ui",
            {
              viewId: receipt.viewId,
              expectedViewRevision: receipt.viewRevision,
              expectedBindingRevision: receipt.bindingRevision,
            },
            { identityGeneration: f.localCsrf },
          );
          const context = await browser.newContext();
          const cookie = f.cookie()!,
            at = cookie.indexOf("=");
          await context.addCookies([
            {
              name: cookie.slice(0, at),
              value: cookie.slice(at + 1),
              url: f.origin,
            },
          ]);
          const page = await context.newPage();
          page.setDefaultTimeout(5_000);
          let acceptHostMount!: () => void;
          const hostMount = new Promise<void>((resolve) => {
            acceptHostMount = resolve;
          });
          await page.exposeBinding("documentViewHostMounted", ({ frame }, owner: string) => {
            assert.equal(frame, page.mainFrame(), "only the actual fixture parent can publish its mount");
            assert.equal(owner, "owner-1", "the initial layout must publish its owner");
            acceptHostMount();
          });
          const authorReceipts = {
            recent: [] as ObservedAuthorReceipt[],
            pending: new Set<AuthorWaiter>(),
          };
          authorObservationReceipts.set(page, authorReceipts);
          await page.exposeBinding(
            "documentViewAuthorObserved",
            ({ frame }, event: DocumentViewAuthorReceipt) => {
              assert.equal(
                frame,
                page.mainFrame(),
                "only the source-qualified parent may acknowledge an author phase",
              );
              const receipt = { ...event, observedAt: performance.now() };
              authorReceipts.recent.push(receipt);
              if (authorReceipts.recent.length > 32)
                authorReceipts.recent.shift();
              for (const waiter of authorReceipts.pending)
                waiter.check(receipt);
            },
          );
          const pending = new Set<AbortController>();
          const activePorts = new Map<
            AbortController,
            { method: string; started: number }
          >();
          const portTimings: Array<{
            method: string;
            elapsedMs: number;
            completed: boolean;
          }> = [];
          const errors: string[] = [];
          const resourceRequests: string[] = [];
          const started = performance.now();
          const mountTimings: Array<{
            stage: string;
            elapsedMs: number;
            status?: number;
          }> = [];
          const mark = (stage: string, status?: number) => {
            if (mountTimings.length < 32)
              mountTimings.push({
                stage,
                elapsedMs: Math.round(performance.now() - started),
                ...(status === undefined ? {} : { status }),
              });
          };
          const documentResource = (url: string) =>
            new URL(url).pathname.startsWith("/api/cognitive-app-document/");
          page.on("request", (request) => {
            if (documentResource(request.url())) {
              resourceRequests.push(request.url());
              mark("document-request");
            }
          });
          page.on("response", (response) => {
            if (documentResource(response.url()))
              mark("document-response", response.status());
          });
          page.on("requestfinished", (request) => {
            if (documentResource(request.url())) mark("document-bytes-finished");
          });
          page.on("pageerror", (error) => errors.push(error.message));
          const fixture = `/__morphz-test-document/${randomUUID()}`;
          const localEndpoint = `${fixture}/local`;
          let releaseHostScript!: () => void;
          const parentLoaded = new Promise<void>((resolve) => {
            releaseHostScript = resolve;
          });
          // The browser must not go through an automation evaluation to execute
          // each service call. This test-only loopback carrier still invokes the
          // actual Local connection, including session, parsing, authorization,
          // cancellation, transaction/CAS, and receipt. The Document and SDK
          // retain their real iframe and MessagePort protocol.
          f.mountFixtureEndpoints(fixture, (endpoint, request, response) => {
            response.setHeader("Cache-Control", "no-store");
            response.setHeader("Content-Type", "application/json");
            const send = (status: number, value: unknown) => {
              if (response.destroyed || response.writableEnded) return;
              response.writeHead(status);
              response.end(JSON.stringify(value));
            };
            if (
              request.headers.host !== new URL(f.origin).host ||
              !request.headers.cookie?.split(/;\s*/).includes(cookie)
            ) {
              send(403, { ok: false, code: "forbidden" });
              return;
            }
            if (endpoint !== "local") {
              if (request.method !== "GET") {
                send(405, { ok: false, code: "invalid" });
                return;
              }
              if (endpoint === "script") {
                response.setHeader("Content-Type", "text/javascript; charset=utf-8");
                // Prove that parent navigation does not wait for the heavy
                // React mount: its script can only finish after the shell.
                mark("host-script-request");
                void parentLoaded.then(() => {
                  if (!response.destroyed && !response.writableEnded) {
                    response.once("finish", () => mark("host-script-sent"));
                    response.end(host);
                  }
                });
              } else {
                response.setHeader("Content-Type", "text/html; charset=utf-8");
                response.setHeader("Content-Security-Policy", appContentSecurityPolicy);
                response.end(`<!doctype html><div id="mount"></div><script type="module" async src="${fixture}/host.js"></script>`);
              }
              return;
            }
            if (
              request.method !== "POST" ||
              request.headers.origin !== f.origin ||
              request.headers["content-type"] !== "application/json"
            ) {
              send(403, { ok: false, code: "forbidden" });
              return;
            }
            if (pending.size >= 16) {
              send(429, { ok: false, code: "busy" });
              return;
            }
            const controller = new AbortController();
            pending.add(controller);
            const abort = () => {
              if (!response.writableEnded) controller.abort();
            };
            response.once("close", abort);
            void (async () => {
              const buffer: Buffer[] = [];
              let bytes = 0;
              for await (const chunk of request) {
                bytes += chunk.length;
                if (bytes > 64 * 1024) {
                  send(413, { ok: false, code: "invalid" });
                  return;
                }
                buffer.push(chunk);
              }
              const { method, parameters } = JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(buffer),
                ),
              ) as { method: unknown; parameters: unknown };
              if (
                method !== "cognitive-app-views.read-ui" &&
                method !== "cognitive-app-views.save"
              ) {
                send(400, { ok: false, code: "invalid" });
                return;
              }
              if (controller.signal.aborted) return;
              const started = performance.now();
              activePorts.set(controller, { method, started });
              let completed = false;
              try {
                const value = await f.local.call(method, parameters, {
                  signal: controller.signal,
                  identityGeneration: f.localCsrf,
                });
                completed = true;
                send(200, { ok: true, value });
              } catch (error) {
                if (!controller.signal.aborted)
                  console.error(
                    "Actual document component Local port failure",
                    method,
                    error,
                  );
                send(200, {
                  ok: false,
                  code:
                    error instanceof ApplicationRequestError
                      ? (error.code ?? "unavailable")
                      : "unavailable",
                });
              } finally {
                portTimings.push({
                  method,
                  elapsedMs: Math.round(performance.now() - started),
                  completed,
                });
              }
            })()
              .catch(() => send(400, { ok: false, code: "invalid" }))
              .finally(() => {
                response.removeListener("close", abort);
                activePorts.delete(controller);
                pending.delete(controller);
              });
          });
          // Fixture-owned state only; use a string to avoid recursively
          // instantiating the full view schema through Playwright's Unboxed.
          const config = JSON.stringify({ settings, localEndpoint, source, fixture });
          await page.addInitScript(`(() => {
            const { settings, localEndpoint, source, fixture } = ${config};
            if (window !== window.top || location.pathname !== fixture) return;
            Reflect.set(window, "documentViewSettings", settings);
            Reflect.set(window, "documentViewLocalEndpoint", localEndpoint);
            Reflect.set(window, "documentViewSource", source);
            if (settings.pausePaint) window.requestAnimationFrame = () => 0;
          })()`);
          // Only the controlled React parent is served by the fixture; fixed
          // Document bytes/security headers stay the actual authenticated service.
          // Serve even the inert parent directly: neither navigation nor its
          // initial source needs the browser automation route/binding scheduler.
          try {
            if (settings.pollingProbe) await page.clock.install();
            // Admit the inert shell and actual host initialization separately.
            // The module is async so it cannot delay DOMContentLoaded. The
            // original ready and author receipt waits still apply.
            const parent = await page.goto(f.origin + fixture, {
              waitUntil: "domcontentloaded",
            });
            assert.ok(parent?.ok(), "nonce-scoped document fixture parent");
            mark("parent-shell-loaded");
            try {
              // Renderer setup includes parsing development React and the
              // StrictMode host mount. Its independent 15s budget does not
              // change the 5s protocol/author deadlines below. Observe the
              // last byte of the actual script rather than just its headers.
              const script = page.waitForEvent("requestfinished", {
                predicate: (request) => request.url() === f.origin + fixture + "/host.js",
                timeout: 15_000,
              });
              releaseHostScript();
              const loaded = await (await script).response();
              assert.ok(loaded?.ok(), "the actual bundled JS must be served");
              mark("host-script-received");
              let hostDeadline: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  hostMount,
                  new Promise<never>((_, reject) => {
                    hostDeadline = setTimeout(() =>
                      reject(new Error("Actual React host did not mount within 15000ms")),
                    15_000);
                  }),
                ]);
              } finally {
                clearTimeout(hostDeadline);
              }
              mark("parent-fixture-ready");
              await work(page, source, resourceRequests);
            } catch (error) {
              console.error("Actual document mount stages", mountTimings);
              console.error("Actual document component port timings", {
                completed: portTimings,
                active: [...activePorts.values()].map(
                  ({ method, started }) => ({
                    method,
                    elapsedMs: Math.round(performance.now() - started),
                  }),
                ),
              });
              if (backend === "postgres")
                console.error(
                  "Actual document component PostgreSQL wait states",
                  await f.q
                    .all(
                      "SELECT state,wait_event_type,wait_event,ROUND(EXTRACT(EPOCH FROM(clock_timestamp()-query_start))*1000) AS running_ms FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND state<>'idle' AND pid<>pg_backend_pid() ORDER BY query_start LIMIT 16",
                    )
                    .catch(() => ({ unavailable: true })),
                );
              console.error(
                "Actual document component browser report",
                JSON.stringify(await report(page).catch(() => null)),
              );
              console.error(
                "Actual document component frames",
                page.frames().map((frame) => frame.url()),
              );
              for (const outer of page.mainFrame().childFrames())
                for (const guest of outer.childFrames()) {
                  console.error(
                    "Actual document component author result",
                    await guest.evaluate(() => ({
                      connected: Reflect.get(window, "documentViewAuthor")
                        ?.connected,
                      birth: Reflect.get(window, "documentViewAuthor")?.birth,
                      outcomes: Reflect.get(window, "documentViewAuthor")
                        ?.outcomes,
                      context: (() => {
                        try {
                          return Reflect.get(
                            window,
                            "documentViewAuthor",
                          )?.context();
                        } catch (error) {
                          return {
                            error: Object.getOwnPropertyDescriptor(
                              error,
                              "code",
                            )?.value,
                          };
                        }
                      })(),
                    })),
                  );
                }
              throw error;
            }
            assert.deepEqual((await report(page)).records, {
              draft: "原草稿 😀",
              preferences: "原应用现场",
            });
            assert.deepEqual(errors, []);
            assert.equal(authorReceipts.pending.size, 0);
          } finally {
            releaseHostScript();
            for (const controller of pending) controller.abort();
            authorObservationReceipts.delete(page);
            await context.close();
            t.diagnostic(
              JSON.stringify({ backend, documentViewPortTimings: portTimings }),
            );
          }
        },
        { html },
      );
    }
    for (const backend of ["postgres", "sqlite"] as const)
      await t.test(
        `${backend}: initial child mount waits for actual parent layout publication; own save CAS2 remains warm`,
        async () => {
          await run(backend, async (page, source) => {
            const guest = await connected(page);
            const original = await guest.evaluate(() =>
              Reflect.get(window, "documentViewAuthor").context(),
            );
            assert.deepEqual(original.authority, source.authority);
            assert.equal(original.view.id, source.view.id);
            assert.equal(
              original.view.bindingRevision,
              source.binding.revision,
            );
            // Existing real canvas CSS, not new presentation rules. A single
            // canonical Host/pane wrapper must retain the old definite height.
            await page.addStyleTag({
              content:
                readFileSync("apps/web/src/styles/tokens.css", "utf8") +
                "\n" +
                readFileSync("apps/web/src/styles/views.css", "utf8") +
                "\n" +
                readFileSync("apps/web/src/styles/markdown.css", "utf8") +
                "\n" +
                readFileSync("apps/web/src/styles/shell.css", "utf8"),
            });
            const geometry = await page.evaluate(() => {
              const canvas = document
                .querySelector(".application-canvas")!
                .getBoundingClientRect();
              const frame = document
                .querySelector(".cognitive-document-container>iframe")!
                .getBoundingClientRect();
              return {
                canvasHeight: canvas.height,
                frameHeight: frame.height,
                frameWidth: frame.width,
              };
            });
            assert.ok(geometry.canvasHeight >= 500);
            assert.ok(
              Math.abs(geometry.frameHeight - geometry.canvasHeight) <= 1,
            );
            assert.ok(geometry.frameWidth >= 950);
            assert.ok(
              (await report(page)).guards.every(
                (guard: any) => guard.published === guard.captured,
              ),
            );
            await action(page, "captureFrame");
            const beforeSave = (await report(page)).calls.length;
            await Promise.all([
              authorPhase(page, "saved"),
              guest.evaluate(() =>
                Reflect.get(window, "documentViewAuthor").save(),
              ),
            ]);
            assert.deepEqual(
              (await report(page)).calls.slice(beforeSave).map((call: any) => [
                call.method, call.parameters.expectedViewRevision,
              ]),
              [
                ["cognitive-app-views.read-ui", 1],
                ["cognitive-app-views.save", 1],
                ["cognitive-app-views.read-ui", 2],
              ],
              "the real document saves exactly once between the two native authority checks",
            );
            assert.deepEqual(
              await guest.evaluate(
                () => Reflect.get(window, "documentViewAuthor").outcomes.save,
              ),
              {
                ok: true,
                value: { revision: 2, state: { view: "warm-original" } },
              },
            );
            await action(page, "presentation", light);
            await authorPhase(page, "context", "coral");
            assert.equal((await report(page)).sameFrame, true);
            assert.equal(
              await guest.evaluate(
                () =>
                  Reflect.get(window, "documentViewAuthor").context().view
                    .revision,
              ),
              2,
            );
            await action(page, "rerender");
            assert.equal((await report(page)).sameFrame, true);
            assert.equal((await report(page)).actions.close, 0);
            assert.equal((await report(page)).status, null);
            const owner = await action(page, "replaceSource");
            assert.equal(owner, "owner-2");
            const evaluate = page.evaluate;
            let releaseLegacyArm!: () => void;
            const heldLegacyArm = new Promise<void>(
              (resolve) => (releaseLegacyArm = resolve),
            );
            Reflect.set(page, "evaluate", async (...args: unknown[]) => {
              const value = args[1];
              if (
                value &&
                typeof value === "object" &&
                Reflect.get(value, "phase") === "connected"
              )
                await heldLegacyArm;
              return Reflect.apply(evaluate, page, args);
            });
            let nextGuest: Frame;
            try {
              // The real replacement must not need a new automation command
              // to arm its observer. Do not delay its actual HTTP/SDK/SQL path.
              nextGuest = await connected(page, owner);
              t.diagnostic(
                JSON.stringify({
                  backend,
                  replacementOwner: owner,
                  legacyObservationArmHeld: true,
                  wallDeadlineMs: 5_000,
                }),
              );
            } finally {
              Reflect.set(page, "evaluate", evaluate);
              releaseLegacyArm();
            }
            assert.equal((await report(page)).sameFrame, false);
            assert.equal(
              await nextGuest.evaluate(
                () =>
                  Reflect.get(window, "documentViewAuthor").context().view
                    .revision,
              ),
              2,
            );
            assert.equal((await report(page)).actions.close, 0);
          });
        },
      );
    await t.test(
      "real saved acknowledgment bypasses held automation calls and observation replies within the same 5s wall deadline",
      async () => {
        await run("sqlite", async (page) => {
          const guest = await connected(page);
          let parked = false;
          let responseReturned = false;
          let legacyCalls = 0;
          let releaseReply!: () => void;
          const heldReply = new Promise<void>((resolve) => {
            releaseReply = resolve;
          });
          // This real evaluation asks the renderer to publish a diagnostic
          // snapshot but deliberately holds its reply. Neither the browser
          // operation nor the receipt witness may need that reply.
          await page.exposeFunction("documentViewHoldReadReply", async () => {
            parked = true;
            await heldReply;
          });
          await page.exposeFunction("documentViewHoldLegacyPort", async () => {
            legacyCalls++;
            await heldReply;
          });
          await page.evaluate(() => {
            // Park the old test-only Playwright service bridge, if installed.
            // An actual service read or save must reach the Local port without
            // this unrelated automation exchange or the parked snapshot below.
            const legacy = Reflect.get(window, "documentViewCall");
            Reflect.set(
              window,
              "documentViewCall",
              async (...args: unknown[]) => {
                await Reflect.get(window, "documentViewHoldLegacyPort")();
                if (typeof legacy !== "function")
                  throw new Error("Retired test port");
                return Reflect.apply(legacy, window, args);
              },
            );
          });
          const observation = page
            .evaluate(async () => {
              const snapshot = window.documentViewFixture.report();
              await Reflect.get(window, "documentViewHoldReadReply")();
              return snapshot;
            })
            .then(() => (responseReturned = true));
          void observation.catch(() => undefined);
          try {
            await expect.poll(() => parked, { timeout: 5_000 }).toBe(true);
            const saved = authorPhase(page, "saved");
            const [{ elapsed: acknowledgmentMs }] = await Promise.all([
              saved,
              guest.evaluate(() =>
                Reflect.get(window, "documentViewAuthor").save(),
              ),
            ]);
            assert.ok(acknowledgmentMs <= 5_000);
            assert.equal(legacyCalls, 0);
            assert.equal(
              responseReturned,
              false,
              "accepted native event must precede the held evaluation reply",
            );
            assert.deepEqual(
              await guest.evaluate(
                () => Reflect.get(window, "documentViewAuthor").outcomes.save,
              ),
              {
                ok: true,
                value: { revision: 2, state: { view: "warm-original" } },
              },
            );
            t.diagnostic(
              JSON.stringify({
                acknowledgmentMs,
                wallDeadlineMs: 5_000,
                evaluationReplyHeld: true,
                legacyAutomationCalls: legacyCalls,
              }),
            );
          } finally {
            releaseReply();
            await observation;
          }
        });
      },
    );
    await t.test(
      "real protocol completion remains observable without paint; the old rAF waiter misses the delivered acknowledgment",
      async () => {
        await run(
          "sqlite",
          async (page) => {
            await heldAuthorization(page);
            assert.deepEqual((await report(page)).authorEvents, []);
            // Reproduce the former observation bug against the same native
            // Document/SDK/SQL transaction, rather than mocking its result.
            const paintWait = page
              .waitForFunction(() => {
                Reflect.set(window, "documentViewPaintWaitStarted", true);
                return Reflect.get(window, "documentViewFixture")
                  .report()
                  .authorEvents.some(
                    (item: any) => item.event.phase === "connected",
                  );
              })
              .then(
                () => "unexpected success",
                (error: Error) => error.name,
              );
            await page.waitForFunction(
              () => Reflect.get(window, "documentViewPaintWaitStarted"),
              undefined,
              protocolObservation,
            );
            const actualConnection = connected(page);
            await action(page, "release");
            const guest = await actualConnection;
            await guest.evaluate(() =>
              Reflect.get(window, "documentViewAuthor").save(),
            );
            await authorPhase(page, "saved");
            assert.deepEqual(
              await guest.evaluate(
                () => Reflect.get(window, "documentViewAuthor").outcomes.save,
              ),
              {
                ok: true,
                value: { revision: 2, state: { view: "warm-original" } },
              },
            );
            assert.equal(await paintWait, "TimeoutError");
          },
          { holdAuthorize: true, pausePaint: true },
        );
      },
    );
    await t.test(
      "real saved acknowledgment is observed without browser timer polling under the same wall deadline",
      async () => {
        await run(
          "postgres",
          async (page) => {
            const guest = await connected(page);
            let armed!: () => void;
            const intervalArmed = new Promise<void>((resolve) => {
              armed = resolve;
            });
            await page.exposeFunction("documentViewIntervalArmed", () =>
              armed(),
            );
            await page.evaluate(() => {
              // Clock's pinned native builtins are also used by Playwright's
              // interval observer. Starve only its exact 25ms polling timer;
              // real browser work, MessagePorts, SDK and SQL keep running.
              const clock = Reflect.get(window, "__pwClock");
              if (!clock?.builtins?.setTimeout)
                throw new Error("Native polling probe is unavailable");
              const native = clock.builtins.setTimeout;
              Reflect.set(window, "documentViewBlockedPolls", 0);
              clock.builtins.setTimeout = (
                callback: (...args: any[]) => void,
                delay: number,
                ...args: any[]
              ) => {
                if (delay === 25) {
                  Reflect.set(
                    window,
                    "documentViewBlockedPolls",
                    Reflect.get(window, "documentViewBlockedPolls") + 1,
                  );
                  return -1;
                }
                return native(callback, delay, ...args);
              };
            });
            const intervalWait = page
              .waitForFunction(
                () => {
                  if (!Reflect.get(window, "documentViewIntervalWaitStarted")) {
                    Reflect.set(
                      window,
                      "documentViewIntervalWaitStarted",
                      true,
                    );
                    void Reflect.get(window, "documentViewIntervalArmed")();
                  }
                  const state = Reflect.get(
                    window,
                    "documentViewFixture",
                  ).report();
                  const frame = state.frames[0];
                  return (
                    frame?.className === "cognitive-application-frame" &&
                    state.authorEvents.some(
                      (item: any) =>
                        item.proof ===
                          new URL(frame.src).searchParams.get(
                            "documentProof",
                          ) && item.event.phase === "saved",
                    )
                  );
                },
                undefined,
                protocolObservation,
              )
              .then(
                () => "unexpected success",
                (error: Error) => error.name,
              );
            let armTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                intervalArmed,
                new Promise<never>((_resolve, reject) => {
                  armTimer = setTimeout(
                    () =>
                      reject(
                        new Error(
                          "Native polling probe did not arm within 5000ms",
                        ),
                      ),
                    5_000,
                  );
                }),
              ]);
            } finally {
              clearTimeout(armTimer);
            }
            assert.ok(
              (await page.evaluate(() =>
                Reflect.get(window, "documentViewBlockedPolls"),
              )) >= 1,
            );
            const actualSaved = authorPhase(page, "saved");
            await guest.evaluate(() =>
              Reflect.get(window, "documentViewAuthor").save(),
            );
            const { elapsed: acknowledgmentMs } = await actualSaved;
            assert.deepEqual(
              await guest.evaluate(
                () => Reflect.get(window, "documentViewAuthor").outcomes.save,
              ),
              {
                ok: true,
                value: { revision: 2, state: { view: "warm-original" } },
              },
            );
            assert.equal(await intervalWait, "TimeoutError");
            t.diagnostic(
              JSON.stringify({
                acknowledgmentMs,
                wallDeadlineMs: 5_000,
                oldIntervalObserver: "TimeoutError",
              }),
            );
          },
          { pollingProbe: true },
        );
      },
    );
    await t.test(
      "external owner invalidation is synchronous on committed layout; replacing callbacks cannot resurrect captured lease",
      async () => {
        await run("sqlite", async (page) => {
          await connected(page);
          assert.equal(await action(page, "invalidate", true), 0);
          await page.waitForSelector("[role=alert]");
          await action(page, "rerender");
          assert.equal((await report(page)).frames.length, 0);
          assert.equal((await report(page)).actions.close, 0);
          await page.getByRole("button", { name: "重试", exact: true }).click();
          await page.getByRole("button", { name: "返回", exact: true }).click();
          assert.deepEqual((await report(page)).actions, {
            retry: 1,
            close: 1,
            abort: 0,
          });
        });
      },
    );
    await t.test(
      "initial owner denial never appends or requests an executable document",
      async () => {
        await run(
          "sqlite",
          async (page, _source, resourceRequests) => {
            await page.waitForSelector("[role=alert]");
            assert.equal((await report(page)).frames.length, 0);
            assert.equal(page.mainFrame().childFrames().length, 0);
            assert.deepEqual((await report(page)).calls, []);
            assert.deepEqual(resourceRequests, []);
          },
          { initiallyValid: false },
        );
      },
    );
    await t.test(
      "layout cleanup aborts held authorization; late ready cannot reinstall the retired Document",
      async () => {
        await run(
          "sqlite",
          async (page) => {
            await heldAuthorization(page);
            assert.equal(await action(page, "unmount"), 0);
            await action(page, "release");
            await page.waitForFunction(
              () =>
                Reflect.get(window, "documentViewFixture")
                  .report()
                  .calls.every((call: any) => call.done),
              undefined,
              protocolObservation,
            );
            const r = await report(page);
            assert.equal(r.frames.length, 0);
            assert.ok(r.calls.some((call: any) => call.aborted));
            assert.equal(r.actions.close, 0);
            assert.equal(r.status, null);
          },
          { holdAuthorize: true },
        );
      },
    );
    await t.test(
      "absent/closed/unbound/error remain honest non-executing status; retry and return are Human actions only",
      async () => {
        await run("sqlite", async (page) => {
          await connected(page);
          for (const status of [
            "absent",
            "closed",
            "unbound",
            "error",
          ] as const) {
            await action(page, "status", status);
            assert.equal((await report(page)).frames.length, 0);
            assert.equal(
              (await report(page)).status,
              "真实窗口当前为 " + status,
            );
          }
          assert.equal((await report(page)).actions.close, 0);
        });
      },
    );
  },
);
