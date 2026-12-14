export interface WorkspaceAgentMeta {
  agentId: string;
  title?: string;
  sourceKind?: string;
  isDefault?: boolean;
  basePath: string;
}

const VALID_AGENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

function hasDesktopApplicationBridge(win: Window | undefined): boolean {
  if (!win) return false;
  return Boolean((win as Window & { morphzDesktop?: { application?: unknown } }).morphzDesktop?.application);
}

function normalizeBasePath(raw?: string | null): string {
  if (!raw || raw === "/") return "/";
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed || trimmed === "/") return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function extractAgentRouteFromPathname(pathname: string): {
  agentId: string | null;
  basePath: string;
} {
  const clean = String(pathname || "/");
  const appMatch = /^\/app\/a\/([^/]+)(?:\/|$)/u.exec(clean);
  if (appMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(appMatch[1]);
      if (VALID_AGENT_ID_PATTERN.test(decoded)) {
        return { agentId: decoded, basePath: "/app" };
      }
    } catch {
      // ignore malformed URL encoding
    }
  }
  const rootMatch = /^\/a\/([^/]+)(?:\/|$)/u.exec(clean);
  if (rootMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(rootMatch[1]);
      if (VALID_AGENT_ID_PATTERN.test(decoded)) {
        return { agentId: decoded, basePath: "/" };
      }
    } catch {
      // ignore malformed URL encoding
    }
  }
  const basePath = clean === "/app" || clean.startsWith("/app/") ? "/app" : "/";
  return { agentId: null, basePath };
}

export function readWorkspaceAgentMeta(
  win: Window | undefined = typeof window === "undefined" ? undefined : window,
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
): WorkspaceAgentMeta | null {
  if (!win || hasDesktopApplicationBridge(win)) {
    return null;
  }
  const routeInfo = extractAgentRouteFromPathname(win.location?.pathname ?? "/");
  const metaEl = doc?.querySelector?.('meta[name="morphz-workspace-agent"]');
  const rawContent = metaEl?.getAttribute?.("content");
  if (rawContent) {
    try {
      const parsed = JSON.parse(rawContent) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawId = typeof parsed.agentId === "string" ? parsed.agentId.trim() : "";
        if (rawId && VALID_AGENT_ID_PATTERN.test(rawId)) {
          return {
            agentId: rawId,
            title: typeof parsed.title === "string" ? parsed.title : undefined,
            sourceKind: typeof parsed.sourceKind === "string" ? parsed.sourceKind : undefined,
            isDefault: typeof parsed.isDefault === "boolean" ? parsed.isDefault : undefined,
            basePath: normalizeBasePath(
              typeof parsed.basePath === "string" ? parsed.basePath : routeInfo.basePath,
            ),
          };
        }
      }
    } catch {
      // fallback to pathname below
    }
  }
  if (routeInfo.agentId) {
    return {
      agentId: routeInfo.agentId,
      basePath: routeInfo.basePath,
    };
  }
  return null;
}

export function buildWorkspaceAgentHref(agentId: string, basePath = "/"): string {
  const cleanId = String(agentId ?? "").trim();
  if (!cleanId) return normalizeBasePath(basePath);
  const normBase = normalizeBasePath(basePath);
  const prefix = normBase === "/" ? "" : normBase;
  return `${prefix}/a/${encodeURIComponent(cleanId)}/`;
}

function isSameOriginApiPath(
  inputUrl: string,
  currentOrigin?: string,
): { matched: true; parsed: URL; isRelative: boolean } | { matched: false } {
  const raw = String(inputUrl ?? "");
  if (!raw) return { matched: false };
  const isRelative = raw.startsWith("/");
  const baseOrigin = currentOrigin || "https://morphz.local";
  try {
    const parsed = new URL(raw, baseOrigin);
    if (!isRelative && currentOrigin && parsed.origin !== currentOrigin) {
      return { matched: false };
    }
    if (!isRelative && !currentOrigin) {
      return { matched: false };
    }
    if (parsed.pathname === "/api" || parsed.pathname.startsWith("/api/")) {
      return { matched: true, parsed, isRelative };
    }
  } catch {
    return { matched: false };
  }
  return { matched: false };
}

export function scopeCloudApiUrl(
  url: string,
  win: Window | undefined = typeof window === "undefined" ? undefined : window,
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
): string {
  const meta = readWorkspaceAgentMeta(win, doc);
  if (!meta?.agentId) return url;
  const currentOrigin = win?.location?.origin;
  const check = isSameOriginApiPath(url, currentOrigin);
  if (!check.matched) return url;
  if (!check.parsed.searchParams.has("morphz_agent_id")) {
    check.parsed.searchParams.set("morphz_agent_id", meta.agentId);
  }
  if (check.isRelative) {
    return `${check.parsed.pathname}${check.parsed.search}${check.parsed.hash}`;
  }
  return check.parsed.toString();
}

export function scopeCloudFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  win: Window | undefined = typeof window === "undefined" ? undefined : window,
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const meta = readWorkspaceAgentMeta(win, doc);
  if (!meta?.agentId) {
    return fetchImpl(input, init);
  }
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const check = isSameOriginApiPath(rawUrl, win?.location?.origin);
  if (!check.matched) {
    return fetchImpl(input, init);
  }
  const headers = new Headers(
    init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined),
  );
  if (!headers.has("X-Morphz-Agent-Id")) {
    headers.set("X-Morphz-Agent-Id", meta.agentId);
  }
  return fetchImpl(input, {
    ...init,
    headers,
  });
}
