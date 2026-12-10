export interface CellDirectMeta {
  origin: string;
  ticket: string;
}

const META_NAME = "morphz-cell-direct";
const BRIDGE_TIMEOUT_MS = 2500;

let activeOrigin = "";
let bridgeDisabled = false;
let pendingReady: Promise<string> | null = null;

function isDesktopHost(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as { morphzDesktop?: { application?: unknown } };
  return Boolean(w.morphzDesktop?.application);
}

export function readCellDirectMeta(): CellDirectMeta | null {
  if (typeof document === "undefined" || isDesktopHost()) return null;
  const el = document.querySelector(`meta[name="${META_NAME}"]`);
  const raw = el?.getAttribute("content")?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { origin?: unknown; ticket?: unknown } | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.origin !== "string" ||
      typeof parsed.ticket !== "string" ||
      !parsed.ticket.trim()
    ) {
      return null;
    }
    const url = new URL(parsed.origin.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }
    return {
      origin: url.origin,
      ticket: parsed.ticket.trim(),
    };
  } catch {
    return null;
  }
}

export function isCellDirectPath(path: string): boolean {
  if (!path.startsWith("/api/")) return false;
  if (
    path === "/api/cloud" ||
    path.startsWith("/api/cloud/") ||
    path === "/api/auth" ||
    path.startsWith("/api/auth/") ||
    path === "/api/application-view" ||
    path.startsWith("/api/application-view/")
  ) {
    return false;
  }
  return true;
}

export function fallbackCellDirectToSameOrigin(): void {
  activeOrigin = "";
  bridgeDisabled = true;
}

export async function ensureCellDirectReady(): Promise<string> {
  if (bridgeDisabled || isDesktopHost()) return "";
  if (activeOrigin) return activeOrigin;
  if (pendingReady) return await pendingReady;

  const meta = readCellDirectMeta();
  if (!meta) return "";

  pendingReady = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS);
      let res: Response;
      try {
        res = await globalThis.fetch(`${meta.origin}/auth/cell-bridge`, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticket: meta.ticket }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        bridgeDisabled = true;
        return "";
      }
      activeOrigin = meta.origin;
      return activeOrigin;
    } catch {
      bridgeDisabled = true;
      return "";
    } finally {
      pendingReady = null;
    }
  })();

  return await pendingReady;
}

export function resolveCellUrlSync(path: string): string {
  if (bridgeDisabled || !activeOrigin || !isCellDirectPath(path)) {
    return path;
  }
  return `${activeOrigin}${path}`;
}

export function resolveCellUrlMaybeSync(path: string): string | Promise<string> {
  if (!isCellDirectPath(path) || bridgeDisabled || isDesktopHost()) {
    return path;
  }
  if (activeOrigin) {
    return `${activeOrigin}${path}`;
  }
  if (!readCellDirectMeta()) {
    return path;
  }
  return ensureCellDirectReady().then((origin) =>
    origin ? `${origin}${path}` : path,
  );
}

export async function resolveCellUrl(path: string): Promise<string> {
  const res = resolveCellUrlMaybeSync(path);
  return typeof res === "string" ? res : await res;
}

export function cellFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  if (typeof input !== "string") {
    return globalThis.fetch(input, init);
  }
  const maybe = resolveCellUrlMaybeSync(input);
  if (typeof maybe === "string") {
    if (maybe === input) {
      return globalThis.fetch(input, init);
    }
    return fetchWithSameOriginFallback(input, maybe, init);
  }
  return maybe.then((resolved) => {
    if (resolved === input) {
      return globalThis.fetch(input, init);
    }
    return fetchWithSameOriginFallback(input, resolved, init);
  });
}

async function fetchWithSameOriginFallback(
  originalPath: string,
  directUrl: string,
  init?: RequestInit,
): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  try {
    return await globalThis.fetch(directUrl, {
      ...init,
      credentials: "include",
    });
  } catch (err) {
    if ((method === "GET" || method === "HEAD") && !init?.signal?.aborted) {
      fallbackCellDirectToSameOrigin();
      return await globalThis.fetch(originalPath, init);
    }
    throw err;
  }
}

export function clearCellDirectSession(): void {
  const origin = activeOrigin;
  fallbackCellDirectToSameOrigin();
  if (!origin || typeof globalThis.fetch !== "function") return;
  void globalThis
    .fetch(`${origin}/auth/cell-bridge/logout`, {
      method: "POST",
      credentials: "include",
      keepalive: true,
    })
    .catch(() => {});
}
