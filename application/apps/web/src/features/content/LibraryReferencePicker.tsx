import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Check, Search, SquarePen, X } from "lucide-react";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import type { WorkspaceClient } from "../../client.js";
import { scopedStorage } from "../../local-preferences.js";
import type { PlatformContent } from "../../platform-client.js";
import { projectDisplayLabel } from "../../project-display-label.js";
import { ObjectIcon, kindLabel } from "../../ui/ObjectIcon.js";
import { cn } from "../../lib/utils.js";
import { Button, Input, PopoverSurface } from "../../components/ui/index.js";
import type { LibraryRefItem } from "./library-reference-format.js";
import {
  readStagedDocumentDrafts,
  STAGED_DRAFT_CHANGED_EVENT,
  STAGED_DRAFT_EXTERNAL_EVENT,
} from "./staged-drafts.js";
import { t, useLocale } from "../../i18n/index.js";

export type LibraryReferencePickerHandle = {
  handleKeyDown(event: ReactKeyboardEvent<HTMLElement>): boolean;
};

type PickerCandidate = LibraryRefItem & {
  excerpt?: string | null;
};

function toCandidate(row: PlatformContent): PickerCandidate {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    projectId: row.projectId,
    versionRef: row.observedVersionRef,
    excerpt: row.previewExcerpt,
  };
}

/** Bounded, demand-driven library picker for composer `+` menu and `@` mentions. */
export const LibraryReferencePicker = forwardRef<
  LibraryReferencePickerHandle,
  {
    open: boolean;
    mode: "menu" | "at";
    query: string;
    anchorRef: RefObject<HTMLElement | null>;
    selectedIds: ReadonlySet<string>;
    client: WorkspaceClient;
    projects: Workspace["projects"];
    currentProjectId?: string;
    onQueryChange?: (q: string) => void;
    onSelect(item: LibraryRefItem): void;
    onClose(): void;
  }
>(function LibraryReferencePicker(
  {
    open,
    mode,
    query,
    anchorRef,
    selectedIds,
    client,
    projects,
    currentProjectId,
    onQueryChange,
    onSelect,
    onClose,
  },
  forwardedRef,
) {
  useLocale();
  const [items, setItems] = useState<PickerCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [stagedVersion, setStagedVersion] = useState(0);
  const [storage] = useState(() => scopedStorage());
  const [coords, setCoords] = useState<{
    left: number;
    bottom: number;
    width: number;
  }>({ left: 16, bottom: 88, width: 380 });

  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      const label = projectDisplayLabel(p);
      if (label && p.kind === "project") map.set(p.id, label);
    }
    return map;
  }, [projects]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    setStagedVersion((v) => v + 1);
    const bump = () => setStagedVersion((v) => v + 1);
    window.addEventListener(STAGED_DRAFT_CHANGED_EVENT, bump);
    window.addEventListener(STAGED_DRAFT_EXTERNAL_EVENT, bump);
    return () => {
      window.removeEventListener(STAGED_DRAFT_CHANGED_EVENT, bump);
      window.removeEventListener(STAGED_DRAFT_EXTERNAL_EVENT, bump);
    };
  }, [open]);

  const draftCandidates = useMemo<PickerCandidate[]>(() => {
    if (!open) return [];
    void stagedVersion;
    const candidateIds: string[] = [];
    if (currentProjectId) candidateIds.push(currentProjectId);
    for (const p of projects) {
      if (!p.deletedAt && !p.archivedAt && (!p.kind || ["project", "desk"].includes(p.kind))) {
        candidateIds.push(p.id);
      }
    }
    const clean = query.trim().toLowerCase();
    return readStagedDocumentDrafts(storage, candidateIds)
      .filter((d) => {
        if (!clean) return true;
        const owner = projectNames.get(d.targetProjectId) ?? "";
        const title = d.title.trim() || t("library.common.unnamedDraft");
        return (
          title.toLowerCase().includes(clean) ||
          d.markdown.toLowerCase().includes(clean) ||
          owner.toLowerCase().includes(clean) ||
          "草稿".includes(clean) ||
          "暂存草稿".includes(clean) ||
          t("library.common.draft").toLowerCase().includes(clean) ||
          t("library.common.stagedDraft").toLowerCase().includes(clean)
        );
      })
      .map((d) => ({
        id: `staged-draft:${d.scopeProjectId}`,
        title: d.title.trim() || t("library.common.unnamedDraft"),
        kind: "staged-draft",
        projectId: d.targetProjectId,
        versionRef: null,
        excerpt: d.preview || null,
        stagedDraft: {
          draftId: d.draftId,
          scopeProjectId: d.scopeProjectId,
        },
      }));
  }, [open, stagedVersion, storage, currentProjectId, projects, query, projectNames]);

  const allItems = useMemo(
    () => [...draftCandidates, ...items],
    [draftCandidates, items],
  );

  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => (allItems.length === 0 ? 0 : Math.min(prev, allItems.length - 1)));
  }, [open, allItems.length]);

  useEffect(() => {
    if (!open || mode !== "menu") return;
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [open, mode]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = anchorRef.current;
      let zoom = 1;
      for (let node: HTMLElement | null = anchor; node; node = node.parentElement)
        zoom *= Number.parseFloat(getComputedStyle(node).zoom) || 1;
      const vw = window.innerWidth / zoom;
      const vh = window.innerHeight / zoom;
      const width = Math.min(420, Math.max(260, vw - 24));
      if (!anchor) {
        setCoords({ left: 16, bottom: 96, width });
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const left = Math.max(12, Math.min(vw - width - 12, rect.left / zoom));
      const bottom = Math.max(12, vh - rect.top / zoom + 8);
      setCoords({ left, bottom, width });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, anchorRef]);

  const clientRef = useRef(client);
  clientRef.current = client;
  const identityKey = `${client.boot?.centerId ?? ""}:${client.boot?.principalId ?? ""}:${client.boot?.csrfToken ?? ""}`;

  useEffect(() => {
    const currentClient = clientRef.current;
    if (!open) {
      setItems([]);
      setError("");
      setLoading(false);
      return;
    }
    const clean = query.trim();
    const abort = new AbortController();
    setLoading(true);
    setError("");
    const timer = window.setTimeout(
      () => {
        const load = async () => {
          try {
            if (!clean) {
              const page = await currentClient.listContentPage(
                {
                  availability: "available",
                  archived: "exclude",
                  sort: "updated",
                  limit: 12,
                },
                abort.signal,
              );
              if (abort.signal.aborted) return;
              setItems(page.items.map(toCandidate));
              setActiveIndex(0);
              return;
            }
            const [catalogPage, searchPage] = await Promise.all([
              currentClient.listContentPage(
                {
                  query: clean,
                  availability: "available",
                  archived: "exclude",
                  sort: "updated",
                  limit: 12,
                },
                abort.signal,
              ),
              currentClient
                .search(
                  {
                    query: clean,
                    includeTitles: false,
                    archived: "exclude",
                    limit: 10,
                  },
                  abort.signal,
                )
                .catch(() => ({ hits: [] })),
            ]);
            if (abort.signal.aborted) return;
            const byId = new Map<string, PickerCandidate>();
            for (const row of catalogPage.items) {
              byId.set(row.id, toCandidate(row));
            }
            for (const hit of searchPage.hits) {
              if (!byId.has(hit.artifactId) && hit.title) {
                byId.set(hit.artifactId, {
                  id: hit.artifactId,
                  title: hit.title,
                  kind: hit.kind,
                  projectId: hit.projectId,
                  versionRef: String(hit.revision),
                  excerpt: hit.excerpt,
                });
              }
            }
            setItems([...byId.values()].slice(0, 12));
            setActiveIndex(0);
          } catch (e) {
            if (!abort.signal.aborted) {
              setError(
                e instanceof Error
                  ? e.message
                  : t("library.refPicker.searchFailed"),
              );
            }
          } finally {
            if (!abort.signal.aborted) setLoading(false);
          }
        };
        void load();
      },
      clean ? 180 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [open, query, identityKey, client.contentCatalogVersion]);

  useEffect(() => {
    if (!open) return;
    const active = listRef.current?.querySelector<HTMLElement>(
      `[data-ref-idx="${activeIndex}"]`,
    );
    active?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, allItems.length]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onOutside, true);
    return () => document.removeEventListener("pointerdown", onOutside, true);
  }, [open, anchorRef, onClose]);

  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>): boolean {
    if (!open) return false;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return true;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (allItems.length > 0) setActiveIndex((i) => (i + 1) % allItems.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (allItems.length > 0)
        setActiveIndex((i) => (i - 1 + allItems.length) % allItems.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      if (allItems.length > 0) {
        const chosen = allItems[activeIndex] ?? allItems[0];
        if (chosen) {
          event.preventDefault();
          event.stopPropagation();
          onSelect(chosen);
          return true;
        }
      }
      if (event.key === "Enter") {
        event.preventDefault();
        return true;
      }
    }
    return false;
  }

  useImperativeHandle(forwardedRef, () => ({ handleKeyDown }));

  if (!open) return null;

  const portalRoot =
    anchorRef.current?.closest(".app") ??
    (typeof document !== "undefined"
      ? (document.querySelector(".app") ?? document.body)
      : null);
  if (!portalRoot) return null;

  return createPortal(
    <PopoverSurface
      ref={panelRef}
      className="library-ref-picker"
      data-exchange-popover="true"
      role="region"
      aria-label={t("library.refPicker.regionAria")}
      style={{
        position: "fixed",
        left: `${coords.left}px`,
        bottom: `${coords.bottom}px`,
        width: `${coords.width}px`,
      }}
      onPointerDown={(e) => {
        if (mode === "at") e.preventDefault();
      }}
    >
      <div className="library-ref-picker-head">
        <span>
          {mode === "at"
            ? t("library.refPicker.titleAt")
            : t("library.refPicker.regionAria")}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("library.refPicker.closeAria")}
          onClick={onClose}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      </div>
      {mode === "menu" && (
        <div className="library-ref-picker-search">
          <Search size={14} aria-hidden="true" />
          <Input
            ref={searchInputRef}
            aria-label={t("library.refPicker.searchAria")}
            placeholder={t("library.refPicker.searchPlaceholder")}
            value={query}
            onChange={(e) => onQueryChange?.(e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </div>
      )}
      <div
        ref={listRef}
        className="library-ref-picker-list"
        role="listbox"
        aria-label={t("library.refPicker.listAria")}
      >
        {loading && allItems.length === 0 ? (
          <p className="library-ref-picker-status">
            {t("library.refPicker.searching")}
          </p>
        ) : error && allItems.length === 0 ? (
          <p className="library-ref-picker-status" role="alert">
            {error}
          </p>
        ) : allItems.length === 0 ? (
          <p className="library-ref-picker-status">
            {t("library.refPicker.empty")}
          </p>
        ) : (
          allItems.map((item, idx) => {
            const selected = selectedIds.has(item.id);
            const active = idx === activeIndex;
            const isDraft = Boolean(item.stagedDraft);
            const showDraftGroup = idx === 0 && draftCandidates.length > 0;
            const showLibraryGroup =
              idx === draftCandidates.length && draftCandidates.length > 0 && items.length > 0;
            const kind = isDraft
              ? t("library.common.stagedDraft")
              : item.kind === "script"
                ? t("library.common.script")
                : item.kind in kindLabel
                  ? kindLabel[item.kind as keyof typeof kindLabel]
                  : t("library.common.libraryItem");
            const owner = projectNames.get(item.projectId);
            return (
              <div key={item.id}>
                {showDraftGroup && (
                  <div className="library-ref-picker-group">
                    {t("library.common.stagedDraft")}
                  </div>
                )}
                {showLibraryGroup && (
                  <div className="library-ref-picker-group">
                    {t("library.common.libraryItem")}
                  </div>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  role="option"
                  data-ref-idx={idx}
                  aria-selected={active}
                  className={cn(
                    "library-ref-picker-item h-auto min-h-[38px] justify-start whitespace-normal px-2 py-1.5",
                    active && "bg-hover text-ink is-active",
                    selected && "bg-brand-soft is-picked",
                  )}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => onSelect(item)}
                >
                  <span
                    className={`library-ref-picker-icon${isDraft ? " is-draft" : ""}`}
                    aria-hidden="true"
                  >
                    {isDraft ? (
                      <SquarePen size={14} aria-hidden="true" />
                    ) : (
                      <ObjectIcon
                        kind={
                          item.kind in kindLabel
                            ? (item.kind as keyof typeof kindLabel)
                            : "document"
                        }
                      />
                    )}
                  </span>
                  <span className="library-ref-picker-meta">
                    <span className="library-ref-picker-title-row">
                      <span className="library-ref-picker-title">{item.title}</span>
                      {isDraft && (
                        <span className="library-ref-picker-draft-badge">
                          {t("library.common.draft")}
                        </span>
                      )}
                    </span>
                    <span className="library-ref-picker-sub">
                      {owner ? `${owner} · ` : ""}
                      {kind}
                      {item.excerpt ? ` · ${item.excerpt}` : ""}
                    </span>
                  </span>
                  {selected && (
                    <Check size={14} className="shrink-0" aria-hidden="true" />
                  )}
                </Button>
              </div>
            );
          })
        )}
      </div>
    </PopoverSurface>,
    portalRoot,
  );
});
