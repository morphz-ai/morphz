import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, posix, resolve, sep } from "node:path";
import { z } from "zod";
import {
  inProcessSdkLimits,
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

const GIT_TIMEOUT_MS = 5000;
const MAX_HASHABLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_DIFF_BYTES = 131_072;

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

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    LC_ALL: "C",
  };
}

async function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 1024 * 1024,
  input?: string,
): Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; code: number | null; stderr: string }> {
  try {
    const result = await new Promise<{ stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
      const child = execFile(
        "git",
        ["--no-optional-locks", "-c", "core.quotePath=false", ...args],
        {
          cwd,
          timeout: GIT_TIMEOUT_MS,
          maxBuffer,
          env: gitEnv(),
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
        child.stdin.end(input, "utf8");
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
  })
  .strict();

export const gitStatusRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    cursor: z.string().max(4096).optional(),
    limit: z.number().int().min(1).max(inProcessSdkLimits.maxGitStatusEntriesPerPage).optional(),
  })
  .strict();

export const gitDiffRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
    relativePath: z.string().min(1).max(4096),
    mode: z.enum(["uncommitted", "branch"]).default("uncommitted"),
    baseBranch: z.string().min(1).max(255).optional(),
    maxBytes: z.number().int().min(1024).max(inProcessSdkLimits.maxDiffBytesPerRead).optional().default(inProcessSdkLimits.maxDiffBytesPerRead),
  })
  .strict();

export const listWorktreesRequestSchema = z
  .object({
    projectId: identifier,
    conversationId: identifier.optional(),
    grantId: z.uuid(),
  })
  .strict();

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
        return a.name.localeCompare(b.name);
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

    allEntries.sort((a, b) => a.path.localeCompare(b.path));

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

  async listWorktrees(grant: WorkspaceDirectoryGrant): Promise<WorkspaceWorktreeList> {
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

    const realRoot = realpathSync(grant.root);
    const worktrees: WorkspaceWorktreeInfo[] = [];
    let current: Partial<WorkspaceWorktreeInfo> | null = null;

    const flush = () => {
      if (!current?.path || worktrees.length >= inProcessSdkLimits.maxWorktreesPerRepo) return;
      let normalizedPath = current.path;
      try {
        normalizedPath = realpathSync(current.path);
      } catch {
        // Keep reported path if missing on disk
      }
      worktrees.push({
        path: basename(normalizedPath) || normalizedPath,
        head: current.head ?? null,
        branch: current.branch ?? null,
        detached: Boolean(current.detached),
        isCurrent: normalizedPath === realRoot,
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
      }
    }
    flush();

    return {
      grantId: grant.grantId,
      isGitRepo: true,
      worktrees,
    };
  }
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
