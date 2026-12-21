import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  parse,
  relative,
  resolve,
} from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { DomainError, type AccessContext } from "../../core/src/model.js";
import {
  localFileReferenceSchema,
  type LocalFileReference,
  type LocalFileView,
  directoryGrantSchema,
  type DirectoryGrant,
} from "../../core/src/local-files.js";
import { readTextEnd } from "./read-text-end.js";
import { extractPdf } from "./pdf.js";
import type { BigIntStats, Stats } from "node:fs";

export const PRINCIPAL_DIRECTORY_PROJECT_ID = "__principal__";

const grantSchema = z
  .object({
    id: z.uuid(),
    root: z.string(),
    projectId: z.string(),
    principalId: z.string(),
    directory: z.boolean(),
    device: z.number(),
    inode: z.number(),
    // Lossless 64-bit string identity for Windows NTFS/ReFS & large POSIX IDs.
    deviceStr: z.string().regex(/^\d+$/).optional(),
    inodeStr: z.string().regex(/^\d+$/).optional(),
    conversationId: z.string().min(1).max(100).optional(),
    projectScope: z.literal(true).optional(),
    principalScope: z.literal(true).optional(),
    access: z.literal("read-write").optional(),
  })
  .strict();
const savedSchema = z
  .object({
    version: z.literal(1),
    centerId: z.uuid(),
    grants: z.array(grantSchema).max(200),
  })
  .strict();
const hash = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const blockedParts = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".ssh",
  ".aws",
  ".gnupg",
  ".codex",
  ".config",
]);
function permitted(path: string) {
  const parts = path.split(/[\\/]/);
  return !parts.some(
    (part) =>
      blockedParts.has(part.toLowerCase()) ||
      /^\.env(?:\.|$)/i.test(part) ||
      /^\.morphz-write-/i.test(part) ||
      /\.(?:pem|key|p12|pfx|sqlite|db)$/i.test(part),
  );
}

export type VerifyTaskDirectory = (
  scope: string[],
  root: string,
  info: BigIntStats,
  proof: string,
) => boolean;

export type WorkspaceDirectoryGrant = {
  grantId: string;
  root: string;
  name: string;
  scope: "principal" | "project" | "conversation";
  projectId: string;
  conversationId?: string;
};

function validWritePath(root: string) {
  return (
    Buffer.byteLength(root) <= 4096 &&
    root.trim() === root &&
    !/[\p{Cc}]/u.test(root)
  );
}

function broadRoot(root: string) {
  return [
    parse(root).root,
    homedir(),
    "/Users",
    "/System",
    "/Library",
    "/private",
    "/private/var",
    "/usr",
    "/etc",
  ].includes(root);
}

/** Local, on-demand references. Never copies content, indexes it, watches it,
 * uploads it, or changes the source. Only the native picker calls select(). */
export class LocalFiles {
  private saved: z.infer<typeof savedSchema>;
  constructor(
    private file: string,
    centerId: string,
    private readonly verifyTaskDirectory?: VerifyTaskDirectory,
  ) {
    try {
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 1_000_000 ||
        (process.platform !== "win32" && stat.mode & 0o077)
      )
        throw new Error("本地文件引用记录权限无效。");
      this.saved = savedSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      if (this.saved.centerId !== centerId)
        throw new Error("文件引用不属于当前工作空间。");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      this.saved = { version: 1, centerId, grants: [] };
    }
  }
  get storagePath(): string {
    return this.file;
  }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = this.file + "." + randomUUID();
    writeFileSync(temporary, JSON.stringify(this.saved), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, this.file);
  }
  select(
    path: string,
    projectId: string,
    access: AccessContext,
  ): LocalFileView {
    return this.remember(path, projectId, access);
  }
  // A drag is never saved as a setting. Verify the actual directory again
  // after any time spent in a draft, an upload, or the durable outbox.
  validateTaskDirectory(
    root: string,
    proof: string,
    projectId: string,
    conversationId: string,
    author: AccessContext,
  ) {
    try {
      if (
        this.verifyTaskDirectory &&
        isAbsolute(root) &&
        !broadRoot(root) &&
        validWritePath(root) &&
        realpathSync(root) === root
      ) {
        const info = lstatSync(root, { bigint: true });
        if (
          info.isDirectory() &&
          this.verifyTaskDirectory(
            [this.saved.centerId, author.principalId, projectId, conversationId],
            root,
            info,
            proof,
          )
        )
          return;
      }
    } catch {
      // The original selection may have moved or become inaccessible.
    }
    throw new DomainError(
      "forbidden",
      "文件夹已变化或授权无效，请重新拖入原文件夹。",
    );
  }
  private remember(
    path: string,
    projectId: string,
    access: AccessContext,
    conversationId?: string,
    projectScope = false,
    principalScope = false,
  ): LocalFileView {
    const writing = conversationId !== undefined || projectScope || principalScope;
    if (!isAbsolute(path) || lstatSync(path).isSymbolicLink())
      throw new Error("请直接选择原文件或目录。");
    const root = realpathSync(path);
    const info = lstatSync(root, { bigint: true });
    const deviceStr = info.dev.toString();
    const inodeStr = info.ino.toString();
    const deviceNum = Number(info.dev);
    const inodeNum = Number(info.ino);
    if (
      (!info.isFile() && !info.isDirectory()) ||
      (writing && !info.isDirectory()) ||
      (!writing && !permitted(root)) ||
      (writing && !validWritePath(root)) ||
      broadRoot(root)
    )
      throw new Error("请选择具体的工作文件或目录，不开放系统目录或凭据。");
    const effectiveProjectId = principalScope
      ? PRINCIPAL_DIRECTORY_PROJECT_ID
      : projectId;
    const matchesIdentity = (g: z.infer<typeof grantSchema>) =>
      g.deviceStr && g.inodeStr
        ? g.deviceStr === deviceStr && g.inodeStr === inodeStr
        : g.device === deviceNum && g.inode === inodeNum;
    const existing = this.saved.grants.find(
      (g) =>
        g.root === root &&
        g.projectId === effectiveProjectId &&
        g.principalId === access.principalId &&
        g.conversationId === conversationId &&
        Boolean(g.projectScope) === projectScope &&
        Boolean(g.principalScope) === principalScope &&
        matchesIdentity(g),
    );
    const grant = existing ?? {
      id: randomUUID(),
      root,
      projectId: effectiveProjectId,
      principalId: access.principalId,
      directory: info.isDirectory(),
      device: deviceNum,
      inode: inodeNum,
      deviceStr,
      inodeStr,
      ...(principalScope
        ? { principalScope: true as const, access: "read-write" as const }
        : projectScope
          ? { projectScope: true as const, access: "read-write" as const }
          : conversationId !== undefined
            ? { conversationId, access: "read-write" as const }
            : {}),
    };
    if (!existing) {
      if (this.saved.grants.length >= 200)
        throw new Error("本机文件引用已达上限，请先关闭不再使用的引用。");
      this.saved.grants.push(grant);
    }
    try {
      // Directory authorization does not scan or preview its contents.
      const view: LocalFileView = writing
        ? {
            location: root,
            reference: {
              grantId: grant.id,
              path: "",
              name: basename(root),
              kind: "directory",
              version: hash(`${info.dev}:${info.ino}`),
            },
          }
        : this.read(grant.id, "", projectId, access);
      if (!writing) this.save();
      return view;
    } catch (e) {
      if (!existing)
        this.saved.grants = this.saved.grants.filter((g) => g !== grant);
      throw e;
    }
  }
  private directoryView(grant: z.infer<typeof grantSchema>): DirectoryGrant {
    return {
      grantId: grant.id,
      name: basename(grant.root),
      path: grant.root,
      access: "read-write",
      ...(grant.principalScope
        ? { scope: "principal" as const }
        : grant.projectScope
          ? { scope: "project" as const }
          : {}),
    };
  }
  principalDirectories(access: AccessContext): DirectoryGrant[] {
    const result: DirectoryGrant[] = [];
    for (const g of this.saved.grants) {
      if (
        g.principalScope !== true ||
        g.principalId !== access.principalId ||
        g.access !== "read-write" ||
        !g.directory
      ) {
        continue;
      }
      try {
        const info = lstatSync(g.root, { bigint: true });
        if (info.ino <= 0n) continue;
        const devMatches = g.deviceStr
          ? info.dev.toString() === g.deviceStr
          : info.dev === BigInt(g.device);
        const inoMatches = g.inodeStr
          ? info.ino.toString() === g.inodeStr
          : info.ino === BigInt(g.inode);
        if (
          info.isSymbolicLink() ||
          realpathSync(g.root) !== g.root ||
          !devMatches ||
          !inoMatches
        ) {
          continue;
        }
        result.push(this.directoryView(g));
      } catch {
        // Skip deleted or inaccessible grants so chat continues gracefully.
      }
    }
    return result;
  }
  projectDirectories(projectId: string, access: AccessContext) {
    return this.saved.grants
      .filter(
        (g) =>
          g.projectId === projectId &&
          g.projectScope === true &&
          !g.principalScope &&
          g.principalId === access.principalId &&
          g.access === "read-write",
      )
      .map((g) => this.directoryView(g));
  }
  directories(
    projectId: string,
    conversationId: string | undefined,
    access: AccessContext,
  ) {
    const principalGrants = this.principalDirectories(access);
    const seen = new Set(principalGrants.map((g) => g.path));
    const projectGrants = this.projectDirectories(projectId, access).filter(
      (g) => {
        if (seen.has(g.path)) return false;
        seen.add(g.path);
        return true;
      },
    );
    const merged = [...principalGrants, ...projectGrants];
    if (!conversationId) return merged;
    const conversationGrants = this.saved.grants
      .filter(
        (g) =>
          g.projectId === projectId &&
          g.conversationId === conversationId &&
          !g.projectScope &&
          !g.principalScope &&
          !seen.has(g.root) &&
          g.principalId === access.principalId &&
          g.access === "read-write",
      )
      .map((g) => this.directoryView(g));
    return [...merged, ...conversationGrants];
  }
  selectPrincipalDirectories(paths: string[], access: AccessContext) {
    if (!paths.length || paths.length > 8)
      throw new Error("一次请选择 1 到 8 个目录。");
    const saved = this.saved.grants;
    this.saved.grants = saved.slice();
    try {
      const selected: DirectoryGrant[] = [];
      for (const path of paths) {
        const view = this.remember(
          path,
          PRINCIPAL_DIRECTORY_PROJECT_ID,
          access,
          undefined,
          false,
          true,
        );
        const grant = this.grant(
          view.reference.grantId,
          PRINCIPAL_DIRECTORY_PROJECT_ID,
          access,
        );
        if (!selected.some((row) => row.path === grant.root))
          selected.push(this.directoryView(grant));
      }
      if (this.principalDirectories(access).length > 8)
        throw new Error(
          "全局读写目录最多可配置 8 个，请先移除不再使用的目录。",
        );
      this.save();
      return selected;
    } catch (error) {
      this.saved.grants = saved;
      throw error;
    }
  }
  revokePrincipalDirectory(id: string, access: AccessContext) {
    if (
      !this.saved.grants.some(
        (g) =>
          g.id === id &&
          g.principalScope === true &&
          g.access === "read-write" &&
          g.principalId === access.principalId,
      )
    )
      throw new DomainError("forbidden", "该全局读写目录不属于当前用户。");
    const before = this.saved.grants;
    this.saved.grants = before.filter((g) => g.id !== id);
    try {
      this.save();
    } catch (error) {
      this.saved.grants = before;
      throw error;
    }
  }
  authorizeProjectDirectory(
    path: string,
    projectId: string,
    access: AccessContext,
  ) {
    return this.selectDirectories([path], projectId, undefined, access)[0]!;
  }
  authorizeDirectory(
    path: string,
    projectId: string,
    conversationId: string,
    access: AccessContext,
  ) {
    return this.selectDirectories(
      [path],
      projectId,
      conversationId,
      access,
    )[0]!;
  }
  // Only remember the native picker's choices. Runtime grants access when
  // it accepts a new message. The whole selection is saved atomically.
  selectDirectories(
    paths: string[],
    projectId: string,
    conversationId: string | undefined,
    access: AccessContext,
  ) {
    if (
      !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
      (conversationId !== undefined &&
        !/^[a-zA-Z0-9_-]{1,100}$/.test(conversationId))
    )
      throw new Error("目录范围无效。");
    if (!paths.length || paths.length > 8)
      throw new Error("一次请选择 1 到 8 个目录。");
    const saved = this.saved.grants;
    this.saved.grants = saved.slice();
    try {
      const selected: DirectoryGrant[] = [];
      for (const path of paths) {
        const view = this.remember(
          path,
          projectId,
          access,
          conversationId,
          !conversationId,
        );
        const grant = this.grant(view.reference.grantId, projectId, access);
        if (!selected.some((row) => row.path === grant.root))
          selected.push(this.directoryView(grant));
      }
      if (this.directories(projectId, conversationId, access).length > 8)
        throw new Error(
          "每条消息最多可使用 8 个读写目录，请移除不再使用的目录。",
        );
      this.save();
      return selected;
    } catch (error) {
      this.saved.grants = saved;
      throw error;
    }
  }
  validateDirectory(
    raw: DirectoryGrant,
    projectId: string,
    conversationId: string,
    access: AccessContext,
  ) {
    const ref = directoryGrantSchema.parse(raw),
      g = this.grant(ref.grantId, projectId, access);
    const actualScope = g.principalScope
      ? "principal"
      : g.projectScope
        ? "project"
        : "conversation";
    const view = this.directoryView(g);
    if (
      g.access !== "read-write" ||
      (!g.principalScope && !g.projectScope && g.conversationId !== conversationId) ||
      !g.directory ||
      view.grantId !== ref.grantId ||
      view.name !== ref.name ||
      view.path !== ref.path ||
      view.access !== ref.access ||
      (ref.scope !== undefined && ref.scope !== actualScope)
    )
      throw new DomainError(
        "forbidden",
        "目录未获此对话的读写授权，或授权已经撤销。",
      );
    return g;
  }
  private grant(id: string, projectId: string, access: AccessContext) {
    const grant = this.saved.grants.find(
      (g) =>
        g.id === id &&
        (g.principalScope === true || g.projectId === projectId) &&
        g.principalId === access.principalId,
    );
    if (!grant)
      throw new DomainError(
        "forbidden",
        "原文件未获授权，或本机引用已关闭。请重新打开。",
      );
    const info = lstatSync(grant.root, { bigint: true });
    if (grant.directory && info.ino <= 0n) {
      throw new DomainError("conflict", "原目录文件系统标识无效，请重新打开。");
    }
    const devMatches = grant.deviceStr
      ? info.dev.toString() === grant.deviceStr
      : info.dev === BigInt(grant.device);
    const inoMatches = grant.inodeStr
      ? info.ino.toString() === grant.inodeStr
      : info.ino === BigInt(grant.inode);
    if (
      info.isSymbolicLink() ||
      realpathSync(grant.root) !== grant.root ||
      (grant.directory && (!devMatches || !inoMatches))
    )
      throw new DomainError("conflict", "原目录已移动或替换，请重新打开。");
    return grant;
  }
  resolveWorkspaceDirectoryGrant(
    grantId: string,
    projectId: string,
    conversationId: string | undefined,
    access: AccessContext,
  ): WorkspaceDirectoryGrant {
    const grant = this.grant(grantId, projectId, access);
    if (
      grant.access !== "read-write" ||
      !grant.directory ||
      (!grant.principalScope && !grant.projectScope && grant.conversationId !== conversationId)
    ) {
      throw new DomainError(
        "forbidden",
        "目录未获此范围的授权，或授权已经撤销。",
      );
    }
    return {
      grantId: grant.id,
      root: grant.root,
      name: basename(grant.root) || grant.root,
      scope: grant.principalScope
        ? "principal"
        : grant.projectScope
          ? "project"
          : "conversation",
      projectId: grant.projectId,
      ...(grant.conversationId ? { conversationId: grant.conversationId } : {}),
    };
  }
  allDirectoriesForPrincipal(access: AccessContext): WorkspaceDirectoryGrant[] {
    const result: WorkspaceDirectoryGrant[] = [];
    for (const g of this.saved.grants) {
      if (
        g.principalId !== access.principalId ||
        g.access !== "read-write" ||
        !g.directory
      ) {
        continue;
      }
      try {
        const info = lstatSync(g.root, { bigint: true });
        if (info.ino <= 0n) continue;
        const devMatches = g.deviceStr
          ? info.dev.toString() === g.deviceStr
          : info.dev === BigInt(g.device);
        const inoMatches = g.inodeStr
          ? info.ino.toString() === g.inodeStr
          : info.ino === BigInt(g.inode);
        if (
          info.isSymbolicLink() ||
          realpathSync(g.root) !== g.root ||
          !devMatches ||
          !inoMatches
        ) {
          continue;
        }
        result.push({
          grantId: g.id,
          root: g.root,
          name: basename(g.root) || g.root,
          scope: g.principalScope
            ? "principal"
            : g.projectScope
              ? "project"
              : "conversation",
          projectId: g.projectId,
          ...(g.conversationId ? { conversationId: g.conversationId } : {}),
        });
      } catch {
        // Skip deleted or inaccessible grants gracefully
      }
    }
    return result;
  }
  private resolveFile(
    id: string,
    path: string,
    projectId: string,
    access: AccessContext,
  ) {
    const grant = this.grant(id, projectId, access);
    if (
      // A picker selection must never double as a Host file handle.
      grant.access === "read-write" ||
      path.length > 4096 ||
      isAbsolute(path) ||
      path.includes("\\") ||
      path.split("/").some((p) => p === "..") ||
      !permitted(path) ||
      (!grant.directory && path)
    )
      throw new DomainError("forbidden", "不能读取所选范围外的文件。");
    const target = grant.directory ? resolve(grant.root, path) : grant.root;
    const rel = relative(grant.root, target);
    if (
      rel.startsWith("..") ||
      isAbsolute(rel) ||
      realpathSync(target) !== target ||
      lstatSync(target).isSymbolicLink()
    )
      throw new DomainError("forbidden", "不能通过符号链接访问其他位置。");
    return { target, info: lstatSync(target) };
  }
  read(
    id: string,
    path: string,
    projectId: string,
    access: AccessContext,
  ): LocalFileView {
    const { target, info } = this.resolveFile(id, path, projectId, access);
    const reference = (
      kind: LocalFileReference["kind"],
      version: string,
    ): LocalFileReference => ({
      grantId: id,
      path,
      name: basename(target),
      kind,
      version,
    });
    if (info.isDirectory()) {
      const rows = [];
      const directory = opendirSync(target);
      try {
        for (
          let entry = directory.readSync();
          entry;
          entry = directory.readSync()
        ) {
          if (rows.length >= 5000)
            throw new Error("目录条目过多，请直接打开更具体的目录。");
          rows.push(entry);
        }
      } finally {
        directory.closeSync();
      }
      return {
        location: target,
        reference: reference("directory", hash(`${info.dev}:${info.ino}`)),
        entries: rows
          .filter(
            (e) =>
              !e.isSymbolicLink() &&
              (e.isFile() || e.isDirectory()) &&
              permitted(e.name),
          )
          .sort(
            (a, b) =>
              Number(b.isDirectory()) - Number(a.isDirectory()) ||
              a.name.localeCompare(b.name),
          )
          .map((e) => ({
            name: e.name,
            path: [path, e.name].filter(Boolean).join("/"),
            directory: e.isDirectory(),
          })),
      };
    }
    const data = this.readBytes(target, info, 20 * 1024 * 1024);
    const version = hash(data),
      extension = extname(target).toLowerCase();
    if (extension === ".pdf")
      return {
        location: target,
        reference: reference("pdf", version),
        mime: "application/pdf",
        data: data.toString("base64"),
      };
    const mime = (
      {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
      } as Record<string, string>
    )[extension];
    if (mime)
      return {
        location: target,
        reference: reference("image", version),
        mime,
        data: data.toString("base64"),
      };
    if (extension === ".epub" || data.includes(0))
      throw new Error("此格式暂未提供原位阅读器；没有导入或复制文件。");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return { location: target, reference: reference("text", version), text };
  }

  private readBytes(target: string, info: Stats, maximum: number) {
    if (!info.isFile() || info.size > maximum)
      throw new Error(`仅支持不超过 ${maximum / 1024 / 1024} MB 的普通文件。`);
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    let data: Buffer;
    try {
      const before = fstatSync(fd);
      if (
        before.ino !== info.ino ||
        before.dev !== info.dev ||
        !before.isFile() ||
        before.size > maximum
      )
        throw new Error("文件在读取前发生变化，请重试。");
      const buffer = Buffer.alloc(before.size + 1);
      let size = 0;
      while (size < buffer.length) {
        const read = readSync(fd, buffer, size, buffer.length - size, size);
        if (!read) break;
        size += read;
      }
      data = buffer.subarray(0, size);
      const after = fstatSync(fd);
      if (
        data.length !== before.size ||
        data.length > maximum ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        lstatSync(target).ino !== before.ino ||
        lstatSync(target).dev !== before.dev ||
        realpathSync(target) !== target
      )
        throw new Error("文件在读取时发生变化，请重试。");
    } finally {
      closeSync(fd);
    }
    return data;
  }
  validate(
    raw: LocalFileReference,
    projectId: string,
    access: AccessContext,
    quote = "",
  ) {
    const ref = localFileReferenceSchema.parse(raw),
      view = this.read(ref.grantId, ref.path, projectId, access);
    if (
      ref.version !== view.reference.version ||
      ref.kind !== view.reference.kind ||
      ref.name !== view.reference.name
    )
      throw new DomainError(
        "conflict",
        "原文件已变化，请刷新文件后再发送；草稿已保留。",
      );
    if (quote && !view.text?.includes(quote))
      throw new DomainError("invalid", "选区与原文件内容不符。");
    return view;
  }
  revoke(
    id: string,
    projectId: string,
    access: AccessContext,
    directory = false,
  ) {
    if (
      !this.saved.grants.some(
        (g) =>
          g.id === id &&
          (g.access === "read-write") === directory &&
          g.projectId === projectId &&
          g.principalId === access.principalId,
      )
    )
      throw new DomainError("forbidden", "文件引用不属于当前身份。");
    const before = this.saved.grants;
    this.saved.grants = before.filter((g) => g.id !== id);
    try {
      this.save();
    } catch (error) {
      this.saved.grants = before;
      throw error;
    }
  }
  async forAgent(
    reference: LocalFileReference,
    projectId: string,
    author: AccessContext,
    request: { path?: string; offset?: number; limit?: number },
  ) {
    const original = this.validate(reference, projectId, author);
    const anotherPath =
      request.path !== undefined && request.path !== reference.path;
    if (
      anotherPath &&
      (reference.kind !== "directory" ||
        (reference.path && !request.path!.startsWith(reference.path + "/")))
    )
      throw new DomainError(
        "forbidden",
        "Agent 只能读取本次输入引用的文件或目录范围。",
      );
    const view = anotherPath
      ? this.read(reference.grantId, request.path!, projectId, author)
      : original;
    return this.agentPage(view, request);
  }

  private async agentPage(
    view: LocalFileView,
    request: { offset?: number; limit?: number },
  ) {
    if (view.entries) {
      if ((request.offset ?? 0) > view.entries.length)
        throw new DomainError("invalid", "目录位置超出范围。");
      // The grant identifies the directory inode. Pin each listing separately
      // so that adding or moving files cannot silently shift a later page.
      return {
        listingVersion: hash(
          JSON.stringify([view.reference.version, view.entries]),
        ),
        reference: view.reference,
        location: view.location,
        entries: view.entries.slice(
          request.offset ?? 0,
          (request.offset ?? 0) + Math.min(request.limit ?? 100, 200),
        ),
        total: view.entries.length,
      };
    }
    let text = view.text;
    if (view.reference.kind === "pdf")
      text = (await extractPdf(Buffer.from(view.data!, "base64"))).join("\n\n");
    if (text === undefined)
      return {
        reference: view.reference,
        location: view.location,
        error: "图片请由用户作为消息附件发送；此工具不上传原文件。",
      };
    const offset = request.offset ?? 0,
      limit = Math.min(request.limit ?? 12000, 24000);
    const end = readTextEnd(text, offset, limit);
    return {
      reference: view.reference,
      location: view.location,
      text: text.slice(offset, end),
      total: text.length,
      hasMore: end < text.length,
    };
  }
}
