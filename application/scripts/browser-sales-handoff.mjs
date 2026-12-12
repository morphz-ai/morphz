// Opt-in physical Mac test. Does not grant access or press a system dialog.
// Use only the dedicated local sales fixture, never user windows or a real site.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "@playwright/test";
import { launchTestMac, openTestAssignment } from "./browser-test-mac.mjs";
import { salesFixture } from "./browser-sales-fixture.mjs";
import { openSalesView } from "./browser-sales-view.mjs";
import {
  profileActualTransportFixture,
  profileFixtureObservationResult,
} from "../tests/profile-actual-transport-fixture.ts";

const filesOnly = process.argv.includes("--files");
const operatorInput = process.argv.includes("--operator-input");
assert.ok(
  !operatorInput || (!filesOnly && process.argv.includes("--ui")),
  "--operator-input requires --ui and the dedicated AppKit window",
);
const computerEdge = filesOnly ? undefined : process.env.MZ_TEST_COMPUTER_EDGE;
assert.ok(
  filesOnly || computerEdge?.endsWith("/morphz-edge"),
  "Pass the stable test morphz-edge binary. This run requires your existing macOS helper and a trusted peer.",
);
const target = "edge-sales-mac";
const mac = await launchTestMac(
  process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium",
  { computerEdge },
);
const workspace = join(mac.root, "workspace");
const csv = Buffer.from("month,total\n12,46\n12,80\n11,12\n");
const preview = join(workspace, "preview.txt");
const sales = salesFixture(csv, preview, () =>
  assert.equal(
    readFileSync(preview, "utf8"),
    "十二月销售简报\n12 月销售额为 126\n",
  ),
);
const server = createServer(sales.respond);
let fixture, child, viewerBrowser;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const site = "http://127.0.0.1:" + server.address().port;
  const executable = join(mac.root, "SalesTest");
  if (!filesOnly)
    execFileSync("clang", [
      "-fobjc-arc",
      "-framework",
      "AppKit",
      "scripts/browser-sales-test.m",
      "-o",
      executable,
    ]);
  fixture = await profileActualTransportFixture({
    deterministicTool: () => ({ text: "MZ_SALES_END" }),
  });
  await mac.pair(fixture, target, "验收 Mac");
  let ui;
  if (!filesOnly && process.argv.includes("--ui")) {
    const narrow = process.argv.includes("--narrow");
    // A different browser process and account storage from the paired node.
    viewerBrowser = await chromium.launch({
      channel: "chromium",
      headless: true,
      args: ["--use-mock-keychain"],
    });
    const controller = await viewerBrowser.newContext({
      isMobile: narrow,
      hasTouch: narrow,
    });
    ui = await openSalesView(controller, fixture, narrow);
  }
  const { pending, projectId, conversationId, inputId, marker, send } =
    ui ?? (await openTestAssignment(fixture, target, 1));
  if (!filesOnly)
    assert.ok(JSON.stringify(pending.tools).includes("computer_use"));
  const jobs = () =>
    fixture.sql(
      "SELECT id,thread_id,session_id,target_id,tool_name,status,substr(error,1,112) AS error FROM execution_jobs WHERE tool_name IN ('computer_use','browser_use','read','write') ORDER BY created_at DESC,id DESC LIMIT 32",
    );
  let count = 0,
    threadId;
  async function step(name, args) {
    const base = fixture.requests.length;
    fixture.hold(marker);
    fixture.releaseWithTool(marker, name, args);
    const req = await fixture.waitRequest(
      marker,
      base,
      name === "computer_use" && args.action === "status" ? 75000 : 30000,
    );
    const rows = jobs(),
      last = rows[0];
    assert.equal(rows.length, ++count);
    assert.equal(last.status, "succeeded", last.error);
    assert.equal(last.tool_name, name);
    assert.equal(last.target_id, target);
    threadId ??= last.thread_id;
    assert.equal(last.thread_id, threadId);
    const r = profileFixtureObservationResult(
      req,
      name,
      name === "write" ? "text" : "json",
    );
    assert.ok(
      r && !r.rejected && !r.unknown,
      "unexpected result: " + (r?.reason ?? "empty"),
    );
    console.log(
      count,
      name,
      args.action ?? args.command?.type ?? args.mode ?? "file",
      "ok",
    );
    return r;
  }
  async function prepareDocument() {
    const status = await step("computer_use", { action: "status" });
    assert.ok(status.accessibility && status.screen_capture && !status.locked);
    child = spawn(executable, operatorInput ? ["--operator-input"] : [], {
      cwd: workspace,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    const line = async () => {
      let timer;
      try {
        return (
          await Promise.race([
            lines.next(),
            new Promise(
              (_, reject) =>
                (timer = setTimeout(
                  () => reject(new Error("test window timed out")),
                  4000,
                )),
            ),
          ])
        ).value;
      } finally {
        clearTimeout(timer);
      }
    };
    const window = await line();
    assert.match(window, /^\d+-\d+-\d+-\d+$/);
    assert.equal(Number(window.split("-")[1]), child.pid);
    const computer = (action, params = {}) =>
      step("computer_use", { action, window, ...params });
    const inspect = async (afterTakeover = false) => {
      const observation = await computer("observe");
      assert.equal(observation.source.window, window);
      if (!afterTakeover || !operatorInput) assert.ok(!observation.foreground);
      return observation;
    };
    function field(r, name) {
      const element = r.elements.find(
        (e) => e.label === name || e.identifier === name,
      );
      assert.ok(element?.element, "missing " + name);
      return { element: element.element, frame: r.frame };
    }
    return async function editDocument(total) {
      const before = await inspect();
      const scope = {
        projectId,
        conversationId,
        inputId,
        threadId,
        artifactId: null,
      };
      const jobId = jobs()[0].id;
      const set = await computer("set_value", {
        ...field(before, "正文"),
        text: "12 月销售额为 " + total,
      });
      assert.ok(set.delivered);
      async function changeTitle(typeThroughViewer) {
        child.stdin.write("check\n");
        assert.equal(await line(), "state/1/0/0");
        if (operatorInput) {
          await typeThroughViewer("十二月销售简报");
          assert.equal(await line(), "typed title");
          console.log("PASS operator input reached the AppKit title field");
          return;
        }
        child.stdin.write("edit\n");
        assert.equal(await line(), "state/1/1/0");
      }
      if (ui) await ui.takeover(changeTitle);
      else {
        const operator = (req) => send("execution.computer", req);
        const { viewer } = await operator({ action: "open", scope, jobId });
        const cmd = (command) => operator({ action: "send", viewer, command });
        try {
          const frame = await cmd({ action: "view", thumbnail: false });
          assert.equal(frame.source.window, window);
          const { key } = await cmd({ action: "take", epoch: frame.epoch });
          try {
            const v = await cmd({ action: "view", thumbnail: false, key });
            assert.equal(v.controller, "human");
            assert.match(v.jpeg, /^\/9j/);
            await changeTitle();
          } finally {
            assert.equal(
              (await cmd({ action: "hand_back", key })).controller,
              "agent",
            );
          }
        } finally {
          await operator({ action: "close", viewer });
        }
      }
      const after = await inspect(true);
      assert.notEqual(after.frame, before.frame);
      const saved = await computer("press", field(after, "保存文稿"));
      assert.ok(saved.delivered);
      assert.equal(await line(), "saved");
      await inspect(true);
      await computer("release");
    };
  }
  const document = filesOnly ? undefined : await prepareDocument();
  async function edit(report) {
    const bytes = readFileSync(report.path);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      report.version,
    );
    assert.deepEqual(bytes, csv);
    const input = await step("read", { path: report.path });
    assert.equal(input.complete, true);
    assert.equal(input.ref.source, "workspace:" + target);
    assert.equal(input.ref.id, report.path);
    assert.equal(input.view, "rows");
    const [header, ...salesRows] = input.content.rows;
    assert.deepEqual(header.values, ["month", "total"]);
    const total = salesRows
      .filter((row) => row.values[0] === "12")
      .reduce((n, row) => n + Number(row.values[1]), 0);
    assert.equal(total, 126);
    if (document) return document(total);
    const receipt = await step("write", {
      path: preview,
      mode: "create",
      content: "十二月销售简报\n12 月销售额为 " + total + "\n",
    });
    const digest = createHash("sha256")
      .update(readFileSync(preview))
      .digest("hex");
    assert.ok(receipt.includes("sha256=" + digest));
  }
  let response,
    finished = false;
  for (let i = 0; i < 18; i++) {
    const tool = sales.command(site, response);
    if (tool.text === "MZ_MAC_DONE") {
      finished = true;
      break;
    }
    response = await step(tool.name, tool.arguments);
    if (i === 1) await ui?.watch();
    if (i === 5) await ui?.back();
    if (tool.arguments.command.type === "collect")
      await edit(response.artifact);
  }
  assert.ok(finished, "draft verification did not complete");
  sales.verify();
  assert.equal(new Set(jobs().map((row) => row.session_id)).size, 1);
  fixture.release(marker);
  console.log(
    filesOnly
      ? "PASS one thread from website to Mac file tools and back, verified saved draft"
      : "PASS one thread from website to AppKit, takeover, return to the same tab, recover saved draft",
  );
} finally {
  child?.stdin.end();
  await viewerBrowser?.close();
  await mac.close();
  await fixture?.close();
  server.close();
}
