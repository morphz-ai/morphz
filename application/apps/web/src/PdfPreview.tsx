import { useEffect, useRef, useState } from "react";
import { getDocument, GlobalWorkerOptions, type RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { readerBookCache } from "./cache/workspace-caches.js";
import { resolveCellUrlSync } from "./cell-direct.js";
GlobalWorkerOptions.workerSrc = workerUrl;

const MAX_PDF_PREVIEW_CONCURRENCY = 3;
let activePdfPreviews = 0;
const pdfPreviewQueue: Array<() => void> = [];

function schedulePdfPreview(run: () => Promise<void>): () => void {
  let cancelled = false;
  let started = false;
  const start = () => {
    if (cancelled || started) return;
    started = true;
    activePdfPreviews += 1;
    void run().finally(() => {
      activePdfPreviews = Math.max(0, activePdfPreviews - 1);
      pdfPreviewQueue.shift()?.();
    });
  };
  if (activePdfPreviews < MAX_PDF_PREVIEW_CONCURRENCY) start();
  else pdfPreviewQueue.push(start);
  return () => {
    cancelled = true;
    const index = pdfPreviewQueue.indexOf(start);
    if (index >= 0) pdfPreviewQueue.splice(index, 1);
  };
}

/** First-page preview of the existing authorized asset; bounded & viewport lazy. */
export default function PdfPreview({
  assetId,
  url,
}: {
  assetId: string;
  url?: string;
}) {
  const targetUrl = resolveCellUrlSync(url ?? `/api/assets/${assetId}`);
  const cachedThumb = readerBookCache.pdfThumbnails.get(targetUrl);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState(false);
  const [thumbSrc, setThumbSrc] = useState<string | null>(cachedThumb ?? null);
  useEffect(() => {
    const existing = readerBookCache.pdfThumbnails.get(targetUrl);
    if (existing) {
      setThumbSrc(existing);
      setError(false);
      return;
    }
    setThumbSrc(null);
    setError(false);
    const node = canvas.current;
    if (!node) return;
    let stopped = false,
      render: RenderTask | undefined,
      task: ReturnType<typeof getDocument> | undefined,
      cancelQueue: (() => void) | undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        cancelQueue = schedulePdfPreview(async () => {
          if (stopped) return;
          task = getDocument({
            url: targetUrl,
            withCredentials: true,
            cMapUrl: "/pdfjs/cmaps/",
            cMapPacked: true,
            standardFontDataUrl: "/pdfjs/standard_fonts/",
            wasmUrl: "/pdfjs/wasm/",
          });
          try {
            const doc = await task.promise;
            if (stopped) return;
            const page = await doc.getPage(1);
            const natural = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({
              scale: Math.min(440 / natural.width, 300 / natural.height),
            });
            if (stopped || !canvas.current) return;
            if (
              !Number.isFinite(viewport.width * viewport.height) ||
              viewport.width < 1 ||
              viewport.height < 1
            )
              throw new Error("Invalid page size");
            canvas.current.width = Math.ceil(viewport.width);
            canvas.current.height = Math.ceil(viewport.height);
            render = page.render({ canvas: canvas.current, viewport });
            await render.promise;
            try {
              const dataUrl = canvas.current.toDataURL("image/png");
              readerBookCache.pdfThumbnails.set(targetUrl, dataUrl);
            } catch {
              // Tainted or unsupported canvas export is non-fatal.
            }
          } catch {
            if (!stopped) setError(true);
          } finally {
            void task?.destroy();
          }
        });
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => {
      stopped = true;
      observer.disconnect();
      cancelQueue?.();
      render?.cancel();
      void task?.destroy();
    };
  }, [targetUrl]);
  return error ? (
    <span>预览暂不可用，仍可打开阅读</span>
  ) : thumbSrc ? (
    <img src={thumbSrc} alt="PDF 首页预览" />
  ) : (
    <canvas ref={canvas} aria-label="PDF 首页预览" role="img" />
  );
}
