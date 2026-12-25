import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  applicationManifestSchema,
  type ApplicationManifest,
} from "../../core/src/applications.js";
import { DomainError } from "../../core/src/model.js";
import { canonicalJsonBytes } from "../../cognitive-app-sdk/src/domain-wire.js";
import {
  parseCognitiveAppManifestV1,
  v1UiAssetLimits,
  type CognitiveAppManifestV1,
} from "../../cognitive-app-sdk/src/protocol.js";
import type { PlatformActor, PlatformStore } from "../../platform/src/store.js";
import type { CognitiveAppService } from "./cognitive-app-service.js";
import type { UiPackageService } from "./ui-package-service.js";
import type { CognitiveAppManagedBindings } from "./cognitive-app-bindings.js";
import {
  inlinePackageHtmlAssets,
  type VerifiedPackageAsset,
} from "./package-html-inliner.js";

const MULTI_ASSET_INLINE_THRESHOLD_BYTES = 512 * 1024;
const NON_INLINABLE_EXT = /\.(wasm|mjs|worker\.js|woff2?|ttf|otf)$/i;

export const cognitiveAppSdkPackageInstallArgsSchema = z
  .object({
    format: z.literal("morphz-cognitive-app-package/v1"),
    appId: z.string().min(1).max(200),
    version: z.string().min(1).max(100),
    trustTier: z.enum(["air-gapped", "connected"]).optional(),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    manifest: z.unknown(),
    assets: z
      .array(
        z
          .object({
            path: z.string().min(1).max(300),
            mimeType: z.string().min(1).max(120),
            byteLength: z
              .number()
              .int()
              .min(1)
              .max(v1UiAssetLimits.maxAssetBytes),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            contentBase64: z.string().min(1).max(14_000_000),
          })
          .strict(),
      )
      .max(v1UiAssetLimits.maxAssets),
  })
  .strict();

export type PreparedCognitiveAppPackage = Readonly<{
  parsedManifest: CognitiveAppManifestV1;
  verifiedAssets: readonly VerifiedPackageAsset[];
  isSandboxOnly: boolean;
  runtimeMode: "sandbox-only" | "local-ipc" | "remote-https";
  nativeV11Definition: CognitiveAppManifestV1 | null;
  definitionHash: string | null;
  sandboxManifest: ApplicationManifest | null;
}>;

export type InstalledCognitiveAppPackageResult = {
  appId: string;
  version: string;
  title: string;
  trustTier: "air-gapped" | "connected";
  runtimeMode: "sandbox-only" | "local-ipc" | "remote-https";
  capabilities: readonly string[];
  assetCount: number;
  registeredInCatalog: boolean;
};

/** Validate and prepare a `.morphzapp.json` bundle without touching storage. */
export function prepareCognitiveAppPackage(
  raw: unknown,
): PreparedCognitiveAppPackage {
  const req = cognitiveAppSdkPackageInstallArgsSchema.parse(raw);
  const parsedManifest = parseCognitiveAppManifestV1(req.manifest);
  if (
    parsedManifest.id !== req.appId ||
    parsedManifest.version !== req.version ||
    parsedManifest.id.startsWith("morphz.")
  ) {
    throw new DomainError("invalid", "应用包标识或版本与清单不一致。");
  }
  let totalBytes = 0;
  const verifiedAssets: VerifiedPackageAsset[] = [];
  for (const asset of req.assets) {
    const buf = Buffer.from(asset.contentBase64, "base64");
    totalBytes += buf.byteLength;
    if (totalBytes > v1UiAssetLimits.maxTotalBytes) {
      throw new DomainError(
        "invalid",
        `应用包总体积超过 ${Math.round(v1UiAssetLimits.maxTotalBytes / (1024 * 1024))} MB 限制。`,
      );
    }
    const actualSha = createHash("sha256").update(buf).digest("hex");
    if (buf.byteLength !== asset.byteLength || actualSha !== asset.sha256) {
      throw new DomainError("invalid", `资源校验失败：${asset.path}`);
    }
    verifiedAssets.push({
      path: asset.path,
      mimeType: asset.mimeType,
      byteLength: buf.byteLength,
      sha256: actualSha,
      buffer: buf,
    });
  }
  const entryPath = parsedManifest.ui?.entry ?? "ui/index.html";
  const entryAsset =
    verifiedAssets.find((a) => a.path === entryPath) ??
    verifiedAssets.find((a) => a.mimeType.startsWith("text/html"));
  const isSandboxOnly =
    parsedManifest.runtimeMode === "sandbox-only" ||
    (!parsedManifest.runtimeMode &&
      parsedManifest.operations.length === 0 &&
      Boolean(entryAsset));
  const runtimeMode: "sandbox-only" | "local-ipc" | "remote-https" =
    isSandboxOnly
      ? "sandbox-only"
      : (parsedManifest.runtimeMode ?? "remote-https");

  let nativeV11Definition: CognitiveAppManifestV1 | null = null;
  let definitionHash: string | null = null;
  let sandboxManifest: ApplicationManifest | null = null;

  if (entryAsset) {
    const hasNonInlinableAsset = verifiedAssets.some(
      (asset) =>
        asset.path !== entryAsset.path &&
        (NON_INLINABLE_EXT.test(asset.path) ||
          asset.mimeType.startsWith("application/wasm") ||
          asset.mimeType.startsWith("font/")),
    );
    const inlinedCandidate =
      parsedManifest.ui?.mode === "multi-asset" || hasNonInlinableAsset
        ? null
        : inlinePackageHtmlAssets(
            entryAsset.path,
            entryAsset.buffer.toString("utf8"),
            verifiedAssets,
          );
    const inlinedBytes =
      inlinedCandidate !== null ? Buffer.from(inlinedCandidate, "utf8") : null;
    const useMultiAsset =
      parsedManifest.ui?.mode === "multi-asset" ||
      hasNonInlinableAsset ||
      (verifiedAssets.length > 1 &&
        inlinedBytes !== null &&
        inlinedBytes.byteLength > MULTI_ASSET_INLINE_THRESHOLD_BYTES);

    const entryHtml = useMultiAsset
      ? entryAsset.buffer.toString("utf8")
      : inlinedCandidate!;
    const entryBytes = useMultiAsset ? entryAsset.buffer : inlinedBytes!;
    if (entryBytes.byteLength > 4_000_000) {
      throw new DomainError(
        "invalid",
        "应用界面入口体积超过 4 MB 上限，请改用多资源拆分打包。",
      );
    }
    const entrySha256 = createHash("sha256")
      .update(entryBytes)
      .digest("hex");
    const hasComposeOp = parsedManifest.operations.some(
      (op) => op.compose !== undefined,
    );
    const wantsCompose =
      hasComposeOp ||
      parsedManifest.shellSlots?.composer?.association === "app" ||
      parsedManifest.shellSlots?.composer?.association === "object";
    const uiMode = useMultiAsset ? ("multi-asset" as const) : ("inline" as const);
    nativeV11Definition = parseCognitiveAppManifestV1({
      ...parsedManifest,
      ...(isSandboxOnly ? { runtimeMode: "sandbox-only" } : {}),
      ui: parsedManifest.ui
        ? {
            ...parsedManifest.ui,
            entry: entryAsset.path,
            mode: uiMode,
            packageVersion: parsedManifest.version,
            sha256: entrySha256,
          }
        : {
            entry: entryAsset.path,
            mode: uiMode,
            packageVersion: parsedManifest.version,
            sha256: entrySha256,
          },
    });
    definitionHash = createHash("sha256")
      .update(canonicalJsonBytes(nativeV11Definition))
      .digest("hex");
    sandboxManifest = applicationManifestSchema.parse({
      format: "morphz-app/v1",
      id: parsedManifest.id,
      version: parsedManifest.version,
      title: parsedManifest.title,
      description: parsedManifest.description,
      icon: parsedManifest.icon,
      ...(parsedManifest.iconImage
        ? { iconImage: parsedManifest.iconImage }
        : {}),
      permissions: wantsCompose ? ["input.compose"] : [],
      harness: parsedManifest.harness,
      ui: {
        type: "sandbox",
        html: entryHtml,
      },
    });
  }

  return {
    parsedManifest,
    verifiedAssets,
    isSandboxOnly,
    runtimeMode,
    nativeV11Definition,
    definitionHash,
    sandboxManifest,
  };
}

/** Shared installer for both manual `.morphzapp.json` imports and bundled provisioning. */
export async function installCognitiveAppPackage(options: {
  platform: PlatformStore;
  cognitiveAppsService?: CognitiveAppService;
  uiPackages?: UiPackageService;
  managedBindings?: CognitiveAppManagedBindings;
  tenantId?: string;
  actor: PlatformActor;
  prepared: PreparedCognitiveAppPackage;
  mode?: "install" | "register-installed";
}): Promise<InstalledCognitiveAppPackageResult> {
  const {
    platform,
    cognitiveAppsService,
    uiPackages,
    managedBindings,
    tenantId,
    actor,
    prepared,
  } = options;
  const mode = options.mode ?? "install";
  const {
    parsedManifest,
    verifiedAssets,
    isSandboxOnly,
    runtimeMode,
    nativeV11Definition,
    definitionHash,
    sandboxManifest,
  } = prepared;

  let registeredInCatalog = false;

  if (
    cognitiveAppsService &&
    nativeV11Definition &&
    definitionHash &&
    sandboxManifest
  ) {
    if (mode === "register-installed") {
      await cognitiveAppsService.install(actor, {
        mode: "register-installed",
        commandId: randomUUID(),
        appId: parsedManifest.id,
        version: parsedManifest.version,
        definitionHash,
      });
    } else {
      await cognitiveAppsService.install(actor, {
        definition: nativeV11Definition,
        manifest: sandboxManifest,
        commandId: randomUUID(),
      });
    }
    registeredInCatalog = true;
  }

  if (registeredInCatalog && isSandboxOnly) {
    await platform.ensureSandboxCognitiveConnection(actor, {
      appId: parsedManifest.id,
      version: parsedManifest.version,
    });
  } else if (
    registeredInCatalog &&
    !isSandboxOnly &&
    runtimeMode === "local-ipc" &&
    cognitiveAppsService &&
    definitionHash &&
    managedBindings &&
    tenantId &&
    managedBindings.hasForApp(tenantId, parsedManifest.id)
  ) {
    const existingCatalog = await cognitiveAppsService.list(actor, {
      limit: 100,
    });
    const existingVer = existingCatalog.versions.find(
      (v) =>
        v.appId === parsedManifest.id && v.version === parsedManifest.version,
    );
    let activeGrantRevision = existingVer?.grant?.revision ?? 0;
    if (!existingVer?.grant) {
      const granted = await cognitiveAppsService.grant(actor, {
        appId: parsedManifest.id,
        version: parsedManifest.version,
        expectedRevision: 0,
        state: "active",
      });
      activeGrantRevision = granted.revision;
    } else if (existingVer.grant.state !== "active") {
      const granted = await cognitiveAppsService.grant(actor, {
        appId: parsedManifest.id,
        version: parsedManifest.version,
        expectedRevision: existingVer.grant.revision,
        state: "active",
      });
      activeGrantRevision = granted.revision;
    }
    const existingConn = existingCatalog.connections.find(
      (c) =>
        c.appId === parsedManifest.id &&
        c.serviceId === parsedManifest.id &&
        c.dataAuthorityId === parsedManifest.id,
    );
    if (!existingConn) {
      const connectionId = `conn_mgd_${createHash("sha256").update(`${tenantId}:${parsedManifest.id}`).digest("hex").slice(0, 24)}`;
      await cognitiveAppsService.connect(actor, {
        appId: parsedManifest.id,
        version: parsedManifest.version,
        expectedDefinitionHash: definitionHash,
        expectedGrantRevision: activeGrantRevision,
        connectionId,
        expectedRevision: 0,
        serviceId: parsedManifest.id,
        dataAuthorityId: parsedManifest.id,
      });
    } else if (existingConn.state !== "active") {
      await cognitiveAppsService.connect(actor, {
        appId: parsedManifest.id,
        version: parsedManifest.version,
        expectedDefinitionHash: definitionHash,
        expectedGrantRevision: activeGrantRevision,
        connectionId: existingConn.connectionId,
        expectedRevision: existingConn.revision,
        serviceId: parsedManifest.id,
        dataAuthorityId: parsedManifest.id,
      });
    }
  }

  if (registeredInCatalog && mode === "install" && uiPackages) {
    const storedAssets = await uiPackages.installCognitiveAssets(
      actor,
      randomUUID(),
      {
        appId: parsedManifest.id,
        version: parsedManifest.version,
        assets: verifiedAssets,
      },
    );
    for (const asset of storedAssets) {
      await platform.putUiPackageAsset(actor, asset);
    }
  }

  await platform.setAppPrivateStoreEntry(actor, {
    appId: parsedManifest.id,
    scopeKey: "__host_package__",
    storeKey: "installed",
    allowHostReserved: true,
    valueJson: JSON.stringify({
      appId: parsedManifest.id,
      version: parsedManifest.version,
      title: parsedManifest.title,
      trustTier: parsedManifest.trustTier,
      runtimeMode,
      capabilities: parsedManifest.capabilities,
      assetCount: verifiedAssets.length,
      installedAt: new Date().toISOString(),
    }),
  });

  const policy = await platform.setCognitiveAppTrustPolicy(actor, {
    appId: parsedManifest.id,
    trustTier: parsedManifest.trustTier,
    conversationReadTier: "none",
    allowMemoryRead: false,
  });

  return {
    appId: parsedManifest.id,
    version: parsedManifest.version,
    title: parsedManifest.title,
    trustTier: policy.trustTier,
    runtimeMode,
    capabilities: parsedManifest.capabilities,
    assetCount: verifiedAssets.length,
    registeredInCatalog,
  };
}
