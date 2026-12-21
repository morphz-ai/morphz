import type { InputDispatchMode } from "../../../packages/core/src/model.js";
import { sanitizeUninstalledApplications } from "./application-management-model.js";
import { DEFAULT_LOCALE, normalizeAppLocale, type AppLocale } from "./i18n/types.js";

export const sendGestures = ["primary", "option", "modifier"] as const;
export type SendGesture = (typeof sendGestures)[number];
export type SendBindings = Readonly<Record<SendGesture, InputDispatchMode>>;
export const defaultSendBindings: SendBindings = {
  primary: "interrupt",
  option: "parallel",
  modifier: "follow_up",
};

function readSendBindings(value: unknown): SendBindings {
  if (!value || typeof value !== "object") return defaultSendBindings;
  const raw = value as Record<string, unknown>;
  const modes = new Set(sendGestures.map((gesture) => raw[gesture]));
  if (!sendGestures.every((gesture) => modes.has(defaultSendBindings[gesture])))
    return defaultSendBindings;
  const { primary, option, modifier } = raw;
  return { primary, option, modifier } as SendBindings;
}

export function rebindSendGesture(
  bindings: SendBindings,
  mode: InputDispatchMode,
  next: SendGesture,
): SendBindings {
  const previous = sendGestures.find((gesture) => bindings[gesture] === mode)!;
  return { ...bindings, [previous]: bindings[next], [next]: mode };
}

export const BUTTERFLY_SCALE_MIN = 0.35;
export const BUTTERFLY_SCALE_MAX = 1.6;
export const BUTTERFLY_SCALE_DEFAULT = 1;
export const BACKDROP_INTENSITY_MIN = 0.25;
export const BACKDROP_INTENSITY_MAX = 1.6;
export const BACKDROP_INTENSITY_DEFAULT = 1;

/** Device-local presentation/input preferences, separate from workspace routing. */
export type InterfacePreferences = {
  appearance: "system" | "light" | "dark";
  accent: "cyan" | "iris" | "coral" | "mono";
  locale: AppLocale;
  textSize: "standard" | "large" | "larger";
  motion: "system" | "reduce";
  ambientBackdrop: "scenery" | "butterfly" | "solid";
  butterflyScale: number;
  backdropIntensity: number;
  sendShortcut: "enter" | "mod-enter";
  sendBindings?: SendBindings;
  developerMode: boolean;
  experimentalApps: boolean;
  activityListCompact?: boolean;
  sidebarApplications?: string[];
  sidebarExpandedApps?: Record<string, boolean>;
  uninstalledApplications?: string[];
};

function sanitizeSidebarApplications(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

function sanitizeSidebarExpandedApps(
  value: unknown,
): Record<string, boolean> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
  );
  return Object.fromEntries(entries);
}

export function interfacePreferences(value: unknown): InterfacePreferences {
  const p =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const rawScale = p.butterflyScale;
  const butterflyScale =
    typeof rawScale === "number" && Number.isFinite(rawScale)
      ? Math.round(
          Math.min(
            BUTTERFLY_SCALE_MAX,
            Math.max(BUTTERFLY_SCALE_MIN, rawScale),
          ) * 100,
        ) / 100
      : BUTTERFLY_SCALE_DEFAULT;
  const rawIntensity = p.backdropIntensity;
  const backdropIntensity =
    typeof rawIntensity === "number" && Number.isFinite(rawIntensity)
      ? Math.round(
          Math.min(
            BACKDROP_INTENSITY_MAX,
            Math.max(BACKDROP_INTENSITY_MIN, rawIntensity),
          ) * 100,
        ) / 100
      : BACKDROP_INTENSITY_DEFAULT;
  const sidebarApplications = sanitizeSidebarApplications(p.sidebarApplications);
  const sidebarExpandedApps = sanitizeSidebarExpandedApps(p.sidebarExpandedApps);
  const uninstalledApplications = sanitizeUninstalledApplications(
    p.uninstalledApplications,
  );
  return {
    appearance:
      p.appearance === "light" || p.appearance === "dark"
        ? p.appearance
        : "system",
    accent:
      p.accent === "iris" || p.accent === "coral" || p.accent === "mono"
        ? p.accent
        : "cyan",
    locale: normalizeAppLocale(p.locale) ?? DEFAULT_LOCALE,
    textSize:
      p.textSize === "large" || p.textSize === "larger"
        ? p.textSize
        : "standard",
    motion: p.motion === "reduce" ? "reduce" : "system",
    // Cold start defaults to the lightweight "scenery" backdrop in both dark
    // and light appearances unless the user explicitly chooses "solid" or
    // "butterfly" (or the host blocks transparency for accessibility).
    ambientBackdrop:
      p.ambientBackdrop === "solid"
        ? "solid"
        : p.ambientBackdrop === "butterfly" || p.ambientBackdrop === "cosmos"
          ? "butterfly"
          : "scenery",
    butterflyScale,
    backdropIntensity,
    sendShortcut: p.sendShortcut === "mod-enter" ? "mod-enter" : "enter",
    ...(p.sendBindings === undefined
      ? {}
      : { sendBindings: readSendBindings(p.sendBindings) }),
    developerMode: p.developerMode === true,
    experimentalApps: p.experimentalApps === true,
    ...(typeof p.activityListCompact === "boolean"
      ? { activityListCompact: p.activityListCompact }
      : {}),
    ...(sidebarApplications !== undefined ? { sidebarApplications } : {}),
    ...(sidebarExpandedApps !== undefined ? { sidebarExpandedApps } : {}),
    ...(uninstalledApplications !== undefined
      ? { uninstalledApplications }
      : {}),
  };
}

export function shouldSubmitInput(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "shiftKey"
    | "altKey"
    | "metaKey"
    | "ctrlKey"
    | "repeat"
    | "isComposing"
    | "keyCode"
  >,
  shortcut: InterfacePreferences["sendShortcut"],
): boolean {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.altKey &&
    !event.repeat &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    (shortcut === "enter" || event.metaKey || event.ctrlKey)
  );
}

type SendModifiers = Pick<KeyboardEvent, "shiftKey" | "altKey" | "metaKey" | "ctrlKey">;

/** The button preview and click use the same modifiers as the composer.
 * When Enter inserts a newline, Command/Ctrl+Enter belongs to primary. */
export function sendGesture(
  event: SendModifiers,
  shortcut: InterfacePreferences["sendShortcut"],
): SendGesture | null {
  const mod = event.ctrlKey || event.metaKey;
  if (event.ctrlKey && event.metaKey) return null;
  if (event.altKey) return mod || event.shiftKey ? null : "option";
  if (event.shiftKey)
    return mod && shortcut === "mod-enter" ? "modifier" : null;
  return mod && shortcut === "enter" ? "modifier" : "primary";
}

export function inputDispatchMode(
  event: Parameters<typeof shouldSubmitInput>[0],
  shortcut: InterfacePreferences["sendShortcut"],
  bindings = defaultSendBindings,
): InputDispatchMode | null {
  if (
    event.key !== "Enter" ||
    event.repeat ||
    event.isComposing ||
    event.keyCode === 229
  ) return null;
  const gesture = sendGesture(event, shortcut);
  if (!gesture) return null;
  if (gesture === "primary" && !shouldSubmitInput(event, shortcut)) return null;
  return bindings[gesture];
}
