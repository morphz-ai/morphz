import { useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import type { PlatformContent } from "./platform-client.js";
import type { WorkspaceClient } from "./client.js";
import { formatContentBytes } from "./content-catalog.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/index.js";

export type PurgeOutcome = {
  purgedIds: string[];
  purgedCount: number;
  freedBytes: number;
  tombstoneCount: number;
  failed: Array<{ title: string; message: string }>;
};

export function LibraryPurgeDialog({
  items,
  client,
  onClose,
  onCompleted,
}: {
  items: PlatformContent[];
  client: WorkspaceClient;
  onClose: () => void;
  onCompleted: (outcome: PurgeOutcome) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancelRef = useRef<HTMLButtonElement>(null);

  if (!items.length) return null;

  const isSingle = items.length === 1;
  const totalEstimatedBytes = items.reduce(
    (sum, item) => sum + (item.byteLength ?? 0),
    0,
  );
  const formattedBytes = formatContentBytes(totalEstimatedBytes);
  const hasTaskLinks = items.some((item) => Boolean(item.sourceTaskId));
  const previewItems = items.slice(0, 3);
  const remainingCount = Math.max(0, items.length - previewItems.length);

  async function confirmPurge() {
    setBusy(true);
    setError("");
    const purgedIds: string[] = [];
    let purgedCount = 0;
    let freedBytes = 0;
    let tombstoneCount = 0;
    const failed: Array<{ title: string; message: string }> = [];

    for (const item of items) {
      try {
        const result = await client.purgeContent({
          commandId: crypto.randomUUID(),
          contentId: item.id,
          expectedRevision: item.revision,
        });
        purgedIds.push(item.id);
        purgedCount += 1;
        freedBytes += result.freedBytes;
        if (result.tombstoneRetained) tombstoneCount += 1;
      } catch (e) {
        failed.push({
          title: item.title,
          message: e instanceof Error ? e.message : "彻底删除失败。",
        });
      }
    }

    setBusy(false);
    if (failed.length && purgedCount === 0) {
      setError(failed[0]!.message);
      return;
    }
    onCompleted({
      purgedIds,
      purgedCount,
      freedBytes,
      tombstoneCount,
      failed,
    });
    onClose();
  }

  return (
    <Dialog
      className="library-dialog library-purge-dialog"
      size="sm"
      aria-label={isSingle ? "彻底删除资料" : `彻底删除 ${items.length} 项资料`}
      initialFocus={cancelRef}
      busy={busy}
      onClose={onClose}
    >
      <DialogHeader className="items-center">
        <div className="flex items-center gap-2 min-w-0">
          <AlertTriangle
            className="w-4 h-4 shrink-0 text-destructive"
            aria-hidden="true"
          />
          <DialogTitle>
            {isSingle ? "彻底删除资料" : `彻底删除 ${items.length} 项资料`}
          </DialogTitle>
        </div>
        <DialogClose aria-label="关闭" disabled={busy} onClick={onClose} />
      </DialogHeader>
      <DialogBody className="gap-2.5 pt-1">
        <DialogDescription className="text-[13px] text-foreground">
          {isSingle
            ? `确定要彻底删除「${items[0]!.title}」吗？此操作不可撤销。`
            : `确定要彻底删除选中的 ${items.length} 项已归档资料吗？此操作不可撤销。`}
        </DialogDescription>
        {!isSingle && (
          <ul className="library-purge-list">
            {previewItems.map((item) => {
              const sizeText = formatContentBytes(item.byteLength);
              return (
                <li key={item.id}>
                  <span className="truncate">{item.title}</span>
                  {sizeText && (
                    <span className="library-purge-size">{sizeText}</span>
                  )}
                </li>
              );
            })}
            {remainingCount > 0 && (
              <li className="text-muted-foreground">另有 {remainingCount} 项…</li>
            )}
          </ul>
        )}
        {formattedBytes && (
          <p className="text-[12px] text-muted-foreground m-0">
            预计释放存储空间：<strong className="text-foreground">{formattedBytes}</strong>
          </p>
        )}
        <p className="text-[12px] text-muted-foreground m-0">
          {hasTaskLinks
            ? "部分资料曾关联历史事项：正文与附件将被彻底清除以释放空间，历史事项中将保留「已删除」占位记录，不会破坏事项记录。"
            : "若资料曾关联历史事项，正文与附件将被彻底清除并释放空间，历史事项中仅保留「已删除」占位记录。"}
        </p>
        {error && (
          <p className="form-error error" role="alert">
            {error}
          </p>
        )}
      </DialogBody>
      <DialogFooter className="pt-2">
        <Button
          ref={cancelRef}
          variant="secondary"
          disabled={busy}
          onClick={onClose}
        >
          取消
        </Button>
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() => void confirmPurge()}
        >
          {busy
            ? "正在删除…"
            : isSingle
              ? "彻底删除"
              : `彻底删除 ${items.length} 项`}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
