import { t, getLocale, DEFAULT_LOCALE } from "../../i18n/index.js";

export type DesktopPlatform = "darwin" | "win32" | "linux";

export function detectDesktopPlatform(): DesktopPlatform {
  const raw =
    typeof window !== "undefined" ? window.morphzDesktop?.platform : undefined;
  if (raw === "darwin" || raw === "win32" || raw === "linux") return raw;
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("win")) return "win32";
    if (ua.includes("linux")) return "linux";
  }
  return "darwin";
}

export function currentMenuLocale(): string {
  try {
    return getLocale();
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function fileManagerActionLabel(isDirectory: boolean): string {
  const platform = detectDesktopPlatform();
  if (platform === "win32") {
    return isDirectory
      ? t("localDocs.fileManager.win32.open")
      : t("localDocs.fileManager.win32.reveal");
  }
  if (platform === "linux") {
    return isDirectory
      ? t("localDocs.fileManager.linux.open")
      : t("localDocs.fileManager.linux.reveal");
  }
  return isDirectory
    ? t("localDocs.fileManager.darwin.open")
    : t("localDocs.fileManager.darwin.reveal");
}

export function shortenLocalPath(fullPath: string): string {
  if (!fullPath) return "";
  const normalized = fullPath.replace(/\\/g, "/");
  const posixMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(normalized);
  if (posixMatch) {
    return `~${posixMatch[1] ?? ""}`;
  }
  const winMatch = /^[A-Za-z]:\/Users\/[^/]+(\/.*)?$/i.exec(normalized);
  if (winMatch) {
    return `~${winMatch[1] ?? ""}`;
  }
  return fullPath;
}
