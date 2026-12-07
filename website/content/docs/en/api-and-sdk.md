---
title: HTTP / WebSocket and SDK integration
description: Connect existing applications to Morphz using the HTTP/WS contract, TypeScript and Rust SDKs, or Host Tool manifests.
section: guides
order: 45
status: current
updated: 2026-12-07
---

Morphz runs as a standalone native binary, a local HTTP/WebSocket daemon, or an embedded Rust library. All integration modes share the same Structured Context transactions, concurrent scheduling, and authorization boundaries.

## Starting the server and authentication modes

Start the Runtime server on its default loopback address (`http://127.0.0.1:18804`):

```bash
morphz serve
```

- **Loopback development**: Local requests to `127.0.0.1:18804` work token-free by default.
- **Trusted gateway deployments**: Set `server.identity.mode = "trusted-gateway"` in `morphz.toml` so the Runtime reads `server.identity.service_token_env` (default `MORPHZ_API_TOKEN`) and validates `Authorization: Bearer ...` together with `X-Morphz-Principal` identity forwarding.
- **Non-loopback binding**: Binding to a non-loopback interface requires a service access token — `MORPHZ_DASHBOARD_TOKEN` in `default` mode, or the gateway service token in `trusted-gateway` mode. If both `MORPHZ_DASHBOARD_TOKEN` and the trusted-gateway service token are configured, they must be distinct credentials. Always place TLS and network access control in front of the service.

## Minimal HTTP / WebSocket contract

Follow a subscribe-first sequence so live events are never missed or reordered:

1. Call `POST /api/contexts` to create a durable Context shared across Sessions (returns top-level `id`).
2. Call `POST /api/sessions` with `mount.type = "existing_context"` to attach a device or channel to that Context and obtain its top-level `id` (`session_id`).
3. Call `POST /api/auth/ticket` with `{"purpose":"ws"}` to mint a single-use WebSocket ticket and open `GET /ws?session_id={session_id}&principal_id=...&ticket=...` (in `trusted-gateway` mode, non-operator subscriptions must specify `session_id`).
4. Call `POST /api/sessions/{session_id}/messages` with `text` (and optional `client_message_id` and `dispatch_mode`) to enqueue a turn asynchronously (`202 Accepted`).
5. After reconnects, call `GET /api/sessions/{session_id}/events?after_sequence=...` to close any event gap.

```bash
BASE="http://127.0.0.1:18804"
AUTH="Authorization: Bearer ${MORPHZ_API_TOKEN:-}"
JSON="Content-Type: application/json"
WHO="X-Morphz-Principal: user_42"

CTX_ID=$(curl -fsS "$BASE/api/contexts" -H "$AUTH" -H "$JSON" \
  -d '{"title": "Shared Workspace"}' | jq -r .id)

SESSION_ID=$(curl -fsS "$BASE/api/sessions" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"title":"Device A",
       "mount":{"type":"existing_context","context_id":"'"$CTX_ID"'"}}' \
  | jq -r .id)

TICKET=$(curl -fsS -X POST "$BASE/api/auth/ticket" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"purpose":"ws"}' | jq -r .ticket)

WS_URL="ws://127.0.0.1:18804/ws?session_id=$SESSION_ID"
WS_URL+="&principal_id=user_42&ticket=$TICKET"
# Connect any WebSocket client to "$WS_URL" before posting turns
curl -fsS "$BASE/api/sessions/$SESSION_ID/messages" -H "$AUTH" -H "$JSON" -H "$WHO" \
  -d '{"text":"Inspect project status and summarize open risks",
       "client_message_id":"m-1",
       "dispatch_mode":"parallel"}'

# Reconcile initial or reconnect gaps with after_sequence
curl -fsS "$BASE/api/sessions/$SESSION_ID/events?after_sequence=0" \
  -H "$AUTH" -H "$WHO"
```

## TypeScript SDK

The repository includes `@morphz/sdk` under `sdk/typescript` (currently a private workspace package rather than a published npm release). It wraps Principal headers, Context lifecycle, multi-Session mounting, single-use WebSocket ticket exchange, async turn dispatch, cursor pagination, and approval responses.

```ts
import { MorphzClient } from "@morphz/sdk";

const client = new MorphzClient({
  baseUrl: "http://127.0.0.1:18804",
  serviceToken: process.env.MORPHZ_API_TOKEN,
});
const principal = { id: "user_42", displayName: "Alice" };

const context = await client.createContext({ title: "Shared Workspace" });
const session = await client.createSession(principal, {
  title: "Device A",
  mount: { type: "existing_context", context_id: context.id },
});

const wsUrl = await client.sessionWebSocketUrl(principal, session.id);
const ws = new WebSocket(wsUrl);

await client.sendMessage(principal, session.id, "Check progress and continue", "req-001", {
  dispatch_mode: "parallel",
});
const page = await client.sessionEvents(principal, session.id, {
  afterSequence: 0,
});
```

## Embedded Rust SDK

Rust desktop apps, services, and device daemons can embed `morphz::sdk::MorphzSdk` in-process with zero local network hop while reusing the exact same storage, transaction, and scheduler kernel:

```rust
use morphz::memory::{NewCognitiveContext, NewSession, SessionMountKind};
use morphz::sdk::MorphzSdk;

let agent_id = runtime.identity().agent_id.clone();
let sdk = MorphzSdk::new(runtime);
let principal = sdk.default_principal();

let ctx = sdk.create_context(NewCognitiveContext {
    id: "ctx-ops".into(),
    agent_id,
    title: "Shared Workspace".into(),
}).await?;

let session = sdk.create_session(principal.clone(), NewSession {
    id: "sess-device-a".into(),
    agent_id: ctx.agent_id.clone(),
    context_id: ctx.id.clone(),
    parent_session_id: None,
    title: "Local Client".into(),
    mount_kind: SessionMountKind::ExistingContext,
}).await?;

let mut stream = sdk
    .subscribe_session(&principal.principal_id, &session.id, 64)
    .await?;
while let Some(event) = stream.recv().await {
    println!("seq={:?} topic={}", event.sequence, event.topic);
}
```

## Host Tool manifests

To expose private internal APIs, database queries, or hardware controls without letting credentials enter the Context, point `MORPHZ_HOST_TOOLS_FILE` to a JSON Host Tool manifest. The Runtime invokes host handlers over loopback HTTP or local IPC under normal capability leases and approvals while credentials stay host-owned.

```bash
export MORPHZ_HOST_TOOLS_FILE="/path/to/host-tools.json"
morphz serve
```

## Next steps

- Read [Configuration](/en/docs/configuration) for `server.identity.mode`, storage, and proxy settings;
- Read [Principals and authority](/en/docs/principals-and-authority) for `X-Morphz-Principal` and lease scoping;
- Read [Operations and troubleshooting](/en/docs/operations) for multi-instance and gateway hardening checklists.
