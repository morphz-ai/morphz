const { realpath, stat } = require("node:fs/promises");
const { homedir } = require("node:os");
const { isAbsolute, extname, sep, resolve, join } = require("node:path");

function expandHomePath(value) {
  if (typeof value !== "string" || !value.startsWith("~/")) return value;
  if (
    value.length <= 2 ||
    value.startsWith("~//") ||
    /[\u0000-\u001f\u007f\\]/.test(value)
  ) {
    return null;
  }
  const suffix = value.slice(2);
  const stripped = suffix.endsWith("/") ? suffix.slice(0, -1) : suffix;
  if (!stripped) return null;
  const parts = stripped.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  const home = homedir();
  if (!home || !isAbsolute(home)) return null;
  return join(home, suffix);
}

const launchable = new Set([
  ".app",
  ".exe",
  ".com",
  ".bat",
  ".cmd",
  ".command",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".vbs",
  ".js",
  ".jse",
  ".py",
  ".pyw",
  ".rb",
  ".pl",
  ".php",
  ".vbe",
  ".wsf",
  ".wsh",
  ".msi",
  ".msp",
  ".pkg",
  ".dmg",
  ".deb",
  ".rpm",
  ".desktop",
  ".jar",
  ".scpt",
  ".applescript",
  ".workflow",
  ".action",
  ".scptd",
  ".rtfd",
  ".pkgf",
  ".lnk",
  ".url",
  ".webloc",
  ".hta",
  ".scr",
  ".cpl",
]);

/** Only an explicit trusted-main-frame Human click may call this. Never a
 * generic shell/protocol opener, import, filesystem grant or Agent operation. */
function createLocalFileOpener({
  requireMain,
  shell,
  isLocal,
  allowedRoots = null,
  receipt = null,
}) {
  return async (event, value, reveal = false) => {
    requireMain(event);
    if (!isLocal()) throw new Error("远端工作空间的路径不能作为本机文件打开。");
    const candidate =
      !receipt || receipt.kind === "edge-path" ? expandHomePath(value) : value;
    if (
      typeof candidate !== "string" ||
      candidate.length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(candidate) ||
      !isAbsolute(candidate) ||
      /^[\\/]{2}/.test(candidate)
    )
      throw new Error("本地文件地址无效，请使用本机绝对路径。");
    let path, info;
    try {
      path = await realpath(candidate);
      info = await stat(path, { bigint: true });
    } catch (cause) {
      if (cause?.code === "ENOENT" || cause?.code === "ENOTDIR")
        throw new Error("文件不存在或已移动，请核对路径后重试。");
      if (cause?.code === "EACCES" || cause?.code === "EPERM")
        throw new Error("没有权限打开此文件，请检查系统访问权限。");
      throw new Error("本地文件暂时无法读取，请检查路径和磁盘连接。");
    }
    requireMain(event);
    if (!isLocal()) throw new Error("工作空间连接已变化，文件未打开。");
    const roots = typeof allowedRoots === "function" ? allowedRoots() : null;
    if (Array.isArray(roots)) {
      let permitted = false;
      for (const candidate of roots) {
        if (typeof candidate !== "string" || !candidate.trim()) continue;
        try {
          const resolvedRoot = await realpath(candidate);
          const prefix = resolvedRoot.endsWith(sep)
            ? resolvedRoot
            : resolvedRoot + sep;
          if (path === resolvedRoot || path.startsWith(prefix)) {
            permitted = true;
            break;
          }
        } catch {}
      }
      if (!permitted) {
        throw new Error(
          "云端模式下仅允许打开当前本机执行节点工作目录内的文件。",
        );
      }
    }
    if (!info.isFile() && !info.isDirectory())
      throw new Error("此路径不是普通文件或文件夹，不能打开。");
    if (/^[\\/]{2}/.test(path)) throw new Error("不支持远程共享文件地址。");
    if (receipt) {
      // Compare metadata from the authorized descriptor, never hash or copy
      // the user's file. Recheck after resolving the allowed workspace.
      const changed = () => new Error("文件在读取后已变化，请重新打开。");
      const expectDirectory =
        receipt.kind === "local-path" && receipt.entryKind === "directory";
      if (receipt.kind === "local-path") {
        if (expectDirectory) {
          if (
            !info.isDirectory() ||
            path !== candidate ||
            (process.platform !== "win32" &&
              [info.dev, info.ino, info.ctimeNs].join(":") !==
                receipt.unixIdentity)
          )
            throw changed();
        } else {
          if (
            !info.isFile() ||
            path !== candidate ||
            info.size.toString() !== receipt.sizeBytes ||
            info.mtimeNs.toString() !== receipt.modifiedNs ||
            (process.platform !== "win32" &&
              [info.dev, info.ino, info.ctimeNs].join(":") !==
                receipt.unixIdentity)
          )
            throw changed();
        }
      }
      const after = await stat(path, { bigint: true }).catch(() => null);
      if (
        !after ||
        after.isDirectory() !== info.isDirectory() ||
        after.isFile() !== info.isFile() ||
        after.dev !== info.dev ||
        after.ino !== info.ino ||
        after.ctimeNs !== info.ctimeNs ||
        (info.isFile() && after.size !== info.size) ||
        (await realpath(path).catch(() => null)) !== path
      )
        throw changed();
    }
    requireMain(event);
    if (!isLocal()) throw new Error("工作空间连接已变化，文件未打开。");
    if (
      reveal === true ||
      launchable.has(extname(path).toLowerCase()) ||
      launchable.has(extname(value).toLowerCase()) ||
      (info.isFile() && process.platform !== "win32" && info.mode & 0o111n)
    ) {
      shell.showItemInFolder(path);
      return { action: "revealed" };
    }
    const failure = await shell.openPath(path);
    if (failure)
      throw new Error(
        "系统未能打开此文件，请检查默认应用或在文件管理器中打开。",
      );
    return { action: "opened" };
  };
}
const MAX_REMOTE_FILE_BYTES = 32 * 1024 * 1024;
const REMOTE_FILE_CACHE_DIR = "morphz-remote-files";
const REMOTE_FILE_CACHE_LIMIT = 50;
const SCRIPT_PREVIEW_EXTENSIONS = new Set([
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".rb",
  ".pl",
  ".php",
]);
const REMOTE_REVEAL_EXTENSIONS = new Set([
  ".app",
  ".dmg",
  ".pkg",
  ".exe",
  ".msi",
  ".bat",
  ".cmd",
  ".com",
  ".scr",
  ".jar",
  ".command",
  ".workflow",
  ".action",
  ".bin",
  ".run",
  ".deb",
  ".rpm",
  ".appimage",
  ".so",
  ".dylib",
  ".dll",
]);
// A fetched file has no trusted native association. Open only common inert
// documents/media; keep unknown extensions and active source in the preview.
const REMOTE_OPEN_EXTENSIONS = new Set([
  ".pdf",
  ".md",
  ".markdown",
  ".txt",
  ".log",
  ".csv",
  ".tsv",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".avif",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
  ".mp4",
  ".webm",
]);

function sanitizeRemoteFilename(rawName) {
  const base =
    String(rawName ?? "")
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean)
      .pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "file";
  return cleaned.slice(0, 180);
}

function remoteFileExtension(name) {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot).toLowerCase();
}

function createRemoteFileOpener({
  requireMain,
  shell,
  tempDir = require("node:os").tmpdir(),
}) {
  const fs = require("node:fs");
  const nodePath = require("node:path");
  return async (event, rawPayload) => {
    requireMain(event);
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("无效的远程文件请求。");
    }
    const sha256 = String(rawPayload.sha256 ?? "")
      .trim()
      .toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error("远程文件校验摘要无效。");
    }
    const rawBytes = rawPayload.bytes;
    let buf;
    if (rawBytes instanceof Uint8Array) {
      buf = Buffer.from(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      );
    } else if (rawBytes instanceof ArrayBuffer) {
      buf = Buffer.from(rawBytes);
    } else if (ArrayBuffer.isView(rawBytes)) {
      buf = Buffer.from(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      );
    } else {
      throw new Error("远程文件内容格式无效。");
    }
    if (buf.byteLength > MAX_REMOTE_FILE_BYTES) {
      throw new Error("文件超过单次传输上限（32 MiB）。");
    }
    if (
      require("node:crypto").createHash("sha256").update(buf).digest("hex") !==
      sha256
    ) {
      throw new Error("远程文件内容与校验摘要不一致。");
    }
    const safeName = sanitizeRemoteFilename(rawPayload.name);
    const ext = remoteFileExtension(safeName);
    const reveal = REMOTE_REVEAL_EXTENSIONS.has(ext) || launchable.has(ext);
    if (
      SCRIPT_PREVIEW_EXTENSIONS.has(ext) ||
      (!reveal && !REMOTE_OPEN_EXTENSIONS.has(ext))
    ) {
      return { action: "preview" };
    }
    const cacheRoot = nodePath.join(tempDir, REMOTE_FILE_CACHE_DIR);
    fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(cacheRoot, 0o700);
    } catch {}
    const slotDir = nodePath.join(cacheRoot, sha256.slice(0, 16));
    fs.mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(slotDir, 0o700);
    } catch {}
    const targetPath = nodePath.join(slotDir, safeName);
    const stagePath = nodePath.join(
      slotDir,
      `.tmp-${process.pid}-${Date.now()}`,
    );
    fs.writeFileSync(stagePath, buf, { mode: 0o600 });
    fs.renameSync(stagePath, targetPath);
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {}

    // Prune older cache directories beyond REMOTE_FILE_CACHE_LIMIT.
    try {
      const entries = fs
        .readdirSync(cacheRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== sha256.slice(0, 16))
        .map((d) => {
          const full = nodePath.join(cacheRoot, d.name);
          const mtimeMs = fs.statSync(full).mtimeMs;
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of entries.slice(REMOTE_FILE_CACHE_LIMIT - 1)) {
        fs.rmSync(stale.full, { recursive: true, force: true });
      }
    } catch {}

    if (reveal) {
      shell.showItemInFolder(targetPath);
      return { action: "revealed" };
    }
    const openError = await shell.openPath(targetPath);
    if (openError) {
      throw new Error(`无法用系统应用打开文件：${openError}`);
    }
    return { action: "opened" };
  };
}

// A plain path may belong to a different machine, even when both machines
// have that file. Ask for metadata on demand, never probe by opening a copy.
function createFileLinkMenu({ requireMain, current, localTarget, popup }) {
  return async (event, link, identityGeneration) => {
    requireMain(event);
    const connection = current();
    const local = localTarget();
    const unchanged = () => {
      requireMain(event);
      const now = localTarget();
      return (
        current() === connection &&
        local?.id === now?.id &&
        local?.root === now?.root
      );
    };
    const scoped = Boolean(link.projectId && link.conversationId);
    const matches = local && (!link.targetId || link.targetId === local.id);
    let original = false;
    if (
      matches &&
      scoped &&
      (link.threadId || link.rootTurnId || link.targetId)
    ) {
      try {
        const location = await connection.call(
          "session-files.read",
          { ...link, localOpenTargetId: local.id, delivery: "location" },
          { identityGeneration, signal: AbortSignal.timeout(3000) },
        );
        original =
          location.targetId === local.id &&
          location.kind === (local.root === null ? "local-path" : "edge-path");
      } catch {
        // Unavailable or unverified sources never acquire a Finder action.
      }
    } else if (matches && !scoped && !link.threadId && !link.rootTurnId) {
      // Standalone, explicitly local references have no session to query.
      original =
        (isAbsolute(link.path) || link.path.startsWith("~/")) &&
        (local.root === null || !!link.targetId);
    }
    if (!unchanged() || (!original && !scoped)) return null;
    const choice = await popup(original);
    return unchanged() ? choice : null;
  };
}

// A remote file larger than the preview budget goes straight to a private
// sibling of the chosen destination. A failed transfer never replaces it.
async function saveRemoteStream(file, chooseDestination, check, signal) {
  const { createHash, randomUUID } = require("node:crypto");
  const { open, rename, unlink } = require("node:fs/promises");
  const { dirname, join } = require("node:path");
  const { pipeline } = require("node:stream/promises");
  const { Readable } = require("node:stream");
  let stage, handle;
  try {
    if (
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !file.body
    )
      throw new Error("文件下载回执无效。");
    const destination = await chooseDestination(
      sanitizeRemoteFilename(file.name),
    );
    check();
    if (destination.canceled || !destination.filePath)
      return { action: "cancelled" };
    // pipeline can reject on an immediate abort before a lazy writable
    // has opened its file. Own the descriptor before starting the reader.
    signal?.throwIfAborted();
    const candidate = join(
      dirname(destination.filePath),
      `.morphz-${randomUUID()}.part`,
    );
    handle = await open(candidate, "wx", 0o600);
    stage = candidate;
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(
      Readable.fromWeb(file.body),
      async function* (source) {
        for await (const chunk of source) {
          check();
          size += chunk.length;
          if (size > file.sizeBytes) throw new Error("文件长度超过下载回执。");
          hash.update(chunk);
          yield chunk;
        }
      },
      handle.createWriteStream(),
      { signal },
    );
    if (size !== file.sizeBytes || hash.digest("hex") !== file.sha256)
      throw new Error("文件下载不完整或校验失败，请重试。");
    check();
    await rename(stage, destination.filePath);
    stage = undefined;
    return { action: "saved" };
  } finally {
    await handle?.close().catch(() => {});
    if (stage) await unlink(stage).catch(() => {});
    if (file.body && !file.body.locked)
      await file.body.cancel().catch(() => {});
  }
}

function createSessionFileOpener({
  shell,
  tempDir,
  localTarget,
  chooseDestination,
}) {
  return async (event, file, check, intent = "open", signal) => {
    check();
    const reveal = intent === "reveal";
    if (intent === "download" && file.kind !== "stream") {
      if (file.kind || !(file.bytes instanceof Uint8Array))
        throw new Error("下载未返回文件内容。");
      // Small replies have already been verified by the buffered reader.
      // Explicit downloads always use Save As, including for playable media.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(file.bytes);
          controller.close();
        },
      });
      return saveRemoteStream(
        { ...file, body },
        chooseDestination,
        check,
        signal,
      );
    }
    if (file.kind === "stream" && !reveal)
      return saveRemoteStream(file, chooseDestination, check, signal);
    if (reveal && !["local-path", "edge-path"].includes(file.kind))
      throw new Error("请在文件所在的电脑上定位原文件。");
    const local = localTarget();
    if (file.kind) {
      if (
        !local ||
        file.targetId !== local.id ||
        file.kind !== (local.root === null ? "local-path" : "edge-path")
      )
        throw new Error("本机文件来源与当前执行节点不一致。");
      let path = file.resolvedPath;
      // Rust canonicalizes Windows drive paths to the extended namespace.
      // Normalize that prefix only for local drives, never UNC or device paths.
      if (
        process.platform === "win32" &&
        file.kind === "local-path" &&
        /^\\\\\?\\[a-z]:\\/i.test(path)
      )
        path = path.slice(4);
      if (file.kind === "edge-path" && typeof path === "string" && path.startsWith("~/")) {
        const expanded = expandHomePath(path);
        if (!expanded)
          throw new Error("本地文件地址无效，请使用本机绝对路径。");
        path = expanded;
      }
      if (local.root && !isAbsolute(path)) path = resolve(local.root, path);
      const openOriginal = createLocalFileOpener({
        requireMain: check,
        shell,
        isLocal: () => {
          const now = localTarget();
          return now?.id === local.id && now.root === local.root;
        },
        allowedRoots: () => (local.root === null ? null : [local.root]),
        receipt: file,
      });
      return openOriginal(event, path, reveal);
    }
    const openCopy = createRemoteFileOpener({
      requireMain: check,
      shell,
      tempDir,
    });
    const result = await openCopy(event, file);
    return result.action === "preview" ? { ...result, file } : result;
  };
}

module.exports = {
  expandHomePath,
  launchable,
  createFileLinkMenu,
  createLocalFileOpener,
  createRemoteFileOpener,
  createSessionFileOpener,
};
