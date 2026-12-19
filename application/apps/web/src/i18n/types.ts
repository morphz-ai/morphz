export type AppLocale = "zh-CN" | "en";

export const APP_LOCALES: readonly AppLocale[] = ["zh-CN", "en"];

export const DEFAULT_LOCALE: AppLocale = "zh-CN";

export const LOCALE_STORAGE_KEY = "morphz:locale";

export function normalizeAppLocale(value: unknown): AppLocale | null {
  if (typeof value !== "string") return null;
  const lowered = value.trim().toLowerCase();
  if (lowered === "zh" || lowered === "zh-cn" || lowered === "zh-hans") {
    return "zh-CN";
  }
  if (lowered === "en" || lowered === "en-us" || lowered === "en-gb") {
    return "en";
  }
  return null;
}

export type TranslationParams = Readonly<Record<string, string | number>>;

export function interpolate(
  template: string,
  params?: TranslationParams,
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key];
    return value === undefined ? match : String(value);
  });
}

export function defineMessages<
  const T extends Readonly<Record<string, string>>,
>(messages: {
  zh: T;
  en: { readonly [K in keyof T]: string };
}): {
  readonly zh: T;
  readonly en: { readonly [K in keyof T]: string };
} {
  return messages;
}
