import { closeSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, parse, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { LocalFileKind } from "../../core/src/local-documents.js";

export type PlatformKind = NodeJS.Platform;

const BLOCKED_PATH_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".ssh",
  ".aws",
  ".gnupg",
  ".codex",
  ".config",
  ".docker",
  ".kube",
]);

const SENSITIVE_NAME_PATTERN =
  /^(?:\.env(?:\.|$)|\.morphz-write-|\.npmrc$|\.pypirc$|\.netrc$|\.pgpass$|\.bash_history$|\.zsh_history$|\.credentials$|credentials\.json$|id_(?:rsa|dsa|ecdsa|ed25519)$)|\.(?:pem|key|p12|pfx|sqlite|sqlite3|db|wal|shm)$/i;

const MARKDOWN_EXTS = new Set([".md", ".mdx", ".markdown", ".mkd"]);
const HTML_EXTS = new Set([".html", ".htm", ".xhtml"]);
const PDF_EXTS = new Set([".pdf"]);
const IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
  ".ico",
  ".svg",
]);
const TEXT_EXTS = new Set([".txt", ".log", ".csv", ".tsv", ".rst", ".adoc", ".org"]);

const CODE_LANG_BY_EXT: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".jsonc": "json",
  ".rs": "rust",
  ".py": "python",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".fish": "shell",
  ".ps1": "powershell",
  ".bat": "batch",
  ".cmd": "batch",
  ".sql": "sql",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".cfg": "ini",
  ".conf": "ini",
  ".xml": "xml",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".vue": "vue",
  ".svelte": "svelte",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".proto": "protobuf",
  ".diff": "diff",
  ".patch": "diff",
  ".dockerfile": "dockerfile",
  ".makefile": "makefile",
};

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".md": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xhtml": "application/xhtml+xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Format a cross-platform filesystem identity string from bigint stat values.
 * Never truncates 64-bit NTFS/APFS/POSIX file IDs through JS float `number`.
 * Returns null on unreliable volumes (FAT32/exFAT/SMB/FUSE reporting zero ID).
 */
export function formatFsIdentity(
  info: Pick<BigIntStats, "dev" | "ino">,
  platform: PlatformKind = process.platform,
): string | null {
  const dev = typeof info.dev === "bigint" ? info.dev : BigInt(info.dev);
  const ino = typeof info.ino === "bigint" ? info.ino : BigInt(info.ino);
  if (ino <= 0n) return null;
  if (platform === "win32") {
    if (dev <= 0n) return null;
    return `win32:${dev.toString()}:${ino.toString()}`;
  }
  if (dev < 0n) return null;
  return `posix:${dev.toString()}:${ino.toString()}`;
}

export function inspectFsIdentity(
  resolvedPath: string,
  platform: PlatformKind = process.platform,
): {
  fsIdentityKey: string | null;
  sizeBytes: number;
  mtimeMs: number;
  isFile: boolean;
  isDirectory: boolean;
} {
  const info = statSync(resolvedPath, { bigint: true });
  return {
    fsIdentityKey: formatFsIdentity(info, platform),
    sizeBytes: Number(info.size),
    // Integer BigInt division avoids precision loss from ~1.7e18 mtimeNs floats.
    mtimeMs: Number(info.mtimeNs / 1_000_000n),
    isFile: info.isFile(),
    isDirectory: info.isDirectory(),
  };
}

/**
 * Canonical cross-platform path normalization for L2 lookup.
 * Original casing is preserved separately in `last_known_path` for display.
 */
export function normalizeFsPath(
  rawPath: string,
  platform: PlatformKind = process.platform,
): string {
  if (platform === "win32") {
    let cleaned = rawPath;
    // Strip Windows extended-length drive prefix only (never UNC device paths).
    if (/^\\\\\?\\[A-Za-z]:\\/.test(cleaned)) {
      cleaned = cleaned.slice(4);
    }
    let normalized = cleaned.replace(/\\/g, "/").replace(/\/+/g, "/");
    if (/^[A-Za-z]:$/.test(normalized)) {
      return `${normalized.toLowerCase()}/`;
    }
    if (/^[A-Za-z]:\//.test(normalized)) {
      normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
    }
    if (normalized.length > 3 && normalized.endsWith("/")) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }
  let normalized = rawPath.replace(/\/+/g, "/");
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return platform === "darwin" ? normalized.toLowerCase() : normalized;
}

export function isSensitiveLocalPath(rawPath: string): boolean {
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  return parts.some(
    (part) =>
      BLOCKED_PATH_SEGMENTS.has(part.toLowerCase()) ||
      SENSITIVE_NAME_PATTERN.test(part),
  );
}

export function isBroadRootPath(
  rawPath: string,
  platform: PlatformKind = process.platform,
): boolean {
  const norm = normalizeFsPath(rawPath, platform);
  const homeNorm = normalizeFsPath(homedir(), platform);
  if (norm === homeNorm) return true;
  if (platform === "win32") {
    if (/^[a-z]:\/$/.test(norm)) return true;
    const winBlocked = [
      "/windows",
      "/program files",
      "/program files (x86)",
      "/programdata",
      "/users",
    ];
    if (/^[a-z]:/.test(norm)) {
      const rest = norm.slice(2);
      if (winBlocked.includes(rest)) return true;
    }
    return false;
  }
  const root = parse(rawPath).root;
  if (norm === normalizeFsPath(root, platform)) return true;
  const posixBlocked = new Set([
    "/",
    "/users",
    "/home",
    "/system",
    "/library",
    "/private",
    "/private/var",
    "/private/etc",
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/var",
    "/opt",
    "/proc",
    "/sys",
    "/dev",
    "/root",
    "/volumes",
  ]);
  return posixBlocked.has(norm);
}

/** Validate a user-specified local path without following symlinks on leaf. */
export function validateSafeLocalPath(
  rawPath: string,
  options: { allowDirectory?: boolean; platform?: PlatformKind } = {},
): string {
  const platform = options.platform ?? process.platform;
  if (
    typeof rawPath !== "string" ||
    !rawPath.trim() ||
    rawPath.length > 4096 ||
    /[\u0000-\u001f\u007f]/.test(rawPath) ||
    !isAbsolute(rawPath) ||
    (/^[\\/]{2}/.test(rawPath) && !(platform === "win32" && /^\\\\\?\\[A-Za-z]:\\/.test(rawPath)))
  ) {
    throw new Error("本机路径无效，请使用本机绝对路径。");
  }
  const normalizedInput =
    platform === "win32" && /^\\\\\?\\[A-Za-z]:\\/.test(rawPath)
      ? rawPath.slice(4)
      : rawPath;
  if (
    platform === "win32" &&
    normalizedInput
      .split(/[\\/]/)
      .some((seg) => seg.length > 0 && seg !== "." && seg !== ".." && /[.\s]$/.test(seg))
  ) {
    throw new Error("本机路径包含不安全的结尾字符。");
  }
  const candidate = resolve(normalizedInput);
  const linfo = lstatSync(candidate);
  if (linfo.isSymbolicLink()) {
    throw new Error("不支持直接打开符号链接，请选择原文件或目录。");
  }
  const resolved = realpathSync(candidate);
  if (isBroadRootPath(resolved, platform) || isSensitiveLocalPath(resolved)) {
    throw new Error("不能打开系统根目录或敏感凭据路径。");
  }
  const info = statSync(resolved);
  if (info.isDirectory() && options.allowDirectory === false) {
    throw new Error("当前操作仅支持普通文件。");
  }
  if (!info.isFile() && !info.isDirectory()) {
    throw new Error("仅支持打开普通文件或目录。");
  }
  return resolved;
}

/** Ensure a resolved child path stays strictly within an authorized root dir. */
export function isPathWithinRoot(
  rootDir: string,
  candidatePath: string,
  platform: PlatformKind = process.platform,
): boolean {
  const normRoot = normalizeFsPath(rootDir, platform);
  const normCandidate = normalizeFsPath(candidatePath, platform);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normCandidate.startsWith(prefix);
}

function peekHeaderBytes(filePath: string, maxBytes = 512): Uint8Array | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only peek descriptor.
      }
    }
  }
}

function looksBinary(header: Uint8Array): boolean {
  for (let i = 0; i < header.length; i++) {
    if (header[i] === 0) return true;
  }
  return false;
}

export function classifyLocalFile(
  filePath: string,
  isDirectory: boolean,
  headerOverride?: Uint8Array | null,
): {
  fileKind: LocalFileKind;
  mimeType: string;
  editable: boolean;
  language?: string;
} {
  if (isDirectory) {
    return {
      fileKind: "directory",
      mimeType: "inode/directory",
      editable: false,
    };
  }
  const base = basename(filePath).toLowerCase();
  const ext = extname(base);
  if (MARKDOWN_EXTS.has(ext)) {
    return {
      fileKind: "markdown",
      mimeType: MIME_BY_EXT[ext] ?? "text/markdown; charset=utf-8",
      editable: true,
      language: "markdown",
    };
  }
  if (HTML_EXTS.has(ext)) {
    return {
      fileKind: "html",
      mimeType: MIME_BY_EXT[ext] ?? "text/html; charset=utf-8",
      editable: true,
      language: "html",
    };
  }
  if (PDF_EXTS.has(ext)) {
    return {
      fileKind: "pdf",
      mimeType: "application/pdf",
      editable: false,
    };
  }
  if (IMAGE_EXTS.has(ext)) {
    return {
      fileKind: "image",
      mimeType: MIME_BY_EXT[ext] ?? "application/octet-stream",
      editable: false,
    };
  }
  if (CODE_LANG_BY_EXT[ext] || base === "dockerfile" || base === "makefile") {
    const language =
      CODE_LANG_BY_EXT[ext] ??
      (base === "dockerfile" ? "dockerfile" : "makefile");
    return {
      fileKind: "code",
      mimeType: MIME_BY_EXT[ext] ?? "text/plain; charset=utf-8",
      editable: true,
      language,
    };
  }
  if (TEXT_EXTS.has(ext)) {
    return {
      fileKind: "text",
      mimeType: MIME_BY_EXT[ext] ?? "text/plain; charset=utf-8",
      editable: true,
      language: "text",
    };
  }

  // Fallback to light magic-byte sniff for extensionless files.
  const header =
    headerOverride !== undefined ? headerOverride : peekHeaderBytes(filePath);
  if (header && header.length >= 4) {
    if (
      header[0] === 0x25 &&
      header[1] === 0x50 &&
      header[2] === 0x44 &&
      header[3] === 0x46
    ) {
      return { fileKind: "pdf", mimeType: "application/pdf", editable: false };
    }
    if (
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47
    ) {
      return { fileKind: "image", mimeType: "image/png", editable: false };
    }
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return { fileKind: "image", mimeType: "image/jpeg", editable: false };
    }
    if (looksBinary(header)) {
      return {
        fileKind: "binary",
        mimeType: "application/octet-stream",
        editable: false,
      };
    }
    return {
      fileKind: "text",
      mimeType: "text/plain; charset=utf-8",
      editable: true,
      language: "text",
    };
  }
  return {
    fileKind: "binary",
    mimeType: "application/octet-stream",
    editable: false,
  };
}

const MINHASH_SIZE = 64;
const MINHASH_SEEDS: ReadonlyArray<[number, number]> = Array.from(
  { length: MINHASH_SIZE },
  (_, i) => [
    Math.imul(i + 1, 2654435761) >>> 0,
    Math.imul(i + 37, 1597334677) >>> 0,
  ],
);

function fnv1a32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Compute a compact 64-slot MinHash signature over normalized character 5-grams
 * for L4 fuzzy rebinding when a text document is both moved and edited.
 */
export function computeTextFingerprint(text: string): number[] | null {
  const normalized = text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100_000);
  if (normalized.length < 24) return null;
  const sig = new Array<number>(MINHASH_SIZE).fill(0xffffffff);
  const shingles = new Set<number>();
  const step = normalized.length > 20_000 ? 4 : 1;
  for (let i = 0; i <= normalized.length - 5; i += step) {
    shingles.add(fnv1a32(normalized.slice(i, i + 5)));
    if (shingles.size >= 4096) break;
  }
  if (shingles.size < 8) return null;
  for (const shingle of shingles) {
    for (let k = 0; k < MINHASH_SIZE; k++) {
      const [a, b] = MINHASH_SEEDS[k]!;
      const mixed = (Math.imul(shingle, a | 1) + b) >>> 0;
      if (mixed < sig[k]!) sig[k] = mixed;
    }
  }
  return sig;
}

export function fingerprintJaccard(
  a: readonly number[] | null | undefined,
  b: readonly number[] | null | undefined,
): number {
  if (!a || !b || a.length !== MINHASH_SIZE || b.length !== MINHASH_SIZE) {
    return 0;
  }
  let matches = 0;
  for (let i = 0; i < MINHASH_SIZE; i++) {
    if (a[i] === b[i]) matches++;
  }
  return matches / MINHASH_SIZE;
}
