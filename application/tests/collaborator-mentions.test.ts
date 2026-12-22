import assert from "node:assert/strict";
import test from "node:test";
import type {
  CollaboratorInvocationView,
  CollaboratorView,
} from "../packages/core/src/collaborators.js";
import {
  buildExternalPrompt,
  buildMentionCandidates,
  detectActiveMentionQuery,
  filterMentionCandidates,
  insertMention,
  parseMentionRouting,
} from "../apps/web/src/collaborators/collaborator-mentions.js";
import {
  COLLABORATOR_ROOM_CONTEXT_MARKER,
  formatCollaboratorRoomContextForMorphz,
} from "../packages/application/src/collaborator-room-context.js";

function makeCollaborator(
  overrides: Partial<CollaboratorView> & { id: string; name: string },
): CollaboratorView {
  return {
    tenantId: "tenant-a",
    ownerPrincipalId: "owner-1",
    principalId: `collab_${overrides.id}`,
    actantId: `act_collab_${overrides.id}`,
    kind: "agent",
    role: "开发",
    status: "active",
    conversationId: `conv_collab_${overrides.id}`,
    unfiledTaskAccess: "all",
    unfiledDocAccess: "write",
    projectAccess: "all",
    projectIds: [],
    scopes: ["tasks:read", "tasks:comment", "chat:read", "chat:send"],
    contextSharing: "shared",
    outboundDriver: "codex",
    outboundEnabled: true,
    outboundPermissionPolicy: "workspace-write",
    outboundAllowBackground: false,
    outboundWakeupOnComplete: true,
    outboundDefaultCwd: "/workspace/repo",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    revokedAt: null,
    ...overrides,
  };
}

test("buildMentionCandidates orders Morphz first, current partner second, and excludes disabled/inbound-only partners", () => {
  const agy = makeCollaborator({
    id: "agy",
    name: "Antigravity",
    outboundDriver: "agy",
  });
  const codex = makeCollaborator({
    id: "codex",
    name: "Codex",
    outboundDriver: "codex",
  });
  const claude = makeCollaborator({
    id: "claude",
    name: "Claude Code",
    outboundDriver: "claude-code",
  });
  const inboundOnly = makeCollaborator({
    id: "inbound",
    name: "InboundBot",
    outboundDriver: null,
    outboundEnabled: false,
  });
  const paused = makeCollaborator({
    id: "paused",
    name: "PausedBot",
    outboundEnabled: false,
  });

  const candidates = buildMentionCandidates({
    agentName: "Morphz",
    currentCollaborator: agy,
    collaborators: [codex, inboundOnly, agy, claude, paused],
  });

  assert.deepEqual(
    candidates.map((c) => `${c.kind}:${c.id}:${c.subtitle}`),
    [
      "morphz:morphz:本机智能体 · 仅在此对话协作",
      "collaborator:agy:当前伙伴",
      "collaborator:codex:Codex",
      "collaborator:claude:Claude Code",
    ],
  );
});

test("detectActiveMentionQuery ignores emails, handles multi-word names, and inserts mention cleanly", () => {
  const claude = makeCollaborator({
    id: "claude",
    name: "Claude Code",
    outboundDriver: "claude-code",
  });
  const candidates = buildMentionCandidates({
    agentName: "Morphz",
    currentCollaborator: claude,
    collaborators: [claude],
  });

  assert.equal(
    detectActiveMentionQuery("联系 user@example.com 看下", 14, candidates),
    null,
  );

  const matchAtStart = detectActiveMentionQuery("@Mor", 4, candidates);
  assert.deepEqual(matchAtStart, { start: 0, end: 4, query: "Mor" });

  // Multi-word candidate stays open across space while matching "Claude Code"
  const matchMultiWord = detectActiveMentionQuery("问下 @Claude C", 12, candidates);
  assert.deepEqual(matchMultiWord, { start: 3, end: 12, query: "Claude C" });

  // Trailing space after complete single-word mention closes menu
  assert.equal(detectActiveMentionQuery("@Morphz ", 8, candidates), null);

  // Arbitrary multi-word query that matches no candidate closes menu
  assert.equal(detectActiveMentionQuery("@foo bar", 8, candidates), null);

  const filtered = filterMentionCandidates(candidates, "claude c");
  assert.deepEqual(
    filtered.map((c) => c.id),
    ["claude"],
  );

  const inserted = insertMention("问下 @Cla再说", { start: 3, end: 7, query: "Cla" }, "Claude Code");
  assert.equal(inserted.nextText, "问下 @Claude Code 再说");
  assert.equal(inserted.nextCaret, "问下 @Claude Code ".length);
});

test("parseMentionRouting handles longest-match, multi-target @Morphz + @Codex, email ignore, and default fallback", () => {
  const agy = makeCollaborator({
    id: "agy",
    name: "Antigravity",
    outboundDriver: "agy",
  });
  const codex = makeCollaborator({
    id: "codex",
    name: "Codex",
    outboundDriver: "codex",
  });
  const claude = makeCollaborator({
    id: "claude",
    name: "Claude",
    outboundDriver: "claude-code",
  });
  const claudeCode = makeCollaborator({
    id: "claude_code",
    name: "Claude Code",
    outboundDriver: "claude-code",
  });
  const candidates = buildMentionCandidates({
    agentName: "Morphz",
    currentCollaborator: agy,
    collaborators: [agy, codex, claude, claudeCode],
  });
  const defaultTarget = candidates.find((c) => c.id === "agy")!;

  // No explicit mention falls back to current partner
  const fallback = parseMentionRouting("请先检查登录接口报错", candidates, defaultTarget);
  assert.equal(fallback.explicitMention, false);
  assert.deepEqual(
    fallback.targets.map((t) => t.id),
    ["agy"],
  );

  // Email does not hijack routing
  const emailOnly = parseMentionRouting("发邮件到 dev@codex.io 核对", candidates, defaultTarget);
  assert.equal(emailOnly.explicitMention, false);
  assert.deepEqual(
    emailOnly.targets.map((t) => t.id),
    ["agy"],
  );

  // Longest-name priority: @Claude Code wins over @Claude
  const longest = parseMentionRouting("@Claude Code 请评审这一段", candidates, defaultTarget);
  assert.equal(longest.explicitMention, true);
  assert.deepEqual(
    longest.targets.map((t) => t.id),
    ["claude_code"],
  );

  // Multi-target deduplicated in order of appearance
  const multi = parseMentionRouting(
    "@Morphz @Codex 帮我看下这个 diff，@Morphz 你先总结",
    candidates,
    defaultTarget,
  );
  assert.equal(multi.explicitMention, true);
  assert.deepEqual(
    multi.targets.map((t) => t.id),
    ["morphz", "codex"],
  );

  // buildExternalPrompt strips leading @mentions without leaking @Morphz
  assert.equal(
    buildExternalPrompt("@Morphz @Codex 帮我看下这个 diff", candidates),
    "帮我看下这个 diff",
  );
  assert.equal(buildExternalPrompt("@Codex", candidates), "@Codex");
});

test("formatCollaboratorRoomContextForMorphz orders chronologically and enforces total 3500-char budget", () => {
  const makeInv = (
    idx: number,
    overrides: Partial<CollaboratorInvocationView> = {},
  ): CollaboratorInvocationView => ({
    id: `inv_${idx}`,
    tenantId: "tenant-a",
    ownerPrincipalId: "owner-1",
    collaboratorId: idx % 2 === 0 ? "agy" : "codex",
    conversationId: "conv_collab_agy",
    taskId: null,
    initiatedByInputId: null,
    driver: idx % 2 === 0 ? "agy" : "codex",
    status: "completed",
    prompt: `第 ${idx} 个问题：${"细节".repeat(120)}`,
    cwd: "/repo",
    permissionMode: "workspace-write",
    externalSessionId: null,
    resumedSessionId: null,
    outputText: `第 ${idx} 个回复：${"回答内容".repeat(200)}`,
    progressText: null,
    errorMessage: null,
    exitCode: 0,
    startedAt: `2026-12-18T00:0${idx}:00.000Z`,
    finishedAt: `2026-12-18T00:0${idx}:10.000Z`,
    createdAt: `2026-12-18T00:0${idx}:00.000Z`,
    updatedAt: `2026-12-18T00:0${idx}:10.000Z`,
    ...overrides,
  });

  const nameById = new Map([
    ["agy", "Antigravity"],
    ["codex", "Codex"],
  ]);

  assert.equal(formatCollaboratorRoomContextForMorphz([], nameById), null);

  const longList = [makeInv(5), makeInv(1), makeInv(4), makeInv(2), makeInv(3), makeInv(6)];
  const formatted = formatCollaboratorRoomContextForMorphz(longList, nameById);
  assert.ok(formatted);
  assert.ok(formatted.startsWith(COLLABORATOR_ROOM_CONTEXT_MARKER));
  assert.equal(formatted.length <= 3500, true);
  // Newest exchange (#6) must be preserved
  assert.match(formatted, /第 6 个问题/);
  assert.match(formatted, /第 6 个回复/);
  assert.match(formatted, /我 → Antigravity/);
});
