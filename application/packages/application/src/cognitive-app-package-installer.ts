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
  type CognitiveAppManifestV1,
} from "../../cognitive-app-sdk/src/protocol.js";
import type { PlatformActor, PlatformStore } from "../../platform/src/store.js";
import type { CognitiveAppService } from "./cognitive-app-service.js";
import {
  inlinePackageHtmlAssets,
  type VerifiedPackageAsset,
} from "./package-html-inliner.js";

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
            byteLength: z.number().int().min(1).max(8_000_000),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            contentBase64: z.string().min(1).max(12_000_000),
          })
          .strict(),
      )
      .max(64),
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
    if (totalBytes > 8 * 1024 * 1024) {
      throw new DomainError("invalid", "应用包总体积超过 8 MB 限制。");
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
    const inlinedHtml = inlinePackageHtmlAssets(
      entryAsset.path,
      entryAsset.buffer.toString("utf8"),
      verifiedAssets,
    );
    const inlinedBytes = Buffer.from(inlinedHtml, "utf8");
    if (inlinedBytes.byteLength > 1_000_000) {
      throw new DomainError(
        "invalid",
        "内联后的应用界面体积超过 1 MB 上限，请精简资源后重试。",
      );
    }
    const inlinedSha256 = createHash("sha256")
      .update(inlinedBytes)
      .digest("hex");
    const hasComposeOp = parsedManifest.operations.some(
      (op) => op.compose !== undefined,
    );
    nativeV11Definition = parseCognitiveAppManifestV1({
      ...parsedManifest,
      ...(isSandboxOnly ? { runtimeMode: "sandbox-only" } : {}),
      ui: parsedManifest.ui
        ? {
            ...parsedManifest.ui,
            packageVersion: parsedManifest.version,
            sha256: inlinedSha256,
          }
        : {
            packageVersion: parsedManifest.version,
            sha256: inlinedSha256,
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
      permissions: hasComposeOp ? ["input.compose"] : [],
      harness: parsedManifest.harness,
      ui: {
        type: "sandbox",
        html: inlinedHtml,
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
  actor: PlatformActor;
  prepared: PreparedCognitiveAppPackage;
  mode?: "install" | "register-installed";
}): Promise<InstalledCognitiveAppPackageResult> {
  const { platform, cognitiveAppsService, actor, prepared } = options;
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
  }

  if (registeredInCatalog && mode === "install") {
    const now = new Date().toISOString();
    for (const asset of verifiedAssets) {
      await platform.putUiPackageAsset(actor, {
        appId: parsedManifest.id,
        packageVersion: parsedManifest.version,
        assetPath: asset.path,
        contentType: asset.mimeType,
        storeId: "package-bundle",
        artifactId: `pkg_${asset.sha256.slice(0, 32)}`,
        artifactRevision: 1,
        sha256: asset.sha256,
        byteLength: asset.byteLength,
        createdAt: now,
      });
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
