import { useEffect, useMemo, useState } from "react";
import type { SessionExecutionTarget } from "../../../packages/core/src/session-permissions.js";
import type { SessionTargetFileResult } from "../../../packages/core/src/session-target-files.js";
import { BrowserHtmlPreview } from "./BrowserHtmlPreview.js";
import { HtmlPreviewFrame } from "./HtmlPreviewDialog.js";
import {
  inlineFileTextLimit,
  type BrowserFilePreview,
} from "./browser-file-preview.js";
import { copyText } from "./clipboard-text.js";
import {
  Badge,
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
  return mediaType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream";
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
        return { kind: "browser-html" as const, source: file.interactiveHtml, html: file.html };
      if ("blob" in file && file.html !== undefined) return { kind: "html" as const, html: file.html };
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
    if (!previewKind || !("text" in previewKind) || typeof previewKind.text !== "string") {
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
      ? "正在从执行节点读取文件..."
      : "无法打开文件";

  return (
    <Dialog
      open={open}
      onClose={onClose}
      lightDismiss={!loading}
      size="xl"
      aria-label={title}
    >
      <DialogHeader>
        <div className="min-w-0 flex-1 pr-6">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="truncate">{title}</DialogTitle>
            {selectableTargets.length > 1 && onSelectTarget ? (
              <Select
                aria-label="切换执行节点"
                className="h-7 max-w-[200px] py-0 text-xs"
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
                    选择执行节点…
                  </option>
                ) : null}
                {selectableTargets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.name}
                    {target.status && target.status !== "online"
                      ? "（离线）"
                      : ""}
                  </option>
                ))}
              </Select>
            ) : file ? (
              <Badge variant="accent">{file.targetName}</Badge>
            ) : null}
            {file ? (
              <Badge variant="default">{formatBytes(file.sizeBytes)}</Badge>
            ) : null}
          </div>
          {file && previewKind?.kind !== "browser-html" ? (
            <DialogDescription className="truncate font-mono text-[11px]">
              {file.resolvedPath}
            </DialogDescription>
          ) : loading ? (
            <DialogDescription className="truncate font-mono text-[11px]">
              {loading.path}
            </DialogDescription>
          ) : error ? (
            <DialogDescription className="truncate font-mono text-[11px]">
              {error.path}
            </DialogDescription>
          ) : null}
        </div>
        {previewKind &&
        (previewKind.kind === "text" || previewKind.kind === "source-safe") &&
        previewKind.text ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="mr-7 shrink-0"
            onClick={() => void handleCopyText()}
          >
            {copied ? "已复制" : "复制内容"}
          </Button>
        ) : null}
        <DialogClose onClick={onClose} aria-label="关闭" />
      </DialogHeader>

      <DialogBody className="flex min-h-[160px] flex-col gap-3">
        {loading ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-sm text-ink-secondary">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-brand border-t-transparent" />
            <span>正在从目标节点按需拉取文件内容，请稍候...</span>
          </div>
        ) : error ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-4 text-sm text-destructive">
            <p className="font-medium">读取失败</p>
            <p className="mt-1 text-ink-secondary">{error.message}</p>
            {selectableTargets.length > 1 && onSelectTarget ? (
              <p className="mt-2 text-xs text-ink-tertiary">
                如果该文件位于其他执行节点，可在上方切换执行节点后重试。
              </p>
            ) : null}
          </div>
        ) : file && previewKind ? (
          <>
            {previewKind.kind === "browser-html" ? (
              <div className="h-[61vh] overflow-hidden rounded-lg border border-border/50">
                <BrowserHtmlPreview
                  key={file.resolvedPath}
                  source={previewKind.source}
                  html={previewKind.html}
                  title={file.name}
                />
              </div>
            ) : null}
            {previewKind.kind === "html" ? (
              <div className="h-[61vh] overflow-hidden rounded-lg border border-border/50">
                <HtmlPreviewFrame html={previewKind.html} title={file.name} />
              </div>
            ) : null}
            {previewKind.kind === "image" && blobUrl ? (
              <div className="flex items-center justify-center rounded-lg border border-border/50 bg-black/20 p-3">
                <img
                  src={blobUrl}
                  alt={file.name}
                  className="max-h-[66vh] max-w-full rounded object-contain"
                />
              </div>
            ) : null}

            {previewKind.kind === "pdf" && blobUrl ? (
              <div className="flex flex-col gap-2">
                <iframe
                  src={blobUrl}
                  title={file.name}
                  className="h-[66vh] w-full rounded-lg border border-border/50 bg-white"
                />
                <p className="text-[11px] text-ink-tertiary">
                  如当前浏览器未内联显示 PDF，请点击下方“下载文件”在本地阅读器中查看。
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
                  为避免脚本执行风险，HTML / SVG 文件在浏览器中以源码只读视图展示；如需渲染可下载后查看。
                </div>
                <pre className="max-h-[60vh] overflow-auto rounded-lg border border-border/50 bg-surface-subtle/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-ink">
                  {previewKind.text}
                </pre>
              </div>
            ) : null}

            {previewKind.kind === "text" ? (
              <pre className="max-h-[66vh] overflow-auto rounded-lg border border-border/50 bg-surface-subtle/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-ink">
                {previewKind.text}
              </pre>
            ) : null}

            {previewKind.kind === "binary" ? (
              <div className="rounded-lg border border-border/50 bg-surface-subtle/40 p-4 text-xs text-ink-secondary">
                <p className="text-sm font-medium text-ink">暂不支持在线直接预览该文件格式</p>
                <dl className="mt-3 grid grid-cols-[88px_1fr] gap-y-1.5 font-mono text-[11px]">
                  <dt className="text-ink-tertiary">文件名</dt>
                  <dd className="truncate text-ink">{file.name}</dd>
                  <dt className="text-ink-tertiary">媒体类型</dt>
                  <dd className="truncate text-ink">{file.mediaType}</dd>
                  <dt className="text-ink-tertiary">大小</dt>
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

      <DialogFooter>
        {error && onRetry ? (
          <Button variant="secondary" size="sm" onClick={onRetry}>
            重试
          </Button>
        ) : null}
        {file && previewKind && "text" in previewKind ? (
          <Button variant="secondary" size="sm" onClick={handleCopyText}>
            {copied ? "已复制" : "复制内容"}
          </Button>
        ) : null}
        {file && blobUrl ? (
          <Button
            variant={previewKind?.kind === "browser-html" ? "secondary" : "primary"}
            size="sm"
            onClick={handleDownload}
          >
            下载文件
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" onClick={onClose}>
          {loading ? "取消" : "关闭"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
