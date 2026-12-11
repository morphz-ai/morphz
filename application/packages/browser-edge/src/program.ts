import type { BrowserWorkspace } from "./workspace.js";
import {
  browserProgram,
  programBudget,
  type ProgramReply,
  type ProgramResult,
  type ProgramWork,
} from "./program-contract.js";

async function programKey(jobId: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(jobId),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function calculate(
  work: Omit<ProgramWork, "networkEffects">,
  signal: AbortSignal,
  beginNetwork?: () => Promise<void>,
): Promise<ProgramResult> {
  signal.throwIfAborted();
  const worker = new Worker(
    new URL("./program-runtime.worker.ts", import.meta.url),
    {
      type: "module",
      name: "Morphz Browser Program",
    },
  );
  const lifetime = AbortSignal.any([
    signal,
    AbortSignal.timeout(programBudget.timeMs),
  ]);
  const network = beginNetwork ? new MessageChannel() : undefined;
  if (network && beginNetwork) {
    network.port1.addEventListener(
      "message",
      () => {
        void beginNetwork().then(
          () => network.port1.postMessage(!lifetime.aborted),
          () => network.port1.postMessage(false),
        );
      },
      { once: true },
    );
    network.port1.start();
  }
  return new Promise((resolve, reject) => {
    const finish = () => {
      network?.port1.close();
      worker.terminate();
      lifetime.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      finish();
      reject(
        signal.aborted ? signal.reason : new Error("浏览器程序执行超时。"),
      );
    };
    lifetime.addEventListener("abort", cancel, { once: true });
    worker.addEventListener(
      "message",
      ({ data }: MessageEvent<ProgramReply>) => {
        if (lifetime.aborted) return cancel();
        finish();
        if (data.ok) resolve(data.result);
        else reject(new Error(data.error));
      },
      { once: true },
    );
    worker.addEventListener(
      "error",
      () => {
        finish();
        reject(new Error("浏览器程序运行器无法启动。"));
      },
      { once: true },
    );
    try {
      const transfers: Transferable[] =
        work.program.language === "wasm" ? [work.program.binary] : [];
      if (network) transfers.push(network.port2);
      worker.postMessage(
        { ...work, networkEffects: network?.port2 } satisfies ProgramWork,
        transfers,
      );
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

export async function executeBrowserProgram(
  workspace: BrowserWorkspace,
  jobId: string,
  argumentsJson: string,
  beginEffects: () => Promise<void>,
  signal: AbortSignal,
  networkAllowed: boolean,
) {
  const args = browserProgram.parse(JSON.parse(argumentsJson));
  const key = await programKey(jobId);
  const existing = await workspace.programReceipt(key);
  if (existing) return existing;
  const inputs = await Promise.all(
    args.inputs.map(async ({ name, path }) => ({
      name,
      file: await workspace.file(path),
    })),
  );
  let program: ProgramWork["program"];
  if (args.language === "wasm") {
    const module = await workspace.file(args.module_path);
    if (module.size > programBudget.moduleBytes)
      throw new Error("WebAssembly 模块超过执行预算。");
    program = { language: "wasm", binary: await module.arrayBuffer() };
  } else {
    program = { language: "javascript", source: args.source };
  }
  const result = await calculate(
    { files: { inputs, outputs: args.outputs }, program },
    signal,
    networkAllowed ? beginEffects : undefined,
  );
  return workspace.publishProgram(key, result, beginEffects, signal);
}
