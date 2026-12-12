import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import { SessionFileDownloads } from "../apps/service/src/session-file-downloads.js";
import { ApplicationSession } from "../packages/application/src/application.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import {
  largeSessionFile,
  type SessionTargetFileStream,
} from "../packages/core/src/session-target-files.js";
import { localAccess } from "../packages/core/src/model.js";

const { createSessionFileOpener } = createRequire(import.meta.url)(
  "../apps/desktop/local-file-links.cjs",
);
const scope = {
  projectId: "TEST-project",
  conversationId: "TEST-original",
  threadId: "thread-1",
  targetId: "remote",
  path: "宣传片.mp4",
};
const block = Buffer.alloc(128 * 1024, 0x37);
function makeBody(size: number, cancelled?: () => void) {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!size) return controller.close();
      const chunk = block.subarray(0, size);
      size -= chunk.length;
      controller.enqueue(chunk);
    },
    cancel: cancelled,
  });
}
function digest(size: number) {
  const hash = createHash("sha256");
  for (; size > 0; size -= block.length) hash.update(block.subarray(0, size));
  return hash.digest("hex");
}
async function checksum(body: AsyncIterable<Uint8Array>) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    hash.update(chunk);
  }
  return [size, hash.digest("hex")];
}
test(
  "authorized 320 MiB file streams through the service into Web and Desktop without a second Edge read",
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "morphz-stream-test-"));
    const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
    const server = createAppServer(workspace, {
      port: 0,
      webRoot: "/nonexistent",
    });
    t.after(async () => {
      server.closeStreams();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      workspace.close();
      await rm(dir, { recursive: true, force: true });
    });
    const size = 320 * 1024 * 1024 + 17;
    const sha256 = digest(size);
    let reads = 0;
    const bridge = {
      state: { sessions: {} },
      config: { url: "http://runtime", token: "test" },
      principalHeaders: () => ({}),
      permissionScope: async () => ({ id: "TEST-session" }),
      runtimeFetch: async (_url: string, init: RequestInit) => {
        reads++;
        assert.equal(
          new Headers(init.headers).get("X-Morphz-File-Delivery"),
          "stream",
        );
        assert.deepEqual(JSON.parse(String(init.body)), {
          path: scope.path,
          thread_id: scope.threadId,
          target_id: scope.targetId,
        });
        return new Response(makeBody(size), {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(size),
            "X-Morphz-File-Name": encodeURIComponent(scope.path),
            "X-Morphz-File-Target-Id": scope.targetId,
            "X-Morphz-File-Sha256": sha256,
            "X-Morphz-File-Size": String(size),
          },
        });
      },
    };
    t.mock.method(
      ApplicationSession.prototype,
      "readSessionTargetFile",
      (raw: unknown, signal: AbortSignal) =>
        RuntimeBridge.prototype.readSessionTargetFile.call(
          bridge as unknown as RuntimeBridge,
          raw,
          localAccess,
          () => {},
          signal,
        ),
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const client = new HttpApplicationClient(origin);
    const boot = (await client.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const options = { identityGeneration: boot.csrfToken };
    const download = (await client.call(
      "session-files.read",
      { ...scope, delivery: "browser" },
      options,
    )) as { ticket: string; kind: string };
    assert.equal(download.kind, "download");
    const url = origin + "/api/session-files/download/" + download.ticket;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), String(size));
    assert.match(response.headers.get("content-disposition")!, /attachment/);
    assert.deepEqual(
      await checksum(response.body! as unknown as AsyncIterable<Uint8Array>),
      [size, sha256],
    );
    assert.equal((await fetch(url)).status, 404);
    assert.equal(reads, 1);
    const file = (await client.call(
      "session-files.read",
      { ...scope, delivery: "stream" },
      options,
    )) as SessionTargetFileStream;
    assert.equal(file.kind, "stream");
    const destination = join(dir, scope.path);
    const open = createSessionFileOpener({
      localTarget: () => null,
      chooseDestination: async (name: string) => {
        assert.equal(name, scope.path);
        return { filePath: destination, canceled: false };
      },
    });
    assert.deepEqual(await open({}, file, () => {}), { action: "saved" });
    assert.deepEqual(await checksum(createReadStream(destination)), [
      size,
      sha256,
    ]);
    assert.equal(reads, 2);
  },
);

test("cancel, corruption, revocation and wrong target never overwrite a destination or leave partial files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "morphz-save-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "saved.mp4");
  await writeFile(filePath, "unchanged");
  const metadata = {
    kind: "stream",
    name: scope.path,
    sizeBytes: 1,
    sha256: digest(1),
  };
  let canceled = true,
    aborted = false;
  const open = createSessionFileOpener({
    localTarget: () => null,
    chooseDestination: async () => ({ filePath, canceled }),
  });
  assert.deepEqual(
    await open(
      {},
      {
        ...metadata,
        body: makeBody(1, () => {
          aborted = true;
        }),
      },
      () => {},
    ),
    { action: "cancelled" },
  );
  assert.equal(aborted, true);
  canceled = false;
  await assert.rejects(
    open({}, { ...metadata, body: makeBody(0) }, () => {}),
    /校验/,
  );
  await assert.rejects(
    open(
      {},
      { ...metadata, sha256: "a".repeat(64), body: makeBody(1) },
      () => {},
    ),
    /校验/,
  );
  let active = true;
  await assert.rejects(
    open({}, { ...metadata, body: makeBody(1) }, () => {
      if (!active) throw Error("revoked");
      active = false;
    }),
    /revoked/,
  );
  // An already aborted read and an abort racing the opening of the output
  // file used to leave a part file behind intermittently.
  for (let attempt = 0; attempt < 10; attempt++) {
    const controller = new AbortController();
    if (attempt === 0) controller.abort();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          c.enqueue(block);
          controller.abort();
        },
      },
      { highWaterMark: attempt % 2 },
    );
    await assert.rejects(
      open(
        {},
        { ...metadata, sizeBytes: 2 * block.length, body },
        () => {},
        "open",
        controller.signal,
      ),
    );
  }
  assert.equal(await readFile(filePath, "utf8"), "unchanged");
  assert.deepEqual(await readdir(dir), ["saved.mp4"]);
  const wrong = new Response(makeBody(1), {
    headers: {
      "X-Morphz-File-Size": String(1024 * 1024 * 33),
      "X-Morphz-File-Target-Id": "other",
      "X-Morphz-File-Sha256": metadata.sha256,
    },
  });
  await assert.rejects(
    largeSessionFile(wrong, { ...scope, delivery: "stream" }),
    /不一致/,
  );
});

test("browser download ticket is single-use, bound to identity and retired on close", () => {
  const downloads = new SessionFileDownloads();
  let cancelled = false;
  const file = {
    body: makeBody(1, () => {
      cancelled = true;
    }),
  } as SessionTargetFileStream;
  const ticket = downloads.reserve(file, "person", "epoch")!;
  assert.equal(downloads.take(ticket, "other", "epoch"), null);
  assert.equal(downloads.take(ticket, "person", "old"), null);
  assert.equal(downloads.take(ticket, "person", "epoch"), file);
  assert.equal(downloads.take(ticket, "person", "epoch"), null);
  downloads.reserve(file, "person", "epoch");
  downloads.close();
  assert.equal(cancelled, true);
});
