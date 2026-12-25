import { randomBytes } from "node:crypto";
import { DomainError } from "../../core/src/model.js";
import type { CognitiveAppUiSandboxCapability } from "../../cognitive-app-sdk/src/protocol.js";
import type { PlatformActor } from "../../platform/src/store.js";
import {
  buildCognitiveAssetCsp,
  prependCognitiveDocumentBridge,
} from "./cognitive-document-bootstrap.js";
import type { UiPackageService } from "./ui-package-service.js";

export const cognitiveAppAssetsPrefix = "/api/cognitive-app-assets/";
const MAX_ASSET_TOKENS = 64;
const ASSET_TOKEN_TTL_MS = 30 * 60 * 1000;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export type CognitiveAssetSession = {
  readonly token: string;
  readonly withActor: <T>(
    work: (actor: PlatformActor) => Promise<T>,
  ) => Promise<T>;
  readonly viewCas: {
    readonly viewId: string;
    readonly expectedViewRevision: number;
    readonly expectedBindingRevision: number;
  };
  readonly entryPath: string;
  readonly proof: string;
  readonly sandboxCapabilities: readonly CognitiveAppUiSandboxCapability[];
  readonly allowBlobs: boolean;
  readonly createdAt: number;
};

export type CognitiveAssetResponse = {
  readonly mime: string;
  readonly bytes: Uint8Array;
  readonly headers: Record<string, string>;
};

export function normalizeCognitiveAssetPath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new DomainError("invalid", "资源路径无效。");
  }
  const clean = rawPath.split("?")[0]!.split("#")[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    throw new DomainError("invalid", "资源路径编码无效。");
  }
  if (
    !decoded ||
    decoded.length > 300 ||
    decoded.startsWith("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0") ||
    /[\u0000-\u001f\u007f]/.test(decoded)
  ) {
    throw new DomainError("invalid", "资源路径不合法。");
  }
  const segments = decoded.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw new DomainError("invalid", "资源路径不允许越界或空段。");
  }
  return segments.join("/");
}

export function parseCognitiveAppAssetURL(
  url: URL,
): { readonly token: string; readonly assetPath: string } | null {
  if (!url.pathname.startsWith(cognitiveAppAssetsPrefix)) return null;
  if (url.hash || url.username || url.password || url.searchParams.size > 0) {
    throw new DomainError("invalid", "认知应用资源请求无效。");
  }
  const rest = url.pathname.slice(cognitiveAppAssetsPrefix.length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0) {
    throw new DomainError("invalid", "认知应用资源路径缺少子路径。");
  }
  const token = rest.slice(0, slashIndex);
  if (!TOKEN_PATTERN.test(token)) {
    throw new DomainError("invalid", "认知应用资源令牌无效。");
  }
  const assetPath = normalizeCognitiveAssetPath(rest.slice(slashIndex + 1));
  return { token, assetPath };
}

/** Bounded in-memory token broker for multi-asset cognitive apps.
 * Tokens bind one view CAS + live actor credential and re-check Platform CAS on every asset read. */
export class CognitiveAppAssetBroker {
  private readonly sessions = new Map<string, CognitiveAssetSession>();

  constructor(
    private readonly uiPackages: UiPackageService,
    private readonly now: () => number = Date.now,
  ) {}

  private prune() {
    const ts = this.now();
    for (const [token, entry] of this.sessions.entries()) {
      if (ts - entry.createdAt > ASSET_TOKEN_TTL_MS) {
        this.sessions.delete(token);
      }
    }
    while (this.sessions.size >= MAX_ASSET_TOKENS) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
  }

  issue(input: {
    actor?: PlatformActor;
    withActor?: <T>(
      work: (actor: PlatformActor) => Promise<T>,
    ) => Promise<T>;
    viewCas: CognitiveAssetSession["viewCas"];
    entryPath: string;
    proof: string;
    sandboxCapabilities?: readonly CognitiveAppUiSandboxCapability[];
    allowBlobs?: boolean;
  }): { readonly token: string; readonly assetBasePath: string; readonly assetEntryPath: string } {
    const withActor =
      input.withActor ??
      (input.actor
        ? (() => {
            const captured: PlatformActor = { credential: input.actor.credential };
            return <T,>(work: (actor: PlatformActor) => Promise<T>) =>
              work(captured);
          })()
        : undefined);
    if (!withActor) {
      throw new DomainError("invalid", "认知应用资源会话缺少身份提供方。");
    }
    this.prune();
    const entryPath = normalizeCognitiveAssetPath(input.entryPath);
    const token = randomBytes(32).toString("hex");
    const session: CognitiveAssetSession = {
      token,
      withActor,
      viewCas: { ...input.viewCas },
      entryPath,
      proof: input.proof,
      sandboxCapabilities: input.sandboxCapabilities
        ? [...input.sandboxCapabilities]
        : [],
      allowBlobs: Boolean(input.allowBlobs),
      createdAt: this.now(),
    };
    this.sessions.set(token, session);
    const assetBasePath = `${cognitiveAppAssetsPrefix}${token}/`;
    return {
      token,
      assetBasePath,
      assetEntryPath: `${assetBasePath}${entryPath}`,
    };
  }

  revokeForView(viewId: string): void {
    for (const [token, entry] of this.sessions.entries()) {
      if (entry.viewCas.viewId === viewId) {
        this.sessions.delete(token);
      }
    }
  }

  revokeAll(): void {
    this.sessions.clear();
  }

  async readAssetByToken(
    token: string,
    rawAssetPath: string,
    signal?: AbortSignal,
    options?: { readonly assetBaseUrl?: string; readonly frameAncestors?: string },
  ): Promise<CognitiveAssetResponse> {
    if (!TOKEN_PATTERN.test(token)) {
      throw new DomainError("invalid", "认知应用资源令牌无效。");
    }
    const session = this.sessions.get(token);
    if (!session || this.now() - session.createdAt > ASSET_TOKEN_TTL_MS) {
      if (session) this.sessions.delete(token);
      throw new DomainError("not_found", "认知应用资源会话已失效。");
    }
    const assetPath = normalizeCognitiveAssetPath(rawAssetPath);
    const expectedSuffix = `${cognitiveAppAssetsPrefix}${token}/`;
    const baseUrl =
      options?.assetBaseUrl ?? `http://127.0.0.1${expectedSuffix}`;
    if (
      !(
        baseUrl.startsWith("http://") ||
        baseUrl.startsWith("https://") ||
        baseUrl.startsWith("morphz://app/")
      ) ||
      !baseUrl.endsWith(expectedSuffix)
    ) {
      throw new DomainError("invalid", "认知应用资源基准地址无效。");
    }
    const asset = await session.withActor((liveActor) =>
      this.uiPackages.readCognitiveAsset(
        liveActor,
        session.viewCas,
        assetPath,
        signal,
      ),
    );
    const isEntry = assetPath === session.entryPath;
    const bytes = isEntry
      ? prependCognitiveDocumentBridge(asset.bytes, session.proof)
      : asset.bytes;
    const headers: Record<string, string> = {
      "Content-Type": asset.mime,
      "Content-Length": String(bytes.byteLength),
      "Access-Control-Allow-Origin": "null",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Cross-Origin-Resource-Policy": "cross-origin",
    };
    if (isEntry) {
      const blobOrigin = baseUrl.startsWith("morphz://app/")
        ? "morphz://app"
        : new URL(baseUrl).origin;
      const blobBaseUrl = session.allowBlobs
        ? `${blobOrigin}/api/cognitive-app-blobs/`
        : undefined;
      headers["Content-Security-Policy"] = buildCognitiveAssetCsp({
        assetBaseUrl: baseUrl,
        sandboxCapabilities: session.sandboxCapabilities,
        ...(blobBaseUrl ? { blobBaseUrl } : {}),
        frameAncestors: options?.frameAncestors,
      });
    }
    return { mime: asset.mime, bytes, headers };
  }
}
