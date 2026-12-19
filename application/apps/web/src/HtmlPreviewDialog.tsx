import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, RotateCcw } from "lucide-react";
import {
  htmlPreviewDocumentPath,
  maxHtmlPreviewLength,
} from "../../../packages/core/src/resource-policy.js";
import {
  deriveHtmlDownloadFilename,
  extractHtmlTitle,
} from "./code-highlight.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogHeader,
  DialogTitle,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function triggerHtmlDownload(code: string, filename?: string): void {
  if (typeof document === "undefined") return;
  const name = filename ?? deriveHtmlDownloadFilename(code);
  const blob = new Blob([code], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function HtmlPreviewFrame({
  html,
  title,
}: {
  html: string;
  title: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [channel] = useState(() => crypto.randomUUID());
  useLayoutEffect(() => {
    const child = frame.current?.contentWindow;
    if (!child || html.length > maxHtmlPreviewLength) return;
    const send = (event: MessageEvent) => {
      if (
        event.source !== child ||
        event.origin !== "null" ||
        event.data?.type !== "morphz-html-preview-ready" ||
        event.data?.channel !== channel
      )
        return;
      window.removeEventListener("message", send);
      child.postMessage({ type: "morphz-html-preview", channel, html }, "*");
    };
    window.addEventListener("message", send);
    return () => window.removeEventListener("message", send);
  }, [channel, html]);
  return (
    <iframe
      ref={frame}
      className="html-preview-frame"
      sandbox="allow-scripts"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'"
      src={`${htmlPreviewDocumentPath}#${channel}`}
      title={title}
      referrerPolicy="no-referrer"
    />
  );
}

export function HtmlPreviewDialog({
  open,
  html,
  onClose,
}: {
  open: boolean;
  html: string;
  onClose: () => void;
}) {
  useLocale();
  const [run, setRun] = useState({ key: 0, html });
  const title = useMemo(() => extractHtmlTitle(run.html), [run.html]);
  const filename = useMemo(
    () => deriveHtmlDownloadFilename(run.html),
    [run.html],
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="full"
      lightDismiss
      aria-label={title}
      className="html-preview-dialog"
    >
      <DialogHeader className="html-preview-header">
        <DialogTitle className="truncate">{title}</DialogTitle>
        <div className="html-preview-toolbar">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              setRun((current) => ({ ...current, key: current.key + 1 }))
            }
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("common.htmlPreview.rerun")}</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => triggerHtmlDownload(run.html, filename)}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("common.htmlPreview.downloadHtml")}</span>
          </Button>
          <DialogClose onClick={onClose} />
        </div>
      </DialogHeader>
      <DialogBody className="html-preview-body">
        {open && (
          <HtmlPreviewFrame key={run.key} html={run.html} title={title} />
        )}
      </DialogBody>
    </Dialog>
  );
}
