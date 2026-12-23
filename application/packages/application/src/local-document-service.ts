import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { DomainError } from "../../core/src/model.js";
import type {
  LocalDirectoryEntry,
  LocalDirectoryPage,
  LocalDocumentContent,
  LocalDocumentMark,
  LocalDocumentOpenResult,
  LocalDocumentPromoteResult,
  LocalDocumentRebindCandidate,
  LocalDocumentRecord,
  LocalDocumentWatchEvent,
  LocalDocumentWriteResult,
  LocalRebindMethod,
} from "../../core/src/local-documents.js";
import {
  classifyLocalFile,
  computeTextFingerprint,
  fingerprintJaccard,
  inspectFsIdentity,
  isPathWithinRoot,
  isSensitiveLocalPath,
  normalizeFsPath,
  sha256Hex,
  validateSafeLocalPath,
} from "./local-document-identity.js";
import type {
  LocalDocumentRowInternal,
  LocalDocumentScope,
  LocalDocumentStore,
} from "./local-document-store.js";

const MAX_TEXT_READ_BYTES = 4 * 1024 * 1024;
const MAX_BINARY_READ_BYTES = 25 * 1024 * 1024;
const MAX_DIR_SCAN_ENTRIES = 2000;
const L4_MIN_SIMILARITY = 0.72;
const WATCH_DEBOUNCE_MS = 250;
const MAX_WATCHERS_PER_PRINCIPAL = 4;

type ActiveWatcher = {
  subscriptionId: string;
  scope: LocalDocumentScope;
  localDocId: string;
  filePath: string;
  lastSha256: string | null;
  lastMtimeMs: number;
  lastSizeBytes: number;
  watcher: FSWatcher;
  timer: ReturnType<typeof setTimeout> | null;
  onChange: (event: LocalDocumentWatchEvent) => void;
};

function readFileBounded(
  filePath: string,
  maxBytes: number,
): { buffer: Buffer; truncated: boolean; sizeBytes: number } {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) {
      throw new DomainError("invalid", "目标路径不是普通文件。");
    }
    const sizeBytes = Number(info.size);
    const readCap = Math.min(sizeBytes, maxBytes);
    const buf = Buffer.alloc(readCap);
    let total = 0;
    while (total < readCap) {
      const read = readSync(fd, buf, total, readCap - total, total);
      if (read <= 0) break;
      total += read;
    }
    return {
      buffer: total === buf.length ? buf : buf.subarray(0, total),
      truncated: sizeBytes > maxBytes,
      sizeBytes,
    };
  } finally {
    closeSync(fd);
  }
}

function writeFileAtomically(filePath: string, content: string): void {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.morphz-write-${randomUUID()}.tmp`);
  let originalMode = 0o644;
  try {
    originalMode = statSync(filePath).mode & 0o777;
  } catch {
    originalMode = 0o644;
  }
  try {
    writeFileSync(tmpPath, content, {
      encoding: "utf8",
      mode: originalMode,
      flag: "wx",
    });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore missing temp file.
    }
    // Windows antivirus/editor locks can block rename over an existing file.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (
      process.platform === "win32" &&
      (code === "EPERM" || code === "EBUSY" || code === "EACCES")
    ) {
      writeFileSync(filePath, content, { encoding: "utf8", mode: originalMode });
      return;
    }
    throw err;
  }
}

function readDiskSnapshot(resolvedPath: string): {
  content: LocalDocumentContent;
  sha256: string | null;
  fingerprint: number[] | null;
  fileKind: ReturnType<typeof classifyLocalFile>["fileKind"];
  mimeType: string;
  sizeBytes: number;
  mtimeMs: number;
  fsIdentityKey: string | null;
} {
  const meta = inspectFsIdentity(resolvedPath);
  if (meta.isDirectory) {
    return {
      content: {
        mimeType: "inode/directory",
        truncated: false,
        editable: false,
        sha256: null,
        sizeBytes: meta.sizeBytes,
        mtimeMs: meta.mtimeMs,
        detached: false,
      },
      sha256: null,
      fingerprint: null,
      fileKind: "directory",
      mimeType: "inode/directory",
      sizeBytes: meta.sizeBytes,
      mtimeMs: meta.mtimeMs,
      fsIdentityKey: meta.fsIdentityKey,
    };
  }
  const peeked = readFileBounded(resolvedPath, 512);
  const classified = classifyLocalFile(resolvedPath, false, peeked.buffer);
  const isTextLike =
    classified.fileKind === "markdown" ||
    classified.fileKind === "text" ||
    classified.fileKind === "code" ||
    classified.fileKind === "html";
  if (isTextLike) {
    const { buffer, truncated, sizeBytes } = readFileBounded(
      resolvedPath,
      MAX_TEXT_READ_BYTES,
    );
    const text = buffer.toString("utf8");
    const sha256 = truncated ? null : sha256Hex(buffer);
    const fingerprint = truncated ? null : computeTextFingerprint(text);
    return {
      content: {
        text,
        mimeType: classified.mimeType,
        truncated,
        editable: classified.editable && !truncated,
        sha256,
        sizeBytes,
        mtimeMs: meta.mtimeMs,
        detached: false,
        ...(classified.language ? { language: classified.language } : {}),
      },
      sha256,
      fingerprint,
      fileKind: classified.fileKind,
      mimeType: classified.mimeType,
      sizeBytes,
      mtimeMs: meta.mtimeMs,
      fsIdentityKey: meta.fsIdentityKey,
    };
  }

  if (classified.fileKind === "pdf" || classified.fileKind === "image") {
    const { buffer, truncated, sizeBytes } = readFileBounded(
      resolvedPath,
      MAX_BINARY_READ_BYTES,
    );
    const sha256 = truncated ? null : sha256Hex(buffer);
    return {
      content: {
        ...(truncated ? {} : { dataBase64: buffer.toString("base64") }),
        mimeType: classified.mimeType,
        truncated,
        editable: false,
        sha256,
        sizeBytes,
        mtimeMs: meta.mtimeMs,
        detached: false,
      },
      sha256,
      fingerprint: null,
      fileKind: classified.fileKind,
      mimeType: classified.mimeType,
      sizeBytes,
      mtimeMs: meta.mtimeMs,
      fsIdentityKey: meta.fsIdentityKey,
    };
  }

  // Binary / proprietary files return summary metadata only.
  return {
    content: {
      mimeType: classified.mimeType,
      truncated: false,
      editable: false,
      sha256: null,
      sizeBytes: meta.sizeBytes,
      mtimeMs: meta.mtimeMs,
      detached: false,
    },
    sha256: null,
    fingerprint: null,
    fileKind: classified.fileKind,
    mimeType: classified.mimeType,
    sizeBytes: meta.sizeBytes,
    mtimeMs: meta.mtimeMs,
    fsIdentityKey: meta.fsIdentityKey,
  };
}

export class LocalDocumentService {
  private readonly watchers = new Map<string, ActiveWatcher>();

  constructor(readonly store: LocalDocumentStore) {}

  /**
   * Open a trusted local path using cross-platform L1-L4 identity resolution.
   * Callers MUST verify human authorization (native picker, trusted link click,
   * drop, or existing DirectoryGrant) before calling this method.
   */
  openPath(
    scope: LocalDocumentScope,
    input: { path: string; projectId: string },
  ): LocalDocumentOpenResult {
    const resolved = validateSafeLocalPath(input.path, {
      allowDirectory: true,
    });
    const normPath = normalizeFsPath(resolved);
    const snap = readDiskSnapshot(resolved);
    const title = basename(resolved) || resolved;

    let matched: LocalDocumentRowInternal | null = null;
    let reboundVia: LocalRebindMethod | undefined;

    // L1: cross-platform OS object identity (survives same-volume moves + edits).
    // Never auto-rebind a detached row: on Linux an unlinked file's inode can
    // be immediately recycled for a brand-new unrelated file.
    if (snap.fsIdentityKey) {
      const hit = this.store.findByFsIdentity(scope, snap.fsIdentityKey);
      if (hit && !hit.detached) {
        matched = hit;
        if (hit.normalizedPath !== normPath) {
          reboundVia = "fs-id";
        }
      }
    }

    // L2: canonical normalized path (survives atomic save inode rotation).
    if (!matched) {
      const hit = this.store.findByNormalizedPath(scope, normPath);
      if (hit) {
        matched = hit;
        if (hit.detached) reboundVia = "path";
      }
    }

    // L3: exact SHA-256 hash lookup (survives cross-volume copy / git mv).
    // Only auto-rebind when the original tracked path is gone/detached so we
    // never hijack a live sibling copy.
    let rebindCandidate: LocalDocumentRebindCandidate | undefined;
    if (!matched && snap.sha256) {
      const hit = this.store.findBySha256(scope, snap.sha256);
      if (hit) {
        const originalMissing =
          hit.detached || !existsSync(hit.lastKnownPath);
        if (originalMissing) {
          matched = hit;
          reboundVia = "sha256";
        } else {
          rebindCandidate = {
            localDocId: hit.localDocId,
            title: hit.title,
            lastKnownPath: hit.lastKnownPath,
            markCount: hit.markCount,
            discussionCount: hit.discussionCount,
            similarity: 1,
          };
        }
      }
    }

    if (matched) {
      const updated = this.store.refreshBinding(scope, matched.localDocId, {
        title: matched.inLibrary ? matched.title : title,
        fileKind: snap.fileKind,
        mimeType: snap.mimeType,
        lastKnownPath: resolved,
        normalizedPath: normPath,
        fsIdentityKey: snap.fsIdentityKey,
        lastSha256: snap.sha256,
        fingerprint: snap.fingerprint,
        sizeBytes: snap.sizeBytes,
        mtimeMs: snap.mtimeMs,
        touchOpenedAt: true,
      });
      return {
        document: this.store.toPublic(updated ?? matched),
        ...(reboundVia ? { reboundVia } : {}),
        content: snap.content,
      };
    }

    // L4: bounded MinHash structural candidate against detached documents.
    // Never silently rebind on fuzzy match — ask the Human to confirm.
    if (snap.fingerprint && !rebindCandidate) {
      const candidates = this.store.listDetachedCandidates(
        scope,
        snap.fileKind,
        200,
      );
      let best: { row: LocalDocumentRowInternal; score: number } | null = null;
      for (const candidate of candidates) {
        const score = fingerprintJaccard(snap.fingerprint, candidate.fingerprint);
        if (score >= L4_MIN_SIMILARITY && (!best || score > best.score)) {
          best = { row: candidate, score };
        }
      }
      if (best) {
        rebindCandidate = {
          localDocId: best.row.localDocId,
          title: best.row.title,
          lastKnownPath: best.row.lastKnownPath,
          markCount: best.row.markCount,
          discussionCount: best.row.discussionCount,
          similarity: Math.round(best.score * 100) / 100,
        };
      }
    }

    const created = this.store.createDocument(scope, {
      projectId: input.projectId,
      entryKind: snap.fileKind === "directory" ? "directory" : "file",
      fileKind: snap.fileKind,
      title,
      lastKnownPath: resolved,
      normalizedPath: normPath,
      fsIdentityKey: snap.fsIdentityKey,
      lastSha256: snap.sha256,
      fingerprint: snap.fingerprint,
      sizeBytes: snap.sizeBytes,
      mtimeMs: snap.mtimeMs,
      mimeType: snap.mimeType,
      inLibrary: false,
    });
    return {
      document: this.store.toPublic(created),
      ...(rebindCandidate ? { rebindCandidate } : {}),
      content: snap.content,
    };
  }

  /**
   * Open an already-known document by its stable ID. Returns a readable
   * detached state if the underlying disk file is missing so historical marks
   * and discussions remain accessible.
   */
  openById(
    scope: LocalDocumentScope,
    localDocId: string,
  ): LocalDocumentOpenResult {
    const existing = this.store.findById(scope, localDocId);
    if (!existing) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    try {
      const resolved = validateSafeLocalPath(existing.lastKnownPath, {
        allowDirectory: true,
      });
      const normPath = normalizeFsPath(resolved);
      const snap = readDiskSnapshot(resolved);
      const updated = this.store.refreshBinding(scope, localDocId, {
        fileKind: snap.fileKind,
        mimeType: snap.mimeType,
        lastKnownPath: resolved,
        normalizedPath: normPath,
        fsIdentityKey: snap.fsIdentityKey,
        lastSha256: snap.sha256,
        fingerprint: snap.fingerprint,
        sizeBytes: snap.sizeBytes,
        mtimeMs: snap.mtimeMs,
        touchOpenedAt: true,
      });
      return {
        document: this.store.toPublic(updated ?? existing),
        content: snap.content,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const detached = this.store.markDetached(scope, localDocId, true);
        this.store.touchOpened(scope, localDocId);
        return {
          document: this.store.toPublic(detached ?? existing),
          content: {
            mimeType: existing.mimeType,
            truncated: false,
            editable: false,
            sha256: existing.lastSha256,
            sizeBytes: existing.sizeBytes,
            mtimeMs: existing.mtimeMs,
            detached: true,
          },
        };
      }
      throw new DomainError(
        "invalid",
        err instanceof Error ? err.message : "暂时无法读取该本机文件。",
      );
    }
  }

  /**
   * Check whether a candidate path falls inside an already-bound directory
   * record owned by this principal or inside provided DirectoryGrant roots.
   */
  isAuthorizedByExistingDir(
    scope: LocalDocumentScope,
    candidatePath: string,
    options: { dirLocalDocId?: string; grantRoots?: readonly string[] } = {},
  ): boolean {
    let resolved: string;
    try {
      resolved = validateSafeLocalPath(candidatePath, { allowDirectory: true });
    } catch {
      return false;
    }
    if (options.dirLocalDocId) {
      const dir = this.store.findById(scope, options.dirLocalDocId);
      if (dir && dir.entryKind === "directory" && !dir.detached) {
        try {
          const dirReal = realpathSync(dir.lastKnownPath);
          if (isPathWithinRoot(dirReal, resolved)) return true;
        } catch {
          // Directory moved or inaccessible.
        }
      }
    }
    if (options.grantRoots?.length) {
      for (const root of options.grantRoots) {
        try {
          const rootReal = realpathSync(root);
          if (isPathWithinRoot(rootReal, resolved)) return true;
        } catch {
          // Skip unavailable grant root.
        }
      }
    }
    return false;
  }

  /** Bounded, paginated directory listing with batched badge counts (zero N+1). */
  listDirectory(
    scope: LocalDocumentScope,
    input: {
      dirPath: string;
      localDocId?: string;
      offset?: number;
      limit?: number;
    },
  ): LocalDirectoryPage {
    const resolvedDir = validateSafeLocalPath(input.dirPath, {
      allowDirectory: true,
    });
    const info = statSync(resolvedDir);
    if (!info.isDirectory()) {
      throw new DomainError("invalid", "目标路径不是目录。");
    }
    const limit = Math.max(1, Math.min(200, input.limit ?? 100));
    const offset = Math.max(0, input.offset ?? 0);

    const filtered: Array<{
      name: string;
      path: string;
      normalizedPath: string;
      isDirectory: boolean;
      sizeBytes: number;
      mtimeMs: number;
      fileKind: LocalDirectoryEntry["fileKind"];
    }> = [];

    let scanned = 0;
    let scanTruncated = false;
    const dir = opendirSync(resolvedDir);
    try {
      while (true) {
        const dirent = dir.readSync();
        if (!dirent) break;
        scanned++;
        if (scanned > MAX_DIR_SCAN_ENTRIES) {
          scanTruncated = true;
          break;
        }
        if (dirent.isSymbolicLink()) continue;
        const name = dirent.name;
        if (!name || name === "." || name === "..") continue;
        const fullPath = join(resolvedDir, name);
        if (isSensitiveLocalPath(fullPath)) continue;
        try {
          const linfo = lstatSync(fullPath);
          if (linfo.isSymbolicLink() || (!linfo.isFile() && !linfo.isDirectory())) {
            continue;
          }
          const classified = classifyLocalFile(
            fullPath,
            linfo.isDirectory(),
            null,
          );
          filtered.push({
            name,
            path: fullPath,
            normalizedPath: normalizeFsPath(fullPath),
            isDirectory: linfo.isDirectory(),
            sizeBytes: linfo.size,
            mtimeMs: linfo.mtimeMs,
            fileKind: classified.fileKind,
          });
        } catch {
          // Skip unreadable entries gracefully.
        }
      }
    } finally {
      dir.closeSync();
    }

    filtered.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true });
    });

    const totalHint = scanTruncated ? undefined : filtered.length;
    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + slice.length < filtered.length;

    const existingMap = this.store.findByNormalizedPaths(
      scope,
      slice.map((item) => item.normalizedPath),
    );

    const entries: LocalDirectoryEntry[] = slice.map((item) => {
      const doc = existingMap.get(item.normalizedPath);
      return {
        name: item.name,
        path: item.path,
        entryKind: item.isDirectory ? "directory" : "file",
        fileKind: item.fileKind,
        sizeBytes: item.sizeBytes,
        mtimeMs: item.mtimeMs,
        ...(doc
          ? {
              localDocId: doc.localDocId,
              markCount: doc.markCount,
              discussionCount: doc.discussionCount,
            }
          : {}),
      };
    });

    const parent = dirname(resolvedDir);
    return {
      directoryPath: resolvedDir,
      directoryName: basename(resolvedDir) || resolvedDir,
      parentPath: parent && parent !== resolvedDir ? parent : null,
      ...(input.localDocId ? { localDocId: input.localDocId } : {}),
      entries,
      nextCursor: hasMore ? { offset: offset + slice.length } : null,
      hasMore,
      totalHint,
    };
  }

  /** CAS-protected atomic write-back for editable local text files (Human-only). */
  writeFile(
    scope: LocalDocumentScope,
    input: {
      localDocId: string;
      content: string;
      expectedSha256: string;
      force?: boolean;
    },
  ): LocalDocumentWriteResult {
    const existing = this.store.findById(scope, input.localDocId);
    if (!existing) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    if (
      existing.entryKind !== "file" ||
      !["markdown", "text", "code", "html"].includes(existing.fileKind)
    ) {
      throw new DomainError("invalid", "此文件类型不支持在 Morphz 内直接编辑。");
    }
    if (Buffer.byteLength(input.content, "utf8") > MAX_TEXT_READ_BYTES) {
      throw new DomainError("invalid", "文件内容超出可保存的大小上限（4 MB）。");
    }
    const resolved = validateSafeLocalPath(existing.lastKnownPath, {
      allowDirectory: false,
    });
    const currentSnap = readFileBounded(resolved, MAX_TEXT_READ_BYTES);
    if (currentSnap.truncated) {
      throw new DomainError("invalid", "文件已超出可安全写回的大小上限（4 MB）。");
    }
    const currentBuffer = currentSnap.buffer;
    const currentSha256 = sha256Hex(currentBuffer);
    const currentMeta = inspectFsIdentity(resolved);
    if (!input.force && currentSha256 !== input.expectedSha256) {
      return {
        status: "conflict",
        currentText: currentBuffer.toString("utf8"),
        currentSha256,
        currentMtimeMs: currentMeta.mtimeMs,
      };
    }

    writeFileAtomically(resolved, input.content);
    const writtenBuf = Buffer.from(input.content, "utf8");
    const newSha256 = sha256Hex(writtenBuf);
    const newMeta = inspectFsIdentity(resolved);
    const newFingerprint = computeTextFingerprint(input.content);
    const updated = this.store.refreshBinding(scope, input.localDocId, {
      lastKnownPath: resolved,
      normalizedPath: normalizeFsPath(resolved),
      fsIdentityKey: newMeta.fsIdentityKey,
      lastSha256: newSha256,
      fingerprint: newFingerprint,
      sizeBytes: newMeta.sizeBytes,
      mtimeMs: newMeta.mtimeMs,
      touchOpenedAt: false,
    });
    return {
      status: "written",
      document: this.store.toPublic(updated ?? existing),
      sha256: newSha256,
      mtimeMs: newMeta.mtimeMs,
    };
  }

  /** Manually rebind a detached or L4-matched document ID to a verified disk path. */
  rebindDocument(
    scope: LocalDocumentScope,
    input: {
      targetLocalDocId: string;
      newPath: string;
      ephemeralLocalDocId?: string;
    },
  ): LocalDocumentOpenResult {
    const target = this.store.findById(scope, input.targetLocalDocId);
    if (!target) {
      throw new DomainError("not_found", "未找到要关联的历史文档记录。");
    }
    const resolved = validateSafeLocalPath(input.newPath, {
      allowDirectory: target.entryKind === "directory",
    });
    const snap = readDiskSnapshot(resolved);
    const isTargetDir = target.entryKind === "directory";
    const isNewDir = snap.fileKind === "directory";
    if (isTargetDir !== isNewDir) {
      throw new DomainError(
        "invalid",
        isTargetDir
          ? "请选择一个本机目录进行重新定位。"
          : "请选择一个本机文件进行重新定位。",
      );
    }
    const updated = this.store.refreshBinding(scope, input.targetLocalDocId, {
      fileKind: snap.fileKind,
      mimeType: snap.mimeType,
      lastKnownPath: resolved,
      normalizedPath: normalizeFsPath(resolved),
      fsIdentityKey: snap.fsIdentityKey,
      lastSha256: snap.sha256,
      fingerprint: snap.fingerprint,
      sizeBytes: snap.sizeBytes,
      mtimeMs: snap.mtimeMs,
      touchOpenedAt: true,
    });
    if (
      updated &&
      input.ephemeralLocalDocId &&
      input.ephemeralLocalDocId !== input.targetLocalDocId
    ) {
      this.store.deleteIfEmpty(scope, input.ephemeralLocalDocId);
    }
    return {
      document: this.store.toPublic(updated ?? target),
      reboundVia: "manual",
      content: snap.content,
    };
  }

  /** Promote a local document to a managed Library artifact copy. */
  async promoteToLibrary(
    scope: LocalDocumentScope,
    input: {
      localDocId: string;
      projectId: string;
      title?: string;
      copyMarks?: boolean;
    },
    createArtifact: (payload: {
      projectId: string;
      title: string;
      fileKind: LocalDocumentRecord["fileKind"];
      mimeType: string;
      text?: string;
      dataBase64?: string;
      marks: LocalDocumentMark[];
    }) => Promise<LocalDocumentPromoteResult>,
  ): Promise<LocalDocumentPromoteResult> {
    const existing = this.store.findById(scope, input.localDocId);
    if (!existing) {
      throw new DomainError("not_found", "未找到该本机文件记录。");
    }
    if (existing.entryKind !== "file") {
      throw new DomainError("invalid", "目前仅支持将单个本机文件收入资料库。");
    }
    const resolved = validateSafeLocalPath(existing.lastKnownPath, {
      allowDirectory: false,
    });
    const snap = readDiskSnapshot(resolved);
    if (snap.content.truncated) {
      throw new DomainError("invalid", "文件过大，请使用「导入资料」分块处理。");
    }
    const marks: LocalDocumentMark[] = [];
    if (input.copyMarks) {
      let cursor = undefined;
      for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
        const page = this.store.listMarksPage(scope, input.localDocId, {
          includeDeleted: false,
          cursor,
          limit: 100,
        });
        marks.push(...page.marks);
        if (!page.hasMore || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
    }
    return createArtifact({
      projectId: input.projectId,
      title: input.title?.trim() || existing.title,
      fileKind: existing.fileKind,
      mimeType: snap.mimeType,
      text: snap.content.text,
      dataBase64: snap.content.dataBase64,
      marks,
    });
  }

  /** Demand-driven single-file watcher (bounded per principal, debounced). */
  watchDocument(
    scope: LocalDocumentScope,
    subscriptionId: string,
    localDocId: string,
    onChange: (event: LocalDocumentWatchEvent) => void,
  ): void {
    this.unwatch(subscriptionId);
    const existing = this.store.findById(scope, localDocId);
    if (!existing || existing.entryKind !== "file") return;

    // Enforce bounded active watchers per (centerId, principalId).
    const samePrincipal = Array.from(this.watchers.values()).filter(
      (w) =>
        w.scope.centerId === scope.centerId &&
        w.scope.principalId === scope.principalId,
    );
    if (samePrincipal.length >= MAX_WATCHERS_PER_PRINCIPAL) {
      this.unwatch(samePrincipal[0]!.subscriptionId);
    }

    let resolved: string;
    try {
      resolved = validateSafeLocalPath(existing.lastKnownPath, {
        allowDirectory: false,
      });
    } catch {
      return;
    }
    const dir = dirname(resolved);
    const targetName = basename(resolved);
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        if (filename && String(filename) !== targetName) return;
        const entry = this.watchers.get(subscriptionId);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          this.checkWatchedEntry(entry);
        }, WATCH_DEBOUNCE_MS);
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      this.unwatch(subscriptionId);
    });
    this.watchers.set(subscriptionId, {
      subscriptionId,
      scope,
      localDocId,
      filePath: resolved,
      lastSha256: existing.lastSha256,
      lastMtimeMs: existing.mtimeMs,
      lastSizeBytes: existing.sizeBytes,
      watcher,
      timer: null,
      onChange,
    });
  }

  private checkWatchedEntry(entry: ActiveWatcher): void {
    const now = new Date().toISOString();
    try {
      const meta = inspectFsIdentity(entry.filePath);
      if (!meta.isFile) {
        entry.onChange({
          localDocId: entry.localDocId,
          detached: true,
          sha256: null,
          mtimeMs: entry.lastMtimeMs,
          sizeBytes: entry.lastSizeBytes,
          observedAt: now,
        });
        return;
      }
      if (
        meta.mtimeMs === entry.lastMtimeMs &&
        meta.sizeBytes === entry.lastSizeBytes
      ) {
        return;
      }
      const bounded =
        meta.sizeBytes <= MAX_TEXT_READ_BYTES
          ? readFileBounded(entry.filePath, MAX_TEXT_READ_BYTES)
          : null;
      const nextSha =
        bounded && !bounded.truncated ? sha256Hex(bounded.buffer) : null;
      if (nextSha && nextSha === entry.lastSha256) {
        entry.lastMtimeMs = meta.mtimeMs;
        return;
      }
      entry.lastSha256 = nextSha;
      entry.lastMtimeMs = meta.mtimeMs;
      entry.lastSizeBytes = meta.sizeBytes;
      entry.onChange({
        localDocId: entry.localDocId,
        detached: false,
        sha256: nextSha,
        mtimeMs: meta.mtimeMs,
        sizeBytes: meta.sizeBytes,
        observedAt: now,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        entry.onChange({
          localDocId: entry.localDocId,
          detached: true,
          sha256: null,
          mtimeMs: entry.lastMtimeMs,
          sizeBytes: entry.lastSizeBytes,
          observedAt: now,
        });
      }
    }
  }

  unwatch(subscriptionId: string): void {
    const entry = this.watchers.get(subscriptionId);
    if (!entry) return;
    this.watchers.delete(subscriptionId);
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch {
      // Ignore close errors.
    }
  }

  revokePrincipalWatchers(centerId: string, principalId: string): void {
    for (const [id, entry] of Array.from(this.watchers.entries())) {
      if (
        entry.scope.centerId === centerId &&
        entry.scope.principalId === principalId
      ) {
        this.unwatch(id);
      }
    }
  }

  revokeAllWatchers(): void {
    for (const id of Array.from(this.watchers.keys())) {
      this.unwatch(id);
    }
  }
}
