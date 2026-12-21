import type { DesktopCloudAccountInfo } from "./desktop.js";

export function formatCloudAccountLabel(
  account: Pick<DesktopCloudAccountInfo, "userId" | "githubLogin" | "displayName" | "identities"> | null | undefined,
): string {
  if (!account) return "";
  if (typeof account.githubLogin === "string" && account.githubLogin.trim()) {
    return `@${account.githubLogin.trim()}`;
  }
  if (typeof account.displayName === "string" && account.displayName.trim()) {
    return account.displayName.trim();
  }
  const first = account.identities?.[0];
  if (first?.displayHandle) return `@${first.displayHandle}`;
  if (first?.displayName) return first.displayName;
  return account.userId?.trim() || "";
}

export function resolveCloudAccountId(
  account: Pick<DesktopCloudAccountInfo, "userId" | "githubId" | "workspaceAgentId"> | null | undefined,
): string {
  if (!account) return "";
  if (typeof account.githubId === "number" && Number.isFinite(account.githubId) && account.githubId > 0) {
    return `u-${account.githubId}`;
  }
  return account.userId?.trim() || account.workspaceAgentId?.trim() || "";
}
