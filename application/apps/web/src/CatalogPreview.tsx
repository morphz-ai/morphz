import { useEffect, useRef, useState } from "react";
import type { WorkspaceClient } from "./client.js";
import { t, useLocale } from "./i18n/index.js";

const MAX_PREVIEW_CONCURRENCY = 3;
let activePreviews = 0;
const previewQueue: Array<() => void> = [];

function scheduleCatalogPreview(run: () => Promise<void>): () => void {
  let cancelled = false;
  let started = false;
  const start = () => {
    if (cancelled || started) return;
    started = true;
    activePreviews += 1;
    void run().finally(() => {
      activePreviews = Math.max(0, activePreviews - 1);
      const next = previewQueue.shift();
      next?.();
    });
  };
  if (activePreviews < MAX_PREVIEW_CONCURRENCY) start();
  else previewQueue.push(start);
  return () => {
    cancelled = true;
    const index = previewQueue.indexOf(start);
    if (index >= 0) previewQueue.splice(index, 1);
  };
}

/** A visible card may ask its owning app for a preview; scrolling alone never
 * loads every original in the catalog. Opening uses the same exact read path. */
export function CatalogPreview({
  id,
  client,
}: {
  id: string;
  client: WorkspaceClient;
}) {
  useLocale();
  const root = useRef<HTMLDivElement>(null);
  const resolve = useRef(client.resolveArtifact);
  resolve.current = client.resolveArtifact;
  const alreadyLoaded = !!client.boot?.workspace.artifacts.some(
    (artifact) => artifact.id === id,
  );
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (alreadyLoaded) return;
    const node = root.current;
    if (!node) return;
    let cancelScheduled: (() => void) | undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        cancelScheduled = scheduleCatalogPreview(() =>
          resolve.current(id).then(
            () => {},
            () => setFailed(true),
          ),
        );
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      cancelScheduled?.();
    };
  }, [id, alreadyLoaded]);
  return (
    <div className="artifact-preview" ref={root} aria-live="polite">
      <span>
        {failed
          ? t("common.catalogPreview.unavailable")
          : t("common.catalogPreview.loading")}
      </span>
    </div>
  );
}
