import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MorphzClient, MorphzHttpError } from "../src/index.ts";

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
  "TypeScript SDK connects and reconnects WebSocket via single-use tickets and manages Custom and Session policy against live Runtime",
  { skip: !existsSync(binaryPath) },
  async () => {
    const workDir = mkdtempSync(join(tmpdir(), "morphz-ts-sdk-live-"));
    const port = await freePort();
    const operatorToken = "sdk-live-operator-token";
    const gatewayToken = "sdk-live-gateway-token";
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
          MORPHZ_SERVER_IDENTITY_MODE: "trusted-gateway",
          MORPHZ_SERVER_IDENTITY_PROVIDER_ID: "sdk-live-gateway",
          MORPHZ_API_TOKEN: gatewayToken,
          MORPHZ_DASHBOARD_TOKEN: operatorToken,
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

      const gatewayClient = new MorphzClient({ baseUrl, serviceToken: gatewayToken });
      const operatorClient = new MorphzClient({ baseUrl, serviceToken: operatorToken });
      const principal = { id: "sdk-live-user", displayName: "SDK Live" };
      const ensured = await gatewayClient.ensureAuthenticatedPrincipal(principal);
      const created = await gatewayClient.createSession(principal, { title: "Live WS & Custom" });

      // 1. First WebSocket connection succeeds via single-use ticket.
      const wsUrl1 = await gatewayClient.sessionWebSocketUrl(principal, created.id);
      assert.equal(new URL(wsUrl1).searchParams.has("token"), false);
      assert.equal(new URL(wsUrl1).searchParams.has("ticket"), true);
      const ws1 = await openWebSocket(wsUrl1);
      ws1.close();

      // 2. Reusing the exact same single-use ticket URL is rejected.
      await assert.rejects(() => openWebSocket(wsUrl1), /rejected/);

      // 3. Reconnecting mints a fresh single-use ticket and succeeds.
      const wsUrl2 = await gatewayClient.sessionWebSocketUrl(principal, created.id);
      assert.notEqual(wsUrl1, wsUrl2);
      const ws2 = await openWebSocket(wsUrl2);
      ws2.close();

      // 4. Canonical Custom operator methods require Operator token (rejected for Gateway token).
      await assert.rejects(
        () => gatewayClient.listCustomAsOperator(created.agent_id, ensured.principal_id),
        (err: unknown) => err instanceof MorphzHttpError && err.status === 401,
      );
      const put = await operatorClient.putCustomAsOperator({
        command_id: "custom-live-1",
        expected_revision: 0,
        key: {
          agent_id: created.agent_id,
          namespace: "sdk.custom",
          principal_scope: ensured.principal_id,
        },
        schema_tag: "custom/v1",
        body_sexpr: "(custom (ok true))",
        enabled: true,
      });
      assert.equal(put.status, "committed");
      const got = await operatorClient.getCustomAsOperator({
        agent_id: created.agent_id,
        namespace: "sdk.custom",
        principal_scope: ensured.principal_id,
      });
      assert.equal(got.canonical_sexpr, "(custom (ok true))");
      const listed = await operatorClient.listCustomAsOperator(
        created.agent_id,
        ensured.principal_id,
      );
      assert.equal(listed.entries.length, 1);
      assert.equal(listed.entries[0].key.namespace, "sdk.custom");

      // 5. Verify every public Session policy value & authority boundary against live Runtime.
      for (const mode of ["request_approval", "auto_review", "full_access"] as const) {
        const updated = await gatewayClient.updateSessionPolicy(principal, created.id, {
          permission_mode: mode,
        });
        assert.equal(updated.permission_mode, mode);
      }
      const policyReset = await gatewayClient.updateSessionPolicy(principal, created.id, {
        permission_mode: "inherit",
        default_target_id: "inherit",
      });
      assert.equal(policyReset.permission_mode ?? null, null);
      assert.equal(policyReset.default_target_id ?? null, null);

      for (const sandbox of ["workspace-write", "danger-full-access"] as const) {
        const updated = await gatewayClient.updateSessionPolicy(principal, created.id, {
          sandbox_mode: sandbox,
        });
        assert.equal(updated.sandbox_mode, sandbox);
      }

      // 6. Atomic isolated Session creation + owner/Operator context_sharing control + foreign Principal 403.
      const isolatedAtBirth = await gatewayClient.createSession(principal, {
        title: "Born Isolated",
        context_sharing: "isolated",
        mount: { type: "existing_context", context_id: created.context_id },
      });
      assert.equal(isolatedAtBirth.context_sharing, "isolated");

      for (const sharing of ["isolated", "shared"] as const) {
        const updated = await gatewayClient.updateSessionPolicy(principal, created.id, {
          context_sharing: sharing,
        });
        assert.equal(updated.context_sharing, sharing);
      }

      const otherPrincipal = { id: "sdk-other-user", displayName: "Other User" };
      await gatewayClient.ensureAuthenticatedPrincipal(otherPrincipal);
      await assert.rejects(
        () =>
          gatewayClient.updateSessionPolicy(otherPrincipal, created.id, {
            context_sharing: "isolated",
          }),
        (err: unknown) => err instanceof MorphzHttpError && err.status === 403,
      );

      for (const sharing of ["isolated", "shared"] as const) {
        const updated = await operatorClient.updateSessionPolicyAsOperator(created.id, {
          context_sharing: sharing,
        });
        assert.equal(updated.context_sharing, sharing);
      }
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
