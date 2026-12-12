import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  LocalEdgeRelayManager,
  matchAllowedEdgeRoute,
  discoverHostAddresses,
  buildLocalEdgeServerUrl,
} = require("../apps/desktop/local-edge-relay.cjs") as {
  LocalEdgeRelayManager: new (options: {
    directory?: string | null;
    getRuntimeUrl?: () => string | null;
    onStateChanged?: (state: unknown) => void;
    interfacesProvider?: () => Record<string, Array<{ address: string; family: string | number; internal: boolean }>>;
  }) => {
    getState(): {
      available: boolean;
      enabled: boolean;
      running: boolean;
      port: number | null;
      listeningPort: number | null;
      preferredHost: string | null;
      selectedHost: string | null;
      serverUrl: string | null;
      hosts: Array<{ address: string; interfaceName: string; kind: string; label: string; recommended: boolean }>;
      error: string | null;
    };
    reconcile(): Promise<ReturnType<InstanceType<typeof LocalEdgeRelayManager>["getState"]>>;
    setEnabled(enabled: boolean): Promise<ReturnType<InstanceType<typeof LocalEdgeRelayManager>["getState"]>>;
    setPreferredHost(host: string | null): Promise<ReturnType<InstanceType<typeof LocalEdgeRelayManager>["getState"]>>;
    ensureRunning(): Promise<ReturnType<InstanceType<typeof LocalEdgeRelayManager>["getState"]>>;
    shutdown(): Promise<void>;
  };
  matchAllowedEdgeRoute(method: string, rawUrl: string): { pathname: string; search: string } | null;
  discoverHostAddresses(interfaces: Record<string, Array<{ address: string; family: string | number; internal: boolean }>>): Array<{
    address: string;
    interfaceName: string;
    kind: string;
    label: string;
    recommended: boolean;
  }>;
  buildLocalEdgeServerUrl(hostInput: string, port?: number | null): string;
};

test("matchAllowedEdgeRoute allows the 17 device-auth edge routes and blocks admin/session/traversal routes", () => {
  const allowed: Array<[string, string]> = [
    ["POST", "/api/edge/pair"],
    ["POST", "/api/edge/nodes/node_1/challenge"],
    ["POST", "/api/edge/nodes/node_1/connect"],
    ["POST", "/api/edge/nodes/node_1/rotate-key"],
    ["POST", "/api/edge/nodes/node_1/heartbeat"],
    ["POST", "/api/edge/nodes/node_1/jobs/claim?wait_seconds=1"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/heartbeat"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/output"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/finish"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/escalate-approval"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/secrets/materialize"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/background/reserve"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/background/task_1/heartbeat"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/background/task_1/finish"],
    ["POST", "/api/edge/nodes/node_1/jobs/job_1/background/task_1/cancel"],
    ["GET", "/api/edge/nodes/node_1/jobs/job_1/artifact/download?offset=0"],
    ["GET", "/api/edge/nodes/node_1/jobs/job_1/artifact/upload"],
    ["PUT", "/api/edge/nodes/node_1/jobs/job_1/artifact/upload?part=1"],
  ];
  for (const [method, url] of allowed) {
    assert.ok(matchAllowedEdgeRoute(method, url), `${method} ${url} should match`);
  }

  const denied: Array<[string, string]> = [
    ["GET", "/api/admin/status"],
    ["GET", "/api/sessions"],
    ["POST", "/api/edge/pairing-codes"],
    ["GET", "/api/edge/nodes"],
    ["DELETE", "/api/edge/nodes/node_1"],
    ["GET", "/ws"],
    ["GET", "/"],
    ["POST", "/api/edge/nodes/../admin/status"],
    ["POST", "/api/edge/nodes/node_1%2f..%2fadmin/heartbeat"],
    ["GET", "/api/edge/nodes//node_1/jobs/job_1/artifact/download"],
    ["DELETE", "/api/edge/nodes/node_1/jobs/job_1/artifact/upload"],
  ];
  for (const [method, url] of denied) {
    assert.equal(matchAllowedEdgeRoute(method, url), null, `${method} ${url} should be denied`);
  }
});

test("discoverHostAddresses classifies and prioritizes LAN > Tailscale > VPN and filters loopback/link-local", () => {
  const hosts = discoverHostAddresses({
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    en5: [{ address: "169.254.12.34", family: "IPv4", internal: false }],
    utun4: [{ address: "100.88.12.3", family: "IPv4", internal: false }],
    utun5: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    en0: [{ address: "192.168.1.42", family: "IPv4", internal: false }],
    en1: [{ address: "fe80::1", family: "IPv6", internal: false }],
  });

  assert.deepEqual(
    hosts.map((h) => ({ address: h.address, kind: h.kind, recommended: h.recommended })),
    [
      { address: "192.168.1.42", kind: "lan", recommended: true },
      { address: "100.88.12.3", kind: "tailscale", recommended: false },
      { address: "198.18.0.1", kind: "vpn", recommended: false },
    ],
  );
});

test("buildLocalEdgeServerUrl validates bare hosts, host:port, IPv6 brackets, full URLs, and rejects unsafe inputs", () => {
  assert.equal(buildLocalEdgeServerUrl("192.168.1.42", 48220), "http://192.168.1.42:48220");
  assert.equal(buildLocalEdgeServerUrl("192.168.1.42:49000", 48220), "http://192.168.1.42:49000");
  assert.equal(buildLocalEdgeServerUrl("[fd7a:115c:a1e0::1]", 48220), "http://[fd7a:115c:a1e0::1]:48220");
  assert.equal(buildLocalEdgeServerUrl("https://edge.example.com/edge/", 48220), "https://edge.example.com/edge");

  for (const invalid of ["", "   ", "ftp://example.com", "https://user:pass@example.com", "http://example.com?a=1", "192.168.1.42/path"]) {
    assert.throws(() => buildLocalEdgeServerUrl(invalid, 48220));
  }
});

test("LocalEdgeRelayManager proxies allowed Edge routes while stripping sensitive headers, rejects disallowed routes with 404, and persists port cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-local-edge-relay-"));
  const received: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];

  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      received.push({ method: req.method || "", url: req.url || "", headers: req.headers, body });
      if (req.url === "/api/edge/nodes/node_1/jobs/job_1/artifact/download?offset=4") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end("artifact-bytes");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: body, path: req.url }));
    });
  });

  let relay1: InstanceType<typeof LocalEdgeRelayManager> | undefined;
  let relay2: InstanceType<typeof LocalEdgeRelayManager> | undefined;

  try {
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamAddr = upstream.address();
    assert.ok(upstreamAddr && typeof upstreamAddr !== "string");
    const runtimeUrl = `http://127.0.0.1:${upstreamAddr.port}`;
    const interfaces = () => ({
      en0: [{ address: "192.168.10.25", family: "IPv4", internal: false }],
    });

    relay1 = new LocalEdgeRelayManager({
      directory: dir,
      getRuntimeUrl: () => runtimeUrl,
      interfacesProvider: interfaces,
    });
    assert.equal(relay1.getState().enabled, false);
    assert.equal(relay1.getState().running, false);

    const startedState = await relay1.ensureRunning();
    assert.equal(startedState.enabled, true);
    assert.equal(startedState.running, true);
    assert.ok(startedState.listeningPort && startedState.listeningPort > 0);
    assert.equal(startedState.serverUrl, `http://192.168.10.25:${startedState.listeningPort}`);

    const relayBase = `http://127.0.0.1:${startedState.listeningPort}`;

    // Verify 1) disallowed routes return 404 without ever hitting upstream
    for (const [method, path] of [
      ["GET", "/api/admin/status"],
      ["GET", "/api/sessions"],
      ["POST", "/api/edge/pairing-codes"],
      ["GET", "/api/edge/nodes"],
      ["DELETE", "/api/edge/nodes/node_1"],
      ["POST", "/api/edge/nodes/..%2fadmin/heartbeat"],
    ] as const) {
      const res = await fetch(`${relayBase}${path}`, { method });
      assert.equal(res.status, 404, `${method} ${path} must return 404`);
    }
    assert.equal(received.length, 0);

    // Verify 2) allowed POST route works & strips sensitive headers
    const claimRes = await fetch(`${relayBase}/api/edge/nodes/node_1/jobs/claim?wait_seconds=1`, {
      method: "POST",
      headers: {
        authorization: "Bearer device-tok",
        "x-morphz-claim-token": "claim-tok",
        "x-morphz-principal": "spoofed-principal",
        "x-morphz-operator-token": "spoofed-op",
        cookie: "session=spoofed",
        "content-type": "application/json",
      },
      body: JSON.stringify({ worker_id: "w1", lease_seconds: 60 }),
    });
    assert.equal(claimRes.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0]!.url, "/api/edge/nodes/node_1/jobs/claim?wait_seconds=1");
    assert.equal(received[0]!.headers.authorization, "Bearer device-tok");
    assert.equal(received[0]!.headers["x-morphz-claim-token"], "claim-tok");
    assert.equal(received[0]!.headers["x-morphz-principal"], undefined);
    assert.equal(received[0]!.headers["x-morphz-operator-token"], undefined);
    assert.equal(received[0]!.headers.cookie, undefined);

    // Verify 3) artifact streaming download & upload
    const dlRes = await fetch(`${relayBase}/api/edge/nodes/node_1/jobs/job_1/artifact/download?offset=4`);
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), "artifact-bytes");

    const ulRes = await fetch(`${relayBase}/api/edge/nodes/node_1/jobs/job_1/artifact/upload?part=1`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-morphz-claim-token": "claim-tok" },
      body: "uploaded-chunk",
    });
    assert.equal(ulRes.status, 200);
    assert.equal(received.at(-1)!.body, "uploaded-chunk");

    // Verify config file persisted cleanly and shutdown releases port
    const cfgPath = join(dir, "local-edge-relay.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { enabled: boolean; port: number };
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.port, startedState.listeningPort);
    if (process.platform !== "win32") {
      assert.equal(statSync(cfgPath).mode & 0o077, 0);
    }

    await relay1.shutdown();
    relay1 = undefined;

    // Restart manager and confirm reconcile() restores the exact same persisted port
    relay2 = new LocalEdgeRelayManager({
      directory: dir,
      getRuntimeUrl: () => runtimeUrl,
      interfacesProvider: interfaces,
    });
    const reconciled = await relay2.reconcile();
    assert.equal(reconciled.running, true);
    assert.equal(reconciled.listeningPort, startedState.listeningPort);

    const disabled = await relay2.setEnabled(false);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.running, false);
    assert.equal(disabled.listeningPort, null);
  } finally {
    await relay1?.shutdown().catch(() => {});
    await relay2?.shutdown().catch(() => {});
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
