import { useEffect, useRef, useState } from "react";
import {
  CheckSquare,
  Clapperboard,
  Link2,
  MessageSquareQuote,
  Search,
  X,
} from "lucide-react";
import type { SearchResult } from "../../../packages/core/src/retrieval.js";
import { parseResourceAddress } from "../../../packages/core/src/resource-address.js";
import { resourceNames, useResourceActions } from "./resource-actions.js";
import { literalResourceLink } from "./resource-links.js";
import type { WorkspaceClient } from "./client.js";
import { ObjectIcon } from "./ui/ObjectIcon.js";
import { visibleProfileMenuTrigger } from "./profile-menu-focus.js";
import { searchPreview } from "./document-presentation.js";
import { projectDisplayLabel } from "./project-display-label.js";
import { hasPrimaryShortcutModifier } from "./keyboard-shortcuts.js";
import {
  Button,
  Checkbox,
  Dialog,
  Input,
  Select,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function SearchDocuments({
  client,
  onClose,
  onOpen,
  onQuote,
}: {
  client: WorkspaceClient;
  onClose: () => void;
  onOpen: (id: string, revision?: number, page?: number) => void;
  onQuote: (
    id: string,
    projectId: string,
    revision: number,
    quote: string,
    page?: number,
  ) => void;
}) {
  useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState(0);
  const [query, setQuery] = useState(""),
    [projectId, setProjectId] = useState("");
  const actions = useResourceActions();
  const term = query.trim();
  const address = parseResourceAddress(
    term.startsWith("content_") ? (literalResourceLink(term) ?? "") : term,
  );
  const addressInput = address !== null || /^morphz:\/\//i.test(term);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [scriptHits, setScriptHits] = useState<
    Array<{
      id: string;
      projectId: string;
      title: string;
      updatedAt: string;
      kind: "script";
    }>
  >([]);
  const [recent, setRecent] = useState<
    Array<{
      id: string;
      projectId: string;
      title: string;
      revision: number;
      kind: string;
      updatedAt: string;
    }>
  >([]);
  const [error, setError] = useState(""),
    [recentError, setRecentError] = useState(""),
    [loading, setLoading] = useState(false);
  const resultsContainer = useRef<HTMLDivElement>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [offset, setOffset] = useState(0);
  const [includeArchived, setIncludeArchived] = useState(false);
  const revision = client.boot?.workspace.revision;
  const search = useRef(client.search);
  search.current = client.search;
  const listContentPage = useRef(client.listContentPage);
  listContentPage.current = client.listContentPage;
  useEffect(() => {
    if (query.trim()) return;
    const abort = new AbortController();
    setRecent([]);
    setRecentError("");
    void Promise.all(
      ["morphz.objects", "morphz.reader", "morphz.script-studio"].map((appId) =>
        listContentPage.current(
          {
            appId,
            ...(projectId ? { projectId } : {}),
            limit: 6,
          },
          abort.signal,
        ),
      ),
    )
      .then((pages) => {
        if (abort.signal.aborted) return;
        setRecent(
          pages
            .flatMap(({ items }) => items)
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 6)
            .map((entry) => ({
              id: entry.id,
              projectId: entry.projectId,
              title: entry.title,
              revision: Number(entry.observedVersionRef) || 1,
              kind: entry.kind,
              updatedAt: entry.updatedAt,
            })),
        );
      })
      .catch((cause) => {
        if (!abort.signal.aborted)
          setRecentError(
            cause instanceof Error
              ? cause.message
              : t("library.dialogs.recentUnavailable"),
          );
      });
    return () => abort.abort();
  }, [
    projectId,
    query.trim(),
    client.boot?.csrfToken,
    client.contentCatalogVersion,
    retryAttempt,
  ]);
  useEffect(() => {
    setSelected(0);
    setResult(null);
    setScriptHits([]);
    setError("");
    if (!query.trim() || addressInput) {
      setLoading(false);
      return;
    }
    const abort = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      const contentSearch = search.current(
        {
          query,
          ...(projectId ? { projectId } : {}),
          archived: includeArchived ? "all" : "exclude",
          offset,
        },
        abort.signal,
      );
      const scriptSearch =
        offset === 0
          ? listContentPage
              .current(
                {
                  appId: "morphz.script-studio",
                  ...(projectId ? { projectId } : {}),
                  archived: includeArchived ? "all" : "exclude",
                  query: query.trim(),
                  limit: 5,
                },
                abort.signal,
              )
              .then((page) =>
                page.items.map((item) => ({
                  id: item.id,
                  projectId: item.projectId,
                  title: item.title,
                  updatedAt: item.updatedAt,
                  archivedAt: item.archivedAt ?? null,
                  kind: "script" as const,
                })),
              )
              .catch(() => [])
          : Promise.resolve([]);
      void Promise.all([contentSearch, scriptSearch])
        .then(([value, scripts]) => {
          if (!abort.signal.aborted) {
            setResult(value);
            setScriptHits(scripts);
          }
        })
        .catch((e) => {
          if (!abort.signal.aborted)
            setError(
              e instanceof Error ? e.message : t("library.dialogs.searchFailed"),
            );
        })
        .finally(() => {
          if (!abort.signal.aborted) setLoading(false);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [query, addressInput, projectId, includeArchived, offset, revision, retryAttempt]);
  useEffect(() => {
    if (resultsContainer.current) resultsContainer.current.scrollTop = 0;
  }, [offset, query]);
  const hitIds = new Set((result?.hits ?? []).map((h) => h.artifactId));
  const visibleScriptHits = scriptHits.filter((s) => !hitIds.has(s.id));
  const taskWords = query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter(Boolean);
  const taskHits =
    !addressInput && taskWords.length > 0 && offset === 0
      ? (client.boot?.workspace.artifacts ?? [])
          .filter((a) => {
            if (a.content.kind !== "task" || hitIds.has(a.id)) return false;
            if (projectId && a.projectId !== projectId) return false;
            const proj = client.boot?.workspace.projects.find(
              (p) => p.id === a.projectId,
            );
            if (!proj || proj.deletedAt || proj.archivedAt) return false;
            const haystack =
              `${a.title}\n${a.content.description}\n${proj.title}`.toLocaleLowerCase();
            return taskWords.every((w) => haystack.includes(w));
          })
          .slice(0, 5)
      : [];
  const choices = query.trim()
    ? [...(result?.hits ?? []), ...visibleScriptHits, ...taskHits]
    : recent;
  const openSelected = () => {
    if (addressInput) {
      if (!address || !actions) return;
      onClose();
      void actions.open(address);
      return;
    }
    const item = choices[selected];
    if (!item) return;
    onClose();
    if ("artifactId" in item) onOpen(item.artifactId, item.revision, item.page);
    else if ("content" in item) onOpen(item.id);
    else if ("revision" in item && item.kind !== "script")
      onOpen(item.id, item.revision);
    else onOpen(item.id);
  };
  return (
    <Dialog
      ref={dialog}
      className="search-dialog"
      aria-label={t("library.dialogs.dialogAria")}
      lightDismiss
      initialFocus={searchInput}
      fallbackFocus={visibleProfileMenuTrigger}
      size="lg"
      onClose={onClose}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (
          hasPrimaryShortcutModifier(e) &&
          !e.altKey &&
          !e.shiftKey &&
          e.key.toLowerCase() === "k"
        ) {
          e.preventDefault();
          onClose();
          return;
        }
        if (e.target instanceof HTMLSelectElement) return;
        if (["ArrowDown", "ArrowUp"].includes(e.key)) {
          if (!choices.length) return;
          e.preventDefault();
          const next = Math.max(
            0,
            Math.min(
              choices.length - 1,
              selected + (e.key === "ArrowDown" ? 1 : -1),
            ),
          );
          setSelected(next);
          const row = dialog.current?.querySelector<HTMLElement>(
            `[data-search-index="${next}"]`,
          );
          row?.scrollIntoView({ block: "nearest" });
          if (e.target !== searchInput.current) {
            row
              ?.querySelector<HTMLElement>(".search-result-open")
              ?.focus({ preventScroll: true });
          }
        } else if (e.key === "Enter" && e.target === searchInput.current) {
          e.preventDefault();
          openSelected();
        }
      }}
    >
      <div className="workspace-search-controls">
        <div className="search-field">
          <Search />
          <Input
            unstyled
            ref={searchInput}
            aria-label={t("library.dialogs.searchAria")}
            placeholder={t("library.dialogs.searchPlaceholder")}
            maxLength={256}
            value={query}
            onChange={(e) => {
              const value = e.target.value;
              setQuery(/^morphz:\/\//i.test(value.trim()) ? value : value.slice(0, 200));
              setOffset(0);
            }}
          />
          {query && (
            <Button
              type="button"
              tabIndex={-1}
              variant="ghost"
              size="icon-sm"
              aria-label={t("library.dialogs.clearQueryAria")}
              title={t("library.dialogs.clearQueryAria")}
              onClick={() => {
                setQuery("");
                setOffset(0);
                searchInput.current?.focus({ preventScroll: true });
              }}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {!addressInput && <div className="search-scope">
        <Select
          unstyled
          aria-label={t("library.dialogs.scopeAria")}
          value={projectId}
          onChange={(e) => {
            setProjectId(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">{t("library.common.allContent")}</option>
          {client.boot?.workspace.projects
            .filter(
              (p) =>
                !p.deletedAt &&
                ["project", "desk"].includes(p.kind ?? "project"),
            )
            .map((p) => (
              <option key={p.id} value={p.id}>
                {projectDisplayLabel(p)}
              </option>
            ))}
        </Select>
        <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary cursor-pointer select-none shrink-0">
          <Checkbox
            checked={includeArchived}
            onChange={(e) => {
              setIncludeArchived(e.target.checked);
              setOffset(0);
            }}
          />
          <span>{t("library.dialogs.includeArchived")}</span>
        </label>
        {(query.trim() ? error : recentError) && !loading ? (
          <div className="flex items-center gap-2 text-xs text-destructive" role="alert">
            <span>{query.trim() ? error : recentError}</span>
            <Button
              type="button"
              variant="link"
              size="xs"
              onClick={() => setRetryAttempt((n) => n + 1)}
            >
              {t("library.common.retry")}
            </Button>
          </div>
        ) : (
          <p className="muted" role="status">
            {loading
              ? t("library.dialogs.searching")
              : !query.trim()
                ? t("library.sort.updated")
                : t("library.dialogs.foundCount", {
                    count:
                      (result?.total ?? 0) +
                      visibleScriptHits.length +
                      taskHits.length,
                  })}
          </p>
        )}
      </div>}
      <div className="workspace-search-results" ref={resultsContainer}>
        {addressInput && (address && actions ? (
          <article data-selected="true">
            <Button unstyled className="search-result-open" onClick={openSelected}>
              <Link2 size={16} aria-hidden="true" />
              <SearchResultHeading
                title={
                  t("library.dialogs.openResource", {
                    name: resourceNames[address.kind],
                  }) +
                  (address.kind === "content" && address.revision
                    ? " · v" + address.revision
                    : "")
                }
                sourcePath={t("library.dialogs.openWithPermissions")}
              />
            </Button>
          </article>
        ) : (
          <p className="search-empty" role="alert">
            {t("library.dialogs.invalidLink")}
          </p>
        ))}
        {!query.trim() &&
          recent.map((item, index) => (
            <article
              key={item.id}
              data-search-index={index}
              data-selected={index === selected}
              onPointerEnter={() => setSelected(index)}
              onFocus={() => setSelected(index)}
            >
              <Button
                unstyled
                className="search-result-open"
                onClick={() => {
                  onClose();
                  if (item.kind === "script") onOpen(item.id);
                  else onOpen(item.id, item.revision);
                }}
              >
                {item.kind === "script" ? (
                  <Clapperboard size={16} aria-hidden="true" />
                ) : (
                  <ObjectIcon
                    kind={item.kind as Parameters<typeof ObjectIcon>[0]["kind"]}
                  />
                )}
                <span>
                  <SearchResultHeading
                    title={item.title}
                    projectTitle={(() => {
                      const proj = client.boot?.workspace.projects.find(
                        (p) => p.id === item.projectId,
                      );
                      return proj ? projectDisplayLabel(proj) : undefined;
                    })()}
                  />
                </span>
              </Button>
            </article>
          ))}
        {result?.hits.map((hit, index) => (
          <article
            key={hit.artifactId}
            data-search-index={index}
            data-selected={index === selected}
            onPointerEnter={() => setSelected(index)}
            onFocus={() => setSelected(index)}
            data-quotable={
              (hit.kind === "document" || hit.kind === "pdf") &&
              !!hit.quote.trim()
            }
          >
            <Button
              unstyled
              className="search-result-open"
              onClick={(event) => {
                // Text remains selectable; releasing a drag must not navigate.
                const selection = window.getSelection();
                if (
                  event.detail > 0 &&
                  selection &&
                  !selection.isCollapsed &&
                  (event.currentTarget.contains(selection.anchorNode) ||
                    event.currentTarget.contains(selection.focusNode))
                )
                  return;
                onClose();
                onOpen(hit.artifactId, hit.revision, hit.page);
              }}
            >
              <ObjectIcon kind={hit.kind} />
              <span>
                <SearchResultHeading
                  title={hit.title}
                  projectTitle={(() => {
                    const proj = client.boot?.workspace.projects.find(
                      (p) => p.id === hit.projectId,
                    );
                    if (proj) return projectDisplayLabel(proj);
                    return hit.projectTitle === "未归项目"
                      ? t("library.common.noProject")
                      : hit.projectTitle;
                  })()}
                  archived={Boolean(hit.archivedAt)}
                  page={hit.page}
                  sourcePath={hit.source?.relativePath}
                />
                {hit.excerpt && (
                  <span className="search-excerpt">
                    {searchPreview(hit.excerpt, hit.title, query, {
                      kind: hit.kind,
                      page: hit.page,
                    })}
                  </span>
                )}
              </span>
            </Button>
            {(hit.kind === "document" || hit.kind === "pdf") &&
              hit.quote.trim() && (
                <Button
                  unstyled
                  className="search-result-quote"
                  aria-label={t("library.dialogs.aiAria", { title: hit.title })}
                  title={t("library.dialogs.quoteTitle", { title: hit.title })}
                  onClick={() => {
                    onClose();
                    onQuote(
                      hit.artifactId,
                      hit.projectId,
                      hit.revision,
                      hit.quote,
                      hit.page,
                    );
                  }}
                >
                  <MessageSquareQuote aria-hidden="true" />
                  <span>AI</span>
                </Button>
              )}
          </article>
        ))}
        {query.trim() && (visibleScriptHits.length > 0 || taskHits.length > 0) && (
          <div
            className="workspace-search-extra"
            aria-label={t("library.dialogs.extraMatchesAria")}
          >
            {visibleScriptHits.length > 0 && (
              <div className="workspace-search-group-label">
                {t("library.common.script")}
              </div>
            )}
            {visibleScriptHits.map((script, idx) => {
              const searchIdx = (result?.hits.length ?? 0) + idx;
              return (
                <article
                  key={`script:${script.id}`}
                  data-search-index={searchIdx}
                  data-selected={searchIdx === selected}
                  onPointerEnter={() => setSelected(searchIdx)}
                  onFocus={() => setSelected(searchIdx)}
                >
                  <Button
                    unstyled
                    className="search-result-open"
                    onClick={() => {
                      onClose();
                      onOpen(script.id);
                    }}
                  >
                    <Clapperboard size={16} aria-hidden="true" />
                    <span>
                      <SearchResultHeading
                        title={script.title}
                        archived={Boolean((script as { archivedAt?: string | null }).archivedAt)}
                        projectTitle={(() => {
                          const proj = client.boot?.workspace.projects.find(
                            (p) => p.id === script.projectId,
                          );
                          const label = proj ? projectDisplayLabel(proj) : "";
                          return label
                            ? t("library.dialogs.scriptWithProject", {
                                project: label,
                              })
                            : t("library.common.script");
                        })()}
                      />
                    </span>
                  </Button>
                </article>
              );
            })}
            {taskHits.length > 0 && (
              <div className="workspace-search-group-label">
                {t("library.common.task")}
              </div>
            )}
            {taskHits.map((task, idx) => {
              const searchIdx =
                (result?.hits.length ?? 0) + visibleScriptHits.length + idx;
              return (
                <article
                  key={`task:${task.id}`}
                  data-search-index={searchIdx}
                  data-selected={searchIdx === selected}
                  onPointerEnter={() => setSelected(searchIdx)}
                  onFocus={() => setSelected(searchIdx)}
                >
                  <Button
                    unstyled
                    className="search-result-open"
                    onClick={() => {
                      onClose();
                      onOpen(task.id);
                    }}
                  >
                    <CheckSquare size={16} aria-hidden="true" />
                    <span>
                      <SearchResultHeading
                        title={task.title}
                        projectTitle={(() => {
                          const proj = client.boot?.workspace.projects.find(
                            (p) => p.id === task.projectId,
                          );
                          const label = proj ? projectDisplayLabel(proj) : "";
                          return label
                            ? t("library.dialogs.taskWithProject", {
                                project: label,
                              })
                            : t("library.common.task");
                        })()}
                      />
                    </span>
                  </Button>
                </article>
              );
            })}
          </div>
        )}
        {!addressInput && !loading && !error && choices.length === 0 && (
          <p className="search-empty">
            {query.trim()
              ? t("library.dialogs.noMatch")
              : t("library.dialogs.noContent")}
          </p>
        )}
      </div>
      {result && (offset > 0 || result.hasMore) && (
        <div className="search-pagination flex items-center justify-between gap-2 px-3 py-2 border-t border-border shrink-0">
          <Button
            variant="secondary"
            size="sm"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - 20))}
          >
            {t("library.dialogs.prevPage")}
          </Button>
          <span className="muted text-xs">
            {t("library.common.pageNumber", {
              page: Math.floor(offset / 20) + 1,
            })}
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={!result.hasMore}
            onClick={() => setOffset(offset + 20)}
          >
            {t("library.dialogs.nextPage")}
          </Button>
        </div>
      )}
    </Dialog>
  );
}

function SearchResultHeading({
  title,
  projectTitle,
  archived,
  page,
  sourcePath,
}: {
  title: string;
  projectTitle?: string;
  archived?: boolean;
  page?: number;
  sourcePath?: string;
}) {
  useLocale();
  const location = [
    projectTitle,
    archived ? t("library.common.archived") : undefined,
    page ? t("library.common.pageNumber", { page }) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const source = [location, sourcePath].filter(Boolean).join(" · ");
  // A filename identical to the result title adds no visual distinction.
  // Keep the full provenance in the tooltip and the object's source view.
  const visiblePath =
    sourcePath?.replace(/\.[^/.]+$/, "") === title ? undefined : sourcePath;
  return (
    <span className="search-result-heading">
      <strong title={title}>{title}</strong>
      {source && (
        <small className="search-result-meta" title={source}>
          {location && (
            <span className="search-result-location">{location}</span>
          )}
          {visiblePath && (
            <>
              {location && <span aria-hidden="true">·</span>}
              <span className="search-source">{visiblePath}</span>
            </>
          )}
        </small>
      )}
    </span>
  );
}
