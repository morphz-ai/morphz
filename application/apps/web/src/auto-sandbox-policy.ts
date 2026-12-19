import type { CloudSandboxStatus } from "./desktop.js";

const SANDBOX_SUPPRESSED_KEY_PREFIX = "morphz:sandbox-auto-enable-suppressed:";

export type AutoSandboxTarget = {
  id: string;
  name: string;
  kind?: string | null;
  status?: string | null;
  workspaceRoot?: string | null;
};

export type AutoSandboxDecision =
  | { kind: "none" }
  | { kind: "bind_target"; targetId: string }
  | { kind: "enable_sandbox" };

export function isCloudSandboxTarget(target: {
  name?: string | null;
  workspaceRoot?: string | null;
}): boolean {
  const trimmed = target.name?.trim() ?? "";
  return (
    trimmed === "Cloud Sandbox" ||
    (target.workspaceRoot === "/workspace" &&
      (trimmed === "Edge Workspace" || /^[0-9a-f]{12,64}$/iu.test(trimmed)))
  );
}

export function isAutoSandboxTargetOnline(status?: string | null): boolean {
  return status === "online" || status === "ready";
}

export function resolveAutoSandboxDecision(input: {
  cloudWorkspace: boolean;
  canUpdate: boolean;
  currentTargetId?: string | null;
  targets: readonly AutoSandboxTarget[];
  manualOverride?: boolean;
  localEdgeTargetId?: string | null;
  desktopEdgeBusy?: boolean;
  suppressedByUser?: boolean;
  alreadyAttemptedEnable?: boolean;
}): AutoSandboxDecision {
  if (!input.cloudWorkspace || !input.canUpdate || input.manualOverride) {
    return { kind: "none" };
  }
  const selectable = input.targets.filter(
    (target) => target.kind !== "in_process_local" && target.id !== "local",
  );
  if (
    input.currentTargetId &&
    selectable.some((target) => target.id === input.currentTargetId)
  ) {
    return { kind: "none" };
  }
  if (
    input.localEdgeTargetId &&
    selectable.some(
      (target) =>
        target.id === input.localEdgeTargetId &&
        isAutoSandboxTargetOnline(target.status),
    )
  ) {
    return { kind: "none" };
  }
  if (selectable.length > 0) {
    const onlineNonSandbox = selectable.filter(
      (target) =>
        !isCloudSandboxTarget(target) &&
        isAutoSandboxTargetOnline(target.status),
    );
    if (onlineNonSandbox.length > 0) {
      return { kind: "none" };
    }
    const sandboxTargets = selectable.filter(isCloudSandboxTarget);
    if (
      sandboxTargets.length > 0 &&
      (sandboxTargets.length === 1 ||
        sandboxTargets.length === selectable.length)
    ) {
      const preferred =
        sandboxTargets.find((target) =>
          isAutoSandboxTargetOnline(target.status),
        ) ?? sandboxTargets[0]!;
      return { kind: "bind_target", targetId: preferred.id };
    }
    return { kind: "none" };
  }
  if (
    !input.desktopEdgeBusy &&
    !input.suppressedByUser &&
    !input.alreadyAttemptedEnable
  ) {
    return { kind: "enable_sandbox" };
  }
  return { kind: "none" };
}

function suppressedStorageKey(scope?: string | null): string {
  const normalized = scope?.trim() || "default";
  return `${SANDBOX_SUPPRESSED_KEY_PREFIX}${normalized}`;
}

export function isCloudSandboxAutoEnableSuppressed(
  scope?: string | null,
): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(suppressedStorageKey(scope)) === "1";
  } catch {
    return false;
  }
}

export function setCloudSandboxAutoEnableSuppressed(
  suppressed: boolean,
  scope?: string | null,
): void {
  if (typeof window === "undefined") return;
  try {
    const key = suppressedStorageKey(scope);
    if (suppressed) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {}
}

import { scopeCloudFetch } from "./cloud-workspace-agent.js";
import { t } from "./i18n/index.js";

async function readCloudJson<T>(
  url: string,
  init?: RequestInit,
  fallback = t("common_a.sandbox.requestFailed"),
): Promise<T> {
  const res = await scopeCloudFetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const payload = (await res.json().catch(() => ({}))) as {
    error?: { message?: string };
    message?: string;
  } & T;
  if (!res.ok) {
    throw new Error(payload?.error?.message || payload?.message || fallback);
  }
  return payload;
}

export async function fetchCloudSandboxStatus(): Promise<CloudSandboxStatus> {
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  if (cloudBridge?.getSandboxStatus) {
    return cloudBridge.getSandboxStatus();
  }
  return readCloudJson<CloudSandboxStatus>(
    "/api/cloud/sandbox",
    { method: "GET" },
    t("common_a.sandbox.readStatusFailed"),
  );
}

export async function triggerCloudSandboxAction(
  action: "enable" | "wake" | "checkpoint" | "disable",
  fallbackError: string,
): Promise<CloudSandboxStatus> {
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  if (cloudBridge?.sandboxAction) {
    return cloudBridge.sandboxAction(action, {});
  }
  return readCloudJson<CloudSandboxStatus>(
    `/api/cloud/sandbox/${action}`,
    { method: "POST", body: "{}" },
    fallbackError,
  );
}

export async function autoEnableCloudSandboxIfCurrent(
  isCurrent: () => boolean,
  getStatus = fetchCloudSandboxStatus,
  enable = () =>
    triggerCloudSandboxAction("enable", t("common_a.sandbox.autoEnableFailed")),
): Promise<"stale" | "enabled" | "already_enabled" | "unavailable"> {
  if (!isCurrent()) return "stale";
  const status = await getStatus();
  if (!isCurrent()) return "stale";
  if (!status.available) return "unavailable";
  if (status.enabled) return "already_enabled";
  if (!status.quota?.sandboxEnabled || (status.quota.maxSandboxes ?? 0) <= 0)
    return "unavailable";
  await enable();
  return "enabled";
}
