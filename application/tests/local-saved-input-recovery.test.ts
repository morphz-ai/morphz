import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import { initialWorkspace } from "../packages/core/src/model.js";
import type { Boot } from "../apps/web/src/client.js";
import type { InputDraft } from "../apps/web/src/host/exchange-drafts.js";
import {
  saveInputLocally,
  type LocalSavedInput,
} from "../apps/web/src/local-saved-inputs.js";
import {
  discardLocalSavedInput,
  mergeFailedInputIntoDraft,
} from "../apps/web/src/data/local-saved-input-recovery.js";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => Array.from(data.keys())[index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function makeBoot(projectId: string): Boot {
  const createdAt = "2026-10-15T00:00:00.000Z";
  const workspace = initialWorkspace(createdAt);
  workspace.projects = [
    {
      ...workspace.projects[0]!,
      id: projectId,
      title: "TEST",
    },
  ];
  return {
    centerId: "center-1",
    principalId: "principal-1",
    actantId: "actant-1",
    csrfToken: "csrf-1",
    workspace,
    capabilities: {
      runtime: true,
      teamAuthentication: false,
      conversationOnFirstInput: false,
      directedInput: true,
      commentDiscussions: false,
      localFiles: false,
      agentDirectories: false,
      modelSettings: false,
      taskCompletion: false,
      browserBookmarks: false,
    },
    runtime: { ...disconnectedRuntime, configured: true, connected: true },
    activityByProject: {},
    taskRuns: {},
    localSavedInputIds: [],
    localInputSubmissions: {},
  } as unknown as Boot;
}

test("discardLocalSavedInput removes failed item while preserving sending items and rejecting dependent newConversation", () => {
  const storage = memoryStorage();
  const scope = "center-1:principal-1:actant-1";
  const projectId = "proj-1";
  const failedId = randomUUID();
  const sendingId = randomUUID();
  const firstConvId = randomUUID();
  const quoteSource = {
    kind: "message" as const,
    projectId,
    conversationId: "conv-1",
    messageId: "publication:int-1",
    inputId: "root-1",
    title: "Morphz",
    createdAt: "2026-10-15T00:00:01.000Z",
  };
  const failedEntry: LocalSavedInput = {
    commandId: failedId,
    createdAt: "2026-10-15T00:00:02.000Z",
    operation: {
      type: "record-input",
      projectId,
      conversationId: "conv-1",
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body: "SYNTHETIC_FAILED_BODY",
      targetActantId: "morphz-agent",
      dispatchMode: "interrupt",
      textQuotes: [
        {
          id: randomUUID(),
          source: quoteSource,
          text: "SYNTHETIC_QUOTED_TEXT",
          comment: "SYNTHETIC_COMMENT_PRESERVED",
        },
      ],
    },
    submission: {
      state: "failed",
      error: "引用的原消息已不可用，请检查引用后重试。",
    },
  };
  const sendingEntry: LocalSavedInput = {
    commandId: sendingId,
    createdAt: "2026-10-15T00:00:03.000Z",
    operation: {
      type: "record-input",
      projectId,
      conversationId: "conv-1",
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body: "SYNTHETIC_SENDING_BODY",
      targetActantId: "morphz-agent",
      dispatchMode: "interrupt",
    },
    submission: { state: "sending" },
  };
  saveInputLocally(storage, scope, failedEntry);
  saveInputLocally(storage, scope, sendingEntry);

  const boot = makeBoot(projectId);
  boot.localSavedInputIds = [failedId, sendingId];
  boot.localInputSubmissions = {
    [failedId]: failedEntry.submission!,
    [sendingId]: { state: "sending" },
  };
  boot.workspace.inputs = [
    {
      ...failedEntry.operation,
      id: failedId,
      author: { principalId: boot.principalId, actantId: boot.actantId },
      status: "recorded",
      createdAt: failedEntry.createdAt,
    } as unknown as Boot["workspace"]["inputs"][number],
    {
      ...sendingEntry.operation,
      id: sendingId,
      author: { principalId: boot.principalId, actantId: boot.actantId },
      status: "recorded",
      createdAt: sendingEntry.createdAt,
    } as unknown as Boot["workspace"]["inputs"][number],
  ];

  // Refuses removing sending entry
  const sendingAttempt = discardLocalSavedInput(storage, scope, boot, sendingId);
  assert.equal(sendingAttempt.ok, false);

  // Refuses removing newConversation entry when sibling exists
  const convFirst: LocalSavedInput = {
    commandId: firstConvId,
    createdAt: "2026-10-15T00:00:04.000Z",
    operation: {
      type: "record-input",
      projectId,
      conversationId: "conv-new",
      newConversation: { title: "New Conv" },
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body: "First message",
      targetActantId: "morphz-agent",
      dispatchMode: "interrupt",
    },
  };
  const convSecond: LocalSavedInput = {
    commandId: randomUUID(),
    createdAt: "2026-10-15T00:00:05.000Z",
    operation: {
      type: "record-input",
      projectId,
      conversationId: "conv-new",
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body: "Second message",
      targetActantId: "morphz-agent",
      dispatchMode: "interrupt",
    },
  };
  saveInputLocally(storage, scope, convFirst);
  saveInputLocally(storage, scope, convSecond);
  assert.equal(discardLocalSavedInput(storage, scope, boot, firstConvId).ok, false);

  // Removes failed entry cleanly and keeps sending entry intact
  const result = discardLocalSavedInput(storage, scope, boot, failedId);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("expected ok");
  assert.equal(result.entry.commandId, failedId);
  assert.ok(!result.boot.localSavedInputIds.includes(failedId));
  assert.ok(result.boot.localSavedInputIds.includes(sendingId));
  assert.equal(result.boot.localInputSubmissions[sendingId]?.state, "sending");
});

test("mergeFailedInputIntoDraft restores comments, quotes, and body without overwriting newer draft text", () => {
  const q1 = {
    id: randomUUID(),
    source: {
      kind: "message" as const,
      projectId: "p1",
      conversationId: "c1",
      messageId: "publication:a1",
      inputId: "r1",
      title: "Morphz",
      createdAt: "2026-10-15T00:00:01.000Z",
    },
    text: "SYNTHETIC_QUOTE_1",
    comment: "SYNTHETIC_COMMENT_1",
  };
  const op: LocalSavedInput["operation"] = {
    type: "record-input",
    projectId: "p1",
    conversationId: "c1",
    artifactId: null,
    artifactRevision: null,
    selection: "",
    body: "FAILED_BODY",
    targetActantId: "morphz-agent",
    textQuotes: [q1],
  };

  const empty: InputDraft = { body: "", selection: "", revision: null };
  const mergedEmpty = mergeFailedInputIntoDraft(empty, op);
  assert.equal(mergedEmpty.body, "FAILED_BODY");
  assert.equal(mergedEmpty.textQuotes?.length, 1);
  assert.equal(mergedEmpty.textQuotes![0]!.comment, "SYNTHETIC_COMMENT_1");

  const withDraft: InputDraft = {
    body: "NEWER_TYPED_DRAFT",
    selection: "",
    revision: null,
    textQuotes: [{ ...q1, id: randomUUID() }],
  };
  const mergedWithDraft = mergeFailedInputIntoDraft(withDraft, op);
  assert.equal(mergedWithDraft.body, "NEWER_TYPED_DRAFT\n\nFAILED_BODY");
  assert.equal(mergedWithDraft.textQuotes?.length, 1);
});
