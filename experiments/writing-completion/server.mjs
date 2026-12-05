import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadClient, headCursor } from "./runtime-client.mjs";

const files = new Map([
  ["/", ["public/index.html", "text/html"]],
  ["/app.mjs", ["public/app.mjs", "text/javascript"]],
  ["/editor.mjs", ["public/editor.mjs", "text/javascript"]],
  ["/style.css", ["public/style.css", "text/css"]],
]);
export async function startServer(client, { port = 0, resultDirectory } = {}) {
  const csrf = randomBytes(24).toString("hex");
  let origin;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    );
    const respond = (status, value) => {
      if (!res.writableEnded) {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify(value));
      }
    };
    try {
      if (req.headers.host !== new URL(origin).host)
        return respond(403, { error: "Host 不匹配。" });
      if (req.method === "GET" && files.has(req.url)) {
        const [file, type] = files.get(req.url);
        let data = await readFile(new URL(file, import.meta.url));
        if (file.endsWith(".html"))
          data = data.toString().replace("__CLIENT_KEY__", csrf);
        res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
        return res.end(data);
      }
      if (
        req.method !== "POST" ||
        req.headers.origin !== origin ||
        req.headers["x-writing-key"] !== csrf ||
        req.headers["content-type"] !== "application/json"
      )
        return respond(403, { error: "请从原型页面发起操作。" });
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32_000)
          return respond(413, { error: "文稿超出原型请求预算；不会截断。" });
        chunks.push(chunk);
      }
      const body = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks),
      );
      const input = JSON.parse(body || "{}");
      if (req.url === "/prepare") return respond(200, await client.prepare());
      if (req.url === "/cancel") return respond(200, await client.cancel());
      if (req.url !== "/complete")
        return respond(404, { error: "没有此入口。" });
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
      });
      const emit = (value) => {
        if (!res.destroyed) res.write(JSON.stringify(value) + "\n");
      };
      const onClose = () => {
        if (!res.writableEnded) void client.cancel().catch(() => {});
      };
      res.on("close", onClose);
      try {
        const result = await client.complete(input, emit);
        if (resultDirectory) {
          await mkdir(resultDirectory, { recursive: true, mode: 0o700 });
          await writeFile(
            `${resultDirectory}/${result.id}.json`,
            JSON.stringify(
              { ...result, provenance: client.provenance },
              null,
              2,
            ),
            { mode: 0o600 },
          );
        }
      } catch (error) {
        emit({ type: "error", error: error.message });
      }
      res.off("close", onClose);
      res.end();
    } catch (error) {
      respond(400, { error: error.message });
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin };
}

export async function configuredClient(args) {
  const client = await loadClient({
    configPath: args.config,
    sourceSession: args["source-session"],
    model: args.model,
    effort: args.effort,
    timeoutMs: Number(args.timeout ?? 180_000),
    maxCalls: Number(args.budget ?? 12),
  });
  if (args.provenance) {
    const info = JSON.parse(await readFile(args.provenance, "utf8"));
    const session = await client.json(
      `/api/sessions/${encodeURIComponent(info.sessionId)}`,
    );
    if (
      session.context_id !== info.contextId ||
      session.agent_id !== info.agentId ||
      info.sourceSession !== client.sourceSession ||
      info.model !== client.model ||
      info.effort !== client.effort
    )
      throw new Error("补全 Session 与本轮真实记忆或模型绑定不一致。");
    client.session = session;
    // Opening a new preview consumer needs an append frontier, not a replay
    // of previous writing. The native subscription closes the gap after it.
    const head = await client.json(
      `/api/sessions/${encodeURIComponent(session.id)}/events?head_only=true&limit=1`,
    );
    client.cursor = headCursor(session.id, head);
    client.provenance = { ...info, maxCalls: client.maxCalls };
    client.prepared = Promise.resolve(client.provenance);
  }
  return client;
}
export const cliOptions = {
  config: { type: "string" },
  "source-session": { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  provenance: { type: "string" },
  port: { type: "string" },
  results: { type: "string" },
  timeout: { type: "string" },
  budget: { type: "string" },
};
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: cliOptions });
  const client = await configuredClient(values);
  const { server, origin } = await startServer(client, {
    port: Number(values.port ?? 0),
    resultDirectory: values.results,
  });
  console.log(
    JSON.stringify({ origin, model: client.model, effort: client.effort }),
  );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, async () => {
      await client.cancel().catch(() => {});
      server.close();
    });
}
