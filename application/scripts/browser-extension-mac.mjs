// macOS only. Use a fresh OS home, browser user data, files and isolated Runtime.
import { salesFixture } from "./browser-sales-fixture.mjs";
import { launchTestMac } from "./browser-test-mac.mjs";
import { expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import {
  profileActualTransportFixture,
  profileFixtureObservationResult,
} from "../tests/profile-actual-transport-fixture.ts";
const engine = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
const content = Buffer.from("month,total\n12,126\n" + "23,445\n".repeat(16032));
const remote = process.env.MZ_REMOTE === "1";
const parallel = process.env.MZ_VIEW_TAB === "parallel";
const throughUI = parallel || process.env.MZ_VIEW_TAB === "ui";
const view = throughUI || process.env.MZ_VIEW_TAB === "1";
const marker = "MZ_EXTENSION_MAC";
let round;

const mac = await launchTestMac(engine);
const { root, browserHome, context, popup, worker, status } = mac;
const approved = join(root, "workspace", "preview.txt");
const sales = remote ? salesFixture(content, approved) : null;
let hits = 0;
const server = createServer((req, res) => {
  if (parallel && /^\/task-[123]$/.test(req.url)) {
    res.setHeader("content-type", "text/html;charset=UTF-8");
    const n = Number(req.url.at(-1));
    const region = ["华北", "华东", "华南"][n - 1];
    return res.end(`<title>${region} · 订单核对</title>
      <style>body{margin:9%;font:22px system-ui;color:#16374a;background:#f7fafb}h1{font-size:38px}input{width:100%;padding:20px;font-size:24px}b{color:#04778d}</style>
      销售月报 / 十二月 <h1>${region} · 订单核对</h1>
      <p>待确认 <b>${36 + n * 5}</b> 份</p><input aria-label="备注" placeholder="填写核对结果">`);
  }
  if (sales) return sales.respond(req, res);
  if (req.url === "/report.csv") {
    hits++;
    res.setHeader("content-type", "text/csv");
    res.end(content);
    return;
  }
  res.setHeader("content-type", "text/html;charset=UTF-8");
  res.end(
    `<title>销售表</title><a href="/report.csv">导出</a><input aria-label="导入" type="file" onchange="document.title=this.files[0].size+' bytes'">`,
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const site = "http://127.0.0.1:" + server.address().port;

let fixture;
const targetName = "月报测试 Mac";
const targetId = "edge-browser-qa";
try {
  let stage = 0,
    artifact;
  const rows = () =>
    fixture.sql(
      "SELECT status, target_id,error FROM execution_jobs WHERE tool_name='browser_use' ORDER BY created_at,id",
    );

  async function startRuntime() {
    fixture = await profileActualTransportFixture({
      browserHome: remote ? undefined : browserHome,
      deterministicTool(req) {
        if (!JSON.stringify(req.messages).includes("MZ_EXTENSION_MAC"))
          return { text: "MZ_MAC_READY" };
        if (!stage)
          console.log(
            "browser tool advertised",
            JSON.stringify(req.tools).includes("browser_use"),
          );
        let r;
        try {
          r = stage
            ? profileFixtureObservationResult(req, "browser_use")
            : undefined;
        } catch (error) {
          console.log("fixture result failure", error.message.slice(0, 107));
        }
        console.log("step", stage, JSON.stringify(r)?.slice(0, 157));
        if (stage > 0 && (!r || r.unknown || r.rejected))
          return { text: "MZ_MAC_STOP" };
        if (parallel) {
          if (stage === 6) return { text: "MZ_MAC_DONE" };
          if (stage === 5) {
            round = fixture.requests.length;
            fixture.hold(marker);
          }
          const opening = stage % 2 === 0;
          const path = "/task-" + (Math.floor(stage / 2) + 1);
          stage++;
          return {
            name: "browser_use",
            arguments: {
              site,
              purpose: "核对各区订单",
              mode: "interact",
              ...(opening
                ? { command: { type: "open", url: site + path } }
                : {
                    pageId: r.page.pageId,
                    epoch: r.page.epoch,
                    profile: r.profile,
                    command: { type: "snapshot" },
                  }),
            },
          };
        }
        if (sales) {
          if (view && stage === 13) {
            round = fixture.requests.length;
            fixture.hold(marker);
          }
          stage++;
          try {
            return sales.command(site, r);
          } catch (err) {
            console.error(err.message.slice(0, 200));
            return { text: "MZ_MAC_STOP" };
          }
        }
        if (stage === 3) artifact = r.artifact;
        const ref = () => ({
          ref: r.elements[0].ref,
          snapshotId: r.snapshotId,
        });
        const seq = [
          () => ({ type: "open", url: site + "/" }),
          () => ({ type: "snapshot", name: "导出" }),
          () => ({
            type: "collect",
            url: site + "/report.csv",
            name: "report.csv",
            ...ref(),
          }),
          () => ({ type: "snapshot", name: "导入" }),
          () => ({
            type: "upload",
            file: artifact.file,
            ...ref(),
          }),
        ];
        if (stage === seq.length) return { text: "MZ_MAC_DONE" };
        const command = seq[stage++]();
        return {
          name: "browser_use",
          arguments: {
            site,
            mode:
              command.type === "collect"
                ? "download"
                : command.type === "upload"
                  ? "upload"
                  : "interact",
            purpose: "月报草稿",
            command,
            ...(r?.page
              ? {
                  pageId: r.page.pageId,
                  epoch: r.page.epoch,
                  profile: r.profile,
                }
              : {}),
          },
        };
      },
    });
  }

  // Connecting or disconnecting the native driver must not require a
  // restart. Exercise the real target selector after both transitions.
  await startRuntime();
  if (!remote) {
    const [local] = fixture.sql(
      "SELECT capabilities_json FROM execution_targets WHERE id='target-default'",
    );
    assert.ok(!JSON.parse(local.capabilities_json).includes("browser_use"));
  }
  const advertised = await mac.pair(
    remote ? fixture : undefined,
    targetId,
    targetName,
  );
  const front = await context.newPage();
  if (throughUI) await front.setViewportSize({ width: 1440, height: 900 });
  await front.goto(fixture.origin);
  const input = front.getByLabel("AI 输入内容");
  await input.fill("MZ_WARMUP");
  await input.press("Enter");
  await expect(
    front.getByText("MZ_MAC_READY", { exact: true }).last(),
  ).toBeVisible({ timeout: 25000 });
  const session = fixture.sql(
    "SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1",
  )[0];
  assert.ok((await fixture.setSessionPermission(session.id, "full_access")).ok);
  const checkLocal = async (paired) => {
    await front.bringToFront();
    await front
      .getByRole("button", { name: "默认执行节点", exact: true })
      .click();
    const menu = front.getByRole("menu", { name: "执行节点选项" });
    const local = menu.getByRole("menuitemradio", {
      name: "本机",
      exact: true,
    });
    await expect(local).toBeVisible();
    if (paired) await expect(local).toContainText("可控制外置浏览器");
    else await expect(local).not.toContainText("可控制外置浏览器");
    await front.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  };
  if (!remote) await checkLocal(true);
  if (remote) {
    await front
      .getByRole("button", { name: "默认执行节点", exact: true })
      .click();
    await front
      .getByRole("menuitemradio", { name: targetName })
      .click({ timeout: 4500 });
  }
  const sending = view
    ? front.waitForRequest(
        (r) =>
          new URL(r.url()).pathname === "/api/platform/messages" &&
          r.method() === "POST",
      )
    : null;
  await input.fill(marker);
  await input.press("Enter");
  if (view) {
    assert.ok(remote);
    await expect.poll(() => round, { timeout: 50000 }).toBeDefined();
    await fixture.waitRequest(marker, round);
    const [job] = fixture.sql(
      "SELECT id,thread_id,session_id,context_id FROM execution_jobs WHERE tool_name='browser_use' ORDER BY created_at DESC,id DESC LIMIT 1",
    );
    const {
      commandId: inputId,
      operation: { projectId, conversationId },
    } = (await sending).postDataJSON();
    const scope = {
      projectId,
      conversationId,
      inputId,
      threadId: job.thread_id,
      artifactId: null,
    };
    const list = await fixture.client.call(
      "execution.snapshot",
      scope,
      fixture.options,
    );
    const observed = list.jobs.find((j) => j.id === job.id);
    assert.equal(observed?.computer_action, "tab");
    assert.match(observed.computer_surface, /^[0-9a-f]{64}$/);
    assert.match(observed.computer_tab, /^[0-9a-f]{64}$/);
    if (throughUI) {
      await front.getByText(marker, { exact: true }).last().click();
      await front
        .getByRole("button", {
          name: parallel ? "并排查看 3 页" : "查看任务页",
          exact: true,
        })
        .first()
        .click({ timeout: 8000 });
      // Chromium may open a separate document picture-in-picture window.
      let tile;
      await expect
        .poll(
          async () => {
            for (const page of context.pages()) {
              const candidate = page.locator(".computer-tile").first();
              if (await candidate.isVisible()) tile = candidate;
            }
            return !!tile;
          },
          { timeout: 7000 },
        )
        .toBe(true);
      await tile.locator("img").waitFor({ timeout: 9500 });
      const tiles = tile.page().locator(".computer-tile");
      if (parallel) {
        await expect(tiles).toHaveCount(3);
        for (const region of ["华北", "华东", "华南"]) {
          await tiles
            .filter({ hasText: region })
            .locator("img")
            .waitFor({ timeout: 6500 });
        }
        tile = tiles.filter({ hasText: "华东" });
      }
      await tile.getByRole("button", { name: "接管", exact: true }).click();
      await tile.getByText("由我控制").waitFor({ timeout: 9000 });
      if (parallel) {
        assert.equal(await tiles.getByText("由 Agent 控制").count(), 2);
        const task = (id) =>
          context.pages().find((p) => p.url() === site + "/task-" + id);
        const box = await task(2)
          .locator("input")
          .evaluate((input) => {
            const rect = input.getBoundingClientRect();
            return {
              width: innerWidth,
              height: innerHeight,
              x: rect.x + rect.width / 2,
              y: rect.y + rect.height / 2,
            };
          });
        await expect(tile.getByRole("button", { name: "交还" })).toBeEnabled();
        const img = tile.locator("img[tabindex]");
        const rect = await img.boundingBox();
        const scale = Math.min(
          rect.width / box.width,
          rect.height / box.height,
        );
        // No artificial frame wait between clicking the box and typing.
        await img.click({
          position: {
            x: (rect.width - box.width * scale) / 2 + box.x * scale,
            y: (rect.height - box.height * scale) / 2 + box.y * scale,
          },
        });
        await tile.page().keyboard.type("morphz46");
        await expect(task(2).locator("input")).toHaveValue("morphz46");
        await expect(tile.getByText("由我控制")).toBeVisible();
        await expect
          .poll(() => task(2).evaluate(() => document.activeElement.tagName), {
            timeout: 5500,
          })
          .toBe("INPUT");
        await tile.getByRole("button", { name: "全选", exact: true }).click();
        await tile.getByRole("textbox").fill("已核对 46 份");
        await tile
          .getByRole("button", { name: "输入文字", exact: true })
          .click({ timeout: 5000 });
        await expect(task(2).locator("input")).toHaveValue("已核对 46 份");
        for (const n of [1, 3])
          await expect(task(n).locator("input")).toHaveValue("");
        await expect(tile.getByRole("button", { name: "交还" })).toBeEnabled();
        if (process.env.MZ_EVIDENCE)
          await tile.page().screenshot({
            path: join(process.env.MZ_EVIDENCE, "tabs-" + engine + ".png"),
          });
      }
      assert.equal(
        await tile.getByRole("button", { name: "保存", exact: true }).count(),
        0,
      );
      if (process.env.MZ_EVIDENCE)
        await tile.screenshot({
          path: join(process.env.MZ_EVIDENCE, "tab-" + engine + "-take.png"),
        });
      await tile.getByRole("button", { name: "交还", exact: true }).click();
      await tile
        .getByRole("button", { name: "接管", exact: true })
        .waitFor({ timeout: 9000 });
      await tile.getByRole("button", { name: "关闭画面", exact: true }).click();
      if (parallel) {
        await expect(tiles).toHaveCount(2);
        await tiles.first().getByRole("button", { name: "放大画面" }).click();
        await expect(tile.page().locator(".computer-tile:visible")).toHaveCount(
          1,
        );
        await tiles.first().getByRole("button", { name: "缩小画面" }).click();
        await tiles.first().getByRole("button", { name: "关闭画面" }).click();
        await tiles.first().getByRole("button", { name: "关闭画面" }).click();
      }
      console.log(
        "PASS visible human controls from the original message to the paired task tab",
      );
    } else {
      const operator = (request) =>
        fixture.client.call("execution.computer", request, fixture.options);
      const { viewer } = await operator({
        action: "open",
        scope,
        jobId: job.id,
      });
      const send = (command) => operator({ action: "send", viewer, command });
      const frame = await send({ action: "view", thumbnail: false });
      assert.match(frame.jpeg, /^\/9j/);
      assert.match(frame.source.window, /^tab:/);
      const { key } = await send({ action: "take", epoch: frame.epoch });
      assert.ok(key);
      const held = await send({ action: "view", thumbnail: false, key });
      assert.equal(held.controller, "human");
      assert.ok(held.frame);
      assert.equal(
        (await send({ action: "hand_back", key })).controller,
        "agent",
      );
      await operator({ action: "close", viewer });
      await assert.rejects(send({ action: "view", thumbnail: false }));
      console.log(
        "PASS authenticated tab view, takeover and handback through application and Mac node",
      );
    }
    fixture.release(marker);
  }
  await expect(front.getByText(/MZ_MAC_(STOP|DONE)/).last())
    .toBeVisible({ timeout: sales ? 90000 : 16000 })
    .catch(async (e) => {
      console.log(
        "blocked",
        status().connected,
        rows(),
        (await front.locator("body").innerText()).slice(-310),
      );
      throw e;
    });
  await expect(
    front.getByText("MZ_MAC_DONE", { exact: true }).last(),
  ).toBeVisible({ timeout: 3000 });
  console.log(
    "rows",
    rows().map((r) => [r.status, r.target_id, r.error?.slice(0, 150)]),
  );
  assert.equal(
    rows().filter((r) => r.status === "succeeded").length,
    parallel ? 6 : sales ? sales.verify() : 5,
  );
  if (remote) assert.ok(rows().every((row) => row.target_id === targetId));
  if (!sales) {
    assert.deepEqual(readFileSync(artifact.path), content);
    assert.equal(
      await context
        .pages()
        .find((t) => t.url() === site + "/")
        .title(),
      content.length + " bytes",
    );
    assert.equal(hits, 1);
  }
  assert.equal(
    await worker.evaluate(() => qa.calls()),
    parallel ? 3 : view ? 1 : 0,
  );
  await popup.bringToFront();
  await popup.locator("summary").click();
  await popup.locator("#forget").click();
  await expect.poll(() => status().connected).toBe(false);
  if (!remote) await checkLocal(false);
  if (remote)
    await expect
      .poll(() => advertised(), { timeout: 35000 })
      .not.toContain("browser_use");
  console.log(
    "PASS",
    engine,
    parallel
      ? "three page views on the same thread"
      : remote
        ? "real native Edge, verified document revision"
        : "local, multipacket CSV roundtrip",
    view ? "on-demand tab view, unpair" : "zero debugger, unpair",
  );
} catch (err) {
  console.error("edge diagnostic", mac.diagnostic());
  throw err;
} finally {
  await mac.close();
  await fixture?.close();
  server.close();
}
