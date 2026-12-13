# Composer context capacity

Desktop's input bar uses only a segmented ring, without visible numbers or text.
Clicking it reveals usage, total capacity, percentage, remaining space and an
editable maximum. The bar and legend show used and remaining space. A reply
segment precedes them only when the Runtime actually reserved space in the
window. The ring follows the same order clockwise from the top. Remaining
space uses a pale theme track. The slider and K-value field edit a local draft.
Apply commits it, and Auto removes the explicit ceiling. K means 1024
tokens. Both composers use `packages/core/src/context-usage.ts` to display
the latest request input divided by total capacity for the selected Context,
Session and model. Provider `usage.input_tokens` already includes cache hits.
It excludes output, other attempts and the unsent draft. A missing receipt
leaves the full-prompt measurement visible with ≈ for estimates. Missing
measurements stay unknown. A reported zero is a valid measurement.

The existing Runtime owns the shared Context budget and revision. Desktop uses
the same token-budget compare-and-swap operation as Dashboard. It respects the
selected model's physical input ceiling after output reservation. Presentation
adds the reply allowance only when it explains the difference between the
declared window and physical input limit. A 256K window with a 224K input
limit and 32K for replies displays 256K. With an independent 1M input limit,
an output limit alone neither increases the displayed capacity nor reduces
the input limit saved by the editor. An edited 128K total with 32K reserved
for replies writes a 96K input budget through the existing Runtime API.
Runtime's maintenance threshold is separate from this calculation.
Used percentage divides measured input by total capacity. The reserved segment
keeps its own share. Overflow cannot erase that segment or fabricate free space.
Unknown usage remains unknown, and an undeclared reservation is not inferred.
A change takes effect on a later request and leaves work in progress alone.
Conversations in the same Context share its ceiling. Measurement timestamps
remain available for ordering and stay out of the popover.

`session-context-budget.read` reuses authorized Session/Context/principal binding.
A missing Session stays missing. `session-context-budget.update` follows the
existing local-Human-only model-settings policy, checks directory authorization,
identity generation, model and revision, then validates the Runtime receipt.
HTTP readers remain read-only even with valid CSRF. Conflicts and unknown write
receipts require a fresh read; neither the backend nor the UI replays the write
or overwrites a later revision. Late responses from another scope are discarded.

On entry or reconnect the two clients join a bounded head of up to 32
`runtime/model_attempt_state` events with up to 32 recent `model-usage`
records. Dashboard reuses the already loaded accounting page. Live updates
use the authorized conversation stream. A receipt must match its request
by attempt ID and scope. Ordering follows the request start sequence, so a
late response cannot overwrite a newer request. Only projected identifiers,
counts, accuracy and timing reach the Desktop renderer. No draft, prompt,
raw usage or pricing is needed to update the meter. The Runtime maintains
its own full-context pressure before sending. Its estimate can differ from
the actual request input, especially for a delta or recovery request.

Validation covers CAS conflicts and lost receipts, authorization and native
generation fencing, not-started behavior, bounded reads, live WS counters without
new fetches, model/scope isolation, out-of-order delivery, draft preservation,
Enter ownership, capacity editing and Auto, and narrow light/dark rendering.
Automated fixture images are separate from original Morphz app inspection.

The previous input-only percentage (227.3K / 224K, 101%) is superseded by the
user-confirmed total-capacity presentation (227.3K / 256K, approximately 89%,
with 32K reserved). Its underlying input ceiling remains 224K. This is a display
and editing-unit correction, without a Runtime schema or policy migration.

Original Desktop review on 2026-10-28 confirmed an icon-only entry and a compact
popover showing the actual 214.7K / 256K estimate (84%), a separate 32K answer
reservation, 9.3K remaining, and an editable 256K total maximum. The full original
window and final dark/narrow/zoom fixtures were inspected for ring legibility,
segment separation, Chinese type, control alignment and density. Repeated total
and reservation rows were removed. Runtime PID and budget were unchanged by
this frontend refresh; no real message was sent or business ceiling edited.

The follow-up order/polish review verified the continuous reserved → used →
remaining bar in the original Desktop, including a 32K reservation before a
199.8K measurement and 24.2K free at the end of the 256K window. The icon ring
uses the same order without gaps. The corresponding rendered geometry regression
checks left-edge reservation, adjacency of used space and a free tail. Both
palettes, narrow and 200% layouts, numeric alignment and the flat range control
were inspected. This was a frontend-only update with Runtime left running.

Color roles share a deliberate tonal palette in the current accent: used is the
full accent, reserved is a softer 60% accent/surface mix, and free space uses an
18% accent/surface mix. The same roles apply to bar, legend and ring in all four
accent themes and both appearances. High utilization alone does not turn the
whole meter red; the existing danger color is reserved for a measured input
that actually exceeds its usable ceiling. That condition is also shown in text.

The tonal follow-up was viewed in the original light Desktop and isolated light /
dark fixtures. The current 78% estimate uses the selected accent, a softer
reservation and a pale free tail, with matching legend and icon roles. The normal
Desktop restart recovered a blank renderer reload; Runtime stayed at the same PID.
Nine focused browser regressions passed, including four palettes in both schemes
and the distinct overflow-only danger presentation. This is not a full-app
accessibility audit or a fix for the unrelated intermittent history read failure.
