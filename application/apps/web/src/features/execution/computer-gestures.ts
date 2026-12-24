import {
  computerInput,
  type ComputerInput,
} from "../../../../../packages/core/src/computer-use.js";
import { windowPoint } from "./computer-viewer.js";

type Stroke = {
  x: number;
  y: number;
  frame: string;
  clientX: number;
  clientY: number;
};
type Gesture = Stroke & {
  id: number;
  began: number;
  double: boolean;
  moved: boolean;
};
type RemoteKey = Extract<ComputerInput, { action: "key" }>["key"];
const navigation: Record<string, RemoteKey> = {
  Enter: "enter",
  Backspace: "backspace",
  Escape: "escape",
  Tab: "tab",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowDown: "down",
  ArrowUp: "up",
  PageUp: "page_up",
  PageDown: "page_down",
  Delete: "delete",
  Home: "home",
  End: "end",
  Space: "space",
};
const punctuation: Record<string, string> = {
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

const repeatableNav = new Set([
  "backspace",
  "delete",
  "left",
  "right",
  "up",
  "down",
  "page_up",
  "page_down",
]);

export function remoteKey(e: KeyboardEvent): ComputerInput | undefined {
  if (e.isComposing) return;
  const nav = navigation[e.code];
  if (e.repeat && (!nav || !repeatableNav.has(nav))) return;
  // Allow AltGraph characters on European keyboards (e.g. @, €, {, }, [, ]).
  if (e.getModifierState("AltGraph")) {
    if (Array.from(e.key).length === 1) return { action: "type", text: e.key };
    return;
  }
  const modifiers: Extract<ComputerInput, { action: "shortcut" }>["modifiers"] =
    [];
  if (e.metaKey) modifiers.push("command");
  if (e.ctrlKey) modifiers.push("control");
  if (e.altKey) modifiers.push("option");
  if (e.shiftKey) modifiers.push("shift");
  if (!modifiers.length || (e.shiftKey && modifiers.length === 1 && !nav)) {
    if (nav) return { action: "key", key: nav };
    if (Array.from(e.key).length === 1) return { action: "type", text: e.key };
    return;
  }
  const key =
    nav ??
    punctuation[e.code] ??
    e.code.replace(/^(Key|Digit)/, "").toLowerCase();
  const parsed = computerInput.safeParse({
    action: "shortcut",
    key,
    modifiers,
  });
  return parsed.success ? parsed.data : undefined;
}

// Install only during an acknowledged takeover. Pin each gesture to the
// decoded image where it began, even as newer frames arrive in the same tile.
export function listenComputerGestures(
  img: HTMLImageElement,
  current: () => string | undefined,
  submit: (input: ComputerInput, frame: string) => Promise<boolean>,
) {
  const host = img.ownerDocument.defaultView!;
  let active: Gesture | undefined;
  let tap: Stroke | undefined;
  let single: number | undefined, hover: number | undefined;
  const clearHover = () => host.clearTimeout(hover);
  const clearTap = () => {
    host.clearTimeout(single);
    tap = undefined;
  };
  let generation = 0;
  let sending: Promise<boolean> | undefined;
  let pendingText: Extract<ComputerInput, { action: "type" }> | undefined;
  const cancel = () => {
    ++generation;
    sending = undefined;
    pendingText = undefined;
    clearHover();
    clearTap();
    active = undefined;
  };
  const closeTo = (a: Stroke, e: MouseEvent) =>
    Math.hypot(a.clientX - e.clientX, a.clientY - e.clientY) < 5;
  const point = (e: MouseEvent) => {
    const { clientX, clientY } = e;
    const p = windowPoint(
      img.getBoundingClientRect(),
      { width: img.naturalWidth, height: img.naturalHeight },
      clientX,
      clientY,
    );
    return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : undefined;
  };
  const send = (input: ComputerInput, frame: string) => {
    if (!img.isConnected || img.ownerDocument.hidden || !current()) return;
    // Flush a tap before its next shortcut. Only a confirmed delivery can
    // advance the same gesture chain. Never send after blur or late recovery.
    const stamp = generation,
      began = host.performance.now();
    const prior = sending;
    if (prior && input.action === "hover") return;
    // A flushed click may still be changing focus. Combine only adjacent,
    // unsent characters within this gesture chain. Never edit an in-flight input.
    if (
      prior &&
      input.action === "type" &&
      pendingText &&
      pendingText.text.length + input.text.length <= 256
    ) {
      pendingText.text += input.text;
      return;
    }
    pendingText = prior && input.action === "type" ? input : undefined;
    const deliver = () => {
      if (pendingText === input) pendingText = undefined;
      return submit(input, frame);
    };
    const delivery = prior
      ? prior.then((ok) =>
          ok &&
          stamp === generation &&
          img.isConnected &&
          !img.ownerDocument.hidden &&
          !!current() &&
          host.performance.now() - began < 500
            ? deliver()
            : false,
        )
      : deliver();
    sending = delivery;
    void delivery.finally(() => {
      if (sending === delivery) {
        sending = undefined;
        pendingText = undefined;
      }
    });
  };
  const click = () => {
    if (!tap) return;
    const { x, y, frame } = tap;
    clearTap();
    send({ action: "click", x, y }, frame);
  };
  const down = (e: PointerEvent) => {
    clearHover();
    if (e.pointerType === "touch" && !e.isPrimary) return cancel();
    if (!e.isPrimary || e.button !== 0 || e.ctrlKey) return;
    const p = point(e),
      frame = current();
    if (!p || !frame) return;
    const double = !!tap && closeTo(tap, e);
    if (!double) click();
    clearTap();
    img.focus({ preventScroll: true });
    img.setPointerCapture(e.pointerId);
    active = {
      ...p,
      frame,
      clientX: e.clientX,
      clientY: e.clientY,
      id: e.pointerId,
      began: e.timeStamp,
      double,
      moved: false,
    };
  };
  const move = (e: PointerEvent) => {
    clearHover();
    if (active) {
      if (active.id === e.pointerId && !closeTo(active, e)) active.moved = true;
      return;
    }
    if (e.pointerType !== "mouse" || e.buttons || tap) return;
    const p = point(e),
      frame = current();
    if (p && frame)
      hover = host.setTimeout(
        () => send({ action: "hover", ...p }, frame),
        400,
      );
  };
  const up = (e: PointerEvent) => {
    if (!active || active.id !== e.pointerId) return;
    const start = active;
    active = undefined;
    const end = point(e);
    if (!end) return;
    const { x, y, frame } = start;
    if (start.moved || !closeTo(start, e)) {
      if (x !== end.x || y !== end.y)
        send({ action: "drag", x, y, end_x: end.x, end_y: end.y }, frame);
    } else if (e.timeStamp - start.began >= 550) {
      send({ action: "long_press", x, y }, frame);
    } else if (start.double) {
      send({ action: "double_click", x, y }, frame);
    } else {
      tap = start;
      single = host.setTimeout(click, 180);
    }
  };
  const context = (e: MouseEvent) => {
    e.preventDefault();
    cancel();
    const p = point(e),
      frame = current();
    if (!p || !frame) return;
    img.focus({ preventScroll: true });
    send({ action: "right_click", ...p }, frame);
  };
  const wheel = (e: WheelEvent) => {
    clearHover();
    if (e.ctrlKey) return;
    const p = point(e),
      frame = current();
    if (!p || !frame) return;
    e.preventDefault();
    click();
    const side = Math.abs(e.deltaX) > Math.abs(e.deltaY);
    const units =
      e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? img.clientHeight : 1;
    const delta = Math.max(
      -4096,
      Math.min(4096, Math.round(-(side ? e.deltaX : e.deltaY) * units)),
    );
    if (delta)
      send(
        {
          action: side || e.shiftKey ? "horizontal_scroll" : "scroll",
          ...p,
          delta,
        },
        frame,
      );
  };
  const keydown = (e: KeyboardEvent) => {
    const input = remoteKey(e);
    if (!input) return;
    e.preventDefault();
    e.stopPropagation();
    clearHover();
    click();
    const frame = current();
    if (frame) send(input, frame);
  };
  const lost = () => {
    active = undefined;
  };
  const visibility = () => {
    if (img.ownerDocument.hidden) cancel();
  };
  const outsideDown = (e: PointerEvent) => {
    if (e.target instanceof host.Node && !img.contains(e.target)) cancel();
  };
  const controller = new AbortController();
  const opts = { signal: controller.signal };
  img.addEventListener("pointerdown", down, opts);
  img.parentElement?.addEventListener("localzoom", cancel, opts);
  img.addEventListener("pointermove", move, opts);
  img.addEventListener("pointerup", up, opts);
  img.addEventListener("pointercancel", cancel, opts);
  img.addEventListener("lostpointercapture", lost, opts);
  img.addEventListener("pointerleave", clearHover, opts);
  img.addEventListener("contextmenu", context, opts);
  img.addEventListener("wheel", wheel, { ...opts, passive: false });
  img.addEventListener("keydown", keydown, opts);
  img.addEventListener("blur", cancel, opts);
  img.ownerDocument.addEventListener("pointerdown", outsideDown, {
    ...opts,
    capture: true,
  });
  img.ownerDocument.addEventListener("visibilitychange", visibility, opts);
  host.addEventListener("blur", cancel, opts);
  return () => {
    cancel();
    controller.abort();
  };
}
