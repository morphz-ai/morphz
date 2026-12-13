// macOS only. Use a fresh OS home, browser user data, files and isolated Runtime.
import { chromium, expect } from "@playwright/test";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
} from "node:fs";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
if (process.platform !== "darwin") throw new Error("macOS browser test");
const path = resolve("dist/browser-extension-qa");

export async function verifyBrowserPairing(fixture, targetId, state) {
  const advertised = () =>
    fixture.sql(
      "SELECT capabilities_json FROM execution_targets WHERE id=? LIMIT 1",
      targetId,
    )[0]?.capabilities_json;
  if (state === "registered") {
    await expect.poll(advertised, { timeout: 12000 }).toBeTruthy();
    assert.ok(!advertised().includes("browser_use"));
  } else {
    assert.equal(state, "paired");
    await expect.poll(advertised, { timeout: 35000 }).toContain("browser_use");
  }
  return advertised;
}

export async function launchTestMac(
  engine,
  { computerEdge, chromiumPath } = {},
) {
  const binary = resolve(
    computerEdge ??
      process.env.MORPHZ_APP_EDGE_BINARY ??
      "../target/debug/morphz-edge",
  );
  const root = mkdtempSync("/tmp/morphz-b-");
  const browserHome = join(root, "ipc"),
    userData = join(root, "browser");
  const env = { ...process.env, HOME: root, MORPHZ_BROWSER_HOME: browserHome };
  const cli = (...args) =>
    execFileSync(binary, ["browser", ...args], {
      encoding: "utf8",
      env,
    }).trim();

  let edge,
    context,
    diagnostic = "";
  async function disconnect() {
    if (edge && edge.exitCode === null && edge.signalCode === null) {
      const done = once(edge, "exit");
      edge.kill("SIGTERM");
      await done;
    }
  }
  async function close() {
    try {
      await disconnect();
    } finally {
      try {
        await context?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
  try {
    const code = cli("pair").split("\n").pop();
    assert.equal(code.length, 32);
    const manifest = "NativeMessagingHosts/ai.morphz.browser.json";
    const base = join(root, "Library/Application Support");
    const installed = join(base, "Google/Chrome", manifest);
    assert.equal(JSON.parse(readFileSync(installed)).path, binary);
    // Chromium distributions resolve the per-user manifest under their own user-data path.
    for (const p of [
      userData,
      join(base, "Chromium"),
      join(base, "Google/Chrome for Testing"),
    ]) {
      mkdirSync(join(p, "NativeMessagingHosts"), { recursive: true });
      copyFileSync(installed, join(p, manifest));
    }
    context = await chromium.launchPersistentContext(userData, {
      ...(chromiumPath
        ? { executablePath: chromiumPath }
        : { channel: engine }),
      headless: true,
      env,
      acceptDownloads: true,
      args: [
        "--disable-extensions-except=" + path,
        "--load-extension=" + path,
        "--use-mock-keychain",
        "--no-default-browser-check",
      ],
      viewport: { width: 720, height: 680 },
    });
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: 12000 }));
    const popup = context.pages()[0] ?? (await context.newPage());
    await popup.goto(new URL("popup.html", worker.url()).href);
    const capture = async (name) => {
      if (process.env.MZ_EVIDENCE)
        await popup.locator("body").screenshot({
          path: join(
            process.env.MZ_EVIDENCE,
            "pair-" + engine + "-" + name + ".png",
          ),
        });
    };

    const status = () => JSON.parse(cli("status"));
    async function pair(
      fixture,
      targetId,
      targetName,
      confirm = verifyBrowserPairing,
    ) {
      assert.match(targetId, /^[a-z0-9-]+$/);
      let advertised;
      const remote = !!fixture;
      if (remote) {
        const { server: origin, code: ticket } =
          await fixture.createTemporaryEdgePairing();
        const workspace = join(root, "workspace");
        mkdirSync(workspace);
        const options = {
          cwd: workspace,
          env: {
            ...env,
            MORPHZ_HOME: join(root, "edge"),
            ...(computerEdge ? { HOME: process.env.HOME } : {}),
          },
        };
        const args = [
          "--workspace",
          workspace,
          "--credential-file",
          join(root, "edge.json"),
          "--no-auto-update",
        ];
        execFileSync(
          binary,
          [
            "pair",
            ...args,
            "--server-url",
            origin,
            "--pairing-code",
            ticket,
            "--node-name",
            targetName,
          ],
          options,
        );
        edge = spawn(
          binary,
          [
            "run",
            ...args,
            "--workers",
            "2",
            "--target-name",
            targetName,
            "--target-id",
            targetId,
          ],
          { ...options, stdio: ["ignore", "ignore", "pipe"] },
        );
        edge.stderr.on("data", (d) => {
          diagnostic = (diagnostic + String(d)).slice(-730);
        });
        await confirm(fixture, targetId, "registered");
        console.log("PASS", engine, "Edge connected before browser pairing");
      }
      await popup.locator("summary").click();
      await capture("entry");
      await popup.locator("#code").fill(code);
      await popup.locator("form button").click();
      await expect
        .poll(async () => popup.locator("summary").textContent(), {
          timeout: 6000,
        })
        .toContain("管理 Mac 配对")
        .catch(async (err) => {
          console.log(
            "pair error",
            await popup.locator("output").textContent(),
          );
          throw err;
        });

      assert.equal(status().connected, true);
      await expect.poll(() => status().connected, { timeout: 1600 }).toBe(true);
      await capture("active");
      console.log("PASS", engine, "native messaging proof and socket");
      if (remote) {
        advertised = await confirm(fixture, targetId, "paired");
        console.log("PASS", engine, "live Edge capability added");
      }

      return advertised;
    }
    return {
      root,
      browserHome,
      context,
      popup,
      worker,
      pair,
      status,
      diagnostic: () => diagnostic,
      disconnect,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openTestAssignment(
  fixture,
  target,
  index,
  tool = "browser_use",
) {
  const marker = "MZ_FLEET_" + index;
  const projectId = randomUUID(),
    conversationId = "conversation_" + randomUUID().replaceAll("-", ""),
    inputId = randomUUID();
  const send = (method, payload) =>
    fixture.client.call(method, payload, fixture.options);
  await send("projects.create", {
    commandId: randomUUID(),
    projectId,
    title: "工作台 " + index,
  });
  const common = {
    type: "record-input",
    projectId,
    conversationId,
    targetActantId: "morphz-agent",
    executionTargetId: target,
    artifactId: null,
    artifactRevision: null,
    selection: "",
  };
  const warmup = "MZ_WARM_" + index;
  await send("platform.message", {
    commandId: randomUUID(),
    operation: { ...common, body: warmup, newConversation: { title: warmup } },
  });
  await fixture.waitRequest(warmup);
  const [session] = fixture.sql(
    "SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1",
  );
  assert.ok((await fixture.setSessionPermission(session.id, "full_access")).ok);
  const since = fixture.requests.length;
  fixture.hold(marker);
  await send("platform.message", {
    commandId: inputId,
    operation: { ...common, body: marker, dispatchMode: "parallel" },
  });
  const pending = await fixture.waitRequest(marker, since);
  assert.ok(
    JSON.stringify(pending.tools).includes(tool),
    "Execution node missing " + tool,
  );

  return { marker, projectId, conversationId, inputId, send, pending };
}
