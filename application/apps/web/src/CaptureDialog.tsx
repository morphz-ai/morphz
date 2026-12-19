import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Scan } from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import type { InputAttachment } from "../../../packages/core/src/model.js";
import { syncNativeBrowserLayout } from "./native-browser-layout.js";
import { useImagePreviewSize } from "./useImagePreviewSize.js";
import { t, useLocale } from "./i18n/index.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "./components/ui/index.js";
export function CaptureDialog({
  client,
  projectId,
  hideWindow = false,
  artifactId,
  artifactRevision,
  onClose,
  onSaved,
  onAttach,
}: {
  onAttach?: (attachment: InputAttachment) => void;
  client: WorkspaceClient;
  projectId: string;
  hideWindow?: boolean;
  artifactId?: string;
  artifactRevision?: number;
  onClose(): void;
  onSaved(id: string): void;
}) {
  useLocale();
  const selectButton = useRef<HTMLButtonElement>(null),
    epoch = useRef(0),
    [picture, setPicture] = useState<{
      mime: "image/png";
      data: string;
    } | null>(null),
    [busy, setBusy] = useState(!!window.morphzDesktop?.capture),
    [saving, setSaving] = useState(false),
    [error, setError] = useState(""),
    [title, setTitle] = useState(() => t("conversation.capture.defaultTitle"));
  const created = useRef<string | null>(null);
  const contentUpload = useRef<string | null>(null);
  const attachmentUpload = useRef<string | null>(null);
  const [preview, setPreview] = useState("");
  const imageSize = useImagePreviewSize();
  useEffect(() => {
    if (!picture) return;
    const bytes = Uint8Array.from(atob(picture.data), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: picture.mime }));
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [picture]);
  useEffect(() => {
    // A live UI update must not discard a selected image or start another capture.
    if (picture) return;
    // The explicit screenshot action mounts this component. Let the hidden
    // confirmation layer paint before entering the native picker, once only.
    const generation = epoch.current;
    const frame = requestAnimationFrame(() => {
      if (generation === epoch.current && window.morphzDesktop?.capture)
        void select(true, hideWindow);
    });
    return () => {
      cancelAnimationFrame(frame);
      epoch.current++;
      void window.morphzDesktop?.capture.cancel().catch(() => {});
    };
  }, []);
  async function restore(request: number) {
    if (request !== epoch.current) return;
    flushSync(() => setBusy(false));
    // Revoke page control under the restored modal before returning focus.
    await syncNativeBrowserLayout().catch(() => {});
    if (request === epoch.current)
      selectButton.current?.focus({ preventScroll: true });
  }
  async function cancelSelection() {
    // Cancellation may precede capture.select while waiting for native layout.
    const request = ++epoch.current;
    await window.morphzDesktop?.capture.cancel().catch(() => {});
    await restore(request);
    if (request === epoch.current && !picture) onClose();
  }
  async function select(initial = false, hideWindow = false) {
    if ((busy && !initial) || saving) return;
    const request = ++epoch.current;
    let cancelledInitial = false;
    setError("");
    // Keep the modal mounted (and the background inert), but remove all
    // capture/composer chrome from the picture before opening the OS picker.
    flushSync(() => setBusy(true));
    try {
      await syncNativeBrowserLayout();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      if (request !== epoch.current) return;
      const next = await window.morphzDesktop?.capture.select({ hideWindow });
      cancelledInitial = !next && !picture;
      if (request === epoch.current && next) {
        setPicture(next);
        created.current = null;
        contentUpload.current = null;
        attachmentUpload.current = null;
      }
    } catch (e) {
      if (request === epoch.current)
        setError(
          e instanceof Error ? e.message : t("conversation.capture.failed"),
        );
    } finally {
      await restore(request);
      // Restore the invoking controls before the modal returns their focus.
      if (request === epoch.current && cancelledInitial) onClose();
    }
  }
  async function save(asAttachment = false) {
    if (!picture || saving) return;
    setSaving(true);
    setError("");
    try {
      const attachmentName = title.trim()
        ? title.trim() + ".png"
        : t("conversation.capture.defaultFileName");
      const upload =
        asAttachment && onAttach ? attachmentUpload : contentUpload;
      if (!upload.current) {
        const bytes = Uint8Array.from(atob(picture.data), (c) =>
          c.charCodeAt(0),
        );
        const file = new File(
          [bytes],
          asAttachment && onAttach ? attachmentName : "selection.png",
          { type: picture.mime },
        );
        const { assetId } =
          asAttachment && onAttach
            ? await client.uploadAttachment(file)
            : await client.upload(file);
        upload.current = assetId;
      }
      if (asAttachment && onAttach) {
        onAttach({
          assetId: upload.current,
          mime: "image/png",
          name: attachmentName,
        });
        return;
      }
      if (!created.current) {
        const receipt = await client.execute({
          type: "create-artifact",
          projectId,
          title: title.trim(),
          content: {
            kind: "image",
            assetId: upload.current,
            alt: artifactId
              ? t("conversation.capture.altObject", {
                  artifactId,
                  artifactRevision: artifactRevision ?? "",
                })
              : t("conversation.capture.altDefault"),
          },
        });
        created.current = receipt.entityId;
      }
      if (artifactId)
        await client.execute({
          type: "link-artifacts",
          fromId: created.current,
          toId: artifactId,
          relation: "references",
        });
      onSaved(created.current);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("conversation.capture.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog
      className={`capture-dialog${picture ? " image-preview-dialog" : ""}`}
      style={picture ? imageSize.style : undefined}
      data-capturing={busy ? "true" : undefined}
      aria-label={t("conversation.capture.dialogLabel")}
      size="lg"
      onCancel={(e) => {
        e.preventDefault();
        if (busy) void cancelSelection();
        else if (!saving) onClose();
      }}
      onClose={onClose}
    >
      <DialogHeader>
        <div className="flex items-baseline gap-2 min-w-0">
          <DialogTitle>{t("conversation.capture.title")}</DialogTitle>
          {artifactId && (
            <small className="text-muted-foreground">
              {t("conversation.capture.currentObject", {
                revision: artifactRevision ?? "",
              })}
            </small>
          )}
        </div>
        <div className="dialog-actions flex items-center gap-1.5 shrink-0">
          <Button
            ref={selectButton}
            variant="secondary"
            size="sm"
            className="capture-start"
            disabled={!window.morphzDesktop?.capture || busy || saving}
            title={t("conversation.capture.hideMorphzHint", {
              modifier: /Mac/.test(navigator.platform) ? "Option" : "Alt",
            })}
            onClick={(event) => void select(false, event.altKey)}
          >
            <Scan className="w-4 h-4" aria-hidden="true" />
            {busy
              ? t("conversation.capture.capturing")
              : picture
                ? t("conversation.capture.recapture")
                : t("conversation.capture.startCapture")}
          </Button>
          <DialogClose
            aria-label={t("conversation.capture.closeLabel")}
            disabled={saving}
            onClick={onClose}
          />
        </div>
      </DialogHeader>
      {!window.morphzDesktop?.capture && (
        <p className="text-xs text-muted-foreground">
          {t("conversation.capture.desktopOnlyHint")}
        </p>
      )}
      {picture && (
        <div className="image-preview-frame">
          <img
            className="capture-preview"
            alt={t("conversation.capture.previewAlt")}
            src={preview || undefined}
            onLoad={imageSize.onLoad}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="form-error error">
          {error}
        </p>
      )}
      <DialogFooter>
        {picture && (
          <label className="capture-title">
            <span>{t("conversation.capture.nameLabel")}</span>
            <Input
              aria-label={t("conversation.capture.titleInputLabel")}
              maxLength={180}
              value={title}
              disabled={saving || !!created.current}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
        )}
        <div className="capture-confirm-actions">
          <Button
            variant="secondary"
            disabled={saving}
            onClick={onClose}
          >
            {t("conversation.capture.cancel")}
          </Button>
          <Button
            variant={onAttach ? "secondary" : "primary"}
            disabled={!picture || busy || saving || !title.trim()}
            onClick={() => void save()}
          >
            {saving
              ? t("conversation.capture.saving")
              : t("conversation.capture.saveToLibrary")}
          </Button>
          {onAttach && (
            <Button
              variant="primary"
              disabled={!picture || busy || saving}
              onClick={() => void save(true)}
            >
              {t("conversation.capture.addToMessage")}
            </Button>
          )}
        </div>
      </DialogFooter>
    </Dialog>
  );
}
