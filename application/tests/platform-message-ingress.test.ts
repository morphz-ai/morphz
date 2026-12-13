import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Application } from "../packages/application/src/application.js";
import { createAppServer } from "../apps/service/src/http.js";
import { embeddedResources } from "../apps/desktop/application-host.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { LocalApplicationConnection } from "../packages/application/src/local-connection.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { localAccess } from "../packages/core/src/model.js";
import { scriptStudioApplication } from "../packages/core/src/applications.js";
import { evaluationMessageId } from "../packages/core/src/evaluation-result.js";
import {
  runtimeAgentTools,
  type HostInvocation,
} from "../packages/application/src/agent-tools.js";
import type { ConversationSearchPage } from "../packages/core/src/conversation-search.js";
import {
  emptyScriptBrief,
  defaultScriptExportTemplate,
  emptyScriptDraft,
} from "../packages/core/src/script-studio.js";

function storedData(value: unknown): unknown {
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "number")
    return { type: "number", value: String(value) };
  if (Array.isArray(value))
    return { type: "array", value: value.map(storedData) };
  if (typeof value === "object")
    return {
      type: "object",
      value: Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .map(([key, item]) => [key, storedData(item)]),
      ),
    };
  throw new TypeError("Unsupported Runtime fixture Data value");
}
type FixtureEvent = {
  id: string;
  sequence: number;
  timestamp: string;
  topic: string;
  actor?: string;
  payload: Record<string, unknown>;
};
type FixtureTimelineItem = {
  entry_id: string;
  visible_at: string;
  visible_at_micros: number;
  root_turn_id: string;
  attempt_id: string | null;
  display_kind: string;
  final_event: boolean;
  event: FixtureEvent;
  root_event: FixtureEvent | null;
  input_event: FixtureEvent | null;
};

/** Mirror Runtime SQL's integer-microsecond timeline independently of the
 * application's ISO parser. Immutable Event payloads retain their nanoseconds.
 */
function sqlTimelineTime(iso: string) {
  const fraction = /\.(\d+)Z$/.exec(iso)?.[1] ?? "";
  const micros =
    Date.parse(iso.replace(/\.\d+Z$/, "Z")) * 1_000 +
    Number(fraction.padEnd(6, "0").slice(0, 6));
  return {
    visible_at: iso.replace(
      /(?:\.\d+)?Z$/,
      `.${fraction.padEnd(6, "0").slice(0, 6)}Z`,
    ),
    visible_at_micros: micros,
  };
}

test("Platform-only project sends a durable Runtime input without a legacy workspace project", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-platform-input-"));
  const workspaceFile = join(directory, "workspace.sqlite");
  const workspace = new WorkspaceStore(workspaceFile, { mode: "transport" });
  const assertNoLegacyWorkspace = (filename = workspaceFile) => {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.deepEqual(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace', 'assets')",
          )
          .all(),
        [],
      );
    } finally {
      db.close();
    }
  };
  assertNoLegacyWorkspace();
  const sessions = new Map<
    string,
    { id: string; context_id: string; permission_mode: string | null }
  >();
  const events = new Map<string, FixtureEvent[]>();
  const ioSubscribers = new Map<string, Set<ServerResponse>>();
  const ioDrafts = new Map<string, Map<string, Record<string, unknown>>>();
  const publishIoSnapshot = (
    sessionId: string,
    draft: Record<string, unknown>,
  ) => {
    const current = ioDrafts.get(sessionId) ?? new Map();
    current.set(String(draft.output_id), draft);
    ioDrafts.set(sessionId, current);
    for (const response of ioSubscribers.get(sessionId) ?? [])
      response.write(`data: ${JSON.stringify(draft)}\n\n`);
  };
  const sent: Array<Record<string, unknown>> = [];
  let rootLookupReads = 0;
  const acceptedRoots = new Map<
    string,
    { sessionId: string; event: FixtureEvent }
  >();
  // Controlled current Runtime input-source proofs, independent from an
  // execution root. Actual Goal resolution is tested in Runtime itself.
  const timelineSources = new Map<string, string | null>();
  const sourceInput = (sessionId: string, rootId: unknown) => {
    const inputRoot =
      typeof rootId === "string"
        ? timelineSources.has(rootId)
          ? timelineSources.get(rootId)
          : rootId
        : null;
    return (
      [...acceptedRoots.values()].find(
        (item) => item.sessionId === sessionId && item.event.id === inputRoot,
      )?.event ?? null
    );
  };
  const approvalDecisions: string[] = [];
  let jobListReads = 0;
  let failNextMessageId: string | null = null;
  let discussionAdmission:
    { entered: () => void; gate: Promise<void> } | undefined;
  let clientMetadataAvailable = true;
  let capabilityProbeStatus = 200;
  const sentSessions = new Map<string, string>();
  const stages = new Map<
    string,
    {
      expected: string;
      size: number;
      bytes: Buffer;
      name: string;
      mime: string;
    }
  >();
  let receivedRoots: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks);
    const body =
      chunks.length &&
      request.headers["content-type"] !== "application/octet-stream"
        ? JSON.parse(Buffer.concat(chunks).toString())
        : null;
    const path = new URL(request.url!, "http://localhost").pathname;
    response.setHeader("Content-Type", "application/json");
    const send = (status: number, result: unknown) => {
      response.writeHead(status);
      response.end(JSON.stringify(result));
    };
    if (path === "/api/admin/status") return send(200, { model: "test-model" });
    if (path === "/api/session-io/capabilities") {
      if (capabilityProbeStatus !== 200)
        return send(capabilityProbeStatus, {
          error: "Temporary capability probe failure",
        });
      return send(200, {
        enabled: true,
        resources: true,
        directed_input: true,
        lanes: true,
        client_metadata: clientMetadataAvailable,
        harnesses: [scriptStudioApplication.harness],
        formats: [
          { definition: { id: "morphz.application.input", version: "4" } },
        ],
      });
    }
    if (path === "/api/sessions" && request.method === "POST") {
      const session = {
        id: body.id,
        context_id: body.mount.context_id,
        permission_mode: null,
      };
      sessions.set(session.id, session);
      return send(201, session);
    }
    const sessionId = path.split("/")[3]!;
    if (request.method === "GET" && path.endsWith("/io/stream")) {
      if (!sessions.has(sessionId))
        return send(404, { error: "Unknown Runtime session" });
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write('data: {"type":"stream.opened"}\n\n');
      const subscribers = ioSubscribers.get(sessionId) ?? new Set();
      subscribers.add(response);
      ioSubscribers.set(sessionId, subscribers);
      for (const draft of ioDrafts.get(sessionId)?.values() ?? [])
        response.write(`data: ${JSON.stringify(draft)}\n\n`);
      response.on("close", () => subscribers.delete(response));
      return;
    }
    if (
      /^\/api\/sessions\/[^/]+\/policy$/.test(path) &&
      request.method === "PATCH"
    ) {
      const session = sessions.get(sessionId);
      if (!session) return send(404, { error: "Unknown Runtime session" });
      session.permission_mode = body.permission_mode;
      return send(200, session);
    }
    if (path.endsWith("/attachment-stages") && request.method === "POST") {
      const prior = stages.get(body.stage_id);
      if (!prior)
        stages.set(body.stage_id, {
          expected: body.expected_sha256,
          size: body.size_bytes,
          bytes: Buffer.alloc(0),
          name: body.name,
          mime: body.media_type,
        });
      const stage = stages.get(body.stage_id)!;
      return send(200, {
        offset: stage.bytes.length,
        status: stage.bytes.length === stage.size ? "ready" : "uploading",
        sha256: stage.bytes.length === stage.size ? stage.expected : null,
      });
    }
    if (
      path.endsWith("/content") &&
      path.includes("/attachment-stages/") &&
      request.method === "PUT"
    ) {
      const stageId = path.split("/").at(-2)!;
      const stage = stages.get(stageId)!;
      assert.equal(
        Number(request.headers["x-morphz-upload-offset"]),
        stage.bytes.length,
      );
      stage.bytes = Buffer.concat([stage.bytes, raw]);
      assert.ok(stage.bytes.length <= stage.size);
      return send(200, {
        offset: stage.bytes.length,
        status: stage.bytes.length === stage.size ? "ready" : "uploading",
        sha256: stage.bytes.length === stage.size ? stage.expected : null,
      });
    }
    if (path.endsWith("/principal"))
      return send(200, {
        principal_id: "runtime-local-human",
        session_id: sessionId,
        context_id: sessions.get(sessionId)?.context_id,
        capabilities: [],
      });
    const attachmentPath =
      /^\/api\/sessions\/([^/]+)\/events\/([^/]+)\/attachments\/([^/]+)$/.exec(
        path,
      );
    if (request.method === "GET" && attachmentPath) {
      const root = [...acceptedRoots.values()].find(
        (item) =>
          item.sessionId === sessionId && item.event.id === attachmentPath[2],
      )?.event;
      const metadata = (
        root?.payload.attachments as
          | Array<{
              id: string;
              sha256: string;
              media_type: string;
            }>
          | undefined
      )?.find((item) => item.id === attachmentPath[3]);
      const stage =
        metadata &&
        [...stages.values()].find((item) => item.expected === metadata.sha256);
      if (!metadata || !stage)
        return send(404, { error: "attachment not found" });
      response.writeHead(200, { "Content-Type": metadata.media_type });
      response.end(stage.bytes);
      return;
    }
    if (request.method === "GET" && path.includes("/events/")) {
      const eventId = decodeURIComponent(path.split("/").at(-1)!);
      const event =
        events.get(sessionId)?.find((item) => item.id === eventId) ??
        [...acceptedRoots.values()].find(
          (accepted) =>
            accepted.sessionId === sessionId && accepted.event.id === eventId,
        )?.event;
      return event
        ? send(200, {
            event: {
              actor: "Session-Client",
              type:
                event.topic === "chat/user_message"
                  ? "session_message"
                  : "signal",
              ...event,
            },
            input_event: sourceInput(
              sessionId,
              event.topic === "chat/user_message"
                ? event.id
                : event.payload.root_turn_id,
            ),
          })
        : send(404, { error: "event not found" });
    }
    if (request.method === "GET" && path.includes("/messages/by-client-id/")) {
      rootLookupReads++;
      const inputId = decodeURIComponent(path.split("/").at(-1)!);
      const accepted = acceptedRoots.get(inputId);
      return accepted?.sessionId === sessionId
        ? send(200, { event: accepted.event })
        : send(404, { error: "message not found" });
    }
    if (request.method === "GET" && path.includes("/lanes")) {
      if (!sessions.has(sessionId))
        return send(404, { error: "session not found" });
      const items = [...acceptedRoots.values()].filter(
        (item) =>
          item.sessionId === sessionId &&
          item.event.payload.lane &&
          (item.event.payload.lane as any).source,
      );
      const descriptor = (item: (typeof items)[number]) => {
        const route = item.event.payload.lane as any;
        return {
          id: route.id,
          session_id: sessionId,
          principal_id: "runtime-local-human",
          source_event_id: item.event.id,
          source_key: route.source.key,
          title: "TEST discussion",
          preview: route.source.text,
          locator: route.source.locator,
          publish_to_session: route.publish_to_session ?? false,
          created_at_micros: Date.parse(item.event.timestamp) * 1000,
        };
      };
      if (path.endsWith("/lanes")) {
        const source = new URL(
          request.url!,
          "http://localhost",
        ).searchParams.get("source_key");
        return send(200, {
          items: items
            .filter(
              (item) =>
                !source || (item.event.payload.lane as any).source.key === source,
            )
            .map(descriptor),
          next_before: null,
        });
      }
      const id = decodeURIComponent(path.split("/").at(-1)!);
      const item = items.find(
        (item) => (item.event.payload.lane as any).id === id,
      );
      return item
        ? send(200, {
            lane: descriptor(item),
            source: (item.event.payload.lane as any).source,
          })
        : send(404, { error: "lane not found" });
    }
    if (
      request.method === "GET" &&
      (path.endsWith("/timeline") || path.includes("/timeline/entries/"))
    ) {
      if (!sessions.has(sessionId))
        return send(404, { error: "session not found" });
      const roots = [...acceptedRoots.entries()]
        .filter(([, accepted]) => accepted.sessionId === sessionId)
        .map(([inputId, accepted]) => ({ inputId, event: accepted.event }));
      const byRoot = new Map(roots.map((root) => [root.event.id, root.event]));
      const scoped = events.get(sessionId) ?? [];
      const firstVisible = new Map(
        scoped.flatMap((event) =>
          event.topic === "runtime/model_public_output" &&
          typeof event.payload.attempt_id === "string" &&
          typeof event.payload.first_visible_at === "string"
            ? [
                [
                  event.payload.attempt_id,
                  event.payload.first_visible_at,
                ] as const,
              ]
            : [],
        ),
      );
      const entries: FixtureTimelineItem[] = roots.map(
        ({ inputId, event }) => ({
          entry_id: inputId,
          ...sqlTimelineTime(event.timestamp),
          root_turn_id: event.id,
          attempt_id: null,
          display_kind: "input",
          final_event: false,
          event,
          root_event: null,
          input_event: event,
        }),
      );
      for (const event of scoped) {
        const evaluation = [
          "runtime/model_evaluation_output",
          "runtime/inference_value",
          "plan/infer_result",
        ].includes(event.topic);
        if (
          event.topic === "runtime/model_public_output" &&
          scoped.some(
            (final) =>
              ["chat/reply", "chat/outbound_message"].includes(final.topic) &&
              final.payload.attempt_id === event.payload.attempt_id,
          )
        )
          continue;
        const rootId = event.payload.root_turn_id;
        const root =
          typeof rootId === "string"
            ? (byRoot.get(rootId) ?? scoped.find((item) => item.id === rootId))
            : null;
        if (typeof rootId !== "string") continue;
        const kind = evaluation
          ? "progress"
          : ["chat/reply", "chat/outbound_message"].includes(event.topic)
            ? "reply"
            : ["chat/progress", "runtime/model_public_output"].includes(
                  event.topic,
                )
              ? "progress"
              : ["chat/runtime_error", "session/io_state"].includes(event.topic)
                ? "error"
                : null;
        if (!kind) continue;
        const text =
          event.payload.text ?? event.payload.error ?? event.payload.message;
        if (typeof text !== "string" || !text) continue;
        const attempt =
          typeof event.payload[evaluation ? "activation_id" : "attempt_id"] ===
          "string"
            ? (event.payload[
                evaluation ? "activation_id" : "attempt_id"
              ] as string)
            : null;
        // Runtime's immutable progress rows retain their Event time/id, unlike
        // the stream/final publication row. The Host must resolve first-visible
        // time from the exact public-output fact, not from this fixture.
        const publication = event.topic !== "chat/progress";
        const visible =
          (publication && attempt && firstVisible.get(attempt)) ||
          event.timestamp;
        entries.push({
          entry_id:
            publication && attempt
              ? (evaluation ? "evaluation:" : "publication:") + attempt
              : event.id,
          ...sqlTimelineTime(visible),
          root_turn_id: rootId,
          attempt_id: attempt,
          display_kind: kind,
          final_event: event.topic !== "runtime/model_public_output",
          event,
          root_event: root ?? null,
          input_event: sourceInput(sessionId, rootId),
        });
      }
      const query = new URL(request.url!, "http://localhost").searchParams;
      if (path.includes("/timeline/entries/")) {
        const entryId = decodeURIComponent(path.split("/").at(-1)!);
        const entry = entries.findLast((item) => item.entry_id === entryId);
        return entry
          ? send(200, { entry })
          : send(404, { error: "publication not found" });
      }
      const beforeTime = query.get("before_time_micros");
      const beforeId = query.get("before_entry_id");
      const limit = Math.min(100, Number(query.get("limit") ?? 100));
      const sorted = entries
        .filter((entry) => {
          const route = (entry.input_event ?? entry.root_event ?? entry.event)
            .payload.lane as
            | { id: string; publish_to_session?: boolean }
            | undefined;
          const lane = query.get("lane");
          if (lane === "main")
            return !route || route.publish_to_session === true;
          if (lane) return route?.id === lane;
          return true;
        })
        .filter(
          (entry) =>
            !beforeTime ||
            entry.visible_at_micros < Number(beforeTime) ||
            (entry.visible_at_micros === Number(beforeTime) &&
              entry.entry_id < beforeId!),
        )
        .sort(
          (a, b) =>
            b.visible_at_micros - a.visible_at_micros ||
            b.entry_id.localeCompare(a.entry_id),
        )
        .slice(0, limit);
      const oldest = sorted.at(-1);
      return send(200, {
        entries: sorted.reverse(),
        text_only: query.get("text_only") === "true",
        next_before:
          sorted.length === limit && oldest
            ? {
                visible_at_micros: oldest.visible_at_micros,
                entry_id: oldest.entry_id,
              }
            : null,
      });
    }
    const familyPath =
      /^\/api\/sessions\/([^/]+)\/threads\/([^/]+)\/family$/.exec(path);
    const sourcePath =
      /^\/api\/sessions\/([^/]+)\/threads\/([^/]+)\/input-source$/.exec(path);
    if (request.method === "GET" && sourcePath) {
      const threadId = decodeURIComponent(sourcePath[2]!);
      const inputId = threadId.startsWith("thread-") ? threadId.slice(7) : "";
      const accepted = acceptedRoots.get(inputId);
      if (!accepted || accepted.sessionId !== sessionId)
        return send(404, { error: "source not found" });
      return send(200, {
        thread: {
          id: threadId,
          session_id: sessionId,
          context_id: sessions.get(sessionId)?.context_id,
          root_turn_id: accepted.event.id,
          initiating_principal_id: "runtime-local-human",
          agent_id: "morphz-agent",
        },
        source: {
          kind: "input",
          input_event: {
            actor: "Session-Client",
            type: "session_message",
            ...accepted.event,
          },
          root_thread_id: threadId,
        },
      });
    }
    if (request.method === "GET" && familyPath) {
      const threadId = decodeURIComponent(familyPath[2]!);
      const inputId = threadId.startsWith("thread-")
        ? threadId.slice("thread-".length)
        : "";
      const sourceSessionId = sentSessions.get(inputId);
      if (!sourceSessionId || sourceSessionId !== familyPath[1])
        return send(404, { error: "Session Thread not found" });
      return send(200, {
        session_id: sourceSessionId,
        context_id: sessions.get(sourceSessionId)?.context_id,
        selected_thread_id: threadId,
        generated_at: "2026-10-03T00:00:00.000Z",
        limit: Number(
          new URL(request.url!, "http://localhost").searchParams.get("limit") ??
            64,
        ),
        has_more: false,
        threads: [
          {
            id: threadId,
            session_id: sourceSessionId,
            context_id: sessions.get(sourceSessionId)?.context_id,
            root_turn_id: `root-${inputId}`,
            parent_thread_id: null,
            revision: 1,
            generation: 1,
          },
        ],
      });
    }
    if (request.method === "GET" && path.includes("/threads/")) {
      const threadId = decodeURIComponent(path.split("/").at(-1)!);
      const inputId = threadId.startsWith("thread-")
        ? threadId.slice("thread-".length)
        : "";
      const sourceSessionId = sentSessions.get(inputId);
      return sourceSessionId
        ? send(200, {
            snapshot: {
              source: {
                event_id: `root-${inputId}`,
                root_turn_id: `root-${inputId}`,
                session_id: sourceSessionId,
                context_id: sessions.get(sourceSessionId)!.context_id,
                activation_id: null,
              },
              thread: {
                id: threadId,
                session_id: sourceSessionId,
                context_id: sessions.get(sourceSessionId)?.context_id,
                root_turn_id: `root-${inputId}`,
                revision: 1,
                updated_at: "2026-10-03T00:00:00.000Z",
                initiating_principal_id: "runtime-local-human",
                agent_id: "morphz-agent",
                executor_id: null,
                generation: 1,
                control_state: "active",
                lifecycle: "open",
                kind: "execution",
                executor_kind: "self",
              },
            },
          })
        : send(404, { error: "thread not found" });
    }
    if (
      request.method === "GET" &&
      path.endsWith("/source") &&
      path.includes("/turns/")
    ) {
      return send(200, {
        input_event: sourceInput(
          sessionId,
          decodeURIComponent(path.split("/").at(-2)!),
        ),
      });
    }
    const leaseId = "lease_write_" + "b".repeat(64);
    const expiry = "2099-01-01T00:00:00Z";
    if (
      path === "/api/capability-leases/" + leaseId &&
      request.method === "DELETE"
    ) {
      assert.equal(body.expected_revision, 1);
      return send(200, {
        id: leaseId,
        revision: 2,
        status: "revoked",
        expires_at: expiry,
        requested: { write_roots: receivedRoots },
      });
    }
    if (path.endsWith("/io/messages")) {
      if (body.activation?.write_roots)
        receivedRoots = body.activation.write_roots;
      if (body.lane && discussionAdmission) {
        discussionAdmission.entered();
        await discussionAdmission.gate;
      }
      if (body.client_message_id === failNextMessageId) {
        failNextMessageId = null;
        return send(503, { error: "temporary dispatch failure" });
      }
      sent.push(body);
      sentSessions.set(body.client_message_id, sessionId);
      if (body.client_metadata?.kind === "morphz.platform-input") {
        const source = body.client_metadata.source;
        const references = body.message?.content?.value?.attachments ?? [];
        const attachments = references.map(
          (reference: { stage_id: string }) => {
            const stage = stages.get(reference.stage_id);
            assert.ok(stage && stage.bytes.length === stage.size);
            return {
              id: `attachment_${stage.expected}`,
              name: stage.name,
              media_type: stage.mime,
              size_bytes: stage.size,
              sha256: stage.expected,
            };
          },
        );
        acceptedRoots.set(body.client_message_id, {
          sessionId,
          event: {
            id: `root-${body.client_message_id}`,
            sequence: 0,
            timestamp: new Date().toISOString(),
            topic: "chat/user_message",
            payload: {
              session_id: sessionId,
              context_id: sessions.get(sessionId)?.context_id,
              // A local Runtime records its own default principal, not the
              // gateway-only Morphz principal mapping.
              principal_id: "runtime-local-human",
              client_message_id: body.client_message_id,
              ...(body.lane ? { lane: body.lane } : {}),
              ...(attachments.length ? { attachments } : {}),
              session_io: {
                request: {
                  io_version: body.io_version,
                  client_message_id: body.client_message_id,
                  ...(body.lane ? { lane: body.lane } : {}),
                  client_metadata: storedData(body.client_metadata),
                  message: {
                    format: body.message.format,
                    content: {
                      encoding: "json",
                      value: storedData({
                        input_id: body.client_message_id,
                        workspace_id: source.projectId,
                        author_actant_id: source.author.actantId,
                      }),
                    },
                  },
                },
              },
            },
          },
        });
      }
      if (body.activation?.input_destination)
        return send(200, {
          accepted: true,
          event_id: `steer-${body.client_message_id}`,
        });
      const scoped = events.get(sessionId) ?? [];
      const firstAttempt =
        sent.length === 1 ? `attempt-${body.client_message_id}` : null;
      if (firstAttempt)
        scoped.push({
          id: `model_public_output_${firstAttempt}`,
          sequence: scoped.length + 1,
          timestamp: new Date().toISOString(),
          topic: "runtime/model_public_output",
          payload: {
            root_turn_id: `root-${body.client_message_id}`,
            session_id: sessionId,
            attempt_id: firstAttempt,
            first_visible_at: new Date().toISOString().replace("Z", "123456Z"),
            text: "回复 从新",
            complete: true,
          },
        });
      scoped.push({
        id: `reply-${body.client_message_id}`,
        sequence: scoped.length + 1,
        timestamp: new Date().toISOString(),
        topic: "chat/reply",
        payload: {
          root_turn_id: `root-${body.client_message_id}`,
          session_id: sessionId,
          ...(firstAttempt ? { attempt_id: firstAttempt } : {}),
          text: `回复 ${body.message.content.value.text}`,
        },
      });
      events.set(sessionId, scoped);
      return send(200, {
        accepted: true,
        ...(body.activation.write_roots
          ? { write_lease: { id: leaseId, revision: 1, expires_at: expiry } }
          : {}),
        event_id: "root-" + body.client_message_id,
      });
    }
    if (path.endsWith("/events")) {
      const query = new URL(request.url!, "http://localhost").searchParams;
      const after = Number(query.get("after_sequence") ?? 0);
      const before = Number(query.get("before_sequence") ?? Infinity);
      const root = query.get("root_turn_id");
      const attempt = query.get("attempt_id");
      const limit = Number(query.get("limit") ?? 1000);
      const matches = (events.get(sessionId) ?? []).filter(
        (event) =>
          event.sequence > after &&
          event.sequence < before &&
          (!root || event.payload.root_turn_id === root) &&
          (!attempt || event.payload.attempt_id === attempt),
      );
      return send(200, {
        events:
          root || Number.isFinite(before) || !query.has("after_sequence")
            ? matches.slice(-limit)
            : matches.slice(0, limit),
        latest_sequence: matches.at(-1)?.sequence ?? null,
      });
    }
    if (path.endsWith("/scheduler"))
      return send(200, {
        threads: [...sentSessions].map(([inputId, scopedSessionId]) => ({
          source: {
            event_id: `root-${inputId}`,
            root_turn_id: `root-${inputId}`,
            session_id: scopedSessionId,
            context_id: sessions.get(scopedSessionId)!.context_id,
            activation_id: null,
          },
          intent: null,
          phase: "running",
          thread: {
            id: `thread-${inputId}`,
            kind: "execution",
            session_id: scopedSessionId,
            context_id: sessions.get(scopedSessionId)?.context_id,
            root_turn_id: `root-${inputId}`,
            lifecycle: "open",
            revision: 1,
            updated_at: new Date().toISOString(),
          },
        })),
      });
    if (path === "/api/admin/approvals")
      return send(200, {
        approvals: [...sentSessions].map(([inputId, scopedSessionId]) => ({
          status: "pending_human" as const,
          requested_at: "2030-01-01T00:00:00.000Z",
          request: {
            approval_id: `approval-${inputId}`,
            session_id: scopedSessionId,
            context_id: sessions.get(scopedSessionId)?.context_id,
            root_turn_id: `root-${inputId}`,
            justification: "测试审批归属",
            action: {},
            requested: {},
          },
        })),
      });
    if (path.startsWith("/api/admin/approvals/") && request.method === "GET") {
      const inputId = decodeURIComponent(path.split("/").at(-1)!).replace(
        /^approval-/,
        "",
      );
      const scopedSessionId = sentSessions.get(inputId);
      return send(200, {
        status: "pending_human" as const,
        requested_at: "2030-01-01T00:00:00.000Z",
        request: {
          approval_id: `approval-${inputId}`,
          session_id: scopedSessionId,
          context_id: sessions.get(scopedSessionId!)?.context_id,
          root_turn_id: `root-${inputId}`,
          justification: "测试审批归属",
          action: {},
          requested: {},
        },
      });
    }
    if (path.startsWith("/api/admin/approvals/") && request.method === "POST") {
      approvalDecisions.push(decodeURIComponent(path.split("/").at(-1)!));
      return send(200, { accepted: true });
    }
    if (path.endsWith("/execution-records") && request.method === "GET") {
      const query = new URL(request.url!, "http://localhost").searchParams;
      const threadId = query.get("thread_id");
      const roots = JSON.parse(query.get("root_turn_ids") ?? "[]") as string[];
      const threadIds = JSON.parse(query.get("thread_ids") ?? "[]") as string[];
      const selected = [...sentSessions].filter(
        ([inputId, sid]) =>
          sid === sessionId &&
          (!threadId || threadId === `thread-${inputId}`) &&
          (!roots.length || roots.includes(`root-${inputId}`)) &&
          (!threadIds.length || threadIds.includes(`thread-${inputId}`)),
      );
      return send(200, {
        session_id: sessionId,
        context_id: sessions.get(sessionId)?.context_id,
        selected_thread_id: threadId,
        source_root_id: threadId
          ? selected.length
            ? `root-${selected[0]![0]}`
            : null
          : null,
        limit: Number(query.get("limit") ?? 100),
        has_more_jobs: false,
        threads_truncated: false,
        threads: selected.map(([inputId, sid]) => ({
          id: `thread-${inputId}`,
          session_id: sid,
          context_id: sessions.get(sid)?.context_id,
          root_turn_id: `root-${inputId}`,
          parent_thread_id: null,
          generation: 1,
          revision: 1,
          lifecycle: "open",
          control_state: "running",
          phase: "work",
          created_at: "2030-01-01T00:00:00.000Z",
          updated_at: "2030-01-01T00:00:00.000Z",
          intent: null,
        })),
        jobs:
          query.get("metadata_only") === "true"
            ? []
            : selected.map(([inputId, sid]) => ({
                id: `job-${inputId}`,
                revision: 1,
                session_id: sid,
                context_id: sessions.get(sid)?.context_id,
                tool_name: "test-tool",
                target_id: "test-target",
                thread_id: `thread-${inputId}`,
                status: "succeeded",
                created_at: "2030-01-01T00:00:00.000Z",
                updated_at: "2030-01-01T00:00:00.000Z",
                cancel_requested_at: null,
                error: null,
                exit_code: 0,
                request: {},
                result_event_id: `result-${inputId}`,
              })),
      });
    }
    if (path === "/api/execution-jobs" && request.method === "GET") {
      jobListReads++;
      const query = new URL(request.url!, "http://localhost").searchParams;
      return send(200, {
        jobs: [...sentSessions]
          .filter(
            ([, scopedSessionId]) =>
              scopedSessionId === query.get("session_id") &&
              sessions.get(scopedSessionId)?.context_id ===
                query.get("context_id"),
          )
          .map(([inputId, scopedSessionId]) => ({
            id: `job-${inputId}`,
            revision: 1,
            session_id: scopedSessionId,
            context_id: sessions.get(scopedSessionId)?.context_id,
            tool_name: "test-tool",
            target_id: "test-target",
            thread_id: `thread-${inputId}`,
            status: "succeeded",
            created_at: "2030-01-01T00:00:00.000Z",
            updated_at: "2030-01-01T00:00:00.000Z",
            cancel_requested_at: null,
            error: null,
            exit_code: 0,
            request: {},
            result_event_id: `result-${inputId}`,
          })),
      });
    }
    if (path.startsWith("/api/execution-jobs/") && request.method === "GET") {
      const [, , , jobId, suffix] = path.split("/");
      const inputId = jobId?.startsWith("job-") ? jobId.slice(4) : "";
      const scopedSessionId = sentSessions.get(inputId);
      if (!scopedSessionId) return send(404, { error: "job not found" });
      if (suffix === "result")
        return send(200, {
          job_id: jobId,
          event: {
            id: `result-${inputId}`,
            payload: {
              session_id: scopedSessionId,
              context_id: sessions.get(scopedSessionId)?.context_id,
              text: `执行结果 ${inputId}`,
            },
          },
        });
      return send(200, {
        id: jobId,
        revision: 1,
        session_id: scopedSessionId,
        context_id: sessions.get(scopedSessionId)?.context_id,
        tool_name: "test-tool",
        target_id: "test-target",
        thread_id: `thread-${inputId}`,
        status: "succeeded",
        created_at: "2030-01-01T00:00:00.000Z",
        updated_at: "2030-01-01T00:00:00.000Z",
        cancel_requested_at: null,
        error: null,
        exit_code: 0,
        request: {},
        result_event_id: `result-${inputId}`,
      });
    }
    if (request.method === "GET" && path.startsWith("/api/sessions/"))
      return send(
        sessions.has(sessionId) ? 200 : 404,
        sessions.get(sessionId) ?? { error: "not found" },
      );
    return send(200, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    token: "test-only",
    namespace: randomUUID(),
  };
  let runtime = new RuntimeBridge(workspace, config);
  let secondWorkspace: WorkspaceStore | undefined;
  let secondRuntime: RuntimeBridge | undefined;
  const secondHostDirectory = mkdtempSync(
    join(tmpdir(), "morphz-platform-input-second-host-"),
  );
  const domains = await openApplicationDomainsHost(directory, workspace);
  const localFiles = new LocalFiles(
    join(directory, "local-file-references.json"),
    workspace.identity(),
  );
  let binding = domains.bindRuntime(runtime, localFiles);
  let stopPlatformStream: (() => void) | undefined;
  const session = () =>
    new Application(workspace, {
      runtime,
      platformWork: domains.work,
      platformDocuments: domains.content,
      platformScripts: domains.content,
      platformReader: domains.reader,
      messageAttachments: domains.messageAttachments,
      localFiles,
    }).session(localAccess);
  const input = (commandId: string, projectId: string, body: string) => ({
    commandId,
    operation: {
      type: "record-input" as const,
      projectId,
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body,
      targetActantId: "morphz-agent",
    },
  });
  try {
    await session().createPlatformProject({
      commandId: randomUUID(),
      projectId: "new-platform-project",
      title: "新项目",
    });
    await session().createPlatformProject({
      commandId: randomUUID(),
      projectId: "other-platform-project",
      title: "另一个项目",
    });
    await session().createPlatformProject({
      commandId: randomUUID(),
      projectId: "retirement-test-project",
      title: "退役核验项目",
    });
    const archiveCommand = {
      commandId: randomUUID(),
      projectId: "retirement-test-project",
      expectedRevision: 1,
      state: "archived" as const,
    };
    assert.equal(
      await session().changePlatformProjectState(archiveCommand),
      archiveCommand.projectId,
    );
    assert.equal(
      await session().changePlatformProjectState(archiveCommand),
      archiveCommand.projectId,
      "an uncertain Host reply reuses the same retirement command",
    );
    assert.ok(
      (
        await session().getPlatformProject({
          projectId: archiveCommand.projectId,
        })
      ).archivedAt,
    );
    await session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId: archiveCommand.projectId,
      expectedRevision: 2,
      state: "active",
    });
    const command = input(randomUUID(), "new-platform-project", "从新项目发送");
    assert.deepEqual(await session().platformMessage(command), {
      commandId: command.commandId,
      entityId: command.commandId,
    });
    assertNoLegacyWorkspace();
    await assert.rejects(
      session().platformMessage({
        ...command,
        operation: { ...command.operation, body: "另一条消息" },
      }),
      /操作标识已用于另一条输入/,
    );
    const wrongConversation = input(
      randomUUID(),
      "other-platform-project",
      "越界",
    );
    await assert.rejects(
      session().platformMessage({
        ...wrongConversation,
        operation: {
          ...wrongConversation.operation,
          conversationId: "new-platform-project",
        },
      }),
      /对话不属于这个项目/,
    );
    await runtime.tick();
    assert.equal(
      sent.length,
      1,
      "await tick joins the wake-up already in flight and observes its dispatch",
    );
    assert.equal(sent[0]!.client_message_id, command.commandId);
    const firstMetadata = sent[0]!.client_metadata as {
      kind: string;
      version: number;
      source: {
        projectId: string;
        conversationId: string;
        author: { principalId: string; actantId: string };
        body: string;
      };
    };
    assert.equal(firstMetadata.kind, "morphz.platform-input");
    assert.equal(firstMetadata.version, 1);
    assert.equal(firstMetadata.source.projectId, "new-platform-project");
    assert.equal(firstMetadata.source.conversationId, "new-platform-project");
    assert.deepEqual(firstMetadata.source.author, localAccess);
    assert.equal(firstMetadata.source.body, "从新项目发送");
    assert.deepEqual(
      (sent[0]!.message as { content: { value: unknown } }).content.value,
      {
        text: "从新项目发送",
        input_id: command.commandId,
        workspace_id: "new-platform-project",
        author_actant_id: localAccess.actantId,
      },
    );
    assertNoLegacyWorkspace();
    let firstHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    const replyDeadline = Date.now() + 4000;
    while (
      !firstHistory.runtime.messages.length &&
      Date.now() < replyDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      firstHistory = await session().platformConversationHistory({
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
      });
    }
    assert.deepEqual(
      firstHistory.inputs.map((item) => [item.id, item.body]),
      [[command.commandId, "从新项目发送"]],
    );
    assert.deepEqual(
      firstHistory.runtime.messages.map((message) => [
        message.inputId,
        message.text,
      ]),
      [[command.commandId, "回复 从新项目发送"]],
    );
    assert.equal(
      firstHistory.runtime.messages[0]!.id,
      `publication:attempt-${command.commandId}`,
    );
    assert.equal(
      firstHistory.runtime.messages[0]!.createdAt,
      sqlTimelineTime(
        String(
          events.get(sentSessions.get(command.commandId)!)?.[0]?.payload
            .first_visible_at,
        ),
      ).visible_at,
      "history retains the durable first-visible time at SQL microsecond precision",
    );
    assert.deepEqual(
      firstHistory.runtime.deliveries.map((delivery) => delivery.inputId),
      [command.commandId],
    );
    const lookupsBeforeOwnQuote = rootLookupReads;
    assert.deepEqual(
      await runtime.platformMessageSource(
        {
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        },
        localAccess,
        command.commandId,
        command.commandId,
      ),
      {
        id: command.commandId,
        inputId: command.commandId,
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
        createdAt: firstHistory.inputs[0]!.createdAt,
        text: "从新项目发送",
      },
    );
    assert.ok(
      rootLookupReads > lookupsBeforeOwnQuote,
      "the sending Host also resolves an accepted quote through Runtime, not its private Event mirror",
    );
    const historyScope = {
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    };
    const latestPage = await session().platformConversationHistory({
      ...historyScope,
      limit: 1,
    });
    assert.ok(latestPage.nextCursor);
    assert.deepEqual(latestPage.inputs, []);
    assert.equal(
      latestPage.runtime.messages[0]?.inputPreview,
      "从新项目发送",
      "an authorized reply carries its exact input excerpt even outside the input's history page",
    );
    const previousPage = await session().platformConversationHistory({
      ...historyScope,
      before: latestPage.nextCursor!,
      limit: 1,
    });
    assert.equal(previousPage.nextCursor, null);
    for (const createdAt of [
      latestPage.nextCursor!.createdAt.replace("Z", "456Z"),
      new Date(Date.parse(latestPage.nextCursor!.createdAt) + 8 * 3_600_000)
        .toISOString()
        .slice(0, 19) +
        latestPage.nextCursor!.createdAt.slice(19, -1) +
        "+08:00",
    ]) {
      const equivalentPage = await runtime.platformConversationHistory(
        historyScope,
        localAccess,
        { limit: 1, before: { ...latestPage.nextCursor!, createdAt } },
      );
      assert.deepEqual(equivalentPage.inputs, previousPage.inputs);
      assert.deepEqual(
        equivalentPage.runtime.messages,
        previousPage.runtime.messages,
        "nanosecond and offset cursor expressions use the same integer SQL ordering key",
      );
    }
    assert.deepEqual(
      [latestPage, previousPage]
        .flatMap((page) => [
          ...page.inputs.map((item) => item.id),
          ...page.runtime.messages.map((item) => item.id),
        ])
        .sort(),
      [command.commandId, `publication:attempt-${command.commandId}`].sort(),
      "history pages use Runtime's exact ordering cursor without dropping input or reply",
    );
    const firstSessionId = sentSessions.get(command.commandId)!;
    const firstEvents = events.get(firstSessionId)!;
    for (let ordinal = 0; ordinal < 105; ordinal++)
      firstEvents.push({
        id: `root-noise-${ordinal}`,
        sequence: firstEvents.length + 1,
        timestamp: new Date().toISOString(),
        topic: "runtime/internal_signal",
        payload: {
          session_id: firstSessionId,
          root_turn_id: `root-${command.commandId}`,
          attempt_id: `attempt-${command.commandId}`,
        },
      });
    secondWorkspace = new WorkspaceStore(
      join(secondHostDirectory, "workspace.sqlite"),
      { mode: "transport", tenantId: workspace.identity() },
    );
    assert.equal(secondWorkspace.identity(), workspace.identity());
    assertNoLegacyWorkspace(join(secondHostDirectory, "workspace.sqlite"));
    secondRuntime = new RuntimeBridge(secondWorkspace, config);
    secondRuntime.bindPlatformReadAuthority((scope, access) =>
      domains.content.authority.withSession(
        access,
        () => {},
        (actor) =>
          domains.content.platform.authorizeConversationRead(actor, scope),
      ),
    );
    const sourceScope = {
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    };
    const remoteHistory = await secondRuntime.platformConversationHistory(
      sourceScope,
      localAccess,
    );
    assert.deepEqual(remoteHistory.inputs, firstHistory.inputs);
    assert.deepEqual(
      remoteHistory.runtime.messages,
      firstHistory.runtime.messages,
      "accepted replies have one Runtime-owned history on both Hosts",
    );
    assert.deepEqual(remoteHistory.runtime.deliveries, []);
    const remoteFrames: string[][] = [];
    const remotePreviews: Array<string | undefined> = [];
    const stopRemoteStream = await secondRuntime.observePlatformConversation(
      sourceScope,
      localAccess,
      (value) => {
        remoteFrames.push(value.messages.map((item) => item.text));
        remotePreviews.push(
          value.messages.find((item) => item.inputId === command.commandId)
            ?.inputPreview,
        );
      },
      () => {},
    );
    const remoteFrameDeadline = Date.now() + 4000;
    while (
      !remoteFrames.at(-1)?.includes("回复 从新项目发送") &&
      Date.now() < remoteFrameDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(remoteFrames.at(-1)?.includes("回复 从新项目发送"));
    assert.equal(remotePreviews.at(-1), "从新项目发送");
    stopRemoteStream();
    assert.deepEqual(
      await secondRuntime.platformMessageSource(
        sourceScope,
        localAccess,
        command.commandId,
        command.commandId,
      ),
      {
        id: command.commandId,
        inputId: command.commandId,
        ...sourceScope,
        createdAt: firstHistory.inputs[0]!.createdAt,
        text: "从新项目发送",
      },
    );
    assert.deepEqual(
      await secondRuntime.platformMessageSource(
        sourceScope,
        localAccess,
        `publication:attempt-${command.commandId}`,
        command.commandId,
      ),
      {
        id: `publication:attempt-${command.commandId}`,
        inputId: command.commandId,
        ...sourceScope,
        createdAt: String(firstEvents[0]!.payload.first_visible_at),
        text: "回复 从新项目发送",
      },
      "another Host may quote the reply only through its exact Runtime root",
    );
    assert.deepEqual(
      await secondRuntime.platformMessageSource(
        sourceScope,
        localAccess,
        `stream:attempt-${command.commandId}`,
        command.commandId,
      ),
      {
        id: `stream:attempt-${command.commandId}`,
        inputId: command.commandId,
        ...sourceScope,
        createdAt: String(firstEvents[0]!.payload.first_visible_at),
        text: "回复 从新",
      },
      "an incomplete stream is citeable only after Runtime stores its public output",
    );
    assert.equal(
      await secondRuntime.platformMessageSource(
        sourceScope,
        localAccess,
        "publication:attempt-not-in-this-root",
        command.commandId,
      ),
      null,
    );
    const goalRoot = `non-message-execution-${randomUUID()}`;
    const goalAttempt = `goal-attempt-${randomUUID()}`;
    timelineSources.set(goalRoot, `root-${command.commandId}`);
    const goalTime = new Date(Date.now() + 1_000).toISOString();
    firstEvents.push(
      {
        id: `goal-progress-${goalAttempt}`,
        sequence: firstEvents.length + 1,
        timestamp: goalTime,
        topic: "chat/progress",
        payload: {
          session_id: firstSessionId,
          root_turn_id: goalRoot,
          text: "目标正在统稿",
        },
      },
      {
        id: `goal-final-${goalAttempt}`,
        sequence: firstEvents.length + 2,
        timestamp: goalTime,
        topic: "chat/reply",
        payload: {
          session_id: firstSessionId,
          root_turn_id: goalRoot,
          attempt_id: goalAttempt,
          model_attempt_id: `${goalAttempt}-physical`,
          text: "目标最终交付",
        },
      },
    );
    const goalHistory = await secondRuntime.platformConversationHistory(
      sourceScope,
      localAccess,
    );
    const goalMessages = goalHistory.runtime.messages.filter(
      (message) => message.rootId === goalRoot,
    );
    assert.deepEqual(
      goalMessages.map((message) => message.text).sort(),
      ["目标正在统稿", "目标最终交付"].sort(),
    );
    assert.ok(
      goalMessages.every((message) => message.inputId === command.commandId),
    );
    assert.ok(
      goalMessages.every((message) => message.inputPreview === "从新项目发送"),
      "scheduled/goal replies use Runtime's proven original input, not schedule prose or current UI",
    );
    assert.equal(
      goalMessages.find((message) => message.kind === "reply")?.modelAttemptId,
      `${goalAttempt}-physical`,
      "the exact Runtime retry relationship survives the Host read projection",
    );
    assert.deepEqual(
      await secondRuntime.platformMessageSource(
        sourceScope,
        localAccess,
        `publication:${goalAttempt}`,
        command.commandId,
      ),
      {
        id: `publication:${goalAttempt}`,
        inputId: command.commandId,
        ...sourceScope,
        createdAt: goalTime,
        text: "目标最终交付",
      },
      "another Host can quote the exact Goal publication without guessing from a shared Session",
    );
    assert.equal(
      (
        await secondRuntime.platformMessageSource(
          sourceScope,
          localAccess,
          `goal-progress-${goalAttempt}`,
          command.commandId,
        )
      )?.text,
      "目标正在统稿",
    );
    timelineSources.set(goalRoot, null);
    assert.equal(
      (
        await secondRuntime.platformConversationHistory(
          sourceScope,
          localAccess,
        )
      ).runtime.messages.some((message) => message.rootId === goalRoot),
      false,
    );
    assert.equal(
      await secondRuntime.platformMessageSource(
        sourceScope,
        localAccess,
        `publication:${goalAttempt}`,
        command.commandId,
      ),
      null,
      "missing proof must not fall back to the selected page or Session",
    );
    firstEvents.splice(firstEvents.length - 2, 2);
    timelineSources.delete(goalRoot);
    const executionScope = {
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
      artifactId: null,
      inputId: command.commandId,
    };
    const execution = await session().executionSnapshot(executionScope);
    assert.deepEqual(
      execution.jobs.map((job) => job.id),
      [`job-${command.commandId}`],
    );
    assert.deepEqual(
      execution.approvals.map((approval) => approval.request.approval_id),
      [`approval-${command.commandId}`],
    );
    const branchExecution = await session().executionSnapshot({
      ...executionScope,
      threadId: `thread-${command.commandId}`,
    });
    assert.deepEqual(
      branchExecution.jobs.map((job) => job.id),
      [`job-${command.commandId}`],
    );
    const listReadsBeforeResult = jobListReads;
    assert.deepEqual(
      await session().executionResult({
        scope: executionScope,
        jobId: `job-${command.commandId}`,
      }),
      {
        text: `执行结果 ${command.commandId}`,
        truncated: false,
        available: true,
      },
    );
    assert.equal(
      jobListReads,
      listReadsBeforeResult,
      "reading one result must not enumerate the whole conversation's jobs",
    );
    assert.deepEqual(
      await session().executionSnapshot({
        projectId: "other-platform-project",
        conversationId: "other-platform-project",
        artifactId: null,
      }),
      { jobs: [], approvals: [], limit: 100, nextJobCursor: null },
      "another Platform project cannot see this execution",
    );
    await assert.rejects(
      session().executionSnapshot({
        ...executionScope,
        projectId: "other-platform-project",
        conversationId: "other-platform-project",
      }),
      /执行不属于当前工作对话/,
    );
    await assert.rejects(
      session().executionControl({
        scope: {
          ...executionScope,
          projectId: "other-platform-project",
          conversationId: "other-platform-project",
        },
        action: {
          type: "allow-once",
          approvalId: `approval-${command.commandId}`,
          fingerprint: execution.approvals[0]!.fingerprint,
        },
      }),
      /执行不属于当前工作对话/,
    );
    assert.deepEqual(approvalDecisions, []);
    assert.deepEqual(
      await session().executionControl({
        scope: executionScope,
        action: {
          type: "allow-once",
          approvalId: `approval-${command.commandId}`,
          fingerprint: execution.approvals[0]!.fingerprint,
        },
      }),
      { accepted: true },
    );
    assert.deepEqual(approvalDecisions, [`approval-${command.commandId}`]);
    const navigation = await session().platformRuntimeNavigation();
    assert.match(navigation.historyVersion ?? "", /^[a-f0-9]{64}$/);
    assert.deepEqual(
      navigation.runtime.messages,
      [],
      "global navigation does not copy reply bodies",
    );
    assert.ok(navigation.activityByProject["new-platform-project"]);
    assert.ok(
      navigation.runtime.deliveries.every(
        (delivery) => delivery.inputId === command.commandId,
      ),
    );
    const hidden = runtime.platformNavigationSnapshot(localAccess, [
      "other-platform-project",
    ]);
    assert.notEqual(
      hidden.historyVersion,
      navigation.historyVersion,
      "authorization scope changes must invalidate cached message history",
    );
    assert.equal(hidden.activityByProject["new-platform-project"], undefined);
    assert.deepEqual(hidden.runtime.deliveries, []);
    const desktopConnection = new LocalApplicationConnection(
      new Application(workspace, { runtime, platformWork: domains.work }),
    );
    const desktopBoot = (await desktopConnection.call(
      "platform.bootstrap",
    )) as {
      csrfToken: string;
    };
    const chrome = (await desktopConnection.call(
      "runtime.snapshot",
      undefined,
      {
        identityGeneration: desktopBoot.csrfToken,
      },
    )) as { messages: unknown[]; deliveries: unknown[]; connected: boolean };
    assert.deepEqual(chrome.messages, []);
    const desktopSelectedNavigation = (await desktopConnection.call(
      "runtime.navigation",
      {
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
      },
      { identityGeneration: desktopBoot.csrfToken },
    )) as { historyVersion: string };
    assert.match(desktopSelectedNavigation.historyVersion, /^[a-f0-9]{64}$/);
    assert.deepEqual(chrome.deliveries, []);
    assert.equal(chrome.connected, true);
    const desktopSearch = (await desktopConnection.call(
      "conversations.search",
      {
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
        query: "从新项目发送",
      },
      { identityGeneration: desktopBoot.csrfToken },
    )) as { hits: Array<{ messageId: string; kind: string }> };
    assert.ok(
      desktopSearch.hits.some(
        (hit) => hit.messageId === command.commandId && hit.kind === "input",
      ),
    );
    assert.equal(
      desktopSearch.hits.filter((hit) => hit.kind === "reply").length,
      1,
    );
    assert.deepEqual(
      await desktopConnection.call("platform.message", command, {
        identityGeneration: desktopBoot.csrfToken,
      }),
      { commandId: command.commandId, entityId: command.commandId },
      "Desktop invoke uses the same Platform input and durable retry identity",
    );
    const desktopFrames: string[][] = [];
    const desktopStreamId = randomUUID();
    await desktopConnection.observe(
      desktopStreamId,
      {
        kind: "platform",
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
      },
      desktopBoot.csrfToken,
      (value) => {
        assert.ok("messages" in value);
        desktopFrames.push(value.messages.map((message) => message.text));
      },
      () => {},
    );
    const desktopDeadline = Date.now() + 4000;
    while (
      !desktopFrames.at(-1)?.includes("回复 从新项目发送") &&
      Date.now() < desktopDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(desktopFrames.at(-1)?.includes("回复 从新项目发送"));
    desktopConnection.unobserve(desktopStreamId);
    desktopConnection.close();
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const appServer = createAppServer(workspace, {
      port,
      webRoot: "/nonexistent",
      runtime,
      platformWork: domains.work,
    });
    await new Promise<void>((resolve) =>
      appServer.listen(port, "127.0.0.1", resolve),
    );
    try {
      const client = new HttpApplicationClient(`http://127.0.0.1:${port}`);
      const boot = (await client.call("platform.bootstrap")) as {
        csrfToken: string;
      };
      const remoteNavigation = (await client.call(
        "runtime.navigation",
        undefined,
        {
          identityGeneration: boot.csrfToken,
        },
      )) as {
        runtime: { messages: unknown[] };
        activityByProject: Record<string, string>;
        historyVersion: string;
      };
      assert.deepEqual(remoteNavigation.runtime.messages, []);
      assert.ok(remoteNavigation.activityByProject["new-platform-project"]);
      const selectedNavigation = (await client.call(
        "runtime.navigation",
        {
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        },
        { identityGeneration: boot.csrfToken },
      )) as { historyVersion: string };
      assert.match(selectedNavigation.historyVersion, /^[a-f0-9]{64}$/);
      assert.notEqual(
        selectedNavigation.historyVersion,
        remoteNavigation.historyVersion,
        "HTTP navigation includes the selected Runtime Session head",
      );
      const remote = (await client.call(
        "conversations.history",
        {
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        },
        { identityGeneration: boot.csrfToken },
      )) as typeof firstHistory;
      assert.deepEqual(remote.inputs, firstHistory.inputs);
      assert.deepEqual(remote.runtime.messages, firstHistory.runtime.messages);
      const remoteSearch = await client.call(
        "conversations.search",
        {
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
          query: "从新项目发送",
        },
        { identityGeneration: boot.csrfToken },
      );
      assert.deepEqual(
        remoteSearch,
        desktopSearch,
        "正式 HTTP 和原生 invoke 使用同一查找权限与结果",
      );
      await assert.rejects(
        client.call(
          "conversations.search",
          {
            projectId: "missing-project",
            conversationId: "missing-project",
            query: "从新项目发送",
          },
          { identityGeneration: boot.csrfToken },
        ),
        /项目|权限|不存在/,
      );
      assert.deepEqual(
        await client.call("platform.message", command, {
          identityGeneration: boot.csrfToken,
        }),
        { commandId: command.commandId, entityId: command.commandId },
        "Web ingress retries the same Platform message without duplicating it",
      );
      await assert.rejects(
        client.call("input.send", randomUUID(), {
          identityGeneration: boot.csrfToken,
        }),
        /这条消息不属于当前用户/,
        "HTTP retry waits for authorization instead of serializing a Promise",
      );
      const streamController = new AbortController();
      const streamTimeout = setTimeout(() => streamController.abort(), 4000);
      try {
        const response = await fetch(
          `http://127.0.0.1:${port}/api/platform/projects/new-platform-project/conversations/new-platform-project/stream`,
          { signal: streamController.signal },
        );
        assert.equal(response.status, 200);
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let frame = "";
        while (!frame.includes("\n\n")) {
          const part = await reader.read();
          assert.equal(part.done, false);
          frame += decoder.decode(part.value, { stream: true });
        }
        const firstFrame = JSON.parse(
          frame
            .split("\n\n", 1)[0]!
            .split("\n")
            .find((line) => line.startsWith("data: "))!
            .slice(6),
        ) as { messages: Array<{ text: string }> };
        assert.ok(
          firstFrame.messages.some(
            (message) => message.text === "回复 从新项目发送",
          ),
          "Web SSE publishes the authorized Platform reply",
        );
        await reader.cancel();
      } finally {
        clearTimeout(streamTimeout);
        streamController.abort();
      }
      const denied = await fetch(
        `http://127.0.0.1:${port}/api/platform/projects/other-platform-project/conversations/new-platform-project/stream`,
      );
      assert.equal(denied.status, 403);
    } finally {
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
    }

    const spaces = await session().ensurePlatformSpaces();
    const sharedAInput = input(
      randomUUID(),
      "new-platform-project",
      "项目一共享对话",
    );
    const sharedA = {
      ...sharedAInput,
      operation: {
        ...sharedAInput.operation,
        conversationId: spaces.dialogueId,
      },
    };
    const sharedBInput = input(
      randomUUID(),
      "other-platform-project",
      "项目二共享对话",
    );
    const sharedB = {
      ...sharedBInput,
      operation: {
        ...sharedBInput.operation,
        conversationId: spaces.dialogueId,
      },
    };
    await session().platformMessage(sharedA);
    await session().platformMessage(sharedB);
    await runtime.tick();
    const sharedDispatchDeadline = Date.now() + 4000;
    while (sent.length < 3 && Date.now() < sharedDispatchDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sent.length, 3);
    assert.equal(
      sentSessions.get(sharedA.commandId),
      sentSessions.get(sharedB.commandId),
      "one personal default conversation uses one Runtime Session",
    );
    const sharedReplyDeadline = Date.now() + 10000;
    while (Date.now() < sharedReplyDeadline) {
      await runtime.tick();
      const observed = await session().platformConversationHistory({
        projectId: "new-platform-project",
        conversationId: spaces.dialogueId,
      });
      if (
        observed.runtime.messages.length === 2 &&
        observed.runtime.activity?.threads.length === 2 &&
        observed.runtime.attention?.approvals.length === 2
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const sharedAHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
    });
    const sharedBHistory = await session().platformConversationHistory({
      projectId: "other-platform-project",
      conversationId: spaces.dialogueId,
    });
    assert.deepEqual(
      sharedAHistory.inputs.map((item) => item.body).sort(),
      ["项目一共享对话", "项目二共享对话"].sort(),
    );
    assert.deepEqual(sharedBHistory.inputs, sharedAHistory.inputs);
    const sharedSearch = await session().searchPlatformConversation({
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
      query: "共享对话",
    });
    assert.deepEqual(
      sharedSearch.hits
        .filter((hit) => hit.kind === "input")
        .map((hit) => hit.messageId)
        .sort(),
      [sharedA.commandId, sharedB.commandId].sort(),
    );
    assert.equal(
      sharedSearch.hits.length,
      4,
      "默认持续对话查找同时保留已授权跨项目输入及回复",
    );
    assert.deepEqual(
      await session().searchPlatformConversation({
        projectId: "other-platform-project",
        conversationId: spaces.dialogueId,
        query: "共享对话",
      }),
      sharedSearch,
    );
    assert.deepEqual(
      (
        await session().searchPlatformConversation({
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
          query: "共享对话",
        })
      ).hits,
      [],
      "独立对话不混入默认持续对话",
    );
    const searchTools = runtimeAgentTools(runtime, "search-fixture-token", {
      authority: binding.authority,
      work: domains.work.service,
      content: domains.content,
    });
    const sourceSession = sentSessions.get(sharedA.commandId)!;
    const searchRoute: HostInvocation = {
      job_id: `job-${sharedA.commandId}`,
      tool_call_id: randomUUID(),
      session_id: sourceSession,
      context_id: sessions.get(sourceSession)!.context_id as string,
      principal_id: "runtime-local-human",
      agent_id: "morphz-agent",
      thread_id: `thread-${sharedA.commandId}`,
      target_id: "test-target",
    };
    const agentSearch = (parameters: unknown) =>
      searchTools.call({
        protocol: 1,
        tool: "host_morphz",
        invocation: searchRoute,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "conversations.search",
            parameters,
          },
        },
      }) as Promise<ConversationSearchPage>;
    const agentSharedSearch = await agentSearch({ query: "共享对话" });
    assert.deepEqual(
      agentSharedSearch.hits
        .filter((hit) => hit.kind === "input")
        .map((hit) => hit.messageId),
      [sharedA.commandId],
      "项目输入的 Agent 只能读取相同输入项目，不能借默认 Session 扩大跨项目权限",
    );
    await assert.rejects(
      async () =>
        agentSearch({
          query: "共享对话",
          conversationId: "other-platform-project",
        }),
      /Unrecognized|unrecognized|conversationId/,
    );
    await assert.rejects(
      async () =>
        agentSearch({ query: "共享对话", projectId: "other-platform-project" }),
      /Unrecognized|unrecognized|projectId/,
    );
    assert.deepEqual(
      sharedAHistory.runtime.messages.map((message) => message.text).sort(),
      ["回复 项目一共享对话", "回复 项目二共享对话"].sort(),
    );
    assert.deepEqual(
      sharedBHistory.runtime.messages,
      sharedAHistory.runtime.messages,
    );
    assert.deepEqual(
      sharedAHistory.runtime.activity?.threads
        .map((thread) => thread.inputId)
        .sort(),
      [sharedA.commandId, sharedB.commandId].sort(),
    );
    assert.deepEqual(
      sharedBHistory.runtime.activity?.threads,
      sharedAHistory.runtime.activity?.threads,
    );
    assert.deepEqual(
      sharedAHistory.runtime.attention?.approvals
        .map((approval) => approval.scope.inputId)
        .sort(),
      [sharedA.commandId, sharedB.commandId].sort(),
    );
    assert.deepEqual(
      sharedBHistory.runtime.attention?.approvals,
      sharedAHistory.runtime.attention?.approvals,
    );
    const sharedScope = {
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
      artifactId: null,
    };
    const sharedExecution = await session().executionSnapshot({
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
      artifactId: null,
    });
    assert.ok(
      sharedExecution.nextJobCursor,
      "the first demand exposes a continuation for the next physical source",
    );
    const allSharedJobs = [...sharedExecution.jobs];
    const allSharedApprovals = [...sharedExecution.approvals];
    let sharedCursor: string | null | undefined = sharedExecution.nextJobCursor;
    for (let pages = 0; sharedCursor && pages < 4; pages++) {
      const page = await session().executionSnapshot({
        ...sharedScope,
        jobCursor: sharedCursor!,
      });
      allSharedJobs.push(...page.jobs);
      allSharedApprovals.push(...page.approvals);
      sharedCursor = page.nextJobCursor;
    }
    assert.equal(
      sharedCursor,
      null,
      "the explicit source pages finish within the known fixture bounds",
    );
    let approvalCursor: string | null | undefined =
      sharedExecution.nextApprovalCursor;
    for (let pages = 0; approvalCursor && pages < 4; pages++) {
      const next = await session().executionSnapshot({
        ...sharedScope,
        approvalCursor,
      });
      assert.equal(
        next.jobs.length,
        0,
        "an Approval continuation cannot reopen Jobs",
      );
      allSharedApprovals.push(...next.approvals);
      approvalCursor = next.nextApprovalCursor;
    }
    assert.ok(
      !approvalCursor,
      "explicit Approval source pages finish independently",
    );

    assert.deepEqual(
      [...new Set(allSharedJobs.map((job) => job.id))].sort(),
      [command.commandId, sharedA.commandId, sharedB.commandId]
        .map((id) => `job-${id}`)
        .sort(),
      "the shared conversation shows all authorized roots without filtering by the selected project",
    );
    assert.equal(
      sharedAHistory.runtime.messages.find(
        (message) => message.inputId === sharedB.commandId,
      )?.projectId,
      "other-platform-project",
      "the continuous history retains each message's originating work project",
    );
    const streamed: Array<
      Array<{ text: string; projectId: string; kind: string }>
    > = [];
    stopPlatformStream = await session().observePlatformConversation(
      { projectId: "new-platform-project", conversationId: spaces.dialogueId },
      (value) =>
        streamed.push(
          value.messages.map((message) => ({
            text: message.text,
            projectId: message.projectId,
            kind: message.kind,
          })),
        ),
      () => {},
    );
    const deadline = Date.now() + 4000;
    while (
      !streamed.some((messages) =>
        messages.some((message) => message.text === "回复 项目二共享对话"),
      ) &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(
      streamed
        .at(-1)
        ?.some(
          (message) =>
            message.text === "回复 项目二共享对话" &&
            message.projectId === "other-platform-project",
        ),
      "the shared Session streams project-attributed replies",
    );
    const sharedSessionId = sentSessions.get(sharedB.commandId)!;
    const liveEvents = events.get(sharedSessionId)!;
    const inferRoot = "opaque-evaluation-reference";
    timelineSources.set(inferRoot, `root-${sharedB.commandId}`);
    for (const [id, topic, payload] of [
      [
        inferRoot,
        "chat/infer_request",
        { parent_thread_id: "real-parent", text: "internal evaluation" },
      ],
      [
        "old-internal-snapshot",
        "runtime/model_public_output",
        {
          root_turn_id: inferRoot,
          attempt_id: "opaque-old-attempt",
          first_visible_at: new Date().toISOString(),
          text: '{"reply":"INTERNAL_LEAK"}',
          complete: true,
        },
      ],
      [
        "old-internal-progress",
        "chat/progress",
        { root_turn_id: inferRoot, text: "INTERNAL_DRAFT" },
      ],
    ] as const)
      liveEvents.push({
        id,
        topic,
        payload: { session_id: sharedSessionId, ...payload },
        sequence: liveEvents.length + 1,
        timestamp: new Date().toISOString(),
      });
    const filteredHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    assert.ok(
      !JSON.stringify(filteredHistory.runtime.messages).includes("INTERNAL_"),
      "legacy internal snapshots are filtered by exact root facts, despite valid Human source provenance",
    );
    for (const [kind, text] of [
      ["started", ""],
      ["text_delta", "实时增量"],
    ] as const)
      liveEvents.push({
        id: `stream-${kind}-${sharedB.commandId}`,
        sequence: liveEvents.length + 1,
        timestamp: new Date().toISOString(),
        topic: "runtime/model_stream",
        payload: {
          session_id: sharedSessionId,
          root_turn_id: `root-${sharedB.commandId}`,
          attempt_id: `attempt-${sharedB.commandId}`,
          stream: { kind, text },
        },
      });
    publishIoSnapshot(sharedSessionId, {
      type: "output.delta",
      output_id: `io_text_attempt-${sharedB.commandId}`,
      session_id: sharedSessionId,
      root_turn_id: `root-${sharedB.commandId}`,
      thread_id: `thread-${sharedB.commandId}`,
      activation_id: `activation-${sharedB.commandId}`,
      model_attempt_id: `attempt-${sharedB.commandId}`,
      model_output_visibility: "public",
      timestamp: new Date().toISOString(),
      delta_seq: 1,
      text: "实时增量",
      snapshot: true,
    });
    const deltaDeadline = Date.now() + 4000;
    while (
      !streamed.at(-1)?.some((message) => message.text === "实时增量") &&
      Date.now() < deltaDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(
      streamed
        .at(-1)
        ?.some(
          (message) =>
            message.text === "实时增量" &&
            message.projectId === "other-platform-project",
        ),
      "live model text uses the persisted input root, not the visible project",
    );
    assert.ok(
      streamed.every(
        (messages) => !JSON.stringify(messages).includes("INTERNAL_"),
      ),
      "untyped legacy child output cannot masquerade as an ordinary reply",
    );
    for (const [kind, text] of [
      ["started", ""],
      ["text_delta", '"获授权的求值结果'],
    ] as const)
      liveEvents.push({
        id: `evaluation-${kind}`,
        topic: "runtime/model_stream",
        sequence: liveEvents.length + 1,
        timestamp: new Date().toISOString(),
        payload: {
          session_id: sharedSessionId,
          root_turn_id: inferRoot,
          activation_id: "actual-infer-activation",
          attempt_id: "actual-infer-attempt",
          model_output_visibility: "internal",
          inference_source: {
            plan_execution_id: "actual-plan",
            effect_sequence: 1,
          },
          stream: { kind, text },
        },
      });
    publishIoSnapshot(sharedSessionId, {
      type: "output.delta",
      output_id: "io_text_actual-infer-attempt",
      session_id: sharedSessionId,
      root_turn_id: inferRoot,
      thread_id: "actual-infer-thread",
      activation_id: "actual-infer-activation",
      model_attempt_id: "actual-infer-attempt",
      model_output_visibility: "internal",
      inference_source: {
        plan_execution_id: "actual-plan",
        effect_sequence: 1,
      },
      timestamp: new Date().toISOString(),
      delta_seq: 1,
      text: '\"获授权的求值结果',
      snapshot: true,
    });
    const evaluationDeadline = Date.now() + 4000;
    while (
      !streamed
        .at(-1)
        ?.some(
          (message) =>
            message.kind === "evaluation" &&
            message.text.includes("获授权的求值结果"),
        ) &&
      Date.now() < evaluationDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(
      streamed
        .at(-1)
        ?.some(
          (message) =>
            message.kind === "evaluation" &&
            message.projectId === "other-platform-project" &&
            message.text.includes("获授权的求值结果"),
        ),
      "a typed infer stream follows its exact input authorization, not the visible project or an ordinary reply channel",
    );
    liveEvents.push({
      id: "accepted-inference",
      topic: "runtime/inference_value",
      sequence: liveEvents.length + 1,
      timestamp: new Date().toISOString(),
      payload: {
        session_id: sharedSessionId,
        root_turn_id: inferRoot,
        activation_id: "actual-infer-activation",
        model_output_visibility: "evaluation",
        validation: "accepted",
        inference_source: {
          plan_execution_id: "actual-plan",
          effect_sequence: 1,
        },
        text: '"获授权的求值结果终值"',
      },
    });
    const evaluationHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
    });
    const evaluated = evaluationHistory.runtime.messages.find(
      (message) =>
        message.id ===
        evaluationMessageId(
          "actual-infer-activation",
          { plan_execution_id: "actual-plan", effect_sequence: 1 },
          inferRoot,
        ),
    );
    assert.equal(evaluated?.kind, "evaluation");
    assert.equal(evaluated?.evaluation?.validation, "accepted");
    assert.equal(evaluated?.projectId, "other-platform-project");
    await assert.rejects(
      session().platformConversationHistory({
        projectId: "other-platform-project",
        conversationId: "new-platform-project",
      }),
      /对话不属于这个项目/,
    );

    stopPlatformStream?.();
    stopPlatformStream = undefined;
    await runtime.stop();
    await domains.unbindRuntime(binding.authority);
    runtime = new RuntimeBridge(workspace, config);
    binding = domains.bindRuntime(runtime, localFiles);
    await session().platformMessage(command);
    await runtime.tick();
    assert.equal(sent.length, 3, "reopening never resends an accepted input");
    assert.equal(
      (
        await session().platformConversationHistory({
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        })
      ).runtime.messages[0]?.text,
      "回复 从新项目发送",
      "authorized history remains readable after Host restart",
    );

    const blocked = input(randomUUID(), "other-platform-project", "不能再投递");
    await session().platformMessage(blocked);
    const database = new DatabaseSync(join(directory, "platform.sqlite"));
    try {
      database
        .prepare("UPDATE projects SET archived_at=? WHERE project_id=?")
        .run(new Date().toISOString(), "other-platform-project");
    } finally {
      database.close();
    }
    await runtime.tick();
    assert.equal(sent.length, 3, "archived project is rechecked at dispatch");
    const blockedDeadline = Date.now() + 4000;
    while (
      (
        await session().platformConversationHistory({
          projectId: "other-platform-project",
          conversationId: "other-platform-project",
        })
      ).runtime.deliveries[0]?.state !== "failed" &&
      Date.now() < blockedDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      (
        await session().platformConversationHistory({
          projectId: "other-platform-project",
          conversationId: spaces.dialogueId,
        })
      ).inputs
        .map((item) => item.body)
        .sort(),
      ["项目一共享对话", "项目二共享对话"].sort(),
      "archived project history remains readable to its current member",
    );
    assert.deepEqual(
      (
        await session().platformConversationHistory({
          projectId: "other-platform-project",
          conversationId: "other-platform-project",
        })
      ).runtime.deliveries.map((delivery) => delivery.state),
      ["failed"],
      "the blocked delivery is visible in its own archived conversation",
    );
    streamed.length = 0;
    stopPlatformStream = await session().observePlatformConversation(
      { projectId: "new-platform-project", conversationId: spaces.dialogueId },
      (value) =>
        streamed.push(
          value.messages.map((message) => ({
            text: message.text,
            projectId: message.projectId,
            kind: message.kind,
          })),
        ),
      () => {},
    );
    const beforeRevokeDeadline = Date.now() + 4000;
    while (
      !streamed
        .at(-1)
        ?.some((message) => message.text === "回复 项目二共享对话") &&
      Date.now() < beforeRevokeDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(
      streamed
        .at(-1)
        ?.some((message) => message.text === "回复 项目二共享对话"),
    );
    const revoked = new DatabaseSync(join(directory, "platform.sqlite"));
    try {
      revoked
        .prepare(
          "DELETE FROM project_members WHERE project_id=? AND principal_id=?",
        )
        .run("other-platform-project", localAccess.principalId);
    } finally {
      revoked.close();
    }
    const revokedReply = sharedBHistory.runtime.messages.find(
      (message) => message.inputId === sharedB.commandId,
    )!;
    const revokedQuoteInput = input(
      randomUUID(),
      "new-platform-project",
      "引用已撤销的项目",
    );
    await assert.rejects(
      session().platformMessage({
        ...revokedQuoteInput,
        operation: {
          ...revokedQuoteInput.operation,
          textQuotes: [
            {
              id: randomUUID(),
              text: revokedReply.text,
              comment: "",
              source: {
                kind: "message",
                projectId: revokedReply.projectId,
                conversationId: revokedReply.conversationId,
                messageId: revokedReply.id,
                inputId: revokedReply.inputId,
                title: "Morphz",
                createdAt: revokedReply.createdAt,
              },
            },
          ],
        },
      }),
      /无权|权限|项目/,
      "an exact prior quote is rejected after membership revocation",
    );
    const remainingHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
    });
    const remainingSearch = await session().searchPlatformConversation({
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
      query: "共享对话",
    });
    assert.ok(remainingSearch.hits.length > 0);
    assert.ok(
      remainingSearch.hits.every(
        (hit) => hit.projectId !== "other-platform-project",
      ),
      "撤权后的查找不返回原匹配项目",
    );
    const remoteRemainingHistory =
      await secondRuntime!.platformConversationHistory(
        {
          projectId: "new-platform-project",
          conversationId: spaces.dialogueId,
        },
        localAccess,
      );
    assert.deepEqual(remoteRemainingHistory.inputs, remainingHistory.inputs);
    assert.deepEqual(
      remoteRemainingHistory.runtime.messages,
      remainingHistory.runtime.messages,
      "revoked cross-project roots are hidden on a Host without the sender's outbox",
    );
    assert.deepEqual(
      remainingHistory.inputs.map((item) => item.body).sort(),
      ["项目一共享对话"].sort(),
      "revoking one project hides its messages without splitting the Session",
    );
    assert.deepEqual(
      remainingHistory.runtime.messages.map((message) => message.text).sort(),
      ["回复 项目一共享对话"].sort(),
    );
    const remainingExecution = await session().executionSnapshot({
      projectId: "new-platform-project",
      conversationId: spaces.dialogueId,
      artifactId: null,
    });
    const remainingJobs = [...remainingExecution.jobs];
    let remainingCursor = remainingExecution.nextJobCursor;
    for (let pages = 0; remainingCursor && pages < 4; pages++) {
      const next = await session().executionSnapshot({
        ...sharedScope,
        jobCursor: remainingCursor!,
      });
      remainingJobs.push(...next.jobs);
      remainingCursor = next.nextJobCursor;
    }
    assert.equal(remainingCursor, null);
    assert.deepEqual(
      [...new Set(remainingJobs.map((job) => job.id))].sort(),
      [command.commandId, sharedA.commandId].map((id) => `job-${id}`).sort(),
      "the execution inspector removes the revoked project's roots from a shared Session",
    );
    await assert.rejects(
      session().executionResult({
        scope: {
          projectId: "new-platform-project",
          conversationId: spaces.dialogueId,
          artifactId: null,
        },
        jobId: `job-${sharedB.commandId}`,
      }),
      /执行不属于/,
    );
    const revokedApproval = allSharedApprovals.find(
      (approval) =>
        approval.request.approval_id === `approval-${sharedB.commandId}`,
    )!;
    await assert.rejects(
      session().executionControl({
        scope: {
          projectId: "new-platform-project",
          conversationId: spaces.dialogueId,
          artifactId: null,
        },
        action: {
          type: "allow-once",
          approvalId: revokedApproval.request.approval_id,
          fingerprint: revokedApproval.fingerprint,
        },
      }),
      /审批已结束或内容已变化|执行不属于|审批不属于/,
    );
    assert.deepEqual(approvalDecisions, [`approval-${command.commandId}`]);
    const revokeDeadline = Date.now() + 4000;
    while (
      (!streamed
        .at(-1)
        ?.some((message) => message.text === "回复 项目一共享对话") ||
        streamed
          .at(-1)
          ?.some((message) => message.text === "回复 项目二共享对话")) &&
      Date.now() < revokeDeadline
    )
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(
      streamed
        .at(-1)
        ?.some((message) => message.text === "回复 项目一共享对话") &&
        !streamed
          .at(-1)
          ?.some((message) => message.text === "回复 项目二共享对话"),
      "revocation removes only the revoked project's stream messages",
    );
    await assert.rejects(
      session().platformConversationHistory({
        projectId: "other-platform-project",
        conversationId: spaces.dialogueId,
      }),
      /无权访问这个项目/,
    );

    const firstNamed = input(
      randomUUID(),
      "new-platform-project",
      "命名对话的第一句话",
    );
    const named = {
      ...firstNamed,
      operation: {
        ...firstNamed.operation,
        conversationId: "named-conversation",
        newConversation: { title: "命名对话" },
      },
    };
    assert.deepEqual(await session().platformMessage(named), {
      commandId: named.commandId,
      entityId: named.commandId,
    });
    assert.deepEqual(
      await session().platformMessage(named),
      { commandId: named.commandId, entityId: named.commandId },
      "lost acknowledgements retry the same first input and conversation",
    );
    const namedDeadline = Date.now() + 4000;
    while (sent.length < 4 && Date.now() < namedDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sent.length, 4);
    let namedHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "named-conversation",
    });
    while (
      !namedHistory.runtime.messages.length &&
      Date.now() < namedDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      namedHistory = await session().platformConversationHistory({
        projectId: "new-platform-project",
        conversationId: "named-conversation",
      });
    }
    assert.deepEqual(
      namedHistory.runtime.messages.map((message) => message.text),
      ["回复 命名对话的第一句话"],
    );
    assert.equal(
      (
        await session().listPlatformConversations({
          projectId: "new-platform-project",
        })
      ).find((item) => item.id === "named-conversation")?.title,
      "命名对话",
    );
    await assert.rejects(
      domains.work.authority.withSession(
        localAccess,
        () => {},
        (actor) =>
          domains.work.service.startConversation(actor, {
            commandId: named.commandId,
            projectId: "new-platform-project",
            conversationId: "named-conversation",
            title: "命名对话",
            inputFingerprint: "0".repeat(64),
          }),
      ),
      /操作标识已经用于另一项请求/,
      "the first-input receipt must bind the exact durable Runtime request",
    );
    await assert.rejects(
      session().platformMessage({
        ...named,
        commandId: randomUUID(),
      }),
      /对话标识已经被使用/,
    );
    assertNoLegacyWorkspace();

    const renameConversation = {
      commandId: randomUUID(),
      conversationId: "named-conversation",
      expectedRevision: 1,
      title: "改名后的对话",
    };
    assert.equal(
      await session().updatePlatformConversation(renameConversation),
      "named-conversation",
    );
    assert.equal(
      await session().updatePlatformConversation(renameConversation),
      "named-conversation",
      "同一命令重试不能再次递增修订",
    );
    assert.equal(
      (
        await session().listPlatformConversations({
          projectId: "new-platform-project",
        })
      ).find((item) => item.id === "named-conversation")?.revision,
      2,
    );
    await session().updatePlatformConversation({
      commandId: randomUUID(),
      conversationId: "named-conversation",
      expectedRevision: 2,
      archived: true,
    });
    assert.equal(
      (
        await session().listPlatformConversations({
          projectId: "new-platform-project",
          archived: true,
        })
      ).find((item) => item.id === "named-conversation")?.title,
      "改名后的对话",
    );
    assert.deepEqual(
      (
        await session().platformConversationHistory({
          projectId: "new-platform-project",
          conversationId: "named-conversation",
        })
      ).runtime.messages.map((message) => message.text),
      ["回复 命名对话的第一句话"],
      "归档只修改导航，不删除 Runtime 消息",
    );

    const heldId = randomUUID();
    await runtime.as(localAccess, () =>
      runtime.enqueuePlatformInput(
        {
          id: heldId,
          projectId: "new-platform-project",
          conversationId: "restart-first-conversation",
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "重启后发送的首条消息",
          author: localAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        },
        { title: "重启恢复对话" },
      ),
    );
    await runtime.tick();
    assert.equal(sent.length, 4, "a held first input cannot dispatch early");
    assert.equal(
      (
        await session().listPlatformConversations({
          projectId: "new-platform-project",
        })
      ).some((item) => item.id === "restart-first-conversation"),
      false,
      "no empty named conversation appears before the first input commits",
    );
    await domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) =>
        domains.work.service.startConversation(actor, {
          commandId: heldId,
          projectId: "new-platform-project",
          conversationId: "restart-first-conversation",
          title: "重启恢复对话",
          inputFingerprint: runtime.as(localAccess, () =>
            runtime.platformInputFingerprint(heldId),
          ),
        }),
    );
    stopPlatformStream?.();
    stopPlatformStream = undefined;
    await runtime.stop();
    await domains.unbindRuntime(binding.authority);
    runtime = new RuntimeBridge(workspace, config);
    binding = domains.bindRuntime(runtime, localFiles);
    await runtime.tick();
    const recoveredDeadline = Date.now() + 4000;
    while (sent.length < 5 && Date.now() < recoveredDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sent.length, 5, "restart releases one committed first input");
    assert.deepEqual(
      (
        await session().platformConversationHistory({
          projectId: "new-platform-project",
          conversationId: "restart-first-conversation",
        })
      ).runtime.messages.map((message) => message.text),
      ["回复 重启后发送的首条消息"],
    );
    const originalReply = firstHistory.runtime.messages[0]!;
    const quote = {
      id: randomUUID(),
      source: {
        kind: "message" as const,
        projectId: originalReply.projectId,
        conversationId: originalReply.conversationId,
        messageId: originalReply.id,
        inputId: originalReply.inputId,
        title: "Morphz",
        createdAt: originalReply.createdAt,
      },
      text: originalReply.text,
      comment: "请解释这句",
    };
    const quoteCommand = input(
      randomUUID(),
      "new-platform-project",
      "继续讨论",
    );
    const quotedInput = {
      ...quoteCommand,
      operation: { ...quoteCommand.operation, textQuotes: [quote] },
    };
    const nanosQuote = {
      ...quote,
      id: randomUUID(),
      source: {
        ...quote.source,
        createdAt: quote.source.createdAt.replace("Z", "456Z"),
      },
    };
    const offsetQuote = {
      ...quote,
      id: randomUUID(),
      source: {
        ...quote.source,
        createdAt:
          new Date(Date.parse(quote.source.createdAt) + 8 * 3_600_000)
            .toISOString()
            .slice(0, 19) +
          quote.source.createdAt.slice(19, -1) +
          "+08:00",
      },
    };
    const cjkAttempt = `attempt-cjk-${command.commandId}`;
    const cjkSource =
      "好，提前一天就是 **10 月 23 日**。当天**上午 9 点（北京时间）**提醒你，可以吗？确认后我再设置定时提醒。";
    firstEvents.push(
      {
        id: `model_public_output_${cjkAttempt}`,
        sequence: firstEvents.length + 1,
        timestamp: quote.source.createdAt,
        topic: "runtime/model_public_output",
        payload: {
          root_turn_id: `root-${command.commandId}`,
          session_id: firstSessionId,
          attempt_id: cjkAttempt,
          first_visible_at: nanosQuote.source.createdAt,
          text: cjkSource,
          complete: true,
        },
      },
      {
        id: `reply-${cjkAttempt}`,
        sequence: firstEvents.length + 2,
        timestamp: quote.source.createdAt,
        topic: "chat/reply",
        payload: {
          root_turn_id: `root-${command.commandId}`,
          session_id: firstSessionId,
          attempt_id: cjkAttempt,
          text: cjkSource,
        },
      },
    );
    const cjkQuote = {
      ...quote,
      id: randomUUID(),
      source: { ...quote.source, messageId: `publication:${cjkAttempt}` },
      text: "好，提前一天就是 10 月 23 日。当天上午 9 点（北京时间）提醒你，可以吗？确认后我再设置定时提醒。",
    };
    const progressAttempt = `progress-attempt-${command.commandId}`;
    const progressId = `progress-${progressAttempt}`;
    const progressWrittenAt = new Date(
      Date.parse(quote.source.createdAt) + 60_000,
    ).toISOString();
    const progressText = "正在验证开发服务器的缓存与热更新。";
    const progressOutput: FixtureEvent = {
      id: `model_public_output_${progressAttempt}`,
      sequence: firstEvents.length + 1,
      timestamp: progressWrittenAt,
      topic: "runtime/model_public_output",
      payload: {
        session_id: firstSessionId,
        root_turn_id: `root-${command.commandId}`,
        attempt_id: progressAttempt,
        first_visible_at: nanosQuote.source.createdAt,
        text: progressText,
        complete: true,
      },
    };
    const progressEvent: FixtureEvent = {
      id: progressId,
      sequence: firstEvents.length + 2,
      timestamp: progressWrittenAt,
      topic: "chat/progress",
      payload: {
        session_id: firstSessionId,
        root_turn_id: `root-${command.commandId}`,
        attempt_id: progressAttempt,
        text: progressText,
      },
    };
    firstEvents.push(progressOutput, progressEvent);
    for (const host of [runtime, secondRuntime!]) {
      assert.equal(
        (
          await host.platformMessageSource(
            sourceScope,
            localAccess,
            progressId,
            command.commandId,
          )
        )?.createdAt,
        nanosQuote.source.createdAt,
        "a completed progress quote keeps its first-visible time on every Host",
      );
      const history = await host.platformConversationHistory(
        sourceScope,
        localAccess,
        { limit: 1 },
      );
      assert.equal(history.runtime.messages[0]?.id, progressId);
      assert.equal(
        history.runtime.messages[0]?.createdAt,
        nanosQuote.source.createdAt,
        "history and live progress use the same stable message time",
      );
      assert.deepEqual(
        history.nextCursor,
        {
          id: progressId,
          createdAt: sqlTimelineTime(progressWrittenAt).visible_at,
        },
        "pagination still uses Runtime's immutable ordering key",
      );
      const previous = await host.platformConversationHistory(
        sourceScope,
        localAccess,
        { limit: 1, before: history.nextCursor! },
      );
      assert.ok(previous.runtime.messages.every((m) => m.id !== progressId));
    }
    progressOutput.payload.root_turn_id = "unrelated-input-root";
    assert.equal(
      (
        await runtime.platformMessageSource(
          sourceScope,
          localAccess,
          progressId,
          command.commandId,
        )
      )?.createdAt,
      progressWrittenAt,
      "another root's public output cannot supply a quote timestamp",
    );
    progressOutput.payload.root_turn_id = `root-${command.commandId}`;
    const progressQuote = {
      ...quote,
      id: randomUUID(),
      source: {
        ...quote.source,
        messageId: progressId,
        createdAt: nanosQuote.source.createdAt,
      },
      text: progressText,
    };
    const quotes = [quote, nanosQuote, offsetQuote, cjkQuote, progressQuote];
    quotedInput.operation.textQuotes = quotes;
    const fullHistory = t.mock.method(
      runtime,
      "platformConversationHistory",
      () => {
        throw new Error("引用校验不能构造整份对话历史");
      },
    );
    await assert.rejects(
      session().platformMessage({
        ...quotedInput,
        operation: {
          ...quotedInput.operation,
          textQuotes: [
            {
              ...quote,
              source: { ...quote.source, messageId: "not-a-real-message" },
            },
          ],
        },
      }),
      /引用的原消息已不可用/,
    );
    for (const alteredQuote of [
      { ...quote, source: { ...quote.source, inputId: randomUUID() } },
      {
        ...quote,
        source: {
          ...quote.source,
          createdAt: quote.source.createdAt.replace(
            /\.(\d{6})Z$/,
            (_, fraction: string) =>
              `.${String(Number(fraction) + 1).padStart(6, "0")}Z`,
          ),
        },
      },
      { ...cjkQuote, text: cjkQuote.text.replace("上午 9 点", "上午 8 点") },
      {
        ...progressQuote,
        source: { ...progressQuote.source, createdAt: progressWrittenAt },
      },
    ])
      await assert.rejects(
        session().platformMessage({
          ...quotedInput,
          operation: { ...quotedInput.operation, textQuotes: [alteredQuote] },
        }),
        /引用的原消息已不可用/,
      );
    await assert.rejects(
      session().platformMessage({
        ...quotedInput,
        operation: {
          ...quotedInput.operation,
          textQuotes: [{ ...quote, text: "原消息没有说过这句话" }],
        },
      }),
      /引用的原消息已不可用/,
    );
    assert.deepEqual(await session().platformMessage(quotedInput), {
      commandId: quotedInput.commandId,
      entityId: quotedInput.commandId,
    });
    assert.equal(fullHistory.mock.callCount(), 0);
    fullHistory.mock.restore();
    await runtime.tick();
    const quoteDeadline = Date.now() + 4000;
    while (sent.length < 6 && Date.now() < quoteDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(sent.length, 6);
    const quoteRequest = sent.at(-1)!.message as {
      content: { value: { text: string } };
    };
    const quoteMetadata = sent.at(-1)!.client_metadata as {
      source: { body: string; textQuotes: unknown[] };
    };
    assert.match(quoteRequest.content.value.text, /回复 从新项目发送/);
    assert.match(quoteRequest.content.value.text, /继续讨论/);
    assert.equal(quoteMetadata.source.body, "继续讨论");
    assert.deepEqual(quoteMetadata.source.textQuotes, quotes);
    const quoteHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    assert.equal(
      quoteHistory.inputs.find((item) => item.id === quotedInput.commandId)
        ?.body,
      "继续讨论",
      "history displays the Human's words, not the expanded Runtime prompt",
    );
    assert.deepEqual(
      quoteHistory.inputs.find((item) => item.id === quotedInput.commandId)
        ?.textQuotes,
      quotes,
      "history retains the exact quoted source for later navigation",
    );
    const originalDirectory = join(directory, "original-files");
    mkdirSync(originalDirectory);
    writeFileSync(join(originalDirectory, "note.txt"), "原位文件内容");
    assert.deepEqual(
      await session().directoryScope({
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
      }),
      { authorized: true },
      "directory choice checks the Platform conversation, not a legacy project",
    );
    const directoryGrant = localFiles.authorizeDirectory(
      originalDirectory,
      "new-platform-project",
      "new-platform-project",
      localAccess,
    );
    const localFile = localFiles.select(
      join(originalDirectory, "note.txt"),
      "new-platform-project",
      localAccess,
    );
    assert.deepEqual(
      await session().directories({
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
      }),
      [directoryGrant],
    );
    assert.equal(
      (
        await session().localFiles({
          projectId: "new-platform-project",
          grantId: localFile.reference.grantId,
        })
      )?.reference.version,
      localFile.reference.version,
    );
    const localInput = input(
      randomUUID(),
      "new-platform-project",
      "请读取已授权的原位文件",
    );
    await session().platformMessage({
      ...localInput,
      operation: {
        ...localInput.operation,
        localFile: localFile.reference,
        directories: [directoryGrant],
      },
    });
    await runtime.tick();
    const localMessage = sent.find(
      (message) => message.client_message_id === localInput.commandId,
    )!;
    assert.equal(
      (localMessage.message as { format: { version: string } }).format.version,
      "3",
    );
    const localHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    assert.deepEqual(
      localHistory.inputs.find((item) => item.id === localInput.commandId)
        ?.localFile,
      localFile.reference,
    );
    assert.deepEqual(
      localHistory.inputs.find((item) => item.id === localInput.commandId)
        ?.directories,
      [directoryGrant],
    );
    await assert.rejects(
      session().directoryScope({
        projectId: "new-platform-project",
        conversationId: "other-platform-project",
      }),
      /对话不属于|范围/,
    );
    const foreignLocalInput = input(
      randomUUID(),
      "other-platform-project",
      "请读取文件",
    );
    await assert.rejects(
      session().platformMessage({
        ...foreignLocalInput,
        operation: {
          ...foreignLocalInput.operation,
          localFile: localFile.reference,
        },
      }),
      /无权访问|未获授权/,
    );
    await session().directories(
      {
        projectId: "new-platform-project",
        conversationId: "new-platform-project",
        grantId: directoryGrant.grantId,
      },
      true,
    );
    const revokedDirectoryInput = input(
      randomUUID(),
      "new-platform-project",
      "再读取目录",
    );
    await assert.rejects(
      session().platformMessage({
        ...revokedDirectoryInput,
        operation: {
          ...revokedDirectoryInput.operation,
          directories: [directoryGrant],
        },
      }),
      /撤销|未获授权/,
    );
    assertNoLegacyWorkspace();
    const combinedEvents = events.get(sharedSessionId)!;
    for (const [inputId, threadId] of [
      [sharedA.commandId, "combined-thread-a"],
      [sharedB.commandId, "combined-thread-b"],
    ])
      combinedEvents.push({
        id: `result-${threadId}`,
        sequence: combinedEvents.length + 1,
        timestamp: "2030-01-01T00:00:00.000Z",
        topic: "runtime/thread_result",
        payload: { root_turn_id: `root-${inputId}`, thread_id: threadId },
      });
    await runtime.tick();
    await runtime.stop();
    await domains.unbindRuntime(binding.authority);
    runtime = new RuntimeBridge(workspace, config);
    binding = domains.bindRuntime(runtime, localFiles);
    combinedEvents.push({
      id: "combined-cross-project-reply",
      sequence: combinedEvents.length + 1,
      timestamp: "2030-01-01T00:00:01.000Z",
      topic: "chat/reply",
      payload: {
        text: "共享 Session 的合并回复",
        covers: ["combined-thread-a", "combined-thread-b"],
      },
    });
    await runtime.tick();
    const scopedActivity = runtime.platformNavigationSnapshot(localAccess, [
      "new-platform-project",
    ]);
    assert.equal(
      runtime.platformNavigationSnapshot(localAccess, ["new-platform-project"])
        .historyVersion,
      scopedActivity.historyVersion,
      "unchanged Runtime state keeps the history cache valid",
    );
    assert.ok(
      (scopedActivity.activityByProject["new-platform-project"] ?? "") <
        "2030-01-01T00:00:01.000Z",
      "ambiguous shared-Session replies cannot be attributed using only visible deliveries",
    );
    assert.equal(
      scopedActivity.activityByProject["other-platform-project"],
      undefined,
    );
    assert.deepEqual(
      runtime.platformNavigationSnapshot(localAccess, ["new-platform-project"])
        .activityByProject,
      scopedActivity.activityByProject,
      "unchanged navigation can reuse its event projection",
    );
    combinedEvents.push({
      id: "later-project-a-reply",
      sequence: combinedEvents.length + 1,
      timestamp: "2030-01-01T00:00:02.000Z",
      topic: "chat/reply",
      payload: {
        root_turn_id: `root-${sharedA.commandId}`,
        text: "只属于项目一的追加回复",
      },
    });
    await runtime.tick();
    assert.notEqual(
      runtime.platformNavigationSnapshot(localAccess, ["new-platform-project"])
        .historyVersion,
      scopedActivity.historyVersion,
      "new Runtime events invalidate cached message history",
    );
    assert.equal(
      runtime.platformNavigationSnapshot(localAccess, ["new-platform-project"])
        .activityByProject["new-platform-project"],
      "2030-01-01T00:00:02.000Z",
      "new Runtime events invalidate only the derived activity tail",
    );
    assert.equal(
      runtime.platformNavigationSnapshot(localAccess, [
        "other-platform-project",
      ]).activityByProject["new-platform-project"],
      undefined,
      "cached activity cannot bypass current Platform project grants",
    );
    const attachmentBytes = Buffer.from(
      "真实消息附件：不会写入 workspace BLOB。",
      "utf8",
    );
    const uploaded = await session().addAttachment({
      name: "说明.md",
      data: attachmentBytes,
    });
    assert.equal(uploaded.mime, "text/markdown");
    assert.deepEqual(
      Buffer.from((await session().asset(uploaded.assetId, true)).bytes),
      attachmentBytes,
    );
    const withAttachment = input(
      randomUUID(),
      "new-platform-project",
      "请读附件",
    );
    await session().platformMessage({
      ...withAttachment,
      operation: {
        ...withAttachment.operation,
        attachments: [{ ...uploaded, name: "说明.md" }],
      },
    });
    await runtime.tick();
    const delivered = sent.find(
      (item) => item.client_message_id === withAttachment.commandId,
    );
    assert.ok(
      delivered,
      "the same Platform message is delivered with its attachment",
    );
    const stageRef = (
      delivered.message as {
        content: { value: { attachments: Array<{ stage_id: string }> } };
      }
    ).content.value.attachments[0]!.stage_id;
    assert.deepEqual(stages.get(stageRef)?.bytes, attachmentBytes);
    const attachedHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    assert.deepEqual(
      attachedHistory.inputs.find(
        (item) => item.id === withAttachment.commandId,
      )?.attachments,
      [{ ...uploaded, name: "说明.md" }],
    );
    const remoteAttachmentSource = {
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
      inputId: withAttachment.commandId,
    };
    assert.deepEqual(
      Buffer.from(
        (
          await new Application(secondWorkspace!, {
            runtime: secondRuntime!,
            platformWork: domains.work,
          })
            .session(localAccess)
            .asset(uploaded.assetId, true, remoteAttachmentSource)
        ).bytes,
      ),
      attachmentBytes,
      "a second Host previews an accepted attachment without the sender's Store",
    );
    const remoteApplication = new Application(secondWorkspace!, {
      runtime: secondRuntime!,
      platformWork: domains.work,
    });
    const attachmentQuery = new URLSearchParams(
      remoteAttachmentSource,
    ).toString();
    const remoteDesktop = new LocalApplicationConnection(remoteApplication);
    try {
      const resource = embeddedResources("/nonexistent", remoteDesktop);
      const preview = await resource(
        new Request(
          `morphz://app/api/attachments/${uploaded.assetId}?${attachmentQuery}`,
        ),
      );
      assert.equal(preview.status, 200);
      assert.deepEqual(
        Buffer.from(await preview.arrayBuffer()),
        attachmentBytes,
      );
      assert.equal(
        (
          await resource(
            new Request(
              `morphz://app/api/attachments/${uploaded.assetId}?projectId=new-platform-project`,
            ),
          )
        ).status,
        400,
      );
    } finally {
      remoteDesktop.close();
    }
    const attachmentProbe = createServer();
    await new Promise<void>((resolve) =>
      attachmentProbe.listen(0, "127.0.0.1", resolve),
    );
    const attachmentPort = (attachmentProbe.address() as { port: number }).port;
    await new Promise<void>((resolve) =>
      attachmentProbe.close(() => resolve()),
    );
    const attachmentServer = createAppServer(secondWorkspace!, {
      port: attachmentPort,
      webRoot: "/nonexistent",
      runtime: secondRuntime!,
      platformWork: domains.work,
    });
    await new Promise<void>((resolve) =>
      attachmentServer.listen(attachmentPort, "127.0.0.1", resolve),
    );
    try {
      const origin = `http://127.0.0.1:${attachmentPort}`;
      const preview = await fetch(
        `${origin}/api/attachments/${uploaded.assetId}?${attachmentQuery}`,
      );
      assert.equal(preview.status, 200);
      assert.deepEqual(
        Buffer.from(await preview.arrayBuffer()),
        attachmentBytes,
      );
      const malformed = await fetch(
        `${origin}/api/attachments/${uploaded.assetId}?projectId=new-platform-project`,
      );
      assert.equal(malformed.status, 400);
    } finally {
      await new Promise<void>((resolve) =>
        attachmentServer.close(() => resolve()),
      );
    }
    await assert.rejects(
      secondRuntime!.platformAcceptedAttachment(
        {
          projectId: "other-platform-project",
          conversationId: "other-platform-project",
        },
        localAccess,
        withAttachment.commandId,
        uploaded.assetId,
      ),
      /无权访问这个项目/,
      "a valid hash does not bypass current Platform membership",
    );
    assert.equal(
      await secondRuntime!.platformAcceptedAttachment(
        remoteAttachmentSource,
        localAccess,
        withAttachment.commandId,
        "0".repeat(64),
      ),
      null,
      "the exact accepted message must declare the requested asset",
    );
    const stage = stages.get(stageRef)!;
    const originalBytes = stage.bytes;
    stage.bytes = Buffer.from("altered Runtime attachment");
    try {
      await assert.rejects(
        secondRuntime!.platformAcceptedAttachment(
          remoteAttachmentSource,
          localAccess,
          withAttachment.commandId,
          uploaded.assetId,
        ),
        /摘要不匹配|大小或摘要不匹配/,
      );
    } finally {
      stage.bytes = originalBytes;
    }

    const productionId = "message-script-one";
    const itemId = "message-episode-one";
    const createdScript = await session().createPlatformScript({
      commandId: randomUUID(),
      productionId,
      projectId: "new-platform-project",
      title: "消息剧本",
    });
    const { sources: _legacySources, ...empty } = emptyScriptDraft("第一集");
    await session().createPlatformScriptItem({
      commandId: randomUUID(),
      contentId: createdScript.contentId,
      itemId,
      expectedActivityRevision: 1,
      kind: "episode",
      draft: { ...empty, text: "原稿。", sources: [] },
    });
    const scriptQuote = {
      id: randomUUID(),
      text: "原稿。",
      comment: "请继续这一幕",
      source: {
        kind: "script" as const,
        projectId: "new-platform-project",
        title: "消息剧本 · 第一集",
        productionId,
        entryId: itemId,
        revision: 1,
      },
    };
    const scriptQuoteInput = input(randomUUID(), "new-platform-project", "");
    await session().platformMessage({
      ...scriptQuoteInput,
      operation: {
        ...scriptQuoteInput.operation,
        textQuotes: [scriptQuote],
      },
    });
    await runtime.tick();
    assert.ok(
      sent.some(
        (message) => message.client_message_id === scriptQuoteInput.commandId,
      ),
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...scriptQuoteInput.operation,
          textQuotes: [{ ...scriptQuote, text: "伪造的剧本原文" }],
        },
      }),
      /引用文字不属于选定的剧本版本/,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...scriptQuoteInput.operation,
          textQuotes: [
            {
              ...scriptQuote,
              source: {
                ...scriptQuote.source,
                candidateId: "missing-candidate",
              },
            },
          ],
        },
      }),
      /候选稿不存在/,
    );
    const draftQuote = {
      ...scriptQuote,
      id: randomUUID(),
      draft: true,
      text: "尚未保存的修改",
      anchor: {
        start: 0,
        end: 7,
        prefix: "",
        suffix: "",
        field: "正文",
      },
    };
    await session().platformMessage({
      ...input(randomUUID(), "new-platform-project", ""),
      operation: {
        ...scriptQuoteInput.operation,
        textQuotes: [draftQuote],
      },
    });
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...scriptQuoteInput.operation,
          textQuotes: [
            {
              ...draftQuote,
              id: randomUUID(),
              anchor: { ...draftQuote.anchor, field: undefined },
            },
          ],
        },
      }),
      /引用文字不属于选定的剧本版本|Invalid input/,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...scriptQuoteInput.operation,
          textQuotes: [
            {
              ...scriptQuote,
              source: { ...scriptQuote.source, projectId: "unknown-project" },
            },
          ],
        },
      }),
      /项目|剧本归属/,
    );
    await session().updatePlatformScript({
      commandId: randomUUID(),
      contentId: createdScript.contentId,
      expectedRevision: 1,
      title: "消息剧本",
      brief: { ...emptyScriptBrief, modelProcessingAllowed: true },
      reviewerPrincipalIds: [localAccess.principalId],
      template: defaultScriptExportTemplate,
    });
    const generatedInput = input(
      randomUUID(),
      "new-platform-project",
      "请改写第一集",
    );
    const generation = {
      productionId,
      targetId: itemId,
      baseRevision: 1,
      contextRevision: 2,
      purpose: "rewrite" as const,
      references: [],
      maxCandidates: 1,
      maxOutputCharacters: 2000,
      maxReviewPasses: 1,
    };
    await session().platformMessage({
      ...generatedInput,
      operation: { ...generatedInput.operation, scriptGeneration: generation },
    });
    await domains.content.authority.withSession(
      localAccess,
      () => {},
      async (actor) => {
        assert.deepEqual(
          (
            await domains.content.studio.readPreparation({
              credential: actor.credential,
              productionId,
              inputId: generatedInput.commandId,
            })
          )?.generation,
          generation,
        );
      },
    );
    await runtime.tick();
    assert.ok(
      sent.some(
        (message) => message.client_message_id === generatedInput.commandId,
      ),
    );
    const original = await session().createPlatformDocument({
      commandId: randomUUID(),
      objectId: randomUUID(),
      projectId: "new-platform-project",
      title: "可引用文档",
      markdown: "这是 **重点段落**，可从消息里引用。",
    });
    const quoted = {
      id: randomUUID(),
      text: "这是 重点段落，可从消息里引用。",
      comment: "请解释",
      source: {
        kind: "artifact" as const,
        projectId: "new-platform-project",
        title: "可引用文档",
        artifactId: original.contentId,
        revision: 1,
      },
    };
    const quoteInput = input(randomUUID(), "new-platform-project", "");
    await session().platformMessage({
      ...quoteInput,
      operation: { ...quoteInput.operation, textQuotes: [quoted] },
    });
    await runtime.tick();
    assert.ok(
      sent.some(
        (message) => message.client_message_id === quoteInput.commandId,
      ),
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...quoteInput.operation,
          textQuotes: [{ ...quoted, text: "原文中不存在的句子" }],
        },
      }),
      /引用文字不属于选定的内容版本/,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...quoteInput.operation,
          textQuotes: [
            {
              ...quoted,
              source: { ...quoted.source, projectId: "unknown-project" },
            },
          ],
        },
      }),
      /项目|引用的内容/,
    );
    const sections = await session().readPlatformReaderContents({
      artifactId: original.contentId,
      revision: 1,
    });
    const section = await session().readPlatformReaderSection({
      artifactId: original.contentId,
      revision: 1,
      sectionId: sections[0]!.id,
    });
    const start = section.text.indexOf("重点段落");
    assert.ok(start >= 0);
    const contentMessage = input(
      randomUUID(),
      "new-platform-project",
      "讨论这份文档",
    );
    await session().platformMessage({
      ...contentMessage,
      operation: {
        ...contentMessage.operation,
        artifactId: original.contentId,
        artifactRevision: 1,
        selection: "重点段落",
      },
    });
    await runtime.tick();
    const contentRequest = sent.find(
      (message) => message.client_message_id === contentMessage.commandId,
    );
    assert.deepEqual(
      (contentRequest?.message as { content: { value: { object: unknown } } })
        .content.value.object,
      { artifact_id: original.contentId, revision: 1 },
    );
    const contentHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    assert.equal(
      contentHistory.inputs.find((item) => item.id === contentMessage.commandId)
        ?.artifactId,
      original.contentId,
    );
    const taskId = `task_${randomUUID().replaceAll("-", "")}`;
    await session().createPlatformTask({
      commandId: randomUUID(),
      taskId,
      projectId: "new-platform-project",
      title: "核对原稿",
      description: "检查原稿的关键段落",
      assigneeId: localAccess.actantId,
    });
    const taskMessage = input(
      randomUUID(),
      "new-platform-project",
      "这件事项下一步怎么做？",
    );
    await session().platformMessage({
      ...taskMessage,
      operation: {
        ...taskMessage.operation,
        artifactId: taskId,
        artifactRevision: 1,
      },
    });
    await runtime.tick();
    assert.deepEqual(
      (
        sent.find(
          (message) => message.client_message_id === taskMessage.commandId,
        )?.message as { content: { value: { object: unknown } } }
      ).content.value.object,
      { artifact_id: taskId, revision: 1 },
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "other-platform-project", "跨项目内容"),
        operation: {
          ...contentMessage.operation,
          projectId: "other-platform-project",
        },
      }),
      /内容不属于本次对话|无权访问这个项目/,
    );
    const readingPosition = input(
      randomUUID(),
      "new-platform-project",
      "我在看这一节",
    );
    const currentReading = {
      book: section.book,
      chapter: section.title,
      location: {
        sourceId: section.sourceId,
        sectionId: section.id,
        start,
        end: start,
      },
    };
    await session().platformMessage({
      ...readingPosition,
      operation: {
        ...readingPosition.operation,
        artifactId: original.contentId,
        artifactRevision: 1,
        reading: currentReading,
      },
    });
    await runtime.tick();
    assert.equal(
      (
        sent.find(
          (message) => message.client_message_id === readingPosition.commandId,
        )?.message as { format: { version: string } }
      ).format.version,
      "9",
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", "伪造阅读位置"),
        operation: {
          ...readingPosition.operation,
          artifactId: original.contentId,
          artifactRevision: 1,
          reading: {
            ...currentReading,
            location: {
              ...currentReading.location,
              sourceId: "forged-source",
            },
          },
        },
      }),
      /阅读位置与原件版本不匹配/,
    );
    const selectedReading = input(
      randomUUID(),
      "new-platform-project",
      "这几个字是什么意思？",
    );
    const selectedReference = {
      ...currentReading,
      location: { ...currentReading.location, end: start + 4 },
      quote: section.text.slice(start, start + 4),
      before: section.text.slice(Math.max(0, start - 600), start),
      after: section.text.slice(start + 4, start + 304),
    };
    await session().platformMessage({
      ...selectedReading,
      operation: {
        ...selectedReading.operation,
        artifactId: original.contentId,
        artifactRevision: 1,
        selection: selectedReference.quote,
        reading: selectedReference,
      },
    });
    await runtime.tick();
    assert.equal(
      (
        sent.find(
          (message) => message.client_message_id === selectedReading.commandId,
        )?.message as { format: { version: string } }
      ).format.version,
      "8",
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", "伪造前文"),
        operation: {
          ...selectedReading.operation,
          artifactId: original.contentId,
          artifactRevision: 1,
          selection: selectedReference.quote,
          reading: { ...selectedReference, before: "不存在的前文" },
        },
      }),
      /阅读选文前文已变化/,
    );
    const readingQuote = {
      id: randomUUID(),
      text: "重点段落",
      comment: "联系前文",
      source: {
        kind: "reading" as const,
        artifactId: original.contentId,
        revision: 1,
        projectId: "new-platform-project",
        title: "可引用文档",
        chapter: section.title,
        location: {
          sourceId: section.sourceId,
          sectionId: section.id,
          start,
          end: start + 4,
        },
      },
    };
    const readingInput = input(randomUUID(), "new-platform-project", "");
    await session().platformMessage({
      ...readingInput,
      operation: { ...readingInput.operation, textQuotes: [readingQuote] },
    });
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...readingInput.operation,
          textQuotes: [{ ...readingQuote, text: "另一段不存在的文字" }],
        },
      }),
      /引用文字不属于选定的阅读位置/,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...readingInput.operation,
          textQuotes: [
            {
              ...readingQuote,
              source: {
                ...readingQuote.source,
                location: {
                  ...readingQuote.source.location,
                  sourceId: "forged-source",
                },
              },
            },
          ],
        },
      }),
      /引用文字不属于选定的阅读位置/,
    );
    const webQuote = {
      id: randomUUID(),
      text: "网页上选中的一句话",
      comment: "这里是什么意思？",
      source: {
        kind: "web" as const,
        projectId: "new-platform-project",
        title: "当前网页",
        url: "https://example.com/article",
        pageId: randomUUID(),
        epoch: randomUUID(),
      },
    };
    const webInput = input(randomUUID(), "new-platform-project", "");
    await session().platformMessage({
      ...webInput,
      operation: { ...webInput.operation, textQuotes: [webQuote] },
    });
    await runtime.tick();
    const webMessage = sent.find(
      (message) => message.client_message_id === webInput.commandId,
    )!;
    assert.match(
      (webMessage.message as { content: { value: { text: string } } }).content
        .value.text,
      /网页上选中的一句话/,
    );
    assert.match(
      (webMessage.message as { content: { value: { text: string } } }).content
        .value.text,
      /服务端未核验来源原文/,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...webInput.operation,
          textQuotes: [
            {
              ...webQuote,
              source: { ...webQuote.source, projectId: "unknown-project" },
            },
          ],
        },
      }),
      /项目|引用来源/,
    );
    const surfaceInput = input(randomUUID(), "new-platform-project", "");
    await session().platformMessage({
      ...surfaceInput,
      operation: {
        ...surfaceInput.operation,
        textQuotes: [
          {
            id: randomUUID(),
            text: "界面里的选中文字",
            comment: "请解释",
            source: {
              kind: "surface",
              projectId: "new-platform-project",
              title: "工作台",
            },
          },
        ],
      },
    });
    await runtime.tick();
    assert.ok(
      sent.some(
        (message) => message.client_message_id === surfaceInput.commandId,
      ),
      "Client selections can be discussed without a saved App original",
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", ""),
        operation: {
          ...surfaceInput.operation,
          textQuotes: [
            {
              id: randomUUID(),
              text: "另一个项目的界面文字",
              comment: "",
              source: {
                kind: "surface",
                projectId: "other-platform-project",
                title: "工作台",
              },
            },
          ],
        },
      }),
      /项目|引用来源/,
    );
    assertNoLegacyWorkspace();
    await runtime.stop();
    await domains.unbindRuntime(binding.authority);
    runtime = new RuntimeBridge(workspace, config);
    binding = domains.bindRuntime(runtime, localFiles);
    assert.deepEqual(
      (
        await session().platformConversationHistory({
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        })
      ).inputs.find((item) => item.id === withAttachment.commandId)
        ?.attachments,
      [{ ...uploaded, name: "说明.md" }],
      "attachment references survive Host restart",
    );
    await runtime.tick();
    assert.equal(
      sent.filter((item) => item.client_message_id === withAttachment.commandId)
        .length,
      1,
      "restart does not deliver the same attached input twice",
    );
    const probeInterrupted = input(
      randomUUID(),
      "new-platform-project",
      "能力查询暂时失败的原消息",
    );
    capabilityProbeStatus = 503;
    await session().platformMessage(probeInterrupted);
    await runtime.tick();
    const interruptedHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    const interruptedDelivery = interruptedHistory.runtime.deliveries.find(
      (delivery) => delivery.inputId === probeInterrupted.commandId,
    );
    assert.equal(interruptedDelivery?.state, "queued");
    assert.equal(interruptedDelivery?.error, null);
    assert.match(interruptedHistory.runtime.error, /正在重试.*原消息已保留/);
    assert.equal(
      sent.filter(
        (item) => item.client_message_id === probeInterrupted.commandId,
      ).length,
      0,
      "a transient capabilities failure must not send or fail the original input",
    );
    await runtime.stop();
    await domains.unbindRuntime(binding.authority);
    runtime = new RuntimeBridge(workspace, config);
    binding = domains.bindRuntime(runtime, localFiles);
    capabilityProbeStatus = 200;
    await runtime.tick();
    assert.equal(
      sent.filter(
        (item) => item.client_message_id === probeInterrupted.commandId,
      ).length,
      1,
      "the queued input is sent exactly once when the probe recovers",
    );
    const needsNewRuntime = input(
      randomUUID(),
      "new-platform-project",
      "升级前保留的消息",
    );
    clientMetadataAvailable = false;
    await session().platformMessage(needsNewRuntime);
    await runtime.tick();
    const unsupportedHistory = await session().platformConversationHistory({
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    });
    assert.match(
      unsupportedHistory.runtime.deliveries.find(
        (delivery) => delivery.inputId === needsNewRuntime.commandId,
      )?.error ?? "",
      /服务版本过旧.*更新后可重试.*消息已保留/,
    );
    assert.equal(
      sent.filter(
        (item) => item.client_message_id === needsNewRuntime.commandId,
      ).length,
      0,
      "a Runtime without the metadata contract must not receive a partial request",
    );
    clientMetadataAvailable = true;
    assert.deepEqual(await session().sendInput(needsNewRuntime.commandId), {
      accepted: true,
    });
    await runtime.tick();
    assert.equal(
      sent.filter(
        (item) => item.client_message_id === needsNewRuntime.commandId,
      ).length,
      1,
    );
    const retryable = input(
      randomUUID(),
      "new-platform-project",
      "失败后发送原消息",
    );
    failNextMessageId = retryable.commandId;
    await session().platformMessage(retryable);
    await runtime.tick();
    const failedHistory = await session().platformConversationHistory({
      projectId: retryable.operation.projectId,
      conversationId: retryable.operation.projectId,
    });
    assert.equal(
      failedHistory.runtime.deliveries.find(
        (delivery) => delivery.inputId === retryable.commandId,
      )?.state,
      "failed",
    );
    assert.equal(
      sent.filter((item) => item.client_message_id === retryable.commandId)
        .length,
      0,
    );
    assert.deepEqual(await session().sendInput(retryable.commandId), {
      accepted: true,
    });
    await runtime.tick();
    assert.equal(
      sent.filter((item) => item.client_message_id === retryable.commandId)
        .length,
      1,
      "retry dispatches the same durable Runtime input, not a new message",
    );
    await assert.rejects(
      session().sendInput(retryable.commandId),
      /已发送或送达状态尚未确认/,
    );
    await assert.rejects(session().sendInput(randomUUID()), /不属于当前用户/);
    const scriptInput = input(
      randomUUID(),
      "new-platform-project",
      "继续处理当前剧本",
    );
    await session().platformMessage({
      ...scriptInput,
      operation: {
        ...scriptInput.operation,
        application: { id: "morphz.script-studio", version: "1.0.0" },
      },
    });
    await runtime.tick();
    const scriptRequest = sent.find(
      (item) => item.client_message_id === scriptInput.commandId,
    );
    assert.deepEqual(
      (scriptRequest?.activation as { harness?: unknown }).harness,
      scriptStudioApplication.harness,
      "the Host pins the installed app Harness instead of dropping Client app context",
    );
    assert.equal(
      (
        await session().platformConversationHistory({
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        })
      ).inputs.find((item) => item.id === scriptInput.commandId)?.application
        ?.id,
      "morphz.script-studio",
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", "错误应用版本"),
        operation: {
          ...scriptInput.operation,
          application: { id: "morphz.script-studio", version: "9.0.0" },
        },
      }),
      /应用版本不可用/,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", "旧窗口标识"),
        operation: {
          ...scriptInput.operation,
          application: undefined,
          applicationInstanceId: randomUUID(),
        },
      }),
      /应用类型/,
    );
    const browserInput = input(
      randomUUID(),
      "new-platform-project",
      "看看这一页",
    );
    const browserReference = {
      pageId: randomUUID(),
      epoch: randomUUID(),
      url: "https://example.com/current",
      title: "当前网页",
    };
    await session().platformMessage({
      ...browserInput,
      operation: { ...browserInput.operation, browser: browserReference },
    });
    await runtime.tick();
    assert.deepEqual(
      (
        sent.find((item) => item.client_message_id === browserInput.commandId)
          ?.message as { content: { value: { browser: unknown } } }
      ).content.value.browser,
      browserReference,
      "current-page metadata reaches Runtime as an untrusted reference, not a grant",
    );
    assert.deepEqual(
      (
        await session().platformConversationHistory({
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        })
      ).inputs.find((item) => item.id === browserInput.commandId)?.browser,
      browserReference,
    );
    const supplementTarget = {
      mode: "supplement" as const,
      inputId: scriptInput.commandId,
      threadId: `thread-${scriptInput.commandId}`,
      generation: 1,
    };
    const supplement = input(
      randomUUID(),
      "new-platform-project",
      "补充：保留上一版的结尾",
    );
    const supplementCommand = {
      ...supplement,
      operation: {
        ...supplement.operation,
        continuation: supplementTarget,
      },
    };
    assert.deepEqual(await session().platformMessage(supplementCommand), {
      commandId: supplement.commandId,
      entityId: supplement.commandId,
    });
    const supplementRequest = sent.find(
      (item) => item.client_message_id === supplement.commandId,
    );
    assert.deepEqual(
      (supplementRequest?.activation as { input_destination?: unknown })
        .input_destination,
      {
        kind: "thread",
        thread_id: supplementTarget.threadId,
        generation: 1,
      },
    );
    assert.equal(
      sentSessions.get(supplement.commandId),
      sentSessions.get(scriptInput.commandId),
      "supplement uses the original Runtime Session, not a new chat root",
    );
    assert.deepEqual(
      (
        await session().platformConversationHistory({
          projectId: "new-platform-project",
          conversationId: "new-platform-project",
        })
      ).inputs.find((item) => item.id === supplement.commandId)?.continuation,
      supplementTarget,
    );
    assert.deepEqual(await session().platformMessage(supplementCommand), {
      commandId: supplement.commandId,
      entityId: supplement.commandId,
    });
    assert.equal(
      sent.filter((item) => item.client_message_id === supplement.commandId)
        .length,
      1,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", "越界补充"),
        operation: {
          ...supplementCommand.operation,
          conversationId: spaces.dialogueId,
        },
      }),
      /补充目标不属于当前对话/,
    );
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), "new-platform-project", "过时代次"),
        operation: {
          ...supplementCommand.operation,
          continuation: { ...supplementTarget, generation: 2 },
        },
      }),
      /执行代次已变化/,
    );
    assertNoLegacyWorkspace();
    const selectedScope = {
      projectId: "new-platform-project",
      conversationId: "new-platform-project",
    };
    const beforeRemoteEvent =
      await session().platformRuntimeNavigation(selectedScope);
    const localVersion = runtime.platformNavigationSnapshot(localAccess, [
      "new-platform-project",
      "other-platform-project",
    ]).historyVersion;
    const remoteSessionId = sentSessions.get(command.commandId)!;
    const remoteEvents = events.get(remoteSessionId)!;
    remoteEvents.push({
      id: `remote-host-event-${randomUUID()}`,
      sequence: remoteEvents.at(-1)!.sequence + 1,
      timestamp: new Date().toISOString(),
      topic: "runtime/remote-host-marker",
      payload: { session_id: remoteSessionId },
    });
    assert.equal(
      runtime.platformNavigationSnapshot(localAccess, [
        "new-platform-project",
        "other-platform-project",
      ]).historyVersion,
      localVersion,
      "the receiving Host did not ingest another Host's event",
    );
    assert.notEqual(
      (await session().platformRuntimeNavigation(selectedScope)).historyVersion,
      beforeRemoteEvent.historyVersion,
      "the selected conversation invalidates its cache from Runtime's persistent head",
    );
    const failedAttempt = "history-protocol-" + command.commandId;
    const originalDiagnostic =
      "The model returned invalid response-annotation control syntax.";
    const failureRoute = {
      session_id: remoteSessionId,
      context_id: sessions.get(remoteSessionId)!.context_id,
      root_turn_id: `root-${command.commandId}`,
      attempt_id: failedAttempt,
      thread_id: `thread-${command.commandId}`,
      model_output_visibility: "public",
    };
    const reason =
      'schema_validation_failed: Schema validation failed at JSON pointer ""';
    remoteEvents.push({
      id: "actual-protocol-diagnostic",
      sequence: remoteEvents.at(-1)!.sequence + 1,
      timestamp: new Date().toISOString(),
      topic: "runtime/response_protocol_error",
      actor: "Runtime-Orchestrator",
      payload: {
        ...failureRoute,
        reason,
        response_capture: { reasoning: "not public diagnostic text" },
      },
    });
    remoteEvents.push({
      id: "terminal-protocol-history",
      sequence: remoteEvents.at(-1)!.sequence + 1,
      timestamp: new Date().toISOString(),
      topic: "session/io_state",
      payload: {
        ...failureRoute,
        terminal_kind: "failed",
        runtime_failure_kind: "response_annotations_protocol",
        text: originalDiagnostic,
      },
    });
    for (let refresh = 0; refresh < 2; refresh++) {
      const reloaded =
        await session().platformConversationHistory(selectedScope);
      const failure = reloaded.runtime.messages.find(
        (item) => item.failure?.attemptId === failedAttempt,
      );
      assert.ok(
        failure,
        "Runtime terminal protocol failure survives paged history and reload",
      );
      assert.equal(failure.kind, "error");
      assert.equal(
        failure.text,
        originalDiagnostic,
        "raw source is preserved for details/copy",
      );
      assert.deepEqual(failure.failure, {
        kind: "response_protocol",
        phase: "terminal",
        attemptId: failedAttempt,
        state: "response_annotations",
        diagnostics: [{ eventId: "actual-protocol-diagnostic", reason }],
      });
      assert.ok(
        !JSON.stringify(failure).includes("not public diagnostic text"),
      );
    }
    // Accepted Human comments must resolve through Runtime's immutable source,
    // on another Host too; the original quoted material is not their own text.
    const commentProject = "quoted-human-comment-project";
    await session().createPlatformProject({
      commandId: randomUUID(),
      projectId: commentProject,
      title: "TEST 已接收评论来源",
    });
    const commentCommand = input(randomUUID(), commentProject, "TEST 本人正文");
    const comment = "TEST 本人对原资料的评论";
    await session().platformMessage({
      ...commentCommand,
      operation: {
        ...commentCommand.operation,
        textQuotes: [
          {
            id: randomUUID(),
            source: {
              kind: "surface",
              projectId: commentProject,
              title: "TEST 原资料",
            },
            text: "TEST 外部原资料不属于本人原话",
            comment,
          },
        ],
      },
    });
    await runtime.tick();
    const commentScope = {
      projectId: commentProject,
      conversationId: commentProject,
    };
    const commentSource = await secondRuntime.platformMessageSource(
      commentScope,
      localAccess,
      commentCommand.commandId,
      commentCommand.commandId,
    );
    assert.ok(commentSource);
    assert.equal(commentSource.text, `TEST 本人正文\n\n${comment}`);
    assert.ok(!commentSource.text.includes("TEST 外部原资料"));
    const acceptedHistory =
      await session().platformConversationHistory(commentScope);
    assert.equal(
      acceptedHistory.inputs[0]!.body,
      "TEST 本人正文",
      "history body is not rewritten to include comments twice",
    );
    assert.equal(acceptedHistory.inputs[0]!.textQuotes![0]!.comment, comment);

    // New discussion operations pass through the actual Host, native wire
    // adapter and immutable input/source proof. The fixture is not a Provider.
    clientMetadataAvailable = true;
    capabilityProbeStatus = 200;
    await runtime.tick();
    const discussionId = randomUUID();
    const discussionQuote = {
      id: randomUUID(),
      source: {
        kind: "message" as const,
        projectId: commentProject,
        conversationId: commentProject,
        title: "TEST source",
        messageId: commentCommand.commandId,
        inputId: commentCommand.commandId,
        createdAt: commentSource.createdAt,
      },
      text: "TEST 本人正文",
      comment: "",
    };
    const firstDiscussion = input(
      discussionId,
      commentProject,
      "TEST first independent question",
    );
    const nativeDiscussionCommand = {
      ...firstDiscussion,
      operation: {
        ...firstDiscussion.operation,
        textQuotes: [discussionQuote],
        dispatchMode: "parallel" as const,
        commentDiscussion: { id: discussionId, publishToConversation: false },
      },
    };
    let entered!: () => void, admit!: () => void;
    const enteredNative = new Promise<void>((resolve) => {
      entered = resolve;
    });
    discussionAdmission = {
      entered,
      gate: new Promise<void>((resolve) => {
        admit = resolve;
      }),
    };
    let commandReturned = false;
    const submittingDiscussion = session()
      .platformMessage(nativeDiscussionCommand)
      .then((receipt) => {
        commandReturned = true;
        return receipt;
      });
    await enteredNative;
    assert.equal(
      commandReturned,
      false,
      "local enqueue must not masquerade as Native discussion admission",
    );
    admit();
    await submittingDiscussion;
    discussionAdmission = undefined;
    const immediatelyReadable =
      await session().platformCommentDiscussionHistory({
        projectId: commentProject,
        conversationId: commentProject,
        id: discussionId,
        limit: 20,
      });
    assert.ok(
      immediatelyReadable.messages.some(
        (message) => message.id === discussionId,
      ),
      "receipt opens a committed discussion without a polling/read retry",
    );
    await runtime.tick();
    const wire = sent.find((item) => item.client_message_id === discussionId)!;
    assert.equal((wire.lane as any).id, discussionId);
    assert.equal((wire.lane as any).source.text, discussionQuote.text);
    assert.equal((wire.activation as any).dispatch_mode, "parallel");
    assert.equal((wire.lane as any).publish_to_session, false);
    const discussionDirectory = await session().platformCommentDiscussions({
      ...commentScope,
      source: discussionQuote.source,
      limit: 20,
    });
    assert.deepEqual(
      discussionDirectory.items.map((item) => item.id),
      [discussionId],
    );
    const restored = await session().platformCommentDiscussion({
      ...commentScope,
      id: discussionId,
    });
    assert.deepEqual(restored.quote, discussionQuote);
    const discussionHistory = await session().platformCommentDiscussionHistory({
      ...commentScope,
      id: discussionId,
      limit: 20,
    });
    assert.deepEqual(
      discussionHistory.messages
        .filter((message) => message.kind === "input")
        .map((message) => message.text),
      [firstDiscussion.operation.body],
    );
    const ordinaryHistory =
      await session().platformConversationHistory(commentScope);
    assert(
      !ordinaryHistory.inputs.some((item) => item.id === discussionId),
      "discussion-only inputs must not enter main history",
    );
    const emptyDiscussionProject = "unstarted-discussion-project";
    await session().createPlatformProject({
      commandId: randomUUID(),
      projectId: emptyDiscussionProject,
      title: "TEST 未建立会话的项目",
    });
    assert.deepEqual(
      await session().platformCommentDiscussions({
        projectId: emptyDiscussionProject,
        conversationId: emptyDiscussionProject,
        source: discussionQuote.source,
        limit: 20,
      }),
      { items: [], nextCursor: null },
      "opening or quoting on an unstarted Runtime Session must return empty discussions instead of 404",
    );
    await assert.rejects(
      session().platformCommentDiscussions({
        projectId: emptyDiscussionProject,
        conversationId: emptyDiscussionProject,
        source: discussionQuote.source,
        before: { createdAtMicros: 1, id: "cursor-1" },
        limit: 20,
      }),
      /当前讨论不存在或已不可读/,
    );
    await assert.rejects(
      session().platformCommentDiscussion({
        projectId: emptyDiscussionProject,
        conversationId: emptyDiscussionProject,
        id: randomUUID(),
      }),
      /当前讨论不存在或已不可读/,
    );
    const deskMessage = input(
      randomUUID(),
      spaces.deskId,
      "TEST ordinary personal-default dialogue message",
    );
    await session().platformMessage({
      ...deskMessage,
      operation: {
        ...deskMessage.operation,
        conversationId: spaces.dialogueId,
      },
    });
    await runtime.tick();
    assert.deepEqual(
      await session().platformCommentDiscussions({
        projectId: spaces.dialogueId,
        conversationId: spaces.dialogueId,
        source: discussionQuote.source,
        limit: 20,
      }),
      { items: [], nextCursor: null },
      "listing discussions in personal dialogue scope must target the same canonical shared-default session",
    );
    const publishedDialogueDiscussion = input(
      randomUUID(),
      spaces.dialogueId,
      "TEST published dialogue discussion",
    );
    await session().platformMessage({
      ...publishedDialogueDiscussion,
      operation: {
        ...publishedDialogueDiscussion.operation,
        conversationId: spaces.dialogueId,
        textQuotes: [discussionQuote],
        dispatchMode: "parallel",
        commentDiscussion: {
          id: publishedDialogueDiscussion.commandId,
          publishToConversation: true,
        },
      },
    });
    await runtime.tick();
    const dialogueHistory = await session().platformConversationHistory({
      projectId: spaces.dialogueId,
      conversationId: spaces.dialogueId,
    });
    assert(
      dialogueHistory.inputs.some(
        (item) => item.id === publishedDialogueDiscussion.commandId,
      ),
      "published discussion started in dialogue scope must share the canonical dialogue history",
    );
    for (const projectId of [spaces.dialogueId, commentProject]) {
      const candidate = input(
        randomUUID(),
        projectId,
        "TEST personal-default discussion route",
      );
      await session().platformMessage({
        ...candidate,
        operation: {
          ...candidate.operation,
          conversationId: spaces.dialogueId,
          textQuotes: [discussionQuote],
          dispatchMode: "parallel",
          commentDiscussion: {
            id: candidate.commandId,
            publishToConversation: false,
          },
        },
      });
      const page = await session().platformCommentDiscussionHistory({
        projectId,
        conversationId: spaces.dialogueId,
        id: candidate.commandId,
        limit: 20,
      });
      assert.ok(
        page.messages.some((message) => message.id === candidate.commandId),
        "personal read breadth must not change the Native route chosen by same-project or cross-project admission",
      );
      const reply = page.messages.find((message) => message.kind === "reply");
      assert.ok(reply);
      let observed!: () => void;
      const publicFrame = new Promise<void>((resolve) => {
        observed = resolve;
      });
      const close = await runtime.observePlatformConversation(
        {
          projectId,
          conversationId: spaces.dialogueId,
          discussionId: candidate.commandId,
        },
        localAccess,
        (frame) => {
          if (frame.messages.some((message) => message.text === reply.text))
            observed();
        },
        () => {},
      );
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          publicFrame,
          new Promise((_, reject) => {
            deadline = setTimeout(
              () =>
                reject(
                  new Error(
                    "authorized discussion frame was filtered by read breadth",
                  ),
                ),
              1500,
            );
          }),
        ]);
      } finally {
        clearTimeout(deadline);
        close();
      }
    }
    // Retiring the current source cannot turn a continuation of an accepted
    // snapshot into another original-body fetch or a new discussion.
    acceptedRoots.delete(commentCommand.commandId);
    const beforeSourceReads = rootLookupReads;
    const followup = input(
      randomUUID(),
      commentProject,
      "TEST follow-up keeps the source snapshot",
    );
    await session().platformMessage({
      ...followup,
      operation: {
        ...followup.operation,
        textQuotes: [discussionQuote],
        dispatchMode: "parallel",
        commentDiscussion: { id: discussionId },
      },
    });
    assert.equal(
      rootLookupReads,
      beforeSourceReads,
      "continuing the accepted snapshot must not fetch the original source again",
    );
    await runtime.tick();
    const followupWire = sent.find(
      (item) => item.client_message_id === followup.commandId,
    )!;
    assert.deepEqual(followupWire.lane, { id: discussionId });
    await assert.rejects(
      session().platformMessage({
        ...input(randomUUID(), commentProject, "wrong source"),
        operation: {
          ...followup.operation,
          textQuotes: [{ ...discussionQuote, text: "changed snapshot" }],
          dispatchMode: "parallel",
          commentDiscussion: { id: discussionId },
        },
      }),
      /固定|引用/,
    );
    // Shared logical reads are exposed by the actual embedded IPC connection.
    const discussionDesktop = new LocalApplicationConnection(
      new Application(workspace, { runtime, platformWork: domains.work }),
    );
    const discussionBoot = (await discussionDesktop.call(
      "platform.bootstrap",
    )) as { csrfToken: string };
    const ipcHistory = (await discussionDesktop.call(
      "discussions.history",
      { ...commentScope, id: discussionId, limit: 20 },
      { identityGeneration: discussionBoot.csrfToken },
    )) as { messages: unknown[] };
    assert.equal(
      (ipcHistory.messages as any[]).filter(
        (message) => message.kind === "input",
      ).length,
      2,
    );
    discussionDesktop.close();
  } finally {
    stopPlatformStream?.();
    await secondRuntime?.stop();
    await runtime.stop();
    await domains.unbindRuntime(binding.authority);
    await domains.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    workspace.close();
    secondWorkspace?.close();
    rmSync(directory, { recursive: true, force: true });
    rmSync(secondHostDirectory, { recursive: true, force: true });
  }
});
