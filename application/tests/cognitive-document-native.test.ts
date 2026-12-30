import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  _electron,
  expect,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { nativeTestEnvironment } from "./fixtures/native-test-environment.js";
import { openWorkspaceDesk } from "./interaction-helpers.js";
import {
  cognitiveAppDocumentResourcePath,
  cognitiveAppDocumentResourceMime,
} from "../packages/core/src/cognitive-app-document-resource.js";
import { applicationViewPermissions } from "../packages/core/src/resource-policy.js";
import {
  cognitiveDocumentBootstrapProtocol,
  cognitiveDocumentBootstrapPolicy,
  createCognitiveDocumentBootstrap,
} from "../packages/application/src/cognitive-document-bootstrap.js";

async function waitForNativeDocumentPort(
  owner: Page,
  expected: "delivered-init" | "init-credit",
  timeout = 10000,
) {
  // Native MessagePort delivery is not a visual condition. Electron may stop
  // producing animation frames while the original Document/port remains live.
  try {
    await expect
      .poll(
        () =>
          owner.evaluate((expected) => {
            const report = Reflect.get(window, "nativeDocumentHost").report();
            return expected === "delivered-init"
              ? report.wires.some(
                  (packet: { type?: string; kind?: string }) =>
                    packet.type === "delivered" && packet.kind === "init",
                )
              : report.credits.length === 1;
          }, expected),
        { timeout, intervals: [25, 50, 100] },
      )
      .toBe(true);
  } catch (error) {
    console.error(
      "[native document port observation]",
      JSON.stringify({
        expected,
        report: await owner
          .evaluate(() => Reflect.get(window, "nativeDocumentHost")?.report())
          .catch(() => "owner unavailable"),
      }),
    );
    throw error;
  }
}

test(
  "ACTUAL isolated Electron MessagePort delivery is observable without animation frames; the old RAF waiter only observes after its held frame is released",
  { timeout: 60000 },
  async (t) => {
    const profile = await mkdtemp(
      resolve(tmpdir(), "morphz-native-port-observation-"),
    );
    let electron: ElectronApplication | undefined;
    t.after(async () => {
      try {
        await electron?.close();
      } finally {
        await rm(profile, { recursive: true, force: true });
      }
    });
    electron = await _electron.launch({
      args: [resolve("tests/fixtures/native-port-observation-entry.cjs")],
      env: {
        ...nativeTestEnvironment(),
        MORPHZ_NATIVE_PORT_OBSERVATION_PROFILE: profile,
      },
      // Same cold Electron launch budget as the production-scheme case below.
      // Port delivery and the held-frame counterexample keep their own 10s.
      timeout: 30000,
    });
    const owner = await electron.firstWindow();
    await expect
      .poll(() =>
        owner.evaluate(
          () => typeof Reflect.get(window, "nativePortObservationControl"),
        ),
      )
      .toBe("object");
    let oldSettled = false;
    let oldFailure: unknown;
    const oldWaiter = owner
      .waitForFunction(
        () => {
          Reflect.get(window, "nativePortObservationControl").oldCheck();
          return Reflect.get(window, "nativeDocumentHost")
            .report()
            .wires.some(
              (packet: { type?: string; kind?: string }) =>
                packet.type === "delivered" && packet.kind === "init",
            );
        },
        undefined,
        { timeout: 10000 },
      )
      .then(
        async (handle) => {
          oldSettled = true;
          await handle.dispose();
        },
        (error: unknown) => {
          oldSettled = true;
          oldFailure = error;
        },
      );
    await expect
      .poll(() =>
        owner.evaluate(
          () =>
            Reflect.get(window, "nativePortObservationControl").observation()
              .oldChecks,
        ),
      )
      .toBe(1);
    const delivered = waitForNativeDocumentPort(owner, "delivered-init");
    const credited = waitForNativeDocumentPort(owner, "init-credit");
    // Both new observers must first see the genuinely undelivered state.
    await expect
      .poll(() =>
        owner.evaluate(() => {
          const observation = Reflect.get(
            window,
            "nativePortObservationControl",
          ).observation();
          return (
            observation.deliveredStateReads >= 2 &&
            observation.creditStateReads >= 1
          );
        }),
      )
      .toBe(true);
    await owner.evaluate(() =>
      Reflect.get(window, "nativePortObservationControl").send(),
    );
    await Promise.all([delivered, credited]);
    const withoutFrames = await owner.evaluate(() =>
      Reflect.get(window, "nativePortObservationControl").observation(),
    );
    assert.equal(withoutFrames.executedFrames, 0);
    assert.equal(withoutFrames.oldChecks, 1);
    assert.equal(withoutFrames.delivered, 1);
    assert.equal(withoutFrames.credited, 1);
    assert.ok(withoutFrames.pendingFrames >= 1);
    assert.equal(oldSettled, false);
    await owner.evaluate(() =>
      Reflect.get(window, "nativePortObservationControl").releaseFrames(),
    );
    await oldWaiter;
    assert.equal(oldFailure, undefined);
    assert.equal(oldSettled, true);
    const afterRelease = await owner.evaluate(() =>
      Reflect.get(window, "nativePortObservationControl").observation(),
    );
    assert.equal(afterRelease.oldChecks, 2);
    assert.ok(afterRelease.executedFrames >= 1);
    console.log(
      "Actual isolated native nonvisual observation witness: " +
        JSON.stringify({ withoutFrames, afterRelease }),
    );
  },
);

test(
  "ACTUAL isolated Electron production scheme/adapter and native Document origins; controlled typed document port/Host, not SQL, production SDK or original user window",
  { timeout: 120000 },
  async (t) => {
    const fixture = await mkdtemp(
      resolve(tmpdir(), "morphz-embedded-electron-"),
    );
    const isolated = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(?:MORPHZ_|MORPHZWORK_|DOUBAO_|OPENAI_|ANTHROPIC_|AZURE_)/.test(
            key,
          ),
      ),
    );
    delete isolated.ELECTRON_RUN_AS_NODE;
    let electron: ElectronApplication | undefined;
    t.after(async () => {
      try {
        if (electron) {
          try {
            await electron.evaluate(() =>
              Reflect.get(
                globalThis,
                "__cognitiveDocumentNativeFixture",
              )?.retire(),
            );
          } finally {
            await electron.close();
          }
        }
      } finally {
        await rm(fixture, { recursive: true, force: true });
      }
    });
    electron = await _electron.launch({
      args: [resolve("tests/fixtures/cognitive-document-native-entry.cjs")],
      env: {
        ...isolated,
        MORPHZ_APP_EMBEDDED_FIXTURE: fixture,
        MORPHZ_APP_ENV_FILE: "",
      },
      timeout: 30000,
    });
    const nativeProcess = electron.process();
    let startupStderr = "";
    nativeProcess.stderr?.on("data", (chunk: Buffer) => {
      startupStderr = (startupStderr + chunk.toString("utf8")).slice(-4000);
    });
    // The real main may first create an inert hidden legacy-preference reader.
    // It is not the owning window and closes normally after the read attempt.
    try {
      await expect
        .poll(
          () =>
            electron!.windows().some((page) => page.url() === "morphz://app/"),
          { timeout: 30000 },
        )
        .toBe(true);
    } catch (error) {
      console.error(
        "[native document startup]",
        JSON.stringify({
          windows: electron.windows().map((page) => page.url()),
          connectionReady: await electron
            .evaluate(() =>
              Reflect.get(
                globalThis,
                "__cognitiveDocumentNativeFixture",
              )?.ready(),
            )
            .catch(() => "main process unavailable"),
          exitCode: nativeProcess.exitCode,
          signalCode: nativeProcess.signalCode,
          stderr: startupStderr,
        }),
      );
      throw error;
    }
    const owner = electron
      .windows()
      .find((page) => page.url() === "morphz://app/")!;
    await owner.locator(".app").waitFor({ state: "visible", timeout: 20_000 });
    await openWorkspaceDesk(owner);
    await owner.getByRole("region", { name: "认知应用工作空间" }).waitFor();
    assert.equal(
      await electron.evaluate(
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().filter(
            (window) => window.webContents.getURL() === "morphz://app/",
          ).length,
      ),
      1,
      "the actual production main owns exactly one native application window",
    );
    assert.equal(
      await owner.evaluate(() => typeof Reflect.get(window, "require")),
      "undefined",
    );
    assert.equal(await owner.evaluate(() => isSecureContext), true);
    const errors: string[] = [];
    owner.on("pageerror", (error) => errors.push(error.message));
    const proof = "native_document_proof_01234567890123456789";
    const author = `\uFEFF<!doctype html><html><head><meta charset="utf-8"></head><body><p id="native-original">原生作者原文 😀</p><script>
  const facade = window.__morphzCognitiveDocument();
  let secondClaimDenied = false;
  try { window.__morphzCognitiveDocument(); } catch { secondClaimDenied = true; }
  const inspection = {
    type: "author-inspection",
    node: typeof require,
    bridge: typeof window.morphzDesktop,
    parentDOM: (() => { try { return !!parent.document; } catch { return false; } })(),
    ownerDOM: (() => { try { return !!top.document; } catch { return false; } })(),
    secondClaimDenied,
    facadeKeys: Object.keys(facade),
    original: document.getElementById("native-original").textContent,
  };
  facade.subscribe((text) => {
    const packet = JSON.parse(text);
    facade.send(JSON.stringify({type: "delivered", kind: packet.kind, marker: packet.marker}));
  });
  facade.send(JSON.stringify(inspection));
  top.postMessage({nativeAuthorOriginProbe: true}, "*");
  const forged = new MessageChannel();
  top.postMessage({protocol: ${JSON.stringify(cognitiveDocumentBootstrapProtocol)}, proof: ${JSON.stringify(proof)}}, "*", [forged.port2]);
  </script></body></html>`;
    const expected = await createCognitiveDocumentBootstrap(author, proof);
    const metadata = await electron.evaluate(
      async (_, input) =>
        Reflect.get(globalThis, "__cognitiveDocumentNativeFixture").configure(
          input.author,
          input.proof,
        ),
      { author, proof },
    );
    assert.equal(
      metadata.protocol,
      cognitiveDocumentBootstrapProtocol,
      "compiled production builder must match current source protocol",
    );
    assert.equal(metadata.policy, cognitiveDocumentBootstrapPolicy);
    assert.equal(
      metadata.authorSha256,
      createHash("sha256")
        .update(new TextEncoder().encode(author))
        .digest("hex"),
    );
    const path = cognitiveAppDocumentResourcePath(metadata.request);
    const documents = await owner.evaluate(async (path) => {
      const results = [];
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(path, { method });
        results.push({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          bytes: [...new Uint8Array(await response.arrayBuffer())],
        });
      }
      return results;
    }, path);
    for (let index = 0; index < documents.length; index++) {
      const value = documents[index]!;
      assert.equal(value.status, 200);
      assert.equal(
        value.headers["content-type"],
        cognitiveAppDocumentResourceMime,
      );
      assert.equal(
        value.headers["content-length"],
        String(expected.bytes.byteLength),
      );
      assert.equal(
        value.headers["content-security-policy"],
        cognitiveDocumentBootstrapPolicy,
      );
      assert.equal(
        value.headers["permissions-policy"],
        applicationViewPermissions,
      );
      assert.equal(value.headers["cache-control"], "no-store");
      assert.equal(value.headers["x-content-type-options"], "nosniff");
      assert.deepEqual(
        new Uint8Array(value.bytes),
        index === 1 ? new Uint8Array() : expected.bytes,
      );
    }
    await owner.evaluate(
      ({ path, proof, protocol }) => {
        const carrier = document.createElement("iframe");
        carrier.id = "native-document-carrier";
        carrier.title = "隔离自动化文档机制验收";
        carrier.style.cssText =
          "position:fixed;left:320px;top:100px;width:780px;height:480px;border:0;z-index:100";
        const report = {
          accepted: [] as unknown[],
          rejected: [] as unknown[],
          authorOrigins: [] as unknown[],
          ready: 0,
          wires: [] as Record<string, unknown>[],
          credits: [] as number[],
          invalidPortPackets: [] as unknown[],
          timing: {
            mountedAt: performance.now(),
            acceptedAt: null as number | null,
            parserReadyAt: null as number | null,
            deliveredInitAt: null as number | null,
            initCreditAt: null as number | null,
            visibility: [
              { at: performance.now(), state: document.visibilityState },
            ],
          },
        };
        const visibilityObserver = {
          changed() {
            report.timing.visibility.push({
              at: performance.now(),
              state: document.visibilityState,
            });
          },
        };
        document.addEventListener(
          "visibilitychange",
          visibilityObserver.changed,
        );
        let peer: MessagePort | null = null;
        let received = 0;
        addEventListener("message", (event) => {
          if (event.data?.nativeAuthorOriginProbe) {
            const inner =
              carrier.contentWindow?.document.querySelector("iframe");
            report.authorOrigins.push({
              origin: event.origin,
              actualInnerSource: event.source === inner?.contentWindow,
            });
            return;
          }
          if (event.data?.protocol !== protocol) return;
          const packet = {
            origin: event.origin,
            actualCarrierSource: event.source === carrier.contentWindow,
            proof: event.data.proof,
            ports: event.ports.length,
          };
          if (
            event.origin !== "morphz://app" ||
            event.source !== carrier.contentWindow ||
            event.data.proof !== proof ||
            event.ports.length !== 1 ||
            peer
          ) {
            report.rejected.push(packet);
            for (const port of event.ports) port.close();
            return;
          }
          report.accepted.push(packet);
          report.timing.acceptedAt = performance.now();
          peer = event.ports[0]!;
          peer.onmessage = (event) => {
            const packet = event.data;
            if (
              packet?.kind === "parser-ready" &&
              Object.keys(packet).length === 1
            ) {
              report.ready++;
              report.timing.parserReadyAt = performance.now();
              peer!.postMessage({
                kind: "wire",
                text: JSON.stringify({
                  kind: "init",
                  marker: "native-original-owner",
                }),
              });
            } else if (
              packet?.kind === "wire" &&
              Object.keys(packet).length === 2 &&
              typeof packet.text === "string"
            ) {
              const wire = JSON.parse(packet.text);
              report.wires.push(wire);
              if (wire.type === "delivered" && wire.kind === "init")
                report.timing.deliveredInitAt = performance.now();
              peer!.postMessage({ kind: "credit", sequence: ++received });
            } else if (
              packet?.kind === "credit" &&
              Object.keys(packet).length === 2
            ) {
              report.credits.push(packet.sequence);
              if (packet.sequence === 1)
                report.timing.initCreditAt = performance.now();
            } else report.invalidPortPackets.push(packet);
          };
          peer.start();
        });
        Object.assign(window, {
          nativeDocumentHost: {
            report() {
              return structuredClone({
                ...report,
                observedAt: performance.now(),
              });
            },
            retire() {
              document.removeEventListener(
                "visibilitychange",
                visibilityObserver.changed,
              );
              peer?.close();
              carrier.remove();
            },
          },
        });
        carrier.src = path;
        document.body.append(carrier);
      },
      { path, proof, protocol: cognitiveDocumentBootstrapProtocol },
    );
    try {
      await waitForNativeDocumentPort(owner, "delivered-init");
    } catch (error) {
      console.error(
        "[native document handshake]",
        JSON.stringify({
          report: await owner
            .evaluate(() => Reflect.get(window, "nativeDocumentHost")?.report())
            .catch(() => "owner unavailable"),
          frames: owner.frames().map((frame) => frame.url()),
          pageErrors: errors,
          nativeWindows: await electron
            .evaluate(({ BrowserWindow }) =>
              BrowserWindow.getAllWindows().map((window) => ({
                url: window.webContents.getURL(),
                visible: window.isVisible(),
                minimized: window.isMinimized(),
                focused: window.isFocused(),
              })),
            )
            .catch(() => "main process unavailable"),
          exitCode: nativeProcess.exitCode,
          signalCode: nativeProcess.signalCode,
          stderr: startupStderr,
        }),
      );
      throw error;
    }
    const native = await owner.evaluate(() =>
      Reflect.get(window, "nativeDocumentHost").report(),
    );
    assert.deepEqual(native.accepted, [
      { origin: "morphz://app", actualCarrierSource: true, proof, ports: 1 },
    ]);
    assert.deepEqual(native.authorOrigins, [
      { origin: "null", actualInnerSource: true },
    ]);
    assert.equal(native.rejected.length, 1);
    assert.deepEqual(native.rejected[0], {
      origin: "null",
      actualCarrierSource: false,
      proof,
      ports: 1,
    });
    assert.equal(native.ready, 1);
    assert.deepEqual(native.invalidPortPackets, []);
    assert.deepEqual(
      native.wires.find(
        (value: { type?: string }) => value.type === "author-inspection",
      ),
      {
        type: "author-inspection",
        node: "undefined",
        bridge: "undefined",
        parentDOM: false,
        ownerDOM: false,
        secondClaimDenied: true,
        facadeKeys: ["check", "send", "subscribe", "dispose"],
        original: "原生作者原文 😀",
      },
    );
    assert.deepEqual(
      native.wires.find(
        (value: { type?: string }) => value.type === "delivered",
      ),
      { type: "delivered", kind: "init", marker: "native-original-owner" },
    );
    await waitForNativeDocumentPort(owner, "init-credit", 30000);
    assert.deepEqual(
      await owner.evaluate(
        () => Reflect.get(window, "nativeDocumentHost").report().credits,
      ),
      [1],
    );
    console.log(
      "Actual native frame URLs: " +
        JSON.stringify(owner.frames().map((frame) => frame.url())),
    );
    // Electron exposes this opaque OOPIF's URL as an empty string, not
    // about:srcdoc. Follow the real DOM frame hierarchy rather than assuming it.
    assert.equal(
      await owner
        .frameLocator("#native-document-carrier")
        .frameLocator("iframe")
        .locator("#native-original")
        .textContent(),
      "原生作者原文 😀",
    );
    const observed = await electron.evaluate(() =>
      Reflect.get(globalThis, "__cognitiveDocumentNativeFixture").report(),
    );
    assert.equal(observed.documentReads.length, 3);
    assert.ok(
      observed.documentReads.every(
        (value: { request: unknown; hasSignal: boolean }) =>
          JSON.stringify(value.request) === JSON.stringify(metadata.request) &&
          value.hasSignal,
      ),
    );
    assert.equal(observed.rawReads, 0);
    assert.equal(observed.legacyReads, 0);
    assert.equal(observed.forbiddenTcpAttempts, 0);
    assert.ok(observed.loopbackLocalApiListeners <= 1);
    const localApiPath = resolve(fixture, "data", "local-api.json");
    if (existsSync(localApiPath)) {
      const localApi = JSON.parse(await readFile(localApiPath, "utf8")) as {
        url: string;
      };
      assert.match(localApi.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const unauthorized = await fetch(`${localApi.url}/api/workspace`);
      assert.equal(unauthorized.status, 401);
    }
    assert.deepEqual(errors, []);
    console.log(
      "Actual isolated Electron native origin witness: " +
        JSON.stringify({
          accepted: native.accepted,
          authorOrigins: native.authorOrigins,
          rejected: native.rejected,
          ready: native.ready,
          credits: (
            await owner.evaluate(() =>
              Reflect.get(window, "nativeDocumentHost").report(),
            )
          ).credits,
          timing: (
            await owner.evaluate(() =>
              Reflect.get(window, "nativeDocumentHost").report(),
            )
          ).timing,
          loopbackLocalApiListeners: observed.loopbackLocalApiListeners,
          forbiddenTcpAttempts: observed.forbiddenTcpAttempts,
        }),
    );
    await owner.evaluate(() =>
      Reflect.get(window, "nativeDocumentHost").retire(),
    );
  },
);
