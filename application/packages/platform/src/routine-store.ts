import { createHash } from "node:crypto";
import { z } from "zod";
import {
  routineAppId,
  routineSpecSchema,
  routineRequestSchema,
  type RoutineSpec,
  type RoutineWrite,
} from "../../core/src/routine.js";
import { DomainError } from "../../core/src/model.js";
import { type SqlQuery } from "../../storage/src/sql.js";
import { routineScheduleAdmissionSchema } from "./task-run-admission.js";

const spec = routineSpecSchema;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const binding = z.object({ scheduleId: id, threadId: id });
const pending = z.object({
  key: id,
  hash: z.string(),
  command: routineRequestSchema,
  actorId: id,
  inputId: id.nullable(),
  at: z.string(),
  scheduleId: id,
});
const record = z.object({
  id,
  projectId: id,
  createdAt: z.string(),
  inputId: id.nullable(),
  spec,
  binding: binding.nullable(),
  pending: pending.nullable(),
});
export type RoutineRecord = z.infer<typeof record> & { revision: number };
type Owner = {
  tenantId: string;
  principalId: string;
  actantId: string;
  runtimeInputId: string | null;
  scopeProjectId?: string;
};
type Stored = { value_json: string; revision: number | string };
const digest = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function decode(row: Stored): RoutineRecord {
  return {
    ...record.parse(JSON.parse(row.value_json)),
    revision: Number(row.revision),
  };
}
function conflict(): never {
  throw new DomainError("conflict", "日常安排已更新，请刷新后重试。");
}
export function routineColumn(
  pg: boolean,
  alias: string,
  key: "projectId" | "title" | "inputId",
) {
  const nested = key === "title";
  return pg
    ? "(" +
        alias +
        ".value_json::jsonb" +
        (nested ? "->'spec'" : "") +
        "->>'" +
        key +
        "')"
    : "json_extract(" +
        alias +
        ".value_json, '$." +
        (nested ? "spec." : "") +
        key +
        "')";
}

export function parseRoutineRecord(row: Stored): RoutineRecord {
  return decode(row);
}
export function parseRoutineLease(valueJson: string): z.infer<typeof lease> {
  return lease.parse(JSON.parse(valueJson));
}
export function routineProjectScope(projectId: string): string {
  return projectScope(projectId);
}

// A project retirement must also account for scheduled work outside Tasks.
// Keep only execution references under the existing app-private scope index.
const projectScope = (project: string) => "project:" + project;
const lease = z.object({
  actantId: z.string(),
  runtime: binding.extend({ sessionId: id }).nullable(),
});
export async function routineRetirementPage(
  q: SqlQuery,
  tenantId: string,
  projectId: string,
  after?: { principalId: string; key: string },
) {
  const rows = await q.all<{
    principal_id: string;
    store_key: string;
    value_json: string;
  }>(
    `SELECT m.principal_id,a.store_key,a.value_json
      FROM project_members m JOIN app_private_store a
        ON a.tenant_id=m.tenant_id AND a.principal_id=m.principal_id
        AND a.app_id=? AND a.scope_key=?
      WHERE m.tenant_id=? AND m.project_id=? AND (m.principal_id,a.store_key)>(?,?)
      ORDER BY m.principal_id,a.store_key LIMIT 16`,
    [
      routineAppId,
      projectScope(projectId),
      tenantId,
      projectId,
      after?.principalId ?? "",
      after?.key ?? "",
    ],
  );
  return rows.map((r) => ({
    key: r.store_key,
    principalId: r.principal_id,
    ...lease.parse(JSON.parse(r.value_json)),
  }));
}

/** Only constructed inside an authorized Platform transaction. No transport
 * or model can supply the owner, source, execution thread or storage scope. */
export class RoutineRepository {
  private get scope() {
    return [this.actor.tenantId, routineAppId, this.actor.principalId];
  }
  constructor(
    private q: SqlQuery,
    private actor: Owner,
    private pg: boolean,
    private ensureProject: (project: string) => Promise<void>,
  ) {}
  private async allow(project: string) {
    if (this.actor.scopeProjectId && project !== this.actor.scopeProjectId)
      throw new DomainError("forbidden", "只能管理当前项目的日常安排。");
    await this.ensureProject(project);
  }
  async list(after: string | undefined, limit: number) {
    const { tenantId, principalId, scopeProjectId } = this.actor;
    if (scopeProjectId) await this.allow(scopeProjectId);
    const rows = await this.q.all<Stored>(
      `SELECT a.value_json,a.revision FROM app_private_store a
       WHERE a.tenant_id=? AND a.app_id=? AND a.principal_id=? AND a.scope_key='rules' AND a.store_key>?
       AND EXISTS (SELECT 1 FROM projects p JOIN project_members m ON m.tenant_id=p.tenant_id AND m.project_id=p.project_id
         WHERE p.tenant_id=? AND m.principal_id=? AND p.project_id=${routineColumn(this.pg, "a", "projectId")}
         AND p.archived_at IS NULL AND p.deleted_at IS NULL ${scopeProjectId ? "AND p.project_id=?" : ""})
       ORDER BY a.store_key LIMIT ?`,
      [
        ...this.scope,
        after ?? "",
        tenantId,
        principalId,
        ...(scopeProjectId ? [scopeProjectId] : []),
        limit + 1,
      ],
    );
    const items = rows.slice(0, limit).map(decode);
    return {
      items,
      next: rows.length > limit ? items[items.length - 1]!.id : null,
    };
  }
  private async read(scope: string, key: string) {
    return (
      await this.q.all<Stored>(
        "SELECT value_json,revision FROM app_private_store WHERE tenant_id=? AND app_id=? AND principal_id=? AND scope_key=? AND store_key=?",
        [...this.scope, scope, key],
      )
    )[0];
  }
  async get(key: string) {
    const result = await this.read("rules", key);
    if (!result) throw new DomainError("not_found", "这项日常不存在或无权访问。");
    const row = decode(result);
    await this.allow(row.projectId);
    return row;
  }
  private async insert(scope: string, key: string, value: unknown) {
    return (
      (await this.q.change(
        `INSERT INTO app_private_store(tenant_id,app_id,principal_id,scope_key,store_key,value_json,revision,updated_at)
       VALUES(?,?,?,?,?,?,1,?) ON CONFLICT(tenant_id,app_id,principal_id,scope_key,store_key) DO NOTHING`,
        [
          ...this.scope,
          scope,
          key,
          JSON.stringify(value),
          new Date().toISOString(),
        ],
      )) === 1
    );
  }
  private async replace(row: RoutineRecord) {
    const { revision, ...value } = row;
    if (
      (await this.q.change(
        `UPDATE app_private_store SET value_json=?,revision=revision+1,updated_at=?
        WHERE tenant_id=? AND app_id=? AND principal_id=? AND scope_key='rules' AND store_key=? AND revision=?`,
        [
          JSON.stringify(record.parse(value)),
          new Date().toISOString(),
          ...this.scope,
          row.id,
          revision,
        ],
      )) !== 1
    )
      conflict();
    return { ...row, revision: revision + 1 };
  }
  private async reserve(projectId: string, key: string) {
    await this.q.change(
      `INSERT INTO app_private_store(tenant_id,app_id,principal_id,scope_key,store_key,value_json,revision,updated_at)
       VALUES(?,?,?,?,?,?,1,?) ON CONFLICT(tenant_id,app_id,principal_id,scope_key,store_key)
       DO UPDATE SET value_json=excluded.value_json,revision=app_private_store.revision+1,updated_at=excluded.updated_at`,
      [
        ...this.scope,
        projectScope(projectId),
        key,
        JSON.stringify({ actantId: this.actor.actantId, runtime: null }),
        new Date().toISOString(),
      ],
    );
  }
  async prepare(
    command: RoutineWrite,
    commandId: string,
    projectId?: string,
  ) {
    const actor = this.actor;
    if (command.action === "retry") {
      const row = await this.get(command.id);
      if (!row.pending || row.revision !== command.revision) conflict();
      return { row, apply: true };
    }
    // The v1 idempotency salt is immutable. Only the digest is persisted, so
    // renaming this input would make an acknowledged create replay as new.
    const key = digest("automation", [actor.tenantId, "morphz.automations", actor.principalId], actor.actantId, commandId);
    const hash = digest(command, projectId, actor.runtimeInputId);
    const at = new Date().toISOString();
    const target =
      command.action === "create"
        // Descending timestamp first: new keys sort ahead of the older
        // letter-prefixed rule IDs while using the same indexed cursor.
        ? (9999999999999 - Date.parse(at)).toString().padStart(13, "0") +
          "_routine_" +
          key.slice(0, 32)
        : command.id;
    if (!(await this.insert("commands", key, { hash, target }))) {
      const prior = JSON.parse((await this.read("commands", key))!.value_json);
      if (prior.hash !== hash) conflict();
      const row = await this.get(prior.target);
      return { row, apply: row.pending?.key === key };
    }
    // Retries use the already committed instant, even after its due time.
    if (
      (command.action === "create" || command.action === "update") &&
      Date.parse(command.notBefore) <= Date.parse(at)
    )
      throw new DomainError("invalid", "请选择未来的运行时间。");
    const op = {
      key,
      hash,
      at,
      command,
      actorId: actor.actantId,
      inputId: actor.runtimeInputId,
      scheduleId: "routine_" + key.slice(0, 40),
    };
    if (command.action === "create") {
      if (!projectId)
        throw new DomainError("invalid", "请选择这项日常所属的项目。");
      await this.allow(projectId);
      const { action: _, ...fields } = command;
      const row = record.parse({
        id: target,
        projectId,
        createdAt: at,
        inputId: actor.runtimeInputId,
        spec: fields,
        pending: op,
        binding: null,
      });
      if (!(await this.insert("rules", target, row))) conflict();
      await this.reserve(projectId, target);
      return { row: { ...row, revision: 1 }, apply: true };
    }
    const row = await this.get(command.id);
    if (row.revision !== command.revision || row.pending || !row.binding)
      conflict();
    await this.reserve(
      row.projectId,
      command.action === "run" ? op.scheduleId : row.id,
    );
    return { row: await this.replace({ ...row, pending: op }), apply: true };
  }
  async admitSchedule(
    expected: RoutineRecord,
    sessionId: string,
    ownerActantId: string,
    spec: RoutineSpec,
  ) {
    const row = await this.get(expected.id);
    const op = expected.pending;
    if (!op || !row.pending || row.pending.key !== op.key) conflict();
    if (
      op.command.action !== "create" &&
      op.command.action !== "update" &&
      op.command.action !== "run"
    )
      conflict();
    const suffix = op.scheduleId.startsWith("routine_")
      ? op.scheduleId.slice("routine_".length)
      : "";
    if (!/^[a-f0-9]{40}$/.test(suffix)) conflict();
    const eventId = `routine_run_${suffix}`;
    const payload = routineScheduleAdmissionSchema.parse({
      eventId,
      tenantId: this.actor.tenantId,
      routineId: row.id,
      projectId: row.projectId,
      principalId: this.actor.principalId,
      humanActantId: ownerActantId,
      sourceInputId: op.inputId,
      sessionId,
      action: op.command.action,
      request: {
        id: op.scheduleId,
        intent: spec.intent,
        model_alias: spec.model,
        reasoning_effort: null,
        not_before: spec.notBefore,
        interval_seconds: spec.intervalSeconds,
        dependency_thread_ids: [],
      },
    });
    await this.q.change(
      `INSERT INTO outbox(tenant_id,event_id,aggregate_kind,aggregate_id,aggregate_revision,event_kind,payload,created_at,delivered_at)
       VALUES(?,?,'routine',?,?,'routine.schedule_admitted',?,?,?)
       ON CONFLICT(tenant_id,event_id) DO NOTHING`,
      [
        this.actor.tenantId,
        eventId,
        row.id,
        row.revision,
        JSON.stringify(payload),
        op.at,
        op.at,
      ],
    );
  }
  async finish(
    expected: RoutineRecord,
    confirmed: z.infer<typeof binding>,
    sessionId: string,
    ownerActantId: string,
  ) {
    const row = await this.get(expected.id);
    const op = expected.pending!;
    if (!row.pending || row.pending.key !== op.key) {
      if (
        (
          await this.q.all(
            "SELECT 1 AS done FROM command_receipts WHERE tenant_id=? AND command_id=? AND request_hash=?",
            [this.actor.tenantId, op.key, op.hash],
          )
        ).length
      )
        return row;
      conflict();
    }
    const command = op.command;
    let next = row.spec;
    if (command.action === "update") {
      const { action: _, id: __, revision: ___, ...fields } = command;
      next = fields;
    }
    const key = command.action === "run" ? op.scheduleId : row.id;
    const args = [...this.scope, projectScope(row.projectId), key];
    const selector =
      " WHERE tenant_id=? AND app_id=? AND principal_id=? AND scope_key=? AND store_key=?";
    if (command.action === "cancel") {
      await this.q.change("DELETE FROM app_private_store" + selector, args);
    } else {
      const value = lease.parse({
        actantId: ownerActantId,
        runtime: { ...confirmed, sessionId },
      });
      if (
        (await this.q.change(
          "UPDATE app_private_store SET value_json=?,revision=revision+1,updated_at=?" +
            selector,
          [JSON.stringify(value), new Date().toISOString(), ...args],
        )) !== 1
      )
        conflict();
    }
    const saved = await this.replace({
      ...row,
      spec: next,
      binding:
        command.action === "run" ? row.binding : binding.parse(confirmed),
      pending: null,
    });
    await this.q.change(
      `INSERT INTO command_receipts(tenant_id,command_id,request_hash,actor_principal_id,actor_actant_id,runtime_input_id,operation,result_ref,committed_at) VALUES(?,?,?,?,?,?,?,?,?)`,
      [
        this.actor.tenantId,
        op.key,
        op.hash,
        this.actor.principalId,
        op.actorId,
        op.inputId,
        command.action + "-routine",
        row.id,
        new Date().toISOString(),
      ],
    );
    return saved;
  }
}
