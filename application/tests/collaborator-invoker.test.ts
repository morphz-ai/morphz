import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { PlatformStore, type CollaboratorRow } from "../packages/platform/src/store.js";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import {
  CollaboratorInvoker,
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
