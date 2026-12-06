import assert from "node:assert/strict";
import test from "node:test";
import {
  ExecutionControls,
  approvalFingerprint,
} from "../packages/application/src/execution.js";
import {
  approvalSchema,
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
  assert.deepEqual(reusableApprovalScopes(current), ["objective", "session"]);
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
  assert.deepEqual(reusableApprovalScopes(current), ["session"]);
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
