import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, parse, posix, resolve, sep } from "node:path";
import { z } from "zod";
import {
  inProcessSdkLimits,
  type CodeTurnDiffFile,
  type CodeTurnDiffFilesPage,
  type WorkspaceDirEntry,
  type WorkspaceDirPage,
  type WorkspaceFileSlice,
  type WorkspaceGitChangeKind,
  type WorkspaceGitDiff,
  type WorkspaceGitEntry,
  type WorkspaceGitStatus,
  type WorkspaceWorktreeInfo,
  type WorkspaceWorktreeList,
  type WorkspaceWriteResult,
} from "../../cognitive-app-sdk/src/in-process.js";
import { DomainError } from "../../core/src/model.js";
import type { WorkspaceDirectoryGrant } from "./local-files.js";
import type { CodeCheckpointStore } from "./code-checkpoint-store.js";

const GIT_TIMEOUT_MS = 5000;
const GIT_SNAPSHOT_TIMEOUT_MS = 15_000;
const MAX_HASHABLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_UNTRACKED_DIFF_BYTES = 131_072;
export const SHADOW_REF_PREFIX = "refs/morphz/checkpoints/";
export const BACKUP_REF_PREFIX = "refs/morphz/rewind-backups/";

const BLOCKED_SEGMENTS = new Set([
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

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isPermittedPathSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return false;
  if (BLOCKED_SEGMENTS.has(segment.toLowerCase())) return false;
  if (/^\.env(?:\.|$)/i.test(segment)) return false;
  if (/^\.morphz-write-/i.test(segment)) return false;
  if (/^\.morphz-code-edit-/i.test(segment)) return false;
  if (/\.(?:pem|key|p12|pfx|sqlite|db)$/i.test(segment)) return false;
  return true;
}

export function normalizeWorkspaceRelativePath(
  rawPath: string,
  allowEmpty = false,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    if (allowEmpty) return "";
    throw new DomainError("invalid", "文件路径不能为空。");
  }
  if (
    trimmed.length > 4096 ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/")
  ) {
    throw new DomainError("forbidden", "不能访问授权目录以外的路径。");
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!isPermittedPathSegment(segment)) {
      throw new DomainError("forbidden", "不能访问受限路径或敏感文件。");
    }
  }
  return segments.join("/");
}

function isPathPermittedForListing(relPath: string): boolean {
  if (!relPath) return false;
  return relPath.split("/").every((segment) => isPermittedPathSegment(segment));
}

function resolveContainedTarget(
  root: string,
  relativePath: string,
  requireExist: boolean,
): { target: string; segments: string[] } {
  const realRoot = realpathSync(root);
  if (realRoot !== root) {
    throw new DomainError("conflict", "授权目录位置已变更，请重新选择。");
  }
  const normalized = normalizeWorkspaceRelativePath(relativePath, true);
  if (!normalized) {
    return { target: realRoot, segments: [] };
  }
  const segments = normalized.split("/");
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i]!);
    const isLast = i === segments.length - 1;
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (!requireExist && isLast && (error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DomainError("not_found", "目标文件不存在。");
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new DomainError("forbidden", "不能通过符号链接访问工作区以外的位置。");
    }
    if (!isLast && !stat.isDirectory()) {
      throw new DomainError("invalid", "父路径不是目录。");
    }
    const real = realpathSync(current);
    if (real !== current || (!real.startsWith(realRoot + sep) && real !== realRoot)) {
      throw new DomainError("forbidden", "不能通过符号链接访问工作区以外的位置。");
    }
  }
  return { target: current, segments };
}

function gitEnv(extraEnv?: Record<string, string>) {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    LC_ALL: "C",
    ...extraEnv,
  };
}

async function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 1024 * 1024,
  input?: string | Buffer,
  options?: { extraEnv?: Record<string, string>; timeoutMs?: number },
): Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; code: number | null; stderr: string }> {
  try {
    const result = await new Promise<{ stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
      const child = execFile(
        "git",
        ["--no-optional-locks", "-c", "core.quotePath=false", ...args],
        {
          cwd,
          timeout: options?.timeoutMs ?? GIT_TIMEOUT_MS,
          maxBuffer,
          env: gitEnv(options?.extraEnv),
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            rejectPromise(Object.assign(error, { stdout, stderr }));
            return;
          }
          resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
        },
      );
      if (input !== undefined && child.stdin) {
        child.stdin.end(input);
      }
    });
    return { ok: true, ...result };
  } catch (error) {
    const err = error as { code?: number | string | null; stderr?: string; message?: string };
    return {
      ok: false,
      code: typeof err.code === "number" ? err.code : null,
      stderr: String(err.stderr ?? err.message ?? ""),
    };
  }
}

async function checkIsGitWorkTree(root: string): Promise<{ isGitRepo: boolean; isLinkedWorktree: boolean }> {
  const res = await runGit(root, ["rev-parse", "--is-inside-work-tree", "--git-dir", "--git-common-dir"]);
  if (!res.ok) return { isGitRepo: false, isLinkedWorktree: false };
  const lines = res.stdout.trim().split(/\r?\n/);
  if (lines[0] !== "true") return { isGitRepo: false, isLinkedWorktree: false };
  const gitDir = lines[1] ? resolve(root, lines[1]) : "";
  const commonDir = lines[2] ? resolve(root, lines[2]) : "";
  return {
    isGitRepo: true,
    isLinkedWorktree: Boolean(gitDir && commonDir && gitDir !== commonDir),
  };
}

async function filterIgnoredNames(
  root: string,
  relativeDir: string,
  names: string[],
): Promise<Set<string>> {
  if (!names.length) return new Set();
  const candidates = names.map((name) =>
    relativeDir ? `${relativeDir}/${name}` : name,
  );
  const input = candidates.join("\0") + "\0";
  const res = await runGit(root, ["check-ignore", "--stdin", "-z"], 512 * 1024, input);
  if (!res.ok || !res.stdout) return new Set();
  const ignored = new Set<string>();
  for (const item of res.stdout.split("\0")) {
    if (!item) continue;
    ignored.add(posix.basename(item));
  }
  return ignored;
}

const identifier = z.string().min(1).max(128);

export const listDirRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    relativePath: z.string().max(4096).optional().default(""),
    cursor: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(inProcessSdkLimits.maxDirEntriesPerPage).optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const readFileRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    relativePath: z.string().min(1).max(4096),
    startLine: z.number().int().min(1).optional().default(1),
    maxLines: z.number().int().min(1).max(inProcessSdkLimits.maxFileLinesPerRead).optional().default(300),
    maxBytes: z.number().int().min(1024).max(inProcessSdkLimits.maxFileBytesPerRead).optional().default(inProcessSdkLimits.maxFileBytesPerRead),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const writeFileRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    relativePath: z.string().min(1).max(4096),
    content: z.string(),
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const gitStatusRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    cursor: z.string().max(4096).optional(),
    limit: z.number().int().min(1).max(inProcessSdkLimits.maxGitStatusEntriesPerPage).optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const gitDiffRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    relativePath: z.string().min(1).max(4096),
    mode: z.enum(["turn", "uncommitted", "branch"]).default("uncommitted"),
    baseBranch: z.string().min(1).max(255).optional(),
    checkpointId: identifier.optional(),
    maxBytes: z.number().int().min(1024).max(inProcessSdkLimits.maxDiffBytesPerRead).optional().default(inProcessSdkLimits.maxDiffBytesPerRead),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const listWorktreesRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const promoteToProjectRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    mode: z.enum(["create", "bind"]),
    title: z.string().trim().min(1).max(180).optional(),
    targetProjectId: identifier.optional(),
    contextMode: z.enum(["shared", "isolated"]).optional(),
  })
  .strict();

export const createWorktreeRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    branch: z.string().trim().min(1).max(255),
    baseRef: z.string().trim().min(1).max(255).optional(),
    destinationPath: z.string().trim().min(1).max(4096).optional(),
    fromCommitRef: z.string().trim().min(1).max(255).optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const removeWorktreeRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    worktreeId: z.string().min(1).max(64),
    force: z.boolean().optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const listTurnCheckpointsRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid().optional(),
    cursor: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const turnDiffFilesRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    checkpointId: identifier,
    cursor: z.string().max(4096).optional(),
    limit: z.number().int().min(1).max(inProcessSdkLimits.maxGitStatusEntriesPerPage).optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const rewindTurnRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    checkpointId: identifier,
    mode: z.enum(["dual", "files-only", "fork"]),
    commandId: z.uuid(),
    forkBranch: z.string().trim().min(1).max(255).optional(),
    forkDestinationPath: z.string().trim().min(1).max(4096).optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const undoRewindRequestSchema = z
  .object({
    backupId: identifier,
    commandId: z.uuid(),
  })
  .strict();

export const revertFileRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    relativePath: z.string().min(1).max(4096),
    commandId: z.uuid(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const revertHunkRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    relativePath: z.string().min(1).max(4096),
    hunkIndex: z.number().int().min(0).max(500),
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    commandId: z.uuid(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const detectVerifyCommandsRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const runVerifyCommandRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    command: z.string().trim().min(1).max(500),
    timeoutMs: z.number().int().min(1000).max(60_000).optional(),
    targetId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const cleanupCheckpointsRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid().optional(),
    maxKeepRefs: z.number().int().min(1).max(500).optional(),
    maxAgeDays: z.number().int().min(1).max(365).optional(),
  })
  .strict();

export type ShadowSnapshotResult =
  | {
      isGitRepo: true;
      ref: string;
      treeOid: string;
      commitOid: string;
    }
  | {
      isGitRepo: false;
      ref: null;
      treeOid: null;
      commitOid: null;
    };

export class WorkspaceCodeService {
  async listDir(
    grant: WorkspaceDirectoryGrant,
    params: { relativePath?: string; cursor?: string; limit?: number },
  ): Promise<WorkspaceDirPage> {
    const normalized = normalizeWorkspaceRelativePath(params.relativePath ?? "", true);
    const { target } = resolveContainedTarget(grant.root, normalized, true);
    const targetStat = lstatSync(target);
    if (!targetStat.isDirectory()) {
      throw new DomainError("invalid", "目标路径不是目录。");
    }

    const limit = Math.min(
      Math.max(params.limit ?? 60, 1),
      inProcessSdkLimits.maxDirEntriesPerPage,
    );

    const rawEntries: Array<{ name: string; kind: "file" | "directory"; sizeBytes: number | null }> = [];
    const dir = opendirSync(target);
    try {
      let entry = dir.readSync();
      while (entry) {
        if (rawEntries.length >= 2000) break;
        const name = entry.name;
        if (isPermittedPathSegment(name)) {
          try {
            const childPath = resolve(target, name);
            const stat = lstatSync(childPath);
            if (!stat.isSymbolicLink()) {
              if (stat.isDirectory()) {
                rawEntries.push({ name, kind: "directory", sizeBytes: null });
              } else if (stat.isFile()) {
                rawEntries.push({ name, kind: "file", sizeBytes: stat.size });
              }
            }
          } catch {
            // Skip transient unreadable entries
          }
        }
        entry = dir.readSync();
      }
    } finally {
      dir.closeSync();
    }

    const repo = await checkIsGitWorkTree(grant.root);
    const ignored = repo.isGitRepo
      ? await filterIgnoredNames(
          grant.root,
          normalized,
          rawEntries.map((item) => item.name),
        )
      : new Set<string>();

    const visible: WorkspaceDirEntry[] = rawEntries
      .filter((item) => !ignored.has(item.name))
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      })
      .map((item) => ({
        name: item.name,
        path: normalized ? `${normalized}/${item.name}` : item.name,
        kind: item.kind,
        sizeBytes: item.sizeBytes,
      }));

    let startIndex = 0;
    if (params.cursor) {
      const idx = visible.findIndex((item) => {
        const key = `${item.kind === "directory" ? "0" : "1"}:${item.name}`;
        return key > params.cursor!;
      });
      startIndex = idx === -1 ? visible.length : idx;
    }

    const pageEntries = visible.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < visible.length;
    const last = pageEntries[pageEntries.length - 1];
    const nextCursor =
      hasMore && last ? `${last.kind === "directory" ? "0" : "1"}:${last.name}` : null;

    return {
      grantId: grant.grantId,
      relativePath: normalized,
      entries: pageEntries,
      hasMore,
      nextCursor,
    };
  }

  async readFile(
    grant: WorkspaceDirectoryGrant,
    params: { relativePath: string; startLine?: number; maxLines?: number; maxBytes?: number },
  ): Promise<WorkspaceFileSlice> {
    const normalized = normalizeWorkspaceRelativePath(params.relativePath, false);
    const { target } = resolveContainedTarget(grant.root, normalized, true);
    const linfo = lstatSync(target);
    if (!linfo.isFile() || linfo.isSymbolicLink()) {
      throw new DomainError("invalid", "目标路径不是普通文件。");
    }

    const startLine = Math.max(params.startLine ?? 1, 1);
    const maxLines = Math.min(
      Math.max(params.maxLines ?? 300, 1),
      inProcessSdkLimits.maxFileLinesPerRead,
    );
    const maxBytes = Math.min(
      Math.max(params.maxBytes ?? inProcessSdkLimits.maxFileBytesPerRead, 1024),
      inProcessSdkLimits.maxFileBytesPerRead,
    );

    const noFollowFlag = constants.O_NOFOLLOW ?? 0;
    const fd = openSync(target, constants.O_RDONLY | noFollowFlag);
    try {
      const finfo = fstatSync(fd);
      if (finfo.dev !== linfo.dev || finfo.ino !== linfo.ino || !finfo.isFile()) {
        throw new DomainError("conflict", "文件已发生变化，请刷新后重试。");
      }

      const byteLength = finfo.size;
      const sampleSize = Math.min(byteLength, 8192);
      const sample = Buffer.alloc(sampleSize);
      if (sampleSize > 0) readSync(fd, sample, 0, sampleSize, 0);
      if (sample.includes(0)) {
        return {
          grantId: grant.grantId,
          path: normalized,
          content: null,
          startLine: 1,
          endLine: 0,
          totalLines: null,
          byteLength,
          binary: true,
          truncated: true,
          hasMoreLines: false,
          editable: false,
          sha256: null,
        };
      }

      if (byteLength > MAX_HASHABLE_FILE_BYTES) {
        const previewBuf = Buffer.alloc(maxBytes);
        const bytesRead = readSync(fd, previewBuf, 0, maxBytes, 0);
        const rawText = previewBuf.subarray(0, bytesRead).toString("utf8");
        const lines = rawText.split(/\r?\n/);
        const sliced = lines.slice(0, maxLines);
        return {
          grantId: grant.grantId,
          path: normalized,
          content: sliced.join("\n"),
          startLine: 1,
          endLine: sliced.length,
          totalLines: null,
          byteLength,
          binary: false,
          truncated: true,
          hasMoreLines: true,
          editable: false,
          sha256: null,
        };
      }

      const fullBuf = Buffer.alloc(byteLength);
      let offset = 0;
      while (offset < byteLength) {
        const read = readSync(fd, fullBuf, offset, byteLength - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      const exactBuf = fullBuf.subarray(0, offset);
      const digest = sha256Hex(exactBuf);
      const fullText = exactBuf.toString("utf8");
      const allLines = fullText.length === 0 ? [] : fullText.split(/\r?\n/);
      const totalLines = allLines.length;
      const zeroIdx = Math.min(startLine - 1, totalLines);
      const selectedLines: string[] = [];
      let usedBytes = 0;
      let hitByteBudget = false;

      for (let i = zeroIdx; i < allLines.length && selectedLines.length < maxLines; i++) {
        const line = allLines[i]!;
        const addition = Buffer.byteLength(line, "utf8") + (selectedLines.length > 0 ? 1 : 0);
        if (selectedLines.length > 0 && usedBytes + addition > maxBytes) {
          hitByteBudget = true;
          break;
        }
        selectedLines.push(line);
        usedBytes += addition;
      }

      const endLine = selectedLines.length > 0 ? zeroIdx + selectedLines.length : Math.max(startLine - 1, 0);
      const hasMoreLines = zeroIdx + selectedLines.length < totalLines;
      return {
        grantId: grant.grantId,
        path: normalized,
        content: selectedLines.join("\n"),
        startLine: totalLines === 0 ? 1 : zeroIdx + 1,
        endLine,
        totalLines,
        byteLength,
        binary: false,
        truncated: hitByteBudget,
        hasMoreLines,
        editable: byteLength <= inProcessSdkLimits.maxEditableFileBytes,
        sha256: digest,
      };
    } finally {
      closeSync(fd);
    }
  }

  async writeFile(
    grant: WorkspaceDirectoryGrant,
    params: { relativePath: string; content: string; expectedSha256: string },
  ): Promise<WorkspaceWriteResult> {
    const normalized = normalizeWorkspaceRelativePath(params.relativePath, false);
    const contentBytes = Buffer.byteLength(params.content, "utf8");
    if (contentBytes > inProcessSdkLimits.maxEditableFileBytes) {
      throw new DomainError("invalid", "轻量编辑仅支持不超过 512 KiB 的文本文件。");
    }

    const { target, segments } = resolveContainedTarget(grant.root, normalized, true);
    const linfo = lstatSync(target);
    if (!linfo.isFile() || linfo.isSymbolicLink()) {
      throw new DomainError("invalid", "目标路径不是普通文件。");
    }

    const noFollowFlag = constants.O_NOFOLLOW ?? 0;
    const fd = openSync(target, constants.O_RDONLY | noFollowFlag);
    let currentSha = "";
    try {
      const finfo = fstatSync(fd);
      if (finfo.dev !== linfo.dev || finfo.ino !== linfo.ino) {
        throw new DomainError("conflict", "文件已在外部修改，请刷新后再保存。");
      }
      if (finfo.size > MAX_HASHABLE_FILE_BYTES) {
        throw new DomainError("invalid", "文件过大，不支持轻量编辑。");
      }
      const buf = Buffer.alloc(finfo.size);
      let readOffset = 0;
      while (readOffset < finfo.size) {
        const bytes = readSync(fd, buf, readOffset, finfo.size - readOffset, readOffset);
        if (bytes <= 0) break;
        readOffset += bytes;
      }
      currentSha = sha256Hex(buf.subarray(0, readOffset));
    } finally {
      closeSync(fd);
    }

    if (currentSha !== params.expectedSha256) {
      throw new DomainError("conflict", "文件已在外部修改，请刷新后再保存。");
    }

    const parentDir = resolve(grant.root, ...segments.slice(0, -1));
    const tempFile = resolve(parentDir, `.morphz-code-edit-${randomUUID()}`);
    try {
      writeFileSync(tempFile, params.content, { encoding: "utf8", mode: linfo.mode & 0o777 });
      renameSync(tempFile, target);
    } catch (error) {
      try {
        unlinkSync(tempFile);
      } catch {
        // Ignore cleanup failures
      }
      throw error;
    }

    const nextSha = sha256Hex(params.content);
    return {
      grantId: grant.grantId,
      path: normalized,
      sha256: nextSha,
      byteLength: contentBytes,
    };
  }

  async gitStatus(
    grant: WorkspaceDirectoryGrant,
    params: { cursor?: string; limit?: number },
  ): Promise<WorkspaceGitStatus> {
    const repo = await checkIsGitWorkTree(grant.root);
    if (!repo.isGitRepo) {
      return {
        grantId: grant.grantId,
        isGitRepo: false,
        branch: null,
        ahead: 0,
        behind: 0,
        isLinkedWorktree: false,
        entries: [],
        hasMore: false,
        nextCursor: null,
        truncated: false,
      };
    }

    const limit = Math.min(
      Math.max(params.limit ?? 80, 1),
      inProcessSdkLimits.maxGitStatusEntriesPerPage,
    );

    const statusRes = await runGit(
      grant.root,
      ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"],
      2 * 1024 * 1024,
    );
    if (!statusRes.ok) {
      throw new DomainError("invalid", `读取 Git 状态失败：${statusRes.stderr.trim() || "未知错误"}`);
    }

    let branch: string | null = null;
    let ahead = 0;
    let behind = 0;
    const allEntries: WorkspaceGitEntry[] = [];
    let truncated = false;

    const tokens = statusRes.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const line = tokens[i];
      if (!line) continue;
      if (line.startsWith("# branch.head ")) {
        const name = line.slice("# branch.head ".length);
        branch = name === "(detached)" ? "HEAD (游离)" : name;
        continue;
      }
      if (line.startsWith("# branch.ab ")) {
        const match = /\+(\d+)\s+-(\d+)/.exec(line);
        if (match) {
          ahead = Number.parseInt(match[1]!, 10) || 0;
          behind = Number.parseInt(match[2]!, 10) || 0;
        }
        continue;
      }
      if (line.startsWith("# ")) continue;

      if (allEntries.length >= 2000) {
        truncated = true;
        break;
      }

      if (line.startsWith("1 ")) {
        const xy = line.slice(2, 4);
        const parts = line.split(" ");
        const filePath = parts.slice(8).join(" ");
        if (!isPathPermittedForListing(filePath)) continue;
        const stagedChar = xy[0] ?? ".";
        const unstagedChar = xy[1] ?? ".";
        const status = mapPorcelainStatus(stagedChar, unstagedChar);
        allEntries.push({
          path: filePath,
          status,
          staged: stagedChar !== ".",
          unstaged: unstagedChar !== ".",
        });
      } else if (line.startsWith("2 ")) {
        const xy = line.slice(2, 4);
        const parts = line.split(" ");
        const filePath = parts.slice(9).join(" ");
        const origPath = tokens[++i] ?? null;
        if (!isPathPermittedForListing(filePath)) continue;
        allEntries.push({
          path: filePath,
          ...(origPath ? { previousPath: origPath } : {}),
          status: "R",
          staged: (xy[0] ?? ".") !== ".",
          unstaged: (xy[1] ?? ".") !== ".",
        });
      } else if (line.startsWith("u ")) {
        const parts = line.split(" ");
        const filePath = parts.slice(10).join(" ");
        if (!isPathPermittedForListing(filePath)) continue;
        allEntries.push({
          path: filePath,
          status: "M",
          staged: true,
          unstaged: true,
        });
      } else if (line.startsWith("? ")) {
        const filePath = line.slice(2);
        if (!isPathPermittedForListing(filePath)) continue;
        allEntries.push({
          path: filePath,
          status: "?",
          staged: false,
          unstaged: true,
        });
      }
    }

    allEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    let startIndex = 0;
    if (params.cursor) {
      const idx = allEntries.findIndex((entry) => entry.path > params.cursor!);
      startIndex = idx === -1 ? allEntries.length : idx;
    }

    const pageEntries = allEntries.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < allEntries.length;
    const nextCursor = hasMore ? pageEntries[pageEntries.length - 1]!.path : null;

    return {
      grantId: grant.grantId,
      isGitRepo: true,
      branch,
      ahead,
      behind,
      isLinkedWorktree: repo.isLinkedWorktree,
      entries: pageEntries,
      hasMore,
      nextCursor,
      truncated,
    };
  }

  async gitDiff(
    grant: WorkspaceDirectoryGrant,
    params: {
      relativePath: string;
      mode: "uncommitted" | "branch";
      baseBranch?: string;
      maxBytes?: number;
    },
  ): Promise<WorkspaceGitDiff> {
    const normalized = normalizeWorkspaceRelativePath(params.relativePath, false);
    const repo = await checkIsGitWorkTree(grant.root);
    if (!repo.isGitRepo) {
      throw new DomainError("invalid", "当前目录不是 Git 仓库，无法计算 Diff。");
    }

    const maxBytes = Math.min(
      Math.max(params.maxBytes ?? inProcessSdkLimits.maxDiffBytesPerRead, 1024),
      inProcessSdkLimits.maxDiffBytesPerRead,
    );

    let resolvedBase: string | null = null;
    let patch = "";

    if (params.mode === "branch") {
      resolvedBase = params.baseBranch ?? (await detectBaseBranch(grant.root));
      if (!resolvedBase) {
        return {
          grantId: grant.grantId,
          path: normalized,
          mode: "branch",
          baseBranch: null,
          patch: "",
          added: 0,
          removed: 0,
          binary: false,
          truncated: false,
        };
      }
      const diffRes = await runGit(
        grant.root,
        ["diff", "--no-color", "--unified=3", `${resolvedBase}...HEAD`, "--", normalized],
        maxBytes + 32_768,
      );
      if (!diffRes.ok) {
        throw new DomainError("invalid", `读取分支 Diff 失败：${diffRes.stderr.trim()}`);
      }
      patch = diffRes.stdout;
    } else {
      const hasHead = (await runGit(grant.root, ["rev-parse", "--verify", "HEAD"])).ok;
      const diffArgs = hasHead
        ? ["diff", "--no-color", "--unified=3", "HEAD", "--", normalized]
        : ["diff", "--no-color", "--unified=3", "--cached", "--", normalized];
      const diffRes = await runGit(grant.root, diffArgs, maxBytes + 32_768);
      if (!diffRes.ok) {
        throw new DomainError("invalid", `读取变更 Diff 失败：${diffRes.stderr.trim()}`);
      }
      patch = diffRes.stdout;

      if (!patch) {
        // Check if this is an untracked file and synthesize a bounded unified added diff.
        const untrackedRes = await runGit(grant.root, [
          "ls-files",
          "--others",
          "--exclude-standard",
          "--",
          normalized,
        ]);
        if (untrackedRes.ok && untrackedRes.stdout.trim()) {
          const slice = await this.readFile(grant, {
            relativePath: normalized,
            startLine: 1,
            maxLines: inProcessSdkLimits.maxFileLinesPerRead,
            maxBytes: MAX_UNTRACKED_DIFF_BYTES,
          });
          if (slice.binary) {
            return {
              grantId: grant.grantId,
              path: normalized,
              mode: "uncommitted",
              baseBranch: null,
              patch: `Binary file ${normalized} added`,
              added: 0,
              removed: 0,
              binary: true,
              truncated: true,
            };
          }
          const lines = slice.content ? slice.content.split("\n") : [];
          const body = lines.map((line) => `+${line}`).join("\n");
          patch = `--- /dev/null\n+++ b/${normalized}\n@@ -0,0 +1,${lines.length} @@\n${body}${body ? "\n" : ""}`;
          if (slice.truncated || slice.hasMoreLines) {
            return {
              grantId: grant.grantId,
              path: normalized,
              mode: "uncommitted",
              baseBranch: null,
              patch,
              added: lines.length,
              removed: 0,
              binary: false,
              truncated: true,
            };
          }
        }
      }
    }

    const binary = /^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch);
    let truncated = false;
    const encoder = new TextEncoder();
    const bytes = encoder.encode(patch);
    if (bytes.byteLength > maxBytes) {
      truncated = true;
      patch = new TextDecoder().decode(bytes.subarray(0, maxBytes));
      const lastNl = patch.lastIndexOf("\n");
      if (lastNl > 0) patch = patch.slice(0, lastNl + 1);
    }

    let added = 0;
    let removed = 0;
    if (!binary) {
      for (const line of patch.split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++ ")) added += 1;
        else if (line.startsWith("-") && !line.startsWith("--- ")) removed += 1;
      }
    }

    return {
      grantId: grant.grantId,
      path: normalized,
      mode: params.mode,
      baseBranch: resolvedBase,
      patch,
      added,
      removed,
      binary,
      truncated,
    };
  }

  async listWorktrees(
    grant: WorkspaceDirectoryGrant,
    authorizedGrants: readonly WorkspaceDirectoryGrant[] = [],
  ): Promise<WorkspaceWorktreeList> {
    const repo = await checkIsGitWorkTree(grant.root);
    if (!repo.isGitRepo) {
      return {
        grantId: grant.grantId,
        isGitRepo: false,
        worktrees: [],
      };
    }

    const res = await runGit(grant.root, ["worktree", "list", "--porcelain"]);
    if (!res.ok) {
      return {
        grantId: grant.grantId,
        isGitRepo: true,
        worktrees: [],
      };
    }

    const grantByRoot = new Map<string, WorkspaceDirectoryGrant>();
    for (const item of authorizedGrants) {
      try {
        grantByRoot.set(realpathSync(item.root), item);
      } catch {
        grantByRoot.set(item.root, item);
      }
    }
    grantByRoot.set(realpathSync(grant.root), grant);

    const realRoot = realpathSync(grant.root);
    const rawEntries: Array<{
      normalizedPath: string;
      head: string | null;
      branch: string | null;
      detached: boolean;
      locked: boolean;
      prunable: boolean;
    }> = [];
    let current: {
      path?: string;
      head?: string | null;
      branch?: string | null;
      detached?: boolean;
      locked?: boolean;
      prunable?: boolean;
    } | null = null;

    const flush = () => {
      if (!current?.path || rawEntries.length >= inProcessSdkLimits.maxWorktreesPerRepo) return;
      let normalizedPath = current.path;
      try {
        normalizedPath = realpathSync(current.path);
      } catch {
        // Keep reported path if missing on disk
      }
      rawEntries.push({
        normalizedPath,
        head: current.head ?? null,
        branch: current.branch ?? null,
        detached: Boolean(current.detached),
        locked: Boolean(current.locked),
        prunable: Boolean(current.prunable),
      });
    };

    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) {
        flush();
        current = null;
        continue;
      }
      if (line.startsWith("worktree ")) {
        flush();
        current = { path: line.slice("worktree ".length), head: null, branch: null, detached: false };
      } else if (current && line.startsWith("HEAD ")) {
        current.head = line.slice("HEAD ".length).slice(0, 12);
      } else if (current && line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      } else if (current && line === "detached") {
        current.detached = true;
      } else if (current && (line === "locked" || line.startsWith("locked "))) {
        current.locked = true;
      } else if (current && (line === "prunable" || line.startsWith("prunable "))) {
        current.prunable = true;
      }
    }
    flush();

    const worktrees: WorkspaceWorktreeInfo[] = await Promise.all(
      rawEntries.map(async (entry, index) => {
        const matchedGrant = grantByRoot.get(entry.normalizedPath);
        let dirtyCount: number | undefined;
        let ahead: number | undefined;
        let behind: number | undefined;
        if (!entry.prunable && matchedGrant) {
          const st = await runGit(
            entry.normalizedPath,
            ["status", "--porcelain=v2", "--branch", "-z"],
            512 * 1024,
          );
          if (st.ok) {
            let dirty = 0;
            for (const tok of st.stdout.split("\0")) {
              if (!tok) continue;
              if (tok.startsWith("# branch.ab ")) {
                const match = /\+(\d+)\s+-(\d+)/.exec(tok);
                if (match) {
                  ahead = Number.parseInt(match[1]!, 10) || 0;
                  behind = Number.parseInt(match[2]!, 10) || 0;
                }
              } else if (!tok.startsWith("# ")) {
                dirty += 1;
              }
            }
            dirtyCount = dirty;
          }
        }
        return {
          worktreeId: sha256Hex(entry.normalizedPath).slice(0, 16),
          path: entry.normalizedPath,
          name: basename(entry.normalizedPath) || entry.normalizedPath,
          head: entry.head,
          branch: entry.branch,
          detached: entry.detached,
          isCurrent: entry.normalizedPath === realRoot,
          isMain: index === 0,
          ...(dirtyCount !== undefined ? { dirtyCount } : {}),
          ...(ahead !== undefined ? { ahead } : {}),
          ...(behind !== undefined ? { behind } : {}),
          locked: entry.locked,
          prunable: entry.prunable,
          grantId: matchedGrant?.grantId ?? null,
        };
      }),
    );

    return {
      grantId: grant.grantId,
      isGitRepo: true,
      worktrees,
    };
  }

  async isGitRepo(root: string): Promise<boolean> {
    const repo = await checkIsGitWorkTree(root);
    return repo.isGitRepo;
  }

  /**
   * Captures the exact working tree state into a hidden Git ref using an isolated temporary
   * GIT_INDEX_FILE. Never modifies .git/index, HEAD, branches, or git stash, and never
   * initializes .git in a plain directory.
   */
  async captureShadowSnapshot(root: string, refName: string): Promise<ShadowSnapshotResult> {
    const repo = await checkIsGitWorkTree(root);
    if (!repo.isGitRepo) {
      return { isGitRepo: false, ref: null, treeOid: null, commitOid: null };
    }
    assertSafeMorphzRef(refName);

    const lsRes = await runGit(
      root,
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      4 * 1024 * 1024,
      undefined,
      { timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
    );
    if (!lsRes.ok) {
      throw new DomainError("invalid", `采集工作区快照失败：${lsRes.stderr.trim() || "无法列出文件"}`);
    }

    const candidates: string[] = [];
    for (const relPath of lsRes.stdout.split("\0")) {
      if (!relPath || !isPathPermittedForListing(relPath)) continue;
      const absPath = resolve(root, relPath);
      try {
        const stat = lstatSync(absPath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        if (stat.size > MAX_SNAPSHOT_FILE_BYTES) continue;
        candidates.push(relPath);
      } catch {
        // File removed concurrently; skip cleanly
      }
    }

    const tempIndex = resolve(tmpdir(), `morphz-shadow-idx-${randomUUID()}`);
    const shadowEnv = {
      GIT_INDEX_FILE: tempIndex,
      GIT_AUTHOR_NAME: "Morphz Checkpoint",
      GIT_AUTHOR_EMAIL: "checkpoint@morphz.local",
      GIT_COMMITTER_NAME: "Morphz Checkpoint",
      GIT_COMMITTER_EMAIL: "checkpoint@morphz.local",
    };

    try {
      const BATCH_SIZE = 2000;
      for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
        const batch = candidates.slice(i, i + BATCH_SIZE);
        const inputBuf = Buffer.from(batch.join("\0") + "\0", "utf8");
        const addRes = await runGit(
          root,
          ["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
          1024 * 1024,
          inputBuf,
          { extraEnv: shadowEnv, timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
        );
        if (!addRes.ok) {
          throw new DomainError("invalid", `写入临时快照索引失败：${addRes.stderr.trim()}`);
        }
      }

      const treeRes = await runGit(root, ["write-tree"], 256 * 1024, undefined, {
        extraEnv: shadowEnv,
        timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS,
      });
      if (!treeRes.ok) {
        throw new DomainError("invalid", `生成快照树失败：${treeRes.stderr.trim()}`);
      }
      const treeOid = treeRes.stdout.trim();

      const commitRes = await runGit(
        root,
        ["commit-tree", treeOid, "-m", "morphz shadow snapshot"],
        256 * 1024,
        undefined,
        { extraEnv: shadowEnv, timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
      );
      if (!commitRes.ok) {
        throw new DomainError("invalid", `创建快照提交失败：${commitRes.stderr.trim()}`);
      }
      const commitOid = commitRes.stdout.trim();

      const refRes = await runGit(root, ["update-ref", refName, commitOid], 256 * 1024, undefined, {
        timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS,
      });
      if (!refRes.ok) {
        throw new DomainError("invalid", `更新快照引用失败：${refRes.stderr.trim()}`);
      }

      return {
        isGitRepo: true,
        ref: refName,
        treeOid,
        commitOid,
      };
    } finally {
      try {
        rmSync(tempIndex, { force: true });
      } catch {
        // Ignore temp index cleanup failures
      }
    }
  }

  async diffSnapshotStats(
    root: string,
    preRef: string,
    postRef: string,
  ): Promise<{ filesChanged: number; addedLines: number; removedLines: number }> {
    assertSafeMorphzRef(preRef);
    assertSafeMorphzRef(postRef);
    const numstatRes = await runGit(
      root,
      ["diff", "--numstat", "-z", preRef, postRef],
      2 * 1024 * 1024,
      undefined,
      { timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
    );
    if (!numstatRes.ok) {
      return { filesChanged: 0, addedLines: 0, removedLines: 0 };
    }
    const stats = parseNumstatZ(numstatRes.stdout);
    let filesChanged = 0;
    let addedLines = 0;
    let removedLines = 0;
    for (const [path, entry] of stats) {
      if (!isPathPermittedForListing(path)) continue;
      filesChanged += 1;
      addedLines += entry.added;
      removedLines += entry.removed;
    }
    return { filesChanged, addedLines, removedLines };
  }

  async listSnapshotChangedFiles(
    grant: WorkspaceDirectoryGrant,
    params: { checkpointId: string; preRef: string; postRef: string; cursor?: string; limit?: number },
  ): Promise<CodeTurnDiffFilesPage> {
    assertSafeMorphzRef(params.preRef);
    assertSafeMorphzRef(params.postRef);
    const repo = await checkIsGitWorkTree(grant.root);
    if (!repo.isGitRepo) {
      return {
        grantId: grant.grantId,
        checkpointId: params.checkpointId,
        isGitRepo: false,
        entries: [],
        hasMore: false,
        nextCursor: null,
      };
    }

    const [statusRes, numstatRes] = await Promise.all([
      runGit(
        grant.root,
        ["diff", "--name-status", "-z", params.preRef, params.postRef],
        2 * 1024 * 1024,
        undefined,
        { timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
      ),
      runGit(
        grant.root,
        ["diff", "--numstat", "-z", params.preRef, params.postRef],
        2 * 1024 * 1024,
        undefined,
        { timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
      ),
    ]);
    if (!statusRes.ok) {
      throw new DomainError("invalid", `读取轮次变更列表失败：${statusRes.stderr.trim()}`);
    }

    const numStats = numstatRes.ok ? parseNumstatZ(numstatRes.stdout) : new Map<string, { added: number; removed: number }>();
    const allEntries = parseNameStatusZ(statusRes.stdout)
      .filter((item) => isPathPermittedForListing(item.path))
      .map((item): CodeTurnDiffFile => {
        const counts = numStats.get(item.path);
        return {
          path: item.path,
          ...(item.previousPath ? { previousPath: item.previousPath } : {}),
          status: item.status,
          added: counts?.added ?? 0,
          removed: counts?.removed ?? 0,
        };
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const limit = Math.min(
      Math.max(params.limit ?? 80, 1),
      inProcessSdkLimits.maxGitStatusEntriesPerPage,
    );
    let startIndex = 0;
    if (params.cursor) {
      const idx = allEntries.findIndex((entry) => entry.path > params.cursor!);
      startIndex = idx === -1 ? allEntries.length : idx;
    }
    const pageEntries = allEntries.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < allEntries.length;
    const nextCursor = hasMore ? pageEntries[pageEntries.length - 1]!.path : null;

    return {
      grantId: grant.grantId,
      checkpointId: params.checkpointId,
      isGitRepo: true,
      entries: pageEntries,
      hasMore,
      nextCursor,
    };
  }

  async diffSnapshots(
    grant: WorkspaceDirectoryGrant,
    params: {
      checkpointId: string;
      preRef: string;
      postRef: string;
      relativePath: string;
      maxBytes?: number;
    },
  ): Promise<WorkspaceGitDiff> {
    assertSafeMorphzRef(params.preRef);
    assertSafeMorphzRef(params.postRef);
    const normalized = normalizeWorkspaceRelativePath(params.relativePath, false);
    const repo = await checkIsGitWorkTree(grant.root);
    if (!repo.isGitRepo) {
      throw new DomainError("invalid", "当前目录不是 Git 仓库，无法计算 Diff。");
    }

    const maxBytes = Math.min(
      Math.max(params.maxBytes ?? inProcessSdkLimits.maxDiffBytesPerRead, 1024),
      inProcessSdkLimits.maxDiffBytesPerRead,
    );
    const diffRes = await runGit(
      grant.root,
      ["diff", "--no-color", "--unified=3", params.preRef, params.postRef, "--", normalized],
      maxBytes + 32_768,
      undefined,
      { timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
    );
    if (!diffRes.ok) {
      throw new DomainError("invalid", `读取轮次 Diff 失败：${diffRes.stderr.trim()}`);
    }
    let patch = diffRes.stdout;
    const binary = /^Binary files .* differ$/m.test(patch) || /^GIT binary patch$/m.test(patch);
    let truncated = false;
    const encoder = new TextEncoder();
    const bytes = encoder.encode(patch);
    if (bytes.byteLength > maxBytes) {
      truncated = true;
      patch = new TextDecoder().decode(bytes.subarray(0, maxBytes));
      const lastNl = patch.lastIndexOf("\n");
      if (lastNl > 0) patch = patch.slice(0, lastNl + 1);
    }
    let added = 0;
    let removed = 0;
    if (!binary) {
      for (const line of patch.split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++ ")) added += 1;
        else if (line.startsWith("-") && !line.startsWith("--- ")) removed += 1;
      }
    }
    return {
      grantId: grant.grantId,
      path: normalized,
      mode: "turn",
      baseBranch: null,
      checkpointId: params.checkpointId,
      patch,
      added,
      removed,
      binary,
      truncated,
    };
  }

  /**
   * Restores the working tree to `targetRef` after capturing a full safety backup into
   * `backupRefName`. Preserves all .gitignored artifacts and blocked paths, and never
   * touches the user's real .git/index or HEAD.
   */
  async restoreSnapshot(
    root: string,
    targetRef: string,
    backupRefName: string,
  ): Promise<{ backupRef: string; backupTreeOid: string }> {
    assertSafeMorphzRef(targetRef);
    assertSafeMorphzRef(backupRefName);
    const repo = await checkIsGitWorkTree(root);
    if (!repo.isGitRepo) {
      throw new DomainError("invalid", "非 Git 目录不支持文件快照恢复。");
    }

    const verifyRes = await runGit(root, ["rev-parse", "--verify", `${targetRef}^{tree}`]);
    if (!verifyRes.ok) {
      throw new DomainError("not_found", "目标快照已不可用或已被清理。");
    }

    const backup = await this.captureShadowSnapshot(root, backupRefName);
    if (!backup.isGitRepo) {
      throw new DomainError("invalid", "创建回滚安全备份失败。");
    }

    const [targetLs, currentLs] = await Promise.all([
      runGit(root, ["ls-tree", "-r", "-z", "--name-only", targetRef], 4 * 1024 * 1024, undefined, {
        timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS,
      }),
      runGit(
        root,
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        4 * 1024 * 1024,
        undefined,
        { timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
      ),
    ]);
    if (!targetLs.ok || !currentLs.ok) {
      throw new DomainError("invalid", "读取快照文件清单失败，已保留原文件。");
    }

    const targetFiles = new Set(targetLs.stdout.split("\0").filter(Boolean));
    for (const relPath of currentLs.stdout.split("\0")) {
      if (!relPath || targetFiles.has(relPath) || !isPathPermittedForListing(relPath)) continue;
      try {
        const absPath = resolve(root, relPath);
        const st = lstatSync(absPath);
        if (
          !st.isSymbolicLink() &&
          st.isFile() &&
          st.size <= MAX_SNAPSHOT_FILE_BYTES
        ) {
          unlinkSync(absPath);
        }
      } catch {
        // Ignore missing/unremovable entries
      }
    }

    if (targetFiles.size > 0) {
      const tempIndex = resolve(tmpdir(), `morphz-restore-idx-${randomUUID()}`);
      const restoreEnv = { GIT_INDEX_FILE: tempIndex };
      try {
        const readTreeRes = await runGit(root, ["read-tree", targetRef], 512 * 1024, undefined, {
          extraEnv: restoreEnv,
          timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS,
        });
        if (!readTreeRes.ok) {
          throw new DomainError("invalid", `恢复快照树失败：${readTreeRes.stderr.trim()}`);
        }
        const checkoutRes = await runGit(
          root,
          ["checkout-index", "-a", "-f"],
          512 * 1024,
          undefined,
          { extraEnv: restoreEnv, timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS },
        );
        if (!checkoutRes.ok) {
          throw new DomainError("invalid", `写入恢复文件失败：${checkoutRes.stderr.trim()}`);
        }
      } finally {
        try {
          rmSync(tempIndex, { force: true });
        } catch {
          // Ignore temp index cleanup failure
        }
      }
    }

    return {
      backupRef: backup.ref,
      backupTreeOid: backup.treeOid,
    };
  }

  async pruneShadowRefs(root: string, keepRefs: ReadonlySet<string> = new Set(), maxKeep = 200): Promise<void> {
    const repo = await checkIsGitWorkTree(root);
    if (!repo.isGitRepo) return;
    const refsRes = await runGit(
      root,
      ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", SHADOW_REF_PREFIX],
      512 * 1024,
    );
    if (!refsRes.ok) return;
    const refs = refsRes.stdout.split(/\r?\n/).filter(Boolean);
    if (refs.length <= maxKeep) return;
    let kept = 0;
    for (const ref of refs) {
      if (keepRefs.has(ref)) continue;
      kept += 1;
      if (kept > maxKeep) {
        await runGit(root, ["update-ref", "-d", ref]);
      }
    }
  }

  async createWorktree(
    grant: WorkspaceDirectoryGrant,
    params: {
      branch: string;
      baseRef?: string;
      destinationPath?: string;
      fromCommitRef?: string;
    },
  ): Promise<{ worktreePath: string; worktree: WorkspaceWorktreeInfo }> {
    const branch = params.branch.trim();
    const branchCheck = await runGit(grant.root, ["check-ref-format", "--branch", branch]);
    if (!branch || !branchCheck.ok) {
      throw new DomainError("invalid", "Worktree 分支名无效。");
    }

    const wtList = await this.listWorktrees(grant, []);
    if (!wtList.isGitRepo || wtList.worktrees.length === 0) {
      throw new DomainError("invalid", "只有 Git 仓库支持创建 Worktree。");
    }
    if (wtList.worktrees.length >= inProcessSdkLimits.maxWorktreesPerRepo) {
      throw new DomainError("conflict", "当前仓库 Worktree 数量已达上限。");
    }

    const mainRoot = wtList.worktrees.find((w) => w.isMain)?.path ?? realpathSync(grant.root);
    const repoName = sanitizeSlug(basename(mainRoot) || "repo");
    const branchSlug = sanitizeSlug(branch);
    const baseRoot = process.env.MORPHZ_WORKTREES_DIR?.trim() || resolve(homedir(), ".morphz", "worktrees");
    const targetPath = params.destinationPath?.trim()
      ? resolveWorktreeDestination(params.destinationPath.trim())
      : resolve(baseRoot, repoName, branchSlug);

    try {
      lstatSync(targetPath);
      throw new DomainError("conflict", "目标 Worktree 目录已存在，请换一个路径或分支名。");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });

    const branchExists = (
      await runGit(grant.root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
    ).ok;

    if (branchExists && params.fromCommitRef) {
      throw new DomainError("conflict", "分支名已存在，请为分叉指定新的分支名称。");
    }

    const startPoint = params.fromCommitRef ?? params.baseRef?.trim() ?? "HEAD";
    if (params.fromCommitRef) {
      assertSafeMorphzRef(params.fromCommitRef);
    }

    const args = branchExists
      ? ["worktree", "add", targetPath, branch]
      : ["worktree", "add", "-b", branch, targetPath, startPoint];
    const addRes = await runGit(grant.root, args, 512 * 1024, undefined, {
      timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS,
    });
    if (!addRes.ok) {
      throw new DomainError("invalid", `创建 Worktree 失败：${addRes.stderr.trim() || "请检查基准分支"}`);
    }

    const realTarget = realpathSync(targetPath);
    const updated = await this.listWorktrees(grant, []);
    const created = updated.worktrees.find((w) => w.path === realTarget);
    if (!created) {
      throw new DomainError("invalid", "Worktree 已创建但未能读取状态。");
    }
    return { worktreePath: realTarget, worktree: created };
  }

  async removeWorktree(
    grant: WorkspaceDirectoryGrant,
    params: { worktreeId: string; force?: boolean; hasActiveThreads?: boolean },
  ): Promise<{ removed: boolean; worktreeId: string; removedPath: string }> {
    const wtList = await this.listWorktrees(grant, []);
    if (!wtList.isGitRepo) {
      throw new DomainError("invalid", "当前目录不是 Git 仓库。");
    }
    const target = wtList.worktrees.find((w) => w.worktreeId === params.worktreeId);
    if (!target) {
      throw new DomainError("not_found", "未找到指定的 Worktree。");
    }
    if (target.isMain) {
      throw new DomainError("invalid", "不能删除主工作区目录。");
    }
    if (params.hasActiveThreads) {
      throw new DomainError("conflict", "该 Worktree 仍有运行中的线程，请先停止后再删除。");
    }
    let dirtyCount = target.dirtyCount;
    if (dirtyCount === undefined && !params.force && !target.prunable) {
      const st = await runGit(
        target.path,
        ["status", "--porcelain=v2", "--branch", "-z"],
        512 * 1024,
      );
      if (st.ok) {
        dirtyCount = st.stdout
          .split("\0")
          .filter((tok) => tok && !tok.startsWith("# ")).length;
      }
    }
    if ((dirtyCount ?? 0) > 0 && !params.force) {
      throw new DomainError(
        "conflict",
        "dirty_worktree: 该 Worktree 存在未提交改动，请勾选强制删除后再继续。",
      );
    }

    const args = params.force
      ? ["worktree", "remove", "--force", target.path]
      : ["worktree", "remove", target.path];
    const removeRes = await runGit(grant.root, args, 512 * 1024, undefined, {
      timeoutMs: GIT_SNAPSHOT_TIMEOUT_MS,
    });
    if (!removeRes.ok) {
      throw new DomainError("invalid", `移除 Worktree 失败：${removeRes.stderr.trim() || "未知错误"}`);
    }
    await runGit(grant.root, ["worktree", "prune"]);
    return {
      removed: true,
      worktreeId: target.worktreeId,
      removedPath: target.path,
    };
  }

  async revertFile(
    grant: WorkspaceDirectoryGrant,
    params: { relativePath: string; commandId: string },
  ): Promise<{ reverted: boolean; backupId: string }> {
    const { target } = resolveContainedTarget(grant.root, params.relativePath, false);
    const relPath = normalizeWorkspaceRelativePath(params.relativePath, false);
    const repo = await checkIsGitWorkTree(grant.root);
    if (!repo.isGitRepo) {
      throw new DomainError("invalid", "非 Git 目录不支持单文件基线回退。");
    }

    const backupId = `file_${params.commandId}`;
    const backupRef = `${BACKUP_REF_PREFIX}${backupId}`;
    await this.captureShadowSnapshot(grant.root, backupRef);

    const trackedRes = await runGit(grant.root, ["ls-files", "--error-unmatch", "--", relPath]);
    if (trackedRes.ok) {
      const checkoutRes = await runGit(grant.root, ["checkout", "--", relPath]);
      if (!checkoutRes.ok) {
        throw new DomainError("invalid", `还原文件失败：${checkoutRes.stderr.trim() || "未知错误"}`);
      }
      return { reverted: true, backupId };
    }

    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new DomainError("forbidden", "仅支持安全清理普通未跟踪文件。");
      }
      unlinkSync(target);
    } catch (err) {
      if (err instanceof DomainError) throw err;
      throw new DomainError("not_found", "待还原文件不存在。");
    }
    return { reverted: true, backupId };
  }

  async revertHunk(
    grant: WorkspaceDirectoryGrant,
    params: { relativePath: string; hunkIndex: number; expectedSha256?: string },
  ): Promise<{ reverted: boolean; afterSha256: string }> {
    const { target } = resolveContainedTarget(grant.root, params.relativePath, false);
    const relPath = normalizeWorkspaceRelativePath(params.relativePath, false);
    const repo = await checkIsGitWorkTree(grant.root);
    if (!repo.isGitRepo) {
      throw new DomainError("invalid", "非 Git 目录不支持按代码块撤销。");
    }

    if (params.expectedSha256) {
      const currentBytes = readBoundedRegularBytes(target, MAX_HASHABLE_FILE_BYTES);
      const currentSha = currentBytes !== null ? sha256Hex(currentBytes) : "";
      if (currentSha !== params.expectedSha256) {
        throw new DomainError("conflict", "文件内容已变化，请刷新后再撤销此代码块。");
      }
    }

    const diffRes = await runGit(grant.root, ["diff", "--no-color", "-U3", "--", relPath], 2 * 1024 * 1024);
    if (!diffRes.ok || !diffRes.stdout.trim()) {
      throw new DomainError("conflict", "目标代码块已变化或不存在。");
    }

    const parsed = parseDiffHeaderAndHunks(diffRes.stdout);
    const chosenHunk = parsed.hunks[params.hunkIndex];
    if (!parsed.header || !chosenHunk) {
      throw new DomainError("conflict", "目标代码块索引超出当前差异范围。");
    }

    const patchText = `${parsed.header}\n${chosenHunk}\n`;
    const applyRes = await runGit(
      grant.root,
      ["apply", "--reverse", "--whitespace=nowarn", "-"],
      1024 * 1024,
      patchText,
    );
    if (!applyRes.ok) {
      throw new DomainError("conflict", `撤销代码块失败：${applyRes.stderr.trim() || "上下文冲突"}`);
    }

    const updatedBytes = readBoundedRegularBytes(target, MAX_HASHABLE_FILE_BYTES);
    const afterSha256 = updatedBytes !== null ? sha256Hex(updatedBytes) : "";
    return { reverted: true, afterSha256 };
  }

  async detectVerifyCommands(
    grant: WorkspaceDirectoryGrant,
  ): Promise<readonly { id: string; label: string; command: string; source: string }[]> {
    const candidates: { id: string; label: string; command: string; source: string }[] = [];
    const seen = new Set<string>();
    const addCandidate = (id: string, label: string, command: string, source: string) => {
      if (candidates.length >= 8 || seen.has(command)) return;
      seen.add(command);
      candidates.push({ id, label, command, source });
    };

    const pkgBytes = readBoundedRegularBytes(resolve(grant.root, "package.json"), 64 * 1024);
    if (pkgBytes) {
      try {
        const pkg = JSON.parse(pkgBytes.toString("utf8")) as { scripts?: Record<string, unknown> };
        const scripts = pkg.scripts ?? {};
        const runner = fileExistsRegular(resolve(grant.root, "pnpm-lock.yaml"))
          ? "pnpm"
          : fileExistsRegular(resolve(grant.root, "yarn.lock"))
            ? "yarn"
            : "npm";
        for (const name of ["typecheck", "test", "lint", "check", "build"]) {
          if (typeof scripts[name] === "string" && scripts[name]!.trim()) {
            const cmd = runner === "yarn" ? `yarn ${name}` : `${runner} run ${name}`;
            addCandidate(`pkg:${name}`, name, cmd, "package.json");
          }
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    if (fileExistsRegular(resolve(grant.root, "Cargo.toml"))) {
      addCandidate("cargo:check", "cargo check", "cargo check", "Cargo.toml");
      addCandidate("cargo:test", "cargo test", "cargo test", "Cargo.toml");
    }

    if (fileExistsRegular(resolve(grant.root, "pyproject.toml"))) {
      addCandidate("python:pytest", "pytest", "pytest", "pyproject.toml");
    }

    const mkBytes = readBoundedRegularBytes(resolve(grant.root, "Makefile"), 64 * 1024);
    if (mkBytes) {
      const mkText = mkBytes.toString("utf8");
      for (const targetName of ["test", "check", "lint"]) {
        if (new RegExp(`^${targetName}:`, "m").test(mkText)) {
          addCandidate(`make:${targetName}`, `make ${targetName}`, `make ${targetName}`, "Makefile");
        }
      }
    }

    return candidates;
  }

  async runVerifyCommand(
    grant: WorkspaceDirectoryGrant,
    params: { command: string; timeoutMs?: number },
  ): Promise<{
    ok: boolean;
    exitCode: number | null;
    durationMs: number;
    outputTail: string;
    truncated: boolean;
    ranAt: string;
  }> {
    const raw = params.command.trim();
    if (!raw || raw.length > 500 || /[;&|`$><\r\n\0]/.test(raw)) {
      throw new DomainError("invalid", "验证命令包含不允许的字符或 Shell 控制符。");
    }
    const tokens = splitSimpleCommandTokens(raw);
    if (tokens.length === 0) {
      throw new DomainError("invalid", "验证命令不能为空。");
    }
    const [bin, ...args] = tokens as [string, ...string[]];
    const allowedBins = new Set([
      "npm",
      "pnpm",
      "yarn",
      "npx",
      "cargo",
      "pytest",
      "python3",
      "go",
      "make",
      "node",
    ]);
    if (!allowedBins.has(bin)) {
      throw new DomainError("forbidden", `验证命令可执行程序不受支持：${bin}`);
    }

    const startedAt = Date.now();
    const timeout = Math.min(Math.max(params.timeoutMs ?? 30_000, 1000), 60_000);
    const result = await new Promise<{ exitCode: number | null; combined: string }>((resolvePromise) => {
      execFile(
        bin,
        args,
        {
          cwd: grant.root,
          timeout,
          maxBuffer: 512 * 1024,
          shell: false,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const combined = [String(stdout ?? ""), String(stderr ?? "")]
            .filter(Boolean)
            .join(stdout && stderr ? "\n" : "");
          if (!error) {
            resolvePromise({ exitCode: 0, combined });
            return;
          }
          const err = error as { code?: number | string | null; message?: string };
          const exitCode = typeof err.code === "number" ? err.code : 1;
          resolvePromise({
            exitCode,
            combined: combined || err.message || "验证命令执行失败。",
          });
        },
      );
    });

    const MAX_TAIL_CHARS = 16_384;
    const truncated = result.combined.length > MAX_TAIL_CHARS;
    const outputTail = truncated
      ? result.combined.slice(-MAX_TAIL_CHARS)
      : result.combined;

    return {
      ok: result.exitCode === 0,
      exitCode: result.exitCode,
      durationMs: Math.max(0, Date.now() - startedAt),
      outputTail,
      truncated,
      ranAt: new Date().toISOString(),
    };
  }

  async cleanupCheckpoints(
    checkpointStore: CodeCheckpointStore,
    params: { grantRoot?: string; maxKeepRefs?: number; maxAgeDays?: number },
  ): Promise<{ prunedRefs: number; prunedBackups: number; prunedRows: number }> {
    const { prunedCheckpoints, prunedBackups } = checkpointStore.pruneOldEntries({
      grantRoot: params.grantRoot,
      maxKeepRefs: params.maxKeepRefs,
      maxAgeDays: params.maxAgeDays,
    });

    let prunedRefs = 0;
    const deletions: Array<{ root: string; ref: string }> = [];
    for (const cp of prunedCheckpoints) {
      if (cp.preRef && cp.preRef !== "none") {
        deletions.push({ root: cp.grantRoot, ref: cp.preRef });
      }
      if (cp.postRef && cp.postRef !== "none") {
        deletions.push({ root: cp.grantRoot, ref: cp.postRef });
      }
    }
    for (const bk of prunedBackups) {
      if (bk.backupRef && bk.backupRef !== "none") {
        deletions.push({ root: bk.grantRoot, ref: bk.backupRef });
      }
    }

    for (const item of deletions) {
      try {
        assertSafeMorphzRef(item.ref);
        const delRes = await runGit(item.root, ["update-ref", "-d", item.ref]);
        if (delRes.ok) prunedRefs += 1;
      } catch {
        // Ignore missing/unreadable worktree refs during background pruning
      }
    }

    return {
      prunedRefs,
      prunedBackups: prunedBackups.length,
      prunedRows: prunedCheckpoints.length + prunedBackups.length,
    };
  }
}

function fileExistsRegular(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function readBoundedRegularBytes(targetPath: string, maxBytes: number): Buffer | null {
  let fd: number | undefined;
  try {
    const st = lstatSync(targetPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
    fd = openSync(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buf.byteLength) {
      const n = readSync(fd, buf, offset, buf.byteLength - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function parseDiffHeaderAndHunks(patch: string): { header: string; hunks: string[] } {
  const lines = patch.replaceAll("\r\n", "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const headerLines: string[] = [];
  const hunks: string[] = [];
  let currentHunk: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("@@ ")) {
      if (currentHunk) hunks.push(currentHunk.join("\n"));
      currentHunk = [line];
    } else if (currentHunk) {
      currentHunk.push(line);
    } else {
      headerLines.push(line);
    }
  }
  if (currentHunk) hunks.push(currentHunk.join("\n"));
  return { header: headerLines.join("\n"), hunks };
}

function splitSimpleCommandTokens(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote !== null) {
    throw new DomainError("invalid", "验证命令存在未闭合的引号。");
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function assertSafeMorphzRef(refName: string): void {
  if (
    (!refName.startsWith(SHADOW_REF_PREFIX) && !refName.startsWith(BACKUP_REF_PREFIX)) ||
    refName.includes("..") ||
    /[\p{Cc}\s~^:?*[\\]/u.test(refName)
  ) {
    throw new DomainError("invalid", "无效的快照引用名称。");
  }
}

function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "worktree";
}

function resolveWorktreeDestination(rawPath: string): string {
  if (!isAbsolute(rawPath) || /[\p{Cc}]/u.test(rawPath)) {
    throw new DomainError("invalid", "Worktree 目标路径必须是有效绝对路径。");
  }
  const resolved = resolve(rawPath);
  const blocked = [
    parse(resolved).root,
    homedir(),
    "/Users",
    "/System",
    "/Library",
    "/private",
    "/private/var",
    "/usr",
    "/etc",
  ];
  if (blocked.includes(resolved) || resolved.split(/[\\/]/).some((seg) => seg === ".git")) {
    throw new DomainError("forbidden", "不能将 Worktree 创建在系统目录或 .git 目录内。");
  }
  return resolved;
}

function parseNumstatZ(output: string): Map<string, { added: number; removed: number }> {
  const map = new Map<string, { added: number; removed: number }>();
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const tab1 = token.indexOf("\t");
    const tab2 = tab1 >= 0 ? token.indexOf("\t", tab1 + 1) : -1;
    if (tab1 < 0 || tab2 < 0) continue;
    const addedRaw = token.slice(0, tab1);
    const removedRaw = token.slice(tab1 + 1, tab2);
    const rest = token.slice(tab2 + 1);
    const filePath = rest === "" ? (tokens[i + 2] ?? "") : rest;
    if (rest === "") i += 2;
    if (!filePath) continue;
    const added = addedRaw === "-" ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const removed = removedRaw === "-" ? 0 : Number.parseInt(removedRaw, 10) || 0;
    map.set(filePath, { added, removed });
  }
  return map;
}

function parseNameStatusZ(
  output: string,
): Array<{ path: string; previousPath?: string; status: WorkspaceGitChangeKind }> {
  const entries: Array<{ path: string; previousPath?: string; status: WorkspaceGitChangeKind }> = [];
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) continue;
    const letter = code[0] ?? "M";
    if (letter === "R" || letter === "C") {
      const previousPath = tokens[i + 1] ?? "";
      const path = tokens[i + 2] ?? "";
      i += 2;
      if (path) entries.push({ path, ...(previousPath ? { previousPath } : {}), status: "R" });
    } else {
      const path = tokens[i + 1] ?? "";
      i += 1;
      if (!path) continue;
      const status: WorkspaceGitChangeKind =
        letter === "A" ? "A" : letter === "D" ? "D" : "M";
      entries.push({ path, status });
    }
  }
  return entries;
}

function mapPorcelainStatus(staged: string, unstaged: string): WorkspaceGitChangeKind {
  const effective = unstaged !== "." ? unstaged : staged;
  if (effective === "A") return "A";
  if (effective === "D") return "D";
  if (effective === "R" || effective === "C") return "R";
  return "M";
}

async function detectBaseBranch(root: string): Promise<string | null> {
  const sym = await runGit(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (sym.ok && sym.stdout.trim()) return sym.stdout.trim();
  for (const candidate of ["main", "master", "origin/main", "origin/master"]) {
    const check = await runGit(root, ["rev-parse", "--verify", "--quiet", candidate]);
    if (check.ok) return candidate;
  }
  return null;
}
