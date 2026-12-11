import { programBudget } from "./program-contract.js";

type ResponseBody = {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  remainder?: Uint8Array;
  reads: Promise<void>;
};

export class BrowserProgramNetwork {
  private readonly lifetime = new AbortController();
  private readonly responses = new Map<number, ResponseBody>();
  private nextId = 0;
  private authorization?: Promise<void>;

  constructor(private readonly effectsPort: MessagePort | undefined) {}

  private authorize(): Promise<void> {
    const port = this.effectsPort;
    if (!port)
      throw new Error(
        "Network is disabled by the execution Permission Profile. If needed, request network with sandbox_permissions=require_escalated, requested_permissions.network=true, and a justification.",
      );
    return (this.authorization ??= new Promise<void>((resolve, reject) => {
      port.onmessage = ({ data }: MessageEvent<boolean>) => {
        if (data === true) resolve();
        else
          reject(
            new Error("The execution lease ended before the network request."),
          );
      };
      port.postMessage(null);
    }));
  }

  async open(url: string, init: RequestInit, body?: string | ArrayBuffer) {
    const request = new Request(url, {
      ...init,
      body,
      // A network grant does not materialize the Web App's ambient login.
      credentials: "omit",
      keepalive: false,
      signal: this.lifetime.signal,
    });
    await this.authorize();
    const response = await fetch(request);
    const id = ++this.nextId;
    if (response.body)
      this.responses.set(id, {
        reader: response.body.getReader(),
        reads: Promise.resolve(),
      });
    return {
      id,
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      type: response.type,
      redirected: response.redirected,
      headers: Array.from(response.headers.entries()),
      hasBody: response.body !== null,
    };
  }

  async read(id: number, length: number = programBudget.chunkBytes) {
    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      length > programBudget.chunkBytes
    )
      throw new Error("Invalid program response read size.");
    const body = this.responses.get(id);
    if (!body) return null;
    const result = body.reads.then(async () => {
      const chunk = body.remainder ?? (await body.reader.read()).value;
      if (!chunk) {
        this.responses.delete(id);
        return null;
      }
      body.remainder =
        length < chunk.byteLength ? chunk.subarray(length) : undefined;
      return new Uint8Array(chunk.subarray(0, length)).buffer;
    });
    body.reads = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async cancel(id: number) {
    const body = this.responses.get(id);
    this.responses.delete(id);
    await body?.reader.cancel();
  }

  dispose() {
    this.lifetime.abort();
    this.effectsPort?.close();
  }
}
