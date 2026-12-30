import { createHash, randomBytes } from "node:crypto";
import type { AccessContext, InputAttachment } from "../../core/src/model.js";
import { DomainError } from "../../core/src/model.js";
import {
  maxVideoAttachmentBytes,
  messageAttachmentSizeIssue,
} from "../../core/src/message-attachment-policy.js";
import type {
  PlatformActor,
  PlatformAuthorityVerifier,
} from "../../platform/src/store.js";
import {
  ManagedArtifactStore,
  type StorePrincipal,
} from "../../managed-artifact-store/src/store.js";
import type { HumanPlatformAuthority } from "./human-platform-authority.js";

const SAFE_MIME_RE = /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/;

const TEXT_EXTENSION_MIME: Record<string, string> = {
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  jsonl: "application/x-ndjson",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  jsx: "text/jsx",
  svg: "image/svg+xml",
  py: "text/plain",
  rs: "text/plain",
  go: "text/plain",
  java: "text/plain",
  c: "text/plain",
  cc: "text/plain",
  cpp: "text/plain",
  h: "text/plain",
  hpp: "text/plain",
  sh: "text/plain",
  bash: "text/plain",
  zsh: "text/plain",
  sql: "text/plain",
  toml: "text/plain",
  ini: "text/plain",
  conf: "text/plain",
  log: "text/plain",
  env: "text/plain",
  vue: "text/plain",
  rb: "text/plain",
  php: "text/plain",
  swift: "text/plain",
  kt: "text/plain",
};

const BINARY_EXTENSION_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  wasm: "application/wasm",
};

function isValidUtf8Text(data: Buffer): boolean {
  if (data.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

function normalizeDeclaredMime(declaredMime?: string): string | null {
  if (!declaredMime) return null;
  const trimmed = declaredMime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !SAFE_MIME_RE.test(trimmed) ||
    trimmed === "application/octet-stream"
  ) {
    return null;
  }
  return trimmed;
}

function attachmentMime(name: string, bytes: Uint8Array, declaredMime?: string) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sizeIssue = messageAttachmentSizeIssue({
    name,
    size: data.length,
    mime: declaredMime,
  });
  if (sizeIssue) throw new DomainError("invalid", sizeIssue);
  if (
    /\.png$/i.test(name) &&
    data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
  )
    return "image/png";
  if (
    /\.jpe?g$/i.test(name) &&
    data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))
  )
    return "image/jpeg";
  if (
    /\.webp$/i.test(name) &&
    data.subarray(0, 4).toString() === "RIFF" &&
    data.subarray(8, 12).toString() === "WEBP"
  )
    return "image/webp";
  if (
    /\.gif$/i.test(name) &&
    (data.subarray(0, 6).toString() === "GIF89a" ||
      data.subarray(0, 6).toString() === "GIF87a")
  )
    return "image/gif";
  if (/\.pdf$/i.test(name) && data.subarray(0, 5).toString() === "%PDF-")
    return "application/pdf";

  const extMatch = /\.([a-z0-9]+)$/i.exec(name.trim());
  const ext = extMatch?.[1]?.toLowerCase() ?? "";
  if (ext && ext in TEXT_EXTENSION_MIME) {
    return isValidUtf8Text(data)
      ? TEXT_EXTENSION_MIME[ext]!
      : "application/octet-stream";
  }
  if (ext && ext in BINARY_EXTENSION_MIME) {
    return BINARY_EXTENSION_MIME[ext]!;
  }
  const normalizedDeclared = normalizeDeclaredMime(declaredMime);
  if (normalizedDeclared) {
    return normalizedDeclared;
  }
  return isValidUtf8Text(data) ? "text/plain" : "application/octet-stream";
}

type Issued = StorePrincipal & {
  artifactId: string;
  actor?: PlatformActor;
  assertAccess?: () => Promise<void>;
};

/** Message ingress owns draft bytes until Runtime consumes a staged resource.
 * This Store is separate from Platform's catalog and every Cognitive App's
 * originals; its relational manifest never contains file bytes.
 */
export class MessageAttachmentService {
  private constructor(
    private readonly store: ManagedArtifactStore,
    private readonly tenantId: string,
    private readonly verifier: PlatformAuthorityVerifier,
    private readonly human: HumanPlatformAuthority,
    private readonly issued: Map<string, Issued>,
  ) {}

  static async open(request: {
    root: string;
    tenantId: string;
    verifier: PlatformAuthorityVerifier;
    human: HumanPlatformAuthority;
  }) {
    const issued = new Map<string, Issued>();
    const storeId = `store_messages_${createHash("sha256").update(request.tenantId).digest("hex").slice(0, 32)}`;
    const store = await ManagedArtifactStore.sqlite({
      root: request.root,
      storeId,
      maxBytes: maxVideoAttachmentBytes,
      authorizer: {
        authorize: async (credential, operation) => {
          const owner = issued.get(credential);
          if (
            !owner ||
            operation.storeId !== storeId ||
            operation.artifactId !== owner.artifactId
          )
            throw new DomainError("forbidden", "消息附件调用未获授权。");
          if (owner.actor) {
            const current = await request.verifier.resolveActor(owner.actor);
            if (
              !current ||
              current.tenantId !== owner.tenantId ||
              current.principalId !== owner.principalId ||
              current.kind !== "human"
            )
              throw new DomainError("forbidden", "消息附件所属身份已失效。");
          }
          await owner.assertAccess?.();
          return { tenantId: owner.tenantId, principalId: owner.principalId };
        },
      },
    });
    // The Store never receives the caller's Platform credential. Short-lived
    // scoped tokens are retired even when an upload or verification fails.
    return new MessageAttachmentService(
      store,
      request.tenantId,
      request.verifier,
      request.human,
      issued,
    );
  }

  private artifactId(ownerPrincipalId: string, assetId: string) {
    if (!/^[a-f0-9]{64}$/.test(assetId))
      throw new DomainError("invalid", "附件标识无效。");
    const owner = createHash("sha256")
      .update(`${this.tenantId}:${ownerPrincipalId}`)
      .digest("hex")
      .slice(0, 32);
    return `attachment_${owner}_${assetId}`;
  }

  private async withOwner<T>(
    ownerPrincipalId: string,
    assetId: string,
    work: (credential: string, artifactId: string) => Promise<T>,
    actor?: PlatformActor,
    assertAccess?: () => Promise<void>,
  ) {
    const artifactId = this.artifactId(ownerPrincipalId, assetId);
    const credential = randomBytes(32).toString("hex");
    this.issued.set(credential, {
      tenantId: this.tenantId,
      principalId: ownerPrincipalId,
      artifactId,
      actor,
      assertAccess,
    });
    try {
      return await work(credential, artifactId);
    } finally {
      this.issued.delete(credential);
    }
  }

  private async principal(actor: PlatformActor) {
    const identity = await this.verifier.resolveActor(actor);
    if (
      !identity ||
      identity.tenantId !== this.tenantId ||
      identity.kind !== "human"
    )
      throw new DomainError("forbidden", "当前用户不能保存或读取消息附件。");
    return identity.principalId;
  }

  async upload(
    actor: PlatformActor,
    name: string,
    bytes: Uint8Array,
    declaredMime?: string,
  ) {
    const principalId = await this.principal(actor);
    const mime = attachmentMime(name, bytes, declaredMime);
    const sizeIssue = messageAttachmentSizeIssue({
      name,
      size: bytes.byteLength,
      mime,
    });
    if (sizeIssue) throw new DomainError("invalid", sizeIssue);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const assetId = createHash("sha256")
      .update(`${mime}\0${sha256}`)
      .digest("hex");
    await this.withOwner(
      principalId,
      assetId,
      async (credential, artifactId) =>
        this.store.put({
          credential,
          artifactId,
          commandId: artifactId,
          baseRevision: 0,
          mime,
          expectedSha256: sha256,
          bytes,
        }),
      actor,
    );
    return { assetId, mime };
  }

  async readOwned(actor: PlatformActor, assetId: string) {
    try {
      return await this.readForOwner(
        await this.principal(actor),
        assetId,
        actor,
      );
    } catch (error) {
      if (error instanceof Error && error.message === "Artifact 版本不存在。")
        throw new DomainError("not_found", "附件不存在或无权访问。");
      throw error;
    }
  }

  /** Call only after a current Platform conversation-read grant proves that
   * the viewer can see an input carrying this exact asset ID. */
  async readForOwner(
    ownerPrincipalId: string,
    assetId: string,
    actor?: PlatformActor,
    assertAccess?: () => Promise<void>,
  ) {
    return this.withOwner(
      ownerPrincipalId,
      assetId,
      async (credential, artifactId) => {
        const version = await this.store.readVersionMetadata({
          credential,
          artifactId,
          revision: 1,
        });
        const expected = createHash("sha256")
          .update(`${version.mime}\0${version.sha256}`)
          .digest("hex");
        if (expected !== assetId)
          throw new Error("消息附件版本或字节不匹配。");
        const maxChunk = 8 * 1024 * 1024;
        const maxAllowed = messageAttachmentSizeIssue({
          name: "",
          mime: version.mime,
          size: version.byteLength,
        });
        if (maxAllowed) throw new DomainError("invalid", maxAllowed);
        const chunks: Uint8Array[] = [];
        let offset = 0;
        while (offset < version.byteLength) {
          const endExclusive = Math.min(offset + maxChunk, version.byteLength);
          const part = await this.store.readRange({
            credential,
            artifactId,
            revision: 1,
            start: offset,
            endExclusive,
          });
          if (
            part.version.sha256 !== version.sha256 ||
            part.version.byteLength !== version.byteLength ||
            part.bytes.byteLength !== endExclusive - offset
          ) {
            throw new Error("消息附件版本或字节不匹配。");
          }
          chunks.push(part.bytes);
          offset = endExclusive;
        }
        const bytes = Buffer.concat(chunks, version.byteLength);
        if (bytes.byteLength !== version.byteLength)
          throw new Error("消息附件版本或字节不匹配。");
        return { mime: version.mime, bytes };
      },
      actor,
      assertAccess,
    );
  }

  async readForDispatch(author: AccessContext, attachment: InputAttachment) {
    return this.human.withSession(
      author,
      () => {},
      async (actor) => {
        const value = await this.readOwned(actor, attachment.assetId);
        if (attachment.mime && value.mime !== attachment.mime)
          throw new DomainError("invalid", "附件类型与保存的原件不一致。");
        return value;
      },
    );
  }

  async close() {
    await this.store.close();
  }
}
