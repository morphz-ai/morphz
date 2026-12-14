export type LibraryRefItem = {
  id: string;
  title: string;
  kind: string;
  projectId: string;
  versionRef: string | null;
  stagedDraft?: {
    draftId: string;
    scopeProjectId: string;
  };
};

export type AtLibraryTrigger = {
  start: number;
  end: number;
  query: string;
};

const AT_TRIGGER_RE = /(^|\s)@([^\s@]{0,60})$/;
const LEADING_REF_LINE_RE =
  /^\[引用资料：《([^》\r\n]{1,180})》 \((content_[a-f0-9]{40})\)\]\r?\n?/;
const LEADING_DRAFT_REF_LINE_RE =
  /^\[引用草稿：《([^》\r\n]{1,180})》 \(draft:([A-Za-z0-9_-]{1,120})\)\]\r?\n?/;

/** Detect whether the caret sits right after a leading or whitespace-delimited `@query`. */
export function detectAtLibraryTrigger(
  text: string,
  caret: number,
): AtLibraryTrigger | null {
  if (caret < 1 || caret > text.length) return null;
  const prefix = text.slice(0, caret);
  const match = AT_TRIGGER_RE.exec(prefix);
  if (!match) return null;
  const lead = match[1] ?? "";
  const query = match[2] ?? "";
  const start = prefix.length - query.length - 1;
  if (start < 0 || lead.length > 1) return null;
  return { start, end: caret, query };
}

/** Remove the active `@query` slice and return updated text and caret offset. */
export function stripAtLibraryTrigger(
  text: string,
  trigger: { start: number; end: number },
): { text: string; caret: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  return { text: before + after, caret: before.length };
}

function sanitizeRefTitle(title: string): string {
  return title.replace(/[\r\n》()[\]]+/g, " ").trim().slice(0, 180) || "未命名资料";
}

/** Prepend deduplicated library reference lines before the message body on send. */
export function composeBodyWithLibraryRefs(
  body: string,
  refs: readonly LibraryRefItem[],
): string {
  if (!refs.length) return body;
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (ref.stagedDraft) {
      const marker = `draft:${ref.stagedDraft.scopeProjectId}`;
      if (!ref.stagedDraft.scopeProjectId || seen.has(marker) || body.includes(marker)) {
        continue;
      }
      seen.add(marker);
      lines.push(`[引用草稿：《${sanitizeRefTitle(ref.title)}》 (${marker})]`);
      continue;
    }
    if (!ref.id || seen.has(ref.id) || body.includes(ref.id)) continue;
    seen.add(ref.id);
    lines.push(`[引用资料：《${sanitizeRefTitle(ref.title)}》 (${ref.id})]`);
  }
  if (!lines.length) return body;
  const trimmedBody = body.trimStart();
  return trimmedBody ? `${lines.join("\n")}\n\n${trimmedBody}` : lines.join("\n");
}

/** Extract leading library reference chips for interactive rendering in Conversation. */
export function extractLeadingLibraryRefs(body: string): {
  refs: Array<{ id: string; title: string; isDraft?: true; draftProjectId?: string }>;
  displayBody: string;
} {
  const refs: Array<{
    id: string;
    title: string;
    isDraft?: true;
    draftProjectId?: string;
  }> = [];
  let rest = body;
  while (refs.length < 16) {
    const contentMatch = LEADING_REF_LINE_RE.exec(rest);
    if (contentMatch) {
      refs.push({ title: contentMatch[1]!, id: contentMatch[2]! });
      rest = rest.slice(contentMatch[0].length);
      continue;
    }
    const draftMatch = LEADING_DRAFT_REF_LINE_RE.exec(rest);
    if (draftMatch) {
      const draftProjectId = draftMatch[2]!;
      refs.push({
        id: `staged-draft:${draftProjectId}`,
        title: draftMatch[1]!,
        isDraft: true,
        draftProjectId,
      });
      rest = rest.slice(draftMatch[0].length);
      continue;
    }
    break;
  }
  return {
    refs,
    displayBody: refs.length ? rest.replace(/^\r?\n+/, "") : body,
  };
}
