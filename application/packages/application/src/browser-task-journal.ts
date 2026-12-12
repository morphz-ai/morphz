import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { DomainError } from "../../core/src/model.js";
import {
  checkedBrowserTask,
  type BrowserTask,
  type BrowserTaskDriver,
  type TaskOwner,
} from "../../core/src/browser-task.js";
import type { HostInvocation } from "./agent-tools.js";
import { stableId } from "./stable-id.js";

type Status = "executing" | "succeeded" | "unknown" | "rejected";
type Row = {
  owner: string;
  fingerprint: string;
  status: Status;
  result: string | null;
};
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Durable at-most-once command IDs, but no restored grants or handles.
 * Never persist browser cookies, authorization keys or form inputs here. */
export class BrowserTaskJournal {
  private driver?: BrowserTaskDriver;
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS browser_task_receipts (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('executing','succeeded','rejected','unknown')),
    result TEXT, created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS browser_tasks_running ON browser_task_receipts(status) WHERE status='executing';
  UPDATE browser_task_receipts SET status='unknown' WHERE status='executing';`);
  }
  bind(driver: BrowserTaskDriver) {
    if (this.driver) throw new Error("浏览器执行器已连接。");
    this.driver = driver;
  }
  stop() {
    this.driver?.shutdown();
    this.driver = undefined;
  }
  current() {
    return this.driver;
  }
  private receipt(requestId: string, owner: string, fingerprint?: string) {
    const old = this.db
      .prepare(
        "SELECT owner,fingerprint,status,result FROM browser_task_receipts WHERE id=?",
      )
      .get(requestId) as Row | undefined;
    if (!old) return;
    if (old.owner !== owner)
      throw new DomainError("not_found", "没有这条浏览器操作。");
    if (fingerprint && old.fingerprint !== fingerprint)
      throw new DomainError("conflict", "不能更换已接收的浏览器操作。");
    return {
      requestId,
      status: old.status,
      result: old.result ? JSON.parse(old.result) : null,
    };
  }
  async dispatch(
    task: BrowserTask | undefined,
    request: string | undefined,
    route: HostInvocation,
    projectId: string,
    principalId: string,
  ) {
    const owner: TaskOwner = {
      principalId,
      projectId,
      sessionId: route.session_id,
      contextId: route.context_id,
      agentId: route.agent_id,
      threadId: route.thread_id,
      targetId: route.target_id,
    };
    const key = digest(owner);
    if (!task && request) {
      const prior = this.receipt(request, key);
      if (!prior) throw new DomainError("not_found", "没有这条浏览器操作。");
      return prior;
    }
    if (!task || request)
      throw new DomainError("invalid", "只可执行新动作或读取已有回执。");
    try {
      checkedBrowserTask(task, route.browser_access);
    } catch (error) {
      throw new DomainError(
        "forbidden",
        error instanceof Error ? error.message : "浏览器授权无效。",
      );
    }
    const id = stableId(
      "browser-task",
      route.context_id,
      route.session_id,
      route.job_id,
      route.tool_call_id,
    );
    const fingerprint = digest(task);
    const prior = this.receipt(id, key, fingerprint);
    if (prior) return prior;
    const driver = this.driver;
    if (!driver)
      throw new DomainError(
        "conflict",
        "任务浏览器尚未连接，请在所属 Mac 打开 Desktop。",
      );
    this.db
      .prepare(
        "INSERT INTO browser_task_receipts(id,owner,fingerprint,status,created_at) VALUES(?,?,?,'executing',?)",
      )
      .run(id, key, fingerprint, Date.now());
    let status: Status = "unknown";
    let result = JSON.stringify({
      message: "未收到可靠回执，请核对原页，不要重复提交。",
    });
    try {
      const value = await driver.perform(owner, task, id);
      const body = JSON.stringify(value);
      if (Buffer.byteLength(body) > 56000)
        throw new Error("invalid result size");
      status =
        value.rejected === true
          ? "rejected"
          : value.unknown === true
            ? "unknown"
            : "succeeded";
      result = body;
    } catch {
      // An exception alone can never prove that an input was not delivered.
    }
    if (driver !== this.driver)
      throw new DomainError("conflict", "浏览器已断开，操作结果需核对。");
    this.db
      .prepare(
        "UPDATE browser_task_receipts SET status=?,result=? WHERE id=? AND status='executing'",
      )
      .run(status, result, id);
    return this.receipt(id, key)!;
  }
}
