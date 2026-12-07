import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { build } from "esbuild";
import { chromium, expect, type Page, type Frame } from "@playwright/test";
import { appContentSecurityPolicy } from "../packages/core/src/resource-policy.js";
import type { CognitiveAppViewUi } from "../packages/core/src/cognitive-app-view-api.js";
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
) {
  const started = performance.now();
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
                `Document author ${phase} acknowledgment missed 5000ms wall deadline (${owner}; received ${receipts.recent.map((item) => `${item.owner}:${item.phase}`).join(", ")})`,
              ),
            ),
          5_000,
        );
      }),
    ]);
    const elapsed = Math.max(0, receipt.observedAt - started);
    assert.ok(
      elapsed <= 5_000,
      "Actual protocol observation must meet the original 5s wall deadline",
    );
    return { receipt, elapsed };
  } finally {
    clearTimeout(timer);
    receipts.pending.delete(waiter);
  }
}
async function connected(page: Page, owner = "owner-1"): Promise<Frame> {
  const { receipt } = await authorPhase(page, "connected", undefined, owner);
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
      })
    ).outputFiles[0]!.text;
    const author = (
      await build({
        stdin: {
          contents: `import {connectMorphz} from './packages/cognitive-app-sdk/src/browser.ts';
  let client;const outcomes={};
  const notify=phase=>top.postMessage({kind:'document-view-author-observation',phase,birth:window.documentViewAuthor.birth,outcomes,context:client?.context},'*');
  window.documentViewAuthor={birth:crypto.randomUUID(),connected:false,outcomes,context(){return client.context},save(){client.saveState({expectedRevision:1,state:{view:'warm-original'}}).then(value=>{outcomes.save={ok:true,value};notify('saved');},error=>{outcomes.save={ok:false,code:error.code};notify('saved');})}};
  connectMorphz().then(value=>{client=value;window.documentViewAuthor.connected=true;client.onContextChange(()=>notify('context'));notify('connected');},error=>outcomes.connect={code:error.code});`,
          resolveDir: process.cwd(),
          loader: "ts",
        },
        bundle: true,
        platform: "browser",
        format: "iife",
        target: "es2023",
        write: false,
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
          const pending = new Map<string, AbortController>();
          const activePorts = new Map<
            string,
            { method: string; started: number }
          >();
          const portTimings: Array<{
            method: string;
            elapsedMs: number;
            completed: boolean;
          }> = [];
          const errors: string[] = [];
          const resourceRequests: string[] = [];
          page.on("request", (request) => {
            if (
              new URL(request.url()).pathname.startsWith(
                "/api/cognitive-app-document/",
              )
            )
              resourceRequests.push(request.url());
          });
          page.on("pageerror", (error) => errors.push(error.message));
          await page.exposeFunction("documentViewSource", () => source);
          await page.exposeFunction("documentViewAbort", (id: string) =>
            pending.get(id)?.abort(),
          );
          await page.exposeFunction(
            "documentViewCall",
            async (id: string, method: string, parameters: unknown) => {
              assert.ok(
                method === "cognitive-app-views.read-ui" ||
                  method === "cognitive-app-views.save",
                "No author business or close/launch may reach this test port",
              );
              const controller = new AbortController();
              pending.set(id, controller);
              const started = performance.now();
              activePorts.set(id, { method, started });
              let completed = false;
              try {
                const value = await f.local.call(method, parameters as never, {
                  signal: controller.signal,
                  identityGeneration: f.localCsrf,
                });
                completed = true;
                return value;
              } catch (error) {
                console.error(
                  "Actual document component Local port failure",
                  method,
                  parameters,
                  error,
                );
                throw error;
              } finally {
                portTimings.push({
                  method,
                  elapsedMs: Math.round(performance.now() - started),
                  completed,
                });
                activePorts.delete(id);
                pending.delete(id);
              }
            },
          );
          await page.addInitScript((settings) => {
            Reflect.set(window, "documentViewSettings", settings);
            if (settings.pausePaint) window.requestAnimationFrame = () => 0;
          }, settings);
          // Only the controlled React parent is served by the fixture; fixed
          // Document bytes/security headers remain the actual authenticated service.
          await page.route(f.origin + "/", (route) =>
            route.fulfill({
              contentType: "text/html",
              headers: { "Content-Security-Policy": appContentSecurityPolicy },
              body: '<!doctype html><div id="mount"></div><script type="module" src="/document-view-host.js"></script>',
            }),
          );
          await page.route(f.origin + "/document-view-host.js", (route) =>
            route.fulfill({ contentType: "text/javascript", body: host }),
          );
          try {
            if (settings.pollingProbe) await page.clock.install();
            await page.goto(f.origin + "/");
            await page.waitForFunction(
              () => Reflect.get(window, "documentViewFixture"),
              undefined,
              protocolObservation,
            );
            try {
              await work(page, source, resourceRequests);
            } catch (error) {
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
                JSON.stringify(await report(page)),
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
            for (const controller of pending.values()) controller.abort();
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
      "real saved acknowledgment bypasses a held observation evaluation reply within the same 5s wall deadline",
      async () => {
        await run("sqlite", async (page) => {
          const guest = await connected(page);
          let parked = false;
          let responseReturned = false;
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
            await page.waitForFunction(
              () =>
                Reflect.get(window, "documentViewFixture")
                  .report()
                  .calls.some((call: any) => !call.done),
              undefined,
              protocolObservation,
            );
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
            await page.waitForFunction(
              () =>
                Reflect.get(window, "documentViewFixture")
                  .report()
                  .calls.some((call: any) => !call.done),
              undefined,
              protocolObservation,
            );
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
