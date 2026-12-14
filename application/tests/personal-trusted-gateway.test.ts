import { LocalFiles } from "../packages/application/src/local-files.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { Application } from "../packages/application/src/application.js";
import {
  inspectRuntimeConnection,
  LocalRuntimeConnection,
} from "../packages/application/src/runtime-connection.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  DomainError,
  localAccess,
} from "../packages/core/src/model.js";
import {
  compileProfileCustom,
  defaultHumanProfile,
  profileCustom,
} from "../packages/core/src/profile.js";

import {
  deriveRuntimePrincipalId,
  legacyMwRuntimePrincipalId,
  runtimeRootPrincipalMatchesAuthor,
} from "../packages/application/src/runtime-principal.js";

async function startDualTokenGatewayRuntime(_namespace: string) {
  const gatewayToken = "gateway-token-" + randomUUID();
  const operatorToken = "operator-token-" + randomUUID();
  const legacyDefaultPrincipal = "legacy-default-principal";

  const sessions = new Map<
    string,
    {
      id: string;
      context_id: string;
      permission_mode: string | null;
      sandbox_mode: string | null;
      model_alias: string | null;
      reasoning_effort: string | null;
      principals: Set<string>;
    }
  >();
  const registeredPrincipals = new Set<string>();
  const eventsBySession = new Map<string, Array<Record<string, unknown>>>();
  const customEntries = new Map<
    string,
    {
      entry_id: string;
      key: { agent_id: string; namespace: string; principal_scope?: string };
      revision: number;
      schema_tag: string;
      canonical_sexpr: string;
      canonical_authoring_state: string | null;
      enabled: boolean;
      content_hash: string;
      canonical_format_version: 1;
      created_by: string;
      created_at: string;
    }
  >();

  let currentModel = "trusted-default-model";
  const adminRequests: Array<{ path: string; method: string }> = [];
  const sessionRequests: Array<{
    path: string;
    method: string;
    principal: string;
    delegatedOperatorToken?: string;
  }> = [];

  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const path = parsedUrl.pathname;
    const method = req.method ?? "GET";
    const auth = req.headers.authorization;
    const principalHeader = req.headers["x-morphz-principal"];

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : undefined;

    const replyJson = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (path.startsWith("/api/admin/") || path === "/api/admin") {
      if (auth !== `Bearer ${operatorToken}`) return replyJson(401, { error: "unauthorized_operator" });
      if (principalHeader !== undefined) {
        return replyJson(400, { error: "admin_must_not_send_principal" });
      }
      adminRequests.push({ path, method });

      if (path === "/api/admin/status") {
        return replyJson(200, {
          started: true,
          identity_mode: "trusted_gateway",
          model: currentModel,
          agent_id: "agent-1",
          principal_id: legacyDefaultPrincipal,
        });
      }
      if (path === "/api/admin/inference") {
        if (method === "PUT" && typeof body?.model === "string") {
          currentModel = body.model;
        }
        return replyJson(200, {
          model: currentModel,
          models: ["trusted-default-model", "trusted-pro-model"],
          model_options: [
            { id: "trusted-default-model", label: "trusted-default-model" },
            { id: "trusted-pro-model", label: "trusted-pro-model" },
          ],
          initial_session_evaluation: true,
          permission_defaults: {
            permission_mode: "request_approval",
            sandbox_mode: "workspace-write",
            reviewer: "user",
          },
        });
      }
      if (path === "/api/admin/providers" && method === "GET") {
        return replyJson(200, { auth_accounts: {} });
      }
      if (path === "/api/admin/response-annotations" && method === "GET") {
        return replyJson(200, { mode: "on" });
      }
      if (path === "/api/admin/agents/agent-1/custom") {
        return replyJson(200, { entries: [], has_more: false, next_cursor: null });
      }
      const customMatch = /^\/api\/admin\/agents\/agent-1\/custom\/([^/]+)$/.exec(path);
      if (customMatch) {
        const ns = customMatch[1]!;
        const scope = parsedUrl.searchParams.get("principal_scope") ?? undefined;
        const mapKey = `${ns}:${scope ?? ""}`;
        if (method === "GET") {
          const entry = customEntries.get(mapKey);
          if (!entry) return replyJson(404, { error: "not_found" });
          return replyJson(200, entry);
        }
        if (method === "PUT") {
          const prev = customEntries.get(mapKey);
          const expected = body.expected_revision ?? 0;
          if ((prev?.revision ?? 0) !== expected) {
            return replyJson(200, { status: "conflict", current: prev ?? null });
          }
          const revision = expected + 1;
          const entry = {
            entry_id: `entry-${revision}`,
            key: {
              agent_id: "agent-1",
              namespace: ns,
              ...(scope ? { principal_scope: scope } : {}),
            },
            revision,
            schema_tag: body.schema_tag,
            canonical_sexpr: body.body_sexpr,
            canonical_authoring_state: body.authoring_state_sexpr ?? null,
            enabled: Boolean(body.enabled),
            content_hash: "0".repeat(64),
            canonical_format_version: 1 as const,
            created_by: "operator",
            created_at: new Date().toISOString(),
          };
          customEntries.set(mapKey, entry);
          return replyJson(200, {
            status: "committed",
            duplicate: false,
            record: entry,
            receipt: {
              command_id: body.command_id,
              actor_authority_id: "operator",
              request_hash: "1".repeat(64),
              entry_id: entry.entry_id,
              expected_revision: expected,
              committed_revision: revision,
              committed_at: entry.created_at,
            },
          });
        }
      }
      return replyJson(404, { error: "unknown_admin_route" });
    }

    // All Gateway plane routes
    if (auth !== `Bearer ${gatewayToken}`) return replyJson(401, { error: "unauthorized_gateway" });
    if (
      typeof principalHeader !== "string" ||
      (!principalHeader.startsWith("morphz:owner:") &&
        !principalHeader.startsWith("morphz:service:") &&
        !principalHeader.startsWith("morphz:member:"))
    ) {
      return replyJson(403, { error: "missing_gateway_principal" });
    }
    sessionRequests.push({
      path,
      method,
      principal: principalHeader,
      delegatedOperatorToken:
        typeof req.headers["x-morphz-operator-token"] === "string"
          ? req.headers["x-morphz-operator-token"]
          : undefined,
    });

    if (path === "/api/principal/self" && method === "POST") {
      registeredPrincipals.add(principalHeader);
      return replyJson(200, { principal_id: principalHeader });
    }
    if (path === "/api/session-io/capabilities") {
      return replyJson(200, {
        enabled: true,
        directed_input: true,
        client_metadata: true,
        lanes: true,
        browser_edge: false,
        harnesses: [],
        retained_harnesses: [],
        formats: [{ definition: { id: "morphz.application.input", version: "4" } }],
      });
    }
    if (path === "/api/sessions" && method === "GET") {
      const visible = [...sessions.values()].filter((s) => s.principals.has(principalHeader));
      return replyJson(200, { sessions: visible, next_cursor: null, has_more: false });
    }
    if (path === "/api/sessions" && method === "POST") {
      const existing = sessions.get(body.id);
      if (existing) return replyJson(409, { error: "already_exists" });
      const created = {
        id: body.id,
        context_id: body.mount.context_id,
        permission_mode: null,
        sandbox_mode: null,
        model_alias: body.initial_evaluation?.model_alias ?? null,
        reasoning_effort: body.initial_evaluation?.reasoning_effort ?? null,
        principals: new Set<string>([principalHeader]),
      };
      sessions.set(body.id, created);
      eventsBySession.set(body.id, []);
      return replyJson(201, {
        id: created.id,
        context_id: created.context_id,
        permission_mode: created.permission_mode,
        sandbox_mode: created.sandbox_mode,
        model_alias: created.model_alias,
        reasoning_effort: created.reasoning_effort,
      });
    }
    const principalBindMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(path);
    if (principalBindMatch) {
      const id = decodeURIComponent(principalBindMatch[1]!);
      const session = sessions.get(id);
      if (!session) return replyJson(404, { error: "not_found" });
      if (method === "POST") {
        session.principals.add(principalHeader);
        return replyJson(200, {
          principal_id: principalHeader,
          session_id: id,
          context_id: session.context_id,
          capabilities: ["session_turn_control", "session_schedules"],
        });
      }
      if (!session.principals.has(principalHeader)) {
        return replyJson(403, { error: "principal_not_bound" });
      }
      return replyJson(200, {
        principal_id: principalHeader,
        session_id: id,
        context_id: session.context_id,
        capabilities: ["session_turn_control", "session_schedules"],
      });
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]!);
      const sub = sessionMatch[2] ?? "";
      const session = sessions.get(id);
      if (!session) return replyJson(404, { error: "not_found" });
      if (!session.principals.has(principalHeader)) {
        return replyJson(403, { error: "principal_not_bound" });
      }
      if (!sub && method === "GET") {
        return replyJson(200, {
          id: session.id,
          context_id: session.context_id,
          permission_mode: session.permission_mode,
          sandbox_mode: session.sandbox_mode,
          model_alias: session.model_alias,
          reasoning_effort: session.reasoning_effort,
          default_target_id: null,
        });
      }
      if (!sub && method === "PATCH") {
        if ("model_alias" in body) session.model_alias = body.model_alias;
        if ("reasoning_effort" in body) session.reasoning_effort = body.reasoning_effort;
        return replyJson(200, {
          id: session.id,
          context_id: session.context_id,
          permission_mode: session.permission_mode,
          sandbox_mode: session.sandbox_mode,
          model_alias: session.model_alias,
          reasoning_effort: session.reasoning_effort,
        });
      }
      if (sub === "policy" && method === "PATCH") {
        session.permission_mode = body.permission_mode;
        session.sandbox_mode = null;
        return replyJson(200, {
          id: session.id,
          context_id: session.context_id,
          permission_mode: session.permission_mode,
          sandbox_mode: session.sandbox_mode,
        });
      }
      if (sub === "execution-targets") {
        return replyJson(200, {
          session_id: session.id,
          effective_target_id: null,
          ready: true,
          reason: "ready",
          targets: [],
        });
      }
      if (sub === "events" && method === "GET") {
        return replyJson(200, { events: eventsBySession.get(id) ?? [] });
      }
      if (sub === "timeline" && method === "GET") {
        const list = eventsBySession.get(id) ?? [];
        const entries = [...list].reverse().map((event) => ({
          entry_id: String((event as any).payload?.client_message_id ?? (event as any).id),
          display_kind: "input",
          visible_at: String((event as any).timestamp),
          visible_at_micros: Date.parse(String((event as any).timestamp)) * 1000,
          root_turn_id: String((event as any).id),
          attempt_id: null,
          final_event: true,
          event,
          root_event: event,
          input_event: event,
        }));
        return replyJson(200, {
          entries,
          text_only: true,
          next_before: null,
        });
      }
      if ((sub === "io/messages" || sub === "messages") && method === "POST") {
        if (
          sub === "io/messages" &&
          (body?.activation?.permission_mode != null ||
            body?.activation?.write_roots?.length) &&
          req.headers["x-morphz-operator-token"] !== operatorToken
        ) {
          return replyJson(403, {
            error: {
              code: "forbidden",
              message:
                "Changing the execution approval preset requires Runtime operator authority",
            },
          });
        }
        const eventId = "evt-" + randomUUID();
        const event = {
          id: eventId,
          actor: "Session-Client",
          type: "session_message",
          topic: "chat/user_message",
          sequence: (eventsBySession.get(id)?.length ?? 0) + 1,
          timestamp: new Date().toISOString(),
          payload: {
            session_id: id,
            context_id: session.context_id,
            client_message_id: body.client_message_id ?? body.message?.client_message_id,
            principal_id: principalHeader,
            session_io: { request: body },
          },
        };
        eventsBySession.get(id)!.push(event);
        return replyJson(200, {
          accepted: true,
          event_id: eventId,
          ...(body.activation?.write_roots?.length
            ? {
                write_lease: {
                  id: "lease_write_" + "a".repeat(64),
                  revision: 1,
                  expires_at: "2099-01-01T00:00:00Z",
                },
              }
            : {}),
        });
      }
      const eventLookup = /^events\/([^/]+)$/.exec(sub);
      if (eventLookup) {
        const targetId = decodeURIComponent(eventLookup[1]!);
        const found = (eventsBySession.get(id) ?? []).find((e) => e.id === targetId);
        if (!found) return replyJson(404, { error: "event_not_found" });
        return replyJson(200, { event: found });
      }
    }

    return replyJson(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    gatewayToken,
    operatorToken,
    legacyDefaultPrincipal,
    sessions,
    eventsBySession,
    customEntries,
    adminRequests,
    sessionRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

test("personal trusted_gateway operates full Owner flows with dual tokens without IdentityCenter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-personal-tg-"));
  const store = new WorkspaceStore(join(dir, "workspace.sqlite"));
  const namespace = store.identity();
  const rt = await startDualTokenGatewayRuntime(namespace);
  const config = {
    url: rt.url,
    token: rt.gatewayToken,
    operatorToken: rt.operatorToken,
    namespace,
    identityMode: "trusted_gateway" as const,
  };
  writeFileSync(join(dir, "runtime.json"), JSON.stringify(config), { mode: 0o600 });

  // Seed legacy human profile under default status.principal_id to verify fallback read.
  const legacyHumanData = { ...defaultHumanProfile, name: "旧个人称呼" };
  rt.customEntries.set(`${profileCustom.human.namespace}:${rt.legacyDefaultPrincipal}`, {
    entry_id: "legacy-human-1",
    key: {
      agent_id: "agent-1",
      namespace: profileCustom.human.namespace,
      principal_scope: rt.legacyDefaultPrincipal,
    },
    revision: 3,
    schema_tag: profileCustom.human.schemaTag,
    canonical_sexpr: compileProfileCustom("human", legacyHumanData),
    canonical_authoring_state: null,
    enabled: true,
    content_hash: "2".repeat(64),
    canonical_format_version: 1,
    created_by: "operator",
    created_at: new Date().toISOString(),
  });

  const bridge = new RuntimeBridge(store, config);
  const domains = await openApplicationDomainsHost(dir, store);
  const files = new LocalFiles(join(dir, "local-files.json"), store.identity());
  domains.bindRuntime(bridge, files);
  const app = new Application(store, {
    localFiles: files,
    runtime: bridge,
    platformWork: domains.work,
    workspaceChanges: domains.workspaceChanges,
    connectionSetup: new LocalRuntimeConnection(dir, store, async () => ({
      commit() {},
      async discard() {},
    })),
  });

  try {
    assert.equal(bridge.usesTrustedGateway, true);
    assert.equal(bridge.isTeamWorkspace, false);
    assert.equal(bridge.teamIdentity, false);

    // 1. Connection details & inspection route /api/admin/status via operatorToken cleanly.
    const details = await app.session(localAccess).connectionDetails(new AbortController().signal);
    assert.equal(details.state, "connected");
    assert.equal(details.model, "trusted-default-model");
    assert.equal(details.configurable, false);
    assert.equal(details.modelSettingsAvailable, true);

    // 2. Owner can manage session permissions & evaluation defaults after seeding a session.
    const { dialogueId } = await app.session(localAccess).ensurePlatformSpaces();

    // Trigger normal work submit so platform session exists and uses local-owner X-Morphz-Principal.
    const submitResult = await app.session(localAccess).platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: dialogueId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "你好",
        targetActantId: "morphz-agent",
      },
    });
    assert.ok(submitResult.entityId);
    await (bridge as unknown as { tick(): Promise<void> }).tick();

    const ownerDeliveryReqs = rt.sessionRequests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/io/messages"),
    );
    assert.ok(ownerDeliveryReqs.length >= 1);
    assert.equal(
      ownerDeliveryReqs[0]!.principal,
      deriveRuntimePrincipalId(namespace, localAccess.principalId),
    );
    assert.equal(ownerDeliveryReqs[0]!.delegatedOperatorToken, undefined);

    // Owner sending with per-request permissionMode supplies X-Morphz-Operator-Token
    // while keeping Bearer gatewayToken + owner X-Morphz-Principal.
    const approvalSubmit = await app.session(localAccess).platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: dialogueId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "带审批模式的请求",
        targetActantId: "morphz-agent",
        permissionMode: "auto_review",
      },
    });
    assert.ok(approvalSubmit.entityId);
    await (bridge as unknown as { tick(): Promise<void> }).tick();
    const withPermReqs = rt.sessionRequests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/io/messages"),
    );
    assert.equal(withPermReqs.length, 2);
    assert.equal(withPermReqs[1]!.delegatedOperatorToken, rt.operatorToken);
    assert.equal(
      withPermReqs[1]!.principal,
      deriveRuntimePrincipalId(namespace, localAccess.principalId),
    );
    const sessionEvents = [...rt.eventsBySession.values()].flat();
    assert.ok(
      sessionEvents.some(
        (ev) =>
          (ev.payload as { client_message_id?: string }).client_message_id ===
          approvalSubmit.entityId,
      ),
      "per-request permissionMode submission must be accepted into Runtime events",
    );

    const directory = files.authorizeDirectory(
      dir,
      dialogueId,
      dialogueId,
      localAccess,
    );
    await app.session(localAccess).platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: dialogueId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "只带目录，不改审批方式",
        targetActantId: "morphz-agent",
        directories: [directory],
      },
    });
    await bridge.tick();
    const posts = rt.sessionRequests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/io/messages"),
    );
    assert.equal(posts.length, 3);
    assert.equal(posts[2]!.delegatedOperatorToken, rt.operatorToken);
    assert.equal(posts[2]!.principal, ownerDeliveryReqs[0]!.principal);
    assert.ok(
      rt.sessionRequests
        .filter((r) => !r.path.endsWith("/io/messages"))
        .every((r) => !r.delegatedOperatorToken),
    );

    const perm = await app.session(localAccess).readSessionPermissions({
      projectId: dialogueId,
      conversationId: dialogueId,
    });
    assert.equal(perm.canUpdate, true);
    assert.equal(perm.readOnlyReason, null);
    const updatedPerm = await app.session(localAccess).updateSessionPermissions({
      projectId: dialogueId,
      conversationId: dialogueId,
      permissionMode: "auto_review",
      expectedFingerprint: perm.fingerprint,
    });
    assert.equal(updatedPerm.permissionMode, "auto_review");

    const evalBefore = await app.session(localAccess).readSessionEvaluation({
      projectId: dialogueId,
      conversationId: dialogueId,
    });
    assert.equal(evalBefore.canUpdate, true);
    const evalAfter = await app.session(localAccess).updateSessionEvaluation({
      projectId: dialogueId,
      conversationId: dialogueId,
      defaults: { model: "trusted-pro-model", reasoningEffort: "high" },
      expectedFingerprint: evalBefore.fingerprint,
    });
    assert.equal(evalAfter.defaults.model, "trusted-pro-model");

    // 3. Profiles: personal workspace sees agentEditable === true & migrates legacy human profile at revision 0.
    const profileRead = await bridge.profiles.read(localAccess);
    assert.equal(profileRead.identity.agentEditable, true);
    assert.equal(profileRead.human.revision, 0);
    assert.equal(profileRead.human.enabled, true);
    assert.equal(profileRead.human.data.name, "旧个人称呼");

    await bridge.profiles.update(localAccess, {
      subject: "human",
      commandId: randomUUID(),
      expectedRevision: 0,
      enabled: true,
      data: { ...defaultHumanProfile, name: "新可信网关用户" },
    });
    const afterUpdate = await bridge.profiles.read(localAccess);
    assert.equal(afterUpdate.human.revision, 1);
    assert.equal(afterUpdate.human.data.name, "新可信网关用户");

    // 4. Owner modelSettings read/update via operatorToken works when operatorToken is present.
    const msBefore = await app.session(localAccess).modelSettings(undefined, new AbortController().signal);
    assert.equal((msBefore as { catalog: { current: string } }).catalog.current, "trusted-default-model");
    const msSaved = await app.session(localAccess).modelSettings(
      {
        action: "default",
        model: "trusted-pro-model",
        expectedCurrent: "trusted-default-model",
      },
      new AbortController().signal,
      true,
    );
    assert.equal((msSaved as { kind?: string }).kind, "saved");
    assert.ok(rt.adminRequests.some((r) => r.path === "/api/admin/inference" && r.method === "PUT"));

    // 5. Evidence reader rejects forged principal_id in personal trusted_gateway mode.
    const reader = bridge.inputEvidenceReader();
    await assert.rejects(
      reader.readSessionEvent(
        rt.sessions.keys().next().value!,
        "evt-1",
        "forged-principal",
      ),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );
  } finally {
    await bridge.stop();
    await domains.close();
    store.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("personal default DB upgrades one-way to trusted_gateway by claiming existing sessions and rejects downgrade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-upgrade-tg-"));
  const store = new WorkspaceStore(join(dir, "workspace.sqlite"));
  const namespace = store.identity();
  const rt = await startDualTokenGatewayRuntime(namespace);

  // Seed legacy runtimeBridgeState (identityMode omitted) via a legacy default bridge
  // so ledger event cursors are initialized just like an older installation.
  const legacySessionId = "legacy-session-" + randomUUID();
  const draftSessionId = "draft-session-" + randomUUID();
  rt.sessions.set(legacySessionId, {
    id: legacySessionId,
    context_id: `mw-context-${namespace}`,
    permission_mode: "request_approval",
    sandbox_mode: null,
    model_alias: null,
    reasoning_effort: null,
    principals: new Set(),
  });
  const legacyBridge = new RuntimeBridge(store, {
    url: rt.url,
    token: rt.operatorToken,
    namespace,
  });
  const legacyInternals = legacyBridge as unknown as {
    state: { sessions: Record<string, unknown> };
    save(): void;
  };
  legacyInternals.state.sessions[legacySessionId] = {
    id: legacySessionId,
    projectId: "proj-1",
    artifactId: null,
    cursor: 0,
    events: [],
    runtimePrincipalId: null,
    turnControl: false,
    schedules: false,
    hasWork: false,
    scope: "object",
    sharedDefault: false,
    platform: true,
  };
  legacyInternals.state.sessions[draftSessionId] = {
    id: draftSessionId,
    projectId: "proj-2",
    artifactId: null,
    cursor: 0,
    events: [],
    runtimePrincipalId: null,
    turnControl: false,
    schedules: false,
    hasWork: false,
    scope: "object",
    sharedDefault: false,
    platform: true,
  };
  legacyInternals.save();
  await legacyBridge.stop();

  const upgradedConfig = {
    url: rt.url,
    token: rt.gatewayToken,
    operatorToken: rt.operatorToken,
    namespace,
    identityMode: "trusted_gateway" as const,
  };
  const bridge = new RuntimeBridge(store, upgradedConfig);
  try {
    await (bridge as unknown as { tick(): Promise<void> }).tick();

    const claimed = rt.sessions.get(legacySessionId)!.principals;
    assert.equal(claimed.has(deriveRuntimePrincipalId(namespace, "morphz-service")), true);
    assert.equal(claimed.has(deriveRuntimePrincipalId(namespace, localAccess.principalId)), true);

    const saved = store.runtimeBridgeState() as {
      identityMode?: string;
      sessions: Record<string, { runtimePrincipalId: string | null }>;
    };
    assert.equal(saved.identityMode, "trusted_gateway");
    assert.equal(
      saved.sessions[legacySessionId]!.runtimePrincipalId,
      deriveRuntimePrincipalId(namespace, "morphz-service"),
    );

    await bridge.stop();

    // Legacy mw-... personal session principals rebind cleanly to canonical morphz:* principals on startup.
    const staleSaved = store.runtimeBridgeState() as {
      sessions: Record<string, { runtimePrincipalId: string | null }>;
    };
    staleSaved.sessions[legacySessionId]!.runtimePrincipalId = `mw-${createHash("sha256").update(`${namespace}:morphz-service`).digest("hex")}`;
    store.saveRuntimeBridgeState(staleSaved as never);
    rt.sessions.get(legacySessionId)!.principals.clear();
    const reboundBridge = new RuntimeBridge(store, upgradedConfig);
    try {
      await (reboundBridge as unknown as { tick(): Promise<void> }).tick();
      const reboundPrincipals = rt.sessions.get(legacySessionId)!.principals;
      assert.equal(
        reboundPrincipals.has(deriveRuntimePrincipalId(namespace, "morphz-service")),
        true,
      );
      assert.equal(
        reboundPrincipals.has(deriveRuntimePrincipalId(namespace, localAccess.principalId)),
        true,
      );
      const reboundSaved = store.runtimeBridgeState() as {
        sessions: Record<string, { runtimePrincipalId: string | null }>;
      };
      assert.equal(
        reboundSaved.sessions[legacySessionId]!.runtimePrincipalId,
        deriveRuntimePrincipalId(namespace, "morphz-service"),
      );
    } finally {
      await reboundBridge.stop();
    }

    // Downgrade (omitting identityMode after upgrading to trusted_gateway) must fail closed.
    assert.throws(
      () =>
        new RuntimeBridge(store, {
          url: rt.url,
          token: rt.gatewayToken,
          namespace,
        }),
      /连接与已保存的对话不匹配/,
    );
  } finally {
    await bridge.stop();
    store.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectRuntimeConnection accepts real morphz kebab-case trusted-gateway status", async () => {
  const gatewayToken = "gateway-token-" + randomUUID();
  const operatorToken = "operator-token-" + randomUUID();
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.headers.authorization !== `Bearer ${operatorToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (path === "/api/admin/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          started: true,
          identity_mode: "trusted-gateway",
          model: "kebab-model",
        }),
      );
      return;
    }
    if (path === "/api/admin/inference") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "kebab-model", models: ["kebab-model"] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", () => resolveListen()),
  );
  const addr = server.address() as { port: number };
  try {
    const status = await inspectRuntimeConnection(
      {
        url: `http://127.0.0.1:${addr.port}`,
        token: gatewayToken,
        operatorToken,
        namespace: "ns-" + randomUUID(),
        identityMode: "trusted_gateway",
      },
      undefined,
      undefined,
      undefined,
      true,
    );
    assert.equal(status.state, "connected");
    assert.equal(status.model, "kebab-model");
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("runtimeRootPrincipalMatchesAuthor allows legacy personal principals for owner only", () => {
  const ns = "8c80af18-0000-4000-8000-000000000001";
  const canonicalOwner = deriveRuntimePrincipalId(ns, localAccess.principalId);
  const legacyMwOwner = legacyMwRuntimePrincipalId(ns, localAccess.principalId);
  const memberPrincipal = deriveRuntimePrincipalId(ns, "member-2");

  // Canonical matches always
  assert.equal(
    runtimeRootPrincipalMatchesAuthor({
      namespace: ns,
      usesTrustedGateway: true,
      isTeamWorkspace: false,
      authorPrincipalId: localAccess.principalId,
      eventPrincipalId: canonicalOwner,
    }),
    true,
  );
  // Legacy personal principals allowed for personal workspace owner
  for (const legacy of ["host-local-operator", "principal-default", legacyMwOwner]) {
    assert.equal(
      runtimeRootPrincipalMatchesAuthor({
        namespace: ns,
        usesTrustedGateway: true,
        isTeamWorkspace: false,
        authorPrincipalId: localAccess.principalId,
        eventPrincipalId: legacy,
      }),
      true,
    );
  }
  // Rejected for Team workspaces and non-owner authors
  assert.equal(
    runtimeRootPrincipalMatchesAuthor({
      namespace: ns,
      usesTrustedGateway: true,
      isTeamWorkspace: true,
      authorPrincipalId: localAccess.principalId,
      eventPrincipalId: "host-local-operator",
    }),
    false,
  );
  assert.equal(
    runtimeRootPrincipalMatchesAuthor({
      namespace: ns,
      usesTrustedGateway: true,
      isTeamWorkspace: false,
      authorPrincipalId: "member-2",
      eventPrincipalId: "host-local-operator",
    }),
    false,
  );
  assert.equal(
    runtimeRootPrincipalMatchesAuthor({
      namespace: ns,
      usesTrustedGateway: true,
      isTeamWorkspace: true,
      authorPrincipalId: "member-2",
      eventPrincipalId: memberPrincipal,
    }),
    true,
  );
});

test("personal upgraded trusted_gateway RuntimeBridge retains pre-upgrade host-local-operator history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-legacy-hist-"));
  const store = new WorkspaceStore(join(dir, "workspace.sqlite"));
  const namespace = store.identity();
  const rt = await startDualTokenGatewayRuntime(namespace);
  const projectId = "proj-legacy-hist";
  const sessionKey = createHash("sha256")
    .update(JSON.stringify(["shared-default", projectId]))
    .digest("hex")
    .slice(0, 24);
  const sessionId = `mw-${namespace.slice(0, 8)}-${sessionKey}`;
  const contextId = "ctx-" + randomUUID();
  const inputId = "legacy-input-1";
  const createdAt = "2026-12-10T01:00:00.000Z";

  rt.sessions.set(sessionId, {
    id: sessionId,
    context_id: contextId,
    permission_mode: null,
    sandbox_mode: null,
    model_alias: null,
    reasoning_effort: null,
    principals: new Set(["host-local-operator", deriveRuntimePrincipalId(namespace, localAccess.principalId)]),
  });
  const toTaggedData = (val: unknown): unknown => {
    if (val === null) return { type: "null" };
    if (typeof val === "boolean") return { type: "boolean", value: val };
    if (typeof val === "number") return { type: "number", value: String(val) };
    if (typeof val === "string") return { type: "string", value: val };
    if (Array.isArray(val)) return { type: "array", value: val.map(toTaggedData) };
    if (typeof val === "object") {
      return {
        type: "object",
        value: Object.fromEntries(
          Object.entries(val as Record<string, unknown>).map(([k, v]) => [k, toTaggedData(v)]),
        ),
      };
    }
    throw new Error(`Unsupported test data value: ${typeof val}`);
  };
  rt.eventsBySession.set(sessionId, [
    {
      id: "evt-legacy-1",
      actor: "Session-Client",
      type: "session_message",
      topic: "chat/user_message",
      sequence: 1,
      timestamp: createdAt,
      payload: {
        session_id: sessionId,
        context_id: contextId,
        client_message_id: inputId,
        principal_id: "host-local-operator",
        session_io: {
          request: {
            io_version: "1",
            client_message_id: inputId,
            message: {
              format: { id: "morphz.application.input", version: "1" },
              content: {
                encoding: "json",
                value: toTaggedData({
                  text: "hello from legacy personal cell",
                  input_id: inputId,
                  workspace_id: projectId,
                  author_actant_id: localAccess.actantId,
                }),
              },
            },
            client_metadata: toTaggedData({
              kind: "morphz.platform-input",
              version: 1,
              source: {
                projectId,
                conversationId: projectId,
                targetActantId: "morphz-agent",
                author: {
                  principalId: localAccess.principalId,
                  actantId: localAccess.actantId,
                },
                createdAt,
                body: "hello from legacy personal cell",
                sharedDefault: true,
              },
            }),
          },
        },
      },
    },
  ]);

  const bridge = new RuntimeBridge(
    store,
    {
      url: rt.url,
      token: rt.gatewayToken,
      operatorToken: rt.operatorToken,
      namespace,
      identityMode: "trusted_gateway",
    },
  );
  bridge.bindPlatformReadAuthority(async () => ({
    personalDefault: true,
    projectIds: [projectId],
  }));

  try {
    await (bridge as unknown as { tick(): Promise<void> }).tick();
    const history = await bridge.platformConversationHistory(
      { projectId, conversationId: projectId },
      localAccess,
    );
    assert.equal(history.inputs.length, 1);
    assert.equal(history.inputs[0]?.body, "hello from legacy personal cell");
  } finally {
    await bridge.stop();
    store.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
