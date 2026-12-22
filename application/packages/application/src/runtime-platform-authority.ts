import { randomBytes } from "node:crypto";
import { z } from "zod";
import { channelInputFormat } from "./session-io.js";
import type { HostInvocation } from "./agent-tools.js";
import {
  resolveRuntimeInvocationEvidence,
  type DelegatedSource,
  type RuntimeInputEvidenceReader,
  type TaskSourceEvidenceReader,
} from "./runtime-input-evidence.js";
import type { TaskRunAdmission } from "../../platform/src/task-run-admission.js";
import {
  PlatformStorageError,
  type CollaboratorGrant,
  type PlatformActor,
  type PlatformAuthorityVerifier,
  type ReaderInput,
  type SharedMemberGrant,
} from "../../platform/src/store.js";

export type RuntimePlatformIdentity = {
  tenantId: string;
  principalId: string;
  humanActantId: string;
  agentActantId: string;
  channelPrincipalId?: string;
  collaborator?: CollaboratorGrant;
  sharedMember?: SharedMemberGrant;
};

const storedString = z.object({
  type: z.literal("string"),
  value: z.string().min(1),
});
const storedObject = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ type: z.literal("object"), value: z.object(shape) });
const storedReaderInput = z.object({
  request: z.object({
    client_metadata: storedObject({
      kind: z.object({ value: z.literal("morphz.platform-input") }),
      source: storedObject({
        projectId: storedString,
        conversationId: storedString,
        author: storedObject({
          principalId: storedString,
          actantId: storedString,
        }),
        channelOrigin: storedObject({
          channel: storedString,
          accountId: storedString,
        }).optional(),
      }),
    }),
    message: z.object({
      format: z.object({ version: z.string() }),
      content: z.object({
        value: storedObject({
          channel_origin: storedObject({
            channel: storedString,
            account_id: storedString,
          }).optional(),
        }),
      }),
    }),
  }),
});

function verifiedInputConversation(
  source: Extract<
    Awaited<ReturnType<typeof resolveRuntimeInvocationEvidence>>,
    { kind: "input" }
  >,
  identity: RuntimePlatformIdentity,
):
  | {
      conversationId: string;
      channelOrigin?: { channel: string; accountId: string };
    }
  | undefined {
  if (source.delegatedOriginContextId || identity.collaborator) return;
  const parsed = storedReaderInput.safeParse(
    source.inputEvent.payload.session_io,
  );
  if (!parsed.success) return;
  const { client_metadata, message } = parsed.data.request;
  const metadata = client_metadata.value.source.value;
  if (
    metadata.projectId.value !== source.projectId ||
    metadata.author.value.principalId.value !== identity.principalId ||
    metadata.author.value.actantId.value !== identity.humanActantId
  )
    return;
  const origin = metadata.channelOrigin?.value;
  const visible = message.content.value.value.channel_origin?.value;
  const channelFormat = message.format.version === channelInputFormat.version;
  if (!origin) {
    if (visible || channelFormat || source.inputId.startsWith("chin_")) return;
    return { conversationId: metadata.conversationId.value };
  }
  if (
    (channelFormat && !visible) ||
    (visible &&
      (visible.channel.value !== origin.channel.value ||
        visible.account_id.value !== origin.accountId.value))
  )
    return;
  return {
    conversationId: metadata.conversationId.value,
    channelOrigin: {
      channel: origin.channel.value,
      accountId: origin.accountId.value,
    },
  };
}

// This only narrows an already verified input. A channel hint cannot grant
// access: Platform also needs the exact inbound receipt and live owner binding.
function readerInput(
  source: Extract<
    Awaited<ReturnType<typeof resolveRuntimeInvocationEvidence>>,
    { kind: "input" }
  >,
  identity: RuntimePlatformIdentity,
): ReaderInput | undefined {
  if (source.delegatedOriginContextId || identity.collaborator || identity.sharedMember) return;
  const parsed = storedReaderInput.safeParse(
    source.inputEvent.payload.session_io,
  );
  if (!parsed.success) return;
  const { client_metadata, message } = parsed.data.request;
  const metadata = client_metadata.value.source.value;
  if (
    metadata.projectId.value !== source.projectId ||
    metadata.author.value.principalId.value !== identity.principalId ||
    metadata.author.value.actantId.value !== identity.humanActantId
  )
    return;
  const origin = metadata.channelOrigin?.value;
  const visible = message.content.value.value.channel_origin?.value;
  const channelFormat = message.format.version === channelInputFormat.version;
  if (!origin) {
    if (visible || channelFormat || source.inputId.startsWith("chin_")) return;
    return { kind: "direct" };
  }
  if (
    (channelFormat && !visible) ||
    (visible &&
      (visible.channel.value !== origin.channel.value ||
        visible.account_id.value !== origin.accountId.value))
  )
    return;
  return {
    kind: "channel",
    accountId: origin.accountId.value,
    channel: origin.channel.value,
    conversationId: metadata.conversationId.value,
    sessionId: source.sessionId,
    runtimePrincipalId:
      identity.channelPrincipalId ?? source.runtimePrincipalId,
  };
}

type IssuedSource =
  | {
      kind: "input";
      inputId: string;
      projectId: string;
      claimedHumanActantId: string;
    }
  | { kind: "task-run"; admission: TaskRunAdmission };

type Issued = {
  readerInput?: ReaderInput;
  runtimePrincipalId: string;
  runtimeAgentId: string;
  source: IssuedSource;
  identity: RuntimePlatformIdentity;
  expiresAt: number;
};

type TaskRunAuthority = {
  sourceEventForRuntime?: TaskSourceEvidenceReader;
  admissionForRuntime(
    sessionId: string,
    scheduleId: string,
  ): Promise<TaskRunAdmission>;
  identityForTaskRun(
    runtimePrincipalId: string,
    runtimeAgentId: string,
    admission: TaskRunAdmission,
  ): Promise<RuntimePlatformIdentity | null>;
};

/** Host-only, one-invocation credentials. This is not a user token and is
 * never serialized into a model prompt or persisted as a Runtime message.
 */
export class RuntimePlatformAuthority {
  private readonly issued = new Map<string, Issued>();

  constructor(
    private readonly evidence: RuntimeInputEvidenceReader,
    private readonly identityForRuntimePrincipal: (
      runtimePrincipalId: string,
      runtimeAgentId: string,
      projectId: string,
      inputId: string,
      claimedHumanActantId: string,
    ) => Promise<RuntimePlatformIdentity | null>,
    private readonly options: {
      now?: () => number;
      taskRuns?: TaskRunAuthority;
      authorizeInputAction?: (
        actor: PlatformActor,
        inputId: string,
        projectId: string,
        action: string,
      ) => Promise<void>;
    } = {},
  ) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private async currentIdentity(
    runtimePrincipalId: string,
    runtimeAgentId: string,
    source: IssuedSource,
  ) {
    return source.kind === "input"
      ? this.identityForRuntimePrincipal(
          runtimePrincipalId,
          runtimeAgentId,
          source.projectId,
          source.inputId,
          source.claimedHumanActantId,
        )
      : this.options.taskRuns?.identityForTaskRun(
          runtimePrincipalId,
          runtimeAgentId,
          source.admission,
        );
  }

  async withInvocation<T>(
    route: HostInvocation,
    work: (
      actor: PlatformActor,
      scope: {
        kind: "input" | "task-run";
        projectId: string;
        inputId: string | null;
        conversationId?: string;
        channelOrigin?: { channel: string; accountId: string };
        delegatedOriginContextId?: string;
      },
      identity: RuntimePlatformIdentity,
      authorizeAction?: (action: string) => Promise<void>,
    ) => Promise<T>,
    delegatedSource?: DelegatedSource,
  ): Promise<T> {
    const source = await resolveRuntimeInvocationEvidence(
      route,
      this.evidence,
      this.options.taskRuns?.admissionForRuntime,
      this.options.taskRuns?.sourceEventForRuntime,
      delegatedSource,
    );
    const issuedSource: IssuedSource =
      source.kind === "input"
        ? {
            kind: "input",
            inputId: source.inputId,
            projectId: source.projectId,
            claimedHumanActantId: source.claimedActantId,
          }
        : { kind: "task-run", admission: source.admission };
    const identity = await this.currentIdentity(
      source.runtimePrincipalId,
      route.agent_id,
      issuedSource,
    );
    const expectedHuman =
      issuedSource.kind === "input"
        ? issuedSource.claimedHumanActantId
        : issuedSource.admission.humanActantId;
    if (
      !identity ||
      identity.humanActantId !== expectedHuman ||
      (issuedSource.kind === "task-run" &&
        (identity.tenantId !== issuedSource.admission.tenantId ||
          identity.principalId !== issuedSource.admission.principalId))
    )
      throw new PlatformStorageError(
        "forbidden",
        "发起来源的 Human 身份已失效或与 Runtime 身份不符。",
      );
    const credential = randomBytes(32).toString("hex");
    this.issued.set(credential, {
      readerInput: source.kind === "input" ? readerInput(source, identity) : undefined,
      runtimePrincipalId: source.runtimePrincipalId,
      runtimeAgentId: route.agent_id,
      source: issuedSource,
      identity,
      expiresAt: this.now() + 60_000,
    });
    const verifiedConversation =
      source.kind === "input"
        ? verifiedInputConversation(source, identity)
        : undefined;
    try {
      const actor = { credential };
      const check = this.options.authorizeInputAction;
      return await work(
        actor,
        {
          kind: issuedSource.kind,
          projectId:
            issuedSource.kind === "input"
              ? issuedSource.projectId
              : issuedSource.admission.projectId,
          inputId:
            issuedSource.kind === "input"
              ? issuedSource.inputId
              : issuedSource.admission.sourceInputId,
          ...(verifiedConversation
            ? {
                conversationId: verifiedConversation.conversationId,
                ...(verifiedConversation.channelOrigin
                  ? { channelOrigin: verifiedConversation.channelOrigin }
                  : {}),
              }
            : {}),
          ...(source.kind === "input" && source.delegatedOriginContextId
            ? { delegatedOriginContextId: source.delegatedOriginContextId }
            : {}),
        },
        identity,
        issuedSource.kind === "input" && check
          ? (action) => check(actor, issuedSource.inputId, issuedSource.projectId, action)
          : undefined,
      );
    } finally {
      this.issued.delete(credential);
    }
  }

  /** Compose with existing application-receipt and Node verifiers. */
  verifier(
    remaining: Omit<PlatformAuthorityVerifier, "resolveActor">,
  ): PlatformAuthorityVerifier {
    return {
      ...remaining,
      resolveActor: async ({ credential }) => {
        const issued = this.issued.get(credential);
        if (!issued || this.now() >= issued.expiresAt) return null;
        const current = await this.currentIdentity(
          issued.runtimePrincipalId,
          issued.runtimeAgentId,
          issued.source,
        );
        const expectedHuman =
          issued.source.kind === "input"
            ? issued.source.claimedHumanActantId
            : issued.source.admission.humanActantId;
        if (
          !current ||
          current.tenantId !== issued.identity.tenantId ||
          current.principalId !== issued.identity.principalId ||
          current.humanActantId !== expectedHuman ||
          current.agentActantId !== issued.identity.agentActantId
        )
          return null;
        return {
          tenantId: current.tenantId,
          principalId: current.principalId,
          actantId: current.agentActantId,
          kind: "agent" as const,
          runtimeInputId:
            issued.source.kind === "input"
              ? issued.source.inputId
              : issued.source.admission.sourceInputId,
          initiatingHumanActantId: current.humanActantId,
          ...(issued.readerInput ? { readerInput: issued.readerInput } : {}),
          ...(current.collaborator ? { collaborator: current.collaborator } : {}),
          ...(current.sharedMember ? { sharedMember: current.sharedMember } : {}),
          scopeProjectId:
            issued.source.kind === "input"
              ? issued.source.projectId
              : issued.source.admission.projectId,
          ...(issued.source.kind === "task-run"
            ? {
                runtimeTaskRun: {
                  sessionId: issued.source.admission.sessionId,
                  scheduleId: issued.source.admission.request.id,
                  eventId: issued.source.admission.eventId,
                },
              }
            : {}),
        };
      },
    };
  }
}
