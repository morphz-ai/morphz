# Chinese writing completion baseline

This is an opt-in experiment, not a new production document store or a new
model integration. Session IO remains the sole Agent/model boundary.

## Authority and ownership

- The author owns the in-memory document, caret and monotonically increasing
  revision. A candidate is a disposable projection of one exact revision and
  caret. Only Tab acceptance inserts it, as one undoable edit. IME composition,
  navigation and edits invalidate it. Existing business documents are untouched.
- The local bridge owns at most one active request and a fixed per-launch call
  budget. It reads the explicitly selected source Session once and uses the
  Runtime's native `new_context_from_mind` mount with the same Agent. The exact
  source Mind revision and native snapshot digest are recorded; raw memory is not
  persisted by this experiment. This is a real memory snapshot, not a live copy
  of every temporary Session state or an assertion that every memory was used.
- The Runtime owns accepted inputs, output, cancellation receipts and model
  usage. `client_message_id` is stable; an unknown acknowledgement is never
  retried as a new request. Closing a browser request does not prove cancellation.
- A dedicated TEST Session/Context isolates synthetic writing from business
  cognition. No business Thread, model preference, permission, workspace draft,
  process or service configuration is changed. No new file/directory/host grants
  are supplied. The ordinary Agent retains its existing runtime policy; the
  instruction to write only a continuation is not presented as a tool sandbox.

## Reads and triggers

Explicit preparation reads capabilities and the exact source Mind head (without
scheduler details or full encoding), then creates one snapshot Session and verifies
its native seed metadata in a one-row ID-scoped page. Each completion opens its Session IO subscription
before posting. Reopening this preview reads the exact Session's metadata-only
append frontier and subscribes after it; it does not drain old messages. Recovery
is explicit, not a healthy polling loop. After a terminal
event, one bounded model-usage page (maximum 32 rows) supplies actual Provider
usage for the observed attempt IDs; incompleteness is reported, never treated as
zero. A cancellation reads only this exact root's revision, then CAS-cancels it.
The browser has no Runtime token, Provider key, arbitrary proxy or cross-origin API.

## Baseline and evidence

The writing model and enabled thinking effort are explicit startup arguments.
Each completion binds the writing switch as either `none` or the configured
enabled effort in the Session IO activation. The switch is a local browser
preference. Provider protocol translation remains the gateway's responsibility.
There is no automatic model change,
repair call, retry, local estimate substituted for usage, or speculative request.
The prototype intentionally measures the full existing Agent path before adding
optimizations. A prompt's requested short length is not a hard Provider token cap.
Latency includes receipt, first public text, first 8 Chinese characters and final
commit. Timeouts, cancelled/failed calls and missing telemetry remain in results.
Quality rules check mechanics and sample-specific constraints; human assessment
of prose and memory fit is recorded separately. Small samples do not establish p95
or production reliability. Real-memory evidence is private by default.
