import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { PlatformStore, type CollaboratorRow } from "../packages/platform/src/store.js";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import {
  CollaboratorInvoker,
  listCodexLocalSessions,
  type SpawnProcessFn,
} from "../packages/application/src/collaborator-invoker.js";

class MockChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  killSignal: string | null = null;
  stdinText = "";

  constructor() {
    super();
    const chunks: Buffer[] = [];
    this.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    this.stdin.on("end", () => {
      this.stdinText = Buffer.concat(chunks).toString("utf8");
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignal = typeof signal === "string" ? signal : String(signal ?? "SIGTERM");
    this.stdout.end();
    this.stderr.end();
    this.emit("close", 143);
    return true;
  }
}

async function createPlatformHarness() {
  const dir = mkdtempSync(join(tmpdir(), "morphz-invoker-"));
  const dbPath = join(dir, "platform.sqlite");
  const store = await PlatformStore.sqlite(dbPath, {
    resolveActor: async () => ({
      tenantId: "tenant-a",
      principalId: localAccess.principalId,
      actantId: localAccess.actantId,
      kind: "human" as const,
      runtimeInputId: null,
    }),
    resolveActant: async () => ({
      principalId: localAccess.principalId,
      kind: "human" as const,
    }),
    resolveProjectAgent: async () => morphzAgentAccess,
    verifyApplicationObject: async () => true,
  });
  await store.provisionTenant("tenant-a");
  await store.ensurePersonalSpaces({ credential: "owner" });
  return {
    dir,
    store,
    cleanup: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function createPartner(
  store: PlatformStore,
  name: string,
  outboundDriver: CollaboratorRow["outbound_driver"],
) {
  const res = await store.createCollaborator(
    { credential: "owner" },
    {
      name,
      kind: "agent",
      outboundDriver,
    },
  );
  return res.collaborator;
}

test("CollaboratorInvoker translates fresh & resume invocations across codex, claude-code, agy, gemini-cli, and cursor-cli", async () => {
  const { dir, store, cleanup } = await createPlatformHarness();
  try {
    const repoDir = join(dir, "repo");
    const extraDir = join(dir, "extra");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(extraDir, { recursive: true });

    const launched: Array<{
      command: string;
      args: string[];
      cwd: string;
      child: MockChildProcess;
    }> = [];

    const spawnImpl: SpawnProcessFn = (command, args, opts) => {
      const child = new MockChildProcess();
      launched.push({ command, args, cwd: opts.cwd, child });
      return child as unknown as ChildProcess;
    };

    const invoker = new CollaboratorInvoker({
      platform: store,
      binaryResolver: (bin) => `/mock/bin/${bin}`,
      spawnImpl,
      tempDir: dir,
    });

    // 1. Codex fresh + resume JSONL
    const codexCollab = await createPartner(store, "Codex", "codex");
    const codexFreshPromise = invoker.startInvocation(
      { credential: "owner" },
      codexCollab,
      {
        prompt: "检查锁表逻辑",
        cwd: repoDir,
        extraDirs: [extraDir],
        permissionMode: "readonly",
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(launched.length, 1);
    assert.equal(launched[0]!.command, "/mock/bin/codex");
    assert.deepEqual(launched[0]!.args, [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-C",
      repoDir,
      "-s",
      "read-only",
      "--add-dir",
      extraDir,
      "-",
    ]);
    launched[0]!.child.stdout.write(
      `${JSON.stringify({ type: "thread.started", thread_id: "019c-codex-thread" })}\n`,
    );
    launched[0]!.child.stdout.write(
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已定位锁等待原因。" } })}\n`,
    );
    launched[0]!.child.stdout.end();
    launched[0]!.child.emit("close", 0);
    const codexFresh = await codexFreshPromise;
    assert.equal(codexFresh.status, "completed");
    assert.equal(codexFresh.externalSessionId, "019c-codex-thread");
    assert.equal(codexFresh.outputText, "已定位锁等待原因。");
    assert.equal(launched[0]!.child.stdinText, "检查锁表逻辑");

    const codexResumePromise = invoker.startInvocation(
      { credential: "owner" },
      codexCollab,
      {
        prompt: "继续修复",
        cwd: repoDir,
        permissionMode: "workspace-write",
        resumeSessionId: "019c-codex-thread",
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(launched[1]!.args, [
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      "019c-codex-thread",
      "-",
    ]);
    launched[1]!.child.stdout.write(
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已提交补丁。" } })}\n`,
    );
    launched[1]!.child.stdout.end();
    launched[1]!.child.emit("close", 0);
    const codexResumed = await codexResumePromise;
    assert.equal(codexResumed.status, "completed");
    assert.equal(codexResumed.resumedSessionId, "019c-codex-thread");

    // 2. Claude Code stream-json + resume
    const claudeCollab = await createPartner(store, "Claude Code", "claude-code");
    const claudePromise = invoker.startInvocation(
      { credential: "owner" },
      claudeCollab,
      {
        prompt: "写单测",
        cwd: repoDir,
        permissionMode: "workspace-write",
        resumeSessionId: "cl_prev_1",
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(launched[2]!.command, "/mock/bin/claude");
    assert.deepEqual(launched[2]!.args, [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
      "--resume",
      "cl_prev_1",
    ]);
    launched[2]!.child.stdout.write(
      `${JSON.stringify({ type: "system", session_id: "cl_next_2" })}\n`,
    );
    launched[2]!.child.stdout.write(
      `${JSON.stringify({ type: "result", result: "单测已补充完成。", session_id: "cl_next_2" })}\n`,
    );
    launched[2]!.child.stdout.end();
    launched[2]!.child.emit("close", 0);
    const claudeResult = await claudePromise;
    assert.equal(claudeResult.status, "completed");
    assert.equal(claudeResult.externalSessionId, "cl_next_2");
    assert.equal(claudeResult.outputText, "单测已补充完成。");

    // 3. Antigravity agy: args, temp log session extraction & cleanup
    const agyCollab = await createPartner(store, "Antigravity", "agy");
    const agyPromise = invoker.startInvocation(
      { credential: "owner" },
      agyCollab,
      {
        prompt: "审查架构图",
        cwd: repoDir,
        extraDirs: [extraDir],
        permissionMode: "readonly",
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    const agyLaunch = launched[3]!;
    assert.equal(agyLaunch.command, "/mock/bin/agy");
    assert.equal(agyLaunch.args.includes("--mode"), true);
    assert.equal(agyLaunch.args.includes("plan"), true);
    assert.equal(agyLaunch.args.includes("--sandbox"), true);
    assert.equal(agyLaunch.args.includes("--add-dir"), true);
    const logFlagIdx = agyLaunch.args.indexOf("--log-file");
    assert.ok(logFlagIdx >= 0);
    const tempLogPath = agyLaunch.args[logFlagIdx + 1]!;
    writeFileSync(
      tempLogPath,
      "2026-12-15 INFO conversation_id=12345678-1234-4321-abcd-1234567890ab started\n",
    );
    agyLaunch.child.stdout.write("架构审查建议如下：1. 隔离持久化契约。\n");
    agyLaunch.child.stdout.end();
    agyLaunch.child.emit("close", 0);
    const agyResult = await agyPromise;
    assert.equal(agyResult.status, "completed");
    assert.equal(
      agyResult.externalSessionId,
      "12345678-1234-4321-abcd-1234567890ab",
    );
    assert.match(agyResult.outputText ?? "", /隔离持久化契约/);
    assert.equal(existsSync(tempLogPath), false);

    // 4. Gemini CLI & Cursor CLI
    const geminiCollab = await createPartner(store, "Gemini CLI", "gemini-cli");
    const geminiPromise = invoker.startInvocation(
      { credential: "owner" },
      geminiCollab,
      { prompt: "总结改动", cwd: repoDir, permissionMode: "readonly" },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(launched[4]!.command, "/mock/bin/gemini");
    launched[4]!.child.stdout.write(
      `${JSON.stringify({ type: "result", response: "摘要输出", session_id: "gem_1" })}\n`,
    );
    launched[4]!.child.stdout.end();
    launched[4]!.child.emit("close", 0);
    const geminiResult = await geminiPromise;
    assert.equal(geminiResult.externalSessionId, "gem_1");
    assert.equal(geminiResult.outputText, "摘要输出");

    const cursorCollab = await createPartner(store, "Cursor", "cursor-cli");
    const cursorPromise = invoker.startInvocation(
      { credential: "owner" },
      cursorCollab,
      { prompt: "检查类型", cwd: repoDir, permissionMode: "workspace-write" },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(launched[5]!.command, "/mock/bin/cursor-agent");
    launched[5]!.child.stdout.write(
      `${JSON.stringify({ type: "result", result: "类型通过", session_id: "cur_1" })}\n`,
    );
    launched[5]!.child.stdout.end();
    launched[5]!.child.emit("close", 0);
    const cursorResult = await cursorPromise;
    assert.equal(cursorResult.externalSessionId, "cur_1");
    assert.equal(cursorResult.outputText, "类型通过");
  } finally {
    await cleanup();
  }
});

test("CollaboratorInvoker supports running snapshot on timeout, subsequent wait completion, and cancellation", async () => {
  const { dir, store, cleanup } = await createPlatformHarness();
  try {
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const children: MockChildProcess[] = [];

    const invoker = new CollaboratorInvoker({
      platform: store,
      binaryResolver: () => "/mock/bin/codex",
      spawnImpl: () => {
        const c = new MockChildProcess();
        children.push(c);
        return c as unknown as ChildProcess;
      },
      tempDir: dir,
    });

    const collab = await createPartner(store, "Codex", "codex");

    // 1. Wait timeout then resume waiting to completion
    const firstSnapshot = await invoker.startInvocation(
      { credential: "owner" },
      collab,
      {
        prompt: "跑完整套基准",
        cwd: repoDir,
        permissionMode: "workspace-write",
        waitSeconds: 1,
      },
    );
    assert.equal(firstSnapshot.status, "running");

    const child = children[0]!;
    const secondWait = invoker.waitInvocation(
      { credential: "owner" },
      firstSnapshot.id,
      5,
    );
    await new Promise((r) => setTimeout(r, 30));
    child.stdout.write(
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "基准测试完成" } })}\n`,
    );
    child.stdout.end();
    child.emit("close", 0);

    const finished = await secondWait;
    assert.equal(finished.status, "completed");
    assert.equal(finished.outputText, "基准测试完成");

    // 2. Cancellation
    const runningForCancel = await invoker.startInvocation(
      { credential: "owner" },
      collab,
      {
        prompt: "无限任务",
        cwd: repoDir,
        permissionMode: "readonly",
        waitSeconds: 1,
      },
    );
    assert.equal(runningForCancel.status, "running");
    const cancelled = await invoker.cancelInvocation(
      { credential: "owner" },
      runningForCancel.id,
    );
    assert.equal(cancelled.status, "cancelled");
    assert.equal(children[1]!.killed, true);
  } finally {
    await cleanup();
  }
});

test("CollaboratorInvoker upgrades agyDriver with stream-json and manages UI bridge lifecycle cleanly", async () => {
  const { dir, store, cleanup } = await createPlatformHarness();
  try {
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const launched: Array<{ args: string[]; child: MockChildProcess }> = [];

    const invoker = new CollaboratorInvoker({
      platform: store,
      binaryResolver: (bin) => `/mock/bin/${bin}`,
      supportsAgyStreamJson: () => true,
      spawnImpl: (_cmd, args) => {
        const child = new MockChildProcess();
        launched.push({ args, child });
        return child as unknown as ChildProcess;
      },
      tempDir: dir,
    });

    const agyCollab = await createPartner(store, "Antigravity", "agy");

    // 1. Offline bridge falls back to stream-json CLI and parses NDJSON events
    const cliPromise = invoker.startInvocation({ credential: "owner" }, agyCollab, {
      prompt: "梳理重构清单",
      cwd: repoDir,
      permissionMode: "workspace-write",
    });
    await new Promise((r) => setTimeout(r, 20));
    const cliLaunch = launched[0]!;
    assert.equal(cliLaunch.args.includes("--output-format"), true);
    assert.equal(cliLaunch.args.includes("stream-json"), true);
    cliLaunch.child.stdout.write(
      `${JSON.stringify({ type: "init", conversation_id: "agy-ndjson-1" })}\n`,
    );
    cliLaunch.child.stdout.write(
      `${JSON.stringify({ type: "step_update", tool_name: "read_file" })}\n`,
    );
    cliLaunch.child.stdout.write(
      `${JSON.stringify({ type: "result", result: "重构清单已生成。", conversation_id: "agy-ndjson-1" })}\n`,
    );
    cliLaunch.child.stdout.end();
    cliLaunch.child.emit("close", 0);
    const cliResult = await cliPromise;
    assert.equal(cliResult.status, "completed");
    assert.equal(cliResult.externalSessionId, "agy-ndjson-1");
    assert.equal(cliResult.outputText, "重构清单已生成。");

    // 2. Active bridge poll wakes on startDirectInvocation, dispatches once, and preserves cancellation
    const agyTokenRes = await store.createApiToken(
      { credential: "owner" },
      { collaboratorId: agyCollab.collaborator_id, name: "bridge" },
    );
    const agyActor = await store.authenticateApiToken(
      "tenant-a",
      agyTokenRes.plaintext,
    );
    assert.ok(agyActor?.collaborator);
    const agyCredential = {
      credential: "collaborator" as const,
      tokenId: agyActor.tokenId,
      collaborator: agyActor.collaborator,
    };

    // Start long-poll BEFORE direct invocation
    const pollWaitPromise = invoker.pollBridge(agyCredential, {
      driver: "agy",
      waitSeconds: 5,
    });
    await new Promise((r) => setTimeout(r, 20));

    const directInv = await invoker.startDirectInvocation(
      { credential: "owner" },
      {
        collaboratorId: agyCollab.collaborator_id,
        prompt: "直接发送到桌面端",
        permissionMode: "readonly",
        allowedRoots: [repoDir],
      },
    );
    assert.equal(directInv.status, "running");
    assert.equal(directInv.initiatedByInputId, null);

    const woken = await pollWaitPromise;
    assert.deepEqual(
      woken.map((item) => item.id),
      [directInv.id],
    );

    // Concurrent/second poll will not duplicate-dispatch
    const duplicate = await invoker.pollBridge(agyCredential, {
      driver: "agy",
      waitSeconds: 0,
    });
    assert.deepEqual(duplicate, []);

    // Cancellation from Morphz wins over late bridge report
    const cancelled = await invoker.cancelInvocation(
      { credential: "owner" },
      directInv.id,
    );
    assert.equal(cancelled.status, "cancelled");
    const lateReport = await invoker.reportBridgeInvocation(
      agyCredential,
      directInv.id,
      { status: "completed", outputText: "晚到结果" },
    );
    assert.equal(lateReport.status, "cancelled");
  } finally {
    await cleanup();
  }
});

test("Stopping bridge polling leaves dispatched reports live and stops further claims", async () => {
  const { dir, store, cleanup } = await createPlatformHarness();
  const invoker = new CollaboratorInvoker({
    platform: store,
    binaryResolver: () => null,
  });
  const owner = { credential: "owner" as const };
  const poll = () => invoker.pollBridge(owner, { driver: "agy", waitSeconds: 0 });
  try {
    const partner = await createPartner(store, "Test bridge", "agy");
    await poll();
    const start = (prompt: string) =>
      invoker.startInvocation(owner, partner, {
        prompt,
        cwd: dir,
        permissionMode: "readonly",
        waitSeconds: 0,
      });
    const first = await start("first");
    assert.deepEqual((await poll()).map((row) => row.id), [first.id]);
    const waiting = invoker.waitInvocation(owner, first.id, 5);
    const pending = await start("second");

    invoker.stopBridgePolling();
    assert.deepEqual(await poll(), []);
    await invoker.reportBridgeInvocation(owner, first.id, {
      status: "completed",
      outputText: "done",
    });
    const result = await waiting;
    assert.equal(result.status, "completed");
    assert.equal(result.outputText, "done");
    await invoker.cancelInvocation(owner, pending.id);
  } finally {
    invoker.dispose();
    await cleanup();
  }
});

test("CollaboratorInvoker lists real Codex SQLite threads (filtering subagents/archived), falls back to session_index.jsonl, and merges bridge sessions cleanly", async () => {
  const { store, dir, cleanup } = await createPlatformHarness();
  try {
    const codexHome = join(dir, "codex-home");
    const repoDir = join(dir, "repo");
    const repoOther = join(dir, "other-repo");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(repoOther, { recursive: true });

    // Create temporary Codex state_5.sqlite fixture
    const db = new DatabaseSync(join(codexHome, "state_5.sqlite"));
    try {
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          name TEXT,
          cwd TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          agent_role TEXT,
          source TEXT
        );
      `);
      db.prepare(
        "INSERT INTO threads (id, title, name, cwd, updated_at, archived, agent_role, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("codex-thread-other", "桌面重做标题", "桌面", repoOther, 1797561500, 0, null, "cli");
      db.prepare(
        "INSERT INTO threads (id, title, name, cwd, updated_at, archived, agent_role, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("codex-thread-repo", "长描述原标题", "商业化", repoDir, 1797561000, 0, null, "vscode");
      db.prepare(
        "INSERT INTO threads (id, title, name, cwd, updated_at, archived, agent_role, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("codex-subagent", "guardian", null, repoDir, 1797569999, 0, "guardian", '{"subagent":{"other":"guardian"}}');
      db.prepare(
        "INSERT INTO threads (id, title, name, cwd, updated_at, archived, agent_role, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("codex-archived", "已归档", "旧会话", repoDir, 1797569999, 1, null, "cli");
    } finally {
      db.close();
    }

    const rawLocal = listCodexLocalSessions({ codexHome, limit: 10 });
    assert.deepEqual(
      rawLocal.map((s) => `${s.id}:${s.title}`),
      ["codex-thread-other:桌面", "codex-thread-repo:商业化"],
    );

    const invoker = new CollaboratorInvoker({
      platform: store,
      env: { ...process.env, CODEX_HOME: codexHome },
      binaryResolver: () => "/usr/local/bin/codex",
      spawnImpl: (() => new MockChildProcess()) as unknown as SpawnProcessFn,
    });

    const createdCodex = await store.createCollaborator(
      { credential: "owner" },
      {
        name: "Codex",
        kind: "agent",
        outboundDriver: "codex",
        outboundDefaultCwd: repoDir,
      },
    );
    const createdAgy = await store.createCollaborator(
      { credential: "owner" },
      {
        name: "Antigravity",
        kind: "agent",
        outboundDriver: "agy",
        outboundDefaultCwd: repoDir,
      },
    );

    // Matching cwd is prioritized first while preserving cross-directory/worktree threads
    const codexSessions = await invoker.listExternalSessions(
      { credential: "owner" },
      createdCodex.collaborator.collaborator_id,
      { cwd: repoDir, codexHome },
    );
    assert.equal(codexSessions.length, 2);
    assert.equal(codexSessions[0]?.id, "codex-thread-repo");
    assert.equal(codexSessions[0]?.title, "商业化");
    assert.equal(codexSessions[1]?.id, "codex-thread-other");

    // Fallback to session_index.jsonl when state_5.sqlite is absent
    const fallbackHome = join(dir, "codex-fallback");
    mkdirSync(fallbackHome, { recursive: true });
    writeFileSync(
      join(fallbackHome, "session_index.jsonl"),
      [
        JSON.stringify({ id: "idx-1", thread_name: "早先会话", updated_at: "2026-12-17T01:00:00.000Z" }),
        JSON.stringify({ id: "idx-2", thread_name: "最近索引", updated_at: "2026-12-18T02:00:00.000Z" }),
      ].join("\n") + "\n",
    );
    const fallbackSessions = listCodexLocalSessions({ codexHome: fallbackHome, limit: 10 });
    assert.deepEqual(
      fallbackSessions.map((s) => `${s.id}:${s.title}`),
      ["idx-2:最近索引", "idx-1:早先会话"],
    );

    // Antigravity bridge session reporting + listExternalSessions
    const agyTokenRes = await store.createApiToken(
      { credential: "owner" },
      { collaboratorId: createdAgy.collaborator.collaborator_id, name: "bridge-sessions" },
    );
    const agyAuth = await store.authenticateApiToken("tenant-a", agyTokenRes.plaintext);
    assert.ok(agyAuth?.collaborator);
    const agyCredential = {
      credential: "collaborator" as const,
      tokenId: agyAuth.tokenId,
      collaborator: agyAuth.collaborator,
    };

    const reported = await invoker.reportBridgeSessions(agyCredential, {
      driver: "agy",
      sessions: [
        { id: "agy-conv-1", title: "桌面", projectId: "p-1", updatedAt: "2026-12-18T02:30:00.000Z" },
        { id: "agy-conv-2", title: "商业", projectId: "p-1", updatedAt: "2026-12-18T01:30:00.000Z" },
      ],
    });
    assert.deepEqual(reported, { ok: true, count: 2 });

    const agySessions = await invoker.listExternalSessions(
      { credential: "owner" },
      createdAgy.collaborator.collaborator_id,
    );
    assert.deepEqual(
      agySessions.map((s) => `${s.id}:${s.title}:${s.source}`),
      ["agy-conv-1:桌面:bridge", "agy-conv-2:商业:bridge"],
    );
    invoker.dispose();
  } finally {
    await cleanup();
  }
});

test("startDirectInvocation supports room-scoped cross-collaborator invocations (CLI & Bridge) and indexed listing by conversationId", async () => {
  const { dir, store, cleanup } = await createPlatformHarness();
  try {
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });

    const agyCollab = await createPartner(store, "Antigravity", "agy");
    const codexCollab = await createPartner(store, "Codex", "codex");

    const launched: Array<{ child: MockChildProcess }> = [];
    const invoker = new CollaboratorInvoker({
      platform: store,
      binaryResolver: () => "/usr/local/bin/codex",
      spawnImpl: (() => {
        const child = new MockChildProcess();
        launched.push({ child });
        return child as unknown as ChildProcess;
      }) as unknown as SpawnProcessFn,
    });

    // 1. Register online Antigravity bridge so bridge branch is exercised
    const agyTokenRes = await store.createApiToken(
      { credential: "owner" },
      { collaboratorId: agyCollab.collaborator_id, name: "agy-bridge" },
    );
    const agyAuth = await store.authenticateApiToken("tenant-a", agyTokenRes.plaintext);
    assert.ok(agyAuth?.collaborator);
    const agyCredential = {
      credential: "collaborator" as const,
      tokenId: agyAuth.tokenId,
      collaborator: agyAuth.collaborator,
    };
    const bridgePoll = invoker.pollBridge(agyCredential, {
      driver: "agy",
      waitSeconds: 0,
    });
    await bridgePoll;

    // Bridge invocation in Antigravity's own room
    const agyInv = await invoker.startDirectInvocation(
      { credential: "owner" },
      {
        collaboratorId: agyCollab.collaborator_id,
        conversationId: agyCollab.conversation_id,
        prompt: "先看下 UI 架构",
        workingDirectory: repoDir,
        permissionMode: "readonly",
        allowedRoots: [repoDir],
      },
    );
    assert.equal(agyInv.conversationId, agyCollab.conversation_id);

    // 2. CLI cross-invocation: invoke Codex INSIDE Antigravity's room!
    const codexInv = await invoker.startDirectInvocation(
      { credential: "owner" },
      {
        collaboratorId: codexCollab.collaborator_id,
        conversationId: agyCollab.conversation_id,
        prompt: "帮 Antigravity 一起审下这段代码",
        workingDirectory: repoDir,
        permissionMode: "workspace-write",
        allowedRoots: [repoDir],
      },
    );
    assert.equal(codexInv.conversationId, agyCollab.conversation_id);
    assert.equal(launched.length, 1);
    launched[0]!.child.emit("close", 0);
    await new Promise((r) => setTimeout(r, 20));

    // 3. Reject unknown or unauthorized conversationId
    await assert.rejects(
      () =>
        invoker.startDirectInvocation(
          { credential: "owner" },
          {
            collaboratorId: codexCollab.collaborator_id,
            conversationId: "conv_nonexistent_room",
            prompt: "should fail",
            workingDirectory: repoDir,
            permissionMode: "readonly",
            allowedRoots: [repoDir],
          },
        ),
      /目标协作对话不存在或无权写入/,
    );

    // 4. Listing by conversationId (without collaboratorId) returns both A and B invocations
    const roomRows = await store.listCollaboratorInvocations(
      { credential: "owner" },
      { conversationId: agyCollab.conversation_id, limit: 20 },
    );
    assert.deepEqual(
      roomRows.map((r) => `${r.collaborator_id}:${r.conversation_id}`).sort(),
      [
        `${agyCollab.collaborator_id}:${agyCollab.conversation_id}`,
        `${codexCollab.collaborator_id}:${agyCollab.conversation_id}`,
      ].sort(),
    );

    // 5. Verify SQLite EXPLAIN QUERY PLAN uses collaborator_invocations_by_conversation index
    const db = new DatabaseSync(join(dir, "platform.sqlite"), { readOnly: true });
    try {
      const planRows = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM collaborator_invocations WHERE tenant_id=? AND owner_principal_id=? AND conversation_id=? ORDER BY created_at DESC, invocation_id DESC LIMIT ?",
        )
        .all("tenant-a", localAccess.principalId, agyCollab.conversation_id, 20) as Array<{
        detail: string;
      }>;
      const planText = planRows.map((r) => r.detail).join(" | ");
      assert.match(planText, /collaborator_invocations_by_conversation/);
    } finally {
      db.close();
    }

    await invoker.cancelInvocation({ credential: "owner" }, agyInv.id);
    invoker.dispose();
  } finally {
    await cleanup();
  }
});

test("CollaboratorInvoker handles stdin EPIPE errors without crashing and escalates SIGTERM to SIGKILL when process has not exited", async () => {
  const { dir, store, cleanup } = await createPlatformHarness();
  try {
    const repoDir = join(dir, "repo-kill");
    mkdirSync(repoDir, { recursive: true });
    const codexCollab = await createPartner(store, "Codex Stubborn", "codex");

    const signals: string[] = [];
    class StubbornChildProcess extends EventEmitter {
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
      killed = false;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      kill(signal?: NodeJS.Signals | number): boolean {
        const sig = typeof signal === "string" ? signal : String(signal ?? "SIGTERM");
        signals.push(sig);
        this.killed = true;
        if (sig === "SIGKILL") {
          this.signalCode = "SIGKILL";
          this.stdout.end();
          this.stderr.end();
          this.emit("close", null);
        }
        return true;
      }
    }

    let child: StubbornChildProcess | undefined;
    const invoker = new CollaboratorInvoker({
      platform: store,
      binaryResolver: () => "/mock/bin/codex",
      spawnImpl: (() => {
        child = new StubbornChildProcess();
        return child as unknown as ChildProcess;
      }) as unknown as SpawnProcessFn,
      tempDir: dir,
    });

    const inv = await invoker.startDirectInvocation(
      { credential: "owner" },
      {
        collaboratorId: codexCollab.collaborator_id,
        prompt: "hello",
        workingDirectory: repoDir,
        permissionMode: "readonly",
        allowedRoots: [repoDir],
      },
    );
    assert.ok(child);
    // Must not throw unhandled 'error' event on stdin EPIPE
    assert.equal(child.stdin.listenerCount("error") > 0, true);
    child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    await invoker.cancelInvocation({ credential: "owner" }, inv.id);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    invoker.dispose();
  } finally {
    await cleanup();
  }
});

test("CollaboratorInvoker supersedes older bridge instances and blocks legacy unidentified polls", async () => {
  const { dir, store, cleanup } = await createPlatformHarness();
  const invoker = new CollaboratorInvoker({
    platform: store,
    binaryResolver: () => null,
  });
  const owner = { credential: "owner" as const };
  try {
    const partner = await createPartner(store, "Antigravity lease test", "agy");
    const tokenRes = await store.createApiToken(
      owner,
      { collaboratorId: partner.collaborator_id, name: "bridge-lease" },
    );
    const actorInfo = await store.authenticateApiToken(
      "tenant-a",
      tokenRes.plaintext,
    );
    assert.ok(actorInfo?.collaborator);
    const agyActor = {
      credential: "collaborator" as const,
      tokenId: actorInfo.tokenId,
      collaborator: actorInfo.collaborator,
    };

    // Older bridge starts a long-poll
    const oldPollPromise = invoker.pollBridgeResult(agyActor, {
      driver: "agy",
      waitSeconds: 5,
      instanceId: "bridge-old",
      startedAtMs: 1_000,
    });
    await new Promise((r) => setTimeout(r, 20));

    // Newer bridge registers and immediately supersedes the waiting old bridge
    const newPoll = await invoker.pollBridgeResult(agyActor, {
      driver: "agy",
      waitSeconds: 0,
      instanceId: "bridge-new",
      startedAtMs: 2_000,
    });
    assert.equal(newPoll.superseded, false);
    assert.deepEqual(newPoll.invocations, []);

    const oldPollAfterTakeover = await oldPollPromise;
    assert.equal(oldPollAfterTakeover.superseded, true);
    assert.deepEqual(oldPollAfterTakeover.invocations, []);

    // Older instance and unidentified legacy client are rejected and cannot overwrite sessions
    const newSessions = await invoker.reportBridgeSessions(
      agyActor,
      {
        driver: "agy",
        sessions: [{ id: "conv-new", title: "Live Session" }],
      },
      { instanceId: "bridge-new", startedAtMs: 2_000 },
    );
    assert.equal(newSessions.count, 1);

    const oldSessions = await invoker.reportBridgeSessions(
      agyActor,
      {
        driver: "agy",
        sessions: [{ id: "conv-old", title: "Stale Session" }],
      },
      { instanceId: "bridge-old", startedAtMs: 1_000 },
    );
    assert.equal(oldSessions.count, 0);

    const listed = await invoker.listExternalSessions(
      owner,
      partner.collaborator_id,
    );
    assert.deepEqual(
      listed.map((s) => s.id),
      ["conv-new"],
    );

    const inv = await invoker.startInvocation(owner, partner, {
      prompt: "ping active bridge",
      cwd: dir,
      permissionMode: "readonly",
      waitSeconds: 0,
    });

    const oldSteal = await invoker.pollBridgeResult(agyActor, {
      driver: "agy",
      waitSeconds: 0,
      instanceId: "bridge-old",
      startedAtMs: 1_000,
    });
    assert.equal(oldSteal.superseded, true);
    assert.deepEqual(oldSteal.invocations, []);

    const unidentifiedSteal = await invoker.pollBridgeResult(agyActor, {
      driver: "agy",
      waitSeconds: 0,
    });
    assert.equal(unidentifiedSteal.superseded, true);
    assert.deepEqual(unidentifiedSteal.invocations, []);

    const newClaim = await invoker.pollBridgeResult(agyActor, {
      driver: "agy",
      waitSeconds: 0,
      instanceId: "bridge-new",
      startedAtMs: 2_000,
    });
    assert.equal(newClaim.superseded, false);
    assert.deepEqual(
      newClaim.invocations.map((i) => i.id),
      [inv.id],
    );

    await invoker.cancelInvocation(owner, inv.id);
    invoker.dispose();
  } finally {
    await cleanup();
  }
});
