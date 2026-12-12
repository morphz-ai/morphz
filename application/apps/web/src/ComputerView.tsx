import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowUp,
  Hand,
  Maximize2,
  Minimize2,
  MonitorPlay,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import type { ComputerInput } from "../../../packages/core/src/computer-use.js";
import {
  ComputerViewer,
  connectViewer,
  windowPoint,
  type ComputerSource,
  type ViewerState,
} from "./features/execution/computer-viewer.js";

const pictures = new EventTarget();
export function showComputer(source: ComputerSource) {
  pictures.dispatchEvent(new CustomEvent("view", { detail: source }));
}

type PictureBrowser = Window & {
  documentPictureInPicture?: {
    requestWindow(options: { width: number; height: number }): Promise<Window>;
  };
};
async function floatingWindow() {
  let child: Window | null | undefined;
  try {
    const arm = window.morphzDesktop?.armComputerPicture;
    child = arm
      ? window.open("about:blank", await arm(), "popup")
      : await (
          window as PictureBrowser
        ).documentPictureInPicture?.requestWindow({ width: 480, height: 360 });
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

export function ComputerStage({ identity }: { identity: string }) {
  const [sources, setSources] = useState<ComputerSource[]>([]);
  const [external, setExternal] = useState<Window | null>(null);
  const [solo, setSolo] = useState<string>();
  const [notice, setNotice] = useState("");
  const popup = useRef<Promise<Window | null> | null>(null);
  useEffect(() => {
    let live = true;
    const open = async (event: Event) => {
      const source = (event as CustomEvent<ComputerSource>).detail;
      if (!popup.current) {
        popup.current = floatingWindow();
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
            setExternal(null);
            setSolo(undefined);
            setNotice("");
          },
          { once: true },
        );
      } else await popup.current;
      if (!live) return;
      setSolo(undefined);
      setSources((prev) => {
        const existing = prev.find((s) => s.thread === source.thread);
        if (existing) {
          if (existing.jobId === source.jobId) return prev;
          return prev.map((item) => (item === existing ? source : item));
        }
        if (prev.length >= 4) return prev;
        return [...prev, source];
      });
    };
    pictures.addEventListener("view", open);
    return () => {
      live = false;
      pictures.removeEventListener("view", open);
      void popup.current?.then((w) => w?.close());
      popup.current = null;
    };
  }, []);
  useEffect(() => {
    if (sources.length < 4) return;
    const overflow = (event: Event) => {
      if (
        !sources.some(
          (s) =>
            s.thread === (event as CustomEvent<ComputerSource>).detail.thread,
        )
      )
        setNotice("已打开四个画面，请先关闭一个。");
    };
    pictures.addEventListener("view", overflow);
    return () => pictures.removeEventListener("view", overflow);
  }, [sources]);
  const position = useInlinePosition(!external && sources.length > 0);
  if (!sources.length) return null;
  const host = external ?? window;
  const surface = (
    <aside
      ref={position}
      className="computer-stage"
      aria-label="电脑画面"
      data-count={sources.length}
      data-external={!!external}
      data-multiple={sources.length > 1 && !solo}
      data-expanded={!!solo}
    >
      {notice && <div role="status">{notice}</div>}
      {sources.map((source) => (
        <ComputerTile
          key={source.jobId}
          identity={identity}
          source={source}
          host={host}
          hidden={!!solo && solo !== source.thread}
          thumbnail={!solo && sources.length > 1}
          expand={
            sources.length > 1 || !external
              ? () => setSolo(solo ? undefined : source.thread)
              : undefined
          }
          expanded={!!solo}
          close={() => {
            setSources((items) =>
              items.filter((item) => item.thread !== source.thread),
            );
            setSolo(undefined);
            setNotice("");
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
  source,
  host,
  hidden,
  thumbnail,
  expand,
  expanded,
  close,
}: {
  identity: string;
  source: ComputerSource;
  host: Window;
  hidden: boolean;
  thumbnail: boolean;
  expand?: () => void;
  expanded: boolean;
  close: () => void;
}) {
  const [state, setState] = useState<ViewerState>({ mine: false, busy: false });
  const [text, setText] = useState("");
  const connection = useRef<ComputerViewer | null>(null);
  const tile = useRef<HTMLElement>(null);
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
    let visible = !hidden;
    const update = () => stream.setVisible(!doc.hidden && !hidden && visible);
    const pause = () => stream.setVisible(false);
    const Observer = (host as Window & typeof globalThis).IntersectionObserver;
    const intersection = Observer
      ? new Observer(([entry]) => {
          visible = !!entry?.isIntersecting;
          update();
        })
      : null;
    if (tile.current) intersection?.observe(tile.current);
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
  const url = frame?.jpeg ? "data:image/jpeg;base64," + frame.jpeg : undefined;
  useEffect(() => {
    const img = image.current;
    decoded.current = undefined;
    if (!img || !url || !frame?.frame) return;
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
  }, [url, frame?.frame]);
  const status = frame?.controller;
  const stopped = status === "stopped";
  const available = !!frame?.frame && mine && !busy;
  const control = (
    input: ComputerInput | "take" | "hand_back" | "stop",
    token?: string,
  ) => connection.current?.control(input, token);
  const pointer = (
    event:
      ReactMouseEvent<HTMLImageElement> | ReactWheelEvent<HTMLImageElement>,
  ) => {
    if (!available || !decoded.current || !frame?.width || !frame.height)
      return;
    const point = windowPoint(
      event.currentTarget.getBoundingClientRect(),
      { width: frame.width, height: frame.height },
      event.clientX,
      event.clientY,
    );
    if (!point) return;
    if ("deltaY" in event) {
      const delta = Math.max(-4096, Math.min(4096, Math.round(-event.deltaY)));
      if (delta)
        void control({ action: "scroll", ...point, delta }, decoded.current);
    } else void control({ action: "click", ...point }, decoded.current);
  };
  const title = frame?.source?.title || frame?.source?.app || source.target;
  const label = error
    ? "已断开"
    : stopped
      ? "已停止"
      : mine
        ? "由我控制"
        : status === "human"
          ? "另一端已接管"
          : status === "paused"
            ? "已暂停"
            : frame?.jpeg
              ? "由 Agent 控制"
              : "连接中…";
  const key = (key: Extract<ComputerInput, { action: "key" }>["key"]) =>
    void control({ action: "key", key });
  return (
    <section
      hidden={hidden}
      ref={tile}
      className="computer-tile"
      aria-label={source.target}
      data-mine={mine}
    >
      <header>
        <MonitorPlay size={16} aria-hidden="true" />
        <strong title={title}>{title}</strong>
        {title !== source.target && (
          <small title={source.target}>{source.target}</small>
        )}
        {expand && (
          <button
            type="button"
            aria-label={expanded ? "缩小画面" : "放大画面"}
            onClick={expand}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </button>
        )}
        <button
          type="button"
          title={mine ? "关闭并暂停控制" : "关闭画面"}
          aria-label={mine ? "关闭并暂停控制" : "关闭画面"}
          onClick={close}
        >
          <X />
        </button>
      </header>
      <div className="computer-pixels">
        {url ? (
          <img
            ref={image}
            src={url}
            alt={title}
            draggable={false}
            onClick={pointer}
            onWheel={pointer}
          />
        ) : (
          <div role="status">
            {error ?? (status === "paused" ? "接管后可继续操作" : label)}
            {(error || status === "human") && (
              <button
                type="button"
                onClick={() => void connection.current?.open()}
              >
                <RotateCcw />
                重新连接
              </button>
            )}
          </div>
        )}
      </div>
      {mine && (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!text || !available) return;
            const value = text;
            if (await control({ action: "type", text: value }))
              setText((t) => (t === value ? "" : t));
          }}
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={256}
            aria-label="向所选窗口输入"
            placeholder="向窗口输入文字"
            autoComplete="off"
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !available) return;
              if (e.metaKey || e.ctrlKey) {
                if (e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  key("save");
                }
              } else if (!text && e.key === "Enter") {
                e.preventDefault();
                key("enter");
              }
            }}
          />
          <button
            type="submit"
            aria-label="输入文字"
            disabled={!text || !available}
          >
            <ArrowUp />
          </button>
          <button
            type="button"
            onClick={() => key("select_all")}
            disabled={!available}
          >
            全选
          </button>
          <button
            type="button"
            onClick={() => key("save")}
            disabled={!available}
          >
            保存
          </button>
        </form>
      )}
      <footer>
        <span role="status" data-live={!!url}>
          <i />
          {label}
        </span>
        {frame?.epoch && !stopped && (
          <>
            <button
              type="button"
              className="computer-stop"
              aria-label="停止窗口控制"
              title="停止窗口控制"
              disabled={busy}
              onClick={() => void control("stop")}
            >
              <Square />
            </button>
            {status !== "human" || mine ? (
              <button
                type="button"
                className="computer-handoff"
                disabled={busy}
                onClick={() => void control(mine ? "hand_back" : "take")}
              >
                {mine ? <RotateCcw /> : <Hand />}
                {mine ? "交还" : "接管"}
              </button>
            ) : null}
          </>
        )}
      </footer>
    </section>
  );
}
