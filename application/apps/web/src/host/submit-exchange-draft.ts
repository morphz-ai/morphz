import { taskDirectoryProofsFor } from "../../../../packages/core/src/execution-files.js";
import { t } from "../i18n/index.js";
import type { ConditionalInterrupt } from "../../../../packages/core/src/composer-preferences.js";
import type { SessionPermissionsUpdate } from "../../../../packages/core/src/session-permissions.js";
import {
  discussionId,
  type Artifact,
  type InputDispatchMode,
  type Operation,
  type Receipt,
  type RecordedInput,
} from "../../../../packages/core/src/model.js";
import type { DirectoryGrant } from "../../../../packages/core/src/local-files.js";
import { quotedInputText } from "../../../../packages/core/src/text-quotes.js";
import type { ReadingSurface } from "../reading-context-model.js";
import type { ConversationDraft, InputDraft } from "./exchange-drafts.js";
import { inputSurfaceContext } from "./input-surface-association.js";
import {
  inputApplicationReference,
  type InputApplicationInstance,
} from "./input-application-reference.js";
import { parseCognitiveAppObjectLocator } from "../../../../packages/core/src/cognitive-app-object-locator.js";
import {
  guardCognitiveAppApplicationCommand,
  parseCognitiveAppApplicationTarget,
  sameCognitiveAppApplicationTarget,
} from "../../../../packages/core/src/cognitive-app-application-target.js";
import {
  parseCognitiveSurfaceContext,
  type CognitiveSurfaceContext,
} from "../../../../packages/core/src/cognitive-app-surface-context.js";
import { parseWireJson } from "../../../../packages/cognitive-app-sdk/src/protocol.js";
import { parseDomainAuthority } from "../../../../packages/cognitive-app-sdk/src/domain-wire.js";
import type { SessionEvaluationDefaults } from "../../../../packages/core/src/session-evaluation.js";
import {
  cognitiveWorkSurfaceKey,
  type CognitiveWorkSurface,
} from "./work-surface.js";

type RecordInput = Extract<Operation, { type: "record-input" }>;
export type ExchangeSubmissionResult = {
  kind: "input" | "supplement" | "annotation" | "task-result";
  receipt: Receipt;
};
export type ExchangeSubmissionContext = {
  projectId: string;
  conversationId: string;
  firstConversation: ConversationDraft | undefined;
  artifact: Pick<Artifact, "id" | "revision"> | undefined;
  activeInstance: InputApplicationInstance | undefined;
  browserPage: RecordInput["browser"] | null;
  readingExpected: boolean;
  currentReading: ReadingSurface | null;
  cognitiveSurface?: CognitiveWorkSurface | null;
  cognitiveSurfaceContext?: CognitiveSurfaceContext | null;
  canAuthorizeDirectories: boolean;
  directoryScope: string;
  directoryState: { scope: string; ready: boolean; grants: DirectoryGrant[] };
  capabilities: {
    directedInput: boolean | undefined;
    conversationOnFirstInput: boolean | undefined;
    runtimeConfigured: boolean | undefined;
  };
};
export type ExchangeSubmissionPorts = {
  prepareBrowserDefault?(
    initialSessionEvaluation?: SessionEvaluationDefaults,
  ): Promise<void | string>;
  prepareBrowserFiles?(
    files: NonNullable<InputDraft["browserFiles"]>,
    workspace?: InputDraft["browserWorkspace"],
    initialSessionEvaluation?: SessionEvaluationDefaults,
  ): Promise<NonNullable<RecordInput["executionFiles"]>>;
  execute(
    operation: Operation,
    dispatch?: boolean,
    applicationInstanceId?: undefined,
    commandId?: string,
    onInputStaged?: (inputId: string) => void,
  ): Promise<Receipt>;
  profile: {
    flush(): Promise<void>;
    assertCurrentScope(): void;
  };
  evaluation?: {
    prepareInput(): Promise<SessionEvaluationDefaults | undefined>;
  };
  execution?: {
    executionTargetId?: string;
    targetExplicit?: boolean;
    permissionMode?: NonNullable<SessionPermissionsUpdate["permissionMode"]>;
  };
  interruption?: () => Promise<ConditionalInterrupt>;
  isCurrentSurface(): boolean;
  originalInput(id: string): RecordedInput | undefined;
  persistSupplement(
    command: NonNullable<InputDraft["pendingSupplement"]>,
  ): void;
  onInputStaged(inputId: string): void;
  onResolved(result: ExchangeSubmissionResult): void;
  onRejected(error: unknown): void;
  onSettled(): void;
};

/** Submit a captured render's request through the existing typed gateway.
 * Owns admission/order/payload, not storage, UI state, navigation or authority.
 * `captured` is the Host's original shallow snapshot; reading capture mutates
 * that same object at the original point. Retry payloads and outbox persistence
 * remain with their existing owners. The original catch/finally feedback is
 * synchronous through semantic ports; no extra retry/implicit dispatch is added. */
export async function submitExchangeDraft(
  captured: InputDraft,
  asAnnotation: boolean,
  dispatchMode: InputDispatchMode,
  context: ExchangeSubmissionContext,
  ports: ExchangeSubmissionPorts,
): Promise<void> {
  const {
    projectId,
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
    capabilities,
  } = inputSurfaceContext(context, captured);
  try {
    guardCognitiveAppApplicationCommand({ operation: captured });
    const applicationSlot = Object.getOwnPropertyDescriptor(
      captured,
      "cognitiveApplication",
    );
    // Only the new source is detached here; unrelated legacy carriers keep
    // their original snapshot/budget behavior. Supplements never take a new
    // caller source: their immutable original is inherited by the backend.
    const slot = Object.getOwnPropertyDescriptor(captured, "cognitiveObject");
    if (
      (slot && (!("value" in slot) || !slot.enumerable)) ||
      (!slot && "cognitiveObject" in captured)
    )
      throw new Error(t("conversation.submit.invalidOriginalRef"));
    const cognitiveSource: CognitiveWorkSurface | undefined =
      !captured.continuation && cognitiveSurface
        ? JSON.parse(JSON.stringify(parseWireJson(cognitiveSurface)))
        : undefined;
    const ambientSurface =
      !captured.continuation &&
      !captured.taskResult &&
      !asAnnotation &&
      cognitiveSource?.kind === "view" &&
      cognitiveSurfaceContext &&
      cognitiveSurfaceContext.appId === cognitiveSource.authority.appId &&
      cognitiveSurfaceContext.viewId === cognitiveSource.viewId
        ? parseCognitiveSurfaceContext(cognitiveSurfaceContext)
        : undefined;
    const cognitiveApplication =
      !captured.continuation && applicationSlot?.value !== undefined
        ? parseCognitiveAppApplicationTarget(applicationSlot.value)
        : ambientSurface && cognitiveSource?.kind === "view"
          ? parseCognitiveAppApplicationTarget({
              connectionId: cognitiveSource.connectionId,
              authority: cognitiveSource.authority,
            })
          : undefined;
    const cognitiveObject =
      !captured.continuation && !captured.taskResult && !asAnnotation
        ? slot?.value !== undefined
          ? parseCognitiveAppObjectLocator(slot.value)
          : cognitiveSource?.kind === "original"
            ? parseCognitiveAppObjectLocator(cognitiveSource.locator)
            : undefined
        : undefined;
    const cognitive = !!(
      cognitiveSource ||
      cognitiveObject ||
      cognitiveApplication
    );
    if (
      cognitiveSource &&
      cognitiveSource.kind !== "view" &&
      cognitiveSource.kind !== "original"
    )
      throw new Error(t("conversation.submit.invalidOriginalScope"));
    if (cognitiveSource?.kind === "view")
      parseDomainAuthority(cognitiveSource.authority);
    if (cognitiveSource?.kind === "original")
      parseCognitiveAppObjectLocator(cognitiveSource.locator);
    if (
      cognitiveSource &&
      projectId !==
        (cognitiveSource.kind === "original"
          ? cognitiveSource.locator.projectId
          : cognitiveSource.projectId)
    )
      throw new Error(t("conversation.submit.changedOriginalScope"));
    if (
      cognitiveObject &&
      (cognitiveObject.projectId !== projectId ||
        (cognitiveSource?.kind === "original" &&
          cognitiveWorkSurfaceKey({
            kind: "original",
            locator: cognitiveObject,
          }) !== cognitiveWorkSurfaceKey(cognitiveSource)) ||
        (cognitiveSource?.kind === "view" &&
          (cognitiveSource.projectId !== cognitiveObject.projectId ||
            cognitiveSource.connectionId !== cognitiveObject.connectionId ||
            JSON.stringify(parseDomainAuthority(cognitiveSource.authority)) !==
              JSON.stringify(cognitiveObject.authority))))
    )
      throw new Error(t("conversation.submit.changedOriginalScope"));
    if (
      cognitiveApplication &&
      ((cognitiveObject &&
        !sameCognitiveAppApplicationTarget(cognitiveApplication, {
          connectionId: cognitiveObject.connectionId,
          authority: cognitiveObject.authority,
        })) ||
        (cognitiveSource &&
          !sameCognitiveAppApplicationTarget(
            cognitiveApplication,
            cognitiveSource.kind === "original"
              ? {
                  connectionId: cognitiveSource.locator.connectionId,
                  authority: cognitiveSource.locator.authority,
                }
              : {
                  connectionId: cognitiveSource.connectionId,
                  authority: cognitiveSource.authority,
                },
          )))
    )
      throw new Error(t("conversation.submit.appTargetMismatch"));
    if (
      cognitive &&
      (asAnnotation ||
        captured.taskResult ||
        artifact ||
        captured.revision !== null ||
        captured.selection ||
        captured.reading ||
        captured.scriptGeneration)
    )
      throw new Error(t("conversation.submit.existingOtherRequest"));
    if (
      cognitiveApplication &&
      (captured.annotation ||
        captured.pendingSupplement ||
        captured.continuationFailure ||
        captured.page !== undefined)
    )
      throw new Error(t("conversation.submit.existingSpecialRequest"));
    if (
      !asAnnotation &&
      !captured.continuation &&
      !captured.taskResult &&
      !captured.scriptGeneration &&
      !cognitive &&
      !captured.reading &&
      !captured.selection &&
      !captured.textQuotes?.length &&
      !captured.skipReading &&
      readingExpected
    ) {
      const focus = currentReading?.capture();
      if (!focus)
        throw new Error(t("conversation.submit.readingUnavailable"));
      captured.reading = structuredClone(focus.reference);
      captured.revision = currentReading!.revision;
      captured.selection = focus.selected ? focus.reference.quote : "";
    }
    if (
      !captured.continuation &&
      canAuthorizeDirectories &&
      (directoryState.scope !== directoryScope || !directoryState.ready)
    )
      throw new Error(t("conversation.submit.dirGrantPending"));
    if (
      asAnnotation &&
      (!artifact || !captured.selection || !captured.revision)
    )
      throw new Error(t("conversation.submit.selectionInvalid"));
    if (
      !captured.continuation &&
      (asAnnotation || captured.taskResult) &&
      captured.attachments?.length
    )
      throw new Error(t("conversation.submit.noAttachmentsForAnnotation"));
    const browserInput =
      captured.browserFiles?.length || captured.browserWorkspace;
    if (
      (browserInput || captured.executionFiles?.length) &&
      (captured.continuation ||
        captured.taskResult ||
        asAnnotation ||
        artifact ||
        activeInstance ||
        cognitive ||
        captured.scriptGeneration)
    )
      throw new Error(t("conversation.submit.noLocalFilesInInput"));
    let result: ExchangeSubmissionResult;
    if (captured.continuation) {
      const original = captured.continuationSource
        ? undefined
        : ports.originalInput(captured.continuation.inputId);
      const source =
        captured.continuationSource ??
        (original
          ? {
              inputId: original.id,
              projectId: original.projectId,
              conversationId: discussionId(original),
              artifactId: original.artifactId,
              artifactRevision: original.artifactRevision,
              targetActantId: original.targetActantId,
            }
          : undefined);
      if (
        (!source || source.inputId !== captured.continuation.inputId) &&
        !captured.pendingSupplement
      )
        throw new Error(t("conversation.submit.supplementScopeMissing"));
      if (!capabilities.directedInput || !capabilities.runtimeConfigured)
        throw new Error(t("conversation.submit.directedUnsupported"));
      const command = captured.pendingSupplement ?? {
        commandId: crypto.randomUUID(),
        operation: {
          type: "record-input" as const,
          continuation: captured.continuation,
          projectId: source!.projectId,
          conversationId: source!.conversationId,
          artifactId: source!.artifactId,
          artifactRevision: source!.artifactRevision,
          selection: "",
          body: captured.body,
          ...(captured.textQuotes?.length
            ? { textQuotes: captured.textQuotes }
            : {}),
          targetActantId: source!.targetActantId,
          ...(captured.attachments?.length
            ? { attachments: captured.attachments }
            : {}),
        },
      };
      // Preserve before transport: an uncertain receipt must reuse these bytes.
      ports.persistSupplement(command);
      const receipt = await ports.execute(
        command.operation,
        true,
        undefined,
        command.commandId,
      );
      result = { kind: "supplement", receipt };
    } else if (captured.taskResult && !asAnnotation) {
      if (captured.taskResult.taskId !== artifact?.id)
        throw new Error(t("conversation.submit.returnToTaskForResult"));
      const receipt = await ports.execute({
        type: "respond-task",
        taskId: captured.taskResult.taskId,
        expectedRevision: captured.taskResult.revision,
        body: quotedInputText(captured.body, captured.textQuotes),
      });
      result = { kind: "task-result", receipt };
    } else if (
      asAnnotation &&
      artifact &&
      captured.selection &&
      captured.revision
    ) {
      const receipt = await ports.execute({
        type: "annotate",
        artifactId: artifact.id,
        artifactRevision: captured.revision,
        quote: captured.selection,
        ...(captured.page ? { page: captured.page } : {}),
        body: quotedInputText(captured.body, captured.textQuotes),
      });
      result = { kind: "annotation", receipt };
    } else {
      if (firstConversation && !capabilities.conversationOnFirstInput)
        throw new Error(t("conversation.submit.newConversationUnsupported"));
      // Only a new, admitted conversation input may bind local files.
      // The existing Profile and surface checks below fence the async result
      // before the immutable input is staged or sent.
      if (browserInput && !ports.prepareBrowserFiles)
        throw new Error(t("conversation.submit.browserWorkspaceOffline"));
      // The Browser binding can create the Runtime Session for a first send.
      // Resolve its model policy before that creation.
      await ports.profile.flush();
      const initialSessionEvaluation = await ports.evaluation?.prepareInput();
      let connectedBrowser: void | string = undefined;
      if (!ports.execution?.executionTargetId && !browserInput && ports.prepareBrowserDefault) {
        try {
          connectedBrowser = await ports.prepareBrowserDefault(initialSessionEvaluation);
        } catch {
          // A Browser connection is only required when the input carries its files.
        }
      }
      const executionFiles = [
        ...(captured.executionFiles ?? []),
        ...(browserInput
          ? await ports.prepareBrowserFiles!(
              captured.browserFiles ?? [],
              captured.browserWorkspace,
              firstConversation ? initialSessionEvaluation : undefined,
            )
          : []),
      ];
      const taskDirectoryProofs = taskDirectoryProofsFor(
        executionFiles,
        captured.desktopFileSources,
      );
      const fileTargets = new Set(executionFiles.map((file) => file.targetId));
      const selectedTarget = ports.execution?.executionTargetId;
      if (fileTargets.size > 1 ||
        (ports.execution?.targetExplicit && selectedTarget && fileTargets.size && !fileTargets.has(selectedTarget)))
        throw new Error(t("conversation.submit.fileNodeMismatch"));
      const executionTargetId = executionFiles[0]?.targetId || selectedTarget || connectedBrowser;
      const interruptIfPending = await ports.interruption?.();
      ports.profile.assertCurrentScope();
      if (!ports.isCurrentSurface())
        throw new Error(t("conversation.submit.scopeSwitched"));
      const receipt = await ports.execute(
        {
          type: "record-input",
          dispatchMode,
          ...(executionTargetId ? { executionTargetId } : {}),
          ...(ports.execution?.permissionMode ? { permissionMode: ports.execution.permissionMode } : {}),
          ...(interruptIfPending ? { interruptIfPending } : {}),
          ...(ports.evaluation
            ? {
                ...(initialSessionEvaluation ? { initialSessionEvaluation } : {}),
                ...(captured.requestEvaluation?.model
                  ? { model: captured.requestEvaluation.model }
                  : {}),
                ...(captured.requestEvaluation?.reasoningEffort
                  ? { reasoningEffort: captured.requestEvaluation.reasoningEffort }
                  : {}),
              }
            : {
                ...(captured.model ? { model: captured.model } : {}),
                ...(captured.reasoningEffort
                  ? { reasoningEffort: captured.reasoningEffort }
                  : {}),
              }),
          projectId,
          conversationId,
          ...(firstConversation
            ? { newConversation: { title: firstConversation.title } }
            : {}),
          ...(inputApplicationReference(activeInstance, cognitive)
            ? {
                application: inputApplicationReference(
                  activeInstance,
                  cognitive,
                ),
              }
            : {}),
          artifactId: artifact?.id ?? null,
          artifactRevision: artifact
            ? (captured.revision ?? artifact.revision)
            : null,
          selection: captured.selection,
          ...(cognitiveObject ? { cognitiveObject } : {}),
          ...(cognitiveApplication ? { cognitiveApplication } : {}),
          ...(ambientSurface ? { cognitiveSurface: ambientSurface } : {}),
          ...(captured.reading ? { reading: captured.reading } : {}),
          body: captured.body,
          ...(captured.textQuotes?.length
            ? { textQuotes: captured.textQuotes }
            : {}),
          ...(captured.scriptGeneration
            ? { scriptGeneration: captured.scriptGeneration }
            : {}),
          ...(canAuthorizeDirectories &&
          (!executionTargetId || executionTargetId === "target-default") &&
          directoryState.grants.length
            ? { directories: directoryState.grants }
            : {}),
          ...(captured.attachments?.length
            ? { attachments: captured.attachments }
            : {}),
          ...(executionFiles.length ? { executionFiles } : {}),
          ...(taskDirectoryProofs.length ? { taskDirectoryProofs } : {}),
          ...(browserPage &&
          !cognitive &&
          activeInstance?.applicationId === "morphz.browser"
            ? {
                browser: {
                  pageId: browserPage.pageId,
                  epoch: browserPage.epoch,
                  url: browserPage.url,
                  title: browserPage.title,
                },
              }
            : {}),
          ...(captured.intent ? { intent: captured.intent } : {}),
          targetActantId: "morphz-agent",
        },
        !!capabilities.runtimeConfigured,
        undefined,
        firstConversation?.inputId,
        ports.onInputStaged,
      );
      result = { kind: "input", receipt };
    }
    // Run receipt feedback in the execute continuation, before returning to the
    // Host's finally/catch. It is not a persisted success or a fabricated reply.
    ports.onResolved(result);
  } catch (error) {
    ports.onRejected(error);
  } finally {
    ports.onSettled();
  }
}
