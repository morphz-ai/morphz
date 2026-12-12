import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  BrowserBroker,
  browserToolSchema,
} from "../packages/application/src/browser.js";
import type { HostInvocation } from "../packages/application/src/agent-tools.js";
import {
  checkedBrowserTask,
  browserTaskSchema,
  type BrowserTask,
} from "../packages/core/src/browser-task.js";

const access = {
  site: "https://sample.test",
  account: null,
  mode: "interact",
  purpose: "汇总本月报表",
} as const;
const route: HostInvocation = {
  job_id: "job",
  tool_call_id: "op",
  session_id: "session",
  context_id: "ctx",
  thread_id: "t",
  principal_id: "p",
  agent_id: "a",
  target_id: "target-default",
  browser_access: access,
};
const task: BrowserTask = {
  site: access.site,
  mode: access.mode,
  purpose: access.purpose,
  command: { type: "open", url: access.site + "/report" },
};

test("listing task pages after navigation takes no stale page reference", () => {
  const pages: BrowserTask = { ...task, command: { type: "pages" } };
  const current = { pageId: randomUUID(), epoch: randomUUID() };
  checkedBrowserTask(pages, access);
  for (const params of [task, pages]) {
    for (const extra of [
      { pageId: current.pageId },
      { epoch: current.epoch },
      current,
    ])
      assert.throws(
        () => checkedBrowserTask({ ...params, ...extra }, access),
        /不指定已有任务页/,
      );
  }
  const snapshot: BrowserTask = { ...task, command: { type: "snapshot" } };
  assert.throws(() => checkedBrowserTask(snapshot, access), /当前页面版本/);
  checkedBrowserTask({ ...snapshot, ...current }, access);
});

test("the private invocation must authorize this origin, effect, task and exact file", () => {
  assert.throws(() => checkedBrowserTask(task));
  assert.throws(() =>
    browserToolSchema.parse({ task, browser_access: access }),
  );
  assert.throws(() => browserTaskSchema.parse({ ...task, approved: true }));
  for (const invalid of [
    { site: "https://other.test" },
    { purpose: "new" },
    { mode: "submit" as const },
    { account: "other" },
  ]) {
    assert.throws(() => checkedBrowserTask({ ...task, ...invalid }, access));
  }
  for (const url of [
    "https://user@sample.test",
    "https://sample.test.other.test",
    "file:///a",
    "javascript:alert(1)",
  ])
    assert.throws(() =>
      checkedBrowserTask({ ...task, command: { type: "open", url } }, access),
    );
  const page = { ...task, pageId: randomUUID(), epoch: randomUUID() };
  const button = {
    type: "click",
    ref: "e0",
    snapshotId: randomUUID(),
  } as const;
  assert.throws(() =>
    checkedBrowserTask(
      { ...page, mode: "browse", command: button },
      { ...access, mode: "browse" },
    ),
  );
  const file = randomUUID(),
    grant = { ...access, mode: "upload" as const, file };
  const upload = {
    ...page,
    mode: "upload" as const,
    command: { ...button, type: "upload" as const, file },
  };
  checkedBrowserTask(upload, grant);
  assert.throws(() =>
    checkedBrowserTask(upload, { ...grant, file: randomUUID() }),
  );
  assert.throws(() =>
    checkedBrowserTask(
      { ...page, mode: "publish", command: button },
      { ...access, mode: "publish", snapshotId: button.snapshotId, ref: "e1" },
    ),
  );
});
test("an executing or unknown browser mutation cannot be sent twice or read by a different task", async (t) => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  t.after(() => store.close());
  const broker = new BrowserBroker(store, {
    authorizeProject: async () => {},
    readWebsite: async () => ({ projectId: "project" }),
  });
  const tasks = store.browserControlJournal().tasks;
  let reject!: (e: Error) => void;
  const action = new Promise<Record<string, unknown>>((_, r) => {
    reject = r;
  });
  let n = 0;
  tasks.bind({
    perform: async (owner) => {
      n++;
      assert.equal(owner.threadId, route.thread_id);
      return action;
    },
    shutdown() {},
  });
  const send = async (raw: unknown, invocation = route, principal = "p") =>
    (await broker.callAuthorized(raw, invocation, "project", principal)) as {
      requestId: string;
      status: string;
    };
  await assert.rejects(
    send({ task }, { ...route, browser_access: undefined }),
    /授权/,
  );
  assert.equal(n, 0);
  const first = send({ task });
  const repeat = await send({ task });
  assert.equal(repeat.status, "executing");
  assert.equal(n, 1);
  reject(new Error("lost receipt"));
  const unknown = await first;
  assert.equal(unknown.status, "unknown");
  assert.deepEqual(unknown, await send({ task }));
  assert.equal(n, 1);
  await assert.rejects(
    send({
      task: { ...task, command: { type: "open", url: task.site + "/other" } },
    }),
    /更换/,
  );
  for (const other of [
    { session_id: "other" },
    { target_id: "other" },
    { thread_id: "other" },
    { agent_id: "other" },
  ]) {
    await assert.rejects(
      send({ taskReceipt: unknown.requestId }, { ...route, ...other }),
      /没有/,
    );
  }
  await assert.rejects(
    send({ taskReceipt: unknown.requestId }, route, "other"),
    /没有/,
  );
  assert.deepEqual(unknown, await send({ taskReceipt: unknown.requestId }));
});
