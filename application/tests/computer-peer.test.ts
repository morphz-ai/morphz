import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { ComputerPeer } from "../apps/web/src/features/execution/computer-peer.js";
import {
  computerCommand,
  type ComputerCommand,
} from "../packages/core/src/computer-use.js";

const key = "1".repeat(32),
  frame = "2".repeat(32),
  epoch = "3".repeat(32),
  peer = "4".repeat(32),
  ticket = "5".repeat(32);
const input = {
  action: "input",
  key,
  frame,
  sequence: 1,
  input: { action: "type", text: "中文标题" },
} as const;
const view = { action: "view", key, thumbnail: false } as const;

class Channel extends EventTarget {
  readyState = "open";
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  receive(data: string) {
    this.onmessage?.({ data });
  }
  close() {
    this.onclose?.();
  }
}
class Connection {
  static last: Connection;
  channels = new Map<string, Channel>();
  constructor() {
    Connection.last = this;
  }
  createDataChannel(name: string) {
    const dc = new Channel();
    this.channels.set(name, dc);
    return dc;
  }
  localDescription = { sdp: "fixture" };
  iceGatheringState = "complete";
  async createOffer() {
    return this.localDescription;
  }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  close() {}
}

test("direct window traffic keeps controls on the authenticated path and fails closed on partial replies", async (t) => {
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "RTCPeerConnection",
  );
  Object.defineProperty(globalThis, "RTCPeerConnection", {
    value: Connection,
    configurable: true,
  });
  t.after(() => {
    if (original)
      Object.defineProperty(globalThis, "RTCPeerConnection", original);
    else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  });
  const signals: ComputerCommand[] = [];
  const losses: boolean[] = [];
  const channel = new ComputerPeer(
    async (cmd) => {
      signals.push(computerCommand.parse(cmd));
      if (cmd.action === "offer") return { answer: "fixture", peer };
      if (cmd.action === "renew" && cmd.input) return { peer, ticket };
      if (cmd.action === "hangup") return {};
      throw Error("unexpected signalling");
    },
    (active) => losses.push(active),
  );
  t.after(() => channel.close());
  await channel.connect(epoch, key);
  assert.ok(channel.connected);
  const images = Connection.last.channels.get("morphz-view")!,
    controls = Connection.last.channels.get("morphz-input")!;
  const image = channel.send(view);
  await flush();
  assert.equal(controls.sent.length, 0);
  images.receive('+{"id":1,"receipt":{"jpeg":"AAA');
  const change = channel.send(input);
  await flush();
  assert.deepEqual(JSON.parse(controls.sent[0]!), {
    id: 1,
    command: input,
    ticket,
  });
  controls.receive('.{"id":1,"receipt":{"delivered":true}}');
  assert.ok((await change).delivered);
  images.receive('.A"}}');
  assert.equal((await image).jpeg, "AAAA");
  assert.ok(!JSON.stringify(signals).includes(input.input.text));
  const recoverable = channel.send({ ...input, sequence: 2 });
  await flush();
  controls.receive('.{"id":2,"error":"point_unavailable"}');
  await assert.rejects(recoverable, /point_unavailable/);
  assert.ok(channel.connected);
  assert.deepEqual(losses, []);
  const recovered = channel.send({ ...input, sequence: 3 });
  await flush();
  controls.receive('.{"id":3,"receipt":{"delivered":true}}');
  assert.ok((await recovered).delivered);
  const ambiguous = channel.send({ ...input, sequence: 4 });
  await flush();
  controls.receive('.{"id":1,"receipt":{"delivered":true}}');
  await assert.rejects(ambiguous, /断开/);
  assert.equal(controls.sent.length, 4);
  assert.deepEqual(
    signals.map((m) => m.action),
    ["offer", "renew", "renew", "renew", "renew", "hangup"],
  );
  assert.deepEqual(losses, [true]);
  assert.ok(!channel.connected);
});
test("reject oversized offers, invented relay credentials and cross-channel input", () => {
  assert.equal(
    computerCommand.safeParse({
      action: "offer",
      epoch,
      offer: "x".repeat(32769),
    }).success,
    false,
  );
  assert.equal(
    computerCommand.safeParse({
      action: "offer",
      epoch,
      offer: "x",
      iceServers: [],
    }).success,
    false,
  );
  assert.equal(
    computerCommand.safeParse({
      action: "renew",
      peer,
      input: true,
      command: input,
    }).success,
    false,
  );
});
