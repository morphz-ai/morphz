// Only run on explicitly named, trusted test Macs. One SSH channel per host.
// No personal profiles or existing node configuration are copied.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { verifyBrowserPairing } from "./browser-test-mac.mjs";

export function peerGroups(spec) {
  const peers = new Map();
  if (spec === undefined) return peers;
  const entries = spec.split(",");
  assert.equal(
    entries.length,
    4,
    "Use four comma-separated SSH names or local",
  );
  for (const [i, name] of entries.entries()) {
    assert.match(
      name,
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/,
      "Invalid SSH host alias",
    );
    if (name === "local") continue;
    if (!peers.has(name)) peers.set(name, []);
    peers.get(name).push(i + 1);
  }
  return peers;
}

const sshOptions = [
  "-T",
  "-oBatchMode=yes",
  "-oStrictHostKeyChecking=yes",
  "-oConnectTimeout=8",
  "-oExitOnForwardFailure=yes",
  "-oForwardAgent=no",
  "-oServerAliveInterval=10",
  "-oServerAliveCountMax=3",
  "-oControlPath=none",
];

// The original SSH session owns the staging directory, including during copy.
// EOF, normal shutdown and shell errors all take the same cleanup path.
const run = `/bin/sh -c 'set -eu
umask 077
dir=$(mktemp -d /tmp/mz-fleet.XXXXXXXX)
trap "rm -rf -- $dir" EXIT
cd "$dir"
echo "STAGE $dir"
read -r ack
test "$ack" = start
cd application
node scripts/browser-mac-peer.mjs'`;

async function stage(name, dir) {
  assert.match(dir, /^\/tmp\/mz-fleet\.[a-zA-Z0-9]{8}$/);
  const archive = spawn(
    "tar",
    [
      "-czf",
      "-",
      "target/debug/morphz-edge",
      "application/scripts/browser-test-mac.mjs",
      "application/scripts/browser-mac-peer.mjs",
      "application/dist/browser-extension-qa",
      "application/node_modules/@playwright/test",
      "application/node_modules/playwright",
      "application/node_modules/playwright-core",
    ],
    {
      cwd: "..",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const copy = spawn("ssh", [...sshOptions, name, "tar -xzf - -C " + dir], {
    stdio: ["pipe", "ignore", "inherit"],
  });
  const [pack, unpack] = await Promise.all([
    once(archive, "close"),
    once(copy, "close"),
    pipeline(archive.stdout, copy.stdin),
  ]);
  assert.equal(pack[0], 0, "Packaging test programs failed");
  assert.equal(unpack[0], 0, "Installing temporary test programs failed");
}

export async function connectPeer(fixture, site, name, slots, engines) {
  const forwards = [site, fixture.runtimeUrl].flatMap((url) => {
    const { hostname, port } = new URL(url);
    assert.equal(hostname, "127.0.0.1");
    assert.ok(port);
    return ["-R", "127.0.0.1:" + port + ":127.0.0.1:" + port];
  });
  const link = spawn("ssh", [...sshOptions, ...forwards, name, run], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(link, "close");
  const lines = createInterface({ input: link.stdout })[Symbol.asyncIterator]();
  const close = async () => {
    link.stdin.end();
    const deadline = setTimeout(() => link.kill(), 20000);
    try {
      const [code] = await exit;
      assert.equal(code, 0, "Test peer exited with an error on " + name);
    } finally {
      clearTimeout(deadline);
    }
  };
  async function receive(prefix) {
    const deadline = setTimeout(() => link.stdin.end(), 60000);
    try {
      for (;;) {
        const { done, value } = await lines.next();
        if (done) throw Error("Lost test peer on " + name);
        if (value.startsWith(prefix)) return value.slice(prefix.length);
      }
    } finally {
      clearTimeout(deadline);
    }
  }
  async function send(data) {
    link.stdin.write(data + "\n");
    return JSON.parse(await receive("@"));
  }
  const request = (message) => send(JSON.stringify(message));
  try {
    await stage(name, await receive("STAGE "));
    assert.equal((await send("start")).state, "ready");
    const remotes = new Map();
    for (const index of slots) {
      const target = "edge-fleet-" + index;
      // Issue each expiring ticket only after the bundle is staged.
      const ticket = await fixture.createTemporaryEdgePairing();
      assert.equal(ticket.server, fixture.runtimeUrl);
      const engine = engines[index - 1];
      let reply = await request({ index, op: "pair", ticket, engine });
      for (const state of ["registered", "paired"]) {
        assert.equal(reply.target, target);
        assert.equal(reply.state, state);
        await verifyBrowserPairing(fixture, target, state);
        reply = await request({ confirmed: target });
      }
      assert.deepEqual(reply, { state: "status", target, connected: true });
      console.log("Ready on test peer", name, index, engine);
      remotes.set(index, {
        target,
        status: () => request({ index, op: "status" }),
        disconnect: () => request({ index, op: "disconnect" }),
      });
    }
    return { remotes, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
