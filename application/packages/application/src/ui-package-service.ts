import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  applicationManifestSchema,
  uiPackageHeader,
  type ApplicationManifest,
} from "../../core/src/applications.js";
import { DomainError } from "../../core/src/model.js";
import {
  ManagedArtifactStore,
  type StoreAuthorizationRequest,
} from "../../managed-artifact-store/src/store.js";
import type { S3ByteLocation } from "../../managed-artifact-store/src/s3-bytes.js";
import type { S3Client } from "@aws-sdk/client-s3";
import { parseAnyCognitiveAppDefinition } from "../../cognitive-app-sdk/src/protocol.js";
import { canonicalJsonBytes } from "../../cognitive-app-sdk/src/domain-wire.js";
import { parseCognitiveAppDocumentResourceRequest } from "../../core/src/cognitive-app-document-resource.js";
import {
  cognitiveDocumentBootstrapPolicy,
  createCognitiveDocumentBootstrapFromBytes,
  createCognitiveMultiAssetBootstrap,
} from "./cognitive-document-bootstrap.js";
import type { CognitiveAppAssetBroker } from "./cognitive-app-asset-broker.js";
import type { CognitiveAppUiSandboxCapability } from "../../cognitive-app-sdk/src/protocol.js";
import {
  parseCognitiveAppUiHeader,
  verifyCognitiveAppUiBytes,
} from "../../platform/src/cognitive-app-ui-proof.js";
import {
  PlatformStorageError,
  type PlatformActor,
  type PlatformAuthorityVerifier,
  type PlatformStore,
  type PreparedCognitiveAppUiRead,
} from "../../platform/src/store.js";

const maximumInlineHtmlBytes = 4_000_000;
const maximumAssetBytes = 10_000_000;
const mime = "text/html;charset=utf-8";
type Scope = {
  actor: PlatformActor;
  artifactId: string;
  operation: "read" | "write";
} & (
  | { purpose: "installer-owned"; assertAccess?: () => Promise<void> }
  | {
      purpose: "cognitive-view-read";
      operation: "read";
      artifactRevision: number;
      authorizedByteOwner: () => Promise<string>;
    }
);
const viewReadShape = z
  .object({
    viewId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    expectedViewRevision: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER - 1),
    expectedBindingRevision: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER - 1),
  })
  .strict();

/** Executable UI bytes are private Store versions. Platform holds the
 * installation, installer, bounded declaration and immutable Store reference;
 * Cognitive Apps remain responsible for their professional data. */
export class UiPackageService {
  private constructor(
    private readonly tenantId: string,
    private readonly platform: PlatformStore,
    private readonly verifier: PlatformAuthorityVerifier,
    private readonly store: ManagedArtifactStore,
    private readonly scopes: Map<string, Scope>,
    private assetBroker?: CognitiveAppAssetBroker,
  ) {}

  attachAssetBroker(broker: CognitiveAppAssetBroker) {
    this.assetBroker = broker;
  }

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
  }) {
    if (request.postgres && request.cloud)
      throw new Error("应用包 Store 只能选择一种字节后端。");
    const scopes = new Map<string, Scope>();
    const storeId = `store_ui_${createHash("sha256")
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
        )
          throw new DomainError("forbidden", "应用包 Store 调用未获授权。");
        if (scope.purpose === "cognitive-view-read") {
          if (
            operation.operation !== "read" ||
            operation.revision !== scope.artifactRevision
          )
            throw new DomainError(
              "forbidden",
              "认知窗口只允许读取固定界面版本。",
            );
          // The private gate resolves the live Human using the same original
          // Platform credential and compares the entire admitted view, actor
          // and installation on every Store check. Do not resolve the same
          // Human separately just before that complete authorization.
          const byteOwner = await scope.authorizedByteOwner();
          return { tenantId: request.tenantId, principalId: byteOwner };
        }
        const actor = await request.verifier.resolveActor(scope.actor);
        if (
          !actor ||
          actor.tenantId !== request.tenantId ||
          actor.kind !== "human"
        )
          throw new DomainError("forbidden", "应用包操作身份已失效。");
        await scope.assertAccess?.();
        return { tenantId: request.tenantId, principalId: actor.principalId };
      },
    };
    const options = {
      root: request.root,
      storeId,
      authorizer,
      maxBytes: maximumAssetBytes,
    };
    const store = request.cloud
      ? await ManagedArtifactStore.cloud({ ...options, ...request.cloud })
      : request.postgres
        ? await ManagedArtifactStore.postgres({
            ...options,
            ...request.postgres,
          })
        : await ManagedArtifactStore.sqlite(options);
    return new UiPackageService(
      request.tenantId,
      request.platform,
      request.verifier,
      store,
      scopes,
    );
  }

  hasCommittedVersions() {
    return this.store.hasCommittedVersions();
  }

  private async human(actor: PlatformActor) {
    const resolved = await this.verifier.resolveActor(actor);
    if (
      !resolved ||
      resolved.tenantId !== this.tenantId ||
      resolved.kind !== "human"
    )
      throw new DomainError("forbidden", "当前用户不能安装或读取应用包。");
    return resolved;
  }

  private artifactId(principalId: string, appId: string, version: string) {
    return `ui_${createHash("sha256")
      .update(JSON.stringify([this.tenantId, principalId, appId, version]))
      .digest("hex")
      .slice(0, 48)}`;
  }

  private async scoped<T>(
    actor: PlatformActor,
    artifactId: string,
    operation: Scope["operation"],
    work: (credential: string) => Promise<T>,
    assertAccess?: () => Promise<void>,
  ) {
    const credential = randomBytes(32).toString("hex");
    this.scopes.set(credential, {
      purpose: "installer-owned",
      actor,
      artifactId,
      operation,
      assertAccess,
    });
    try {
      return await work(credential);
    } finally {
      this.scopes.delete(credential);
    }
  }

  async install(actor: PlatformActor, commandId: string, input: unknown) {
    const principal = await this.human(actor);
    const manifest = applicationManifestSchema.parse(input);
    if (manifest.ui.type !== "sandbox" || manifest.id.startsWith("morphz."))
      throw new DomainError("invalid", "只能安装第三方独立界面包。");
    const bytes = Buffer.from(manifest.ui.html, "utf8");
    if (!bytes.length || bytes.length > maximumInlineHtmlBytes)
      throw new DomainError("invalid", "应用包界面超过 4 MB。");
    const artifactId = this.artifactId(
      principal.principalId,
      manifest.id,
      manifest.version,
    );
    const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
    let version;
    try {
      version = await this.scoped(
        actor,
        artifactId,
        "write",
        (credential) =>
          this.store.put({
            credential,
            commandId: `ui_${commandId}`,
            artifactId,
            baseRevision: 0,
            mime,
            expectedSha256,
            bytes,
          }),
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "Artifact 基准版本冲突。"
      )
        throw error;
      const existing = await this.scoped(
        actor,
        artifactId,
        "read",
        (credential) =>
          this.store.verifyVersion({
            credential,
            artifactId,
            revision: 1,
          }),
      );
      if (
        existing.sha256 !== expectedSha256 ||
        existing.byteLength !== bytes.length ||
        existing.mime !== mime
      )
        throw error;
      version = existing;
    }
    await this.scoped(actor, artifactId, "read", (credential) =>
      this.store.verifyVersion({
        credential,
        artifactId,
        revision: version.revision,
      }),
    );
    return this.platform.installUiPackage(actor, {
      commandId,
      header: uiPackageHeader(manifest),
      storeVersion: version,
    });
  }

  async uninstall(
    actor: PlatformActor,
    commandId: string,
    appId: string,
    version: string,
  ) {
    await this.human(actor);
    return this.platform.uninstallUiPackage(actor, {
      commandId,
      appId,
      version,
    });
  }

  async list(actor: PlatformActor) {
    await this.human(actor);
    return this.platform.listUiPackages(actor);
  }

  /** Host-only GUI installation: read real immutable bytes before presenting a
   * process-local proof to Platform. This creates no grant, connection or view;
   * a failure after the first commit can leave only a valid UI-only package. */
  async installCognitive(
    actor: PlatformActor,
    commandId: string,
    input: { definition: unknown; manifest: unknown },
  ) {
    // Copy the actual ingress credential and parsed declarations before any
    // async permission/store work. Caller edits cannot change installed bytes.
    const access = { credential: actor.credential };
    if (
      typeof commandId !== "string" ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(commandId)
    )
      throw new DomainError("invalid", "认知应用安装操作标识无效。");
    const definition = parseAnyCognitiveAppDefinition(
      JSON.parse(
        new TextDecoder().decode(
          canonicalJsonBytes(parseAnyCognitiveAppDefinition(input.definition)),
        ),
      ),
    );
    const manifest = applicationManifestSchema.parse(input.manifest);
    if (manifest.ui.type !== "sandbox" || definition.ui === null)
      throw new DomainError("invalid", "认知应用安装需要精确独立界面声明。");
    parseCognitiveAppUiHeader(definition, uiPackageHeader(manifest));
    const submittedBytes = Buffer.from(manifest.ui.html, "utf8");
    if (
      !submittedBytes.length ||
      submittedBytes.length > maximumInlineHtmlBytes ||
      submittedBytes.toString("utf8") !== manifest.ui.html ||
      createHash("sha256").update(submittedBytes).digest("hex") !==
        definition.ui.sha256
    )
      throw new DomainError("invalid", "认知应用界面字节不符合精确声明。");
    const principal = await this.human(access);
    let existingEntry: Awaited<ReturnType<PlatformStore["uiPackage"]>> | null =
      null;
    try {
      const candidate = await this.platform.uiPackage(
        access,
        definition.id,
        definition.version,
      );
      if (
        candidate.installedByPrincipalId === principal.principalId &&
        candidate.sha256 === definition.ui.sha256 &&
        candidate.byteLength === submittedBytes.length &&
        canonicalJsonBytes(candidate.header).toString() ===
          canonicalJsonBytes(uiPackageHeader(manifest)).toString()
      ) {
        existingEntry = candidate;
      }
    } catch (error) {
      if (!(error instanceof PlatformStorageError && error.code === "not_found"))
        throw error;
    }
    if (!existingEntry) {
      await this.install(access, commandId, manifest);
    }
    const entry =
      existingEntry ??
      (await this.platform.uiPackage(
        access,
        definition.id,
        definition.version,
      ));
    if (
      entry.installedByPrincipalId !== principal.principalId ||
      entry.storeId !== this.store.storeId ||
      entry.artifactId !==
        this.artifactId(
          principal.principalId,
          definition.id,
          definition.version,
        )
    )
      throw new DomainError(
        "forbidden",
        "认知应用包存储引用不属于本次安装者。",
      );
    const assertAccess = async () => {
      const current = await this.platform.uiPackage(
        access,
        definition.id,
        definition.version,
      );
      if (JSON.stringify(current) !== JSON.stringify(entry))
        throw new DomainError("forbidden", "认知应用包授权或版本已变化。");
    };
    const { version: stored, bytes } = await this.scoped(
      access,
      entry.artifactId,
      "read",
      (credential) =>
        this.store.readRange({
          credential,
          artifactId: entry.artifactId,
          revision: entry.artifactRevision,
        }),
      assertAccess,
    );
    await assertAccess();
    const verifiedUi = verifyCognitiveAppUiBytes({
      tenantId: principal.tenantId,
      principalId: principal.principalId,
      definition,
      entry,
      stored,
      bytes,
    });
    return this.platform.installCognitiveApp(access, {
      definition,
      verifiedUi,
    });
  }

  async read(
    actor: PlatformActor,
    appId: string,
    version: string,
  ): Promise<ApplicationManifest> {
    const principal = await this.human(actor);
    const entry = await this.platform.uiPackage(actor, appId, version);
    if (entry.cognitive)
      throw new DomainError("forbidden", "认知应用不能通过旧界面入口读取。");
    if (
      entry.installedByPrincipalId !== principal.principalId ||
      entry.storeId !== this.store.storeId ||
      entry.artifactId !==
        this.artifactId(principal.principalId, appId, version)
    )
      throw new DomainError("forbidden", "应用包存储引用不属于当前用户。");
    const assertAccess = async () => {
      const current = await this.platform.uiPackage(actor, appId, version);
      if (
        current.cognitive ||
        JSON.stringify(current) !== JSON.stringify(entry)
      )
        throw new DomainError("forbidden", "应用包授权或版本已变化。");
    };
    const { version: stored, bytes } = await this.scoped(
      actor,
      entry.artifactId,
      "read",
      (credential) =>
        this.store.readRange({
          credential,
          artifactId: entry.artifactId,
          revision: entry.artifactRevision,
        }),
      assertAccess,
    );
    await assertAccess();
    if (
      stored.sha256 !== entry.sha256 ||
      stored.byteLength !== entry.byteLength ||
      stored.mime !== mime ||
      createHash("sha256").update(bytes).digest("hex") !== entry.sha256
    )
      throw new Error("应用包字节与安装记录不匹配。");
    return applicationManifestSchema.parse({
      ...entry.header,
      ui: { ...entry.header.ui, html: Buffer.from(bytes).toString("utf8") },
    });
  }

  /** Host-only bound-window read. The requester never names a byte owner,
   * package, service or address. Human ownership/current consent and exact
   * view/binding CAS are checked by the real Platform before, during and after
   * the actual immutable Store read. UI-only reads remain installer-only. */
  private async readCognitivePrepared<T>(
    actor: PlatformActor,
    input: unknown,
    project: (
      prepared: PreparedCognitiveAppUiRead,
      bytes: Uint8Array,
    ) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const access = { credential: actor.credential };
    let request: z.infer<typeof viewReadShape>;
    try {
      request = viewReadShape.parse(
        JSON.parse(new TextDecoder().decode(canonicalJsonBytes(input))),
      );
    } catch {
      throw new DomainError("invalid", "认知窗口读取请求无效。");
    }
    const active = () => {
      if (signal?.aborted)
        throw new DomainError("forbidden", "认知文档读取已取消。");
    };
    active();
    const prepared = await this.platform.prepareCognitiveAppUiRead(
      access,
      request,
    );
    active();
    const { target, uiPackage: entry } = prepared;
    if (
      prepared.actor.kind !== "human" ||
      prepared.actor.tenantId !== this.tenantId ||
      entry.storeId !== this.store.storeId ||
      entry.artifactId !==
        this.artifactId(
          entry.installedByPrincipalId,
          target.appId,
          target.version,
        )
    )
      throw new DomainError("forbidden", "认知窗口的固定界面存储引用不可用。");
    const original = Buffer.from(canonicalJsonBytes(prepared));
    const assertAccess = async (): Promise<PreparedCognitiveAppUiRead> => {
      active();
      const current = await this.platform.prepareCognitiveAppUiRead(
        access,
        request,
      );
      active();
      if (!original.equals(Buffer.from(canonicalJsonBytes(current))))
        throw new DomainError(
          "conflict",
          "认知窗口授权、绑定或精确版本已变化。",
        );
      return current;
    };
    const credential = randomBytes(32).toString("hex");
    this.scopes.set(credential, {
      purpose: "cognitive-view-read",
      actor: access,
      artifactId: entry.artifactId,
      operation: "read",
      artifactRevision: entry.artifactRevision,
      authorizedByteOwner: async () => {
        // The byte owner always comes from the actual installation, never from
        // the viewer or a caller-provided owner. The full equality gate also
        // requires the current actor to be the exact admitted Human.
        const current = await assertAccess();
        return current.uiPackage.installedByPrincipalId;
      },
    });
    try {
      active();
      const { version: stored, bytes } = await this.store.readRange({
        credential,
        artifactId: entry.artifactId,
        revision: entry.artifactRevision,
      });
      active();
      // Re-use the same complete byte/metadata validator. The proof is private
      // and discarded; it neither installs anything nor grants UI permissions.
      verifyCognitiveAppUiBytes({
        tenantId: this.tenantId,
        principalId: entry.installedByPrincipalId,
        definition: target.definition,
        entry,
        stored,
        bytes,
      });
      // This callback is private trusted Host code, never a caller projection.
      // An asynchronous wrapper digest must finish before the SAME complete
      // prepare gate compares the original current-consent/installation CAS.
      active();
      const result = await project(prepared, bytes);
      active();
      await assertAccess();
      active();
      return result;
    } finally {
      this.scopes.delete(credential);
    }
  }

  async readCognitive(actor: PlatformActor, input: unknown) {
    return this.readCognitivePrepared(actor, input, (prepared, bytes) => {
      const { target, uiPackage: entry } = prepared;
      const html = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      const manifest = applicationManifestSchema.parse({
        ...entry.header,
        ui: { ...entry.header.ui, html },
      });
      const {
        appId,
        version,
        definitionHash,
        instanceId,
        serviceId,
        dataAuthorityId,
      } = target;
      // Explicit public projection: the actual actor, byte owner/reference and
      // private gate snapshot never cross the Client/guest boundary.
      return {
        manifest,
        definition: target.definition,
        authority: {
          appId,
          version,
          definitionHash,
          instanceId,
          serviceId,
          dataAuthorityId,
        },
        view: prepared.view,
        binding: prepared.binding,
        grantRevision: target.grantRevision,
        connectionRevision: target.connectionRevision,
      };
    });
  }

  private assetArtifactId(
    principalId: string,
    appId: string,
    version: string,
    assetPath: string,
  ) {
    return `ua_${createHash("sha256")
      .update(
        JSON.stringify([this.tenantId, principalId, appId, version, assetPath]),
      )
      .digest("hex")
      .slice(0, 48)}`;
  }

  /** Persists verified multi-asset bundle entries into the real ManagedArtifactStore
   * and returns authoritative store references for `app_ui_package_assets`. */
  async installCognitiveAssets(
    actor: PlatformActor,
    commandId: string,
    input: {
      appId: string;
      version: string;
      assets: readonly {
        path: string;
        mimeType: string;
        sha256: string;
        byteLength: number;
        buffer: Buffer;
      }[];
    },
  ) {
    const access = { credential: actor.credential };
    const principal = await this.human(access);
    const now = new Date().toISOString();
    const installed: Array<{
      appId: string;
      packageVersion: string;
      assetPath: string;
      contentType: string;
      storeId: string;
      artifactId: string;
      artifactRevision: number;
      sha256: string;
      byteLength: number;
      createdAt: string;
    }> = [];
    for (const asset of input.assets) {
      if (asset.buffer.byteLength < 1 || asset.buffer.byteLength > maximumAssetBytes)
        throw new DomainError("invalid", `资源超出 10 MB 限制：${asset.path}`);
      const actualSha = createHash("sha256").update(asset.buffer).digest("hex");
      if (
        asset.buffer.byteLength !== asset.byteLength ||
        actualSha !== asset.sha256
      )
        throw new DomainError("invalid", `资源校验失败：${asset.path}`);
      const artifactId = this.assetArtifactId(
        principal.principalId,
        input.appId,
        input.version,
        asset.path,
      );
      const assetCommandId = `ua_${createHash("sha256")
        .update(`${commandId}\0${asset.path}`)
        .digest("hex")
        .slice(0, 48)}`;
      let version;
      try {
        version = await this.scoped(
          access,
          artifactId,
          "write",
          (credential) =>
            this.store.put({
              credential,
              commandId: assetCommandId,
              artifactId,
              baseRevision: 0,
              mime: asset.mimeType,
              expectedSha256: actualSha,
              bytes: asset.buffer,
            }),
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== "Artifact 基准版本冲突。"
        )
          throw error;
        const existing = await this.scoped(
          access,
          artifactId,
          "read",
          (credential) =>
            this.store.verifyVersion({
              credential,
              artifactId,
              revision: 1,
            }),
        );
        if (
          existing.sha256 !== actualSha ||
          existing.byteLength !== asset.buffer.byteLength ||
          existing.mime !== asset.mimeType
        )
          throw error;
        version = existing;
      }
      installed.push({
        appId: input.appId,
        packageVersion: input.version,
        assetPath: asset.path,
        contentType: asset.mimeType,
        storeId: version.storeId,
        artifactId: version.artifactId,
        artifactRevision: version.revision,
        sha256: version.sha256,
        byteLength: version.byteLength,
        createdAt: now,
      });
    }
    return installed;
  }

  /** Point-reads one verified multi-asset file bound to an active cognitive view CAS. */
  async readCognitiveAsset(
    actor: PlatformActor,
    viewCas: z.infer<typeof viewReadShape>,
    assetPath: string,
    signal?: AbortSignal,
  ) {
    const access = { credential: actor.credential };
    const request = viewReadShape.parse(
      JSON.parse(new TextDecoder().decode(canonicalJsonBytes(viewCas))),
    );
    const active = () => {
      if (signal?.aborted)
        throw new DomainError("forbidden", "认知资源读取已取消。");
    };
    active();
    const prepared = await this.platform.prepareCognitiveAppUiRead(
      access,
      request,
    );
    active();
    const { target, uiPackage: entry } = prepared;
    if (prepared.actor.kind !== "human" || prepared.actor.tenantId !== this.tenantId)
      throw new DomainError("forbidden", "认知资源读取身份无效。");
    const asset = await this.platform.getUiPackageAsset(access, {
      appId: target.appId,
      packageVersion: target.version,
      assetPath,
    });
    if (!asset) throw new DomainError("not_found", "认知应用资源不存在。");
    if (
      asset.storeId !== this.store.storeId ||
      asset.artifactId !==
        this.assetArtifactId(
          entry.installedByPrincipalId,
          target.appId,
          target.version,
          assetPath,
        )
    )
      throw new DomainError("forbidden", "认知应用资源存储引用无效。");
    const original = Buffer.from(canonicalJsonBytes(prepared));
    const assertAccess = async () => {
      active();
      const current = await this.platform.prepareCognitiveAppUiRead(
        access,
        request,
      );
      active();
      if (!original.equals(Buffer.from(canonicalJsonBytes(current))))
        throw new DomainError("conflict", "认知窗口授权、绑定或精确版本已变化。");
      return current;
    };
    const credential = randomBytes(32).toString("hex");
    this.scopes.set(credential, {
      purpose: "cognitive-view-read",
      actor: access,
      artifactId: asset.artifactId,
      operation: "read",
      artifactRevision: asset.artifactRevision,
      authorizedByteOwner: async () => {
        const current = await assertAccess();
        return current.uiPackage.installedByPrincipalId;
      },
    });
    try {
      active();
      const { version: stored, bytes } = await this.store.readRange({
        credential,
        artifactId: asset.artifactId,
        revision: asset.artifactRevision,
      });
      active();
      if (
        stored.storeId !== asset.storeId ||
        stored.artifactId !== asset.artifactId ||
        stored.revision !== asset.artifactRevision ||
        stored.sha256 !== asset.sha256 ||
        stored.byteLength !== asset.byteLength ||
        bytes.byteLength !== asset.byteLength ||
        createHash("sha256").update(bytes).digest("hex") !== asset.sha256
      )
        throw new DomainError("invalid", "认知应用资源字节校验失败。");
      await assertAccess();
      active();
      return {
        mime: asset.contentType,
        bytes: new Uint8Array(bytes),
        sha256: asset.sha256,
        definition: target.definition,
      };
    } finally {
      this.scopes.delete(credential);
    }
  }

  /** Internal document carrier; nonce is correlation, not Platform authority. */
  async readCognitiveDocument(
    actor: PlatformActor,
    input: unknown,
    signal?: AbortSignal,
    options?: {
      withActor?: <T>(
        work: (actor: PlatformActor) => Promise<T>,
      ) => Promise<T>;
      origin?: string;
    },
  ) {
    let request;
    try {
      request = parseCognitiveAppDocumentResourceRequest(input);
    } catch {
      throw new DomainError("invalid", "认知文档读取请求无效。");
    }
    const { documentProof, ...cas } = request;
    const access: PlatformActor = { credential: actor.credential };
    return this.readCognitivePrepared(
      actor,
      cas,
      async (prepared, bytes) => {
        const def = prepared.target.definition as {
          capabilities?: readonly string[];
          ui?: {
            mode?: "inline" | "multi-asset";
            entry?: string;
            sandboxCapabilities?: readonly CognitiveAppUiSandboxCapability[];
          } | null;
        };
        const allowBlobs =
          Array.isArray(def.capabilities) &&
          def.capabilities.includes("storage:blobs");
        if (def.ui?.mode === "multi-asset" && this.assetBroker) {
          const entryPath = def.ui.entry ?? "ui/index.html";
          const issued = this.assetBroker.issue({
            withActor:
              options?.withActor ??
              ((work) => work(access)),
            viewCas: cas,
            entryPath,
            proof: documentProof,
            sandboxCapabilities: def.ui.sandboxCapabilities,
            allowBlobs,
          });
          const document = await createCognitiveMultiAssetBootstrap({
            entryBytes: bytes,
            proof: documentProof,
            assetEntryUrl: issued.assetEntryPath,
            assetBaseUrl: issued.assetBasePath,
            sandboxCapabilities: def.ui.sandboxCapabilities,
          });
          return {
            mime: document.mime,
            bytes: document.bytes,
            contentSecurityPolicy: document.contentSecurityPolicy,
          };
        }
        const blobBaseUrl =
          allowBlobs && options?.origin
            ? `${options.origin}/api/cognitive-app-blobs/`
            : undefined;
        const document = await createCognitiveDocumentBootstrapFromBytes(
          bytes,
          documentProof,
          {
            sandboxCapabilities: def.ui?.sandboxCapabilities,
            ...(blobBaseUrl ? { blobBaseUrl } : {}),
          },
        );
        return {
          mime: document.mime,
          bytes: document.bytes,
          ...(document.contentSecurityPolicy !== cognitiveDocumentBootstrapPolicy
            ? { contentSecurityPolicy: document.contentSecurityPolicy }
            : {}),
        };
      },
      signal,
    );
  }

  async close() {
    await this.store.close();
  }
}
