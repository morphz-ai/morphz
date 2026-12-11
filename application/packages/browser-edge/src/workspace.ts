import {
  browserWorkspaceFile,
  importedFilePath,
  type BrowserWorkspaceFile,
} from "../../core/src/execution-files.js";
import { browserMountedDirectory } from "./identity.js";

const workspaceRoot = "/workspace";
const entryName = /^[^/\\\u0000-\u001f\u007f]+$/u;

export function workspaceParts(path: string): string[] {
  if (path === workspaceRoot) return [];
  if (!path.startsWith(workspaceRoot + "/") || path.length > 4096)
    throw new Error("文件路径必须位于浏览器工作区。");
  const parts = path.slice(workspaceRoot.length + 1).split("/");
  if (
    parts.some((part) => part === "." || part === ".." || !entryName.test(part))
  )
    throw new Error("浏览器工作区路径无效。");
  return parts;
}

export async function openBrowserWorkspace(
  scope: string,
  mountedDirectory = (mountId: string) =>
    browserMountedDirectory(scope, mountId),
) {
  const namespace = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(scope),
  );
  const name = Array.from(new Uint8Array(namespace), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const origin = await navigator.storage.getDirectory();
  const edge = await origin.getDirectoryHandle("morphz-browser-edge", {
    create: true,
  });
  return new BrowserWorkspace(
    await edge.getDirectoryHandle(name, { create: true }),
    mountedDirectory,
  );
}

export class BrowserWorkspace {
  constructor(
    private readonly root: FileSystemDirectoryHandle,
    private readonly mountedDirectory: (
      mountId: string,
    ) => Promise<FileSystemDirectoryHandle | undefined>,
  ) {}

  private async directory(parts: string[], create = false) {
    let directory = this.root;
    if (parts[0] === "local") {
      const [, mountId, ...children] = parts;
      const mounted = mountId && (await this.mountedDirectory(mountId));
      if (!mounted) throw new Error("请在当前浏览器重新选择本机文件夹。");
      directory = mounted;
      parts = children;
    }
    for (const name of parts)
      directory = await directory.getDirectoryHandle(name, { create });
    return directory;
  }

  private async parent(path: string, create = false) {
    const parts = workspaceParts(path);
    const leaf = parts.pop();
    if (
      !leaf ||
      (parts[0] === "local" && parts.length < 2) ||
      (!parts.length && leaf === "local")
    )
      throw new Error("请选择一个工作区文件。");
    return { directory: await this.directory(parts, create), leaf };
  }

  async list(
    path: string,
    options: {
      glob?: string;
      max_results?: number;
      include_hidden?: boolean;
      include_directories?: boolean;
    },
    signal: AbortSignal,
  ) {
    const {
      glob = "**/*",
      max_results = 500,
      include_hidden,
      include_directories,
    } = options;
    if (glob.length > 200 || (glob.match(/[?*]/gu)?.length ?? 0) > 4)
      throw new Error("浏览器文件通配式过于复杂，请缩小到具体目录。");
    const wildcard = glob
      .split(/(\*\*\/|\*\*|\*|\?)/u)
      .map((part) => {
        if (part === "**/") return "(?:[^/]+/)*";
        if (part === "**") return ".*";
        if (part === "*") return "[^/]*";
        if (part === "?") return "[^/]";
        return part.replace(/[.*+?^{}$()|[\]\\]/gu, "\\$&");
      })
      .join("");
    const pattern = new RegExp(`^${wildcard}$`, "u");
    const directory = await this.directory(workspaceParts(path));
    type DirectoryEntries = FileSystemDirectoryHandle & {
      entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
    };
    const entries: { path: string; kind: FileSystemHandleKind }[] = [];
    const limit = Math.max(1, Math.min(max_results, 2000));
    let inspected = 0;
    let complete = true;
    async function visit(
      parent: FileSystemDirectoryHandle,
      prefix: string,
      depth: number,
    ) {
      for await (const [name, handle] of (
        parent as DirectoryEntries
      ).entries()) {
        signal.throwIfAborted();
        if (++inspected > 8_000 || entries.length >= limit) {
          complete = false;
          return;
        }
        if (!include_hidden && name.startsWith(".")) continue;
        if (path === "/workspace" && !prefix && name === "imports") continue;
        const relative = prefix + name;
        if (
          (handle.kind === "file" || include_directories) &&
          pattern.test(relative)
        )
          entries.push({ path: `${path}/${relative}`, kind: handle.kind });
        if (handle.kind === "directory") {
          if (depth === 16) complete = false;
          else
            await visit(
              handle as FileSystemDirectoryHandle,
              relative + "/",
              depth + 1,
            );
        }
        if (inspected > 8_000 || entries.length >= limit) return;
      }
    }
    await visit(directory, "", 0);
    return { entries, complete: complete && entries.length < limit };
  }

  async importFile(file: File): Promise<BrowserWorkspaceFile> {
    const ref = browserWorkspaceFile.parse({
      id: crypto.randomUUID(),
      name: file.name.slice(0, 180),
      size: file.size,
      mime: file.type.slice(0, 128),
    });
    await this.write(importedFilePath(ref), file.stream(), {
      internalImport: true,
    });
    return ref;
  }

  async file(path: string): Promise<File> {
    const { directory, leaf } = await this.parent(path);
    return (await directory.getFileHandle(leaf)).getFile();
  }

  async write(
    path: string,
    data: ReadableStream<Uint8Array<ArrayBuffer>>,
    {
      replace = false,
      internalImport = false,
      signal,
      verify,
    }: {
      replace?: boolean;
      internalImport?: boolean;
      signal?: AbortSignal;
      verify?: (previous: File | undefined) => Promise<void>;
    } = {},
  ) {
    if (workspaceParts(path)[0] === "imports" && !internalImport)
      throw new Error("已加入对话的原文件是只读快照。请选择新的输出位置。");
    const { directory, leaf } = await this.parent(path, true);
    // Use the same lock across tabs, including overwrite checks and write close.
    return navigator.locks.request(
      `morphz-edge-file:${this.root.name}/${path}`,
      { signal },
      async () => {
        let previous: FileSystemFileHandle | undefined;
        try {
          previous = await directory.getFileHandle(leaf);
        } catch (error) {
          if (
            !(error instanceof DOMException) ||
            error.name !== "NotFoundError"
          )
            throw error;
        }
        if (previous && !replace)
          throw new Error("文件已存在。请选择新文件名。");
        if (verify) await verify(await previous?.getFile());
        const file =
          previous ?? (await directory.getFileHandle(leaf, { create: true }));
        try {
          const writable = await file.createWritable();
          await data.pipeTo(writable, { signal });
        } catch (error) {
          if (!previous)
            await directory.removeEntry(leaf).catch(() => undefined);
          throw error;
        }
      },
    );
  }
}

export type BrowserReadArgs = {
  offset?: number;
  limit?: number;
  start_line?: number;
  end_line?: number;
};

export async function readBrowserText(
  file: Blob,
  args: BrowserReadArgs,
  signal?: AbortSignal,
) {
  const { offset = 0, limit = 8_000, start_line = 1, end_line } = args;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 12_000 ||
    !Number.isSafeInteger(start_line) ||
    start_line < 1 ||
    (end_line !== undefined &&
      (!Number.isSafeInteger(end_line) || end_line < start_line))
  )
    throw new Error("读取范围无效。");
  const stream = file
    .stream()
    .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }));
  const reader = stream.getReader();
  let line = 1;
  let selected = 0;
  const content: string[] = [];
  let hasNext = false;
  try {
    while (!hasNext && (end_line === undefined || line <= end_line)) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      for (const character of chunk.value) {
        if (end_line !== undefined && line > end_line) break;
        if (line >= start_line && selected++ >= offset) {
          if (content.length === limit) {
            hasNext = true;
            break;
          }
          content.push(character);
        }
        if (character === "\n") line++;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (selected < offset) throw new Error("读取偏移超出文件范围。");
  return {
    content: content.join(""),
    offset,
    shown_chars: content.length,
    next_offset: hasNext ? offset + content.length : null,
    complete: !hasNext,
  };
}
