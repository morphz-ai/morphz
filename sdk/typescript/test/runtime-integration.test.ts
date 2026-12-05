import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MorphzClient } from "../src/index.ts";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const binaryPath =
  process.env.MORPHZ_TEST_BINARY ??
  join(repoRoot, "target", "release", "morphz");

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  if (!address || typeof address === "string") {
    throw new Error("Could not allocate ephemeral port");
  }
  return address.port;
}

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`WebSocket open timed out for ${url}`));
    }, 5_000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolvePromise(ws);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WebSocket handshake rejected"));
    });
  });
}

test(
  "TypeScript SDK connects and reconnects WebSocket via single-use tickets and routes ROM aliases to live /custom",
  { skip: !existsSync(binaryPath) },
  async () => {
    const workDir = mkdtempSync(join(tmpdir(), "morphz-ts-sdk-live-"));
    const port = await freePort();
    const token = "sdk-live-test-token";
    const child = spawn(
      binaryPath,
      ["serve", "--bind", `127.0.0.1:${port}`, "--cwd", workDir, "--log-level", "error"],
      {
        cwd: workDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          MORPHZ_HOME: join(workDir, "home"),
          MORPHZ_STORAGE_SQLITE_PATH: join(workDir, "runtime.sqlite"),
          MORPHZ_DASHBOARD_TOKEN: token,
        },
      },
    );
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 15_000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${baseUrl}/ready`);
          if (res.ok) {
            const body = (await res.json()) as { ready?: boolean };
            if (body.ready === true) {
              ready = true;
              break;
            }
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(ready, true, "Real Morphz Runtime must become ready via GET /ready");

      const client = new MorphzClient({ baseUrl, serviceToken: token });
      const principal = { id: "sdk-live-user", displayName: "SDK Live" };
      const ensured = await client.ensureAuthenticatedPrincipal(principal);
      const created = await client.createSession(principal, { title: "Live WS & Custom" });

      // 1. First WebSocket connection succeeds via single-use ticket.
      const wsUrl1 = await client.sessionWebSocketUrl(principal, created.id);
      assert.equal(new URL(wsUrl1).searchParams.has("token"), false);
      assert.equal(new URL(wsUrl1).searchParams.has("ticket"), true);
      const ws1 = await openWebSocket(wsUrl1);
      ws1.close();

      // 2. Reusing the exact same single-use ticket URL is rejected.
      await assert.rejects(() => openWebSocket(wsUrl1), /rejected/);

      // 3. Reconnecting mints a fresh single-use ticket and succeeds.
      const wsUrl2 = await client.sessionWebSocketUrl(principal, created.id);
      assert.notEqual(wsUrl1, wsUrl2);
      const ws2 = await openWebSocket(wsUrl2);
      ws2.close();

      // 4. Legacy ROM compatibility methods succeed against the live /custom routes.
      const put = await client.putAgentRomAsOperator({
        command_id: "rom-compat-1",
        expected_revision: 0,
        key: {
          agent_id: created.agent_id,
          namespace: "sdk.compat",
          principal_scope: ensured.principal_id,
        },
        schema_tag: "compat/v1",
        body_sexpr: '(compat (ok true))',
        enabled: true,
      });
      assert.equal(put.status, "committed");
      const got = await client.getAgentRomAsOperator({
        agent_id: created.agent_id,
        namespace: "sdk.compat",
        principal_scope: ensured.principal_id,
      });
      assert.equal(got.canonical_sexpr, '(compat (ok true))');
      const listed = await client.listAgentRomAsOperator(created.agent_id, ensured.principal_id);
      assert.equal(listed.entries.length, 1);
      assert.equal(listed.entries[0].key.namespace, "sdk.compat");
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolvePromise();
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
