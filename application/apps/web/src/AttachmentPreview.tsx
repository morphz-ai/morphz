import { lazy, Suspense, useEffect, useState } from "react";
import { BookmarkPlus, Check, Copy, Download, ExternalLink, FileText } from "lucide-react";
import type { InputAttachment } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { copyText } from "./clipboard-text.js";
import { useImagePreviewSize } from "./useImagePreviewSize.js";
import { MessageFileLabel } from "./MessageFileLabel.js";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  FieldError,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
const PdfAttachment = lazy(() =>
  import("./PdfReader.js").then((m) => ({ default: m.PdfAttachment })),
);

const SAFE_RASTER_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
  "image/x-icon",
]);

function isRasterImageMime(mime?: string): boolean {
  if (!mime) return true;
  return SAFE_RASTER_IMAGE_MIMES.has(mime.toLowerCase());
}

function isTextLikeMime(mime?: string): boolean {
  if (!mime) return false;
  const lower = mime.toLowerCase();
  return (
    lower.startsWith("text/") ||
    lower === "application/json" ||
    lower === "application/x-ndjson" ||
    lower === "application/xml" ||
    lower === "application/yaml" ||
    lower === "application/javascript" ||
    lower === "application/typescript" ||
    lower === "image/svg+xml" ||
    lower.endsWith("+json") ||
    lower.endsWith("+xml")
  );
}

const SAVEABLE_ATTACHMENT_MIMES = new Set([
  "text/markdown",
  "text/x-markdown",
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "application/epub+zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/rtf",
  "text/rtf",
  "text/html",
]);

const SAVEABLE_ATTACHMENT_EXTS = new Set([
  "md",
  "markdown",
  "txt",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "pdf",
  "epub",
  "docx",
  "rtf",
  "html",
  "htm",
]);

/** Keep availability aligned with `importPlatformContentAttachment` backend checks. */
export function canSaveAttachmentToLibrary(a: InputAttachment): boolean {
  const mime = a.mime?.toLowerCase().trim() ?? "";
  if (mime && SAVEABLE_ATTACHMENT_MIMES.has(mime)) return true;
  const idx = a.name.lastIndexOf(".");
  const ext = idx > 0 ? a.name.slice(idx + 1).toLowerCase() : "";
  return SAVEABLE_ATTACHMENT_EXTS.has(ext);
}

/** Preview the same scoped resource in place; never navigate the app or create an Artifact. */
export function AttachmentPreview({
  attachment: a,
  source,
  client,
  onOpen,
  onNotice,
}: {
  attachment: InputAttachment;
  source?: { projectId: string; conversationId: string; inputId: string };
  client?: WorkspaceClient;
  onOpen?: (id: string) => void;
  onNotice?: (text: string) => void;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const image = isRasterImageMime(a.mime);
  const url = scopeCloudApiUrl(
    `/api/attachments/${a.assetId}${source ? `?${new URLSearchParams(source)}` : ""}`,
  );
  return (
    <>
      <Button
        unstyled
        className={
          image
            ? "attachment-preview-button"
            : "attachment-preview-button message-file-chip"
        }
        aria-description={t("common.attachmentPreview.uploaded")}
        title={a.name}
        aria-label={t("common.attachmentPreview.previewAttachment", {
          name: a.name,
        })}
        onClick={() => setOpen(true)}
      >
        {image ? (
          <img src={url} alt={a.name} />
        ) : (
          <MessageFileLabel name={a.name} kind="uploaded" />
        )}
      </Button>
      {open && (
        <Preview
          a={a}
          url={url}
          onClose={() => setOpen(false)}
          source={source}
          client={client}
          onOpen={onOpen}
          onNotice={onNotice}
        />
      )}
    </>
  );
}

function Preview({
  a,
  url,
  onClose,
  source,
  client,
  onOpen,
  onNotice,
}: {
  a: InputAttachment;
  url: string;
  onClose(): void;
  source?: { projectId: string; conversationId: string; inputId: string };
  client?: WorkspaceClient;
  onOpen?: (id: string) => void;
  onNotice?: (text: string) => void;
}) {
  useLocale();
  const imageSize = useImagePreviewSize();
  const isImage = isRasterImageMime(a.mime);
  const isPdf = a.mime?.toLowerCase() === "application/pdf";
  const isText = isTextLikeMime(a.mime);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [savingToLibrary, setSavingToLibrary] = useState(false);
  const [savedContent, setSavedContent] = useState<{
    contentId: string;
    title: string;
  } | null>(null);
  const canSaveToLibrary =
    Boolean(source && client) && canSaveAttachmentToLibrary(a);

  useEffect(() => {
    if (!isText) return;
    const abort = new AbortController();
    void fetch(url, { signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(t("common.attachmentPreview.unreadable"));
        setText(await r.text());
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [url, isText]);

  async function handleDownload() {
    if (downloading) return;
    setDownloading(true);
    setError("");
    try {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(t("common.attachmentPreview.downloadFailedWithHint"));
      }
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = a.name || "attachment";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("common.attachmentPreview.downloadFailed"),
      );
    } finally {
      setDownloading(false);
    }
  }

  async function handleSaveToLibrary() {
    if (!source || !client || savingToLibrary || savedContent) return;
    setSavingToLibrary(true);
    setError("");
    try {
      const result = await client.importAttachment({
        commandId: crypto.randomUUID(),
        projectId: source.projectId,
        conversationId: source.conversationId,
        inputId: source.inputId,
        assetId: a.assetId,
      });
      setSavedContent({ contentId: result.contentId, title: result.title });
      onNotice?.(
        t("common.attachmentPreview.savedNotice", { title: result.title }),
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("common.attachmentPreview.saveFailed"),
      );
    } finally {
      setSavingToLibrary(false);
    }
  }

  return (
    <Dialog
      className={`attachment-preview-dialog${isImage ? " image-preview-dialog" : ""}`}
      style={isImage ? imageSize.style : undefined}
      aria-label={t("common.attachmentPreview.dialogLabel", { name: a.name })}
      lightDismiss
      size={isPdf ? "full" : "lg"}
      onClose={onClose}
    >
      <DialogHeader>
        <DialogTitle className="min-w-0 flex-1 truncate">{a.name}</DialogTitle>
        <div className="mr-7 flex shrink-0 items-center gap-1.5">
          {canSaveToLibrary &&
            (savedContent ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  onClose();
                  onOpen?.(savedContent.contentId);
                }}
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>{t("common.attachmentPreview.openLibraryItem")}</span>
              </Button>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={savingToLibrary || !client?.online}
                onClick={() => void handleSaveToLibrary()}
              >
                <BookmarkPlus size={13} aria-hidden="true" />
                <span>
                  {savingToLibrary
                    ? t("common.attachmentPreview.savingToLibrary")
                    : t("common.attachmentPreview.saveToLibrary")}
                </span>
              </Button>
            ))}
          {isText && text !== null && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                void copyText(text).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1800);
                });
              }}
            >
              {copied ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              <span>
                {copied
                  ? t("common.attachmentPreview.copied")
                  : t("common.attachmentPreview.copyContent")}
              </span>
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={downloading}
            onClick={() => void handleDownload()}
          >
            <Download size={13} aria-hidden="true" />
            <span>
              {downloading
                ? t("common.attachmentPreview.downloading")
                : t("common.attachmentPreview.download")}
            </span>
          </Button>
        </div>
        <DialogClose
          aria-label={t("common.attachmentPreview.closePreview")}
          onClick={onClose}
        />
      </DialogHeader>
      {error ? (
        <FieldError>{error}</FieldError>
      ) : isPdf ? (
        <Suspense
          fallback={
            <p className="text-xs text-muted-foreground py-4">
              {t("common.attachmentPreview.openingPdf")}
            </p>
          }
        >
          <PdfAttachment url={url} />
        </Suspense>
      ) : isText ? (
        <pre className="max-h-[calc(100dvh-112px)] overflow-auto rounded-control border border-border bg-surface-subtle p-3 text-xs whitespace-pre-wrap break-words">
          {text ?? t("common.attachmentPreview.loading")}
        </pre>
      ) : isImage ? (
        <img
          src={url}
          alt={a.name}
          className="w-auto rounded-control object-contain"
          onLoad={imageSize.onLoad}
          onError={() => setError(t("common.attachmentPreview.imageUnreadable"))}
        />
      ) : (
        <div className="flex flex-col gap-3 rounded-control border border-border bg-surface-subtle p-4 text-xs">
          <div className="flex items-center gap-2 text-sm font-medium">
            <FileText size={16} aria-hidden="true" />
            <span className="truncate">{a.name}</span>
          </div>
          <p className="text-muted-foreground">
            {t("common.attachmentPreview.fileType", {
              mime: a.mime ?? "application/octet-stream",
            })}
          </p>
          <div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={downloading}
              onClick={() => void handleDownload()}
            >
              <Download size={14} aria-hidden="true" />
              <span>
                {downloading
                  ? t("common.attachmentPreview.downloading")
                  : t("common.attachmentPreview.downloadFile")}
              </span>
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
