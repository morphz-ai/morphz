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
import { t, useLocale } from "./i18n/index.js";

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
  useLocale();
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
          message:
            e instanceof Error ? e.message : t("common.libraryPurge.failed"),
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
      aria-label={
        isSingle
          ? t("common.libraryPurge.titleSingle")
          : t("common.libraryPurge.titleMultiple", { count: items.length })
      }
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
            {isSingle
              ? t("common.libraryPurge.titleSingle")
              : t("common.libraryPurge.titleMultiple", { count: items.length })}
          </DialogTitle>
        </div>
        <DialogClose
          aria-label={t("common.libraryPurge.close")}
          disabled={busy}
          onClick={onClose}
        />
      </DialogHeader>
      <DialogBody className="gap-2.5 pt-1">
        <DialogDescription className="text-[13px] text-foreground">
          {isSingle
            ? t("common.libraryPurge.confirmSingle", { title: items[0]!.title })
            : t("common.libraryPurge.confirmMultiple", { count: items.length })}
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
              <li className="text-muted-foreground">
                {t("common.libraryPurge.moreItems", { count: remainingCount })}
              </li>
            )}
          </ul>
        )}
        {formattedBytes && (
          <p className="text-[12px] text-muted-foreground m-0">
            {t("common.libraryPurge.estimatedStoragePrefix")}
            <strong className="text-foreground">{formattedBytes}</strong>
          </p>
        )}
        <p className="text-[12px] text-muted-foreground m-0">
          {hasTaskLinks
            ? t("common.libraryPurge.descWithTaskLinks")
            : t("common.libraryPurge.descGeneral")}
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
          {t("common.libraryPurge.cancel")}
        </Button>
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() => void confirmPurge()}
        >
          {busy
            ? t("common.libraryPurge.deleting")
            : isSingle
              ? t("common.libraryPurge.actionSingle")
              : t("common.libraryPurge.actionMultiple", {
                  count: items.length,
                })}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
