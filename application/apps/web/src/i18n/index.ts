import { useCallback, useSyncExternalStore } from "react";
import {
  getEnMessagesRevision,
  getRegisteredEnMessages,
  registerEnMessages,
  subscribeEnMessages,
} from "./locale-store.js";
import { zhMessages, type MessageKey } from "./messages/zh.js";
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  interpolate,
  normalizeAppLocale,
  type AppLocale,
  type TranslationParams,
} from "./types.js";

export type { AppLocale, TranslationParams, MessageKey };
export { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, normalizeAppLocale };

const listeners = new Set<() => void>();
let enLoadPromise: Promise<void> | null = null;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

subscribeEnMessages(notifyListeners);

function ensureEnMessagesLoaded(): Promise<void> {
  if (getRegisteredEnMessages()) return Promise.resolve();
  enLoadPromise ??= import("./messages/en.js")
    .then(({ enMessages }) => {
      registerEnMessages(enMessages);
    })
    .catch(() => {
      enLoadPromise = null;
    });
  return enLoadPromise;
}

function readInitialLocale(): AppLocale {
  if (typeof window !== "undefined") {
    try {
      const fromQuery = normalizeAppLocale(
        new URLSearchParams(window.location.search).get("lang"),
      );
      if (fromQuery) return fromQuery;
    } catch {
      // Ignore malformed location state.
    }
    try {
      const fromStorage = normalizeAppLocale(
        window.localStorage.getItem(LOCALE_STORAGE_KEY),
      );
      if (fromStorage) return fromStorage;
    } catch {
      // Ignore unavailable storage (private browsing / tests).
    }
  }
  // Always default to zh-CN unless explicitly overridden via ?lang= or saved preference.
  return DEFAULT_LOCALE;
}

let currentLocale: AppLocale = readInitialLocale();

function syncDocumentLang(locale: AppLocale) {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

syncDocumentLang(currentLocale);
if (currentLocale === "en") {
  void ensureEnMessagesLoaded();
}

export function getLocale(): AppLocale {
  return currentLocale;
}

export function getQueryLocale(): AppLocale | null {
  if (typeof window === "undefined") return null;
  try {
    return normalizeAppLocale(
      new URLSearchParams(window.location.search).get("lang"),
    );
  } catch {
    return null;
  }
}

export function setLocale(
  next: AppLocale,
  options?: { persist?: boolean },
): void {
  const normalized = normalizeAppLocale(next) ?? DEFAULT_LOCALE;
  if (options?.persist !== false && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
    } catch {
      // Ignore storage write failures.
    }
  }
  syncDocumentLang(normalized);
  if (normalized === "en") {
    void ensureEnMessagesLoaded();
  }
  if (normalized === currentLocale) return;
  currentLocale = normalized;
  notifyListeners();
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function translate(
  locale: AppLocale,
  key: MessageKey,
  params?: TranslationParams,
): string {
  const enTable = locale === "en" ? getRegisteredEnMessages() : null;
  if (locale === "en" && !enTable) {
    void ensureEnMessagesLoaded();
  }
  const template =
    (enTable ? enTable[key] : undefined) ?? zhMessages[key] ?? key;
  return interpolate(template, params);
}

/** Reactive outside React components when called during render after useLocale(). */
export function t(key: MessageKey, params?: TranslationParams): string {
  return translate(currentLocale, key, params);
}

/** Subscribe a React component to live locale changes. */
export function useLocale(): AppLocale {
  useSyncExternalStore(
    subscribeLocale,
    () => `${currentLocale}:${getEnMessagesRevision()}`,
    () => `${DEFAULT_LOCALE}:0`,
  );
  return currentLocale;
}

/** Convenience hook returning active locale, setter, and bound t(). */
export function useI18n() {
  const locale = useLocale();
  const boundT = useCallback(
    (key: MessageKey, params?: TranslationParams) =>
      translate(locale, key, params),
    [locale],
  );
  return { locale, setLocale, t: boundT };
}
