// Shared Markdown math delimiter normalization.
// Runs before remark-math on both rendered UI and authoritative quote validation
// so LaTeX \(...\) / \[...\], standalone $$...$$, and currency $50~$200 agree.

const isWhitespace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

const isAsciiDigit = (ch: string | undefined): boolean =>
  ch !== undefined && ch >= "0" && ch <= "9";

function lineBreakLength(source: string, index: number): number {
  const ch = source[index];
  if (ch === "\r") return source[index + 1] === "\n" ? 2 : 1;
  if (ch === "\n") return 1;
  return 0;
}

function findLineEnd(source: string, start: number): number {
  let i = start;
  while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i += 1;
  return i;
}

function matchBlankLineAt(source: string, index: number): boolean {
  let i = index;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) i += 1;
  return i >= source.length || lineBreakLength(source, i) > 0;
}

function parseFenceOpen(
  line: string,
): { char: "`" | "~"; length: number } | null {
  const match = /^[ \t]{0,3}(?:>[ \t]*)*(`{3,}|~{3,})(.*)$/u.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  const char = marker[0] as "`" | "~";
  const info = match[2] ?? "";
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(
  line: string,
  fence: { char: "`" | "~"; length: number },
): boolean {
  const match = /^[ \t]{0,3}(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/u.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function findClosingBackticks(
  source: string,
  openEnd: number,
  tickCount: number,
): number {
  let i = openEnd;
  while (i < source.length) {
    const br = lineBreakLength(source, i);
    if (br > 0) {
      i += br;
      if (matchBlankLineAt(source, i)) return -1;
      continue;
    }
    if (source[i] === "`") {
      let count = 0;
      while (source[i + count] === "`") count += 1;
      if (count === tickCount) return i + count;
      i += count;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingInlineBracketMath(
  source: string,
  contentStart: number,
  closeSecondChar: ")" | "]",
): { contentEnd: number; closeEnd: number } | null {
  let i = contentStart;
  while (i < source.length) {
    const br = lineBreakLength(source, i);
    if (br > 0) {
      i += br;
      // Do not cross paragraph breaks so unclosed delimiters stay bounded.
      if (matchBlankLineAt(source, i)) return null;
      continue;
    }
    if (source[i] === "\\") {
      const next = source[i + 1];
      if (next === closeSecondChar) {
        return { contentEnd: i, closeEnd: i + 2 };
      }
      if (next === "\\") {
        i += 2;
        continue;
      }
    }
    i += 1;
  }
  return null;
}

function findNextSingleDollar(
  source: string,
  contentStart: number,
): number {
  let i = contentStart;
  while (i < source.length) {
    const br = lineBreakLength(source, i);
    if (br > 0) {
      i += br;
      if (matchBlankLineAt(source, i)) return -1;
      // A fenced code block starts a new block, never stays inside inline math.
      const nextLineEnd = findLineEnd(source, i);
      if (parseFenceOpen(source.slice(i, nextLineEnd))) return -1;
      continue;
    }
    if (source[i] === "\\") {
      if (i + 1 < source.length) {
        i += 2;
        continue;
      }
    }
    if (source[i] === "$") {
      if (source[i + 1] === "$") {
        // Encountering block $$ means the earlier single $ has no inline partner.
        return -1;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

function prefixBlockLines(content: string, prefix: string): string {
  if (!prefix) return content;
  const hasGt = prefix.includes(">");
  const effectivePrefix = hasGt ? prefix : "";
  if (!effectivePrefix) return content;
  return content
    .split(/\r\n|\n|\r/u)
    .map((line) => {
      const trimmed = line.replace(/^[ \t]*(?:>[ \t]*)?/u, "");
      return `${effectivePrefix}${trimmed}`;
    })
    .join("\n");
}

function findMultiLineDollarBlockEnd(
  source: string,
  afterOpenLine: number,
): number {
  let pos = afterOpenLine;
  while (pos < source.length) {
    const end = findLineEnd(source, pos);
    const line = source.slice(pos, end);
    if (/^[ \t]{0,3}(?:>[ \t]*)*[ \t]*\$\$[ \t]*$/u.test(line)) {
      return end + lineBreakLength(source, end);
    }
    pos = end + lineBreakLength(source, end);
  }
  return source.length;
}

/**
 * Normalize common LLM math delimiters (`\( ... \)`, `\[ ... \]`, standalone
 * single-line `$$...$$`) and protect currency pairs (`$50 到 $200`) from being
 * misread as inline math, while leaving fenced/inline code untouched.
 */
export function normalizeMathDelimiters(source: string): string {
  if (
    !source ||
    (!source.includes("$") && !source.includes("\\(") && !source.includes("\\["))
  ) {
    return source;
  }

  const out: string[] = [];
  let changed = false;
  let i = 0;
  let fence: { char: "`" | "~"; length: number } | null = null;
  let lineStart = 0;

  while (i < source.length) {
    if (i === lineStart) {
      const lineEnd = findLineEnd(source, i);
      const br = lineBreakLength(source, lineEnd);
      const line = source.slice(i, lineEnd);

      if (fence) {
        out.push(source.slice(i, lineEnd + br));
        if (isFenceClose(line, fence)) fence = null;
        i = lineEnd + br;
        lineStart = i;
        continue;
      }

      const openedFence = parseFenceOpen(line);
      if (openedFence) {
        fence = openedFence;
        out.push(source.slice(i, lineEnd + br));
        i = lineEnd + br;
        lineStart = i;
        continue;
      }

      // Multi-line $$ ... $$ display block: copy verbatim so inner LaTeX stays intact.
      if (/^[ \t]{0,3}(?:>[ \t]*)*[ \t]*\$\$[ \t]*$/u.test(line)) {
        const blockEnd = findMultiLineDollarBlockEnd(source, lineEnd + br);
        out.push(source.slice(i, blockEnd));
        i = blockEnd;
        lineStart = i;
        continue;
      }

      // Standalone single-line `$$formula$$`: expand to block `$$\nformula\n$$`
      // so remark-math emits display math instead of inline math inside <p>.
      const singleLineDisplay =
        /^([ \t]{0,3}(?:>[ \t]*)*[ \t]*)\$\$(.+?)\$\$[ \t]*$/u.exec(line);
      if (singleLineDisplay) {
        const prefix = singleLineDisplay[1] ?? "";
        const rawInner = singleLineDisplay[2] ?? "";
        const trimmed = rawInner.trim();
        if (trimmed && !rawInner.includes("$$")) {
          const nl = br > 0 ? source.slice(lineEnd, lineEnd + br) : "\n";
          out.push(
            `${prefix}$$${nl}${prefix}${trimmed}${nl}${prefix}$$${br > 0 ? source.slice(lineEnd, lineEnd + br) : ""}`,
          );
          changed = true;
          i = lineEnd + br;
          lineStart = i;
          continue;
        }
      }
    }

    const ch = source[i]!;

    // Update lineStart when crossing a line break inline.
    const br = lineBreakLength(source, i);
    if (br > 0) {
      out.push(source.slice(i, i + br));
      i += br;
      lineStart = i;
      continue;
    }

    // Inline code spans stay verbatim.
    if (ch === "`") {
      let tickCount = 0;
      while (source[i + tickCount] === "`") tickCount += 1;
      const closeEnd = findClosingBackticks(source, i + tickCount, tickCount);
      if (closeEnd !== -1) {
        out.push(source.slice(i, closeEnd));
        i = closeEnd;
      } else {
        out.push(source.slice(i, i + tickCount));
        i += tickCount;
      }
      continue;
    }

    if (ch === "\\") {
      const next = source[i + 1];
      if (next === "\\" || next === "$") {
        out.push(source.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (next === "(") {
        const match = findClosingInlineBracketMath(source, i + 2, ")");
        if (match) {
          const trimmed = source.slice(i + 2, match.contentEnd).trim();
          if (trimmed.length > 0) {
            // Protect unescaped single `$`? Usually LaTeX `\( ... \)` shouldn't wrap `$...$`.
            out.push(`$${trimmed}$`);
            changed = true;
            i = match.closeEnd;
            continue;
          }
        }
      }
      if (next === "[") {
        const match = findClosingInlineBracketMath(source, i + 2, "]");
        if (match) {
          const trimmed = source.slice(i + 2, match.contentEnd).trim();
          if (trimmed.length > 0) {
            const beforeOnLine = source.slice(lineStart, i);
            const prefixMatch = /^[ \t]{0,3}(?:>[ \t]*)*[ \t]*$/u.exec(
              beforeOnLine,
            );
            const prefix = prefixMatch ? beforeOnLine : "";
            const blockContent = prefixBlockLines(trimmed, prefix);
            const needLeadingNewline = i > lineStart && !prefixMatch;
            const afterLineEnd = findLineEnd(source, match.closeEnd);
            const trailingTextOnLine = source
              .slice(match.closeEnd, afterLineEnd)
              .trim();
            const needTrailingNewline = trailingTextOnLine.length > 0;
            const trailingPrefix =
              needTrailingNewline && prefix.includes(">") ? prefix : "";
            out.push(
              `${needLeadingNewline ? "\n" : ""}${prefix}$$\n${blockContent}\n${prefix}$$${needTrailingNewline ? `\n${trailingPrefix}` : ""}`,
            );
            changed = true;
            i = match.closeEnd;
            continue;
          }
        }
      }
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === "$") {
      // Inline $$...$$ (not standalone line): find closing $$ in the same paragraph.
      if (source[i + 1] === "$") {
        let j = i + 2;
        let closed = -1;
        while (j < source.length) {
          const innerBr = lineBreakLength(source, j);
          if (innerBr > 0) {
            j += innerBr;
            if (matchBlankLineAt(source, j)) break;
            continue;
          }
          if (source[j] === "\\") {
            j += 2;
            continue;
          }
          if (source[j] === "$" && source[j + 1] === "$") {
            closed = j + 2;
            break;
          }
          j += 1;
        }
        if (closed !== -1) {
          out.push(source.slice(i, closed));
          i = closed;
          continue;
        }
        out.push("$$");
        i += 2;
        continue;
      }

      // Single `$`: apply Pandoc/GitHub currency vs inline-math boundary rules.
      const closeIndex = findNextSingleDollar(source, i + 1);
      if (closeIndex === -1) {
        // Lone single `$` in this paragraph: remark-math leaves it literal.
        out.push(ch);
        i += 1;
        continue;
      }
      const openNext = source[i + 1];
      const closePrev = source[closeIndex - 1];
      const closeNext = source[closeIndex + 1];
      const hasContent = closeIndex > i + 1;
      const validOpen = !isWhitespace(openNext);
      const validClose =
        !isWhitespace(closePrev) && !isAsciiDigit(closeNext);
      if (hasContent && validOpen && validClose) {
        out.push(source.slice(i, closeIndex + 1));
        i = closeIndex + 1;
        continue;
      }
      // Escape currency/non-math `$` so remark-math will not mispair it.
      out.push("\\$");
      changed = true;
      i += 1;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return changed ? out.join("") : source;
}
