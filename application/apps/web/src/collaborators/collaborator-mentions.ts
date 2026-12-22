import type {
  CollaboratorOutboundDriver,
  CollaboratorView,
} from "../../../../packages/core/src/collaborators.js";
import { t } from "../i18n/index.js";

export type MentionCandidate =
  | {
      kind: "morphz";
      id: "morphz";
      name: string;
      subtitle: string;
      aliases: string[];
      callable: true;
    }
  | {
      kind: "collaborator";
      id: string;
      name: string;
      collaborator: CollaboratorView;
      subtitle: string;
      aliases: string[];
      callable: boolean;
    };

export type ActiveMentionQuery = {
  start: number;
  end: number;
  query: string;
};

export type MentionRoutingResult = {
  targets: MentionCandidate[];
  explicitMention: boolean;
};

const MAX_LOOKBACK_CHARS = 40;
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._+-]/;
const ASCII_TOKEN_TAIL_RE = /[A-Za-z0-9_-]/;

export function collaboratorDriverLabel(
  driver: CollaboratorOutboundDriver | null | undefined,
): string {
  switch (driver) {
    case "codex":
      return "Codex";
    case "claude-code":
      return "Claude Code";
    case "agy":
      return "Antigravity";
    case "gemini-cli":
      return "Gemini CLI";
    case "cursor-cli":
      return "Cursor CLI";
    case "custom":
      return t("collaborators.outbound.driver.custom");
    default:
      return driver ? String(driver) : t("collaborators.mentions.externalPartner");
  }
}

function uniqueAliases(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function buildMentionCandidates(params: {
  agentName?: string | null;
  currentCollaborator: CollaboratorView;
  collaborators?: readonly CollaboratorView[];
}): MentionCandidate[] {
  const resolvedAgentName = params.agentName?.trim() || "Morphz";
  const morphzCandidate: MentionCandidate = {
    kind: "morphz",
    id: "morphz",
    name: resolvedAgentName,
    subtitle: t("collaborators.mentions.morphzSubtitle"),
    aliases: uniqueAliases([resolvedAgentName, "Morphz", "智能体"]),
    callable: true,
  };

  const candidates: MentionCandidate[] = [morphzCandidate];
  const seenIds = new Set<string>();

  const toCollaboratorCandidate = (
    collab: CollaboratorView,
    isCurrent: boolean,
  ): MentionCandidate => {
    const callable = Boolean(
      collab.status === "active" &&
        collab.outboundEnabled &&
        collab.outboundDriver,
    );
    const driverText = collaboratorDriverLabel(collab.outboundDriver);
    return {
      kind: "collaborator",
      id: collab.id,
      name: collab.name,
      collaborator: collab,
      subtitle: isCurrent ? t("collaborators.mentions.currentPartner") : driverText,
      aliases: uniqueAliases([
        collab.name,
        collab.outboundDriver && collab.outboundDriver !== "custom"
          ? driverText
          : null,
      ]),
      callable,
    };
  };

  const current = params.currentCollaborator;
  seenIds.add(current.id);
  if (
    current.status === "active" &&
    current.outboundEnabled &&
    current.outboundDriver
  ) {
    candidates.push(toCollaboratorCandidate(current, true));
  }

  for (const item of params.collaborators ?? []) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    if (
      item.status === "active" &&
      item.outboundEnabled &&
      item.outboundDriver
    ) {
      candidates.push(toCollaboratorCandidate(item, false));
    }
  }

  return candidates;
}

export function candidateMatchesQuery(
  candidate: MentionCandidate,
  rawQuery: string,
): boolean {
  const q = rawQuery.toLowerCase();
  if (!q) return true;
  if (candidate.name.toLowerCase().includes(q)) return true;
  return candidate.aliases.some((alias) => alias.toLowerCase().includes(q));
}

export function detectActiveMentionQuery(
  text: string,
  caretPos: number,
  candidates?: readonly MentionCandidate[],
): ActiveMentionQuery | null {
  const safeCaret = Math.max(0, Math.min(caretPos, text.length));
  const minStart = Math.max(0, safeCaret - MAX_LOOKBACK_CHARS);
  let atIndex = -1;

  for (let i = safeCaret - 1; i >= minStart; i -= 1) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r" || ch === "\t") return null;
    if (ch === "@") {
      atIndex = i;
      break;
    }
  }

  if (atIndex === -1) return null;
  if (atIndex > 0 && EMAIL_LOCAL_CHAR_RE.test(text[atIndex - 1]!)) {
    return null;
  }

  const rawQuery = text.slice(atIndex + 1, safeCaret);
  if (rawQuery.includes(" ")) {
    if (!candidates?.length) return null;
    const stillMatchesCandidate = candidates.some((c) => {
      const lowerName = c.name.toLowerCase();
      if (lowerName.includes(rawQuery.toLowerCase())) return true;
      return c.aliases.some((a) => a.toLowerCase().includes(rawQuery.toLowerCase()));
    });
    if (!stillMatchesCandidate) return null;
  }

  return {
    start: atIndex,
    end: safeCaret,
    query: rawQuery,
  };
}

export function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
): MentionCandidate[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...candidates];

  const prefixMatches: MentionCandidate[] = [];
  const otherMatches: MentionCandidate[] = [];

  for (const candidate of candidates) {
    const names = [candidate.name, ...candidate.aliases].map((s) =>
      s.toLowerCase(),
    );
    if (names.some((n) => n.startsWith(normalized))) {
      prefixMatches.push(candidate);
    } else if (names.some((n) => n.includes(normalized))) {
      otherMatches.push(candidate);
    }
  }

  return [...prefixMatches, ...otherMatches];
}

export function insertMention(
  text: string,
  match: ActiveMentionQuery,
  candidateName: string,
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, match.start);
  const after = text.slice(match.end);
  const hasTrailingSpace = after.startsWith(" ");
  const insertion = `@${candidateName}${hasTrailingSpace ? "" : " "}`;
  const nextText = `${before}${insertion}${after}`;
  const nextCaret = before.length + insertion.length + (hasTrailingSpace ? 1 : 0);
  return { nextText, nextCaret };
}

type AliasMatcher = {
  alias: string;
  aliasLower: string;
  isPrimary: boolean;
  candidate: MentionCandidate;
};

function buildAliasMatchers(
  candidates: readonly MentionCandidate[],
): AliasMatcher[] {
  const items: AliasMatcher[] = [];
  const seenKey = new Set<string>();
  for (const candidate of candidates) {
    const primaryLower = candidate.name.trim().toLowerCase();
    for (const alias of uniqueAliases([candidate.name, ...candidate.aliases])) {
      const aliasLower = alias.toLowerCase();
      const key = `${candidate.id}:${aliasLower}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);
      items.push({
        alias,
        aliasLower,
        isPrimary: aliasLower === primaryLower,
        candidate,
      });
    }
  }
  // Prefer exact/longer candidate names like "Claude Code" over shorter names,
  // and primary candidate names over secondary driver-name aliases.
  return items.sort(
    (a, b) =>
      b.alias.length - a.alias.length ||
      Number(b.isPrimary) - Number(a.isPrimary) ||
      a.candidate.id.localeCompare(b.candidate.id),
  );
}

function matchMentionAt(
  text: string,
  atIndex: number,
  matchers: readonly AliasMatcher[],
): { candidate: MentionCandidate; endIndex: number } | null {
  if (text[atIndex] !== "@") return null;
  if (atIndex > 0 && EMAIL_LOCAL_CHAR_RE.test(text[atIndex - 1]!)) {
    return null;
  }
  const restLower = text.slice(atIndex + 1).toLowerCase();
  for (const matcher of matchers) {
    if (!restLower.startsWith(matcher.aliasLower)) continue;
    const endIndex = atIndex + 1 + matcher.alias.length;
    const nextChar = text[endIndex];
    if (nextChar !== undefined && ASCII_TOKEN_TAIL_RE.test(nextChar)) {
      continue;
    }
    return { candidate: matcher.candidate, endIndex };
  }
  return null;
}

export function parseMentionRouting(
  text: string,
  candidates: readonly MentionCandidate[],
  defaultCandidate?: MentionCandidate | null,
): MentionRoutingResult {
  const matchers = buildAliasMatchers(candidates);
  const targets: MentionCandidate[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "@") continue;
    const hit = matchMentionAt(text, i, matchers);
    if (!hit) continue;
    if (!seenIds.has(hit.candidate.id)) {
      seenIds.add(hit.candidate.id);
      targets.push(hit.candidate);
    }
    i = hit.endIndex - 1;
  }

  if (targets.length > 0) {
    return { targets, explicitMention: true };
  }

  return {
    targets: defaultCandidate && defaultCandidate.callable ? [defaultCandidate] : [],
    explicitMention: false,
  };
}

/**
 * Strip leading consecutive `@<candidate>` prefixes before sending to external
 * collaborators so phrases like `@Morphz @Codex review this` don't leak `@Morphz`
 * into the external tool prompt. Falls back to original trimmed text if empty.
 */
export function buildExternalPrompt(
  text: string,
  candidates: readonly MentionCandidate[],
): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const matchers = buildAliasMatchers(candidates);
  let cursor = 0;
  let strippedAny = false;

  while (cursor < trimmed.length) {
    while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) {
      cursor += 1;
    }
    const hit = matchMentionAt(trimmed, cursor, matchers);
    if (!hit) break;
    strippedAny = true;
    cursor = hit.endIndex;
    while (
      cursor < trimmed.length &&
      /[\s,，、:：]/.test(trimmed[cursor]!)
    ) {
      cursor += 1;
    }
  }

  if (!strippedAny) return trimmed;
  const remainder = trimmed.slice(cursor).trim();
  return remainder || trimmed;
}
