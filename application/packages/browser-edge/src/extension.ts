import { sha256 } from "@noble/hashes/sha2.js";
import { extensionWork } from "../../core/src/browser-extension.js";
import { hex } from "./identity.js";
import type { BrowserWorkspace } from "./workspace.js";
import type { ClaimedBrowserJob } from "./node.js";
export type ExtensionDispatch = (
  job: ClaimedBrowserJob,
  workspace: BrowserWorkspace,
  signal: AbortSignal,
  accept: () => Promise<void>,
) => Promise<string>;

// Only the claiming worker can initiate an operation. The bridge receives the
// immutable execution scope, not the node key, API token, or a general file API.
export function extensionDispatch(port: MessagePort): ExtensionDispatch {
  port.start();
  const artifacts = new Map<
    string,
    { owner: string; path: string; name: string; version: string }
  >();
  return async (job, workspace, signal, accept) => {
    const s = job.route.execution_scope as Record<string, unknown> | undefined;
    const request = extensionWork.parse({
      job: job.job_id,
      task: JSON.parse(job.arguments),
      owner: {
        principal: s?.principal_id,
        agent: s?.agent_id,
        thread: s?.thread_id,
        context: s?.context_id,
        session: s?.session_id,
        target: job.target_id,
      },
    });
    const cmd = request.task.command;
    const owner = JSON.stringify(request.owner);
    let input: File | undefined;
    if (cmd.type === "upload") {
      const artifact = artifacts.get(cmd.file);
      if (!artifact || artifact.owner !== owner)
        throw new Error("请为当前任务选择已授权的工作区文件。");
      input = await workspace.file(artifact.path);
      const digest = sha256.create();
      await input.stream().pipeTo(
        new WritableStream({
          write: (chunk) => {
            digest.update(chunk);
          },
        }),
        { signal },
      );
      if ("sha256:" + hex(digest.digest()) !== artifact.version)
        throw new Error("工作区文件已变更，请重新确认。");
    }
    const id = crypto.randomUUID();
    await accept();
    const stop = AbortSignal.any([
      signal,
      AbortSignal.timeout(
        cmd.type === "collect" || input ? 10 * 60_000 : 35000,
      ),
    ]);
    stop.throwIfAborted();
    let resolve!: (value: string) => void;
    let reject!: (reason: Error) => void;
    const result = new Promise<string>((ok, no) => {
      resolve = ok;
      reject = no;
    });
    const response = { resolve, reject, promise: result };
    let transfer: ReturnType<typeof openOutput> | undefined;
    let done = false;
    const abort = () => {
      if (done) return;
      done = true;
      port.postMessage({ id, cancel: true });
      void transfer?.close().catch(() => {});
      response.reject(
        new Error("扩展已断开或操作超时，请核实当前状态，不要重复提交。"),
      );
    };
    function openOutput() {
      if (cmd.type !== "collect") throw new Error("没有接收文件的授权。");
      const file = crypto.randomUUID();
      const path = "/workspace/downloads/" + file + "/" + cmd.name;
      const stream = new TransformStream<Uint8Array<ArrayBuffer>>();
      const writer = stream.writable.getWriter();
      const save = workspace.write(path, stream.readable, { signal: stop });
      void save.catch(abort);
      let length = 0;
      const hash = sha256.create();
      return {
        async write(chunk: string, offset: number) {
          if (chunk.length > 256 * 1024 || offset !== length)
            throw new Error("文件分块顺序错误。");
          const data = Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0));
          hash.update(data);
          await writer.write(data);
          length += data.byteLength;
          port.postMessage({ id, offset: length });
        },
        async finish(bytes: number) {
          if (length !== bytes) throw new Error("文件长度不一致。");
          await writer.close();
          await save;
          return { file, path, bytes, version: "sha256:" + hex(hash.digest()) };
        },
        async close() {
          await writer.abort().catch(() => {});
          await save.catch(() => {});
        },
      };
    }
    let writing = false;
    let sent = 0;
    const receive = async ({ data }: MessageEvent) => {
      if (done || data?.id !== id) return;
      if (writing) return abort();
      writing = true;
      try {
        if (input && data.pull !== undefined) {
          if (sent >= input.size || data.pull !== sent) throw new Error();
          const bytes = new Uint8Array(
            await input.slice(sent, sent + 49152).arrayBuffer(),
          );
          stop.throwIfAborted();
          sent += bytes.length;
          port.postMessage({
            id,
            part: btoa(String.fromCharCode(...bytes)),
            sent,
          });
          return;
        }
        if (typeof data.chunk === "string") {
          transfer ??= openOutput();
          await transfer.write(data.chunk, data.offset);
          return;
        }
        const value = data.result;
        if (!value || typeof value !== "object") throw new Error();
        if (cmd.type === "collect" && Number.isSafeInteger(value.collected)) {
          transfer ??= openOutput();
          value.artifact = await transfer.finish(value.collected);
          artifacts.set(value.artifact.file, {
            ...value.artifact,
            name: cmd.name,
            owner,
          });
        } else if (transfer) await transfer.close();
        const text = JSON.stringify(value);
        if (new TextEncoder().encode(text).byteLength > 60000)
          throw new Error();
        done = true;
        response.resolve(text);
      } catch {
        abort();
      } finally {
        writing = false;
      }
    };
    port.addEventListener("message", receive);
    stop.addEventListener("abort", abort, { once: true });
    try {
      port.postMessage({
        id,
        request,
        ...(input ? { input: { name: input.name, bytes: input.size } } : {}),
      });
      return await response.promise;
    } finally {
      port.removeEventListener("message", receive);
      stop.removeEventListener("abort", abort);
    }
  };
}
