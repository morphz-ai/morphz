import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { createAppServer } from "../apps/service/src/http.js";
import { WorkspaceStore } from "../apps/service/src/store.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { localAccess } from "../packages/core/src/model.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";

function rawHttpGet(
  origin: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  const target = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("HTTP transport negotiates br/gzip for >=1024B static/JSON responses and skips small responses", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-http-compression-"));
  const webRoot = join(directory, "web");
  const filename = join(directory, "workspace.sqlite");
  const store = new WorkspaceStore(filename, { mode: "transport" });
  const domains = await openApplicationDomainsHost(directory, store);
  const largeHtml = "<html><body>" + "morphz-payload-".repeat(200) + "</body></html>";
  const smallText = "ok";
  writeFileSync(
    join(directory, "index.html"),
    largeHtml,
  );
  const { mkdirSync } = await import("node:fs");
  mkdirSync(webRoot, { recursive: true });
  mkdirSync(join(webRoot, "assets"), { recursive: true });
  writeFileSync(join(webRoot, "index.html"), largeHtml);
  writeFileSync(join(webRoot, "tiny.txt"), smallText);
  writeFileSync(join(webRoot, "assets", "app-test.js"), "console.log('ok');\n");
  const server = createAppServer(store, {
    port: 0,
    webRoot,
    platformWork: domains.work,
    platformDocuments: domains.content,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const brRes = await rawHttpGet(origin, "/", { "Accept-Encoding": "br, gzip" });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers["cache-control"], "no-cache, no-store, must-revalidate");
  assert.equal(brRes.headers["content-encoding"], "br");
  assert.match(String(brRes.headers.vary), /Accept-Encoding/i);
  assert.equal(brotliDecompressSync(brRes.body).toString("utf8"), largeHtml);

  const gzipRes = await rawHttpGet(origin, "/", { "Accept-Encoding": "gzip" });
  assert.equal(gzipRes.status, 200);
  assert.equal(gzipRes.headers["cache-control"], "no-cache, no-store, must-revalidate");
  assert.equal(gzipRes.headers["content-encoding"], "gzip");
  assert.equal(gunzipSync(gzipRes.body).toString("utf8"), largeHtml);

  const assetRes = await rawHttpGet(origin, "/assets/app-test.js");
  assert.equal(assetRes.status, 200);
  assert.equal(
    assetRes.headers["cache-control"],
    "public, max-age=31536000, immutable",
  );

  const tinyRes = await rawHttpGet(origin, "/tiny.txt", {
    "Accept-Encoding": "br, gzip",
  });
  assert.equal(tinyRes.status, 200);
  assert.equal(tinyRes.headers["cache-control"], "no-cache");
  assert.equal(tinyRes.headers["content-encoding"], undefined);
  assert.equal(tinyRes.body.toString("utf8"), smallText);
});

test("HTTP /api/assets/:sha256 returns strong ETag and 304 Not Modified on If-None-Match", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-http-etag-"));
  const filename = join(directory, "workspace.sqlite");
  const store = new WorkspaceStore(filename);
  const domains = await openApplicationDomainsHost(directory, store);
  await domains.content.authority.withSession(
    localAccess,
    () => {},
    (actor) =>
      domains.content.platform.createProject(actor, {
        commandId: randomUUID(),
        projectId: "etag-project",
        title: "ETag Test",
      }),
  );
  const server = createAppServer(store, {
    port: 0,
    webRoot: "/nonexistent",
    platformWork: domains.work,
    platformDocuments: domains.content,
    images: domains.images,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const client = new HttpApplicationClient(origin);
  const boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
  const options = { identityGeneration: boot.csrfToken };
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLytQAAAABJRU5ErkJggg==",
    "base64",
  );
  const sha256 = createHash("sha256").update(png).digest("hex");
  const uploaded = (await client.call("asset.add", png, options)) as {
    assetId: string;
  };
  assert.equal(uploaded.assetId, sha256);
  await client.call(
    "images.create",
    {
      commandId: randomUUID(),
      objectId: "etag-image",
      projectId: "etag-project",
      title: "ETag Image",
      assetId: sha256,
      alt: "ETag",
    },
    options,
  );

  const first = await rawHttpGet(origin, `/api/assets/${sha256}`, {
    Origin: origin,
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.etag, `"${sha256}"`);
  assert.equal(first.headers["cache-control"], "private, no-cache");
  assert.deepEqual(first.body, png);

  const notModified = await rawHttpGet(origin, `/api/assets/${sha256}`, {
    Origin: origin,
    "If-None-Match": `"${sha256}"`,
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.etag, `"${sha256}"`);
  assert.equal(notModified.body.byteLength, 0);
});
