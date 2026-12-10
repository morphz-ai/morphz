import { useEffect, useRef, useState } from "react";
import { getDocument, type PDFDocumentProxy } from "pdfjs-dist";
import { PdfPage } from "./PdfReader.js";
import { readerBookCache } from "./cache/workspace-caches.js";
import { resolveCellUrlSync } from "./cell-direct.js";

/** Lazy: the PDF engine does not increase the normal conversation startup cost. */
export default function ReaderPdf({
  assetId,
  url,
  page,
  ocr,
  line,
  zoom = 1,
}: {
  assetId: string;
  url?: string;
  page: number;
  ocr?: import("../../../packages/core/src/reader-ocr.js").ReadingOcr;
  line?: number;
  zoom?: number;
}) {
  const docUrl = resolveCellUrlSync(url ?? `/api/assets/${assetId}`);
  const initialEntry = readerBookCache.pdfDocs.get(docUrl);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(
    initialEntry?.doc ?? null,
  ),
    [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
  useEffect(() => {
    setError("");
    const existing = readerBookCache.pdfDocs.get(docUrl);
    if (existing?.doc) {
      setPdf(existing.doc);
      return;
    }
    setPdf(null);
    let stopped = false;
    const entry = existing ?? (() => {
      const task = getDocument({
        url: docUrl,
        withCredentials: true,
        cMapUrl: "/pdfjs/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/pdfjs/standard_fonts/",
        wasmUrl: "/pdfjs/wasm/",
        useSystemFonts: false,
        verbosity: 0,
      });
      const created: {
        promise: Promise<PDFDocumentProxy>;
        doc?: PDFDocumentProxy;
      } = {
        promise: task.promise.then((doc) => {
          created.doc = doc;
          return doc;
        }),
      };
      readerBookCache.pdfDocs.set(docUrl, created);
      return created;
    })();
    void entry.promise
      .then((p) => {
        if (!stopped) setPdf(p);
      })
      .catch(() => {
        if (readerBookCache.pdfDocs.peek(docUrl) === entry) {
          readerBookCache.pdfDocs.delete(docUrl);
        }
        if (!stopped) setError("PDF 原页无法读取，请重新打开。");
      });
    return () => {
      stopped = true;
    };
  }, [docUrl]);
  useEffect(() => {
    const observer = new ResizeObserver((entries) =>
      setWidth(Math.max(200, Math.min(1000, entries[0]!.contentRect.width))),
    );
    if (root.current) observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={root} className="reader-pdf-page">
      {error ? (
        <p role="alert">{error}</p>
      ) : pdf ? (
        <PdfPage
          key={`${assetId}:${page}:${width}:${zoom}`}
          pdf={pdf}
          number={page}
          width={width}
          zoom={zoom}
        />
      ) : (
        <p role="status">正在渲染原页…</p>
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
