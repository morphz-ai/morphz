import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  getDocument,
  GlobalWorkerOptions,
  TextLayer,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import {
  hasPrimaryShortcutModifier,
  isApplePlatform,
} from "./keyboard-shortcuts.js";
import {
  ChevronLeft,
  ChevronRight,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { Content } from "../../../packages/core/src/model.js";
import { scopedStorage } from "./client.js";
import { SelectionActions } from "./SelectionActions.js";
import { quoteSource as quoteAttributes } from "./text-quote-dom.js";
import type { TextQuoteSource } from "../../../packages/core/src/text-quotes.js";
import { Button, Input, Select } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

GlobalWorkerOptions.workerSrc = workerUrl;
type Pdf = Extract<Content, { kind: "pdf" }>;
export function PdfAttachment({
  url,
  data,
  toolbarTarget,
}: {
  url?: string;
  data?: string;
  toolbarTarget?: HTMLElement | null;
}) {
  useLocale();
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null),
    [error, setError] = useState(false),
    [page, setPage] = useState(1);
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    setPage(1);
    setError(false);
    setPdf(null);
    const task = getDocument({
      ...(data
        ? { data: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) }
        : { url }),
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
      wasmUrl: "/pdfjs/wasm/",
    });
    let stopped = false;
    void task.promise
      .then((p) => {
        if (!stopped) setPdf(p);
      })
      .catch(() => {
        if (!stopped) setError(true);
      });
    const observer = new ResizeObserver((entries) =>
      setWidth(Math.max(200, Math.min(900, entries[0]!.contentRect.width))),
    );
    if (root.current) observer.observe(root.current);
    return () => {
      stopped = true;
      observer.disconnect();
      void task.destroy();
    };
  }, [url, data]);
  const controls = pdf && (
    <div className="pdf-controls">
      <Button
        unstyled
        disabled={page <= 1}
        aria-label={
          toolbarTarget
            ? t("reader.pdf.prevPage")
            : t("reader.pdf.attachmentPrevPage")
        }
        onClick={() => setPage(page - 1)}
      >
        <ChevronLeft />
      </Button>
      <span>
        {page} / {pdf.numPages}
      </span>
      <Button
        unstyled
        disabled={page >= pdf.numPages}
        aria-label={
          toolbarTarget
            ? t("reader.pdf.nextPage")
            : t("reader.pdf.attachmentNextPage")
        }
        onClick={() => setPage(page + 1)}
      >
        <ChevronRight />
      </Button>
    </div>
  );
  return (
    <div ref={root}>
      {error ? (
        <p role="alert">{t("reader.pdf.attachmentOpenFailed")}</p>
      ) : pdf ? (
        <>
          {toolbarTarget ? createPortal(controls, toolbarTarget) : controls}
          <PdfPage
            key={`${page}:${width}`}
            pdf={pdf}
            number={page}
            width={width}
          />
        </>
      ) : (
        <p>{t("reader.pdf.loading")}</p>
      )}
    </div>
  );
}
export function PdfPage({
  pdf,
  number,
  width,
  zoom = 1,
}: {
  pdf: PDFDocumentProxy;
  number: number;
  width: number;
  zoom?: number;
}) {
  useLocale();
  const canvas = useRef<HTMLCanvasElement>(null),
    layer = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false),
    [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(false);
    setError(false);
    layer.current?.replaceChildren();
    let stopped = false,
      render: RenderTask | undefined,
      text: TextLayer | undefined;
    void (async () => {
      const page = await pdf.getPage(number);
      if (stopped || !canvas.current || !layer.current) return;
      const base = page.getViewport({ scale: 1 });
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const desiredScale = (width * zoom) / Math.max(1, base.width);
      const maxScaleHeight = 10000 / Math.max(1, base.height);
      const maxScalePixels = Math.sqrt(
        12_000_000 /
          Math.max(1, base.width * base.height * ratio * ratio),
      );
      const scale = Math.max(
        0.1,
        Math.min(desiredScale, maxScaleHeight, maxScalePixels),
      );
      const viewport = page.getViewport({ scale });
      if (
        !Number.isFinite(viewport.height) ||
        viewport.height <= 0 ||
        viewport.height > 10000 ||
        viewport.width * viewport.height * ratio * ratio > 12_000_000
      )
        throw new Error("Page canvas exceeds safe dimensions");
      canvas.current.width = Math.floor(viewport.width * ratio);
      canvas.current.height = Math.floor(viewport.height * ratio);
      canvas.current.style.width = `${viewport.width}px`;
      canvas.current.style.height = `${viewport.height}px`;
      layer.current.style.setProperty("--total-scale-factor", String(scale));
      // Give the text layer ownership from the start. A fast page/width change
      // must cancel the previous PDF worker stream, including extraction that
      // has not yielded its first chunk. getTextContent() buffers the whole
      // stream and gives this effect no handle to cancel that work.
      const textLayer = new TextLayer({
        textContentSource: page.streamTextContent(),
        container: layer.current,
        viewport,
      });
      text = textLayer;
      render = page.render({
        canvas: canvas.current,
        viewport,
        transform: [ratio, 0, 0, ratio, 0, 0],
      });
      // Attach both rejection handlers even if initiating the text task throws.
      const textRendering = (async () => textLayer.render())();
      await Promise.all([render.promise, textRendering]);
      if (!stopped) setReady(true);
    })().catch(() => {
      if (!stopped) {
        render?.cancel();
        text?.cancel();
        setError(true);
      }
    });
    return () => {
      stopped = true;
      render?.cancel();
      text?.cancel();
    };
  }, [pdf, number, width, zoom]);
  return (
    <>
      {error && <p role="alert">{t("reader.pdf.pageRenderFailed")}</p>}
      {!ready && !error && (
        <p role="status">{t("reader.pdf.renderingPage", { page: number })}</p>
      )}
      <div
        className="pdf-page"
        style={{ width }}
        aria-label={t("reader.pdf.pageAria", { page: number })}
        aria-busy={!ready}
      >
        <canvas ref={canvas} />
        <div ref={layer} className="pdf-text-layer" />
      </div>
    </>
  );
}
const PDF_ZOOM_LEVELS = [0.75, 1, 1.25, 1.5, 2] as const;

export default function PdfReader({
  content,
  onSelect,
  initialPage,
  onRead,
  toolbarTarget,
  quoteSource,
}: {
  content: Pdf;
  onSelect: (quote: string, page: number, annotation?: boolean) => void;
  onRead?: (quote: string) => void;
  initialPage?: number | null;
  toolbarTarget?: HTMLElement | null;
  quoteSource?: Extract<TextQuoteSource, { kind: "artifact" }>;
}) {
  useLocale();
  const root = useRef<HTMLDivElement>(null);
  const { readLocal, writeLocal } = useState(() => scopedStorage())[0];
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null),
    [error, setError] = useState(false);
  const [number, setNumber] = useState(() => {
    const saved =
      initialPage ?? readLocal<number>("pdf-page:" + content.assetId, 1);
    return Number.isInteger(saved) &&
      saved >= 1 &&
      saved <= content.pages.length
      ? saved
      : 1;
  });
  const [zoom, setZoom] = useState<number>(() => {
    const saved = readLocal<number>("pdf-zoom:" + content.assetId, 1);
    return PDF_ZOOM_LEVELS.includes(saved as (typeof PDF_ZOOM_LEVELS)[number])
      ? saved
      : 1;
  });
  const [continuous, setContinuous] = useState<boolean>(() =>
    readLocal<boolean>("pdf-layout:" + content.assetId, false),
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const task = getDocument({
      url: scopeCloudApiUrl("/api/assets/" + content.assetId),
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
      wasmUrl: "/pdfjs/wasm/",
      useSystemFonts: false,
      verbosity: 0,
    });
    let stopped = false;
    void task.promise
      .then((value) => {
        if (!stopped) setPdf(value);
      })
      .catch(() => {
        if (!stopped) setError(true);
      });
    const observer = new ResizeObserver((entries) => {
      const available = Math.floor(entries[0]?.contentRect.width ?? 600);
      setWidth(Math.max(240, Math.min(available - 2, 920)));
    });
    if (root.current) observer.observe(root.current);
    return () => {
      stopped = true;
      observer.disconnect();
      void task.destroy();
    };
  }, [content.assetId]);
  function go(page: number) {
    setNumber(page);
    writeLocal("pdf-page:" + content.assetId, page);
    if (continuous) {
      root.current
        ?.querySelector<HTMLElement>(`[data-pdf-page="${page}"]`)
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }
  function updateZoom(next: number) {
    setZoom(next);
    writeLocal("pdf-zoom:" + content.assetId, next);
  }
  const zoomIndex = PDF_ZOOM_LEVELS.indexOf(
    zoom as (typeof PDF_ZOOM_LEVELS)[number],
  );
  const findMatches: { page: number; start: number }[] = [];
  const needle = findOpen ? findQuery.trim().toLocaleLowerCase() : "";
  if (needle) {
    for (let p = 0; p < content.pages.length; p++) {
      const hay = content.pages[p]!.toLocaleLowerCase();
      let from = 0;
      while (findMatches.length < 500) {
        const hit = hay.indexOf(needle, from);
        if (hit < 0) break;
        findMatches.push({ page: p + 1, start: hit });
        from = hit + needle.length;
      }
      if (findMatches.length >= 500) break;
    }
  }
  const activeMatchIndex =
    findMatches.length > 0 ? findIndex % findMatches.length : 0;
  function jumpMatch(delta: number) {
    if (!findMatches.length) return;
    const next =
      (activeMatchIndex + delta + findMatches.length) % findMatches.length;
    setFindIndex(next);
    go(findMatches[next]!.page);
  }
  useEffect(() => {
    setFindIndex(0);
    if (findMatches.length > 0) go(findMatches[0]!.page);
  }, [needle]);
  useEffect(() => {
    if (!continuous || !pdf) return;
    const elements = Array.from(
      root.current?.querySelectorAll<HTMLElement>("[data-pdf-page]") ?? [],
    );
    if (!elements.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const top = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!top) return;
        const p = Number((top.target as HTMLElement).dataset.pdfPage);
        if (Number.isInteger(p) && p >= 1 && p <= content.pages.length) {
          setNumber(p);
          writeLocal("pdf-page:" + content.assetId, p);
        }
      },
      { threshold: [0.35, 0.7] },
    );
    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [continuous, pdf, content.pages.length, number]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        hasPrimaryShortcutModifier(event) &&
        event.key.toLowerCase() === "f" &&
        !event.altKey &&
        !event.shiftKey
      ) {
        if (!root.current?.checkVisibility()) return;
        event.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  function exactQuote(raw: string) {
    const source = content.pages[number - 1]!;
    // PDF visual runs may insert line breaks/spaces differently. Map back to the exact stored page slice.
    let exact = source.includes(raw) ? raw : "";
    if (!exact && raw) {
      const chars: string[] = [],
        offsets: number[] = [];
      for (let i = 0; i < source.length; i++)
        if (!/\s/u.test(source[i]!)) {
          chars.push(source[i]!);
          offsets.push(i);
        }
      const needle = raw.replace(/\s/gu, ""),
        start = chars.join("").indexOf(needle);
      if (needle && start >= 0)
        exact = source.slice(
          offsets[start],
          offsets[start + needle.length - 1]! + 1,
        );
    }
    return exact.length <= 10000 ? exact : "";
  }
  const controls = (
    <div
      className="pdf-controls"
      role="group"
      aria-label={t("reader.pdf.toolsAria")}
    >
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("reader.pdf.prevPage")}
        disabled={number === 1}
        onClick={() => go(number - 1)}
      >
        <ChevronLeft />
      </Button>
      <label>
        <Select
          aria-label={t("reader.pdf.pageNumberAria")}
          className="w-auto"
          value={number}
          onChange={(e) => go(Number(e.target.value))}
        >
          {content.pages.map((_, i) => (
            <option key={i} value={i + 1}>
              {i + 1}
            </option>
          ))}
        </Select>{" "}
        / {content.pages.length}
      </label>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("reader.pdf.nextPage")}
        disabled={number === content.pages.length}
        onClick={() => go(number + 1)}
      >
        <ChevronRight />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("reader.pdf.zoomOut")}
        title={t("reader.pdf.zoomOut")}
        disabled={zoomIndex <= 0}
        onClick={() =>
          zoomIndex > 0 && updateZoom(PDF_ZOOM_LEVELS[zoomIndex - 1]!)
        }
      >
        <ZoomOut />
      </Button>
      <Button
        variant="ghost"
        size="xs"
        className="pdf-zoom-reset"
        aria-label={t("reader.pdf.zoomResetAria")}
        title={t("reader.pdf.zoomResetTitle")}
        onClick={() => updateZoom(1)}
      >
        {Math.round(zoom * 100)}%
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t("reader.pdf.zoomIn")}
        title={t("reader.pdf.zoomIn")}
        disabled={zoomIndex >= PDF_ZOOM_LEVELS.length - 1}
        onClick={() =>
          zoomIndex < PDF_ZOOM_LEVELS.length - 1 &&
          updateZoom(PDF_ZOOM_LEVELS[zoomIndex + 1]!)
        }
      >
        <ZoomIn />
      </Button>
      <Button
        unstyled
        className="pdf-continuous-toggle"
        aria-label={t("reader.pdf.continuousAria")}
        title={t("reader.pdf.continuousTitle")}
        aria-pressed={continuous}
        onClick={() => {
          const next = !continuous;
          setContinuous(next);
          writeLocal("pdf-layout:" + content.assetId, next);
        }}
      >
        {t("reader.pdf.continuousLabel")}
      </Button>
      <Button
        unstyled
        aria-label={t("reader.pdf.findAria")}
        title={t("reader.pdf.findTitle", {
          shortcut: isApplePlatform() ? "⌘F" : "Ctrl+F",
        })}
        aria-pressed={findOpen}
        onClick={() => {
          const next = !findOpen;
          setFindOpen(next);
          if (next) requestAnimationFrame(() => findInputRef.current?.focus());
        }}
      >
        <Search />
      </Button>
    </div>
  );
  const windowStart = Math.max(1, number - 2);
  const windowEnd = Math.min(content.pages.length, number + 2);
  return (
    <div
      className="pdf-reader"
      ref={root}
      data-quote-menu="local"
      {...(quoteSource
        ? quoteAttributes({ ...quoteSource, page: number })
        : {})}
    >
      <SelectionActions
        root={root}
        onAction={(action, raw) => {
          const exact = exactQuote(raw);
          if (!exact) return;
          if (action === "read") onRead?.(exact);
          else onSelect(exact, number, action === "annotate");
        }}
      />
      {toolbarTarget ? createPortal(controls, toolbarTarget) : controls}
      {findOpen && (
        <div
          className="pdf-find-bar"
          role="search"
          aria-label={t("reader.pdf.findBarAria")}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setFindOpen(false);
            }
          }}
        >
          <Input
            unstyled
            ref={findInputRef}
            aria-label={t("reader.pdf.findInputAria")}
            placeholder={t("reader.pdf.findPlaceholder")}
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFindOpen(false);
              } else if (e.key === "Enter") {
                e.preventDefault();
                jumpMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="muted">
            {needle
              ? findMatches.length
                ? `${activeMatchIndex + 1} / ${findMatches.length}`
                : "0 / 0"
              : ""}
          </span>
          <Button
            unstyled
            className="icon-button"
            aria-label={t("reader.pdf.findPrevMatch")}
            disabled={!findMatches.length}
            onClick={() => jumpMatch(-1)}
          >
            <ChevronLeft />
          </Button>
          <Button
            unstyled
            className="icon-button"
            aria-label={t("reader.pdf.findNextMatch")}
            disabled={!findMatches.length}
            onClick={() => jumpMatch(1)}
          >
            <ChevronRight />
          </Button>
          <Button
            unstyled
            className="icon-button"
            aria-label={t("reader.pdf.findClose")}
            onClick={() => setFindOpen(false)}
          >
            <X />
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="error-banner">
          {t("reader.pdf.originalReadFailed")}
        </p>
      ) : pdf ? (
        continuous ? (
          <div className="pdf-continuous-list">
            {content.pages.map((_, idx) => {
              const p = idx + 1;
              const inWindow = p >= windowStart && p <= windowEnd;
              return (
                <div
                  key={p}
                  className="pdf-continuous-page"
                  data-pdf-page={p}
                >
                  {inWindow ? (
                    <PdfPage
                      key={`${p}:${width}:${zoom}`}
                      pdf={pdf}
                      number={p}
                      width={width}
                      zoom={zoom}
                    />
                  ) : (
                    <div
                      className="pdf-page-placeholder"
                      style={{ minHeight: Math.round(width * zoom * 1.3) }}
                    >
                      {t("reader.pdf.pagePlaceholder", { page: p })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <PdfPage
            key={`${number}:${width}:${zoom}`}
            pdf={pdf}
            number={number}
            width={width}
            zoom={zoom}
          />
        )
      ) : (
        <p role="status">{t("reader.pdf.opening")}</p>
      )}
      <details className="pdf-extracted">
        <summary>
          {t("reader.pdf.extractedSummary", { page: number })}
        </summary>
        <p>
          {content.pages[number - 1] || t("reader.pdf.extractedEmpty")}
        </p>
      </details>
    </div>
  );
}
