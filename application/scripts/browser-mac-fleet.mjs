// Four genuine Edge processes and browser profiles. One Runtime, local by default.
// The local provider controls ordering. Never connect to personal nodes or sites.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { launchTestMac, openTestAssignment } from "./browser-test-mac.mjs";
import { connectPeer, peerGroups } from "./browser-mac-fleet-ssh.mjs";
import {
  profileActualTransportFixture,
  profileFixtureObservationResult,
} from "../tests/profile-actual-transport-fixture.ts";

const hosts = [];
const groups = peerGroups(process.env.MZ_FLEET_MACS);
const engines = ["chromium", "msedge", "msedge", "chromium"];
const remotes = new Map();
const targets = [];
const server = createServer((req, res) => {
  if (!/^\/[1-4]$/.test(req.url)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/html;charset=utf-8" });
  res.end(
    "<style>body{background:hsl(" +
      Number(req.url.slice(1)) * 60 +
      " 32% 76%)}</style><h1>工作台 " +
      req.url.slice(1) +
      '</h1><input aria-label="批注">',
  );
});
let fixture;
async function assign(host, index, site) {
  const { marker, projectId, conversationId, inputId, send } =
    await openTestAssignment(fixture, host.target, index);
  const step = async (command, r) => {
    const before = fixture.requests.length;
    fixture.hold(marker);
    fixture.releaseWithTool(marker, "browser_use", {
      site,
      mode: "interact",
      purpose: "核对工作台",
      command,
      ...(r
        ? { pageId: r.page.pageId, epoch: r.page.epoch, profile: r.profile }
        : {}),
    });
    const req = await fixture.waitRequest(marker, before);
    const result = profileFixtureObservationResult(req, "browser_use");
    assert.ok(
      result?.page && !result.rejected && !result.unknown,
      "missing page for " +
        marker +
        " " +
        command.type +
        " " +
        (result?.reason ?? JSON.stringify(result)?.slice(0, 200)),
    );
    return result;
  };
  const opened = await step({ type: "open", url: site + "/" + index });
  const seen = await step({ type: "snapshot" }, opened);
  assert.equal(seen.page.pageId, opened.page.pageId);
  const jobs = fixture.sql(
    "SELECT id,thread_id,status FROM execution_jobs WHERE target_id=? AND tool_name='browser_use' ORDER BY created_at DESC,id DESC LIMIT 3",
    host.target,
  );
  assert.deepEqual(
    jobs.map((j) => j.status),
    ["succeeded", "succeeded"],
  );
  const jobId = jobs[0].id;
  const scope = {
    projectId,
    conversationId,
    inputId,
    threadId: jobs[0].thread_id,
    artifactId: null,
  };
  const snapshot = await send("execution.snapshot", scope);
  assert.equal(
    snapshot.jobs.find((j) => j.id === jobId)?.computer_action,
    "tab",
  );
  const operator = (payload) => send("execution.computer", payload);
  const { viewer } = await operator({ action: "open", scope, jobId });
  return {
    jobId,
    scope,
    operator,
    marker,
    command: (command) => operator({ action: "send", viewer, command }),
    close: () => operator({ action: "close", viewer }),
  };
}
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const site = "http://127.0.0.1:" + server.address().port;
  fixture = await profileActualTransportFixture({
    deterministicTool: () => ({ text: "MZ_FLEET_DONE" }),
  });
  for (const [name, slots] of groups) {
    const peer = await connectPeer(fixture, site, name, slots, engines);
    hosts.push(peer);
    for (const [index, remote] of peer.remotes) remotes.set(index, remote);
  }
  const pairings = await Promise.allSettled(
    [1, 2, 3, 4].map(async (i) => {
      if (remotes.has(i)) return remotes.get(i);
      const host = await launchTestMac(engines[i - 1]);
      hosts.push(host);
      host.target = "edge-fleet-" + i;
      await host.pair(fixture, host.target, "工作台 " + i);
      return host;
    }),
  );
  for (const item of pairings)
    if (item.status === "rejected") throw item.reason;
  for (const [i, item] of pairings.entries()) {
    targets.push(await assign(item.value, i + 1, site));
    console.log("Ready", item.value.target);
  }
  const [a, b, c, d] = targets;
  await assert.rejects(
    a.operator({ action: "open", scope: a.scope, jobId: b.jobId }),
  );
  const view = (target, key) =>
    target.command({
      action: "view",
      thumbnail: false,
      ...(key ? { key } : {}),
    });
  const frames = await Promise.all(targets.map((t) => view(t)));
  for (const frame of frames) {
    assert.match(frame.jpeg, /^\/9j/);
    assert.equal(frame.controller, "agent");
  }
  assert.equal(
    new Set(
      frames.map((f) => createHash("sha256").update(f.jpeg).digest("hex")),
    ).size,
    4,
  );
  console.log("PASS four simultaneous views, cross-task access rejected");
  async function assertUnaffected(...peers) {
    const views = await Promise.all(peers.map((peer) => view(peer)));
    for (const [i, f] of views.entries()) {
      assert.equal(f.controller, "agent");
      assert.equal(
        f.source.window,
        frames[targets.indexOf(peers[i])].source.window,
      );
      assert.match(f.jpeg, /^\/9j/);
    }
    return views;
  }
  const { key } = await a.command({ action: "take", epoch: frames[0].epoch });
  assert.ok(key);
  const [second] = await assertUnaffected(b, c, d);
  assert.equal((await view(a, key)).controller, "human");
  assert.equal(
    (await a.command({ action: "hand_back", key })).controller,
    "agent",
  );
  const stopped = await b.command({ action: "stop", epoch: second.epoch });
  assert.equal(stopped.controller, "stopped");
  await assertUnaffected(a, c, d);
  await pairings[2].value.disconnect();
  await assert.rejects(view(c));
  await assertUnaffected(a, d);
  for (const item of pairings)
    assert.equal((await item.value.status()).connected, true);
  for (const t of targets) fixture.release(t.marker);
  console.log(
    "PASS isolated takeover, stop and disconnect. Other node stayed live",
  );
} finally {
  await Promise.allSettled(targets.map((t) => t.close()));
  const closed = await Promise.allSettled(hosts.map((h) => h.close()));
  await fixture?.close();
  server.close();
  for (const item of closed) if (item.status === "rejected") throw item.reason;
}
