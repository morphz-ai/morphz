import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EXTERNAL_ADAPTERS_ENV_VAR,
  EXTERNAL_ADAPTERS_FILENAME,
  ExternalCollaboratorAdapterRegistry,
  resolveExternalAdaptersConfigPath,
} from "../packages/application/src/external-collaborator-adapters.js";
import { CollaboratorInvoker } from "../packages/application/src/collaborator-invoker.js";
import { PlatformStore, type PlatformAuthorityVerifier } from "../packages/platform/src/store.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import { ObjectsStore } from "../packages/objects/src/store.js";
import { LocalFiles } from "../packages/application/src/local-files.js";
import {
  PlatformAgentTools,
  type PlatformAgentDomain,
} from "../packages/application/src/platform-agent-tools.js";
import type { HostInvocation } from "../packages/application/src/agent-tools.js";
import { DomainError, localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import type { CollaboratorView } from "../packages/core/src/collaborators.js";
import type { SessionPermissionsSnapshot } from "../packages/core/src/session-permissions.js";
import {
  buildExternalPrompt,
  buildMentionCandidates,
  collaboratorDriverLabel,
  parseMentionRouting,
} from "../apps/web/src/collaborators/collaborator-mentions.js";

function writeExecutableScript(filePath: string, content: string): string {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function makeFakeVerifier(inboxProjectIdRef: () => string, scheduledRun: { sessionId: string; scheduleId: string; eventId: string }): PlatformAuthorityVerifier {
  return {
    async resolveActor({ credential }) {
      if (credential === "owner") {
        return {
          tenantId: "tenant-ext",
          principalId: localAccess.principalId,
          actantId: localAccess.actantId,
          kind: "human",
          runtimeInputId: null,
        };
      }
      if (credential === "agent-input") {
        return {
          tenantId: "tenant-ext",
          principalId: localAccess.principalId,
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: "in_ext_1",
          initiatingHumanActantId: localAccess.actantId,
          scopeProjectId: inboxProjectIdRef(),
        };
      }
      if (credential === "agent-task-run") {
        return {
          tenantId: "tenant-ext",
          principalId: localAccess.principalId,
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: null,
          initiatingHumanActantId: localAccess.actantId,
          scopeProjectId: inboxProjectIdRef(),
          runtimeTaskRun: scheduledRun,
        };
      }
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === localAccess.actantId)
        return { principalId: localAccess.principalId, kind: "human" };
      if (actantId === morphzAgentAccess.actantId)
        return { principalId: morphzAgentAccess.principalId, kind: "agent" };
      return null;
    },
    async resolveProjectAgent() {
      return morphzAgentAccess;
    },
    async verifyApplicationObject() {
      return true;
    },
  };
}

test("resolveExternalAdaptersConfigPath honors explicitPath > env > dataDir precedence and rejects relative paths", () => {
  assert.deepEqual(
    resolveExternalAdaptersConfigPath({
      explicitPath: "/opt/custom/adapters.json",
      dataDir: "/tmp/morphz",
      env: { [EXTERNAL_ADAPTERS_ENV_VAR]: "/env/adapters.json" },
    }),
    { path: "/opt/custom/adapters.json" },
  );
  assert.deepEqual(
    resolveExternalAdaptersConfigPath({
      dataDir: "/tmp/morphz",
      env: { [EXTERNAL_ADAPTERS_ENV_VAR]: "/env/adapters.json" },
    }),
    { path: "/env/adapters.json" },
  );
  assert.deepEqual(
    resolveExternalAdaptersConfigPath({ dataDir: "/tmp/morphz", env: {} }),
    { path: join("/tmp/morphz", EXTERNAL_ADAPTERS_FILENAME) },
  );
  assert.ok(
    resolveExternalAdaptersConfigPath({
      env: { [EXTERNAL_ADAPTERS_ENV_VAR]: "relative/adapters.json" },
    }).error,
  );
  assert.ok(
    resolveExternalAdaptersConfigPath({
      explicitPath: "relative/adapters.json",
    }).error,
  );
});

test("External collaborator adapters: fresh/resume JSONL, text format, arg transport, structured failure, multi-partner isolation, hot-reload, and fail-closed guards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-ext-adapter-"));
  const dataDir = join(dir, "host-data");
  const repoDir = join(dir, "repo");
  const otherDir = join(dir, "other");
  const adaptersDir = join(dir, "external-adapters");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  mkdirSync(adaptersDir, { recursive: true });

  const configPath = join(dataDir, EXTERNAL_ADAPTERS_FILENAME);

  // Fictional JSONL adapter (stdin prompt, supports fresh & resume, respects permission flag and env)
  const jsonlScript = writeExecutableScript(
    join(adaptersDir, "fake-partner-jsonl.mjs"),
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
const getFlag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};
const mode = getFlag("--mode");
const cwdArg = getFlag("--cwd");
const resumeId = getFlag("--resume");
const extraDirs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--add-dir" && args[i + 1]) extraDirs.push(args[i + 1]);
}
if (stdin.includes("FORCE_JSONL_ERROR")) {
  console.log(JSON.stringify({ type: "session", session_id: "sess_err_1" }));
  console.log(JSON.stringify({ type: "result", is_error: true, error: "fictional partner rejected request" }));
  process.exit(0);
}
const sessionId = resumeId || "sess_fake_001";
console.log(JSON.stringify({ type: "session", session_id: sessionId, text: "已建立会话" }));
console.log(JSON.stringify({ type: "progress", text: "正在处理虚构协作请求" }));
console.log(JSON.stringify({
  type: "result",
  session_id: sessionId,
  text: JSON.stringify({
    adapter: "fake-jsonl",
    resumed: Boolean(resumeId),
    sessionId,
    mode,
    cwdArg,
    extraDirs,
    envMarker: process.env.FAKE_ADAPTER_MARKER || null,
    prompt: stdin,
  }),
}));
`,
  );

  // Fictional plain-text adapter (promptTransport: "arg")
  const textScript = writeExecutableScript(
    join(adaptersDir, "fake-partner-text.mjs"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log("TEXT_ADAPTER_REPLY:" + args.join("|"));
`,
  );

  // Non-executable file for fail-closed check
  const nonExecScript = join(adaptersDir, "not-executable.mjs");
  writeFileSync(nonExecScript, "#!/usr/bin/env node\nconsole.log('nope');\n", "utf8");
  chmodSync(nonExecScript, 0o644);

  let inboxProjectId = "";
  const scheduledRun = { sessionId: "sess_bg", scheduleId: "sched_bg", eventId: "evt_bg" };
  const store = await PlatformStore.sqlite(
    join(dir, "platform.sqlite"),
    makeFakeVerifier(() => inboxProjectId, scheduledRun),
  );
  const objects = await ObjectsStore.sqlite(join(dir, "objects.sqlite"));
  const localFiles = new LocalFiles(join(dir, "local-files.json"), "tenant-ext");
  const invoker = new CollaboratorInvoker({
    platform: store,
    externalAdaptersDataDir: dataDir,
    tempDir: dir,
  });

  try {
    await store.provisionTenant("tenant-ext");
    const spaces = await store.ensurePersonalSpaces({ credential: "owner" });
    inboxProjectId = spaces.inboxId;

    const partnerA = (
      await store.createCollaborator(
        { credential: "owner" },
        {
          name: "Fictional Alpha",
          kind: "agent",
          role: "虚构伙伴 A",
          outboundDriver: "custom",
          outboundPermissionPolicy: "workspace-write",
          outboundAllowBackground: false,
          outboundDefaultCwd: repoDir,
        },
      )
    ).collaborator;
    const partnerB = (
      await store.createCollaborator(
        { credential: "owner" },
        {
          name: "Fictional Beta",
          kind: "agent",
          role: "虚构伙伴 B",
          outboundDriver: "custom",
          outboundPermissionPolicy: "inherit",
          outboundAllowBackground: false,
          outboundDefaultCwd: repoDir,
        },
      )
    ).collaborator;
    const partnerUnbound = (
      await store.createCollaborator(
        { credential: "owner" },
        {
          name: "Unbound Partner",
          kind: "agent",
          role: "未绑定",
          outboundDriver: "custom",
          outboundDefaultCwd: repoDir,
        },
      )
    ).collaborator;

    // 1. Missing config file -> fail closed, no invocation row created
    const missingAvail = invoker.driverAvailability("custom", partnerA.collaborator_id);
    assert.equal(missingAvail.available, false);
    assert.equal(
      invoker.bridgeStatus("tenant-ext", localAccess.principalId, partnerA.collaborator_id, "custom").mode,
      "unsupported",
    );
    await assert.rejects(
      () =>
        invoker.startDirectInvocation(
          { credential: "owner" },
          {
            collaboratorId: partnerA.collaborator_id,
            prompt: "should fail",
            workingDirectory: repoDir,
            permissionMode: "readonly",
            allowedRoots: [repoDir],
          },
        ),
      (err) => err instanceof DomainError && err.code === "invalid",
    );
    assert.equal(
      (await store.listCollaboratorInvocations({ credential: "owner" }, { collaboratorId: partnerA.collaborator_id, limit: 10 })).length,
      0,
    );

    // 2. Write valid config binding Alpha -> jsonl, Beta -> text (with secret env value that must not leak)
    const secretToken = "SUPER_SECRET_ENV_VALUE_DO_NOT_LEAK_9988";
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          version: 1,
          adapters: {
            "fake-alpha": {
              displayName: "Fictional Alpha CLI",
              command: jsonlScript,
              args: ["--mode", "{{permissionMode}}", "--cwd", "{{cwd}}"],
              resumeArgs: ["--resume", "{{resumeSessionId}}", "--mode", "{{permissionMode}}", "--cwd", "{{cwd}}"],
              extraDirArg: "--add-dir",
              promptTransport: "stdin",
              outputFormat: "morphz-jsonl",
              permissionFlagMap: {
                readonly: "plan",
                "workspace-write": "edit",
                "full-access": "full",
              },
              env: {
                FAKE_ADAPTER_MARKER: secretToken,
              },
            },
            "fake-beta": {
              displayName: "Fictional Beta Text",
              command: textScript,
              args: ["--mode", "{{permissionMode}}"],
              promptTransport: "arg",
              outputFormat: "text",
            },
          },
          bindings: {
            [partnerA.collaborator_id]: "fake-alpha",
            [partnerB.collaborator_id]: "fake-beta",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Check availability & zero secret leakage
    const availA = invoker.driverAvailability("custom", partnerA.collaborator_id);
    assert.equal(availA.available, true);
    assert.equal(availA.displayName, "Fictional Alpha CLI");
    assert.ok(!availA.reason.includes(secretToken));
    assert.equal(
      invoker.bridgeStatus("tenant-ext", localAccess.principalId, partnerA.collaborator_id, "custom").mode,
      "cli-only",
    );
    const availUnbound = invoker.driverAvailability("custom", partnerUnbound.collaborator_id);
    assert.equal(availUnbound.available, false);

    // 3. Direct invoke Alpha (fresh JSONL + permissionFlagMap + extraDirs)
    const freshAStarted = await invoker.startDirectInvocation(
      { credential: "owner" },
      {
        collaboratorId: partnerA.collaborator_id,
        prompt: "hello alpha",
        workingDirectory: repoDir,
        permissionMode: "readonly",
        allowedRoots: [repoDir, otherDir],
      },
    );
    const freshA = await invoker.waitInvocation(
      { credential: "owner" },
      freshAStarted.id,
      10,
    );
    assert.equal(freshA.driver, "custom");
    assert.equal(freshA.status, "completed");
    assert.equal(freshA.externalSessionId, "sess_fake_001");
    const parsedFresh = JSON.parse(freshA.outputText!);
    assert.equal(parsedFresh.adapter, "fake-jsonl");
    assert.equal(parsedFresh.resumed, false);
    assert.equal(parsedFresh.mode, "plan");
    assert.equal(parsedFresh.cwdArg, realpathSync(repoDir));
    assert.deepEqual(parsedFresh.extraDirs, [realpathSync(otherDir)]);
    assert.equal(parsedFresh.envMarker, secretToken);
    assert.equal(parsedFresh.prompt, "hello alpha");

    // 4. Resume Alpha using remembered session ID
    const sessionsA = await invoker.listExternalSessions(
      { credential: "owner" },
      partnerA.collaborator_id,
      { cwd: repoDir, limit: 10 },
    );
    assert.equal(sessionsA.length, 1);
    assert.equal(sessionsA[0]!.id, "sess_fake_001");
    assert.equal(sessionsA[0]!.source, "invocation");

    const resumedA = await invoker.startInvocation(
      { credential: "owner" },
      partnerA,
      {
        prompt: "follow up alpha",
        cwd: realpathSync(repoDir),
        permissionMode: "workspace-write",
        resumeSessionId: "sess_fake_001",
        waitSeconds: 10,
      },
    );
    assert.equal(resumedA.status, "completed");
    assert.equal(resumedA.externalSessionId, "sess_fake_001");
    const parsedResumed = JSON.parse(resumedA.outputText!);
    assert.equal(parsedResumed.resumed, true);
    assert.equal(parsedResumed.mode, "edit");
    assert.equal(parsedResumed.prompt, "follow up alpha");

    // 5. Structured JSONL failure marks invocation failed even with exit code 0
    const failedA = await invoker.startInvocation(
      { credential: "owner" },
      partnerA,
      {
        prompt: "FORCE_JSONL_ERROR",
        cwd: realpathSync(repoDir),
        permissionMode: "readonly",
        waitSeconds: 10,
      },
    );
    assert.equal(failedA.status, "failed");
    assert.equal(failedA.errorMessage, "fictional partner rejected request");
    assert.equal(failedA.externalSessionId, "sess_err_1");

    // 6. Beta routes to completely different text adapter with arg promptTransport
    const runBStarted = await invoker.startDirectInvocation(
      { credential: "owner" },
      {
        collaboratorId: partnerB.collaborator_id,
        prompt: "hello beta",
        workingDirectory: repoDir,
        permissionMode: "workspace-write",
        allowedRoots: [repoDir],
      },
    );
    const runB = await invoker.waitInvocation(
      { credential: "owner" },
      runBStarted.id,
      10,
    );
    assert.equal(runB.status, "completed");
    assert.equal(runB.outputText, "TEXT_ADAPTER_REPLY:--mode|workspace-write|hello beta");

    // Resume on Beta (no resumeArgs defined) must fail closed without creating a new invocation row
    const betaCountBefore = (
      await store.listCollaboratorInvocations({ credential: "owner" }, { collaboratorId: partnerB.collaborator_id, limit: 10 })
    ).length;
    await assert.rejects(
      () =>
        invoker.startDirectInvocation(
          { credential: "owner" },
          {
            collaboratorId: partnerB.collaborator_id,
            prompt: "cannot resume",
            workingDirectory: repoDir,
            permissionMode: "readonly",
            resumeSessionId: "sess_does_not_exist",
            allowedRoots: [repoDir],
          },
        ),
      (err) => err instanceof DomainError && err.code === "invalid",
    );
    assert.equal(
      (await store.listCollaboratorInvocations({ credential: "owner" }, { collaboratorId: partnerB.collaborator_id, limit: 10 })).length,
      betaCountBefore,
    );

    // 7. Unbound partner fails closed (forbidden) without mis-routing to Alpha or Beta
    await assert.rejects(
      () =>
        invoker.startDirectInvocation(
          { credential: "owner" },
          {
            collaboratorId: partnerUnbound.collaborator_id,
            prompt: "should never dispatch",
            workingDirectory: repoDir,
            permissionMode: "readonly",
            allowedRoots: [repoDir],
          },
        ),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    // 8. Permission ceiling & background guard work identically to built-in drivers
    await assert.rejects(
      () =>
        invoker.startDirectInvocation(
          { credential: "owner" },
          {
            collaboratorId: partnerA.collaborator_id,
            prompt: "escalate",
            workingDirectory: repoDir,
            permissionMode: "full-access",
            allowedRoots: [repoDir],
          },
        ),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    const work = new PlatformWorkService(store, "single-host");
    const buildAgentTools = (mode: "input" | "task-run") => {
      const domain: PlatformAgentDomain = {
        authority: {
          withInvocation: async (_route, fn) =>
            fn(
              { credential: mode === "input" ? "agent-input" : "agent-task-run" },
              {
                kind: mode,
                projectId: spaces.inboxId,
                inputId: mode === "input" ? "in_ext_1" : null,
              },
              {
                tenantId: "tenant-ext",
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
          runtimeSessionId: "rt_ext",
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
      job_id: "job-ext",
      tool_call_id: "tc-list",
      session_id: "sess-ext",
      context_id: "ctx-ext",
      principal_id: localAccess.principalId,
      agent_id: morphzAgentAccess.actantId,
      thread_id: "th-ext",
      target_id: "target-default",
    };
    const listOut = (await buildAgentTools("input").call(
      route,
      {
        projectId: spaces.inboxId,
        platform: true,
        platformSource: "input",
        conversationId: spaces.dialogueId,
        inputId: "in_ext_1",
        access: localAccess,
      },
      { action: "collaborators", collaborators: { action: "list", status: "active", limit: 20 } },
    )) as {
      collaborators: Array<{
        id: string;
        outboundDriverLabel: string | null;
        outboundAvailable: boolean;
        outboundReason: string;
      }>;
    };
    const alphaMeta = listOut.collaborators.find((c) => c.id === partnerA.collaborator_id)!;
    assert.equal(alphaMeta.outboundAvailable, true);
    assert.equal(alphaMeta.outboundDriverLabel, "Fictional Alpha CLI");
    assert.ok(!alphaMeta.outboundReason.includes(secretToken));
    const unboundMeta = listOut.collaborators.find((c) => c.id === partnerUnbound.collaborator_id)!;
    assert.equal(unboundMeta.outboundAvailable, false);

    // Background task-run denied unless outboundAllowBackground is true
    await work.createTask(
      { credential: "owner" },
      {
        commandId: "cmd_ext_bg_task",
        taskId: "task_ext_bg_run_1",
        projectId: spaces.inboxId,
        title: "外部适配器后台巡检",
        assigneeId: morphzAgentAccess.actantId,
      },
    );
    const admission = await work.requestTaskRun(
      { credential: "owner" },
      {
        commandId: "cmd_ext_bg_start",
        taskId: "task_ext_bg_run_1",
        expectedRevision: 1,
        sessionId: "sess_ext_bg",
        intent: "外部适配器后台巡检",
        notBefore: new Date().toISOString(),
      },
    );
    scheduledRun.sessionId = "sess_ext_bg";
    scheduledRun.eventId = admission.eventId;
    scheduledRun.scheduleId = `task_${admission.eventId.slice("task_run_".length)}`;

    await assert.rejects(
      buildAgentTools("task-run").call(
        { ...route, tool_call_id: "tc-bg-ext" },
        {
          projectId: spaces.inboxId,
          platform: true,
          platformSource: "task-run",
          access: localAccess,
        },
        {
          action: "collaborators",
          collaborators: {
            action: "invoke",
            collaboratorId: partnerA.collaborator_id,
            prompt: "bg call",
            permissionMode: "readonly",
            waitSeconds: 5,
          },
        },
      ),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    // 9. Hot-reload invalid configs fail closed (relative command, forbidden env, unknown placeholder, malformed JSON, non-executable)
    const writeCfgAndCheckFail = (raw: string, label: string) => {
      // Pad with distinct whitespace so size/mtime always changes cleanly
      writeFileSync(configPath, `${raw}\n`, "utf8");
      const avail = invoker.driverAvailability("custom", partnerA.collaborator_id);
      assert.equal(avail.available, false, `expected unavailable for ${label}`);
    };
    writeCfgAndCheckFail("{not-json", "malformed JSON");
    writeCfgAndCheckFail(
      JSON.stringify({
        version: 1,
        adapters: { a: { command: "relative/bin" } },
        bindings: { [partnerA.collaborator_id]: "a" },
      }),
      "relative command",
    );
    writeCfgAndCheckFail(
      JSON.stringify({
        version: 1,
        adapters: { a: { command: jsonlScript, env: { NODE_OPTIONS: "--require /evil.js" } } },
        bindings: { [partnerA.collaborator_id]: "a" },
      }),
      "NODE_OPTIONS env",
    );
    writeCfgAndCheckFail(
      JSON.stringify({
        version: 1,
        adapters: { a: { command: jsonlScript, env: { DYLD_INSERT_LIBRARIES: "/evil.dylib" } } },
        bindings: { [partnerA.collaborator_id]: "a" },
      }),
      "DYLD_INSERT_LIBRARIES env",
    );
    writeCfgAndCheckFail(
      JSON.stringify({
        version: 1,
        adapters: { a: { command: jsonlScript, args: ["{{unknownPlaceholder}}"] } },
        bindings: { [partnerA.collaborator_id]: "a" },
      }),
      "unknown placeholder",
    );
    writeCfgAndCheckFail(
      JSON.stringify({
        version: 1,
        adapters: { a: { command: nonExecScript } },
        bindings: { [partnerA.collaborator_id]: "a" },
      }),
      "non-executable script",
    );
    // Test binding to undefined adapter
    const strictRegistry = new ExternalCollaboratorAdapterRegistry({ explicitPath: configPath });
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        adapters: { a: { command: jsonlScript } },
        bindings: { [partnerA.collaborator_id]: "missing-adapter" },
      }),
      "utf8",
    );
    assert.equal(strictRegistry.resolveForCollaborator(partnerA.collaborator_id).ok, false);
  } finally {
    await invoker.dispose();
    await objects.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Native @ mention routing supports multiple custom collaborators without generic alias collisions", () => {
  const base: Omit<CollaboratorView, "id" | "name" | "conversationId" | "principalId" | "actantId" | "outboundDriver"> = {
    tenantId: "tenant-ext",
    ownerPrincipalId: "local-owner",
    kind: "agent",
    role: null,
    status: "active",
    scopes: ["chat:send", "chat:read"],
    projectAccess: "all",
    projectIds: [],
    unfiledTaskAccess: "all",
    unfiledDocAccess: "write",
    contextSharing: "shared",
    outboundEnabled: true,
    outboundPermissionPolicy: "inherit",
    outboundAllowBackground: false,
    outboundWakeupOnComplete: true,
    outboundDefaultCwd: "/tmp/repo",
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    revokedAt: null,
  };
  const alpha: CollaboratorView = {
    ...base,
    id: "col_alpha",
    name: "AlphaBot",
    conversationId: "conv_collab_alpha",
    principalId: "collab_alpha",
    actantId: "act_collab_alpha",
    outboundDriver: "custom",
  };
  const beta: CollaboratorView = {
    ...base,
    id: "col_beta",
    name: "BetaBot",
    conversationId: "conv_collab_beta",
    principalId: "collab_beta",
    actantId: "act_collab_beta",
    outboundDriver: "custom",
  };
  const codex: CollaboratorView = {
    ...base,
    id: "col_codex",
    name: "Codex",
    conversationId: "conv_collab_codex",
    principalId: "collab_codex",
    actantId: "act_collab_codex",
    outboundDriver: "codex",
  };

  const candidates = buildMentionCandidates({
    agentName: "Morphz",
    currentCollaborator: alpha,
    collaborators: [alpha, beta, codex],
  });
  const defaultTarget = candidates.find((c) => c.id === alpha.id)!;

  // Direct send with no @ goes to current custom partner
  const direct = parseMentionRouting("请检查这个方案", candidates, defaultTarget);
  assert.equal(direct.explicitMention, false);
  assert.deepEqual(
    direct.targets.map((t) => t.id),
    ["col_alpha"],
  );

  // Explicit @BetaBot routes solely to BetaBot
  const mentionBeta = parseMentionRouting("@BetaBot 帮我复核", candidates, defaultTarget);
  assert.equal(mentionBeta.explicitMention, true);
  assert.deepEqual(
    mentionBeta.targets.map((t) => t.id),
    ["col_beta"],
  );

  // Coexistence: @Morphz @BetaBot @Codex routes to all three
  const mentionMulti = parseMentionRouting(
    "@Morphz @BetaBot @Codex 一起讨论",
    candidates,
    defaultTarget,
  );
  assert.deepEqual(
    mentionMulti.targets.map((t) => t.id),
    ["morphz", "col_beta", "col_codex"],
  );
  assert.equal(
    buildExternalPrompt("@BetaBot 帮我复核", candidates),
    "帮我复核",
  );
  assert.ok(collaboratorDriverLabel("custom").length > 0);
  // Generic custom driver label is NOT added as an alias
  const alphaCandidate = candidates.find((c) => c.id === "col_alpha")!;
  assert.deepEqual(alphaCandidate.aliases, ["AlphaBot"]);
});
