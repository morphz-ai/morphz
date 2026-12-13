// Run from application/ with node scripts/browser-workspace-switch.mjs.
// Real client, per-session keys, dedicated workers and OPFS. Only the Runtime
// is stubbed. One HTTP/1.1 origin makes a leaked wakeup stream observable.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";

const { output } = await build({
  configFile: false,
  publicDir: false,
  envFile: false,
  logLevel: "error",
  worker: { format: "es" },
  build: {
    write: false,
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: resolve("packages/browser-edge/src/client.ts"),
      preserveEntrySignatures: "strict",
      output: { entryFileNames: "client.js" },
    },
  },
});
const assets = new Map(
  output.map((asset) => ["/" + asset.fileName, asset.code ?? asset.source]),
);
const hash = (text) => createHash("sha256").update(text).digest("hex");
const streams = new Map(); // Count response objects, even duplicates on one node.
const routes = new Map();
const keys = new Set();
const profiles = new Set();
const failures = [];
const jobs = new Map();
const receipts = new Map();
let opened = 0;
let peak = 0;
let resumeWrite;

async function handle(req, res) {
  const path = req.url;
  if (path === "/")
    return res.writeHead(200, { "Content-Type": "text/html" }).end(`
      <script type="module">
        import { BrowserEdgeClient, browserWorkspaceScope } from "/client.js";
        const client = new BrowserEdgeClient();
        window.openSession = async (conversationId) => {
          const subject = { centerId: "center", principalId: "person", projectId: "project", conversationId };
          await client.activateWorkspace(browserWorkspaceScope(subject));
          return client.connect(subject, "test");
        };
        window.deactivate = () => client.activateWorkspace(undefined);
        window.dispose = () => client.close();
      </script>`);
  if (assets.has(path))
    return res
      .writeHead(200, { "Content-Type": "application/javascript" })
      .end(assets.get(path));
  if (path === "/favicon.ico") return res.writeHead(204).end();
  assert.equal(req.headers["x-morphz-token"], "test");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw && JSON.parse(raw);
  const json = (value) =>
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify(value));
  if (path === "/api/platform/browser-edge/bind") {
    const { conversationId, publicKey, profilePublicKey } = body;
    assert.match(publicKey, /^[a-f0-9]{64}$/);
    assert.match(profilePublicKey, /^[a-f0-9]{64}$/);
    const node = "browser-edge-" + hash(conversationId + publicKey);
    if (routes.has(conversationId))
      assert.equal(routes.get(conversationId), node);
    routes.set(conversationId, node);
    keys.add(publicKey);
    profiles.add(profilePublicKey);
    return json({
      node_id: node,
      target_id: node,
      profile_id: "browser-profile-" + hash(profilePublicKey),
    });
  }
  const [, , , , , id, action, jobId, operation] = path.split("/");
  assert.ok([...routes.values()].includes(id));
  if (action === "challenge")
    return json({ challenge_id: "test", nonce: "nonce" });
  if (action === "connect")
    return json({
      token: id,
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
  assert.equal(req.headers["x-morphz-browser-edge-token"], id);
  if (action === "heartbeat") {
    assert.ok(!body.capabilities.includes("browser_use"));
    const profile = body.metadata?.browser_profile?.public_key;
    if (profile) assert.ok(profiles.has(profile));
    return json({
      metadata: {
        browser_profile_id: "browser-profile-" + hash([...profiles][0]),
      },
    });
  }
  assert.equal(action, "jobs");
  if (jobId === "wakeups") {
    streams.set(res, id);
    opened++;
    peak = Math.max(peak, streams.size);
    res.on("close", () => streams.delete(res));
    return res
      .writeHead(200, { "Content-Type": "text/event-stream" })
      .write(": open\n\n");
  }
  const job = jobs.get(id);
  if (jobId.startsWith("claim")) {
    if (!job || job.claimed) return res.writeHead(204).end();
    job.claimed = true;
    return json({ job: job.record });
  }
  assert.equal(jobId, job.record.job_id);
  if (operation === "heartbeat") {
    // Hold a real write before the OPFS commit. Changing conversations
    // must end its SSE subscription without aborting the outstanding job.
    if (jobId === "job-1" && body.side_effect_started)
      await new Promise((resolve) => {
        resumeWrite = resolve;
      });
    job.record.revision++;
    return json(job.record);
  }
  assert.equal(operation, "finish");
  assert.equal(receipts.has(jobId), false);
  receipts.set(jobId, body);
  return res.writeHead(204).end();
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    failures.push(error);
    res.writeHead(500).end();
  });
});

async function work(id, conversation, read) {
  const path = "/workspace/same-name.txt";
  const content = "written by " + conversation;
  const job_id = "job-" + opened;
  jobs.set(id, {
    record: {
      job_id,
      target_id: id,
      provider_node_id: id,
      tool_name: read ? "read" : "write",
      arguments: JSON.stringify(
        read ? { path } : { path, content, mode: "create" },
      ),
      route: {},
      claim_token: "test",
      status: "claimed",
      revision: 1,
    },
  });
  const [stream] = streams.keys();
  stream.write("event: ready\ndata: {}\n\n");
  await expect.poll(() => receipts.has(job_id)).toBe(true);
  const receipt = receipts.get(job_id);
  assert.equal(receipt.status, "succeeded", receipt.error);
  assert.equal(JSON.parse(receipt.output).sha256, hash(content));
}

let browser;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  browser = await chromium.launch();
  const page = await browser.newPage();
  page.on("pageerror", (error) => failures.push(error));
  await page.goto("http://127.0.0.1:" + server.address().port + "/");
  const sequence = ["a", "b", "c", "d", "e", "f", "g", "h", "a", "d"];
  let pendingWrite;
  for (const [index, conversation] of sequence.entries()) {
    const read = routes.has(conversation);
    const id = await page.evaluate(
      (name) => window.openSession(name),
      conversation,
    );
    assert.equal(id, routes.get(conversation));
    await expect.poll(() => [...streams.values()]).toEqual([id]);
    if (index === 0) {
      pendingWrite = work(id, conversation, read);
      await Promise.race([
        pendingWrite,
        expect.poll(() => !!resumeWrite).toBe(true),
      ]);
      assert.ok(resumeWrite);
      continue;
    }
    if (index === 1) {
      resumeWrite();
      await pendingWrite;
    }
    await work(id, conversation, read);
  }
  await page.evaluate(() => window.deactivate());
  await expect.poll(() => streams.size).toBe(0);
  assert.equal(profiles.size, 1);
  assert.equal(keys.size, 8);
  assert.equal(receipts.size, sequence.length);
  assert.equal(opened, sequence.length, "Unexpected stream reconnect");
  await page.evaluate(() => window.dispose());
  assert.deepEqual(failures, []);
  console.log({
    sessions: keys.size,
    opened,
    peak,
    receipts: receipts.size,
    remaining: streams.size,
  });
} finally {
  resumeWrite?.();
  await browser?.close();
  server.close();
  server.closeAllConnections();
}
