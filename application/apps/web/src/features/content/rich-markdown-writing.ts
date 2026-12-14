import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export type GhostTextState = {
  pos: number;
  text: string;
} | null;

export const GHOST_TEXT_PLUGIN_KEY = new PluginKey<GhostTextState>(
  "richMarkdownGhostText",
);

/** Inline AI completion preview rendered as a non-editable widget at caret. */
export const GhostTextExtension = Extension.create({
  name: "richMarkdownGhostText",
  addProseMirrorPlugins() {
    return [
      new Plugin<GhostTextState>({
        key: GHOST_TEXT_PLUGIN_KEY,
        state: {
          init: () => null,
          apply(tr, prev) {
            const next = tr.getMeta(GHOST_TEXT_PLUGIN_KEY) as
              | GhostTextState
              | undefined;
            if (next !== undefined) {
              if (!next || !next.text) return null;
              const pos = Math.max(0, Math.min(tr.doc.content.size, next.pos));
              return { pos, text: next.text };
            }
            if (tr.docChanged && prev) {
              const mapped = tr.mapping.map(prev.pos, 1);
              return {
                pos: Math.max(0, Math.min(tr.doc.content.size, mapped)),
                text: prev.text,
              };
            }
            return prev;
          },
        },
        props: {
          decorations(state) {
            const ghost = GHOST_TEXT_PLUGIN_KEY.getState(state);
            if (!ghost || !ghost.text) return DecorationSet.empty;
            const pos = Math.max(0, Math.min(state.doc.content.size, ghost.pos));
            const widget = Decoration.widget(
              pos,
              () => {
                const span = document.createElement("span");
                span.className = "rich-ghost-text";
                span.dataset.ghostText = "true";
                span.contentEditable = "false";
                span.setAttribute("aria-hidden", "true");
                span.textContent = ghost.text;
                return span;
              },
              { side: 1, key: `ghost:${pos}:${ghost.text}` },
            );
            return DecorationSet.create(state.doc, [widget]);
          },
        },
      }),
    ];
  },
});

export type PlainTextSegment = {
  pmFrom: number;
  pmTo: number;
  plainStart: number;
  plainEnd: number;
  isLeaf?: boolean;
};

export type ProseMirrorPlainMap = {
  plainText: string;
  segments: PlainTextSegment[];
};

/** Extract plain-text projection and bidirectional UTF-16 offset map from a ProseMirror document. */
export function extractProseMirrorPlainMap(
  doc: ProseMirrorNode,
): ProseMirrorPlainMap {
  const segments: PlainTextSegment[] = [];
  let plainText = "";
  let blockIndex = 0;

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (blockIndex > 0) plainText += "\n";
    blockIndex += 1;

    const blockContentStart = pos + 1;
    let offset = blockContentStart;
    if (node.childCount === 0) {
      const caret = plainText.length;
      segments.push({
        pmFrom: blockContentStart,
        pmTo: blockContentStart,
        plainStart: caret,
        plainEnd: caret,
      });
      return false;
    }

    node.forEach((child, childOffset) => {
      const childFrom = blockContentStart + childOffset;
      const childTo = childFrom + child.nodeSize;
      offset = childTo;
      if (child.isText) {
        const text = child.text ?? "";
        const plainStart = plainText.length;
        plainText += text;
        segments.push({
          pmFrom: childFrom,
          pmTo: childFrom + text.length,
          plainStart,
          plainEnd: plainStart + text.length,
        });
      } else if (child.type.name === "hardBreak") {
        const plainStart = plainText.length;
        plainText += "\n";
        segments.push({
          pmFrom: childFrom,
          pmTo: childTo,
          plainStart,
          plainEnd: plainStart + 1,
          isLeaf: true,
        });
      } else if (child.isLeaf) {
        const caret = plainText.length;
        segments.push({
          pmFrom: childFrom,
          pmTo: childTo,
          plainStart: caret,
          plainEnd: caret,
          isLeaf: true,
        });
      }
    });
    void offset;
    return false;
  });

  return { plainText, segments };
}

/** Convert a ProseMirror position to its plain-text UTF-16 offset. */
export function pmPosToPlainOffset(
  map: ProseMirrorPlainMap,
  pmPos: number,
): number {
  const { segments, plainText } = map;
  if (!segments.length) return 0;
  for (const seg of segments) {
    if (pmPos < seg.pmFrom) return seg.plainStart;
    if (pmPos <= seg.pmTo) {
      if (seg.pmFrom === seg.pmTo || seg.isLeaf) {
        return pmPos <= seg.pmFrom ? seg.plainStart : seg.plainEnd;
      }
      return seg.plainStart + (pmPos - seg.pmFrom);
    }
  }
  return plainText.length;
}

function plainOffsetToPmPos(
  map: ProseMirrorPlainMap,
  plainOffset: number,
  side: 1 | -1,
): number {
  const { segments, plainText } = map;
  if (!segments.length) return 0;
  const clamped = Math.max(0, Math.min(plainText.length, plainOffset));

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (clamped < seg.plainStart) {
      if (i === 0) return seg.pmFrom;
      const prev = segments[i - 1]!;
      return side < 0 ? prev.pmTo : seg.pmFrom;
    }
    if (clamped <= seg.plainEnd) {
      if (seg.pmFrom === seg.pmTo || seg.isLeaf) {
        return clamped <= seg.plainStart ? seg.pmFrom : seg.pmTo;
      }
      return seg.pmFrom + (clamped - seg.plainStart);
    }
  }
  return segments[segments.length - 1]!.pmTo;
}

/** Convert a plain-text [start, end] range back to a ProseMirror selection range. */
export function plainRangeToPmRange(
  map: ProseMirrorPlainMap,
  plainStart: number,
  plainEnd: number,
): { from: number; to: number } {
  const from = plainOffsetToPmPos(map, plainStart, 1);
  const to = plainOffsetToPmPos(map, Math.max(plainStart, plainEnd), -1);
  return { from, to: Math.max(from, to) };
}

/** Find a quoted string in ProseMirror doc near an approximate plain-text offset. */
export function findQuotePmRange(
  doc: ProseMirrorNode,
  quote: string,
  approxPlainOffset: number,
): { from: number; to: number } | null {
  if (!quote) return null;
  const map = extractProseMirrorPlainMap(doc);
  const { plainText } = map;
  if (
    approxPlainOffset >= 0 &&
    plainText.slice(approxPlainOffset, approxPlainOffset + quote.length) ===
      quote
  ) {
    return plainRangeToPmRange(
      map,
      approxPlainOffset,
      approxPlainOffset + quote.length,
    );
  }
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  let cursor = 0;
  while (cursor <= plainText.length) {
    const found = plainText.indexOf(quote, cursor);
    if (found < 0) break;
    const distance = Math.abs(found - Math.max(0, approxPlainOffset));
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = found;
      if (distance === 0) break;
    }
    cursor = found + 1;
  }
  if (bestIndex < 0) return null;
  return plainRangeToPmRange(map, bestIndex, bestIndex + quote.length);
}
