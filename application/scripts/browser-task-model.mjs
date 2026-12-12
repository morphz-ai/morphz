// Explicit live run. The model can see only synthetic test data and loopback pages.
import assert from "node:assert/strict";
import { _electron, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { liveBrowserProvider } from "./browser-model-probe.mjs";
import { profileActualTransportFixture } from "../tests/profile-actual-transport-fixture.ts";

const live = {
  ...liveBrowserProvider(),
  maximumCalls: 22,
  onlyTools: ["host_morphz", "context_tx"],
};
const root = mkdtempSync(join(tmpdir(), "mz-task-model-"));
const csv = "month,region,total\n05,South,126\n";
const steps = [];
let reports = 0,
  filtered = 0,
  denied = 0,
  fixture,
  app;
const server = createServer((req, res) => {
  if (!req.headers.cookie?.includes("session=test-one")) {
    denied++;
    return res.writeHead(403).end();
  }
  if (req.url === "/sales.csv") {
    reports++;
    return res
      .writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": 'attachment; filename="sales.csv"',
      })
      .end(csv);
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (req.url === "/") {
    return res.end(`<title>订单</title><label>月份<input id="month"></label>
      <label>地区<input id="region"></label>
      <button onclick="if(month.value==='05' && region.value==='华南')location.href='/filtered'">筛选</button>`);
  }
  if (req.url === "/filtered") {
    filtered++;
    return res.end('<title>华南 05</title><a href="/archive">下一页</a>');
  }
  if (req.url === "/archive")
    return res.end(
      '<title>五月归档</title><a href="/sales.csv" download>导出表格</a>',
    );
  res.writeHead(404).end();
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const site = "http://127.0.0.1:" + server.address().port;
  app = await _electron.launch({
    args: ["scripts/browser-task-probe.cjs"],
    env: {
      HOME: root,
      MZ_PROBE_PROFILE: root,
      PATH: process.env.PATH,
      LANG: "en_US.UTF-8",
    },
  });
  const driver = {
    async perform(...args) {
      const task = args[1];
      assert.equal(task.site, site);
      if (task.command.url)
        assert.equal(new URL(task.command.url).origin, site);
      assert.ok(["interact", "browse", "download"].includes(task.mode));
      const result = await app.evaluate(
        (_, args) => globalThis.taskProbe.execute(args),
        args,
      );
      steps.push(task.command.type);
      console.log(
        steps.length,
        task.command.type,
        result.reason ?? result.state ?? "ok",
      );
      return result;
    },
    shutdown() {},
  };
  fixture = await profileActualTransportFixture({
    realProvider: live,
    taskBrowser: driver,
  });
  const call = (method, payload) =>
    fixture.client.call(method, payload, fixture.options);
  const { principalId, centerId } = await call("platform.bootstrap");
  await app.evaluate(
    (_, [boot, url]) => globalThis.startTaskProbe(boot, url),
    [{ principalId, centerId }, site],
  );
  const projectId = randomUUID(),
    conversationId = "conversation_" + randomUUID().replaceAll("-", "");
  await call("projects.create", {
    projectId,
    commandId: randomUUID(),
    title: "TEST 统计",
  });
  const common = {
    type: "record-input",
    projectId,
    conversationId,
    targetActantId: "morphz-agent",
    artifactId: null,
    artifactRevision: null,
    selection: "",
  };
  const warmup = "MZ_TASK_WARMUP";
  await call("platform.message", {
    commandId: randomUUID(),
    operation: {
      ...common,
      newConversation: { title: "订单" },
      body: "仅回复 " + warmup,
    },
  });
  await fixture.waitRequest(warmup);
  await expect
    .poll(() => fixture.modelReplies.length, { timeout: 30000 })
    .toBeGreaterThan(0);
  const [session] = fixture.sql(
    "SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1",
  );
  assert.ok((await fixture.setSessionPermission(session.id, "full_access")).ok);
  const body = `这是已授权的临时测试，只在内置浏览器使用 host_morphz 的 action=browser, browser.task。在 ${site}/ 已登录，打开这个站点，月份输入 05，地区输入华南，点击筛选。到下一页，下载导出表格一次，拿到文件回执就结束。不要上传或提交。用途保持为「核对订单」，前面用 interact，最后用 download。任务页跳转后用 pages 取回当前版本，再观察。不要使用其他工具。完成后仅回复 MZ_TASK_DONE。`;
  await call("platform.message", {
    commandId: randomUUID(),
    operation: { ...common, body, dispatchMode: "parallel" },
  });
  await expect
    .poll(
      async () =>
        (await app.evaluate(() => globalThis.taskProbe.summary())).exports
          .length,
      { timeout: 240000, intervals: [500, 1000, 2000] },
    )
    .toBe(1);
  await expect
    .poll(
      () =>
        fixture.modelReplies.some((reply) => reply.includes("MZ_TASK_DONE")),
      { timeout: 30000 },
    )
    .toBe(true);
  const summary = await app.evaluate(() => globalThis.taskProbe.summary());
  assert.deepEqual(summary, { views: 1, switched: true, exports: [csv] });
  assert.equal(denied, 0);
  assert.equal(filtered, 1);
  assert.equal(reports, 1);
  assert.ok(steps.length >= 10);
  console.log(
    "PASS",
    live.model,
    fixture.realCalls,
    "model calls,",
    steps.length,
    "embedded actions and verified file",
  );
} finally {
  if (fixture) {
    console.log("model calls", fixture.realCalls, "steps", steps.length);
    console.log(
      fixture.sql(
        "SELECT tool_name,status,substr(error,1,128) AS error FROM execution_jobs ORDER BY created_at DESC LIMIT 3",
      ),
    );
  }
  await fixture?.close();
  await app?.evaluate(() => globalThis.taskProbe?.close()).catch(() => {});
  await app?.close();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
