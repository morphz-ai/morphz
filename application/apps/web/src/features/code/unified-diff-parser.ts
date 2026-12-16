export type ParsedDiffLine = {
  kind: "context" | "added" | "removed";
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

export type ParsedDiffHunk = {
  header: string;
  oldStart: number;
  newStart: number;
  lines: ParsedDiffLine[];
};

export type SplitDiffRow = {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
};

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/;

export function parseUnifiedPatch(patch: string): ParsedDiffHunk[] {
  if (!patch.trim()) return [];
  const hunks: ParsedDiffHunk[] = [];
  let current: ParsedDiffHunk | null = null;
  let oldLine = 1;
  let newLine = 1;

  for (const rawLine of patch.split("\n")) {
    const headerMatch = HUNK_HEADER_RE.exec(rawLine);
    if (headerMatch) {
      oldLine = Number.parseInt(headerMatch[1]!, 10) || 1;
      newLine = Number.parseInt(headerMatch[2]!, 10) || 1;
      current = {
        header: rawLine,
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      hunks.push(current);
      continue;
    }

    if (!current) continue;
    if (rawLine.startsWith("\\ No newline")) continue;

    if (rawLine.startsWith("+")) {
      current.lines.push({
        kind: "added",
        oldLine: null,
        newLine,
        text: rawLine.slice(1),
      });
      newLine += 1;
    } else if (rawLine.startsWith("-")) {
      current.lines.push({
        kind: "removed",
        oldLine,
        newLine: null,
        text: rawLine.slice(1),
      });
      oldLine += 1;
    } else if (rawLine.startsWith(" ")) {
      current.lines.push({
        kind: "context",
        oldLine,
        newLine,
        text: rawLine.slice(1),
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  return hunks;
}

export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    const removedBatch: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "removed") {
      removedBatch.push(lines[i]!);
      i += 1;
    }
    const addedBatch: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "added") {
      addedBatch.push(lines[i]!);
      i += 1;
    }

    const pairs = Math.max(removedBatch.length, addedBatch.length);
    for (let j = 0; j < pairs; j++) {
      rows.push({
        left: removedBatch[j] ?? null,
        right: addedBatch[j] ?? null,
      });
    }
  }

  return rows;
}
