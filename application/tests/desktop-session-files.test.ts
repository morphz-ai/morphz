import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  createSessionFileOpener,
} = require("../apps/desktop/local-file-links.cjs");
const {
  registerApplicationBridge,
} = require("../apps/desktop/application-bridge.cjs");
const { registerFileDownloads } = require("../apps/desktop/file-downloads.cjs");

test("Desktop opens the authorized original HTML, never an identically named file from another node", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "morphz-html-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "海风 放映室.html";
  const path = join(root, name);
  const bytes = Buffer.from(
    "<!doctype html><title>海风</title>".padEnd(1_580_675),
  );
  await writeFile(path, bytes);
  const file = {
    name,
    bytes,
    resolvedPath: path,
    sizeBytes: bytes.length,
    targetId: "target-default",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  let local: { id: string; root: string | null } | null = {
    id: file.targetId,
    root: null,
  };
  const opened: string[] = [];
  const opener = createSessionFileOpener({
    localTarget: () => local,
    tempDir: root,
    shell: {
      openPath: async (value: string) => {
        opened.push(value);
        return "";
      },
      showItemInFolder: () => assert.fail("HTML should open"),
    },
  });
  const open = (receipt = file) => opener({}, receipt, () => {});
  assert.deepEqual(await open(), { action: "opened" });
  assert.equal(
    (await open({ ...file, targetId: "other-node" })).action,
    "preview",
  );
  local = null;
  assert.deepEqual(await open(), { action: "preview", file });
  local = { id: "this-edge", root };
  assert.equal((await open()).action, "preview");
  const edge = { ...file, targetId: local.id, resolvedPath: name };
  assert.deepEqual(await open(edge), { action: "opened" });
  await assert.rejects(open({ ...edge, resolvedPath: "../" }), /工作目录/);
  const stale = open(edge);
  local = { id: file.targetId, root: null };
  await assert.rejects(stale, /连接已变化/);
  await writeFile(path, Buffer.alloc(bytes.length, 42));
  await assert.rejects(open(), /已变化/);
  if (process.platform !== "win32") {
    const replacement = join(root, "replacement.html");
    await writeFile(replacement, bytes);
    await rm(path);
    await symlink(replacement, path);
    await assert.rejects(open(), /已变化/);
  }
  assert.deepEqual(opened, [path, path]);
});

test("only explicit opening may use a successful, still-current thread read", async () => {
  const sender = {};
  const handlers = new Map();
  const bind = (key: string, listener: unknown) => handlers.set(key, listener);
  const request = {
    id: "TEST-click",
    method: "session-files.read",
    params: { threadId: "TEST-thread" },
  };
  const file = { targetId: "target-default" };
  const failure = { ok: false, error: { status: 403 } };
  let success = true;
  let connection = {
    invoke: async () => (success ? { ok: true, value: file } : failure),
  };
  const opens: unknown[] = [];
  registerApplicationBridge(
    { handle: bind, on: bind },
    { current: () => connection, invoke: connection.invoke, cancel() {} },
    (event: object) => {
      if (event !== sender) throw new Error("untrusted");
    },
    () => {},
    (_: object, receipt: unknown) => {
      opens.push(receipt);
      return { action: "opened" };
    },
  );
  const read = handlers.get("application:invoke");
  const open = handlers.get("application:open-session-file");
  await read(sender, request);
  await assert.rejects(open({}, request), /untrusted/);
  await assert.rejects(open(sender, { ...request, method: "logout" }), /无效/);
  await assert.rejects(
    open(sender, { ...request, params: { targetId: "other" } }),
    /不一致/,
  );
  success = false;
  assert.deepEqual(await open(sender, request), failure);
  success = true;
  const aborted = open(sender, request);
  handlers.get("application:cancel")(sender, request.id);
  await assert.rejects(aborted, /会话已变化/);
  const stale = open(sender, request);
  connection = { ...connection };
  await assert.rejects(stale, /会话已变化/);
  assert.deepEqual(opens, []);
  assert.deepEqual(await open(sender, request), {
    ok: true,
    value: { action: "opened" },
  });
  assert.deepEqual(opens, [file]);
});

test("native save is limited to app-created blobs and reports interruptions but not user cancellation", () => {
  const session = new EventEmitter();
  const origin = "morphz://app";
  const url = "blob:morphz://app/9248460e-0968-454c-90cc-eb24224bfe32";
  const contents = { getURL: () => origin + "/" };
  const win = { webContents: contents, isDestroyed: () => false };
  let errors = 0;
  registerFileDownloads(session, () => win, origin, {
    showMessageBox: () => errors++,
  });
  function download(
    sender = contents,
    source = origin,
    href = url,
    chain = [href],
  ) {
    let blocked = false;
    let title = "";
    const item = Object.assign(new EventEmitter(), {
      getInitiatorOrigin: () => source,
      getURL: () => href,
      getURLChain: () => chain,
      setSaveDialogOptions: (opts: { title: string }) => {
        title = opts.title;
      },
    });
    session.emit(
      "will-download",
      {
        preventDefault: () => {
          blocked = true;
        },
      },
      item,
      sender,
    );
    assert.equal(title, blocked ? "" : "保存文件");
    return { blocked, item };
  }
  assert.ok(download({ ...contents }).blocked);
  assert.ok(download(contents, "null").blocked);
  assert.ok(download(contents, "https://preview.example").blocked);
  assert.ok(download(contents, origin, "https://example.org/document").blocked);
  assert.ok(download(contents, origin, "blob:null/example").blocked);
  assert.ok(
    download(contents, origin, url, ["https://example.org", url]).blocked,
  );
  const first = download();
  assert.ok(!first.blocked);
  first.item.emit("done", {}, "cancelled");
  assert.equal(errors, 0);
  download().item.emit("done", {}, "interrupted");
  assert.equal(errors, 1);
});
