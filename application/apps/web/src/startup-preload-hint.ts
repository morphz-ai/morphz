import { readWorkspaceAgentMeta } from "./cloud-workspace-agent.js";

export const STARTUP_SCOPE_HINT_KEY = "morphz:startup-scope-hint";
const SCOPE_ID_PATTERN = /^[0-9a-zA-Z_-]{8,64}$/;

function resolveStartupScopeHintStorageKey(): string {
  const agentId = readWorkspaceAgentMeta()?.agentId;
  return agentId ? `${STARTUP_SCOPE_HINT_KEY}:${agentId}` : STARTUP_SCOPE_HINT_KEY;
}

export type StartupScopeHint = {
  projectId: string;
  conversationId: string;
};

export type StartupPreloadResult =
  | { ok: true; value: unknown }
  | {
      ok: false;
      status: number;
      message: string;
      code?: string;
      networkError?: false;
    }
  | { ok: false; networkError: true };

export type StartupPreloadHandle = {
  scopeKey: string;
  controller: AbortController;
  promise: Promise<StartupPreloadResult>;
};

declare global {
  interface Window {
    __morphzStartupPreload?: StartupPreloadHandle;
  }
}

function isValidScopeId(value: unknown): value is string {
  return typeof value === "string" && SCOPE_ID_PATTERN.test(value);
}

export function startupScopeKey(scope: StartupScopeHint | null): string {
  return scope ? `${scope.projectId}:${scope.conversationId}` : "";
}

export function readStartupScopeHint(
  storage: Pick<Storage, "getItem"> | undefined = typeof localStorage === "undefined"
    ? undefined
    : localStorage,
): StartupScopeHint | null {
  try {
    const raw = storage?.getItem(resolveStartupScopeHintStorageKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      projectId?: unknown;
      conversationId?: unknown;
    } | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !isValidScopeId(parsed.projectId) ||
      !isValidScopeId(parsed.conversationId)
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

export function writeStartupScopeHint(
  scope: StartupScopeHint | null,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = typeof localStorage === "undefined"
    ? undefined
    : localStorage,
): void {
  try {
    if (!storage) return;
    if (
      scope &&
      isValidScopeId(scope.projectId) &&
      isValidScopeId(scope.conversationId)
    ) {
      storage.setItem(
        resolveStartupScopeHintStorageKey(),
        JSON.stringify({
          projectId: scope.projectId,
          conversationId: scope.conversationId,
        }),
      );
      return;
    }
    storage.removeItem(resolveStartupScopeHintStorageKey());
  } catch {
    /* Non-critical hint storage failure never blocks workspace startup. */
  }
}

export function clearStartupScopeHint(
  storage: Pick<Storage, "removeItem"> | undefined = typeof localStorage === "undefined"
    ? undefined
    : localStorage,
): void {
  try {
    storage?.removeItem(resolveStartupScopeHintStorageKey());
  } catch {
    /* Ignore restricted storage during logout/auth fallback. */
  }
}
