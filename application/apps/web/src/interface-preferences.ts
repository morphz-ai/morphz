import type { InputDispatchMode } from "../../../packages/core/src/model.js";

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
  textSize: "standard" | "large" | "larger";
  motion: "system" | "reduce";
  ambientBackdrop: "scenery" | "butterfly" | "solid";
  butterflyScale: number;
  backdropIntensity: number;
  sendShortcut: "enter" | "mod-enter";
};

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
  return {
    appearance:
      p.appearance === "light" || p.appearance === "dark"
        ? p.appearance
        : "system",
    accent:
      p.accent === "iris" || p.accent === "coral" || p.accent === "mono"
        ? p.accent
        : "cyan",
    textSize:
      p.textSize === "large" || p.textSize === "larger"
        ? p.textSize
        : "standard",
    motion: p.motion === "reduce" ? "reduce" : "system",
    // The reading and editing surfaces must not start a GPU scene unless the
    // user picked one. Map explicit legacy scene choices to their new names.
    ambientBackdrop:
      p.ambientBackdrop === "butterfly" || p.ambientBackdrop === "cosmos"
        ? "butterfly"
        : p.ambientBackdrop === "scenery" || p.ambientBackdrop === "stars"
          ? "scenery"
          : "solid",
    butterflyScale,
    backdropIntensity,
    sendShortcut: p.sendShortcut === "mod-enter" ? "mod-enter" : "enter",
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

/** Parallel input is an explicit gesture, never a persistent composer mode. */
export function inputDispatchMode(
  event: Parameters<typeof shouldSubmitInput>[0],
  shortcut: InterfacePreferences["sendShortcut"],
): InputDispatchMode | null {
  if (
    event.key === "Enter" &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.repeat &&
    !event.isComposing &&
    event.keyCode !== 229
  )
    return "parallel";
  return shouldSubmitInput(event, shortcut) ? "interrupt" : null;
}
