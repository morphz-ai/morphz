import { useEffect, useRef, useState, type MouseEvent } from "react";
import {
  Highlighter,
  MessageCircle,
  MessageSquarePlus,
  MessageSquareText,
} from "lucide-react";
import type {
  Artifact,
  Workspace,
} from "../../../../../packages/core/src/model.js";
import type { ReadingMark } from "../../../../../packages/core/src/reader.js";
import type {
  CommentDiscussionController,
  DiscussionDirectoryCursor,
  DiscussionSummary,
} from "../../../../../packages/core/src/comment-discussion-controller.js";
import type { TextQuote } from "../../../../../packages/core/src/text-quotes.js";
import type { QuotePoint } from "../../text-quote-dom.js";
import type { WorkspaceClient } from "../../client.js";
import { Badge, Button } from "../../components/ui/index.js";
import {
  documentMarksCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "../../cache/workspace-caches.js";
import type { ObjectAnnotationResult } from "./ObjectAnnotations.js";
import { t, useLocale } from "../../i18n/index.js";

const MARK_COLORS = new Set(["yellow", "green", "blue", "pink"]);
function getMarkKindLabel(kind: ReadingMark["kind"]): string {
  switch (kind) {
    case "highlight":
      return t("library.marks.kindHighlight");
    case "note":
      return t("library.marks.kindNote");
    case "bookmark":
      return t("library.marks.kindBookmark");
  }
}

function discussionQuoteForSummary(
  item: DiscussionSummary,
  artifact: Artifact,
  revision: number,
): TextQuote {
  const source = {
    kind: "artifact" as const,
    projectId: artifact.projectId,
    title: artifact.title,
    artifactId: artifact.id,
    revision,
  };
  const locator = item.locator as
    | { source?: unknown; anchor?: TextQuote["anchor"] }
    | undefined;
  return {
    id: item.id,
    text: item.preview || item.title || artifact.title,
    comment: item.title || "",
    source:
      locator?.source && typeof locator.source === "object"
        ? (locator.source as TextQuote["source"])
        : source,
    ...(locator?.anchor ? { anchor: locator.anchor } : {}),
  };
}

function cardAnchorPoint(event: MouseEvent<HTMLElement>): QuotePoint {
  const rect = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.max(16, rect.left - 12),
    y: rect.top + Math.min(28, rect.height / 2),
  };
}

export function UnifiedAnnotationsView({
  artifact,
  revision,
  client,
  commentDiscussions,
  objectAnnotations,
  marksRefreshKey = 0,
  onJumpToMark,
}: {
  artifact: Artifact;
  revision: number;
  client: WorkspaceClient;
  commentDiscussions?: {
    controller: CommentDiscussionController<TextQuote>;
    enabled: boolean;
    version: number;
    unread: ReadonlyMap<string, string>;
    openItem: (id: string, quote: TextQuote, anchorPoint?: QuotePoint) => void;
  };
  objectAnnotations: {
    result: ObjectAnnotationResult | null;
    items: Workspace["annotations"];
    authorName: (actantId: string) => string;
  };
  marksRefreshKey?: number;
  onJumpToMark?: (markId: string) => void;
}) {
  useLocale();
  const supportsMarks =
    typeof client.readingMarks === "function" &&
    ["document", "pdf", "publication"].includes(artifact.content.kind);

  const [marksState, setMarksState] = useState<{
    key: string;
    items: ReadingMark[];
    nextCursor: string | null;
    hasMore: boolean;
    loading: boolean;
    loadingMore: boolean;
    error: string;
  }>({
    key: "",
    items: [],
    nextCursor: null,
    hasMore: false,
    loading: supportsMarks,
    loadingMore: false,
    error: "",
  });

  const [discussionsState, setDiscussionsState] = useState<{
    key: string;
    items: DiscussionSummary[];
    nextCursor: DiscussionDirectoryCursor | null;
    loading: boolean;
    loadingMore: boolean;
    error: string;
  }>({
    key: "",
    items: [],
    nextCursor: null,
    loading: !!commentDiscussions?.enabled,
    loadingMore: false,
    error: "",
  });

  const clientRef = useRef(client);
  clientRef.current = client;
  const marksScope = workspaceCacheScope(client);
  const readerRevision =
    client.domainChangeRevisions?.reader ?? client.workspaceChangeRevision;
  const marksCacheKey = marksScope
    ? `${marksScope}:${artifact.id}:${revision}`
    : "";
  const marksKey = `${marksScope ?? ""}:${client.boot?.csrfToken ?? ""}:${artifact.id}:${revision}:${marksRefreshKey}:${readerRevision}`;
  useEffect(() => {
    const currentClient = clientRef.current;
    if (!supportsMarks) {
      setMarksState({
        key: marksKey,
        items: [],
        nextCursor: null,
        hasMore: false,
        loading: false,
        loadingMore: false,
        error: "",
      });
      return;
    }
    if (marksScope) {
      syncWorkspaceCacheScope(marksScope);
    }
    const cached = marksCacheKey
      ? documentMarksCache.get(marksCacheKey)
      : undefined;
    if (
      cached &&
      cached.readerRevision === readerRevision &&
      marksRefreshKey === 0
    ) {
      setMarksState({
        key: marksKey,
        items: cached.marks,
        nextCursor: cached.nextCursor,
        hasMore: cached.hasMore,
        loading: false,
        loadingMore: false,
        error: "",
      });
      return;
    }
    const controller = new AbortController();
    setMarksState((prev) => ({
      key: marksKey,
      items: prev.key === marksKey ? prev.items : cached?.marks ?? [],
      nextCursor:
        prev.key === marksKey
          ? prev.nextCursor
          : cached?.nextCursor ?? null,
      hasMore:
        prev.key === marksKey ? prev.hasMore : cached?.hasMore ?? false,
      loading: !cached,
      loadingMore: false,
      error: "",
    }));
    void currentClient
      .readingMarks(
        { artifactId: artifact.id, revision, deleted: false, limit: 50 },
        controller.signal,
      )
      .then((page) => {
        if (controller.signal.aborted) return;
        if (marksCacheKey) {
          documentMarksCache.set(marksCacheKey, {
            readerRevision:
              currentClient.domainChangeRevisions?.reader ??
              currentClient.workspaceChangeRevision,
            marks: page.marks,
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
          });
        }
        setMarksState({
          key: marksKey,
          items: page.marks,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          loading: false,
          loadingMore: false,
          error: "",
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setMarksState((prev) => ({
          key: marksKey,
          items: cached ? prev.items : [],
          nextCursor: cached ? prev.nextCursor : null,
          hasMore: cached ? prev.hasMore : false,
          loading: false,
          loadingMore: false,
          error:
            error instanceof Error
              ? error.message
              : t("library.annotations.marksUnavailable"),
        }));
      });
    return () => controller.abort();
  }, [supportsMarks, artifact.id, revision, marksScope, marksCacheKey, marksRefreshKey, readerRevision, marksKey]);

  const discussionController = commentDiscussions?.controller;
  const discussionsEnabled = commentDiscussions?.enabled ?? false;
  const discussionVersion = commentDiscussions?.version ?? 0;
  const discussionsKey = `${client.boot?.csrfToken ?? ""}:${artifact.id}:${revision}:${discussionVersion}:${client.workspaceChangeRevision}`;

  useEffect(() => {
    if (!discussionsEnabled || !discussionController) {
      setDiscussionsState({
        key: discussionsKey,
        items: [],
        nextCursor: null,
        loading: false,
        loadingMore: false,
        error: "",
      });
      return;
    }
    const controller = new AbortController();
    const quote: TextQuote = {
      id: "00000000-0000-4000-8000-000000000000",
      text: artifact.title,
      comment: "",
      source: {
        kind: "artifact",
        projectId: artifact.projectId,
        title: artifact.title,
        artifactId: artifact.id,
        revision,
      },
    };
    setDiscussionsState((prev) => ({
      key: discussionsKey,
      items: prev.key === discussionsKey ? prev.items : [],
      nextCursor: prev.key === discussionsKey ? prev.nextCursor : null,
      loading: true,
      loadingMore: false,
      error: "",
    }));
    void discussionController
      .listSource(quote, null, controller.signal, 20)
      .then((page) => {
        if (controller.signal.aborted) return;
        setDiscussionsState({
          key: discussionsKey,
          items: page.items,
          nextCursor: page.nextCursor,
          loading: false,
          loadingMore: false,
          error: "",
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDiscussionsState({
          key: discussionsKey,
          items: [],
          nextCursor: null,
          loading: false,
          loadingMore: false,
          error:
            error instanceof Error
              ? error.message
              : t("library.annotations.discussionsUnavailable"),
        });
      });
    return () => controller.abort();
  }, [
    discussionsEnabled,
    discussionController,
    artifact.id,
    artifact.projectId,
    artifact.title,
    revision,
    discussionsKey,
  ]);

  async function loadMoreMarks() {
    if (
      !supportsMarks ||
      !marksState.hasMore ||
      !marksState.nextCursor ||
      marksState.loadingMore
    )
      return;
    const after = marksState.nextCursor;
    setMarksState((prev) => ({ ...prev, loadingMore: true, error: "" }));
    try {
      const page = await client.readingMarks({
        artifactId: artifact.id,
        revision,
        deleted: false,
        after,
        limit: 50,
      });
      if (page.nextCursor && page.nextCursor === after) {
        throw new Error(t("library.annotations.marksCursorStuck"));
      }
      setMarksState((prev) =>
        prev.key === marksKey
          ? {
              ...prev,
              items: [...prev.items, ...page.marks],
              nextCursor: page.nextCursor,
              hasMore: page.hasMore,
              loadingMore: false,
            }
          : prev,
      );
    } catch (error: unknown) {
      setMarksState((prev) => ({
        ...prev,
        loadingMore: false,
        error:
          error instanceof Error
            ? error.message
            : t("library.annotations.marksLoadMoreFailed"),
      }));
    }
  }

  async function loadMoreDiscussions() {
    if (
      !discussionsEnabled ||
      !discussionController ||
      !discussionsState.nextCursor ||
      discussionsState.loadingMore
    )
      return;
    const cursor = discussionsState.nextCursor;
    const quote: TextQuote = {
      id: "00000000-0000-4000-8000-000000000000",
      text: artifact.title,
      comment: "",
      source: {
        kind: "artifact",
        projectId: artifact.projectId,
        title: artifact.title,
        artifactId: artifact.id,
        revision,
      },
    };
    setDiscussionsState((prev) => ({ ...prev, loadingMore: true, error: "" }));
    try {
      const page = await discussionController.listSource(
        quote,
        cursor,
        AbortSignal.timeout(12000),
        20,
      );
      if (
        page.nextCursor &&
        page.nextCursor.id === cursor.id &&
        page.nextCursor.createdAtMicros === cursor.createdAtMicros
      ) {
        throw new Error(t("library.annotations.discussionsCursorStuck"));
      }
      setDiscussionsState((prev) =>
        prev.key === discussionsKey
          ? {
              ...prev,
              items: [...prev.items, ...page.items],
              nextCursor: page.nextCursor,
              loadingMore: false,
            }
          : prev,
      );
    } catch (error: unknown) {
      setDiscussionsState((prev) => ({
        ...prev,
        loadingMore: false,
        error:
          error instanceof Error
            ? error.message
            : t("library.annotations.discussionsLoadMoreFailed"),
      }));
    }
  }

  const annotationItems = objectAnnotations.items;
  const annotationResult = objectAnnotations.result;
  const annotationsError =
    annotationResult?.artifactId === artifact.id ? annotationResult.error : "";
  const annotationsLoading =
    annotationResult?.artifactId !== artifact.id || annotationResult.loading;

  const totalCount =
    marksState.items.length +
    discussionsState.items.length +
    annotationItems.length;
  const initialLoading =
    totalCount === 0 &&
    !marksState.error &&
    !discussionsState.error &&
    !annotationsError &&
    (marksState.loading || discussionsState.loading || annotationsLoading);

  const completelyEmpty =
    totalCount === 0 &&
    !initialLoading &&
    !marksState.loading &&
    !discussionsState.loading &&
    !annotationsLoading &&
    !marksState.error &&
    !discussionsState.error &&
    !annotationsError;

  return (
    <div className="unified-annotations">
      <div className="unified-annotations-context">
        <span className="unified-annotations-doc-title" title={artifact.title}>
          {artifact.title}
        </span>
        <span className="unified-annotations-doc-meta">
          v{revision}
          {totalCount > 0 ? ` · ${totalCount}` : ""}
        </span>
      </div>

      {initialLoading && (
        <p className="unified-annotations-status">
          {t("library.annotations.loading")}
        </p>
      )}

      {completelyEmpty && (
        <div className="discussion-empty">
          <MessageSquareText />
          <p>{t("library.annotations.empty")}</p>
          <small>{t("library.annotations.emptyHint")}</small>
        </div>
      )}

      {(marksState.items.length > 0 || marksState.error) && (
        <section
          className="unified-annotations-section"
          aria-label={t("library.marks.sectionTitle")}
        >
          <header className="unified-annotations-section-header">
            <span className="unified-annotations-section-title">
              <Highlighter size={13} aria-hidden="true" />
              {t("library.marks.sectionTitle")}
            </span>
            {marksState.items.length > 0 && (
              <Badge variant="default" className="unified-annotations-badge">
                {marksState.items.length}
                {marksState.hasMore ? "+" : ""}
              </Badge>
            )}
          </header>
          {marksState.error && (
            <p role="alert" className="unified-annotations-error">
              {marksState.error}
            </p>
          )}
          <div className="unified-annotations-list">
            {marksState.items.map((mark) => {
              const color = MARK_COLORS.has(mark.color) ? mark.color : "yellow";
              const body = (
                <>
                  <div className="unified-annotation-card-head">
                    <span className="unified-annotation-kind-wrap">
                      <span
                        className="unified-annotation-color-dot"
                        data-color={color}
                        aria-hidden="true"
                      />
                      <span className="unified-annotation-kind">
                        {getMarkKindLabel(mark.kind)}
                      </span>
                    </span>
                  </div>
                  <p className="unified-annotation-quote">
                    <span className="unified-annotation-quote-text">
                      {mark.quote}
                    </span>
                  </p>
                  {mark.note.trim() && (
                    <p className="unified-annotation-note">{mark.note}</p>
                  )}
                </>
              );
              return onJumpToMark ? (
                <Button
                  key={mark.id}
                  type="button"
                  variant="ghost"
                  className="unified-annotation-card unified-annotation-card-btn h-auto w-full flex-col items-stretch justify-start text-left font-normal whitespace-normal"
                  data-color={color}
                  onClick={() => onJumpToMark(mark.id)}
                >
                  {body}
                </Button>
              ) : (
                <article
                  key={mark.id}
                  className="unified-annotation-card"
                  data-color={color}
                >
                  {body}
                </article>
              );
            })}
          </div>
          {marksState.hasMore && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="unified-annotations-more"
              disabled={marksState.loadingMore}
              onClick={() => void loadMoreMarks()}
            >
              {marksState.loadingMore
                ? t("library.common.loadingMore")
                : t("library.annotations.loadMoreMarks")}
            </Button>
          )}
        </section>
      )}

      {(discussionsState.items.length > 0 || discussionsState.error) && (
        <section
          className="unified-annotations-section"
          aria-label={t("library.annotations.discussionsTitle")}
        >
          <header className="unified-annotations-section-header">
            <span className="unified-annotations-section-title">
              <MessageCircle size={13} aria-hidden="true" />
              {t("library.annotations.discussionsTitle")}
            </span>
            {discussionsState.items.length > 0 && (
              <Badge variant="default" className="unified-annotations-badge">
                {discussionsState.items.length}
                {discussionsState.nextCursor ? "+" : ""}
              </Badge>
            )}
          </header>
          {discussionsState.error && (
            <p role="alert" className="unified-annotations-error">
              {discussionsState.error}
            </p>
          )}
          <div className="unified-annotations-list">
            {discussionsState.items.map((item) => {
              const unread = commentDiscussions?.unread.has(item.id) ?? false;
              const quote = discussionQuoteForSummary(item, artifact, revision);
              return (
                <Button
                  key={item.id}
                  type="button"
                  variant="ghost"
                  className="unified-annotation-card unified-annotation-card-btn h-auto w-full flex-col items-stretch justify-start text-left font-normal whitespace-normal"
                  data-unread={unread || undefined}
                  onClick={(event) =>
                    commentDiscussions?.openItem(
                      item.id,
                      quote,
                      cardAnchorPoint(event),
                    )
                  }
                >
                  <div className="unified-annotation-card-head">
                    <span className="unified-annotation-discussion-title">
                      {item.title || t("library.annotations.discussionFallback")}
                    </span>
                    {unread && (
                      <span
                        className="unified-annotation-unread-dot"
                        aria-label={t("library.annotations.unreadAria")}
                      />
                    )}
                  </div>
                  {item.preview && (
                    <p className="unified-annotation-quote">
                      <span className="unified-annotation-quote-text">
                        {item.preview}
                      </span>
                    </p>
                  )}
                </Button>
              );
            })}
          </div>
          {discussionsState.nextCursor && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="unified-annotations-more"
              disabled={discussionsState.loadingMore}
              onClick={() => void loadMoreDiscussions()}
            >
              {discussionsState.loadingMore
                ? t("library.common.loadingMore")
                : t("library.annotations.olderDiscussions")}
            </Button>
          )}
        </section>
      )}

      {(annotationItems.length > 0 || annotationsError) && (
        <section
          className="unified-annotations-section"
          aria-label={t("library.annotations.objectPanelLabel")}
        >
          <header className="unified-annotations-section-header">
            <span className="unified-annotations-section-title">
              <MessageSquarePlus size={13} aria-hidden="true" />
              {t("library.annotations.objectPanelLabel")}
            </span>
            {annotationItems.length > 0 && (
              <Badge variant="default" className="unified-annotations-badge">
                {annotationItems.length}
              </Badge>
            )}
          </header>
          {annotationsError ? (
            <p role="alert" className="unified-annotations-error">
              {t("library.annotations.readError", { error: annotationsError })}
            </p>
          ) : (
            <div className="unified-annotations-list">
              {annotationItems.map((a) => (
                <section className="message annotation" key={a.id}>
                  <div className="message-author">
                    <MessageSquarePlus />
                    {objectAnnotations.authorName(a.author.actantId)}
                    <small>
                      {t("library.annotations.metaRevision", {
                        revision: a.artifactRevision,
                      })}
                      {a.page
                        ? t("library.annotations.metaPage", { page: a.page })
                        : ""}
                    </small>
                  </div>
                  <blockquote>{a.quote}</blockquote>
                  <p>{a.body}</p>
                </section>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
