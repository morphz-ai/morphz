import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createWritingEngine } from "./engine.mjs";
import {
  aliasPattern,
  editorialHarness,
  reviewRequest,
  writeRequest,
  writingHarness,
} from "./requests.mjs";
import { loadClient } from "./session-io.mjs";

const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/app.mjs", ["app.mjs", "text/javascript"]],
  ["/assistant.mjs", ["assistant.mjs", "text/javascript"]],
  ["/writing-range.mjs", ["writing-range.mjs", "text/javascript"]],
  ["/manuscripts.mjs", ["manuscripts.mjs", "text/javascript"]],
]);

async function readInput(request) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 32_000) throw new Error("请求过大。");
    chunks.push(chunk);
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
}

export async function startWriter({ completion, review, models, port = 0 }) {
  const engine = createWritingEngine({ completion, review, models });
  const key = randomBytes(24).toString("hex");
  let origin;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );

    const send = (status, value) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.host !== new URL(origin).host) return send(403, {});
      if (req.method === "GET" && req.url === "/settings")
        return send(200, engine.settings);
      if (req.method === "GET" && assets.has(req.url)) {
        const [file, type] = assets.get(req.url);
        let data = await readFile(
          new URL("./public/" + file, import.meta.url),
          "utf8",
        );
        if (file === "index.html") data = data.replace("__CLIENT_KEY__", key);
        res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
        return res.end(data);
      }
      const kind =
        req.url === "/complete"
          ? "complete"
          : req.url === "/review"
            ? "review"
            : null;
      if (!kind || req.method !== "POST") return send(404, {});
      if (
        req.headers.origin !== origin ||
        req.headers["x-writing-key"] !== key ||
        req.headers["content-type"] !== "application/json"
      )
        return send(403, { error: "请从写作页面发起操作。" });

      const input = await readInput(req);
      if (res.destroyed) return;
      const abort = new AbortController();
      const disconnected = () => {
        if (!res.writableEnded) abort.abort();
      };
      res.on("close", disconnected);
      try {
        await engine.send(
          kind,
          input,
          (frame) => {
            if (res.destroyed || res.writableEnded) return;
            if (!res.headersSent) {
              res.writeHead(200, {
                "Content-Type": "application/x-ndjson; charset=utf-8",
              });
            }
            res.write(JSON.stringify(frame) + "\n");
            if (frame.type === "superseded") res.end();
          },
          abort.signal,
        );
        if (!res.headersSent && !res.destroyed) res.writeHead(200);
        res.end();
      } finally {
        res.off("close", disconnected);
      }
    } catch {
      if (!res.headersSent && !res.destroyed)
        send(400, { error: "当前写作请求无效，请检查选中的文本或模型设置。" });
      else res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin };
}

async function readBinding(client, filename) {
  try {
    const binding = JSON.parse(await readFile(filename, "utf8"));
    const session = await client.json(
      `/api/sessions/${encodeURIComponent(binding.sessionId)}`,
    );
    if (
      !binding.snapshot ||
      binding.sourceSession !== client.sourceSession ||
      binding.contextId !== session.context_id ||
      binding.agentId !== session.agent_id
    )
      throw new Error("写作 Session 的身份与保存的记忆来源不一致。");
    return { session, binding };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const binding = await client.prepare();
  await writeFile(filename, JSON.stringify(binding), {
    flag: "wx",
    mode: 0o600,
  });
  return { session: client.session, binding };
}

function modelSettings(aliases, model, effort) {
  const models = new Map();
  const levels = new Set([
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  if (!model || !effort)
    throw new Error("请配置默认写作模型及其实际支持的档位。");
  for (const item of [`${model}=${effort}`, ...aliases]) {
    const [alias, modes] = item.split("=");
    if (
      !aliasPattern.test(alias) ||
      !modes ||
      models.has(alias) ||
      models.size >= 12
    )
      throw new Error("请配置 1 至 12 个有效且不同的写作模型。");
    const allowed = modes.split(",");
    const on = allowed.filter((level) => level !== "none");
    if (on.length > 1 || !allowed.every((level) => levels.has(level)))
      throw new Error("每个写作模型最多配置一个开启思考档位。");
    models.set(alias, { on: on[0], off: allowed.includes("none") });
  }
  return models;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      "source-session": { type: "string" },
      binding: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "model-option": { type: "string", multiple: true, default: [] },
      port: { type: "string" },
    },
  });
  if (!values.binding || !values.config)
    throw new Error("请指定 Runtime 配置和写作 Session 回执路径。");
  const models = modelSettings(
    values["model-option"],
    values.model,
    values.effort,
  );
  const base = {
    configPath: values.config,
    sourceSession: values["source-session"],
    model: values.model,
    effort: models.get(values.model).on ?? "none",
    maxCalls: null,
    timeoutMs: 55_000,
    freshCursor: true,
    sessionTitle: "中文写作",
    contextTitle: "中文写作 · 独立记忆",
  };
  const completion = await loadClient({ ...base, request: writeRequest });
  const review = await loadClient({ ...base, request: reviewRequest });
  for (const [file, harness] of [
    ["writing.hns", writingHarness],
    ["editorial.hns", editorialHarness],
  ]) {
    const installed = await completion.json("/api/admin/harnesses", {
      source: await readFile(new URL("./" + file, import.meta.url), "utf8"),
    });
    if (
      installed.harness?.id !== harness.id ||
      installed.harness?.version !== harness.version ||
      typeof installed.artifact_hash !== "string"
    )
      throw new Error("Runtime 未确认写作专用工具边界。");
  }
  const { session, binding } = await readBinding(completion, values.binding);
  for (const client of [completion, review]) {
    client.session = session;
    client.provenance = binding;
    client.prepared = Promise.resolve(binding);
  }
  const { server, origin } = await startWriter({
    completion,
    review,
    models,
    port: Number(values.port ?? 0),
  });
  console.log(JSON.stringify({ origin, model: values.model }));
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, async () => {
      server.close();
      await Promise.allSettled([completion.cancel(), review.cancel()]);
    });
  }
}
