import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Scan } from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import type { InputAttachment } from "../../../packages/core/src/model.js";
import { syncNativeBrowserLayout } from "./native-browser-layout.js";
import { useImagePreviewSize } from "./useImagePreviewSize.js";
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
  const selectButton = useRef<HTMLButtonElement>(null),
    epoch = useRef(0),
    [picture, setPicture] = useState<{
      mime: "image/png";
      data: string;
    } | null>(null),
    [busy, setBusy] = useState(!!window.morphzDesktop?.capture),
    [saving, setSaving] = useState(false),
    [error, setError] = useState(""),
    [title, setTitle] = useState("现场截图");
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
        setError(e instanceof Error ? e.message : "截图失败。");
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
      const attachmentName = title.trim() ? title.trim() + ".png" : "截图.png";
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
              ? `围绕对象 ${artifactId} v${artifactRevision} 手动选择的截图`
              : "手动选择的现场截图",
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
        e instanceof Error ? e.message : "保存失败，预览仍保留，可重试。",
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog
      className={`capture-dialog${picture ? " image-preview-dialog" : ""}`}
      style={imageSize.style}
      data-capturing={busy ? "true" : undefined}
      aria-label="截图输入"
      size="lg"
      onCancel={(e) => {
        e.preventDefault();
        if (busy) void cancelSelection();
        else if (!saving) onClose();
      }}
      onClose={onClose}
    >
      <DialogHeader className="items-center">
        <div className="flex items-baseline gap-2 min-w-0">
          <DialogTitle>截图</DialogTitle>
          {artifactId && <small className="text-muted-foreground">当前对象 · v{artifactRevision}</small>}
        </div>
        <div className="dialog-actions flex items-center gap-1.5 shrink-0">
          <Button
            ref={selectButton}
            variant="secondary"
            size="sm"
            className="capture-start secondary-action"
            disabled={!window.morphzDesktop?.capture || busy || saving}
            title={`按住 ${/Mac/.test(navigator.platform) ? "Option" : "Alt"} 点击隐藏 Morphz`}
            onClick={(event) => void select(false, event.altKey)}
          >
            <Scan className="w-4 h-4" />
            {busy ? "截图中…" : picture ? "重新划区" : "开始划区"}
          </Button>
          <DialogClose aria-label="关闭截图输入" disabled={saving} onClick={onClose} />
        </div>
      </DialogHeader>
      {!window.morphzDesktop?.capture && (
        <p className="text-xs text-muted-foreground">请在桌面应用中截图，或使用导入图片。</p>
      )}
      {picture && (
        <div className="image-preview-frame">
          <img
            className="capture-preview"
            alt="待确认的截图"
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
            <span>名称</span>
            <Input
              aria-label="截图标题"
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
            className="secondary-action"
            disabled={saving}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant={onAttach ? "secondary" : "primary"}
            className={onAttach ? "secondary-action" : "primary"}
            disabled={!picture || busy || saving || !title.trim()}
            onClick={() => void save()}
          >
            {saving ? "保存中…" : "保存到内容"}
          </Button>
          {onAttach && (
            <Button
              variant="primary"
              className="primary"
              disabled={!picture || busy || saving}
              onClick={() => void save(true)}
            >
              添加到消息
            </Button>
          )}
        </div>
      </DialogFooter>
    </Dialog>
  );
}
