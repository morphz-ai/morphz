export type RelocationStatus = "exact" | "relocated" | "fuzzy" | "orphaned";

export type RelocatedAnchor = {
  status: RelocationStatus;
  start: number;
  end: number;
  score: number;
};

export type QuoteAnchorInput = {
  quote: string;
  start?: number;
  end?: number;
  prefix?: string;
  suffix?: string;
};

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function contextScore(
  haystack: string,
  start: number,
  end: number,
  prefix: string,
  suffix: string,
): number {
  let score = 0;
  const cleanPrefix = normalizeWhitespace(prefix);
  const cleanSuffix = normalizeWhitespace(suffix);
  if (cleanPrefix) {
    const actualPrefix = normalizeWhitespace(
      haystack.slice(Math.max(0, start - 100), start),
    );
    const tail = cleanPrefix.slice(-Math.min(cleanPrefix.length, 32));
    if (tail && actualPrefix.endsWith(tail)) score += 6;
    else {
      const shortTail = tail.slice(-Math.min(tail.length, 12));
      if (shortTail.length >= 4 && actualPrefix.includes(shortTail)) score += 3;
    }
  }
  if (cleanSuffix) {
    const actualSuffix = normalizeWhitespace(
      haystack.slice(end, Math.min(haystack.length, end + 100)),
    );
    const head = cleanSuffix.slice(0, Math.min(cleanSuffix.length, 32));
    if (head && actualSuffix.startsWith(head)) score += 6;
    else {
      const shortHead = head.slice(0, Math.min(head.length, 12));
      if (shortHead.length >= 4 && actualSuffix.includes(shortHead)) score += 3;
    }
  }
  return score;
}

function normalizeWithOffsetMap(input: string): {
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

function bigramDice(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = counts.get(bg) ?? 0;
    if (count > 0) {
      counts.set(bg, count - 1);
      overlap++;
    }
  }
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

function boundedEditSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  if (Math.abs(a.length - b.length) / maxLen > 0.35) return 0;
  // Cap DP size to stay fast on long selections.
  if (maxLen > 400) return bigramDice(a, b);
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a[i - 1];
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return 1 - prev[b.length]! / maxLen;
}

/**
 * Three-tier quote relocation resilient to external edits:
 * 1) Exact offset match -> "exact"
 * 2) Exact or whitespace-normalized match scored by prefix/suffix context -> "relocated"
 * 3) Bounded fuzzy bigram + edit-distance window match (>= 0.82) -> "fuzzy"
 * 4) Unresolvable (passage rewritten/removed) -> "orphaned"
 */
export function relocateQuoteInText(
  fullText: string,
  input: QuoteAnchorInput,
): RelocatedAnchor {
  const quote = input.quote;
  const prefix = input.prefix ?? "";
  const suffix = input.suffix ?? "";
  if (!quote || !fullText) {
    return { status: "orphaned", start: -1, end: -1, score: 0 };
  }

  // Tier 1: exact offset fast path.
  if (
    typeof input.start === "number" &&
    input.start >= 0 &&
    input.start + quote.length <= fullText.length &&
    fullText.slice(input.start, input.start + quote.length) === quote
  ) {
    return {
      status: "exact",
      start: input.start,
      end: input.start + quote.length,
      score: 1,
    };
  }

  const hintRatio =
    typeof input.start === "number" && input.start >= 0 && fullText.length > 0
      ? Math.min(1, Math.max(0, input.start / fullText.length))
      : undefined;

  // Tier 2a: exact substring anywhere with context weighting.
  const exactHits: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor <= fullText.length - quote.length) {
    const idx = fullText.indexOf(quote, cursor);
    if (idx < 0) break;
    exactHits.push({ start: idx, end: idx + quote.length });
    cursor = idx + 1;
    if (exactHits.length >= 64) break;
  }
  if (exactHits.length === 1) {
    const hit = exactHits[0]!;
    return { status: "relocated", start: hit.start, end: hit.end, score: 1 };
  }
  if (exactHits.length > 1) {
    let best = exactHits[0]!;
    let bestScore = -Infinity;
    for (const hit of exactHits) {
      const ctx = contextScore(fullText, hit.start, hit.end, prefix, suffix);
      const proximity =
        hintRatio !== undefined
          ? 1 - Math.abs(hit.start / fullText.length - hintRatio)
          : 0;
      const total = ctx + proximity;
      if (total > bestScore) {
        bestScore = total;
        best = hit;
      }
    }
    return { status: "relocated", start: best.start, end: best.end, score: 1 };
  }

  // Tier 2b: whitespace-normalized match.
  const cleanQuote = normalizeWhitespace(quote);
  if (cleanQuote.length > 0) {
    const { norm, toRawStart, toRawEnd } = normalizeWithOffsetMap(fullText);
    const normHits: Array<{ start: number; end: number }> = [];
    cursor = 0;
    while (cursor <= norm.length - cleanQuote.length) {
      const idx = norm.indexOf(cleanQuote, cursor);
      if (idx < 0) break;
      const rawStart = toRawStart[idx];
      const rawEnd = toRawEnd[idx + cleanQuote.length - 1];
      if (rawStart !== undefined && rawEnd !== undefined) {
        normHits.push({ start: rawStart, end: rawEnd });
      }
      cursor = idx + 1;
      if (normHits.length >= 64) break;
    }
    if (normHits.length > 0) {
      let best = normHits[0]!;
      let bestScore = -Infinity;
      for (const hit of normHits) {
        const ctx = contextScore(fullText, hit.start, hit.end, prefix, suffix);
        const proximity =
          hintRatio !== undefined
            ? 1 - Math.abs(hit.start / fullText.length - hintRatio)
            : 0;
        if (ctx + proximity > bestScore) {
          bestScore = ctx + proximity;
          best = hit;
        }
      }
      return {
        status: "relocated",
        start: best.start,
        end: best.end,
        score: 0.98,
      };
    }
  }

  // Tier 3: bounded fuzzy match using bigram candidate selection + edit similarity.
  const target = cleanQuote || quote;
  if (target.length >= 6 && fullText.length <= 250_000) {
    const winLen = target.length;
    const step = Math.max(1, Math.floor(winLen / 8));
    let bestStart = -1;
    let bestEnd = -1;
    let bestScore = 0;

    // Rough scan with Dice coefficient to shortlist promising windows.
    const candidates: Array<{ start: number; end: number; dice: number }> = [];
    for (let i = 0; i <= fullText.length - Math.max(4, winLen - 4); i += step) {
      const end = Math.min(fullText.length, i + winLen);
      const slice = normalizeWhitespace(fullText.slice(i, end));
      const dice = bigramDice(target, slice);
      if (dice >= 0.72) {
        candidates.push({ start: i, end, dice });
      }
    }
    candidates.sort((a, b) => b.dice - a.dice);

    for (const cand of candidates.slice(0, 12)) {
      const localStart = Math.max(0, cand.start - 6);
      const localEnd = Math.min(fullText.length, cand.end + 6);
      for (let s = localStart; s <= Math.min(fullText.length - 4, cand.start + 6); s++) {
        const minE = Math.min(fullText.length, s + Math.max(4, Math.floor(winLen * 0.85)));
        const maxE = Math.min(localEnd, s + Math.ceil(winLen * 1.15));
        for (let e = minE; e <= maxE; e++) {
          const slice = fullText.slice(s, e);
          const sim = boundedEditSimilarity(target, normalizeWhitespace(slice));
          if (sim > bestScore) {
            bestScore = sim;
            bestStart = s;
            bestEnd = e;
          }
        }
      }
    }

    if (bestStart >= 0 && bestScore >= 0.82) {
      return {
        status: "fuzzy",
        start: bestStart,
        end: bestEnd,
        score: Math.round(bestScore * 100) / 100,
      };
    }
  }

  return { status: "orphaned", start: -1, end: -1, score: 0 };
}
