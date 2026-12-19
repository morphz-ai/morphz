import {
  computerReceipt,
  type ComputerReceipt,
  type ComputerCommand,
} from "../../../../../packages/core/src/computer-use.js";
import { t } from "../../i18n/index.js";
type Signal = (command: ComputerCommand) => Promise<ComputerReceipt>;
type Pending = {
  id: number;
  parts: string;
  resolve: (value: ComputerReceipt) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
const lost = () => new Error(t("execution.computer.errorRealtimeLost"));

// One ordered stream per direction of work. A large window must not put
// pointer input behind its remaining chunks. Neither lane replays a write.
class Lane {
  private pending?: Pending;
  private id = 0;
  constructor(
    readonly dc: RTCDataChannel,
    private readonly failed: () => void,
  ) {
    dc.onclose = dc.onerror = failed;
    dc.onmessage = ({ data }) => {
      const p = this.pending;
      if (
        !p ||
        typeof data !== "string" ||
        !/^[.+]/.test(data) ||
        data.length > 12289 ||
        data.length + p.parts.length > 3_000_001
      ) {
        failed();
        return;
      }
      p.parts += data.slice(1);
      if (data[0] === "+") return;
      try {
        const message = JSON.parse(p.parts);
        if (message.id !== p.id) throw lost();
        if (typeof message.error === "string") {
          this.pending = undefined;
          clearTimeout(p.timer);
          p.reject(new Error(message.error));
          return;
        }
        const receipt = computerReceipt.parse(message.receipt);
        this.pending = undefined;
        clearTimeout(p.timer);
        p.resolve(receipt);
      } catch {
        failed();
      }
    };
  }
  send(command: ComputerCommand, ticket?: string) {
    if (this.pending || this.dc.readyState !== "open")
      return Promise.reject(lost());
    return new Promise<ComputerReceipt>((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(this.failed, 4000);
      this.pending = { id, parts: "", resolve, reject, timer };
      try {
        this.dc.send(JSON.stringify({ id, command, ticket }));
      } catch {
        this.failed();
      }
    });
  }
  close() {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(lost());
      this.pending = undefined;
    }
    this.dc.onclose = this.dc.onerror = this.dc.onmessage = null;
    this.dc.close();
  }
}

// Offer/answer, controller transitions, lease renewals and one-shot input
// authorizations remain in execution.computer. A peer is never transferable
// across viewers, windows or control epochs.
export class ComputerPeer {
  private readonly pc = new RTCPeerConnection();
  private readonly view: Lane;
  private readonly input: Lane;
  private peer?: string;
  private renewed = 0;
  private closed = false;
  private ready = false;
  private previewing?: Promise<ComputerReceipt>;
  private readonly life = new AbortController();
  constructor(
    private readonly signal: Signal,
    private readonly onLost: (active: boolean) => void,
  ) {
    const fail = () => this.fail();
    this.view = new Lane(this.pc.createDataChannel("morphz-view"), fail);
    this.input = new Lane(this.pc.createDataChannel("morphz-input"), fail);
    this.pc.onconnectionstatechange = () => {
      if (
        ["failed", "disconnected", "closed"].includes(this.pc.connectionState)
      )
        this.fail();
    };
  }
  private fail() {
    if (this.closed) return;
    const active = this.ready;
    this.close();
    this.onLost(active);
  }
  private async wait(
    source: EventTarget,
    event: string,
    check: () => boolean,
    ms: number,
  ) {
    if (this.closed) throw lost();
    if (check()) return;
    const life = this.life.signal;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        source.removeEventListener(event, changed);
        life.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        cleanup();
        reject(lost());
      };
      const changed = () => {
        if (check()) {
          cleanup();
          resolve();
        }
      };
      const timer = setTimeout(cancel, ms);
      source.addEventListener(event, changed);
      life.addEventListener("abort", cancel, { once: true });
    });
  }
  async connect(epoch: string, key?: string) {
    try {
      await this.pc.setLocalDescription(await this.pc.createOffer());
      await this.wait(
        this.pc,
        "icegatheringstatechange",
        () => this.pc.iceGatheringState === "complete",
        2500,
      );
      const offer = this.pc.localDescription?.sdp;
      if (this.closed || !offer) return this.fail();
      const receipt = await this.signal({ action: "offer", offer, epoch, key });
      if (!receipt.peer || !receipt.answer) throw lost();
      if (this.closed) {
        void this.hangup(receipt.peer);
        return;
      }
      this.peer = receipt.peer;
      this.renewed = performance.now();
      await this.pc.setRemoteDescription({
        type: "answer",
        sdp: receipt.answer,
      });
      await Promise.all(
        [this.view, this.input].map(({ dc }) =>
          this.wait(dc, "open", () => dc.readyState === "open", 4000),
        ),
      );
      if (!this.closed) this.ready = true;
    } catch {
      this.fail();
    }
  }
  get connected() {
    return this.ready && !this.closed;
  }
  private async renew(input: boolean) {
    const peer = this.peer;
    if (!this.connected || !peer) throw lost();
    const now = performance.now();
    if (!input && now - this.renewed < 2400) return;
    const receipt = await this.signal({ action: "renew", peer, input });
    if (!this.connected || receipt.peer !== peer || (input && !receipt.ticket))
      throw lost();
    this.renewed = now;
    return receipt.ticket;
  }
  async send(command: Extract<ComputerCommand, { action: "view" | "input" }>) {
    if (command.action === "input") {
      const ticket = await this.renew(true);
      return this.input.send(command, ticket);
    }
    // A gesture requests a fresh preview while the previous image can
    // still be in flight. Drain it, but never paint over the new gesture.
    if (this.previewing) await this.previewing;
    const delivery = this.renew(false).then(() => this.view.send(command));
    this.previewing = delivery;
    try {
      return await delivery;
    } finally {
      if (this.previewing === delivery) this.previewing = undefined;
    }
  }
  private async hangup(peer: string) {
    await this.signal({ action: "hangup", peer }).catch(() => {});
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.life.abort();
    this.pc.onconnectionstatechange = null;
    this.view.close();
    this.input.close();
    this.pc.close();
    if (this.peer) void this.hangup(this.peer);
  }
}
