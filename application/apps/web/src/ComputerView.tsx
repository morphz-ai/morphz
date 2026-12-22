import { useEffect, useRef, useState, useLayoutEffect } from "react";
import { Button, Input } from "./components/ui/index.js";
import { createPortal } from "react-dom";
import { hasPrimaryShortcutModifier } from "./keyboard-shortcuts.js";
import {
  ArrowUp,
  Fullscreen,
  Hand,
  Maximize2,
  Minimize2,
  MonitorPlay,
  PanelsTopLeft,
  MousePointer2,
  RotateCcw,
  Square,
  X,
  ZoomOut,
} from "lucide-react";
import type { ComputerInput } from "../../../packages/core/src/computer-use.js";
import {
  ComputerViewer,
  connectViewer,
  nextSurface,
  showSources,
  tileIdentity,
  type ComputerSource,
  type ViewerState,
} from "./features/execution/computer-viewer.js";

import { listenComputerGestures } from "./features/execution/computer-gestures.js";
import { bindComputerZoom } from "./features/execution/computer-zoom.js";
import type { WorkspaceClient } from "./client.js";
import type { InterfacePreferences } from "./interface-preferences.js";
import { useObservedRead } from "./useObservedRead.js";
import { t, useLocale } from "./i18n/index.js";

const pictures = new EventTarget();
export function showComputer(source: ComputerSource | ComputerSource[]) {
  pictures.dispatchEvent(
    new CustomEvent("view", {
      detail: Array.isArray(source) ? source : [source],
    }),
  );
}

type PictureBrowser = Window & {
  documentPictureInPicture?: {
    requestWindow(options: { width: number; height: number }): Promise<Window>;
  };
};
async function floatingWindow(multiple: boolean) {
  let child: Window | null | undefined;
  try {
    const arm = window.morphzDesktop?.armComputerPicture;
    child = arm
      ? window.open("about:blank", await arm(), "popup")
      : await (
          window as PictureBrowser
        ).documentPictureInPicture?.requestWindow(
          multiple ? { width: 840, height: 620 } : { width: 480, height: 300 },
        );
    if (!child) return null;
    const doc = child.document;
    doc.title = "Morphz";
    for (const attr of document.documentElement.attributes)
      if (
        attr.name.startsWith("data-") ||
        ["class", "lang", "style"].includes(attr.name)
      )
        doc.documentElement.setAttribute(attr.name, attr.value);
    for (const style of document.querySelectorAll(
      'style,link[rel="stylesheet"]',
    )) {
      const node = style.cloneNode(true);
      if (style instanceof HTMLLinkElement)
        (node as HTMLLinkElement).href = style.href;
      doc.head.appendChild(node);
    }
    doc.body.className = "computer-surface";
    return child;
  } catch {
    child?.close();
    return null;
  }
}

// Browsers without a separate picture window must let the user move the
// preview away from their current document or composer. Keep it on screen.
function useInlinePosition(active: boolean) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    let tx = 0,
      ty = 0;
    let start: { pointerId: number; dx: number; dy: number } | null = null;
    const clamp = (x: number, y: number) => {
      if (el.dataset.immersive === "true") return;
      const rect = el.getBoundingClientRect();
      const left = Math.max(0, Math.min(x, window.innerWidth - rect.width));
      const top = Math.max(0, Math.min(y, window.innerHeight - rect.height));
      tx += left - rect.left;
      ty += top - rect.top;
      el.style.translate = tx + "px " + ty + "px";
    };
    const down = (e: PointerEvent) => {
      if (
        e.button !== 0 ||
        el.dataset.immersive === "true" ||
        !e.isPrimary ||
        !(e.target instanceof Element) ||
        !e.target.closest(".computer-tile header") ||
        e.target.closest("button")
      )
        return;
      const rect = el.getBoundingClientRect();
      start = {
        pointerId: e.pointerId,
        dx: e.clientX - rect.left,
        dy: e.clientY - rect.top,
      };
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (start && start.pointerId === e.pointerId)
        clamp(e.clientX - start.dx, e.clientY - start.dy);
    };
    const finished = () => {
      start = null;
    };
    const resize = () => {
      if (!el.style.translate) return;
      const rect = el.getBoundingClientRect();
      clamp(rect.left, rect.top);
    };
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(el);
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", finished);
    window.addEventListener("resize", resize);
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("lostpointercapture", finished);
      window.removeEventListener("resize", resize);
      observer?.disconnect();
    };
  }, [active]);
  return ref;
}

type ObservationClient = Pick<
  WorkspaceClient,
  "executionSnapshot" | "workspaceChangeRevision" | "online"
>;
export function ComputerStage({
  identity,
  client,
  accent,
}: {
  identity: string;
  client?: ObservationClient;
  accent: InterfacePreferences["accent"];
}) {
  useLocale();
  const [sources, setSources] = useState<ComputerSource[]>([]);
  const [pinnedThreads, setPinnedThreads] = useState<Set<string>>(
    () => new Set(),
  );
  const [external, setExternal] = useState<Window | null>(null);
  const [solo, setSolo] = useState<string>();
  const [full, setFull] = useState<string>();
  const [reveal, setReveal] = useState<ComputerSource>();
  const popup = useRef<Promise<Window | null> | null>(null);
  useEffect(() => {
    let live = true;
    const open = async (event: Event) => {
      const requested = (event as CustomEvent<ComputerSource[]>).detail;
      const source = requested[0];
      if (!source) return;
      if (!popup.current) {
        popup.current = floatingWindow(requested.length > 1);
        const picture = await popup.current;
        if (!live) {
          picture?.close();
          return;
        }
        setExternal(picture);
        picture?.addEventListener(
          "pagehide",
          () => {
            if (!live) return;
            popup.current = null;
            setSources([]);
            setPinnedThreads(new Set());
            setExternal(null);
            setSolo(undefined);
            setFull(undefined);
            setReveal(undefined);
          },
          { once: true },
        );
      } else await popup.current;
      if (!live) return;
      setSolo(undefined);
      setFull(undefined);
      setReveal(source);
      if (requested.length > 1)
        setPinnedThreads((prev) => new Set(prev).add(source.thread));
      setSources((prev) => showSources(prev, requested));
    };
    pictures.addEventListener("view", open);
    return () => {
      live = false;
      pictures.removeEventListener("view", open);
      void popup.current?.then((w) => w?.close());
      popup.current = null;
    };
  }, []);
  const position = useInlinePosition(!external && sources.length > 0);
  const doc = (external ?? window).document;
  useEffect(() => {
    const exit = () => {
      if (!doc.fullscreenElement) setFull(undefined);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !doc.fullscreenElement && full) {
        e.preventDefault();
        e.stopPropagation();
        setFull(undefined);
      }
    };
    doc.addEventListener("fullscreenchange", exit);
    doc.addEventListener("keydown", escape, true);
    if (!full && position.current && doc.fullscreenElement === position.current)
      void doc.exitFullscreen().catch(() => {});
    return () => {
      doc.removeEventListener("fullscreenchange", exit);
      doc.removeEventListener("keydown", escape, true);
    };
  }, [doc, full]);
  // Opening another task is an explicit request to see it. Scroll within
  // the picture only and let IntersectionObserver suspend off-screen tiles.
  useLayoutEffect(() => {
    const stage = position.current;
    if (!stage || !reveal || solo) return;
    const target = stage.children[
      sources.findIndex((s) => tileIdentity(s) === tileIdentity(reveal))
    ] as HTMLElement | undefined;
    if (!target) return;
    if (target.offsetTop < stage.scrollTop) stage.scrollTop = target.offsetTop;
    else if (
      target.offsetTop + target.offsetHeight >
      stage.scrollTop + stage.clientHeight
    )
      stage.scrollTop =
        target.offsetTop + target.offsetHeight - stage.clientHeight;
  }, [reveal, solo, external]);
  if (!sources.length) return null;
  const host = external ?? window;
  const perThread = new Map<string, number>();
  for (const source of sources)
    perThread.set(source.thread, (perThread.get(source.thread) ?? 0) + 1);
  const slot = (s: ComputerSource) =>
    perThread.get(s.thread) === 1 ? s.thread : tileIdentity(s);
  const surface = (
    <aside
      ref={position}
      className="computer-stage"
      aria-label={t("execution.computer.stageLabel")}
      data-accent={accent}
      data-count={sources.length}
      data-external={!!external}
      data-multiple={sources.length > 1 && !solo && !full}
      data-immersive={!!full}
      data-expanded={!!solo}
    >
      {sources.map((source) => (
        <ComputerTile
          key={source.jobId}
          client={client}
          pinned={
            pinnedThreads.has(source.thread) ||
            (perThread.get(source.thread) ?? 0) > 1
          }
          follow={(next) =>
            setSources((items) =>
              items.some(
                (v) => v !== source && tileIdentity(v) === tileIdentity(next),
              )
                ? items
                : items.map((v) => (v === source ? next : v)),
            )
          }
          identity={identity}
          source={source}
          host={host}
          hidden={
            full ? full !== slot(source) : !!solo && solo !== slot(source)
          }
          thumbnail={!solo && !full && sources.length > 1}
          fullscreen={!!full}
          toggleFullscreen={() => {
            if (full) return setFull(undefined);
            setFull(slot(source));
            // iPhone and some document-PiP hosts only allow filling the view.
            if (doc.fullscreenEnabled && !doc.fullscreenElement)
              void position.current?.requestFullscreen().catch(() => {});
          }}
          expand={
            !full && sources.length > 1
              ? () => setSolo(solo ? undefined : slot(source))
              : undefined
          }
          expanded={!!solo}
          close={() => {
            setSources((items) => items.filter((item) => item !== source));
            if (perThread.get(source.thread) === 1)
              setPinnedThreads((prev) => {
                const next = new Set(prev);
                next.delete(source.thread);
                return next;
              });
            setSolo(undefined);
            setFull(undefined);
            setReveal(undefined);
            if (sources.length === 1) {
              popup.current = null;
              setExternal(null);
              external?.close();
            }
          }}
        />
      ))}
    </aside>
  );
  return createPortal(surface, host.document.body);
}

function ComputerTile({
  identity,
  client,
  pinned,
  follow,
  source,
  host,
  hidden,
  thumbnail,
  expand,
  expanded,
  fullscreen,
  toggleFullscreen,
  close,
}: {
  identity: string;
  client?: ObservationClient;
  pinned: boolean;
  follow: (source: ComputerSource) => void;
  source: ComputerSource;
  host: Window;
  hidden: boolean;
  thumbnail: boolean;
  expand?: () => void;
  expanded: boolean;
  fullscreen: boolean;
  toggleFullscreen: () => void;
  close: () => void;
}) {
  useLocale();
  const [state, setState] = useState<ViewerState>({ mine: false, busy: false });
  const [text, setText] = useState("");
  const [textBarOpen, setTextBarOpen] = useState(false);
  const connection = useRef<ComputerViewer | null>(null);
  const pixels = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLSpanElement>(null);
  const zoom = useRef<ReturnType<typeof bindComputerZoom> | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ x: number; y: number } | undefined>(undefined);
  const image = useRef<HTMLImageElement>(null);
  const decoded = useRef<string | undefined>(undefined);
  useEffect(() => {
    const stream = new ComputerViewer(
      source,
      connectViewer(identity),
      setState,
    );
    connection.current = stream;
    return () => {
      stream.close();
      connection.current = null;
    };
  }, [identity, source]);
  useEffect(() => {
    if (connection.current) connection.current.thumbnail = thumbnail;
  }, [thumbnail, source, identity]);
  useEffect(() => {
    const stream = connection.current!;
    const doc = host.document;
    let visible = false;
    const update = () => stream.setVisible(!doc.hidden && !hidden && visible);
    const pause = () => stream.setVisible(false);
    const Observer = (host as Window & typeof globalThis).IntersectionObserver;
    const intersection = Observer
      ? new Observer(
          ([entry]) => {
            visible = !!entry?.isIntersecting && entry.intersectionRatio > 0;
            update();
          },
          { threshold: [0, 0.001] },
        )
      : null;
    if (!intersection) visible = true;
    if (pixels.current) intersection?.observe(pixels.current);
    doc.addEventListener("visibilitychange", update);
    host.addEventListener("pagehide", pause);
    update();
    return () => {
      doc.removeEventListener("visibilitychange", update);
      host.removeEventListener("pagehide", pause);
      intersection?.disconnect();
    };
  }, [hidden, host, identity, source]);
  const { receipt: frame, mine, busy, error } = state;
  const browser = source.observed?.tool_name === "browser_use";
  const Icon = browser ? PanelsTopLeft : MonitorPlay;
  useObservedRead({
    scope: JSON.stringify([identity, source.jobId, source.scope, !!error]),
    enabled:
      !!client?.online &&
      !!source.observed?.computer_surface &&
      (!pinned || !!error) &&
      !hidden &&
      !mine &&
      !busy &&
      frame?.controller !== "human" &&
      frame?.controller !== "stopped" &&
      frame?.controller !== "paused",
    revision: client?.workspaceChangeRevision ?? 0,
    invalidation: "coalesce",
    read: (signal) => client!.executionSnapshot(source.scope, signal),
    publish: (snapshot) => {
      const next = nextSurface(source, snapshot.jobs, !!error, pinned);
      if (next) follow(next);
    },
    failed: () => {}, // Keep the bound stream. Never guess a replacement.
  });
  const url = frame?.jpeg ? "data:image/jpeg;base64," + frame.jpeg : undefined;
  useEffect(() => {
    const img = image.current;
    // The prior decoded image is still on screen while its replacement
    // decodes. A lock change, hidden tile or lost frame clears it immediately.
    if (!img || !url || !frame?.frame || !mine || hidden) {
      decoded.current = undefined;
      return;
    }
    let active = true;
    void img
      .decode()
      .then(() => {
        if (active) decoded.current = frame.frame;
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [url, frame?.frame, mine, hidden]);
  const status = frame?.controller;
  const hasPixels = !!url;
  const watching = hasPixels && !mine;
  const fitted = useRef<{
    width: number;
    height: number;
    media: number;
    mine: boolean;
  } | null>(null);
  const ratio = frame?.width && frame.height ? frame.width / frame.height : 0;
  useLayoutEffect(() => {
    const stage = pixels.current?.closest<HTMLElement>(".computer-stage");
    if (
      !stage ||
      stage.dataset.count !== "1" ||
      !ratio ||
      fullscreen ||
      hidden ||
      thumbnail
    )
      return;
    if (host === window) {
      stage.style.setProperty("--picture-ratio", String(ratio));
      return () => {
        stage.style.removeProperty("--picture-ratio");
      };
    }
    // One native panel may change hands several times. Keep the same image
    // size through a takeover, but stop resizing after any manual change.
    if (!window.morphzDesktop?.armComputerPicture || !hasPixels) return;
    const last = fitted.current;
    if (
      last?.mine === mine ||
      host.outerWidth !== (last?.width ?? 480) ||
      host.outerHeight !== (last?.height ?? 300)
    )
      return;
    const limit = host.screen.availHeight;
    const media =
      last?.media ??
      Math.max(
        200,
        Math.min(Math.floor(limit * 0.62), Math.round(480 / ratio)),
      );
    const width =
      last?.width ?? Math.max(312, Math.min(480, Math.round(media * ratio)));
    const bars = mine ? host.innerHeight - pixels.current!.clientHeight : 0;
    const height = Math.min(
      limit,
      media + Math.round((bars * host.outerHeight) / host.innerHeight),
    );
    fitted.current = { width, height, media, mine };
    if (width === host.outerWidth && height === host.outerHeight) return;
    try {
      host.resizeTo(width, height);
    } catch {
      /* Some window managers pin the initial size. Keep contain-fit. */
    }
  }, [host, ratio, fullscreen, hidden, thumbnail, hasPixels, mine]);
  useLayoutEffect(() => {
    if (!hasPixels || !layer.current || !pixels.current) return;
    const binding = bindComputerZoom(pixels.current, layer.current, setZoomed);
    zoom.current = binding;
    return () => {
      binding.dispose();
      zoom.current = null;
    };
  }, [hasPixels, identity, source, frame?.source?.window]);
  const stopped = status === "stopped";
  const available = !!frame?.frame && mine && !busy;
  const control = (
    input: ComputerInput | "take" | "hand_back" | "stop",
    token?: string,
  ) => connection.current?.control(input, token);
  const foreground = frame?.foreground !== false;
  const interactive = mine && !hidden && !!url;
  const hasMenu = !!(
    frame?.menu?.length ||
    frame?.menu_offset ||
    frame?.menu_next
  );
  useEffect(() => {
    const img = image.current;
    if (!interactive || !img || hasMenu) return;
    return listenComputerGestures(
      img,
      () => decoded.current,
      (input, token) => {
        if (input.action === "right_click" || input.action === "long_press")
          anchor.current = { x: input.x, y: input.y };
        return (
          connection.current?.control(input, token) ?? Promise.resolve(false)
        );
      },
    );
  }, [interactive, hasMenu, identity, source]);
  useLayoutEffect(() => {
    const panel = menu.current,
      area = pixels.current;
    if (!hasMenu || !panel || !area) return;
    const place = () => {
      const w = area.clientWidth,
        h = area.clientHeight;
      const aspect = (frame?.width || w) / (frame?.height || h || 1);
      const dx = Math.min(w, h * aspect),
        dy = Math.min(h, w / aspect);
      const origin = anchor.current;
      const x = origin ? (w - dx) / 2 + dx * origin.x : w / 2;
      const y = origin ? (h - dy) / 2 + dy * origin.y : h / 2;
      const align = (pos: number, span: number, menuSize: number) => {
        const ahead = pos + 4,
          behind = pos - menuSize - 4;
        return Math.max(
          4,
          Math.min(
            span - menuSize - 4,
            ahead + menuSize + 4 <= span
              ? ahead
              : behind >= 4
                ? behind
                : pos - menuSize / 2,
          ),
        );
      };
      panel.style.left = align(x, w, panel.offsetWidth) + "px";
      panel.style.top = align(y, h, panel.offsetHeight) + "px";
    };
    place();
    panel.scrollTop = 0;
    panel
      .querySelector<HTMLButtonElement>("button:enabled")
      ?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(panel);
    resize.observe(area);
    return () => resize.disconnect();
  }, [hasMenu, frame?.menu_offset, frame?.width, frame?.height]);
  const title = frame?.source?.title || frame?.source?.app || source.target;
  const label = error
    ? t("execution.computer.stateDisconnected")
    : stopped
      ? t("execution.computer.stateStopped")
      : mine
        ? t("execution.computer.stateMine")
        : status === "human"
          ? t("execution.computer.stateOtherHuman")
          : status === "paused"
            ? t("execution.computer.statePaused")
            : frame?.jpeg
              ? t("execution.computer.stateAgent")
              : t("execution.computer.stateConnecting");
  const typing =
    interactive &&
    !hasMenu &&
    !!frame?.frame &&
    (frame.text_input === true || textBarOpen);
  const stateLabel = (
    <span
      className="computer-state"
      role="status"
      data-live={hasPixels && !stopped && status !== "paused"}
    >
      <i />
      {label}
    </span>
  );
  const key = (key: Extract<ComputerInput, { action: "key" }>["key"]) =>
    void control({ action: "key", key });
  return (
    <section
      hidden={hidden}
      className="computer-tile"
      aria-label={source.target}
      data-mine={mine}
      data-watching={watching}
      data-auto-hide={watching && status === "agent" && !error}
      data-typing={typing}
    >
      <header>
        <Icon size={16} aria-hidden="true" />
        <strong title={title}>{title}</strong>
        {typing
          ? stateLabel
          : title !== source.target && (
              <small title={source.target}>{source.target}</small>
            )}
        {zoomed && (
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={t("execution.computer.resetZoom")}
            title={t("execution.computer.resetZoom")}
            onClick={() => zoom.current?.reset()}
          >
            <ZoomOut />
          </Button>
        )}
        {expand && (
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={
              expanded
                ? t("execution.computer.shrinkView")
                : t("execution.computer.expandView")
            }
            onClick={expand}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          type="button"
          title={
            fullscreen
              ? t("execution.computer.exitFullscreen")
              : t("execution.computer.enterFullscreen")
          }
          aria-label={
            fullscreen
              ? t("execution.computer.exitFullscreen")
              : t("execution.computer.enterFullscreen")
          }
          onClick={toggleFullscreen}
        >
          {fullscreen ? <Minimize2 /> : <Fullscreen />}
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          type="button"
          title={
            mine
              ? t("execution.computer.closeAndPause")
              : t("execution.computer.closeView")
          }
          aria-label={
            mine
              ? t("execution.computer.closeAndPause")
              : t("execution.computer.closeView")
          }
          onClick={close}
        >
          <X />
        </Button>
      </header>
      <div ref={pixels} className="computer-pixels">
        {url ? (
          <span ref={layer} className="computer-picture">
            <img
              ref={image}
              src={url}
              alt={title}
              draggable={false}
              onClick={mine && hasMenu ? () => key("escape") : undefined}
              tabIndex={interactive && !hasMenu ? 0 : undefined}
              aria-description={
                interactive
                  ? t("execution.computer.interactiveHint")
                  : undefined
              }
            />
            {frame?.pointer && frame.width && frame.height && (
              <span
                className="computer-pointer"
                aria-hidden="true"
                data-element={frame.pointer.element}
                style={{
                  left: `calc(50% + ${frame.pointer.x - 0.5} * min(100cqw, ${(100 * frame.width) / frame.height}cqh))`,
                  top: `calc(50% + ${frame.pointer.y - 0.5} * min(100cqh, ${(100 * frame.height) / frame.width}cqw))`,
                }}
              >
                <MousePointer2 />
              </span>
            )}
          </span>
        ) : (
          <div role="status">
            {error ??
              (status === "paused"
                ? t("execution.computer.takeOverToContinue")
                : label)}
            {(error || status === "human") && (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className="text-brand"
                onClick={() => void connection.current?.open()}
              >
                <RotateCcw />
                {t("execution.computer.reconnect")}
              </Button>
            )}
          </div>
        )}
        {mine && foreground && hasMenu && (
          <div
            ref={menu}
            className="computer-context"
            role="group"
            aria-label={t("execution.computer.windowMenu")}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                key("escape");
              }
            }}
          >
            {!!frame?.menu_offset && (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() =>
                  connection.current?.menuPage(
                    Math.max(0, (frame.menu_offset ?? 0) - 24),
                  )
                }
              >
                {t("execution.computer.prevPage")}
              </Button>
            )}
            {frame?.menu?.map((item) => (
              <Button
                variant="ghost"
                size="sm"
                className="h-auto justify-start whitespace-normal"
                key={item.index}
                type="button"
                disabled={!item.enabled || !available}
                onClick={() =>
                  void control(
                    { action: "menu_item", index: item.index },
                    frame.frame,
                  )
                }
              >
                {item.title}
              </Button>
            ))}
            {frame?.menu_next !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => connection.current?.menuPage(frame.menu_next!)}
              >
                {t("execution.computer.nextPage")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={!available}
              onClick={() => key("escape")}
            >
              {t("execution.computer.collapseMenu")}
            </Button>
          </div>
        )}
      </div>
      {typing && (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!text || !available) return;
            const value = text;
            if (await control({ action: "type", text: value }))
              setText((t) => (t === value ? "" : t));
          }}
        >
          <Input
            unstyled
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={256}
            aria-label={t("execution.computer.inputAriaLabel")}
            placeholder={t("execution.computer.inputPlaceholder")}
            autoComplete="off"
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !available) return;
              if (hasPrimaryShortcutModifier(e)) {
                if (e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (!browser) key("save");
                }
              } else if (!text && e.key === "Enter") {
                e.preventDefault();
                key("enter");
              }
            }}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            type="submit"
            className="enabled:text-brand"
            aria-label={t("execution.computer.sendText")}
            disabled={!text || !available}
          >
            <ArrowUp />
          </Button>
        </form>
      )}
      <footer>
        {!typing && stateLabel}
        {mine && !hasMenu && (
          <>
            {frame?.text_input !== true && (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                aria-pressed={textBarOpen}
                onClick={() => setTextBarOpen((open) => !open)}
                disabled={!available}
              >
                {textBarOpen
                  ? t("execution.computer.hideTextInput")
                  : t("execution.computer.sendText")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => key("select_all")}
              disabled={!available}
            >
              {t("execution.computer.selectAll")}
            </Button>
            {!browser && (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => key("save")}
                disabled={!available}
              >
                {t("execution.computer.save")}
              </Button>
            )}
          </>
        )}
        {mine && !foreground && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            className="computer-activate text-brand"
            disabled={!available}
            onClick={() => void control({ action: "focus" })}
          >
            {t("execution.computer.bringToFront")}
          </Button>
        )}
        {frame?.epoch && !stopped && (
          <>
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              className="computer-stop hover:bg-destructive hover:text-destructive-foreground"
              aria-label={t("execution.computer.stopControl")}
              title={t("execution.computer.stopControl")}
              disabled={busy}
              onClick={() => void control("stop")}
            >
              <Square />
            </Button>
            {status !== "human" || mine ? (
              <Button
                unstyled
                type="button"
                className="computer-handoff"
                disabled={busy}
                onClick={() => void control(mine ? "hand_back" : "take")}
              >
                {mine ? <RotateCcw /> : <Hand />}
                {mine
                  ? t("execution.computer.handBack")
                  : t("execution.computer.takeOver")}
              </Button>
            ) : null}
          </>
        )}
      </footer>
    </section>
  );
}
