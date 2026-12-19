import { CollectionSearch } from "./CollectionSearch.js";
import { Clapperboard } from "lucide-react";
import { useLayoutEffect } from "react";
import type { ScriptLibraryEntry } from "./platform-client.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import { contentOwnershipTitle } from "../../../packages/core/src/content.js";
import type { WorkspaceClient } from "./client.js";
import { useVisibleScriptOverview } from "./useVisibleScriptOverview.js";
import { useContentDirectory } from "./useContentDirectory.js";
import { scriptLibraryEntryFromContent } from "./platform-workspace-view.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { formatDateTime } from "./i18n/format.js";

const SCRIPT_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
};

/** A view of this workspace's existing scripts, never a second object store. */
export function ScriptStudioLibrary({
  projectId,
  projects,
  client,
  activeView = true,
  global = false,
  lastOpenedId,
  query,
  onQuery,
  onReady,
  onOpen,
  disabled,
}: {
  projectId: string;
  projects: Workspace["projects"];
  client: WorkspaceClient;
  activeView?: boolean;
  global?: boolean;
  lastOpenedId: string;
  query: string;
  onQuery: (value: string) => void;
  onReady: () => void;
  onOpen: (id: string) => void;
  disabled: boolean;
}) {
  useLocale();
  const directory = useContentDirectory(
    client,
    {
      ...(!global ? { projectId } : {}),
      appIds: ["morphz.script-studio"],
      kind: "script",
      availability: "available",
      ...(query.trim() ? { query: query.trim() } : {}),
      sort: "updated",
    },
    activeView,
  );
  const matches = directory.items.map(scriptLibraryEntryFromContent);
  useLayoutEffect(() => {
    if (!directory.busy) onReady();
  }, [directory.items, directory.busy, onReady]);
  const ownerTitles = new Map(
    projects.map((owner) => [owner.id, contentOwnershipTitle(owner)]),
  );
  return (
    <div className="script-library">
      <div className="script-library-filters">
        <CollectionSearch
          type="search"
          className="script-library-search"
          label={t("script.library.searchLabel")}
          maxLength={200}
          value={query}
          onChange={onQuery}
        />
        <span role="status">
          {directory.busy && !matches.length
            ? t("script.library.reading")
            : t("script.library.count", {
                count: directory.count ?? matches.length,
              })}
        </span>
      </div>
      {directory.error && (
        <p className="script-error" role="alert">
          {directory.error}{" "}
          <Button variant="secondary" size="xs" onClick={directory.retry}>
            {t("script.common.retry")}
          </Button>
        </p>
      )}
      {matches.length ? (
        <ul
          className="script-library-list"
          aria-label={
            global
              ? t("script.library.allScripts")
              : t("script.library.projectScripts")
          }
        >
          {matches.map((p) => (
            <ScriptLibraryCard
              key={p.id}
              production={p}
              ownerTitle={
                ownerTitles.get(p.projectId) ??
                t("script.library.ownerUnavailable")
              }
              client={client}
              activeView={activeView}
              global={global}
              lastOpenedId={lastOpenedId}
              disabled={disabled}
              onOpen={onOpen}
            />
          ))}
        </ul>
      ) : !directory.busy && !directory.error ? (
        <div className="script-empty">
          <Clapperboard aria-hidden="true" />
          <p>
            {query.trim()
              ? t("script.library.emptyFiltered")
              : t("script.library.empty")}
          </p>
        </div>
      ) : null}
      {directory.nextCursor && (
        <Button
          variant="outline"
          size="sm"
          type="button"
          className="content-load-more"
          disabled={directory.busy}
          onClick={() => void directory.loadMore()}
        >
          {t("script.common.loadMore")}
        </Button>
      )}
    </div>
  );
}

function ScriptLibraryCard({
  production: p,
  ownerTitle,
  client,
  activeView,
  global,
  lastOpenedId,
  disabled,
  onOpen,
}: {
  production: ScriptLibraryEntry;
  ownerTitle: string;
  client: WorkspaceClient;
  activeView: boolean;
  global: boolean;
  lastOpenedId: string;
  disabled: boolean;
  onOpen: (id: string) => void;
}) {
  useLocale();
  const { element, overview, error } = useVisibleScriptOverview<HTMLLIElement>(
    client,
    p,
    activeView,
  );
  const {
    episodes,
    scenes,
    pendingCandidates: pending,
  } = overview?.progress ?? {
    episodes: 0,
    scenes: 0,
    pendingCandidates: 0,
  };
  return (
    <li ref={element}>
      <Button
        unstyled
        type="button"
        className="script-library-card"
        data-production-id={p.id}
        data-recent={p.id === lastOpenedId}
        aria-label={t("script.library.openAria", { title: p.title })}
        title={p.title}
        disabled={disabled}
        onClick={() => onOpen(p.id)}
      >
        <span className="script-card-heading">
          <Clapperboard aria-hidden="true" />
          <strong>{p.title}</strong>
        </span>
        <span className="script-card-meta">
          {global && <span>{ownerTitle} · </span>}
          {overview
            ? `${overview.brief.mode === "adaptation" ? t("script.library.modeAdaptation") : t("script.library.modeOriginal")}${overview.brief.genre.trim() ? ` · ${overview.brief.genre}` : ""}`
            : error
              ? t("script.library.detailUnavailable")
              : t("script.library.detailLoading")}
        </span>
        <span className="script-card-progress">
          {overview
            ? episodes || scenes
              ? t("script.library.progress", { episodes, scenes })
              : t("script.library.noEpisodesOrScenes")
            : "\u00a0"}
          {pending > 0 && (
            <span className="script-awaiting-choice">
              {t("script.library.pendingCandidates", { count: pending })}
            </span>
          )}
        </span>
        <span className="script-card-footer">
          <time dateTime={p.updatedAt}>
            {formatDateTime(p.updatedAt, SCRIPT_TIME_FORMAT)}
          </time>
          {p.id === lastOpenedId && <span>{t("script.library.lastOpened")}</span>}
        </span>
      </Button>
    </li>
  );
}
