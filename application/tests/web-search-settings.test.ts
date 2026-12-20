import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { createAppServer } from "../apps/service/src/http.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { LocalApplicationConnection } from "../packages/application/src/local-connection.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import {
  runtimeAgentTools,
  type HostInvocation,
} from "../packages/application/src/agent-tools.js";
import { localAccess } from "../packages/core/src/model.js";
import { WebSearch } from "../packages/application/src/web-search.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import {
  webSearchSettingsSchema,
  type WebSearchSettingsCommand,
} from "../packages/core/src/web-search-settings.js";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import {
  PlatformStore,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";
import { WebSearchCredentials } from "../packages/platform/src/web-search-credentials.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import {
  platformV14Hash,
  platformV14Sql,
} from "./fixtures/platform-schema-history.js";

const fakeKey = "fixture-search-key-only-not-a-real-key";
const masterKey = "ac".repeat(32);
const now = "2026-12-12T00:00:00Z";
const token = (credential: string) => ({ credential });
const alice = token("human:tenant-a:alice");
const bob = token("human:tenant-a:bob");
const otherAlice = token("human:tenant-b:alice");
const agent = token("agent:tenant-a:alice");
function newKey(
  overrides: Partial<
    Extract<WebSearchSettingsCommand, { action: "save-key" }>
  > = {},
) {
  return {
    action: "save-key" as const,
    commandId: randomUUID(),
    expectedRevision: 0,
    provider: "deepseek" as const,
    apiKey: fakeKey,
    ...overrides,
  };
}

const verifier: PlatformAuthorityVerifier = {
  async resolveActor({ credential }) {
    const [kind, tenantId, principalId] = credential.split(":");
    if (!tenantId || !principalId) return null;
    if (kind === "human")
      return {
        tenantId,
        principalId,
        actantId: principalId,
        kind,
        runtimeInputId: null,
      };
    if (kind === "agent")
      return {
        tenantId,
        principalId,
        actantId: "worker",
        kind,
        runtimeInputId: "accepted-input",
        initiatingHumanActantId: principalId,
        scopeProjectId: "project-fixture",
      };
    return null;
  },
  async resolveActant({ actantId }) {
    return actantId === "worker"
      ? { principalId: "worker-principal", kind: "agent" }
      : null;
  },
  async resolveProjectAgent() {
    return { principalId: "worker-principal", actantId: "worker" };
  },
  async verifyApplicationObject() {
    return false;
  },
};

for (const backend of ["sqlite", "postgres"] as const) {
  test(
    `Platform ${backend} upgrades channel v14 to the current schema, preserves accounts, and isolates web search`,
    {
      skip: backend === "postgres" && !process.env.MORPHZ_TEST_POSTGRES_URL,
    },
    async () => {
      assert.equal(schemaHash(platformV14Sql), platformV14Hash);
      const directory = mkdtempSync(join(tmpdir(), "morphz-search-settings-"));
      const path = join(directory, "platform.sqlite");
      const connectionString = process.env.MORPHZ_TEST_POSTGRES_URL!;
      const schema = `morphz_test_search_${randomUUID().replaceAll("-", "")}`;
      const pool =
        backend === "postgres" ? new Pool({ connectionString }) : undefined;
      let primary: PlatformStore | undefined;
      let second: PlatformStore | undefined;
      const ddl =
        platformV14Sql +
        "CREATE TABLE platform_schema_version(version BIGINT PRIMARY KEY CHECK(version > 0),schema_sha256 TEXT NOT NULL);" +
        `INSERT INTO platform_schema_version VALUES(14,'${platformV14Hash}');
          INSERT INTO tenants VALUES('tenant-a','${now}');
          INSERT INTO navigation_heads(tenant_id,revision,channels_revision) VALUES('tenant-a',9,7);
          INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at)
            VALUES('tenant-a','channel-project','dialogue','alice','渠道原项目',3,'${now}','${now}');
          INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at)
            VALUES('tenant-a','channel-conversation','channel-project','named','渠道原对话',2,'${now}','${now}');
          INSERT INTO channel_accounts(tenant_id,account_id,owner_principal_id,channel,external_account_id,display_name,credential_ref,status,conversation_id,revision,created_at,updated_at)
            VALUES('tenant-a','channel-account','alice','feishu','channel-external','原有飞书','fixture-reference','paused','channel-conversation',6,'${now}','${now}');
        `;
      try {
        if (pool) {
          await pool.query(`CREATE SCHEMA "${schema}"`);
          await pool.query(
            `BEGIN; SET LOCAL search_path TO "${schema}", pg_catalog; ${ddl}; COMMIT`,
          );
        } else {
          const initial = new DatabaseSync(path);
          try {
            initial.exec(ddl);
          } finally {
            initial.close();
          }
        }
        const connect = () =>
          pool
            ? PlatformStore.postgres({ connectionString, schema }, verifier)
            : PlatformStore.sqlite(path, verifier);
        primary = await connect();
        second = await connect();
        const channel = (await second.listChannelAccounts(alice)).accounts[0];
        assert.equal(channel?.accountId, "channel-account");
        assert.equal(channel?.displayName, "原有飞书");
        assert.equal(channel?.revision, 6);
        assert.equal(channel?.conversationId, "channel-conversation");
        await primary.provisionTenant("tenant-a", now);
        await primary.provisionTenant("tenant-b", now);
        const initial = await second.readWebSearchSettings(alice);
        assert.deepEqual(
          initial.map((v) => [v.enabled, v.hasApiKey, v.revision]),
          [
            [false, false, 0],
            [false, false, 0],
            [false, false, 0],
          ],
        );
        const calls: Array<{
          provider: string;
          key: string;
          query: string;
          limit: number;
        }> = [];
        const credentials = new WebSearchCredentials(undefined, masterKey);
        const source = new WebSearch(
          second,
          new WebSearchCredentials(undefined, masterKey),
          async (provider, apiKey, query, limit) => {
            calls.push({ provider, key: apiKey, query, limit });
            return {
              protocol: 1,
              source: `host:${provider}`,
              status: "ok",
              hits: [],
            };
          },
        );
        await primary.createProject(alice, {
          commandId: randomUUID(),
          projectId: "project-fixture",
          title: "设置回归项目",
        });
        assert.equal(
          (await source.search(agent, "deepseek", "query", 3)).status,
          "disabled",
        );
        assert.deepEqual(
          await second.enabledWebSearchProvidersForInvocation(agent),
          [],
        );
        await assert.rejects(
          second.enabledWebSearchProvidersForInvocation(
            token("agent:tenant-a:bob"),
          ),
          /无权访问/,
        );
        await assert.rejects(
          second.enabledWebSearchProvidersForInvocation(alice),
          /发起人/,
        );
        await assert.rejects(
          source.search(token("agent:tenant-a:bob"), "deepseek", "query", 3),
          /无权访问/,
        );
        await assert.rejects(second.readWebSearchSettings(agent), /本人/);
        await assert.rejects(
          primary.updateWebSearchSettings(
            agent,
            newKey(),
            credentials,
            () => {},
          ),
          /本人/,
        );
        const toggle = (enabled: boolean, expectedRevision: number) => ({
          action: "toggle",
          provider: "deepseek",
          commandId: randomUUID(),
          expectedRevision,
          enabled,
        });
        await assert.rejects(
          primary.updateWebSearchSettings(
            alice,
            toggle(true, 0),
            credentials,
            () => {},
          ),
          /先保存/,
        );
        const command = newKey();
        assert.equal(calls.length, 0);
        const accept = await primary.updateWebSearchSettings(
          alice,
          command,
          credentials,
          () => {},
        );
        assert.deepEqual(accept, {
          provider: "deepseek",
          enabled: false,
          hasApiKey: true,
          revision: 1,
        });
        assert.deepEqual(
          await second.updateWebSearchSettings(
            alice,
            command,
            credentials,
            () => {},
          ),
          accept,
        );
        await assert.rejects(
          second.updateWebSearchSettings(
            alice,
            { ...command, apiKey: "fixture-different-key" },
            credentials,
            () => {},
          ),
          /已经用于/,
        );
        assert.deepEqual(await second.readWebSearchSettings(bob), initial);
        assert.deepEqual(
          await second.readWebSearchSettings(otherAlice),
          initial,
        );
        const contenders = await Promise.allSettled([
          primary.updateWebSearchSettings(
            alice,
            toggle(true, 1),
            credentials,
            () => {},
          ),
          second.updateWebSearchSettings(
            alice,
            toggle(true, 1),
            credentials,
            () => {},
          ),
        ]);
        assert.equal(
          contenders.filter((v) => v.status === "fulfilled").length,
          1,
        );
        assert.equal(
          (await source.search(agent, "deepseek", "query", 3)).status,
          "ok",
        );
        assert.deepEqual(
          await second.enabledWebSearchProvidersForInvocation(agent),
          ["deepseek"],
        );
        assert.deepEqual(await source.enabledSources(agent), ["host:deepseek"]);
        await assert.rejects(
          second.enabledWebSearchProvidersForInvocation(
            token("agent:tenant-b:alice"),
          ),
          /无权访问/,
        );
        assert.deepEqual(calls, [
          { provider: "deepseek", key: fakeKey, query: "query", limit: 3 },
        ]);
        assert.equal(
          (await source.search(agent, "exa", "query", 3)).status,
          "disabled",
        );
        const unavailable = new WebSearch(
          second,
          new WebSearchCredentials(undefined, "bb".repeat(32)),
          async () => {
            throw new Error("must not make an outbound call");
          },
        );
        assert.equal(
          (await unavailable.search(agent, "deepseek", "query", 3)).status,
          "credentials_unavailable",
        );
        const sql =
          "SELECT sealed_key FROM web_search_settings WHERE tenant_id='tenant-a' AND principal_id='alice' AND provider='deepseek' AND enabled=1";
        if (pool) {
          const conn = await pool.connect();
          try {
            await conn.query(
              `BEGIN; SET LOCAL search_path TO "${schema}", pg_catalog`,
            );
            const migration = (await conn.query(
              "SELECT version,schema_sha256 FROM platform_schema_version",
            )).rows[0];
            assert.equal(Number(migration.version), 29);
            assert.equal(migration.schema_sha256, schemaHash(platformSchemaSql));
            const nav = (await conn.query(
              "SELECT channels_revision FROM navigation_heads WHERE tenant_id='tenant-a'",
            )).rows[0];
            assert.equal(Number(nav.channels_revision), 7);
            const plan = await conn.query("EXPLAIN " + sql);
            assert.match(
              plan.rows.map((row) => row["QUERY PLAN"]).join("\n"),
              /Index Scan using web_search_settings_pkey/,
            );
            const listSql =
              "SELECT provider FROM web_search_settings WHERE tenant_id='tenant-a' AND principal_id='alice' AND provider IN ('exa','firecrawl','deepseek') AND enabled=1 AND sealed_key IS NOT NULL LIMIT 3";
            const listPlan = await conn.query("EXPLAIN " + listSql);
            assert.match(
              listPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"),
              /Index Scan using web_search_settings_pkey/,
            );
            const { rows } = await conn.query(sql);
            assert.ok(
              rows[0].sealed_key && !rows[0].sealed_key.includes(fakeKey),
            );
            const receipts = await conn.query(
              "SELECT * FROM command_receipts WHERE command_id=$1",
              [command.commandId],
            );
            assert.equal(
              JSON.stringify(receipts.rows).includes(fakeKey),
              false,
            );
          } finally {
            await conn.query("ROLLBACK");
            conn.release();
          }
        } else {
          const sqlite = new DatabaseSync(path, { readOnly: true });
          try {
            const migration = sqlite.prepare(
              "SELECT version,schema_sha256 FROM platform_schema_version",
            ).get();
            assert.equal(migration?.version, 29);
            assert.equal(migration?.schema_sha256, schemaHash(platformSchemaSql));
            const nav = sqlite.prepare(
              "SELECT channels_revision FROM navigation_heads WHERE tenant_id='tenant-a'",
            ).get();
            assert.equal(nav?.channels_revision, 7);
            assert.match(
              JSON.stringify(sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all()),
              /SEARCH web_search_settings USING INDEX/,
            );
            const listSql =
              "SELECT provider FROM web_search_settings WHERE tenant_id='tenant-a' AND principal_id='alice' AND provider IN ('exa','firecrawl','deepseek') AND enabled=1 AND sealed_key IS NOT NULL LIMIT 3";
            assert.match(
              JSON.stringify(
                sqlite.prepare("EXPLAIN QUERY PLAN " + listSql).all(),
              ),
              /SEARCH web_search_settings USING INDEX/,
            );
            const row = sqlite.prepare(sql).get();
            assert.ok(
              typeof row?.sealed_key === "string" &&
                !row.sealed_key.includes(fakeKey),
            );
            assert.equal(
              JSON.stringify(
                sqlite
                  .prepare("SELECT * FROM command_receipts WHERE command_id=?")
                  .get(command.commandId),
              ).includes(fakeKey),
              false,
            );
          } finally {
            sqlite.close();
          }
        }
        await primary.updateWebSearchSettings(
          alice,
          toggle(false, 2),
          credentials,
          () => {},
        );
        assert.equal(
          (await source.search(agent, "deepseek", "query", 3)).status,
          "disabled",
        );
        assert.deepEqual(
          await second.enabledWebSearchProvidersForInvocation(agent),
          [],
        );
        assert.ok((await second.readWebSearchSettings(alice))[2]!.hasApiKey);
        await primary.updateWebSearchSettings(
          alice,
          toggle(true, 3),
          credentials,
          () => {},
        );
        const removed = await second.updateWebSearchSettings(
          alice,
          {
            action: "remove-key",
            provider: "deepseek",
            expectedRevision: 4,
            commandId: randomUUID(),
          },
          credentials,
          () => {},
        );
        assert.deepEqual(removed, {
          provider: "deepseek",
          enabled: false,
          hasApiKey: false,
          revision: 5,
        });
        assert.equal(
          (await source.search(agent, "deepseek", "query", 3)).status,
          "disabled",
        );
        assert.deepEqual(
          await second.enabledWebSearchProvidersForInvocation(agent),
          [],
        );
        assert.equal(calls.length, 1);
      } finally {
        await second?.close();
        await primary?.close();
        if (pool) {
          await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          await pool.end();
        }
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
}

test("authentic Web and Desktop settings transports share the same redacted state and stable receipts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-search-clients-"));
  const workspace = new WorkspaceStore(join(directory, "workspace.sqlite"));
  const domains = await openApplicationDomainsHost(directory, workspace);
  const settings = { webSearch: domains.webSearch };
  const bridge = new LocalApplicationConnection(
    new Application(workspace, settings),
  );
  const server = createAppServer(workspace, {
    port: 0,
    webRoot: "/nonexistent",
    ...settings,
  });
  try {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const http = new HttpApplicationClient(origin);
    const { csrfToken } = (await http.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const { csrfToken: localToken } = (await bridge.call(
      "platform.bootstrap",
    )) as { csrfToken: string };
    const web = { identityGeneration: csrfToken };
    const desktop = { identityGeneration: localToken };
    const read = () => http.call("web-search-settings.read", undefined, web);
    const privateFile = join(directory, "web-search-credentials.key");
    await assert.rejects(
      http.call("web-search-settings.read", undefined, { identityGeneration: "wrong" }),
      /身份已切换/,
    );
    assert.equal(existsSync(privateFile), false);
    assert.equal(
      webSearchSettingsSchema.parse(await read()).sources[0].enabled,
      false,
    );
    assert.equal(existsSync(privateFile), false);
    const command = newKey({ provider: "exa" });
    const rejected = await fetch(origin + "/api/platform/web-search-settings", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(command),
    });
    assert.equal(rejected.status, 403);
    assert.equal(existsSync(privateFile), false);
    await assert.rejects(
      bridge.call("web-search-settings.update", command, {
        identityGeneration: "wrong",
      }),
      /身份已切换/,
    );
    const save = await bridge.call(
      "web-search-settings.update",
      command,
      desktop,
    );
    assert.deepEqual(save, {
      provider: "exa",
      enabled: false,
      hasApiKey: true,
      revision: 1,
    });
    if (process.platform !== "win32")
      assert.equal(statSync(privateFile).mode & 0o777, 0o600);
    const snapshot = await read();
    assert.deepEqual(webSearchSettingsSchema.parse(snapshot).sources[0], save);
    assert.equal(JSON.stringify(snapshot).includes(fakeKey), false);
    assert.deepEqual(
      await http.call("web-search-settings.update", command, web),
      save,
    );
    await assert.rejects(
      http.call(
        "web-search-settings.update",
        {
          ...command,
          apiKey: fakeKey + "\ninvalid",
        },
        web,
      ),
      (error: unknown) =>
        error instanceof Error && !error.message.includes(fakeKey),
    );
    const enabled = {
      action: "toggle",
      provider: "exa",
      enabled: true,
      expectedRevision: 1,
      commandId: randomUUID(),
    };
    assert.deepEqual(
      await http.call("web-search-settings.update", enabled, web),
      {
        provider: "exa",
        enabled: true,
        hasApiKey: true,
        revision: 2,
      },
    );
    assert.equal(
      webSearchSettingsSchema.parse(
        await bridge.call("web-search-settings.read", undefined, desktop),
      ).sources[0].enabled,
      true,
    );
  } finally {
    server.closeStreams();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await domains.close();
    workspace.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the actual Host callback consumes only the author of a Runtime-verified input and sees live disable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-search-callback-"));
  const workspace = new WorkspaceStore(join(directory, "workspace.sqlite"));
  const domains = await openApplicationDomainsHost(directory, workspace);
  const namespace = randomUUID();
  const projectId = randomUUID();
  const inputId = randomUUID();
  const invocation: HostInvocation = {
    job_id: "search-job",
    tool_call_id: "search-call",
    target_id: "target-default",
    context_id: `mw-context-${namespace}`,
    session_id: "session-one",
    thread_id: "thread-one",
    agent_id: "agent-one",
    principal_id: "runtime-personal",
  };
  let author = localAccess.actantId;
  const runtime = new RuntimeBridge(
    workspace,
    {
      url: "http://127.0.0.1:65476",
      token: "fixture-runtime-token",
      namespace,
    },
    undefined,
    false,
    {
      async request(url) {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/principal"))
          return Response.json({
            session_id: invocation.session_id,
            context_id: invocation.context_id,
            principal_id: invocation.principal_id,
          });
        assert.ok(path.endsWith("/threads/thread-one/input-source"), path);
        const ids = {
          session_id: invocation.session_id,
          context_id: invocation.context_id,
        };
        return Response.json({
          thread: {
            ...ids,
            id: invocation.thread_id,
            agent_id: invocation.agent_id,
            root_turn_id: "input-event",
            initiating_principal_id: invocation.principal_id,
          },
          source: {
            kind: "input",
            root_thread_id: invocation.thread_id,
            input_event: {
              id: "input-event",
              actor: "Session-Client",
              type: "session_message",
              topic: "chat/user_message",
              payload: {
                ...ids,
                principal_id: invocation.principal_id,
                client_message_id: inputId,
                session_io: {
                  request: {
                    io_version: "1",
                    client_message_id: inputId,
                    message: {
                      format: { id: "morphz.application.input", version: "1" },
                      content: {
                        encoding: "json",
                        value: {
                          type: "object",
                          value: {
                            input_id: { type: "string", value: inputId },
                            workspace_id: { type: "string", value: projectId },
                            author_actant_id: { type: "string", value: author },
                            private_text_never_forwarded: {
                              type: "string",
                              value: "private input",
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        });
      },
    },
  );
  const credentials = new WebSearchCredentials(directory);
  const outbound: unknown[] = [];
  const search = new WebSearch(
    domains.content.platform,
    credentials,
    async (provider, key, query, limit) => {
      outbound.push({ provider, key, query, limit });
      return {
        protocol: 1,
        source: `host:${provider}`,
        status: "ok",
        hits: [],
      };
    },
  );
  const bookmarkAgent = domains.bindRuntime(runtime);
  const tools = runtimeAgentTools(
    runtime,
    "fixture-host-token",
    {
      authority: bookmarkAgent.authority,
      work: domains.work.service,
      content: domains.content,
      reader: domains.reader.service,
    },
    { webSearch: search },
  );
  const request = {
    protocol: 1,
    tool: "host_morphz",
    invocation,
    arguments: {
      action: "native-search",
      search: {
        protocol: 1,
        source: "host:deepseek",
        query: "故宫 开放时间",
        limit: 2,
      },
    },
  };
  const listRequest = {
    protocol: 1,
    tool: "host_morphz",
    invocation,
    arguments: {
      action: "native-search-sources",
      sources: { protocol: 1 },
    },
  };
  try {
    await domains.work.authority.withSession(
      localAccess,
      () => {},
      (human) =>
        domains.content.platform.createProject(human, {
          commandId: randomUUID(),
          projectId,
          title: "公网搜索回归",
        }),
    );
    const human = new Application(workspace, {
      webSearch: domains.webSearch,
    }).session(localAccess);
    assert.deepEqual(await tools.call(listRequest), {
      protocol: 1,
      sources: [],
    });
    assert.deepEqual(await tools.call(request), {
      protocol: 1,
      source: "host:deepseek",
      status: "disabled",
      hits: [],
    });
    await human.updateWebSearchSettings(newKey());
    assert.deepEqual(await tools.call(listRequest), {
      protocol: 1,
      sources: [],
    });
    await human.updateWebSearchSettings({
      action: "toggle",
      provider: "deepseek",
      expectedRevision: 1,
      enabled: true,
      commandId: randomUUID(),
    });
    assert.deepEqual(await tools.call(listRequest), {
      protocol: 1,
      sources: ["host:deepseek"],
    });
    await assert.rejects(async () =>
      tools.call({
        ...listRequest,
        invocation: { ...invocation, context_id: "foreign-context" },
      }),
    );
    await assert.rejects(async () =>
      tools.call({
        ...request,
        invocation: { ...invocation, context_id: "foreign-context" },
      }),
    );
    author = "unverified-human";
    await assert.rejects(async () => tools.call(listRequest), /身份已失效/);
    await assert.rejects(async () => tools.call(request), /身份已失效/);
    assert.deepEqual(outbound, []);
    author = localAccess.actantId;
    assert.deepEqual(await tools.call(request), {
      protocol: 1,
      source: "host:deepseek",
      status: "ok",
      hits: [],
    });
    await human.updateWebSearchSettings({
      action: "toggle",
      provider: "deepseek",
      expectedRevision: 2,
      enabled: false,
      commandId: randomUUID(),
    });
    assert.deepEqual(await tools.call(listRequest), {
      protocol: 1,
      sources: [],
    });
    assert.deepEqual(await tools.call(request), {
      protocol: 1,
      source: "host:deepseek",
      status: "disabled",
      hits: [],
    });
    assert.deepEqual(outbound, [
      { provider: "deepseek", key: fakeKey, query: "故宫 开放时间", limit: 2 },
    ]);
  } finally {
    await runtime.stop();
    await domains.close();
    workspace.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
