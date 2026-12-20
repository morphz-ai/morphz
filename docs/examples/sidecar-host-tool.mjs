#!/usr/bin/env node
/**
 * Morphz Sidecar Host Tool Template (~35 lines, zero external dependencies).
 *
 * Expose any internal B2B / ERP / Logistics / Hardware HTTP API to a Morphz
 * Agent via Morphz's native Host Tool HTTP protocol — no MCP server needed.
 *
 * Usage:
 *   HOST_TOOL_TOKEN=secret PORT=8787 node docs/examples/sidecar-host-tool.mjs
 *
 * Register via `MORPHZ_HOST_TOOLS_FILE` (a `0600` JSON manifest, `protocol: 1`)
 * pointing a `tools[]` entry at:
 *   "endpoint": "http://127.0.0.1:8787/invoke"
 *   "token": "<at least 32 ASCII graphic characters, matching HOST_TOOL_TOKEN>"
 *   "context_id_prefixes": ["<your-context-prefix>-"]
 */
import http from "node:http";

const PORT = Number(process.env.PORT || 8787);
const TOKEN = process.env.HOST_TOOL_TOKEN || "";

// Replace these handlers with calls to your internal services (OMS, WMS, IoT, etc.).
const HANDLERS = {
  async lookup_shipment({ tracking_number }, caller) {
    return {
      tracking_number,
      status: "in_transit",
      last_checkpoint: "Shenzhen Hub",
      checked_by_principal: caller.principal_id,
    };
  },
  async issue_refund({ order_id, amount_cents, reason }, caller) {
    // Tip: mark write actions as requiring human approval in your Morphz policy.
    return { order_id, amount_cents, reason, approved_by: caller.principal_id, status: "queued" };
  },
};

http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") return res.end("ok");
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) {
    return res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
  }
  if (req.method !== "POST" || req.url !== "/invoke") return res.writeHead(404).end();
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const {
      tool,
      arguments: args = {},
      invocation = {},
    } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const principal_id = invocation.principal_id ?? "unknown";
    const session_id = invocation.session_id ?? "";
    const handler = HANDLERS[tool];
    if (!handler) return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: `unknown tool: ${tool}` }));
    const output = await handler(args, { principal_id, session_id });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, output }));
  } catch (err) {
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Morphz sidecar host tool listening on http://127.0.0.1:${PORT}/invoke`));
