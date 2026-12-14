const {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} = require("node:crypto");
const {
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  fstatSync,
  readFileSync,
  closeSync,
  writeFileSync,
} = require("node:fs");
const {
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} = require("node:fs/promises");
const { join, sep } = require("node:path");

const selectionError = "本机文件或文件夹已移动、替换或不可访问，请重新添加。";
const absoluteFilePath = /^(?:\/(?!\/)|[A-Za-z]:[\\/])[^\u0000-\u001f]+$/u;
const scopePart = /^[A-Za-z0-9_.-]{1,200}$/u;
const readFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function createComposerFileSelections(profile, fileLimit, attachmentSizeIssue) {
  let secret;
  function key() {
    if (secret) return secret;
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const path = join(profile, "composer-file-selection.key");
    try {
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const fd = openSync(path, readFlags);
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.size !== 32 ||
        (process.platform !== "win32" &&
          (info.mode & 0o077 || info.uid !== process.getuid()))
      )
        throw new Error("本机文件选择凭据不可用。");
      secret = readFileSync(fd);
      return secret;
    } finally {
      closeSync(fd);
    }
  }
  function sign(scope, body) {
    return createHmac("sha256", key())
      .update(JSON.stringify([scope, body]))
      .digest();
  }
  // Domain separation keeps folder proofs unusable as upload tickets. The
  // nonce makes two deliberate drops of the same directory independent.
  function directorySignature(scope, nonce, root, info) {
    return sign(scope, [
      "task-directory",
      "target-default",
      nonce,
      root,
      String(info.dev),
      String(info.ino),
      String(info.birthtimeNs),
    ]);
  }
  function filePath(value) {
    return (
      typeof value === "string" &&
      value.length <= 4096 &&
      absoluteFilePath.test(value)
    );
  }
  return {
    verifyTaskDirectory(scope, root, info, proof) {
      if (!/^dir\.[a-f0-9]{32}\.[a-f0-9]{64}$/u.test(proof)) return false;
      const [, nonce, signature] = proof.split(".");
      return timingSafeEqual(
        Buffer.from(signature, "hex"),
        directorySignature(scope, nonce, root, info),
      );
    },
    async stage(scope, targetId, files) {
      if (
        !scopePart.test(targetId) ||
        targetId.startsWith("browser-edge-") ||
        !Array.isArray(files) ||
        !files.length ||
        files.length > fileLimit ||
        !files.every(
          (file) =>
            filePath(file?.path) &&
            typeof file.name === "string" &&
            file.name &&
            typeof file.mime === "string",
        )
      )
        throw new Error("请选择此设备上的文件或文件夹。");
      return Promise.all(
        files.map(async (file) => {
          const path = await realpath(file.path).catch(() => {
            throw new Error(selectionError);
          });
          const info = await stat(path, { bigint: true }).catch(() => {
            throw new Error(selectionError);
          });
          const name = file.name.slice(0, 180);
          if (info.isDirectory()) {
            // A trailing native separator identifies a directory on the existing
            // machine-path wire. Never enumerate it or mint an upload ticket.
            const directory = path.endsWith(sep) ? path : path + sep;
            if (!filePath(directory)) throw new Error(selectionError);
            const reference = { kind: "machine", targetId, path: directory, name };
            if (targetId !== "target-default") return reference;
            if (lstatSync(file.path).isSymbolicLink())
              throw new Error("请直接拖入原文件夹。");
            const nonce = randomBytes(16).toString("hex");
            const signature = directorySignature(scope, nonce, path, info);
            return {
              ...reference,
              source: "dir." + nonce + "." + signature.toString("hex"),
            };
          }
          if (!filePath(path) || !info.isFile())
            throw new Error(selectionError);
          const body = Buffer.from(
            JSON.stringify([
              path,
              name,
              file.mime.slice(0, 128),
              String(info.dev),
              String(info.ino),
            ]),
          ).toString("base64url");
          const source = body + "." + sign(scope, body).toString("base64url");
          return { kind: "machine", targetId, path, name, source };
        }),
      );
    },

    async read(scope, source) {
      if (typeof source !== "string" || source.length > 44000)
        throw new Error(selectionError);
      const [body, signature, extra] = source.split(".");
      if (!body || !signature || extra !== undefined || signature.length !== 43)
        throw new Error(selectionError);
      const actual = Buffer.from(signature, "base64url");
      if (actual.length !== 32 || !timingSafeEqual(actual, sign(scope, body)))
        throw new Error(selectionError);
      const [path, name, mime, device, inode] = JSON.parse(
        Buffer.from(body, "base64url").toString(),
      );
      const handle = await open(path, readFlags).catch(() => {
        throw new Error(selectionError);
      });
      try {
        const before = await handle.stat({ bigint: true });
        if (
          !before.isFile() ||
          String(before.dev) !== device ||
          String(before.ino) !== inode
        )
          throw new Error(selectionError);
        const size = Number(before.size);
        const issue = attachmentSizeIssue({ name, size });
        if (issue) throw new Error(issue);
        const data = new Uint8Array(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await handle.read(
            data,
            offset,
            size - offset,
            offset,
          );
          if (!bytesRead) throw new Error(selectionError);
          offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (after.size !== before.size || after.mtimeNs !== before.mtimeNs)
          throw new Error("上传时文件发生了变化，请重试。");
        return { name, mime, data };
      } finally {
        await handle.close();
      }
    },
    async stageDraft(scope, targetId, draft) {
      if (
        !targetId ||
        !scopePart.test(targetId) ||
        targetId.startsWith("browser-edge-") ||
        !draft ||
        typeof draft.key !== "string" ||
        !draft.key.trim() ||
        draft.key.length > 256 ||
        typeof draft.content !== "string"
      )
        throw new Error(selectionError);
      const maxDraftBytes = 2 * 1024 * 1024;
      if (Buffer.byteLength(draft.content, "utf8") > maxDraftBytes)
        throw new Error("暂存草稿体积超出限制（2 MB）。");
      const rawName =
        typeof draft.name === "string"
          ? draft.name
              .replace(/[/\\:*?"<>|\p{Cc}]+/gu, " ")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 180)
          : "";
      const name = rawName
        ? rawName.endsWith(".md")
          ? rawName
          : `${rawName}.md`
        : "新建文档草稿.md";
      const slot = createHash("sha256")
        .update(JSON.stringify([scope, draft.key]))
        .digest("hex")
        .slice(0, 32);
      const dir = join(profile, "staged-drafts");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const filePath = join(dir, `${slot}.md`);
      const tempPath = join(
        dir,
        `.${slot}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
      );
      await writeFile(tempPath, draft.content, { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, filePath);
      return { kind: "machine", targetId, path: filePath, name };
    },
    async readDraft(scope, key) {
      if (typeof key !== "string" || !key.trim() || key.length > 256)
        return null;
      const slot = createHash("sha256")
        .update(JSON.stringify([scope, key]))
        .digest("hex")
        .slice(0, 32);
      const filePath = join(profile, "staged-drafts", `${slot}.md`);
      const info = await stat(filePath).catch((error) => {
        if (error && error.code === "ENOENT") return null;
        throw error;
      });
      if (!info || !info.isFile() || info.size > 2 * 1024 * 1024) return null;
      const content = await readFile(filePath, "utf8").catch((error) => {
        if (error && error.code === "ENOENT") return null;
        throw error;
      });
      return typeof content === "string"
        ? { content, mtimeMs: info.mtimeMs }
        : null;
    },
    async clearDraft(scope, key) {
      if (typeof key !== "string" || !key.trim() || key.length > 256) return;
      const slot = createHash("sha256")
        .update(JSON.stringify([scope, key]))
        .digest("hex")
        .slice(0, 32);
      const filePath = join(profile, "staged-drafts", `${slot}.md`);
      await unlink(filePath).catch((error) => {
        if (error && error.code === "ENOENT") return;
        throw error;
      });
    },
  };
}

function registerComposerFiles(
  ipcMain,
  requireMain,
  application,
  files,
  currentNode,
) {
  async function verify(event, scope, generation) {
    requireMain(event);
    if (
      typeof scope?.projectId !== "string" ||
      !scopePart.test(scope.projectId) ||
      typeof scope?.conversationId !== "string" ||
      !scopePart.test(scope.conversationId) ||
      typeof generation !== "string" ||
      !generation
    )
      throw new Error("本机文件的对话范围无效。");
    const connection = application.current();
    const boot = await connection.call("platform.bootstrap");
    const assertCurrent = () => {
      requireMain(event);
      if (application.current() !== connection || boot.csrfToken !== generation)
        throw new Error("当前连接或登录已变化，请重试。");
    };
    assertCurrent();
    return {
      connection,
      assertCurrent,
      boot,
      scope: [
        boot.centerId,
        boot.principalId,
        scope.projectId,
        scope.conversationId,
      ],
    };
  }
  function handle(channel, operation) {
    ipcMain.handle(channel, async (event, ...args) => {
      requireMain(event);
      try {
        return { value: await operation(event, ...args) };
      } catch (error) {
        return {
          error:
            error?.code &&
            typeof error.code === "string" &&
            error.code.startsWith("E")
              ? selectionError
              : error instanceof Error
                ? error.message
                : "当前无法处理本机文件，请重试。",
        };
      }
    });
  }
  handle(
    "composer-files:stage",
    async (event, scope, generation, selection) => {
      const current = await verify(event, scope, generation);
      const target = await currentNode(current.boot);
      current.assertCurrent();
      if (!target) throw new Error("本机执行节点未连接，请恢复连接后重试。");
      const references = await files.stage(current.scope, target, selection);
      current.assertCurrent();
      return references;
    },
  );
  handle("composer-files:upload", async (event, scope, generation, source) => {
    const current = await verify(event, scope, generation);
    const { name, mime, data } = await files.read(current.scope, source);
    current.assertCurrent();
    const receipt = await current.connection.call(
      "attachment.add",
      { name, ...(mime ? { mime } : {}), data },
      { identityGeneration: generation },
    );
    current.assertCurrent();
    return { assetId: receipt.assetId, mime: receipt.mime, name };
  });
  handle(
    "composer-files:stage-draft",
    async (event, scope, generation, key, name, content) => {
      const current = await verify(event, scope, generation);
      const target = await currentNode(current.boot);
      current.assertCurrent();
      if (!target) throw new Error("本机执行节点未连接，请恢复连接后重试。");
      const reference = await files.stageDraft(current.scope, target, {
        key,
        name,
        content,
      });
      current.assertCurrent();
      return reference;
    },
  );
  handle("composer-files:read-draft", async (event, scope, generation, key) => {
    const current = await verify(event, scope, generation);
    const result = await files.readDraft(current.scope, key);
    current.assertCurrent();
    return result;
  });
  handle("composer-files:clear-draft", async (event, scope, generation, key) => {
    const current = await verify(event, scope, generation);
    await files.clearDraft(current.scope, key);
    current.assertCurrent();
  });
}

module.exports = { createComposerFileSelections, registerComposerFiles };
