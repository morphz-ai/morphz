import assert from "node:assert/strict";
import test from "node:test";
import {
  ExecutionControls,
  approvalFingerprint,
} from "../packages/application/src/execution.js";
import {
  approvalSchema,
  computerApproval,
  executionControlSchema,
  reusableApprovalScopes,
} from "../packages/core/src/execution.js";

const scope = { projectId: "p", artifactId: null, threadId: "t" };
const binding = {
  sessionId: "s",
  contextId: "c",
  rootId: "r",
  threadId: "t",
  principalId: "human",
};
function approval() {
  return approvalSchema.parse({
    status: "pending_human" as const,
    requested_at: "2026-10-26T00:00:00Z",
    request: {
      approval_id: "a",
      session_id: "s",
      context_id: "c",
      thread_id: "t",
      root_turn_id: "r",
      justification: "TEST bounded access",
      action: {},
      requested: { network: true },
      lease_offer: {
        principal_id: "human",
        agent_id: "agent",
        session_id: "s",
        thread_id: "t",
        scope: "objective",
        scope_id: "goal",
        target_id: "local",
        capability: "shell",
        capabilities: ["network"],
        requested: { network: true },
        policy_digest: "digest",
        duration_secs: 8 * 60 * 60,
      },
    },
  });
}

function computer(verb = "click") {
  const row = approval();
  const window = "24-72-16999999-000321";
  const operation = verb + ":" + window;
  row.request.justification = "点击 · 微信 — 检查联系人。";
  row.request.action = {
    kind: "tool_operation",
    tool: "computer_use",
    operation,
    target: null,
  };
  row.request.requested = {};
  Object.assign(row.request.lease_offer!, {
    scope: "thread",
    scope_id: "t",
    capability: "computer_use:" + operation,
    capabilities: [
      verb === "observe"
        ? "computer_use:observe:" + window
        : "computer_use:app_interaction:72-16999999-000321",
    ],
    requested: {
      network: false,
      read_roots: [],
      write_roots: [],
      secret_env: [],
    },
  });
  return row;
}

test("computer authority requires the exact offer and receipt; one-time, observe and application grants stay distinct", async () => {
  for (const verb of [
    "observe",
    "observe_control",
    "focus",
    "click",
    "double_click",
    "right_click",
    "hover",
    "scroll",
    "horizontal_scroll",
    "press",
    "show_menu",
    "set_scroll",
  ]) {
    const row = computer(verb);
    const interaction = verb !== "observe";
    assert.equal(
      computerApproval(row),
      interaction ? "app_interaction" : "observe",
    );
    assert.deepEqual(reusableApprovalScopes(row), ["thread", "principal"]);
    const writes: unknown[] = [];
    let receipt = "thread";
    const controls = new ExecutionControls(
      async (path, method, body) => {
        assert.equal(path, "/api/admin/approvals/a");
        if (!method) return row;
        writes.push(body);
        return { accepted: true, approval_id: "a", scope: receipt };
      },
      () => binding,
    );
    const key = { approvalId: "a", fingerprint: approvalFingerprint(row) };
    const command = executionControlSchema.parse({
      scope,
      action: { type: "allow-thread", ...key, appInteraction: interaction },
    });
    await assert.rejects(
      controls.control({ scope, action: { type: "allow-session", ...key } }),
    );
    await assert.rejects(
      controls.control({
        scope,
        action: { type: "allow-thread", ...key, appInteraction: !interaction },
      }),
    );
    assert.equal(writes.length, 0);
    await controls.control({ scope, action: { type: "allow-once", ...key } });
    await controls.control(command);
    assert.deepEqual(writes, [
      { decision: "allow_once", rationale: "用户通过 Morphz 明确决定此次操作" },
      {
        decision: "allow_thread",
        ...(interaction ? { app_interaction: true } : {}),
        rationale: "用户通过 Morphz 明确决定此次操作",
      },
    ]);
    receipt = "session";
    await assert.rejects(controls.control(command), /回执/);
  }
});

test("an unknown app permits a single decision only, even when a reason resembles a cached app label", async () => {
  for (const justification of [
    "点击 — 理由 · 微信",
    "点击 · 24-72-16999999-000321 — 处理消息",
    "点击 · 0123456789abcdef0123456789abcdef",
    "computer_use click:24-72-16999999-000321 — 点击 · 微信",
    "点击",
  ]) {
    const row = computer();
    row.request.justification = justification;
    assert.equal(computerApproval(row), undefined);
    assert.deepEqual(reusableApprovalScopes(row), []);
    const writes: unknown[] = [];
    const controls = new ExecutionControls(
      async (_path, method, body) => {
        if (!method) return row;
        writes.push(body);
        return { accepted: true, approval_id: "a" };
      },
      () => binding,
    );
    const key = { approvalId: "a", fingerprint: approvalFingerprint(row) };
    await assert.rejects(
      controls.control({
        scope,
        action: { type: "allow-thread", appInteraction: true, ...key },
      }),
    );
    await controls.control({ scope, action: { type: "allow-once", ...key } });
    assert.deepEqual(writes, [
      { decision: "allow_once", rationale: "用户通过 Morphz 明确决定此次操作" },
    ]);
  }
});

test("a changed app instance, different owner, broader capability or mismatched action cannot be approved as a thread lease", () => {
  for (const variant of [
    { scope_id: "other" },
    { scope: "session" },
    { thread_id: "other" },
    { session_id: "other" },
    { duration_secs: 0 },
    { target_id: "" },
    { capabilities: [] },
    { requested: { network: true } },
    { capabilities: ["computer_use:app_interaction:72-16999999-000322"] },
    {
      capabilities: [
        "computer_use:app_interaction:72-16999999-000321",
        "clipboard",
      ],
    },
  ]) {
    const row = computer();
    Object.assign(row.request.lease_offer!, variant);
    assert.deepEqual(reusableApprovalScopes(row), []);
  }
  for (const action of ["type", "key", "clipboard_write", "shortcut", "drag"]) {
    assert.deepEqual(reusableApprovalScopes(computer(action)), []);
  }
});

test("operator lists are human-only and an automatic or unclassified request cannot consume a human action", async () => {
  const row = approval();
  const command = {
    scope,
    action: {
      type: "allow-once" as const,
      approvalId: "a",
      fingerprint: approvalFingerprint(row),
    },
  };
  for (const status of ["pending_auto", "allowed", undefined]) {
    let writes = 0;
    const controls = new ExecutionControls(
      async (path, method) => {
        if (method) writes++;
        if (path.includes("?")) {
          assert.equal(
            new URL(path, "http://test").searchParams.get("human_only"),
            "true",
          );
          return { approvals: [{ ...row, status: "pending_auto" }, row] };
        }
        return { ...row, status };
      },
      () => binding,
    );
    assert.equal(await controls.pendingApprovalCount(scope), 1);
    if (status === "pending_auto")
      assert.deepEqual(await controls.approval(scope, "a"), {
        status: "resolved",
        approval: null,
      });
    await assert.rejects(controls.control(command), /审批已结束或内容已变化/);
    assert.equal(writes, 0);
  }
});

test("explicit Objective and Session approvals retain the complete boundary fingerprint and native scoped receipt", async () => {
  for (const type of ["allow-objective", "allow-session"] as const) {
    const current = approval();
    const writes: unknown[] = [];
    const controls = new ExecutionControls(
      async (path, method, body) => {
        if (!method) {
          assert.equal(path, "/api/admin/approvals/a");
          return current;
        }
        assert.equal(path, "/api/admin/approvals/a");
        writes.push(body);
        return {
          accepted: true,
          approval_id: "a",
          scope: type === "allow-objective" ? "objective" : "session",
        };
      },
      () => binding,
    );
    const result = await controls.control({
      scope,
      action: {
        type,
        approvalId: "a",
        fingerprint: approvalFingerprint(current),
      },
    });
    assert.equal(result.accepted, true);
    assert.deepEqual(
      (writes[0] as { decision: string }).decision,
      type.replace("-", "_"),
    );
    assert.equal(writes.length, 1);
  }
});

test("changed offer, disabled lifetime, wrong Human or absent reusable boundary reject before approval", async () => {
  for (const change of ["changed", "disabled", "owner", "absent"] as const) {
    const current = approval(),
      original = approvalFingerprint(current);
    if (change === "changed")
      current.request.lease_offer!.policy_digest = "changed";
    if (change === "disabled") current.request.lease_offer!.duration_secs = 0;
    if (change === "owner") current.request.lease_offer!.principal_id = "other";
    if (change === "absent") delete current.request.lease_offer;
    let writes = 0;
    const controls = new ExecutionControls(
      async (_path, method) => {
        if (method) writes++;
        return current;
      },
      () => binding,
    );
    await assert.rejects(
      controls.control({
        scope,
        action: {
          type: "allow-session",
          approvalId: "a",
          fingerprint:
            change === "changed" ? original : approvalFingerprint(current),
        },
      }),
    );
    assert.equal(writes, 0);
  }
});

test("waiting for the Human does not consume the offered lifetime or alter its fingerprint", async () => {
  let current = approval();
  current.requested_at = "2026-10-18T00:00:00Z";
  current.request.lease_offer!.scope = "thread";
  current.request.lease_offer!.objective_id = "original-goal";
  current = approvalSchema.parse(current);
  const fingerprint = approvalFingerprint(current);
  assert.deepEqual(reusableApprovalScopes(current), ["objective", "session", "principal"]);
  let reads = 0;
  let writes = 0;
  const controls = new ExecutionControls(
    async (path, method) => {
      if (!method) {
        reads++;
        assert.equal(
          path,
          "/api/admin/approvals/a",
          "deciding a known approval is an exact point read independent of the current page",
        );
        return current;
      }
      writes++;
      return { accepted: true, approval_id: "a", scope: "objective" };
    },
    () => binding,
  );
  assert.equal(
    (
      await controls.control({
        scope,
        action: { type: "allow-objective", approvalId: "a", fingerprint },
      })
    ).accepted,
    true,
  );
  assert.equal(
    reads,
    1,
    "the original Runtime offer already proves Objective supervision",
  );
  assert.equal(writes, 1);
  assert.equal(approvalFingerprint(current), fingerprint);
});

test("no offer cannot become Full Access; Thread or nearby goal does not prove Objective supervision", () => {
  const current = approval();
  current.request.lease_offer!.scope = "thread";
  assert.deepEqual(reusableApprovalScopes(current), ["session", "principal"]);
  for (const type of ["allow-all", "full-access", "allow-thread"])
    assert.equal(
      executionControlSchema.safeParse({
        scope,
        action: {
          type,
          approvalId: "a",
          fingerprint: approvalFingerprint(current),
        },
      }).success,
      false,
    );
});

test("reusable approval needs the exact scoped receipt, not accepted alone", async () => {
  const current = approval();
  const controls = new ExecutionControls(
    async (_path, method) => (method ? { accepted: true } : current),
    () => binding,
  );
  await assert.rejects(
    controls.control({
      scope,
      action: {
        type: "allow-session",
        approvalId: "a",
        fingerprint: approvalFingerprint(current),
      },
    }),
    /回执/,
  );
});

test("single-approval point read uses /api/admin/approvals/:id, maps 404 to resolved, enforces ownership and preserves errors", async () => {
  const current = approval();
  const calls: string[] = [];
  let mode: "pending" | "resolved" | "error" | "foreign-session" | "foreign-thread" = "pending";
  const controls = new ExecutionControls(
    async (path) => {
      calls.push(path);
      if (mode === "resolved") throw Object.assign(new Error("404"), { status: 404 });
      if (mode === "error") throw Object.assign(new Error("500"), { status: 500 });
      if (mode === "foreign-session") {
        return {
          ...current,
          request: { ...current.request, session_id: "other-session" },
        };
      }
      if (mode === "foreign-thread") {
        return {
          ...current,
          request: { ...current.request, thread_id: "other-thread" },
        };
      }
      return current;
    },
    () => binding,
  );

  const pending = await controls.approval(scope, "a");
  assert.equal(pending.status, "pending");
  assert.equal(pending.approval.fingerprint, approvalFingerprint(current));
  assert.deepEqual(calls, ["/api/admin/approvals/a"]);

  mode = "resolved";
  const resolved = await controls.approval(scope, "a");
  assert.deepEqual(resolved, { status: "resolved", approval: null });

  mode = "foreign-session";
  await assert.rejects(controls.approval(scope, "a"), /审批不属于选中的执行/);

  mode = "foreign-thread";
  await assert.rejects(controls.approval(scope, "a"), /审批不属于选中的执行/);

  const parentControls = new ExecutionControls(
    async () => ({
      ...current,
      request: { ...current.request, thread_id: "other-thread" },
    }),
    () => ({ ...binding, additionalRoot: async () => true }),
  );
  await assert.rejects(
    parentControls.approval(scope, "a"),
    /审批目标与选中的执行不一致/,
  );

  mode = "error";
  await assert.rejects(controls.approval(scope, "a"), /500/);
});

test("ExecutionControls bounds >32 rootsBySession for pendingApprovalCount and snapshot approvals", async () => {
  const roots = Array.from({ length: 40 }, (_, i) => `root_${String(i).padStart(2, "0")}`);
  const approvalQueries: string[] = [];
  const baseBinding = {
    sessionId: "s",
    contextId: "c",
    principalId: "human",
    rootsBySession: { s: roots },
  };
  const makeRequest = async (path: string) => {
    if (path.startsWith("/api/admin/approvals?")) {
      approvalQueries.push(path);
      const url = new URL(path, "http://127.0.0.1");
      const rootIds = JSON.parse(url.searchParams.get("root_ids") ?? "[]") as string[];
      assert.ok(rootIds.length > 0 && rootIds.length <= 32, `root_ids exceeded 32: ${rootIds.length}`);
      return { approvals: [], has_more: false, next_cursor: null };
    }
    return {
      session_id: "s",
      context_id: "c",
      selected_thread_id: null,
      source_root_id: null,
      threads: [],
      jobs: [],
      limit: 100,
      has_more_jobs: false,
      threads_truncated: false,
      next_job_cursor: null,
    };
  };

  const controls = new ExecutionControls(makeRequest, () => baseBinding);
  assert.equal(await controls.pendingApprovalCount({ projectId: "p", artifactId: null }), undefined);

  const snap = await controls.snapshot({ projectId: "p", artifactId: null }, true);
  assert.ok(snap.nextApprovalCursor, "expected continuation cursor for remaining roots");
  assert.equal(approvalQueries.length, 1);

  const preloadedControls = new ExecutionControls(makeRequest, () => ({
    ...baseBinding,
    records: {
      session_id: "s",
      context_id: "c",
      selected_thread_id: null,
      source_root_id: null,
      threads: [],
      jobs: [],
      limit: 100,
      has_more_jobs: false,
      threads_truncated: false,
      next_job_cursor: null,
    },
  }));
  const preloadedSnap = await preloadedControls.snapshot({ projectId: "p", artifactId: null }, true);
  assert.ok(preloadedSnap.nextApprovalCursor, "expected continuation cursor for preloaded records path");
  assert.equal(approvalQueries.length, 2);
});

test("ExecutionControls preserves additionalRoot follow-up approvals alongside rootId", async () => {
  const followUp = {
    ...computer(),
    request: {
      ...computer().request,
      approval_id: "followup-approval",
      root_turn_id: "followup-root",
      thread_id: "followup-thread",
    },
  };
  const controls = new ExecutionControls(
    async (path) => {
      if (path.startsWith("/api/admin/approvals?")) {
        assert.equal(new URL(path, "http://127.0.0.1").searchParams.get("root_ids"), null);
        return { approvals: [followUp], has_more: false, next_cursor: null };
      }
      return {
        session_id: "s",
        context_id: "c",
        selected_thread_id: null,
        source_root_id: "primary-root",
        threads: [],
        jobs: [],
        limit: 100,
        has_more_jobs: false,
        threads_truncated: false,
        next_job_cursor: null,
      };
    },
    () => ({
      sessionId: "s",
      contextId: "c",
      principalId: "human",
      rootId: "primary-root",
      additionalRoot: async (rootId, threadId) =>
        rootId === "followup-root" && threadId === "followup-thread",
    }),
  );
  const snap = await controls.snapshot({ projectId: "p", artifactId: null }, true);
  assert.deepEqual(
    snap.approvals.map((a) => a.request.approval_id),
    ["followup-approval"],
  );
});
