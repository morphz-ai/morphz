import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  SessionTargetFileResult,
  SessionTargetFileStream,
} from "../../../packages/core/src/session-target-files.js";

// A native browser download cannot attach the application's POST headers.
// Hand off only the already-authorized body, once, to the same identity.
// No filesystem path, reusable token or raw file bytes appear in the URL.
export class SessionFileDownloads {
  private pending = new Map<
    string,
    {
      file: SessionTargetFileStream;
      owner: string;
      generation: string;
      timeout: NodeJS.Timeout;
      expires: number;
    }
  >();

  reserve(file: SessionTargetFileStream, owner: string, generation: string) {
    if (this.pending.size >= 32) {
      void file.body.cancel().catch(() => {});
      return null;
    }
    const ticket = randomBytes(32).toString("hex");
    const timeout = setTimeout(() => this.discard(ticket), 60_000);
    timeout.unref();
    this.pending.set(ticket, {
      file,
      owner,
      generation,
      timeout,
      expires: Date.now() + 60_000,
    });
    return ticket;
  }

  take(ticket: string, owner: string, generation: string) {
    const entry = this.pending.get(ticket);
    if (!entry || entry.owner !== owner || entry.generation !== generation)
      return null;
    if (Date.now() >= entry.expires) {
      this.discard(ticket);
      return null;
    }
    clearTimeout(entry.timeout);
    this.pending.delete(ticket);
    return entry.file;
  }

  private discard(ticket: string) {
    const entry = this.pending.get(ticket);
    if (!entry) return;
    clearTimeout(entry.timeout);
    this.pending.delete(ticket);
    void entry.file.body.cancel().catch(() => {});
  }

  close() {
    for (const ticket of this.pending.keys()) this.discard(ticket);
  }
}

export async function sendSessionFile(
  res: ServerResponse,
  file: SessionTargetFileResult | SessionTargetFileStream,
) {
  const encodedName = encodeURIComponent(file.name);
  const asciiFallback =
    file.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(file.sizeBytes),
    "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
    "Access-Control-Expose-Headers":
      "X-Morphz-File-Name, X-Morphz-File-Path, X-Morphz-File-Target-Id, X-Morphz-File-Target-Name, X-Morphz-File-Sha256, X-Morphz-File-Size, X-Morphz-File-Media-Type, Content-Disposition",
    "X-Morphz-File-Name": encodedName,
    "X-Morphz-File-Path": encodeURIComponent(file.resolvedPath),
    "X-Morphz-File-Target-Id": encodeURIComponent(file.targetId),
    "X-Morphz-File-Target-Name": encodeURIComponent(file.targetName),
    "X-Morphz-File-Sha256": file.sha256,
    "X-Morphz-File-Size": String(file.sizeBytes),
    "X-Morphz-File-Media-Type": encodeURIComponent(file.mediaType),
  });
  if ("kind" in file) {
    // pipeline respects the client's write window and cancels the upstream
    // reader on early close. An errored body must never end as a successful GET.
    await pipeline(
      Readable.fromWeb(
        file.body as import("node:stream/web").ReadableStream<Uint8Array>,
      ),
      res,
    );
  } else {
    res.end(file.bytes);
  }
}
