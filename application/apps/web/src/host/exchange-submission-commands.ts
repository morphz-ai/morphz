import type { LiveMessage } from "../../../../packages/core/src/live-conversation.js";
import { captureComposerInterruption } from "./composer-interruption.js";
import { t } from "../i18n/index.js";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type {
  Workspace,
  InputDispatchMode,
} from "../../../../packages/core/src/model.js";
import type { Project } from "../../../../packages/core/src/projects.js";
import type { InputContinuation } from "../../../../packages/core/src/continuation.js";
import type { WorkspaceClient } from "../client.js";
import type { useProfile } from "../useProfile.js";
import type { ConversationDraft, InputDraft } from "./exchange-drafts.js";
import type {
  ExchangeSubmissionContext,
  ExchangeSubmissionPorts,
} from "./submit-exchange-draft.js";
import type { CognitiveWorkSurface } from "./work-surface.js";
import type { CognitiveSurfaceContext } from "../../../../packages/core/src/cognitive-app-surface-context.js";
import { consumeComposerDraft } from "../composer-drafts.js";
import { RequestError } from "../application-transport.js";
import { submitExchangeDraft } from "./submit-exchange-draft.js";
import { exchangeDraftLengthError } from "./exchange-draft-validation.js";
import { guardCognitiveAppInputCommand } from "../../../../packages/core/src/cognitive-app-object-locator.js";
import { guardCognitiveAppApplicationCommand } from "../../../../packages/core/src/cognitive-app-application-target.js";

type RecordSetter<T> = Dispatch<SetStateAction<Record<string, T>>>;
export type ExchangeSubmissionCommandOptions = {
  render: {
    project: Project | undefined;
    selectedConversation: Workspace["conversations"][number] | undefined;
    selectedDraft: ConversationDraft | undefined;
    draft: InputDraft;
    sending: boolean;
    uploadingDrafts: Record<string, boolean>;
    contextKey: string;
    conversationId: string;
    workspace: Pick<Workspace, "inputs"> | undefined;
    emptyDraft: InputDraft;
    artifact: ExchangeSubmissionContext["artifact"];
    activeInstance: ExchangeSubmissionContext["activeInstance"];
    browserPage: ExchangeSubmissionContext["browserPage"];
    readingExpected: boolean;
    currentReading: ExchangeSubmissionContext["currentReading"];
    cognitiveSurface?: CognitiveWorkSurface | null;
    cognitiveSurfaceContext?: CognitiveSurfaceContext | null;
    canAuthorizeDirectories: boolean;
    directoryScope: string;
    directoryState: ExchangeSubmissionContext["directoryState"];
    rightInspector: { mode: "docked" | "overlay" };
  };
  client: Pick<WorkspaceClient, "boot" | "execute">;
  profile: Pick<ReturnType<typeof useProfile>, "flush" | "assertCurrentScope">;
  evaluation?: ExchangeSubmissionPorts["evaluation"];
  replies?: LiveMessage[];
  lastOrdinaryInput?: RefObject<{ key: string; id: string } | undefined>;
  execution?: ExchangeSubmissionPorts["execution"];
  prepareBrowserFiles?: ExchangeSubmissionPorts["prepareBrowserFiles"];
  prepareBrowserDefault?: ExchangeSubmissionPorts["prepareBrowserDefault"];
  feedback: {
    sendPending: RefObject<boolean>;
    currentContext: RefObject<string>;
    setSending: Dispatch<SetStateAction<boolean>>;
    setInputErrors: RecordSetter<string>;
    setRevealedInputs: RecordSetter<string>;
    setAnnotationRefresh: Dispatch<SetStateAction<number>>;
  };
  dictationControls: RefObject<{ interrupt(): void } | null>;
  drafts: {
    replace(key: string, value: InputDraft): void;
    update(key: string, update: (value: InputDraft) => InputDraft): void;
  };
  exchange: {
    setMobileCollaboration: Dispatch<SetStateAction<boolean>>;
    showSentInput(key: string): void;
    requestSentInputFocus(key: string): void;
    showInput(): void;
  };
  inspector: { openCollaboration(): void; closeInspector(): void };
  onNotice(message: string): void;
  focusAfterSupplement(): void;
};

/** Render-local admission, preparation lock and feedback for the two existing
 * exchange commands. Construction only borrows captured facts and original
 * refs/setters. Submission protocol, persistence, authority and DOM focus retain
 * their existing owners; staged delivery never consumes a newer composer. */
export function createExchangeSubmissionCommands({
  render,
  client,
  profile,
  evaluation,
  replies,
  lastOrdinaryInput,
  execution,
  prepareBrowserFiles,
  prepareBrowserDefault,
  feedback,
  dictationControls,
  drafts: draftPorts,
  exchange,
  inspector,
  onNotice: setNotice,
  focusAfterSupplement,
}: ExchangeSubmissionCommandOptions) {
  const {
    project,
    selectedConversation,
    selectedDraft,
    draft,
    sending,
    uploadingDrafts,
    contextKey,
    conversationId,
    workspace: state,
    emptyDraft,
    artifact,
    activeInstance,
    browserPage,
    readingExpected,
    currentReading,
    cognitiveSurface,
    cognitiveSurfaceContext,
    canAuthorizeDirectories,
    directoryScope,
    directoryState,
    rightInspector,
  } = render;
  const {
    sendPending,
    currentContext,
    setSending,
    setInputErrors,
    setRevealedInputs,
    setAnnotationRefresh,
  } = feedback;
  const { replace: setDraft, update: updateDraft } = draftPorts;
  const {
    setMobileCollaboration,
    showSentInput,
    requestSentInputFocus,
    showInput,
  } = exchange;
  const { openCollaboration, closeInspector } = inspector;
  async function send(
    asAnnotation = draft.annotation === true,
    dispatchMode: InputDispatchMode = "interrupt",
  ) {
    if (
      !project ||
      selectedConversation?.archivedAt ||
      (!draft.body.trim() &&
        !draft.attachments?.length &&
        !draft.browserFiles?.length &&
        !draft.browserWorkspace &&
        !draft.executionFiles?.length &&
        !draft.textQuotes?.length) ||
      sending ||
      sendPending.current ||
      (selectedDraft &&
        client.boot?.localSavedInputIds.includes(selectedDraft.inputId)) ||
      uploadingDrafts[contextKey]
    )
      return;
    // Inspect only the independent new slot before the legacy shallow spread.
    // Do not execute a slot getter or constrain unrelated legacy draft bytes.
    try {
      guardCognitiveAppInputCommand({ operation: draft });
      guardCognitiveAppApplicationCommand({ operation: draft });
    } catch {
      setInputErrors((old) => ({
        ...old,
        [contextKey]: t("conversation.submit.invalidOriginalRef"),
      }));
      return;
    }
    const lengthError = exchangeDraftLengthError(
      draft,
      !!(asAnnotation && artifact && draft.selection && draft.revision),
    );
    if (lengthError) {
      setInputErrors((old) => ({ ...old, [contextKey]: lengthError }));
      return;
    }
    dictationControls.current?.interrupt();
    const key = contextKey,
      captured =
        draft.continuation?.mode === "follow-up"
          ? {
              ...draft,
              continuation: undefined,
              continuationLabel: undefined,
              continuationFailure: undefined,
              pendingSupplement: undefined,
            }
          : { ...draft };
    if (draft.continuation?.mode === "follow-up") setDraft(key, captured);
    const firstConversation = captured.continuation ? undefined : selectedDraft;
    if (captured.continuation) {
      asAnnotation = false;
      // This is a local refusal, not an uncertain delivery. Leave any
      // existing directed command and original draft untouched.
      if (
        captured.browserFiles?.length ||
        captured.browserWorkspace ||
        captured.executionFiles?.length
      ) {
        setInputErrors((old) => ({
          ...old,
          [key]: t("conversation.submit.supplementNoLocalFiles"),
        }));
        return;
      }
    }
    sendPending.current = true;
    setSending(true);
    setInputErrors((old) => ({ ...old, [key]: "" }));
    let staged = false;
    const ordinary = !asAnnotation && !captured.continuation && !captured.taskResult;
    const preceding =
      ordinary && dispatchMode === "interrupt" && lastOrdinaryInput?.current?.key === key
        ? lastOrdinaryInput.current.id
        : undefined;
    const interruption = captureComposerInterruption(preceding, replies);
    const rememberInput = (id: string) => {
      if (ordinary && lastOrdinaryInput)
        lastOrdinaryInput.current = dispatchMode === "interrupt" ? { key, id } : undefined;
    };
    const onInputStaged = (inputId: string) => {
      rememberInput(inputId);
      staged = true;
      updateDraft(key, (current) => consumeComposerDraft(current, emptyDraft));
      setRevealedInputs((old) => ({ ...old, [conversationId]: inputId }));
      if (currentContext.current === key) {
        setMobileCollaboration(false);
        showSentInput(key);
      }
      // Only preparation locks the editor. Delivery owns its immutable payload;
      // later receipts must never erase or disable the next draft.
      sendPending.current = false;
      setSending(false);
    };
    await submitExchangeDraft(
      captured,
      asAnnotation,
      dispatchMode,
      {
        projectId: project.id,
        conversationId,
        firstConversation,
        artifact,
        activeInstance,
        browserPage,
        readingExpected,
        currentReading,
        cognitiveSurface,
        cognitiveSurfaceContext,
        canAuthorizeDirectories,
        directoryScope,
        directoryState,
        capabilities: {
          directedInput: client.boot?.capabilities.directedInput,
          conversationOnFirstInput:
            client.boot?.capabilities.conversationOnFirstInput,
          runtimeConfigured: client.boot?.runtime.configured,
        },
      },
      {
        execute: client.execute,
        prepareBrowserFiles,
        prepareBrowserDefault,
        profile: {
          flush: profile.flush,
          assertCurrentScope: profile.assertCurrentScope,
        },
        evaluation,
        execution,
        interruption,
        isCurrentSurface: () => currentContext.current === key,
        originalInput: (id) => state!.inputs.find((input) => input.id === id),
        persistSupplement: (command) =>
          updateDraft(key, (old) => ({
            ...old,
            pendingSupplement: command,
            continuationFailure: undefined,
          })),
        onInputStaged,
        onResolved: (result) => {
          if (!staged && result.kind === "input" && currentContext.current === key)
            rememberInput(result.receipt.entityId);
          if (result.kind === "supplement")
            setRevealedInputs((old) => ({
              ...old,
              [conversationId]: result.receipt.entityId,
            }));
          else if (result.kind === "annotation")
            setAnnotationRefresh((value) => value + 1);
          // The acknowledged input consumed this conversation's references.
          if (!staged)
            updateDraft(key, (current) =>
              consumeComposerDraft(current, emptyDraft),
            );
          if (!staged && currentContext.current === key) {
            if (asAnnotation) {
              openCollaboration();
              requestSentInputFocus(key);
            } else if (captured.continuation || !captured.taskResult) {
              setMobileCollaboration(false);
              // Focus only after React removes the sending-disabled state.
              showSentInput(key);
            }
          }
        },
        onRejected: (e) => {
          // A staged input owns its failure/retry control. Do not attach an older
          // submission error to the user's new composer contents.
          if (staged) return;
          if (captured.continuation) {
            const reason =
              e instanceof RequestError && e.code === "work_closed"
                ? "closed"
                : e instanceof RequestError &&
                    e.status < 500 &&
                    e.status !== 408
                  ? "changed"
                  : "unknown";
            updateDraft(key, (old) => ({
              ...old,
              continuationFailure: reason,
              ...(reason !== "unknown" ? { pendingSupplement: undefined } : {}),
            }));
          }
          setInputErrors((old) => ({
            ...old,
            [key]:
              e instanceof Error
                ? e.message
                : t("conversation.submit.saveFailed"),
          }));
        },
        onSettled: () => {
          if (!staged) {
            sendPending.current = false;
            setSending(false);
          }
        },
      },
    );
  }
  function supplement(target: InputContinuation) {
    if (sending || draft.pendingSupplement) {
      setNotice(t("conversation.submit.checkSupplementFirst"));
      return;
    }
    const original = state?.inputs.find((i) => i.id === target.inputId);
    if (
      original &&
      (original.author.principalId !== client.boot?.principalId ||
        original.author.actantId !== client.boot.actantId)
    )
      return;
    const branch = client.boot!.runtime.activity?.threads.find(
      (t) => t.id === target.threadId,
    );
    const source =
      branch?.continuation?.inputId === target.inputId &&
      branch.continuation.generation === target.generation &&
      branch.continuation.objective?.id === target.objective?.id &&
      branch.continuation.objective?.generation ===
        target.objective?.generation &&
      branch.continuationSource?.inputId === target.inputId
        ? branch.continuationSource
        : undefined;
    if (!original && !source) {
      if (rightInspector.mode === "overlay") closeInspector();
      showInput();
      setInputErrors((old) => ({
        ...old,
        [contextKey]: t("conversation.submit.supplementScopeUnconfirmed"),
      }));
      return;
    }
    dictationControls.current?.interrupt();
    const label = original
      ? branch?.kind === "execution" && branch.title !== original.body
        ? `${original.body.slice(0, 60)} · ${branch.title}`
        : original.body
      : branch!.title;
    setDraft(contextKey, {
      ...draft,
      continuation: target,
      continuationLabel: label,
      ...(source || draft.continuationSource
        ? { continuationSource: source }
        : {}),
      continuationFailure: undefined,
    });
    setInputErrors((old) => ({ ...old, [contextKey]: "" }));
    if (rightInspector.mode === "overlay") closeInspector();
    showInput();
    focusAfterSupplement();
  }
  return { send, supplement };
}
