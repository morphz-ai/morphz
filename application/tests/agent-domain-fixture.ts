import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentTools,
  type HostInvocation,
  type ToolScope,
} from "../packages/application/src/agent-tools.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  PlatformAgentTools,
  type PlatformAgentDomain,
} from "../packages/application/src/platform-agent-tools.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { IdentityCenter } from "../packages/application/src/identity.js";
import type { ReaderOcr } from "../packages/application/src/reader-ocr.js";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import type { ReadingInput } from "../packages/core/src/reader.js";
import type { ScriptGeneration } from "../packages/core/src/script-studio.js";
import type { PlatformActor } from "../packages/platform/src/store.js";
import type { LocalFiles } from "../packages/application/src/local-files.js";
import type { DirectoryGrant } from "../packages/core/src/local-files.js";
import type { InputAttachment } from "../packages/core/src/model.js";
import { storedData } from "./platform-local-input-fixture.js";

/** Real Platform, app private stores and RuntimePlatformAuthority. Only the
 * Runtime's accepted thread/event reads are controlled; no model is executed. */
export async function agentDomainFixture(
  options: {
    readUnderstanding?: PlatformAgentDomain["readUnderstanding"];
    assertProjectInputsSettled?: (projectId: string) => Promise<void>;
    additionalHumans?: { principalId: string; actantId: string }[];
    // Real HTTP login tests supply valid 64-hex credentials; other domain
    // fixtures intentionally do not establish browser login sessions.
    loginTokenForHuman?: (human: {
      principalId: string;
      actantId: string;
    }) => string;
    readerOcr?: ReaderOcr;
    localFiles?: LocalFiles;
    readAcceptedAttachment?: PlatformAgentDomain["readAcceptedAttachment"];
    readWorkspaceFile?: PlatformAgentDomain["readWorkspaceFile"];
    automationRuntime?: PlatformAgentDomain["automationRuntime"];
    prepareTaskSession?: PlatformAgentDomain["prepareTaskSession"];
    searchConversation?: PlatformAgentDomain["searchConversation"];
    storage?: Parameters<typeof openApplicationDomainsHost>[3];
    // Reuse only the generated HTTP E2E center, never a user's live database.
    existingCenter?: {
      directory: string;
      projectId: string;
      identityConfiguration?: unknown;
    };
  } = {},
) {
  const existing = options.existingCenter;
  if (
    existing &&
    (!isAbsolute(existing.directory) ||
      !basename(existing.directory).startsWith("morphz-e2e-") ||
      !lstatSync(existing.directory).isDirectory())
  )
    throw new Error("Only a generated isolated E2E center can be reused");
  const directory =
    existing?.directory ?? mkdtempSync(join(tmpdir(), "morphz-agent-domain-"));
  const filename = join(directory, "workspace.sqlite");
  const transport = new WorkspaceStore(filename, { mode: "transport" });
  const createIdentity = () =>
    existing?.identityConfiguration !== undefined
      ? new IdentityCenter(transport, existing.identityConfiguration)
      : options.additionalHumans?.length
        ? new IdentityCenter(transport, {
            version: 1,
            members: [localAccess, ...options.additionalHumans].map(
              (human) => ({
                ...human,
                loginTokenHash: createHash("sha256")
                  .update(
                    options.loginTokenForHuman?.(human) ??
                      `synthetic-login-${human.principalId}`,
                  )
                  .digest("hex"),
                enabled: true,
              }),
            ),
          })
        : undefined;
  let identity = createIdentity();
  let domains = await openApplicationDomainsHost(
    directory,
    transport,
    identity,
    options.storage,
  );
  let domainsOpen = true;
  const projectId = existing?.projectId ?? "agent-test-project";
  const roots = new Map<
    string,
    {
      route: HostInvocation;
      inputId: string;
      projectId: string;
      authorActantId: string;
      channel?: "wechat";
      channelBinding?: { accountId: string; conversationId: string };
      text: string;
      selection: string;
      reading?: ReadingInput;
      scriptGeneration?: ScriptGeneration;
      directories?: DirectoryGrant[];
      attachments?: InputAttachment[];
    }
  >();
  let resolveScope: ((route: HostInvocation, allowDelegatedReader?: boolean) => Promise<ToolScope>) | undefined;
  const delegations = new Map<string, HostInvocation>();
  type ControlledExecution = { state: string; cancelRequested: boolean };
  const executions = () =>
    (transport.serviceState("fixture-input-execution") ?? {}) as Record<
      string,
      ControlledExecution
    >;
  const setExecution = (
    inputId: string,
    state: string | null,
    cancelRequested = false,
  ) => {
    const values = executions();
    if (state === null) delete values[inputId];
    else values[inputId] = { state, cancelRequested };
    transport.saveServiceState("fixture-input-execution", values);
  };
  const titleSyncs = {
    projects: [] as string[],
    conversations: [] as string[],
  };
  const runtime = {
    teamIdentity: false,
    principalId: (id: string) => `morphz:collab:${id}`,
    bindPlatformInputAuthority() {},
    bindPlatformReadAuthority() {},
    bindMessageAttachments() {},
    bindSessionTitleResolver() {},
    async syncProjectSessionTitles(id: string) {
      titleSyncs.projects.push(id);
    },
    async syncConversationSessionTitle(id: string) {
      titleSyncs.conversations.push(id);
    },
    async assertPlatformInputActive(inputId: string) {
      // The lifecycle is controlled, but use the production delivery gate.
      // Persistence here tests Host reopen, not a real Runtime cancel RPC.
      await RuntimeBridge.prototype.assertPlatformInputActive.call(
        {
          state: {
            deliveries: Object.entries(executions()).map(([id, execution]) => ({
              inputId: id,
              platformSource: {},
              ...execution,
            })),
          },
        } as unknown as RuntimeBridge,
        inputId,
      );
    },
    assertProjectInputsSettled:
      options.assertProjectInputsSettled ??
      (async () => {
        throw new Error("此夹具未配置 Runtime 项目执行状态。");
      }),
    bindPlatformAgentScope(value: typeof resolveScope) {
      resolveScope = value;
    },
    inputEvidenceReader: () => ({
      async readThreadInputSource(sessionId: string, threadId: string) {
        const { snapshot } = await this.readThread(sessionId, threadId);
        const parent = delegations.get(threadId);
        if (parent) {
          const root = roots.get(parent.thread_id)!;
          return {
            thread: snapshot.thread,
            source: {
              kind: "delegated-input",
              origin_context_id: parent.context_id,
              origin_session_id: parent.session_id,
              input_event: await this.readSessionEvent(parent.session_id, root.inputId),
            },
          };
        }
        return {
          thread: snapshot.thread,
          source: {
            kind: "input",
            root_thread_id: threadId,
            input_event: await this.readSessionEvent(
              sessionId,
              snapshot.thread.root_turn_id,
            ),
          },
        };
      },
      async readThread(sessionId: string, threadId: string) {
        const root = roots.get(threadId);
        if (!root || root.route.session_id !== sessionId)
          throw new Error("Unknown fixture thread");
        return {
          snapshot: {
            thread: {
              id: threadId,
              session_id: sessionId,
              context_id: root.route.context_id,
              root_turn_id: root.inputId,
              initiating_principal_id: root.route.principal_id,
              agent_id: root.route.agent_id,
              executor_kind: "agent",
              executor_id: null,
            },
          },
        };
      },
      async readSessionEvent(sessionId: string, eventId: string) {
        const root = [...roots.values()].find(
          (entry) =>
            entry.inputId === eventId && entry.route.session_id === sessionId,
        );
        if (!root) throw new Error("Unknown fixture input");
        return {
          id: eventId,
          actor: "Session-Client",
          type: "session_message",
          topic: "chat/user_message",
          payload: {
            session_id: sessionId,
            context_id: root.route.context_id,
            principal_id: root.route.principal_id,
            client_message_id: root.inputId,
            session_io: {
              request: {
                io_version: "1",
                client_message_id: root.inputId,
                client_metadata: storedData({
                  kind: "morphz.platform-input",
                  source: {
                    projectId: root.projectId,
                    author: localAccess,
                    conversationId: root.channelBinding?.conversationId ?? root.projectId,
                    ...(root.channelBinding ? {
                      channelOrigin: { channel: root.channel, accountId: root.channelBinding.accountId },
                    } : {}),
                  },
                }),
                message: {
                  format: { id: "morphz.application.input", version: root.channel ? "17" : "1" },
                  content: {
                    encoding: "json",
                    value: storedData({
                      input_id: root.inputId,
                      workspace_id: root.projectId,
                      author_actant_id: root.authorActantId,
                      ...(root.channel ? { channel_origin: { channel: root.channel, account_id: root.channelBinding?.accountId ?? "wx-test" } } : {}),
                      text: root.text,
                      selection: root.selection,
                      ...(root.directories
                        ? { directories: root.directories }
                        : {}),
                      ...(root.attachments
                        ? { attachments: root.attachments }
                        : {}),
                      ...(root.reading ? { reading: root.reading } : {}),
                      ...(root.scriptGeneration
                        ? { scriptGeneration: root.scriptGeneration }
                        : {}),
                    }),
                  },
                },
              },
            },
          },
        };
      },
    }),
  } as unknown as RuntimeBridge;
  const withHuman = <T>(work: (actor: PlatformActor) => Promise<T>) =>
    domains.work.authority.withSession(localAccess, () => {}, work);
  // The caller cannot close the fixture until construction returns. Do not
  // strand a PostgreSQL pool or a background worker on a failed binding.
  let bound: ReturnType<typeof domains.bindRuntime>;
  try {
    await withHuman(async (actor) => {
      if (existing) await domains.content.platform.getProject(actor, projectId);
      else
        await domains.work.service.createProject(actor, {
          commandId: randomUUID(),
          projectId,
          title: "Agent 正式领域测试",
        });
    });
    bound = domains.bindRuntime(runtime);
  } catch (error) {
    try {
      await domains.close();
    } finally {
      transport.close();
      if (!existing) rmSync(directory, { recursive: true, force: true });
    }
    throw error;
  }
  const input = (
    ownerProjectId = projectId,
    text = "合成的已接收请求",
    selection = "",
    reading?: ReadingInput,
    source?: {
      inputId?: string;
      collaborator?: { principal_id: string; actant_id: string };
      channel?: "wechat";
      channelBinding?: { accountId: string; conversationId: string };
      scriptGeneration?: ScriptGeneration;
      directories?: DirectoryGrant[];
      attachments?: InputAttachment[];
    },
  ) => {
    const inputId =
      source?.inputId ?? `input_${randomUUID().replaceAll("-", "")}`;
    const route: HostInvocation = {
      job_id: "fixture-job",
      tool_call_id: "fixture-call",
      session_id: source?.channelBinding?.conversationId ?? "fixture-shared-session",
      context_id: "fixture-shared-context",
      principal_id: source?.collaborator
        ? `morphz:collab:${source.collaborator.principal_id}`
        : "fixture-runtime-human",
      agent_id: "fixture-runtime-agent",
      thread_id: `thread_${inputId}`,
      target_id: "fixture-target",
    };
    roots.set(route.thread_id, {
      route,
      inputId,
      projectId: ownerProjectId,
      authorActantId: source?.collaborator?.actant_id ?? localAccess.actantId,
      ...(source?.channel ? { channel: source.channel } : {}),
      ...(source?.channelBinding ? { channelBinding: source.channelBinding } : {}),
      text,
      selection,
      ...(source?.directories
        ? { directories: structuredClone(source.directories) }
        : {}),
      ...(source?.attachments
        ? { attachments: structuredClone(source.attachments) }
        : {}),
      ...(reading ? { reading: structuredClone(reading) } : {}),
      ...(source?.scriptGeneration
        ? { scriptGeneration: structuredClone(source.scriptGeneration) }
        : {}),
    });
    setExecution(inputId, "running");
    return route;
  };
  const route = input();
  const readAcceptedInput = async (invocation: HostInvocation) => {
    const root = roots.get(invocation.thread_id);
    if (!root) throw new Error("Unknown fixture input");
    return {
      input_id: root.inputId,
      workspace_id: root.projectId,
      conversation_id: root.projectId,
      author_actant_id: root.authorActantId,
      text: root.text,
      selection: root.selection,
      ...(root.directories
        ? { directories: structuredClone(root.directories) }
        : {}),
      ...(root.attachments
        ? { attachments: structuredClone(root.attachments) }
        : {}),
      ...(root.reading ? { reading: structuredClone(root.reading) } : {}),
      ...(root.scriptGeneration
        ? { scriptGeneration: structuredClone(root.scriptGeneration) }
        : {}),
    };
  };
  const createTools = (token = "test-host-token") =>
    new AgentTools({
      token,
      resolveScope: (invocation, allowed) => resolveScope!(invocation, allowed),
      platformInput: readAcceptedInput,
      platformAgent: new PlatformAgentTools({
        authority: bound.authority,
        work: domains.work.service,
        content: domains.content,
        reader: domains.reader.service,
        readerOcr: options.readerOcr,
        localFiles: options.localFiles,
        readAcceptedAttachment: options.readAcceptedAttachment,
        readWorkspaceFile: options.readWorkspaceFile,
        automationRuntime: options.automationRuntime,
        prepareTaskSession: options.prepareTaskSession,
        inputForInvocation: readAcceptedInput,
        ...(options.searchConversation
          ? { searchConversation: options.searchConversation }
          : {}),
        ...(options.readUnderstanding
          ? { readUnderstanding: options.readUnderstanding }
          : {}),
      }),
      bookmarkDomain: { authority: bound.authority, service: bound.service },
    });
  let tools = createTools();
  return {
    directory,
    transport,
    get identity() {
      return identity;
    },
    projectId,
    route,
    titleSyncs,
    input,
    delegatedReader(parent: HostInvocation) {
      const root = roots.get(parent.thread_id)!;
      const child = input(root.projectId);
      child.context_id = "fixture-delegated-context";
      child.session_id = "fixture-delegated-session";
      delegations.set(child.thread_id, parent);
      return child;
    },
    readAcceptedInput,
    setInputExecution(
      state: string | null,
      cancelRequested = false,
      invocation: HostInvocation = route,
    ) {
      const root = roots.get(invocation.thread_id);
      if (!root) throw new Error("Unknown fixture input");
      setExecution(root.inputId, state, cancelRequested);
    },
    forgetInput(invocation: HostInvocation) {
      roots.delete(invocation.thread_id);
    },
    withHuman,
    createTools,
    withAgent<T>(
      work: (actor: PlatformActor) => Promise<T>,
      invocation: HostInvocation = route,
    ) {
      return bound.authority.withInvocation(invocation, (actor) => work(actor));
    },
    get domains() {
      return domains;
    },
    get tools() {
      return tools;
    },
    envelope(args: unknown, invocation: HostInvocation = route) {
      return {
        protocol: 1,
        tool: "host_morphz",
        invocation: {
          ...invocation,
          job_id: randomUUID(),
          tool_call_id: randomUUID(),
        },
        arguments: args,
      };
    },
    async call<T>(
      args: unknown,
      invocation: HostInvocation = route,
    ): Promise<T> {
      return (await tools.call(this.envelope(args, invocation))) as T;
    },
    async reopen() {
      await domains.unbindRuntime(bound.authority);
      await domains.close();
      domainsOpen = false;
      identity = createIdentity();
      domains = await openApplicationDomainsHost(
        directory,
        transport,
        identity,
        options.storage,
      );
      domainsOpen = true;
      bound = domains.bindRuntime(runtime);
      tools = createTools();
    },
    assertNoLegacyData() {
      const db = new DatabaseSync(filename, { readOnly: true });
      try {
        assert.deepEqual(
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('workspace','commands','assets','artifact_outputs','script_outputs')",
            )
            .all(),
          [],
        );
      } finally {
        db.close();
      }
    },
    async close() {
      if (domainsOpen) {
        await domains.unbindRuntime(bound.authority);
        await domains.close();
        domainsOpen = false;
      }
      transport.close();
      if (!existing) rmSync(directory, { recursive: true, force: true });
    },
    agentAccess: morphzAgentAccess,
  };
}
