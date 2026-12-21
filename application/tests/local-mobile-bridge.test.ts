import test from "node:test";
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEmbeddedApplication } from "../apps/desktop/application-host.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  randomUuidV4Fallback,
  sha256Fallback,
} from "../apps/web/src/web-crypto-polyfill.js";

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
  const pairedEvents: Array<{
    kind: string;
    tokenId: string;
    deviceName: string;
    collaboratorName: string | null;
    pairedAt: string;
  }> = [];
  const bridge = new LocalMobileBridgeManager({
    directory: dataDir,
    preferredPort: 0,
    getLocalApiUrl: () => host.localApiUrl(),
    onPaired: (event: {
      kind: string;
      tokenId: string;
      deviceName: string;
      collaboratorName: string | null;
      pairedAt: string;
    }) => {
      pairedEvents.push(event);
    },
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
    assert.equal(pairedEvents.length, 1);
    assert.equal(pairedEvents[0]!.kind, "native");
    assert.equal(pairedEvents[0]!.tokenId, exchanged.tokenId);
    assert.equal(pairedEvents[0]!.deviceName, "手机 · TestPhone");
    assert.equal(pairedEvents[0]!.collaboratorName, null);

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

function plainHttpRequest(
  urlStr: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: () => unknown;
}> {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function extractCookiePair(setCookie: string[] | string | undefined, name: string): string | null {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const line of list) {
    if (line.startsWith(`${name}=`)) {
      return line.split(";")[0] ?? null;
    }
  }
  return null;
}

test("LocalMobileBridgeManager LAN HTTP Web access pairs with single-use cookie, enforces Host/Origin/CSRF/principal isolation, persists across restart, and clears on revoke/logout", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "morphz-web-data-"));
  const profileDir = mkdtempSync(join(tmpdir(), "morphz-web-prof-"));
  const webRoot = mkdtempSync(join(tmpdir(), "morphz-web-root-"));
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><html><body>Morphz Web OK</body></html>");

  const host = await openEmbeddedApplication(dataDir, profileDir);
  const pairedEvents: Array<{
    kind: string;
    tokenId: string;
    deviceName: string;
    collaboratorName: string | null;
    pairedAt: string;
  }> = [];
  const makeBridge = () =>
    new LocalMobileBridgeManager({
      directory: dataDir,
      preferredPort: 0,
      preferredWebPort: 0,
      getLocalApiUrl: () => host.localApiUrl(),
      ensureLocalWebProxy: () => host.ensureLocalWebProxy(webRoot),
      closeLocalWebProxy: () => host.closeLocalWebProxy(),
      onPaired: (event: {
        kind: string;
        tokenId: string;
        deviceName: string;
        collaboratorName: string | null;
        pairedAt: string;
      }) => {
        pairedEvents.push(event);
      },
      discoverAddresses: () => [
        {
          address: "127.0.0.1",
          interfaceName: "lo0",
          kind: "lan",
          label: "Loopback Test",
          recommended: true,
        },
      ],
      issueToken: async ({
        access,
        collaboratorId,
        name,
      }: {
        access: { principalId: string; actantId: string };
        collaboratorId: string | null;
        name: string;
      }) => {
        const issued = await host.createApiTokenForAccess(access, {
          name,
          ...(collaboratorId ? { collaboratorId } : {}),
        });
        return { ...issued, collaboratorPrincipalId: null };
      },
    });

  let bridge = makeBridge();
  try {
    // 1. Default OFF.
    assert.equal(bridge.getState().webEnabled, false);
    assert.equal(bridge.getState().webRunning, false);
    assert.equal(bridge.getState().webAvailable, true);

    // 2. Create web pairing ticket (auto-starts HTTP web bridge).
    const webPairing = await bridge.createWebPairing({
      access: localAccess,
      displayName: "Eric",
      serverUrlOverride: "127.0.0.1",
      ttlSeconds: 120,
    });
    assert.match(webPairing.pairingUrl, /^http:\/\/127\.0\.0\.1:\d+\/pair-web\?code=/);
    assert.ok(!webPairing.pairingUrl.includes("mz_pat_"), "QR URL must never contain a durable token");
    const baseUrl = webPairing.webUrl;
    const expectedOrigin = new URL(baseUrl).origin;

    // 3. Cross-kind ticket isolation: native exchange rejects web ticket.
    const nativePairing = await bridge.createPairing({
      access: localAccess,
      displayName: "Eric",
      serverUrlOverride: "127.0.0.1",
    });
    const wrongKindNative = await pinnedHttpsRequest(
      `${nativePairing.serverUrl}/api/mobile-pair/exchange`,
      nativePairing.certFingerprint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: webPairing.code, deviceName: "Bad" }),
      },
    );
    assert.equal(wrongKindNative.status, 401);

    // And web /pair-web rejects native ticket.
    const wrongKindWeb = await plainHttpRequest(
      `${baseUrl}/pair-web?code=${encodeURIComponent(nativePairing.code)}`,
    );
    assert.equal(wrongKindWeb.status, 401);

    // 4. HEAD and prefetch requests must NOT consume the web ticket.
    const headRes = await plainHttpRequest(webPairing.pairingUrl, { method: "HEAD" });
    assert.equal(headRes.status, 405);
    const prefetchRes = await plainHttpRequest(webPairing.pairingUrl, {
      headers: { "sec-purpose": "prefetch" },
    });
    assert.equal(prefetchRes.status, 204);

    // 5. Invalid Host header is rejected (DNS rebinding protection).
    const badHost = await plainHttpRequest(`${baseUrl}/api/health`, {
      headers: { host: "evil.example:80" },
    });
    assert.equal(badHost.status, 403);

    // 6. Unauthenticated static HTML succeeds; API returns 401 local_web_pairing_required.
    const indexRes = await plainHttpRequest(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.text, /Morphz Web OK/);

    const unauthBoot = await plainHttpRequest(`${baseUrl}/api/platform/bootstrap`);
    assert.equal(unauthBoot.status, 401);
    assert.equal(
      (unauthBoot.json() as { code: string }).code,
      "local_web_pairing_required",
    );

    // 7. Spoofed internal proxy headers cannot bypass auth.
    const spoofed = await plainHttpRequest(`${baseUrl}/api/platform/bootstrap`, {
      headers: {
        "x-morphz-local-web-proxy-token": "forged",
        "x-morphz-local-web-token": "forged",
      },
    });
    assert.equal(spoofed.status, 401);

    // 8. Real GET /pair-web consumes ticket, sets HttpOnly SameSite=Strict cookie, redirects 302 to /.
    const pairRes = await plainHttpRequest(webPairing.pairingUrl, {
      headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1" },
    });
    assert.equal(pairRes.status, 302);
    assert.equal(pairRes.headers.location, "/");
    const setCookieLines = Array.isArray(pairRes.headers["set-cookie"])
      ? pairRes.headers["set-cookie"]
      : [];
    assert.ok(setCookieLines.some((l) => /HttpOnly/i.test(l) && /SameSite=Strict/i.test(l)));
    const ownerCookie = extractCookiePair(pairRes.headers["set-cookie"], "morphz_local_web");
    assert.ok(ownerCookie);
    assert.ok(
      pairedEvents.some(
        (e) =>
          e.kind === "web" &&
          e.deviceName === "手机网页 · iPhone Safari" &&
          e.collaboratorName === null,
      ),
    );

    // 9. Replaying the same ticket fails with 401.
    const replayRes = await plainHttpRequest(webPairing.pairingUrl);
    assert.equal(replayRes.status, 401);

    // 10. Owner session bootstraps and passes same-origin + X-Morphz-Token write checks.
    const ownerBoot = await plainHttpRequest(`${baseUrl}/api/platform/bootstrap`, {
      headers: { cookie: ownerCookie! },
    });
    assert.equal(ownerBoot.status, 200);
    const ownerBootData = ownerBoot.json() as {
      principalId: string;
      csrfToken: string;
    };
    assert.equal(ownerBootData.principalId, localAccess.principalId);

    // Missing Origin, cross-site Origin, or bad CSRF are rejected with 403.
    const noOriginWrite = await plainHttpRequest(`${baseUrl}/api/platform/projects`, {
      method: "POST",
      headers: {
        cookie: ownerCookie!,
        "content-type": "application/json",
        "x-morphz-token": ownerBootData.csrfToken,
      },
      body: JSON.stringify({ commandId: "33333333-3333-4333-8333-333333333333", projectId: "p_no_origin", title: "X" }),
    });
    assert.equal(noOriginWrite.status, 403);

    const crossSiteWrite = await plainHttpRequest(`${baseUrl}/api/platform/projects`, {
      method: "POST",
      headers: {
        cookie: ownerCookie!,
        origin: "http://evil.example",
        "content-type": "application/json",
        "x-morphz-token": ownerBootData.csrfToken,
      },
      body: JSON.stringify({ commandId: "44444444-4444-4444-8444-444444444444", projectId: "p_evil", title: "X" }),
    });
    assert.equal(crossSiteWrite.status, 403);

    const badCsrfWrite = await plainHttpRequest(`${baseUrl}/api/platform/projects`, {
      method: "POST",
      headers: {
        cookie: ownerCookie!,
        origin: expectedOrigin,
        "content-type": "application/json",
        "x-morphz-token": "wrong-csrf",
      },
      body: JSON.stringify({ commandId: "55555555-5555-4555-8555-555555555555", projectId: "p_csrf", title: "X" }),
    });
    assert.equal(badCsrfWrite.status, 403);

    // Valid Owner write succeeds.
    const ownerCreateProj = await plainHttpRequest(`${baseUrl}/api/platform/projects`, {
      method: "POST",
      headers: {
        cookie: ownerCookie!,
        origin: expectedOrigin,
        "content-type": "application/json",
        "x-morphz-token": ownerBootData.csrfToken,
      },
      body: JSON.stringify({
        commandId: "66666666-6666-4666-8666-666666666666",
        projectId: "web_owner_proj",
        title: "Owner Web Project",
      }),
    });
    assert.equal(ownerCreateProj.status, 200);

    // 11. Restart bridge: persisted AES-256-GCM cookie key keeps valid sessions working.
    await bridge.shutdown();
    bridge = makeBridge();
    const restartedState = await bridge.reconcile();
    assert.equal(restartedState.webRunning, true);
    const restartedBase = restartedState.webUrl!;
    const afterRestartBoot = await plainHttpRequest(`${restartedBase}/api/platform/bootstrap`, {
      headers: { cookie: ownerCookie! },
    });
    assert.equal(afterRestartBoot.status, 200);
    const afterRestartBootData = afterRestartBoot.json() as { csrfToken: string };

    // 12. Collaborator web pairing enforces Principal isolation & blocks owner/terminal/settings routes.
    const ownerAppBoot = (await host.connection.call("platform.bootstrap")) as { csrfToken: string };
    const collab = (await host.connection.call(
      "collaborators.create",
      {
        name: "Web Peer",
        kind: "human",
        scopes: ["projects:read", "tasks:read", "docs:read", "chat:read"],
        projectAccess: "all",
      },
      { identityGeneration: ownerAppBoot.csrfToken },
    )) as { collaborator: { id: string; principalId: string } };

    const collabPairing = await bridge.createWebPairing({
      access: localAccess,
      displayName: "Eric",
      collaboratorId: collab.collaborator.id,
      collaboratorName: "Web Peer",
      serverUrlOverride: "127.0.0.1",
    });
    const collabPairRes = await plainHttpRequest(collabPairing.pairingUrl, {
      headers: { "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/130.0 Mobile Safari/537.36" },
    });
    assert.equal(collabPairRes.status, 302);
    const collabCookie = extractCookiePair(collabPairRes.headers["set-cookie"], "morphz_local_web");
    assert.ok(collabCookie);
    assert.ok(
      pairedEvents.some(
        (e) =>
          e.kind === "web" &&
          e.deviceName === "手机网页 · Android Chrome (Web Peer)" &&
          e.collaboratorName === "Web Peer",
      ),
    );

    const collabBoot = await plainHttpRequest(`${restartedBase}/api/platform/bootstrap`, {
      headers: { cookie: collabCookie! },
    });
    assert.equal(collabBoot.status, 200);
    const collabBootData = collabBoot.json() as {
      principalId: string;
      displayName: string;
      csrfToken: string;
    };
    assert.equal(collabBootData.principalId, collab.collaborator.principalId);
    assert.equal(collabBootData.displayName, "Web Peer");

    // Collaborator allowed web read routes succeed.
    const collabApps = await plainHttpRequest(`${restartedBase}/api/platform/apps`, {
      headers: { cookie: collabCookie! },
    });
    assert.equal(collabApps.status, 200);

    // Collaborator blocked from owner/terminal/channel/search settings routes.
    const restartedOrigin = new URL(restartedBase).origin;
    for (const path of [
      "/api/platform/api-tokens",
      "/api/terminals",
      "/api/platform/channels/accounts",
      "/api/platform/web-search-settings",
    ]) {
      const blocked = await plainHttpRequest(`${restartedBase}${path}`, {
        headers: { cookie: collabCookie! },
      });
      assert.equal(blocked.status, 403, `Expected 403 for collaborator GET ${path}`);
    }
    const collabCreateProj = await plainHttpRequest(`${restartedBase}/api/platform/projects`, {
      method: "POST",
      headers: {
        cookie: collabCookie!,
        origin: restartedOrigin,
        "content-type": "application/json",
        "x-morphz-token": collabBootData.csrfToken,
      },
      body: JSON.stringify({
        commandId: "77777777-7777-4777-8777-777777777777",
        projectId: "collab_web_forbidden",
        title: "Nope",
      }),
    });
    assert.equal(collabCreateProj.status, 403);

    // 13. Revoking collaborator token immediately yields 401 and clears the browser cookie.
    const tokenList = (await host.listApiTokensForAccess(localAccess, { limit: 100 })) as
      | Array<{ id: string; name: string }>
      | { items: Array<{ id: string; name: string }> };
    const tokenItems = Array.isArray(tokenList) ? tokenList : tokenList.items;
    const collabTokenRow = tokenItems.find((t) =>
      t.name.includes("手机网页 · Android Chrome (Web Peer)"),
    );
    assert.ok(collabTokenRow, "Expected persisted web device token labeled with browser and collaborator");
    await host.revokeApiTokenForAccess(localAccess, collabTokenRow!.id);
    const afterCollabRevoke = await plainHttpRequest(`${restartedBase}/api/platform/bootstrap`, {
      headers: { cookie: collabCookie! },
    });
    assert.equal(afterCollabRevoke.status, 401);
    const clearedCollab = Array.isArray(afterCollabRevoke.headers["set-cookie"])
      ? afterCollabRevoke.headers["set-cookie"].join("; ")
      : "";
    assert.match(clearedCollab, /morphz_local_web=;.*Max-Age=0/);

    // 14. POST /api/identity/logout clears cookie cleanly.
    const logoutRes = await plainHttpRequest(`${restartedBase}/api/identity/logout`, {
      method: "POST",
      headers: {
        cookie: ownerCookie!,
        origin: restartedOrigin,
        "content-type": "application/json",
        "x-morphz-token": afterRestartBootData.csrfToken,
      },
      body: "{}",
    });
    assert.equal(logoutRes.status, 200);
    const clearedOwner = Array.isArray(logoutRes.headers["set-cookie"])
      ? logoutRes.headers["set-cookie"].join("; ")
      : "";
    assert.match(clearedOwner, /morphz_local_web=;.*Max-Age=0/);

    // 15. Disabling web stops HTTP listener cleanly.
    const disabledState = await bridge.setWebEnabled(false);
    assert.equal(disabledState.webRunning, false);
    assert.equal(disabledState.webUrl, null);
    await assert.rejects(() => plainHttpRequest(`${restartedBase}/api/health`));
  } finally {
    await bridge.shutdown();
    await host.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
    rmSync(webRoot, { recursive: true, force: true });
  }
});

test("web-crypto-polyfill produces RFC 4122 v4 UUIDs and matches Node SHA-256 across inputs and slices", () => {
  const uuid = randomUuidV4Fallback((bytes) => {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i * 17;
    return bytes;
  });
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const enc = new TextEncoder();
  const samples = [
    "",
    "abc",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "你好，Morphz 局域网扫码直连！".repeat(20),
  ];
  for (const sample of samples) {
    const input = enc.encode(sample);
    const actual = Buffer.from(sha256Fallback(input)).toString("hex");
    const expected = createHash("sha256").update(input).digest("hex");
    assert.equal(actual, expected);
  }

  // Subarray with non-zero byteOffset must hash only the visible slice.
  const full = enc.encode("PREFIX-morphz-lan-http-SUFFIX");
  const slice = full.subarray(7, 22);
  assert.equal(
    Buffer.from(sha256Fallback(slice)).toString("hex"),
    createHash("sha256").update(slice).digest("hex"),
  );
});

test("LocalMobileBridgeManager mobile-edge pairing-code enforces owner-only Bearer and proxies only allowlisted /api/edge routes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "morphz-mobile-edge-data-"));
  const profileDir = mkdtempSync(join(tmpdir(), "morphz-mobile-edge-prof-"));
  const host = await openEmbeddedApplication(dataDir, profileDir);
  const seenRuntimeRequests: Array<{ method: string; url: string; auth?: string }> = [];
  const runtimeMock = http.createServer((req, res) => {
    seenRuntimeRequests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((resolve) => runtimeMock.listen(0, "127.0.0.1", resolve));
  const runtimeAddr = runtimeMock.address() as { port: number };
  const runtimeUrl = `http://127.0.0.1:${runtimeAddr.port}`;

  const bridge = new LocalMobileBridgeManager({
    directory: dataDir,
    preferredPort: 0,
    getLocalApiUrl: () => host.localApiUrl(),
    getLocalRuntimeUrl: () => runtimeUrl,
    resolveBearerAccess: (t: string) => host.resolveBearerAccess(t),
    createEdgePairingCode: async (access: { principalId: string }, ttl: number) => ({
      code: "edge-code-test-123456",
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      principalId: access.principalId,
    }),
    issueToken: async ({ access, collaboratorId, name }: { access: typeof localAccess; collaboratorId: string | null; name: string }) =>
      host.createApiTokenForAccess(access, {
        name,
        ...(collaboratorId ? { collaboratorId } : {}),
      }),
  });
  try {
    const state = await bridge.ensureRunning();
    const baseUrl = `https://127.0.0.1:${state.listeningPort}`;
    const fp = state.certFingerprint as string;

    // 1. Issue owner Bearer token via local pairing
    const ownerPair = await bridge.createPairing({ access: localAccess, displayName: "Owner", serverUrlOverride: "127.0.0.1" });
    const ownerEx = await pinnedHttpsRequest(`${baseUrl}/api/mobile-pair/exchange`, fp, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: ownerPair.code, deviceName: "iPhone Test" }),
    });
    assert.equal(ownerEx.status, 200);
    const ownerToken = (ownerEx.json() as { token: string }).token;

    // 2. Missing/invalid Bearer rejected on /api/mobile-edge/pairing-code
    const noAuth = await pinnedHttpsRequest(`${baseUrl}/api/mobile-edge/pairing-code`, fp, { method: "POST" });
    assert.equal(noAuth.status, 401);

    // 3. Owner Bearer receives pairing code
    const pairingRes = await pinnedHttpsRequest(`${baseUrl}/api/mobile-edge/pairing-code`, fp, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(pairingRes.status, 200);
    const pairingJson = pairingRes.json() as { code: string; edgeBasePath: string };
    assert.equal(pairingJson.code, "edge-code-test-123456");
    assert.equal(pairingJson.edgeBasePath, "/api/mobile-edge");

    // 4. Collaborator Bearer rejected on /api/mobile-edge/pairing-code
    const collabPair = await bridge.createPairing({
      access: localAccess,
      collaboratorId: "collab_test_1",
      collaboratorName: "Collab",
      serverUrlOverride: "127.0.0.1",
    });
    // Create a mock collaborator check via direct bridge instance with custom resolveBearerAccess
    const collabBridge = new LocalMobileBridgeManager({
      directory: dataDir,
      preferredPort: 0,
      getLocalApiUrl: () => host.localApiUrl(),
      getLocalRuntimeUrl: () => runtimeUrl,
      resolveBearerAccess: async () => ({
        access: { principalId: "collab_p1", actantId: "collab_a1" },
        collaborator: { id: "collab_test_1", principalId: "collab_p1", actantId: "collab_a1", name: "Collab" },
        scopes: ["chat:read", "chat:send"],
        tokenId: "tok_collab",
      }),
      createEdgePairingCode: async () => ({ code: "should-not-happen", expiresAt: new Date().toISOString() }),
      issueToken: async () => { throw new Error("unused"); },
    });
    try {
      const cState = await collabBridge.ensureRunning();
      const collabDeny = await pinnedHttpsRequest(
        `https://127.0.0.1:${cState.listeningPort}/api/mobile-edge/pairing-code`,
        cState.certFingerprint as string,
        {
          method: "POST",
          headers: { Authorization: "Bearer mz_col_fake_token_value_123456" },
        },
      );
      assert.equal(collabDeny.status, 403);
      assert.ok(collabPair.code);
    } finally {
      await collabBridge.shutdown();
    }

    // 5. Allowlisted /api/mobile-edge/edge/* proxies to Runtime /api/edge/* with device token only
    const hbRes = await pinnedHttpsRequest(`${baseUrl}/api/mobile-edge/edge/nodes/mobile-ios-abc/heartbeat`, fp, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer edge-device-token",
      },
      body: JSON.stringify({ platform: "ios" }),
    });
    assert.equal(hbRes.status, 200);
    assert.equal(seenRuntimeRequests.at(-1)?.url, "/api/edge/nodes/mobile-ios-abc/heartbeat");
    assert.equal(seenRuntimeRequests.at(-1)?.auth, "Bearer edge-device-token");

    // 6. Disallowed route and Origin header are strictly rejected
    const badPath = await pinnedHttpsRequest(`${baseUrl}/api/mobile-edge/edge/admin/secrets`, fp, {
      method: "POST",
    });
    assert.equal(badPath.status, 403);
    const badOrigin = await pinnedHttpsRequest(`${baseUrl}/api/mobile-edge/edge/pair`, fp, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);

    // 7. New Bearer routes on localApiUrl are reachable by owner Bearer (not 403 forbidden by authorizeBearerRoute)
    const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };
    const navRes = await pinnedHttpsRequest(`${baseUrl}/api/platform/runtime-navigation`, fp, { headers: ownerHeaders });
    assert.equal(navRes.status, 200);
    const snapRes = await pinnedHttpsRequest(`${baseUrl}/api/platform/runtime-snapshot`, fp, { headers: ownerHeaders });
    assert.equal(snapRes.status, 200);
    const notifPost = await pinnedHttpsRequest(`${baseUrl}/api/notifications`, fp, {
      method: "POST",
      headers: { ...ownerHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "read", ids: [], commandId: "00000000-0000-4000-8000-000000000001", expectedRevision: 0 }),
    });
    assert.notEqual(notifPost.status, 403);

    // 8. Profile and SSE workspace/runtime streams reachable by owner Bearer
    const profileGet = await pinnedHttpsRequest(`${baseUrl}/api/profile`, fp, { headers: ownerHeaders });
    assert.equal(profileGet.status, 200);
    const checkSseOpen = (path: string) =>
      new Promise<{ status: number; contentType: string }>((resolve, reject) => {
        const u = new URL(`${baseUrl}${path}`);
        const req = https.request(
          {
            hostname: u.hostname,
            port: Number(u.port || 443),
            path: `${u.pathname}${u.search}`,
            method: "GET",
            headers: { ...ownerHeaders, Accept: "text/event-stream" },
            agent: false,
            rejectUnauthorized: false,
          },
          (res) => {
            const info = {
              status: res.statusCode ?? 0,
              contentType: String(res.headers["content-type"] ?? ""),
            };
            req.destroy();
            resolve(info);
          },
        );
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
          reject(err);
        });
        req.end();
      });
    const wsSse = await checkSseOpen("/api/platform/workspace/stream?domains=1");
    assert.equal(wsSse.status, 200);
    assert.match(wsSse.contentType, /text\/event-stream/i);
    const rtSse = await checkSseOpen("/api/platform/runtime/stream");
    assert.equal(rtSse.status, 200);
    assert.match(rtSse.contentType, /text\/event-stream/i);
    const profilePost = await pinnedHttpsRequest(`${baseUrl}/api/profile`, fp, {
      method: "POST",
      headers: { ...ownerHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        subject: "agent",
        commandId: "00000000-0000-4000-8000-000000000002",
        expectedRevision: 0,
        data: {
          name: "Morphz",
          traits: { humor: null, rigor: null, warmth: null, verbosity: null },
          speechStyle: null,
          customStyle: null,
        },
      }),
    });
    assert.ok(!profilePost.text.includes("无权访问此接口"));
    const avatarClearPost = await pinnedHttpsRequest(`${baseUrl}/api/profile/avatar/clear`, fp, {
      method: "POST",
      headers: { ...ownerHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        subject: "agent",
        commandId: "00000000-0000-4000-8000-000000000003",
        expectedRevision: 0,
      }),
    });
    assert.ok(!avatarClearPost.text.includes("无权访问此接口"));
    assert.ok(avatarClearPost.status !== 403 || avatarClearPost.text.includes("智能体身份尚未可靠连接"));

    // 9. Routines & schedule control routes reachable by owner Bearer
    const routinesReq = encodeURIComponent(JSON.stringify({ request: { action: "list", limit: 8 } }));
    const routinesGet = await pinnedHttpsRequest(`${baseUrl}/api/platform/routines?request=${routinesReq}`, fp, {
      headers: ownerHeaders,
    });
    assert.notEqual(routinesGet.status, 403, `routinesGet unexpected 403: ${routinesGet.text}`);
    assert.notEqual(routinesGet.status, 400, `routinesGet unexpected 400: ${routinesGet.text}`);
    const scheduleCtrlPost = await pinnedHttpsRequest(`${baseUrl}/api/schedules/control`, fp, {
      method: "POST",
      headers: { ...ownerHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: {
          projectId: "proj_test",
          conversationId: "conv_test",
          artifactId: null,
          inputId: "in_test",
          threadId: "th_test",
        },
        scheduleId: "sched_test",
        revision: 1,
        action: "pause",
      }),
    });
    assert.ok(!scheduleCtrlPost.text.includes("无权访问此接口"));
  } finally {
    await bridge.shutdown();
    await new Promise<void>((resolve) => runtimeMock.close(() => resolve()));
    await host.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  }
});
