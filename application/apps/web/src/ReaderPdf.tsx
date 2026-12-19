import { useEffect, useRef, useState } from "react";
import { getDocument, type PDFDocumentProxy } from "pdfjs-dist";
import { PdfPage } from "./PdfReader.js";
import { retainReaderPdfDocument } from "./cache/workspace-caches.js";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import { t, useLocale } from "./i18n/index.js";

/** Lazy: the PDF engine does not increase the normal conversation startup cost. */
export default function ReaderPdf({
  bookKey,
  assetId,
  url,
  page,
  ocr,
  line,
  zoom = 1,
}: {
  bookKey: string;
  assetId: string;
  url?: string;
  page: number;
  ocr?: import("../../../packages/core/src/reader-ocr.js").ReadingOcr;
  line?: number;
  zoom?: number;
}) {
  const docUrl = url ? scopeCloudApiUrl(url) : scopeCloudApiUrl(`/api/assets/${assetId}`);
  const key = JSON.stringify([bookKey, docUrl]);
  const [loaded, setLoaded] = useState<{
    key: string;
    pdf?: PDFDocumentProxy;
    error?: boolean;
  }>();
  useLocale();
  const { pdf, error } = loaded?.key === key ? loaded : {};
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
  useEffect(() => {
    let stopped = false;
    const lease = retainReaderPdfDocument(key, () => {
      const task = getDocument({
        url: docUrl,
        cMapUrl: "/pdfjs/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/pdfjs/standard_fonts/",
        wasmUrl: "/pdfjs/wasm/",
        useSystemFonts: false,
        verbosity: 0,
      });
      return { promise: task.promise, dispose: () => task.destroy() };
    });
    void lease.promise
      .then((p) => {
        if (!stopped) setLoaded({ key, pdf: p });
      })
      .catch(() => {
        if (!stopped) setLoaded({ key, error: true });
      });
    return () => {
      stopped = true;
      lease.release();
    };
  }, [key, docUrl]);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const measured = entry?.contentRect.width ?? 0;
      // Retain the last useful canvas across temporary hiding and sub-pixel
      // layout noise. Every actual width change still cancels and redraws it.
      if (measured > 0)
        setWidth(Math.max(200, Math.min(1000, Math.floor(measured))));
    });
    if (root.current) observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={root} className="reader-pdf-page">
      {error ? (
        <p role="alert">{t("reader.pdf.sourcePageReadFailed")}</p>
      ) : pdf ? (
        <PdfPage
          key={`${assetId}:${page}:${width}:${zoom}`}
          pdf={pdf}
          number={page}
          width={width}
          zoom={zoom}
        />
      ) : (
        <p role="status">{t("reader.pdf.renderingOriginalPage")}</p>
      )}
      {ocr && ocr.items[line ?? 0] && (
        <svg
          className="reader-ocr-box"
          viewBox={`0 0 ${ocr.image.width} ${ocr.image.height}`}
          aria-hidden="true"
        >
          <polygon
            points={ocr.items[line ?? 0]!.poly.map((p) => p.join(",")).join(
              " ",
            )}
          />
        </svg>
      )}
    </div>
  );
}
