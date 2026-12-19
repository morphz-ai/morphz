import {
  computerReceipt,
  type ComputerCommand,
  type ComputerInput,
  type ComputerReceipt,
  type ComputerRequest,
} from "../../../../../packages/core/src/computer-use.js";
import type {
  ExecutionReadScope,
  ExecutionSnapshot,
} from "../../../../../packages/core/src/execution.js";
import { applicationCall } from "../../application-transport.js";
import { ComputerPeer } from "./computer-peer.js";
import { browserNodeId } from "../../../../../packages/core/src/execution-files.js";
import {
  executionJobsInReadingOrder,
  isNewerObservation,
} from "../../execution-presentation.js";
import { t } from "../../i18n/index.js";

export type ComputerSource = {
  jobId: string;
  scope: ExecutionReadScope;
  target: string;
  thread: string;
  observed?: Pick<
    Job,
    | "session_id"
    | "context_id"
    | "target_id"
    | "created_at"
    | "computer_surface"
    | "computer_tab"
    | "tool_name"
  >;
};
type Job = ExecutionSnapshot["jobs"][number];
function observation(job: Job) {
  const standalone = job.target_id?.startsWith("browser-edge-");
  if (
    standalone &&
    (!browserNodeId.safeParse(job.target_id).success ||
      !job.computer_surface ||
      !job.computer_tab ||
      job.tool_name !== "browser_use")
  )
    return;
  if (job.tool_name === "browser_use" && job.computer_action === "tab")
    return "tab";
  if (job.tool_name !== "computer_use") return;
  const action =
    job.computer_action ??
    (job.request as { action?: unknown } | undefined)?.action;
  if (action === "observe" || action === "release") return action;
}
export function activeWindowJob(jobs: Job[]) {
  const retired = new Set<string>();
  for (const job of executionJobsInReadingOrder(jobs)) {
    if (job.status !== "succeeded" || job.cancel_requested_at) continue;
    if (
      job.computer_tab &&
      (job.interaction_action === "close" ||
        job.interaction_action === "navigate")
    ) {
      retired.add(job.computer_tab);
    }
    const action = observation(job);
    if (!action || (job.computer_tab && retired.has(job.computer_tab)))
      continue;
    return action === "release" ? undefined : job;
  }
}

/** Only the already loaded, authorized activity page. Never list the browser profile. */
export function siblingTabs(current: Job, jobs: Job[]) {
  if (observation(current) !== "tab" || !current.computer_tab) return [];
  const seen = new Set<string>();
  const result: Job[] = [];
  for (const j of executionJobsInReadingOrder(jobs)) {
    const page = j.computer_tab;
    if (
      !page ||
      seen.has(page) ||
      j.status !== "succeeded" ||
      j.cancel_requested_at ||
      j.thread_id !== current.thread_id ||
      j.session_id !== current.session_id ||
      j.target_id !== current.target_id ||
      j.context_id !== current.context_id
    )
      continue;
    seen.add(page);
    if (observation(j) === "tab" && j.computer_surface) result.push(j);
  }
  return result;
}

export function observedSurface({
  session_id,
  context_id,
  target_id,
  created_at,
  computer_surface,
  computer_tab,
  tool_name,
}: Job) {
  return {
    session_id,
    context_id,
    target_id,
    created_at,
    computer_surface,
    computer_tab,
    tool_name,
  };
}

export function tileIdentity(source: ComputerSource) {
  const route = source.observed;
  return JSON.stringify([
    source.thread,
    route?.session_id,
    route?.context_id,
    route?.target_id,
    route?.computer_tab,
  ]);
}

// Keep existing connections, including human leases, when adding peer tabs.
export function showSources(
  current: ComputerSource[],
  requested: ComputerSource[],
) {
  const result = [...current];
  const existing = new Set(result.map(tileIdentity));
  for (const source of requested) {
    const key = tileIdentity(source);
    if (existing.has(key)) continue;
    existing.add(key);
    result.push(source);
  }
  return result;
}

// Follow only verifiable observations in the already selected route. The
// server independently resolves every new job and checks the original actor.
export function nextSurface(
  source: ComputerSource,
  jobs: Job[],
  lost = false,
  pinned = false,
) {
  const prev = source.observed;
  if (!prev?.computer_surface) return;
  const job = activeWindowJob(
    jobs.filter(
      (j) =>
        j.session_id === prev.session_id &&
        j.context_id === prev.context_id &&
        j.target_id === prev.target_id &&
        (!pinned || j.computer_tab === prev.computer_tab) &&
        j.thread_id === source.thread,
    ),
  );
  if (
    !job?.computer_surface ||
    job.id === source.jobId ||
    (job.computer_surface === prev.computer_surface &&
      !(lost && job.tool_name === "browser_use")) ||
    !isNewerObservation(job.created_at, prev.created_at)
  )
    return;
  return { ...source, jobId: job.id, observed: observedSurface(job) };
}

export function windowPoint(
  rect: Pick<DOMRect, "width" | "height" | "left" | "top">,
  image: { width: number; height: number },
  clientX: number,
  clientY: number,
) {
  const scale = Math.min(rect.width / image.width, rect.height / image.height);
  const width = scale * image.width,
    height = scale * image.height;
  const x = (clientX - rect.left - (rect.width - width) / 2) / width;
  const y = (clientY - rect.top - (rect.height - height) / 2) / height;
  if (x >= 0 && x < 1 && y >= 0 && y < 1) return { x, y };
}

export type ViewerState = {
  receipt?: ComputerReceipt;
  mine: boolean;
  busy: boolean;
  error?: string;
};
type Call = (request: ComputerRequest) => Promise<ComputerReceipt>;

export const connectViewer =
  (identity: string): Call =>
  async (request) =>
    computerReceipt.parse(
      await applicationCall("execution.computer", request, {
        identityGeneration: identity,
        signal: AbortSignal.timeout(9000),
      }),
    );

/** A live view owns one request at a time. Stop pulling pixels when hidden.
 * Never retry input, infer delivery, or resume the Agent on window close. */
export class ComputerViewer {
  private direct?: ComputerPeer;
  private attempted?: string;
  private viewer?: string;
  private key?: string;
  private sequence = 0;
  private version = 0;
  private closed = false;
  private visible = false;
  private timer?: ReturnType<typeof setTimeout>;
  private painting = false;
  // The extension invalidates *all* captured frames on each input. Keep the
  // same short history as the node, including the image still being decoded.
  private tabFrames: string[] = [];
  private state: ViewerState = { mine: false, busy: false };
  thumbnail = false;
  private menuOffset = 0;
  menuPage(offset: number) {
    if (this.key && this.visible && !this.state.busy) this.menuOffset = offset;
  }
  constructor(
    private readonly source: ComputerSource,
    private readonly call: Call,
    private readonly update: (state: ViewerState) => void,
  ) {}
  private emit(patch: Partial<ViewerState>) {
    if (this.closed) return;
    this.state = { ...this.state, ...patch, mine: !!this.key };
    this.update(this.state);
  }
  private async release(viewer: string, key?: string) {
    if (key)
      await this.call({
        action: "send",
        viewer,
        command: { action: "pause", key },
      }).catch(() => {});
    await this.call({ action: "close", viewer }).catch(() => {});
  }
  private clear() {
    this.direct?.close();
    this.direct = undefined;
    this.attempted = undefined;
    clearTimeout(this.timer);
    this.version++;
    const { viewer, key } = this;
    this.viewer = undefined;
    this.key = undefined;
    this.sequence = 0;
    this.menuOffset = 0;
    this.painting = false;
    this.tabFrames = [];
    if (viewer) void this.release(viewer, key);
  }
  setVisible(visible: boolean) {
    if (this.closed || visible === this.visible) return;
    this.visible = visible;
    if (visible) void this.open();
    else {
      this.clear();
      this.emit({ receipt: undefined, busy: false });
    }
  }
  close() {
    this.closed = true;
    this.clear();
  }
  private fail(error: unknown) {
    this.clear();
    this.emit({
      receipt: undefined,
      busy: false,
      error:
        error instanceof Error
          ? error.message
          : t("execution.computer.errorNodeDisconnected"),
    });
  }
  async open() {
    if (this.closed || !this.visible) return;
    this.clear();
    const version = this.version;
    this.emit({ busy: true, receipt: undefined, error: undefined });
    try {
      const { viewer } = await this.call({
        action: "open",
        jobId: this.source.jobId,
        scope: this.source.scope,
      });
      if (!viewer) throw new Error(t("execution.computer.errorWindowUnavailable"));
      if (version !== this.version) return void this.release(viewer);
      this.viewer = viewer;
      this.emit({ busy: false });
      await this.paint();
    } catch (e) {
      if (version === this.version) this.fail(e);
    }
  }
  private tryDirect(viewer: string, receipt: ComputerReceipt) {
    const { epoch, rtc_available } = receipt;
    if (
      !rtc_available ||
      !epoch ||
      this.attempted === epoch ||
      typeof RTCPeerConnection === "undefined"
    )
      return;
    this.attempted = epoch;
    this.direct?.close();
    this.direct = undefined;
    try {
      const direct: ComputerPeer = new ComputerPeer(
        (command) => this.call({ action: "send", viewer, command }),
        (active) => {
          if (this.direct !== direct) return;
          this.direct = undefined;
          // A failed negotiation keeps the existing authenticated path.
          // After delivery begins a broken channel stops control immediately.
          if (active)
            this.fail(new Error(t("execution.computer.errorRealtimeLost")));
        },
      );
      this.direct = direct;
      void direct.connect(epoch, this.key);
    } catch {
      /* The host may disallow WebRTC. No input was issued. */
    }
  }
  private async paint(afterTabInput = false) {
    if (
      !this.viewer ||
      this.painting ||
      (this.state.busy && !afterTabInput) ||
      !this.visible ||
      this.closed
    )
      return;
    const start = performance.now();
    const version = this.version;
    this.painting = true;
    try {
      const command: Extract<ComputerCommand, { action: "view" }> = {
        action: "view",
        ...(this.state.receipt?.preview_id
          ? { previous: this.state.receipt.preview_id }
          : {}),
        key: this.key,
        thumbnail: this.thumbnail && !this.key,
        ...(this.key && this.menuOffset
          ? { menu_offset: this.menuOffset }
          : {}),
      };
      const direct = this.direct?.connected ? this.direct : undefined;
      const receipt = direct
        ? await direct.send(command)
        : await this.call({ action: "send", viewer: this.viewer, command });
      if (version !== this.version) return;
      if (
        !receipt.epoch ||
        !receipt.controller ||
        (this.key && (!receipt.frame || receipt.controller !== "human"))
      )
        throw new Error(t("execution.computer.errorControlChanged"));
      if (receipt.unchanged) {
        const prior = this.state.receipt;
        if (
          !prior?.jpeg ||
          !prior.source?.window ||
          !prior.width ||
          !prior.height ||
          !prior.preview_id ||
          prior.preview_id !== receipt.preview_id ||
          prior.epoch !== receipt.epoch ||
          prior.source?.window !== receipt.source?.window ||
          prior.width !== receipt.width ||
          prior.height !== receipt.height
        )
          throw new Error(t("execution.computer.errorFrameExpired"));
        receipt.jpeg = prior.jpeg;
      }
      if (!receipt.jpeg && receipt.controller === "agent")
        throw new Error(t("execution.computer.errorNoFrame"));
      if (!receipt.menu) this.menuOffset = 0;
      if (
        this.key &&
        receipt.frame &&
        this.source.observed?.tool_name === "browser_use"
      )
        this.tabFrames = [receipt.frame, ...this.tabFrames.slice(0, 4)];
      this.emit({ receipt, busy: false });
      if (receipt.jpeg) {
        if (!direct) this.tryDirect(this.viewer, receipt);
        const delay = this.thumbnail && !this.key ? 450 : direct ? 66 : 145;
        this.timer = setTimeout(
          () => void this.paint(),
          Math.max(0, delay - (performance.now() - start)),
        );
      }
    } catch (e) {
      if (version === this.version) this.fail(e);
    } finally {
      if (version === this.version) this.painting = false;
    }
  }
  async control(
    action: "take" | "hand_back" | "stop" | ComputerInput,
    displayedFrame?: string,
  ) {
    const { receipt, busy } = this.state;
    const viewer = this.viewer;
    const tab = this.source.observed?.tool_name === "browser_use";
    if (this.closed || !this.visible || !viewer || busy || !receipt?.epoch)
      return false;
    let command: ComputerCommand;
    if (action === "take" || action === "stop")
      command = { action, epoch: receipt.epoch };
    else if (action === "hand_back") {
      if (!this.key) return false;
      command = { action, key: this.key };
    } else {
      // Click coordinates belong to the decoded pixels on screen. An
      // in-flight preview can already hold the token for a later image.
      // Keys chained after a confirmed click use the newly observed focus.
      // Never rebind a pointer gesture to a different image.
      const keyboard = ["type", "key", "shortcut"].includes(action.action);
      const frame =
        tab && keyboard ? receipt.frame : (displayedFrame ?? receipt.frame);
      if (!this.key || !frame) return false;
      if (tab && !this.tabFrames.includes(frame)) return false;
      command = {
        action: "input",
        key: this.key,
        frame,
        sequence: ++this.sequence,
        input: action,
      };
    }
    this.tabFrames = [];
    this.menuOffset = 0;
    clearTimeout(this.timer);
    if (command.action !== "input") {
      this.direct?.close();
      this.direct = undefined;
    }
    const version = ++this.version;
    this.painting = false;
    this.emit({ busy: true });
    try {
      const reply =
        command.action === "input" && this.direct?.connected
          ? await this.direct.send(command)
          : await this.call({ action: "send", viewer, command });
      if (version !== this.version) {
        if (reply.key) void this.release(viewer, reply.key);
        return false;
      }
      if (action === "take") {
        if (!reply.key || reply.controller !== "human")
          throw new Error(t("execution.computer.errorTakeOverUnconfirmed"));
        this.key = reply.key;
        this.sequence = 0;
      } else if (action === "stop") {
        if (reply.controller !== "stopped")
          throw new Error(t("execution.computer.errorStopUnconfirmed"));
        this.clear();
        this.emit({ busy: false, receipt: reply });
        return true;
      } else if (action === "hand_back") {
        if (reply.controller !== "agent")
          throw new Error(t("execution.computer.errorHandBackUnconfirmed"));
        this.key = undefined;
      } else if (!reply.delivered)
        throw new Error(t("execution.computer.errorInputUnconfirmed"));
      if (tab && command.action === "input") {
        await this.paint(true);
        return (
          version === this.version &&
          this.state.receipt?.epoch === receipt.epoch &&
          !!this.state.receipt?.frame &&
          this.state.receipt.frame !== command.frame
        );
      }
      this.emit({
        receipt:
          command.action === "input"
            ? receipt
            : {
                ...receipt,
                ...reply,
                frame: undefined,
                key: undefined,
                preview_id: undefined,
                pointer: undefined,
              },
        busy: false,
      });
      void this.paint();
      return true;
    } catch (e) {
      if (version === this.version) this.fail(e);
      return false;
    }
  }
}
