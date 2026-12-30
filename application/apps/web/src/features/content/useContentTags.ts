import { useEffect, useEffectEvent, useState } from "react";
import type { WorkspaceClient } from "../../client.js";
import type { PlatformContentTag } from "../../platform-client.js";
import { t } from "../../i18n/index.js";

type TagPage = {
  scope: string;
  items: PlatformContentTag[];
  error: string;
};

// The WorkspaceClient wrapper is rebuilt on parent renders. Only the open
// surface, read authority, query and catalog revision own this bounded read.
export function useContentTags(
  client: WorkspaceClient,
  open: boolean,
  query: Parameters<WorkspaceClient["listContentTags"]>[0],
  contentId?: string,
) {
  const scope = open && client.online
    ? JSON.stringify([
        client.boot?.centerId,
        client.boot?.principalId,
        client.boot?.csrfToken,
        client.contentAccessGeneration,
        contentId,
        query,
      ])
    : null;
  const read = useEffectEvent((signal: AbortSignal) =>
    client.listContentTags({ ...query, limit: 100 }, signal),
  );
  const [page, setPage] = useState<TagPage | null>(null);
  useEffect(() => {
    if (scope === null) {
      setPage(null);
      return;
    }
    const controller = new AbortController();
    void read(controller.signal).then(
      ({ items }) => {
        if (!controller.signal.aborted) setPage({ scope, items, error: "" });
      },
      (err) => {
        if (controller.signal.aborted) return;
        setPage({
          scope,
          items: [],
          error: err instanceof Error ? err.message : t("library.tags.loadFailed"),
        });
      },
    );
    return () => controller.abort();
  }, [scope, client.contentCatalogVersion]);

  // Keep keyed options mounted during same-scope revalidation (including
  // between pointerdown and click). Never paint a previous authority's page.
  const current = page?.scope === scope ? page : null;
  return {
    items: current?.items ?? [],
    busy: scope !== null && !current,
    error: current?.error ?? "",
  };
}
