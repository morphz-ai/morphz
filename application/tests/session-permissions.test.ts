import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppServer } from "../apps/service/src/http.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { createServer as createProbe } from "node:net";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
import {
  localAccess,
  morphzAgentAccess,
  DomainError,
} from "../packages/core/src/model.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { LocalApplicationConnection } from "../packages/application/src/local-connection.js";
import {
  sessionPermissionsSnapshotSchema,
  sessionPermissionsUpdateSchema,
} from "../packages/core/src/session-permissions.js";

type Policy = {
  id: string;
  context_id: string;
  permission_mode: string | null;
  sandbox_mode: string | null;
  default_target_id?: string | null;
};
type Internals = {
  stopped: boolean;
  config: { identityMode?: "trusted_gateway" };
  identity?: { allows: () => boolean; resolveHumanPrincipal(id: string): null };
  state: {
    sessions: Record<string, any>;
    deliveries: any[];
    namespace: string;
  };
  runtimeFetch(url: string, init: RequestInit): Promise<Response>;
  ensureSession(id: string): Promise<void>;
};
async function fixture() {
  const f = await platformRuntimeHostFixture();
  const internal = f.runtime as unknown as Internals;
  const policies = new Map<string, Policy>();
  const calls: { path: string; method: string; body: any }[] = [];
  const acceptedInputModes: string[] = [];
  let patchFailure = false,
    ignorePatch = false,
    lostCreation = false,
    creationConflict = false;
  let conflictPreset: string | null = null;
  let principal = "isolated-principal";
  let afterPatch: (() => void) | undefined;
  let defaults = {
    permission_mode: "full_access",
    sandbox_mode: "danger-full-access",
    reviewer: "deny",
  };
  const attach = () => {
    (f.runtime as unknown as Internals).runtimeFetch = async (url, init) => {
      const path = new URL(url).pathname;
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ path, method, body });
      const reply = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      if (path === "/api/admin/status")
        return reply({ model: "isolated-model", ...defaults });
      if (path === "/api/admin/inference")
        return reply({ model: "isolated-model", models: ["isolated-model"] });
      if (path === "/api/session-io/capabilities")
        return reply({ enabled: true, client_metadata: true });
      if (path === "/api/admin/approvals") return reply({ approvals: [] });
      if (path === "/api/sessions" && method === "POST") {
        const record = {
          id: body.id,
          context_id: body.mount.context_id,
          permission_mode: creationConflict ? conflictPreset : null,
          sandbox_mode: null,
        };
        policies.set(body.id, record);
        if (lostCreation) {
          lostCreation = false;
          throw new Error("lost creation response");
        }
        if (creationConflict) return reply({}, 409);
        return reply(record, 201);
      }
      const id = path.split("/")[3]!;
      const record = policies.get(id);
      if (!record) return reply({}, 404);
      if (path.endsWith("/io/messages") && method === "POST") {
        assert.ok(
          record.permission_mode,
          "never accept an input before safe initialization or explicit Runtime choice",
        );
        acceptedInputModes.push(record.permission_mode);
        return reply({
          accepted: true,
          event_id: "root-" + body.client_message_id,
        });
      }
      if (path.endsWith("/events")) return reply({ events: [] });
      if (path.endsWith("/timeline"))
        return reply({ entries: [], next_before: null });
      if (path.endsWith("/principal"))
        return reply({
          session_id: id,
          context_id: record.context_id,
          principal_id: principal,
          capabilities: [],
        });
      if (path.endsWith("/execution-targets"))
        return reply({
          session_id: id,
          effective_target_id: "effective-edge",
          ready: true,
          reason: "ready",
          targets: [
            {
              id: "not-selected",
              name: "其他节点",
              workspace_root: "/wrong-directory",
            },
            {
              id: "effective-edge",
              name: "当前执行节点",
              capabilities: ["read", "browser_use"],
              metadata: { browser_profile_id: "browser-profile-" + "4".repeat(64) },
              workspace_root: "/actual-agent-workspace",
            },
            {
              id: "browser-edge-" + "b".repeat(64),
              provider_node_id: "browser-edge-" + "b".repeat(64),
              kind: "edge_node",
              name: "Edge · Mac",
              capabilities: ["read", "run_program"],
              metadata: { browser_profile_id: "browser-profile-" + "5".repeat(64) },
              workspace_root: "/workspace",
            },
          ],
        });
      if (method === "PATCH") {
        assert.equal(path, `/api/sessions/${id}/policy`);
        assert.deepEqual(
          Object.keys(body),
          ["permission_mode"],
          "must not combine a legacy sandbox override",
        );
        if (patchFailure) return reply({}, 503);
        if (!ignorePatch) {
          record.permission_mode = body.permission_mode;
          record.sandbox_mode = null;
        }
        afterPatch?.();
      }
      return reply(record);
    };
  };
  attach();
  const { dialogueId } = await f.session().ensurePlatformSpaces();
  const globalScope = { projectId: f.projectId, conversationId: dialogueId };
  const projectScope = { projectId: f.projectId, conversationId: f.projectId };
  const read = (scope = globalScope) =>
    f.session().readSessionPermissions(scope);
  const seed = async (
    mode: string | null = "request_approval",
    scope = globalScope,
  ) => {
    await read(scope);
    const id = calls
      .filter((call) => /^\/api\/sessions\/[^/]+$/.test(call.path))
      .at(-1)!
      .path.split("/")[3]!;
    const record: Policy = {
      id,
      context_id: `mw-context-${internal.state.namespace}`,
      permission_mode: mode,
      sandbox_mode: null,
    };
    policies.set(id, record);
    return record;
  };
  const queue = async (scope = globalScope) => {
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        ...scope,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST 会话审批",
        targetActantId: "morphz-agent",
      },
    });
    return (f.runtime as unknown as Internals).state.deliveries.at(-1)!
      .sessionId as string;
  };
  return {
    f,
    calls,
    policies,
    acceptedInputModes,
    globalScope,
    projectScope,
    seed,
    read,
    queue,
    attach,
    get internal() {
      return f.runtime as unknown as Internals;
    },
    set patchFailure(value: boolean) {
      patchFailure = value;
    },
    set ignorePatch(value: boolean) {
      ignorePatch = value;
    },
    set lostCreation(value: boolean) {
      lostCreation = value;
    },
    set creationConflict(value: boolean) {
      creationConflict = value;
    },
    set conflictPreset(value: string | null) {
      conflictPreset = value;
    },
    set principal(value: string) {
      principal = value;
    },
    set afterPatch(value: (() => void) | undefined) {
      afterPatch = value;
    },
    set defaults(value: typeof defaults) {
      defaults = value;
    },
  };
}
const denied = (error: unknown) =>
  error instanceof DomainError && error.code === "forbidden";
const conflicted = (error: unknown) =>
  error instanceof DomainError && error.code === "conflict";

test("读取未开始会话只给安全默认，不创建Host binding、Platform会话、Runtime Session或输入", async () => {
  const t = await fixture();
  try {
    const before = structuredClone(t.f.store.runtimeState());
    const result = sessionPermissionsSnapshotSchema.parse(await t.read());
    assert.equal(result.permissionMode, "request_approval");
    assert.equal(result.source, "safe_default");
    assert.equal(result.canUpdate, false);
    assert.equal(result.readOnlyReason, "not_started");
    assert.equal(result.runtimeSessionId, null);
    assert.equal(result.fingerprint, null);
    assert.deepEqual(t.f.store.runtimeState(), before);
    assert.ok(t.calls.every((call) => call.method === "GET"));
    await assert.rejects(
      t.f.session().updateSessionPermissions({
        ...t.globalScope,
        permissionMode: "auto_review",
        expectedFingerprint: "a".repeat(64),
      }),
      conflicted,
    );
    assert.ok(t.calls.every((call) => call.method === "GET"));
    await assert.rejects(
      t.read({
        projectId: "foreign-project",
        conversationId: "foreign-conversation",
      }),
    );
  } finally {
    await t.f.close();
  }
});

test("执行节点带回已声明能力，浏览器配置公钥与签名成对透传给 Runtime", async () => {
  const t = await fixture();
  try {
    const record = await t.seed();
    const { targets } = await t.read();
    assert.deepEqual(targets.map((target) => target.capabilities), [
      undefined,
      ["read", "browser_use"],
      ["read", "run_program"],
    ]);
    assert.deepEqual(targets.map((target) => target.browserProfileId), [
      undefined,
      undefined,
      "browser-profile-" + "5".repeat(64),
    ]);
    const bind = (fields: object) =>
      t.f.session().bindBrowserEdge({
        ...t.globalScope,
        publicKey: "1".repeat(64),
        ...fields,
      });
    const profilePublicKey = "2".repeat(64);
    const profileSignature = "3".repeat(128);
    const before = t.calls.length;
    await assert.rejects(bind({ profilePublicKey }));
    await assert.rejects(bind({ profileSignature }));
    await assert.rejects(bind({ profilePublicKey, profileSignature: "f" }));
    assert.equal(t.calls.length, before);
    await bind({ profilePublicKey, profileSignature });
    assert.deepEqual(t.calls.at(-1), {
      method: "POST",
      path: `/api/sessions/${record.id}/browser-edge`,
      body: {
        public_key: "1".repeat(64),
        profile_public_key: profilePublicKey,
        profile_signature: profileSignature,
      },
    });
  } finally {
    await t.f.close();
  }
});

test("审批按canonical全局Session跨项目共享；项目会话独立；默认目录读实际有效执行节点", async () => {
  const t = await fixture();
  try {
    const record = await t.seed("auto_review");
    const value = await t.read();
    assert.equal(value.scope.kind, "global");
    assert.equal(value.runtimeSessionId, record.id);
    assert.equal(value.permissionMode, "auto_review");
    assert.equal(value.reviewer, "auto_review");
    assert.deepEqual(value.workspace, {
      targetId: "effective-edge",
      targetName: "当前执行节点",
      workspaceRoot: "/actual-agent-workspace",
      ready: true,
      reason: null,
    });
    await t.f.session().createPlatformProject({
      commandId: randomUUID(),
      projectId: "second-project",
      title: "TEST 另一个项目",
    });
    assert.equal(
      (
        await t.read({
          projectId: "second-project",
          conversationId: t.globalScope.conversationId,
        })
      ).runtimeSessionId,
      record.id,
    );
    const project = await t.seed("request_approval", t.projectScope);
    assert.notEqual(project.id, record.id);
    assert.equal((await t.read(t.projectScope)).scope.kind, "conversation");
  } finally {
    await t.f.close();
  }
});

test("Human明确切换审批只PATCH原Session策略并真实读回；完全访问必须显式确认", async () => {
  const t = await fixture();
  try {
    const record = await t.seed();
    record.sandbox_mode = "workspace-write";
    const before = await t.read();
    assert.equal(
      sessionPermissionsUpdateSchema.safeParse({
        ...t.globalScope,
        permissionMode: "full_access",
        expectedFingerprint: before.fingerprint,
      }).success,
      false,
    );
    const result = await t.f.session().updateSessionPermissions({
      ...t.globalScope,
      permissionMode: "full_access",
      expectedFingerprint: before.fingerprint,
      confirmation: true,
    });
    assert.equal(result.permissionMode, "full_access");
    assert.equal(result.sandboxMode, "danger-full-access");
    assert.equal(result.reviewer, "deny");
    assert.equal(record.sandbox_mode, null);
    assert.ok(
      t.calls
        .filter((call) => call.method !== "GET")
        .every(
          (call) =>
            call.method === "PATCH" &&
            call.path === `/api/sessions/${record.id}/policy`,
        ),
    );
    assert.equal(t.internal.state.deliveries.length, 0);
    assert.equal(Object.keys(t.internal.state.sessions).length, 0);
    const again = await t.read();
    assert.equal(again.fingerprint, result.fingerprint);
  } finally {
    await t.f.close();
  }
});

test("错误scope、Agent自扩权、团队写和撤销身份全部拒绝，不发PATCH", async () => {
  const t = await fixture();
  try {
    const record = await t.seed();
    const before = await t.read();
    const request = {
      ...t.globalScope,
      permissionMode: "auto_review",
      expectedFingerprint: before.fingerprint,
    };
    await assert.rejects(
      t.f.session(morphzAgentAccess).updateSessionPermissions(request),
      denied,
    );
    await assert.rejects(
      t.f
        .session({ principalId: "foreign", actantId: "foreign-human" })
        .updateSessionPermissions(request),
      denied,
    );
    await assert.rejects(
      t.f
        .session()
        .updateSessionPermissions({ ...request, projectId: "foreign-project" }),
    );
    t.internal.config.identityMode = "trusted_gateway";
    t.internal.identity = { allows: () => true, resolveHumanPrincipal: () => null };
    record.context_id +=
      "-" +
      createHash("sha256")
        .update(t.globalScope.conversationId)
        .digest("hex")
        .slice(0, 24);
    const team = await t.read();
    assert.equal(team.canUpdate, false);
    assert.equal(team.readOnlyReason, "team_managed");
    assert.ok(
      !t.calls.some((call) => call.path === "/api/admin/status"),
      "explicit team preset does not borrow operator status",
    );
    await assert.rejects(
      t.f.session().updateSessionPermissions(request),
      denied,
    );
    delete t.internal.config.identityMode;
    await assert.rejects(
      t.f.application
        .session(localAccess, () => {
          throw new DomainError("forbidden", "identity revoked");
        })
        .updateSessionPermissions(request),
      denied,
    );
    assert.ok(t.calls.every((call) => call.method === "GET"));
  } finally {
    delete t.internal.config.identityMode;
    await t.f.close();
  }
});

test("旧读回指纹、PATCH失败、不匹配读回或写后权限撤销不报告成功", async () => {
  const t = await fixture();
  try {
    const record = await t.seed();
    const before = await t.read();
    const request = {
      ...t.globalScope,
      permissionMode: "auto_review",
      expectedFingerprint: before.fingerprint,
    };
    record.permission_mode = "full_access";
    await assert.rejects(
      t.f.session().updateSessionPermissions(request),
      conflicted,
    );
    assert.equal(t.calls.filter((call) => call.method === "PATCH").length, 0);
    record.permission_mode = "request_approval";
    t.patchFailure = true;
    await assert.rejects(t.f.session().updateSessionPermissions(request));
    t.patchFailure = false;
    t.ignorePatch = true;
    await assert.rejects(
      t.f.session().updateSessionPermissions(request),
      conflicted,
    );
    t.ignorePatch = false;
    let active = true;
    t.afterPatch = () => {
      active = false;
    };
    await assert.rejects(
      t.f.application
        .session(localAccess, () => {
          if (!active) throw new DomainError("forbidden", "identity revoked");
        })
        .updateSessionPermissions(request),
      denied,
    );
  } finally {
    await t.f.close();
  }
});

test("同Host同Session串行核对旧读回，不能两个旧指纹写入均成功", async () => {
  const t = await fixture();
  try {
    await t.seed();
    const before = await t.read();
    const results = await Promise.allSettled([
      t.f.session().updateSessionPermissions({
        ...t.globalScope,
        permissionMode: "auto_review",
        expectedFingerprint: before.fingerprint,
      }),
      t.f.session().updateSessionPermissions({
        ...t.globalScope,
        permissionMode: "full_access",
        expectedFingerprint: before.fingerprint,
        confirmation: true,
      }),
    ]);
    assert.equal(
      results.filter((item) => item.status === "fulfilled").length,
      1,
    );
    assert.equal(t.calls.filter((call) => call.method === "PATCH").length, 1);
  } finally {
    await t.f.close();
  }
});

for (const mode of ["auto_review", "full_access"])
  test(`已存在${mode}会话再次发送前ensure不会重置策略`, async () => {
    const t = await fixture();
    try {
      const record = await t.seed(mode);
      const id = await t.queue();
      assert.equal(id, record.id);
      await t.internal.ensureSession(id);
      await t.internal.ensureSession(id);
      assert.equal(record.permission_mode, mode);
      assert.ok(!t.calls.some((call) => call.method === "PATCH"));
    } finally {
      await t.f.close();
    }
  });

for (const failure of ["lost-create", "failed-patch", "wrong-readback"])
  test(`首建${failure}持久安全回执跨Host重启，重试不继承full access`, async () => {
    const t = await fixture();
    try {
      const id = await t.queue();
      if (failure === "lost-create") t.lostCreation = true;
      if (failure === "failed-patch") t.patchFailure = true;
      if (failure === "wrong-readback") t.ignorePatch = true;
      await assert.rejects(t.internal.ensureSession(id));
      assert.equal(
        (t.f.store.runtimeState() as any).sessions[id]
          .permissionInitializationRequired,
        true,
      );
      const readonly = await t.read();
      assert.equal(readonly.canUpdate, false);
      assert.equal(readonly.readOnlyReason, "not_started");
      await t.f.reopen();
      t.attach();
      assert.equal(
        t.internal.state.sessions[id].permissionInitializationRequired,
        true,
      );
      t.patchFailure = false;
      t.ignorePatch = false;
      await t.internal.ensureSession(id);
      assert.equal(t.policies.get(id)!.permission_mode, "request_approval");
      assert.equal(
        (t.f.store.runtimeState() as any).sessions[id]
          .permissionInitializationRequired,
        undefined,
      );
      assert.ok(
        !t.calls.some((call) => call.path.endsWith("/io/messages")),
        "settings/initialization do not send inputs",
      );
    } finally {
      await t.f.close();
    }
  });

for (const override of ["preset", "sandbox"])
  test(`首建回执已丢但Runtime显式${override}已存在时尊重其权威，不重置`, async () => {
    const t = await fixture();
    try {
      const id = await t.queue();
      t.lostCreation = true;
      await assert.rejects(t.internal.ensureSession(id));
      if (override === "preset")
        t.policies.get(id)!.permission_mode = "full_access";
      else t.policies.get(id)!.sandbox_mode = "workspace-write";
      await t.f.reopen();
      t.attach();
      await t.internal.ensureSession(id);
      if (override === "preset")
        assert.equal(t.policies.get(id)!.permission_mode, "full_access");
      else assert.equal(t.policies.get(id)!.sandbox_mode, "workspace-write");
      assert.ok(!t.calls.some((call) => call.method === "PATCH"));
      assert.equal(
        t.internal.state.sessions[id].permissionInitializationRequired,
        undefined,
      );
    } finally {
      await t.f.close();
    }
  });

for (const mode of [null, "auto_review"])
  test(`POST409已有${mode ?? "inherited"}会话按Runtime实际策略安全接续`, async () => {
    const t = await fixture();
    try {
      const id = await t.queue();
      t.creationConflict = true;
      t.conflictPreset = mode;
      await t.internal.ensureSession(id);
      assert.equal(
        t.policies.get(id)!.permission_mode,
        mode ?? "request_approval",
      );
      assert.equal(
        t.calls.filter((call) => call.method === "PATCH").length,
        mode ? 0 : 1,
      );
      assert.equal(
        t.internal.state.sessions[id].permissionInitializationRequired,
        undefined,
      );
    } finally {
      await t.f.close();
    }
  });

test("已知持久Runtime principal变化阻止settings read/update，零PATCH", async () => {
  const t = await fixture();
  try {
    await t.seed();
    const id = await t.queue();
    await t.internal.ensureSession(id);
    const before = await t.read();
    t.principal = "foreign-principal";
    await assert.rejects(t.read(), denied);
    await assert.rejects(
      t.f.session().updateSessionPermissions({
        ...t.globalScope,
        permissionMode: "auto_review",
        expectedFingerprint: before.fingerprint,
      }),
      denied,
    );
    assert.ok(!t.calls.some((call) => call.method === "PATCH"));
  } finally {
    await t.f.close();
  }
});

test("有效profile精确镜像Runtime：custom忽略sandbox，同值继承保留preset，异值才custom", async () => {
  const t = await fixture();
  try {
    t.defaults = {
      permission_mode: "auto_review",
      sandbox_mode: "workspace-write",
      reviewer: "auto_review",
    };
    const record = await t.seed(null);
    record.sandbox_mode = "workspace-write";
    assert.equal((await t.read()).permissionMode, "auto_review");
    record.sandbox_mode = "danger-full-access";
    const legacy = await t.read();
    assert.equal(legacy.permissionMode, "custom");
    assert.equal(legacy.sandboxMode, "danger-full-access");
    assert.equal(legacy.reviewer, "auto_review");
    record.permission_mode = "custom";
    const custom = await t.read();
    assert.equal(custom.permissionMode, "auto_review");
    assert.equal(custom.sandboxMode, "workspace-write");
  } finally {
    await t.f.close();
  }
});

test("真实HTTP Session读取解析严格scope且远端只读，持有效CSRF也不能改审批", async () => {
  const t = await fixture();
  const probe = createProbe();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const server = createAppServer(t.f.store, {
    ...t.f.application.options,
    port,
    webRoot: "/nonexistent",
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  const origin = `http://127.0.0.1:${port}`;
  try {
    await t.seed();
    const query = new URLSearchParams(t.globalScope);
    const response = await fetch(`${origin}/api/session-permissions?${query}`);
    assert.equal(response.status, 200);
    const snapshot = sessionPermissionsSnapshotSchema.parse(
      await response.json(),
    );
    assert.equal(snapshot.permissionMode, "request_approval");
    assert.equal(snapshot.canUpdate, false);
    assert.equal(snapshot.readOnlyReason, "local_only");
    assert.equal(
      (
        await fetch(
          `${origin}/api/session-permissions?${query}&sessionId=forged`,
        )
      ).status,
      400,
    );
    const bootstrap = await (
      await fetch(`${origin}/api/platform/bootstrap`)
    ).json();
    assert.equal(bootstrap.capabilities.requestApprovalSettings, false);
    const preferences = await fetch(`${origin}/api/composer-preferences`, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Morphz-Token": bootstrap.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        field: "approval",
        enabled: true,
        expectedRevision: 0,
        values: { approval: "full_access" },
      }),
    });
    assert.equal(preferences.status, 403);
    const update = await fetch(`${origin}/api/session-permissions/update`, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Morphz-Token": bootstrap.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...t.globalScope,
        permissionMode: "full_access",
        expectedFingerprint: snapshot.fingerprint,
        confirmation: true,
      }),
    });
    assert.equal(update.status, 403);
    assert.ok(!t.calls.some((call) => call.method === "PATCH"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await t.f.close();
  }
});

test("首建409碰到旧binding不同Runtime principal时不先修改权限", async () => {
  const t = await fixture();
  try {
    const id = await t.queue();
    t.internal.state.sessions[id].runtimePrincipalId = "isolated-principal";
    t.creationConflict = true;
    t.principal = "foreign-principal";
    await assert.rejects(
      t.internal.ensureSession(id),
      /Runtime 会话身份发生变化/,
    );
    assert.ok(!t.calls.some((call) => call.method === "PATCH"));
    assert.equal(
      t.internal.state.sessions[id].permissionInitializationRequired,
      true,
    );
  } finally {
    await t.f.close();
  }
});

test("logical Session设置方法同样走内嵌身份generation和HTTP adapter，不新增IPC频道", async () => {
  const t = await fixture();
  const host = new LocalApplicationConnection(t.f.application);
  try {
    const boot = await host.invoke({
      id: randomUUID(),
      method: "platform.bootstrap",
    });
    assert.equal(boot.ok, true);
    const generation = (boot as { ok: true; value: { csrfToken: string } })
      .value.csrfToken;
    const reply = await host.invoke({
      id: randomUUID(),
      method: "session-permissions.read",
      params: t.globalScope,
      identityGeneration: generation,
    });
    assert.equal(reply.ok, true);
    const stale = await host.invoke({
      id: randomUUID(),
      method: "session-permissions.read",
      params: t.globalScope,
      identityGeneration: "invalid",
    });
    assert.equal(stale.ok, false);
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const client = new HttpApplicationClient(
      "https://fixture.invalid",
      async (input, init) => {
        requests.push({ url: String(input), init });
        return Response.json({ accepted: true });
      },
    );
    await client.call("session-permissions.read", t.globalScope);
    await client.call(
      "session-permissions.update",
      {
        ...t.globalScope,
        permissionMode: "request_approval",
        expectedFingerprint: "a".repeat(64),
      },
      { identityGeneration: "fixture-generation" },
    );
    assert.equal(
      new URL(requests[0]!.url).pathname,
      "/api/session-permissions",
    );
    assert.equal(
      new URL(requests[0]!.url).searchParams.get("conversationId"),
      t.globalScope.conversationId,
    );
    assert.equal(requests[1]!.init!.method, "POST");
    assert.equal(
      new URL(requests[1]!.url).pathname,
      "/api/session-permissions/update",
    );
  } finally {
    host.close();
    await t.f.close();
  }
});

for (const mode of ["auto_review", "full_access"])
  test(`真实Host outbox两次IO投递均保留${mode}，不重置Session策略`, async () => {
    const t = await fixture();
    try {
      await t.seed(mode);
      await t.queue();
      t.internal.stopped = false;
      await t.f.runtime.tick();
      await t.f.runtime.stop();
      await t.queue();
      t.internal.stopped = false;
      await t.f.runtime.tick();
      assert.deepEqual(t.acceptedInputModes, [mode, mode]);
      assert.ok(!t.calls.some((call) => call.method === "PATCH"));
    } finally {
      await t.f.close();
    }
  });

test("真实Host outbox首建初始化失败零IO，重启重试必须先持久manual读回才发送", async () => {
  const t = await fixture();
  try {
    const id = await t.queue();
    const inputId = t.internal.state.deliveries[0]!.inputId;
    t.patchFailure = true;
    t.internal.stopped = false;
    await t.f.runtime.tick();
    assert.deepEqual(t.acceptedInputModes, []);
    assert.equal(
      (t.f.store.runtimeState() as any).sessions[id]
        .permissionInitializationRequired,
      true,
    );
    assert.equal(t.internal.state.deliveries[0]!.rootId, null);
    await t.f.reopen();
    t.attach();
    t.patchFailure = false;
    await t.f.session().sendInput(inputId);
    t.internal.stopped = false;
    await t.f.runtime.tick();
    assert.deepEqual(t.acceptedInputModes, ["request_approval"]);
    assert.equal(
      (t.f.store.runtimeState() as any).sessions[id]
        .permissionInitializationRequired,
      undefined,
    );
    assert.equal(t.internal.state.deliveries[0]!.rootId, "root-" + inputId);
  } finally {
    await t.f.close();
  }
});

test("云端工作空间缺少执行节点时建议沙盒，读取保持会话策略", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-cloud-target-"));
  const store = new WorkspaceStore(join(directory, "transport.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, store);
  try {
    const { RuntimeBridge } =
      await import("../packages/application/src/runtime.js");
    const { Application } =
      await import("../packages/application/src/application.js");
    const namespace = randomUUID();
    const patchCalls: Array<{ path: string; body: unknown }> = [];
    let defaultTargetId: string | null = null;
    const cloudBridge = new RuntimeBridge(
      store,
      {
        url: "http://127.0.0.1:1",
        token: "cloud-test-token",
        namespace,
      },
      undefined,
      false,
      {
        allowCloudOwnerModelSettings: true,
        request: async (url, init) => {
          const path = new URL(
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url,
          ).pathname;
          const method = init?.method ?? "GET";
          const body =
            typeof init?.body === "string" ? JSON.parse(init.body) : null;
          const reply = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          if (path === "/api/admin/status") {
            return reply({
              model: "deepseek-flash",
              permission_mode: "request_approval",
              sandbox_mode: "workspace-write",
              reviewer: "user",
            });
          }
          if (path.endsWith("/execution-targets")) {
            return reply({
              session_id: path.split("/")[3]!,
              selected_target_id: defaultTargetId,
              effective_target_id: defaultTargetId,
              ready: false,
              reason: defaultTargetId
                ? "selected_target_offline"
                : "target_selection_required",
              targets: [
                {
                  id: "local",
                  name: "Runtime Artifact transfer endpoint",
                  kind: "in_process_local",
                  provider_node_id: null,
                  status: "online",
                  workspace_root: null,
                },
                {
                  id: "target-node_sb1-workspace",
                  name: "Edge Workspace",
                  kind: "edge_node",
                  provider_node_id: "node_sb1",
                  status: "offline",
                  workspace_root: "/workspace",
                },
              ],
            });
          }
          if (path.endsWith("/policy") && method === "PATCH") {
            patchCalls.push({ path, body });
            defaultTargetId = body.default_target_id ?? null;
            return reply({
              id: path.split("/")[3]!,
              context_id: `mw-context-${namespace}`,
              permission_mode: "request_approval",
              sandbox_mode: null,
              default_target_id: defaultTargetId,
            });
          }
          const sessionId = path.split("/")[3]!;
          return reply({
            id: sessionId,
            context_id: `mw-context-${namespace}`,
            permission_mode: "request_approval",
            sandbox_mode: null,
            default_target_id: defaultTargetId,
          });
        },
      },
    );
    await cloudBridge.stop();
    const binding = domains.bindRuntime(cloudBridge);
    const application = new Application(store, {
      runtime: cloudBridge,
      platformWork: domains.work,
      workspaceChanges: domains.workspaceChanges,
    });
    const session = application.session(localAccess);
    try {
      await session.createPlatformProject({
        commandId: randomUUID(),
        projectId: "cloud-project",
        title: "Cloud Project",
      });
      const { dialogueId } = await session.ensurePlatformSpaces();
      const first = await session.readSessionPermissions({
        projectId: "cloud-project",
        conversationId: dialogueId,
      });
      assert.equal(patchCalls.length, 0);
      assert.equal(first.suggestedTargetId, "target-node_sb1-workspace");
      assert.equal(first.workspace.targetId, null);
      assert.equal(first.workspace.reason, "target_selection_required");

      // Reopening never binds the suggested node to the Session.
      const second = await session.readSessionPermissions({
        projectId: "cloud-project",
        conversationId: dialogueId,
      });
      assert.equal(patchCalls.length, 0);
      assert.equal(second.workspace.targetId, null);
      assert.equal(second.suggestedTargetId, first.suggestedTargetId);
    } finally {
      await domains.unbindRuntime(binding.authority);
    }
  } finally {
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("personal cloud suggests the online local Edge without changing the standing Session target", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-cloud-multi-target-"));
  const store = new WorkspaceStore(join(directory, "transport.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, store);
  try {
    const { RuntimeBridge } =
      await import("../packages/application/src/runtime.js");
    const { Application } =
      await import("../packages/application/src/application.js");
    const namespace = randomUUID();
    const patchCalls: Array<{ path: string; body: unknown }> = [];
    let defaultTargetId: string | null = null;
    const cloudBridge = new RuntimeBridge(
      store,
      {
        url: "http://127.0.0.1:1",
        token: "cloud-test-token",
        namespace,
      },
      undefined,
      false,
      {
        allowCloudOwnerModelSettings: true,
        request: async (url, init) => {
          const path = new URL(
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url,
          ).pathname;
          const method = init?.method ?? "GET";
          const body =
            typeof init?.body === "string" ? JSON.parse(init.body) : null;
          const reply = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          if (path === "/api/admin/status") {
            return reply({
              model: "deepseek-flash",
              permission_mode: "request_approval",
              sandbox_mode: "workspace-write",
              reviewer: "user",
            });
          }
          if (path === "/api/edge/nodes") {
            return reply({
              nodes: [
                { id: "node_mac", name: "MacBook" },
                { id: "node_sb2", name: "Cloud Sandbox" },
              ],
            });
          }
          if (path.endsWith("/execution-targets")) {
            return reply({
              session_id: path.split("/")[3]!,
              selected_target_id: defaultTargetId,
              effective_target_id: defaultTargetId,
              ready: Boolean(defaultTargetId),
              reason: defaultTargetId ? "ready" : "target_selection_required",
              targets: [
                {
                  id: "local",
                  name: "Runtime Artifact transfer endpoint",
                  kind: "in_process_local",
                  provider_node_id: null,
                  status: "online",
                  workspace_root: null,
                },
                {
                  id: "target-node_mac-workspace",
                  name: "Edge Workspace",
                  kind: "edge_node",
                  provider_node_id: "node_mac",
                  status: "online",
                  workspace_root: "/Users/me",
                },
                {
                  id: "target-node_sb2-workspace",
                  name: "Edge Workspace",
                  kind: "edge_node",
                  provider_node_id: "node_sb2",
                  status: "online",
                  workspace_root: "/workspace",
                },
              ],
            });
          }
          if (path.endsWith("/policy") && method === "PATCH") {
            patchCalls.push({ path, body });
            defaultTargetId = body.default_target_id ?? null;
            return reply({
              id: path.split("/")[3]!,
              context_id: `mw-context-${namespace}`,
              permission_mode: "request_approval",
              sandbox_mode: null,
              default_target_id: defaultTargetId,
            });
          }
          const sessionId = path.split("/")[3]!;
          return reply({
            id: sessionId,
            context_id: `mw-context-${namespace}`,
            permission_mode: "request_approval",
            sandbox_mode: null,
            default_target_id: defaultTargetId,
          });
        },
      },
    );
    await cloudBridge.stop();
    const binding = domains.bindRuntime(cloudBridge);
    const application = new Application(store, {
      runtime: cloudBridge,
      platformWork: domains.work,
      workspaceChanges: domains.workspaceChanges,
    });
    const session = application.session(localAccess);
    try {
      await session.createPlatformProject({
        commandId: randomUUID(),
        projectId: "cloud-project",
        title: "Cloud Project",
      });
      const { dialogueId } = await session.ensurePlatformSpaces();
      const first = await session.readSessionPermissions({
        projectId: "cloud-project",
        conversationId: dialogueId,
      });
      assert.equal(patchCalls.length, 0);
      assert.equal(first.suggestedTargetId, "target-node_mac-workspace");
      assert.equal(first.workspace.targetId, null);
      assert.equal(first.targets.find((target) => target.id === first.suggestedTargetId)?.name, "MacBook");
      assert.equal(first.targets.length, 3);
      assert.equal(
        first.targets.find((t) => t.id === "target-node_sb2-workspace")?.name,
        "Cloud Sandbox",
      );

      const switchedToCloud = await session.updateSessionPermissions({
        projectId: "cloud-project",
        conversationId: dialogueId,
        defaultTargetId: "target-node_sb2-workspace",
        expectedFingerprint: first.fingerprint!,
      });
      assert.equal(
        switchedToCloud.workspace.targetId,
        "target-node_sb2-workspace",
      );
      assert.equal(switchedToCloud.workspace.targetName, "Cloud Sandbox");
      assert.equal(patchCalls.length, 1);
      assert.deepEqual(patchCalls[0]!.body, {
        default_target_id: "target-node_sb2-workspace",
      });
      assert.equal(switchedToCloud.suggestedTargetId, undefined);

      const switchedBackLocal = await session.updateSessionPermissions({
        projectId: "cloud-project",
        conversationId: dialogueId,
        defaultTargetId: "target-node_mac-workspace",
        expectedFingerprint: switchedToCloud.fingerprint!,
      });
      assert.equal(
        switchedBackLocal.workspace.targetId,
        "target-node_mac-workspace",
      );
    } finally {
      await domains.unbindRuntime(binding.authority);
    }
  } finally {
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("个人云端代理开启 allowCloudOwnerModelSettings 且持 cloudProxyAuth 时允许读写审批模式", async () => {
  const t = await fixture();
  const proxyToken = "p".repeat(48);
  const publicOrigin = "https://my.morphz.ai";
  const server = createAppServer(t.f.store, {
    ...t.f.application.options,
    port: 0,
    webRoot: "/nonexistent",
    publicOrigin,
    allowCloudOwnerModelSettings: true,
    cloudProxyAuth: {
      token: proxyToken,
      internalHosts: ["app.internal"],
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    await t.seed();
    const proxyHeaders = {
      "X-Morphz-Cloud-Proxy-Token": proxyToken,
    };
    const bootstrap = await (
      await fetch(`${origin}/api/platform/bootstrap`, { headers: proxyHeaders })
    ).json();
    assert.equal(bootstrap.capabilities.requestApprovalSettings, true);
    const query = new URLSearchParams(t.globalScope);
    const readRes = await fetch(`${origin}/api/session-permissions?${query}`, {
      headers: proxyHeaders,
    });
    assert.equal(readRes.status, 200);
    const snapshot = sessionPermissionsSnapshotSchema.parse(
      await readRes.json(),
    );
    assert.equal(snapshot.permissionMode, "request_approval");
    assert.equal(snapshot.canUpdate, true);
    assert.equal(snapshot.readOnlyReason, null);

    const updateRes = await fetch(`${origin}/api/session-permissions/update`, {
      method: "POST",
      headers: {
        ...proxyHeaders,
        Origin: publicOrigin,
        "X-Morphz-Token": bootstrap.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...t.globalScope,
        permissionMode: "auto_review",
        expectedFingerprint: snapshot.fingerprint,
      }),
    });
    assert.equal(updateRes.status, 200);
    const updated = sessionPermissionsSnapshotSchema.parse(
      await updateRes.json(),
    );
    assert.equal(updated.permissionMode, "auto_review");
    assert.equal(updated.canUpdate, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await t.f.close();
  }
});

test("readSessionPermissions 与 readSessionEvaluation 并发读取互不阻塞，写入仍等待活跃读取完成", async () => {
  const t = await fixture();
  try {
    await t.seed();
    const internal = t.internal as Internals & {
      runtimeFetch(url: string, init: RequestInit): Promise<Response>;
    };
    const originalFetch = internal.runtimeFetch;
    let releaseTargets!: () => void;
    const targetsBlocked = new Promise<void>((resolve) => {
      releaseTargets = resolve;
    });
    let evaluationSettledWhileTargetsBlocked = false;
    internal.runtimeFetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/execution-targets")) {
        await targetsBlocked;
      }
      return originalFetch(url, init);
    };
    const permPromise = t.read();
    const evalPromise = t.f
      .session()
      .readSessionEvaluation(t.globalScope)
      .then((res) => {
        evaluationSettledWhileTargetsBlocked = true;
        return res;
      });
    const evalSnapshot = await evalPromise;
    assert.equal(evalSnapshot.canUpdate, true);
    assert.equal(evaluationSettledWhileTargetsBlocked, true);
    releaseTargets();
    const permSnapshot = await permPromise;
    assert.equal(permSnapshot.canUpdate, true);
  } finally {
    await t.f.close();
  }
});

test("personal cloud suggests its sandbox when the local Edge goes offline", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "morphz-cloud-fallback-target-"),
  );
  const store = new WorkspaceStore(join(directory, "transport.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, store);
  try {
    const { RuntimeBridge } =
      await import("../packages/application/src/runtime.js");
    const { Application } =
      await import("../packages/application/src/application.js");
    const namespace = randomUUID();
    const patchCalls: Array<{ path: string; body: unknown }> = [];
    let defaultTargetId: string | null = null;
    const cloudBridge = new RuntimeBridge(
      store,
      {
        url: "http://127.0.0.1:1",
        token: "cloud-test-token",
        namespace,
      },
      undefined,
      false,
      {
        allowCloudOwnerModelSettings: true,
        request: async (url, init) => {
          const path = new URL(
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url,
          ).pathname;
          const method = init?.method ?? "GET";
          const body =
            typeof init?.body === "string" ? JSON.parse(init.body) : null;
          const reply = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          if (path === "/api/admin/status") {
            return reply({
              model: "deepseek-flash",
              permission_mode: "request_approval",
              sandbox_mode: "workspace-write",
              reviewer: "user",
            });
          }
          if (path === "/api/edge/nodes") {
            return reply({
              nodes: [
                { id: "node_mac", name: "MacBook" },
                { id: "node_sb2", name: "Cloud Sandbox" },
              ],
            });
          }
          if (path.endsWith("/execution-targets")) {
            return reply({
              session_id: path.split("/")[3]!,
              selected_target_id: defaultTargetId,
              effective_target_id: defaultTargetId,
              ready: Boolean(defaultTargetId),
              reason: defaultTargetId ? "ready" : "target_selection_required",
              targets: [
                {
                  id: "target-node_mac-workspace",
                  name: "Edge Workspace",
                  kind: "edge_node",
                  provider_node_id: "node_mac",
                  status: "offline",
                  workspace_root: "/Users/me",
                },
                {
                  id: "target-node_sb2-workspace",
                  name: "Edge Workspace",
                  kind: "edge_node",
                  provider_node_id: "node_sb2",
                  status: "online",
                  workspace_root: "/workspace",
                },
              ],
            });
          }
          if (path.endsWith("/policy") && method === "PATCH") {
            patchCalls.push({ path, body });
            defaultTargetId = body.default_target_id ?? null;
            return reply({
              id: path.split("/")[3]!,
              context_id: `mw-context-${namespace}`,
              permission_mode: "request_approval",
              sandbox_mode: null,
              default_target_id: defaultTargetId,
            });
          }
          const sessionId = path.split("/")[3]!;
          return reply({
            id: sessionId,
            context_id: `mw-context-${namespace}`,
            permission_mode: "request_approval",
            sandbox_mode: null,
            default_target_id: defaultTargetId,
          });
        },
      },
    );
    await cloudBridge.stop();
    const binding = domains.bindRuntime(cloudBridge);
    const application = new Application(store, {
      runtime: cloudBridge,
      platformWork: domains.work,
      workspaceChanges: domains.workspaceChanges,
    });
    const session = application.session(localAccess);
    try {
      await session.createPlatformProject({
        commandId: randomUUID(),
        projectId: "cloud-project-fallback",
        title: "Cloud Project",
      });
      const { dialogueId } = await session.ensurePlatformSpaces();
      const first = await session.readSessionPermissions({
        projectId: "cloud-project-fallback",
        conversationId: dialogueId,
      });
      assert.equal(patchCalls.length, 0);
      assert.equal(first.suggestedTargetId, "target-node_sb2-workspace");
      assert.equal(first.workspace.targetId, null);
      assert.equal(first.targets.find((target) => target.id === first.suggestedTargetId)?.name, "Cloud Sandbox");
    } finally {
      await domains.unbindRuntime(binding.authority);
    }
  } finally {
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("sessionPermissions 过滤已移除（revoked）的节点目标并在其仍为当前有效目标时标记不可用", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "morphz-revoked-target-filter-"),
  );
  const store = new WorkspaceStore(join(directory, "transport.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, store);
  try {
    const { RuntimeBridge } =
      await import("../packages/application/src/runtime.js");
    const { Application } =
      await import("../packages/application/src/application.js");
    const namespace = randomUUID();
    const cloudBridge = new RuntimeBridge(
      store,
      {
        url: "http://127.0.0.1:1",
        token: "cloud-test-token",
        namespace,
      },
      undefined,
      false,
      {
        allowCloudOwnerModelSettings: true,
        request: async (url) => {
          const path = new URL(
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url,
          ).pathname;
          const reply = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          if (path === "/api/admin/status") {
            return reply({
              model: "deepseek-flash",
              permission_mode: "request_approval",
              sandbox_mode: "workspace-write",
              reviewer: "user",
            });
          }
          if (path === "/api/edge/nodes") {
            return reply({
              nodes: [
                { id: "node_online", name: "mini-m2", status: "online" },
                { id: "node_offline", name: "studio-m3", status: "offline" },
                { id: "node_revoked", name: "mini-m4", status: "revoked" },
              ],
            });
          }
          if (path.endsWith("/execution-targets")) {
            return reply({
              session_id: path.split("/")[3]!,
              selected_target_id: "target-node_revoked-workspace",
              effective_target_id: "target-node_revoked-workspace",
              ready: false,
              reason: "selected_target_offline",
              targets: [
                {
                  id: "target-node_online-workspace",
                  name: "Edge Workspace",
                  kind: "edge_node",
                  provider_node_id: "node_online",
                  status: "online",
                  workspace_root: "/Users/me/.morphz/workspace",
                },
                {
                  id: "target-node_offline-workspace",
                  name: "studio-m3",
                  kind: "edge_node",
                  provider_node_id: "node_offline",
                  status: "offline",
                  workspace_root: "/Users/me/.morphz/workspace",
                },
                {
                  id: "target-node_revoked-workspace",
                  name: "mini-m4",
                  kind: "edge_node",
                  provider_node_id: "node_revoked",
                  status: "offline",
                  workspace_root: "/Users/me/.morphz/workspace",
                },
              ],
            });
          }
          const sessionId = path.split("/")[3]!;
          return reply({
            id: sessionId,
            context_id: `mw-context-${namespace}`,
            permission_mode: "request_approval",
            sandbox_mode: null,
            default_target_id: "target-node_revoked-workspace",
          });
        },
      },
    );
    await cloudBridge.stop();
    const binding = domains.bindRuntime(cloudBridge);
    const application = new Application(store, {
      runtime: cloudBridge,
      platformWork: domains.work,
      workspaceChanges: domains.workspaceChanges,
    });
    const session = application.session(localAccess);
    try {
      const { dialogueId } = await session.ensurePlatformSpaces();
      const snapshot = await session.readSessionPermissions({
        projectId: dialogueId,
        conversationId: dialogueId,
      });
      assert.deepEqual(
        snapshot.targets.map((target) => ({
          id: target.id,
          name: target.name,
          status: target.status,
        })),
        [
          {
            id: "target-node_online-workspace",
            name: "mini-m2",
            status: "online",
          },
          {
            id: "target-node_offline-workspace",
            name: "studio-m3",
            status: "offline",
          },
        ],
      );
      assert.equal(snapshot.workspace.targetId, null);
      assert.equal(snapshot.workspace.ready, false);
      assert.equal(snapshot.workspace.reason, "selected_target_unavailable");
    } finally {
      await domains.unbindRuntime(binding.authority);
    }
  } finally {
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("readSessionPermissions 与 updateSessionPermissions 优先解析 Cloud Sandbox 与节点名称，避免暴露容器或节点 ID", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-perms-target-name-"));
  const store = new WorkspaceStore(join(directory, "transport.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, store);
  try {
    const { RuntimeBridge } =
      await import("../packages/application/src/runtime.js");
    const { Application } =
      await import("../packages/application/src/application.js");
    const namespace = randomUUID();
    let defaultTargetId: string | null = "target-node_sb_polluted-workspace";
    const cloudBridge = new RuntimeBridge(
      store,
      { url: "https://runtime.invalid", token: "tok", namespace },
      undefined,
      false,
      {
        allowCloudOwnerModelSettings: true,
        request: async (url, init) => {
          const path = new URL(
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url,
          ).pathname;
          const method = init?.method ?? "GET";
          const body =
            typeof init?.body === "string" ? JSON.parse(init.body) : null;
          const reply = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          if (path === "/api/admin/status") {
            return reply({
              model: "deepseek-flash",
              permission_mode: "request_approval",
              sandbox_mode: "workspace-write",
              reviewer: "user",
            });
          }
          if (path === "/api/edge/nodes") {
            return reply({
              nodes: [
                {
                  id: "node_sb_polluted",
                  name: "Cloud Sandbox",
                  status: "online",
                },
                { id: "node_dev", name: "Studio Mac", status: "online" },
                { id: "node_custom", name: "Workstation", status: "online" },
              ],
            });
          }
          if (path.endsWith("/execution-targets")) {
            return reply({
              session_id: path.split("/")[3]!,
              selected_target_id: defaultTargetId,
              effective_target_id: defaultTargetId,
              ready: true,
              reason: "ready",
              targets: [
                {
                  id: "target-node_sb_polluted-workspace",
                  name: "9f4e2a1b8c7d",
                  kind: "edge_node",
                  provider_node_id: "node_sb_polluted",
                  status: "online",
                  workspace_root: "/workspace",
                },
                {
                  id: "target-node_dev-workspace",
                  name: "node_dev",
                  kind: "edge_node",
                  provider_node_id: "node_dev",
                  status: "online",
                  workspace_root: "/Users/me/project",
                },
                {
                  id: "target-node_custom-workspace",
                  name: "Custom Target",
                  kind: "edge_node",
                  provider_node_id: "node_custom",
                  status: "online",
                  workspace_root: "/Users/me/custom",
                },
              ],
            });
          }
          if (path.endsWith("/policy") && method === "PATCH") {
            defaultTargetId = body.default_target_id ?? null;
            return reply({
              id: path.split("/")[3]!,
              context_id: `mw-context-${namespace}`,
              permission_mode: "request_approval",
              sandbox_mode: null,
              default_target_id: defaultTargetId,
            });
          }
          const sessionId = path.split("/")[3]!;
          return reply({
            id: sessionId,
            context_id: `mw-context-${namespace}`,
            permission_mode: "request_approval",
            sandbox_mode: null,
            default_target_id: defaultTargetId,
          });
        },
      },
    );
    await cloudBridge.stop();
    const binding = domains.bindRuntime(cloudBridge);
    const application = new Application(store, {
      runtime: cloudBridge,
      platformWork: domains.work,
      workspaceChanges: domains.workspaceChanges,
    });
    const session = application.session(localAccess);
    try {
      const { dialogueId } = await session.ensurePlatformSpaces();
      const first = await session.readSessionPermissions({
        projectId: dialogueId,
        conversationId: dialogueId,
      });
      assert.equal(
        first.workspace.targetId,
        "target-node_sb_polluted-workspace",
      );
      assert.equal(first.workspace.targetName, "Cloud Sandbox");
      assert.deepEqual(
        first.targets.map((target) => ({
          id: target.id,
          name: target.name,
        })),
        [
          {
            id: "target-node_sb_polluted-workspace",
            name: "Cloud Sandbox",
          },
          {
            id: "target-node_dev-workspace",
            name: "Studio Mac",
          },
          {
            id: "target-node_custom-workspace",
            name: "Custom Target",
          },
        ],
      );

      const switchedToCustom = await session.updateSessionPermissions({
        projectId: dialogueId,
        conversationId: dialogueId,
        defaultTargetId: "target-node_custom-workspace",
        expectedFingerprint: first.fingerprint!,
      });
      assert.equal(switchedToCustom.workspace.targetName, "Custom Target");

      const switchedBackToSandbox = await session.updateSessionPermissions({
        projectId: dialogueId,
        conversationId: dialogueId,
        defaultTargetId: "target-node_sb_polluted-workspace",
        expectedFingerprint: switchedToCustom.fingerprint!,
      });
      assert.equal(switchedBackToSandbox.workspace.targetName, "Cloud Sandbox");
      assert.equal(
        switchedBackToSandbox.targets.find(
          (target) => target.id === "target-node_dev-workspace",
        )?.name,
        "Studio Mac",
      );
    } finally {
      await domains.unbindRuntime(binding.authority);
    }
  } finally {
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("当 /api/edge/nodes 瞬时失败时，/workspace 下十六进制容器 ID 仍兜底识别为 Cloud Sandbox", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "morphz-perms-sandbox-fallback-"),
  );
  const store = new WorkspaceStore(join(directory, "transport.sqlite"), {
    mode: "transport",
  });
  const domains = await openApplicationDomainsHost(directory, store);
  try {
    const { RuntimeBridge } =
      await import("../packages/application/src/runtime.js");
    const { Application } =
      await import("../packages/application/src/application.js");
    const namespace = randomUUID();
    const containerId =
      "b9814f0c9c1627960bc03d66a3512714b65701b621dac54dbfc3d8d0a6cd8e18";
    const cloudBridge = new RuntimeBridge(
      store,
      { url: "https://runtime.invalid", token: "tok", namespace },
      undefined,
      false,
      {
        allowCloudOwnerModelSettings: true,
        request: async (url) => {
          const path = new URL(
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url,
          ).pathname;
          const reply = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          if (path === "/api/admin/status") {
            return reply({
              model: "deepseek-flash",
              permission_mode: "request_approval",
              sandbox_mode: "workspace-write",
              reviewer: "user",
            });
          }
          if (path === "/api/edge/nodes") {
            return reply({ error: "transient_failure" }, 500);
          }
          if (path.endsWith("/execution-targets")) {
            return reply({
              session_id: path.split("/")[3]!,
              selected_target_id: "target-node_sb_down-workspace",
              effective_target_id: "target-node_sb_down-workspace",
              ready: true,
              reason: "ready",
              targets: [
                {
                  id: "target-node_sb_down-workspace",
                  name: containerId,
                  kind: "edge_node",
                  provider_node_id: "node_sb_down",
                  status: "online",
                  workspace_root: "/workspace",
                },
              ],
            });
          }
          const sessionId = path.split("/")[3]!;
          return reply({
            id: sessionId,
            context_id: `mw-context-${namespace}`,
            permission_mode: "request_approval",
            sandbox_mode: null,
            default_target_id: "target-node_sb_down-workspace",
          });
        },
      },
    );
    await cloudBridge.stop();
    const binding = domains.bindRuntime(cloudBridge);
    const application = new Application(store, {
      runtime: cloudBridge,
      platformWork: domains.work,
      workspaceChanges: domains.workspaceChanges,
    });
    const session = application.session(localAccess);
    try {
      const { dialogueId } = await session.ensurePlatformSpaces();
      const snapshot = await session.readSessionPermissions({
        projectId: dialogueId,
        conversationId: dialogueId,
      });
      assert.equal(
        snapshot.workspace.targetId,
        "target-node_sb_down-workspace",
      );
      assert.equal(snapshot.workspace.targetName, "Cloud Sandbox");
      assert.equal(snapshot.targets[0]?.name, "Cloud Sandbox");
    } finally {
      await domains.unbindRuntime(binding.authority);
    }
  } finally {
    await domains.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("休眠沙盒和在线节点的建议遵守现有会话选择，不写入会话", async () => {
  const scenarios = [
    {
      name: "休眠容器哈希沙盒可作为请求默认",
      reason: "no_ready_targets",
      initialTargetId: null as string | null,
      targets: [
        {
          id: "target-sb-1",
          name: "a1b2c3d4e5f6a7b8c9d0",
          kind: "edge_node",
          provider_node_id: "node_sb_sleep",
          status: "offline",
          workspace_root: "/workspace",
        },
      ],
      defaultForInput: "target-sb-1",
    },
    {
      name: "同时存在在线本地节点与沙盒时优先绑定在线本地节点",
      reason: "explicit_selection_required",
      initialTargetId: null as string | null,
      targets: [
        {
          id: "target-sb-1",
          name: "Cloud Sandbox",
          kind: "edge_node",
          provider_node_id: "node_sb",
          status: "online",
          workspace_root: "/workspace",
        },
        {
          id: "target-local-1",
          name: "Mac Studio",
          kind: "edge_node",
          provider_node_id: "node_local",
          status: "online",
          workspace_root: "/Users/me",
        },
      ],
      defaultForInput: "target-local-1",
    },
    {
      name: "已有选中目标时不覆盖",
      reason: "ready",
      initialTargetId: "target-local-1",
      targets: [
        {
          id: "target-local-1",
          name: "Mac Studio",
          kind: "edge_node",
          provider_node_id: "node_local",
          status: "online",
          workspace_root: "/Users/me",
        },
      ],
      defaultForInput: "target-local-1",
    },
  ];

  for (const scenario of scenarios) {
    const directory = mkdtempSync(join(tmpdir(), "morphz-perms-autobind-"));
    const store = new WorkspaceStore(join(directory, "transport.sqlite"), {
      mode: "transport",
    });
    const domains = await openApplicationDomainsHost(directory, store);
    try {
      const { RuntimeBridge } =
        await import("../packages/application/src/runtime.js");
      const { Application } =
        await import("../packages/application/src/application.js");
      const namespace = randomUUID();
      let defaultTargetId = scenario.initialTargetId;
      let patchCalls = 0;
      const cloudBridge = new RuntimeBridge(
        store,
        { url: "https://runtime.invalid", token: "tok", namespace },
        undefined,
        false,
        {
          allowCloudOwnerModelSettings: true,
          request: async (url, init) => {
            const path = new URL(
              typeof url === "string"
                ? url
                : url instanceof URL
                  ? url.href
                  : url.url,
            ).pathname;
            const method = init?.method ?? "GET";
            const body =
              typeof init?.body === "string" ? JSON.parse(init.body) : null;
            const reply = (value: unknown, status = 200) =>
              new Response(JSON.stringify(value), {
                status,
                headers: { "Content-Type": "application/json" },
              });
            if (path === "/api/admin/status") {
              return reply({
                model: "deepseek-flash",
                permission_mode: "request_approval",
                sandbox_mode: "workspace-write",
                reviewer: "user",
              });
            }
            if (path === "/api/edge/nodes") {
              return reply({ nodes: [] });
            }
            if (path.endsWith("/execution-targets")) {
              return reply({
                session_id: path.split("/")[3]!,
                selected_target_id: defaultTargetId,
                effective_target_id: defaultTargetId,
                ready: defaultTargetId != null,
                reason: scenario.reason,
                targets: scenario.targets,
              });
            }
            if (path.endsWith("/policy") && method === "PATCH") {
              patchCalls++;
              defaultTargetId = body.default_target_id ?? null;
            }
            return reply({
              id: path.split("/")[3]!,
              context_id: `mw-context-${namespace}`,
              permission_mode: "request_approval",
              sandbox_mode: null,
              default_target_id: defaultTargetId,
            });
          },
        },
      );
      await cloudBridge.stop();
      const binding = domains.bindRuntime(cloudBridge);
      const application = new Application(store, {
        runtime: cloudBridge,
        platformWork: domains.work,
        workspaceChanges: domains.workspaceChanges,
      });
      const session = application.session(localAccess);
      try {
        const { dialogueId } = await session.ensurePlatformSpaces();
        const snapshot = await session.readSessionPermissions({
          projectId: dialogueId,
          conversationId: dialogueId,
        });
        assert.equal(
          snapshot.workspace.targetId ?? snapshot.suggestedTargetId,
          scenario.defaultForInput,
          scenario.name,
        );
        assert.equal(snapshot.workspace.targetId, scenario.initialTargetId);
        assert.equal(patchCalls, 0, scenario.name);
      } finally {
        await domains.unbindRuntime(binding.authority);
      }
    } finally {
      await domains.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("resolveAutoSandboxDecision 准确处理单沙盒切换、自动启用与用户停用抑制", async () => {
  const { resolveAutoSandboxDecision } =
    await import("../apps/web/src/auto-sandbox-policy.js");
  assert.deepEqual(
    resolveAutoSandboxDecision({
      cloudWorkspace: false,
      canUpdate: true,
      targets: [],
    }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveAutoSandboxDecision({
      cloudWorkspace: true,
      canUpdate: true,
      targets: [],
      desktopEdgeBusy: true,
    }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveAutoSandboxDecision({
      cloudWorkspace: true,
      canUpdate: true,
      targets: [],
      suppressedByUser: true,
    }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveAutoSandboxDecision({
      cloudWorkspace: true,
      canUpdate: true,
      targets: [],
    }),
    { kind: "enable_sandbox" },
  );
  assert.deepEqual(
    resolveAutoSandboxDecision({
      cloudWorkspace: true,
      canUpdate: true,
      targets: [
        {
          id: "target-sb",
          name: "9f4e2a1b8c7d1234",
          status: "offline",
          workspaceRoot: "/workspace",
        },
      ],
    }),
    { kind: "bind_target", targetId: "target-sb" },
  );
  assert.deepEqual(
    resolveAutoSandboxDecision({
      cloudWorkspace: true,
      canUpdate: true,
      targets: [
        {
          id: "target-sb",
          name: "Cloud Sandbox",
          status: "online",
          workspaceRoot: "/workspace",
        },
        {
          id: "target-mac",
          name: "Studio Mac",
          status: "online",
          workspaceRoot: "/Users/me",
        },
      ],
    }),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveAutoSandboxDecision({
      cloudWorkspace: true,
      canUpdate: true,
      manualOverride: true,
      targets: [
        {
          id: "target-sb",
          name: "Cloud Sandbox",
          status: "online",
          workspaceRoot: "/workspace",
        },
      ],
    }),
    { kind: "none" },
  );
});

test("迟到的沙盒状态不能在原会话或用户授权已经变化后开启沙盒", async () => {
  const { autoEnableCloudSandboxIfCurrent } =
    await import("../apps/web/src/auto-sandbox-policy.js");
  const disabled = {
    available: true,
    enabled: false,
    running: false,
    nodeId: null,
    quota: {
      sandboxEnabled: true,
      maxSandboxes: 1,
      allowedSandboxInstanceTypes: [],
    },
  };
  let current = true;
  let writes = 0;
  const enable = async () => {
    writes++;
    return { ...disabled, enabled: true };
  };
  let resolveStatus!: (value: typeof disabled) => void;
  const pending = new Promise<typeof disabled>((resolve) => {
    resolveStatus = resolve;
  });
  const request = autoEnableCloudSandboxIfCurrent(
    () => current,
    () => pending,
    enable,
  );
  current = false;
  resolveStatus(disabled);
  assert.equal(await request, "stale");
  assert.equal(writes, 0);
  assert.equal(
    await autoEnableCloudSandboxIfCurrent(
      () => current,
      () => assert.fail("the old owner should not even read sandbox status"),
      enable,
    ),
    "stale",
  );
  current = true;
  assert.equal(
    await autoEnableCloudSandboxIfCurrent(
      () => current,
      async () => ({ ...disabled, enabled: true }),
      enable,
    ),
    "already_enabled",
  );
  assert.equal(writes, 0);
  assert.equal(
    await autoEnableCloudSandboxIfCurrent(
      () => current,
      async () => disabled,
      enable,
    ),
    "enabled",
  );
  assert.equal(writes, 1);
});
