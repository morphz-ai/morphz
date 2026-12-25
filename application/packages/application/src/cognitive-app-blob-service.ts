import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { S3Client } from "@aws-sdk/client-s3";
import { DomainError } from "../../core/src/model.js";
import {
  isPortableText,
  v1BlobLimits,
} from "../../cognitive-app-sdk/src/protocol.js";
import {
  ManagedArtifactStore,
  type StoreAuthorizationRequest,
} from "../../managed-artifact-store/src/store.js";
import type { S3ByteLocation } from "../../managed-artifact-store/src/s3-bytes.js";
import type {
  PlatformActor,
  PlatformAuthorityVerifier,
  PlatformStore,
} from "../../platform/src/store.js";
import type { AppBlobRecord } from "../../platform/src/cognitive-app-sdk-store.js";

export const cognitiveAppBlobsPrefix = "/api/cognitive-app-blobs/";
export const cognitiveAppBlobUploadPrefix = "/api/cognitive-app-blobs/upload/";

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_UPLOAD_SESSIONS = 32;
const UPLOAD_SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_READ_SESSIONS = 128;
const READ_SESSION_TTL_MS = 30 * 60 * 1000;

export type CognitiveAppBlobActorRunner = <T>(
  work: (actor: PlatformActor) => Promise<T>,
) => Promise<T>;

type StoreScope = {
  actor: PlatformActor;
  artifactId: string;
  operation: "read" | "write" | "delete";
  principalId?: string;
};

type UploadSession = {
  readonly token: string;
  readonly blobId: string;
  readonly appId: string;
  readonly principalId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly expectedByteLength: number;
  readonly expectedSha256?: string;
  readonly artifactId: string;
  readonly commandId: string;
  readonly withActor: CognitiveAppBlobActorRunner;
  readonly createdAt: number;
};

type ReadSession = {
  readonly token: string;
  readonly blobId: string;
  readonly appId: string;
  readonly principalId: string;
  readonly withActor: CognitiveAppBlobActorRunner;
  readonly createdAt: number;
};

export function parseCognitiveAppBlobURL(
  url: URL,
):
  | { readonly kind: "upload"; readonly token: string }
  | { readonly kind: "read"; readonly token: string }
  | null {
  if (!url.pathname.startsWith(cognitiveAppBlobsPrefix)) return null;
  if (url.hash || url.username || url.password || url.searchParams.size > 0) {
    throw new DomainError("invalid", "二进制对象请求无效。");
  }
  if (url.pathname.startsWith(cognitiveAppBlobUploadPrefix)) {
    const token = url.pathname.slice(cognitiveAppBlobUploadPrefix.length);
    if (!TOKEN_PATTERN.test(token)) {
      throw new DomainError("invalid", "二进制上传令牌无效。");
    }
    return { kind: "upload", token };
  }
  const token = url.pathname.slice(cognitiveAppBlobsPrefix.length);
  if (!TOKEN_PATTERN.test(token)) {
    throw new DomainError("invalid", "二进制读取令牌无效。");
  }
  return { kind: "read", token };
}

function sanitizeFileName(raw: string): string {
  if (typeof raw !== "string") {
    throw new DomainError("invalid", "文件名无效。");
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > v1BlobLimits.maxFileNameLength ||
    !isPortableText(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    throw new DomainError("invalid", "文件名不合法。");
  }
  return trimmed;
}

function sanitizeMimeType(raw: string): string {
  if (typeof raw !== "string") {
    throw new DomainError("invalid", "媒体类型无效。");
  }
  const cleaned = raw.trim().toLowerCase();
  if (
    !cleaned ||
    cleaned.length > 120 ||
    !/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/.test(
      cleaned,
    )
  ) {
    throw new DomainError("invalid", "媒体类型不合法。");
  }
  return cleaned;
}

/** Generic binary blob storage for cognitive apps declaring `storage:blobs`.
 * Enforces live human identity, active capability consent, exact byte counts,
 * SHA-256 verification, and bounded Range chunking via ManagedArtifactStore. */
export class CognitiveAppBlobService {
  private readonly uploadSessions = new Map<string, UploadSession>();
  private readonly readSessions = new Map<string, ReadSession>();

  private constructor(
    private readonly tenantId: string,
    private readonly platform: PlatformStore,
    private readonly verifier: PlatformAuthorityVerifier,
    private readonly store: ManagedArtifactStore,
    private readonly scopes: Map<string, StoreScope>,
    private readonly now: () => number = Date.now,
  ) {}

  static async open(request: {
    tenantId: string;
    platform: PlatformStore;
    verifier: PlatformAuthorityVerifier;
    root: string;
    postgres?: { connectionString: string; schema: string };
    cloud?: {
      connectionString: string;
      schema: string;
      bytes: S3ByteLocation;
      s3Client?: S3Client;
    };
    now?: () => number;
  }) {
    if (request.postgres && request.cloud) {
      throw new Error("应用二进制 Store 只能选择一种字节后端。");
    }
    const scopes = new Map<string, StoreScope>();
    const storeId = `store_app_blobs_${createHash("sha256")
      .update(request.tenantId)
      .digest("hex")
      .slice(0, 32)}`;
    const authorizer = {
      authorize: async (
        credential: string,
        operation: StoreAuthorizationRequest,
      ) => {
        const scope = scopes.get(credential);
        if (
          !scope ||
          operation.storeId !== storeId ||
          operation.artifactId !== scope.artifactId ||
          operation.operation !== scope.operation
        ) {
          throw new DomainError("forbidden", "应用二进制 Store 调用未获授权。");
        }
        const actor = await request.verifier.resolveActor(scope.actor);
        if (
          !actor ||
          actor.tenantId !== request.tenantId ||
          actor.kind !== "human"
        ) {
          throw new DomainError("forbidden", "应用二进制操作身份已失效。");
        }
        if (scope.principalId && actor.principalId !== scope.principalId) {
          throw new DomainError("forbidden", "应用二进制访问主体不匹配。");
        }
        return { tenantId: request.tenantId, principalId: actor.principalId };
      },
    };
    const options = {
      root: request.root,
      storeId,
      authorizer,
      maxBytes: v1BlobLimits.maxBlobBytes,
    };
    const store = request.cloud
      ? await ManagedArtifactStore.cloud({ ...options, ...request.cloud })
      : request.postgres
        ? await ManagedArtifactStore.postgres({
            ...options,
            ...request.postgres,
          })
        : await ManagedArtifactStore.sqlite(options);
    return new CognitiveAppBlobService(
      request.tenantId,
      request.platform,
      request.verifier,
      store,
      scopes,
      request.now,
    );
  }

  private pruneUploads() {
    const ts = this.now();
    for (const [token, entry] of this.uploadSessions.entries()) {
      if (ts - entry.createdAt > UPLOAD_SESSION_TTL_MS) {
        this.uploadSessions.delete(token);
      }
    }
    while (this.uploadSessions.size >= MAX_UPLOAD_SESSIONS) {
      const oldest = this.uploadSessions.keys().next().value;
      if (!oldest) break;
      this.uploadSessions.delete(oldest);
    }
  }

  private pruneReads() {
    const ts = this.now();
    for (const [token, entry] of this.readSessions.entries()) {
      if (ts - entry.createdAt > READ_SESSION_TTL_MS) {
        this.readSessions.delete(token);
      }
    }
    while (this.readSessions.size >= MAX_READ_SESSIONS) {
      const oldest = this.readSessions.keys().next().value;
      if (!oldest) break;
      this.readSessions.delete(oldest);
    }
  }

  private artifactId(principalId: string, appId: string, blobId: string): string {
    return `blob_${createHash("sha256")
      .update(JSON.stringify([this.tenantId, principalId, appId, blobId]))
      .digest("hex")
      .slice(0, 48)}`;
  }

  private async scoped<T>(
    actor: PlatformActor,
    artifactId: string,
    operation: StoreScope["operation"],
    principalId: string,
    work: (credential: string) => Promise<T>,
  ): Promise<T> {
    const credential = randomBytes(32).toString("hex");
    this.scopes.set(credential, { actor, artifactId, operation, principalId });
    try {
      return await work(credential);
    } finally {
      this.scopes.delete(credential);
    }
  }

  private async requireAuthorizedHuman(
    actor: PlatformActor,
    appId: string,
  ) {
    const resolved = await this.verifier.resolveActor(actor);
    if (
      !resolved ||
      resolved.tenantId !== this.tenantId ||
      resolved.kind !== "human"
    ) {
      throw new DomainError("forbidden", "当前用户无权访问应用二进制对象。");
    }
    const allowed = await this.platform.hasActiveCognitiveAppCapability(
      actor,
      appId,
      "storage:blobs",
    );
    if (!allowed) {
      throw new DomainError(
        "forbidden",
        "应用未声明或未获批 storage:blobs 权限。",
      );
    }
    return resolved;
  }

  async beginUpload(
    actor: PlatformActor,
    input: {
      readonly appId: string;
      readonly fileName: string;
      readonly mimeType: string;
      readonly byteLength: number;
      readonly expectedSha256?: string;
    },
    withActor?: CognitiveAppBlobActorRunner,
  ): Promise<{
    readonly blobId: string;
    readonly uploadToken: string;
    readonly uploadPath: string;
    readonly maxBytes: number;
  }> {
    const principal = await this.requireAuthorizedHuman(actor, input.appId);
    const fileName = sanitizeFileName(input.fileName);
    const mimeType = sanitizeMimeType(input.mimeType);
    if (
      !Number.isSafeInteger(input.byteLength) ||
      input.byteLength < 1 ||
      input.byteLength > v1BlobLimits.maxBlobBytes
    ) {
      throw new DomainError("invalid", "上传文件大小超出限制。");
    }
    if (
      input.expectedSha256 !== undefined &&
      !SHA256_PATTERN.test(input.expectedSha256)
    ) {
      throw new DomainError("invalid", "预期的文件 SHA-256 摘要无效。");
    }
    const runner: CognitiveAppBlobActorRunner =
      withActor ??
      ((work) => work({ credential: actor.credential }));
    this.pruneUploads();
    const blobId = `b_${randomUUID().replaceAll("-", "")}`;
    const uploadToken = randomBytes(32).toString("hex");
    const artifactId = this.artifactId(principal.principalId, input.appId, blobId);
    this.uploadSessions.set(uploadToken, {
      token: uploadToken,
      blobId,
      appId: input.appId,
      principalId: principal.principalId,
      fileName,
      mimeType,
      expectedByteLength: input.byteLength,
      ...(input.expectedSha256 ? { expectedSha256: input.expectedSha256 } : {}),
      artifactId,
      commandId: `bu_${randomUUID().replaceAll("-", "")}`,
      withActor: runner,
      createdAt: this.now(),
    });
    return {
      blobId,
      uploadToken,
      uploadPath: `${cognitiveAppBlobUploadPrefix}${uploadToken}`,
      maxBytes: input.byteLength,
    };
  }

  async completeUploadStream(
    uploadToken: string,
    stream: AsyncIterable<Uint8Array>,
    _contentType?: string,
    signal?: AbortSignal,
  ): Promise<AppBlobRecord> {
    if (!TOKEN_PATTERN.test(uploadToken)) {
      throw new DomainError("invalid", "二进制上传令牌无效。");
    }
    // Single-use atomic consumption before any async streaming begins.
    const session = this.uploadSessions.get(uploadToken);
    if (!session) {
      throw new DomainError("not_found", "二进制上传会话不存在或已使用。");
    }
    this.uploadSessions.delete(uploadToken);
    if (this.now() - session.createdAt > UPLOAD_SESSION_TTL_MS) {
      throw new DomainError("not_found", "二进制上传会话已过期。");
    }
    if (signal?.aborted) {
      throw new DomainError("forbidden", "二进制上传已取消。");
    }

    const expectedByteLength = session.expectedByteLength;
    let received = 0;
    const hash = createHash("sha256");
    async function* countedStream(): AsyncGenerator<Uint8Array> {
      for await (const rawChunk of stream) {
        if (signal?.aborted) {
          throw new DomainError("forbidden", "二进制上传已取消。");
        }
        const chunk =
          rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk);
        received += chunk.byteLength;
        if (received > expectedByteLength) {
          throw new DomainError("invalid", "上传数据超出声明的字节长度。");
        }
        hash.update(chunk);
        yield chunk;
      }
      if (received !== expectedByteLength) {
        throw new DomainError("invalid", "上传数据长度与声明不一致。");
      }
    }

    return session.withActor(async (liveActor) => {
      await this.requireAuthorizedHuman(liveActor, session.appId);
      const version = await this.scoped(
        liveActor,
        session.artifactId,
        "write",
        session.principalId,
        (credential) =>
          this.store.put({
            credential,
            commandId: session.commandId,
            artifactId: session.artifactId,
            baseRevision: 0,
            mime: session.mimeType,
            ...(session.expectedSha256
              ? { expectedSha256: session.expectedSha256 }
              : {}),
            bytes: countedStream(),
          }),
      );
      const actualSha = hash.digest("hex");
      if (
        version.byteLength !== session.expectedByteLength ||
        version.sha256 !== actualSha
      ) {
        throw new DomainError("invalid", "二进制对象完整性校验失败。");
      }
      return this.platform.putAppBlob(liveActor, {
        appId: session.appId,
        blobId: session.blobId,
        fileName: session.fileName,
        mimeType: session.mimeType,
        storeId: version.storeId,
        artifactId: version.artifactId,
        artifactRevision: version.revision,
        sha256: version.sha256,
        byteLength: version.byteLength,
      });
    });
  }

  async openReadToken(
    actor: PlatformActor,
    input: { readonly appId: string; readonly blobId: string },
    withActor?: CognitiveAppBlobActorRunner,
  ): Promise<{
    readonly blobId: string;
    readonly readToken: string;
    readonly readPath: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly byteLength: number;
    readonly sha256: string;
  }> {
    const principal = await this.requireAuthorizedHuman(actor, input.appId);
    const record = await this.platform.getAppBlob(actor, {
      appId: input.appId,
      blobId: input.blobId,
    });
    if (!record) {
      throw new DomainError("not_found", "二进制对象不存在。");
    }
    const runner: CognitiveAppBlobActorRunner =
      withActor ??
      ((work) => work({ credential: actor.credential }));
    this.pruneReads();
    const readToken = randomBytes(32).toString("hex");
    this.readSessions.set(readToken, {
      token: readToken,
      blobId: record.blobId,
      appId: record.appId,
      principalId: principal.principalId,
      withActor: runner,
      createdAt: this.now(),
    });
    return {
      blobId: record.blobId,
      readToken,
      readPath: `${cognitiveAppBlobsPrefix}${readToken}`,
      fileName: record.fileName,
      mimeType: record.mimeType,
      byteLength: record.byteLength,
      sha256: record.sha256,
    };
  }

  async openBlobReaderByToken(
    readToken: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly metadata: AppBlobRecord;
    readChunk(start: number, endExclusive: number): Promise<Uint8Array>;
  }> {
    if (!TOKEN_PATTERN.test(readToken)) {
      throw new DomainError("invalid", "二进制读取令牌无效。");
    }
    const session = this.readSessions.get(readToken);
    if (!session || this.now() - session.createdAt > READ_SESSION_TTL_MS) {
      if (session) this.readSessions.delete(readToken);
      throw new DomainError("not_found", "二进制读取会话不存在或已失效。");
    }
    if (signal?.aborted) {
      throw new DomainError("forbidden", "二进制读取已取消。");
    }
    const metadata = await session.withActor(async (liveActor) => {
      await this.requireAuthorizedHuman(liveActor, session.appId);
      const record = await this.platform.getAppBlob(liveActor, {
        appId: session.appId,
        blobId: session.blobId,
      });
      if (!record) {
        this.readSessions.delete(readToken);
        throw new DomainError("not_found", "二进制对象不存在或已删除。");
      }
      if (record.storeId !== this.store.storeId) {
        throw new DomainError("forbidden", "二进制对象存储引用无效。");
      }
      return record;
    });
    return {
      metadata,
      readChunk: async (start: number, endExclusive: number) => {
        if (signal?.aborted) {
          throw new DomainError("forbidden", "二进制读取已取消。");
        }
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(endExclusive) ||
          start < 0 ||
          endExclusive < start ||
          endExclusive > metadata.byteLength ||
          endExclusive - start > 8 * 1024 * 1024
        ) {
          throw new DomainError("invalid", "二进制读取范围无效。");
        }
        return session.withActor(async (liveActor) => {
          await this.requireAuthorizedHuman(liveActor, session.appId);
          const { version, bytes } = await this.scoped(
            liveActor,
            metadata.artifactId,
            "read",
            session.principalId,
            (credential) =>
              this.store.readRange({
                credential,
                artifactId: metadata.artifactId,
                revision: metadata.artifactRevision,
                start,
                endExclusive,
              }),
          );
          if (
            version.sha256 !== metadata.sha256 ||
            version.byteLength !== metadata.byteLength
          ) {
            throw new DomainError("invalid", "二进制对象校验失败。");
          }
          return bytes;
        });
      },
    };
  }

  async readOwnedBlobBytes(
    actor: PlatformActor,
    input: { readonly appId: string; readonly blobId: string },
  ): Promise<{ readonly metadata: AppBlobRecord; readonly bytes: Buffer }> {
    const principal = await this.requireAuthorizedHuman(actor, input.appId);
    const metadata = await this.platform.getAppBlob(actor, {
      appId: input.appId,
      blobId: input.blobId,
    });
    if (!metadata) {
      throw new DomainError("not_found", "二进制对象不存在。");
    }
    const chunkSize = 4 * 1024 * 1024;
    const chunks: Uint8Array[] = [];
    const hash = createHash("sha256");
    let offset = 0;
    while (offset < metadata.byteLength) {
      const endExclusive = Math.min(metadata.byteLength, offset + chunkSize);
      const { version, bytes } = await this.scoped(
        actor,
        metadata.artifactId,
        "read",
        principal.principalId,
        (credential) =>
          this.store.readRange({
            credential,
            artifactId: metadata.artifactId,
            revision: metadata.artifactRevision,
            start: offset,
            endExclusive,
          }),
      );
      if (
        version.sha256 !== metadata.sha256 ||
        version.byteLength !== metadata.byteLength
      ) {
        throw new DomainError("invalid", "二进制对象完整性校验失败。");
      }
      chunks.push(bytes);
      hash.update(bytes);
      offset = endExclusive;
    }
    const combined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    if (
      combined.byteLength !== metadata.byteLength ||
      hash.digest("hex") !== metadata.sha256
    ) {
      throw new DomainError("invalid", "二进制对象完整性校验失败。");
    }
    return { metadata, bytes: combined };
  }

  async readBlobRange(
    actor: PlatformActor,
    input: {
      readonly appId: string;
      readonly blobId: string;
      readonly start: number;
      readonly endExclusive: number;
    },
  ): Promise<{ readonly metadata: AppBlobRecord; readonly bytes: Uint8Array }> {
    const principal = await this.requireAuthorizedHuman(actor, input.appId);
    const metadata = await this.platform.getAppBlob(actor, {
      appId: input.appId,
      blobId: input.blobId,
    });
    if (!metadata) throw new DomainError("not_found", "二进制对象不存在。");
    const { bytes } = await this.scoped(
      actor,
      metadata.artifactId,
      "read",
      principal.principalId,
      (credential) =>
        this.store.readRange({
          credential,
          artifactId: metadata.artifactId,
          revision: metadata.artifactRevision,
          start: input.start,
          endExclusive: input.endExclusive,
        }),
    );
    return { metadata, bytes };
  }

  async listBlobs(
    actor: PlatformActor,
    input: {
      readonly appId: string;
      readonly afterCreatedAt?: string;
      readonly afterBlobId?: string;
      readonly limit?: number;
    },
  ) {
    await this.requireAuthorizedHuman(actor, input.appId);
    return this.platform.listAppBlobs(actor, input);
  }

  async statBlob(
    actor: PlatformActor,
    input: { readonly appId: string; readonly blobId: string },
  ) {
    await this.requireAuthorizedHuman(actor, input.appId);
    const record = await this.platform.getAppBlob(actor, input);
    if (!record) throw new DomainError("not_found", "二进制对象不存在。");
    return record;
  }

  async deleteBlob(
    actor: PlatformActor,
    input: { readonly appId: string; readonly blobId: string },
  ): Promise<{ readonly deleted: boolean; readonly freedBytes: number }> {
    const principal = await this.requireAuthorizedHuman(actor, input.appId);
    const removed = await this.platform.deleteAppBlob(actor, input);
    if (!removed) return { deleted: false, freedBytes: 0 };
    this.revokeForBlob(principal.principalId, input.appId, input.blobId);
    let freedBytes = 0;
    try {
      await this.scoped(
        actor,
        removed.artifactId,
        "delete",
        principal.principalId,
        (credential) =>
          this.store.delete({
            credential,
            commandId: `bd_${randomUUID().replaceAll("-", "")}`,
            artifactId: removed.artifactId,
            baseRevision: removed.artifactRevision,
          }),
      );
      const purged = await this.store.purgeDeletedArtifacts([removed.artifactId]);
      freedBytes = purged.freedBytes;
    } catch {
      /* Metadata is already soft-deleted and read tokens revoked; purge is best-effort. */
    }
    return { deleted: true, freedBytes };
  }

  revokeForBlob(principalId: string, appId: string, blobId: string) {
    for (const [token, entry] of this.readSessions.entries()) {
      if (
        entry.principalId === principalId &&
        entry.appId === appId &&
        entry.blobId === blobId
      ) {
        this.readSessions.delete(token);
      }
    }
  }

  revokeAll() {
    this.uploadSessions.clear();
    this.readSessions.clear();
  }

  async close() {
    this.revokeAll();
    await this.store.close();
  }
}
