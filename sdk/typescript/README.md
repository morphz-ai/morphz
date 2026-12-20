# Morphz TypeScript SDK

## Starting a turn in Chat or Work

Ordinary text can omit the preference. When the application already knows it
must act, it can skip a preliminary Chat inference.

```ts
await client.sendMessage(principal, sessionId, "List my open tasks.", messageId, {
  initial_posture: "work",
});
```

Use `"chat"` to start with conversation when the input and required reply
allow it. A turn can upgrade in place. Neither choice changes access, approval,
the execution environment, or Session defaults. A directed supplement inherits
its thread. Reuse the same preference when retrying a message ID.

An explicit choice checks `sessionIoCapabilities(principal).initial_postures`
on the authenticated Runtime before sending. Omission skips that probe.
For typed Session IO send `activation.initial_posture` in the request envelope.
See the [request contract](../../docs/architecture/morph_to_work.md).

## Demand-driven pages

`listSessions(principal, options)` and `sessionEvents(principal, sessionId, options)`
return the native page envelope, not an array. `sessionPendingApprovals` also
accepts page options. This corrects the previous unwrapping contract: callers
read `page.sessions` / `page.events` / `page.approvals` and retain the Runtime's
continuation metadata. The old positional `includeArchived` boolean is replaced
by `options.includeArchived`.

```ts
const page = await client.listSessions(principal, { limit: 50 });
// Only after the user asks for another page:
const next = page.has_more
  ? await client.listSessions(principal, { cursor: page.next_cursor!, limit: 50 })
  : undefined;

const latest = await client.sessionEvents(principal, sessionId, {
  conversationOnly: true, lane: "main", limit: 100,
});
// Only after an explicit request for earlier history:
const earlier = latest.next_before_sequence !== null
  ? await client.sessionEvents(principal, sessionId, {
      beforeSequence: latest.next_before_sequence,
      conversationOnly: true, lane: "main", limit: 100,
    })
  : undefined;
```

Session/approval page limits are 1–200; Event limits are 1–1000. Omitted limits
use Runtime defaults (50 / 50 / 100 respectively). `afterSequence` and
`beforeSequence` are mutually exclusive. `lane` accepts `"main"` or a specific
Session Lane ID; `attemptId` requires `rootTurnId`. A cursor is ordering
data, never authority: every request keeps the Principal and service credential.
There is no automatic next-page request, polling, retry or operator fallback.
Runtime owns filtering, authorization, ordering, keyset seeking and budgets.

The Rust Facade uses the existing `list_sessions_page` API. The unbounded
`list_sessions` / `list_principal_sessions` chain has been removed rather than
silently truncating it or making it drain every page.

`listCustomAsOperator(agentId, principalScope?, options?)` returns
`{ entries, has_more, next_cursor }`. Entries are metadata;
`getCustomAsOperator(key)` opens the current body and editor state (the
Runtime HTTP endpoint also supports an optional `?revision=` query parameter
for exact-revision point reads). A configuration directory read never silently
loads every body. The Agent's existing maximum of 32 Custom heads and frozen
manifest rules remain.

`listMessageAttachmentStages(principal, sessionId, clientMessageId?, options?)`
returns `{ stages, has_more, next_cursor }`. Retain the draft filter on every
continuation. Listing reports metadata and upload offsets without reading or
hashing uploaded bytes. Exact inspect/upload/send retains recovery and binding
semantics. Both of these page options use a 1–100 row budget and Runtime-owned
cursors (up to 8192 characters), with no automatic continuation.

## Optional local work directories

Ordinary callers keep using `sendMessage(principal, sessionId, text, clientMessageId)`.
Only a trusted operator acting on a user's directory selection supplies the fifth argument:

```ts
const receipt = await client.sendMessage(principal, sessionId, text, clientMessageId, {
  write_roots: ["/Users/alice/src/app", "/Users/alice/src/lib"],
});
```

This grants native tools, including sandboxed shell commands, access for this local
Thread only. Omitting the field or passing an empty list grants nothing. Keep the
optional `receipt.write_lease` for [early revocation](../../docs/http_api_agent_contract_v1.md#按本次请求授权本机目录可选).
Use `client.revokeCapabilityLease(principal, lease.id, lease.revision)` with that receipt.

## Structured Context Custom

Custom is a structured, read-only component of the model's Context. The canonical
types live in the exported `context` type namespace, matching Rust's
`morphz::context` module. The same names are also available as top-level type
aliases for convenient imports.

```ts
import { MorphzClient } from "@morphz/sdk";
import type { context } from "@morphz/sdk";

const client = new MorphzClient({ baseUrl, serviceToken: operatorToken });
const command: context.PutCustomCommand = {
  command_id: "save-profile-1",
  expected_revision: 0,
  key: { agent_id: "agent-one", namespace: "example.profile" },
  schema_tag: "example.profile/v1",
  body_sexpr: '(profile (name "Echo"))',
  enabled: true,
};
await client.putCustomAsOperator(command);
const installed: context.Custom = await client.getCustomAsOperator(command.key);
```

The canonical client methods are `listCustomAsOperator`, `getCustomAsOperator`,
`putCustomAsOperator`, and `threadCustomAsOperator`. They request `/api/admin/agents/.../custom`
and `/api/admin/threads/.../custom` endpoints. `CustomKey`, `PutCustomCommand`, `CustomCommandReceipt`,
`CustomMutation`, and `ThreadCustomManifest` are all part of `context`.

These are trusted operator APIs, not model or participant write authority.
`principal_scope` selects one exact private scope; it does not authenticate the
caller. Optional `authoring_state_sexpr` is control-plane editor state and is
never included in a Thread's model-visible manifest.

Writes use an exact `expected_revision` and a stable `command_id`. A conflict
raises a 409 `MorphzHttpError`. If a response is lost, retry the identical command
and ID rather than creating a new command. The SDK never changes endpoints or
automatically retries a write after a 404.

`updateSession(principal, sessionId, input)` updates regular Session attributes and
model preferences (`PATCH /api/sessions/:session_id`), while
`updateSessionPolicy(principal, sessionId, input)` updates execution/permission
policy (`PATCH /api/sessions/:session_id/policy`, using `"inherit"` to restore
Runtime defaults).

`sessionWebSocketUrl(principal, sessionId)` is asynchronous and exchanges the
service token via `POST /api/auth/ticket` for a short-lived single-use `?ticket=`
credential (never placing the service token in the URL). Call it on initial
connect and again on each reconnect.

`sessionThreadFamily(principal, sessionId, threadId, limit = 64)` performs one
read-only Session-scoped GET using the same service token and trusted Principal
headers as other Session methods. Its `ThreadFamily` response contains the
selected Thread followed by its real same-Session/Context descendants in
breadth-first order, without ancestors, siblings, Thread bodies or Job data.
The limit is an integer from 1 to 64, including the selected Thread. Check
`has_more` before treating the result as complete; unrelated Context history
does not affect this flag. Each member keeps its own `root_turn_id`, parent,
revision and generation. This read does not grant execution control, poll,
retry, or fall back to recent Context history when the Runtime lacks the API.

Run the SDK tests with `npm test` from this directory (Node.js with native
TypeScript type stripping).
