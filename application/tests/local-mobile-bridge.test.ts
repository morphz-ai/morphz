import test from "node:test";
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEmbeddedApplication } from "../apps/desktop/application-host.js";
import { localAccess } from "../packages/core/src/model.js";

const require = createRequire(import.meta.url);
const { ensureLocalMobileTlsCertificate } = require("../apps/desktop/local-mobile-tls.cjs");
const { LocalMobileBridgeManager } = require("../apps/desktop/local-mobile-bridge.cjs");

function pinnedHttpsRequest(
  urlStr: string,
  expectedFingerprint: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{ status: number; text: string; json: () => unknown }> {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = https.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 443),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
        agent: false,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on("socket", (socket) => {
      socket.on("secureConnect", () => {
        const peer = (socket as import("node:tls").TLSSocket).getPeerCertificate(true);
        const actual = createHash("sha256").update(peer.raw).digest("hex").toLowerCase();
        if (actual !== expectedFingerprint.toLowerCase()) {
          settled = true;
          req.destroy(new Error(`Certificate fingerprint mismatch: ${actual}`));
        }
      });
    });
    req.on("error", (err) => {
      if (settled) {
        reject(err);
        return;
      }
      settled = true;
      reject(err);
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

test("local-mobile-tls generates verifiable EC P-256 self-signed X.509 v3 cert with SAN IPv4 and fingerprint persistence", () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-mobile-tls-"));
  try {
    const cert1 = ensureLocalMobileTlsCertificate(dir, ["192.168.1.42", "100.64.0.9"]);
    assert.match(cert1.certFingerprint, /^[a-f0-9]{64}$/);
    const parsed = new X509Certificate(cert1.certPem);
    assert.equal(parsed.subject, "CN=Morphz Local Mobile");
    assert.match(parsed.subjectAltName ?? "", /IP Address:127\.0\.0\.1/);
    assert.match(parsed.subjectAltName ?? "", /IP Address:192\.168\.1\.42/);
    assert.match(parsed.subjectAltName ?? "", /IP Address:100\.64\.0\.9/);

    // Subsequent read with covered IPs reuses the exact same certificate.
    const cert2 = ensureLocalMobileTlsCertificate(dir, ["192.168.1.42"]);
    assert.equal(cert2.certFingerprint, cert1.certFingerprint);

    // Adding a new IP regenerates to cover it.
    const cert3 = ensureLocalMobileTlsCertificate(dir, ["192.168.2.88"]);
    assert.notEqual(cert3.certFingerprint, cert1.certFingerprint);
    assert.match(new X509Certificate(cert3.certPem).subjectAltName ?? "", /IP Address:192\.168\.2\.88/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalMobileBridgeManager pairs over pinned HTTPS, enforces principal-faithful Bearer authorization, single-use codes, and revocation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "morphz-mobile-data-"));
  const profileDir = mkdtempSync(join(tmpdir(), "morphz-mobile-prof-"));
  const host = await openEmbeddedApplication(dataDir, profileDir);
  const bridge = new LocalMobileBridgeManager({
    directory: dataDir,
    preferredPort: 0,
    getLocalApiUrl: () => host.localApiUrl(),
    discoverAddresses: () => [
      {
        address: "127.0.0.1",
        interfaceName: "lo0",
        kind: "lan",
        label: "Loopback Test",
        recommended: true,
      },
    ],
    issueToken: async ({ access, collaboratorId, name }: { access: { principalId: string; actantId: string }; collaboratorId: string | null; name: string }) => {
      const issued = await host.createApiTokenForAccess(access, {
        name,
        ...(collaboratorId ? { collaboratorId } : {}),
      });
      return { ...issued, collaboratorPrincipalId: null };
    },
  });

  try {
    // 1. Default OFF until explicitly enabled.
    assert.equal(bridge.getState().enabled, false);
    assert.equal(bridge.getState().running, false);

    // 2. Create owner pairing ticket -> auto-starts pinned HTTPS bridge.
    const ownerPairing = await bridge.createPairing({
      access: localAccess,
      displayName: "Eric",
      serverUrlOverride: "127.0.0.1",
      ttlSeconds: 120,
    });
    const parsedUri = new URL(ownerPairing.pairingUri);
    assert.equal(parsedUri.protocol, "morphz:");
    assert.equal(parsedUri.hostname, "pair-local");
    assert.equal(parsedUri.searchParams.get("v"), "1");
    assert.equal(parsedUri.searchParams.get("fp"), ownerPairing.certFingerprint);
    assert.ok(!ownerPairing.pairingUri.includes("mz_pat_"), "QR URI must never contain a durable token");

    const baseUrl = ownerPairing.serverUrl;
    const fp = ownerPairing.certFingerprint;

    // 3. Health check works with pinned cert; wrong fingerprint fails closed.
    const health = await pinnedHttpsRequest(`${baseUrl}/api/health`, fp);
    assert.equal(health.status, 200);
    await assert.rejects(() => pinnedHttpsRequest(`${baseUrl}/api/health`, "0".repeat(64)));

    // 4. Browser Origin header is rejected with 403.
    const browserRejected = await pinnedHttpsRequest(`${baseUrl}/api/health`, fp, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(browserRejected.status, 403);

    // 5. Exchange single-use pairing code for durable Bearer token.
    const exchange = await pinnedHttpsRequest(`${baseUrl}/api/mobile-pair/exchange`, fp, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: ownerPairing.code, deviceName: "TestPhone" }),
    });
    assert.equal(exchange.status, 200);
    const exchanged = exchange.json() as { token: string; tokenId: string; authMode: string; principalId: string };
    assert.equal(exchanged.authMode, "bearer");
    assert.ok(exchanged.token.startsWith("mz_pat_"));

    // 6. Replaying the same pairing code must fail (single-use).
    const replay = await pinnedHttpsRequest(`${baseUrl}/api/mobile-pair/exchange`, fp, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: ownerPairing.code, deviceName: "ReplayPhone" }),
    });
    assert.equal(replay.status, 401);

    // 7. Missing Bearer token returns 401 on protected routes.
    const noAuth = await pinnedHttpsRequest(`${baseUrl}/api/platform/bootstrap`, fp);
    assert.equal(noAuth.status, 401);

    // 8. Owner principal accesses full mobile API surface over Bearer + charset=utf-8.
    const ownerHeaders = {
      authorization: `Bearer ${exchanged.token}`,
      "content-type": "application/json; charset=utf-8",
    };
    const bootRes = await pinnedHttpsRequest(`${baseUrl}/api/platform/bootstrap`, fp, { headers: ownerHeaders });
    assert.equal(bootRes.status, 200);
    assert.equal((bootRes.json() as { principalId: string }).principalId, localAccess.principalId);

    const spacesRes = await pinnedHttpsRequest(`${baseUrl}/api/platform/spaces/ensure`, fp, {
      method: "POST",
      headers: ownerHeaders,
      body: "{}",
    });
    assert.equal(spacesRes.status, 200);
    const spaces = spacesRes.json() as { deskId: string; inboxId: string; dialogueId: string };
    assert.ok(spaces.dialogueId && spaces.inboxId && spaces.deskId);

    const appsRes = await pinnedHttpsRequest(`${baseUrl}/api/platform/cognitive-apps/list`, fp, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ limit: 20 }),
    });
    assert.equal(appsRes.status, 200);

    const notifRes = await pinnedHttpsRequest(`${baseUrl}/api/notifications`, fp, { headers: ownerHeaders });
    assert.equal(notifRes.status, 200);

    const projCreate = await pinnedHttpsRequest(`${baseUrl}/api/platform/projects`, fp, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        commandId: "11111111-1111-4111-8111-111111111111",
        projectId: "mobile_proj_1",
        title: "Mobile Pinned Project",
      }),
    });
    assert.equal(projCreate.status, 200);

    // 9. Collaborator principal pairing respects strict scope isolation.
    const ownerBoot = (await host.connection.call("platform.bootstrap")) as { csrfToken: string };
    const collab = (await host.connection.call("collaborators.create", {
      name: "Peer Collaborator",
      kind: "human",
      scopes: ["projects:read", "tasks:read", "docs:read", "chat:read"],
      projectAccess: "all",
    }, { identityGeneration: ownerBoot.csrfToken })) as { collaborator: { id: string; principalId: string } };
    const collabPairing = await bridge.createPairing({
      access: localAccess,
      displayName: "Eric",
      collaboratorId: collab.collaborator.id,
      collaboratorName: "Peer Collaborator",
      serverUrlOverride: "127.0.0.1",
    });
    const collabExchange = await pinnedHttpsRequest(`${baseUrl}/api/mobile-pair/exchange`, fp, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: collabPairing.code, deviceName: "CollabPhone" }),
    });
    assert.equal(collabExchange.status, 200);
    const collabToken = (collabExchange.json() as { token: string }).token;
    assert.ok(collabToken.startsWith("mz_col_"));

    const collabHeaders = {
      authorization: `Bearer ${collabToken}`,
      "content-type": "application/json",
    };
    const collabBoot = await pinnedHttpsRequest(`${baseUrl}/api/platform/bootstrap`, fp, { headers: collabHeaders });
    assert.equal(collabBoot.status, 200);
    assert.notEqual((collabBoot.json() as { principalId: string }).principalId, localAccess.principalId);

    // Collaborator cannot create owner projects or list API tokens.
    const collabCreateProj = await pinnedHttpsRequest(`${baseUrl}/api/platform/projects`, fp, {
      method: "POST",
      headers: collabHeaders,
      body: JSON.stringify({
        commandId: "22222222-2222-4222-8222-222222222222",
        projectId: "collab_forbidden",
        title: "Forbidden",
      }),
    });
    assert.equal(collabCreateProj.status, 403);

    const collabTokens = await pinnedHttpsRequest(`${baseUrl}/api/platform/api-tokens`, fp, { headers: collabHeaders });
    assert.equal(collabTokens.status, 403);

    // 10. Revoking owner mobile token immediately yields 401.
    await host.revokeApiTokenForAccess(localAccess, exchanged.tokenId);
    const afterRevoke = await pinnedHttpsRequest(`${baseUrl}/api/platform/bootstrap`, fp, { headers: ownerHeaders });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await bridge.shutdown();
    await host.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  }
});
