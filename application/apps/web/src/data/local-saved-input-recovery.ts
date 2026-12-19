import { sameQuote } from "../../../../packages/core/src/text-quotes.js";
import type { Boot } from "../client.js";
import { t } from "../i18n/index.js";
import {
  readSavedInputs,
  removeSavedInput,
  withSavedInputs,
  withoutSavedInputs,
  type LocalSavedInput,
} from "../local-saved-inputs.js";
import type { InputDraft } from "../host/exchange-drafts.js";

export type DiscardSavedInputOutcome =
  | { ok: true; entry: LocalSavedInput }
  | { ok: false; error?: string };

export type DiscardSavedInputResult =
  | { ok: true; entry: LocalSavedInput; boot: Boot }
  | { ok: false; error?: string };

/** Remove one locally staged unsent/failed input and re-project local overlay without modifying sending siblings. */
export function discardLocalSavedInput(
  storage: Storage,
  scope: string,
  boot: Boot,
  inputId: string,
): DiscardSavedInputResult {
  if (boot.localInputSubmissions[inputId]?.state === "sending") {
    return { ok: false, error: t("common_data.savedInput.sendingLocked") };
  }
  const saved = readSavedInputs(storage, scope);
  const entry = saved.find((item) => item.commandId === inputId);
  if (!entry) return { ok: false };
  if (
    entry.operation.newConversation &&
    entry.operation.conversationId &&
    saved.some(
      (item) =>
        item.commandId !== inputId &&
        item.operation.conversationId === entry.operation.conversationId,
    )
  ) {
    return {
      ok: false,
      error: t("common_data.savedInput.handleLaterUnsentFirst"),
    };
  }
  removeSavedInput(storage, scope, inputId);
  const remaining = readSavedInputs(storage, scope);
  const sendingIds = new Set(
    Object.entries(boot.localInputSubmissions)
      .filter(([, submission]) => submission.state === "sending")
      .map(([commandId]) => commandId),
  );
  const projection = withSavedInputs(
    withoutSavedInputs(boot.workspace, boot.localSavedInputIds),
    remaining,
    boot,
    sendingIds,
  );
  return {
    ok: true,
    entry,
    boot: {
      ...boot,
      workspace: projection.workspace,
      localSavedInputIds: projection.localInputIds,
      localInputSubmissions: projection.submissions,
    },
  };
}

/** Merge a discarded/failed saved operation back into the composer draft without overwriting newer draft edits or dropping quote comments. */
export function mergeFailedInputIntoDraft<T extends InputDraft>(
  current: T,
  op: LocalSavedInput["operation"],
): T {
  const mergedQuotes = [...(current.textQuotes ?? [])];
  for (const quote of op.textQuotes ?? []) {
    if (!mergedQuotes.some((existing) => sameQuote(existing, quote))) {
      mergedQuotes.push(quote);
    }
  }
  const mergedAttachments = [...(current.attachments ?? [])];
  for (const attachment of op.attachments ?? []) {
    if (
      !mergedAttachments.some(
        (existing) => existing.assetId === attachment.assetId,
      )
    ) {
      mergedAttachments.push(attachment);
    }
  }
  const body =
    current.body.trim() && op.body.trim()
      ? `${current.body}\n\n${op.body}`
      : current.body.trim()
        ? current.body
        : op.body;
  return {
    ...current,
    body,
    textQuotes: mergedQuotes,
    ...(mergedAttachments.length ? { attachments: mergedAttachments } : {}),
    ...(!current.selection && op.selection ? { selection: op.selection } : {}),
    ...(current.revision === null && op.artifactRevision !== null
      ? { revision: op.artifactRevision }
      : {}),
    ...(!current.reading && op.reading ? { reading: op.reading } : {}),
  };
}
