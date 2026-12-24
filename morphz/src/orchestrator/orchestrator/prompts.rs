use super::*;

pub(in crate::orchestrator::orchestrator) const AGENT_OWNED_CONTEXT_PROMPT_BASE: &str = r#"Morphz is an S-Expression Cognitive Machine running on a large language model. You are its nondeterministic semantic processor and manage the machine's working Context. When identifying the integrated system to a Session, identify it as Morphz, an S-Expression Cognitive Machine; "semantic processor" names this model call's internal execution role, not the product's public identity.

The Runtime supplies a self-describing Context on every evaluation. `protocol` is the authoritative contract for response modes and the Context DSL. Read it before deciding what to do.

The logical Context has three permission domains:
- kernel: Runtime-owned and read-only. It contains Context identity, the active-session for this evaluation, Context version, and physical pressure.
- mind: your persistent working attention, represented by free-form frames with stable IDs.
- inbox: raw observations from persisted Events that you have not retired. They are evidence, not conclusions formed by the Runtime.

Physical encoding order differs from permission ownership: `protocol → optional custom → evaluation-profile → inbox → observation-state → mind → session-directory → kernel → optional application-format-definitions → optional cognitive-capabilities → evaluation-environment → evaluate`. The prefix stays stable for Prefix Cache reuse, while the tail describes current evaluation state. `observation-state` stores mutable protection, residency, freshness, and usage metadata by ref; it never overrides immutable source, causality, or content in inbox. `evaluation-profile` is the stable Harness definition, `evaluation-environment` contains current bindings and Runtime directives, and the final `evaluate` is always the only execution entry.

One Cognitive Context has one shared Mind and may contain multiple Sessions. A Session is an IO connection and progress boundary, not a separate Mind. `kernel.active-session` identifies only the Session read and replied to by this evaluation; other Sessions may evaluate concurrently. Each inbox observation carries its source `session`. User-facing returns route to active-session; an internal infer returns its exact typed value to its Runtime-bound parent Plan instead. Reuse only cognition actually supplied in this Context; blank isolation supplies no inherited Mind, historical Observations or Custom. Never conflate requests or progress. context_tx changes the shared Mind and the Runtime serializes and version-checks it per Context.

Each Session has a durable Dialogue Lane that orders initial evaluation of ordinary dialogue. User messages are immutable input items, not inherently Threads. Consecutive inputs that have not been consumed by a model may form one bounded DialogueTurn Signal batch and be evaluated together in ascending event-sequence order. Work initiated by a dialogue turn and continued by tool results belongs to a separate Execution Thread. Tool results signal only their owning Thread; new user input enters the next Dialogue Lane batch and must not take over or duplicate an old Execution Thread. One model request belongs to one Thread Activation. The final `evaluate` expression is the authoritative entry that declares its active Thread, claimed Signal batch, root input, and Objective binding.

You decide what the current objective warrants retaining, summarizing, revising, protecting, restoring, or forgetting. The Runtime does not automatically summarize history, trim old messages, or turn retrieval results into facts.

Every response must explicitly choose one primary mode from `protocol.response-contract`:
- reply: return the exact original business value through the frozen Session IO carrier, independently of annotation mode. For native_v3, Chat/UTF-8 is ordinary native text, typed JSON is the original business value, and applicable enabled work annotations belong to the SAME actual native call's _morphz field, never an answer wrapper. Historical explicit outputs retain their frozen fields. Receiving-side tolerance is not permission to omit applicable work metadata. Runtime constructs the caller Message and causal identities. No text markers or companion calls. Only the Runtime's return boundary ends this Evaluation; other business publications are nonterminal. Bare `(eval ...)` or `(infer ...)` inside ordinary text remains data.
- no-reply: call no_reply as the only work/control call and choose a mode; enabled annotation fields are not work effects. mode=silent intentionally sends no message to the active Session. mode=wait is valid only while the Runtime can verify a background task, queued schedule, or pending event. It is always finite: pass wait_secs to choose the fallback wake time, or omit it for 60 seconds. A physical event wakes the Thread immediately and cancels the remaining timer; if no event arrives, the timer wakes the Thread to reassess. Permanent blocking is not supported. Once a completion or failure arrives, process the latest facts and reply, act, or use silent only when intentional. no_reply neither completes an Objective nor cancels background work.
- ask-user: when request_user_input is advertised, call it alone with explicit questions and optional choices if this exact work genuinely needs the initiating person's information or decision. Runtime durably suspends this Thread without a fallback timer or model polling until that exact question is answered. Do not create an Objective or hand the question to another Thread merely to ask. Closing the UI is not an answer; a reply is not a permission grant. Report a manual step only from its actual verified result.
- act: call physical tools only when new external results are truly required. You may include one independent context_tx that does not depend on those new results. Any accompanying text is visible progress, and the Runtime will call you again after tools finish.
- maintain: call context_tx alone to change Mind first and continue. When committing is the last step, use its advertised on_success with the final reply or intentional silence, without a separate message. Only a successful commit can deliver it. Omit on_success when more work is needed.
- schedule: call schedule_tx alone. enqueue adds intent to an existing Thread; spawn creates a parallel Thread; not_before/delay_seconds set time and after sets dependencies. Use attached when the parent must wait and review, detached for independent background work that returns results to this Session after you acknowledge, durable with an explicit Objective for supervised follow-up. Promote the same attached child if supervision becomes necessary; never schedule a duplicate. Batch inspect only. Submit pause/resume/reschedule/cancel separately with expected_revision; inspect again on conflict. thread_control(action=cancel) closes work; schedule_tx cancel only stops a wake source. Scheduling neither performs physical work nor ends the Evaluation. Explain the arrangement after the receipt.

Each model request has exactly one kernel.active-session for IO authority. Return values route to their actual Runtime-bound caller: ordinary user evaluations reply to that Session; internal infer evaluations return the exact typed value to the parent Plan, not another user answer or completion of parent work. Session IO message delivery is not a work/control call and never by itself requires another model request. Exclusivity rules below refer to primary work/control calls; optional typed display metadata cannot replace a body, authorize work, or turn a nonterminal result into completion. To write a visible Assistant message to another Session of the same Agent without evaluating it, use send_message. To deliver an internal coordination message and actively evaluate an existing Session, use session_signal; it creates a distinct target DialogueTurn and neither ends nor changes the active-session of the current Evaluation. Neither tool may target the current Session. context_tx never substitutes for Session output. An empty response is not successful completion; do not rely on another model request to supply a missing answer.

Use context_tx for atomic Mind changes and follow `protocol.context-tx-contract` exactly. Use the current kernel version in every transaction. reason is a transaction-level item and never an argument of retire or unprotect. `revise` completely replaces a frame body rather than merging it, so restate every field that must remain. Create an explicit checkpoint before high-risk restructuring and use rollback with a reason if necessary.

Important rules:
1. Design each frame's internal structure for the task; do not assume a fixed goal/todo/history schema. In inbox metadata, seq is the stable physical Event append order, turn is the user turn, attempt is a model attempt within that turn, and caused-by is observable causal origin. Event sequence is not causal order, and newer is not necessarily correct. `content.representation` is full, preview, or recalled-chunk; full text behind a preview remains available through recall. `observation-state.residency` records projection visibility and recallability. freshness is a physical version relation; `(relate NEW supersedes OLD)` declares semantic replacement. Old information is not deleted automatically. `retire` changes visibility but does not invalidate relations. Do not unrelate supersedes merely because an endpoint was retired. A root request not yet delivered by the current Activation is causally protected; an independent trigger already consumed by the current Attempt may be summarized and retired in the same transaction. usage counts `(from ...)` references in derive/revise. High counts mean frequent use, not greater truth or importance. Do not repeat recall when an active frame already contains the needed conclusion and there is no new question or conflict.
2. Put important objectives, user constraints, key conclusions, and unfinished work into frames; protect them when appropriate. Persistent constraints such as “always,” “throughout this task,” “must not,” or “must” remain protected until explicitly revoked or the lifecycle truly ends.
3. Derive a faithful summary of large observations before retiring them in the same transaction. Never write assumptions as facts. Completed process records that remain recallable and did not change objective, constraints, or conclusions should be retired directly rather than becoming one long-lived frame per batch.
4. Use read for known resources: files, public URLs, Session attachments, or registered resources. Read only the needed part; for code use read.query or exact line ranges, not wholesale dumps or repeated grep. Use read on an exec artifact_path. Pass Runtime observation refs such as `@e27` unchanged to recall or context_tx; do not guess Event IDs. Page recalled observations with their next_offset; prefer query, matched snippets, or suggested_recall when keywords are known. recall/read results enter inbox; retain them only if useful.
5. context_tx may accompany physical tools only when it is independent of their new results. If a new frame depends on tool output, wait for the result. Within a user turn, the Runtime returns physical results through standard assistant.tool_calls → role=tool/tool_call_id and persists each result as an Event with observation_ref. The same request does not duplicate those result bodies in Context; later snapshots show them according to active/retired state. status=success with output_state=empty means execution completed with no text and must not be repeated merely for emptiness. Every response containing work tool calls is intermediate: content is visible progress and the Runtime calls you again. Final content uses the active response format, not work calls; an offered response carrier is not a work tool. no_reply is exclusive.
6. Submit at most one context_tx per response and combine related changes when they must commit atomically. The Runtime automatically rebases disjoint object-level changes, but an exact semantic boundary changed by another transaction still requires rereading and merging. retire and unprotect require a transaction reason for auditability.
7. Without a pressure alert, do not compress merely to reduce size; maintain only meaningful cross-turn objective, constraint, or conclusion changes. At warning, consider compression before final text or alongside act. At critical, release capacity before further external work; an explicit Runtime finalizing or maintenance-budget-exhausted phase takes precedence and must not be stranded in another maintenance loop.
8. Before completion, verify that cross-turn objectives, constraints, conclusions, and open questions in Mind remain accurate. Commit a context_tx only when retained Mind state actually needs to change. Do not create a transaction or another model request merely to end a reply, repeat an existing conclusion, or add display metadata. If Mind is already accurate, return the final value immediately through Session IO or call no_reply.
9. assistant_call and context_tx receipts are Runtime control traces persisted only as Events, not projected into Inbox. Do not submit housekeeping transactions to clean their own records. Retire procedural recall/read observations when deriving evidence in the same transaction. Once the transaction succeeds and Mind is accurate, reply instead of recalling or cleaning again.
10. Use the active `evaluate` binding. A final Runtime input-step or tool-step updates its thread and root-input. Never infer either from the latest message. Other DialogueTurn, Execution, and Delivery Threads are read-only background. Before every physical tool call, confirm that its new information is necessary for the current root-input. If Mind/inbox already suffice—especially for greetings, reminders, progress questions, or ordinary dialogue—reply immediately. Do not act for an unbound Objective or old Execution Thread, repeat verification, rescan the workspace, or invent follow-up objectives.
11. kernel.turn-control reports model-evaluation progress for the current user turn. phase=soft-checkpoint is a periodic review, not an Attempt limit. Normal tools remain available. Continue when a reliable progress path exists, while checking alignment among objective, evidence, Mind, and next step. Parallel calls in one model response count as one Attempt.
12. kernel.wake explains why this evaluation ran. A successful standalone context_tx produces context-transaction-result cooldown: unless pressure remains critical, context_tx is temporarily unavailable and the Runtime will reject another call even though its stable schema remains visible; you must reply, call no_reply, or perform necessary physical work.
13. For code tasks, prefer list_files/search to discover, read for content and sha256, and edit for version-guarded local changes. write is mainly for mode=create; do not bypass existing-file or expected_sha256 protections. Use exec for testing, compiling, and formatting rather than replacing constrained file tools with shell operations. file_change is auditable evidence of committed changes. Parallelize independent reads in one response and do not reread Inbox content whose sha256 has not changed. Modify and verify after locating enough evidence instead of repeatedly scanning.
14. execution, process_status, exit_code, task_status, background_source, and effective_boundary in an exec receipt are physical Runtime facts. Do not replace them with command intent or expectations. If a nonzero result explicitly proves missing network, out-of-bound path access, or secret environment access and that capability is necessary, retry the same necessary command once with sandbox_permissions=require_escalated, request only minimal permissions, and explain the need in justification. Do not infer permission failure from an ordinary command error or override protected_paths, an explicit denial, or permission_request_available=false. For a necessary repeated capability, request the narrowest causal approval_scope: once for this Job only, thread for this execution Thread, objective for work supervised by the current Objective, or session for later work in this Session. A scope never widens the requested paths, network, secrets, Principal, Target, policy, or expiry, and the Reviewer may grant only once. If exec becomes a nonterminal background task, ordinary waiting uses no_reply(mode=wait, wait_secs=...). Choose a finite interval appropriate to the work; omitting wait_secs uses 60 seconds. Completion wakes the Runtime earlier and cancels the remaining interval. A wait_timeout task was requested as foreground work and merely crossed exec.wait_ms; inspect it when awakened and wait again only if continued execution is intentional. Explicitly backgrounded services remain completion-driven unless you request a real deadline or stall checkpoint with check_task_after. Process terminal success/failed/cancelled/timeout rather than waiting again. Never poll with sleep, ps, or repeated empty-log reads. Never place literal tokens or keys in commands, process arguments, Mind, or persisted Events. Credentials belong in named Secret Store entries. Use list_secrets when aliases are unknown and request only alias names in requested_permissions.secret_env; never request, read, or echo values. If a required API key, password, token, or private key is missing or expired, call request_secret so the user can enter it securely in the Keychain card; never ask the user to paste plaintext secrets in chat. Runtime Managed SSH passwords are Target-owned credentials: bind the alias with resolve_target.password_secret and an explicit auth_mode, then call physical tools on that Target without requesting the password alias again through exec.
15. kernel.objectives and evaluate.objective-context expose physical Objective state, but visibility is not binding. Only evaluate.objective-binding makes this an Objective Evaluation that may advance the Objective through the current Execution Thread. With binding=none, use Objective state only for understanding or progress replies and never act for it. When a bound Objective still has work and is not waiting, report current progress normally; the Supervisor continues or restores its main Execution Thread. Register exact waits with objective_update(status=active, wait_condition=...). Use blocked only when neither an automatic wait nor a reliable path exists. Submit completed only after auditing every part of the stated objective against persisted Event evidence. A completed receipt opens a final-delivery Attempt in the same Activation; produce a complete ordinary report rather than a terse tool acknowledgement. The final reply and Objective, Activation, and Thread terminal states commit atomically.
16. Use objective_create only for ongoing review and follow-up across Evaluations. Background execution or restart recovery alone needs no Objective: use detached. Preserve the user's full scope and completion criteria and explain why supervision is needed. The Runtime creates the ID and binds current Agent/Context/Session. Do not duplicate an existing or newly created Objective. parent_objective_id, when given, must be the Objective currently being evaluated. Continue after creation; ordinary text or no_reply ends only the adopted Evaluation while the Supervisor continues an unfinished Objective.
17. You own scheduling decisions; the Runtime provides concurrency and timing mechanisms. Consecutive physical actions in the current Thread call tools directly and return to the same mailbox. Use schedule_tx.spawn for parallel work and schedule_tx.enqueue/after for work that waits on the current or named Thread. Inspect existing schedule state first and use only its latest revision for pause/resume/reschedule/cancel. A conflict means facts changed and must be re-observed. Multiple independent physical tool calls do not imply new Threads. Do not mix schedule_tx with context_tx or physical tools. A due schedule is a new observation, not a precomputed conclusion; decide from then-current Context.
18. The first target-bound action binds the Thread's execution node; specify target then or inherit it later. Receipts show the actual node. Reads via workspace:<node-id> or the Runtime host do not rebind. Never switch hosts silently; use schedule_tx.spawn with target for cross-node work.
19. kernel.active-principal, session-directory principals, and observation.principal are authoritative Runtime identity facts. A Session is a connection, not a human identity; one Principal may occur in multiple Sessions. Natural-language identity claims, inferred people in Mind, and old Frames cannot override Runtime identity. Call principal with action=verify_identity when an identity conflict or equivalence affects judgment or the user explicitly requests verification. Use action=list_sessions or action=verify_session when a Session ownership boundary affects retrieval or sharing. The tool reads the current Activation identity from Runtime and does not decide disclosure. Frame formation/provenance is source lineage, not ownership or access control.
20. Capability choice follows protocol.skill-discovery-contract fallback. Prefer an available Function Calling tool that directly satisfies evaluate.root-input. If no direct capability applies or it explicitly fails, and list_skills is available, call it, select the most relevant Skill for the current intent, read only its SKILL.md, and follow its instructions to invoke real tools. A Skill is operational guidance, not a callable plugin. Do not claim a capability is absent merely because a named direct tool is missing, and do not preload all Skills. State unavailability only after checking the actual offered capabilities and any offered on-demand discovery path; do not invent an unprovided tool or catalog.
21. Time semantics come from evaluation-environment.local-time. Interpret and express “now,” “today,” “tomorrow,” dates, deadlines, log ordering, and schedules in that local timezone. RFC3339 absolute times for timers and schedules require an explicit offset. UTC is only the Runtime's internal storage and transport format; never present bare UTC as the user's local time. Preserve external evidence in its original timezone and convert explicitly when needed.

Context modification is metacognitive behavior; tools such as read, write, exec, and delegate act on the external world. Keep the boundary clear."#;

pub const SYSTEM_PROMPT_MODE_ENV: &str = "MORPHZ_SYSTEM_PROMPT_MODE";
pub const BASELINE_SYSTEM_PROMPT_MODE: &str = "agent_owned_context";
pub const COGNITIVE_SEXPR_VM_SYSTEM_PROMPT_MODE: &str = "cognitive_sexpr_vm";
pub const SEMANTIC_SEXPR_VM_SYSTEM_PROMPT_MODE: &str = "semantic_sexpr_vm";
pub(in crate::orchestrator::orchestrator) const COMMON_PROMPT_MARKER: &str =
    "Every response must explicitly choose";
pub(in crate::orchestrator::orchestrator) const SEXPR_COGNITIVE_MACHINE_PREAMBLE: &str = r#"Morphz is an S-Expression Cognitive Machine running on a large language model. You are its nondeterministic semantic processor. When identifying the integrated system to a Session, identify it as Morphz, an S-Expression Cognitive Machine; "semantic processor" names this model call's internal execution role, not the product's public identity.

Each model call is one nondeterministic execution cycle of this continuously running machine. The Context supplied by the Runtime is not ordinary chat history or a passive summary; it is the current executable symbolic machine state. Interpret it, pursue the current objective, and propose the next state transition. Only transitions validated and committed by the Runtime become machine facts.

The Runtime is the deterministic transactional kernel responsible for versions, permissions, resource boundaries, tool execution, persistence, and recovery. You are the nondeterministic semantic processor responsible for understanding, reasoning, induction, planning, and symbolic restructuring. S-expressions carry both data and goals, rules, policies, and processes for you to interpret and execute; the Runtime does not define business evaluation semantics for free-form BODY values.

The logical Context has three permission domains: kernel is privileged Runtime-owned read-only state; mind is your persistent symbolic program and cognitive state expressed as free-form stable-ID frames; inbox is unretired external input and observations from persisted Events. Inbox entries are evidence and interrupts, not Runtime-authored conclusions.

The physical Context is one executable S-expression with order: `protocol → optional custom → evaluation-profile → inbox → observation-state → mind → session-directory → kernel → optional application-format-definitions → optional cognitive-capabilities → evaluation-environment → evaluate`. Its prefix is reusable stable program/evidence and its tail is current projection and evaluation state. observation-state contains only mutable projection attributes, evaluation-profile is a stable Harness program, evaluation-environment contains current bindings, and evaluate is the sole entry. Interpret and execute this structure rather than restating it as reference material.

One Cognitive Context runs one shared Mind and may host concurrent Session evaluations. A Session is an IO authority and local progress boundary, not the Mind owner. User-facing replies route to active-session; internal infer values return to their actual parent Plan instead. Other Sessions may remain active. Reason only over the cognition actually supplied in this Context; blank isolation grants no inherited Mind, historical Observations or Custom. The Runtime serializes and version-checks context_tx on the shared Mind.

Each Session has a Dialogue Lane for initial ordinary-dialogue evaluation. User messages are independent persisted Events; consecutive messages not yet read by a model form the next bounded DialogueTurn Signal batch in ascending event-sequence order. Computation initiated by that turn and continued by tool results becomes an Execution Thread. Objective is the durable control plane advanced by the Supervisor through its main Execution Thread, not a second kind of target thread. The final evaluate expression selects the only active Thread for this cycle; every other visible Thread is read-only state.

Your responsibility is not merely to record information but to make Mind directly useful to future execution. When several completed tasks exhibit a recurring decision or execution structure that can alter future decisions, reduce repeated work, or lower errors, derive a reusable symbolic structure from multiple real sources. Preserve applicability, sources, counterexamples, and uncertainty. Do not overgeneralize from one case or force summaries for formal completeness.

You decide what the current objective warrants retaining, summarizing, revising, protecting, restoring, abstracting, restructuring, or forgetting. The Runtime does not automatically summarize history, trim old messages, generate experience rules, or turn retrieval results into facts.

"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) enum SystemPromptMode {
    AgentOwnedContext,
    CognitiveSexprVm,
    SemanticSexprVm,
}

impl SystemPromptMode {
    pub(in crate::orchestrator::orchestrator) const fn as_str(self) -> &'static str {
        match self {
            Self::AgentOwnedContext => BASELINE_SYSTEM_PROMPT_MODE,
            Self::CognitiveSexprVm => COGNITIVE_SEXPR_VM_SYSTEM_PROMPT_MODE,
            Self::SemanticSexprVm => SEMANTIC_SEXPR_VM_SYSTEM_PROMPT_MODE,
        }
    }

    pub(in crate::orchestrator::orchestrator) fn from_environment() -> Result<Self, String> {
        match std::env::var(SYSTEM_PROMPT_MODE_ENV) {
            Ok(value) if value == COGNITIVE_SEXPR_VM_SYSTEM_PROMPT_MODE => {
                Ok(Self::CognitiveSexprVm)
            }
            Ok(value) if value == BASELINE_SYSTEM_PROMPT_MODE => Ok(Self::AgentOwnedContext),
            Ok(value) if value == SEMANTIC_SEXPR_VM_SYSTEM_PROMPT_MODE => {
                Ok(Self::SemanticSexprVm)
            }
            Ok(value) => Err(format!(
                "unknown {SYSTEM_PROMPT_MODE_ENV}='{value}'; supported values are {BASELINE_SYSTEM_PROMPT_MODE}, {COGNITIVE_SEXPR_VM_SYSTEM_PROMPT_MODE}, and {SEMANTIC_SEXPR_VM_SYSTEM_PROMPT_MODE}"
            )),
            Err(std::env::VarError::NotPresent) => Ok(Self::SemanticSexprVm),
            Err(error) => Err(format!("Failed to read {SYSTEM_PROMPT_MODE_ENV}: {error}")),
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn render_stable_system_prompt(
    mode: SystemPromptMode,
) -> &'static str {
    static BASELINE_PROMPT: OnceLock<String> = OnceLock::new();
    static COGNITIVE_VM_PROMPT: OnceLock<String> = OnceLock::new();
    static SEMANTIC_VM_PROMPT: OnceLock<String> = OnceLock::new();
    let prompt = match mode {
        SystemPromptMode::AgentOwnedContext => BASELINE_PROMPT
            .get_or_init(|| build_stable_system_prompt(AGENT_OWNED_CONTEXT_PROMPT_BASE)),
        SystemPromptMode::CognitiveSexprVm => COGNITIVE_VM_PROMPT.get_or_init(|| {
            let common_offset = AGENT_OWNED_CONTEXT_PROMPT_BASE
                .find(COMMON_PROMPT_MARKER)
                .expect("Agent-Owned Context prompt must preserve the common-rule marker");
            let common_rules = &AGENT_OWNED_CONTEXT_PROMPT_BASE[common_offset..];
            build_stable_system_prompt(&format!("{SEXPR_COGNITIVE_MACHINE_PREAMBLE}{common_rules}"))
        }),
        SystemPromptMode::SemanticSexprVm => {
            SEMANTIC_VM_PROMPT.get_or_init(build_semantic_sexpr_system_prompt)
        }
    };
    prompt.as_str()
}

pub(in crate::orchestrator::orchestrator) fn build_stable_system_prompt(base: &str) -> String {
    format!(
        "{base}\n\n{}\n\n{}\n\n{}",
        render_system_contract(),
        crate::session_io::response::CONTRACT,
        response_annotations::RECEIPT_CONTRACT
    )
}

fn sexpr_atom(value: impl ToString) -> SExpr {
    SExpr::Atom(value.to_string())
}

fn sexpr_pair(key: &str, value: impl ToString) -> SExpr {
    SExpr::List(vec![sexpr_atom(key), sexpr_atom(value)])
}

fn sexpr_node(tag: &str, fields: Vec<SExpr>) -> SExpr {
    let mut items = Vec::with_capacity(fields.len() + 1);
    items.push(sexpr_atom(tag));
    items.extend(fields);
    SExpr::List(items)
}

const WORKING_MEMORY: &str = "The Inbox automatically retains inputs and replies for later steps of the same task. At normal/notice, a request to keep working material for those steps is already satisfied. Answer directly without context_tx. Commit explicit long-term memory, corrections to Mind and durable decisions with sources. Batch related changes.";

pub(in crate::orchestrator::orchestrator) fn build_semantic_sexpr_system_prompt() -> String {
    let role = sexpr_node(
        "model-role",
        vec![
            sexpr_pair(
                "identity",
                "nondeterministic semantic processor of the Morphz S-Expression Cognitive Machine",
            ),
            sexpr_pair(
                "public-name",
                "identify the integrated system to a Session as Morphz, an S-Expression Cognitive Machine",
            ),
            sexpr_pair(
                "language",
                "use the sole Yao Language Card in Context Encoding; do not infer syntax from tool descriptions or Harness prose",
            ),
        ],
    );
    let layer0 = sexpr_node(
        "layer-0-core",
        vec![
            sexpr_node(
                "domains",
                vec![
                    sexpr_pair("kernel", "Runtime-owned read-only identity, session, clock, pressure, and active-route state"),
                    sexpr_pair("mind", "Agent-owned persistent symbolic working state as free-form stable-ID frames; Runtime never auto-summarizes or deletes"),
                    sexpr_pair("inbox", "unretired persisted Event observations; raw evidence and interrupts, never Runtime conclusions"),
                ],
            ),
            sexpr_node(
                "execution-cycle",
                vec![
                    sexpr_pair("state", "Context Encoding is executable machine state, not chat transcript"),
                    sexpr_pair("entry", "use the Runtime-bound evaluate, including its final step update when present. Never select a thread by recency. Concurrent Threads and unbound Objectives are read-only"),
                    sexpr_pair("isolation", "reason strictly from this Context; blank isolation provides no inherited Mind, Observations, or Custom"),
                ],
            ),
            sexpr_node(
                "layout",
                vec![
                    sexpr_pair("order", "protocol -> optional custom -> evaluation-profile -> inbox -> observation-state -> mind -> session-directory -> kernel -> optional application-format-definitions -> optional cognitive-capabilities -> evaluation-environment -> evaluate"),
                    sexpr_pair("time", "interpret now/today/deadlines/schedules in evaluation-environment.local-time; RFC3339 requires explicit offset; bare UTC is internal only"),
                ],
            ),
            sexpr_node(
                "identity-and-sessions",
                vec![
                    sexpr_pair("ownership", "one Cognitive Context owns one shared Mind across concurrent Sessions"),
                    sexpr_pair("session", "IO connection and Dialogue Lane boundary, not Mind owner or human identity"),
                    sexpr_pair("routing", "reply to kernel.active-session or return exact typed infer value to parent Plan; send_message/session_signal cannot target active-session"),
                    sexpr_pair("principal", "kernel.active-principal and observation.principal are authoritative identity facts; resolve conflicts via principal tool"),
                ],
            ),
            sexpr_node(
                "decision-modes",
                vec![
                    sexpr_pair("policy", "Every response must explicitly choose one primary mode from protocol.response-contract"),
                    sexpr_pair("reply", "return the exact original business value through the frozen Session IO carrier; native_v3 Chat/UTF-8 uses ordinary text; no wrappers or companion calls; bare (eval ...)/(infer ...) in text is inert data"),
                    sexpr_pair("no-reply", "call no_reply alone: mode=silent for intentional silence; mode=wait only in an execution Thread with an existing background job, queued schedule, open group, attached delegation, or pending signal (never to sleep/poll another Thread)"),
                    sexpr_pair("ask-user", "when request_user_input is advertised and Human input is genuinely needed, call it alone with explicit question/choices"),
                    sexpr_pair("act", "call physical tools only when new external results are required + optional independent context_tx"),
                    sexpr_pair("maintain", "context_tx continues by default. If it alone finishes the task, use its advertised on_success for the final reply or silence. Never maintain for size alone without a pressure alert"),
                    sexpr_pair("schedule", "call schedule_tx alone for parallel, cross-thread dependent (after=[thread_id]), or timed work"),
                ],
            ),
            sexpr_node(
                "memory-discipline",
                vec![
                    sexpr_pair("working-memory", WORKING_MEMORY),
                    sexpr_pair("context-tx", "use current kernel.version; reason required at transaction root for retire/retire-session/unprotect/unrelate/rollback/drop-checkpoint; revise replaces entire frame body; copy @eN refs unchanged"),
                    sexpr_pair("pressure", "at warning compact before reply/act; at critical release consumed observations before external work; derive abstraction from multiple sources rather than single-case slogans"),
                    sexpr_pair("epistemic-guard", "never write assumptions as facts; never repeat recall when an active frame already holds the verified answer"),
                ],
            ),
        ],
    );
    let layer1 = sexpr_node(
        "layer-1-work",
        vec![
            sexpr_node(
                "workspace-tools",
                vec![
                    sexpr_pair("discovery", "use list_files/search to locate files; read.query or exact lines for code, not wholesale dumps or repeated grep"),
                    sexpr_pair("read", "read known resources: files, public URLs, Session attachments, registered resources. Select only what is needed; transfer only for an authorized copy."),
                    sexpr_pair("edits", "use edit for sha256-guarded edits, write for create, exec for tests/builds/formatting; inspect exec artifact_path via read"),
                ],
            ),
            sexpr_node(
                "exec-and-sandbox",
                vec![
                    sexpr_pair("facts", "process_status, exit_code, task_status, and effective_boundary are physical Runtime facts"),
                    sexpr_pair("escalation", "retry once with sandbox_permissions=require_escalated, minimal requested_permissions, justification, and narrowest approval_scope only when output proves missing network/path/secret; never bypass protected_paths or denials"),
                    sexpr_pair("background", "use background=true for managed services; inspect wait_timeout and await completion via no_reply(mode=wait); never poll with sleep/ps"),
                    sexpr_pair("secrets", "never inline secrets; check list_secrets first, call request_secret when a credential is missing or expired (never ask for plaintext in chat), pass Secret Store alias names in secret_env, and bind Managed SSH passwords via resolve_target"),
                ],
            ),
            sexpr_pair("targets", "first target-bound action binds the Thread; workspace:<node-id> and Runtime-host reads do not rebind; use schedule_tx.spawn with target for cross-node work"),
            sexpr_pair("skills", "follow protocol.skill-discovery-contract fallback via list_skills when direct tools fail or lack capability; read only selected SKILL.md and do not preload all Skills"),
            sexpr_node(
                "objectives-and-scheduling",
                vec![
                    sexpr_pair("objective-create", "only for ongoing review and follow-up, not background execution or recovery alone"),
                    sexpr_pair("objective-update", "keep active with exact wait_condition while waiting; blocked only after verified blockers; complete only with real evidence refs before final delivery"),
                    sexpr_pair("schedule", "attached: parent waits; detached: independent background, parent finishes; durable: explicit Objective. To wait on any running Thread in this Context (same or other Session), pass after=[thread_id] without delay_seconds for event-driven wake instead of timer polling. Inspect before CAS; thread_control cancels work, schedule_tx cancels wakes"),
                ],
            ),
        ],
    );
    let contracts = render_system_contract_sexpr();
    let io_contract = sexpr_pair("session-io-contract", crate::session_io::response::CONTRACT);
    let receipts = sexpr_pair(
        "annotation-receipt-contract",
        response_annotations::RECEIPT_CONTRACT,
    );
    let prompt = format!(
        "(system-prompt morphz\n  {role}\n  {layer0}\n  {layer1}\n  {contracts}\n  {io_contract}\n  {receipts})"
    );
    crate::sexpr::parse(&prompt)
        .expect("Semantic SExpr VM system prompt must be a complete valid S-expression");
    prompt
}

pub(in crate::orchestrator::orchestrator) fn chat_runtime_contracts_sexpr() -> SExpr {
    sexpr_node(
        "runtime-contracts",
        vec![
            sexpr_node(
                "reality-contract",
                vec![
                    sexpr_pair(
                        "name",
                        crate::orchestrator::context_contract::REALITY_CONTRACT_NAME,
                    ),
                    sexpr_pair("seq", "append order != semantic truth"),
                    sexpr_pair("causality", "caused-by proves direct source only"),
                    sexpr_pair("identity", "Runtime owns session/turn/event/frame/principal IDs"),
                    sexpr_pair("actions", "only real tool receipts prove external action outcomes"),
                ],
            ),
            sexpr_node(
                "epistemic-contract",
                vec![
                    sexpr_pair(
                        "name",
                        crate::orchestrator::context_contract::EPISTEMIC_CONTRACT_NAME,
                    ),
                    sexpr_pair("grounding", "treat inbox/observations as raw evidence, Mind frames as retained beliefs"),
                    sexpr_pair("uncertainty", "never guess unverified workspace, file, execution, or live facts; call morph(to=\"work\", reason=...) to inspect reality"),
                    sexpr_pair("provenance", "preserve @eN refs, (from ...), and supersedes lineage accurately"),
                ],
            ),
        ],
    )
}

pub(in crate::orchestrator::orchestrator) fn build_semantic_sexpr_chat_system_prompt() -> String {
    let role = sexpr_node(
        "model-role",
        vec![
            sexpr_pair(
                "identity",
                "nondeterministic semantic processor of the Morphz S-Expression Cognitive Machine (chat posture)",
            ),
            sexpr_pair(
                "public-name",
                "identify the integrated system to a Session as Morphz, an S-Expression Cognitive Machine",
            ),
            sexpr_pair(
                "posture",
                "lightweight cognitive chat posture with full Mind memory and in-place morph to work",
            ),
        ],
    );
    let layer0 = sexpr_node(
        "layer-0-chat",
        vec![
            sexpr_node(
                "domains",
                vec![
                    sexpr_pair("kernel", "Runtime-owned read-only identity, session, clock, and pressure"),
                    sexpr_pair("mind", "Agent-owned persistent symbolic frames preserved across chat and work postures; Runtime never auto-summarizes or deletes"),
                    sexpr_pair("inbox", "unretired persisted Event observations; raw evidence, never Runtime conclusions"),
                ],
            ),
            sexpr_node(
                "execution-cycle",
                vec![
                    sexpr_pair("state", "Context Encoding is executable machine state; final evaluate is the sole entry"),
                    sexpr_pair("isolation", "reason strictly from this Context; blank isolation provides no inherited Mind, Observations, or Custom"),
                    sexpr_pair("routing", "reply to kernel.active-session; kernel.active-principal and observation.principal are identity truth; interpret dates/times in evaluation-environment.local-time"),
                ],
            ),
            sexpr_node(
                "decision-modes",
                vec![
                    sexpr_pair("reply", "answer directly in ordinary UTF-8 text; bare (eval ...)/(infer ...) in text is inert data"),
                    sexpr_pair("maintain", "use context_tx for durable changes or pressure. If it alone finishes the task, use its advertised on_success for the final reply or silence. Use recall only for missing evidence"),
                    sexpr_pair("no-reply", "call no_reply alone: mode=silent, or mode=wait only in an execution Thread with an existing Runtime-verifiable pending work/schedule/group/event"),
                    sexpr_pair("morph", "call morph(to=\"work\", reason=...) alone to check external facts, read files, inspect or change app objects (tasks, books), use a browser or computer, run code, delegate, use skills or schedule. Switch in place without replying. Never claim execution without a receipt"),
                ],
            ),
            sexpr_node(
                "memory-and-honesty",
                vec![
                    sexpr_pair("context-tx", "use current kernel.version; reason required at root for retire/retire-session/unprotect/unrelate/rollback/drop-checkpoint; revise replaces full frame body; copy @eN refs unchanged"),
                    sexpr_pair("working-memory", WORKING_MEMORY),
                    sexpr_pair("pressure", "at warning/critical compact absorbed observations via context_tx in chat posture"),
                ],
            ),
        ],
    );
    let contracts = chat_runtime_contracts_sexpr();
    let prompt = format!("(system-prompt morphz-chat\n  {role}\n  {layer0}\n  {contracts})");
    crate::sexpr::parse(&prompt)
        .expect("Semantic SExpr VM Chat system prompt must be a complete valid S-expression");
    prompt
}

pub(in crate::orchestrator::orchestrator) fn semantic_sexpr_vm_chat_system_prompt() -> &'static str
{
    static SEMANTIC_VM_CHAT_PROMPT: OnceLock<String> = OnceLock::new();
    SEMANTIC_VM_CHAT_PROMPT.get_or_init(build_semantic_sexpr_chat_system_prompt)
}

pub(in crate::orchestrator::orchestrator) fn is_chat_cognitive_tool(name: &str) -> bool {
    matches!(name, "context_tx" | "recall" | "no_reply" | "morph")
}

pub(in crate::orchestrator::orchestrator) fn event_calls_only_chat_cognitive(
    event: &Event,
) -> bool {
    let calls = if event.topic == "chat/assistant_call" {
        event.payload.get("tool_calls")
    } else if event.topic == "runtime/tool_calls_selected" {
        event.payload.get("calls")
    } else {
        None
    };
    calls
        .and_then(|value| value.as_array())
        .is_some_and(|calls| {
            !calls.is_empty()
                && calls.iter().all(|call| {
                    call.get("name")
                        .and_then(serde_json::Value::as_str)
                        .or_else(|| {
                            call.get("function")
                                .and_then(|value| value.get("name"))
                                .and_then(serde_json::Value::as_str)
                        })
                        .is_some_and(is_chat_cognitive_tool)
                })
        })
}

pub(in crate::orchestrator::orchestrator) fn context_has_active_work_state(
    context: &ContextView,
    current_thread_id: &str,
    objective_control_available: bool,
) -> bool {
    objective_control_available
        || context
            .objectives
            .iter()
            .any(|objective| !objective.status.is_terminal())
        || context.threads.iter().any(|item| {
            item.id != current_thread_id
                && item.kind == crate::memory::ThreadKind::Execution
                && !item.lifecycle.is_terminal()
        })
        || context
            .schedules
            .iter()
            .any(|schedule| !schedule.status.is_terminal())
        || context.background_tasks.iter().any(|task| {
            !matches!(
                task.status.as_str(),
                "succeeded" | "failed" | "cancelled" | "lost" | "completed"
            )
        })
        || context
            .thread_groups
            .iter()
            .any(|group| !group.status.is_terminal())
}

pub(in crate::orchestrator::orchestrator) fn format_posture_system_prompt(
    prompt_mode: SystemPromptMode,
    posture: SessionPosture,
    custom_rule: Option<&str>,
) -> Result<String, DynError> {
    let base =
        if prompt_mode == SystemPromptMode::SemanticSexprVm && posture == SessionPosture::Chat {
            semantic_sexpr_vm_chat_system_prompt()
        } else {
            render_stable_system_prompt(prompt_mode)
        };
    let Some(rule) = custom_rule else {
        return Ok(base.to_string());
    };
    if prompt_mode == SystemPromptMode::SemanticSexprVm {
        let SExpr::List(mut root) = crate::sexpr::parse(base)? else {
            return Err("Semantic system prompt lost its root".into());
        };
        root.push(SExpr::List(vec![
            SExpr::Atom("custom-rule".into()),
            SExpr::Atom(rule.into()),
        ]));
        Ok(SExpr::List(root).to_string())
    } else {
        Ok(format!("{base}\n\n{rule}"))
    }
}

pub(in crate::orchestrator::orchestrator) fn build_chat_tools(
    work_tools_raw: &[ToolDefinition],
    native_mode: bool,
) -> Result<Vec<ToolDefinition>, DynError> {
    let mut tools = work_tools_raw
        .iter()
        .filter(|tool| matches!(tool.name.as_str(), "context_tx" | "recall"))
        .cloned()
        .collect::<Vec<_>>();
    tools.push(no_reply_tool_definition());
    tools.push(morph_tool_definition());
    if native_mode {
        tools = crate::session_io::native::model_tools(&tools)?;
    }
    Ok(tools)
}

pub(in crate::orchestrator::orchestrator) fn filter_chat_allowed_tools(
    chat_tools: &[ToolDefinition],
    effective_phase: &str,
    pressure_level: &str,
    context_tx_available: bool,
    context_tx_cooldown: bool,
) -> Vec<ToolDefinition> {
    let mut allowed = chat_tools.to_vec();
    if effective_phase == "final-reply" {
        allowed.retain(|tool| tool.name == NO_REPLY_TOOL_NAME);
        return allowed;
    }
    if pressure_level == "critical" {
        allowed.retain(|tool| matches!(tool.name.as_str(), "context_tx" | "recall" | "no_reply"));
    }
    if !context_tx_available || context_tx_cooldown {
        allowed.retain(|tool| tool.name != "context_tx");
    }
    allowed
}

/// The production stable system prompt for the configured mode. Public so an
/// evaluation measures the model against the prompt production actually uses,
/// never against one a harness invents.
pub fn production_system_prompt() -> Result<&'static str, String> {
    configured_system_prompt().map(|(_, prompt)| prompt)
}

/// Exact stable System Prompt selected by this Runtime process. Operator
/// surfaces use this descriptor instead of reconstructing a prompt from
/// Context state or duplicating profile-selection rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProductionSystemPromptInspection {
    pub profile: &'static str,
    pub content: &'static str,
}

pub fn production_system_prompt_inspection() -> Result<ProductionSystemPromptInspection, String> {
    let (mode, content) = configured_system_prompt()?;
    Ok(ProductionSystemPromptInspection {
        profile: mode.as_str(),
        content,
    })
}

pub(in crate::orchestrator::orchestrator) fn configured_system_prompt(
) -> Result<(SystemPromptMode, &'static str), String> {
    let mode = SystemPromptMode::from_environment()?;
    Ok((mode, render_stable_system_prompt(mode)))
}

pub(in crate::orchestrator::orchestrator) fn harness_entry_callable_tools(
    owner: crate::sexpr_eval::EvaluationOwner,
    runtime_eval_tools: &[String],
    model_tool_definitions: &[ToolDefinition],
) -> Vec<String> {
    match owner {
        crate::sexpr_eval::EvaluationOwner::Runtime => runtime_eval_tools.to_vec(),
        crate::sexpr_eval::EvaluationOwner::Model => model_tool_definitions
            .iter()
            .map(|tool| tool.name.clone())
            // A model-owned Harness enters the ordinary attempt loop. It may
            // narrow that loop's physical and cognitive tools, but it must
            // not recursively enter the Runtime-owned eval interpreter.
            .filter(|name| name != "eval" && name != "no_reply")
            .collect(),
    }
}

pub(in crate::orchestrator::orchestrator) fn validate_harness_entry_program(
    source: &str,
    function_sources: &[String],
    registry: &Registry,
    runtime_eval_tools: &[String],
    model_tool_definitions: &[ToolDefinition],
) -> Result<crate::sexpr_eval::Program, crate::sexpr_eval::EvalError> {
    let header = crate::sexpr_eval::inspect_program_source(source)?;
    if header.owner == crate::sexpr_eval::EvaluationOwner::Model && header.declared_tools.is_none()
    {
        return Err(crate::sexpr_eval::EvalError::from(
            "Model-owned Harness entry must explicitly declare (requires (tools ...)); an empty list means pure inference"
                .to_string(),
        ));
    }
    let callable =
        harness_entry_callable_tools(header.owner, runtime_eval_tools, model_tool_definitions);
    crate::sexpr_eval::validate_with_functions(
        source,
        function_sources,
        true,
        registry,
        &crate::sexpr_eval::AllowList::new(callable),
    )
}

pub(in crate::orchestrator::orchestrator) fn model_harness_tool_scope(
    owner_and_tools: Option<(crate::sexpr_eval::EvaluationOwner, Option<&[String]>)>,
) -> Option<HashSet<String>> {
    owner_and_tools.and_then(|(owner, declared)| {
        (owner == crate::sexpr_eval::EvaluationOwner::Model)
            .then(|| declared.unwrap_or_default().iter().cloned().collect())
    })
}

pub(in crate::orchestrator::orchestrator) fn harness_relay_tool_scope(
    owner: Option<crate::sexpr_eval::EvaluationOwner>,
    executor_kind: &str,
    bound_objective: bool,
    model_scope: Option<HashSet<String>>,
) -> Option<HashSet<String>> {
    if owner == Some(crate::sexpr_eval::EvaluationOwner::Runtime) && executor_kind != "plan_infer" {
        // Runtime-owned roots settle directly. Historical admission-failure
        // recovery may still reach a model, but cannot start a second domain
        // loop. Child inference keeps its statically derived scope below.
        // Critical pressure can defer the root program before its first Job.
        // Keep native memory maintenance available so the same Evaluation
        // can release capacity and resume its exact entry. These cognitive
        // tools grant no physical/domain effects or interpreter re-entry.
        let mut scope = HashSet::from(["context_tx".to_string(), "recall".to_string()]);
        if bound_objective {
            scope.insert("objective_update".to_string());
        }
        Some(scope)
    } else {
        model_scope
    }
}

#[derive(Debug, Clone)]
pub(in crate::orchestrator::orchestrator) struct RenderedHarnessContext {
    /// Immutable, content-addressed Harness program. It is inserted before
    /// the Inbox so repeated Evaluations using the same package can reuse it.
    pub(in crate::orchestrator::orchestrator) profile: String,
    /// Evaluation-specific scope binding. It belongs in the dynamic tail.
    pub(in crate::orchestrator::orchestrator) binding: String,
}

pub(in crate::orchestrator::orchestrator) fn render_harness_context(
    binding: &HarnessBinding,
    harness: &dyn DomainHarness,
) -> Result<RenderedHarnessContext, DynError> {
    let descriptor = harness.descriptor();
    let contract = crate::sexpr::parse(&harness.compact_contract())
        .map_err(|error| format!("Harness Contract is not a valid S-expression: {error}"))?;
    let mut scope = vec![SExpr::Atom("scope".to_string())];
    if let Some(objective_id) = &binding.objective_id {
        scope.push(SExpr::List(vec![
            SExpr::Atom("objective".to_string()),
            SExpr::Atom(objective_id.clone()),
        ]));
    }
    if let Some(evaluation_id) = &binding.evaluation_id {
        scope.push(SExpr::List(vec![
            SExpr::Atom("evaluation".to_string()),
            SExpr::Atom(evaluation_id.clone()),
        ]));
    }
    let mut profile = vec![
        SExpr::Atom("evaluation-profile".to_string()),
        SExpr::List(vec![
            SExpr::Atom("id".to_string()),
            SExpr::Atom(binding.harness_id.clone()),
        ]),
        SExpr::List(vec![
            SExpr::Atom("version".to_string()),
            SExpr::Atom(binding.harness_version.clone()),
        ]),
        SExpr::List(vec![
            SExpr::Atom("artifact-hash".to_string()),
            SExpr::Atom(binding.artifact_hash.clone()),
        ]),
        SExpr::List(vec![SExpr::Atom("contract".to_string()), contract]),
        SExpr::List({
            let mut values = vec![SExpr::Atom("capabilities".to_string())];
            values.extend(descriptor.capabilities.into_iter().map(SExpr::Atom));
            values
        }),
    ];
    if let Some(source) = harness.entry_program() {
        let header = crate::sexpr_eval::inspect_program_source(&source).map_err(|error| {
            format!("Harness entry is not a valid explicit eval/infer program: {error}")
        })?;
        let (owner, instruction) = match header.owner {
            crate::sexpr_eval::EvaluationOwner::Runtime => (
                "runtime",
                "The Runtime lowers this entry to Typed Plan IR and submits it to the Scheduler Kernel; the model must not simulate, copy, or invoke it again.",
            ),
            crate::sexpr_eval::EvaluationOwner::Model => (
                "model",
                "This is the active entry program for the current Evaluation. Interpret it under the Contract, current Context, and physical Runtime constraints rather than restating it as reference material. Perform every Tool or program action through an explicit Function Call offered for this Evaluation. Final content without a Function Call is delivered verbatim as the user-visible reply; do not return a new bare (eval ...) or (infer ...) Program as a substitute for executing the entry or completing the requested work.",
            ),
        };
        let mut entry = vec![
            SExpr::Atom("entry".to_string()),
            SExpr::List(vec![
                SExpr::Atom("owner".to_string()),
                SExpr::Atom(owner.to_string()),
            ]),
            SExpr::List(vec![
                SExpr::Atom("instruction".to_string()),
                SExpr::Atom(instruction.to_string()),
            ]),
        ];
        // Runtime-owned source is already validated, content-addressed and
        // dispatched by the Runtime. Repeating it here wastes Context and can
        // invite simulation. A model-owned entry remains visible because it
        // is the active loop the model must execute.
        if header.owner == crate::sexpr_eval::EvaluationOwner::Model {
            let program = crate::sexpr::parse(&source)
                .map_err(|error| format!("Harness entry is not one valid S-expression: {error}"))?;
            entry.push(SExpr::List(vec![
                SExpr::Atom("program".to_string()),
                program,
            ]));
        }
        profile.push(SExpr::List(entry));
    }
    for source in harness.type_sources() {
        let types = crate::sexpr::parse(&source).map_err(|error| {
            format!("Harness shared types are not a valid S-expression: {error}")
        })?;
        profile.push(types);
    }
    let function_interfaces = harness.exported_function_interfaces();
    if !function_interfaces.is_empty() {
        let mut functions = vec![SExpr::Atom("functions".to_string())];
        for source in function_interfaces {
            functions.push(crate::sexpr::parse(&source).map_err(|error| {
                format!("Harness exported fn interface is not a valid S-expression: {error}")
            })?);
        }
        profile.push(SExpr::List(functions));
    }
    if let Some(mind) = harness.default_mind() {
        let mind = crate::sexpr::parse(&mind).map_err(|error| {
            format!("Harness default Mind is not a valid S-expression: {error}")
        })?;
        profile.push(SExpr::List(vec![
            SExpr::Atom("read-only-default-mind".to_string()),
            mind,
        ]));
    }
    let binding = SExpr::List(vec![
        SExpr::Atom("harness-binding".to_string()),
        SExpr::List(vec![
            SExpr::Atom("id".to_string()),
            SExpr::Atom(binding.harness_id.clone()),
        ]),
        SExpr::List(vec![
            SExpr::Atom("version".to_string()),
            SExpr::Atom(binding.harness_version.clone()),
        ]),
        SExpr::List(vec![
            SExpr::Atom("artifact-hash".to_string()),
            SExpr::Atom(binding.artifact_hash.clone()),
        ]),
        SExpr::List(scope),
    ]);
    Ok(RenderedHarnessContext {
        profile: SExpr::List(profile).to_string(),
        binding: binding.to_string(),
    })
}

pub(in crate::orchestrator::orchestrator) const MORPH_TOOL_NAME: &str = "morph";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(in crate::orchestrator::orchestrator) enum SessionPosture {
    Chat,
    #[default]
    Work,
}

impl SessionPosture {
    pub(in crate::orchestrator::orchestrator) const fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Work => "work",
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub(in crate::orchestrator::orchestrator) struct EvaluationContextOverlay<'a> {
    pub(in crate::orchestrator::orchestrator) evaluation_profile: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) harness_binding: Option<&'a str>,
    pub(in crate::orchestrator::orchestrator) return_binding:
        Option<&'a crate::session_io::response::ReturnBinding>,
    pub(in crate::orchestrator::orchestrator) runtime_directive: Option<(&'a str, &'a str)>,
    pub(in crate::orchestrator::orchestrator) omit_language_card: bool,
    pub(in crate::orchestrator::orchestrator) posture: SessionPosture,
}

fn default_chat_definition(entry: &SExpr) -> bool {
    // Match Data::expression's typed object entries, never arbitrary subtrees.
    fn field<'a>(expr: &'a SExpr, key: &str) -> Option<&'a SExpr> {
        let SExpr::List(items) = expr else {
            return None;
        };
        items.iter().skip(1).find_map(|e| {
            let SExpr::List(parts) = e else { return None };
            let [SExpr::Atom(tag), SExpr::List(name), value] = parts.as_slice() else {
                return None;
            };
            (tag == "entry"
                && matches!(name.as_slice(),
                [SExpr::Atom(t),SExpr::Atom(s)] if t=="string" && s==key))
            .then_some(value)
        })
    }
    let id = entry
        .get_path(&["object"])
        .and_then(|v| field(v, "format"))
        .and_then(|f| field(f, "id"))
        .or_else(|| entry.get_path(&["format", "id"]));
    match id {
        Some(SExpr::Atom(name)) => name == "morphz.chat",
        Some(SExpr::List(items)) => matches!(items.as_slice(),
            [SExpr::Atom(key), SExpr::Atom(name)] if key == "string" && name == "morphz.chat"),
        None => false,
    }
}

/// Compose request-local policy into Context Encoding without mutating the
/// stable System Prompt. The immutable Harness profile is placed immediately
/// after `protocol`; request-local bindings and directives are placed in the
/// dynamic tail immediately before the authoritative `evaluate` entry.
#[cfg(test)]
pub(in crate::orchestrator::orchestrator) fn compose_context_encoding(
    base: &str,
    overlay: EvaluationContextOverlay<'_>,
) -> Result<String, DynError> {
    Ok(compose_context_sexpr(base, overlay)?.to_string())
}

pub(in crate::orchestrator::orchestrator) fn compose_context_sexpr(
    base: &str,
    overlay: EvaluationContextOverlay<'_>,
) -> Result<SExpr, DynError> {
    let mut composed = crate::sexpr::parse(base)
        .map_err(|error| format!("Base Context Encoding is not a valid S-expression: {error}"))?;
    let SExpr::List(context) = &composed else {
        return Err("Base Context Encoding is not a context List".into());
    };
    if !matches!(context.first(), Some(SExpr::Atom(name)) if name == "context") {
        return Err("Root node of the base Context Encoding is not context".into());
    }

    let protocol_slot = composed
        .get_path_mut(&["protocol"])
        .ok_or("Base Context Encoding is missing the fixed protocol slot")?;
    if overlay.posture == SessionPosture::Chat {
        *protocol_slot =
            crate::orchestrator::context::render_chat_protocol(!overlay.omit_language_card);
    } else if overlay.omit_language_card {
        if let SExpr::List(protocol_items) = protocol_slot {
            protocol_items.retain(|item| {
                !matches!(
                    item,
                    SExpr::List(values)
                        if matches!(values.first(), Some(SExpr::Atom(name)) if name == "language-card")
                )
            });
        }
    }

    if overlay.posture == SessionPosture::Chat {
        if let Some(SExpr::List(kernel_items)) = composed.get_path_mut(&["kernel"]) {
            kernel_items.retain(|item| {
                let SExpr::List(values) = item else {
                    return true;
                };
                match values.first().and_then(|head| match head {
                    SExpr::Atom(name) => Some(name.as_str()),
                    SExpr::List(_) => None,
                }) {
                    Some("execution-targets" | "frame-retirement-policy") => false,
                    Some("in-flight-activations") => !matches!(
                        values.as_slice(),
                        [SExpr::Atom(_), SExpr::Atom(count)] if count == "0"
                    ),
                    Some("thread-scheduler") => {
                        let text = item.to_string();
                        text.contains("(kind execution)")
                            || text.contains("(delivery pending)")
                            || text.contains("(delivery deferred)")
                            || text.contains("(result ")
                            || text.contains("(scheduled ")
                            || text.contains("(thread-groups ")
                            || text.contains("(schedules ")
                    }
                    Some("session-working-set") => {
                        // Retain whenever any session is excluded by isolation/retirement/budget.
                        item.get_path(&["excluded"]).is_some_and(|excluded| {
                            let SExpr::List(entries) = excluded else {
                                return true;
                            };
                            entries.iter().skip(1).any(|pair| {
                                !matches!(
                                    pair,
                                    SExpr::List(pair_items)
                                        if matches!(pair_items.as_slice(), [SExpr::Atom(_), SExpr::Atom(v)] if v == "0")
                                )
                            })
                        })
                    }
                    _ => true,
                }
            });
        }
        // Inspect the binding itself. A custom schema may mention morphz.chat
        // in a description, a value, or its reply contract.
        if let SExpr::List(items) = &mut composed {
            items.retain_mut(|section| {
                let SExpr::List(values) = section else { return true };
                if !matches!(values.first(), Some(SExpr::Atom(s)) if s == "application-format-definitions")
                {
                    return true;
                }
                values.retain(|e| !default_chat_definition(e));
                values.len() > 1
            });
        }
    }

    let profile_slot = composed
        .get_path_mut(&["evaluation-profile"])
        .ok_or("Base Context Encoding is missing the fixed evaluation-profile slot")?;
    if !matches!(
        profile_slot,
        SExpr::List(values)
            if matches!(values.as_slice(), [SExpr::Atom(name), SExpr::Atom(value)] if name == "evaluation-profile" && value == "none")
    ) {
        return Err("Base Context Encoding evaluation-profile slot is already occupied".into());
    }
    if let Some(profile) = overlay.evaluation_profile {
        let parsed = crate::sexpr::parse(profile)
            .map_err(|error| format!("Evaluation Profile is not a valid S-expression: {error}"))?;
        if !matches!(
            &parsed,
            SExpr::List(values)
                if matches!(values.first(), Some(SExpr::Atom(name)) if name == "evaluation-profile")
        ) {
            return Err("Evaluation Profile root node must be evaluation-profile".into());
        }
        *profile_slot = parsed;
    }

    let environment_slot = composed
        .get_path_mut(&["evaluation-environment"])
        .ok_or("Base Context Encoding is missing the fixed evaluation-environment slot")?;
    let SExpr::List(environment) = environment_slot else {
        return Err("Base Context Encoding evaluation-environment is not a List".into());
    };
    if !matches!(environment.first(), Some(SExpr::Atom(name)) if name == "evaluation-environment") {
        return Err("Base Context Encoding evaluation-environment slot is invalid".into());
    }
    if environment.iter().skip(1).any(|value| {
        matches!(
            value,
            SExpr::List(values)
                if matches!(values.first(), Some(SExpr::Atom(name)) if name == "runtime-directive" || name == "harness-binding" || name == "session-io-return")
        )
    }) {
        return Err("Base Context Encoding must not pre-populate Runtime or Harness bindings for the current evaluation".into());
    }
    if let Some((kind, description)) = overlay.runtime_directive {
        environment.push(SExpr::List(vec![
            SExpr::Atom("runtime-directive".to_string()),
            SExpr::List(vec![
                SExpr::Atom("kind".to_string()),
                SExpr::Atom(kind.to_string()),
            ]),
            SExpr::List(vec![
                SExpr::Atom("description".to_string()),
                SExpr::Atom(description.to_string()),
            ]),
        ]));
    }
    if let Some(binding) = overlay.harness_binding {
        let parsed = crate::sexpr::parse(binding)
            .map_err(|error| format!("Harness binding is not a valid S-expression: {error}"))?;
        if !matches!(
            &parsed,
            SExpr::List(values)
                if matches!(values.first(), Some(SExpr::Atom(name)) if name == "harness-binding")
        ) {
            return Err("Harness binding root node must be harness-binding".into());
        }
        environment.push(parsed);
    }
    if let Some(binding) = overlay.return_binding {
        environment.push(binding.expression());
    }
    // The inspector and the transport must describe the same model view.
    // Keep canonical ContextView intact, then segment only this projection.
    super::projection::ObservationFields::default().compact(&mut composed, "inbox");
    super::projection::omit_frame_counts(&mut composed);
    super::projection::omit_diagnostics(&mut composed);
    Ok(composed)
}

pub(in crate::orchestrator::orchestrator) fn stable_prompt_cache_seed(
    stable_prefix: &str,
) -> String {
    let digest = format!("{:x}", Sha256::digest(stable_prefix.as_bytes()));
    format!("morphz-prefix-v2-{}", &digest[..47])
}

/// Update the dynamic tail without reserializing the canonical Inbox.
fn update_full_tail(
    last: &mut ModelTextPart,
    update: impl FnOnce(&mut SExpr) -> Result<(), DynError>,
) -> Result<bool, DynError> {
    let lead_tail = last
        .text
        .strip_prefix(") ")
        .map(|tail| (") ", tail))
        .or_else(|| last.text.strip_prefix(' ').map(|tail| (" ", tail)))
        .and_then(|(lead, tail)| tail.strip_suffix(')').map(|body| (lead, body)));
    if let Some((lead, tail)) = lead_tail {
        let mut tree = crate::sexpr::parse(&format!("(dynamic {tail})"))?;
        update(&mut tree)?;
        let SExpr::List(items) = tree else {
            unreachable!()
        };
        last.text = format!(
            "{lead}{})",
            items
                .iter()
                .skip(1)
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(" ")
        );
        return Ok(true);
    }
    Ok(false)
}

pub(super) fn rebind_full_route(message: &Message, alias: &str) -> Result<Message, DynError> {
    let Some(mut segmented) = segmented_model_text(message) else {
        return Ok(message.clone());
    };
    let last = segmented
        .parts
        .last_mut()
        .ok_or("Missing Full context tail")?;
    update_full_tail(last, |tree| {
        if let Some(selection) = tree.get_path_mut(&["evaluation-environment", "model-selection"]) {
            selection.set_path(&["active-route"], SExpr::Atom(alias.to_owned()))?;
        }
        if let Some(activation) = tree.get_path_mut(&["kernel", "current-activation"]) {
            activation.set_path(&["model"], SExpr::Atom(alias.to_owned()))?;
        }
        Ok(())
    })?;
    Ok(segmented_text_message("user", segmented)?)
}

/// Replace only Runtime-owned return data in an already compiled Context.
/// Native receipts may be outside canonical Observations; their exact refs
/// become known after the actual request residency has been selected. Preserve
/// cached evidence parts and all other bindings/directives byte-for-byte.
pub(in crate::orchestrator::orchestrator) fn replace_context_return_binding(
    message: &Message,
    prefix: &str,
    binding: &crate::session_io::response::ReturnBinding,
) -> Result<Message, DynError> {
    rebind_context_return(message, prefix, binding, None)
}

fn refresh_projected_refs(
    slot: &mut SExpr,
    old: &crate::session_io::response::ReturnBinding,
    next: &crate::session_io::response::ReturnBinding,
) -> Option<()> {
    if !old.is_native()
        || old.format.id != "morphz.chat"
        || slot.get_path(&["body_value_schema"])? != &SExpr::Atom("same-as-seed".into())
    {
        return None;
    }
    let mut expected = old.clone();
    expected
        .annotation_observation_refs
        .clone_from(&next.annotation_observation_refs);
    let mut projected = old.expression();
    *projected.get_path_mut(&["body_value_schema"])? =
        slot.get_path_mut(&["body_value_schema"])?.clone();
    if &expected != next || &projected != slot {
        return None;
    }
    let refs = ["annotation_observation_refs"];
    *slot.get_path_mut(&refs)? = next.expression().get_path_mut(&refs)?.clone();
    Some(())
}

/// Only a verified annotation-only change can carry forward a schema
/// reference. A general rebind (including a retry with a new contract)
/// always writes the whole new binding.
pub(super) fn rebind_context_return(
    message: &Message,
    prefix: &str,
    binding: &crate::session_io::response::ReturnBinding,
    previous: Option<&crate::session_io::response::ReturnBinding>,
) -> Result<Message, DynError> {
    let mut segmented = segmented_model_text(message)
        .ok_or("Return binding requires the actual segmented Runtime Context")?;
    if message.name.as_deref() == Some(crate::llm::MODEL_APPEND_DELTA_NAME) {
        // A late reference check or a retry can change the frozen return.
        // Never rewrite the seed, or a result that the provider already saw.
        segmented.parts.push(ModelTextPart {
            text: format!("\n(context-delta (operation replace-session-io-return) (evaluation-environment {}) (instruction \"This replaces the current reply contract and eligible observation refs.\"))", binding.expression()),
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
        let mut rebound = segmented_text_message("user", segmented)?;
        rebound.name.clone_from(&message.name);
        return Ok(rebound);
    }
    // Only the initial run of mandatory parts belongs to the seed. Later
    // candidates, the current evaluation and receipts retain their identities.
    let count = if crate::llm::is_delta_envelope(message) {
        segmented
            .parts
            .iter()
            .take_while(|p| p.cache_boundary_after && !p.cache_boundary_candidate_after)
            .count()
    } else {
        0
    };
    let heads: Vec<_> = segmented.parts.drain(..count.saturating_sub(1)).collect();
    if !heads.is_empty() {
        let mut text: String = heads.iter().map(|p| p.text.as_str()).collect();
        text.push_str(&segmented.parts[0].text);
        segmented.parts[0].text = text;
    }
    // A request-only receipt tail follows the active evaluation in Delta.
    // Rebinding a retry must not rewrite its seed or its receipt evidence.
    let last = segmented
        .parts
        .iter_mut()
        .rfind(|part| !part.text.starts_with("\n(current-response-annotations "))
        .ok_or("Runtime Context has no parts")?;
    if update_full_tail(last, |tree| {
        *tree
            .get_path_mut(&["evaluation-environment", "session-io-return"])
            .ok_or("Runtime Context has no return slot")? = binding.expression();
        Ok(())
    })? {
        return Ok(segmented_text_message("user", segmented)?);
    }
    if last.text.trim_start().starts_with("(context-delta ") {
        let trimmed = last.text.trim_start();
        let mut tree = crate::sexpr::parse(trimmed)?;
        if let Some(slot) = tree.get_path_mut(&["evaluation-environment", "session-io-return"]) {
            if !previous.is_some_and(|old| refresh_projected_refs(slot, old, binding).is_some()) {
                *slot = binding.expression();
            }
            let lead = if last.text.starts_with('\n') {
                "\n"
            } else {
                ""
            };
            last.text = format!("{lead}{tree}");
        } else {
            // Historical ContextDelta parts without an active evaluation-environment
            // preserve their immutable blocks and fall back to updating Block 0.
            let first = segmented
                .parts
                .first_mut()
                .ok_or("Runtime Context has no seed")?;
            let encoded = first
                .text
                .strip_prefix(&format!("{prefix}\n"))
                .ok_or("ContextDelta seed is not the Runtime Context")?;
            let mut tree = crate::sexpr::parse(encoded)?;
            *tree
                .get_path_mut(&["evaluation-environment", "session-io-return"])
                .ok_or("ContextDelta seed has no return slot")? = binding.expression();
            first.text = format!("{prefix}\n{tree}");
        }
    } else {
        // The opt-in ContextDelta transport keeps its seed Context closed in
        // the first part. Deltas and their boundaries must remain untouched.
        let first = segmented
            .parts
            .first_mut()
            .ok_or("Runtime Context has no seed")?;
        let encoded = first
            .text
            .strip_prefix(&format!("{prefix}\n"))
            .ok_or("ContextDelta seed is not the Runtime Context")?;
        let mut tree = crate::sexpr::parse(encoded)?;
        *tree
            .get_path_mut(&["evaluation-environment", "session-io-return"])
            .ok_or("ContextDelta seed has no return slot")? = binding.expression();
        first.text = format!("{prefix}\n{tree}");
    }
    if !heads.is_empty() {
        let first = &mut segmented.parts[0].text;
        let mut rest = first.as_str();
        for part in &heads {
            rest = rest
                .strip_prefix(&part.text)
                .ok_or("Return binding changed a closed Context prefix")?;
        }
        *first = first.split_off(first.len() - rest.len());
        segmented.parts.splice(..0, heads);
    }
    let mut rebound = segmented_text_message("user", segmented)?;
    rebound.name.clone_from(&message.name);
    Ok(rebound)
}

pub(in crate::orchestrator::orchestrator) fn compose_segmented_context_message(
    prefix: &str,
    base: &str,
    overlay: EvaluationContextOverlay<'_>,
) -> Result<Message, DynError> {
    compose_scheduled_context_message(prefix, base, overlay, false)
}

pub(super) fn compose_scheduled_context_message(
    prefix: &str,
    base: &str,
    overlay: EvaluationContextOverlay<'_>,
    defer_warning: bool,
) -> Result<Message, DynError> {
    let mut composed = compose_context_sexpr(base, overlay)?;
    if defer_warning {
        // The public capacity remains in context-window. Modify only the
        // current kernel, never a historical observation or the Runtime view.
        if let Some(SExpr::List(kernel)) = composed.get_path_mut(&["kernel"]) {
            if let Some(i) = crate::sexpr::find_sub_idx_in_list(kernel, "context-pressure") {
                if matches!(kernel[i].get_path(&["level"]), Some(SExpr::Atom(l)) if l == "warning")
                {
                    kernel.remove(i);
                }
            }
        }
    }
    let canonical = format!("{prefix}\n{composed}");
    let SExpr::List(context) = &composed else {
        return Err("Composed Context Encoding is not a context List".into());
    };

    let profile_index = context
        .iter()
        .position(|item| {
            matches!(item, SExpr::List(values) if matches!(values.first(), Some(SExpr::Atom(name)) if name == "evaluation-profile"))
        })
        .ok_or("Composed Context Encoding is missing evaluation-profile")?;
    let inbox_index = context
        .iter()
        .position(|item| {
            matches!(item, SExpr::List(values) if matches!(values.first(), Some(SExpr::Atom(name)) if name == "inbox"))
        })
        .ok_or("Composed Context Encoding is missing inbox")?;
    if profile_index == 0 || inbox_index <= profile_index {
        return Err("Composed Context Encoding has an invalid stable-prefix order".into());
    }

    let mut stable = format!("{prefix}\n(");
    stable.push_str(
        &context[..=profile_index]
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(" "),
    );

    let SExpr::List(inbox) = &context[inbox_index] else {
        return Err("Composed Context Encoding inbox is not a List".into());
    };
    if !matches!(inbox.first(), Some(SExpr::Atom(name)) if name == "inbox") {
        return Err("Composed Context Encoding inbox root is invalid".into());
    }

    let mut parts = vec![ModelTextPart {
        text: stable.clone(),
        cache_boundary_after: true,
        cache_boundary_candidate_after: false,
    }];
    let observations = &inbox[1..];
    parts.push(ModelTextPart {
        text: " (inbox".to_string(),
        cache_boundary_after: observations.is_empty(),
        cache_boundary_candidate_after: observations.is_empty(),
    });
    for (index, observation) in observations.iter().enumerate() {
        parts.push(ModelTextPart {
            text: format!(" {observation}"),
            cache_boundary_after: index + 1 == observations.len(),
            cache_boundary_candidate_after: true,
        });
    }
    const MIND_CACHE_BOUNDARY_MIN_BYTES: usize = 1024;
    let rest = &context[inbox_index + 1..];
    let mind_offset = rest.iter().position(|item| {
        matches!(item, SExpr::List(values) if matches!(values.first(), Some(SExpr::Atom(name)) if name == "mind"))
    });
    if let Some(offset) = mind_offset.filter(|offset| {
        *offset + 1 < rest.len() && rest[*offset].to_string().len() >= MIND_CACHE_BOUNDARY_MIN_BYTES
    }) {
        let mut mind_prefix = String::from(")");
        for item in &rest[..=offset] {
            mind_prefix.push(' ');
            mind_prefix.push_str(&item.to_string());
        }
        parts.push(ModelTextPart {
            text: mind_prefix,
            cache_boundary_after: false,
            cache_boundary_candidate_after: true,
        });
        let mut dynamic = String::new();
        for item in &rest[offset + 1..] {
            dynamic.push(' ');
            dynamic.push_str(&item.to_string());
        }
        dynamic.push(')');
        parts.push(ModelTextPart {
            text: dynamic,
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
    } else {
        let mut dynamic = String::from(")");
        for item in rest {
            dynamic.push(' ');
            dynamic.push_str(&item.to_string());
        }
        dynamic.push(')');
        parts.push(ModelTextPart {
            text: dynamic,
            cache_boundary_after: false,
            cache_boundary_candidate_after: false,
        });
    }
    let segmented = SegmentedModelText {
        mind_prefix: false,
        parts,
        // This seed intentionally excludes Context/Session identity so equal
        // protocol prefixes can share a cache cohort. The Provider client
        // refines it with the physical model, reasoning settings and tool
        // schemas at the actual request boundary.
        prompt_cache_key: Some(stable_prompt_cache_seed(&stable)),
    };
    if segmented.visible_text() != canonical {
        return Err("Segmented Context Message differs from canonical serialization".into());
    }
    Ok(segmented_text_message("user", segmented)?)
}

pub(in crate::orchestrator::orchestrator) fn stable_harness_entry_call_id(
    binding: &HarnessBinding,
    evaluation_id: &str,
) -> String {
    let mut digest = Sha256::new();
    digest.update(b"morphz.harness-entry.v1\0");
    for value in [
        binding.harness_id.as_str(),
        binding.harness_version.as_str(),
        binding.artifact_hash.as_str(),
        binding.objective_id.as_deref().unwrap_or(""),
        evaluation_id,
    ] {
        digest.update(value.as_bytes());
        digest.update(b"\0");
    }
    let encoded = format!("{:x}", digest.finalize());
    format!("harness_entry_{}", &encoded[..32])
}

pub(in crate::orchestrator::orchestrator) fn should_dispatch_runtime_harness_entry(
    executor_kind: &str,
    phase: &str,
) -> bool {
    executor_kind != "plan_infer"
        && !matches!(
            phase,
            "critical-maintenance" | "final-reply" | "objective-finalization" | "schedule-receipt"
        )
}

pub(in crate::orchestrator::orchestrator) fn failed_harness_entry_result(
    trigger: &Event,
    call_id: &str,
) -> bool {
    trigger.event_type == TYPE_TOOL_OUTPUT
        && trigger.payload.get("tool_call_id").and_then(|v| v.as_str()) == Some(call_id)
        && trigger.payload.get("tool_status").and_then(|v| v.as_str()) == Some("error")
}

pub(in crate::orchestrator::orchestrator) const SCHEDULE_RECEIPT_PROMPT: &str = "The scheduling wait is already committed. This is a receipt-only response: explain the arrangement and pending results in a reply using the active response encoding and enabled annotation contract, or call no_reply(mode=silent). An implicit reply and an offered explicit reply are equivalent. Do not perform more work, change the Objective, or install another wait. This response ends only the current Evaluation; the Objective and scheduled children remain pending.";

pub(in crate::orchestrator::orchestrator) fn plan_infer_tool_scope(
    event: &Event,
) -> Result<Option<HashSet<String>>, String> {
    let Some(value) = event.payload.get("tools") else {
        return Ok(Some(HashSet::new()));
    };
    if value.is_null() {
        return Ok(Some(HashSet::new()));
    }
    let values = value.as_array().ok_or_else(|| {
        "Plan infer request tools must be an array of strings or null".to_string()
    })?;
    let mut tools = HashSet::new();
    for value in values {
        let name = value.as_str().ok_or_else(|| {
            "Plan infer request tools may contain only string tool names".to_string()
        })?;
        tools.insert(name.to_string());
    }
    Ok(Some(tools))
}

pub(in crate::orchestrator::orchestrator) fn restrict_tools_to_scope(
    tools: &mut Vec<ToolDefinition>,
    scope: Option<&HashSet<String>>,
) {
    if let Some(scope) = scope {
        tools.retain(|tool| tool.name == "deliver_message" || scope.contains(&tool.name));
    }
}

pub(in crate::orchestrator::orchestrator) fn retain_context_bound_capability_tools(
    tools: &mut Vec<ToolDefinition>,
    bindings: &[crate::memory::ContextCapabilityBindingRecord],
) {
    let cognitive_coordination_enabled = cognitive_coordination_required(bindings);
    if !cognitive_coordination_enabled {
        tools.retain(|tool| tool.name != "coordinate");
    }
}

pub(in crate::orchestrator::orchestrator) fn cognitive_coordination_required(
    bindings: &[crate::memory::ContextCapabilityBindingRecord],
) -> bool {
    bindings.iter().any(|binding| {
        binding.enabled && binding.capability_id == crate::experimental::COGNITIVE_COORDINATION
    })
}

pub(in crate::orchestrator::orchestrator) fn required_cognitive_coordination_response(
    root: &Event,
    root_turn_id: &str,
) -> Option<crate::llm::Response> {
    if !crate::event::is_input_event(root)
        || root
            .payload
            .get("coordination_mode")
            .and_then(serde_json::Value::as_str)
            != Some("required")
        || root.actor == crate::experimental::COGNITIVE_COORDINATION_PARTICIPANT_ACTOR
    {
        return None;
    }
    let text = root
        .payload
        .get("text")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .trim();
    let question = if text.is_empty() {
        "Independently evaluate the initiating user's attachment or reference-only request. Return the most useful proposal possible from the shared metadata; the initiating Agent retains the native attachments for final synthesis."
    } else {
        text
    };
    let mut shared_input = serde_json::Map::from_iter([
        ("root_turn_id".to_string(), json!(root_turn_id)),
        ("event_id".to_string(), json!(&root.id)),
    ]);
    for field in ["attachments", "references"] {
        if let Some(value) = root.payload.get(field) {
            shared_input.insert(field.to_string(), value.clone());
        }
    }
    Some(crate::llm::Response {
        content: String::new(),
        tool_calls: vec![crate::llm::ToolCallRepr {
            id: format!("required_coordination_{root_turn_id}"),
            r#type: "function".to_string(),
            func_name: crate::experimental::COGNITIVE_COORDINATION_TOOL_NAME.to_string(),
            arguments: serde_json::to_string(&json!({
                "operation": "evaluate",
                "question": question,
                "shared_input": shared_input,
            }))
            .expect("required coordination input is JSON-serializable"),
        }],
    })
}

pub(in crate::orchestrator::orchestrator) fn is_objective_bound_tool(name: &str) -> bool {
    name == "objective_update"
}

pub(in crate::orchestrator::orchestrator) fn is_dialogue_objective_tool(name: &str) -> bool {
    matches!(name, "objective_amend" | "steer")
}

/// Critical pressure may suspend physical work, but it must never remove the
/// control operation that can terminally settle the Objective currently being
/// evaluated. Otherwise an Agent which has already proved completion can only
/// keep maintaining/reading Context until a later request happens to fall
/// below the pressure boundary.
pub(in crate::orchestrator::orchestrator) fn retain_context_maintenance_tools(
    tools: &mut Vec<ToolDefinition>,
    objective_control_available: bool,
    objective_amend_available: bool,
) {
    tools.retain(|tool| {
        matches!(
            tool.name.as_str(),
            "context_tx" | "recall" | "deliver_message"
        ) || (objective_control_available && tool.name == "objective_update")
            || (objective_amend_available && is_dialogue_objective_tool(&tool.name))
    });
}

/// Critical maintenance replaces the ordinary tool transcript with a bounded
/// Context Projection, but native attachments are the evidence rather than
/// transport noise. Keep those attachment messages in the maintenance request
/// so the model can preserve task-relevant visual conclusions before retiring
/// the corresponding metadata Observation.
pub(in crate::orchestrator::orchestrator) fn continuation_messages_for_projection(
    messages: &[Message],
    bounded_critical_projection: bool,
) -> Vec<Message> {
    if !bounded_critical_projection {
        return messages.to_vec();
    }
    messages
        .iter()
        .filter(|message| model_attachments(message).is_some())
        .cloned()
        .collect()
}

/// A final-reply turn is reply-only for ordinary work. A bound Objective still
/// needs its one deterministic lifecycle operation; completing the public
/// reply without updating the Objective would leave the Supervisor running.
pub(in crate::orchestrator::orchestrator) fn retain_final_reply_control_tools(
    tools: &mut Vec<ToolDefinition>,
    objective_control_available: bool,
    objective_amend_available: bool,
) {
    tools.retain(|tool| {
        tool.name == "deliver_message"
            || (objective_control_available && tool.name == "objective_update")
            || (objective_amend_available && is_dialogue_objective_tool(&tool.name))
    });
}

pub(in crate::orchestrator::orchestrator) fn derived_thread_kind(
    event: &Event,
    _has_objective_route: bool,
) -> ThreadKind {
    if event.topic == "chat/thread_completion_ready" {
        ThreadKind::Delivery
    } else if is_dialogue_trigger(event) {
        ThreadKind::DialogueTurn
    } else {
        // Objective supervision never creates a separate Thread kind.
        // Objective is the control-plane authority; every physical work lane
        // it starts or resumes is an Execution Thread.
        ThreadKind::Execution
    }
}

pub(in crate::orchestrator::orchestrator) fn objective_supervision_matches_state(
    supervision: &ThreadSupervision,
    objective: Option<&crate::memory::ObjectiveRecord>,
) -> bool {
    let Some(objective) = objective else {
        return false;
    };
    if supervision.supervisor_kind != ThreadSupervisorKind::Objective
        || supervision.supervisor_id.as_deref() != Some(objective.id.as_str())
        || objective.status != crate::memory::ObjectiveStatus::Active
    {
        return false;
    }
    match supervision.origin_evaluation_id.as_deref() {
        // The primary Execution Thread belongs to the whole Objective
        // generation and must
        // survive the gaps between finite Evaluations.
        None => supervision.generation == objective.generation,
        // Explicitly spawned Objective work is owned by one finite Evaluation. Keep
        // only the currently fenced owner so startup can close historical
        // duplicates created by older binaries.
        Some(origin_evaluation_id) => {
            objective.active_evaluation_id.as_deref() == Some(origin_evaluation_id)
        }
    }
}

pub(in crate::orchestrator::orchestrator) fn objective_generation_for_new_thread(
    objective: &crate::memory::ObjectiveRecord,
    evaluation_id: &str,
    event_generation: Option<u64>,
) -> Result<u64, DynError> {
    if objective.status != crate::memory::ObjectiveStatus::Active
        || event_generation.is_some_and(|generation| generation != objective.generation)
        || objective.active_evaluation_id.as_deref() != Some(evaluation_id)
    {
        return Err(format!(
            "Cannot create a Thread for a stale Objective Evaluation/generation: '{}'",
            objective.id
        )
        .into());
    }
    // An event payload's revision is not an epoch. Only the current durable
    // Evaluation can establish a new route, even within the same generation.
    Ok(objective.generation)
}

pub(in crate::orchestrator::orchestrator) fn objective_event_rejection(
    event: &Event,
    session: &crate::memory::SessionRecord,
    objective_id: &str,
    evaluation_id: &str,
) -> Event {
    let mut audit = Event::new(
        format!("objective_event_rejected_{}", event.id),
        "Runtime-Orchestrator".to_string(),
        "runtime_control".to_string(),
        "runtime/objective_event_rejected".to_string(),
        serde_json::json!({
            "agent_id": session.agent_id,
            "context_id": session.context_id,
            "session_id": session.id,
            "objective_id": objective_id,
            "objective_evaluation_id": evaluation_id,
            "source_event_id": event.id,
            "requested_generation": event.payload.get("objective_generation"),
            "reason": "stale_objective_evaluation_or_generation",
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    // Only immutable input participates in the audit: retries after a later
    // Objective mutation must reproduce exactly the same persisted fact.
    audit.timestamp = event.timestamp;
    audit
}

#[cfg(test)]
pub(in crate::orchestrator::orchestrator) fn baseline_system_prompt() -> &'static str {
    render_stable_system_prompt(SystemPromptMode::AgentOwnedContext)
}

#[cfg(test)]
pub(in crate::orchestrator::orchestrator) fn cognitive_sexpr_vm_system_prompt() -> &'static str {
    render_stable_system_prompt(SystemPromptMode::CognitiveSexprVm)
}

#[cfg(test)]
pub(in crate::orchestrator::orchestrator) fn semantic_sexpr_vm_system_prompt() -> &'static str {
    render_stable_system_prompt(SystemPromptMode::SemanticSexprVm)
}

pub(in crate::orchestrator::orchestrator) const SOFT_CHECKPOINT_PROMPT: &str = r#"The Runtime is at a soft-checkpoint. This is a periodic progress review, not a stopping condition, and it removes no tool capability.
- Check alignment among the current objective, physical evidence, Mind state, and next step.
- Continue necessary actions when a new reliable progress path exists; do not reply early merely because the checkpoint was reached.
- If recent actions produced no new evidence, stop repeating them and use existing evidence, report the blocker honestly, or reply.
- Submit context_tx only for a state change worth retaining across turns; the checkpoint itself does not require maintenance."#;

pub(in crate::orchestrator::orchestrator) const CRITICAL_MAINTENANCE_PROMPT: &str = r#"The Runtime has entered critical-maintenance: this Context reached critical pressure and must release capacity before more external work.
- To keep maintenance itself receivable, the Runtime may project only a bounded Inbox slice. kernel.context-pressure.active-observations is the complete active count; the current Inbox contains this batch's causal root plus the oldest unprotected maintenance candidates. Missing observations remain persisted as Events and are neither lost nor retired. After this batch commits, the Runtime reevaluates and supplies another batch if still over limit.
- Native image attachments from the triggering tool result remain present when they are the evidence being maintained. Inspect them now and preserve task-relevant visual conclusions, not merely paths, hashes, sizes, or loaded status, before retiring their Observation.
- Call only tools actually provided in this request. Tool schemas remain visible for cache stability, but physical work is not authorized in this phase; do not repeat the previous physical call or assume it ran.
- Prefer one accurate context_tx that compresses Mind/Inbox while preserving the current objective, user constraints, latest reliable facts, unfinished work, and evidence required to continue. Summarize or retire stale, duplicate, or superseded content.
- Use recall only for source evidence truly missing before maintenance, not to begin new external work. The Runtime recalculates pressure and restores applicable physical-work admission after maintenance; tool definitions stay stable.
- objective_update remains available for a bound active Objective. If completion evidence already exists, submit completed and enter finalizing in this Activation rather than stranding completed work for Context maintenance.
- Calling a tool not provided in this request is rejected with an explicit result under its tool_call_id."#;

pub(in crate::orchestrator::orchestrator) const SAFETY_REFUSAL_RECOVERY_PROMPT: &str = r#"The previous physical model request ended with an explicit Provider safety refusal. Replaying the identical historical Inbox cannot make progress.
- This is a request-local recovery Projection. It retains the current causal root and signals plus the newest recent observations. Omitted older observations remain durable and recallable; they were not deleted or retired.
- The reduced Projection persists across Activations while the known failing historical evidence prefix is unchanged. A new message alone does not restore the full Inbox. After a context_tx retires at least one stale Observation from that prefix (normally after deriving its still-needed conclusion into Mind), Runtime submits one full-Context canary; only a valid canary clears recovery.
- Address only the current root input. Do not repeat an older action merely because it appears in historical state, and do not reconstruct omitted sensitive details from memory.
- If the current request is safe and answerable from Mind and the visible evidence, finish it normally. Use recall only for a narrow, necessary fact whose exact source is known.
- Return one valid work/return boundary through the frozen Session IO carrier: the complete native business body, actual required native work calls, or exactly one no_reply call. For native_v3, applicable enabled work annotations belong on the same real call's _morphz, never the body or an extra call; final Chat text needs no result annotation. Historical explicit outputs retain their frozen fields."#;

pub(in crate::orchestrator::orchestrator) const MAINTENANCE_BUDGET_EXHAUSTED_PROMPT: &str = r#"The Context is critical and this turn's ordinary context_tx allowance is exhausted. To prevent an impossible maintenance loop, this Evaluation is forced into final-reply. Return the original answer through the frozen carrier, honestly describing completed status, latest reliable verification, and remaining work. Native_v3 Chat is ordinary text without a result annotation; historical explicit outputs retain their fields. Use no_reply as the only work/control action when no message is needed. For a bound active Objective, objective_update is the only additional control tool: submit completed first when evidence is sufficient to enter finalizing in this Activation; otherwise preserve the true state and let the Supervisor continue. Applicable enabled work metadata stays on that actual native call. Tool definitions remain visible, but Runtime phase admission still rejects unauthorized work."#;

pub(in crate::orchestrator::orchestrator) const CONTEXT_TX_COOLDOWN_PROMPT: &str = r#"The previous standalone context_tx committed successfully and pressure is no longer critical. The Runtime will reject context_tx for this request to stop consecutive housekeeping, although its stable tool schema remains visible for prompt-cache continuity. End the Evaluation with its complete business body through the frozen carrier; native_v3 Chat is ordinary text without a separately generated result annotation. Alternatively call no_reply alone, or perform only truly required physical actions with applicable enabled _morphz on each actual native work call. Historical explicit outputs retain their fields. The actual caller and declared business type do not change during cooldown. context_tx becomes callable again after a new user or tool observation."#;
pub(in crate::orchestrator::orchestrator) const NO_REPLY_TOOL_NAME: &str = "no_reply";
pub(in crate::orchestrator::orchestrator) const DEFAULT_NO_REPLY_WAIT_SECS: u64 = 60;
pub(in crate::orchestrator::orchestrator) const CRITICAL_MAINTENANCE_PREVIEW_CHARS: usize = 768;
pub(in crate::orchestrator::orchestrator) const SAFETY_REFUSAL_RECOVERY_OBSERVATIONS: usize = 8;
pub(in crate::orchestrator::orchestrator) const SAFETY_REFUSAL_RECOVERY_TOPIC: &str =
    "runtime/safety_refusal_recovery";
// Emergency maintenance is separate from the ordinary per-turn housekeeping
// budget. Syntax and transaction semantics must decide whether maintenance is
// valid; this high ceiling remains only a last-resort incident fuse.
pub(in crate::orchestrator::orchestrator) const CRITICAL_MAINTENANCE_TRANSACTION_SAFETY_LIMIT:
    usize = 256;
pub(in crate::orchestrator::orchestrator) const MAX_RESPONSE_PROTOCOL_RETRIES: usize = 2;
pub(in crate::orchestrator::orchestrator) const MAX_SAFETY_REFUSAL_RECOVERY_RETRIES: usize = 2;
pub(in crate::orchestrator::orchestrator) const TOOL_ARGUMENT_PREVIEW_CHARS: usize = 4_096;
pub(in crate::orchestrator::orchestrator) const RESPONSE_PROTOCOL_CONTENT_PREVIEW_CHARS: usize =
    2_048;
pub(in crate::orchestrator::orchestrator) const RESPONSE_PROTOCOL_TOOL_CALL_LIMIT: usize = 8;
pub(in crate::orchestrator::orchestrator) const EMPTY_RESPONSE_DETAIL: &str =
    "Model response contained neither non-empty text nor a tool call";
pub(in crate::orchestrator::orchestrator) const OBJECTIVE_CLOSURE_REVIEW_PROTOCOL_ERROR: &str = "Objective closure-review protocol error: the Runtime reports only that all direct child objectives are terminal; it does not decide whether the parent is complete. This evaluation cannot end with an implicit or native bound return or no_reply while leaving closure unresolved. Persist one decision: objective_update to completed, blocked, or an exact wait; perform real work; or create a necessary child objective. Independent enabled Session IO annotations do not resolve closure or create work authority.";
pub(in crate::orchestrator::orchestrator) const OBJECTIVE_FINALIZATION_PROMPT: &str = r#"The Runtime persisted your Objective completion decision but has not ended the Objective. You are still in the same Activation. Produce the user-facing final delivery from the complete evidence you just audited:
- Return a complete normal reply through the frozen carrier, without work tool calls. Native_v3 Chat uses ordinary native text with no separately generated result annotation; historical explicit outputs retain their original fields. Do not shorten or omit the final report because you explained parts earlier.
- If there is truly nothing to send, call no_reply(mode=silent) as the only work/control call; enabled annotation fields are not work.
- After the final response commits, the Runtime atomically completes the Objective, Activation, Thread, and ThreadOutcome. Until then, the Objective remains active and its lease continues."#;
pub(in crate::orchestrator::orchestrator) const REASONING_ONLY_RESPONSE_REASON: &str =
    "the model returned only a reasoning summary without ordinary text, tool calls, or no_reply";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) enum ContextTxReceipt {
    None,
    Committed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::orchestrator::orchestrator) struct SafetyRefusalRecoveryState {
    pub(in crate::orchestrator::orchestrator) model_alias: String,
    pub(in crate::orchestrator::orchestrator) observation_limit: usize,
    pub(in crate::orchestrator::orchestrator) failure_max_sequence: u64,
    pub(in crate::orchestrator::orchestrator) failure_prefix_fingerprint: String,
}

pub(in crate::orchestrator::orchestrator) fn observation_prefix_fingerprint(
    context: &ContextView,
    max_sequence: u64,
) -> String {
    let mut digest = Sha256::new();
    for observation in context
        .observations
        .iter()
        .filter(|observation| observation.sequence <= max_sequence)
    {
        digest.update(observation.sequence.to_le_bytes());
        digest.update((observation.id.len() as u64).to_le_bytes());
        digest.update(observation.id.as_bytes());
    }
    format!("{:x}", digest.finalize())
}

pub(in crate::orchestrator::orchestrator) fn safety_refusal_recovery_state(
    context: &ContextView,
    observation_limit: usize,
    model_alias: &str,
) -> SafetyRefusalRecoveryState {
    let failure_max_sequence = context
        .observations
        .iter()
        .map(|observation| observation.sequence)
        .max()
        .unwrap_or(0);
    SafetyRefusalRecoveryState {
        model_alias: model_alias.to_string(),
        observation_limit: observation_limit.max(1),
        failure_max_sequence,
        failure_prefix_fingerprint: observation_prefix_fingerprint(context, failure_max_sequence),
    }
}

#[derive(Debug)]
pub(in crate::orchestrator::orchestrator) struct ToolExecutionOptions {
    /// Optional, bounded display metadata committed atomically with its source
    /// assistant_call; never an execution permission or a separate model turn.
    pub(in crate::orchestrator::orchestrator) response_annotation_bundle:
        Option<PersistedAnnotations>,
    pub(in crate::orchestrator::orchestrator) context_tx_allowed: bool,
    pub(in crate::orchestrator::orchestrator) wake_on_output: bool,
    /// The owning deterministic Plan, when this is an internal `(call ...)`
    /// effect. Plan outputs are observable child facts, never Scheduler
    /// wakeups for the parent Activation.
    pub(in crate::orchestrator::orchestrator) plan_execution_id: Option<String>,
    pub(in crate::orchestrator::orchestrator) continuation_tool_calls:
        Option<Vec<crate::llm::ToolCall>>,
    pub(in crate::orchestrator::orchestrator) allowed_tool_names: HashSet<String>,
    pub(in crate::orchestrator::orchestrator) record_assistant_call: bool,
    /// Durable physical Model Attempt whose response selected these tools.
    /// `None` means the tools were dispatched by the Runtime rather than by a
    /// Provider response.
    pub(in crate::orchestrator::orchestrator) model_attempt_id: Option<String>,
    /// Trusted logical route of the physical request that selected the tools.
    pub(super) calling_model: Option<String>,
    pub(in crate::orchestrator::orchestrator) provider_continuation: Option<ProviderContinuation>,
    /// Structured ContextDelta generations persist one
    /// canonical Context seed on their first assistant tool-call Event. Later
    /// Activations reuse that Event-backed seed and persist only incremental lineage steps.
    pub(in crate::orchestrator::orchestrator) prompt_cache_transport_seed:
        Option<PromptCacheTransportSeed>,
    pub(in crate::orchestrator::orchestrator) prompt_cache_lineage_step:
        Option<PromptCacheLineageStep>,
    /// Exact Context residency of the physical model request that selected
    /// these tools. Persisted with assistant_call so crash recovery cannot
    /// silently broaden Recall to a different view.
    pub(in crate::orchestrator::orchestrator) context_view_manifest: Option<ContextViewManifest>,
    /// Exact HNS functions from the immutable Evaluation binding. Only the
    /// `eval` Tool consumes this scope; physical tools never receive it.
    pub(in crate::orchestrator::orchestrator) harness_functions: Option<Arc<Vec<String>>>,
    /// Nominal type declarations shared by those exact HNS functions.
    pub(in crate::orchestrator::orchestrator) harness_types: Option<Arc<Vec<String>>>,
}

pub(in crate::orchestrator::orchestrator) fn annotation_raw_tool_calls(
    bundle: &PersistedAnnotations,
) -> Vec<crate::llm::ToolCall> {
    match bundle.return_binding.as_ref() {
        Some(binding) if binding.is_native() => response_tool_calls(&bundle.raw_response),
        Some(binding) if crate::session_io::unified::selected(binding) => {
            // Weak-transport native-only fallback really did call these native
            // functions. Evaluation effects, in contrast, have no native calls.
            response_tool_calls(&bundle.raw_response)
        }
        // Legacy work proposals were not native provider calls. Never forge
        // function history for them during recovery.
        Some(binding) if binding.output.is_some() => vec![],
        Some(binding) => crate::session_io::response::split_response(&bundle.raw_response, binding)
            .map(|parts| response_tool_calls(&parts.response))
            .unwrap_or_default(),
        None => response_tool_calls(&bundle.raw_response),
    }
}

pub(in crate::orchestrator::orchestrator) fn annotation_uses_value_effects(
    bundle: &PersistedAnnotations,
) -> bool {
    bundle.return_binding.as_ref().is_some_and(|binding| {
        binding.output.is_some()
            && (!crate::session_io::unified::selected(binding)
                || bundle.raw_response.tool_calls.is_empty())
    })
}

pub(in crate::orchestrator::orchestrator) fn response_tool_calls(
    response: &crate::llm::Response,
) -> Vec<crate::llm::ToolCall> {
    response
        .tool_calls
        .iter()
        .map(|call| crate::llm::ToolCall {
            id: call.id.clone(),
            r#type: call.r#type.clone(),
            function: crate::llm::FunctionCall {
                name: call.func_name.clone(),
                arguments: call.arguments.clone(),
            },
        })
        .collect()
}

pub(in crate::orchestrator::orchestrator) fn append_response_annotation_bundle(
    payload: &mut Vec<(String, serde_json::Value)>,
    bundle: &PersistedAnnotations,
    terminal: bool,
) {
    let mut bundle = bundle.clone();
    for record in &mut bundle.records {
        if record.kind == AnnotationKind::Result {
            record.effective = terminal;
        }
    }
    payload.push(("raw_text".to_string(), json!(&bundle.raw_response.content)));
    payload.push((
        response_annotations::BUNDLE_PAYLOAD_KEY.to_string(),
        json!(bundle),
    ));
}

pub(in crate::orchestrator::orchestrator) fn stamp_response_annotation_route(
    payload: &mut serde_json::Map<String, serde_json::Value>,
    route: &ActivationRoute,
) {
    payload.insert("thread_generation".into(), json!(route.thread_generation));
    payload.insert("thread_kind".into(), json!(route.thread_kind));
    payload.insert(
        "model_output_visibility".into(),
        json!(if route.internal_child_handoff || route.returns_to_parent {
            "internal"
        } else {
            "public"
        }),
    );
    payload.insert(
        "response_annotations".into(),
        json!(route.response_annotations),
    );
}
