// Optional test-only Mac worker. Receives short-lived fixture tickets over stdin.
// All user data, pairings and browser profiles belong to this process.
import { chromium } from "@playwright/test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { launchTestMac } from "./browser-test-mac.mjs";

function installedChromium() {
  if (existsSync(chromium.executablePath())) return;
  // Never install or update a browser on the remote machine.
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  const revisions = readdirSync(cache)
    .filter((s) => /^chromium-\d+$/.test(s))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const rev of revisions) {
    const file = join(
      cache,
      rev,
      "chrome-mac-" + (process.arch === "arm64" ? "arm64" : "x64"),
      "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
    if (existsSync(file)) {
      console.log("Using existing Chrome for Testing", rev);
      return file;
    }
  }
  throw new Error("Chrome for Testing must be installed on this test Mac");
}

const hosts = new Map();
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function read() {
  const { value, done } = await input.next();
  return done ? null : JSON.parse(value);
}
function send(data) {
  process.stdout.write("@" + JSON.stringify(data) + "\n");
}
try {
  send({ state: "ready" });
  for (;;) {
    const message = await read();
    if (!message) break;
    const { op, index, ticket, engine } = message;
    assert.ok([1, 2, 3, 4].includes(index));
    const target = "edge-fleet-" + index;
    if (op === "pair") {
      assert.ok(!hosts.has(index));
      assert.ok(["chromium", "msedge"].includes(engine));
      assert.equal(new URL(ticket.server).hostname, "127.0.0.1");
      const host = await launchTestMac(engine, {
        chromiumPath: engine === "chromium" ? installedChromium() : undefined,
      });
      hosts.set(index, host);
      await host.pair(
        { createTemporaryEdgePairing: async () => ticket },
        target,
        "工作台 " + index,
        async (_, id, state) => {
          send({ target: id, state });
          assert.equal((await read())?.confirmed, id);
        },
      );
    } else if (op === "disconnect") {
      await hosts.get(index).disconnect();
    } else {
      assert.equal(op, "status");
    }
    send({
      state: "status",
      target,
      connected: hosts.get(index).status().connected,
    });
  }
} finally {
  await Promise.allSettled([...hosts.values()].map((host) => host.close()));
  process.stdin.destroy();
}
