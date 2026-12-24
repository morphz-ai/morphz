import {routineCallSchema} from "../../../packages/core/src/routine.js";
import {
  terminalChangeScopeSchema,
  type TerminalChange,
} from "../../../packages/core/src/terminal.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { readFile, stat } from "node:fs/promises";
import { resolve, relative, isAbsolute, extname } from "node:path";
import { z, ZodError } from "zod";
import { DomainError, localAccess } from "../../../packages/core/src/model.js";
import { etagMatches } from "../../../packages/core/src/etag.js";
import type { ConversationStream } from "../../../packages/core/src/live-conversation.js";
import type { WorkspaceChange } from "../../../packages/core/src/workspace-changes.js";
import type { ChannelLiveEvent } from "../../../packages/core/src/channels.js";
import type { MonitorLiveEvent } from "../../../packages/core/src/monitor.js";
import type { RuntimeStatusFrame } from "../../../packages/core/src/runtime-status-stream.js";
import { maxPdfBytes } from "../../../packages/core/src/pdf.js";
import { maxReadingFileBytes } from "../../../packages/core/src/reader.js";
import { maxSpeechSegmentBytes } from "../../../packages/core/src/audio.js";
import { maxMessageAttachmentBytes } from "../../../packages/core/src/message-attachment-policy.js";
import {
  appContentSecurityPolicy,
  appStaticContentSecurityPolicy,
  applicationViewPolicy,
  applicationViewPermissions,
  htmlPreviewDocument,
  htmlPreviewDocumentHeaders,
  htmlPreviewDocumentPath,
  messageAttachmentHeaders,
  resourceMime,
} from "../../../packages/core/src/resource-policy.js";
import {
  Application,
  applicationFailure,
  type ApplicationOptions,
  type SessionAuthContext,
} from "../../../packages/application/src/application.js";
import type { AuthenticatedApiToken } from "../../../packages/platform/src/store.js";
import type { OwnerTokenScope } from "../../../packages/core/src/collaborators.js";
import type { WorkspaceStore } from "../../../packages/application/src/store.js";
import type { AgentTools } from "../../../packages/application/src/agent-tools.js";
import { hostToolValidationFailure } from "../../../packages/application/src/host-tool-validation.js";
import {
  appPrivateStoreApplicationRoutes,
  cognitiveAppApplicationRoutes,
  cognitiveAppSdkApplicationRoutes,
  sharingApplicationRoutes,
} from "../../../packages/core/src/application-api.js";
import { cognitiveAppViewApplicationRoutes } from "../../../packages/core/src/cognitive-app-view-methods.js";
import { parseCognitiveAppViewResponse } from "../../../packages/core/src/cognitive-app-view-api.js";
import {
  parseCognitiveAppViewResourceURL,
  cognitiveAppViewHtmlResource,
} from "../../../packages/core/src/cognitive-app-view-resource.js";
import { parseCognitiveAppDocumentResourceURL } from "../../../packages/core/src/cognitive-app-document-resource.js";
import { cognitiveDocumentBootstrapPolicy } from "../../../packages/application/src/cognitive-document-bootstrap.js";
import {
  cognitiveAppAssetsPrefix,
  parseCognitiveAppAssetURL,
} from "../../../packages/application/src/cognitive-app-asset-broker.js";
import {
  cognitiveAppBlobsPrefix,
  parseCognitiveAppBlobURL,
} from "../../../packages/application/src/cognitive-app-blob-service.js";
import { BrowserTabViewers, browserEdgeProxyPath, pipeBrowserEdge } from "./browser-edge.js";
import { mountTabSocket, tabOwner } from "./browser-view-socket.js";
import { SessionFileDownloads, sendSessionFile } from "./session-file-downloads.js";

async function body(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit)
      throw new DomainError("invalid", "请求内容超过大小限制。");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const jsonBody = async (req: IncomingMessage, limit: number) =>
  JSON.parse((await body(req, limit)).toString()) as unknown;
// Domain ingress must not silently replace invalid UTF-8. Other legacy body
// readers intentionally retain their existing semantics.
async function cognitiveJsonBody(req: IncomingMessage, limit: number) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      await body(req, limit),
    );
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("invalid", "请求格式无效。");
  }
  return JSON.parse(text) as unknown;
}
const requestByResponse = new WeakMap<ServerResponse, IncomingMessage>();

function isCompressibleMime(mime: string | undefined): boolean {
  if (!mime) return false;
  const base = mime.split(";")[0]!.trim().toLowerCase();
  return (
    base === "application/json" ||
    base === "text/html" ||
    base === "text/css" ||
    base === "text/javascript" ||
    base === "application/javascript" ||
    base === "application/wasm" ||
    base === "image/svg+xml" ||
    base === "text/plain"
  );
}

function sendBody(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  payload: string | Buffer,
) {
  const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const contentType = headers["Content-Type"];
  const compressible = isCompressibleMime(contentType);
  const outHeaders: Record<string, string> = { ...headers };
  if (compressible && !outHeaders.Vary) outHeaders.Vary = "Accept-Encoding";
  let finalBuf = buf;
  if (
    compressible &&
    req &&
    req.method !== "HEAD" &&
    status !== 304 &&
    status !== 206 &&
    buf.byteLength >= 1024 &&
    !outHeaders["Content-Encoding"]
  ) {
    const rawAe = req.headers["accept-encoding"];
    const ae = Array.isArray(rawAe) ? rawAe.join(",") : (rawAe ?? "");
    if (/\bbr\b/i.test(ae)) {
      finalBuf = brotliCompressSync(buf, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      });
      outHeaders["Content-Encoding"] = "br";
    } else if (/\bgzip\b/i.test(ae)) {
      finalBuf = gzipSync(buf, { level: 6 });
      outHeaders["Content-Encoding"] = "gzip";
    }
  }
  if (!outHeaders["Content-Length"] && req?.method !== "HEAD") {
    outHeaders["Content-Length"] = String(finalBuf.byteLength);
  } else if (req?.method === "HEAD" && !outHeaders["Content-Length"]) {
    outHeaders["Content-Length"] = String(buf.byteLength);
  }
  res.writeHead(status, outHeaders);
  res.end(req?.method === "HEAD" ? undefined : finalBuf);
}

function json(res: ServerResponse, status: number, value: unknown) {
  sendBody(
    requestByResponse.get(res),
    res,
    status,
    { "Content-Type": "application/json; charset=utf-8" },
    JSON.stringify(value),
  );
}
function executionScope(url: URL) {
  if (url.searchParams.has("runtime")) {
    const unexpected = [...url.searchParams.keys()].some(
      (key) =>
        !["runtime", "threadId", "artifactId", "jobId", "jobCursor"].includes(
          key,
        ),
    );
    if (unexpected) throw new DomainError("invalid", "执行读取范围无效。");
    let runtime: unknown;
    try {
      runtime = JSON.parse(url.searchParams.get("runtime")!);
    } catch {
      throw new DomainError("invalid", "执行读取范围无效。");
    }
    return {
      runtime,
      threadId: url.searchParams.get("threadId"),
      ...(url.searchParams.has("jobCursor")
        ? { jobCursor: url.searchParams.get("jobCursor") }
        : {}),
      artifactId: url.searchParams.get("artifactId") || null,
    };
  }
  return {
    projectId: url.searchParams.get("projectId"),
    artifactId: url.searchParams.get("artifactId") || null,
    ...Object.fromEntries(
      ["conversationId", "inputId", "threadId", "jobCursor"].flatMap((key) =>
        url.searchParams.get(key) ? [[key, url.searchParams.get(key)]] : [],
      ),
    ),
    ...(url.searchParams.get("taskRun") === "true" ? { taskRun: true } : {}),
  };
}
function speechScope(req: IncomingMessage) {
  return {
    projectId: req.headers["x-project-id"],
    ...(req.headers["x-artifact-id"]
      ? {
          artifactId: req.headers["x-artifact-id"],
          revision: Number(req.headers["x-artifact-revision"]),
        }
      : {}),
  };
}
function parseBridgeMetaHeaders(req: IncomingMessage): {
  instanceId?: string;
  startedAtMs?: number;
} {
  const rawInstance = req.headers["x-morphz-bridge-instance"];
  const instanceStr = Array.isArray(rawInstance) ? rawInstance[0] : rawInstance;
  const trimmedInstance =
    typeof instanceStr === "string" && instanceStr.trim()
      ? instanceStr.trim().slice(0, 128)
      : undefined;
  const rawStartedAt = req.headers["x-morphz-bridge-started-at"];
  const startedAtStr = Array.isArray(rawStartedAt)
    ? rawStartedAt[0]
    : rawStartedAt;
  const parsedStartedAt =
    typeof startedAtStr === "string" && startedAtStr.trim()
      ? Number(startedAtStr.trim())
      : NaN;
  const startedAtMs =
    Number.isSafeInteger(parsedStartedAt) && parsedStartedAt > 0
      ? parsedStartedAt
      : undefined;
  return {
    ...(trimmedInstance ? { instanceId: trimmedInstance } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  };
}

function platformQuery(url: URL, allowed: readonly string[]) {
  for (const key of url.searchParams.keys())
    if (!allowed.includes(key))
      throw new DomainError("invalid", "Platform 查询参数无效。");
  const value = (key: string) => url.searchParams.get(key) ?? undefined;
  const number = (key: string) =>
    url.searchParams.has(key) ? Number(value(key)) : undefined;
  const boolean = (key: string) => {
    const raw = value(key);
    if (raw === undefined) return undefined;
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new DomainError("invalid", "Platform 布尔查询参数无效。");
  };
  return { value, number, boolean };
}
function platformArrayQuery(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw new DomainError("invalid", "Platform 列表筛选参数无效。");
  }
}

function credentialMatches(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function parseBearerToken(
  header: string | string[] | undefined,
): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match?.[1] ?? null;
}

function hasScope(
  auth: AuthenticatedApiToken,
  scope: OwnerTokenScope,
): boolean {
  return auth.scopes.includes(scope);
}

function authorizeBearerRoute(
  method: string,
  pathname: string,
  auth: AuthenticatedApiToken,
): void {
  const requireAnyScope = (...scopes: OwnerTokenScope[]) => {
    if (!scopes.some((scope) => hasScope(auth, scope))) {
      throw new DomainError(
        "forbidden",
        `API 令牌缺少 ${scopes.join(" 或 ")} 权限。`,
      );
    }
  };
  const requireScope = (scope: OwnerTokenScope) => {
    if (!hasScope(auth, scope))
      throw new DomainError("forbidden", `API 令牌缺少 ${scope} 权限。`);
  };
  const requireOwnerScope = (scope: OwnerTokenScope) => {
    if (auth.collaborator)
      throw new DomainError("forbidden", "外部协作者无权执行此主人控制操作。");
    requireScope(scope);
  };

  if (method === "GET") {
    if (
      pathname === "/api/health" ||
      pathname === "/api/platform/whoami" ||
      pathname === "/api/platform/bootstrap" ||
      pathname === "/api/profile" ||
      pathname === "/api/profile/avatar"
    )
      return;
    if (
      pathname === "/api/platform/workspace/stream" ||
      pathname === "/api/platform/runtime/stream"
    ) {
      requireAnyScope("projects:read", "chat:read");
      return;
    }
    if (pathname === "/api/notifications") {
      requireScope("chat:read");
      return;
    }
    if (
      pathname === "/api/session-permissions" ||
      pathname === "/api/platform/runtime-navigation" ||
      pathname === "/api/platform/runtime-snapshot" ||
      pathname === "/api/executions"
    ) {
      requireScope("chat:read");
      return;
    }
    if (pathname === "/api/platform/collaborators/bridge/poll") {
      if (!auth.collaborator) requireOwnerScope("collaborators:admin");
      return;
    }
    if (
      pathname === "/api/platform/collaborators" ||
      pathname === "/api/platform/collaborators/invocations" ||
      /^\/api\/platform\/collaborators\/[a-zA-Z0-9_-]+\/(invocations|bridge-status|sessions)$/.test(
        pathname,
      )
    ) {
      requireOwnerScope("collaborators:admin");
      return;
    }
    if (pathname === "/api/platform/api-tokens") {
      requireOwnerScope("tokens:admin");
      return;
    }
    if (
      pathname === "/api/platform/projects" ||
      /^\/api\/platform\/projects\/[a-zA-Z0-9_-]+$/.test(pathname) ||
      /^\/api\/platform\/projects\/[a-zA-Z0-9_-]+\/(overview|understanding)$/.test(
        pathname,
      )
    ) {
      requireScope("projects:read");
      return;
    }
    if (pathname === "/api/platform/routines") {
      if (auth.collaborator) {
        throw new DomainError("forbidden", "外部协作者无权访问此日常安排。");
      }
      requireAnyScope("tasks:read", "chat:read");
      return;
    }
    if (
      pathname === "/api/platform/tasks" ||
      pathname === "/api/platform/tasks/counts" ||
      pathname === "/api/platform/tasks/order" ||
      /^\/api\/platform\/projects\/[a-zA-Z0-9_-]+\/task-order$/.test(
        pathname,
      ) ||
      /^\/api\/platform\/tasks\/[a-zA-Z0-9_-]+$/.test(pathname) ||
      /^\/api\/platform\/tasks\/[a-zA-Z0-9_-]+\/(version|versions|responses)$/.test(
        pathname,
      )
    ) {
      requireScope("tasks:read");
      return;
    }
    if (
      pathname === "/api/platform/content" ||
      pathname === "/api/platform/content/counts" ||
      pathname === "/api/platform/content/tags" ||
      pathname === "/api/platform/content/resolve" ||
      /^\/api\/platform\/content\/[a-zA-Z0-9_-]+$/.test(pathname) ||
      /^\/api\/platform\/objects\/[a-zA-Z0-9_-]+$/.test(pathname) ||
      /^\/api\/platform\/objects\/[a-zA-Z0-9_-]+\/versions$/.test(pathname) ||
      /^\/api\/platform\/documents\/[a-zA-Z0-9_-]+$/.test(pathname) ||
      /^\/api\/platform\/work\/[a-zA-Z0-9_-]+\/relations$/.test(pathname)
    ) {
      requireScope("docs:read");
      return;
    }
    if (
      pathname === "/api/platform/conversations/navigation" ||
      /^\/api\/platform\/projects\/[a-zA-Z0-9_-]+\/conversations$/.test(
        pathname,
      ) ||
      /^\/api\/platform\/projects\/[a-zA-Z0-9_-]+\/conversations\/[a-zA-Z0-9_-]+\/(history|stream|search)$/.test(
        pathname,
      )
    ) {
      requireScope("chat:read");
      return;
    }
    throw new DomainError("forbidden", "该 API 令牌无权访问此接口。");
  }

  if (method === "POST") {
    if (
      pathname === "/api/platform/collaborators/bridge/sessions" ||
      /^\/api\/platform\/collaborators\/bridge\/invocations\/[a-zA-Z0-9_-]+\/report$/.test(
        pathname,
      )
    ) {
      if (!auth.collaborator) requireOwnerScope("collaborators:admin");
      return;
    }
    if (
      pathname === "/api/platform/collaborators" ||
      /^\/api\/platform\/collaborators\/[a-zA-Z0-9_-]+\/(update|revoke|invoke)$/.test(
        pathname,
      ) ||
      /^\/api\/platform\/collaborators\/invocations\/[a-zA-Z0-9_-]+\/cancel$/.test(
        pathname,
      )
    ) {
      requireOwnerScope("collaborators:admin");
      return;
    }
    if (
      pathname === "/api/platform/api-tokens" ||
      /^\/api\/platform\/api-tokens\/[a-zA-Z0-9_-]+\/revoke$/.test(pathname)
    ) {
      requireOwnerScope("tokens:admin");
      return;
    }
    if (
      pathname === "/api/platform/tasks" ||
      pathname === "/api/platform/tasks/revise"
    ) {
      requireScope("tasks:write");
      return;
    }
    if (pathname === "/api/platform/tasks/comment") {
      requireScope("tasks:comment");
      return;
    }
    if (pathname === "/api/platform/tasks/deliver") {
      requireScope("tasks:deliver");
      return;
    }
    if (
      pathname === "/api/platform/tasks/review" ||
      pathname === "/api/platform/tasks/complete" ||
      pathname === "/api/platform/tasks/respond" ||
      pathname === "/api/platform/tasks/run-request" ||
      pathname === "/api/platform/tasks/reorder" ||
      pathname === "/api/platform/tasks/reorder-selection"
    ) {
      requireOwnerScope("tasks:admin");
      return;
    }
    if (
      pathname === "/api/platform/projects" ||
      pathname === "/api/platform/projects/rename" ||
      pathname === "/api/platform/projects/update" ||
      pathname === "/api/platform/projects/state" ||
      pathname === "/api/executions/control" ||
      pathname === "/api/platform/routines" ||
      pathname === "/api/schedules/control"
    ) {
      requireOwnerScope("tasks:admin");
      return;
    }
    if (pathname === "/api/platform/cognitive-apps/list") {
      requireScope("projects:read");
      return;
    }
    if (
      pathname === "/api/platform/documents" ||
      pathname === "/api/platform/documents/revise" ||
      pathname === "/api/platform/documents/import" ||
      pathname === "/api/platform/objects/rename" ||
      pathname === "/api/platform/objects/annotate" ||
      pathname === "/api/platform/work/relations" ||
      pathname === "/api/platform/work/relations/update" ||
      pathname === "/api/platform/work/relations/unlink"
    ) {
      requireScope("docs:write");
      return;
    }
    if (pathname === "/api/notifications") {
      requireScope("chat:read");
      return;
    }
    if (
      pathname === "/api/session-permissions/update" ||
      pathname === "/api/session-execution-target/rename"
    ) {
      requireOwnerScope("chat:send");
      return;
    }
    if (
      pathname === "/api/platform/messages" ||
      pathname === "/api/platform/spaces/ensure" ||
      pathname === "/api/attachments" ||
      /^\/api\/inputs\/[a-zA-Z0-9_-]+\/cancel$/.test(pathname)
    ) {
      requireScope("chat:send");
      return;
    }
    if (
      pathname === "/api/profile" ||
      pathname === "/api/profile/avatar" ||
      pathname === "/api/profile/avatar/clear"
    ) {
      requireOwnerScope("chat:send");
      return;
    }
    throw new DomainError("forbidden", "该 API 令牌无权访问此接口。");
  }

  throw new DomainError("forbidden", "该 API 令牌不支持此请求方法。");
}

function authorizeCollaboratorWebRoute(
  method: string,
  pathname: string,
  auth: AuthenticatedApiToken,
): void {
  const requireAnyScope = (...scopes: OwnerTokenScope[]) => {
    if (!scopes.some((scope) => hasScope(auth, scope))) {
      throw new DomainError(
        "forbidden",
        `API 令牌缺少 ${scopes.join(" 或 ")} 权限。`,
      );
    }
  };
  const requireScope = (scope: OwnerTokenScope) => {
    if (!hasScope(auth, scope))
      throw new DomainError("forbidden", `API 令牌缺少 ${scope} 权限。`);
  };

  if (method === "GET") {
    if (
      pathname === "/api/platform/workspace/stream" ||
      pathname === "/api/platform/runtime/stream" ||
      pathname === "/api/platform/runtime-snapshot" ||
      pathname === "/api/platform/runtime-navigation"
    ) {
      requireAnyScope("projects:read", "chat:read");
      return;
    }
    if (
      pathname === "/api/platform/apps" ||
      pathname === "/api/platform/app-views" ||
      pathname === "/api/composer-preferences" ||
      pathname === "/api/profile/avatar" ||
      pathname === "/api/speech/status"
    ) {
      return;
    }
    if (
      pathname === "/api/platform/content/deliveries" ||
      pathname === "/api/platform/content/graph" ||
      pathname === "/api/platform/content/storage-candidates" ||
      pathname === "/api/reader/original" ||
      pathname === "/api/reader/marks"
    ) {
      requireScope("docs:read");
      return;
    }
    if (/^\/api\/(assets|attachments)\/[a-f0-9]{64}$/.test(pathname)) {
      requireAnyScope("chat:read", "docs:read");
      return;
    }
  }

  if (method === "POST") {
    if (
      pathname === "/api/composer-preferences" ||
      pathname === "/api/identity/logout"
    ) {
      return;
    }
  }

  authorizeBearerRoute(method, pathname, auth);
}

function isJsonContentType(header: string | undefined): boolean {
  return header?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** Web-only HTTP adapter. Business operations live in the shared package. */
export function createAppServer(
  store: WorkspaceStore,
  options: ApplicationOptions & {
    port: number;
    webRoot: string;
    application?: Application;
    bearerOnly?: boolean;
    devOrigin?: string;
    publicOrigin?: string;
    agentTools?: AgentTools;
    cloudProxyAuth?: {
      token: string;
      internalHosts?: string[];
    };
    localWebProxyAuth?: {
      token: string;
    };
  },
) {
  let closing = false;
  const application = options.application ?? new Application(store, options);
  const token = randomBytes(32).toString("hex");
  const allowCloudOwnerSessionSettings = Boolean(
    options.allowCloudOwnerModelSettings && options.cloudProxyAuth,
  );
  const cloudProxyCsrf = options.cloudProxyAuth
    ? createHash("sha256")
        .update(`${options.cloudProxyAuth.token}:csrf`)
        .digest("hex")
    : undefined;
  if (options.cloudProxyAuth && options.identity)
    throw new Error("云代理鉴权与团队成员身份不能同时启用。");
  if (
    options.localWebProxyAuth &&
    (options.bearerOnly || options.cloudProxyAuth)
  )
    throw new Error("本地 Web 代理鉴权不能与 bearerOnly 或云代理同时启用。");
  if (options.publicOrigin) {
    const publicURL = new URL(options.publicOrigin);
    if (
      publicURL.protocol !== "https:" ||
      publicURL.origin !== options.publicOrigin
    )
      throw new Error("公开 Web 地址必须是明确的 HTTPS origin。");
    if (!options.identity && !options.cloudProxyAuth)
      throw new Error("公开 Web 服务必须启用身份认证。");
  }
  const origins = new Set([
    `http://127.0.0.1:${options.port}`,
    `http://localhost:${options.port}`,
    ...(options.devOrigin ? [options.devOrigin] : []),
    ...(options.publicOrigin ? [options.publicOrigin] : []),
  ]);
  const hosts = new Set([
    ...[...origins].map((origin) => new URL(origin).host),
    ...(options.cloudProxyAuth?.internalHosts ?? []),
  ]);
  const streams = new Set<() => void>();
  const browserViewers = new BrowserTabViewers();
  const localTabSocket =
    !options.bearerOnly &&
    !options.cloudProxyAuth &&
    !options.localWebProxyAuth &&
    !options.publicOrigin;
  const downloads = new SessionFileDownloads();
  const server = createServer(async (req, res) => {
    requestByResponse.set(res, req);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", appContentSecurityPolicy);
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    try {
      if (!req.headers.host || !hosts.has(req.headers.host)) {
        json(res, 403, { message: "不接受这个 Host。" });
        return;
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const isCognitiveAppAssetRequest =
        !options.bearerOnly &&
        (req.method === "GET" || req.method === "HEAD") &&
        url.pathname.startsWith(cognitiveAppAssetsPrefix);
      const isCognitiveAppBlobRequest =
        !options.bearerOnly &&
        ["GET", "HEAD", "PUT", "OPTIONS"].includes(req.method ?? "") &&
        url.pathname.startsWith(cognitiveAppBlobsPrefix);
      const isOpaqueIframeResource =
        isCognitiveAppAssetRequest || isCognitiveAppBlobRequest;
      const isCloudCrossSiteNavigation =
        Boolean(options.cloudProxyAuth) &&
        !url.pathname.startsWith("/api/") &&
        (req.method === "GET" || req.method === "HEAD") &&
        (req.headers["sec-fetch-mode"] === "navigate" ||
          req.headers["sec-fetch-dest"] === "document");
      // The paired MV3 action navigates from chrome-extension:// to this
      // static, credential-free shell. Keep the API's same-origin checks.
      const isBrowserConnectorNavigation =
        req.method === "GET" &&
        (url.pathname === "/browser-connector.html" ||
          url.pathname === "/app/browser-connector.html") &&
        !url.search &&
        req.headers["sec-fetch-mode"] === "navigate" &&
        req.headers["sec-fetch-dest"] === "document";
      if (
        (req.headers.origin &&
          !origins.has(req.headers.origin) &&
          !(isOpaqueIframeResource && req.headers.origin === "null")) ||
        (req.headers["sec-fetch-site"] === "cross-site" &&
          !isCloudCrossSiteNavigation &&
          !isBrowserConnectorNavigation &&
          !isOpaqueIframeResource)
      ) {
        json(res, 403, { message: "不接受跨站请求。" });
        return;
      }
      if (options.bearerOnly) {
        if (req.headers.origin || req.headers["sec-fetch-site"]) {
          json(res, 403, { message: "本地 API 网关不接受浏览器来源请求。" });
          return;
        }
        if (!url.pathname.startsWith("/api/")) {
          json(res, 404, { message: "接口不存在。" });
          return;
        }
      }
      if (
        options.cloudProxyAuth &&
        !["/api/health", "/api/host-tools/call"].includes(url.pathname)
      ) {
        const provided = req.headers["x-morphz-cloud-proxy-token"];
        const headerValue = Array.isArray(provided) ? provided[0] : provided;
        if (!credentialMatches(headerValue, options.cloudProxyAuth.token)) {
          json(res, 401, {
            code: "authentication_required",
            message: "请登录后继续操作。",
          });
          return;
        }
      }
      if (options.localWebProxyAuth) {
        const provided = req.headers["x-morphz-local-web-proxy-token"];
        const headerValue = Array.isArray(provided) ? provided[0] : provided;
        if (!credentialMatches(headerValue, options.localWebProxyAuth.token)) {
          json(res, 403, {
            code: "forbidden",
            message: "仅允许桌面端本地 Web 代理访问。",
          });
          return;
        }
        if (req.headers.authorization) {
          json(res, 403, {
            code: "forbidden",
            message: "本地 Web 代理不接受 Authorization 请求头。",
          });
          return;
        }
      }
      if (
        url.pathname === htmlPreviewDocumentPath &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        sendBody(
          req,
          res,
          200,
          {
            ...htmlPreviewDocumentHeaders,
            "Content-Type": "text/html; charset=utf-8",
          },
          Buffer.from(htmlPreviewDocument),
        );
        return;
      }
      if (url.pathname.startsWith(cognitiveAppBlobsPrefix)) {
        if (req.method === "OPTIONS") {
          res.removeHeader("Content-Security-Policy");
          res.writeHead(204, {
            "Access-Control-Allow-Origin": "null",
            "Access-Control-Allow-Methods": "GET, HEAD, PUT, OPTIONS",
            "Access-Control-Allow-Headers": "Range, Content-Type",
            "Access-Control-Max-Age": "600",
          });
          res.end();
          return;
        }
        let cognitiveBlob;
        try {
          cognitiveBlob = parseCognitiveAppBlobURL(url);
        } catch {
          throw new DomainError("invalid", "二进制对象请求无效。");
        }
        if (!cognitiveBlob) {
          json(res, 404, { message: "二进制对象不存在。", code: "not_found" });
          return;
        }
        const controller = new AbortController();
        const abort = () => {
          if (!res.writableEnded) controller.abort();
        };
        req.on("aborted", abort);
        res.on("close", abort);
        try {
          if (req.aborted || res.destroyed) controller.abort();
          if (cognitiveBlob.kind === "upload") {
            if (req.method !== "PUT") {
              res.writeHead(405, {
                "Content-Type": "application/json; charset=utf-8",
                "Access-Control-Allow-Origin": "null",
              });
              res.end(
                JSON.stringify({ message: "上传接口只支持 PUT。", code: "invalid" }),
              );
              return;
            }
            const record = await application.completeCognitiveAppBlobUpload(
              cognitiveBlob.token,
              req,
              typeof req.headers["content-type"] === "string"
                ? req.headers["content-type"]
                : undefined,
              controller.signal,
            );
            res.removeHeader("Content-Security-Policy");
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Access-Control-Allow-Origin": "null",
              "Cache-Control": "no-store",
            });
            res.end(JSON.stringify(record));
            return;
          }
          if (!["GET", "HEAD"].includes(req.method ?? "")) {
            res.writeHead(405, {
              "Content-Type": "application/json; charset=utf-8",
              "Access-Control-Allow-Origin": "null",
            });
            res.end(
              JSON.stringify({ message: "二进制读取只支持 GET/HEAD。", code: "invalid" }),
            );
            return;
          }
          const reader = await application.openCognitiveAppBlobReader(
            cognitiveBlob.token,
            controller.signal,
          );
          const { metadata } = reader;
          const etag = `"${metadata.sha256}"`;
          const range = req.headers.range;
          res.removeHeader("Content-Security-Policy");
          if (!range && etagMatches(req.headers["if-none-match"], etag)) {
            res.writeHead(304, {
              ETag: etag,
              "Cache-Control": "private, no-cache",
              "Access-Control-Allow-Origin": "null",
              "Access-Control-Expose-Headers":
                "Content-Range, Accept-Ranges, Content-Length, ETag",
              "Cross-Origin-Resource-Policy": "cross-origin",
            });
            res.end();
            return;
          }
          const size = metadata.byteLength;
          const match =
            range === undefined ? null : /^bytes=(\d+)-(\d*)$/.exec(range);
          if (
            range !== undefined &&
            (!match ||
              Number(match[1]) >= size ||
              (match[2] !== "" && Number(match[2]) < Number(match[1])))
          ) {
            res.writeHead(416, {
              "Content-Range": `bytes */${size}`,
              "Access-Control-Allow-Origin": "null",
              "Access-Control-Expose-Headers":
                "Content-Range, Accept-Ranges, Content-Length, ETag",
              "Cross-Origin-Resource-Policy": "cross-origin",
            });
            res.end();
            return;
          }
          const start = match ? Number(match[1]) : 0;
          const end =
            match && match[2] !== ""
              ? Math.min(Number(match[2]) + 1, size)
              : size;
          res.writeHead(match ? 206 : 200, {
            "Content-Type": metadata.mimeType,
            "Content-Length": String(end - start),
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, no-cache",
            ETag: etag,
            "Access-Control-Allow-Origin": "null",
            "Access-Control-Expose-Headers":
              "Content-Range, Accept-Ranges, Content-Length, ETag",
            "Cross-Origin-Resource-Policy": "cross-origin",
            ...(match
              ? { "Content-Range": `bytes ${start}-${end - 1}/${size}` }
              : {}),
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          for (
            let offset = start;
            offset < end && !res.destroyed;
            offset += 1024 * 1024
          ) {
            const bytes = await reader.readChunk(
              offset,
              Math.min(offset + 1024 * 1024, end),
            );
            if (!res.write(bytes)) {
              await new Promise<void>((resolve, reject) => {
                const done = () => {
                  res.off("drain", drained);
                  res.off("close", closed);
                };
                const drained = () => {
                  done();
                  resolve();
                };
                const closed = () => {
                  done();
                  reject(new Error("closed"));
                };
                res.once("drain", drained);
                res.once("close", closed);
              });
            }
          }
          res.end();
          return;
        } finally {
          req.off("aborted", abort);
          res.off("close", abort);
        }
      }
      if (url.pathname.startsWith(cognitiveAppAssetsPrefix)) {
        if (!["GET", "HEAD"].includes(req.method ?? "")) {
          json(res, 405, { message: "认知应用资源只支持读取。", code: "invalid" });
          return;
        }
        let cognitiveAsset;
        try {
          cognitiveAsset = parseCognitiveAppAssetURL(url);
        } catch {
          throw new DomainError("invalid", "认知应用资源请求无效。");
        }
        if (cognitiveAsset) {
          const controller = new AbortController();
          const abort = () => {
            if (!res.writableEnded) controller.abort();
          };
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            if (req.aborted || res.destroyed) controller.abort();
            const assetOrigin = options.publicOrigin
              ? new URL(options.publicOrigin).origin
              : url.origin;
            const assetBaseUrl = `${assetOrigin}${cognitiveAppAssetsPrefix}${cognitiveAsset.token}/`;
            const resource = await application.readCognitiveAppAsset(
              cognitiveAsset.token,
              cognitiveAsset.assetPath,
              controller.signal,
              { assetBaseUrl },
            );
            if (controller.signal.aborted || req.aborted || res.destroyed) return;
            if (!resource.headers["Content-Security-Policy"]) {
              res.removeHeader("Content-Security-Policy");
            }
            res.writeHead(200, resource.headers);
            res.end(req.method === "HEAD" ? undefined : resource.bytes);
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
          return;
        }
      }
      if (req.method === "POST" && url.pathname === "/api/identity/login") {
        if (
          !options.identity ||
          !req.headers.origin ||
          !origins.has(req.headers.origin) ||
          req.headers["content-type"] !== "application/json"
        )
          throw new DomainError("forbidden", "连接请求无效。");
        const data = z
          .object({ token: z.string().max(128) })
          .strict()
          .parse(await jsonBody(req, 1024));
        const secret = await options.identity.login(
          data.token,
          req.socket.remoteAddress ?? "unknown",
        );
        res.setHeader("Set-Cookie", [
          `${options.identity.cookieName}=${secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${options.publicOrigin ? "; Secure" : ""}`,
          `${options.identity.legacyCookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${options.publicOrigin ? "; Secure" : ""}`,
        ]);
        json(res, 200, { connected: true });
        return;
      }
      const needsSharedAuth =
        url.pathname.startsWith("/api/") &&
        !["/api/health", "/api/host-tools/call"].includes(url.pathname);
      const bearerToken = parseBearerToken(req.headers.authorization);
      if (bearerToken && (req.headers.origin || req.headers["sec-fetch-site"])) {
        json(res, 403, {
          code: "forbidden",
          message: "API Token 仅限非浏览器客户端使用。",
        });
        return;
      }
      const bearerAuth =
        bearerToken && url.pathname !== "/api/host-tools/call"
          ? await application.authenticateApiToken(bearerToken)
          : null;
      if (bearerToken && url.pathname !== "/api/host-tools/call") {
        if (!bearerAuth) {
          json(res, 401, {
            code: "authentication_required",
            message: "API 令牌无效、已过期或已吊销。",
          });
          return;
        }
        authorizeBearerRoute(req.method ?? "GET", url.pathname, bearerAuth);
      } else if (options.bearerOnly && needsSharedAuth) {
        json(res, 401, {
          code: "authentication_required",
          message: "请提供有效的 Bearer 令牌。",
        });
        return;
      }
      let localWebAuth: AuthenticatedApiToken | null = null;
      let localWebCsrf: string | undefined;
      if (options.localWebProxyAuth && needsSharedAuth) {
        const rawLocalWebToken = req.headers["x-morphz-local-web-token"];
        const localWebToken = Array.isArray(rawLocalWebToken)
          ? rawLocalWebToken[0]
          : rawLocalWebToken;
        if (!localWebToken || !localWebToken.trim()) {
          json(res, 401, {
            code: "local_web_pairing_required",
            message:
              "请在电脑端 Morphz 的「设置 → 设备 → 连接手机」生成浏览器二维码并扫码登录。",
          });
          return;
        }
        localWebAuth = await application.authenticateApiToken(
          localWebToken.trim(),
        );
        if (!localWebAuth) {
          json(res, 401, {
            code: "local_web_pairing_required",
            message: "此浏览器会话已失效或已被吊销，请重新扫码连接。",
          });
          return;
        }
        if (localWebAuth.collaborator) {
          authorizeCollaboratorWebRoute(
            req.method ?? "GET",
            url.pathname,
            localWebAuth,
          );
        }
        localWebCsrf = createHash("sha256")
          .update(
            `${options.localWebProxyAuth.token}:${localWebAuth.tokenId}:csrf`,
          )
          .digest("hex");
      }
      const authentication =
        needsSharedAuth && !bearerAuth && !options.localWebProxyAuth
          ? await options.identity?.authenticateShared(req.headers.cookie)
          : undefined;
      let access = authentication?.access ?? localAccess;
      let authContext: SessionAuthContext | undefined;
      const tokenAuth = bearerAuth ?? localWebAuth;
      if (tokenAuth) {
        if (tokenAuth.collaborator) {
          access = {
            principalId: tokenAuth.collaborator.principalId,
            actantId: tokenAuth.collaborator.actantId,
          };
        } else if (options.identity) {
          const ownerIdentity = options.identity.resolveHumanPrincipal(
            tokenAuth.ownerPrincipalId,
          );
          if (!ownerIdentity) {
            json(res, 401, {
              code: "authentication_required",
              message: "令牌所属主人身份不可用。",
            });
            return;
          }
          access = {
            principalId: ownerIdentity.principalId,
            actantId: ownerIdentity.actantId,
          };
        } else {
          if (tokenAuth.ownerPrincipalId !== localAccess.principalId) {
            json(res, 401, {
              code: "authentication_required",
              message: "令牌所属主体与当前单用户工作区不匹配。",
            });
            return;
          }
          access = localAccess;
        }
        authContext = {
          authMode: bearerAuth ? "bearer" : "session",
          ...(tokenAuth.collaborator
            ? { collaborator: tokenAuth.collaborator }
            : {}),
          scopes: tokenAuth.scopes,
          tokenId: tokenAuth.tokenId,
          tokenPrefix: tokenAuth.tokenPrefix,
        };
      }
      const requestToken =
        localWebCsrf ?? cloudProxyCsrf ?? authentication?.csrf ?? token;
      if (
        options.identity &&
        !authentication &&
        !tokenAuth &&
        needsSharedAuth
      ) {
        json(res, 401, {
          code: "authentication_required",
          message: "请登录后继续操作。",
        });
        return;
      }
      const assertIdentity = () => {
        if (tokenAuth) return;
        if (
          options.identity &&
          !options.identity.authenticate(req.headers.cookie)
        )
          throw new DomainError("forbidden", "身份已失效，操作未执行。");
      };
      const allowLocalOwnerBearerSessionSettings = Boolean(
        options.bearerOnly && bearerAuth && !bearerAuth.collaborator,
      );
      const allowSessionPolicyWrite =
        allowCloudOwnerSessionSettings || allowLocalOwnerBearerSessionSettings;
      const business = application.session(access, assertIdentity, authContext);
      const browserOwner = () => tabOwner(authentication, requestToken);
      if (url.pathname.startsWith("/api/platform/browser-edge/")) {
        if (
          !applicationTokenMatches(req.headers, requestToken) ||
          (req.method !== "GET" &&
            (!req.headers.origin || !origins.has(req.headers.origin)))
        ) {
          throw new DomainError(
            "forbidden",
            "请求验证已失效，请重新连接后再试。",
          );
        }
        if (
          req.method === "POST" &&
          url.pathname === "/api/platform/browser-edge/bind"
        ) {
          json(
            res,
            200,
            await business.bindBrowserEdge(await jsonBody(req, 2048)),
          );
          return;
        }
        const path = browserEdgeProxyPath(url, req.method);
        const activeRuntime = options.runtime ?? application.options.runtime;
        if (!path || !activeRuntime) {
          json(res, 404, { message: "浏览器执行节点不可用。" });
          return;
        }
        if (localTabSocket && path.endsWith("/heartbeat") &&
            req.headers["x-morphz-tab-viewer"] === "1")
          res.setHeader("x-morphz-tab-duplex", "1");
        await pipeBrowserEdge(
          req,
          res,
          (init) => activeRuntime.forwardBrowserEdge(path, init),
          assertIdentity,
          streams,
          browserViewers,
          browserOwner(),
          url,
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/host-tools/call") {
        if (
          req.headers.origin ||
          req.headers["sec-fetch-site"] ||
          !options.agentTools?.authenticate(req.headers.authorization)
        ) {
          json(res, 403, { code: "forbidden", message: "Host 工具认证失败。" });
          return;
        }
        if (req.headers["content-type"] !== "application/json") {
          json(res, 415, { message: "需要 JSON 请求。" });
          return;
        }
        try {
          json(
            res,
            200,
            await options.agentTools.call(await jsonBody(req, 4 * 1024 * 1024)),
          );
        } catch (error) {
          if (error instanceof DomainError && error.code !== "forbidden")
            json(res, 200, {
              ok: false,
              code: error.code,
              message: error.message,
            });
          else if (error instanceof ZodError)
            json(res, 200, hostToolValidationFailure(error));
          else throw error;
        }
        return;
      }
      const task = /^\/api\/tasks\/([a-zA-Z0-9_-]+)\/runtime$/.exec(
        url.pathname,
      );
      const taskRunHistory = /^\/api\/tasks\/([a-zA-Z0-9_-]+)\/runs$/.exec(
        url.pathname,
      );
      const taskRunStatus =
        /^\/api\/tasks\/([a-zA-Z0-9_-]+)\/runs\/([1-9][0-9]*)\/status$/.exec(
          url.pathname,
        );
      if (
        ["/api/model-settings/read", "/api/model-settings/update"].includes(
          url.pathname,
        ) &&
        !(options.allowCloudOwnerModelSettings && options.cloudProxyAuth)
      )
        throw new DomainError(
          "forbidden",
          "请在本机 Morphz 中管理模型；远端或多人工作空间请联系管理员。",
        );
      if (
        (url.pathname === "/api/keychain" ||
          url.pathname.startsWith("/api/keychain/")) &&
        !(options.allowCloudOwnerModelSettings && options.cloudProxyAuth)
      )
        throw new DomainError(
          "forbidden",
          "仅工作空间所有者可管理钥匙串。",
        );
      if (
        req.method === "GET" &&
        (url.pathname === "/api/keychain" ||
          url.pathname === "/api/keychain/scope-options" ||
          url.pathname === "/api/keychain/inspect") &&
        options.allowCloudOwnerModelSettings &&
        options.cloudProxyAuth
      ) {
        const controller = new AbortController();
        const abort = () => {
          if (!res.writableEnded) controller.abort();
        };
        req.on("aborted", abort);
        res.on("close", abort);
        try {
          const queryParams = Object.fromEntries(url.searchParams.entries());
          const result =
            url.pathname === "/api/keychain"
              ? await business.keychainRead(
                  {
                    ...queryParams,
                    ...(queryParams.limit !== undefined
                      ? { limit: Number(queryParams.limit) }
                      : {}),
                  },
                  controller.signal,
                )
              : url.pathname === "/api/keychain/scope-options"
                ? await business.keychainScopeOptions(
                    {
                      ...queryParams,
                      ...(queryParams.limit !== undefined
                        ? { limit: Number(queryParams.limit) }
                        : {}),
                    },
                    controller.signal,
                  )
                : await business.keychainInspect(
                    queryParams,
                    controller.signal,
                  );
          if (!controller.signal.aborted) json(res, 200, result);
        } finally {
          req.off("aborted", abort);
          res.off("close", abort);
        }
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/api/model-settings/read" &&
        options.allowCloudOwnerModelSettings &&
        options.cloudProxyAuth
      ) {
        const controller = new AbortController();
        const abort = () => {
          if (!res.writableEnded) controller.abort();
        };
        req.on("aborted", abort);
        res.on("close", abort);
        try {
          const result = await business.modelSettings(
            undefined,
            controller.signal,
            false,
          );
          if (!controller.signal.aborted) json(res, 200, result);
        } finally {
          req.off("aborted", abort);
          res.off("close", abort);
        }
        return;
      }
      let cognitiveDocument;
      try {
        cognitiveDocument = parseCognitiveAppDocumentResourceURL(url);
      } catch {
        throw new DomainError("invalid", "界面文档请求无效。");
      }
      if (cognitiveDocument) {
        if (!["GET", "HEAD"].includes(req.method ?? "")) {
          json(res, 405, { message: "界面文档只支持读取。", code: "invalid" });
          return;
        }
        const controller = new AbortController();
        const abort = () => {
          if (!res.writableEnded) controller.abort();
        };
        req.on("aborted", abort);
        res.on("close", abort);
        try {
          if (req.aborted || res.destroyed) controller.abort();
          const documentOrigin = options.publicOrigin
            ? new URL(options.publicOrigin).origin
            : url.origin;
          const resource = await business.cognitiveAppDocumentResource(
            cognitiveDocument,
            controller.signal,
            { origin: documentOrigin },
          );
          assertIdentity();
          if (controller.signal.aborted || req.aborted || res.destroyed) return;
          res.writeHead(200, {
            "Content-Type": resource.mime,
            "Content-Length": String(resource.bytes.byteLength),
            "Content-Security-Policy":
              resource.contentSecurityPolicy ?? cognitiveDocumentBootstrapPolicy,
            "Permissions-Policy": applicationViewPermissions,
          });
          res.end(req.method === "HEAD" ? undefined : resource.bytes);
        } finally {
          req.off("aborted", abort);
          res.off("close", abort);
        }
        return;
      }
      let cognitiveView;
      try {
        cognitiveView = parseCognitiveAppViewResourceURL(url);
      } catch {
        throw new DomainError("invalid", "界面资源请求无效。");
      }
      if (cognitiveView) {
        if (!["GET", "HEAD"].includes(req.method ?? "")) {
          json(res, 405, { message: "界面资源只支持读取。", code: "invalid" });
          return;
        }
        const ui = parseCognitiveAppViewResponse(
          "readUi",
          await business.cognitiveAppView("readUi", cognitiveView),
        );
        if (ui.manifest.ui.type !== "sandbox")
          throw new DomainError("invalid", "不是独立界面。");
        const resource = cognitiveAppViewHtmlResource(ui.manifest.ui.html);
        assertIdentity();
        if (req.aborted || res.destroyed) return;
        res.writeHead(200, {
          "Content-Type": resource.mime,
          "Content-Length": String(resource.bytes.byteLength),
          "Content-Security-Policy": applicationViewPolicy,
          "Permissions-Policy": applicationViewPermissions,
        });
        res.end(req.method === "HEAD" ? undefined : resource.bytes);
        return;
      }
      if (req.method === "GET") {
        if (url.pathname.startsWith("/api/session-files/download/")) {
          const ticket = url.pathname.slice("/api/session-files/download/".length);
          assertIdentity();
          const download = downloads.take(ticket, access.principalId, requestToken);
          if (!download) {
            json(res, 404, { message: "下载已失效，请重新点击原文件。" });
            return;
          }
          await sendSessionFile(res, download);
          return;
        }
        if (url.pathname === "/api/reader/original") {
          const artifactId = url.searchParams.get("artifactId");
          const revision = Number(url.searchParams.get("revision"));
          const request = { artifactId, revision };
          const original =
            await business.readPlatformReaderOriginalMetadata(request);
          const etag = `"${original.sha256}"`;
          const range = req.headers.range;
          if (!range && etagMatches(req.headers["if-none-match"], etag)) {
            assertIdentity();
            res.writeHead(304, {
              ETag: etag,
              "Cache-Control": "private, no-cache",
            });
            res.end();
            return;
          }
          const size = original.byteLength;
          const match =
            range === undefined ? null : /^bytes=(\d+)-(\d*)$/.exec(range);
          if (
            range !== undefined &&
            (!match ||
              Number(match[1]) >= size ||
              (match[2] !== "" && Number(match[2]) < Number(match[1])))
          ) {
            res.writeHead(416, { "Content-Range": `bytes */${size}` });
            res.end();
            return;
          }
          const start = match ? Number(match[1]) : 0;
          const end =
            match && match[2] !== ""
              ? Math.min(Number(match[2]) + 1, size)
              : size;
          res.writeHead(match ? 206 : 200, {
            "Content-Type": "application/pdf",
            "Content-Length": String(end - start),
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, no-cache",
            ETag: etag,
            ...(match
              ? { "Content-Range": `bytes ${start}-${end - 1}/${size}` }
              : {}),
          });
          for (
            let offset = start;
            offset < end && !res.destroyed;
            offset += 1024 * 1024
          ) {
            const bytes = await business.readPlatformReaderOriginalRange({
              ...request,
              start: offset,
              endExclusive: Math.min(offset + 1024 * 1024, end),
            });
            if (!res.write(bytes))
              await new Promise<void>((resolve, reject) => {
                const done = () => {
                  res.off("drain", drained);
                  res.off("close", closed);
                };
                const drained = () => {
                  done();
                  resolve();
                };
                const closed = () => {
                  done();
                  reject(new Error("PDF 原件读取连接已关闭。"));
                };
                res.once("drain", drained);
                res.once("close", closed);
              });
          }
          if (!res.destroyed) res.end();
          return;
        }
        if (url.pathname === "/api/reader/marks") {
          const params = url.searchParams;
          json(
            res,
            200,
            await business.readPlatformReaderMarks({
              artifactId: params.get("artifactId"),
              revision: Number(params.get("revision")),
              ...(params.has("deleted")
                ? {
                    deleted:
                      params.get("deleted") === "true"
                        ? true
                        : params.get("deleted") === "false"
                          ? false
                          : params.get("deleted"),
                  }
                : {}),
              ...(params.has("sectionId")
                ? { sectionId: params.get("sectionId") }
                : {}),
              ...(params.has("start")
                ? { start: Number(params.get("start")) }
                : {}),
              ...(params.has("end") ? { end: Number(params.get("end")) } : {}),
              ...(params.has("after") ? { after: params.get("after") } : {}),
              ...(params.has("offset")
                ? { offset: Number(params.get("offset")) }
                : {}),
              ...(params.has("limit")
                ? { limit: Number(params.get("limit")) }
                : {}),
            }),
          );
          return;
        }
        if (
          url.pathname === "/api/reader/section" ||
          url.pathname === "/api/reader/book" ||
          url.pathname === "/api/reader/contents" ||
          url.pathname === "/api/reader/state"
        ) {
          const request = {
            artifactId: url.searchParams.get("artifactId"),
            revision: Number(url.searchParams.get("revision")),
            ...(url.pathname.endsWith("/section")
              ? { sectionId: url.searchParams.get("sectionId") }
              : {}),
          };
          json(
            res,
            200,
            await (url.pathname.endsWith("/section")
              ? business.readPlatformReaderSection(request)
              : url.pathname.endsWith("/book")
                ? business.readPlatformReaderBook(request)
                : url.pathname.endsWith("/contents")
                  ? business.readPlatformReaderContents(request)
                  : business.readPlatformReaderState(request)),
          );
          return;
        }
        if (url.pathname === "/api/health") {
          json(res, 200, {
            application: "morphz",
            protocol: 1,
            runtimeConnected: options.runtime?.isConnected ?? false,
            activeChannels: options.channels?.activeChannelCount?.() ?? 0,
          });
          return;
        }
        if (url.pathname === "/api/platform/whoami") {
          platformQuery(url, []);
          json(res, 200, business.whoami());
          return;
        }
        if (url.pathname === "/api/platform/collaborators/bridge/poll") {
          const query = platformQuery(url, ["driver", "waitSeconds"]);
          const meta = parseBridgeMetaHeaders(req);
          const result = await business.pollCollaboratorBridgeResult({
            driver: query.value("driver"),
            waitSeconds: query.number("waitSeconds"),
            ...meta,
          });
          // A long-poll client immediately reuses the active socket. Drain this
          // reply without letting it keep Desktop alive during server.close().
          if (closing) res.setHeader("Connection", "close");
          json(
            res,
            200,
            result.superseded
              ? { invocations: [], superseded: true }
              : { invocations: result.invocations },
          );
          return;
        }
        const collaboratorBridgeStatusMatch =
          /^\/api\/platform\/collaborators\/([a-zA-Z0-9_-]+)\/bridge-status$/.exec(
            url.pathname,
          );
        if (collaboratorBridgeStatusMatch) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.getCollaboratorBridgeStatus(
              collaboratorBridgeStatusMatch[1]!,
            ),
          );
          return;
        }
        const collaboratorSessionsMatch =
          /^\/api\/platform\/collaborators\/([a-zA-Z0-9_-]+)\/sessions$/.exec(
            url.pathname,
          );
        if (collaboratorSessionsMatch) {
          const query = platformQuery(url, ["cwd", "limit"]);
          json(res, 200, {
            sessions: await business.listCollaboratorSessions(
              collaboratorSessionsMatch[1]!,
              {
                cwd: query.value("cwd"),
                limit: query.number("limit"),
              },
            ),
          });
          return;
        }
        if (url.pathname === "/api/platform/collaborators") {
          const query = platformQuery(url, [
            "status",
            "limit",
            "afterCreatedAt",
            "afterCollaboratorId",
          ]);
          const afterCreatedAt = query.value("afterCreatedAt");
          const afterCollaboratorId = query.value("afterCollaboratorId");
          json(
            res,
            200,
            await business.listCollaborators({
              status: query.value("status"),
              limit: query.number("limit"),
              ...(afterCreatedAt || afterCollaboratorId
                ? {
                    after: {
                      createdAt: afterCreatedAt,
                      collaboratorId: afterCollaboratorId,
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/collaborators/invocations") {
          const query = platformQuery(url, [
            "collaboratorId",
            "conversationId",
            "status",
            "limit",
            "afterCreatedAt",
            "afterInvocationId",
          ]);
          const afterCreatedAt = query.value("afterCreatedAt");
          const afterInvocationId = query.value("afterInvocationId");
          json(
            res,
            200,
            await business.listCollaboratorInvocations({
              collaboratorId: query.value("collaboratorId"),
              conversationId: query.value("conversationId"),
              status: query.value("status"),
              limit: query.number("limit"),
              ...(afterCreatedAt || afterInvocationId
                ? {
                    after: {
                      createdAt: afterCreatedAt,
                      invocationId: afterInvocationId,
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const collaboratorInvocationsMatch =
          /^\/api\/platform\/collaborators\/([a-zA-Z0-9_-]+)\/invocations$/.exec(
            url.pathname,
          );
        if (collaboratorInvocationsMatch) {
          const query = platformQuery(url, [
            "conversationId",
            "status",
            "limit",
            "afterCreatedAt",
            "afterInvocationId",
          ]);
          const afterCreatedAt = query.value("afterCreatedAt");
          const afterInvocationId = query.value("afterInvocationId");
          json(
            res,
            200,
            await business.listCollaboratorInvocations({
              collaboratorId: collaboratorInvocationsMatch[1]!,
              conversationId: query.value("conversationId"),
              status: query.value("status"),
              limit: query.number("limit"),
              ...(afterCreatedAt || afterInvocationId
                ? {
                    after: {
                      createdAt: afterCreatedAt,
                      invocationId: afterInvocationId,
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/api-tokens") {
          const query = platformQuery(url, [
            "collaboratorId",
            "limit",
            "afterCreatedAt",
            "afterTokenId",
          ]);
          const afterCreatedAt = query.value("afterCreatedAt");
          const afterTokenId = query.value("afterTokenId");
          json(
            res,
            200,
            await business.listApiTokens({
              collaboratorId: query.value("collaboratorId"),
              limit: query.number("limit"),
              ...(afterCreatedAt || afterTokenId
                ? {
                    after: {
                      createdAt: afterCreatedAt,
                      tokenId: afterTokenId,
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/composer-preferences") {
          platformQuery(url, []);
          json(res, 200, business.readComposerPreferences());
          return;
        }
        if (url.pathname === "/api/principal-authority") {
          platformQuery(url, []);
          json(res, 200, await business.readPrincipalAuthority());
          return;
        }
        if (url.pathname === "/api/principal-authority/leases") {
          const q = platformQuery(url, ["activeOnly", "cursor", "limit"]);
          const activeOnlyRaw = q.value("activeOnly");
          const limitRaw = q.value("limit");
          const cursor = q.value("cursor");
          json(
            res,
            200,
            await business.listPrincipalAuthorityLeases({
              ...(activeOnlyRaw !== undefined
                ? { activeOnly: activeOnlyRaw !== "false" }
                : {}),
              ...(cursor !== undefined ? { cursor } : {}),
              ...(limitRaw !== undefined ? { limit: Number(limitRaw) } : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/bootstrap") {
          const includeStartup = req.headers["x-morphz-startup"] === "1";
          const q = includeStartup
            ? platformQuery(url, ["projectId", "conversationId"])
            : platformQuery(url, []);
          const projectId = q.value("projectId");
          const conversationId = q.value("conversationId");
          const scopeHint =
            includeStartup && projectId && conversationId
              ? { projectId, conversationId }
              : undefined;
          const bootstrap = includeStartup
            ? await business.platformBootstrapWithStartup(requestToken, scopeHint)
            : business.platformBootstrap(requestToken);
          json(res, 200, {
            ...bootstrap,
            ...(tokenAuth?.collaborator
              ? { displayName: tokenAuth.collaborator.name }
              : {}),
            capabilities: {
              ...bootstrap.capabilities,
              sessionEvaluationSettings:
                allowCloudOwnerSessionSettings && bootstrap.capabilities.sessionEvaluationSettings,
              requestApprovalSettings:
                allowCloudOwnerSessionSettings && bootstrap.capabilities.requestApprovalSettings,
            },
          });
          return;
        }
        if (url.pathname === "/api/profile") {
          platformQuery(url, []);
          json(res, 200, await business.readProfile());
          return;
        }
        if (url.pathname === "/api/platform/web-search-settings") {
          platformQuery(url, []);
          if (!bearerAuth && !applicationTokenMatches(req.headers, requestToken))
            throw new DomainError("forbidden", "身份已切换，请重新打开设置。");
          json(res, 200, await business.readWebSearchSettings());
          return;
        }
        if (url.pathname === "/api/profile/avatar") {
          const query = platformQuery(url, ["subject", "revision", "variant"]);
          const file = await business.readProfileAvatarConditional(
            {
              subject: query.value("subject"),
              revision: query.number("revision"),
              variant: query.value("variant"),
            },
            req.headers["if-none-match"],
          );
          assertIdentity();
          const etag = `"${file.sha256}"`;
          if (file.notModified || etagMatches(req.headers["if-none-match"], etag)) {
            res.writeHead(304, {
              ETag: etag,
              "Cache-Control": "private, no-cache",
              "X-Content-Type-Options": "nosniff",
            });
            res.end();
            return;
          }
          res.writeHead(200, {
            "Content-Type": file.mime,
            "Content-Length": String(file.bytes.byteLength),
            "Cache-Control": "private, no-cache",
            ETag: etag,
            "X-Content-Type-Options": "nosniff",
          });
          res.end(file.bytes);
          return;
        }
        if (url.pathname === "/api/platform/apps") {
          platformQuery(url, []);
          json(res, 200, await business.listUiPackages());
          return;
        }
        if (url.pathname === "/api/platform/app-views") {
          platformQuery(url, []);
          json(res, 200, await business.listPlatformAppViews());
          return;
        }
        if (url.pathname === "/api/platform/runtime-snapshot") {
          platformQuery(url, []);
          json(res, 200, business.platformRuntimeSnapshot());
          return;
        }
        if (url.pathname === "/api/platform/runtime-navigation") {
          const query = platformQuery(url, [
            "projectId",
            "conversationId",
            "refreshActivity",
            "activityCursor",
            "loadMoreApprovals",
          ]);
          const projectId = query.value("projectId");
          const conversationId = query.value("conversationId");
          const refreshActivity = query.boolean("refreshActivity");
          const activityCursor = query.value("activityCursor");
          const loadMoreApprovals = query.boolean("loadMoreApprovals");
          if (!!projectId !== !!conversationId)
            throw new DomainError("invalid", "对话范围参数不完整。");
          json(
            res,
            200,
            await business.platformRuntimeNavigation({
              projectId,
              conversationId,
              refreshActivity,
              activityCursor,
              loadMoreApprovals,
            }),
          );
          return;
        }
        if (url.pathname === "/api/bookmarks") {
          const deleted = url.searchParams.get("deleted");
          if (deleted !== null && deleted !== "true" && deleted !== "false")
            throw new DomainError("invalid", "收藏筛选条件无效。");
          json(
            res,
            200,
            await business.listBookmarks({
              ...(deleted !== null ? { deleted: deleted === "true" } : {}),
              ...(url.searchParams.has("query")
                ? { query: url.searchParams.get("query") }
                : {}),
              ...(url.searchParams.has("url")
                ? { url: url.searchParams.get("url") }
                : {}),
              ...(url.searchParams.has("offset")
                ? { offset: Number(url.searchParams.get("offset")) }
                : {}),
              ...(url.searchParams.has("limit")
                ? { limit: Number(url.searchParams.get("limit")) }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/projects") {
          const query = platformQuery(url, [
            "status",
            "limit",
            "afterUpdatedAt",
            "afterProjectId",
          ]);
          json(
            res,
            200,
            await business.listPlatformProjects({
              status: query.value("status"),
              limit: query.number("limit"),
              ...(query.value("afterUpdatedAt") || query.value("afterProjectId")
                ? {
                    after: {
                      updatedAt: query.value("afterUpdatedAt"),
                      projectId: query.value("afterProjectId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const projectOverview =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/overview$/.exec(
            url.pathname,
          );
        if (projectOverview) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.getPlatformProjectOverview({
              projectId: projectOverview[1],
            }),
          );
          return;
        }
        const projectAppLinks =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/app-links$/.exec(
            url.pathname,
          );
        if (projectAppLinks) {
          const query = platformQuery(url, [
            "appId",
            "limit",
            "afterUpdatedAt",
            "afterLinkId",
          ]);
          json(
            res,
            200,
            await business.listPlatformProjectAppLinks({
              projectId: projectAppLinks[1],
              appId: query.value("appId"),
              limit: query.number("limit"),
              ...(query.value("afterUpdatedAt") || query.value("afterLinkId")
                ? {
                    after: {
                      updatedAt: query.value("afterUpdatedAt"),
                      linkId: query.value("afterLinkId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const projectUnderstanding =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/understanding$/.exec(
            url.pathname,
          );
        if (projectUnderstanding) {
          const query = platformQuery(url, ["revision"]);
          json(
            res,
            200,
            await business.getPlatformProjectUnderstanding({
              projectId: projectUnderstanding[1],
              revision: query.number("revision"),
            }),
          );
          return;
        }
        const platformProject =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
        if (platformProject) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.getPlatformProject({
              projectId: platformProject[1],
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/conversations/navigation") {
          const query = platformQuery(url, [
            "limit",
            "afterUpdatedAt",
            "afterConversationId",
          ]);
          json(
            res,
            200,
            await business.listAccessiblePlatformConversations({
              limit: query.number("limit"),
              ...(query.value("afterUpdatedAt") ||
              query.value("afterConversationId")
                ? {
                    after: {
                      updatedAt: query.value("afterUpdatedAt"),
                      conversationId: query.value("afterConversationId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const platformConversations =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/conversations$/.exec(
            url.pathname,
          );
        if (platformConversations) {
          const query = platformQuery(url, [
            "archived",
            "limit",
            "afterUpdatedAt",
            "afterConversationId",
          ]);
          json(
            res,
            200,
            await business.listPlatformConversations({
              projectId: platformConversations[1],
              archived: query.boolean("archived"),
              limit: query.number("limit"),
              ...(query.value("afterUpdatedAt") ||
              query.value("afterConversationId")
                ? {
                    after: {
                      updatedAt: query.value("afterUpdatedAt"),
                      conversationId: query.value("afterConversationId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const conversationSearch =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/conversations\/([a-zA-Z0-9_-]+)\/search$/.exec(
            url.pathname,
          );
        if (conversationSearch) {
          const query = platformQuery(url, [
            "query",
            "beforeCreatedAt",
            "beforeId",
          ]);
          const createdAt = query.value("beforeCreatedAt"),
            id = query.value("beforeId");
          if (!!createdAt !== !!id)
            throw new DomainError("invalid", "对话搜索游标不完整。");
          json(
            res,
            200,
            await business.searchPlatformConversation({
              projectId: conversationSearch[1],
              conversationId: conversationSearch[2],
              query: query.value("query"),
              ...(createdAt && id ? { before: { createdAt, id } } : {}),
            }),
          );
          return;
        }
        const platformConversationHistory =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/conversations\/([a-zA-Z0-9_-]+)\/history$/.exec(
            url.pathname,
          );
        if (platformConversationHistory) {
          const query = platformQuery(url, [
            "beforeCreatedAt",
            "beforeId",
            "limit",
          ]);
          const beforeCreatedAt = query.value("beforeCreatedAt");
          const beforeId = query.value("beforeId");
          if (!!beforeCreatedAt !== !!beforeId)
            throw new DomainError("invalid", "对话历史游标不完整。");
          json(
            res,
            200,
            await business.platformConversationHistory({
              projectId: platformConversationHistory[1],
              conversationId: platformConversationHistory[2],
              ...(beforeCreatedAt && beforeId
                ? { before: { createdAt: beforeCreatedAt, id: beforeId } }
                : {}),
              ...(query.number("limit") !== undefined
                ? { limit: query.number("limit") }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/tasks/order") {
          platformQuery(url, []);
          json(res, 200, await business.getPlatformTaskOrder({}));
          return;
        }
        const platformTaskOrder =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/task-order$/.exec(
            url.pathname,
          );
        if (platformTaskOrder) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.getPlatformTaskOrder({
              projectId: platformTaskOrder[1],
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/tasks/counts") {
          platformQuery(url, []);
          json(res, 200, await business.platformTaskCounts());
          return;
        }
        if (url.pathname === "/api/platform/tasks") {
          const query = platformQuery(url, [
            "projectId",
            "owner",
            "assigneeId",
            "unassigned",
            "view",
            "execution",
            "includeSnoozed",
            "search",
            "limit",
            "afterOrderRank",
            "afterTaskId",
          ]);
          const unassigned = query.boolean("unassigned");
          if (unassigned && query.value("assigneeId") !== undefined)
            throw new DomainError("invalid", "未指派筛选不能同时指定负责人。");
          const includeSnoozedRaw = query.value("includeSnoozed");
          json(
            res,
            200,
            await business.listPlatformTasks({
              projectId: query.value("projectId"),
              owner: query.value("owner"),
              assigneeId: unassigned ? null : query.value("assigneeId"),
              view: query.value("view"),
              execution: query.value("execution"),
              ...(includeSnoozedRaw !== undefined
                ? { includeSnoozed: includeSnoozedRaw === "true" }
                : {}),
              query: query.value("search"),
              limit: query.number("limit"),
              ...(query.value("afterOrderRank") || query.value("afterTaskId")
                ? {
                    after: {
                      orderRank: query.number("afterOrderRank"),
                      taskId: query.value("afterTaskId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const platformTaskHead =
          /^\/api\/platform\/tasks\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
        if (platformTaskHead) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.platformTaskHead({ taskId: platformTaskHead[1] }),
          );
          return;
        }
        const platformTaskVersion =
          /^\/api\/platform\/tasks\/([a-zA-Z0-9_-]+)\/version$/.exec(
            url.pathname,
          );
        if (platformTaskVersion) {
          const query = platformQuery(url, ["revision"]);
          json(
            res,
            200,
            await business.getPlatformTaskVersion({
              taskId: platformTaskVersion[1],
              revision: query.number("revision"),
            }),
          );
          return;
        }
        const platformTaskVersions =
          /^\/api\/platform\/tasks\/([a-zA-Z0-9_-]+)\/versions$/.exec(
            url.pathname,
          );
        if (platformTaskVersions) {
          const query = platformQuery(url, ["limit", "beforeRevision"]);
          json(
            res,
            200,
            await business.listPlatformTaskVersions({
              taskId: platformTaskVersions[1],
              limit: query.number("limit"),
              beforeRevision: query.number("beforeRevision"),
            }),
          );
          return;
        }
        const platformTaskResponses =
          /^\/api\/platform\/tasks\/([a-zA-Z0-9_-]+)\/responses$/.exec(
            url.pathname,
          );
        if (platformTaskResponses) {
          const query = platformQuery(url, [
            "limit",
            "afterCreatedAt",
            "afterResponseId",
          ]);
          json(
            res,
            200,
            await business.listPlatformTaskResponses({
              taskId: platformTaskResponses[1],
              limit: query.number("limit"),
              ...(query.value("afterCreatedAt") ||
              query.value("afterResponseId")
                ? {
                    after: {
                      createdAt: query.value("afterCreatedAt"),
                      responseId: query.value("afterResponseId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const platformTaskRunTrace =
          /^\/api\/platform\/tasks\/([a-zA-Z0-9_-]+)\/run-trace$/.exec(
            url.pathname,
          );
        if (platformTaskRunTrace) {
          const query = platformQuery(url, [
            "runNumber",
            "beforeSequence",
            "limit",
          ]);
          json(
            res,
            200,
            await business.platformTaskRunTrace({
              taskId: platformTaskRunTrace[1],
              ...(query.value("runNumber") !== undefined
                ? { runNumber: query.number("runNumber") }
                : {}),
              ...(query.value("beforeSequence") !== undefined
                ? { beforeSequence: query.number("beforeSequence") }
                : {}),
              ...(query.value("limit") !== undefined
                ? { limit: query.number("limit") }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/content/resolve") {
          const query = platformQuery(url, [
            "appId",
            "appObjectId",
            "instanceId",
          ]);
          json(
            res,
            200,
            await business.resolvePlatformContent({
              appId: query.value("appId"),
              appObjectId: query.value("appObjectId"),
              instanceId: query.value("instanceId"),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/content/counts") {
          const query = platformQuery(url, [
            "projectId",
            "contentIds",
            "appObjectIds",
            "appId",
            "appIds",
            "sourceAppId",
            "kind",
            "kinds",
            "availability",
            "archived",
            "pinnedOnly",
            "starredOnly",
            "tag",
            "tags",
            "query",
          ]);
          json(
            res,
            200,
            await business.listPlatformContentCounts({
              projectId: query.value("projectId"),
              contentIds: platformArrayQuery(query.value("contentIds")),
              appObjectIds: platformArrayQuery(query.value("appObjectIds")),
              appId: query.value("appId"),
              appIds: platformArrayQuery(query.value("appIds")),
              sourceAppId: query.value("sourceAppId"),
              kind: query.value("kind"),
              kinds: platformArrayQuery(query.value("kinds")),
              availability: query.value("availability"),
              archived: query.value("archived"),
              pinnedOnly: query.boolean("pinnedOnly"),
              starredOnly: query.boolean("starredOnly"),
              tag: query.value("tag"),
              tags: platformArrayQuery(query.value("tags")),
              query: query.value("query"),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/content/tags") {
          const query = platformQuery(url, [
            "projectId",
            "appId",
            "appIds",
            "sourceAppId",
            "kind",
            "kinds",
            "availability",
            "archived",
            "pinnedOnly",
            "starredOnly",
            "query",
            "limit",
            "afterTagKey",
          ]);
          json(
            res,
            200,
            await business.listPlatformContentTags({
              projectId: query.value("projectId"),
              appId: query.value("appId"),
              appIds: platformArrayQuery(query.value("appIds")),
              sourceAppId: query.value("sourceAppId"),
              kind: query.value("kind"),
              kinds: platformArrayQuery(query.value("kinds")),
              availability: query.value("availability"),
              archived: query.value("archived"),
              pinnedOnly: query.boolean("pinnedOnly"),
              starredOnly: query.boolean("starredOnly"),
              query: query.value("query"),
              limit: query.number("limit"),
              ...(query.value("afterTagKey")
                ? { after: { tagKey: query.value("afterTagKey") } }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/content/storage-candidates") {
          const query = platformQuery(url, [
            "projectId",
            "minBytes",
            "olderThanIso",
            "maxExcerptChars",
            "limit",
            "beforeKey",
            "beforeContentId",
          ]);
          json(
            res,
            200,
            await business.listPlatformContentStorageCandidates({
              projectId: query.value("projectId"),
              minBytes: query.number("minBytes"),
              olderThanIso: query.value("olderThanIso"),
              maxExcerptChars: query.number("maxExcerptChars"),
              limit: query.number("limit"),
              ...(query.value("beforeKey") || query.value("beforeContentId")
                ? {
                    before: {
                      key: query.value("beforeKey"),
                      contentId: query.value("beforeContentId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        if(url.pathname==="/api/platform/routines"){
          let value:unknown;
          try {value=JSON.parse(platformQuery(url,["request"]).value("request")??"");}
          catch{throw new DomainError("invalid","日常安排请求无效。")}
          const payload=routineCallSchema.parse(value);
          if(!["list","get","history","feed"].includes(payload.request.action))
            throw new DomainError("invalid","读取请求不能更改日常安排。");
          json(res,200,await business.routine(payload));
          return;
        }
        if (
          url.pathname === "/api/platform/references/source" ||
          url.pathname === "/api/platform/references/more"
        ) {
          const raw = platformQuery(url, ["request"]).value("request") ?? "";
          let params: unknown;
          try {
            params = JSON.parse(raw);
          } catch {
            throw new DomainError("invalid", "对象引用无效。");
          }
          json(
            res,
            200,
            url.pathname.endsWith("/source")
              ? await business.platformReferenceSource(params)
              : await business.platformMoreReferences(params),
          );
          return;
        }
        if (url.pathname === "/api/platform/content/deliveries") {
          const query = platformQuery(url, [
            "inputIds",
            "limit",
            "afterCommittedAt",
            "afterCommandId",
          ]);
          json(
            res,
            200,
            await business.listPlatformContentDeliveries({
              inputIds: platformArrayQuery(query.value("inputIds")),
              limit: query.number("limit"),
              ...(query.value("afterCommittedAt") ||
              query.value("afterCommandId")
                ? {
                    after: {
                      committedAt: query.value("afterCommittedAt"),
                      commandId: query.value("afterCommandId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/content/graph") {
          const query = platformQuery(url, [
            "projectId",
            "kinds",
            "includeIsolated",
            "includeArchived",
            "focusContentId",
            "limit",
          ]);
          json(
            res,
            200,
            await business.readPlatformContentGraph({
              ...(query.value("projectId")
                ? { projectId: query.value("projectId") }
                : {}),
              ...(platformArrayQuery(query.value("kinds"))
                ? { kinds: platformArrayQuery(query.value("kinds")) }
                : {}),
              ...(query.boolean("includeIsolated") !== undefined
                ? { includeIsolated: query.boolean("includeIsolated") }
                : {}),
              ...(query.boolean("includeArchived") !== undefined
                ? { includeArchived: query.boolean("includeArchived") }
                : {}),
              ...(query.value("focusContentId")
                ? { focusContentId: query.value("focusContentId") }
                : {}),
              ...(query.number("limit") !== undefined
                ? { limit: query.number("limit") }
                : {}),
            }),
          );
          return;
        }
        const platformContent =
          /^\/api\/platform\/content\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
        if (platformContent) {
          const query = platformQuery(url, ["includeDeleted"]);
          json(
            res,
            200,
            await business.getPlatformContent({
              contentId: platformContent[1],
              ...(query.boolean("includeDeleted") !== undefined
                ? { includeDeleted: query.boolean("includeDeleted") }
                : {}),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/content") {
          const query = platformQuery(url, [
            "projectId",
            "contentIds",
            "appObjectIds",
            "appId",
            "appIds",
            "sourceAppId",
            "kind",
            "kinds",
            "availability",
            "archived",
            "includeDeleted",
            "pinnedOnly",
            "starredOnly",
            "tag",
            "tags",
            "query",
            "sort",
            "limit",
            "beforeKey",
            "beforeContentId",
          ]);
          json(
            res,
            200,
            await business.listPlatformContent({
              projectId: query.value("projectId"),
              contentIds: platformArrayQuery(query.value("contentIds")),
              appObjectIds: platformArrayQuery(query.value("appObjectIds")),
              appId: query.value("appId"),
              appIds: platformArrayQuery(query.value("appIds")),
              sourceAppId: query.value("sourceAppId"),
              kind: query.value("kind"),
              kinds: platformArrayQuery(query.value("kinds")),
              availability: query.value("availability"),
              archived: query.value("archived"),
              includeDeleted: query.boolean("includeDeleted"),
              pinnedOnly: query.boolean("pinnedOnly"),
              starredOnly: query.boolean("starredOnly"),
              tag: query.value("tag"),
              tags: platformArrayQuery(query.value("tags")),
              query: query.value("query"),
              sort: query.value("sort"),
              limit: query.number("limit"),
              ...(query.value("beforeKey") || query.value("beforeContentId")
                ? {
                    before: {
                      key: query.value("beforeKey"),
                      contentId: query.value("beforeContentId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const platformWorkRelations =
          /^\/api\/platform\/work\/([a-zA-Z0-9_-]+)\/relations$/.exec(
            url.pathname,
          );
        if (platformWorkRelations) {
          const query = platformQuery(url, ["limit", "after"]);
          json(
            res,
            200,
            await business.listPlatformWorkRelations({
              objectId: platformWorkRelations[1],
              limit: query.number("limit"),
              after: query.value("after"),
            }),
          );
          return;
        }
        const platformObject =
          /^\/api\/platform\/objects\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
        const platformAnnotations =
          /^\/api\/platform\/objects\/([a-zA-Z0-9_-]+)\/annotations$/.exec(
            url.pathname,
          );
        if (platformAnnotations) {
          const query = platformQuery(url, ["limit", "afterOrdinal"]);
          json(
            res,
            200,
            await business.listPlatformObjectAnnotations({
              contentId: platformAnnotations[1],
              limit: query.number("limit"),
              afterOrdinal: query.number("afterOrdinal"),
            }),
          );
          return;
        }
        if (platformObject) {
          const query = platformQuery(url, ["revision"]);
          json(
            res,
            200,
            await business.readPlatformObject({
              contentId: platformObject[1],
              revision: query.number("revision"),
            }),
          );
          return;
        }
        const platformObjectVersions =
          /^\/api\/platform\/objects\/([a-zA-Z0-9_-]+)\/versions$/.exec(
            url.pathname,
          );
        if (platformObjectVersions) {
          const query = platformQuery(url, ["limit", "beforeRevision"]);
          json(
            res,
            200,
            await business.listPlatformObjectVersions({
              contentId: platformObjectVersions[1],
              limit: query.number("limit"),
              beforeRevision: query.number("beforeRevision"),
            }),
          );
          return;
        }
        const platformDocument =
          /^\/api\/platform\/documents\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
        if (platformDocument) {
          const query = platformQuery(url, ["revision"]);
          json(
            res,
            200,
            await business.readPlatformDocument({
              contentId: platformDocument[1],
              revision: query.number("revision"),
            }),
          );
          return;
        }
        const platformScriptItem =
          /^\/api\/platform\/scripts\/([a-zA-Z0-9_-]+)\/items\/([a-zA-Z0-9_-]+)$/.exec(
            url.pathname,
          );
        if (platformScriptItem) {
          const query = platformQuery(url, ["revision"]);
          json(
            res,
            200,
            await business.readPlatformScriptItem({
              contentId: platformScriptItem[1],
              itemId: platformScriptItem[2],
              revision: query.number("revision"),
            }),
          );
          return;
        }
        const platformScriptItems =
          /^\/api\/platform\/scripts\/([a-zA-Z0-9_-]+)\/items$/.exec(
            url.pathname,
          );
        if (platformScriptItems) {
          const query = platformQuery(url, [
            "parentId",
            "kind",
            "limit",
            "expectedActivityRevision",
            "afterOrdinal",
            "afterItemId",
          ]);
          json(
            res,
            200,
            await business.listPlatformScriptItems({
              contentId: platformScriptItems[1],
              parentId: query.value("parentId") ?? null,
              kind: query.value("kind"),
              limit: query.number("limit"),
              expectedActivityRevision: query.number(
                "expectedActivityRevision",
              ),
              ...(query.value("afterOrdinal") || query.value("afterItemId")
                ? {
                    after: {
                      ordinal: query.number("afterOrdinal"),
                      itemId: query.value("afterItemId"),
                    },
                  }
                : {}),
            }),
          );
          return;
        }
        const platformScriptSnapshot =
          /^\/api\/platform\/scripts\/([a-zA-Z0-9_-]+)\/snapshot$/.exec(
            url.pathname,
          );
        if (platformScriptSnapshot) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.readPlatformScriptSnapshot({
              contentId: platformScriptSnapshot[1],
            }),
          );
          return;
        }
        const platformScript =
          /^\/api\/platform\/scripts\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
        if (platformScript) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.readPlatformScript({ contentId: platformScript[1] }),
          );
          return;
        }
        if (url.pathname === "/api/notifications") {
          json(res, 200, await business.notifications());
          return;
        }
        if (url.pathname === "/api/speech/status") {
          json(res, 200, business.speechStatus());
          return;
        }
        if (task) {
          json(res, 200, await business.taskSnapshot(task[1]));
          return;
        }
        if (taskRunHistory) {
          json(
            res,
            200,
            await business.taskRunHistory({
              taskId: taskRunHistory[1],
              ...(url.searchParams.has("limit")
                ? { limit: Number(url.searchParams.get("limit")) }
                : {}),
              ...(url.searchParams.has("beforeRun")
                ? { beforeRun: Number(url.searchParams.get("beforeRun")) }
                : {}),
            }),
          );
          return;
        }
        if (taskRunStatus) {
          json(
            res,
            200,
            await business.taskRunStatus({
              taskId: taskRunStatus[1],
              runNumber: Number(taskRunStatus[2]),
            }),
          );
          return;
        }
        if (url.pathname === "/api/models") {
          json(res, 200, await business.models());
          return;
        }
        if (url.pathname === "/api/session-permissions") {
          const query = platformQuery(url, ["projectId", "conversationId"]);
          const result = await business.readSessionPermissions({
            projectId: query.value("projectId"),
            conversationId: query.value("conversationId"),
          });
          // Remote/team web transports stay read-only; personal Cloud Workspaces
          // owned by the signed-in user and local owner Bearer tokens can adjust session policy in-place.
          json(
            res,
            200,
            allowSessionPolicyWrite
              ? result
              : {
                  ...result,
                  canUpdate: false,
                  readOnlyReason: result.canUpdate
                    ? "local_only"
                    : result.readOnlyReason,
                },
          );
          return;
        }
        if (url.pathname === "/api/session-evaluation") {
          const query = platformQuery(url, ["projectId", "conversationId"]);
          const result = await business.readSessionEvaluation({
            projectId: query.value("projectId"),
            conversationId: query.value("conversationId"),
          });
          json(
            res,
            200,
            allowCloudOwnerSessionSettings
              ? result
              : {
                  ...result,
                  canUpdate: false,
                  readOnlyReason: result.canUpdate
                    ? "local_only"
                    : result.readOnlyReason,
                },
          );
          return;
        }
        if (url.pathname === "/api/session-context-budget") {
          const query = platformQuery(url, ["projectId", "conversationId", "model"]);
          const model = query.value("model");
          const result = await business.readSessionContextBudget({
            projectId: query.value("projectId"),
            conversationId: query.value("conversationId"),
            ...(model ? { model } : {}),
          });
          json(
            res,
            200,
            allowCloudOwnerSessionSettings
              ? result
              : {
                  ...result,
                  canUpdate: false,
                },
          );
          return;
        }
        if (url.pathname === "/api/executions") {
          json(res, 200, await business.executionSnapshot(executionScope(url)));
          return;
        }
        if (url.pathname === "/api/terminals") {
          json(res, 200, await business.terminalCatalog(executionScope(url)));
          return;
        }
        if (url.pathname === "/api/terminals/screen") {
          json(
            res,
            200,
            await business.terminalRead({
              scope: executionScope(url),
              terminalId: url.searchParams.get("terminalId"),
              scrollback: Number(url.searchParams.get("scrollback") ?? 0),
            }),
          );
          return;
        }
        if (url.pathname === "/api/objectives/detail") {
          json(
            res,
            200,
            await business.objectiveRead(Object.fromEntries(url.searchParams)),
          );
          return;
        }
        if (url.pathname === "/api/executions/request") {
          json(
            res,
            200,
            await business.executionRequest({
              scope: executionScope(url),
              jobId: url.searchParams.get("jobId"),
            }),
          );
          return;
        }
        if (url.pathname === "/api/executions/approval") {
          json(
            res,
            200,
            await business.executionApproval({
              scope: executionScope(url),
              approvalId: url.searchParams.get("approvalId"),
            }),
          );
          return;
        }
        if (url.pathname === "/api/executions/result") {
          json(
            res,
            200,
            await business.executionResult({
              scope: executionScope(url),
              jobId: url.searchParams.get("jobId"),
            }),
          );
          return;
        }
        if (url.pathname === "/api/search") {
          const query = platformQuery(url, [
            "q",
            "projectId",
            "limit",
            "offset",
            "includeTitles",
            "kind",
            "kinds",
            "appIds",
            "archived",
            "sort",
          ]);
          json(
            res,
            200,
            await business.search({
              query: query.value("q") ?? "",
              projectId: query.value("projectId"),
              limit: query.number("limit"),
              offset: query.number("offset"),
              includeTitles: query.boolean("includeTitles"),
              kind: query.value("kind"),
              kinds: platformArrayQuery(query.value("kinds")),
              appIds: platformArrayQuery(query.value("appIds")),
              archived: query.value("archived"),
              sort: query.value("sort"),
            }),
          );
          return;
        }
        const view =
          /^\/api\/application-view\/([a-z][a-z0-9.-]{2,80}@\d+\.\d+\.\d+)$/.exec(
            url.pathname.replace(/%40/gi, "@"),
          );
        if (view) {
          const html = await business.applicationView(view[1]);
          res.setHeader("Content-Security-Policy", applicationViewPolicy);
          res.setHeader("Permissions-Policy", applicationViewPermissions);
          sendBody(
            req,
            res,
            200,
            { "Content-Type": "text/html; charset=utf-8" },
            html,
          );
          return;
        }
        const asset = /^\/api\/(assets|attachments)\/([a-f0-9]{64})$/.exec(
          url.pathname,
        );
        if (asset) {
          const attachment = asset[1] === "attachments";
          const query = platformQuery(
            url,
            attachment ? ["projectId", "conversationId", "inputId"] : [],
          );
          const source = url.searchParams.size
            ? {
                projectId: query.value("projectId"),
                conversationId: query.value("conversationId"),
                inputId: query.value("inputId"),
              }
            : undefined;
          const file = await business.assetConditional(
            asset[2],
            attachment,
            source,
            req.headers["if-none-match"],
          );
          const etag = `"${asset[2]}"`;
          const resourceHeaders = {
            ETag: etag,
            "Cache-Control": "private, no-cache",
            "X-Content-Type-Options": "nosniff",
            ...(attachment ? messageAttachmentHeaders(file.mime) : {}),
          };
          if (file.notModified || etagMatches(req.headers["if-none-match"], etag)) {
            res.writeHead(304, resourceHeaders);
            res.end();
            return;
          }
          res.writeHead(200, {
            ...resourceHeaders,
            "Content-Type": file.mime,
            "Content-Length": String(file.bytes.byteLength),
          });
          res.end(file.bytes);
          return;
        }
        if (url.pathname === "/api/browser/desktop/stream") {
          const query = platformQuery(url, ["pageId"]);
          if (req.headers["x-morphz-token"] !== requestToken)
            throw new DomainError("forbidden", "浏览器通知身份已变化。");
          const controller = new AbortController();
          let closed = false,
            dispose: (() => void) | undefined;
          const close = () => {
            if (closed) return;
            closed = true;
            controller.abort();
            clearInterval(heartbeat);
            streams.delete(close);
            dispose?.();
            if (res.headersSent && !res.destroyed && !res.writableEnded)
              res.end();
          };
          // Network keepalive bytes only, never a page read or DOM capture.
          const heartbeat = setInterval(() => {
            if (!closed && res.headersSent) res.write(": keepalive\n\n");
          }, 15_000);
          res.on("close", close);
          streams.add(close);
          try {
            dispose = await business.observeBrowserDesktop(
              {
                pageId: query.value("pageId"),
                key: req.headers["x-desktop-key"],
              },
              (hint) => {
                if (closed) return;
                if (!res.headersSent) {
                  res.writeHead(200, {
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "no-cache, no-store, no-transform",
                    "X-Accel-Buffering": "no",
                    Connection: "keep-alive",
                  });
                  res.flushHeaders();
                }
                if (res.writableLength > 64 * 1024) {
                  close();
                  return;
                }
                res.write(`data: ${JSON.stringify(hint)}\n\n`);
              },
              close,
              controller.signal,
            );
            if (closed) {
              dispose();
              if (!res.headersSent && !res.destroyed)
                json(res, 503, { message: "浏览器通知连接已关闭。" });
            }
          } catch (error) {
            clearInterval(heartbeat);
            streams.delete(close);
            res.off("close", close);
            if (res.headersSent || res.writableEnded) close();
            else throw error;
          }
          return;
        }
        if (url.pathname === "/api/platform/terminal/stream") {
          platformQuery(url, ["scope"]);
          if (req.method !== "GET") {
            json(res, 405, { message: "Method not allowed" });
            return;
          }
          const encoded = url.searchParams.get("scope") ?? "";
          if (encoded.length > 8192)
            throw new DomainError("invalid", "终端订阅范围过大。");
          const scope = terminalChangeScopeSchema.parse(JSON.parse(encoded));
          const controller = new AbortController();
          let closed = false,
            dispose: (() => void) | undefined;
          const close = () => {
            if (closed) return;
            closed = true;
            controller.abort();
            clearInterval(heartbeat);
            streams.delete(close);
            dispose?.();
            if (!res.destroyed && !res.writableEnded) {
              if (res.headersSent) res.end();
              else
                json(res, 503, { message: "终端通知暂不可用，请重新连接。" });
            }
          };
          const heartbeat = setInterval(() => {
            if (!closed && res.headersSent) res.write(": keepalive\n\n");
          }, 15000);
          res.on("close", close);
          streams.add(close);
          const send = (value: TerminalChange) => {
            if (closed) return;
            if (!res.headersSent) {
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-store, no-transform",
                "X-Accel-Buffering": "no",
                Connection: "keep-alive",
              });
              res.flushHeaders();
            }
            if (res.writableLength > 16 * 1024) {
              close();
              return;
            }
            res.write(`data: ${JSON.stringify(value)}\n\n`);
          };
          try {
            dispose = await business.observeTerminalChanges(
              scope,
              send,
              close,
              controller.signal,
            );
            if (closed) dispose();
          } catch (error) {
            clearInterval(heartbeat);
            streams.delete(close);
            res.off("close", close);
            if (res.headersSent || res.writableEnded) close();
            else throw error;
          }
          return;
        }
        if (url.pathname === "/api/platform/channels/catalog") {
          platformQuery(url, []);
          json(res, 200, await business.channelCatalog());
          return;
        }
        if (url.pathname === "/api/platform/channels/accounts") {
          const query = platformQuery(url, [
            "conversationId",
            "limit",
            "afterUpdatedAt",
            "afterAccountId",
          ]);
          const conversationId = query.value("conversationId");
          if (conversationId) {
            if (
              query.value("limit") !== undefined ||
              query.value("afterUpdatedAt") !== undefined ||
              query.value("afterAccountId") !== undefined
            )
              throw new DomainError("invalid", "通道查询参数冲突。");
            json(
              res,
              200,
              await business.getChannelAccount({ conversationId }),
            );
            return;
          }
          const afterUpdatedAt = query.value("afterUpdatedAt");
          const afterAccountId = query.value("afterAccountId");
          if (Boolean(afterUpdatedAt) !== Boolean(afterAccountId))
            throw new DomainError("invalid", "通道分页游标不完整。");
          json(
            res,
            200,
            await business.listChannelAccounts({
              limit: query.number("limit"),
              ...(afterUpdatedAt && afterAccountId
                ? { afterUpdatedAt, afterAccountId }
                : {}),
            }),
          );
          return;
        }
        const channelAccountMatch =
          /^\/api\/platform\/channels\/accounts\/([a-zA-Z0-9._:@-]+)$/.exec(
            url.pathname,
          );
        if (channelAccountMatch) {
          platformQuery(url, []);
          const account = await business.getChannelAccount({
            accountId: decodeURIComponent(channelAccountMatch[1]!),
          });
          if (!account) throw new DomainError("not_found", "消息通道不存在。");
          json(res, 200, account);
          return;
        }
        const channelDeliveriesMatch =
          /^\/api\/platform\/channels\/accounts\/([a-zA-Z0-9._:@-]+)\/deliveries$/.exec(
            url.pathname,
          );
        if (channelDeliveriesMatch) {
          const query = platformQuery(url, [
            "limit",
            "afterCreatedAt",
            "afterDeliveryId",
            "runtimeInputId",
          ]);
          const afterCreatedAt = query.value("afterCreatedAt");
          const afterDeliveryId = query.value("afterDeliveryId");
          if (Boolean(afterCreatedAt) !== Boolean(afterDeliveryId))
            throw new DomainError("invalid", "投递记录分页游标不完整。");
          json(
            res,
            200,
            await business.listChannelDeliveries({
              accountId: decodeURIComponent(channelDeliveriesMatch[1]!),
              runtimeInputId: query.value("runtimeInputId"),
              limit: query.number("limit"),
              ...(afterCreatedAt && afterDeliveryId
                ? { afterCreatedAt, afterDeliveryId }
                : {}),
            }),
          );
          return;
        }
        const channelLoginMatch =
          /^\/api\/platform\/channels\/logins\/([a-zA-Z0-9._:@-]+)$/.exec(
            url.pathname,
          );
        if (channelLoginMatch) {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.getChannelLogin({
              loginId: decodeURIComponent(channelLoginMatch[1]!),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/channels/stream") {
          const query = platformQuery(url, ["loginId"]);
          const loginId = query.value("loginId");
          const controller = new AbortController();
          let closed = false,
            dispose: (() => void) | undefined;
          const close = () => {
            if (closed) return;
            closed = true;
            controller.abort();
            clearInterval(heartbeat);
            streams.delete(close);
            dispose?.();
            if (!res.destroyed && !res.writableEnded) {
              if (res.headersSent) res.end();
              else
                json(res, 503, {
                  code: "unavailable",
                  message: "通道事件流暂不可用，请重新连接。",
                });
            }
          };
          const heartbeat = setInterval(() => {
            if (!closed && res.headersSent) res.write(": keepalive\n\n");
          }, 15_000);
          res.on("close", close);
          streams.add(close);
          const send = (value: ChannelLiveEvent) => {
            if (closed) return;
            if (!res.headersSent) {
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-store, no-transform",
                "X-Accel-Buffering": "no",
                Connection: "keep-alive",
              });
              res.flushHeaders();
            }
            if (res.writableLength > 64 * 1024) {
              close();
              return;
            }
            res.write(`data: ${JSON.stringify(value)}\n\n`);
          };
          try {
            dispose = await business.observeChannelEvents(
              { kind: "channels", ...(loginId ? { loginId } : {}) },
              send,
              close,
              controller.signal,
            );
            if (closed) dispose();
          } catch (error) {
            clearInterval(heartbeat);
            streams.delete(close);
            res.off("close", close);
            if (res.headersSent || res.writableEnded) close();
            else throw error;
          }
          return;
        }
        if (url.pathname === "/api/platform/monitor/stream") {
          const query = platformQuery(url, ["projectId"]);
          const projectId = query.value("projectId");
          const controller = new AbortController();
          let closed = false,
            dispose: (() => void) | undefined;
          const close = () => {
            if (closed) return;
            closed = true;
            controller.abort();
            clearInterval(heartbeat);
            streams.delete(close);
            dispose?.();
            if (!res.destroyed && !res.writableEnded) {
              if (res.headersSent) res.end();
              else
                json(res, 503, {
                  code: "unavailable",
                  message: "监视器实时流暂不可用，请重新连接。",
                });
            }
          };
          const heartbeat = setInterval(() => {
            if (!closed && res.headersSent) res.write(": keepalive\n\n");
          }, 15_000);
          res.on("close", close);
          streams.add(close);
          const send = (value: MonitorLiveEvent) => {
            if (closed) return;
            if (!res.headersSent) {
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-store, no-transform",
                "X-Accel-Buffering": "no",
                Connection: "keep-alive",
              });
              res.flushHeaders();
            }
            if (res.writableLength > 64 * 1024) {
              close();
              return;
            }
            res.write(`data: ${JSON.stringify(value)}\n\n`);
          };
          try {
            dispose = business.observeMonitorEvents(
              { kind: "monitor", ...(projectId ? { projectId } : {}) },
              send,
              close,
              controller.signal,
            );
            if (closed) dispose();
          } catch (error) {
            clearInterval(heartbeat);
            streams.delete(close);
            res.off("close", close);
            if (res.headersSent || res.writableEnded) close();
            else throw error;
          }
          return;
        }
        if (url.pathname === "/api/platform/workspace/stream") {
          const query = platformQuery(url, ["domains"]);
          const includeDomains = query.value("domains") === "1";
          const controller = new AbortController();
          let closed = false,
            dispose: (() => void) | undefined;
          const close = () => {
            if (closed) return;
            closed = true;
            controller.abort();
            clearInterval(heartbeat);
            streams.delete(close);
            dispose?.();
            if (!res.destroyed && !res.writableEnded) {
              if (res.headersSent) res.end();
              else
                json(res, 503, {
                  code: "unavailable",
                  message: "变化通知暂不可用，请重新连接。",
                });
            }
          };
          // Transport keepalive only: no query, snapshot or state polling.
          const heartbeat = setInterval(() => {
            if (!closed && res.headersSent) res.write(": keepalive\n\n");
          }, 15_000);
          res.on("close", close);
          streams.add(close);
          const send = (value: WorkspaceChange) => {
            if (closed) return;
            if (!res.headersSent) {
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-store, no-transform",
                "X-Accel-Buffering": "no",
                Connection: "keep-alive",
              });
              res.flushHeaders();
            }
            if (res.writableLength > 64 * 1024) {
              close();
              return;
            }
            res.write(`data: ${JSON.stringify(value)}\n\n`);
          };
          try {
            dispose = await business.observeWorkspaceChanges(
              send,
              close,
              controller.signal,
              { includeDomains },
            );
            if (closed) dispose();
          } catch (error) {
            clearInterval(heartbeat);
            streams.delete(close);
            res.off("close", close);
            if (res.headersSent || res.writableEnded) close();
            else throw error;
          }
          return;
        }
        if (url.pathname === "/api/platform/runtime/stream") {
          platformQuery(url, []);
          const controller = new AbortController();
          let closed = false,
            dispose: (() => void) | undefined;
          const close = () => {
            if (closed) return;
            closed = true;
            controller.abort();
            clearInterval(heartbeat);
            streams.delete(close);
            dispose?.();
            if (!res.destroyed && !res.writableEnded) {
              if (res.headersSent) res.end();
              else
                json(res, 503, {
                  code: "unavailable",
                  message: "运行状态推送暂不可用，请重新连接。",
                });
            }
          };
          // Transport keepalive only: no query, snapshot or state polling.
          const heartbeat = setInterval(() => {
            if (!closed && res.headersSent) res.write(": keepalive\n\n");
          }, 15_000);
          res.on("close", close);
          streams.add(close);
          const send = (value: RuntimeStatusFrame) => {
            if (closed) return;
            if (!res.headersSent) {
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-store, no-transform",
                "X-Accel-Buffering": "no",
                Connection: "keep-alive",
              });
              res.flushHeaders();
            }
            if (res.writableLength > 4 * 1024 * 1024) {
              close();
              return;
            }
            res.write(`data: ${JSON.stringify(value)}\n\n`);
          };
          try {
            dispose = await business.observeRuntimeStatus(
              send,
              close,
              controller.signal,
              options.identity ? async () => {
                const current = await options.identity!.authenticateShared(req.headers.cookie);
                if (!current || current.sessionHash !== authentication?.sessionHash ||
                  current.access.principalId !== access.principalId ||
                  current.access.actantId !== access.actantId)
                  throw new DomainError("forbidden", "运行状态会话已失效。");
              } : undefined,
            );
            if (closed) dispose();
          } catch (error) {
            clearInterval(heartbeat);
            streams.delete(close);
            res.off("close", close);
            if (res.headersSent || res.writableEnded) close();
            else throw error;
          }
          return;
        }
        const platformStream =
          /^\/api\/platform\/projects\/([a-zA-Z0-9_-]+)\/conversations\/([a-zA-Z0-9_-]+)\/stream$/.exec(
            url.pathname,
          );
        if (platformStream) {
          const streamQuery = platformQuery(url, ["discussionId"]);
          const discussionId = streamQuery.value("discussionId");
          const controller = new AbortController();
          let closed = false,
            dispose: (() => void) | undefined;
          let previous = new Map<string, string>(),
            connection: boolean | undefined,
            discussionActivity: ConversationStream["discussionActivity"];
          const close = () => {
            if (closed) return;
            closed = true;
            controller.abort();
            clearInterval(heartbeat);
            streams.delete(close);
            dispose?.();
            if (res.headersSent) res.end();
          };
          const heartbeat = setInterval(() => {
            if (!closed && res.headersSent) res.write(": keepalive\n\n");
          }, 15_000);
          res.on("close", close);
          streams.add(close);
          const send = (value: ConversationStream) => {
            if (closed) return;
            if (!res.headersSent) {
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-store, no-transform",
                "X-Accel-Buffering": "no",
                Connection: "keep-alive",
              });
              res.flushHeaders();
            }
            const next = new Map(
              value.messages.map((m) => [m.id, JSON.stringify(m)]),
            );
            const messages = value.messages.filter(
                (m) => previous.get(m.id) !== next.get(m.id),
              ),
              removed = [...previous.keys()].filter((id) => !next.has(id));
            if (
              connection === value.connected &&
              discussionActivity === value.discussionActivity &&
              !messages.length &&
              !removed.length
            )
              return;
            if (res.writableLength > 4 * 1024 * 1024) {
              close();
              return;
            }
            res.write(
              `data: ${JSON.stringify({ connected: value.connected, reset: connection === undefined, removed, messages, discussionActivity: value.discussionActivity })}\n\n`,
            );
            previous = next;
            connection = value.connected;
            discussionActivity = value.discussionActivity;
          };
          try {
            dispose = await business.observePlatformConversation(
              {
                projectId: platformStream[1],
                conversationId: platformStream[2],
                ...(discussionId ? { discussionId } : {}),
              },
              send,
              close,
              controller.signal,
            );
            if (closed) dispose();
          } catch (error) {
            clearInterval(heartbeat);
            streams.delete(close);
            res.off("close", close);
            if (res.headersSent || res.writableEnded) {
              close();
              return;
            }
            throw error;
          }
          return;
        }
      }
      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        if (
          !bearerAuth &&
          (!req.headers.origin ||
            !origins.has(req.headers.origin) ||
            !applicationTokenMatches(req.headers, requestToken))
        ) {
          json(res, 403, {
            message: "请求验证已失效，请重新连接后再试。",
            code: "forbidden",
          });
          return;
        }
        if (url.pathname === "/api/platform/collaborators") {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.createCollaborator(await jsonBody(req, 32 * 1024)),
          );
          return;
        }
        const collaboratorUpdateMatch =
          /^\/api\/platform\/collaborators\/([a-zA-Z0-9_-]+)\/update$/.exec(
            url.pathname,
          );
        if (collaboratorUpdateMatch) {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.updateCollaborator(
              collaboratorUpdateMatch[1]!,
              await jsonBody(req, 32 * 1024),
            ),
          );
          return;
        }
        const collaboratorRevokeMatch =
          /^\/api\/platform\/collaborators\/([a-zA-Z0-9_-]+)\/revoke$/.exec(
            url.pathname,
          );
        if (collaboratorRevokeMatch) {
          if (req.headers["content-type"] && !isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.revokeCollaborator(collaboratorRevokeMatch[1]!),
          );
          return;
        }
        const collaboratorInvocationCancelMatch =
          /^\/api\/platform\/collaborators\/invocations\/([a-zA-Z0-9_-]+)\/cancel$/.exec(
            url.pathname,
          );
        if (collaboratorInvocationCancelMatch) {
          if (req.headers["content-type"] && !isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.cancelCollaboratorInvocation(
              collaboratorInvocationCancelMatch[1]!,
            ),
          );
          return;
        }
        const collaboratorInvokeMatch =
          /^\/api\/platform\/collaborators\/([a-zA-Z0-9_-]+)\/invoke$/.exec(
            url.pathname,
          );
        if (collaboratorInvokeMatch) {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const rawBody = await jsonBody(req, 128 * 1024);
          const payload =
            rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
              ? { ...rawBody, collaboratorId: collaboratorInvokeMatch[1]! }
              : rawBody;
          json(res, 200, await business.invokeCollaborator(payload));
          return;
        }
        if (url.pathname === "/api/platform/collaborators/bridge/sessions") {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const meta = parseBridgeMetaHeaders(req);
          json(
            res,
            200,
            await business.reportCollaboratorBridgeSessions(
              await jsonBody(req, 128 * 1024),
              meta,
            ),
          );
          return;
        }
        const collaboratorBridgeReportMatch =
          /^\/api\/platform\/collaborators\/bridge\/invocations\/([a-zA-Z0-9_-]+)\/report$/.exec(
            url.pathname,
          );
        if (collaboratorBridgeReportMatch) {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.reportCollaboratorBridgeInvocation(
              collaboratorBridgeReportMatch[1]!,
              await jsonBody(req, 256 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/api-tokens") {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.createApiToken(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        const apiTokenRevokeMatch =
          /^\/api\/platform\/api-tokens\/([a-zA-Z0-9_-]+)\/revoke$/.exec(
            url.pathname,
          );
        if (apiTokenRevokeMatch) {
          if (req.headers["content-type"] && !isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.revokeApiToken(apiTokenRevokeMatch[1]!),
          );
          return;
        }
        if (url.pathname === "/api/platform/web-search-settings") {
          platformQuery(url, []);
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const request = await cognitiveJsonBody(req, 4096);
          json(res, 200, await business.updateWebSearchSettings(request));
          return;
        }
        if (
          url.pathname === "/api/platform/monitor/read" ||
          url.pathname === "/api/platform/monitor/control"
        ) {
          platformQuery(url, []);
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const request = await jsonBody(req, 4096);
          const controller = new AbortController();
          const abort = () => {
            if (!res.writableEnded) controller.abort();
          };
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            const payload =
              url.pathname === "/api/platform/monitor/read"
                ? await business.monitorRead(request, controller.signal)
                : await business.monitorControl(request, controller.signal);
            if (!controller.signal.aborted) json(res, 200, payload);
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
          return;
        }
        if (
          url.pathname === "/api/platform/cognition/read" ||
          url.pathname === "/api/platform/cognition/frame" ||
          url.pathname === "/api/platform/cognition/search" ||
          url.pathname === "/api/platform/cognition/mutate"
        ) {
          platformQuery(url, []);
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const request = await jsonBody(req, 8192);
          const controller = new AbortController();
          const abort = () => {
            if (!res.writableEnded) controller.abort();
          };
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            const payload =
              url.pathname === "/api/platform/cognition/read"
                ? await business.cognitionRead(request, controller.signal)
                : url.pathname === "/api/platform/cognition/frame"
                  ? await business.cognitionFrame(request, controller.signal)
                  : url.pathname === "/api/platform/cognition/search"
                    ? await business.cognitionSearch(request, controller.signal)
                    : await business.cognitionMutate(request, controller.signal);
            if (!controller.signal.aborted) json(res, 200, payload);
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
          return;
        }
        if (url.pathname === "/api/composer-preferences") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const request = await jsonBody(req, 2048);
          if (
            !allowCloudOwnerSessionSettings &&
            typeof request === "object" && request && "field" in request &&
            request.field === "approval"
          )
            throw new DomainError("forbidden", "当前连接不能同步审批方式。");
          json(res, 200, business.updateComposerPreferences(request));
          return;
        }
        if (url.pathname === "/api/principal-authority/policy") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          if (!allowCloudOwnerSessionSettings)
            throw new DomainError("forbidden", "当前连接不能修改默认审批策略。");
          const request = await jsonBody(req, 2048);
          json(res, 200, await business.updatePrincipalAuthorityPolicy(request));
          return;
        }
        if (url.pathname === "/api/principal-authority/leases/revoke") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const request = await jsonBody(req, 2048);
          json(res, 200, await business.revokePrincipalAuthorityLease(request));
          return;
        }
        if (url.pathname === "/api/principal-authority/leases/revoke-all") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const request = await jsonBody(req, 2048);
          json(
            res,
            200,
            await business.revokeAllPrincipalAuthorityLeases(request),
          );
          return;
        }
        const commentDiscussionOperation =
          /^\/api\/platform\/discussions\/(list|read|history|message)$/.exec(
            url.pathname,
          );
        if (commentDiscussionOperation) {
          const value = await jsonBody(req, 32 * 1024);
          json(
            res,
            200,
            await (commentDiscussionOperation[1] === "list"
              ? business.platformCommentDiscussions(value)
              : commentDiscussionOperation[1] === "read"
                ? business.platformCommentDiscussion(value)
                : commentDiscussionOperation[1] === "message"
                  ? business.platformCommentDiscussionContent(value)
                  : business.platformCommentDiscussionHistory(value)),
          );
          return;
        }
        if (url.pathname === "/api/terminals/commands") {
          json(
            res,
            200,
            await business.terminalCommand(await jsonBody(req, 32768)),
          );
          return;
        }
        if (url.pathname === "/api/terminals/open") {
          json(
            res,
            200,
            await business.terminalOpen(await jsonBody(req, 8192)),
          );
          return;
        }
        if (
          url.pathname.startsWith("/api/platform/app-private-store/") ||
          url.pathname.startsWith("/api/platform/cognitive-app-sdk/") ||
          url.pathname.startsWith("/api/platform/sharing/")
        ) {
          const allRoutes = [
            ...Object.entries(appPrivateStoreApplicationRoutes),
            ...Object.entries(cognitiveAppSdkApplicationRoutes),
            ...Object.entries(sharingApplicationRoutes),
          ];
          const matched = allRoutes.find(([, entry]) => entry.path === url.pathname);
          if (!matched) throw new DomainError("not_found", "接口不存在。");
          const [method] = matched;
          platformQuery(url, []);
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const maxBytes =
            method === "cognitive-app-sdk.package.install"
              ? 96 * 1024 * 1024
              : 512 * 1024;
          const payload = await cognitiveJsonBody(req, maxBytes);
          let result: unknown;
          switch (method) {
            case "app-private-store.get":
              result = await business.appPrivateStoreGet(payload);
              break;
            case "app-private-store.set":
              result = await business.appPrivateStoreSet(payload);
              break;
            case "app-private-store.remove":
              result = await business.appPrivateStoreRemove(payload);
              break;
            case "app-private-store.list":
              result = await business.appPrivateStoreList(payload);
              break;
            case "cognitive-app-sdk.trust-policy.get":
              result = await business.cognitiveAppSdkTrustPolicyGet(payload);
              break;
            case "cognitive-app-sdk.trust-policy.set":
              result = await business.cognitiveAppSdkTrustPolicySet(payload);
              break;
            case "cognitive-app-sdk.privacy-projection.read":
              result = await business.cognitiveAppSdkPrivacyProjectionRead(payload);
              break;
            case "cognitive-app-sdk.async-jobs.list":
              result = await business.cognitiveAppSdkAsyncJobsList(payload);
              break;
            case "cognitive-app-sdk.async-jobs.get":
              result = await business.cognitiveAppSdkAsyncJobsGet(payload);
              break;
            case "cognitive-app-sdk.async-jobs.cancel":
              result = await business.cognitiveAppSdkAsyncJobsCancel(payload);
              break;
            case "cognitive-app-sdk.blobs.begin-upload":
              result = await business.cognitiveAppBlobBeginUpload(payload);
              break;
            case "cognitive-app-sdk.blobs.open-read-url":
              result = await business.cognitiveAppBlobOpenReadUrl(payload);
              break;
            case "cognitive-app-sdk.blobs.list":
              result = await business.cognitiveAppBlobList(payload);
              break;
            case "cognitive-app-sdk.blobs.stat":
              result = await business.cognitiveAppBlobStat(payload);
              break;
            case "cognitive-app-sdk.blobs.delete":
              result = await business.cognitiveAppBlobDelete(payload);
              break;
            case "cognitive-app-sdk.transport-config.get":
              result = await business.cognitiveAppSdkTransportConfigGet(payload);
              break;
            case "cognitive-app-sdk.transport-config.set":
              result = await business.cognitiveAppSdkTransportConfigSet(payload);
              break;
            case "cognitive-app-sdk.package.install":
              result = await business.cognitiveAppSdkPackageInstall(payload);
              break;
            case "cognitive-app-sdk.oauth.start":
              result = await business.cognitiveAppSdkOAuthStart(payload);
              break;
            case "cognitive-app-sdk.oauth.complete":
              result = await business.cognitiveAppSdkOAuthComplete(payload);
              break;
            case "cognitive-app-sdk.oauth.status":
              result = await business.cognitiveAppSdkOAuthStatus(payload);
              break;
            case "sharing.members.list":
              result = await business.sharingMembersList(payload);
              break;
            case "sharing.members.create":
              result = await business.sharingMembersCreate(payload);
              break;
            case "sharing.members.update":
              result = await business.sharingMembersUpdate(payload);
              break;
            case "sharing.members.pause":
              result = await business.sharingMembersPause(payload);
              break;
            case "sharing.members.resume":
              result = await business.sharingMembersResume(payload);
              break;
            case "sharing.members.revoke":
              result = await business.sharingMembersRevoke(payload);
              break;
            case "sharing.members.delete":
              result = await business.sharingMembersDelete(payload);
              break;
            case "sharing.invitations.list":
              result = await business.sharingInvitationsList(payload);
              break;
            case "sharing.invitations.create":
              result = await business.sharingInvitationsCreate(payload);
              break;
            case "sharing.invitations.revoke":
              result = await business.sharingInvitationsRevoke(payload);
              break;
            case "sharing.channels.available":
              result = await business.sharingChannelsAvailable(payload);
              break;
            case "sharing.channels.wechat.start":
              result = await business.sharingChannelsWechatStart(payload);
              break;
            case "sharing.channels.wechat.get":
              result = await business.sharingChannelsWechatGet(payload);
              break;
            case "sharing.channels.wechat.cancel":
              result = await business.sharingChannelsWechatCancel(payload);
              break;
            case "sharing.channels.wechat.verify":
              result = await business.sharingChannelsWechatVerify(payload);
              break;
            case "sharing.channels.unbind":
              result = await business.sharingChannelsUnbind(payload);
              break;
            case "sharing.usage.summary":
              result = await business.sharingUsageSummary(payload);
              break;
            default:
              throw new DomainError("not_found", "接口不存在。");
          }
          json(res, 200, result);
          return;
        }
        if (url.pathname.startsWith("/api/platform/cognitive-apps/")) {
          const route = Object.values(cognitiveAppApplicationRoutes).find(
            (entry) => entry.path === url.pathname,
          );
          if (!route) throw new DomainError("not_found", "接口不存在。");
          platformQuery(url, []);
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.cognitiveApp(
              route.method,
              await cognitiveJsonBody(
                req,
                route.method === "install" ? 16 * 1024 * 1024 : 512 * 1024,
              ),
            ),
          );
          return;
        }
        if (url.pathname.startsWith("/api/platform/cognitive-app-views/")) {
          const route = Object.values(cognitiveAppViewApplicationRoutes).find(
            (entry) => entry.path === url.pathname,
          );
          if (!route) throw new DomainError("not_found", "接口不存在。");
          platformQuery(url, []);
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.cognitiveAppView(
              route.method,
              await cognitiveJsonBody(req, 512 * 1024),
            ),
          );
          return;
        }
        const scriptEditor =
          /^\/api\/platform\/scripts\/editor\/(head|page|detail)$/.exec(
            url.pathname,
          );
        if (url.pathname === "/api/session-permissions/update") {
          if (!allowSessionPolicyWrite)
            throw new DomainError(
              "forbidden",
              "审批方式只能由本机本人调整；团队与远端会话暂为只读。",
            );
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.updateSessionPermissions(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/session-execution-target/rename") {
          if (!allowSessionPolicyWrite)
            throw new DomainError("forbidden", "当前身份不能重命名执行节点。");
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.renameSessionTarget(await jsonBody(req, 2048)),
          );
          return;
        }
        if (url.pathname === "/api/session-evaluation/update") {
          if (!allowCloudOwnerSessionSettings)
            throw new DomainError(
              "forbidden",
              "会话模型只能由本机本人调整；团队与远端暂为只读。",
            );
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.updateSessionEvaluation(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/session-context-budget/update") {
          if (!allowCloudOwnerSessionSettings)
            throw new DomainError(
              "forbidden",
              "共享上下文容量只能在本机本人界面调整。",
            );
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.updateSessionContextBudget(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (scriptEditor) {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const raw = await jsonBody(req, 16 * 1024);
          json(
            res,
            200,
            scriptEditor[1] === "head"
              ? await business.readPlatformScriptEditorHead(raw)
              : scriptEditor[1] === "page"
                ? await business.readPlatformScriptEditorPage(raw)
                : await business.readPlatformScriptEditorDetail(raw),
          );
          return;
        }
        if (url.pathname === "/api/reader/ocr") {
          json(
            res,
            200,
            await business.readingOcr(await jsonBody(req, 32 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/reader/commands") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.commandPlatformReader(
              await jsonBody(req, 32 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/bookmarks/commands") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.commandBookmark(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/platform/apps/install") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.installUiPackage(
              await jsonBody(req, 2 * 1024 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/apps/uninstall") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.uninstallUiPackage(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (url.pathname.startsWith("/api/platform/app-views/")) {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const command = await jsonBody(req, 80 * 1024);
          const action = url.pathname.slice("/api/platform/app-views/".length);
          const result =
            action === "launch"
              ? await business.launchPlatformAppView(command)
              : action === "save"
                ? await business.savePlatformAppView(command)
                : action === "close"
                  ? await business.closePlatformAppView(command)
                  : null;
          if (!result)
            throw new DomainError("not_found", "应用窗口操作不存在。");
          json(res, 200, result);
          return;
        }
        if (url.pathname === "/api/platform/messages") {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const command = await jsonBody(req, 1024 * 1024);
          if (
            !allowCloudOwnerSessionSettings &&
            typeof command === "object" && command && "operation" in command &&
            typeof command.operation === "object" && command.operation &&
            "permissionMode" in command.operation
          )
            throw new DomainError("forbidden", "当前连接不能设置本次发送的审批方式。");
          json(res, 202, await business.platformMessage(command));
          return;
        }
        if (url.pathname.startsWith("/api/platform/channels/")) {
          if (
            req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
            "application/json"
          ) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const payload = await jsonBody(req, 64 * 1024);
          if (url.pathname === "/api/platform/channels/logins") {
            json(res, 200, await business.startChannelLogin(payload));
            return;
          }
          const verifyMatch =
            /^\/api\/platform\/channels\/logins\/([a-zA-Z0-9._:@-]+)\/verify-code$/.exec(
              url.pathname,
            );
          if (verifyMatch) {
            json(
              res,
              200,
              await business.submitChannelVerifyCode({
                ...(typeof payload === "object" && payload ? payload : {}),
                loginId: decodeURIComponent(verifyMatch[1]!),
              }),
            );
            return;
          }
          const cancelMatch =
            /^\/api\/platform\/channels\/logins\/([a-zA-Z0-9._:@-]+)\/cancel$/.exec(
              url.pathname,
            );
          if (cancelMatch) {
            json(
              res,
              200,
              await business.cancelChannelLogin({
                loginId: decodeURIComponent(cancelMatch[1]!),
              }),
            );
            return;
          }
          if (url.pathname === "/api/platform/channels/accounts/update") {
            json(res, 200, await business.updateChannelAccount(payload));
            return;
          }
          if (url.pathname === "/api/platform/channels/accounts/delete") {
            json(res, 200, await business.deleteChannelAccount(payload));
            return;
          }
          if (url.pathname === "/api/platform/channels/accounts/claim") {
            json(res, 200, await business.claimChannelAccountManual(payload));
            return;
          }
          if (url.pathname === "/api/platform/channels/accounts/claim-code") {
            json(res, 200, await business.regenerateChannelClaimCode(payload));
            return;
          }
          if (url.pathname === "/api/platform/channels/deliveries/retry") {
            json(res, 200, await business.retryChannelDelivery(payload));
            return;
          }
          throw new DomainError("not_found", "通道操作不存在。");
        }
        if (url.pathname === "/api/platform/conversations/update") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.updatePlatformConversation(
              await jsonBody(req, 16 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/objects/annotate") {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.annotatePlatformObject(
              await jsonBody(req, 32 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/objects/rename") {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.renamePlatformObject(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (
          url.pathname === "/api/platform/interactive/rows" ||
          url.pathname === "/api/platform/interactive/patch"
        ) {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const payload = await jsonBody(
            req,
            url.pathname.endsWith("/rows") ? 16 * 1024 : 3 * 1024 * 1024,
          );
          json(
            res,
            200,
            url.pathname.endsWith("/rows")
              ? await business.queryPlatformInteractiveRows(payload)
              : await business.patchPlatformInteractiveRows(payload),
          );
          return;
        }
        if (
          url.pathname === "/api/platform/documents" ||
          url.pathname === "/api/platform/documents/import" ||
          url.pathname === "/api/platform/documents/revise" ||
          url.pathname === "/api/platform/images" ||
          url.pathname === "/api/platform/images/revise" ||
          url.pathname === "/api/platform/interactive" ||
          url.pathname === "/api/platform/interactive/revise"
        ) {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const payload = await jsonBody(
            req,
            url.pathname === "/api/platform/documents/import"
              ? 9 * 1024 * 1024
              : 3 * 1024 * 1024,
          );
          json(
            res,
            200,
            url.pathname.startsWith("/api/platform/images")
              ? url.pathname.endsWith("/revise")
                ? await business.revisePlatformImage(payload)
                : await business.createPlatformImage(payload)
              : url.pathname.startsWith("/api/platform/interactive")
                ? url.pathname.endsWith("/revise")
                  ? await business.revisePlatformInteractive(payload)
                  : await business.createPlatformInteractive(payload)
                : url.pathname.endsWith("/import")
                  ? await business.importPlatformDocument(payload)
                  : url.pathname.endsWith("/revise")
                    ? await business.revisePlatformDocument(payload)
                    : await business.createPlatformDocument(payload),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.createPlatformScript(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/update") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.updatePlatformScript(await jsonBody(req, 32 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/rename") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.renamePlatformScript(await jsonBody(req, 16 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/items") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.createPlatformScriptItem(
              await jsonBody(req, 3 * 1024 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/items/revise") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.revisePlatformScriptItem(
              await jsonBody(req, 3 * 1024 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/items/restore") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.restorePlatformScriptItem(
              await jsonBody(req, 16 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/items/workflow") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.transitionPlatformScriptWorkflow(
              await jsonBody(req, 16 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/reviews") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.changePlatformScriptReview(
              await jsonBody(req, 32 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/candidates/decide") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.decidePlatformScriptCandidate(
              await jsonBody(req, 16 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/scripts/exports") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.recordPlatformScriptExport(
              await jsonBody(req, 256 * 1024),
            ),
          );
          return;
        }
        if (url.pathname === "/api/platform/spaces/ensure") {
          platformQuery(url, []);
          json(res, 200, await business.ensurePlatformSpaces());
          return;
        }
        if (
          url.pathname === "/api/platform/projects" ||
          url.pathname === "/api/platform/projects/rename" ||
          url.pathname === "/api/platform/projects/update" ||
          url.pathname === "/api/platform/projects/state" ||
          url.pathname === "/api/platform/projects/app-links" ||
          url.pathname === "/api/platform/projects/app-links/remove" ||
          url.pathname === "/api/platform/tasks" ||
          url.pathname === "/api/platform/tasks/revise" ||
          url.pathname === "/api/platform/tasks/respond" ||
          url.pathname === "/api/platform/tasks/comment" ||
          url.pathname === "/api/platform/tasks/deliver" ||
          url.pathname === "/api/platform/tasks/review" ||
          url.pathname === "/api/platform/tasks/complete" ||
          url.pathname === "/api/platform/tasks/run-request" ||
          url.pathname === "/api/platform/tasks/reorder" ||
          url.pathname === "/api/platform/tasks/reorder-selection" ||
          url.pathname === "/api/platform/content/move" ||
          url.pathname === "/api/platform/content/move-new-project" ||
          url.pathname === "/api/platform/content/archive" ||
          url.pathname === "/api/platform/content/unarchive" ||
          url.pathname === "/api/platform/content/pin" ||
          url.pathname === "/api/platform/content/star" ||
          url.pathname === "/api/platform/content/tags" ||
          url.pathname === "/api/platform/content/purge" ||
          url.pathname === "/api/platform/content/import-attachment" ||
          url.pathname === "/api/platform/work/relations" ||
          url.pathname === "/api/platform/work/relations/update" ||
          url.pathname === "/api/platform/work/relations/unlink"
        ) {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const payload = await jsonBody(
            req,
            url.pathname === "/api/platform/tasks/reorder-selection"
              ? 64 * 1024
              : 16 * 1024,
          );
          json(
            res,
            200,
            url.pathname === "/api/platform/tasks"
              ? await business.createPlatformTask(payload)
              : url.pathname === "/api/platform/tasks/revise"
                ? await business.revisePlatformTask(payload)
                : url.pathname === "/api/platform/tasks/respond"
                  ? await business.respondPlatformTask(payload)
                  : url.pathname === "/api/platform/tasks/comment"
                    ? await business.commentPlatformTask(payload)
                    : url.pathname === "/api/platform/tasks/deliver"
                      ? await business.deliverPlatformTask(payload)
                      : url.pathname === "/api/platform/tasks/review"
                      ? await business.reviewPlatformTask(payload)
                      : url.pathname === "/api/platform/tasks/complete"
                    ? await business.completePlatformTask(payload)
                    : url.pathname === "/api/platform/tasks/run-request"
                      ? await business.requestPlatformTaskRun(payload)
                      : url.pathname === "/api/platform/tasks/reorder"
                        ? await business.reorderPlatformTask(payload)
                        : url.pathname ===
                            "/api/platform/tasks/reorder-selection"
                          ? await business.reorderPlatformTaskSelection(payload)
                          : url.pathname === "/api/platform/content/move"
                            ? await business.movePlatformContent(payload)
                            : url.pathname ===
                                "/api/platform/content/move-new-project"
                              ? await business.createPlatformProjectForContent(
                                  payload,
                                )
                              : url.pathname === "/api/platform/content/archive"
                                ? await business.archivePlatformContent(payload)
                                : url.pathname ===
                                    "/api/platform/content/unarchive"
                                  ? await business.unarchivePlatformContent(
                                      payload,
                                    )
                                  : url.pathname ===
                                      "/api/platform/content/pin"
                                    ? await business.pinPlatformContent(payload)
                                    : url.pathname ===
                                        "/api/platform/content/star"
                                      ? await business.starPlatformContent(
                                          payload,
                                        )
                                      : url.pathname ===
                                          "/api/platform/content/tags"
                                        ? await business.updatePlatformContentTags(
                                            payload,
                                          )
                                        : url.pathname ===
                                          "/api/platform/content/purge"
                                      ? await business.purgePlatformContent(
                                          payload,
                                        )
                                      : url.pathname ===
                                          "/api/platform/content/import-attachment"
                                        ? await business.importPlatformContentAttachment(
                                            payload,
                                          )
                                        : url.pathname ===
                                            "/api/platform/work/relations"
                                ? await business.linkPlatformWork(payload)
                                : url.pathname ===
                                    "/api/platform/work/relations/update"
                                  ? await business.updatePlatformWorkRelation(
                                      payload,
                                    )
                                : url.pathname ===
                                    "/api/platform/work/relations/unlink"
                                  ? await business.unlinkPlatformWork(payload)
                                : url.pathname ===
                                    "/api/platform/projects/state"
                                  ? await business.changePlatformProjectState(
                                      payload,
                                    )
                                  : url.pathname ===
                                      "/api/platform/projects/update"
                                    ? await business.updatePlatformProject(
                                        payload,
                                      )
                                    : url.pathname ===
                                        "/api/platform/projects/app-links"
                                      ? await business.upsertPlatformProjectAppLink(
                                          payload,
                                        )
                                      : url.pathname ===
                                          "/api/platform/projects/app-links/remove"
                                        ? await business.removePlatformProjectAppLink(
                                            payload,
                                          )
                                        : url.pathname ===
                                            "/api/platform/projects/rename"
                                          ? await business.renamePlatformProject(
                                              payload,
                                            )
                                          : await business.createPlatformProject(
                                              payload,
                                            ),
          );
          return;
        }
        if (url.pathname === "/api/identity/logout") {
          if (options.identity && authentication)
            await options.identity.logout(authentication.sessionHash);
          browserViewers.close(browserOwner());
          if (options.identity)
            res.setHeader(
              "Set-Cookie",
              [
                options.identity.cookieName,
                options.identity.legacyCookieName,
              ].map(
                (name) =>
                  `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${options.publicOrigin ? "; Secure" : ""}`,
              ),
            );
          json(res, 200, { disconnected: true });
          return;
        }
        if (
          [
            "/api/keychain/secrets",
            "/api/keychain/import",
            "/api/keychain/delete",
            "/api/keychain/fulfill-request",
          ].includes(url.pathname) &&
          options.allowCloudOwnerModelSettings &&
          options.cloudProxyAuth
        ) {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const controller = new AbortController();
          const abort = () => {
            if (!res.writableEnded) controller.abort();
          };
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            const payload = await jsonBody(req, 64 * 1024);
            const result =
              url.pathname === "/api/keychain/secrets"
                ? await business.keychainPut(payload, controller.signal)
                : url.pathname === "/api/keychain/import"
                  ? await business.keychainImport(payload, controller.signal)
                  : url.pathname === "/api/keychain/delete"
                    ? await business.keychainDelete(payload, controller.signal)
                    : await business.keychainFulfillSecretRequest(
                        payload,
                        controller.signal,
                      );
            if (!controller.signal.aborted) json(res, 200, result);
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
          return;
        }
        if (
          ["/api/model-settings/read", "/api/model-settings/update"].includes(
            url.pathname,
          ) &&
          options.allowCloudOwnerModelSettings &&
          options.cloudProxyAuth
        ) {
          const isWrite = url.pathname === "/api/model-settings/update";
          if (isWrite && req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const controller = new AbortController();
          const abort = () => {
            if (!res.writableEnded) controller.abort();
          };
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            const payload = isWrite ? await jsonBody(req, 64 * 1024) : undefined;
            const result = await business.modelSettings(
              payload,
              controller.signal,
              isWrite,
            );
            if (!controller.signal.aborted) json(res, 200, result);
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
          return;
        }
        if (
          ["/api/connection/check", "/api/connection/configure"].includes(
            url.pathname,
          )
        ) {
          const controller = new AbortController();
          const abort = () => {
            if (!res.writableEnded) controller.abort();
          };
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            // HTTP callers may inspect, but never reconfigure a host's local credentials.
            if (url.pathname.endsWith("configure"))
              throw new DomainError(
                "forbidden",
                "请在本机 Morphz 中设置连接；远端中心请联系管理员。",
              );
            const result = await business.connectionDetails(controller.signal);
            if (!controller.signal.aborted)
              json(res, 200, {
                ...result,
                configurable: false,
                endpoint: undefined,
                version: undefined,
                modelSettingsAvailable:
                  options.allowCloudOwnerModelSettings && options.cloudProxyAuth
                    ? true
                    : undefined,
              });
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
          return;
        }
        if (url.pathname === "/api/notifications") {
          json(
            res,
            200,
            await business.controlNotifications(await jsonBody(req, 20000)),
          );
          return;
        }
        if (
          [
            "/api/speech/transcribe",
            "/api/speech/synthesize",
            "/api/speech/stream",
          ].includes(url.pathname)
        ) {
          const controller = new AbortController(),
            abort = () => {
              if (!res.writableEnded) controller.abort();
            };
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            if (url.pathname.endsWith("stream")) {
              const result = await business.speechStream(
                await jsonBody(req, 40000),
                controller.signal,
              );
              if (!controller.signal.aborted) json(res, 200, result);
            } else if (url.pathname.endsWith("transcribe")) {
              if (req.headers["content-type"] !== "audio/wav")
                throw new DomainError("invalid", "需要 WAV 录音。");
              const result = await business.transcribe(
                {
                  scope: speechScope(req),
                  data: await body(req, maxSpeechSegmentBytes),
                },
                controller.signal,
              );
              if (!controller.signal.aborted) json(res, 200, result);
            } else {
              const data = z
                .object({ text: z.string() })
                .strict()
                .parse(await jsonBody(req, 16000));
              const wav = await business.synthesize(
                { scope: speechScope(req), text: data.text },
                controller.signal,
              );
              if (!controller.signal.aborted) {
                res.writeHead(200, { "Content-Type": "audio/wav" });
                res.end(wav);
              }
            }
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
          return;
        }
        if (
          [
            "/api/browser/desktop/register",
            "/api/browser/desktop/exchange",
          ].includes(url.pathname)
        ) {
          json(
            res,
            200,
            await business.browserRegister(
              {
                key: req.headers["x-desktop-key"],
                data: await jsonBody(req, 500000),
              },
              url.pathname.endsWith("exchange"),
            ),
          );
          return;
        }
        if (
          url.pathname === "/api/import/pdf" ||
          url.pathname === "/api/import/reading"
        ) {
          json(
            res,
            201,
            await (
              url.pathname.endsWith("/reading")
                ? business.importReading.bind(business)
                : business.importPdf.bind(business)
            )({
              commandId: req.headers["x-command-id"],
              projectId: req.headers["x-project-id"],
              relativePath: decodeURIComponent(
                z.string().parse(req.headers["x-source-path"]),
              ),
              data: await body(
                req,
                url.pathname.endsWith("/reading")
                  ? maxReadingFileBytes
                  : maxPdfBytes,
              ),
            }),
          );
          return;
        }
        if (url.pathname === "/api/platform/routines") {
          if(!isJsonContentType(req.headers["content-type"])) {
            json(res,415,{message:"需要 JSON 请求。"});
            return;
          }
          json(res,200,await business.routine(await jsonBody(req,32768)));
          return;
        }
        if (
          ["/api/objectives/control", "/api/schedules/control"].includes(
            url.pathname,
          )
        ) {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await (url.pathname === "/api/schedules/control"
              ? business.scheduleControl(await jsonBody(req, 16384))
              : business.objectiveControl(await jsonBody(req, 131072))),
          );
          return;
        }
        if (url.pathname === "/api/user-input/read") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.readUserInputTarget(await jsonBody(req, 16384)),
          );
          return;
        }
        if (url.pathname === "/api/session-files/read") {
          const contentType = (req.headers["content-type"] ?? "")
            .split(";")[0]
            ?.trim()
            .toLowerCase();
          if (contentType !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          const payload = await jsonBody(req, 16384);
          const controller = new AbortController();
          const abort = () => controller.abort();
          req.on("aborted", abort);
          res.on("close", abort);
          try {
            const file = await business.readSessionTargetFile(
              payload && typeof payload === "object" && !Array.isArray(payload)
                ? {
                    ...payload,
                    localOpenTargetId: req.headers["x-morphz-local-open-target"],
                  }
                : payload,
              controller.signal,
            );
            if (controller.signal.aborted || res.destroyed || res.writableEnded) {
              if ("kind" in file && file.kind === "stream")
                await file.body.cancel().catch(() => {});
              return;
            }
            if ("kind" in file && file.kind !== "stream") {
              res.setHeader("Cache-Control", "private, no-store");
              json(res, 200, file);
              return;
            }
            if ("kind" in file && file.kind === "stream" && payload &&
                typeof payload === "object" && "delivery" in payload && payload.delivery === "browser") {
              const ticket = downloads.reserve(file, access.principalId, requestToken);
              if (!ticket) {
                json(res, 429, { message: "待下载的文件过多，请稍后重试。" });
                return;
              }
              res.writeHead(202, { "X-Morphz-Download-Ticket": ticket, "Content-Length": "0" });
              res.end();
              return;
            }
            await sendSessionFile(res, file);
            return;
          } finally {
            req.off("aborted", abort);
            res.off("close", abort);
          }
        }
        if (url.pathname === "/api/executions/computer") {
          if (req.headers["content-type"] !== "application/json") {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          res.setHeader("Cache-Control", "no-store");
          json(
            res,
            200,
            await business.executionComputer(await jsonBody(req, 32768)),
          );
          return;
        }
        if (url.pathname === "/api/executions/control") {
          if (!isJsonContentType(req.headers["content-type"])) {
            json(res, 415, { message: "需要 JSON 请求。" });
            return;
          }
          json(
            res,
            200,
            await business.executionControl(await jsonBody(req, 262144)),
          );
          return;
        }
        if (task) {
          const data = z
            .object({
              run: z.number(),
              revision: z.number(),
              action: z.string(),
            })
            .strict()
            .parse(await jsonBody(req, 4096));
          json(res, 200, await business.taskControl({ id: task[1], ...data }));
          return;
        }
        const input = /^\/api\/inputs\/([a-zA-Z0-9_-]+)\/(send|cancel)$/.exec(
          url.pathname,
        );
        if (input) {
          json(
            res,
            202,
            input[2] === "send"
              ? await business.sendInput(input[1])
              : await business.cancelInput(input[1]),
          );
          return;
        }
        if (url.pathname === "/api/attachments") {
          const name = decodeURIComponent(
            String(req.headers["x-file-name"] ?? "").slice(0, 1200),
          );
          const declaredMime =
            typeof req.headers["x-file-mime"] === "string"
              ? req.headers["x-file-mime"].slice(0, 128)
              : undefined;
          json(
            res,
            201,
            await business.addAttachment({
              name,
              ...(declaredMime ? { mime: declaredMime } : {}),
              data: await body(req, maxMessageAttachmentBytes),
            }),
          );
          return;
        }
        if (url.pathname === "/api/assets") {
          json(
            res,
            201,
            await business.addAsset(await body(req, 6 * 1024 * 1024)),
          );
          return;
        }
        if (url.pathname === "/api/profile") {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.updateProfile(await jsonBody(req, 8192)),
          );
          return;
        }
        if (url.pathname === "/api/profile/avatar/clear") {
          platformQuery(url, []);
          json(
            res,
            200,
            await business.clearProfileAvatar(await jsonBody(req, 1024)),
          );
          return;
        }
        if (url.pathname === "/api/profile/avatar") {
          const query = platformQuery(url, [
            "subject",
            "commandId",
            "expectedRevision",
          ]);
          json(
            res,
            200,
            await business.setProfileAvatar({
              subject: query.value("subject"),
              commandId: query.value("commandId"),
              expectedRevision: query.number("expectedRevision"),
              data: await body(req, 4 * 1024 * 1024),
            }),
          );
          return;
        }
      }
      if (url.pathname.startsWith("/api/")) {
        json(res, 404, { message: "接口不存在。" });
        return;
      }
      if (!["GET", "HEAD"].includes(req.method ?? "")) {
        json(res, 405, { message: "不支持这个方法。" });
        return;
      }
      const decoded = decodeURIComponent(url.pathname),
        target = resolve(
          options.webRoot,
          "." + (decoded === "/" ? "/index.html" : decoded),
        ),
        rel = relative(options.webRoot, target);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        json(res, 403, { message: "路径不可访问。" });
        return;
      }
      try {
        const info = await stat(target);
        if (!info.isFile()) throw new Error("not a file");
        const file = await readFile(target);
        const immutableAsset =
          url.pathname.startsWith("/assets/") ||
          url.pathname.startsWith("/pdfjs/") ||
          url.pathname.startsWith("/ocr-runtime/");
        const fileExt = extname(target).toLowerCase();
        const cacheControl = immutableAsset
          ? "public, max-age=31536000, immutable"
          : fileExt === ".html"
            ? "no-cache, no-store, must-revalidate"
            : "no-cache";
        sendBody(
          req,
          res,
          200,
          {
            "Content-Type":
              resourceMime[fileExt] ?? "application/octet-stream",
            "Cache-Control": cacheControl,
            "Content-Security-Policy": appStaticContentSecurityPolicy(url.pathname),
          },
          file,
        );
      } catch {
        json(res, 404, {
          message:
            "页面不存在。首次运行请先 npm run build，或使用 npm run dev。",
        });
      }
    } catch (error) {
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        res.end();
        return;
      }
      const failure = applicationFailure(error);
      if (failure.status === 500)
        console.error(
          "Workspace request failed:",
          error instanceof Error ? error.message : "unknown error",
        );
      json(res, failure.status, {
        code: failure.code,
        message: failure.message,
        ...(failure.commandId === undefined
          ? {}
          : { commandId: failure.commandId }),
        ...(failure.details === undefined
          ? {}
          : { details: failure.details }),
      });
    }
  });
  if (localTabSocket)
    mountTabSocket(server, hosts, origins, browserViewers, streams, token, options);
  server.once("close", () => {
    downloads.close();
    browserViewers.close();
  });
  if (options.port === 0) {
    let localPort = 0;
    server.on("listening", () => {
      const address = server.address();
      if (!address || typeof address === "string") return;
      for (const hostname of ["127.0.0.1", "localhost"]) {
        const previous = new URL(`http://${hostname}:${localPort}`);
        origins.delete(previous.origin);
        hosts.delete(previous.host);
        const actual = new URL(`http://${hostname}:${address.port}`);
        origins.add(actual.origin);
        hosts.add(actual.host);
      }
      localPort = address.port;
    });
  }
  return Object.assign(server, {
    closeStreams: () => {
      closing = true;
      downloads.close();
      browserViewers.close();
      for (const close of streams) close();
      application.speechStreams.close();
    },
  });
}
import { applicationTokenMatches } from "../../../packages/core/src/application-names.js";
