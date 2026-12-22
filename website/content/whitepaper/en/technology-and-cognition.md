---
title: Morphz Technology & Cognition Whitepaper
subtitle: Structured Context, Native Concurrency Runtime, and Next-Generation Cognitive Model Training
description: A systems perspective on self-maintained Structured Context, Selective Retirement, multi-session shared cognition, native multi-threaded concurrency, cognition-execution separation, and leakage-free trajectories.
edition: edition-2026-12
published: 2026-12-22
author: Newvar (Beijing Newvar Technology Co., Ltd.)
volume: 01
order: 10
label: Technical Whitepaper
audience: For CTOs, systems architects, agent engineers, and post-training research teams
pdf: /whitepaper/morphz-technology-and-cognition-whitepaper-en.pdf
pdfFilename: Morphz_Technology_and_Cognition_Whitepaper_Structured_Context_Native_Concurrency_and_Next_Gen_Model_Training.pdf
pages: 16
---

## Preface

Today's agent systems can already maintain multi-turn conversations, invoke external tools and skills, drive long-running background tasks, and combine model-driven context compaction, external retrieval, or memory files to carry state across sessions. Within a single line of work such as Q&A, coding, or document editing, that architecture built around linear message history is mature and effective.

Yet when an agent must stay online continuously while multiple efforts move in parallel across sessions, devices, or team members, using a flat, append-only message history directly as the state substrate reveals structural limits: outdated conclusions stay mixed with currently valid judgments inside the same conversation log, making state hard for both the system and users to inspect; parallel tasks usually have to be split into isolated sessions or sub-agents, making safe convergence on one body of cognition difficult; once context is compacted or memory files are overwritten in place, post-hoc audits and model training struggle to reconstruct the true pre-decision input; and when content of different sensitivity levels is interwoven in one text stream, enforcing visibility boundaries outside model inference becomes unreliable.

This whitepaper presents Morphz's core architectural choices and implementation ideas from a systems perspective. We reconstruct an agent's internal state from linear message history into an addressable, versioned, permission-scoped **Structured Context**. In this design, large language models handle open-ended semantic understanding and propose cognitive revisions, while a deterministic runtime owns rule validation, version control, permission isolation, and final commitment of real-world side effects.

The whitepaper moves from the lowest layer upward: Chapters 1 and 2 introduce self-maintained Structured Context, the underlying computational abstraction, and the philosophy of Selective Retirement; Chapters 3 through 5 show how this substrate naturally supports multi-session shared cognition, native multi-threaded concurrency, and cross-device separation of cognition from execution; Chapter 6 starts from Cognitive Version management, rewind, and forking to explore cross-principal experience transfer, execution trajectories free of Hindsight Leakage, and cognitive model training; Chapter 7 lays out the industry landscape, architectural trade-offs, and current engineering boundaries. The appendix replays a real concurrent auto-rebase and stale-base rejection step by step. Formal evaluation semantics and full quantitative benchmark datasets are published separately in research papers and the public evaluation directory; this paper focuses on first principles, system architecture, and engineering trade-offs.

## 1. Self-Maintained Structured Context

### 1.1 From Linear Message History to Structured State

Most existing agent systems store all prior interactions as a chronologically appended sequence of messages and feed that sequence directly into subsequent reasoning steps. For single-session, short-horizon work, this is simple and fast. Its flaw is conflating two distinct categories: **the historical record of what happened** and **the cognitive state that remains valid right now**. Once a judgment is revised later in a conversation, the earlier conclusion remains a historical fact worth keeping for audit, yet it must stop acting as an active premise for subsequent decisions. Preserving raw history while revoking the force of outdated conclusions should both be possible simultaneously.

Using a flat message sequence directly as the underlying state creates four structural problems:

1. **Active state is hard to inspect and govern.** Modern LLMs can usually parse even messy conversation logs well enough to tell whether a later message corrects, supplements, or merely repeats an earlier conclusion. The problem is not that models cannot read text; it is that this distinction lives only inside a single inference pass instead of being persisted as explicit state both the system and users can inspect. Over a long message history, users cannot easily verify which premises the agent currently treats as active or trace which conclusion replaced or refined an earlier record; the system likewise struggles to identify and protect key constraints during compaction. Even when external memory write/search APIs sit beside the chat loop, they usually store loose snippets rather than explicit replacement, supplement, and evidence links.
2. **Native concurrency is difficult to support.** Systems built on linear message histories rarely execute multiple tasks concurrently over the same context. Interleaving turns, tool calls, and intermediate outputs from separate tasks muddies one shared stream; furthermore, even when outputs from two parallel branches are appended sequentially, arrival order alone cannot check whether the later commit relied on a premise already modified by the earlier one. To prevent interference and silent overwrites, such systems typically push parallel work into isolated sessions or sub-agents, pass background and permissions separately, and reconcile results afterward.
3. **True pre-decision inputs are hard to reconstruct.** In a short single conversation, slicing the raw message log at an index recovers the exact input before a decision. Over long, multi-session runs, however, systems depend on summarization, in-place memory edits, or external retrieval to sustain continuity. Once memory is updated in place, a fact unresolved in the morning gets folded into the afternoon's summary or memory file; during audits or training-data export, reproducing the exact morning input becomes difficult, and reusing the updated state leaks later outcomes into earlier decisions.
4. **Visible content is hard to partition by permission.** One conversation stream routinely mixes facts of different purposes and sensitivities. When everything sits inside a single flat history, read paths struggle to slice strictly by authorization: permission to query one travel time should not grant access to an entire chat log or calendar.

None of this dismisses event logs or message APIs. In storage and external transport, event logs can faithfully rebuild state and message APIs can carry structured payloads. The real dividing line is whether the system defines explicit rules for deriving currently valid state from history and enforces those rules on every write and read.

### 1.2 Context Self-Maintenance and Atomic Transactions

To govern "what happened" separately from "what currently holds," Morphz replaces the flat message sequence as runtime state with four distinct object classes inside Structured Context:

| Object | Responsibility & Boundary |
| :--- | :--- |
| **Observation** | Raw record of external input, tool receipts, or system events; preserves what happened and its source, without treating existence as truth |
| **Mind Frame** | Actively maintained valid judgment with a stable ID and version; supports natural language, structured fields, and source references |
| **Relation** | Explicit typed link (`support`, `conflict`, `supersede`, etc.) between objects, making the lineage of judgments directly inspectable |
| **Version & Tx Metadata** | Commit base version, per-object mutation versions, protection flags, and checkpoints used to validate concurrent commits and recovery |

![Structured Context projection showing two observations providing evidence for two Mind Frame revisions](figures/b1-context.svg)

*Figure 1. A local projection of a pickup schedule. Until the second observation arrives, pickup confirmation remains pending. Arrows denote evidence, not automatic promotion into memory.*

Once structured state is in place, who maintains it and when directly drives both cost and consistency. Whenever a model handles a real request, it stands in the freshest conversational context and has already paid the attention-compute cost to process the visible context. Given that this reasoning pass is already working to tell which details matter now, which premises are affected by new evidence, and which noisy intermediate steps can be closed out, could it externalize that judgment right as it advances the task so the system updates context synchronously? Whether the model reliably seizes that opportunity and keeps producing accurate revisions is a capability to improve through real feedback and subsequent training.

Mainstream architectures typically split context upkeep from everyday inference: each turn keeps only the reply or tool call and discards the understanding just computed; when the window approaches its limit, the model runs a separate compaction pass that cold-reads the long history and rewrites it into prose, or an external memory layer extracts loose snippets to splice back via retrieval later. Those approaches also rely on model judgment, yet they pay twice for understanding already performed and fail to maintain an explicit versioned graph showing which judgment derived from which evidence and which conclusion replaced which premise.

Morphz instead performs upkeep while context is live: as the agent works, it proactively updates its own Structured Context through the explicit transaction interface `context_tx`, folding state revisions and noise cleanup into ongoing reasoning without periodic full-history compaction passes. Its operations fall into five categories:

| Purpose | Transaction Operations |
| :--- | :--- |
| Create, derive, and revise | `create`, `derive`, `revise` |
| Retire or restore active scope | `retire`, `restore`, `retire-session`, `restore-session` |
| Protect and order | `protect`, `unprotect`, `place` |
| Maintain relations | `relate`, `unrelate` |
| Manage checkpoints | `checkpoint`, `rollback`, `drop-checkpoint` |

The runtime validates every submitted batch as an atomic transaction: referenced objects must exist, base versions must satisfy the applicable conflict checks, and protection and permission rules must hold. Either the entire batch commits or the entire batch is rejected, leaving zero partially mutated state. Importantly, these transactions govern the agent's internal cognition, not the outside world. In-transaction checkpoints roll back uncommitted exploratory edits, not sent messages or external API calls; cross-turn runtime version snapshots and isolated forks are covered in Section 6.1. Likewise, retiring an observation removes it from the active view without deleting its original record from the underlying event ledger. See [context types](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/orchestrator/context/types.rs) and [transaction syntax](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/orchestrator/context/transaction.rs) for exact definitions.

### 1.3 Computational Abstraction: Semantic Evaluation and Deterministic Commitment

Once context becomes addressable, versioned structured state, computation over it splits cleanly into two fundamentally different workloads. Checking whether a memory edit rests on a stale version, verifying tool permissions, or suspending and resuming background tasks by dependency must be deterministic, repeatable, and auditable. Conversely, judging whether a reply truly agreed to reschedule or whether fresh feedback invalidates last week's plan involves open-ended natural language semantics that hardcoded rules cannot enumerate.

Built on that split, Morphz models its execution core as a **Dual-Evaluator** architecture: the LLM acts as the non-deterministic **Cognitive Evaluator (`infer`)**, reading permission-scoped context projections to interpret semantics and propose judgments or state edits; the Rust runtime acts as the deterministic **Reality Evaluator (`eval`)**, owning static validation, permission gates, transaction commits, task scheduling, and external tool dispatch. Both evaluators cooperate on a shared representation, yet commit authority is strictly asymmetric: the model may propose cognitive edits or external actions, while only the deterministic runtime commits state or triggers real-world effects.

![Shared recursive Yao body evaluated either deterministically by eval or semantically by infer under Runtime enforcement](figures/b2-evaluators.svg)

*Figure 2. Separation of semantic evaluation and deterministic commitment. Both evaluators share the expression layer while keeping commit authority over authoritative state and external effects strictly separated.*

To bridge both evaluators cleanly, Morphz uses **Yao**, a recursive cognitive language based on S-expressions, so plan skeletons, cognitive objects, and evaluation results share a single tree structure. Parentheses carry no magic of their own; their engineering value is eliminating constant translation among code for logic, prose for knowledge, and JSON envelopes for tool calls. This yields four direct properties:

- **Explicit capture boundaries.** When a deterministic plan (`eval`) delegates a local semantic judgment to the model via `infer`, `captures` declares exactly which local variables enter model view, keeping unrelated state out of the prompt. Variable visibility and tool authority remain validated independently.
- **Direct structured return into three lifetimes.** Structured results from evaluation or tool calls flow straight back without re-parsing text, landing in one of three lifetimes: **local variables** scoped to the current plan step, **persistent Mind Frames** effective across sessions, or **dynamic sub-plans** dispatched only after type and side-effect bound checks.
- **Bounded expansion and persistent budgets.** Yao deliberately omits unbounded arbitrary loops. Both the [evaluator](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/sexpr_eval.rs) and [durable plan engine](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/plan_execution.rs) enforce hard caps on nesting depth, expansion breadth, tool calls, and `infer` invocations, persisting consumed budget across suspensions so restarts never reset limits.
- **Provider differences quarantined at the rim.** Innermost natural-language leaves preserve open semantics, Yao and typed intermediate plans unify internal execution semantics, and provider-specific message formats, attachments, and native tool-call payloads remain confined to the outer Session IO envelope, letting deployments swap LLM providers without rewriting cognitive or execution logic.

At the deployment boundary, Morphz's cognitive runtime layer organizes how applications manage and access long-term cognitive resources; it is not a CPU privilege ring alongside OS kernel mode and user mode. The runtime executes in host user space and relies on platform isolation to confine physical actions, while models evaluate solely over authorized projections and can never escalate their own permissions by emitting text.

## 2. Selective Retirement, Bounded Recall, and Engineering Trade-Offs

### 2.1 Selective Retirement vs. Selective Retention

Context windows remain finite; no long-running agent can keep months of raw chats and tool logs in front of the model forever. Faced with deciding what stays and what goes, the dominant industry pattern is **Selective Retention**: periodic memory extraction or compaction passes ask a model to pick what looks important right now and discard everything else from active context.

Morphz adopts the opposite default, **Selective Retirement**: rather than asking the system to guess which remarks deserve saving, it keeps unprocessed records by default and relies on the agent, as work advances, to actively retire noisy traces, finished steps, or superseded conclusions out of the active working set.

Though these look like mirror images, they diverge sharply in long-term collaboration:

| Current Value of Information | Selective Retention (Pick What Stays) | Selective Retirement (Pick What Leaves) |
| :--- | :--- | :--- |
| Clearly important | Retained | Retained |
| Clearly unimportant | Discarded | Actively retired |
| **Not yet known if important** | **Easily dropped during filtering or compaction** | **Kept in active context by default** |

The decisive difference sits in the third row. **"Not yet knowing whether something matters" and "knowing it no longer matters" are fundamentally different cognitive states.** In long-horizon work, a passing remark, a minor exception, or a casual constraint often looks insignificant on day one, only to become crucial weeks later under a new task. Selective Retention forces an upfront bet on future utility; Selective Retirement asks only that the agent clear material already confirmed digested or obsolete (such as bulky tool outputs already distilled or drafts replaced by newer versions), preserving still-ambiguous details long enough to inform later reasoning.

### 2.2 Staged Retirement and Bounded Recall

To make Selective Retirement practical and safe, Morphz completely separates "leaving the active working set" from "deleting historical records."

A verbose tool output can be retired via `retire` immediately once its key facts are extracted. Ordinary Mind Frames pass through a cooling window driven by the **Cognitive Clock**; objects with an explicit successor skip the cooling window and may be retired immediately; critical constraints marked with `protect` remain pinned in active scope. Retired items free up attention and token budget without disappearing from the immutable event ledger.

Whenever a later task needs to verify evidence or reopen older context, the [recall service](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/orchestrator/context/recall_service.rs#L522) paginates by keyword, time range, or source relation, guaranteeing at least one node per page while accounting for relation edges separately so every recall stays strictly bounded. Items can also re-enter active context via `restore`. Permanent deletion from storage belongs to a separate data-retention policy.

### 2.3 Mutable Working Sets, Prefix Caching, and Long-Window Limits

A mutable Structured Context introduces a real engineering trade-off: modern inference engines rely heavily on **Prefix Cache** reuse for KV states. Editing or retiring an item near the front of a prompt invalidates cached suffixes downstream, an area where append-only logs enjoy a natural advantage.

At the same time, repeating obsolete items on every turn consumes logical attention and input budget even on cache hits. Comparing designs therefore requires looking at total input tokens, cache-hit ratio, output quality, and end-to-end latency together rather than cache hit rate alone. Morphz decouples **authoritative underlying state semantics** from **provider-facing wire representation**: internally, Structured Context always maintains the current valid state; at the request boundary, it defaults to the **Context Delta** transport strategy, pairing a stable prefix with incremental appends to capture both working-set clarity and prefix-cache economics, while keeping transport strategy configurable for varying provider cache policies and link loads. In an 89-task controlled benchmark comparison, enabling Context Delta cut uncached input by roughly 80% and reduced equivalent inference cost by nearly 60% relative to full re-serialization; following subsequent prefix optimizations for concurrent branching, multi-image handling, and post-retirement rebuilds, the current runtime sustains input cache hit rates in the 88% to 97% range across multi-turn regression workloads, with actual rates varying by task shape, upkeep frequency, and provider caching policies.

Expanding context windows ease capacity pressure, yet window size alone never removes the structural constraints identified in Section 1.1. Even if an entire history fits in one prompt, concurrent branches editing a shared premise still need deterministic checks against stale overwrites; deciding what was visible prior to a past decision does not align automatically with a larger window; and role-based access control still has to be enforced outside inference. As long as those requirements hold, raw history, current valid state, and per-turn visible inputs remain essential to separate.

## 3. Multi-Session Shared Cognition and Permission Boundaries

### 3.1 Sessions, Cognition, and Agent Identity

In many chat products, opening a new window implies starting an isolated context. Some products share nothing across windows; others offer global memory backed by post-hoc extraction and snippet retrieval rather than one live working cognition. In Morphz, **a session is merely an interaction channel, never the boundary of cognition**. Desktop apps, web portals, and messaging channels can all attach to the same Cognitive Context at once: switching channels preserves established judgments and constraints without re-explaining background.

Once evolving cognitive state is separated from individual messages and stateless calls, agent identity becomes clear. This whitepaper defines an agent as one independently continuing trajectory that persists, evaluates, and revises its own cognition. Under that definition, neither a single model call nor an individual session window defines an agent: a call equipped with prompts, tools, and skills remains stateless execution; multiple sessions or parallel branches advancing over one shared cognitive state belong to the same agent; and only when another party maintains its own independently evolving cognitive trajectory does it constitute a separate cognitive principal.

### 3.2 Orthogonal Separation of Core Responsibilities

Traditional chat architectures silently bundle three unrelated questions into every new conversation: who owns long-term memory, when a task finishes, and which machine runs the code. That coupling breaks down the moment cognition spans sessions or devices. Morphz separates these responsibilities orthogonally across eight groups of objects:

| Object | Boundary It Defines |
| :--- | :--- |
| `Principal` | Who initiates an operation and under what identity |
| `Agent` | Which agent owns the continuous cognitive trajectory |
| `CognitiveContext` | Which cognitive objects share one version and commit boundary |
| `Custom` | Which role and behavior configuration is pinned read-only for the evaluation |
| `Session`, `SessionLane` | Where parties interact, and which thread inside the session owns the reply |
| `Objective` | What long-lived mandate must be achieved, who owns it, and how it is delivered |
| `Thread`, `ThreadActivation` | Which line of work continues, and which activation holds authority to advance it |
| `ExecutionJob`, Execution Unit | What unit of work is dispatched, and which capable Execution Unit receives it |

With this decomposition, multiple Sessions share one `CognitiveContext`, one Session hosts multiple `SessionLane`s anchored to separate business objects, and a multi-turn `Objective` persists independently of any single chat window.

### 3.3 Identity Assertions and Cross-App Disclosure Boundaries

A unified cognitive substrate serves not only chat windows, but also **Cognitive Applications** tailored to work and daily life, such as document review, scheduling, issue tracking, and approval tools. Whether first-party or third-party, these apps no longer build isolated memories from scratch; they connect to the same Cognitive Context through the runtime within granted scopes. Once one cognition serves multiple channels, members, and external Cognitive Applications, identity checks, write limits, and cross-app disclosure boundaries can no longer rest on prompt instructions alone.

In Morphz's permission model, a trusted host or gateway supplies a verified identity assertion (`PrincipalAssertion`) outside the prompt. An external file or web page read by the agent remains untrusted observation material even if its text claims to come from an administrator; it can never acquire privileges. Sensitive actions may require human approval or an independent automated reviewer that sees only the frozen original intent and pending action while treating external tool outputs as untrusted. Because any second model check can still err, automated review can never widen hard runtime permissions.

On the write side, third-party Cognitive Applications are restricted by default to submitting observations or proposals; whether an input becomes a durable judgment remains solely the owning agent's decision inside runtime transaction boundaries. Deployment process and credential isolation must mirror this boundary so app hosts cannot bypass the runtime to mutate underlying storage directly.

On the read side, the runtime currently supports isolated separate contexts and coarse-grained session/cognition sharing controls. In the design for enterprise tiered access and third-party disclosure governance, read control comprises two sequential checks: a hard rule gate slicing data projections by identity, ingress clearance, purpose, expiry, and scope so unauthorized material never enters model view, followed by a semantic review of potentially sensitive content inside eligible scope that may only narrow disclosure further and never relax the hard gate. Conclusions derived from high-clearance inputs require controlled declassification before flowing downward, paired with onboarding reviews, rate limits, cumulative-inference guards, and audit trails. This comprehensive governance suite for enterprise clearance and third-party apps remains under active construction and validation.

## 4. Native Multi-Threaded Concurrency and Durable Scheduling

### 4.1 Causal Snapshots and Thread Isolation During Execution

Real work rarely runs strictly serially. While waiting on regression tests or deep research, users ask follow-up questions, add constraints, or kick off unrelated tasks. Morphz builds native multi-threaded scheduling inside a single agent: foreground chat, background jobs, and independent sub-tasks execute as separate concurrent threads; mid-flight additions route precisely to their causal target lane without blocking foreground conversation or needlessly aborting unrelated background branches.

During execution, each thread isolates external observations under its own causal snapshot and keeps its own tool-call trace and thread-local execution state, preventing intermediate interactions from sibling branches from leaking into active view. When two threads run concurrently, their multi-turn tool-call chains sent to model APIs remain cleanly separated, aware of sibling activity only via scheduling metadata. Although persisted observations enter the underlying event stream tagged with session, thread, lane, and principal metadata, only transactionally committed Mind Frames and Relations converge across branches into durable valid state.

### 4.2 Frame-Level Version Control and Auto-Rebase

Whenever a concurrent branch modifies shared cognition, it submits a transaction carrying its read base version to the [context engine](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/orchestrator/context/engine_core.rs).

Strict mode requires the base version to match the latest head exactly. Under auto-rebase mode, the engine checks the per-object last-modified context version across frame content and lifecycle, exact relation edges and endpoints, ordering, and checkpoints. If nothing touched by the transaction changed since its base version, the engine safely rebases and commits at the latest version; if two transactions make conflicting edits to the same object, the later commit receives an explicit rejection so the branch can re-read state and decide whether to keep, revise, or abandon its proposal. Appendix A walks through one auto-rebase and one stale-base rejection step by step.

To state the limit plainly, frame-level multi-version concurrency control catches only explicitly declared dependency conflicts. If one transaction changes a rehearsal time while another records a pickup plan based on the old time without declaring its source frame, storage cannot see the contradiction. Only when the second transaction uses `derive` to record its dependency on the rehearsal frame, and the rehearsal edit commits first, does the runtime's [source-version check](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/orchestrator/context/transaction.rs#L713) block the stale derivation. Conversely, if the pickup plan commits before the rehearsal moves, shared cognition gives the agent an opportunity to spot the link semantically, and key commitments should re-check referenced versions prior to delivery. Explicit relations make dependencies auditable; they cannot invent premises never declared.

### 4.3 Durable Objective Scheduling and Crash Recovery

Long-lived work cannot survive merely as a to-do item in memory. Once a turn finishes, a process restarts, or work spans multiple sessions and async waits, static notes cannot re-trigger execution or define who owns progress and where final output lands. Morphz models long-running mandates as first-class `Objective` objects carrying explicit ownership and delivery bindings, tracked by an **Objective Supervisor**. Responsibility stays cleanly split: the runtime keeps unfinished objectives alive across waits, restarts, and faults, while the LLM interprets goals, decomposes steps, verifies branch results, and decides whether an objective is complete or needs adjustment.

During an objective cycle, an agent may fan out concurrent threads for retrieval, coding, approvals, or cross-role checks, registering parallel join barriers, timers, and human approvals as durable structured dependencies. Finishing child threads commit only their own terminal state and cannot declare the parent objective complete. Inside one atomic transaction, the runtime updates branch status, checks whether join barriers are satisfied, and enqueues a wakeup signal once prerequisites clear so the Objective Supervisor triggers a fresh evaluation pass. Only when the model explicitly confirms completion against evidence does the runtime route final output to the bound delivery session and close the objective; if a branch fails, the supervisor hands the failure fact back to the model to retry, reroute, or escalate into a user-blocked state.

Background tasks survive crashes, network blips, and closed browser tabs because all authoritative scheduling state, durable dependencies, pending signals, and execution leases converge inside atomic transactions in the deterministic [scheduler kernel](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/scheduler/kernel.rs) rather than in-memory state or client connections. Recovery closes around three layers: first, atomic state transitions commit thread termination, dependency satisfaction, and wakeup enqueueing together or roll them back together, leaving no dangling finished branch without a wakeup; second, lease-expiry reclamation recovers unfinished activations and jobs after unexpected process exits and re-enqueues them while fencing stale late writes by version and generation; third, tiered fault isolation absorbs transient database contention or upstream LLM timeouts in local retries instead of falsely failing business objectives, quarantining only individual entities with unrecoverable invariant violations and surfacing diagnostics.

Beyond internal state, external actions crossing system boundaries follow a conservative contract-driven policy. The runtime never infers whether an external call is idempotent; tools and hosts explicitly declare retry safety in their integration contracts, defaulting to at-most-once when undeclared, and models cannot relax that declaration in call arguments. Once a job crosses a side-effect boundary and loses its receipt, only operations explicitly marked idempotent retry automatically; operations declared reconcilable with query endpoints verify real status using the original request ID; default at-most-once operations forbid blind resends and preserve an honest "unknown outcome" state for human confirmation, avoiding duplicate side effects without fabricating success.

## 5. Cognition-Execution Separation, External Contracts, and Stateful Operation

### 5.1 Multi-Device Execution Decoupling and Native Sandboxing

Where thinking and conversation happen need not match where physical work runs. To let one agent operate safely across devices, Morphz decouples ingress, cognitive scheduling, and execution, splitting the execution side into two layers: an **Execution Unit** is the logical carrier with a stable identity, permission scope, and capability manifest that survives disconnects and restarts; an **Execution Node** is the physical host or terminal instance that connects and claims jobs. Target Execution Units are pinned before dispatch and verified by capability manifest and lease on arrival, so sending a message from a different device never silently redirects execution. If the target is offline, normal conversation continues while physical execution waits for the node to reconnect.

| Execution Environment | Workloads & Boundaries |
| :--- | :--- |
| Browser | Browser sandbox executes JavaScript and WebAssembly in Web Workers and isolates file I/O inside the Origin Private File System (OPFS), with a separate origin for previews; ideal for zero-install controlled compute and page interaction |
| Native mobile terminal | iOS and Android clients serve as optional Execution Units with login and node authorization decoupled; system WebView exposes limited actions under content isolation, and on-device vision/voice attach as restricted tools |
| Full Execution Node | `morphz-edge` handles local files, native builds, persistent tools, and background jobs under platform-available isolation backends |
| Standalone connected small devices | Fixed command sets and typed parameter bounds replace arbitrary code execution for lightweight hardware |
| Proxied peripherals | Bridged via one-hop routing through an already-connected node, narrowing authorization progressively by device and operator |

On resident nodes, [sandbox dispatch](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/sandbox.rs#L496) selects Seatbelt on macOS, Bubblewrap on Linux, and Morphz's restricted execution backend on Windows. When a task requires mandatory isolation and no suitable backend is available, the runtime fails closed rather than silently falling back to unsandboxed execution.

For native mobile devices, login and enabling the device as an Execution Node remain two independently revocable authorization chains. Whether connected to managed cloud hosting or a self-hosted personal PC hub, operation assumes hub reachability; an offline PC never silently fails over to cloud takeover. Phones maintain no second independent cognition, share on-device data strictly on a minimal need-to-know basis, require human confirmation for high-risk actions by default, and suspend on interruption under Section 4.3's retry-safety contract, reconciling status or asking the user according to the declared safety tier upon recovery.

### 5.2 Session IO and External System Contracts

In Morphz, **a Session is a durable, recoverable bidirectional message channel owned by a Cognitive Context; chat is one first-class message format on that channel, not the definition of a Session.** The runtime owns channel semantics (envelope, identity provenance, routing, ordering, causality, and delivery guarantees), while applications define domain formats, schemas, and field semantics. One Session can carry standard chat messages and custom structured JSON messages side by side, and multiple clients with different capability sets can attach concurrently without inventing parallel channels or copying cognitive state.

Around that channel, Session IO enforces end-to-end typed fidelity and contract governance from ingress through persistence to context projection. External messages carry structured JSON, UTF-8 text, or immutable committed resource references while preserving types and provenance throughout, rather than accepting structured JSON at the edge only to concatenate it into free-form prompt text. To keep business values exact, the runtime defines bounded [lossless data types](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/session_io/data.rs) storing numeric lexemes verbatim so long integer identifiers never silently round through IEEE-754 floats; binary attachments land first in a manifested staging area so restarts reconcile orphaned files cleanly against immutable events. Every structured message declares a format ID and version, validated strictly against registered contracts by default and accepting unregistered generic JSON only when policy allows and the message declares it explicitly; once accepted, the request pins its format definition digest and output constraints so future schema evolution never alters historical replay. Structural formats declare data shape only and confer zero execution authority; real business side effects still pass tool permissions, approvals, and external receipts.

In complex interfaces, one Session often handles several independent business objects or threads simultaneously, such as parallel support tickets or annotations across a document. To keep them distinct, the runtime exposes independent **Session Lanes** (`SessionLane`), anchoring inputs, replies, and streaming updates to explicit object threads so phrasing shifts never mix unrelated topics. Consistent with earlier permission rules, a lane anchor handles routing only; knowing an anchor ID grants zero right to read that object's context or source content.

On the model-call and delivery side, the [native carrier protocol](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/session_io/response.rs) absorbs provider API differences at the envelope rim, lets models invoke tools in each provider's native format, carries optional display-progress metadata stripped before downstream tool dispatch so external APIs see only declared business arguments, and delivers declared JSON outputs as typed values without regex scraping from prose. On top of this contract, outputs strictly separate three distinct semantics: intermediate progress updates for users, final turn replies, and verified execution receipts from external systems, ensuring prose claiming "done" is never mistaken for real-world state.

### 5.3 Cloud Hosting Architecture and Stateful Parking

Morphz decouples its storage abstraction from its hosting environment to support three deployment modes: local single-machine, self-hosted services, and multi-tenant cloud hosting. Both local and self-hosted deployments can connect directly to relational databases such as SQLite or PostgreSQL, while cloud hosting serves long-lived agents across multiple tenants on demand. Hosting a continuously evolving agent differs fundamentally from hosting stateless web services: each agent must retain isolated cognitive state, live session connections, scheduled objectives, and pending approvals with strict tenant isolation. Pinning a dedicated VM or container to every mostly idle agent scales compute cost linearly with tenant count; squeezing agents into short-lived stateless functions loses live execution state, slows frequent reads and writes, and risks breaking single-agent transactional consistency during network blips.

To balance strong isolation, low-latency state access, and elastic cost, Morphz's cloud hosting adopts the **Agent Cell** model, making one agent the fundamental unit of isolation and scheduling with its own durable identity and boundary. Logically, each Agent Cell comprises three layers: the **control plane and lease ledger** handles global authentication, request routing, scheduled wakeups, and single-writer leases without entering cognitive transactions; the **persistent state layer** stores each agent's authoritative cognitive state and event ledger independently, attaching a local isolated database volume while active and backing up encrypted snapshots and cold artifacts to object storage for tenant isolation; and **on-demand compute and isolated execution instances** run the native Rust runtime alongside a co-located isolation sandbox, activated only when real work exists as replaceable, migratable compute. Because vendor-specific cloud details stay isolated in adapters without leaking into the core runtime, the same Agent Cell model runs consistently across major public clouds, private enterprise clouds, and self-hosted container clusters.

Because compute instances can park, restart, or migrate across hosts at any time, the cloud architecture's central invariant is **allowing at most one active authoritative writer per agent at any moment**. The control plane issues a lease with a monotonic epoch for every activation; hosts renew leases continuously, and both routed requests from the control plane and ledger commits for checkpoints, snapshots, and parking strictly validate the current lease epoch. Expired routes and stale-instance authoritative snapshot commits are rejected directly by the control plane; meanwhile, if a network partition prevents lease renewal, the host watchdog terminates the disconnected container before lease expiry, bounding the local residual write window. Together, routing validation, authoritative state commit checks, and host lifecycle enforcement jointly constrain split-brain risk. On the state path, active instances read and write the co-located isolated database directly, eliminating cross-network database round trips on hot cognitive transactions while reusing the exact same native Rust transaction engine and context state machine with no second cloud implementation. Non-blocking online backups run periodically during active periods, and parking or cross-node migration flushes a checkpoint and uploads an identity- and version-bound encrypted snapshot to object storage. Waking on the original host hits warm local cache for second-level startup; migrating to another host fetches, verifies, and restores the encrypted snapshot before resuming.

When an Agent Cell holds no active reasoning, unsettled jobs, or due schedules, the control plane drains it cleanly into **stateful parking**, freeing memory and compute while keeping every wake trigger reachable: incoming session messages, pending human approval receipts, due scheduled objectives, and genuine task results from Execution Nodes all trigger reactivation and resume only after full state recovery. Routine heartbeats and empty polls from idle Execution Nodes do not wake parked cells, avoiding wasted background wakeups. In production, resident execution, warm-cache reuse, and on-demand parking are pragmatic options tuned by idle ratio, restore cost, and acceptable wake latency; continuously busy organizational services can run resident directly.

## 6. Cognitive Evolution, Experience Transfer, and Next-Generation Model Training

The first five chapters covered the runtime substrate supporting daily concurrency and multi-device work. This chapter widens the lens to days, multiple principals, and model generations, moving from Cognitive Version management to individual and cross-principal experience transfer, execution trajectories free of Hindsight Leakage, and cognitive model training.

### 6.1 Cognitive Versioning, Rewind, and Forking

Even when base model weights, toolsets, and runtime code remain completely unchanged, a long-running agent can reach different judgments today than it did a month ago. That shift lives not in weights, but in accumulated experience, distilled judgments, and continuous revisions to prior premises and methods. In Morphz, Structured Context is not a static archive queried on the side; it is **the product of prior inference and the condition for subsequent inference**. Versioning cognitive state therefore versions more than historical rows; it versions an evolving set of premises that directly govern future reasoning.

That distinguishes Cognitive Versioning semantically from both "edit message and regenerate" in chat UIs and ordinary database snapshots. Editing a message alters one turn's prompt to inspect a different phrasing; a database snapshot restores storage rows without distinguishing raw observations from agent-authored judgments or recording what was visible at decision time. Morphz defines a **Cognitive Version** as a precise anchor pairing two states at one instant: the structured **Cognitive State (`Mind`)**, covering Mind Frames, Relations, ordering, and lifecycles; and the session's active **Pending Observations (`Inbox`)**. Pinning `Mind` alone misses incoming inputs already in front of the agent; replaying raw event logs alone drags retired noise back into view. Together they capture the exact cognitive cut.

Building on this definition, the runtime provides three connected operations over cognitive cuts:

- **Cognitive Version.** Establishes precisely addressable historical cuts along an agent's evolution, distinguishing state before new input arrives, the exact view seen before model evaluation, and on-demand snapshots.
- **Cognitive Rewind.** Selects an earlier valid state as the point from which work continues. Rewinding cognition never erases subsequent facts from the underlying event ledger and cannot undo external actions already executed in the real world; knowing a prior path failed is itself valuable experience to retain.
- **Cognitive Fork.** Spawns independent cognitive trajectories from a chosen historical cut, supporting both controlled read-only comparisons isolated from external side effects and copy-on-write writable exploration branches that run without polluting the main body.

For continuously evolving agents, the deeper significance of forking is **making growth itself testable**. Accumulating experience does not automatically equal improvement: skewed generalizations, rules overfit to one task, or accidental preferences also compound over time and steer future decisions. When an agent writes down a new principle after a failure and succeeds on a similar task next time, a single linear timeline cannot tell whether the principle helped, the next task was easier, or another experience drove the gain. By forking from the exact same starting cut and toggling whether specific raw observations or derived Mind Frames enter each branch, systems can test different branches on unseen tasks under comparable conditions, separating four commonly conflated distinctions: having experienced vs. having learned, forming a judgment vs. applying it accurately, changing behavior vs. improving outcomes, and boosting immediate performance vs. improving the ability to keep learning.

At the same time, forking separates **exploration** from **adoption** into two independent decisions. An agent may test alternative judgments or methods inside a branch and deliver that branch's work product without absorbing every intermediate judgment into its main cognition; which validated judgments merge back remains a separate feedback-driven decision. Preserving exact pre-decision views also gives post-hoc reflection bidirectional auditability: looking backward verifies what evidence was visible and whether counterexamples were missed; looking forward tracks whether later applicable situations actually improved, guarding against hindsight rationalization. Even if today's model cannot yet diagnose a subtle mistake, the intact state remains available for stronger future models to re-examine.

This mechanism becomes the shared foundation for long-term evolution and model training: for individual and cross-principal transfer, it isolates incoming or newly formed experience for testing before adoption; for execution trajectories and next-generation training, it expands what can be evaluated from "immediate quality of one action" to "delayed cross-task value of a cognitive revision." Sections 6.2 through 6.4 build directly on this foundation.

### 6.2 From Individual Practice to Cross-Principal Experience Transfer

Pre-training and post-training weights alone cannot cover the continuous change and unknown facts an agent encounters after deployment: models can learn reasoning and experimental methods during training, yet cannot know in advance conclusions discoverable only through future practice, evidence gathering, and correction. Separating "reasoning and exploration capability" from "externalized experience and judgment" reveals three complementary timescales of evolution: at the individual timescale, an agent updates local cognition immediately when a premise fails without waiting for retraining; at the cross-principal timescale, validated judgments and methods transfer safely to other agents so each need not re-discover them from scratch; at the model-generation timescale, carefully recorded trajectories of cognitive formation and revision help future models acquire more robust judgment capabilities.

![Three timescales of accumulation: practice updates local Mind Frames, transfer shares verified experience, and training updates model weights](figures/b3-learning.svg)

*Figure 3. Three layers of accumulation. Layer 1 revises individual judgments, Layer 2 transfers verified experience laterally, and Layer 3 updates next-generation model weights.*

The core engineering challenge in cross-principal transfer is not packaging experience as a prompt or static skill file, but **maintaining and locally narrowing it when counterexamples arrive**. Mind Frame leaves may contain natural language just like skill files, yet their explicit dependency links and lifecycle rules set them apart: once new evidence invalidates a premise, the system and agent trace dependency edges to narrow applicability conditions, preserve still-valid conclusions, and flag downstream work referencing the old frame. Combined with Section 6.1's Cognitive Forks, external experience can first be tested on local tasks inside an isolated branch before merging into main cognition.

Along these lines, the [Mind Frame Exchange Protocol draft](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/docs/standards/morphz_mind_frame_exchange_protocol_v0_1.md) splits lateral transfer into five stages: **receive, verify, quarantine, evaluate, and locally adopt**. Receivers validate provenance and integrity, check conflicts inside a quarantined view, and re-evaluate or test locally when needed; external material becomes the receiver's own Mind Frame only upon local adoption, and a publisher's later retraction serves only as a signal to re-audit rather than permission to overwrite another agent's memory. On disclosure, the protocol separates two competing tensions: delegating a concrete task favors minimal disclosure, whereas teaching a reusable method requires keeping counterexamples that mark its boundary; when privacy collides with boundary completeness, it degrades the claim to an unverified hint rather than hiding critical preconditions. Across wider networks, credibility still relies on independent witnesses from authorized acceptors, and changing base model weights requires re-verifying existing frames against historical cases and counterexamples.

### 6.3 Execution Trajectories Free of Hindsight Leakage

When long-horizon agent records are reused for auditing or training, the subtlest data contamination is **Hindsight Leakage**. Constructing samples from in-place rewritten summaries or post-hoc cleaned logs folds later external outcomes back into earlier state inputs. During training, loss masking can only exclude designated positions from the direct prediction loss; it cannot stop attention layers of later target tokens from reading future answers already leaked into the conditioning input. Models then score easily offline while failing to stay cautious before confirmation arrives in live execution.

Morphz's [Agent Trajectory reference implementation](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/docs/standards/morphz_agent_trajectory_reference_implementation_verification_v0_1.md) exports not flat message lists, but a bounded, **versioned directed acyclic causal graph** sliced from the underlying versioned event ledger and state records by context, objective, or activation scope, anchoring every decision to its exact pre-decision cut and resulting state transition. Training-oriented records split strictly into four mutually exclusive roles:

| Role Field | Semantics & Contents | Training & Audit Constraint |
| :--- | :--- | :--- |
| Pre-decision state view | Context-version reference, permission projection, tool contracts, and call inputs at decision time | Conditioning input only; faithfully reconstructs visible info, excluded from target loss |
| Supervised action | Reasoning output, cognitive transaction, or tool-call proposal produced from that view | Eligible as the step's supervised or optimization target after review and licensing |
| Environment return | Objective observation arriving afterward from external systems, tools, or later sessions | Causal successor for subsequent steps only; forbidden in this step's conditioning input and target |
| Evaluation & reward reference | Pointer to independently stored verification outcomes, verifier verdicts, and delayed rewards | Strictly decoupled from objective facts; re-evaluable under new criteria, never backfilled as past fact |

Around this split, the current [trajectory and training-slice implementation](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/trajectory.rs) enforces four key invariants: first, conditioning inputs store exact versioned state references rather than reconstructed prose summaries so any historical step rebuilds its true view; second, cognitive revisions rejected for concurrent version conflicts retain their base version and rejection reason so substantive edits that merely arrived late are not mislabeled as bad reasoning; third, evidence precedes reward, separating objective events from subjective scoring while explicitly marking omissions or truncations rather than silently filling gaps; fourth, default redaction and explicit rights apply throughout, masking raw user text and scrubbing credential-shaped fields recursively while requiring both the `AT-Training` profile and explicit `rights.training=true` consent for derived training slices.

### 6.4 Cognitive Model Training and Open Questions

Mainstream post-training today targets two tiers: improving single- and multi-turn response quality, and stabilizing tool use across long loops. Structured Context, Cognitive Forks, and trajectories free of Hindsight Leakage open a third tier for exploration: **training models directly to form, verify, and revise complex cognition**.

Unlike training solely on polished final summaries, preserving the full trail of formation, conflict detection, and correction lets models learn three deeper skills: abstracting applicability scopes and exception boundaries from specific corrections rather than memorizing brittle global rules; updating only affected local judgments along dependency links when a premise changes while preserving intact premises; and, paired with Section 6.1's Cognitive Forks, shifting optimization signals from immediate single-step payoffs to the delayed cross-task value of good cognitive upkeep. Inside cognitive state, a method distilled from prior corrections can carry its trigger, scope cases, exceptions, and evidence index together, illustrated schematically below:

```lisp
(method commitment-continuity
  (when (changed condition) (depends commitment condition))
  (cases
    (within prior-scope new-condition) (keep commitment)
    (outside prior-scope new-condition) (ask issuer)
    (unknown prior-scope) (hold pending))
  (exception (revoked prior-scope) (stop reuse))
  (evidence prior-terms change-notice past-corrections))
```

Looking one step further, between training runs when model weights stay fixed, Structured Context stores not only passive facts but also cognitive methods shaping future sampling, verification, and decisions. This raises an ambitious open research question: without modifying model weights, can an agent's sustained upkeep of its own context and fork feedback improve not just domain knowledge, but the meta-strategies it uses to generate hypotheses, design discriminating tests, and revise methods, transferring those learned strategies into unfamiliar domains? We call this open research direction the **Evolution of Learned Functions**.

Both cognitive-revision model training and fixed-weight Evolution of Learned Functions remain open questions without settled conclusions. Designing controlled comparisons via Cognitive Forks and trajectories free of Hindsight Leakage belongs to dedicated research papers validated by rigorous independent experiments.

## 7. Industry Landscape, Architectural Trade-Offs, and Engineering Status

### 7.1 Industry Coordinates and Architectural Division of Labor

When agents enter long-lived collaboration across tools, sessions, and apps, the most frequent failures occur not inside individual tool calls, but in hidden state divergence across system boundaries, such as downstream tasks proceeding on outdated premises after an upstream plan changes. Faced with that cross-boundary coordination problem, industry architectures diverge along two paths.

The first path leaves state inside each existing business tool and composes capabilities externally via plugins or modular services. For example, [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) organizes extensions via plugins, while [Tongming Lake Lingji OS](https://www.tlaic.ac.cn/) splits application adaptation (Zhiyu), memory (Cunyi), and security (Zhiyao) atop Asterinas for isolated execution. Whenever a single authoritative business database already defines the master record, subscribing directly to its change events is often lighter and cheaper.

The second path converges evolving cognitive objects, dependencies, transactional commits, and permission slicing into one runtime. Authoritative business data remains in the originating business systems; the runtime tracks cross-system judgments, pending commitments, and dependency lineage built atop those facts, providing explicit governance for relationships no single table owns. Both paths remain orthogonal to open interop protocols and work well alongside them: [MCP](https://modelcontextprotocol.io/specification/2025-11-25/architecture) standardizes tool and resource access, and [A2A](https://a2a-protocol.org/latest/topics/key-concepts/) standardizes task and artifact exchange between independent agents, neither prescribing one internal memory model.

Across the broader ecosystem, distinct tracks carry clear emphases: cloud-hosted integrated Personal Agents such as Meta Muse, OpenAI Dots, and xAI Grok Bot; local file- and skill-based agents [OpenClaw](https://github.com/openclaw/openclaw) and [Hermes Agent](https://github.com/NousResearch/hermes-agent); layered or graph memory engines [Letta](https://github.com/letta-ai/letta), [Mem0](https://github.com/mem0ai/mem0), and [Zep / Graphiti](https://github.com/getzep/graphiti); and coding/desktop workflow agents [Codex](https://openai.com/codex/), [Claude Code](https://code.claude.com/docs/en/overview), and [Claude Cowork](https://claude.com/product/cowork). Whenever work must extend beyond a single repository, app, or device and continuously track how shifting premises affect other judgments and commitments, a unified shared cognitive runtime bridges those boundaries.

### 7.2 Architectural Costs and Verification Boundaries

Choosing a unified Structured Context runtime carries explicit engineering costs. Dynamic maintenance of Mind Frames and Relations adds state-machine, transaction-validation, and versioning overhead; editing content near the front of an active working set can lower Prefix Cache hit rates, requiring continuous balance between cache reuse and token economy via Section 2.3's incremental delta transport; and even when multiple apps share Morphz, undeclared dependencies cannot magically block every implicit contradiction.

On verification, conventional single-domain benchmarks bundle prompts, schedulers, memory policies, and tool loops together, making it hard to attribute gains strictly to the state model, while cramming unrelated one-shot tasks into one shared context measures mostly synchronization overhead. Validating a shared cognitive runtime requires both offline deterministic tests covering auto-rebase, scope isolation, persistent budgets, and permission gates, and cross-branch change scenarios with real shared dependencies measuring whether stale commitments and mis-sent notices are prevented. Because both the runtime and foundation models evolve quickly, full commit- and snapshot-bound benchmark tables are intentionally kept out of this whitepaper; see companion research papers and the [public evaluation directory](https://github.com/morphz-ai/morphz/tree/a87119004d63db23b1c20484be0f25216909ce28/docs/research/paper_evaluation) for methodologies and updated reports.

### 7.3 Current Engineering Status and Further Reading

To date, both the open-source Morphz runtime and managed cloud hosting are live, offering addressable Structured Context, atomic transactions, Cognitive Version management (rewind and controlled forking), separation of semantic evaluation from deterministic commitment, durable task recovery, and multi-environment execution. End-user UI for Cognitive Versions and isolated fork workspaces, Agent Cell stateful parking and elastic scheduling optimizations, the draft Mind Frame Exchange Protocol, and enterprise tiered-disclosure governance sit in prototype, draft, and active-build stages respectively. Native mobile clients and basic execution links exist, while real-device background interruption recovery, permission audits, and edge-versus-cloud cost benchmarks remain under validation. Cognitive-revision model training and fixed-weight Evolution of Learned Functions remain open research directions awaiting independent verification.

From landed transactional kernels and concurrent scheduling to evolving exchange protocols and cognitive training hypotheses, this whitepaper keeps verified engineering facts clearly separated from open exploration. As more multi-session, multi-device, and cross-principal workloads run in production, these mechanisms and hypotheses will continue evolving along the same auditable, replayable architecture.

## Appendix: One Concurrent Conflict and Auto-Rebase Replay

The following Yao transaction example (`context-tx`) shows how the runtime handles one conflict-free auto-rebase and one stale-base rejection across three sessions sharing one context:

```lisp
;; 1. Session A (base 0) creates rehearsal time and venue note
(context-tx (base-version 0)
  (create rehearsal-time (time "16:00"))
  (create venue-note (room "East Rehearsal Hall")))

;; 2. Session B (base 1) revises only the venue note
(context-tx (base-version 1)
  (revise venue-note (room "West 2F")))

;; 3. Session A (still on base 1) protects rehearsal time and adds pickup checklist
(context-tx (base-version 1)
  (protect rehearsal-time)
  (create pickup-checklist (status "pending")))

;; 4. Session C (stale base 2) tries to retire rehearsal time
(context-tx (base-version 2)
  (reason "superseded")
  (retire rehearsal-time))
```

| Step & Session | Base → Pre-Commit Head | Engine Decision & Outcome |
| :--- | :--- | :--- |
| 1 · A | 0 → 0 | Creates both frames; context version advances to 1 |
| 2 · B | 1 → 1 | Edits only `venue-note` content; context version advances to 2 |
| 3 · A | 1 → 2 | Neither `rehearsal-time` protection nor the new checklist is touched by Step 2; auto-rebases and commits as version 3 |
| 4 · C | 2 → 3 | Detects `rehearsal-time` lifecycle version already moved to 3; rejects the stale retirement request |

After Step 4 is rejected, the context version remains 3, with `rehearsal-time`'s protection flag and content intact. If this record feeds audits or training labels, it should be labeled precisely as "a stale base cannot overwrite a newer protection state," not loosely as "`rehearsal-time` may never be retired." See the offline deterministic test in [context concurrency tests](https://github.com/morphz-ai/morphz/blob/a87119004d63db23b1c20484be0f25216909ce28/morphz/src/orchestrator/context/tests/concurrency_and_projections.rs).

Source links in this paper are pinned to a [public repository snapshot](https://github.com/morphz-ai/morphz/tree/a87119004d63db23b1c20484be0f25216909ce28). Schematic expressions, draft protocols, and open research hypotheses are not counted as shipped facts.
