import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CollaboratorInvoker } from "../packages/application/src/collaborator-invoker.js";
import { PlatformStore, type PlatformAuthorityVerifier } from "../packages/platform/src/store.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import { ObjectsStore } from "../packages/objects/src/store.js";
import { LocalFiles } from "../packages/application/src/local-files.js";
import {
  PlatformAgentTools,
  type PlatformAgentDomain,
} from "../packages/application/src/platform-agent-tools.js";
import { PlatformTaskRunDispatcher } from "../packages/application/src/platform-task-run-dispatcher.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { resolveRuntimeInvocationEvidence } from "../packages/application/src/runtime-input-evidence.js";
import type { CollaboratorWakeupAdmission } from "../packages/platform/src/task-run-admission.js";
import type { HostInvocation } from "../packages/application/src/agent-tools.js";
import { DomainError, localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import type { SessionPermissionsSnapshot } from "../packages/core/src/session-permissions.js";

function writeExecutableScript(filePath: string, content: string): string {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function makeVerifier(
  tenantId: string,
  inboxProjectIdRef: () => string,
  scheduledRunRef: () => { sessionId: string; scheduleId: string; eventId: string },
  collabActants: Map<string, { principalId: string; kind: "human" | "agent" }>,
): PlatformAuthorityVerifier {
  return {
    async resolveActor({ credential }) {
      if (credential === "owner") {
        return {
          tenantId,
          principalId: localAccess.principalId,
          actantId: localAccess.actantId,
          kind: "human",
          runtimeInputId: null,
        };
      }
      if (credential === "agent-input") {
        return {
          tenantId,
          principalId: localAccess.principalId,
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: "in_wakeup_1",
          initiatingHumanActantId: localAccess.actantId,
          scopeProjectId: inboxProjectIdRef(),
        };
      }
      if (credential === "agent-task-run") {
        return {
          tenantId,
          principalId: localAccess.principalId,
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: null,
          initiatingHumanActantId: localAccess.actantId,
          scopeProjectId: inboxProjectIdRef(),
          runtimeTaskRun: scheduledRunRef(),
        };
      }
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === localAccess.actantId)
        return { principalId: localAccess.principalId, kind: "human" };
      if (actantId === morphzAgentAccess.actantId)
        return { principalId: morphzAgentAccess.principalId, kind: "agent" };
      return collabActants.get(actantId) ?? null;
    },
    async resolveProjectAgent() {
      return morphzAgentAccess;
    },
    async verifyApplicationObject() {
      return true;
    },
  };
}

test("Collaborator async wakeup toggle defaults ON, persists in outbound_config_json, and enforces sync/async/cancel/anti-loop boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-collab-wakeup-"));
  const repoDir = join(dir, "repo");
  const dataDir = join(dir, "data");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const fastCli = writeExecutableScript(
    join(dir, "fast-cli.mjs"),
    `#!/usr/bin/env node
let stdin = "";
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "session", session_id: "sess_fast_1" }));
  console.log(JSON.stringify({ type: "result", text: "FAST_OK:" + stdin.trim() }));
});
`,
  );
  const slowCli = writeExecutableScript(
    join(dir, "slow-cli.mjs"),
    `#!/usr/bin/env node
let stdin = "";
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  setTimeout(() => {
    if (stdin.includes("FORCE_FAIL")) {
      console.log(JSON.stringify({ type: "result", is_error: true, error: "slow boom" }));
    } else {
      console.log(JSON.stringify({ type: "session", session_id: "sess_slow_1" }));
      console.log(JSON.stringify({ type: "result", text: "SLOW_OK:" + stdin.trim() }));
    }
  }, 1500);
});
`,
  );

  writeFileSync(
    join(dataDir, "collaborator-adapters.json"),
    JSON.stringify({
      version: 1,
      adapters: {
        fast: { command: fastCli, promptTransport: "stdin", outputFormat: "morphz-jsonl" },
        slow: { command: slowCli, promptTransport: "stdin", outputFormat: "morphz-jsonl" },
      },
      bindings: {},
    }),
    "utf8",
  );

  const tenantId = "tenant-wake";
  let inboxProjectId = "";
  let scheduledRun = { sessionId: "sess_origin_1", scheduleId: "collab_0000000000000000000000000000000000000000", eventId: "collab_wake_0000000000000000000000000000000000000000" };
  const collabActants = new Map<string, { principalId: string; kind: "human" | "agent" }>();
  const store = await PlatformStore.sqlite(
    join(dir, "platform.sqlite"),
    makeVerifier(tenantId, () => inboxProjectId, () => scheduledRun, collabActants),
  );
  const objects = await ObjectsStore.sqlite(join(dir, "objects.sqlite"));
  const localFiles = new LocalFiles(join(dir, "local-files.json"), tenantId);
  const work = new PlatformWorkService(store, "single-host");
  const invoker = new CollaboratorInvoker({
    platform: store,
    externalAdaptersDataDir: dataDir,
    tempDir: dir,
  });

  try {
    await store.provisionTenant(tenantId);
    const spaces = await store.ensurePersonalSpaces({ credential: "owner" });
    inboxProjectId = spaces.inboxId;

    // 1. Default ON toggle + persistence across unrelated updates
    const fastCollab = (
      await store.createCollaborator(
        { credential: "owner" },
        {
          name: "FastPartner",
          kind: "agent",
          outboundDriver: "custom",
          outboundPermissionPolicy: "workspace-write",
          outboundAllowBackground: false,
          outboundDefaultCwd: repoDir,
        },
      )
    ).collaborator;
    const slowCollab = (
      await store.createCollaborator(
        { credential: "owner" },
        {
          name: "SlowPartner",
          kind: "agent",
          outboundDriver: "custom",
          outboundPermissionPolicy: "workspace-write",
          outboundAllowBackground: false,
          outboundDefaultCwd: repoDir,
        },
      )
    ).collaborator;
    const bridgeCollab = (
      await store.createCollaborator(
        { credential: "owner" },
        {
          name: "BridgePartner",
          kind: "agent",
          outboundDriver: "agy",
          outboundPermissionPolicy: "workspace-write",
          outboundAllowBackground: false,
          outboundDefaultCwd: repoDir,
        },
      )
    ).collaborator;

    for (const c of [fastCollab, slowCollab, bridgeCollab]) {
      collabActants.set(c.actant_id, { principalId: c.principal_id, kind: c.kind });
      assert.equal(c.outbound_wakeup_on_complete, true);
    }

    const updatedOff = await store.updateCollaborator(
      { credential: "owner" },
      fastCollab.collaborator_id,
      { outboundWakeupOnComplete: false },
    );
    assert.equal(updatedOff.outbound_wakeup_on_complete, false);
    const updatedUnrelated = await store.updateCollaborator(
      { credential: "owner" },
      fastCollab.collaborator_id,
      { role: "helper" },
    );
    assert.equal(updatedUnrelated.outbound_wakeup_on_complete, false);
    const updatedOn = await store.updateCollaborator(
      { credential: "owner" },
      fastCollab.collaborator_id,
      { outboundWakeupOnComplete: true },
    );
    assert.equal(updatedOn.outbound_wakeup_on_complete, true);

    // Bind fast & slow adapters
    writeFileSync(
      join(dataDir, "collaborator-adapters.json"),
      JSON.stringify({
        version: 1,
        adapters: {
          fast: { command: fastCli, promptTransport: "stdin", outputFormat: "morphz-jsonl" },
          slow: { command: slowCli, promptTransport: "stdin", outputFormat: "morphz-jsonl" },
        },
        bindings: {
          [fastCollab.collaborator_id]: "fast",
          [slowCollab.collaborator_id]: "slow",
        },
      }),
      "utf8",
    );

    const buildAgentTools = (mode: "input" | "task-run") => {
      const domain: PlatformAgentDomain = {
        authority: {
          withInvocation: async (_route, fn) =>
            fn(
              { credential: mode === "input" ? "agent-input" : "agent-task-run" },
              {
                kind: mode,
                projectId: spaces.inboxId,
                conversationId: spaces.dialogueId,
                inputId: mode === "input" ? "in_wakeup_1" : null,
              },
              {
                tenantId,
                principalId: localAccess.principalId,
                humanActantId: localAccess.actantId,
                agentActantId: morphzAgentAccess.actantId,
              },
            ),
        } as PlatformAgentDomain["authority"],
        work,
        localFiles,
        collaboratorInvoker: invoker,
        readSessionPermissions: async (
          _access,
          projectId,
          conversationId,
        ): Promise<SessionPermissionsSnapshot> => ({
          scope: { projectId, conversationId, kind: "conversation" },
          runtimeSessionId: "sess_origin_1",
          permissionMode: "request_approval",
          sandboxMode: "workspace-write",
          reviewer: "user",
          source: "runtime",
          canUpdate: true,
          readOnlyReason: null,
          fingerprint: null,
          workspace: {
            targetId: "target-default",
            targetName: "Local",
            workspaceRoot: repoDir,
            ready: true,
            reason: null,
          },
          targets: [],
        }),
        content: {
          platform: store,
          objects,
          provider: () => ({ routeKind: "service", routeRef: "local" }),
          instanceIds: { objects: "obj" },
        },
      };
      return new PlatformAgentTools(domain);
    };

    const route: HostInvocation = {
      job_id: "job-wake",
      tool_call_id: "tc-1",
      session_id: "sess_origin_1",
      context_id: "ctx_origin_1",
      principal_id: localAccess.principalId,
      agent_id: morphzAgentAccess.actantId,
      thread_id: "th-origin-1",
      target_id: "target-default",
    };
    const fgScope = {
      projectId: spaces.inboxId,
      platform: true as const,
      platformSource: "input" as const,
      conversationId: spaces.dialogueId,
      inputId: "in_wakeup_1",
      access: localAccess,
    };

    // 2. Sync completion does NOT enqueue wakeup
    const syncRes = (await buildAgentTools("input").call(
      route,
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: fastCollab.collaborator_id,
          prompt: "sync task",
          permissionMode: "inherit",
          waitSeconds: 10,
        },
      },
    )) as { invocation: { id: string; status: string } };
    assert.equal(syncRes.invocation.status, "completed");
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // Verify armed origin row does NOT sit in pending queue
    const fastList = (await buildAgentTools("input").call(route, fgScope, {
      action: "collaborators",
      collaborators: { action: "list", status: "active", limit: 20 },
    })) as { collaborators: Array<{ id: string; outboundWakeupOnComplete: boolean }> };
    assert.equal(
      fastList.collaborators.find((c) => c.id === fastCollab.collaborator_id)?.outboundWakeupOnComplete,
      true,
    );

    // 3. CLI timeout -> later completion enqueues exactly 1 idempotent wakeup
    const slowRes = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-slow" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: slowCollab.collaborator_id,
          prompt: "long task",
          permissionMode: "inherit",
          waitSeconds: 1,
        },
      },
    )) as { invocation: { id: string; status: string }; note?: string };
    assert.equal(slowRes.invocation.status, "running");
    assert.ok(slowRes.note?.includes("自动唤醒"));

    let wakeupsAfterCli = await store.pendingCollaboratorWakeups(tenantId, 50);
    for (let i = 0; i < 40 && wakeupsAfterCli.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      wakeupsAfterCli = await store.pendingCollaboratorWakeups(tenantId, 50);
    }
    assert.equal(wakeupsAfterCli.length, 1);
    const cliWakeup = wakeupsAfterCli[0]!;
    assert.equal(cliWakeup.invocationId, slowRes.invocation.id);
    assert.equal(cliWakeup.sessionId, "sess_origin_1");
    assert.equal(cliWakeup.contextId, "ctx_origin_1");
    assert.equal(cliWakeup.status, "completed");
    assert.match(cliWakeup.request.id, /^collab_[a-f0-9]{40}$/);
    assert.ok(cliWakeup.request.intent.includes("SLOW_OK:long task"));

    // Idempotent duplicate enqueue returns null
    assert.equal(
      await store.enqueueCollaboratorInvocationWakeup(tenantId, slowRes.invocation.id),
      null,
    );
    await store.confirmCollaboratorWakeup(tenantId, cliWakeup.eventId);
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // 4. Bridge fire-and-forget (waitSeconds: 0) + live waitInvocation absorption + cancel + failure
    await invoker.pollBridgeResult(
      { credential: "owner" },
      { driver: "agy", waitSeconds: 0, instanceId: "br_1", startedAtMs: 1000 },
    );
    const bridgeAsync = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-bridge-async" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "bridge async task",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string; status: string } };
    assert.equal(bridgeAsync.invocation.status, "running");

    await invoker.reportBridgeInvocation({ credential: "owner" }, bridgeAsync.invocation.id, {
      status: "completed",
      outputText: "BRIDGE_ASYNC_DONE",
    });
    const wakeupsAfterBridge = await store.pendingCollaboratorWakeups(tenantId, 50);
    assert.equal(wakeupsAfterBridge.length, 1);
    const bridgeWakeup = wakeupsAfterBridge[0]!;
    assert.equal(bridgeWakeup.invocationId, bridgeAsync.invocation.id);
    assert.ok(bridgeWakeup.request.intent.includes("BRIDGE_ASYNC_DONE"));

    // Repeated terminal report must NOT duplicate wakeup
    await invoker.reportBridgeInvocation({ credential: "owner" }, bridgeAsync.invocation.id, {
      status: "completed",
      outputText: "BRIDGE_ASYNC_DONE",
    });
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 1);
    await store.confirmCollaboratorWakeup(tenantId, bridgeWakeup.eventId);

    // Live waitInvocation absorbs bridge completion -> 0 wakeups
    const bridgeWaited = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-bridge-wait" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "bridge waited",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string } };
    const waitPromise = invoker.waitInvocation(
      { credential: "owner" },
      bridgeWaited.invocation.id,
      10,
    );
    await new Promise((r) => setTimeout(r, 30));
    await invoker.reportBridgeInvocation({ credential: "owner" }, bridgeWaited.invocation.id, {
      status: "completed",
      outputText: "WAITED_OK",
    });
    assert.equal((await waitPromise).status, "completed");
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // Cancelled invocation -> 0 wakeups
    const bridgeCancel = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-bridge-cancel" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "bridge cancel",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string } };
    await invoker.cancelInvocation({ credential: "owner" }, bridgeCancel.invocation.id);
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // Failed invocation -> 1 wakeup with status "failed"
    const bridgeFail = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-bridge-fail" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "bridge fail",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string } };
    await invoker.reportBridgeInvocation({ credential: "owner" }, bridgeFail.invocation.id, {
      status: "failed",
      errorMessage: "partner crashed",
    });
    const failWakeups = await store.pendingCollaboratorWakeups(tenantId, 50);
    assert.equal(failWakeups.length, 1);
    assert.equal(failWakeups[0]!.status, "failed");
    assert.ok(failWakeups[0]!.request.intent.includes("partner crashed"));
    await store.confirmCollaboratorWakeup(tenantId, failWakeups[0]!.eventId);

    // 5. Human direct invocation (initiatedByInputId: null) -> 0 wakeups
    const humanDirect = await invoker.startDirectInvocation(
      { credential: "owner" },
      {
        collaboratorId: bridgeCollab.collaborator_id,
        prompt: "human direct",
        workingDirectory: repoDir,
        permissionMode: "readonly",
        allowedRoots: [repoDir],
      },
    );
    await invoker.reportBridgeInvocation({ credential: "owner" }, humanDirect.id, {
      status: "completed",
      outputText: "HUMAN_OK",
    });
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // 6. notifyOnComplete: false & mid-flight toggle OFF suppress wakeup
    const mutedCall = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-muted" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "no wakeup please",
          permissionMode: "inherit",
          waitSeconds: 0,
          notifyOnComplete: false,
        },
      },
    )) as { invocation: { id: string } };
    await invoker.reportBridgeInvocation({ credential: "owner" }, mutedCall.invocation.id, {
      status: "completed",
      outputText: "MUTED_OK",
    });
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    const midFlight = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-midflight" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "toggle off before finish",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string } };
    await store.updateCollaborator(
      { credential: "owner" },
      bridgeCollab.collaborator_id,
      { outboundWakeupOnComplete: false },
    );
    await invoker.reportBridgeInvocation({ credential: "owner" }, midFlight.invocation.id, {
      status: "completed",
      outputText: "MIDFLIGHT_OFF",
    });
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // Re-enable, enqueue one, then toggle OFF BEFORE dispatcher drains -> discarded without delivery
    await store.updateCollaborator(
      { credential: "owner" },
      bridgeCollab.collaborator_id,
      { outboundWakeupOnComplete: true },
    );
    const preToggle = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-pre-toggle" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "toggle off after enqueue",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string } };
    await invoker.reportBridgeInvocation({ credential: "owner" }, preToggle.invocation.id, {
      status: "completed",
      outputText: "PRE_TOGGLE_OK",
    });
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 1);
    await store.updateCollaborator(
      { credential: "owner" },
      bridgeCollab.collaborator_id,
      { outboundWakeupOnComplete: false },
    );
    const delivered: CollaboratorWakeupAdmission[] = [];
    const dispatcher = new PlatformTaskRunDispatcher(
      store,
      tenantId,
      {
        deliverTaskRun: async () => {
          throw new Error("unused");
        },
        stopPlatformTaskRun: async () => {
          throw new Error("unused");
        },
        controlPlatformTaskRunSchedule: async () => {
          throw new Error("unused");
        },
        deliverCollaboratorWakeup: async (w) => {
          delivered.push(w);
        },
      },
      async () => localAccess,
      async () => null,
      () => {},
    );
    await dispatcher.drain();
    assert.equal(delivered.length, 0);
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // 7. End-to-end dispatcher delivery + background task-run provenance & hard anti-loop
    await store.updateCollaborator(
      { credential: "owner" },
      bridgeCollab.collaborator_id,
      { outboundWakeupOnComplete: true },
    );
    const finalCall = (await buildAgentTools("input").call(
      { ...route, tool_call_id: "tc-final" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "final async task",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string } };
    await invoker.reportBridgeInvocation({ credential: "owner" }, finalCall.invocation.id, {
      status: "completed",
      outputText: "FINAL_OK",
    });
    await dispatcher.drain();
    assert.equal(delivered.length, 1);
    const deliveredWakeup = delivered[0]!;
    assert.equal(deliveredWakeup.invocationId, finalCall.invocation.id);
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // Verify RuntimePlatformAuthority / resolveRuntimeInvocationEvidence classifies collab_<40hex> as task-run
    const evidence = await resolveRuntimeInvocationEvidence(
      {
        ...route,
        principal_id: localAccess.principalId,
        thread_id: "th-wake-1",
      },
      {
        readThreadInputSource: async () => ({
          thread: {
            id: "th-wake-1",
            session_id: deliveredWakeup.sessionId,
            context_id: deliveredWakeup.contextId,
            root_turn_id: `client-schedule-${deliveredWakeup.request.id}`,
            initiating_principal_id: localAccess.principalId,
            agent_id: morphzAgentAccess.actantId,
          },
          source: {
            kind: "schedule",
            schedule_id: deliveredWakeup.request.id,
            source_turn_id: `client-schedule-${deliveredWakeup.request.id}`,
            root_thread_id: "th-wake-1",
          },
        }),
        readThread: async () => ({}),
        readSessionEvent: async () => ({}),
      },
      (sessionId, scheduleId) =>
        store.taskRunAdmissionForRuntime(tenantId, sessionId, scheduleId),
    );
    assert.equal(evidence.kind, "task-run");
    assert.equal(evidence.admission.eventId, deliveredWakeup.eventId);

    scheduledRun = {
      sessionId: deliveredWakeup.sessionId,
      scheduleId: deliveredWakeup.request.id,
      eventId: deliveredWakeup.eventId,
    };
    const bgScope = {
      projectId: spaces.inboxId,
      platform: true as const,
      platformSource: "task-run" as const,
      access: localAccess,
    };
    // Read-only inspection allowed from woken task-run
    const inspected = (await buildAgentTools("task-run").call(
      { ...route, tool_call_id: "tc-bg-read" },
      bgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invocations",
          collaboratorId: bridgeCollab.collaborator_id,
          limit: 10,
        },
      },
    )) as { ok: boolean; invocations: Array<{ id: string }> };
    assert.equal(inspected.ok, true);
    assert.ok(inspected.invocations.some((i) => i.id === finalCall.invocation.id));

    // Cannot invoke when outboundAllowBackground is false
    await assert.rejects(
      buildAgentTools("task-run").call(
        { ...route, tool_call_id: "tc-bg-deny" },
        bgScope,
        {
          action: "collaborators",
          collaborators: {
            action: "invoke",
            collaboratorId: bridgeCollab.collaborator_id,
            prompt: "loop attempt",
            permissionMode: "inherit",
            waitSeconds: 0,
          },
        },
      ),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    // Even when outboundAllowBackground is true, task-run invocation NEVER arms another wakeup (hard anti-loop)
    await store.updateCollaborator(
      { credential: "owner" },
      bridgeCollab.collaborator_id,
      { outboundAllowBackground: true },
    );
    const bgCall = (await buildAgentTools("task-run").call(
      { ...route, tool_call_id: "tc-bg-noloop" },
      bgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: bridgeCollab.collaborator_id,
          prompt: "bg call allowed",
          permissionMode: "inherit",
          waitSeconds: 0,
        },
      },
    )) as { invocation: { id: string } };
    await invoker.reportBridgeInvocation({ credential: "owner" }, bgCall.invocation.id, {
      status: "completed",
      outputText: "BG_DONE_NO_LOOP",
    });
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);
  } finally {
    await invoker.dispose();
    await objects.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RuntimeBridge projects client-schedule-collab_* replies visibly while keeping task_* hidden and checking principal", () => {
  const bridge = Object.create(RuntimeBridge.prototype) as {
    usesTrustedGateway: boolean;
    runtimePrincipalMatches: (a: string, b: string) => boolean;
    platformTimelineOrigin: () => null;
    isAuthorizedCrossSessionOutbound: () => boolean;
    isCollaboratorWakeupRoot: (id: string | null | undefined) => boolean;
    isAuthorizedCollaboratorWakeupEvent: (
      event: { topic: string; payload: Record<string, unknown> },
      rootTurnId: string | null | undefined,
      sessionId: string,
      access: typeof localAccess,
    ) => boolean;
    platformTimelineEntry: (
      item: Record<string, unknown>,
      sessionId: string,
      scope: { projectId: string; conversationId: string },
      access: typeof localAccess,
      grant: { personalDefault: boolean },
    ) => { kind: string; value?: { kind?: string; inputId?: string | null; text?: string } } | null;
  };
  Object.defineProperty(bridge, "usesTrustedGateway", { value: true });
  bridge.runtimePrincipalMatches = (a, b) => b === `morphz:owner:${a}`;
  bridge.platformTimelineOrigin = () => null;
  bridge.isAuthorizedCrossSessionOutbound = () => false;

  const collabRoot = `client-schedule-collab_${"a".repeat(40)}`;
  const taskRoot = `client-schedule-task_${"b".repeat(40)}`;
  const makeItem = (rootTurnId: string, principalId: string) => ({
    entry_id: `ev_${rootTurnId.slice(-6)}`,
    root_turn_id: rootTurnId,
    display_kind: "reply",
    final_event: true,
    attempt_id: "att_1",
    visible_at: "2026-12-22T11:00:00.000Z",
    input_event: null,
    root_event: null,
    event: {
      id: "ev_1",
      topic: "chat/reply",
      sequence: 10,
      payload: {
        session_id: "sess_1",
        principal_id: principalId,
        text: "异步结果已汇总完毕",
        model_output_visibility: "public",
      },
    },
  });

  const visible = bridge.platformTimelineEntry(
    makeItem(collabRoot, `morphz:owner:${localAccess.principalId}`),
    "sess_1",
    { projectId: "proj_1", conversationId: "conv_1" },
    localAccess,
    { personalDefault: true },
  );
  assert.ok(visible);
  assert.equal(visible.kind, "message");
  assert.equal(visible.value?.kind, "reply");
  assert.equal(visible.value?.inputId, null);
  assert.equal(visible.value?.text, "异步结果已汇总完毕");

  // Non-collab task schedule remains hidden
  assert.equal(
    bridge.platformTimelineEntry(
      makeItem(taskRoot, `morphz:owner:${localAccess.principalId}`),
      "sess_1",
      { projectId: "proj_1", conversationId: "conv_1" },
      localAccess,
      { personalDefault: true },
    ),
    null,
  );

  // Mismatched principal under trusted gateway remains hidden
  assert.equal(
    bridge.platformTimelineEntry(
      makeItem(collabRoot, "morphz:owner:someone-else"),
      "sess_1",
      { projectId: "proj_1", conversationId: "conv_1" },
      localAccess,
      { personalDefault: true },
    ),
    null,
  );
});

test("Async delivery ack ends sender wait immediately, restart preserves dispatched bridge calls as resume_watch, deliverTask settles & wakes once, and agy CLI omits 15m print-timeout", async () => {
  const { resolveCollaboratorDriverAdapter } = await import(
    "../packages/application/src/collaborator-invoker.js"
  );
  const agyAdapter = resolveCollaboratorDriverAdapter("agy");
  assert.ok(agyAdapter);
  const agyLaunch = agyAdapter.buildInvocation({
    prompt: "long work",
    cwd: "/tmp/repo",
    permissionMode: "workspace-write",
    extraDirs: [],
  });
  assert.equal(agyLaunch.args.includes("--print-timeout"), false);

  const dir = mkdtempSync(join(tmpdir(), "morphz-collab-ack-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const tenantId = "tenant-ack";
  let inboxProjectId = "";
  let collabGrant: Awaited<ReturnType<PlatformStore["authenticateApiToken"]>> = null;
  const collabActants = new Map<string, { principalId: string; kind: "human" | "agent" }>();
  const verifier: PlatformAuthorityVerifier = {
    async resolveActor(access) {
      const { credential } = access;
      if (credential === "owner") {
        return {
          tenantId,
          principalId: localAccess.principalId,
          actantId: localAccess.actantId,
          kind: "human",
          runtimeInputId: null,
        };
      }
      if (credential === "agent-input") {
        return {
          tenantId,
          principalId: localAccess.principalId,
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: "in_ack_1",
          initiatingHumanActantId: localAccess.actantId,
          scopeProjectId: inboxProjectId,
        };
      }
      if (credential === "collaborator" && collabGrant?.collaborator) {
        const g = collabGrant.collaborator;
        return {
          tenantId: g.tenantId,
          principalId: g.principalId,
          actantId: g.actantId,
          kind: "collaborator",
          runtimeInputId: null,
          collaborator: g,
        };
      }
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === localAccess.actantId)
        return { principalId: localAccess.principalId, kind: "human" };
      if (actantId === morphzAgentAccess.actantId)
        return { principalId: morphzAgentAccess.principalId, kind: "agent" };
      return collabActants.get(actantId) ?? null;
    },
    async resolveProjectAgent() {
      return morphzAgentAccess;
    },
    async verifyApplicationObject() {
      return true;
    },
  };

  const store = await PlatformStore.sqlite(join(dir, "platform.sqlite"), verifier);
  const objects = await ObjectsStore.sqlite(join(dir, "objects.sqlite"));
  const localFiles = new LocalFiles(join(dir, "local-files.json"), tenantId);
  const work = new PlatformWorkService(store, "single-host");
  let invoker = new CollaboratorInvoker({
    platform: store,
    binaryResolver: () => null,
    tempDir: dir,
  });

  try {
    await store.provisionTenant(tenantId);
    const spaces = await store.ensurePersonalSpaces({ credential: "owner" });
    inboxProjectId = spaces.inboxId;

    const collab = (
      await store.createCollaborator(
        { credential: "owner" },
        {
          name: "Antigravity",
          kind: "agent",
          outboundDriver: "agy",
          outboundPermissionPolicy: "workspace-write",
          outboundDefaultCwd: repoDir,
        },
      )
    ).collaborator;
    collabActants.set(collab.actant_id, {
      principalId: collab.principal_id,
      kind: collab.kind,
    });
    const tokenRes = await store.createApiToken(
      { credential: "owner" },
      { collaboratorId: collab.collaborator_id, name: "bridge-mcp" },
    );
    const collabAuth = await store.authenticateApiToken(tenantId, tokenRes.plaintext);
    assert.ok(collabAuth?.collaborator);
    collabGrant = collabAuth;
    const collabActor = {
      credential: "collaborator" as const,
      tokenId: collabAuth.tokenId,
      collaborator: collabAuth.collaborator,
    };

    const makeAgentTools = () =>
      new PlatformAgentTools({
        authority: {
          withInvocation: async (_route, fn) =>
            fn(
              { credential: "agent-input" },
              {
                kind: "input",
                projectId: spaces.inboxId,
                conversationId: spaces.dialogueId,
                inputId: "in_ack_1",
              },
              {
                tenantId,
                principalId: localAccess.principalId,
                humanActantId: localAccess.actantId,
                agentActantId: morphzAgentAccess.actantId,
              },
            ),
        } as PlatformAgentDomain["authority"],
        work,
        localFiles,
        collaboratorInvoker: invoker,
        readSessionPermissions: async (
          _access,
          projectId,
          conversationId,
        ): Promise<SessionPermissionsSnapshot> => ({
          scope: { projectId, conversationId, kind: "conversation" },
          runtimeSessionId: "sess_ack_1",
          permissionMode: "request_approval",
          sandboxMode: "workspace-write",
          reviewer: "user",
          source: "runtime",
          canUpdate: true,
          readOnlyReason: null,
          fingerprint: null,
          workspace: {
            targetId: "target-default",
            targetName: "Local",
            workspaceRoot: repoDir,
            ready: true,
            reason: null,
          },
          targets: [],
        }),
        content: {
          platform: store,
          objects,
          provider: () => ({ routeKind: "service", routeRef: "local" }),
          instanceIds: { objects: "obj" },
        },
      });

    const route: HostInvocation = {
      job_id: "job-ack",
      tool_call_id: "tc-ack",
      session_id: "sess_ack_1",
      context_id: "ctx_ack_1",
      principal_id: localAccess.principalId,
      agent_id: morphzAgentAccess.actantId,
      thread_id: "th-ack-1",
      target_id: "target-default",
    };
    const fgScope = {
      projectId: spaces.inboxId,
      platform: true as const,
      platformSource: "input" as const,
      conversationId: spaces.dialogueId,
      inputId: "in_ack_1",
      access: localAccess,
    };

    // Bridge online
    await invoker.pollBridgeResult(collabActor, {
      driver: "agy",
      waitSeconds: 0,
      instanceId: "br_a",
      startedAtMs: 1000,
    });

    // 1. Omitting waitSeconds enters delivery_ack mode and returns immediately once dispatched
    const invokePromise = makeAgentTools().call(route, fgScope, {
      action: "collaborators",
      collaborators: {
        action: "invoke",
        collaboratorId: collab.collaborator_id,
        prompt: "Long task with async delivery ack",
        permissionMode: "inherit",
      },
    }) as Promise<{
      ok: boolean;
      deliveryConfirmed: boolean;
      invocation: { id: string; status: string; deliveryState?: string };
      note?: string;
    }>;

    const claimed1 = await invoker.pollBridgeResult(collabActor, {
      driver: "agy",
      waitSeconds: 5,
      instanceId: "br_a",
      startedAtMs: 1000,
    });
    assert.equal(claimed1.invocations.length, 1);
    assert.equal(claimed1.invocations[0]!.bridgeAction, "dispatch");
    const inv1Id = claimed1.invocations[0]!.id;

    await invoker.reportBridgeInvocation(collabActor, inv1Id, {
      phase: "dispatched",
      externalSessionId: "agy-sess-1",
      progressText: "已送达 Antigravity 桌面端会话，正在执行",
      watchCheckpoint: {
        baselineByteOffset: 120,
        baselineStepIndex: 5,
        baselineUpdateTime: "2026-12-30T05:54:03Z",
      },
    });

    const acked = await invokePromise;
    assert.equal(acked.ok, true);
    assert.equal(acked.deliveryConfirmed, true);
    assert.equal(acked.invocation.status, "running");
    assert.equal(acked.invocation.deliveryState, "dispatched");
    assert.match(acked.note ?? "", /已确认送达/);

    // 2. Sending failure before dispatch returns failed immediately without duplicate wakeup
    const failPromise = makeAgentTools().call(
      { ...route, tool_call_id: "tc-ack-fail" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: collab.collaborator_id,
          prompt: "Fails to send",
          permissionMode: "inherit",
        },
      },
    ) as Promise<{
      ok: boolean;
      deliveryConfirmed: boolean;
      invocation: { id: string; status: string; errorMessage: string | null };
    }>;
    const claimedFail = await invoker.pollBridgeResult(collabActor, {
      driver: "agy",
      waitSeconds: 5,
      instanceId: "br_a",
      startedAtMs: 1000,
    });
    await invoker.reportBridgeInvocation(collabActor, claimedFail.invocations[0]!.id, {
      phase: "terminal",
      status: "failed",
      errorMessage: "ECONNREFUSED",
      exitCode: 1,
    });
    const failedAck = await failPromise;
    assert.equal(failedAck.deliveryConfirmed, false);
    assert.equal(failedAck.invocation.status, "failed");
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 0);

    // 3. Also create one queued (unconfirmed) bridge call before simulated Morphz restart
    const queuedInv = await invoker.startInvocation({ credential: "owner" }, collab, {
      prompt: "Still queued at restart",
      cwd: repoDir,
      permissionMode: "readonly",
      waitMode: "none",
    });

    // Simulate Morphz process restart
    invoker.dispose();
    const failedCount = await store.failOrphanedRunningInvocations(tenantId);
    // Only the unconfirmed queued call is marked failed; the dispatched call stays running!
    assert.equal(failedCount, 1);
    assert.equal(
      (await store.getCollaboratorInvocationInternal(tenantId, queuedInv.id)).status,
      "failed",
    );
    assert.equal(
      (await store.getCollaboratorInvocationInternal(tenantId, inv1Id)).status,
      "running",
    );

    // New invoker rehydrates dispatched call as resume_watch (NEVER dispatch!)
    invoker = new CollaboratorInvoker({
      platform: store,
      binaryResolver: () => null,
      tempDir: dir,
    });
    const resumed = await invoker.pollBridgeResult(collabActor, {
      driver: "agy",
      waitSeconds: 0,
      instanceId: "br_b",
      startedAtMs: 2000,
    });
    assert.equal(resumed.invocations.length, 1);
    assert.equal(resumed.invocations[0]!.id, inv1Id);
    assert.equal(resumed.invocations[0]!.bridgeAction, "resume_watch");
    assert.equal(resumed.invocations[0]!.watchCheckpoint?.baselineStepIndex, 5);

    // Completing resumed call enqueues exactly 1 wakeup
    await invoker.reportBridgeInvocation(collabActor, inv1Id, {
      phase: "terminal",
      status: "completed",
      outputText: "RECOVERED_AFTER_RESTART",
      exitCode: 0,
    });
    const wakeups1 = await store.pendingCollaboratorWakeups(tenantId, 50);
    assert.equal(wakeups1.length, 1);
    assert.equal(wakeups1[0]!.invocationId, inv1Id);
    assert.ok(wakeups1[0]!.request.intent.includes("RECOVERED_AFTER_RESTART"));
    await store.confirmCollaboratorWakeup(tenantId, wakeups1[0]!.eventId);

    // 4. Collaborator delivering linked task via deliverTask atomically settles running invocation & wakes once
    const taskId = await store.createTask(
      { credential: "owner" },
      {
        commandId: "cmd-create-task-ack",
        taskId: "task-ack-1",
        projectId: spaces.inboxId,
        title: "协作者交付闭环事项",
        description: "测试 deliverTask 自动结算与唤醒",
        assigneeId: collab.actant_id,
      },
    );
    const taskInvPromise = makeAgentTools().call(
      { ...route, tool_call_id: "tc-ack-task" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: collab.collaborator_id,
          prompt: "完成 task-ack-1",
          taskId,
          permissionMode: "inherit",
        },
      },
    ) as Promise<{ invocation: { id: string } }>;
    const claimedTask = await invoker.pollBridgeResult(collabActor, {
      driver: "agy",
      waitSeconds: 5,
      instanceId: "br_b",
      startedAtMs: 2000,
    });
    await invoker.reportBridgeInvocation(collabActor, claimedTask.invocations[0]!.id, {
      phase: "dispatched",
      externalSessionId: "agy-sess-task",
    });
    const taskInv = (await taskInvPromise).invocation;

    await store.deliverTask(collabActor, {
      commandId: "cmd-deliver-task-ack",
      taskId,
      expectedRevision: 1,
      summary: "已通过 MCP 交付事项结论",
    });
    const settledByDeliver = await store.getCollaboratorInvocationInternal(
      tenantId,
      taskInv.id,
    );
    assert.equal(settledByDeliver.status, "completed");
    assert.equal(settledByDeliver.output_text, "已通过 MCP 交付事项结论");
    const taskWakeups = await store.pendingCollaboratorWakeups(tenantId, 50);
    assert.equal(taskWakeups.length, 1);
    assert.equal(taskWakeups[0]!.invocationId, taskInv.id);
    assert.ok(taskWakeups[0]!.request.intent.includes("已交付关联事项"));

    // Late bridge completion does NOT duplicate wakeup
    await invoker.reportBridgeInvocation(collabActor, taskInv.id, {
      phase: "terminal",
      status: "completed",
      outputText: "LATE_DUPLICATE",
    });
    assert.equal((await store.pendingCollaboratorWakeups(tenantId, 50)).length, 1);
    await store.confirmCollaboratorWakeup(tenantId, taskWakeups[0]!.eventId);

    // 5. Same-tick dispatched + completed still returns running dispatched view AND enqueues wakeup
    const racePromise = makeAgentTools().call(
      { ...route, tool_call_id: "tc-ack-race" },
      fgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: collab.collaborator_id,
          prompt: "Back-to-back dispatched then completed",
          permissionMode: "inherit",
        },
      },
    ) as Promise<{
      ok: boolean;
      deliveryConfirmed: boolean;
      invocation: { id: string; status: string; deliveryState?: string };
    }>;
    const claimedRace = await invoker.pollBridgeResult(collabActor, {
      driver: "agy",
      waitSeconds: 5,
      instanceId: "br_b",
      startedAtMs: 2000,
    });
    const raceInvId = claimedRace.invocations[0]!.id;
    await invoker.reportBridgeInvocation(collabActor, raceInvId, {
      phase: "dispatched",
      externalSessionId: "agy-sess-race",
    });
    // Fire terminal completion immediately before yielding to racePromise's microtask continuation
    await invoker.reportBridgeInvocation(collabActor, raceInvId, {
      phase: "terminal",
      status: "completed",
      outputText: "FAST_RACE_DONE",
      exitCode: 0,
    });
    const raceAck = await racePromise;
    assert.equal(raceAck.deliveryConfirmed, true);
    assert.equal(raceAck.invocation.status, "running");
    assert.equal(raceAck.invocation.deliveryState, "dispatched");
    const raceWakeups = await store.pendingCollaboratorWakeups(tenantId, 50);
    assert.equal(raceWakeups.length, 1);
    assert.equal(raceWakeups[0]!.invocationId, raceInvId);
    assert.ok(raceWakeups[0]!.request.intent.includes("FAST_RACE_DONE"));
    await store.confirmCollaboratorWakeup(tenantId, raceWakeups[0]!.eventId);

    // 6. Late updateCollaboratorInvocationInternal cannot overwrite a terminal invocation settled via deliverTask
    const guardedTaskId = await store.createTask(
      { credential: "owner" },
      {
        commandId: "cmd-create-task-guard",
        taskId: "task-ack-guard",
        projectId: spaces.inboxId,
        title: "终态保护测试事项",
        description: "确保 CLI 晚到写入不会覆盖已交付状态",
        assigneeId: collab.actant_id,
      },
    );
    const cliInvId = "inv_cli_guard_test";
    await store.createCollaboratorInvocation(
      { credential: "owner" },
      {
        invocationId: cliInvId,
        collaboratorId: collab.collaborator_id,
        conversationId: collab.conversation_id,
        taskId: guardedTaskId,
        driver: "agy",
        prompt: "cli work",
        cwd: repoDir,
        permissionMode: "workspace-write",
      },
    );
    await store.deliverTask(collabActor, {
      commandId: "cmd-deliver-task-guard",
      taskId: guardedTaskId,
      expectedRevision: 1,
      summary: "AUTHORITATIVE_DELIVER_OUTPUT",
    });
    const afterLateUpdate = await store.updateCollaboratorInvocationInternal(
      tenantId,
      cliInvId,
      {
        status: "failed",
        outputText: "STALE_CLI_OUTPUT",
        errorMessage: "late failure should be ignored",
      },
    );
    assert.equal(afterLateUpdate.status, "completed");
    assert.equal(afterLateUpdate.output_text, "AUTHORITATIVE_DELIVER_OUTPUT");

    // 7. SQLite EXPLAIN QUERY PLAN verifies both deliverTask and failOrphanedRunningInvocations use partial index collaborator_invocations_running
    const { DatabaseSync } = await import("node:sqlite");
    const { platformSchemaSql } = await import("../packages/platform/src/schema.js");
    const planDb = new DatabaseSync(":memory:");
    try {
      planDb.exec(platformSchemaSql);
      const explain = (sql: string) =>
        (planDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(" | ");
      assert.match(
        explain(
          "SELECT * FROM collaborator_invocations WHERE tenant_id=? AND owner_principal_id=? AND status='running' AND collaborator_id=? AND task_id=? ORDER BY updated_at DESC LIMIT 5",
        ),
        /collaborator_invocations_running/,
      );
      assert.match(
        explain(
          "SELECT tenant_id,owner_principal_id,invocation_id,conversation_id,progress_text,updated_at FROM collaborator_invocations WHERE tenant_id=? AND status='running' ORDER BY owner_principal_id ASC, status ASC, updated_at DESC, invocation_id ASC LIMIT 100",
        ),
        /collaborator_invocations_running/,
      );
      assert.match(
        explain(
          "SELECT tenant_id,owner_principal_id,invocation_id,conversation_id,progress_text,updated_at FROM collaborator_invocations WHERE status='running' ORDER BY tenant_id ASC, owner_principal_id ASC, status ASC, updated_at DESC, invocation_id ASC LIMIT 100",
        ),
        /collaborator_invocations_running/,
      );
    } finally {
      planDb.close();
    }
  } finally {
    invoker.dispose();
    await objects.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
