import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { createInterface } from "node:readline";
import type { JsonValue } from "../../cognitive-app-sdk/src/protocol.js";
import {
  CognitiveAppTransportError,
  type CognitiveAppPath,
} from "./cognitive-app-transport.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

export type LocalCognitiveAppTransportConfig =
  | {
      readonly kind: "unix-socket";
      readonly socketPath: string;
      readonly credential?: string;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "named-pipe";
      readonly pipePath: string;
      readonly credential?: string;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "stdio";
      readonly command: string;
      readonly args?: readonly string[];
      readonly cwd?: string;
      readonly envAllowlist?: Readonly<Record<string, string>>;
      readonly timeoutMs?: number;
    };

export type LocalCognitiveAppTransport = Readonly<{
  post(
    path: CognitiveAppPath,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<JsonValue>;
  close(): Promise<void>;
}>;

function requestOverSocket(
  socketPath: string,
  path: CognitiveAppPath,
  payload: unknown,
  options: {
    readonly credential?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<JsonValue> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise<JsonValue>((resolve, reject) => {
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = http.request(
      {
        socketPath,
        path: `/${path}`,
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.byteLength),
          ...(options.credential
            ? { authorization: `Bearer ${options.credential}` }
            : {}),
        },
        signal: options.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy();
            finishError(new CognitiveAppTransportError("response"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          const status = res.statusCode ?? 502;
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: JsonValue;
          try {
            parsed = JSON.parse(text) as JsonValue;
          } catch {
            finishError(new CognitiveAppTransportError("response"));
            return;
          }
          if (status < 200 || status >= 300) {
            finishError(new CognitiveAppTransportError("response"));
            return;
          }
          settled = true;
          resolve(parsed);
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finishError(new CognitiveAppTransportError("timeout"));
    });
    req.on("error", () => {
      finishError(new CognitiveAppTransportError("network"));
    });
    req.end(body);
  });
}

function createStdioTransport(
  config: Extract<LocalCognitiveAppTransportConfig, { kind: "stdio" }>,
): LocalCognitiveAppTransport {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let child: ChildProcess | null = null;
  const pending = new Map<
    string,
    {
      resolve: (value: JsonValue) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function failAll(reason: "network" | "cancelled") {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new CognitiveAppTransportError(reason));
    }
  }

  function ensureStarted(): ChildProcess {
    if (child && !child.killed && child.exitCode === null) {
      return child;
    }
    const cleanEnv: Record<string, string> = {};
    if (process.env.PATH) cleanEnv.PATH = process.env.PATH;
    if (config.envAllowlist) {
      for (const [k, v] of Object.entries(config.envAllowlist)) {
        cleanEnv[k] = v;
      }
    }
    const spawned = spawn(config.command, [...(config.args ?? [])], {
      cwd: config.cwd,
      env: cleanEnv,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    });
    child = spawned;
    if (spawned.stdout) {
      const rl = createInterface({ input: spawned.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        if (Buffer.byteLength(line, "utf8") > MAX_RESPONSE_BYTES) return;
        let frame: { id?: string; status?: number; body?: JsonValue };
        try {
          frame = JSON.parse(line) as typeof frame;
        } catch {
          return;
        }
        if (!frame.id) return;
        const entry = pending.get(frame.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(frame.id);
        const status = frame.status ?? 502;
        if (status < 200 || status >= 300) {
          entry.reject(new CognitiveAppTransportError("response"));
          return;
        }
        entry.resolve((frame.body ?? null) as JsonValue);
      });
    }
    spawned.on("exit", () => {
      if (child === spawned) child = null;
      failAll("network");
    });
    spawned.on("error", () => {
      if (child === spawned) child = null;
      failAll("network");
    });
    return spawned;
  }

  return {
    post(path, payload, signal) {
      const proc = ensureStarted();
      if (!proc.stdin) {
        return Promise.reject(new CognitiveAppTransportError("network"));
      }
      const id = randomUUID();
      return new Promise<JsonValue>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new CognitiveAppTransportError("cancelled"));
          return;
        }
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new CognitiveAppTransportError("timeout"));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              const entry = pending.get(id);
              if (!entry) return;
              clearTimeout(entry.timer);
              pending.delete(id);
              entry.reject(new CognitiveAppTransportError("cancelled"));
            },
            { once: true },
          );
        }
        proc.stdin!.write(`${JSON.stringify({ id, path, payload })}\n`);
      });
    },
    async close() {
      failAll("cancelled");
      if (child && !child.killed) {
        child.kill();
        child = null;
      }
    },
  };
}

export function createLocalCognitiveAppTransport(
  config: LocalCognitiveAppTransportConfig,
): LocalCognitiveAppTransport {
  if (config.kind === "unix-socket") {
    return {
      post: (path, payload, signal) =>
        requestOverSocket(config.socketPath, path, payload, {
          credential: config.credential,
          timeoutMs: config.timeoutMs,
          signal,
        }),
      close: async () => {},
    };
  }
  if (config.kind === "named-pipe") {
    return {
      post: (path, payload, signal) =>
        requestOverSocket(config.pipePath, path, payload, {
          credential: config.credential,
          timeoutMs: config.timeoutMs,
          signal,
        }),
      close: async () => {},
    };
  }
  return createStdioTransport(config);
}
