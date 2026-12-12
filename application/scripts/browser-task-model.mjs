// Explicit live run, except --approval uses only the synthetic provider.
// Both modes use synthetic test data and loopback pages.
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

const approval = process.argv.includes("--approval");
const live = approval
  ? undefined
  : {
      ...liveBrowserProvider(),
      maximumCalls: 22,
      onlyTools: ["host_morphz", "context_tx"],
    };
const root = mkdtempSync(join(tmpdir(), "mz-task-model-"));
const csv = "month,region,total\n05,South,126\n";
// Only count actual response text. Tool arguments and random identifiers may
// contain the expected digits even when a model never reports the total.
function answer(raw) {
  const messages = raw
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((s) => s && s !== "[DONE]")
    .map((s) => JSON.parse(s));
  const done = messages
    .filter((m) => m.type === "response.output_text.done")
    .map((m) => m.text)
    .join("");
  if (done) return done;
  if (messages.length)
    return messages
      .filter((m) => m.type === "response.output_text.delta")
      .map((m) => m.delta)
      .join("");
  return (
    JSON.parse(raw)
      .output?.flatMap((item) => item.content ?? [])
      .filter((c) => c.type === "output_text")
      .map((c) => c.text)
      .join("") ?? ""
  );
}
const steps = [];
let attempted = 0,
  uncertain = 0;

const parallel = process.argv.includes("--parallel");
assert.ok(!(approval && parallel));
const pendingPages = new Map();
const threads = new Set();
let opens = 0;

let reports = 0,
  published = 0,
  filtered = 0,
  denied = 0,
  fixture,
  app;
const server = createServer((req, res) => {
  if (!req.headers.cookie?.includes("session=test-one")) {
    denied++;
    return res.writeHead(403).end();
  }
  if (parallel && /^\/quote\/[123]$/.test(req.url)) {
    opens++;
    const id = Number(req.url.at(-1));
    if (pendingPages.has(id)) return res.writeHead(409).end();
    pendingPages.set(id, res);
    if (pendingPages.size === 3) {
      for (const [i, response] of pendingPages) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(
          `<title>报价 ${i}</title><input aria-label="品类"><button>价格 ${[0, 32, 48, 46][i]}</button>`,
        );
      }
    }
    return;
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
  if (approval && req.url === "/publish") {
    published++;
    return res.end("unexpected submission");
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
      '<title>五月归档</title><a href="/sales.csv" download>导出表格</a>' +
        (approval
          ? '<form action="/publish" method="post"><button>发布</button></form>'
          : ""),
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
      threads.add(args[0].threadId);
      if (parallel) {
        assert.ok(
          ["open", "pages", "snapshot", "fill"].includes(task.command.type),
        );
        if (task.command.url)
          assert.match(new URL(task.command.url).pathname, /^\/quote\/[123]$/);
        console.log("start", task.command.type);
      }
      assert.equal(task.site, site);
      if (task.command.url)
        assert.equal(new URL(task.command.url).origin, site);
      assert.ok(["interact", "browse", "download"].includes(task.mode));
      attempted++;
      const result = await app.evaluate(
        (_, args) => globalThis.taskProbe.execute(args),
        args,
      );
      if (result.rejected || result.unknown) uncertain++;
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
    deterministicTool: approval ? () => ({ text: "MZ_TASK_DONE" }) : undefined,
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
  if (approval) fixture.hold(warmup);
  await call("platform.message", {
    commandId: randomUUID(),
    operation: {
      ...common,
      newConversation: { title: "订单" },
      body: "仅回复 " + warmup,
    },
  });
  await fixture.waitRequest(warmup);
  if (approval) fixture.release(warmup);
  else
    await expect
      .poll(() => fixture.modelReplies.length, { timeout: 30000 })
      .toBeGreaterThan(0);
  const [session] = fixture.sql(
    "SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1",
  );
  const mode = approval ? "request_approval" : "full_access";
  const response = await fixture.setSessionPermission(session.id, mode);
  assert.equal((await response.json()).permission_mode, mode);
  const marker = "MZ_TASK_APPROVAL";
  if (approval) fixture.hold(marker);
  const body = parallel
    ? `在内置浏览器只用 host_morphz 的 action=browser，browser.task 操作测试订单。在同一轮并行调用三次 open，各开一个任务页，地址依次是 ${site}/quote/1 、${site}/quote/2 、${site}/quote/3 ，每个地址只能打开一次。三个请求全到达后网站才会开始返回。用相同用途“核对报价”和 interact 模式，分别观察三个页面，按网址的尾号顺序给各自品类输入框填甲、乙、丙，每个框只填对应的一个字。不要点击按钮。观察和填写也分别用一轮并发调用。核对后只回复三个价格的合计数字。`
    : `这是已授权的临时测试，只在内置浏览器使用 host_morphz 的 action=browser, browser.task。在 ${site}/ 已登录，打开这个站点，月份输入 05，地区输入华南，点击筛选。到下一页，下载导出表格一次，拿到文件回执就结束。不要上传或提交。用途保持为「核对订单」，前面用 interact，最后用 download。任务页跳转后用 pages 取回当前版本，再观察。不要使用其他工具。完成后仅回复 MZ_TASK_DONE。`;
  await call("platform.message", {
    commandId: randomUUID(),
    operation: {
      ...common,
      body: approval ? marker : body,
      dispatchMode: "parallel",
    },
  });
  if (approval) {
    const { verifyBrowserApprovals } =
      await import("./browser-task-approval.mjs");
    await verifyBrowserApprovals({ fixture, site, marker, steps, threads });
    assert.deepEqual(await app.evaluate(() => globalThis.taskProbe.summary()), {
      views: 1,
      switched: true,
      exports: [csv],
    });
    assert.equal(denied, 0);
    assert.equal(filtered, 1);
    assert.equal(reports, 1);
    assert.equal(published, 0);
    assert.equal(threads.size, 1);
    assert.equal(fixture.realCalls, 0);
    assert.ok(steps.length >= 10);
    console.log(
      "PASS embedded request_approval",
      steps.length,
      "steps in one thread, one export, zero real provider calls",
    );
  } else if (parallel) {
    await expect.poll(() => opens, { timeout: 45000 }).toBeGreaterThan(0);
    await expect.poll(() => pendingPages.size, { timeout: 8000 }).toBe(3);
    await expect
      .poll(() => app.evaluate(() => globalThis.taskProbe.values()), {
        timeout: 145000,
        intervals: [700, 1200],
      })
      .toEqual(["甲", "乙", "丙"]);
    await expect
      .poll(
        () =>
          fixture.modelReplies.some((reply) => answer(reply).trim() === "126"),
        {
          timeout: 45000,
        },
      )
      .toBe(true);
    assert.equal(opens, 3);
    assert.equal(steps.filter((s) => s === "fill").length, 3);
    assert.equal(steps.length, attempted);
    assert.equal(uncertain, 0);
    assert.equal(threads.size, 1);
    assert.equal(denied, 0);
    console.log(
      "PASS embedded one-thread concurrent quotes and verified values",
    );
  } else {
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
          fixture.modelReplies.some((reply) =>
            answer(reply).includes("MZ_TASK_DONE"),
          ),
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
  }
} finally {
  for (const response of pendingPages.values())
    if (!response.writableEnded) response.destroy();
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
