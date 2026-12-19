import type { InputDraft } from "./exchange-drafts.js";
import { quotedInputText } from "../../../../packages/core/src/text-quotes.js";
import { t } from "../i18n/index.js";
import { formatNumber } from "../i18n/format.js";

/** Keep local text intact. These are the existing typed operation's admission
 * budgets, not textarea clipping or an instruction to split/send the draft. */
export function exchangeDraftLengthError(
  draft: Pick<
    InputDraft,
    | "body"
    | "textQuotes"
    | "selection"
    | "revision"
    | "taskResult"
    | "continuation"
  >,
  artifactAnnotation = false,
): string | undefined {
  // The renderer's draft is plain data. Do not execute an accessor while doing
  // an early length check: the submission owner retains its original deferred
  // payload-construction order, and the typed gateway still enforces budgets.
  const bodySlot = Object.getOwnPropertyDescriptor(draft, "body");
  if (bodySlot && !("value" in bodySlot)) return undefined;
  const annotation = artifactAnnotation && !draft.continuation;
  const text =
    annotation || (draft.taskResult && !draft.continuation)
      ? quotedInputText(draft.body, draft.textQuotes)
      : draft.body;
  const limit = annotation ? 10000 : 30000;
  if (text.trim().length > limit)
    return t("conversation.draft.tooLong", { limit: formatNumber(limit) });
  if (
    draft.textQuotes &&
    draft.textQuotes.reduce((n, q) => n + q.text.length + q.comment.length, 0) >
      30000
  )
    return t("conversation.draft.quotesTooLong");
  return undefined;
}
