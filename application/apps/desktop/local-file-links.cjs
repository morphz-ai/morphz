const { realpath, stat, open } = require("node:fs/promises");
const { isAbsolute, extname, sep, resolve } = require("node:path");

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
  return async (event, value) => {
    requireMain(event);
    if (!isLocal()) throw new Error("远端工作空间的路径不能作为本机文件打开。");
    if (
      typeof value !== "string" ||
      value.length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(value) ||
      !isAbsolute(value) ||
      /^[\\/]{2}/.test(value)
    )
      throw new Error("本地文件地址无效，请使用本机绝对路径。");
    let path, info;
    try {
      path = await realpath(value);
      info = await stat(path);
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
      // The embedded Runtime returns a canonical path. Never resolve a
      // replacement link at the same name into a second, different path.
      if (!roots && path !== value)
        throw new Error("文件在读取后已变化，请重新打开。");
      try {
        await verifyOriginalFile(path, info, receipt);
      } catch (error) {
        if (error.code) throw new Error("文件在读取后已变化，请重新打开。");
        throw error;
      }
    }
    requireMain(event);
    if (!isLocal()) throw new Error("工作空间连接已变化，文件未打开。");
    if (
      launchable.has(extname(path).toLowerCase()) ||
      launchable.has(extname(value).toLowerCase()) ||
      (info.isFile() && process.platform !== "win32" && info.mode & 0o111)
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
      throw new Error("文件超过单次打开上限（32 MiB）。");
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

// A path can be replaced after Runtime authorized the read. Verify against
// the receipt in bounded chunks and never follow a replacement symlink.
async function verifyOriginalFile(path, info, file) {
  const changed = () => new Error("文件在读取后已变化，请重新打开。");
  if (
    !info.isFile() ||
    info.size !== file.sizeBytes ||
    info.size > MAX_REMOTE_FILE_BYTES
  )
    throw changed();
  const { constants } = require("node:fs");
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.ino !== info.ino ||
      current.dev !== info.dev
    )
      throw changed();
    const digest = require("node:crypto").createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let size = 0;
    while (size < info.size) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, info.size - size),
      );
      if (!bytesRead) throw changed();
      digest.update(chunk.subarray(0, bytesRead));
      size += bytesRead;
    }
    const after = await stat(path);
    if (
      digest.digest("hex") !== file.sha256 ||
      after.ino !== info.ino ||
      after.dev !== info.dev ||
      after.size !== info.size ||
      after.ctimeMs !== info.ctimeMs ||
      (await realpath(path)) !== path
    )
      throw changed();
  } finally {
    await handle.close();
  }
}

// target-default is local only for the embedded center. In cloud mode the
// connected Edge must be this machine and its real workspace is the boundary.
function createSessionFileOpener({ shell, tempDir, localTarget }) {
  return async (event, file, check) => {
    check();
    const local = localTarget();
    if (local && file.targetId === local.id) {
      let path = file.resolvedPath;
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
      return openOriginal(event, path);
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
  createLocalFileOpener,
  createRemoteFileOpener,
  createSessionFileOpener,
};
