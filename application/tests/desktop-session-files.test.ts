import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { readNativeLocation } from "../packages/core/src/session-target-files.js";
import { partitionLocalDropFiles } from "../apps/web/src/MessageAttachments.js";

const require = createRequire(import.meta.url);
const {
  createFileLinkMenu,
  createSessionFileOpener,
} = require("../apps/desktop/local-file-links.cjs");
const {
  registerApplicationBridge,
} = require("../apps/desktop/application-bridge.cjs");
const { registerFileDownloads } = require("../apps/desktop/file-downloads.cjs");

async function nativeReceipt(path: string) {
  const info = await stat(path, { bigint: true });
  return {
    kind: "local-path",
    targetId: "target-default",
    resolvedPath: path,
    sizeBytes: info.size.toString(),
    modifiedNs: info.mtimeNs.toString(),
    unixIdentity: [info.dev, info.ino, info.ctimeNs].join(":"),
  };
}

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
  const original = await nativeReceipt(path);
  const open = (receipt: object = original) => opener({}, receipt, () => {});
  assert.deepEqual(await open(), { action: "opened" });
  assert.equal(
    (await open({ ...file, targetId: "other-node" })).action,
    "preview",
  );
  await assert.rejects(open({ ...original, targetId: "other-node" }), /来源/);
  local = null;
  await assert.rejects(open(), /来源/);
  assert.deepEqual(await open(file), { action: "preview", file });
  local = { id: "this-edge", root };
  assert.equal((await open(file)).action, "preview");
  const edge = { kind: "edge-path", targetId: local.id, resolvedPath: name };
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

test("native open uses only metadata at and beyond the transfer budget", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "morphz-native-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "TEST 大视频.mp4");
  await writeFile(path, "");
  const opened: string[] = [];
  const revealed: string[] = [];
  const open = createSessionFileOpener({
    localTarget: () => ({ id: "target-default", root: null }),
    tempDir: root,
    shell: {
      showItemInFolder: (value: string) => revealed.push(value),
      openPath: async (value: string) => {
        opened.push(value);
        return "";
      },
    },
  });
  for (const size of [0, 32 * 1024 * 1024, 32 * 1024 * 1024 + 1, 110_358_389]) {
    await truncate(path, size);
    const receipt = await nativeReceipt(path);
    if (process.platform === "win32") receipt.resolvedPath = "\\\\?\\" + path;
    assert.deepEqual(await open({}, receipt, () => {}), { action: "opened" });
    assert.deepEqual(await open({}, receipt, () => {}, "reveal"), {
      action: "revealed",
    });
    await assert.rejects(
      open({}, { ...receipt, modifiedNs: "-1" }, () => {}, "reveal"),
      /已变化/,
    );
    await assert.rejects(
      open({}, { ...receipt, modifiedNs: "-1" }, () => {}),
      /已变化/,
    );
  }
  assert.deepEqual(opened, [path, path, path, path]);
  assert.deepEqual(revealed, [path, path, path, path]);
});

test("Desktop only offers Finder for the machine that produced the message, including plain paths", async () => {
  const local = { id: "target-default", root: null };
  const edge = { id: "my-mac", root: "/workspace" };
  const link = {
    projectId: "p",
    conversationId: "c",
    threadId: "original-thread",
    rootTurnId: "original-turn",
    path: "/workspace/movie.mp4",
  };
  const menus: boolean[] = [];
  const requests: unknown[] = [];
  let node: { id: string; root: string | null } | null = local;
  let receipt: unknown = { kind: "local-path", targetId: local.id };
  let switchDuringLookup = false;
  let switchDuringMenu = false;
  const sender = {};
  const source = {
    call: async (
      method: string,
      params: unknown,
      options: { identityGeneration: string },
    ) => {
      requests.push({ method, params, generation: options.identityGeneration });
      if (switchDuringLookup) node = null;
      if (receipt instanceof Error) throw receipt;
      return receipt;
    },
  };
  const menu = createFileLinkMenu({
    requireMain: (event: object) => {
      if (event !== sender) throw Error("untrusted");
    },
    current: () => source,
    localTarget: () => node,
    popup: (canReveal: boolean) => {
      menus.push(canReveal);
      if (switchDuringMenu) node = edge;
      return canReveal ? "reveal" : "download";
    },
  });
  await assert.rejects(menu({}, link), /untrusted/);
  assert.equal(await menu(sender, link, "active"), "reveal");
  assert.deepEqual(requests, [
    {
      method: "session-files.read",
      params: { ...link, localOpenTargetId: local.id, delivery: "location" },
      generation: "active",
    },
  ]);
  assert.equal(
    await menu(sender, { ...link, targetId: "another-mac" }),
    "download",
  );
  assert.equal(
    requests.length,
    1,
    "explicitly remote links need no location check",
  );
  receipt = Error("original node is remote");
  assert.equal(await menu(sender, link), "download");
  receipt = { kind: "edge-path", targetId: "another-mac" };
  node = edge;
  assert.equal(await menu(sender, link), "download");
  receipt = { kind: "local-path", targetId: edge.id };
  assert.equal(await menu(sender, link), "download");
  receipt = { kind: "edge-path", targetId: edge.id };
  assert.equal(await menu(sender, link), "reveal");
  assert.equal(
    await menu(sender, { ...link, threadId: undefined, rootTurnId: undefined }),
    "download",
  );
  assert.equal(await menu(sender, { path: link.path }), null);
  switchDuringLookup = true;
  assert.equal(await menu(sender, link), null);
  assert.equal(await menu(sender, link), "download");
  assert.deepEqual(menus, [
    true,
    false,
    false,
    false,
    false,
    true,
    false,
    false,
  ]);
  node = local;
  assert.equal(await menu(sender, { path: process.cwd() }), "reveal");
  switchDuringMenu = true;
  assert.equal(await menu(sender, { path: process.cwd() }), null);
});

test("remote Save As does not open a player or reveal a cached copy even for small video files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "morphz-save-video-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "movie.mp4");
  const open = createSessionFileOpener({
    localTarget: () => null,
    chooseDestination: async () => ({ canceled: false, filePath: path }),
  });
  for (const bytes of [Buffer.from("TEST video"), Buffer.alloc(0)]) {
    const file = {
      bytes,
      name: "movie.mp4",
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    await assert.rejects(
      open({}, file, () => {}, "reveal"),
      /所在的电脑/,
    );
    assert.deepEqual(await open({}, file, () => {}, "download"), {
      action: "saved",
    });
    assert.deepEqual(await readFile(path), bytes);
  }
});

test("native receipts require a positive match on the local target and never substitute a different Edge path", async () => {
  const request = {
    projectId: "p",
    conversationId: "c",
    threadId: "t",
    path: "test.mp4",
    localOpenTargetId: "this-edge",
  };
  const receipt = {
    kind: "edge-path",
    targetId: "this-edge",
    resolvedPath: "test.mp4",
  };
  const response = (body: unknown) => Response.json(body);
  assert.deepEqual(
    await readNativeLocation(response(receipt), request),
    receipt,
  );
  for (const body of [
    { ...receipt, targetId: "other" },
    { ...receipt, resolvedPath: "other.mp4" },
    { ...receipt, bytes: [1] },
    "x".repeat(17000),
  ]) {
    await assert.rejects(readNativeLocation(response(body), request), /不一致/);
  }
  await assert.rejects(
    readNativeLocation(response(receipt), {
      ...request,
      localOpenTargetId: undefined,
    }),
    /不一致/,
  );
  await assert.rejects(
    readNativeLocation(response(receipt), { ...request, targetId: "other" }),
    /不一致/,
  );
  assert.equal(await readNativeLocation(new Response("bytes"), request), null);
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
  const file = { kind: "local-path", targetId: "target-default" };
  const failure = { ok: false, error: { status: 403 } };
  let success = true;
  let connection = {
    invoke: async (query: { params: { localOpenTargetId?: string } }) => {
      assert.equal(query.params.localOpenTargetId, "target-default");
      return success ? { ok: true, value: file } : failure;
    },
  };
  const opens: unknown[] = [];
  registerApplicationBridge(
    { handle: bind, on: bind },
    {
      current: () => connection,
      invoke: async () => ({ ok: true, value: file }),
      cancel() {},
    },
    (event: object) => {
      if (event !== sender) throw new Error("untrusted");
    },
    () => {},
    (_: object, receipt: unknown) => {
      opens.push(receipt);
      return { action: "opened" };
    },
    () => ({ id: "target-default", root: null }),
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
  assert.deepEqual(
    await open(sender, {
      ...request,
      params: { ...request.params, localOpenTargetId: "renderer-override" },
    }),
    {
      ok: true,
      value: { action: "opened" },
    },
  );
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

test("transient OS drops (macOS screencaptureui TemporaryItems) are detected and uploaded as attachments", async () => {
  const preloadSource = await readFile(
    resolve("apps/desktop/preload.cjs"),
    "utf8",
  );
  const fnMatch = preloadSource.match(
    /function isTransientLocalDropPath\(filePath\) \{[\s\S]*?\n\}/,
  );
  assert.ok(fnMatch, "Expected isTransientLocalDropPath in preload.cjs");
  const isTransientLocalDropPath = vm.runInNewContext(
    `(${fnMatch![0]})`,
  ) as (p: string) => boolean;

  assert.equal(
    isTransientLocalDropPath(
      "/private/var/folders/ql/abc123/T/TemporaryItems/NSIRD_screencaptureui_ZVXp3s/截屏2026-12-15 08.44.44.png",
    ),
    true,
  );
  assert.equal(
    isTransientLocalDropPath(
      "/var/folders/ql/abc123/T/TemporaryItems/NSIRD_preview_99/a.pdf",
    ),
    true,
  );
  assert.equal(
    isTransientLocalDropPath("/Users/shafreeck/Desktop/截屏2026-12-15 08.44.44.png"),
    false,
  );
  assert.equal(
    isTransientLocalDropPath("/Users/shafreeck/Codes/Morphz/README.md"),
    false,
  );

  const shot = new File(["png"], "截屏.png", { type: "image/png" });
  const doc = new File(["md"], "README.md", { type: "text/markdown" });
  const partitioned = partitionLocalDropFiles([shot, doc], (f) => f === shot);
  assert.deepEqual(partitioned.transient, [shot]);
  assert.deepEqual(partitioned.persistent, [doc]);
});

test("Desktop opens authorized local directory receipts, reveals .app bundles, and rejects swapped directory entries", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const root = await realpath(await mkdtemp(join(tmpdir(), "morphz-dir-receipt-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "whitepaper-2026-12");
  const appBundle = join(root, "Demo.app");
  const plainFile = join(root, "file.txt");
  await mkdir(folder);
  await mkdir(appBundle);
  await writeFile(plainFile, "not a directory");

  const dirStat = await stat(folder, { bigint: true });
  const dirReceipt = {
    kind: "local-path" as const,
    targetId: "target-default",
    resolvedPath: folder,
    sizeBytes: dirStat.size.toString(),
    modifiedNs: dirStat.mtimeNs.toString(),
    unixIdentity: [dirStat.dev, dirStat.ino, dirStat.ctimeNs].join(":"),
    entryKind: "directory" as const,
  };

  // readNativeLocation accepts optional entryKind: "directory".
  const parsed = await readNativeLocation(
    new Response(JSON.stringify(dirReceipt), {
      headers: { "content-type": "application/json" },
    }),
    {
      projectId: "p",
      conversationId: "c",
      path: "~/Codes/whitepaper-2026-12/",
      delivery: "location",
      localOpenTargetId: "target-default",
    },
  );
  assert.deepEqual(parsed, dirReceipt);

  const opened: string[] = [];
  const revealed: string[] = [];
  const opener = createSessionFileOpener({
    localTarget: () => ({ id: "target-default", root: null }),
    tempDir: root,
    shell: {
      openPath: async (value: string) => {
        opened.push(value);
        return "";
      },
      showItemInFolder: (value: string) => revealed.push(value),
    },
  });

  assert.deepEqual(await opener({}, dirReceipt, () => {}), { action: "opened" });
  assert.deepEqual(await opener({}, dirReceipt, () => {}, "reveal"), {
    action: "revealed",
  });

  // A receipt claiming directory pointing to a regular file must fail closed.
  await assert.rejects(
    opener({}, { ...dirReceipt, resolvedPath: plainFile }, () => {}),
    /已变化/,
  );
  // A stale inode / ctime mismatch must fail closed.
  await assert.rejects(
    opener({}, { ...dirReceipt, unixIdentity: "0:0:0" }, () => {}),
    /已变化/,
  );
  // .app bundles must still reveal instead of launch even with a directory receipt.
  const appStat = await stat(appBundle, { bigint: true });
  const appReceipt = {
    ...dirReceipt,
    resolvedPath: appBundle,
    sizeBytes: appStat.size.toString(),
    modifiedNs: appStat.mtimeNs.toString(),
    unixIdentity: [appStat.dev, appStat.ino, appStat.ctimeNs].join(":"),
  };
  assert.deepEqual(await opener({}, appReceipt, () => {}), {
    action: "revealed",
  });

  assert.deepEqual(opened, [folder]);
  assert.deepEqual(revealed, [folder, appBundle]);

  // Standalone home-relative path menu allows Finder reveal on local target.
  const menu = createFileLinkMenu({
    requireMain: () => {},
    current: () => null,
    localTarget: () => ({ id: "target-default", root: null }),
    popup: (canReveal: boolean) => (canReveal ? "reveal" : null),
  });
  assert.equal(await menu({}, { path: "~/Codes/whitepaper-2026-12/" }), "reveal");
});
