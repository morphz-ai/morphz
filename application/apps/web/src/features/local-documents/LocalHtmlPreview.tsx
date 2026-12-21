import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { t, useLocale } from "../../i18n/index.js";
import { StaticBrowserHtmlPreview } from "../../BrowserHtmlPreview.js";

export type HtmlSelectionPayload = {
  text: string;
  start: number;
  end: number;
  prefix: string;
  suffix: string;
  rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
};

export type LocalHtmlPreviewHandle = {
  locateText: (text: string) => void;
};

export const LocalHtmlPreview = forwardRef<
  LocalHtmlPreviewHandle,
  {
    localDocId: string;
    identityKey: string;
    title: string;
    reloadKey: number;
    fallbackHtml?: string;
    onSelect?: (
      selection: HtmlSelectionPayload,
      screenPoint: { x: number; y: number },
    ) => void;
    onClearSelection?: () => void;
  }
>(function LocalHtmlPreview(
  {
    localDocId,
    identityKey,
    title,
    reloadKey,
    fallbackHtml,
    onSelect,
    onClearSelection,
  },
  ref,
) {
  useLocale();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [preview, setPreview] = useState<{
    token: string;
    url: string;
    origin: string;
  } | null>(null);
  const [error, setError] = useState("");
  const previewRef = useRef<{ token: string; origin: string } | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onClearRef = useRef(onClearSelection);
  onClearRef.current = onClearSelection;

  useImperativeHandle(ref, () => ({
    locateText: (text: string) => {
      const current = previewRef.current;
      const win = frameRef.current?.contentWindow;
      if (!current || !win || !text.trim()) return;
      try {
        win.postMessage(
          {
            type: "morphz-local-html-locate",
            token: current.token,
            text,
          },
          current.origin,
        );
      } catch {
        // Ignore cross-frame messaging errors while reloading.
      }
    },
  }));

  useEffect(() => {
    const api = window.morphzDesktop?.localDocuments;
    if (!api) {
      setError(t("localDocs.errors.previewUnavailable"));
      return;
    }
    let cancelled = false;
    setError("");
    setPreview(null);
    previewRef.current = null;
    void api
      .openHtmlPreview(localDocId)
      .then((issued) => {
        if (cancelled) {
          void api.closeHtmlPreview(issued.token).catch(() => {});
          return;
        }
        let origin = "";
        try {
          origin = new URL(issued.url).origin;
        } catch {
          void api.closeHtmlPreview(issued.token).catch(() => {});
          setError(t("localDocs.errors.previewUnavailable"));
          return;
        }
        previewRef.current = { token: issued.token, origin };
        setPreview({ ...issued, origin });
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : t("localDocs.errors.previewUnavailable"),
          );
        }
      });
    return () => {
      cancelled = true;
      const old = previewRef.current;
      previewRef.current = null;
      if (old) {
        void api.closeHtmlPreview(old.token).catch(() => {});
      }
    };
  }, [identityKey, localDocId, reloadKey]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const current = previewRef.current;
      if (!current) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      if (event.origin !== current.origin) return;
      const data = event.data;
      if (
        !data ||
        typeof data !== "object" ||
        data.type !== "morphz-local-html-selection" ||
        data.token !== current.token
      ) {
        return;
      }
      if (data.cleared) {
        onClearRef.current?.();
        return;
      }
      const text = typeof data.text === "string" ? data.text.trim() : "";
      if (!text) return;
      const bounds = frameRef.current?.getBoundingClientRect();
      const rect = data.rect ?? {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      };
      onSelectRef.current?.(
        {
          text,
          start: Number(data.start) || 0,
          end: Number(data.end) || text.length,
          prefix: typeof data.prefix === "string" ? data.prefix : "",
          suffix: typeof data.suffix === "string" ? data.suffix : "",
          rect,
        },
        {
          x: (bounds?.left ?? 0) + (Number(rect.right) || 0),
          y: (bounds?.top ?? 0) + (Number(rect.bottom) || 0),
        },
      );
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  if (error) {
    return (
      <div className="flex h-full flex-col">
        <p
          className="border-b border-border/50 px-3 py-2 text-xs text-ink-secondary"
          role="status"
        >
          {error}
        </p>
        {fallbackHtml !== undefined ? (
          <div className="min-h-0 flex-1">
            <StaticBrowserHtmlPreview html={fallbackHtml} title={title} />
          </div>
        ) : null}
      </div>
    );
  }

  if (!preview) {
    return (
      <div
        className="flex h-full items-center justify-center text-sm text-ink-secondary"
        role="status"
      >
        {t("common.browserHtmlPreview.opening")}
      </div>
    );
  }

  return (
    <iframe
      ref={frameRef}
      key={preview.token}
      title={title}
      src={preview.url}
      className="h-full w-full border-0 bg-surface"
      sandbox="allow-scripts allow-same-origin"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'"
      referrerPolicy="no-referrer"
    />
  );
});
