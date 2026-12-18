import type { CollaboratorInvocationView } from "../../core/src/collaborators.js";

export const COLLABORATOR_ROOM_CONTEXT_MARKER = "[当前协作房间最近外部对话记录]";

const ROOM_CONTEXT_HEADER = `${COLLABORATOR_ROOM_CONTEXT_MARKER}\n以下为本房间最近外部伙伴的对话摘录，仅供 Morphz 理解上下文；你在本房间的回复不会自动同步给外部伙伴。`;
const MAX_ROOM_CONTEXT_CHARS = 3500;
const MAX_ROOM_CONTEXT_ENTRIES = 5;
const MAX_PROMPT_EXCERPT_CHARS = 300;
const MAX_OUTPUT_EXCERPT_CHARS = 600;

function trimExcerpt(text: string | null | undefined, maxChars: number): string {
  const normalized = (text ?? "").trim().replace(/\r\n/g, "\n");
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function invocationStatusLabel(status: CollaboratorInvocationView["status"]): string {
  switch (status) {
    case "completed":
      return "已完成";
    case "running":
      return "执行中";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
  }
}

function formatSingleInvocationBlock(
  inv: CollaboratorInvocationView,
  partnerName: string,
): string {
  const route =
    inv.initiatedByInputId === null
      ? `我 → ${partnerName}`
      : `Morphz 主动调用 → ${partnerName}`;
  const statusLabel = invocationStatusLabel(inv.status);
  const promptText = trimExcerpt(inv.prompt, MAX_PROMPT_EXCERPT_CHARS) || "（无文本输入）";
  const replyRaw =
    inv.status === "completed"
      ? inv.outputText || "已完成，无文本输出。"
      : inv.status === "running"
        ? inv.progressText || "正在执行中…"
        : inv.errorMessage || (inv.status === "cancelled" ? "调用已取消。" : "执行未完成。");
  const replyText = trimExcerpt(replyRaw, MAX_OUTPUT_EXCERPT_CHARS);
  return `[${route} · ${statusLabel}]\n提问：${promptText}\n回复：${replyText}`;
}

export function formatCollaboratorRoomContextForMorphz(
  invocations: readonly CollaboratorInvocationView[],
  nameById: ReadonlyMap<string, string>,
): string | null {
  if (invocations.length === 0) return null;
  const recent = [...invocations]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .slice(-MAX_ROOM_CONTEXT_ENTRIES);
  if (recent.length === 0) return null;

  const blocks = recent.map((inv) => {
    const partnerName = nameById.get(inv.collaboratorId) ?? inv.driver;
    return formatSingleInvocationBlock(inv, partnerName);
  });

  // Drop oldest entries first if total length exceeds the budget so the newest
  // exchange stays intact.
  let kept = blocks;
  let assembled = `${ROOM_CONTEXT_HEADER}\n\n${kept.join("\n\n")}`;
  while (assembled.length > MAX_ROOM_CONTEXT_CHARS && kept.length > 1) {
    kept = kept.slice(1);
    assembled = `${ROOM_CONTEXT_HEADER}\n\n${kept.join("\n\n")}`;
  }
  if (assembled.length > MAX_ROOM_CONTEXT_CHARS) {
    const available = Math.max(120, MAX_ROOM_CONTEXT_CHARS - ROOM_CONTEXT_HEADER.length - 3);
    assembled = `${ROOM_CONTEXT_HEADER}\n\n${kept[0]!.slice(0, available).trimEnd()}…`;
  }
  return assembled;
}
