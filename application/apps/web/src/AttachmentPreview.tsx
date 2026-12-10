import { lazy, Suspense, useEffect, useState } from "react";
import { FileText } from "lucide-react";
import type { InputAttachment } from "../../../packages/core/src/model.js";
import { cellFetch, resolveCellUrlSync } from "./cell-direct.js";
import { useImagePreviewSize } from "./useImagePreviewSize.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  FieldError,
} from "./components/ui/index.js";
const PdfAttachment = lazy(() =>
  import("./PdfReader.js").then((m) => ({ default: m.PdfAttachment })),
);

/** Preview the same scoped resource in place; never navigate the app or create an Artifact. */
export function AttachmentPreview({
  attachment: a,
  source,
}: {
  attachment: InputAttachment;
  source?: { projectId: string; conversationId: string; inputId: string };
}) {
  const [open, setOpen] = useState(false);
  const image = !a.mime || a.mime.startsWith("image/");
  const url = resolveCellUrlSync(
    `/api/attachments/${a.assetId}${source ? `?${new URLSearchParams(source)}` : ""}`,
  );
  return (
    <>
      <Button
        unstyled
        className="attachment-preview-button"
        title={a.name}
        aria-label={`预览附件 ${a.name}`}
        onClick={() => setOpen(true)}
      >
        {image ? (
          <img src={url} alt={a.name} />
        ) : (
          <span className="attachment-file">
            <FileText />
            {a.name}
          </span>
        )}
      </Button>
      {open && <Preview a={a} url={url} onClose={() => setOpen(false)} />}
    </>
  );
}
function Preview({
  a,
  url,
  onClose,
}: {
  a: InputAttachment;
  url: string;
  onClose(): void;
}) {
  const imageSize = useImagePreviewSize();
  const isImage = !a.mime || a.mime.startsWith("image/");
  const [text, setText] = useState<string | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    if (!a.mime?.startsWith("text/")) return;
    const abort = new AbortController();
    void cellFetch(url, { signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error("附件不可读取，请检查连接与访问权限。");
        setText(await r.text());
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [url, a.mime]);
  return (
    <Dialog
      className={`attachment-preview-dialog${isImage ? " image-preview-dialog" : ""}`}
      style={isImage ? imageSize.style : undefined}
      aria-label={`附件预览：${a.name}`}
      lightDismiss
      size="lg"
      onClose={onClose}
    >
      <DialogHeader>
        <DialogTitle className="truncate">{a.name}</DialogTitle>
        <DialogClose aria-label="关闭附件预览" onClick={onClose} />
      </DialogHeader>
      {error ? (
        <FieldError>{error}</FieldError>
      ) : a.mime === "application/pdf" ? (
        <Suspense
          fallback={
            <p className="text-xs text-muted-foreground py-4">正在打开 PDF…</p>
          }
        >
          <PdfAttachment url={url} />
        </Suspense>
      ) : a.mime?.startsWith("text/") ? (
        <pre className="max-h-[calc(100dvh-112px)] overflow-auto rounded-control border border-border bg-surface-subtle p-3 text-xs">
          {text ?? "正在读取…"}
        </pre>
      ) : (
        <img
          src={url}
          alt={a.name}
          className="w-auto rounded-control object-contain"
          onLoad={imageSize.onLoad}
          onError={() => setError("图片不可读取，请检查连接与访问权限。")}
        />
      )}
    </Dialog>
  );
}
