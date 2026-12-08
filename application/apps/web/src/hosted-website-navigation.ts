export interface HostedWebsiteContext {
  pathname: string;
  cloudWorkspaceProjection?: boolean;
  hasDesktopBridge: boolean;
}

export function hostedWebsiteHomeHref(
  input: HostedWebsiteContext,
): string | undefined {
  if (input.hasDesktopBridge || input.cloudWorkspaceProjection !== true) {
    return undefined;
  }
  if (input.pathname === "/app" || input.pathname.startsWith("/app/")) {
    return "/?home=1";
  }
  return undefined;
}

export function hostedWebsiteLogoutTarget(
  input: HostedWebsiteContext,
): string | undefined {
  if (input.hasDesktopBridge || input.cloudWorkspaceProjection !== true) {
    return undefined;
  }
  return input.pathname === "/app" || input.pathname.startsWith("/app/")
    ? "/login"
    : "/";
}

export async function logoutHostedWebWorkspace(
  redirectTarget: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl("/auth/logout", {
    method: "POST",
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw new Error("退出登录失败，请稍后重试。");
  }
  window.location.assign(redirectTarget);
}
