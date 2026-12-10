import { useMemo, useState } from "react";
import { Download, RotateCcw } from "lucide-react";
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

export function HtmlPreviewDialog({
  open,
  html,
  onClose,
}: {
  open: boolean;
  html: string;
  onClose: () => void;
}) {
  const [runKey, setRunKey] = useState(0);
  const title = useMemo(() => extractHtmlTitle(html), [html]);
  const filename = useMemo(() => deriveHtmlDownloadFilename(html), [html]);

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
            onClick={() => setRunKey((k) => k + 1)}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>重新运行</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => triggerHtmlDownload(html, filename)}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>下载 .html</span>
          </Button>
          <DialogClose onClick={onClose} />
        </div>
      </DialogHeader>
      <DialogBody className="html-preview-body">
        {open && (
          <iframe
            key={runKey}
            className="html-preview-frame"
            sandbox="allow-scripts"
            srcDoc={html}
            title={title}
            referrerPolicy="no-referrer"
          />
        )}
      </DialogBody>
    </Dialog>
  );
}
