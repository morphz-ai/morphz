import { z } from "zod";
import {
  browserNodeId,
  type BrowserEdgeBinding,
} from "../../core/src/execution-files.js";
import { browserIdentity } from "./identity.js";

const challenge = z.object({ challenge_id: z.string(), nonce: z.string() });
const connection = z.object({
  token: z.string(),
  expires_at: z.iso.datetime({ offset: true }),
});
const jobRecord = z.object({
  job_id: z.string().min(1).max(200),
  target_id: browserNodeId,
  provider_node_id: browserNodeId,
  tool_name: z.string().min(1),
  arguments: z.string(),
  route: z.record(z.string(), z.unknown()),
  claim_token: z.string().min(1),
  revision: z.number().safe().int().positive(),
  status: z.string(),
});
export type ClaimedBrowserJob = z.infer<typeof jobRecord>;
export type BrowserEdgeIdentity = Awaited<ReturnType<typeof browserIdentity>>;

export class BrowserEdgeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const jsonPost = (value: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(value),
});

export class BrowserEdgeNode {
  private profileConfirmed = false;
  private connected?: z.infer<typeof connection>;
  private connecting?: Promise<z.infer<typeof connection>>;
  private readonly workerId = crypto.randomUUID();

  constructor(
    readonly binding: BrowserEdgeBinding,
    private readonly identity: BrowserEdgeIdentity,
    private readonly csrfToken: string,
    private readonly closeSignal: AbortSignal,
  ) {}

  private async send(path: string, options: RequestInit = {}, token?: string) {
    const headers = new Headers(options.headers);
    headers.set("x-morphz-token", this.csrfToken);
    if (token) headers.set("x-morphz-browser-edge-token", token);
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.closeSignal])
      : this.closeSignal;
    return fetch(
      `/api/platform/browser-edge/nodes/${this.binding.node_id}${path}`,
      {
        ...options,
        headers,
        signal,
        credentials: "same-origin",
        redirect: "error",
        cache: "no-store",
      },
    );
  }

  private async proof() {
    const current = challenge.parse(
      await this.json(await this.send("/challenge", jsonPost({}))),
    );
    const signature = await this.identity.sign(
      this.binding.node_id,
      current.challenge_id,
      current.nonce,
    );
    return connection.parse(
      await this.json(
        await this.send("/connect", jsonPost({ ...current, signature })),
      ),
    );
  }

  private async credential() {
    if (
      this.connected &&
      Date.parse(this.connected.expires_at) > Date.now() + 30_000
    )
      return this.connected.token;
    const pending = (this.connecting ??= this.proof());
    try {
      this.connected = await pending;
      return this.connected.token;
    } finally {
      if (this.connecting === pending) this.connecting = undefined;
    }
  }

  async authorized(path: string, options?: RequestInit) {
    const token = await this.credential();
    const response = await this.send(path, options, token);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    if (this.connected?.token === token) this.connected = undefined;
    return this.send(path, options, await this.credential());
  }

  async json(response: Response): Promise<unknown> {
    if (response.status === 204) return null;
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return body;
    const detail = z.object({ message: z.string() }).safeParse(body);
    throw new BrowserEdgeHttpError(
      response.status,
      detail.success
        ? detail.data.message
        : `浏览器执行节点请求失败（${response.status}）。`,
    );
  }

  async announce(web = false) {
    const capabilities =
      typeof Worker === "function" &&
      typeof WebAssembly === "object" &&
      "FileReaderSync" in globalThis
        ? ["run_program"]
        : [];
    if (web) capabilities.push("browser_use");
    const attest = !!this.binding.profile_id && !this.profileConfirmed;
    const heartbeat = jsonPost({
      capabilities,
      ...(attest
        ? {
            metadata: {
              browser_profile: {
                public_key: this.identity.profilePublicKey,
                signature: this.identity.profileSignature,
              },
            },
          }
        : {}),
    });
    if (web) {
      const headers = new Headers(heartbeat.headers);
      headers.set("x-morphz-tab-viewer", "1");
      heartbeat.headers = headers;
    }
    const reply = await this.authorized("/heartbeat", heartbeat);
    const record = await this.json(reply);
    if (attest) {
      if (
        (record as { metadata?: { browser_profile_id?: string } })?.metadata
          ?.browser_profile_id !== this.binding.profile_id
      )
        throw new BrowserEdgeHttpError(
          403,
          "浏览器配置已变化，请重新连接工作区。",
        );
      this.profileConfirmed = true;
    }
    const ticket = web && reply.headers.get("x-morphz-tab-viewer");
    // The extension receives a short-lived /computer ticket only. The
    // general node bearer and the signing key stay in this worker.
    return ticket
      ? {
          nodeId: this.binding.node_id,
          csrfToken: this.csrfToken,
          token: ticket,
          ...(reply.headers.get("x-morphz-tab-duplex") === "1" && {
            duplex: true,
          }),
        }
      : null;
  }

  async claim() {
    const response = await this.authorized(
      "/jobs/claim?wait_seconds=0",
      jsonPost({
        worker_id: this.workerId,
        lease_seconds: 45,
      }),
    );
    if (response.status === 204) return null;
    const { job } = z
      .object({ job: jobRecord })
      .parse(await this.json(response));
    if (
      job.target_id !== this.binding.target_id ||
      job.provider_node_id !== this.binding.node_id
    )
      throw new Error("浏览器收到了属于其他节点的命令。");
    return job;
  }

  async renew(job: ClaimedBrowserJob, sideEffects: boolean) {
    const response = await this.authorized(
      `/jobs/${encodeURIComponent(job.job_id)}/heartbeat`,
      jsonPost({
        expected_revision: job.revision,
        claim_token: job.claim_token,
        lease_seconds: 45,
        side_effect_started: sideEffects,
      }),
    );
    return jobRecord.parse(await this.json(response));
  }

  async finish(
    job: ClaimedBrowserJob,
    result: { output: string } | { error: string } | { status: "cancelled" },
  ) {
    await this.json(
      await this.authorized(
        `/jobs/${encodeURIComponent(job.job_id)}/finish`,
        jsonPost({
          expected_revision: job.revision,
          claim_token: job.claim_token,
          ...("status" in result
            ? result
            : {
                status: "output" in result ? "succeeded" : "failed",
                ...result,
              }),
        }),
      ),
    );
  }
}
