import {
  extractAgentRouteFromPathname,
  readWorkspaceAgentMeta,
} from "./cloud-workspace-agent.js";
import { t } from "./i18n/index.js";

export interface HostedWebsiteContext {
  pathname: string;
  cloudWorkspaceProjection?: boolean;
  hasDesktopBridge: boolean;
}

function isAppSubpathWebsite(pathname: string): boolean {
  if (pathname === "/app" || pathname.startsWith("/app/")) {
    return true;
  }
  const route = extractAgentRouteFromPathname(pathname);
  if (route.basePath === "/app") return true;
  return readWorkspaceAgentMeta()?.basePath === "/app";
}

export function hostedWebsiteHomeHref(
  input: HostedWebsiteContext,
): string | undefined {
  if (input.hasDesktopBridge || input.cloudWorkspaceProjection !== true) {
    return undefined;
  }
  if (isAppSubpathWebsite(input.pathname)) {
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
  return isAppSubpathWebsite(input.pathname)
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
    throw new Error(t("common_b.hostedNav.logoutFailed"));
  }
  window.location.assign(redirectTarget);
}
