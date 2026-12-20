import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Application } from "../packages/application/src/application.js";
import {
  ExecutionControls,
  approvalFingerprint,
} from "../packages/application/src/execution.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  executionControlSchema,
  reusableApprovalScopes,
  type approvalSchema,
} from "../packages/core/src/execution.js";
import { localAccess } from "../packages/core/src/model.js";
import type { z } from "zod";

function readHttpJson(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

function makeApproval(
  overrides: Partial<z.infer<typeof approvalSchema>["request"]> = {},
): z.infer<typeof approvalSchema> {
  return {
    status: "pending_human",
    requested_at: "2026-12-20T06:00:00.000Z",
    request: {
      approval_id: "appr_stage2_1",
      session_id: "sess_stage2_a",
      context_id: "ctx_stage2",
      root_turn_id: "root_stage2",
      thread_id: "thread_stage2",
      justification: "Read reference directory",
      action: { tool: "read_file", operation: "read" },
      requested: { read_paths: ["/tmp/ref"] },
      lease_offer: {
        principal_id: "morphz:owner:0123456789abcdef",
        agent_id: "agent-default",
        session_id: "sess_stage2_a",
        thread_id: "thread_stage2",
        scope: "session",
        scope_id: "sess_stage2_a",
        target_id: "target_local",
        capability: "filesystem.read",
        capabilities: ["filesystem.read"],
        requested: { read_paths: ["/tmp/ref"] },
        policy_digest: "sha256:abc",
        duration_secs: 3600,
      },
      ...overrides,
    },
  };
}

test("Stage 2: reusableApprovalScopes includes principal for ordinary offers and restricts computer_use to thread", () => {
  const ordinary = makeApproval();
  assert.deepEqual(reusableApprovalScopes(ordinary), ["session", "principal"]);

  const withObjective = makeApproval({
    lease_offer: {
      ...ordinary.request.lease_offer!,
      scope: "objective",
      scope_id: "obj_stage2",
      objective_id: "obj_stage2",
    },
  });
  assert.deepEqual(reusableApprovalScopes(withObjective), [
    "objective",
    "session",
    "principal",
  ]);

  const computerUse = makeApproval({
    justification: "Click button · Safari — user asked to click Save",
    action: {
      kind: "tool_operation",
      tool: "computer_use",
      operation: "click:42-123-456-789",
    },
    requested: {},
    lease_offer: {
      ...ordinary.request.lease_offer!,
      scope: "thread",
      scope_id: "thread_stage2",
      capability: "computer_use:click:42-123-456-789",
      capabilities: ["computer_use:app_interaction:123-456-789"],
      requested: {},
    },
  });
  assert.deepEqual(reusableApprovalScopes(computerUse), [
    "thread",
    "principal",
  ]);
});

test("Stage 2: ExecutionControls forwards allow-principal to allow_principal and verifies receipt scope", async () => {
  const approval = makeApproval();
  const fingerprint = approvalFingerprint(approval);
  const posted: Array<{ path: string; body: unknown }> = [];
  let receiptScope = "principal";

  const controls = new ExecutionControls(
    async (path, method = "GET", body) => {
      if (method === "GET" && path === "/api/admin/approvals/appr_stage2_1") {
        return approval;
      }
      if (method === "POST" && path === "/api/admin/approvals/appr_stage2_1") {
        posted.push({ path, body });
        return {
          accepted: true,
          approval_id: "appr_stage2_1",
          scope: receiptScope,
        };
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    () => ({
      sessionId: "sess_stage2_a",
      contextId: "ctx_stage2",
      principalId: "morphz:owner:0123456789abcdef",
      rootId: "root_stage2",
      threadId: "thread_stage2",
    }),
  );

  const parsed = executionControlSchema.parse({
    scope: {
      projectId: "proj_1",
      artifactId: null,
      conversationId: "conv_1",
    },
    action: {
      type: "allow-principal",
      approvalId: "appr_stage2_1",
      fingerprint,
    },
  });
  const receipt = await controls.control(parsed);
  assert.equal(receipt.accepted, true);
  assert.equal(posted.length, 1);
  assert.equal(
    (posted[0]!.body as { decision: string }).decision,
    "allow_principal",
  );

  // Mismatched receipt scope must be rejected
  receiptScope = "session";
  await assert.rejects(
    controls.control(parsed),
    /持续授权回执未确认/,
  );

  // Different principal must be rejected before POST
  const wrongPrincipalControls = new ExecutionControls(
    async (path, method = "GET") => {
      if (method === "GET" && path === "/api/admin/approvals/appr_stage2_1") {
        return approval;
      }
      throw new Error(`unexpected request ${method} ${path}`);
    },
    () => ({
      sessionId: "sess_stage2_a",
      contextId: "ctx_stage2",
      principalId: "morphz:collab:11111111111111111111111111111111",
      rootId: "root_stage2",
      threadId: "thread_stage2",
    }),
  );
  await assert.rejects(
    wrongPrincipalControls.control(parsed),
    /持续授权只能由原始请求的用户确认/,
  );
});

test("Stage 2: personal owner approval syncs to /api/principal/policy with operator token and ensureSession inherits when active", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-principal-stage2-"));
  const namespace = "11111111-2222-4333-8444-555555555555";
  const operatorToken = "op-secret-stage2";
  const gatewayToken = "gw-secret-stage2";

  const principalPatches: Array<{
    body: Record<string, unknown>;
    operatorHeader: string | undefined;
    principalHeader: string | undefined;
  }> = [];
  const sessionPolicyPatches: Array<{
    sessionId: string;
    body: Record<string, unknown>;
  }> = [];
  const sessions = new Map<
    string,
    {
      id: string;
      context_id: string;
      permission_mode: string | null;
      sandbox_mode: string | null;
    }
  >();
  let principalMode: string | null = null;
  let principalPolicyStatus = 200;
  let principalRevision = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/admin/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "test-model",
          identity_mode: "trusted_gateway",
          permission_mode: "request_approval",
        }),
      );
      return;
    }
    if (req.method === "GET" && path === "/api/admin/inference") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model: "test-model", models: ["test-model"] }));
      return;
    }
    if (req.method === "GET" && path === "/api/session-io/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ enabled: true, client_metadata: true }));
      return;
    }
    if (req.method === "GET" && path === "/api/principal/policy") {
      if (principalPolicyStatus !== 200) {
        res.writeHead(principalPolicyStatus, {
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ error: "not supported" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          agent_id: "agent-default",
          principal_id: String(req.headers["x-morphz-principal"] ?? ""),
          permission_mode: principalMode,
          sandbox_mode: null,
          effective_permission_mode: principalMode ?? "request_approval",
          effective_sandbox_mode:
            principalMode === "full_access"
              ? "danger-full-access"
              : "workspace-write",
          effective_reviewer:
            principalMode === "full_access"
              ? "deny"
              : principalMode === "auto_review"
                ? "auto_review"
                : "user",
          revision: principalRevision,
          updated_at:
            principalRevision > 0 ? "2026-12-20T06:00:00.000Z" : null,
        }),
      );
      return;
    }
    if (req.method === "PATCH" && path === "/api/principal/policy") {
      const body = await readHttpJson(req);
      principalPatches.push({
        body,
        operatorHeader: req.headers["x-morphz-operator-token"] as
          | string
          | undefined,
        principalHeader: req.headers["x-morphz-principal"] as
          | string
          | undefined,
      });
      assert.equal(req.headers["x-morphz-operator-token"], operatorToken);
      principalMode =
        body.permission_mode === "inherit"
          ? null
          : String(body.permission_mode);
      principalRevision += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          agent_id: "agent-default",
          principal_id: String(req.headers["x-morphz-principal"] ?? ""),
          permission_mode: principalMode,
          sandbox_mode: null,
          revision: principalRevision,
        }),
      );
      return;
    }
    if (req.method === "POST" && path === "/api/sessions") {
      const body = await readHttpJson(req);
      const id = String(body.id);
      const contextId =
        (body.mount as { context_id?: string } | undefined)?.context_id ??
        "ctx_" + id;
      const session = {
        id,
        context_id: contextId,
        permission_mode: null,
        sandbox_mode: null,
      };
      sessions.set(id, session);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(session));
      return;
    }
    const policyMatch = /^\/api\/sessions\/([^/]+)\/policy$/.exec(path);
    if (req.method === "PATCH" && policyMatch) {
      const id = decodeURIComponent(policyMatch[1]!);
      const body = await readHttpJson(req);
      sessionPolicyPatches.push({ sessionId: id, body });
      const existing = sessions.get(id)!;
      existing.permission_mode = String(body.permission_mode);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(existing));
      return;
    }
    const principalBindMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(
      path,
    );
    if (principalBindMatch) {
      const id = decodeURIComponent(principalBindMatch[1]!);
      const existing = sessions.get(id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          principal_id: String(req.headers["x-morphz-principal"] ?? ""),
          session_id: id,
          context_id: existing?.context_id ?? "",
        }),
      );
      return;
    }
    const getSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (req.method === "GET" && getSessionMatch) {
      const id = decodeURIComponent(getSessionMatch[1]!);
      const existing = sessions.get(id);
      if (!existing) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(existing));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtime = new RuntimeBridge(store, {
    url: `http://127.0.0.1:${port}`,
    token: gatewayToken,
    operatorToken,
    namespace,
    identityMode: "trusted_gateway",
  });

  try {
    const app = new Application(store, { runtime });
    const owner = app.session(localAccess);

    // 1. Turning on full_access syncs to PATCH /api/principal/policy with operator token
    owner.updateComposerPreferences({
      expectedRevision: 0,
      field: "approval",
      values: { approval: "full_access" },
    });
    await waitFor(() => principalPatches.length === 1);
    assert.equal(principalPatches[0]!.body.permission_mode, "full_access");
    assert.equal(principalPatches[0]!.operatorHeader, operatorToken);
    assert.equal(
      principalPatches[0]!.principalHeader,
      runtime.principalId(localAccess.principalId),
    );
    assert.equal(principalMode, "full_access");

    // 2. New owner Session stays inherit (NULL) without clobbering with request_approval PATCH
    const rtAny = runtime as unknown as {
      state: {
        sessions: Record<string, Record<string, unknown>>;
      };
      ensureSession(id: string): Promise<void>;
    };
    rtAny.state.sessions["sess_inherit_1"] = {
      id: "sess_inherit_1",
      projectId: "proj_1",
      conversationId: "conv_1",
      artifactId: null,
      scope: "workspace",
      sharedDefault: false,
      platform: true,
      contextId: "ctx_pending_1",
      cursor: 0,
      events: [],
      runtimePrincipalId: runtime.principalId("morphz-service"),
      turnControl: false,
      schedules: false,
      hasWork: false,
    };
    await rtAny.ensureSession("sess_inherit_1");
    assert.equal(sessionPolicyPatches.length, 0);
    assert.equal(sessions.get("sess_inherit_1")?.permission_mode, null);

    // 3. Disabling sync.approval resets Principal policy to inherit
    owner.updateComposerPreferences({
      expectedRevision: 1,
      field: "approval",
      enabled: false,
      values: {},
    });
    await waitFor(() => principalPatches.length === 2);
    assert.equal(principalPatches[1]!.body.permission_mode, "inherit");
    assert.equal(principalMode, null);

    // 4. Older Runtime (404) or unset Principal policy keeps safe request_approval PATCH
    principalPolicyStatus = 404;
    rtAny.state.sessions["sess_legacy_1"] = {
      id: "sess_legacy_1",
      projectId: "proj_1",
      conversationId: "conv_2",
      artifactId: null,
      scope: "workspace",
      sharedDefault: false,
      platform: true,
      contextId: "ctx_pending_2",
      cursor: 0,
      events: [],
      runtimePrincipalId: runtime.principalId("morphz-service"),
      turnControl: false,
      schedules: false,
      hasWork: false,
    };
    await rtAny.ensureSession("sess_legacy_1");
    assert.equal(sessionPolicyPatches.length, 1);
    assert.equal(sessionPolicyPatches[0]!.sessionId, "sess_legacy_1");
    assert.equal(
      sessionPolicyPatches[0]!.body.permission_mode,
      "request_approval",
    );
  } finally {
    await runtime.stop().catch(() => {});
    store.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
