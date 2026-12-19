import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { ReadingMark } from "../../../../../packages/core/src/reader.js";
import type { WorkspaceClient } from "../../client.js";
import type { QuoteSelection } from "../../text-quote-dom.js";
import {
  WORKSPACE_ACTION_TOAST_DURATION_MS,
} from "../../WorkspaceNotice.js";
import {
  documentMarksCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "../../cache/workspace-caches.js";
import { t } from "../../i18n/index.js";

export type MarkColor = ReadingMark["color"];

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
const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "PRE",
  "TR",
  "HR",
  "SECTION",
  "ARTICLE",
]);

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
  let prevBlock: Element | null = null;
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    const text = node.textContent ?? "";
    if (text.length > 0) {
      let block: Element | null = node.parentElement;
      while (block && block !== root && !BLOCK_TAGS.has(block.tagName)) {
        block = block.parentElement;
      }
      if (
        prevBlock &&
        block &&
        block !== prevBlock &&
        joined.length > 0 &&
        !joined.endsWith("\n") &&
        !text.startsWith("\n")
      ) {
        joined += "\n";
      }
      prevBlock = block;
      const start = joined.length;
      joined += text;
      segments.push({ node, start, end: joined.length });
    }
    current = walker.nextNode();
  }
  return { joined, segments };
}

function buildRangeFromRawOffsets(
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

function normalizeWithMap(input: string): {
  norm: string;
  toRawStart: number[];
  toRawEnd: number[];
} {
  let norm = "";
  const toRawStart: number[] = [];
  const toRawEnd: number[] = [];
  let inSpace = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (/\s/u.test(ch)) {
      if (norm.length > 0 && !inSpace) {
        norm += " ";
        toRawStart.push(i);
        toRawEnd.push(i + 1);
        inSpace = true;
      } else if (inSpace && toRawEnd.length > 0) {
        toRawEnd[toRawEnd.length - 1] = i + 1;
      }
    } else {
      inSpace = false;
      norm += ch;
      toRawStart.push(i);
      toRawEnd.push(i + 1);
    }
  }
  if (norm.endsWith(" ")) {
    norm = norm.slice(0, -1);
    toRawStart.pop();
    toRawEnd.pop();
  }
  return { norm, toRawStart, toRawEnd };
}

/** Collect visible DOM text nodes and map quote substrings to DOM Range objects. */
function findDomQuoteRanges(
  root: HTMLElement,
  quote: string,
  hintRatio?: number,
): Range[] {
  if (!quote) return [];
  const { joined, segments } = collectDomText(root);
  if (!joined) return [];

  const exactMatches: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor <= joined.length - quote.length) {
    const idx = joined.indexOf(quote, cursor);
    if (idx < 0) break;
    exactMatches.push({ start: idx, end: idx + quote.length });
    cursor = idx + Math.max(1, quote.length);
  }
  if (exactMatches.length === 1) {
    const r = buildRangeFromRawOffsets(
      segments,
      exactMatches[0]!.start,
      exactMatches[0]!.end,
    );
    return r ? [r] : [];
  }
  if (exactMatches.length > 1) {
    const picked =
      hintRatio !== undefined
        ? exactMatches.reduce((best, cur) => {
            const bestDist = Math.abs(best.start / joined.length - hintRatio);
            const curDist = Math.abs(cur.start / joined.length - hintRatio);
            return curDist < bestDist ? cur : best;
          })
        : exactMatches[0]!;
    const r = buildRangeFromRawOffsets(segments, picked.start, picked.end);
    return r ? [r] : [];
  }

  // Normalized whitespace fallback (handles block newlines vs spaces)
  const cleanQuote = quote.trim().replace(/\s+/gu, " ");
  if (!cleanQuote) return [];
  const { norm, toRawStart, toRawEnd } = normalizeWithMap(joined);
  const normMatches: Array<{ start: number; end: number }> = [];
  cursor = 0;
  while (cursor <= norm.length - cleanQuote.length) {
    const idx = norm.indexOf(cleanQuote, cursor);
    if (idx < 0) break;
    const rawStart = toRawStart[idx];
    const rawEnd = toRawEnd[idx + cleanQuote.length - 1];
    if (rawStart !== undefined && rawEnd !== undefined) {
      normMatches.push({ start: rawStart, end: rawEnd });
    }
    cursor = idx + Math.max(1, cleanQuote.length);
  }
  if (!normMatches.length) return [];
  const picked =
    normMatches.length > 1 && hintRatio !== undefined
      ? normMatches.reduce((best, cur) => {
          const bestDist = Math.abs(best.start / joined.length - hintRatio);
          const curDist = Math.abs(cur.start / joined.length - hintRatio);
          return curDist < bestDist ? cur : best;
        })
      : normMatches[0]!;
  const range = buildRangeFromRawOffsets(segments, picked.start, picked.end);
  return range ? [range] : [];
}

function scoreContextMatch(
  sectionText: string,
  start: number,
  end: number,
  prefix: string,
  suffix: string,
): number {
  let score = 0;
  const cleanPrefix = prefix.trim().replace(/\s+/gu, " ");
  const cleanSuffix = suffix.trim().replace(/\s+/gu, " ");
  if (cleanPrefix) {
    const actualPrefix = sectionText
      .slice(Math.max(0, start - 120), start)
      .replace(/\s+/gu, " ");
    const tail = cleanPrefix.slice(-Math.min(cleanPrefix.length, 24));
    if (actualPrefix.endsWith(tail)) score += 4;
    else if (tail.length >= 4 && actualPrefix.includes(tail)) score += 2;
  }
  if (cleanSuffix) {
    const actualSuffix = sectionText
      .slice(end, Math.min(sectionText.length, end + 120))
      .replace(/\s+/gu, " ");
    const head = cleanSuffix.slice(0, Math.min(cleanSuffix.length, 24));
    if (actualSuffix.startsWith(head)) score += 4;
    else if (head.length >= 4 && actualSuffix.includes(head)) score += 2;
  }
  return score;
}

function locateQuoteInSectionText(
  sectionText: string,
  selection: string,
  quoteSelection?: QuoteSelection | null,
): { start: number; end: number; quote: string } | null {
  const clean = selection.trim();
  if (!clean) return null;
  const prefix = quoteSelection?.quote.anchor?.prefix ?? "";
  const suffix = quoteSelection?.quote.anchor?.suffix ?? "";

  const directHits: Array<{ start: number; end: number; quote: string }> = [];
  let cursor = 0;
  while (cursor <= sectionText.length - clean.length) {
    const idx = sectionText.indexOf(clean, cursor);
    if (idx < 0) break;
    directHits.push({
      start: idx,
      end: idx + clean.length,
      quote: clean,
    });
    cursor = idx + Math.max(1, clean.length);
  }
  if (directHits.length === 1) return directHits[0]!;
  if (directHits.length > 1) {
    if (!prefix && !suffix) return directHits[0]!;
    return directHits.reduce((best, cur) =>
      scoreContextMatch(sectionText, cur.start, cur.end, prefix, suffix) >
      scoreContextMatch(sectionText, best.start, best.end, prefix, suffix)
        ? cur
        : best,
    );
  }

  // Fallback when DOM paragraph breaks differ from Markdown section text whitespace.
  const tokens = clean.split(/\s+/u).filter(Boolean);
  if (tokens.length >= 2) {
    const tokenHits: Array<{ start: number; end: number; quote: string }> = [];
    let searchFrom = 0;
    while (searchFrom < sectionText.length) {
      const firstIdx = sectionText.indexOf(tokens[0]!, searchFrom);
      if (firstIdx < 0) break;
      let pos = firstIdx + tokens[0]!.length;
      let ok = true;
      for (let i = 1; i < tokens.length; i++) {
        const nextIdx = sectionText.indexOf(tokens[i]!, pos);
        if (nextIdx < 0 || nextIdx - pos > 24) {
          ok = false;
          break;
        }
        pos = nextIdx + tokens[i]!.length;
      }
      if (ok) {
        const quote = sectionText.slice(firstIdx, pos);
        if (quote && quote.length <= 8000) {
          tokenHits.push({ start: firstIdx, end: pos, quote });
        }
      }
      searchFrom = firstIdx + Math.max(1, tokens[0]!.length);
    }
    if (tokenHits.length === 1) return tokenHits[0]!;
    if (tokenHits.length > 1) {
      if (!prefix && !suffix) return tokenHits[0]!;
      return tokenHits.reduce((best, cur) =>
        scoreContextMatch(sectionText, cur.start, cur.end, prefix, suffix) >
        scoreContextMatch(sectionText, best.start, best.end, prefix, suffix)
          ? cur
          : best,
      );
    }
  }
  return null;
}

export function useDocumentMarks({
  artifactId,
  revision,
  enabled,
  markdown,
  rootRef,
  client,
  onChanged,
}: {
  artifactId: string;
  revision: number;
  enabled: boolean;
  markdown?: string;
  rootRef: RefObject<HTMLElement | null>;
  client: WorkspaceClient;
  onChanged?: () => void;
}) {
  const [marks, setMarks] = useState<ReadingMark[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [undoMark, setUndoMark] = useState<{
    id: string;
    revision: number;
    quote: string;
  } | null>(null);
  const renderedRef = useRef<Array<{ mark: ReadingMark; range: Range }>>([]);
  const clientRef = useRef(client);
  clientRef.current = client;
  const marksScope = workspaceCacheScope(client);
  const readerRevision =
    client.domainChangeRevisions?.reader ?? client.workspaceChangeRevision;
  const marksCacheKey = marksScope
    ? `${marksScope}:${artifactId}:${revision}`
    : "";

  useEffect(() => {
    const currentClient = clientRef.current;
    if (!enabled || typeof currentClient.readingMarks !== "function") {
      setMarks([]);
      setError("");
      setLoading(false);
      return;
    }
    if (marksScope) {
      syncWorkspaceCacheScope(marksScope);
    }
    const cached = marksCacheKey
      ? documentMarksCache.get(marksCacheKey)
      : undefined;
    if (cached) {
      setMarks(cached.marks);
      if (cached.readerRevision === readerRevision) {
        setError("");
        setLoading(false);
        return;
      }
    }
    const abort = new AbortController();
    setLoading(!cached);
    setError("");
    void currentClient
      .readingMarks(
        { artifactId, revision, deleted: false, limit: 50 },
        abort.signal,
      )
      .then((page) => {
        if (!abort.signal.aborted) {
          setMarks(page.marks);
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
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) {
          if (!cached) setMarks([]);
          setError(e instanceof Error ? e.message : t("library.marks.loadFailed"));
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [artifactId, revision, enabled, marksScope, marksCacheKey, readerRevision]);

  // Synchronize CSS Custom Highlight API ranges without mutating React DOM.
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
      renderedRef.current = [];
      if (!runtime) return;
      for (const k of keys) runtime.registry.delete(k);
    };

    const syncHighlights = () => {
      clearAll();
      if (!enabled || !rootRef.current || marks.length === 0) return;
      const root = rootRef.current;
      const mdLen = markdown?.length ?? 0;
      const rendered: Array<{ mark: ReadingMark; range: Range }> = [];
      const grouped: Record<MarkColor, Range[]> = {
        yellow: [],
        green: [],
        blue: [],
        pink: [],
      };
      const groupedNotes: Record<MarkColor, Range[]> = {
        yellow: [],
        green: [],
        blue: [],
        pink: [],
      };
      for (const mark of marks) {
        const hintRatio =
          mdLen > 0 && Number.isFinite(mark.location.start)
            ? Math.min(1, Math.max(0, mark.location.start / mdLen))
            : undefined;
        const ranges = findDomQuoteRanges(root, mark.quote, hintRatio);
        for (const r of ranges) {
          rendered.push({ mark, range: r });
          grouped[mark.color]?.push(r);
          if (mark.note.trim()) {
            groupedNotes[mark.color]?.push(r);
          }
        }
      }
      renderedRef.current = rendered;
      if (!runtime) return;
      for (const color of ["yellow", "green", "blue", "pink"] as const) {
        const ranges = grouped[color];
        if (ranges && ranges.length > 0) {
          const hl = new runtime.Ctor(...ranges);
          hl.priority = 1;
          runtime.registry.set(`morphz-doc-mark-${color}`, hl);
        }
        const noteRanges = groupedNotes[color];
        if (noteRanges && noteRanges.length > 0) {
          const noteHl = new runtime.Ctor(...noteRanges);
          noteHl.priority = 2;
          runtime.registry.set(`morphz-doc-mark-note-${color}`, noteHl);
        }
      }
    };

    syncHighlights();
    if (!enabled || !rootRef.current) return clearAll;
    const observer = new MutationObserver(() => {
      syncHighlights();
    });
    observer.observe(rootRef.current, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      clearAll();
    };
  }, [enabled, marks, markdown, rootRef]);

  useEffect(() => {
    if (!undoMark) return;
    const timer = window.setTimeout(
      () => setUndoMark(null),
      WORKSPACE_ACTION_TOAST_DURATION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [undoMark]);

  const marksAtPoint = useCallback((x: number, y: number): ReadingMark[] => {
    const matched: Array<{ mark: ReadingMark; spanLen: number }> = [];
    for (const entry of renderedRef.current) {
      const rects = entry.range.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const rect = rects.item(i);
        if (!rect || rect.width === 0 || rect.height === 0) continue;
        if (
          x >= rect.left &&
          x <= rect.right &&
          y >= rect.top &&
          y <= rect.bottom
        ) {
          matched.push({
            mark: entry.mark,
            spanLen: entry.mark.quote.length,
          });
          break;
        }
      }
    }
    matched.sort((a, b) => a.spanLen - b.spanLen);
    return matched.map((item) => item.mark);
  }, []);

  const scrollToMark = useCallback((markId: string): boolean => {
    const found = renderedRef.current.find((entry) => entry.mark.id === markId);
    if (!found) return false;
    const rect = found.range.getBoundingClientRect();
    const el =
      found.range.startContainer instanceof Element
        ? found.range.startContainer
        : found.range.startContainer.parentElement;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      return rect.width > 0 || rect.height > 0 || true;
    }
    return false;
  }, []);

  async function refreshMarks() {
    const currentClient = clientRef.current;
    const page = await currentClient.readingMarks({
      artifactId,
      revision,
      deleted: false,
      limit: 50,
    });
    setMarks(page.marks);
    const scope = workspaceCacheScope(currentClient);
    if (scope) {
      syncWorkspaceCacheScope(scope);
      documentMarksCache.set(`${scope}:${artifactId}:${revision}`, {
        readerRevision:
          currentClient.domainChangeRevisions?.reader ??
          currentClient.workspaceChangeRevision,
        marks: page.marks,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      });
    }
    return page;
  }

  async function addMark(
    selection: string,
    color: MarkColor = "yellow",
    note = "",
    quoteSelection?: QuoteSelection | null,
  ): Promise<ReadingMark | null> {
    setBusy(true);
    setError("");
    try {
      const sections = await client.readingContents(artifactId, revision);
      let matched: {
        sourceId: string;
        sectionId: string;
        start: number;
        end: number;
        quote: string;
      } | null = null;
      for (const sec of sections) {
        const detail = await client.readReading(artifactId, revision, sec.id);
        const found = locateQuoteInSectionText(
          detail.text,
          selection,
          quoteSelection,
        );
        if (found) {
          matched = {
            sourceId: detail.sourceId,
            sectionId: detail.id,
            ...found,
          };
          break;
        }
      }
      if (!matched) {
        throw new Error(t("library.marks.quoteNotFound"));
      }
      const cleanNote = note.trim();
      const receipt = await client.readerCommand(artifactId, revision, {
        action: "mark-add",
        artifactId,
        artifactRevision: revision,
        location: {
          sourceId: matched.sourceId,
          sectionId: matched.sectionId,
          start: matched.start,
          end: matched.end,
        },
        quote: matched.quote,
        kind: cleanNote ? "note" : "highlight",
        color,
        note: cleanNote,
      });
      const page = await refreshMarks();
      onChanged?.();
      const created = page.marks.find((m) => m.id === receipt.id) ?? null;
      return created;
    } catch (e) {
      const msg = e instanceof Error ? e.message : t("library.marks.saveFailed");
      setError(msg);
      throw new Error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function updateMark(mark: ReadingMark, color: MarkColor, note: string) {
    setBusy(true);
    setError("");
    try {
      await client.readerCommand(artifactId, revision, {
        action: "mark-update",
        markId: mark.id,
        expectedRevision: mark.revision,
        color,
        note,
      });
      await refreshMarks();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("library.marks.updateFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function removeMark(mark: ReadingMark) {
    setBusy(true);
    setError("");
    try {
      const receipt = await client.readerCommand(artifactId, revision, {
        action: "mark-remove",
        markId: mark.id,
        expectedRevision: mark.revision,
      });
      setUndoMark({
        id: mark.id,
        revision: receipt.revision,
        quote: mark.quote,
      });
      await refreshMarks();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("library.marks.removeFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function restoreRemovedMark() {
    if (!undoMark) return;
    setBusy(true);
    setError("");
    try {
      await client.readerCommand(artifactId, revision, {
        action: "mark-restore",
        markId: undoMark.id,
        expectedRevision: undoMark.revision,
      });
      setUndoMark(null);
      await refreshMarks();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("library.marks.restoreFailed"));
    } finally {
      setBusy(false);
    }
  }

  return {
    marks,
    loading,
    busy,
    error,
    undoMark,
    marksAtPoint,
    scrollToMark,
    addMark,
    updateMark,
    removeMark,
    restoreRemovedMark,
  };
}
