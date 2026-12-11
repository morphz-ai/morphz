export type BrowserBrand = "Edge" | "Firefox" | "Chrome" | "Safari" | "Opera";

export const browserNicknameLimit = 32;
const nicknameSeparator = " — ";

type BrowserNavigator = Pick<Navigator, "userAgent" | "maxTouchPoints"> & {
  userAgentData?: { brands?: readonly { brand: string }[]; platform?: string };
};

function browserBrand(
  agent: string,
  hints?: BrowserNavigator["userAgentData"],
): BrowserBrand | undefined {
  const brands = hints?.brands?.map(({ brand }) => brand);
  if (brands?.includes("Microsoft Edge") || /\bEdg(?:e|A|iOS)?\//u.test(agent))
    return "Edge";
  if (brands?.includes("Opera") || /\b(?:OPR|OPiOS|Opera)\//u.test(agent))
    return "Opera";
  if (/\b(?:Firefox|FxiOS)\//u.test(agent)) return "Firefox";
  if (
    /\b(?:SamsungBrowser|YaBrowser|Vivaldi|Electron|MicroMessenger)\/|; wv\)/u.test(
      agent,
    )
  )
    return;
  if (brands?.includes("Google Chrome") || /\bCriOS\//u.test(agent))
    return "Chrome";
  // Chromium alone is also advertised by other browsers. A reduced or
  // unidentified UA should keep the generic icon.
  if (!brands?.includes("Chromium") && /\bChrome\//u.test(agent))
    return "Chrome";
  if (/\bVersion\/[^\s]+.*\bSafari\//u.test(agent)) return "Safari";
}

export function detectBrowser({
  userAgent,
  maxTouchPoints,
  userAgentData,
}: BrowserNavigator = navigator) {
  const brand = browserBrand(userAgent, userAgentData);
  const platform = userAgentData?.platform;
  const device = /iPhone|iPod/u.test(userAgent)
    ? "iPhone"
    : /iPad/u.test(userAgent) ||
        (/Macintosh/u.test(userAgent) && maxTouchPoints > 1)
      ? "iPad"
      : platform === "Android" || /Android/u.test(userAgent)
        ? "Android"
        : platform === "macOS" || /Macintosh/u.test(userAgent)
          ? "Mac"
          : platform === "Windows" || /Windows/u.test(userAgent)
            ? "Windows"
            : platform === "Chrome OS" || /CrOS/u.test(userAgent)
              ? "ChromeOS"
              : platform === "Linux" || /Linux/u.test(userAgent)
                ? "Linux"
                : undefined;
  return {
    brand,
    name: [brand ?? "浏览器", device].filter(Boolean).join(" · "),
  };
}

export function browserDisplayName(name: string, nickname: string): string {
  return nickname ? `${name}${nicknameSeparator}${nickname}` : name;
}

export function browserTargetPresentation(displayName: string) {
  const delimiter = displayName.indexOf(nicknameSeparator);
  const base = delimiter < 0 ? displayName : displayName.slice(0, delimiter);
  const nickname =
    delimiter < 0
      ? ""
      : displayName.slice(delimiter + nicknameSeparator.length);
  const name = base === "Browser" ? "浏览器" : base;
  const family = base.split(" · ", 1)[0];
  const brand: BrowserBrand | undefined =
    family === "Edge" ||
    family === "Firefox" ||
    family === "Chrome" ||
    family === "Safari" ||
    family === "Opera"
      ? family
      : undefined;
  return { brand, name, nickname };
}

type Profile = { centerId: string; principalId: string };

export function browserNicknameKey({ centerId, principalId }: Profile): string {
  return `morphz:browser-nickname:${JSON.stringify([centerId, principalId])}`;
}

export function readBrowserNickname(key: string): string {
  try {
    const value = localStorage.getItem(key) ?? "";
    return value.length <= browserNicknameLimit && !/\p{Cc}/u.test(value)
      ? value.trim()
      : "";
  } catch {
    return "";
  }
}
