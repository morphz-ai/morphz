import { createElement, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Home,
  RotateCw,
  Globe,
  PanelsTopLeft,
  Square,
  MessageCircle,
  X,
} from "lucide-react";
import type { Bookmark } from "../../../packages/core/src/bookmarks.js";
import type { Artifact } from "../../../packages/core/src/model.js";
import type { BrowserView } from "./desktop.js";
import { registerNativeBrowserLayout } from "./native-browser-layout.js";
import type { WorkspaceClient } from "./client.js";
import { BrowserBookmarks } from "./BrowserBookmarks.js";
import { useTextQuotes } from "./TextQuotes.js";
import { hasPrimaryShortcutModifier } from "./keyboard-shortcuts.js";
import { Button, Input } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function BrowserHost({
  client,
  artifact,
  autoOpen = false,
  projectId,
  initialURL = "",
  onPage,
  onResetHome,
  onReturn,
  onReturnDialogue,
  onClose,
  onInput,
  returnLabel,
  activeView = true,
}: {
  client: WorkspaceClient;
  artifact?: Artifact;
  projectId?: string;
  initialURL?: string;
  onPage?: (page: BrowserView | null) => void;
  onResetHome?: () => void;
  onReturn?: () => void;
  onReturnDialogue?: () => void;
  onClose?: () => void;
  onInput?: () => void;
  returnLabel?: string;
  activeView?: boolean;
  autoOpen?: boolean;
}) {
  useLocale();
  const effectiveReturnLabel = returnLabel ?? t("common.browserHost.workspace");
  const desktop = window.morphzDesktop?.browser;
  const [taskDriver, setTaskDriver] = useState(false);
  useEffect(() => {
    if (!activeView || !desktop?.hasTasksDriver) return;
    let current = true;
    void desktop.hasTasksDriver().then(
      (ready) => { if (current) setTaskDriver(ready); },
      () => { if (current) setTaskDriver(false); },
    );
    return () => { current = false; };
  }, [desktop, activeView]);
  const quotes = useTextQuotes();
  const latestQuotes = useRef(quotes);
  latestQuotes.current = quotes;
  const revealed = useRef<string | null>(null);
  const slot = useRef<HTMLDivElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const urlDirty = useRef(false);
  const urlEditRevision = useRef(0);
  const navSeq = useRef(0);
  const latestPageUrl = useRef<string | null>(null);
  const lastObservedUrl = useRef<string | undefined>(undefined);
  const [page, setPage] = useState<BrowserView | null>(null),
    [url, setURL] = useState(
      initialURL ||
        (artifact?.content.kind === "website" ? artifact.content.url : ""),
    ),
    [error, setError] = useState(""),
    [opening, setOpening] = useState(false),
    [startBookmarks, setStartBookmarks] = useState<Bookmark[]>([]);
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const latestOnPage = useRef(onPage);
  latestOnPage.current = onPage;
  const latestOnInput = useRef(onInput);
  latestOnInput.current = onInput;
  const latestControl = useRef<
    | ((
        action:
          | "grant"
          | "takeover"
          | "back"
          | "forward"
          | "reload",
      ) => Promise<void>)
    | null
  >(null);
  useEffect(
    () =>
      desktop?.onSelection?.((selected) => {
        if (!activeViewRef.current) return;
        if (!selected) {
          latestQuotes.current?.offer(null);
          return;
        }
        if (selected.pageId !== active.current) return;
        const bounds = slot.current?.getBoundingClientRect();
        if (!bounds) return;
        latestQuotes.current?.offer({
          point: {
            x:
              bounds.left +
              (selected.point.x * bounds.width) / selected.viewport.width,
            y:
              bounds.top +
              (selected.point.y * bounds.height) / selected.viewport.height,
          },
          quote: {
            id: crypto.randomUUID(),
            text: selected.text,
            comment: "",
            anchor: selected.anchor,
            source: {
              kind: "web",
              title:
                selected.title || t("common.browserHost.webPageFallbackTitle"),
              url: selected.url,
              pageId: selected.pageId,
              epoch: selected.epoch,
              projectId: selected.projectId,
            },
          },
        });
      }),
    [desktop],
  );
  useEffect(() => {
    const target = quotes?.reveal;
    if (
      !activeView ||
      !page ||
      !target ||
      target.quote.source.kind !== "web" ||
      revealed.current === target.token ||
      !desktop?.reveal
    )
      return;
    revealed.current = target.token;
    void desktop
      .reveal(page.pageId, {
        url: target.quote.source.url,
        text: target.quote.text,
        anchor: target.quote.anchor,
      })
      .then((result) => {
        if (!result.found)
          setError(t("common.browserHost.revealChanged"));
      })
      .catch((e) => setError(e.message));
  }, [activeView, page?.pageId, quotes?.reveal?.token, desktop]);
  useEffect(
    () =>
      desktop?.onInput?.(() => {
        if (activeViewRef.current) latestOnInput.current?.();
      }),
    [desktop],
  );
  useEffect(
    () =>
      desktop?.onShortcut?.((payload) => {
        if (
          !activeViewRef.current ||
          !urlInput.current?.checkVisibility() ||
          document.querySelector("dialog[open]")
        )
          return;
        if (payload.pageId && payload.pageId !== active.current) return;
        if (payload.action === "focus-address") {
          urlInput.current.focus();
          urlInput.current.select();
          return;
        }
        if (payload.action === "reload" && active.current) {
          void latestControl.current?.("reload");
        }
      }),
    [desktop],
  );
  useEffect(() => {
    latestOnPage.current?.(
      activeView && page?.agentAllowed !== false && !page?.paused ? page : null,
    );
  }, [
    activeView,
    page?.pageId,
    page?.epoch,
    page?.url,
    page?.title,
    page?.granted,
    page?.agentAllowed,
    page?.paused,
  ]);
  const active = useRef<string | null>(null);
  const mounted = useRef(true);
  const stateCursor = useRef({ generation: -1, sequence: 0, revision: 0 });
  useEffect(() => {
    if (!desktop) return;
    let disposed = false,
      recovering = false;
    const clearPage = () => {
      active.current = null;
      latestPageUrl.current = null;
      // A host close consumes the saved-address intent. Only a new explicit
      // open (or a fresh component after reload) may claim another guest.
      openedFromIntent.current = true;
      setPage(null);
    };
    const unsubscribe = desktop.onState?.((frame) => {
      if (
        disposed ||
        !mounted.current ||
        !active.current ||
        frame.pageId !== active.current ||
        !Number.isSafeInteger(frame.generation) ||
        !Number.isSafeInteger(frame.sequence) ||
        frame.sequence <= 0 ||
        frame.generation < stateCursor.current.generation ||
        (frame.generation === stateCursor.current.generation &&
          frame.sequence <= stateCursor.current.sequence)
      )
        return;
      if (
        frame.value &&
        (frame.value.pageId !== active.current ||
          (projectId && frame.value.projectId !== projectId) ||
          (artifact && frame.value.artifactId !== artifact.id))
      )
        return;
      stateCursor.current = {
        generation: frame.generation,
        sequence: frame.sequence,
        revision: stateCursor.current.revision + 1,
      };
      if (frame.value) {
        latestPageUrl.current = frame.value.url;
        setPage(frame.value);
      } else clearPage();
    });
    const recover = async () => {
      if (disposed || recovering || document.hidden) return;
      recovering = true;
      const id = active.current,
        revision = stateCursor.current.revision;
      try {
        const next = await desktop.state();
        if (
          disposed ||
          !mounted.current ||
          active.current !== id ||
          stateCursor.current.revision !== revision ||
          !id
        )
          return;
        if (next?.pageId === id) {
          latestPageUrl.current = next.url;
          setPage(next);
        } else clearPage();
      } catch {
        /* Preserve the last page; host events carry actual failures. */
      } finally {
        recovering = false;
      }
    };
    const foreground = () => {
      if (activeViewRef.current) void recover();
    };
    window.addEventListener("focus", foreground);
    document.addEventListener("visibilitychange", foreground);
    // Subscribe before the first read, so a real event wins an in-flight read.
    void recover();
    return () => {
      disposed = true;
      unsubscribe?.();
      window.removeEventListener("focus", foreground);
      document.removeEventListener("visibilitychange", foreground);
    };
  }, [desktop, projectId, artifact?.id, activeView]);
  useEffect(() => {
    const nextUrl = page?.url;
    if (!nextUrl) {
      lastObservedUrl.current = undefined;
      return;
    }
    const urlChanged = nextUrl !== lastObservedUrl.current;
    lastObservedUrl.current = nextUrl;
    if (urlChanged) {
      setError("");
      if (document.activeElement !== urlInput.current) {
        urlDirty.current = false;
        setURL(nextUrl);
        return;
      }
    }
    if (!urlDirty.current) {
      setURL(nextUrl);
    }
  }, [page?.url]);
  useEffect(() => {
    if (!activeView) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !urlInput.current?.checkVisibility() ||
        document.querySelector("dialog[open]")
      )
        return;
      if (page?.operationId && event.key === "Escape") {
        event.preventDefault();
        void control("takeover");
        return;
      }
      const mod = hasPrimaryShortcutModifier(event);
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "l" && !event.shiftKey) {
        event.preventDefault();
        urlInput.current?.focus();
        urlInput.current?.select();
        return;
      }
      if (key === "r" && !event.shiftKey && page) {
        const target = event.target as HTMLElement | null;
        if (
          target?.closest("input, textarea, select") ||
          target?.isContentEditable
        )
          return;
        event.preventDefault();
        void control("reload");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeView, page?.pageId, page?.operationId]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      latestOnPage.current?.(null);
      if (active.current) void desktop?.close(active.current).catch(() => {});
    };
  }, [desktop]);
  useEffect(() => {
    if (!desktop || !page) return;
    const id = page.pageId;
    let lastVisible: boolean | undefined;
    let visibilityUpdate = Promise.resolve();
    const layout = (force = false) => {
      const r = slot.current?.getBoundingClientRect();
      // The isolated guest is composed with the application canvas, so floating
      // controls occlude pixels rather than resizing the webpage. Visibility is
      // still reported to the host to revoke control when leaving the page.
      const visible = !(
        !activeViewRef.current ||
        document.hidden ||
        !!document.querySelector(
          'dialog[open]:not([data-capturing="true"]),.theme-menu',
        ) ||
        !r ||
        r.width < 10 ||
        r.height < 10 ||
        r.bottom < 120
      );
      if (!force && visible === lastVisible) return visibilityUpdate;
      lastVisible = visible;
      // Keep modal/capture transitions ordered, including cancellation while
      // an earlier host update is pending. Capture explicitly awaits a barrier.
      visibilityUpdate = visibilityUpdate
        .catch(() => {})
        .then(() => desktop.visibility(id, visible));
      return visibilityUpdate;
    };
    const update = () => void layout().catch(() => {});
    const unregister = registerNativeBrowserLayout(async () => {
      if (activeViewRef.current) await layout(true);
    });
    const observer = new ResizeObserver(update);
    if (slot.current) observer.observe(slot.current);
    const modal = new MutationObserver(update);
    modal.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "open",
        "hidden",
        "data-capturing",
        "data-inspector-mode",
        "data-inspector-width",
      ],
    });
    document.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      unregister();
      observer.disconnect();
      modal.disconnect();
      document.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      document.removeEventListener("visibilitychange", update);
      void visibilityUpdate
        .catch(() => {})
        .then(() => desktop.visibility(id, false))
        .catch(() => {});
    };
  }, [desktop, page?.pageId]);
  const csrfToken = client.boot?.csrfToken;
  const [bookmarksFailed, setBookmarksFailed] = useState(false);
  const [retryBookmarks, setRetryBookmarks] = useState(0);
  const bookmarkCapability = !!client.boot?.capabilities.browserBookmarks;
  useEffect(() => {
    if (!activeView || page || artifact || !csrfToken) return;
    setBookmarksFailed(false);
    if (!bookmarkCapability) {
      setStartBookmarks(
        (client.boot?.workspace.bookmarks ?? [])
          .filter((b) => !b.deletedAt)
          .slice(0, 8),
      );
      return;
    }
    let current = true;
    void client
      .bookmarkList({ limit: 8 })
      .then((rows) => {
        if (current) setStartBookmarks(rows.slice(0, 8));
      })
      .catch(() => {
        if (!current) return;
        setStartBookmarks([]);
        setBookmarksFailed(true);
      });
    return () => {
      current = false;
    };
  }, [
    retryBookmarks,
    activeView,
    !!page,
    !!artifact,
    csrfToken,
    bookmarkCapability,
    client.domainChangeRevisions?.bookmarks ?? client.workspaceChangeRevision,
  ]);
  const pending = useRef(false);
  const openedFromIntent = useRef(false);
  async function goHome() {
    const id = active.current;
    navSeq.current += 1;
    urlEditRevision.current += 1;
    urlDirty.current = false;
    active.current = null;
    latestPageUrl.current = null;
    lastObservedUrl.current = undefined;
    openedFromIntent.current = true;
    setPage(null);
    setOpening(false);
    setError("");
    setURL(artifact?.content.kind === "website" ? artifact.content.url : "");
    onResetHome?.();
    if (id && desktop) {
      try {
        await desktop.close(id);
      } catch {
        /* Host state already cleared on close failure. */
      }
    }
  }
  async function reopenFromError() {
    if (!desktop || pending.current) return;
    openedFromIntent.current = true;
    const targetUrl = page?.url || url;
    const id = active.current;
    active.current = null;
    latestPageUrl.current = null;
    setPage(null);
    if (id && desktop) {
      await desktop.close(id).catch(() => {});
    }
    await start(targetUrl || undefined);
  }
  async function start(address?: string) {
    if (!desktop || pending.current) return;
    pending.current = true;
    openedFromIntent.current = true;
    const seq = ++navSeq.current;
    const submittedRevision = urlEditRevision.current;
    const stateRevision = stateCursor.current.revision;
    setOpening(true);
    try {
      setError("");
      const p = await desktop.open(
        artifact && !address
          ? artifact.id
          : {
              projectId: projectId ?? artifact!.projectId,
              url: normalizeAddress(address ?? url),
            },
      );
      if (!mounted.current) {
        await desktop.close(p.pageId);
        return;
      }
      active.current = p.pageId;
      if (
        seq === navSeq.current &&
        stateCursor.current.revision === stateRevision
      ) {
        latestPageUrl.current = p.url;
        setPage(p);
      }
      if (urlEditRevision.current === submittedRevision) {
        urlDirty.current = false;
        setURL(
          stateCursor.current.revision === stateRevision
            ? p.url
            : (latestPageUrl.current ?? p.url),
        );
      }
    } catch (e) {
      if (mounted.current)
        setError(
          e instanceof Error ? e.message : t("common.browserHost.openFailed"),
        );
    } finally {
      pending.current = false;
      if (mounted.current) setOpening(false);
    }
  }
  useEffect(() => {
    if (
      activeView &&
      (autoOpen || !!initialURL) &&
      desktop &&
      !active.current &&
      !openedFromIntent.current
    ) {
      openedFromIntent.current = true;
      void start();
    }
  }, [autoOpen, desktop, activeView, page?.pageId]);
  async function control(
    action:
      | "grant"
      | "takeover"
      | "back"
      | "forward"
      | "reload",
  ) {
    if (!desktop || !page) return;
    const id = page.pageId,
      revision = stateCursor.current.revision;
    try {
      setError("");
      const next = await desktop.control(id, action, page?.operationId ?? undefined);
      if (
        mounted.current &&
        active.current === id &&
        stateCursor.current.revision === revision
      ) {
        latestPageUrl.current = next.url;
        setPage(next);
      }
    } catch (e) {
      if (mounted.current && active.current === id)
        setError(
          e instanceof Error ? e.message : t("common.browserHost.actionFailed"),
        );
    }
  }
  latestControl.current = control;
  return (
    <section className="browser-host">
      <div className="browser-toolbar">
        {(returnLabel === "应用管理" ||
          returnLabel === t("applications.host.manageTitle") ||
          returnLabel === t("shell.view.desk")) && onReturnDialogue ? (
          <Button
            unstyled
            className="application-return"
            aria-label={t("common.browserHost.returnChatAriaLabel")}
            title={t("common.browserHost.returnChatTitle")}
            onClick={onReturnDialogue}
          >
            <ArrowLeft />
            <span>{t("common.browserHost.chat")}</span>
          </Button>
        ) : (
          onReturn && (
            <Button
              unstyled
              className="application-return"
              aria-label={t("common.browserHost.returnWorkspaceAriaLabel")}
              title={t("common.browserHost.returnWorkspaceTitle")}
              onClick={onReturn}
            >
              <ArrowLeft />
              <span>{effectiveReturnLabel}</span>
            </Button>
          )
        )}
        <div
          className="browser-navigation"
          role="group"
          aria-label={t("common.browserHost.navGroup")}
        >
          <Button
            unstyled
            aria-label={t("common.browserHost.back")}
            disabled={!page?.canGoBack || !!page.operationId}
            onClick={() => void control("back")}
          >
            <ChevronLeft />
          </Button>
          <Button
            unstyled
            aria-label={t("common.browserHost.forward")}
            disabled={!page?.canGoForward || !!page.operationId}
            onClick={() => void control("forward")}
          >
            <ChevronRight />
          </Button>
          <Button
            unstyled
            aria-label={t("common.browserHost.reload")}
            title={
              opening || page?.loading
                ? t("common.browserHost.loadingPage")
                : t("common.browserHost.reloadShortcutTitle")
            }
            disabled={!page || !!page.operationId}
            onClick={() => void control("reload")}
          >
            {opening || page?.loading ? (
              <span
                className="browser-loading-indicator"
                role="status"
                aria-label={t("common.browserHost.loadingPage")}
              >
                <RotateCw />
              </span>
            ) : (
              <RotateCw />
            )}
          </Button>
          <Button
            unstyled
            aria-label={t("common.browserHost.homeAriaLabel")}
            title={t("common.browserHost.homeTitle")}
            disabled={!page && !opening}
            onClick={() => void goHome()}
          >
            <Home />
          </Button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (opening) return;
            if (!desktop) {
              try {
                setError("");
                const href = openExternalWebTab(url);
                urlDirty.current = false;
                setURL(href);
              } catch (err) {
                setError(
                  err instanceof Error
                    ? err.message
                    : t("common.browserHost.invalidUrl"),
                );
              }
              return;
            }
            try {
              setError("");
              if (page) {
                const seq = ++navSeq.current;
                const submittedRevision = urlEditRevision.current;
                const stateRevision = stateCursor.current.revision;
                const next = await desktop.navigate(
                  page.pageId,
                  normalizeAddress(url),
                );
                if (!mounted.current) return;
                if (
                  seq === navSeq.current &&
                  stateCursor.current.revision === stateRevision
                ) {
                  latestPageUrl.current = next.url;
                  setPage(next);
                }
                if (urlEditRevision.current === submittedRevision) {
                  urlDirty.current = false;
                  setURL(
                    stateCursor.current.revision === stateRevision
                      ? next.url
                      : (latestPageUrl.current ?? next.url),
                  );
                }
              } else {
                await start(url);
              }
            } catch (err) {
              setError(
                err instanceof Error
                  ? err.message
                  : t("common.browserHost.invalidUrl"),
              );
            }
          }}
        >
          <Input
            ref={urlInput}
            unstyled
            aria-label={t("common.browserHost.addressAriaLabel")}
            title={t("common.browserHost.addressShortcutTitle")}
            autoFocus={!artifact}
            placeholder={t("common.browserHost.addressPlaceholder")}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onFocus={(event) => {
              if (!urlDirty.current) event.currentTarget.select();
            }}
            value={url}
            onChange={(e) => {
              urlDirty.current = true;
              urlEditRevision.current += 1;
              setURL(e.target.value);
            }}
            onBlur={() => {
              if (!urlDirty.current && page?.url) setURL(page.url);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                urlDirty.current = false;
                urlEditRevision.current += 1;
                setURL(
                  page?.url ??
                    (artifact?.content.kind === "website"
                      ? artifact.content.url
                      : ""),
                );
                e.currentTarget.blur();
              }
            }}
          />
          {(!page || url.trim() !== (page?.url ?? "")) && (
            <Button
              unstyled
              type="submit"
              className="browser-go"
              aria-label={t("common.browserHost.openUrlAriaLabel")}
              title={t("common.browserHost.go")}
              disabled={opening || !url.trim()}
            >
              <ArrowRight />
            </Button>
          )}
        </form>
        <BrowserBookmarks
          client={client}
          url={page?.url ?? url}
          title={page?.title ?? artifact?.title ?? ""}
          readCurrentTitle={
            page && desktop
              ? async () => {
                  const current = await desktop.state();
                  if (
                    current?.pageId !== page.pageId ||
                    current.url !== page.url
                  )
                    throw new Error(
                      t("common.browserHost.pageChangedBeforeBookmark"),
                    );
                  return current.title;
                }
              : undefined
          }
          onOpen={async (address) => {
            if (!desktop) {
              openExternalWebTab(address);
              return;
            }
            setError("");
            const seq = ++navSeq.current;
            const submittedRevision = urlEditRevision.current;
            const stateRevision = stateCursor.current.revision;
            if (page) {
              const next = await desktop.navigate(page.pageId, address);
              if (!mounted.current) return;
              if (
                seq === navSeq.current &&
                stateCursor.current.revision === stateRevision
              ) {
                latestPageUrl.current = next.url;
                setPage(next);
              }
              if (urlEditRevision.current === submittedRevision) {
                urlDirty.current = false;
                setURL(
                  stateCursor.current.revision === stateRevision
                    ? next.url
                    : (latestPageUrl.current ?? next.url),
                );
              }
            } else {
              // Unlike automatic reopening, a bookmark is an explicit navigation.
              openedFromIntent.current = true;
              const p = await desktop.open({
                projectId: projectId ?? artifact!.projectId,
                url: address,
              });
              if (!mounted.current) {
                await desktop.close(p.pageId);
                return;
              }
              active.current = p.pageId;
              if (
                seq === navSeq.current &&
                stateCursor.current.revision === stateRevision
              ) {
                latestPageUrl.current = p.url;
                setPage(p);
              }
              if (urlEditRevision.current === submittedRevision) {
                urlDirty.current = false;
                setURL(
                  stateCursor.current.revision === stateRevision
                    ? p.url
                    : (latestPageUrl.current ?? p.url),
                );
              }
            }
          }}
        />
        {page?.url && window.morphzDesktop?.openExternal && (
          <Button
            unstyled
            aria-label={t("common.browserHost.openExternalAriaLabel")}
            title={t("common.browserHost.openExternalTitle")}
            onClick={() => {
              void window.morphzDesktop?.openExternal?.(page.url).catch((e) => {
                setError(
                  e instanceof Error
                    ? e.message
                    : t("common.browserHost.openExternalFailed"),
                );
              });
            }}
          >
            <ExternalLink />
          </Button>
        )}
        {taskDriver && desktop?.tasks && projectId && (
          <Button
            unstyled
            aria-label={t("common.browserHost.tasksPageAriaLabel")}
            title={t("common.browserHost.tasksPageTitle")}
            onClick={() => void desktop.tasks?.(projectId).catch((e) =>
              setError(
                e instanceof Error
                  ? e.message
                  : t("common.browserHost.tasksPageFailed"),
              ),
            )}
          >
            <PanelsTopLeft />
          </Button>
        )}
        {desktop && page?.operationId && (
          <Button
            unstyled
            className="browser-assistance"
            aria-label={t("common.browserHost.stopAgentAriaLabel")}
            title={t("common.browserHost.stopAgentTitle")}
            onClick={() => void control("takeover")}
          >
            <Square fill="currentColor" />
            <span>{t("common.browserHost.stop")}</span>
          </Button>
        )}
        {onInput && (
          <Button
            unstyled
            aria-label={t("common.browserHost.inputAriaLabel")}
            title={t("common.browserHost.inputTitle")}
            onClick={onInput}
          >
            <MessageCircle />
          </Button>
        )}
        {onClose && (
          <Button
            unstyled
            className="browser-close"
            aria-label={t("common.browserHost.closeBrowser")}
            title={t("common.browserHost.closeBrowser")}
            onClick={onClose}
          >
            <X />
          </Button>
        )}
      </div>
      {!page ? (
        <div className="browser-start">
          <Globe size={30} />
          <p>
            {opening
              ? t("common.browserHost.openingPage")
              : artifact?.content.kind === "website"
                ? artifact.content.url
                : t("common.browserHost.enterUrlToBrowse")}
          </p>
          {desktop && (
            <p className="muted">{t("common.browserHost.desktopHint")}</p>
          )}
          {artifact &&
            (desktop ? (
              <Button
                variant="primary"
                className="primary"
                disabled={opening}
                onClick={() => void start(url.trim() || undefined)}
              >
                {opening
                  ? t("common.browserHost.opening")
                  : autoOpen
                    ? t("common.browserHost.reopenSite")
                    : t("common.browserHost.openSite")}
              </Button>
            ) : (
              <div className="browser-start-fallback">
                {(() => {
                  const safeHref =
                    artifact.content.kind === "website"
                      ? safeExternalWebHref(artifact.content.url)
                      : null;
                  return safeHref ? (
                    <a
                      className="secondary-action"
                      href={safeHref}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {t("common.browserHost.openInNewTab")}
                    </a>
                  ) : (
                    <p>{t("common.browserHost.unsupportedUrl")}</p>
                  );
                })()}
                <p>{t("common.browserHost.desktopOnly")}</p>
              </div>
            ))}
          {!desktop && !artifact && (
            <p>{t("common.browserHost.webFallbackHint")}</p>
          )}
          {!artifact && bookmarksFailed && (
            <div role="status" className="browser-bookmark-status">
              {t("common.browserHost.bookmarksLoadFailed")}
              <Button size="sm" variant="secondary" onClick={() => setRetryBookmarks((n) => n + 1)}>
                {t("common.browserHost.retry")}
              </Button>
            </div>
          )}
          {!artifact && startBookmarks.length > 0 && (
            <div
              className="browser-start-bookmarks"
              aria-label={t("common.browserHost.frequentBookmarks")}
            >
              <div className="browser-start-bookmarks-label">
                {t("common.browserHost.frequentBookmarks")}
              </div>
              <div className="browser-start-bookmarks-grid">
                {startBookmarks.map((b) => (
                  <Button
                    key={b.id}
                    unstyled
                    className="browser-start-bookmark"
                    disabled={opening}
                    title={b.url}
                    onClick={() => {
                      if (!desktop) {
                        try {
                          setError("");
                          openExternalWebTab(b.url);
                        } catch (err) {
                          setError(
                            err instanceof Error
                              ? err.message
                              : t("common.browserHost.invalidUrl"),
                          );
                        }
                        return;
                      }
                      void start(b.url);
                    }}
                  >
                    <Globe aria-hidden="true" />
                    <strong>{b.title}</strong>
                    <small>{b.url}</small>
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          <div
            ref={slot}
            className="browser-slot"
            aria-label={t("common.browserHost.isolatedRegion")}
            aria-busy={!!page.operationId}
            inert={!!page.operationId}
          >
            {createElement("webview", {
              key: page.pageId,
              className: "browser-guest",
              partition: page.surface.partition,
              // Stable across in-page navigation and visibility changes.
              src: page.surface.src,
              "aria-label": t("common.browserHost.webContent"),
            })}
          </div>
        </>
      )}
      {(error || page?.error) && (
        <div role="alert" className="browser-error-bar form-error">
          <span>{error || page?.error}</span>
          <div className="browser-error-actions">
            {page?.error && desktop && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void reopenFromError()}
              >
                {t("common.browserHost.reopen")}
              </Button>
            )}
            {page && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void goHome()}
              >
                {t("common.browserHost.backToStart")}
              </Button>
            )}
            {error && !page?.error && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("common.browserHost.dismissError")}
                onClick={() => setError("")}
              >
                <X className="w-3.5 h-3.5" />
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function parseExternalWebUrl(rawUrl: string): URL {
  const normalized = normalizeAddress(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(t("common.browserHost.urlInvalidHttp"));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(t("common.browserHost.urlHttpOnly"));
  }
  if (parsed.username || parsed.password) {
    throw new Error(t("common.browserHost.urlNoCredentials"));
  }
  return parsed;
}

function safeExternalWebHref(rawUrl: string): string | null {
  try {
    return parseExternalWebUrl(rawUrl).href;
  } catch {
    return null;
  }
}

function openExternalWebTab(rawUrl: string) {
  const parsed = parseExternalWebUrl(rawUrl);
  window.open(parsed.href, "_blank", "noopener,noreferrer");
  return parsed.href;
}

function normalizeAddress(value: string) {
  const text = value.trim();
  if (!text) throw new Error(t("common.browserHost.urlRequired"));
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return text;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text)) {
    return `http://${text}`;
  }
  return /^[a-z][a-z\d+.-]*:/i.test(text) && !/^localhost:\d+/i.test(text)
    ? text
    : `https://${text}`;
}
