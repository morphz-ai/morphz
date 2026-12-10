import type {
  StartupPreloadHandle,
  StartupPreloadResult,
  StartupScopeHint,
} from "./startup-preload-hint.js";
import {
  fallbackCellDirectToSameOrigin,
  resolveCellUrlMaybeSync,
} from "./cell-direct.js";

const STARTUP_SCOPE_HINT_KEY = "morphz:startup-scope-hint";
const SCOPE_ID_PATTERN = /^[0-9a-zA-Z_-]{8,64}$/;

type PreloadWindow = Window & {
  morphzDesktop?: {
    application?: unknown;
    cloud?: { initialWelcomePending?: boolean };
  };
  localStorage?: Storage;
};

function readScopeHint(storage: Storage | undefined): StartupScopeHint | null {
  try {
    const raw = storage?.getItem(STARTUP_SCOPE_HINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      projectId?: unknown;
      conversationId?: unknown;
    } | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.projectId !== "string" ||
      !SCOPE_ID_PATTERN.test(parsed.projectId) ||
      typeof parsed.conversationId !== "string" ||
      !SCOPE_ID_PATTERN.test(parsed.conversationId)
    ) {
      return null;
    }
    return {
      projectId: parsed.projectId,
      conversationId: parsed.conversationId,
    };
  } catch {
    return null;
  }
}

const COLD_START_ERROR_CODES = new Set([
  "runtime_parking",
  "cloud_runtime_unavailable",
  "edge_runtime_sleeping",
  "runtime_not_ready",
  "workspace_not_ready",
  "workspace_not_running",
  "workspace_admission_unavailable",
  "workspace_service_unavailable",
  "workspace_unavailable",
  "workspace_response_lost",
  "runtime_response_lost",
  "startup_timeout",
  "storage_busy",
]);

export function isColdStartErrorCode(code?: string): boolean {
  return typeof code === "string" && COLD_START_ERROR_CODES.has(code);
}

async function parseErrorResponse(response: Response): Promise<{
  message: string;
  code?: string;
}> {
  let message =
    response.status === 401 ? "登录状态已失效，请重新登录。" : "请求失败。";
  let code: string | undefined;
  try {
    const failure = (await response.json()) as {
      message?: unknown;
      code?: unknown;
      error?: unknown;
    };
    const nestedError =
      failure?.error && typeof failure.error === "object"
        ? (failure.error as { code?: unknown; message?: unknown })
        : null;
    if (typeof failure?.code === "string") code = failure.code;
    else if (typeof nestedError?.code === "string") code = nestedError.code;
    else if (typeof failure?.error === "string") code = failure.error;

    if (typeof failure?.message === "string" && failure.message.trim()) {
      message = failure.message;
    } else if (
      typeof nestedError?.message === "string" &&
      nestedError.message.trim()
    ) {
      message = nestedError.message;
    }
  } catch {
    /* Non-JSON error bodies fall back to generic status messages. */
  }
  if (!code && (response.status === 502 || response.status === 503 || response.status === 504)) {
    code = "workspace_unavailable";
  }
  if (isColdStartErrorCode(code)) {
    message = "云端工作空间正在唤醒中，请稍候…";
  }
  return { message, code };
}

export function startStartupPreload(
  win: PreloadWindow | undefined = typeof window === "undefined"
    ? undefined
    : (window as PreloadWindow),
  fetchImpl: typeof fetch | undefined = typeof fetch === "undefined"
    ? undefined
    : fetch,
): StartupPreloadHandle | null {
  if (!win || win.morphzDesktop?.application || typeof fetchImpl !== "function") {
    return null;
  }
  const hint = readScopeHint(win.localStorage);
  let url = "/api/platform/bootstrap";
  if (hint) {
    const query = new URLSearchParams({
      projectId: hint.projectId,
      conversationId: hint.conversationId,
    });
    url += `?${query.toString()}`;
  }
  const controller = new AbortController();
  const maybeTarget = resolveCellUrlMaybeSync(url);
  const startFetch = async (targetUrl: string): Promise<Response> => {
    const isDirect = targetUrl !== url;
    const reqInit: RequestInit = {
      method: "GET",
      credentials: isDirect ? "include" : "same-origin",
      headers: {
        Accept: "application/json",
        "X-Morphz-Startup": "1",
      },
      signal: controller.signal,
    };
    try {
      return await fetchImpl(targetUrl, reqInit);
    } catch (err) {
      if (isDirect && !controller.signal.aborted) {
        fallbackCellDirectToSameOrigin();
        return await fetchImpl(url, {
          ...reqInit,
          credentials: "same-origin",
        });
      }
      throw err;
    }
  };
  const responsePromise =
    typeof maybeTarget === "string"
      ? startFetch(maybeTarget)
      : maybeTarget.then(startFetch);
  const promise: Promise<StartupPreloadResult> = (async () => {
    try {
      const response = await responsePromise;
      if (!response.ok) {
        const failure = await parseErrorResponse(response);
        return {
          ok: false,
          status: response.status,
          message: failure.message,
          ...(failure.code ? { code: failure.code } : {}),
        };
      }
      return {
        ok: true,
        value: await response.json(),
      };
    } catch {
      return { ok: false, networkError: true };
    }
  })();

  const handle: StartupPreloadHandle = {
    scopeKey: hint ? `${hint.projectId}:${hint.conversationId}` : "",
    controller,
    promise,
  };
  win.__morphzStartupPreload = handle;
  return handle;
}

if (typeof window !== "undefined") {
  const win = window as PreloadWindow;
  let resolvedSplashTheme: "dark" | "light" = "light";
  if (document.documentElement?.dataset) {
    let storedAppearance: string | null = null;
    try {
      storedAppearance = win.localStorage?.getItem("morphz:appearance-hint") ?? null;
    } catch {}
    const systemDark =
      window.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true;
    const forceWelcomeDark = Boolean(win.morphzDesktop?.cloud?.initialWelcomePending);
    resolvedSplashTheme = forceWelcomeDark
      ? "dark"
      : storedAppearance === "dark"
        ? "dark"
        : storedAppearance === "light"
          ? "light"
          : systemDark
            ? "dark"
            : "light";
    if (document.documentElement.dataset.startupPaint === "splash") {
      document.documentElement.dataset.splashTheme = resolvedSplashTheme;
    }
  }
  const reducedMotion =
    document.documentElement?.dataset?.appMotion === "reduce" ||
    window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  let desktopCloudHint = false;
  if (win.morphzDesktop) {
    try {
      desktopCloudHint =
        win.localStorage?.getItem("morphz:desktop-cloud-mode-hint") === "cloud";
    } catch {}
  }
  const shouldWarmButterfly =
    !reducedMotion &&
    (!win.morphzDesktop ||
      Boolean(win.morphzDesktop?.cloud?.initialWelcomePending) ||
      desktopCloudHint);
  if (shouldWarmButterfly) {
    void import("./startup-butterfly-engine.js")
      .then((mod) =>
        mod.preloadStartupButterflyAssets?.({ theme: resolvedSplashTheme }),
      )
      .catch(() => {});
  }
  startStartupPreload();
}
