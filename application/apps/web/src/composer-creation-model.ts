import {
  sameCognitiveAppApplicationTarget,
  type CognitiveAppApplicationTarget,
} from "../../../packages/core/src/cognitive-app-application-target.js";
import {
  inputIntents,
  type InputIntent,
} from "../../../packages/core/src/input-intent.js";
import {
  cognitiveApplicationTargets,
  type ApplicationPresentationDirectory,
} from "./application-presentation.js";
import {
  chooseCognitiveApplication,
  type CognitiveApplicationChoiceScope,
} from "./host/cognitive-application-choice.js";
import type { InputDraft } from "./host/exchange-drafts.js";
import { t } from "./i18n/index.js";

export const builtinCreationIntents: readonly Readonly<{
  intent: InputIntent;
  label: string;
  application: string;
}>[] = Object.freeze([
  {
    intent: "script",
    get label() {
      return t("common_a.creation.scriptLabel");
    },
    get application() {
      return t("common_a.creation.scriptApp");
    },
  },
  {
    intent: "task",
    get label() {
      return t("common_a.creation.taskLabel");
    },
    get application() {
      return t("common_a.creation.taskApp");
    },
  },
  {
    intent: "document",
    get label() {
      return t("common_a.creation.documentLabel");
    },
    get application() {
      return t("common_a.creation.documentApp");
    },
  },
]);

/** The selected shortcut keeps its name in the composer. Historical intents
 * outside the new menu remain readable; no routing or persisted facts change. */
export function creationIntentLabel(intent: InputIntent): string {
  return (
    builtinCreationIntents.find((entry) => entry.intent === intent)?.label ??
    inputIntents[intent].label
  );
}
export type CognitiveCreationIntent = Readonly<{
  operationId: string;
  label: string;
  prompt?: string;
}>;
export type CognitiveCreationChoice = Readonly<{
  key: string;
  application: string;
  intent: CognitiveCreationIntent;
  target: CognitiveAppApplicationTarget;
  connectionLabel: string;
}>;

/** One authenticated directory projection. A write effect alone does not
 * declare creation; no GUI is required and no first connection is selected. */
export function cognitiveCreationChoices(
  directory: ApplicationPresentationDirectory,
): readonly CognitiveCreationChoice[] {
  return directory.quickEntries.flatMap((entry) =>
    entry.kind !== "cognitive" || entry.inputAvailability !== "selectable"
      ? []
      : (entry.metadata.creationIntents ?? []).flatMap((intent) =>
          cognitiveApplicationTargets(entry).map((target) => ({
            key: `${entry.key}/${intent.operationId}/${target.connectionId}`,
            application: `${entry.metadata.title} · ${entry.metadata.version}`,
            intent,
            target,
            connectionLabel: entry.connections.find(
              (connection) => connection.connectionId === target.connectionId,
            )!.dataAuthorityId,
          })),
        ),
  );
}

/** Same draft/application selection carrier, with visible editable user text.
 * The operationId identifies discovery only; IO freezes the app target, not a
 * forced tool invocation. No object, Session, side effect or permission write. */
export function prepareCognitiveCreation(
  draft: InputDraft,
  choice: CognitiveCreationChoice,
  scope: CognitiveApplicationChoiceScope,
) {
  if (cognitiveCreationConflicts(draft, choice, scope))
    return {
      ok: false as const,
      error: t("common_a.creation.conflictBoundApp"),
    };
  if (draft.body.length || draft.intent)
    return {
      ok: false as const,
      error: t("common_a.creation.conflictPendingContent"),
    };
  const selected = chooseCognitiveApplication(draft, choice.target, scope);
  if (!selected.ok) return selected;
  return {
    ok: true as const,
    draft: {
      ...selected.draft,
      body:
        choice.intent.prompt ??
        t("common_a.creation.defaultPrompt", {
          application: choice.application,
          intent: choice.intent.label,
        }),
    },
  };
}

/** A normal chosen app/view may create in its same exact authority. An original
 * or a different explicit target must never be silently replaced by +. */
export function cognitiveCreationConflicts(
  draft: InputDraft,
  choice: CognitiveCreationChoice,
  scope: CognitiveApplicationChoiceScope,
) {
  const surface = scope.cognitiveSurface;
  return (
    !!draft.cognitiveObject ||
    surface?.kind === "original" ||
    (!!draft.cognitiveApplication &&
      !sameCognitiveAppApplicationTarget(
        draft.cognitiveApplication,
        choice.target,
      )) ||
    (!!surface &&
      surface.kind === "view" &&
      !sameCognitiveAppApplicationTarget(
        { connectionId: surface.connectionId, authority: surface.authority },
        choice.target,
      ))
  );
}

/** Built-in shortcuts use the existing removable InputIntent carrier. Keep
 * ordinary ideas/materials intact; never redirect a dedicated original or an
 * explicitly chosen third-party Harness into a different creation workflow. */
export function prepareBuiltinCreation(draft: InputDraft, intent: InputIntent) {
  if (!builtinCreationIntents.some((entry) => entry.intent === intent))
    return { ok: false as const, error: t("common_a.creation.invalidIntent") };
  if (
    draft.pendingSupplement ||
    draft.continuation ||
    draft.continuationFailure ||
    draft.annotation ||
    draft.taskResult ||
    draft.scriptGeneration ||
    draft.reading ||
    draft.cognitiveApplication ||
    draft.cognitiveObject
  )
    return {
      ok: false as const,
      error: t("common_a.creation.conflictDedicatedWork"),
    };
  return { ok: true as const, draft: { ...draft, intent } };
}
