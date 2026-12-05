const beforeCut = (text, index) => {
  const value = text.charCodeAt(index);
  return value >= 0xdc00 && value <= 0xdfff ? index - 1 : index;
};
const afterCut = (text, index) => {
  const value = text.charCodeAt(index);
  return value >= 0xdc00 && value <= 0xdfff ? index + 1 : index;
};

export function completionRange(text, caret) {
  const start = beforeCut(text, Math.max(0, caret - 2800));
  const end = afterCut(text, Math.min(text.length, caret + 900));
  return { text: text.slice(start, end), caret: caret - start };
}

export function reviewRange(text, selectionStart, selectionEnd) {
  let start = selectionStart;
  let end = selectionEnd;
  const selected = start !== end;
  if (!selected) {
    if (start > 0 && (start === text.length || text[start] === "\n")) {
      while (start > 0 && text[start - 1] === "\n") start--;
    }
    end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    start = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  }
  if (end - start > 3200)
    throw new Error("这段文字较长。请选中其中一小段再查看。");
  if (!text.slice(start, end).trim())
    throw new Error("请把光标移到有文字的段落，或先选中文字。");
  const offset = beforeCut(text, Math.max(0, start - 450));
  const windowEnd = afterCut(text, Math.min(text.length, end + 450));
  return {
    text: text.slice(offset, windowEnd),
    caret: start - offset,
    end: end - offset,
    offset,
    selected,
  };
}

export function completionText({ text, typedPrefix, body, caret }) {
  if (!text.startsWith(typedPrefix)) return "";
  const rest = text.slice(typedPrefix.length);
  // The author may already have supplied the word separator in the draft.
  return /[\t\p{Zs}]/u.test(body[caret - 1] ?? "")
    ? rest.replace(/^[\t\p{Zs}]+/u, "")
    : rest;
}

function changedRange(before, after, selection, nextCaret) {
  const delta = after.length - before.length;
  if (selection) {
    let [start, end] = selection;
    if (start === end && delta < 0 && nextCaret !== null) {
      start = Math.min(nextCaret, start);
      end = start - delta;
    }
    if (
      start >= 0 &&
      end <= before.length &&
      end + delta >= start &&
      end + delta <= after.length &&
      before.slice(0, start) === after.slice(0, start) &&
      before.slice(end) === after.slice(end + delta)
    )
      return { start, end, inserted: after.slice(start, end + delta) };
  }

  // Undo, autocorrect and other browser edits can affect text outside the
  // current selection. Identify the contiguous change without finding a
  // new anchor by matching repeated manuscript text.
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = before.length;
  let nextEnd = after.length;
  while (
    end > start &&
    nextEnd > start &&
    before[end - 1] === after[nextEnd - 1]
  ) {
    end--;
    nextEnd--;
  }
  return { start, end, inserted: after.slice(start, nextEnd) };
}

function caretParagraph(text, caret) {
  const start = caret ? text.lastIndexOf("\n", caret - 1) + 1 : 0;
  const end = text.indexOf("\n", caret);
  return [text.slice(start, caret), text.slice(caret, end < 0 ? undefined : end)];
}

export function rebaseCompletion(candidate, body, selection, nextCaret) {
  const { body: previous, caret, text } = candidate;
  if (previous === body) return candidate;
  const { start, end, inserted } = changedRange(
    previous,
    body,
    selection,
    nextCaret,
  );
  if (start < caret && end > caret) return null;

  const nextAnchor = {
    body,
    caret: end <= caret ? caret + body.length - previous.length : caret,
    typedPrefix: candidate.typedPrefix,
  };
  if (start === caret && end === caret) {
    const remaining = completionText(candidate);
    if (inserted && remaining.startsWith(inserted)) {
      nextAnchor.typedPrefix = text.slice(
        0,
        text.length - remaining.length + inserted.length,
      );
      return nextAnchor;
    }
  }

  const edited = previous.slice(start, end) + inserted;
  // Structural delimiters and line breaks can change the meaning of the
  // insertion point. Ordinary punctuation and horizontal spacing can move it.
  if (
    /^[\p{P}\p{Zs}\t]*$/u.test(edited) &&
    !/["'“”‘’「」『』《》〈〉()（）\[\]【】{}]/u.test(edited)
  )
    return nextAnchor;

  const [left, right] = caretParagraph(previous, caret);
  const [nextLeft, nextRight] = caretParagraph(body, nextAnchor.caret);
  return left === nextLeft && right === nextRight ? nextAnchor : null;
}
