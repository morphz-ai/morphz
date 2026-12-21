import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type {
  LocalDocumentMark,
  LocalMarkColor,
} from "../../../../../packages/core/src/local-documents.js";
import { localMarkToReadingMark } from "../../../../../packages/core/src/local-documents.js";
import type { ReadingMark } from "../../../../../packages/core/src/reader.js";
import {
  relocateQuoteInText,
  type RelocationStatus,
} from "../../text-quote-relocate.js";
import type { LocalDocumentsClient } from "./local-documents-client.js";

type CssHighlightInstance = { priority?: number };
type HighlightConstructor = new (...ranges: Range[]) => CssHighlightInstance;
type CssHighlightsRegistry = Map<string, CssHighlightInstance>;

function getCssHighlightRuntime(): {
  registry: CssHighlightsRegistry;
  Ctor: HighlightConstructor;
} | null {
  if (typeof CSS === "undefined" || typeof window === "undefined") return null;
  const registry = (CSS as unknown as { highlights?: CssHighlightsRegistry })
    .highlights;
  const Ctor = (window as unknown as { Highlight?: HighlightConstructor })
    .Highlight;
  if (!registry || !Ctor) return null;
  return { registry, Ctor };
}

const SKIP_SELECTOR =
  ".markdown-code-header, .markdown-code-footer, .markdown-code-collapsed-bar, button, [hidden]";

function collectDomText(root: HTMLElement): {
  joined: string;
  segments: Array<{ node: Text; start: number; end: number }>;
} {
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element;
          if (el !== root && el.matches(SKIP_SELECTOR)) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let joined = "";
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    const text = node.textContent ?? "";
    if (text.length > 0) {
      const start = joined.length;
      joined += text;
      segments.push({ node, start, end: joined.length });
    }
    current = walker.nextNode();
  }
  return { joined, segments };
}

function buildRange(
  segments: Array<{ node: Text; start: number; end: number }>,
  rawStart: number,
  rawEnd: number,
): Range | null {
  if (rawEnd <= rawStart) return null;
  const startSeg = segments.find((s) => rawStart >= s.start && rawStart < s.end);
  const endSeg = segments.find((s) => rawEnd > s.start && rawEnd <= s.end);
  if (!startSeg || !endSeg) return null;
  const range = new Range();
  range.setStart(startSeg.node, rawStart - startSeg.start);
  range.setEnd(endSeg.node, rawEnd - endSeg.start);
  return range;
}

export type LocalMarkWithStatus = {
  mark: LocalDocumentMark;
  readingMark: ReadingMark;
  status: RelocationStatus;
};

export function useLocalDocumentMarks({
  client,
  localDocId,
  bodyText,
  baseSha256,
  rootRef,
  enabled,
  onMarksChanged,
}: {
  client: LocalDocumentsClient;
  localDocId: string;
  bodyText: string;
  baseSha256: string | null;
  rootRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  onMarksChanged?: (countDelta: number) => void;
}) {
  const [marks, setMarks] = useState<LocalDocumentMark[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<{ createdAt: string; id: string } | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [undoMark, setUndoMark] = useState<{
    id: string;
    revision: number;
    quote: string;
  } | null>(null);
  const [domStatusById, setDomStatusById] = useState<Map<string, RelocationStatus>>(
    () => new Map(),
  );
  const renderedRangesRef = useRef<Array<{ markId: string; range: Range }>>([]);

  const refresh = useCallback(async () => {
    if (!localDocId) return;
    setLoading(true);
    setError("");
    try {
      const page = await client.listMarks({
        localDocId,
        includeDeleted: false,
        limit: 100,
      });
      setMarks(page.marks);
      setHasMore(page.hasMore);
      setCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : "");
    } finally {
      setLoading(false);
    }
  }, [client, localDocId]);

  const loadMore = useCallback(async () => {
    if (!localDocId || !hasMore || !cursor || loading) return;
    setLoading(true);
    try {
      const page = await client.listMarks({
        localDocId,
        includeDeleted: false,
        cursor,
        limit: 100,
      });
      setMarks((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...page.marks.filter((m) => !seen.has(m.id))];
      });
      setHasMore(page.hasMore);
      setCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : "");
    } finally {
      setLoading(false);
    }
  }, [client, cursor, hasMore, loading, localDocId]);

  useEffect(() => {
    if (!localDocId) {
      setMarks([]);
      setHasMore(false);
      setCursor(null);
      setDomStatusById(new Map());
      return;
    }
    void refresh();
  }, [localDocId, refresh]);

  // Fallback status when DOM highlighting isn't mounted (e.g. HTML preview / detached).
  const fallbackStatusById = useMemo(() => {
    const map = new Map<string, RelocationStatus>();
    for (const mark of marks) {
      if (!bodyText) {
        map.set(mark.id, "orphaned");
        continue;
      }
      const res = relocateQuoteInText(bodyText, {
        quote: mark.quote,
        start: mark.anchorStart,
        end: mark.anchorEnd,
        prefix: mark.anchorPrefix,
        suffix: mark.anchorSuffix,
      });
      map.set(mark.id, res.status);
    }
    return map;
  }, [marks, bodyText]);

  // Sync CSS Custom Highlight API ranges without mutating React DOM and
  // derive true relocation status against rendered DOM text (so Markdown
  // formatting tokens never trigger false "orphaned" states).
  useEffect(() => {
    const runtime = getCssHighlightRuntime();
    const keys = [
      "morphz-doc-mark-yellow",
      "morphz-doc-mark-green",
      "morphz-doc-mark-blue",
      "morphz-doc-mark-pink",
      "morphz-doc-mark-note-yellow",
      "morphz-doc-mark-note-green",
      "morphz-doc-mark-note-blue",
      "morphz-doc-mark-note-pink",
    ] as const;
    const clearAll = () => {
      renderedRangesRef.current = [];
      if (!runtime) return;
      for (const k of keys) runtime.registry.delete(k);
    };

    const sync = () => {
      clearAll();
      if (!enabled || !rootRef.current || marks.length === 0) {
        setDomStatusById((prev) => (prev.size === 0 ? prev : new Map()));
        return;
      }
      const { joined, segments } = collectDomText(rootRef.current);
      if (!joined) return;
      const grouped: Record<LocalMarkColor, Range[]> = {
        yellow: [],
        green: [],
        blue: [],
        pink: [],
      };
      const groupedNotes: Record<LocalMarkColor, Range[]> = {
        yellow: [],
        green: [],
        blue: [],
        pink: [],
      };
      const rendered: Array<{ markId: string; range: Range }> = [];
      const nextStatus = new Map<string, RelocationStatus>();
      for (const mark of marks) {
        const res = relocateQuoteInText(joined, {
          quote: mark.quote,
          start: mark.anchorStart,
          end: mark.anchorEnd,
          prefix: mark.anchorPrefix,
          suffix: mark.anchorSuffix,
        });
        nextStatus.set(mark.id, res.status);
        if (res.status === "orphaned") continue;
        const range = buildRange(segments, res.start, res.end);
        if (!range) {
          nextStatus.set(mark.id, "orphaned");
          continue;
        }
        rendered.push({ markId: mark.id, range });
        grouped[mark.color].push(range);
        if (mark.note.trim()) groupedNotes[mark.color].push(range);
      }
      renderedRangesRef.current = rendered;
      setDomStatusById((prev) => {
        if (prev.size === nextStatus.size) {
          let same = true;
          for (const [k, v] of nextStatus.entries()) {
            if (prev.get(k) !== v) {
              same = false;
              break;
            }
          }
          if (same) return prev;
        }
        return nextStatus;
      });
      if (!runtime) return;
      for (const color of ["yellow", "green", "blue", "pink"] as const) {
        if (grouped[color].length) {
          const hl = new runtime.Ctor(...grouped[color]);
          hl.priority = 1;
          runtime.registry.set(`morphz-doc-mark-${color}`, hl);
        }
        if (groupedNotes[color].length) {
          const hl = new runtime.Ctor(...groupedNotes[color]);
          hl.priority = 2;
          runtime.registry.set(`morphz-doc-mark-note-${color}`, hl);
        }
      }
    };

    sync();
    if (!enabled || !rootRef.current) return clearAll;
    const observer = new MutationObserver(sync);
    observer.observe(rootRef.current, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      clearAll();
    };
  }, [enabled, marks, rootRef, bodyText]);

  const marksWithStatus = useMemo<LocalMarkWithStatus[]>(
    () =>
      marks.map((mark) => ({
        mark,
        readingMark: localMarkToReadingMark(mark),
        status:
          enabled && domStatusById.size > 0
            ? (domStatusById.get(mark.id) ?? "orphaned")
            : (fallbackStatusById.get(mark.id) ?? "orphaned"),
      })),
    [domStatusById, enabled, fallbackStatusById, marks],
  );

  const scrollToMark = useCallback((markId: string) => {
    const found = renderedRangesRef.current.find((e) => e.markId === markId);
    if (!found) return false;
    const el =
      found.range.startContainer instanceof Element
        ? found.range.startContainer
        : found.range.startContainer.parentElement;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      return true;
    }
    return false;
  }, []);

  const addMark = useCallback(
    async (
      quote: string,
      color: LocalMarkColor,
      note: string,
      anchor?: {
        start?: number;
        end?: number;
        prefix?: string;
        suffix?: string;
        page?: number | null;
      },
    ): Promise<ReadingMark | null> => {
      setBusy(true);
      setError("");
      try {
        let start = anchor?.start ?? -1;
        let end = anchor?.end ?? -1;
        if (start < 0 && rootRef.current) {
          const { joined } = collectDomText(rootRef.current);
          const idx = joined.indexOf(quote);
          if (idx >= 0) {
            start = idx;
            end = idx + quote.length;
          }
        }
        if (start < 0 && bodyText) {
          const idx = bodyText.indexOf(quote);
          if (idx >= 0) {
            start = idx;
            end = idx + quote.length;
          }
        }
        if (start < 0) start = 0;
        if (end < start) end = start + quote.length;
        const prefix =
          anchor?.prefix ??
          (bodyText ? bodyText.slice(Math.max(0, start - 60), start) : "");
        const suffix =
          anchor?.suffix ??
          (bodyText ? bodyText.slice(end, end + 60) : "");
        const created = await client.addMark({
          localDocId,
          color,
          quote,
          note,
          anchorStart: start,
          anchorEnd: end,
          anchorPrefix: prefix.slice(0, 80),
          anchorSuffix: suffix.slice(0, 80),
          anchorPage: anchor?.page ?? null,
          baseSha256,
        });
        setMarks((prev) => [created, ...prev]);
        onMarksChanged?.(1);
        return localMarkToReadingMark(created);
      } catch (err) {
        setError(err instanceof Error ? err.message : "");
        return null;
      } finally {
        setBusy(false);
      }
    },
    [baseSha256, bodyText, client, localDocId, onMarksChanged, rootRef],
  );

  const updateMark = useCallback(
    async (mark: ReadingMark, color: LocalMarkColor, note: string) => {
      setBusy(true);
      setError("");
      try {
        const updated = await client.updateMark({
          markId: mark.id,
          color,
          note,
        });
        setMarks((prev) =>
          prev.map((m) => (m.id === updated.id ? updated : m)),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "");
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const removeMark = useCallback(
    async (mark: ReadingMark) => {
      setBusy(true);
      setError("");
      try {
        const deleted = await client.deleteMark(mark.id);
        setMarks((prev) => prev.filter((m) => m.id !== deleted.id));
        onMarksChanged?.(-1);
        setUndoMark({
          id: deleted.id,
          revision: deleted.revision,
          quote: deleted.quote,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : "");
      } finally {
        setBusy(false);
      }
    },
    [client, onMarksChanged],
  );

  const restoreUndo = useCallback(async () => {
    if (!undoMark) return;
    setBusy(true);
    setError("");
    try {
      const restored = await client.restoreMark(undoMark.id);
      setMarks((prev) => [restored, ...prev]);
      onMarksChanged?.(1);
      setUndoMark(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "");
    } finally {
      setBusy(false);
    }
  }, [client, onMarksChanged, undoMark]);

  const activeMarks = useMemo(
    () =>
      marksWithStatus
        .filter((item) => item.status !== "orphaned")
        .map((item) => item.readingMark),
    [marksWithStatus],
  );
  const orphanedMarks = useMemo(
    () => marksWithStatus.filter((item) => item.status === "orphaned"),
    [marksWithStatus],
  );
  const fuzzyCount = useMemo(
    () => marksWithStatus.filter((item) => item.status === "fuzzy").length,
    [marksWithStatus],
  );

  return {
    marks,
    marksWithStatus,
    activeMarks,
    orphanedMarks,
    fuzzyCount,
    hasMore,
    loading,
    busy,
    error,
    undoMark,
    refresh,
    loadMore,
    addMark,
    updateMark,
    removeMark,
    restoreUndo,
    scrollToMark,
  };
}
