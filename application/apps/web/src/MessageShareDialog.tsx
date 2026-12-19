import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { t, useLocale } from "./i18n/index.js";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { Workspace } from "../../../packages/core/src/model.js";
import type { PlatformContent } from "./platform-client.js";
import type { WorkspaceClient } from "./client.js";
import { SafeMarkdown } from "./SafeMarkdown.js";
import { Tooltip } from "./ui/Tooltip.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  FieldError,
} from "./components/ui/index.js";
import {
  pngBase64,
  renderSharePictures,
  shareImageTemplates,
  type ShareImageTemplate,
  type SharePicture,
} from "./message-share-image.js";

export type MessageShareContent = {
  text: string;
  author: string;
  createdAt: string;
  format: "plain" | "markdown";
  partial: boolean;
  quotes: readonly { text: string; comment: string }[];
  attachments: readonly string[];
  state: Workspace;
  catalog: readonly PlatformContent[];
};

export function MessageShareDialog({
  content,
  client,
  onClose,
}: {
  content: MessageShareContent;
  client: WorkspaceClient;
  onClose(): void;
}) {
  const locale = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const [pictures, setPictures] = useState<(SharePicture & { url: string })[]>(
    [],
  );
  const [page, setPage] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const [template, setTemplate] = useState<ShareImageTemplate>("card");
  const [renderedTemplate, setRenderedTemplate] =
    useState<ShareImageTemplate | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [generating, setGenerating] = useState(true);
  const [busy, setBusy] = useState<"copy" | "save" | null>(null);
  const [error, setError] = useState("");
  const [completed, setCompleted] = useState({ copy: false, save: false });
  const operation = useRef(0);
  const identity = useRef({
    centerId: client.boot!.centerId,
    principalId: client.boot!.principalId,
  });
  useEffect(() => {
    // Only an explicit preview/page action resets this local scrollport. Runtime
    // updates neither replace the frozen picture nor move the conversation.
    preview.current?.scrollTo({ top: 0, left: 0 });
  }, [page, zoomed]);
  useEffect(() => {
    setCompleted((current) => ({ ...current, copy: false }));
  }, [page]);
  useEffect(() => {
    const controller = new AbortController();
    setGenerating(true);
    setError("");
    setCompleted({ copy: false, save: false });
    void (async () => {
      try {
        const rendered = await renderSharePictures(
          sheet.current!,
          { ...content, template },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setPictures(
            rendered.map((picture) => ({
              ...picture,
              url: URL.createObjectURL(picture.blob),
            })),
          );
          setRenderedTemplate(template);
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(
            cause instanceof Error
              ? cause.message
              : t("conversation.share.generateFailed"),
          );
      } finally {
        if (!controller.signal.aborted) setGenerating(false);
      }
    })();
    return () => {
      controller.abort();
      operation.current++;
    };
  }, [attempt, content, template]);
  useEffect(
    () => () => {
      for (const picture of pictures) URL.revokeObjectURL(picture.url);
    },
    [pictures],
  );

  async function output(save: boolean) {
    if (busy || generating || renderedTemplate !== template || !pictures[page])
      return;
    const generation = ++operation.current;
    const action = save ? "save" : "copy";
    setBusy(action);
    setCompleted((current) => ({ ...current, [action]: false }));
    setError("");
    try {
      const native = window.morphzDesktop?.messageImages;
      if (window.morphzDesktop && !native)
        throw new Error(t("conversation.share.desktopNotReady"));
      if (native) {
        const values = save ? pictures : [pictures[page]!];
        const request = {
          ...identity.current,
          createdAt: content.createdAt,
          pictures: await Promise.all(
            values.map(async (picture) => ({
              mime: "image/png" as const,
              data: await pngBase64(picture.blob),
            })),
          ),
        };
        if (generation !== operation.current) return;
        const result = await (save
          ? native.save(request)
          : native.copy(request));
        if (generation === operation.current && result.status !== "cancelled")
          setCompleted((current) => ({ ...current, [action]: true }));
      } else if (save) {
        const anchor = document.createElement("a");
        anchor.href = pictures[page]!.url;
        anchor.download = t("conversation.share.downloadName", {
          page: page + 1,
        });
        anchor.click();
      } else {
        if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
          throw new Error(t("conversation.share.browserCopyUnsupported"));
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": pictures[page]!.blob }),
        ]);
        if (generation === operation.current)
          setCompleted((current) => ({ ...current, copy: true }));
      }
    } catch (cause) {
      if (generation === operation.current)
        setError(
          cause instanceof Error
            ? cause.message
            : t("conversation.share.actionFailed"),
        );
    } finally {
      if (generation === operation.current) setBusy(null);
    }
  }
  const picture = pictures[page];
  return createPortal(
    <Dialog
      ref={dialog}
      className="message-share-dialog"
      aria-label={t("conversation.share.dialogLabel")}
      data-quote-ignore="true"
      data-expanded={zoomed}
      initialFocus={close}
      lightDismiss={!busy}
      busy={!!busy}
      size="lg"
      onClose={onClose}
      style={
        picture
          ? ({
              "--message-image-ratio": picture.width / picture.height,
            } as CSSProperties)
          : undefined
      }
    >
      <DialogHeader>
        <DialogTitle>{t("conversation.share.dialogLabel")}</DialogTitle>
        <div
          className="message-share-templates"
          role="group"
          aria-label={t("conversation.share.templatesLabel")}
        >
          {shareImageTemplates.map(({ id, label }) => (
            <Button
              key={id}
              size="xs"
              variant={template === id ? "secondary" : "ghost"}
              aria-pressed={template === id}
              disabled={!!busy}
              onClick={() => {
                if (id === template) return;
                setGenerating(true);
                setTemplate(id);
                setPage(0);
                setZoomed(false);
              }}
            >
              {label}
            </Button>
          ))}
        </div>
        <DialogClose
          ref={close}
          aria-label={t("conversation.share.closeLabel")}
          disabled={!!busy}
          onClick={onClose}
        />
      </DialogHeader>
      {!picture && generating ? (
        <p role="status" className="message-share-generating muted">
          {t("conversation.share.generatingFull")}
        </p>
      ) : (
        picture && (
          <div
            ref={preview}
            className="message-share-preview"
            role="region"
            aria-label={t("conversation.share.previewLabel")}
            aria-busy={generating}
            tabIndex={zoomed ? 0 : undefined}
          >
            <img
              src={picture.url}
              alt={t("conversation.share.previewAlt", { page: page + 1 })}
              width={picture.width}
              height={picture.height}
            />
          </div>
        )
      )}
      {error && (
        <FieldError
          className="message-share-error flex flex-wrap items-center justify-between gap-2"
        >
          <span>{error}</span>
          {(!pictures.length || renderedTemplate !== template) &&
            !generating && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setAttempt(attempt + 1)}
              >
                {t("conversation.share.regenerate")}
              </Button>
            )}
        </FieldError>
      )}
      <div className="message-share-toolbar">
        <div className="message-share-preview-controls">
          {generating && picture && (
            <span role="status" className="muted">
              {t("conversation.share.generating")}
            </span>
          )}
          {pictures.length > 1 && (
            <div
              className="message-share-pages"
              role="group"
              aria-label={t("conversation.share.pagesLabel")}
            >
              <Tooltip label={t("conversation.share.prevPage")}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("conversation.share.prevPage")}
                  disabled={page === 0 || !!busy}
                  onClick={() => setPage(page - 1)}
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
              </Tooltip>
              <span aria-live="polite">
                {page + 1} / {pictures.length}
              </span>
              <Tooltip label={t("conversation.share.nextPage")}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("conversation.share.nextPage")}
                  disabled={page === pictures.length - 1 || !!busy}
                  onClick={() => setPage(page + 1)}
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </Tooltip>
            </div>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="message-share-zoom"
            aria-label={
              zoomed
                ? t("conversation.share.fitWindow")
                : t("conversation.share.zoomPreview")
            }
            aria-pressed={zoomed}
            disabled={!picture || generating || !!busy}
            onClick={() => setZoomed(!zoomed)}
          >
            {zoomed ? <ZoomOut aria-hidden="true" /> : <ZoomIn aria-hidden="true" />}
            {zoomed
              ? t("conversation.share.fit")
              : t("conversation.share.zoom")}
          </Button>
        </div>
        <div className="message-share-actions">
          <Button
            variant="secondary"
            className="message-share-copy"
            data-complete={completed.copy || undefined}
            disabled={
              !picture || !!busy || generating || renderedTemplate !== template
            }
            onClick={() => void output(false)}
          >
            {completed.copy ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            <span className="message-share-action-label" aria-live="polite">
              {busy === "copy"
                ? t("conversation.share.copying")
                : completed.copy
                  ? t("conversation.share.copied")
                  : t("conversation.share.copyImage")}
            </span>
          </Button>
          <Button
            variant="primary"
            className="primary"
            disabled={
              !picture || !!busy || generating || renderedTemplate !== template
            }
            onClick={() => void output(true)}
          >
            <span className="message-share-action-label" aria-live="polite">
              {busy === "save"
                ? t("conversation.share.saving")
                : completed.save
                  ? t("conversation.share.saved")
                  : window.morphzDesktop?.messageImages && pictures.length > 1
                    ? t("conversation.share.saveAll")
                    : t("conversation.share.saveImage")}
            </span>
          </Button>
        </div>
      </div>
      <div className="message-share-renderer" aria-hidden="true" inert>
        <div
          className="message-share-sheet"
          ref={sheet}
          data-template={template}
        >
          {content.quotes.map((quote, index) => (
            <blockquote key={index} className="message-share-quote">
              <p>{quote.text}</p>
              {quote.comment && (
                <p className="message-share-comment">{quote.comment}</p>
              )}
            </blockquote>
          ))}
          {content.format === "markdown" ? (
            <SafeMarkdown
              copyable={false}
              state={content.state}
              catalog={content.catalog}
              onOpen={() => {}}
            >
              {content.text}
            </SafeMarkdown>
          ) : (
            content.text && (
              <p className="message-share-plain">{content.text}</p>
            )
          )}
          {!!content.attachments.length && (
            <p className="message-share-attachments">
              {t("conversation.share.attachmentsPrefix", {
                items: content.attachments.join(locale === "en" ? ", " : "、"),
              })}
            </p>
          )}
        </div>
      </div>
    </Dialog>,
    document.querySelector(".primary-panel") ?? document.body,
  );
}
