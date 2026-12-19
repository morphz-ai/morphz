import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  Download,
  File,
  FileCode,
  FileImage,
  FileText,
  LoaderCircle,
} from "lucide-react";
import type { SessionExecutionTarget } from "../../../packages/core/src/session-permissions.js";
import type { SessionTargetFileResult } from "../../../packages/core/src/session-target-files.js";
import {
  BrowserHtmlPreview,
  StaticBrowserHtmlPreview,
} from "./BrowserHtmlPreview.js";
import {
  inlineFileTextLimit,
  type BrowserFilePreview,
} from "./browser-file-preview.js";
import { copyText } from "./clipboard-text.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Select,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

const SAFE_IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/avif",
]);
const SOURCE_ONLY_HTML_OR_SVG_EXTS = new Set([".html", ".htm", ".svg"]);
const CODE_OR_TEXT_EXTS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".log",
  ".csv",
  ".tsv",
  ".ini",
  ".conf",
  ".toml",
  ".json",
  ".yaml",
  ".yml",
  ".xml",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".rb",
  ".pl",
  ".php",
  ".sql",
  ".html",
  ".htm",
  ".svg",
]);

function fileExt(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot).toLowerCase();
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function baseMime(mediaType: string): string {
  return (
    mediaType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream"
  );
}

function decodeUtf8Text(bytes?: Uint8Array): string | null {
  if (!bytes || bytes.byteLength > inlineFileTextLimit) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export interface RemoteFilePreviewModalProps {
  file: SessionTargetFileResult | BrowserFilePreview | null;
  loading: { path: string } | null;
  error: { path: string; message: string } | null;
  targets?: readonly SessionExecutionTarget[];
  selectedTargetId?: string;
  onSelectTarget?: (targetId: string) => void;
  onClose: () => void;
  onRetry?: () => void;
}

export function RemoteFilePreviewModal({
  file,
  loading,
  error,
  targets,
  selectedTargetId,
  onSelectTarget,
  onClose,
  onRetry,
}: RemoteFilePreviewModalProps) {
  useLocale();
  const open = Boolean(file || loading || error);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const selectableTargets = useMemo(
    () => (targets ?? []).filter((item) => item.status !== "disabled"),
    [targets],
  );
  const activeTargetId =
    file?.targetId ??
    (selectedTargetId &&
    selectableTargets.some((item) => item.id === selectedTargetId)
      ? selectedTargetId
      : "");

  useEffect(() => {
    if (!file) {
      setBlobUrl(null);
      return;
    }
    const mime = baseMime(file.mediaType);
    const blob =
      "blob" in file
        ? file.blob.slice(0, file.blob.size, mime)
        : new Blob([new Uint8Array(file.bytes)], { type: mime });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  useEffect(() => {
    setCopied(false);
  }, [file, loading?.path, error?.path]);

  const previewKind = useMemo(() => {
    if (!file) return null;
    const ext = fileExt(file.name);
    const mime = baseMime(file.mediaType);
    const bytes = "bytes" in file ? file.bytes : file.inlineBytes;
    if (
      SOURCE_ONLY_HTML_OR_SVG_EXTS.has(ext) ||
      mime === "text/html" ||
      mime === "image/svg+xml"
    ) {
      if ("blob" in file && file.interactiveHtml)
        return {
          kind: "browser-html" as const,
          source: file.interactiveHtml,
          html: file.html,
        };
      if ("blob" in file && file.html !== undefined)
        return { kind: "html" as const, html: file.html };
      const text = decodeUtf8Text(bytes);
      return text !== null
        ? { kind: "source-safe" as const, text }
        : { kind: "binary" as const };
    }
    if (SAFE_IMAGE_MEDIA_TYPES.has(mime)) {
      return { kind: "image" as const };
    }
    if (mime === "application/pdf" || ext === ".pdf") {
      return { kind: "pdf" as const };
    }
    if (mime.startsWith("audio/")) {
      return { kind: "audio" as const };
    }
    if (mime.startsWith("video/")) {
      return { kind: "video" as const };
    }
    if (
      mime.startsWith("text/") ||
      mime === "application/json" ||
      CODE_OR_TEXT_EXTS.has(ext)
    ) {
      const text = decodeUtf8Text(bytes);
      if (text !== null) return { kind: "text" as const, text };
    }
    const fallbackText = decodeUtf8Text(bytes);
    if (fallbackText !== null) {
      return { kind: "text" as const, text: fallbackText };
    }
    return { kind: "binary" as const };
  }, [file]);

  const handleDownload = () => {
    if (!file || !blobUrl) return;
    const anchor = document.createElement("a");
    anchor.href = blobUrl;
    anchor.download = file.name || "download";
    anchor.rel = "noopener noreferrer";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const handleCopyText = async () => {
    if (
      !previewKind ||
      !("text" in previewKind) ||
      typeof previewKind.text !== "string"
    ) {
      return;
    }
    try {
      await copyText(previewKind.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  const title = file
    ? file.name
    : loading
      ? t("common.remoteFilePreview.opening")
      : t("common.remoteFilePreview.openFailed");
  const path =
    file && !("blob" in file)
      ? file.resolvedPath
      : (loading?.path ?? error?.path);
  const canCopy = file && previewKind && "text" in previewKind;
  const canDownload = Boolean(file && blobUrl);
  const showRetry = Boolean(error && onRetry);
  const FileIcon =
    previewKind?.kind === "image"
      ? FileImage
      : previewKind?.kind === "text"
        ? FileText
        : previewKind?.kind === "html" ||
            previewKind?.kind === "browser-html" ||
            previewKind?.kind === "source-safe"
          ? FileCode
          : File;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      lightDismiss={!loading}
      size="xl"
      className="file-preview-dialog"
      data-preview-kind={previewKind?.kind}
      aria-label={title}
    >
      <DialogHeader className="file-preview-header">
        <span className="file-preview-icon" aria-hidden="true">
          <FileIcon size={20} strokeWidth={1.65} />
        </span>
        <div className="min-w-0 flex-1">
          <DialogTitle className="file-preview-title truncate" title={title}>
            {title}
          </DialogTitle>
          <div className="file-preview-meta">
            {selectableTargets.length > 1 && onSelectTarget ? (
              <Select
                aria-label={t("common.remoteFilePreview.switchTargetAriaLabel")}
                className="max-w-[180px]"
                disabled={Boolean(loading)}
                value={activeTargetId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  if (nextId && nextId !== activeTargetId) {
                    onSelectTarget(nextId);
                  }
                }}
              >
                {!activeTargetId ? (
                  <option value="" disabled>
                    {t("common.remoteFilePreview.selectTargetPlaceholder")}
                  </option>
                ) : null}
                {selectableTargets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.name}
                    {target.status && target.status !== "online"
                      ? t("common.remoteFilePreview.offlineSuffix")
                      : ""}
                  </option>
                ))}
              </Select>
            ) : file ? (
              <span className="truncate">{file.targetName}</span>
            ) : null}
            {file ? (
              <span className="file-preview-size">
                {formatBytes(file.sizeBytes)}
              </span>
            ) : null}
          </div>
          {path ? (
            <DialogDescription
              className="file-preview-path truncate"
              title={path}
            >
              {path}
            </DialogDescription>
          ) : null}
        </div>
        <DialogClose className="file-preview-close" onClick={onClose} />
      </DialogHeader>

      <DialogBody className="file-preview-body">
        {loading ? (
          <div
            className="file-preview-loading"
            role="status"
            aria-label={t("common.remoteFilePreview.loadingAriaLabel")}
          >
            <LoaderCircle
              className="motion-safe:animate-spin"
              size={22}
              aria-hidden="true"
            />
          </div>
        ) : error ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-sm text-destructive">
            <p className="font-medium">
              {t("common.remoteFilePreview.readFailedTitle")}
            </p>
            <p className="mt-1 text-ink-secondary">{error.message}</p>
            {selectableTargets.length > 1 && onSelectTarget ? (
              <p className="mt-2 text-xs text-ink-tertiary">
                {t("common.remoteFilePreview.switchTargetHint")}
              </p>
            ) : null}
          </div>
        ) : file && previewKind ? (
          <>
            {previewKind.kind === "browser-html" ? (
              <div className="file-preview-document">
                <BrowserHtmlPreview
                  key={file.resolvedPath}
                  source={previewKind.source}
                  html={previewKind.html}
                  title={file.name}
                />
              </div>
            ) : null}
            {previewKind.kind === "html" ? (
              <div className="file-preview-document">
                <StaticBrowserHtmlPreview
                  html={previewKind.html}
                  title={file.name}
                />
              </div>
            ) : null}
            {previewKind.kind === "image" && blobUrl ? (
              <div className="file-preview-media">
                <img
                  src={blobUrl}
                  alt={file.name}
                  className="file-preview-image"
                />
              </div>
            ) : null}

            {previewKind.kind === "pdf" && blobUrl ? (
              <div className="flex flex-col gap-2">
                <iframe
                  src={blobUrl}
                  title={file.name}
                  className="file-preview-document w-full"
                />
                <p className="text-[11px] text-ink-tertiary">
                  {t("common.remoteFilePreview.pdfFallbackHint")}
                </p>
              </div>
            ) : null}

            {previewKind.kind === "audio" && blobUrl ? (
              <div className="flex items-center justify-center rounded-lg border border-border/50 bg-surface-subtle/50 p-6">
                <audio controls src={blobUrl} className="w-full max-w-lg" />
              </div>
            ) : null}

            {previewKind.kind === "video" && blobUrl ? (
              <div className="flex items-center justify-center rounded-lg border border-border/50 bg-black/30 p-2">
                <video
                  controls
                  src={blobUrl}
                  className="max-h-[66vh] w-full rounded"
                />
              </div>
            ) : null}

            {previewKind.kind === "source-safe" ? (
              <div className="flex flex-col gap-2">
                <div className="rounded-md border border-warning/25 bg-warning/8 px-3 py-1.5 text-[11px] text-ink-secondary">
                  {t("common.remoteFilePreview.sourceSafeHint")}
                </div>
                <pre className="file-preview-text">{previewKind.text}</pre>
              </div>
            ) : null}

            {previewKind.kind === "text" ? (
              <pre className="file-preview-text">{previewKind.text}</pre>
            ) : null}

            {previewKind.kind === "binary" ? (
              <div className="rounded-lg border border-border/50 bg-surface-subtle/40 p-4 text-xs text-ink-secondary">
                <p className="text-sm font-medium text-ink">
                  {t("common.remoteFilePreview.binaryUnsupported")}
                </p>
                <dl className="mt-3 grid grid-cols-[88px_1fr] gap-y-1.5 font-mono text-[11px]">
                  <dt className="text-ink-tertiary">
                    {t("common.remoteFilePreview.fileName")}
                  </dt>
                  <dd className="truncate text-ink">{file.name}</dd>
                  <dt className="text-ink-tertiary">
                    {t("common.remoteFilePreview.mediaType")}
                  </dt>
                  <dd className="truncate text-ink">{file.mediaType}</dd>
                  <dt className="text-ink-tertiary">
                    {t("common.remoteFilePreview.size")}
                  </dt>
                  <dd className="text-ink">{formatBytes(file.sizeBytes)}</dd>
                  {file.sha256 ? (
                    <>
                      <dt className="text-ink-tertiary">SHA-256</dt>
                      <dd className="truncate text-ink">{file.sha256}</dd>
                    </>
                  ) : null}
                </dl>
              </div>
            ) : null}
          </>
        ) : null}
      </DialogBody>

      {canCopy || canDownload || showRetry ? (
        <DialogFooter className="file-preview-toolbar">
          {showRetry ? (
            <Button variant="primary" size="sm" onClick={onRetry}>
              {t("common.remoteFilePreview.retry")}
            </Button>
          ) : null}
          {canCopy ? (
            <Button variant="ghost" size="sm" onClick={handleCopyText}>
              {copied ? (
                <Check size={15} aria-hidden="true" />
              ) : (
                <Copy size={15} aria-hidden="true" />
              )}
              {copied
                ? t("common.remoteFilePreview.copied")
                : t("common.remoteFilePreview.copyContent")}
            </Button>
          ) : null}
          {canDownload ? (
            <Button variant="secondary" size="sm" onClick={handleDownload}>
              <Download size={16} aria-hidden="true" />
              {t("common.remoteFilePreview.downloadFile")}
            </Button>
          ) : null}
        </DialogFooter>
      ) : null}
    </Dialog>
  );
}
