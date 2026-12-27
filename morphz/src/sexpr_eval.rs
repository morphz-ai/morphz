//! Morphz admission and durable execution bridge for typed Yao programs.
//!
//! The model-visible language surface is defined once by
//! [`crate::yao::LANGUAGE_CARD`]. This module enforces that surface and lowers
//! admitted source to executable Plan IR; it does not publish another syntax
//! description.
//!
//! Core control is deliberately bounded: there is no unbounded loop or source
//! recursion, collection traversal and structured parallelism have finite
//! ceilings, and Program Value nesting shares a non-renewable depth budget.
//! This lets [`validate`] reject statically invalid work before any side effect.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use sha2::{Digest, Sha256};

#[cfg(test)]
use crate::sexpr::SExpr;
use crate::tool::Registry;

mod stream_projection;
pub use stream_projection::{ReplyProjection, ReplyProjectionCondition};

/// Guards against a submitted program that is merely large rather than
/// recursive. Depth is checked before evaluation, so it costs nothing at run
/// time.
pub const MAX_PROGRAM_DEPTH: usize = 16;

/// Upper bound on one `map`. The collection size is only known once its
/// producing call returns, so termination is guaranteed by construction while
/// the *cost* still needs a ceiling.
pub const MAX_MAP_ELEMENTS: usize = 64;

/// Total `call` evaluations in one program, across every `map` expansion.
pub const MAX_PROGRAM_CALLS: usize = 128;

/// Total `infer` evaluations in one program. Each one is a model request, so
/// this bounds cost and latency rather than termination.
pub const MAX_PROGRAM_INFERS: usize = 8;

/// A Program Value may recursively launch only a finite number of child
/// Programs. The budget is transferred down the durable child chain and is
/// never replenished by restart.
pub const MAX_PROGRAM_VALUE_NESTING: usize = 4;

/// Model requests within a single `infer` while it gathers evidence.
///
/// An `infer` is a nested loop, so the real ceiling on a program is this times
/// [`MAX_PROGRAM_INFERS`]. Without it one question could spend a whole turn.
pub const MAX_INFER_ROUNDS: usize = 4;

/// Internal availability metadata retained for persisted Plan IR migration
/// tests and evaluator error messages. It is not a language-description
/// surface; syntax and meaning belong to the shared Yao Language Card.
#[cfg(test)]
struct OperatorSpec {
    name: &'static str,
    available: Availability,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg(test)]
enum Availability {
    /// Both the LLM's own evaluation and a submitted program.
    Both,
    /// Only inside a program submitted for deterministic evaluation.
    RuntimeEval,
    /// Only in the LLM's own evaluation; the deterministic evaluator refuses it.
    LlmOnly,
}

#[cfg(test)]
const OPERATORS: [OperatorSpec; 9] = [
    OperatorSpec {
        name: "seq",
        available: Availability::Both,
    },
    OperatorSpec {
        name: "bind",
        available: Availability::Both,
    },
    OperatorSpec {
        name: "call",
        available: Availability::Both,
    },
    OperatorSpec {
        name: "if",
        available: Availability::Both,
    },
    OperatorSpec {
        name: "map",
        available: Availability::RuntimeEval,
    },
    OperatorSpec {
        name: "infer",
        available: Availability::RuntimeEval,
    },
    OperatorSpec {
        name: "reply",
        available: Availability::LlmOnly,
    },
    OperatorSpec {
        name: "fallback",
        available: Availability::Both,
    },
    OperatorSpec {
        name: "process",
        available: Availability::LlmOnly,
    },
];

/// Names by availability, derived from the one table.
#[cfg(test)]
fn names_with(available: Availability) -> Vec<&'static str> {
    OPERATORS
        .iter()
        .filter(|spec| spec.available == available)
        .map(|spec| spec.name)
        .collect()
}

/// Names the deterministic evaluator accepts, for error messages.
#[cfg(test)]
fn evaluable_names() -> Vec<&'static str> {
    OPERATORS
        .iter()
        .filter(|spec| spec.available != Availability::LlmOnly)
        .map(|spec| spec.name)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvalError {
    pub message: String,
    /// Structured source diagnostic when rejection happened in the Yao
    /// frontend. Runtime/execution failures need not carry source syntax.
    pub diagnostic: Option<Box<crate::yao::Diagnostic>>,
}

impl std::fmt::Display for EvalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for EvalError {}

impl From<String> for EvalError {
    fn from(message: String) -> Self {
        Self {
            message,
            diagnostic: None,
        }
    }
}

fn err<T>(message: impl Into<String>) -> Result<T, EvalError> {
    Err(EvalError {
        message: message.into(),
        diagnostic: None,
    })
}

#[cfg(test)]
fn parse_source_forms(source: &str) -> Result<Vec<SExpr>, EvalError> {
    crate::yao::parse_all(source, crate::yao::ParseLimits::default())
        .map(|forms| forms.iter().map(lower_spanned_sexpr).collect())
        .map_err(|diagnostic| EvalError {
            message: format!("program is not valid Yao source: {diagnostic}"),
            diagnostic: Some(Box::new(diagnostic)),
        })
}

#[cfg(test)]
fn lower_spanned_sexpr(expression: &crate::yao::Expr) -> SExpr {
    match expression {
        crate::yao::Expr::Atom(atom) => SExpr::Atom(atom.value.clone()),
        crate::yao::Expr::List { items, .. } => {
            SExpr::List(items.iter().map(lower_spanned_sexpr).collect())
        }
    }
}

/// Which evaluator owns the outer program loop.
///
/// This is part of the source semantics rather than a loader guess.  A
/// Runtime-owned program lowers to a resumable plan; a model-owned program
/// enters the ordinary Evaluation/attempt loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvaluationOwner {
    Runtime,
    Model,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgramHeader {
    pub owner: EvaluationOwner,
    pub declared_tools: Option<Vec<String>>,
}

/// A value embedded in a plan node.
///
/// Separating literals from references during lowering means the executor
/// never has to reinterpret lexical `name.field` syntax after a restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum PlanValue {
    Literal(String),
    Reference(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanArgument {
    pub name: String,
    pub values: Vec<PlanValue>,
}

/// The value contract at the non-deterministic boundary.
///
/// `infer` still decides *what* the answer is; this only tells Runtime how the
/// answer crosses back into deterministic data flow.  Keeping the contract in
/// Typed Plan IR makes restart recovery apply the same decoding rule as the
/// initial in-process execution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InferResultKind {
    /// Ordinary JSON is strictly constructed as data, not Runtime authority.
    Json {
        ty: crate::yao::Type,
        definitions: BTreeMap<String, crate::yao::TypeDefinition>,
        span: crate::yao::SourceSpan,
    },
    /// A typed Yao value. The definitions travel with the durable effect so a
    /// different worker applies exactly the admission-time decoder on resume.
    Yao {
        ty: crate::yao::Type,
        definitions: BTreeMap<String, crate::yao::TypeDefinition>,
        span: crate::yao::SourceSpan,
    },
}

impl InferResultKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Yao { .. } => "yao",
            Self::Json { .. } => "json",
        }
    }
}

/// Runtime's typed, serializable representation of one Yao program.
///
/// It deliberately contains no tool implementation or Future.  A later
/// Scheduler integration can persist this tree together with a program
/// counter, bindings and pending child work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlanNode {
    /// Fully typed Yao program.
    Typed {
        program: Box<crate::yao::Program>,
    },
    Value {
        value: PlanValue,
    },
    Seq {
        steps: Vec<PlanNode>,
    },
    Bind {
        name: String,
        value: Box<PlanNode>,
    },
    If {
        condition: PlanValue,
        when_true: Box<PlanNode>,
        when_false: Box<PlanNode>,
    },
    Fallback {
        primary: Box<PlanNode>,
        backup: Box<PlanNode>,
    },
    Map {
        collection: PlanValue,
        element: String,
        body: Box<PlanNode>,
    },
    Call {
        tool: String,
        arguments: Vec<PlanArgument>,
    },
}

/// A validated program. Holding this type is the evidence that [`validate`]
/// accepted and lowered the source, so execution never sees unchecked syntax.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Program {
    owner: EvaluationOwner,
    root: PlanNode,
    /// Tools the program will reach, in first-appearance order.
    ///
    /// Callers settle capability and approval from this before the Job starts,
    /// and derive retry safety by taking the strictest `retry_safety` among
    /// them. Canonical model-owned BODYs contribute their statically named
    /// `call` effects. The model computation itself has no physical effect,
    /// while any evidence gathering still crosses the ordinary permission
    /// boundary.
    tools: Vec<String>,
    /// Tools declared by `(requires (tools NAME...))` inside the explicit
    /// `eval`/`infer` root.
    ///
    /// For canonical complete-BODY inference, this declaration is the
    /// admissible upper bound and statically named `call` effects narrow it
    /// further. The declaration is never an implicit grant. It lives in the
    /// program text —
    /// not in a side channel — because a `.yao` file loaded by the Runtime
    /// has no other way to state its needs; the model's `program` argument
    /// and a `.yao` file are the same artifact. `None` means no declaration
    /// and the deployment gate applies unchanged.
    declared: Option<Vec<String>>,
}

impl Program {
    pub fn owner(&self) -> EvaluationOwner {
        self.owner
    }

    pub fn root(&self) -> &PlanNode {
        &self.root
    }

    pub fn tools(&self) -> &[String] {
        &self.tools
    }

    pub fn declared_tools(&self) -> Option<&[String]> {
        self.declared.as_deref()
    }

    pub fn typed_program(&self) -> Option<&crate::yao::Program> {
        match &self.root {
            PlanNode::Typed { program } => Some(program),
            _ => None,
        }
    }
}

/// Provenance captured when model output crosses the quarantined Program
/// Value admission boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgramValueProvenance {
    pub parent_plan_execution_id: String,
    pub producer_evaluation_id: String,
    pub terminal_event_id: Option<String>,
    pub validation_version: String,
}

/// Runtime-admitted immutable Program Value. Source alone is never this type:
/// the validated Program (whether Runtime-owned `eval` or model-owned
/// `infer`), typed contracts, hash, and producer provenance must travel
/// together across persistence and restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanProgramValue {
    pub hash: String,
    pub source: String,
    pub program: Program,
    pub output: crate::yao::Type,
    pub effects: crate::yao::EffectSet,
    pub provenance: ProgramValueProvenance,
}

const YAO_TRANSPORT_TAG: &str = "$yao";

fn encode_program_value(value: &PlanProgramValue) -> Result<JsonValue, String> {
    Ok(serde_json::json!({
        YAO_TRANSPORT_TAG: {
            "kind": "program",
            "hash": value.hash,
            "value": serde_json::to_value(value)
                .map_err(|error| format!("failed to serialize Program Value: {error}"))?,
        }
    }))
}

fn decode_program_value(value: &JsonValue) -> Result<PlanProgramValue, String> {
    let tag = value
        .get(YAO_TRANSPORT_TAG)
        .and_then(JsonValue::as_object)
        .ok_or("run operand is not a Runtime-admitted Program Value")?;
    if tag.get("kind").and_then(JsonValue::as_str) != Some("program") {
        return Err("run operand is not a Program Value".to_string());
    }
    let declared_hash = tag
        .get("hash")
        .and_then(JsonValue::as_str)
        .ok_or("Program Value is missing its content hash")?;
    let admitted: PlanProgramValue = serde_json::from_value(
        tag.get("value")
            .cloned()
            .ok_or("Program Value is missing its admitted representation")?,
    )
    .map_err(|error| format!("Program Value representation is invalid: {error}"))?;
    let typed = admitted
        .program
        .typed_program()
        .ok_or("Program Value does not carry a typed Yao Program")?;
    let effective_effects = program_value_effects(&admitted.program, typed);
    let computed_hash = crate::yao::program_hash(typed);
    if declared_hash != admitted.hash
        || admitted.hash != typed.source_hash
        || admitted.hash != computed_hash
        || admitted.source != typed.canonical_source
        || admitted.output != typed.output
        || admitted.effects != effective_effects
    {
        return Err("Program Value content hash or typed contract validation failed".to_string());
    }
    Ok(admitted)
}

/// Effects observed by a caller that executes a first-class Program Value.
///
/// A standalone model-owned root is already *inside* an Evaluation, so Yao's
/// ordinary program analysis does not count that ownership as a nested
/// `infer` effect.  Once the same artifact is returned as `Program<T,E>` and
/// later passed to `run`, crossing from the parent Plan into a new formal
/// Evaluation is observable work and must be covered by `E`.
fn program_value_effects(program: &Program, typed: &crate::yao::Program) -> crate::yao::EffectSet {
    let mut effects = typed.effects.clone();
    if program.owner() == EvaluationOwner::Model {
        effects.insert(crate::yao::Effect::Infer);
    }
    effects
}

/// Converts quarantined model output into a non-forgeable Program Value.
/// Validation uses the declared Program effect ceiling as a Tool gate and then
/// verifies the complete typed output/effect contract before encoding it.
pub fn admit_program_value_candidate(
    expected_output: &crate::yao::Type,
    expected_effects: &crate::yao::EffectSet,
    source: &str,
    registry: &Registry,
    provenance: ProgramValueProvenance,
) -> Result<JsonValue, String> {
    let source = source.trim();
    if source.is_empty() {
        return Err(
            "Program Value result must be one raw Yao (eval ...) or (infer ...) source".into(),
        );
    }
    let allowed_tools = expected_effects.iter().filter_map(|effect| match effect {
        crate::yao::Effect::Tool(name) => Some(name.clone()),
        _ => None,
    });
    let gate = AllowList::new(allowed_tools);
    let program = validate_typed(source, registry, &gate).map_err(|error| error.message)?;
    let typed = program
        .typed_program()
        .ok_or("Program Value candidate did not produce a typed Yao Program")?;
    let effective_effects = program_value_effects(&program, typed);
    if !typed.output.is_assignable_to(expected_output) {
        return Err(format!(
            "Program Value output {:?} is not assignable to declared type {:?}",
            typed.output, expected_output
        ));
    }
    if !effective_effects.is_subset(expected_effects) {
        return Err(format!(
            "Program Value effects {:?} exceed declared upper bound {:?}",
            effective_effects, expected_effects
        ));
    }
    let hash = typed.source_hash.clone();
    let source = typed.canonical_source.clone();
    let output = typed.output.clone();
    let effects = effective_effects;
    let admitted = PlanProgramValue {
        hash,
        source,
        program,
        output,
        effects,
        provenance,
    };
    encode_program_value(&admitted)
}

/// What a `call` node may reach. Callers narrow this; the evaluator never
/// widens it.
pub trait ToolGate: Send + Sync {
    fn is_callable(&self, tool: &str) -> bool;
    fn describe_refusal(&self, tool: &str) -> String;
}

/// Names a tool must match to appear inside a program.
pub struct AllowList {
    allowed: HashSet<String>,
}

impl AllowList {
    pub fn new(names: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            allowed: names.into_iter().map(Into::into).collect(),
        }
    }
}

impl ToolGate for AllowList {
    fn is_callable(&self, tool: &str) -> bool {
        self.allowed.contains(tool)
    }

    fn describe_refusal(&self, tool: &str) -> String {
        let mut names = self.allowed.iter().cloned().collect::<Vec<_>>();
        names.sort();
        format!(
            "tool '{tool}' is not callable from an eval program; this boundary accepts only {}. Use ordinary Function Calling for other tools.",
            names.join(", ")
        )
    }
}

/// Validates one typed Yao source artifact against the semantic profile, Tool
/// registry and deployment gate, without evaluating anything.
///
/// Everything checkable before execution is checked here, because a rejection
/// that arrives after three files were already read is not a rejection.
pub fn validate(
    source: &str,
    registry: &Registry,
    gate: &dyn ToolGate,
) -> Result<Program, EvalError> {
    validate_typed(source, registry, gate)
}

/// Validates a program against the package-local functions carried by one
/// exact HNS binding. Package entry programs may set `allow_internal`; model
/// authored `eval` calls must leave it false.
pub fn validate_with_functions(
    source: &str,
    function_sources: &[String],
    allow_internal: bool,
    registry: &Registry,
    gate: &dyn ToolGate,
) -> Result<Program, EvalError> {
    validate_with_module(
        source,
        &[],
        function_sources,
        allow_internal,
        registry,
        gate,
    )
}

/// Validates against the complete type/function module exported by one exact
/// HNS binding. Module types exist so an exported `fn` may use a nominal
/// record or union without forcing every caller to redeclare it.
pub fn validate_with_module(
    source: &str,
    type_sources: &[String],
    function_sources: &[String],
    allow_internal: bool,
    registry: &Registry,
    gate: &dyn ToolGate,
) -> Result<Program, EvalError> {
    validate_typed_with_module(
        source,
        type_sources,
        function_sources,
        allow_internal,
        registry,
        gate,
    )
}

/// Historical source admission retained only for migration fixtures. New
/// source, Tools, Harnesses, and public callers all enter typed Yao through
/// [`validate`]. Persisted lowered Plan IR remains independently readable.
#[cfg(test)]
fn validate_legacy_source(
    source: &str,
    registry: &Registry,
    gate: &dyn ToolGate,
) -> Result<Program, EvalError> {
    let forms = parse_source_forms(source)?;
    let (owner, declared, root) = split_program(forms)?;
    if let Some(declared) = &declared {
        // The declaration must sit inside the deployment gate: a program
        // cannot widen its own admission by asking.
        for tool in declared {
            if !gate.is_callable(tool) {
                return Err(EvalError::from(gate.describe_refusal(tool)));
            }
            if registry.get(tool).is_none() {
                return err(format!("declared tool '{tool}' does not exist"));
            }
        }
    }
    // Inside the body the declaration *becomes* the gate, so an undeclared
    // call is refused even where the deployment would have allowed it.
    let narrowed = declared.as_ref().map(|tools| AllowList::new(tools.clone()));
    let effective_gate: &dyn ToolGate = match &narrowed {
        Some(list) => list,
        None => gate,
    };
    let mut scope = Scope::default();
    let mut facts = ProgramFacts::default();
    check(&root, 0, &mut scope, registry, effective_gate, &mut facts)?;
    let root = lower_expr(&root)?;
    Ok(Program {
        owner,
        root,
        tools: facts.tools,
        declared,
    })
}

fn validate_typed(
    source: &str,
    registry: &Registry,
    gate: &dyn ToolGate,
) -> Result<Program, EvalError> {
    validate_typed_with_module(source, &[], &[], false, registry, gate)
}

fn validate_typed_with_module(
    source: &str,
    type_sources: &[String],
    function_sources: &[String],
    allow_internal: bool,
    registry: &Registry,
    gate: &dyn ToolGate,
) -> Result<Program, EvalError> {
    let profile = MorphzAnalysisProfile { registry, gate };
    let typed = crate::yao::analyze_with_module(
        source,
        type_sources,
        function_sources,
        allow_internal,
        &profile,
        crate::yao::AnalysisLimits::default(),
    )
    .map_err(|diagnostic| EvalError {
        message: format!("Yao typed admission failed: {diagnostic}"),
        diagnostic: Some(Box::new(diagnostic)),
    })?;
    let owner = match typed.owner {
        crate::yao::EvaluationOwner::Runtime => EvaluationOwner::Runtime,
        crate::yao::EvaluationOwner::Model => EvaluationOwner::Model,
    };
    let declared = typed
        .requirements
        .tools
        .as_ref()
        .map(|tools| tools.iter().cloned().collect::<Vec<_>>());
    let tools = typed
        .effects
        .iter()
        .filter_map(|effect| match effect {
            crate::yao::Effect::Tool(name) => Some(name.clone()),
            _ => None,
        })
        .collect();
    Ok(Program {
        owner,
        root: PlanNode::Typed {
            program: Box::new(typed),
        },
        tools,
        declared,
    })
}

struct MorphzAnalysisProfile<'a> {
    registry: &'a Registry,
    gate: &'a dyn ToolGate,
}

impl crate::yao::AnalysisProfile for MorphzAnalysisProfile<'_> {
    fn tool_signature(&self, name: &str) -> Option<crate::yao::ToolSignature> {
        let tool = self.registry.get(name)?;
        if !self.gate.is_callable(name)
            || tool.execution_class() != crate::tool::ToolExecutionClass::PhysicalJob
        {
            return None;
        }
        let definition = tool.definition();
        Some(tool_signature_from_json_schema(&definition.parameters))
    }

    fn unavailable_tool_reason(&self, name: &str) -> Option<String> {
        let tool = self.registry.get(name)?;
        if !self.gate.is_callable(name) {
            return Some(self.gate.describe_refusal(name));
        }
        (tool.execution_class() != crate::tool::ToolExecutionClass::PhysicalJob).then(|| {
            format!(
                "tool '{name}' is a Runtime control tool and cannot be called from a durable Yao physical Plan"
            )
        })
    }

    fn implicit_binding(&self, name: &str) -> Option<crate::yao::Type> {
        (name == "runtime").then(runtime_environment_type)
    }

    fn host_signature(&self, name: &str) -> Option<crate::yao::ToolSignature> {
        offline_host_signature(name)
    }
}

pub(crate) fn offline_host_signature(name: &str) -> Option<crate::yao::ToolSignature> {
    use crate::yao::Type;
    let signature = match name {
        "evidence.commit" => crate::yao::ToolSignature {
            arguments: BTreeMap::from([("candidate".into(), Type::EvidenceCandidate)]),
            required: BTreeSet::from(["candidate".into()]),
            result: Type::Ref("Evidence".into()),
        },
        "outcome.commit" => crate::yao::ToolSignature {
            arguments: BTreeMap::from([("candidate".into(), Type::OutcomeCandidate)]),
            required: BTreeSet::from(["candidate".into()]),
            result: Type::Ref("Outcome".into()),
        },
        "objective.report" => crate::yao::ToolSignature {
            arguments: BTreeMap::from([
                ("objective".into(), Type::Ref("Objective".into())),
                ("progress".into(), Type::Json),
                (
                    "evidence".into(),
                    Type::List(Box::new(Type::Ref("Evidence".into()))),
                ),
            ]),
            required: BTreeSet::from(["objective".into(), "progress".into()]),
            result: objective_transition_result_type(),
        },
        "objective.propose-wait" => crate::yao::ToolSignature {
            arguments: BTreeMap::from([
                ("objective".into(), Type::Ref("Objective".into())),
                ("condition".into(), Type::Json),
                ("reason".into(), Type::String),
            ]),
            required: BTreeSet::from(["objective".into(), "condition".into(), "reason".into()]),
            result: objective_transition_result_type(),
        },
        "objective.propose-completion" => crate::yao::ToolSignature {
            arguments: BTreeMap::from([
                ("objective".into(), Type::Ref("Objective".into())),
                ("outcome".into(), Type::Ref("Outcome".into())),
            ]),
            required: BTreeSet::from(["objective".into(), "outcome".into()]),
            result: objective_transition_result_type(),
        },
        "context.propose" => crate::yao::ToolSignature {
            arguments: BTreeMap::from([("transaction".into(), Type::ContextTransaction)]),
            required: BTreeSet::from(["transaction".into()]),
            result: Type::StructuralRecord(BTreeMap::from([
                ("status".into(), Type::String),
                ("proposal_id".into(), Type::String),
                ("transaction_id".into(), Type::Json),
                ("before_revision".into(), Type::Json),
                ("after_revision".into(), Type::Json),
                ("detail".into(), Type::Json),
            ])),
        },
        _ => return None,
    };
    Some(signature)
}

pub(crate) fn tool_signature_from_json_schema(schema: &JsonValue) -> crate::yao::ToolSignature {
    let arguments = schema
        .get("properties")
        .and_then(JsonValue::as_object)
        .map(|properties| {
            properties
                .iter()
                .map(|(name, schema)| (name.clone(), yao_type_from_json_schema(schema)))
                .collect::<BTreeMap<_, _>>()
        })
        .unwrap_or_default();
    let required = schema
        .get("required")
        .and_then(JsonValue::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(JsonValue::as_str)
                .map(str::to_string)
                .collect::<BTreeSet<_>>()
        })
        .unwrap_or_default();
    crate::yao::ToolSignature {
        arguments,
        required,
        // Morphz Tools currently publish JSON input schemas and return a
        // transport observation. Narrower results enter typed flow through
        // explicit `(decode TYPE ...)` until output schemas are published.
        result: crate::yao::Type::Json,
    }
}

fn yao_type_from_json_schema(schema: &JsonValue) -> crate::yao::Type {
    match schema.get("type").and_then(JsonValue::as_str) {
        Some("null") => crate::yao::Type::Nil,
        Some("boolean") => crate::yao::Type::Bool,
        Some("integer") => crate::yao::Type::Int,
        Some("number") => crate::yao::Type::Float,
        Some("string") => crate::yao::Type::String,
        Some("array") => crate::yao::Type::List(Box::new(
            schema
                .get("items")
                .map(yao_type_from_json_schema)
                .unwrap_or(crate::yao::Type::Json),
        )),
        Some("object") => crate::yao::Type::Map(Box::new(crate::yao::Type::Json)),
        _ => crate::yao::Type::Json,
    }
}

fn objective_transition_result_type() -> crate::yao::Type {
    use crate::yao::Type;
    Type::StructuralRecord(BTreeMap::from([
        ("status".into(), Type::String),
        ("proposal_id".into(), Type::String),
        ("objective_id".into(), Type::Json),
        ("before_revision".into(), Type::Json),
        ("after_revision".into(), Type::Json),
        ("objective_status".into(), Type::String),
        ("detail".into(), Type::Json),
    ]))
}

pub(crate) fn runtime_environment_type() -> crate::yao::Type {
    crate::yao::Type::StructuralRecord(BTreeMap::from([
        ("agent".to_string(), crate::yao::Type::Ref("Agent".into())),
        (
            "evaluation".to_string(),
            crate::yao::Type::Ref("Evaluation".into()),
        ),
        (
            "context".to_string(),
            crate::yao::Type::Ref("Context".into()),
        ),
        (
            "objective".to_string(),
            crate::yao::Type::Option(Box::new(crate::yao::Type::Ref("Objective".into()))),
        ),
        (
            "harness".to_string(),
            crate::yao::Type::Option(Box::new(crate::yao::Type::Ref("HarnessBinding".into()))),
        ),
        (
            "capabilities".to_string(),
            crate::yao::Type::Ref("CapabilitySet".into()),
        ),
        (
            "principal".to_string(),
            crate::yao::Type::Option(Box::new(crate::yao::Type::Ref("Principal".into()))),
        ),
        (
            "execution_target".to_string(),
            crate::yao::Type::Option(Box::new(crate::yao::Type::Ref("ExecutionTarget".into()))),
        ),
    ]))
}

/// Parses only the stable program envelope.
///
/// Harness loading can use this without a live tool registry. Full operator,
/// schema and deployment-gate validation still happens before activation.
pub fn inspect_program_source(source: &str) -> Result<ProgramHeader, EvalError> {
    let root = crate::yao::parse_one(source, crate::yao::ParseLimits::default()).map_err(
        |diagnostic| EvalError {
            message: format!("program is not valid Yao source: {diagnostic}"),
            diagnostic: Some(Box::new(diagnostic)),
        },
    )?;
    let items = root.as_list().ok_or_else(|| {
        EvalError::from("program root must explicitly be eval or infer".to_string())
    })?;
    let owner = match items.first().and_then(crate::yao::Expr::as_symbol) {
        Some("eval") => EvaluationOwner::Runtime,
        Some("infer") => EvaluationOwner::Model,
        Some(other) => {
            return Err(EvalError::from(format!(
                "unknown Yao program root '{other}'; use an explicit (eval ...) or (infer ...) root"
            )))
        }
        None => {
            return Err(EvalError::from(
                "Yao program root is missing its evaluator name".to_string(),
            ))
        }
    };
    if items.get(1).is_some_and(|item| {
        item.as_list()
            .and_then(|parts| parts.first())
            .and_then(crate::yao::Expr::as_symbol)
            == Some("version")
    }) {
        return Err(EvalError::from(
            "Yao source does not support an in-band version declaration; remove (version ...)"
                .to_string(),
        ));
    }
    let declared_tools = items
        .get(1)
        .and_then(crate::yao::Expr::as_list)
        .filter(|parts| parts.first().and_then(crate::yao::Expr::as_symbol) == Some("requires"))
        .map(parse_typed_requires_tools)
        .transpose()?;
    Ok(ProgramHeader {
        owner,
        declared_tools,
    })
}

fn parse_typed_requires_tools(items: &[crate::yao::Expr]) -> Result<Vec<String>, EvalError> {
    let mut tools = None;
    for clause in &items[1..] {
        let parts = clause.as_list().ok_or_else(|| {
            EvalError::from("every (requires ...) declaration must be a list".to_string())
        })?;
        if parts.first().and_then(crate::yao::Expr::as_symbol) != Some("tools") {
            continue;
        }
        if tools.is_some() {
            return Err(EvalError::from(
                "(requires ...) cannot declare tools more than once".to_string(),
            ));
        }
        let mut declared = Vec::new();
        for tool in &parts[1..] {
            let name = tool.as_symbol().ok_or_else(|| {
                EvalError::from("(tools ...) may contain only tool names".to_string())
            })?;
            declared.push(name.to_string());
        }
        tools = Some(declared);
    }
    Ok(tools.unwrap_or_default())
}

/// Reads the explicit evaluator root and its optional capability narrowing.
///
/// The outer `(eval ...)` / `(infer ...)` is intentionally mandatory.  The
/// same inner tree can otherwise change owner merely by being wrapped in
/// `seq`, which makes persistence and failure semantics impossible to inspect.
#[cfg(test)]
fn split_program(
    forms: Vec<SExpr>,
) -> Result<(EvaluationOwner, Option<Vec<String>>, SExpr), EvalError> {
    let [form] = forms.as_slice() else {
        return err(
            "Yao program must have exactly one explicit root: (eval ...) or (infer ...)"
                .to_string(),
        );
    };
    let SExpr::List(items) = form else {
        return err("Yao program root must be (eval ...) or (infer ...)".to_string());
    };
    let Some(SExpr::Atom(root_name)) = items.first() else {
        return err("Yao program root is missing its evaluator name".to_string());
    };
    let owner = match root_name.as_str() {
        "eval" => EvaluationOwner::Runtime,
        "infer" => EvaluationOwner::Model,
        other => {
            return err(format!(
                "unknown Yao program root '{other}'; use an explicit (eval ...) or (infer ...) root"
            ))
        }
    };

    let mut body = items[1..].to_vec();
    let declared = match body.first() {
        Some(SExpr::List(requires))
            if requires.first() == Some(&SExpr::Atom("requires".to_string())) =>
        {
            let declared = parse_requires(requires)?;
            body.remove(0);
            Some(declared)
        }
        _ => None,
    };

    let root = match owner {
        EvaluationOwner::Runtime => {
            let [root] = body.as_slice() else {
                return err(
                    "(eval ...) must contain exactly one body after optional (requires ...); combine multiple steps with (seq ...)"
                        .to_string(),
                );
            };
            root.clone()
        }
        EvaluationOwner::Model => {
            if body.is_empty() {
                return err("(infer ...) requires exactly one Yao BODY".to_string());
            }
            let mut infer = Vec::with_capacity(body.len() + 1);
            infer.push(SExpr::Atom("infer".to_string()));
            infer.extend(body);
            SExpr::List(infer)
        }
    };
    Ok((owner, declared, root))
}

#[cfg(test)]
fn parse_requires(items: &[SExpr]) -> Result<Vec<String>, EvalError> {
    let mut declared = None;
    for clause in &items[1..] {
        let SExpr::List(parts) = clause else {
            return err("every item in (requires ...) must be a list".to_string());
        };
        let Some(SExpr::Atom(name)) = parts.first() else {
            return err("(requires ...) item is missing its name".to_string());
        };
        match name.as_str() {
            "tools" => {
                if declared.is_some() {
                    return err("(requires ...) may declare (tools ...) only once".to_string());
                }
                let mut tools = Vec::new();
                for item in &parts[1..] {
                    let SExpr::Atom(tool) = item else {
                        return err("(requires (tools ...)) accepts only atomic tool names".to_string());
                    };
                    if !tools.contains(tool) {
                        tools.push(tool.clone());
                    }
                }
                declared = Some(tools);
            }
            other => {
                return err(format!(
                    "unknown requires item '({other} ...)' in this version; available item: (tools ...)"
                ))
            }
        }
    }
    Ok(declared.unwrap_or_default())
}

/// What the walk learns about a program, for the caller to settle capability
/// before evaluation starts.
#[derive(Default)]
#[cfg(test)]
struct ProgramFacts {
    tools: Vec<String>,
}

#[derive(Default)]
#[cfg(test)]
struct Scope {
    bound: Vec<String>,
}

#[cfg(test)]
impl Scope {
    fn contains(&self, name: &str) -> bool {
        self.bound.iter().any(|item| item == name)
    }
}

#[cfg(test)]
fn operator_of(expr: &SExpr) -> Result<(&str, &[SExpr]), EvalError> {
    let SExpr::List(items) = expr else {
        return err(format!(
            "expected an (operator ...) expression, found atom '{expr}'"
        ));
    };
    let Some(SExpr::Atom(name)) = items.first() else {
        return err("the first expression item must be an operator name".to_string());
    };
    Ok((name.as_str(), &items[1..]))
}

#[cfg(test)]
fn check(
    expr: &SExpr,
    depth: usize,
    scope: &mut Scope,
    registry: &Registry,
    gate: &dyn ToolGate,
    facts: &mut ProgramFacts,
) -> Result<(), EvalError> {
    if depth > MAX_PROGRAM_DEPTH {
        return err(format!(
            "program nesting exceeds {MAX_PROGRAM_DEPTH} levels; split it into multiple eval programs"
        ));
    }
    // An atom in expression position is self-evaluating. Without this a
    // program could bind a value but never yield one: `seq` returns its last
    // step, and every operator that can end a program returns something other
    // than the binding the program was written to produce.
    if matches!(expr, SExpr::Atom(_)) {
        return check_value(expr, scope);
    }
    let (operator, args) = operator_of(expr)?;
    if names_with(Availability::LlmOnly).contains(&operator) {
        return err(format!(
            "operator '{operator}' is reserved for model-owned evaluation and is unavailable in Runtime-submitted programs; available operators: {}.",
            evaluable_names().join(", ")
        ));
    }
    match operator {
        "seq" => {
            if args.is_empty() {
                return err("(seq ...) requires at least one step".to_string());
            }
            for step in args {
                check(step, depth + 1, scope, registry, gate, facts)?;
            }
            Ok(())
        }
        "bind" => {
            let [SExpr::Atom(name), value] = args else {
                return err("(bind NAME EXPR) requires one name and one expression".to_string());
            };
            if name.starts_with('$') {
                return err(format!(
                    "the name in (bind {name} ...) must not include '$'; use ${} only when referencing it",
                    name.trim_start_matches('$')
                ));
            }
            check(value, depth + 1, scope, registry, gate, facts)?;
            if scope.contains(name) {
                // Single assignment keeps the data dependencies of a program
                // readable straight off the tree.
                return err(format!(
                    "binding '{name}' cannot be shadowed; choose another name"
                ));
            }
            scope.bound.push(name.clone());
            Ok(())
        }
        "if" => {
            let [condition, when_true, when_false] = args else {
                return err("(if COND THEN ELSE) requires three operands".to_string());
            };
            check_value(condition, scope)?;
            // Branches are checked in a copy of the scope: a binding made in a
            // branch that is not taken must not be visible afterwards.
            for branch in [when_true, when_false] {
                let mut branch_scope = Scope {
                    bound: scope.bound.clone(),
                };
                check(branch, depth + 1, &mut branch_scope, registry, gate, facts)?;
            }
            Ok(())
        }
        "fallback" => {
            let [primary, backup] = args else {
                return err("(fallback PRIMARY BACKUP) requires two operands".to_string());
            };
            for branch in [primary, backup] {
                let mut branch_scope = Scope {
                    bound: scope.bound.clone(),
                };
                check(branch, depth + 1, &mut branch_scope, registry, gate, facts)?;
            }
            Ok(())
        }
        "map" => {
            let [collection, SExpr::Atom(element), body] = args else {
                return err("(map $COLLECTION ELEMENT BODY) requires three operands".to_string());
            };
            check_value(collection, scope)?;
            if element.starts_with('$') {
                return err(format!(
                    "the element name in (map ... {element} ...) must not include '$'; use ${} only when referencing it in BODY",
                    element.trim_start_matches('$')
                ));
            }
            let mut body_scope = Scope {
                bound: scope.bound.clone(),
            };
            body_scope.bound.push(element.clone());
            check(body, depth + 1, &mut body_scope, registry, gate, facts)?;
            Ok(())
        }
        "call" => {
            let Some(SExpr::Atom(tool)) = args.first() else {
                return err("(call tool argument...) is missing the tool name".to_string());
            };
            if !gate.is_callable(tool) {
                return err(gate.describe_refusal(tool));
            }
            if registry.get(tool).is_none() {
                return err(format!("tool '{tool}' does not exist"));
            }
            check_call_arguments(tool, &args[1..], scope)?;
            if !facts.tools.iter().any(|seen| seen == tool) {
                facts.tools.push(tool.clone());
            }
            Ok(())
        }
        other => err(format!(
            "unknown operator '{other}'; operators available in eval programs: {}.",
            evaluable_names().join(", ")
        )),
    }
}

#[cfg(test)]
fn check_call_arguments(tool: &str, args: &[SExpr], scope: &Scope) -> Result<(), EvalError> {
    check_pair_arguments(&format!("call {tool}"), args, scope)
}

/// Arguments are the language's own idiom for named data: `(name value...)`
/// lists, exactly as Kernel, Mind and the protocol render everything else.
/// Multiple values under one name form an array.
#[cfg(test)]
fn check_pair_arguments(form: &str, args: &[SExpr], scope: &Scope) -> Result<(), EvalError> {
    let mut seen = HashSet::new();
    for argument in args {
        let SExpr::List(items) = argument else {
            return err(format!(
                "every argument to ({form} ...) must be a (name value...) list; found '{argument}'"
            ));
        };
        let Some(SExpr::Atom(name)) = items.first() else {
            return err(format!(
                "the first item in each ({form} ...) argument must be its name"
            ));
        };
        if items.len() < 2 {
            return err(format!("({form} ... ({name})) is missing its value"));
        }
        if !seen.insert(name.clone()) {
            return err(format!(
                "({form} ...) specifies '({name} ...)' more than once"
            ));
        }
        for value in &items[1..] {
            check_value(value, scope)?;
        }
    }
    Ok(())
}

/// A value position accepts a literal or a `$name` reference to something an
/// earlier `bind` produced.
#[cfg(test)]
fn check_value(expr: &SExpr, scope: &Scope) -> Result<(), EvalError> {
    match expr {
        SExpr::Atom(atom) => {
            let Some(reference) = atom.strip_prefix('$') else {
                return Ok(());
            };
            let name = reference.split('.').next().unwrap_or_default();
            if name.is_empty() {
                return err("'$' must be followed by a binding name".to_string());
            }
            if !scope.contains(name) {
                return err(format!(
                    "reference '${name}' is unbound; bind it first with (bind {name} ...)"
                ));
            }
            Ok(())
        }
        SExpr::List(_) => err(format!(
            "value position accepts only a literal or $binding reference, not subexpression '{expr}'"
        )),
    }
}

#[cfg(test)]
fn lower_value(expr: &SExpr) -> Result<PlanValue, EvalError> {
    let SExpr::Atom(atom) = expr else {
        return err(format!(
            "value position does not accept subexpression '{expr}'"
        ));
    };
    Ok(match atom.strip_prefix('$') {
        Some(reference) => PlanValue::Reference(reference.to_string()),
        None => PlanValue::Literal(atom.clone()),
    })
}

#[cfg(test)]
fn lower_arguments(args: &[SExpr]) -> Result<Vec<PlanArgument>, EvalError> {
    args.iter()
        .map(|argument| {
            let SExpr::List(items) = argument else {
                return err(format!(
                    "argument must be a (name value...) list; found '{argument}'"
                ));
            };
            let Some(SExpr::Atom(name)) = items.first() else {
                return err("the first item in an argument list must be its name".to_string());
            };
            let values = items[1..]
                .iter()
                .map(lower_value)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(PlanArgument {
                name: name.clone(),
                values,
            })
        })
        .collect()
}

#[cfg(test)]
fn lower_expr(expr: &SExpr) -> Result<PlanNode, EvalError> {
    if matches!(expr, SExpr::Atom(_)) {
        return Ok(PlanNode::Value {
            value: lower_value(expr)?,
        });
    }
    let (operator, args) = operator_of(expr)?;
    match operator {
        "seq" => Ok(PlanNode::Seq {
            steps: args.iter().map(lower_expr).collect::<Result<Vec<_>, _>>()?,
        }),
        "bind" => {
            let [SExpr::Atom(name), value] = args else {
                return err("malformed (bind NAME EXPR)".to_string());
            };
            Ok(PlanNode::Bind {
                name: name.clone(),
                value: Box::new(lower_expr(value)?),
            })
        }
        "if" => {
            let [condition, when_true, when_false] = args else {
                return err("malformed (if COND THEN ELSE)".to_string());
            };
            Ok(PlanNode::If {
                condition: lower_value(condition)?,
                when_true: Box::new(lower_expr(when_true)?),
                when_false: Box::new(lower_expr(when_false)?),
            })
        }
        "fallback" => {
            let [primary, backup] = args else {
                return err("malformed (fallback PRIMARY BACKUP)".to_string());
            };
            Ok(PlanNode::Fallback {
                primary: Box::new(lower_expr(primary)?),
                backup: Box::new(lower_expr(backup)?),
            })
        }
        "map" => {
            let [collection, SExpr::Atom(element), body] = args else {
                return err("malformed (map COLLECTION ELEMENT BODY)".to_string());
            };
            Ok(PlanNode::Map {
                collection: lower_value(collection)?,
                element: element.clone(),
                body: Box::new(lower_expr(body)?),
            })
        }
        "infer" => err(
            "fixed infer requests are not part of Yao; use typed (infer [(captures NAME...)] [(returns TYPE)] BODY) source"
                .to_string(),
        ),
        "call" => {
            let Some(SExpr::Atom(tool)) = args.first() else {
                return err("malformed (call TOOL ...)".to_string());
            };
            Ok(PlanNode::Call {
                tool: tool.clone(),
                arguments: lower_arguments(&args[1..])?,
            })
        }
        other => err(format!("unknown operator '{other}'")),
    }
}

/// The boundary back into the non-deterministic evaluator.
///
/// This is a seam, not a second model client: the implementation belongs to the
/// Orchestrator and must reach the model through the very path an ordinary turn
/// uses, so `infer` inherits provider admission, queueing and deadlines rather
/// than quietly acquiring its own. The trait exists only because this module
/// cannot depend on the Orchestrator that depends on it.
///
/// A canonical request carries the complete Yao BODY plus only the lexical
/// values explicitly authorized by `(captures ...)`. What these typed values
/// become in a provider request is the Orchestrator's business; the evaluator
/// does not assemble prompts.
#[async_trait::async_trait]
pub trait RuntimeInference: Send + Sync {
    /// `tools` is the already narrowed set for this Evaluation. Canonical
    /// complete-BODY requests derive it from statically named `call` effects.
    /// The host must offer no more than this set.
    async fn infer(
        &self,
        request: &JsonMap<String, JsonValue>,
        tools: Option<&[String]>,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>>;

    /// The admitted result type crosses the same ownership boundary as the
    /// BODY. Hosts that bind structured output must use this exact contract,
    /// not infer a return format from the parent's chat or reparse captures.
    /// Existing embedding hosts retain their original `infer` implementation.
    async fn infer_typed(
        &self,
        request: &JsonMap<String, JsonValue>,
        tools: Option<&[String]>,
        _result: &InferResultKind,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        self.infer(request, tools).await
    }
}

/// Runtime-owned effect emitted by the deterministic plan machine.
///
/// The machine never performs this work itself.  The Scheduler derives the
/// durable child identity from `(plan_execution_id, sequence)`, materializes
/// an Execution Job / Action Group / Evaluation, and only then records the
/// plan as waiting.  Replaying a suspended machine therefore yields the same
/// effect rather than executing it twice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PlanEffect {
    Call {
        sequence: u64,
        tool: String,
        arguments: JsonMap<String, JsonValue>,
    },
    Infer {
        sequence: u64,
        request: JsonMap<String, JsonValue>,
        tools: Option<Vec<String>>,
        result: InferResultKind,
    },
    Parallel {
        sequence: u64,
        branches: Vec<PlanParallelBranch>,
    },
    Program {
        sequence: u64,
        value: Box<PlanProgramValue>,
        machine: Box<PlanMachine>,
    },
    Host {
        sequence: u64,
        operation: String,
        arguments: JsonMap<String, JsonValue>,
        result: InferResultKind,
    },
}

/// One lexically scoped child of a typed `par` expression. Both the validated
/// Program and its initialized machine are persisted in the parent intent so
/// branch materialization is deterministic after any crash window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanParallelBranch {
    pub name: String,
    pub program: Program,
    pub machine: PlanMachine,
}

impl PlanEffect {
    pub fn sequence(&self) -> u64 {
        match self {
            Self::Call { sequence, .. }
            | Self::Infer { sequence, .. }
            | Self::Parallel { sequence, .. }
            | Self::Program { sequence, .. }
            | Self::Host { sequence, .. } => *sequence,
        }
    }

    fn failure(&self, message: impl std::fmt::Display) -> String {
        match self {
            Self::Call { tool, .. } => format!("(call {tool} ...) failed: {message}"),
            Self::Infer { .. } => format!("(infer ...) failed: {message}"),
            Self::Parallel { .. } => format!("(par ...) failed: {message}"),
            Self::Program { .. } => format!("(run ...) failed: {message}"),
            Self::Host { operation, .. } => {
                format!("host operation '{operation}' failed: {message}")
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanAdvance {
    Suspended(PlanEffect),
    Complete(JsonValue),
    Failed(EvalError),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PlanBudget {
    calls_left: usize,
    infers_left: usize,
    #[serde(default = "default_programs_left")]
    programs_left: usize,
}

const fn default_programs_left() -> usize {
    MAX_PROGRAM_VALUE_NESTING
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum MachineSignal {
    Value { value: JsonValue },
    Failure { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum MachineTerminal {
    Complete { value: JsonValue },
    Failed { message: String },
}

/// Provenance of an unchanged value returned by one infer effect. This is
/// computed by the evaluator, not by comparing text or trusting model tags.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValueProvenance {
    pub effect_sequence: u64,
    pub path: Vec<String>,
}

/// Serializable continuation frames.  No frame contains a Future, tool
/// implementation, model client or database connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum MachineFrame {
    Eval {
        node: PlanNode,
    },
    Seq {
        steps: Vec<PlanNode>,
        next: usize,
    },
    Bind {
        name: String,
    },
    RestoreScope {
        saved_env: HashMap<String, JsonValue>,
        #[serde(default)]
        saved_provenance: HashMap<String, ValueProvenance>,
    },
    FallbackPrimary {
        backup: PlanNode,
        saved_env: HashMap<String, JsonValue>,
    },
    MapItem {
        items: Vec<JsonValue>,
        next: usize,
        element: String,
        body: PlanNode,
        results: Vec<JsonValue>,
        saved_env: HashMap<String, JsonValue>,
    },
    TypedEval {
        expression: crate::yao::HirExpr,
    },
    /// Entry frame for a model-owned Program Value.  A standalone top-level
    /// `infer` is already inside an Evaluation and therefore carries no
    /// nested-infer Effect in Yao HIR.  `run` changes that perspective: this
    /// frame turns the ownership boundary into one formal child Evaluation.
    TypedModelRoot {
        expression: crate::yao::HirExpr,
    },
    TypedSeq {
        steps: Vec<crate::yao::HirExpr>,
        next: usize,
    },
    TypedBind {
        name: String,
    },
    TypedFallbackPrimary {
        backup: crate::yao::HirExpr,
        saved_env: HashMap<String, JsonValue>,
        #[serde(default)]
        saved_provenance: HashMap<String, ValueProvenance>,
    },
    TypedMapItem {
        items: Vec<JsonValue>,
        next: usize,
        element: String,
        body: crate::yao::HirExpr,
        results: Vec<JsonValue>,
        saved_env: HashMap<String, JsonValue>,
        #[serde(default)]
        saved_provenance: HashMap<String, ValueProvenance>,
    },
}

/// Durable deterministic control state of one admitted Yao program.
///
/// `PlanMachine` is the `state_json` stored by `PlanExecution`.  Calling
/// [`PlanMachine::advance`] is pure control work until it returns
/// [`PlanAdvance::Suspended`].  The pending effect remains embedded in the
/// state until a causally matching result is supplied, which is what makes
/// process restart and lease takeover safe.  An `eval` root advances through
/// Runtime-owned control.  An `infer` root immediately suspends at a formal
/// child Evaluation, so the machine persists and joins model-owned work
/// without pretending to evaluate it deterministically.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanMachine {
    frames: Vec<MachineFrame>,
    env: HashMap<String, JsonValue>,
    signal: Option<MachineSignal>,
    #[serde(default)]
    value_provenance: Option<ValueProvenance>,
    #[serde(default)]
    binding_provenance: HashMap<String, ValueProvenance>,
    pending: Option<PlanEffect>,
    terminal: Option<MachineTerminal>,
    declared_tools: Option<Vec<String>>,
    budget: PlanBudget,
    next_effect_sequence: u64,
    /// Named type definitions are part of the validated artifact and must be
    /// present after restart for `decode`, `match`, and typed infer results.
    #[serde(default)]
    typed_definitions: BTreeMap<String, crate::yao::TypeDefinition>,
}

impl PlanMachine {
    pub fn new(program: &Program) -> Result<Self, EvalError> {
        let typed_definitions = match &program.root {
            PlanNode::Typed { program } => program.types.clone(),
            _ => BTreeMap::new(),
        };
        let frames = match (&program.owner, &program.root) {
            (EvaluationOwner::Model, PlanNode::Typed { program }) => {
                if !matches!(&program.body.kind, crate::yao::HirKind::InferBody { .. }) {
                    return err(
                        "model-owned Yao Program does not contain an infer root after validation"
                            .to_string(),
                    );
                }
                vec![MachineFrame::TypedModelRoot {
                    expression: program.body.clone(),
                }]
            }
            _ => vec![MachineFrame::Eval {
                node: program.root.clone(),
            }],
        };
        Ok(Self {
            frames,
            env: HashMap::new(),
            signal: None,
            value_provenance: None,
            binding_provenance: HashMap::new(),
            pending: None,
            terminal: None,
            declared_tools: program.declared.clone(),
            budget: PlanBudget {
                calls_left: MAX_PROGRAM_CALLS,
                infers_left: MAX_PROGRAM_INFERS,
                programs_left: MAX_PROGRAM_VALUE_NESTING,
            },
            next_effect_sequence: 1,
            typed_definitions,
        })
    }

    pub fn pending_effect(&self) -> Option<&PlanEffect> {
        self.pending.as_ref()
    }

    /// Installs the non-forgeable, Evaluation-bound Runtime snapshot before a
    /// root machine is persisted. Rebinding is rejected so a resumed Plan
    /// cannot silently change authority or causal identity.
    pub fn bind_runtime_environment(&mut self, value: JsonValue) -> Result<(), EvalError> {
        if self.env.contains_key("runtime") {
            return err("Plan Machine runtime environment is already bound".to_string());
        }
        let span = crate::yao::SourceSpan::empty(crate::yao::SourceLocation::start());
        let value = crate::yao::decode_value(
            &runtime_environment_type(),
            value,
            &self.typed_definitions,
            span,
        )
        .map_err(|error| {
            EvalError::from(format!(
                "runtime environment does not satisfy the Profile type: {error}"
            ))
        })?;
        self.env.insert("runtime".to_string(), value);
        Ok(())
    }

    fn runtime_environment(&self) -> Option<JsonValue> {
        self.env.get("runtime").cloned()
    }

    pub fn runtime_reference_id(&self, field: &str) -> Option<String> {
        let runtime = self.env.get("runtime")?;
        let value = crate::yao::structural_record_field(runtime, field)?;
        crate::yao::reference_view(value).map(|(_, id)| id.to_string())
    }

    fn typed_parallel_branch(
        &self,
        name: String,
        body: crate::yao::HirExpr,
        budget: PlanBudget,
    ) -> PlanParallelBranch {
        let encoded = serde_json::to_vec(&body).unwrap_or_default();
        let source_hash = format!("sha256:{:x}", Sha256::digest(&encoded));
        let requirements = crate::yao::sema::Requirements {
            tools: self
                .declared_tools
                .as_ref()
                .map(|tools| tools.iter().cloned().collect()),
            effects: Some(body.effects.clone()),
            objects: None,
        };
        let typed = crate::yao::Program {
            language_version: crate::yao::TYPED_IR_SCHEMA_VERSION.to_string(),
            owner: crate::yao::EvaluationOwner::Runtime,
            requirements,
            types: self.typed_definitions.clone(),
            output: body.ty.clone(),
            effects: body.effects.clone(),
            body: body.clone(),
            canonical_source: format!("(generated-par-branch {name} {source_hash})"),
            source_hash,
        };
        let tools = body
            .effects
            .iter()
            .filter_map(|effect| match effect {
                crate::yao::Effect::Tool(tool) => Some(tool.clone()),
                _ => None,
            })
            .collect();
        let program = Program {
            owner: EvaluationOwner::Runtime,
            root: PlanNode::Typed {
                program: Box::new(typed),
            },
            tools,
            declared: self.declared_tools.clone(),
        };
        let machine = Self {
            frames: vec![MachineFrame::TypedEval { expression: body }],
            env: self.env.clone(),
            signal: None,
            value_provenance: None,
            binding_provenance: self.binding_provenance.clone(),
            pending: None,
            terminal: None,
            declared_tools: self.declared_tools.clone(),
            budget,
            next_effect_sequence: 1,
            typed_definitions: self.typed_definitions.clone(),
        };
        PlanParallelBranch {
            name,
            program,
            machine,
        }
    }

    /// Highest effect sequence that may already have produced an external
    /// artifact while recovering data written by an older Runtime.
    ///
    /// Normally `next_effect_sequence - 1` is the last issued effect.  The
    /// ceiling deliberately includes `next_effect_sequence`: older builds
    /// could persist a tool output before the Plan state checkpoint failed
    /// with SQLITE_BUSY, leaving the durable machine one sequence behind.
    pub fn effect_sequence_recovery_ceiling(&self) -> u64 {
        self.next_effect_sequence.max(1)
    }

    /// Durable budget projection stored beside the complete machine state.
    ///
    /// `state_json` remains self-contained; this smaller projection exists so
    /// schedulers and diagnostics can inspect remaining cost without decoding
    /// the private continuation-frame schema.
    pub fn budget_json(&self) -> Result<JsonValue, EvalError> {
        serde_json::to_value(&self.budget)
            .map_err(|error| EvalError::from(format!("failed to serialize Plan budget: {error}")))
    }

    /// Continues deterministic evaluation until completion, failure or the
    /// next Kernel-owned effect boundary.
    pub fn advance(&mut self, registry: &Registry) -> PlanAdvance {
        if let Some(terminal) = &self.terminal {
            return terminal.clone().into();
        }
        if let Some(effect) = &self.pending {
            return PlanAdvance::Suspended(effect.clone());
        }

        loop {
            if self.frames.is_empty() {
                let terminal = match self.signal.take() {
                    Some(MachineSignal::Value { value }) => MachineTerminal::Complete { value },
                    Some(MachineSignal::Failure { message }) => MachineTerminal::Failed { message },
                    None => MachineTerminal::Failed {
                        message: "Plan Machine has neither a pending frame nor a result"
                            .to_string(),
                    },
                };
                self.terminal = Some(terminal.clone());
                return terminal.into();
            }

            let frame = self.frames.pop().expect("checked above");
            match frame {
                MachineFrame::Eval { node } => {
                    if self.signal.is_some() {
                        return self.fail_internal("Plan Machine attempted to evaluate a new node after producing a result");
                    }
                    match node {
                        PlanNode::Typed { program } => {
                            self.typed_definitions = program.types.clone();
                            self.frames.push(MachineFrame::TypedEval {
                                expression: program.body,
                            });
                        }
                        PlanNode::Value { value } => match resolve_value(&value, &self.env) {
                            Ok(value) => self.signal = Some(MachineSignal::Value { value }),
                            Err(error) => self.raise(error),
                        },
                        PlanNode::Seq { steps } => {
                            let Some(first) = steps.first().cloned() else {
                                self.raise(EvalError::from(
                                    "seq in Plan IR must not be empty; validator failed to preserve the boundary".to_string(),
                                ));
                                continue;
                            };
                            self.frames.push(MachineFrame::Seq {
                                steps,
                                next: 1,
                            });
                            self.frames.push(MachineFrame::Eval { node: first });
                        }
                        PlanNode::Bind { name, value } => {
                            self.frames.push(MachineFrame::Bind { name });
                            self.frames.push(MachineFrame::Eval { node: *value });
                        }
                        PlanNode::If {
                            condition,
                            when_true,
                            when_false,
                        } => match resolve_value(&condition, &self.env) {
                            Ok(condition) => {
                                let selected = if truthy(&condition) {
                                    *when_true
                                } else {
                                    *when_false
                                };
                                self.frames.push(MachineFrame::RestoreScope {
                                    saved_env: self.env.clone(),
                                    saved_provenance: self.binding_provenance.clone(),
                                });
                                self.frames.push(MachineFrame::Eval { node: selected });
                            }
                            Err(error) => self.raise(error),
                        },
                        PlanNode::Fallback { primary, backup } => {
                            self.frames.push(MachineFrame::FallbackPrimary {
                                backup: *backup,
                                saved_env: self.env.clone(),
                            });
                            self.frames.push(MachineFrame::Eval { node: *primary });
                        }
                        PlanNode::Map {
                            collection,
                            element,
                            body,
                        } => match resolve_value(&collection, &self.env) {
                            Ok(JsonValue::Array(items)) if items.len() <= MAX_MAP_ELEMENTS => {
                                if items.is_empty() {
                                    self.signal = Some(MachineSignal::Value {
                                        value: JsonValue::Array(Vec::new()),
                                    });
                                    continue;
                                }
                                let saved_env = self.env.clone();
                                self.env.insert(element.clone(), items[0].clone());
                                self.frames.push(MachineFrame::MapItem {
                                    items,
                                    next: 1,
                                    element,
                                    body: *body.clone(),
                                    results: Vec::new(),
                                    saved_env,
                                });
                                self.frames.push(MachineFrame::Eval { node: *body });
                            }
                            Ok(JsonValue::Array(items)) => self.raise(EvalError::from(format!(
                                "(map ...) collection has {} elements, exceeding the per-map limit of {MAX_MAP_ELEMENTS}; narrow it first",
                                items.len()
                            ))),
                            Ok(other) => self.raise(EvalError::from(format!(
                                "(map ...) can iterate only an array; found {}",
                                type_name(&other)
                            ))),
                            Err(error) => self.raise(error),
                        },
                        PlanNode::Call { tool, arguments } => {
                            if self.budget.calls_left == 0 {
                                self.raise(EvalError::from(format!(
                                    "program exceeds the tool-call limit of {MAX_PROGRAM_CALLS}"
                                )));
                                continue;
                            }
                            let Some(runtime_tool) = registry.get(&tool) else {
                                self.raise(EvalError::from(format!("tool '{tool}' does not exist")));
                                continue;
                            };
                            let schema = runtime_tool.definition().parameters.clone();
                            match build_arguments(&arguments, &self.env, Some(&schema)) {
                                Ok(arguments) => {
                                    self.budget.calls_left -= 1;
                                    let effect = PlanEffect::Call {
                                        sequence: self.take_effect_sequence(),
                                        tool,
                                        arguments,
                                    };
                                    self.pending = Some(effect.clone());
                                    return PlanAdvance::Suspended(effect);
                                }
                                Err(error) => self.raise(error),
                            }
                        }
                    }
                }
                MachineFrame::TypedEval { expression } => {
                    if self.signal.is_some() {
                        return self.fail_internal(
                            "Plan Machine attempted to evaluate typed HIR after producing a result",
                        );
                    }
                    if let Some(advance) = self.advance_typed(expression, registry) {
                        return advance;
                    }
                }
                MachineFrame::TypedModelRoot { mut expression } => {
                    if self.signal.is_some() {
                        return self.fail_internal(
                            "Plan Machine attempted to enter a model-owned root after producing a result",
                        );
                    }
                    // Program Value execution crosses into a new formal
                    // Evaluation even though standalone model-owned HIR does
                    // not count its own root as a nested infer Effect.
                    expression.effects.insert(crate::yao::Effect::Infer);
                    if let Some(advance) = self.advance_typed(expression, registry) {
                        return advance;
                    }
                }
                MachineFrame::Seq { steps, next } => {
                    let Some(signal) = self.signal.take() else {
                        return self
                            .fail_internal("seq continuation is missing the previous step result");
                    };
                    match signal {
                        failure @ MachineSignal::Failure { .. } => {
                            self.signal = Some(failure);
                        }
                        value @ MachineSignal::Value { .. } if next >= steps.len() => {
                            self.signal = Some(value);
                        }
                        MachineSignal::Value { .. } => {
                            let node = steps[next].clone();
                            self.frames.push(MachineFrame::Seq {
                                steps,
                                next: next + 1,
                            });
                            self.frames.push(MachineFrame::Eval { node });
                        }
                    }
                }
                MachineFrame::Bind { name } => {
                    let Some(signal) = self.signal.take() else {
                        return self.fail_internal("bind continuation is missing the bound value");
                    };
                    match signal {
                        MachineSignal::Value { value } => {
                            self.env.insert(name, value);
                            self.signal = Some(MachineSignal::Value {
                                value: JsonValue::Null,
                            });
                        }
                        failure @ MachineSignal::Failure { .. } => {
                            self.signal = Some(failure);
                        }
                    }
                }
                MachineFrame::RestoreScope {
                    saved_env,
                    saved_provenance,
                } => {
                    if self.signal.is_none() {
                        return self.fail_internal("local scope ended without a result");
                    }
                    self.env = saved_env;
                    self.binding_provenance = saved_provenance;
                }
                MachineFrame::FallbackPrimary { backup, saved_env } => {
                    let Some(signal) = self.signal.take() else {
                        return self.fail_internal("fallback primary is missing its result");
                    };
                    self.env = saved_env.clone();
                    match signal {
                        value @ MachineSignal::Value { .. } => self.signal = Some(value),
                        MachineSignal::Failure { .. } => {
                            self.frames.push(MachineFrame::RestoreScope {
                                saved_env,
                                saved_provenance: self.binding_provenance.clone(),
                            });
                            self.frames.push(MachineFrame::Eval { node: backup });
                        }
                    }
                }
                MachineFrame::MapItem {
                    items,
                    next,
                    element,
                    body,
                    mut results,
                    saved_env,
                } => {
                    let Some(signal) = self.signal.take() else {
                        return self.fail_internal("map body is missing its result");
                    };
                    self.env = saved_env.clone();
                    match signal {
                        MachineSignal::Failure { message } => {
                            self.signal = Some(MachineSignal::Failure { message });
                        }
                        MachineSignal::Value { value } => {
                            results.push(value);
                            if next >= items.len() {
                                self.signal = Some(MachineSignal::Value {
                                    value: JsonValue::Array(results),
                                });
                            } else {
                                self.env.insert(element.clone(), items[next].clone());
                                self.frames.push(MachineFrame::MapItem {
                                    items,
                                    next: next + 1,
                                    element,
                                    body: body.clone(),
                                    results,
                                    saved_env,
                                });
                                self.frames.push(MachineFrame::Eval { node: body });
                            }
                        }
                    }
                }
                MachineFrame::TypedSeq { steps, next } => {
                    let Some(signal) = self.signal.take() else {
                        return self.fail_internal(
                            "typed seq continuation is missing the previous step result",
                        );
                    };
                    match signal {
                        failure @ MachineSignal::Failure { .. } => self.signal = Some(failure),
                        value @ MachineSignal::Value { .. } if next >= steps.len() => {
                            self.signal = Some(value);
                        }
                        MachineSignal::Value { .. } => {
                            let expression = steps[next].clone();
                            self.frames.push(MachineFrame::TypedSeq {
                                steps,
                                next: next + 1,
                            });
                            self.frames.push(MachineFrame::TypedEval { expression });
                        }
                    }
                }
                MachineFrame::TypedBind { name } => {
                    let Some(signal) = self.signal.take() else {
                        return self
                            .fail_internal("typed bind continuation is missing the bound value");
                    };
                    match signal {
                        MachineSignal::Value { value } => {
                            if self.env.insert(name.clone(), value).is_some() {
                                self.raise(EvalError::from(format!(
                                    "typed binding '{name}' attempted to shadow an existing binding"
                                )));
                            } else {
                                if let Some(source) = self.value_provenance.take() {
                                    self.binding_provenance.insert(name, source);
                                }
                                self.signal = Some(MachineSignal::Value {
                                    value: JsonValue::Null,
                                });
                            }
                        }
                        failure @ MachineSignal::Failure { .. } => self.signal = Some(failure),
                    }
                }
                MachineFrame::TypedFallbackPrimary {
                    backup,
                    saved_env,
                    saved_provenance,
                } => {
                    let Some(signal) = self.signal.take() else {
                        return self.fail_internal("typed fallback primary is missing its result");
                    };
                    self.env = saved_env.clone();
                    self.binding_provenance = saved_provenance.clone();
                    match signal {
                        value @ MachineSignal::Value { .. } => self.signal = Some(value),
                        MachineSignal::Failure { .. } => {
                            self.value_provenance = None;
                            self.frames.push(MachineFrame::RestoreScope {
                                saved_env,
                                saved_provenance,
                            });
                            self.frames
                                .push(MachineFrame::TypedEval { expression: backup });
                        }
                    }
                }
                MachineFrame::TypedMapItem {
                    items,
                    next,
                    element,
                    body,
                    mut results,
                    saved_env,
                    saved_provenance,
                } => {
                    let Some(signal) = self.signal.take() else {
                        return self.fail_internal("typed map body is missing its result");
                    };
                    self.env = saved_env.clone();
                    self.binding_provenance = saved_provenance.clone();
                    match signal {
                        MachineSignal::Failure { message } => {
                            self.signal = Some(MachineSignal::Failure { message });
                        }
                        MachineSignal::Value { value } => {
                            self.value_provenance = None;
                            results.push(value);
                            if next >= items.len() {
                                self.signal = Some(MachineSignal::Value {
                                    value: JsonValue::Array(results),
                                });
                            } else {
                                self.env.insert(element.clone(), items[next].clone());
                                self.binding_provenance.remove(&element);
                                self.frames.push(MachineFrame::TypedMapItem {
                                    items,
                                    next: next + 1,
                                    element,
                                    body: body.clone(),
                                    results,
                                    saved_env,
                                    saved_provenance,
                                });
                                self.frames
                                    .push(MachineFrame::TypedEval { expression: body });
                            }
                        }
                    }
                }
            }
        }
    }

    /// Advances one typed HIR node. `None` means control returned to the
    /// deterministic frame loop; `Some` is a suspension or terminal integrity
    /// failure that must be returned immediately.
    fn advance_typed(
        &mut self,
        expression: crate::yao::HirExpr,
        registry: &Registry,
    ) -> Option<PlanAdvance> {
        if expression.effects.is_empty()
            && !matches!(
                expression.kind,
                crate::yao::HirKind::Seq { .. }
                    | crate::yao::HirKind::Bind { .. }
                    | crate::yao::HirKind::If { .. }
                    | crate::yao::HirKind::Match { .. }
                    | crate::yao::HirKind::FunctionApplication { .. }
                    | crate::yao::HirKind::Fallback { .. }
                    | crate::yao::HirKind::Map { .. }
            )
        {
            let source = self.provenance_for(&expression);
            match crate::yao::evaluate_pure(&expression, &mut self.env, &self.typed_definitions) {
                Ok(value) => {
                    self.value_provenance = source;
                    self.signal = Some(MachineSignal::Value { value });
                }
                Err(error) => self.raise(EvalError::from(format!("Yao value failure: {error}"))),
            }
            return None;
        }

        let span = expression.span;
        match expression.kind {
            crate::yao::HirKind::Seq { steps } => {
                let Some(first) = steps.first().cloned() else {
                    self.raise(EvalError::from(
                        "typed HIR seq must not be empty".to_string(),
                    ));
                    return None;
                };
                self.frames.push(MachineFrame::TypedSeq { steps, next: 1 });
                self.frames
                    .push(MachineFrame::TypedEval { expression: first });
            }
            crate::yao::HirKind::Bind { name, value } => {
                self.frames.push(MachineFrame::TypedBind { name });
                self.frames
                    .push(MachineFrame::TypedEval { expression: *value });
            }
            crate::yao::HirKind::If {
                condition,
                when_true,
                when_false,
            } => {
                match crate::yao::evaluate_pure(&condition, &mut self.env, &self.typed_definitions)
                {
                    Ok(JsonValue::Bool(value)) => {
                        let selected = if value { *when_true } else { *when_false };
                        self.frames.push(MachineFrame::RestoreScope {
                            saved_env: self.env.clone(),
                            saved_provenance: self.binding_provenance.clone(),
                        });
                        self.frames.push(MachineFrame::TypedEval {
                            expression: selected,
                        });
                    }
                    Ok(_) => self.raise(EvalError::from(
                        "typed if condition is not Bool at runtime".to_string(),
                    )),
                    Err(error) => {
                        self.raise(EvalError::from(format!("Yao value failure: {error}")))
                    }
                }
            }
            crate::yao::HirKind::Match { value, cases } => {
                let matched_source = self.provenance_for(&value);
                match crate::yao::evaluate_pure(&value, &mut self.env, &self.typed_definitions) {
                    Ok(value) => {
                        let Some((variant, fields)) = crate::yao::variant_view(&value) else {
                            self.raise(EvalError::from(
                                "typed match value is not a Yao union variant".to_string(),
                            ));
                            return None;
                        };
                        let Some(case) = cases.into_iter().find(|case| case.variant == variant)
                        else {
                            self.raise(EvalError::from(format!(
                                "typed match has no branch for variant '{variant}'"
                            )));
                            return None;
                        };
                        let saved_env = self.env.clone();
                        let saved_provenance = self.binding_provenance.clone();
                        for binding in case.bindings {
                            let Some(value) = fields.get(&binding.field).cloned() else {
                                self.raise(EvalError::from(format!(
                                    "variant '{variant}' is missing field '{}'",
                                    binding.field
                                )));
                                return None;
                            };
                            self.binding_provenance.remove(&binding.binding);
                            if let Some(mut source) = matched_source.clone() {
                                source.path.push(binding.field.clone());
                                self.binding_provenance
                                    .insert(binding.binding.clone(), source);
                            }
                            self.env.insert(binding.binding, value);
                        }
                        self.frames.push(MachineFrame::RestoreScope {
                            saved_env,
                            saved_provenance,
                        });
                        self.frames.push(MachineFrame::TypedEval {
                            expression: case.body,
                        });
                    }
                    Err(error) => {
                        self.raise(EvalError::from(format!("Yao value failure: {error}")))
                    }
                }
            }
            crate::yao::HirKind::Fallback { primary, backup } => {
                self.frames.push(MachineFrame::TypedFallbackPrimary {
                    backup: *backup,
                    saved_env: self.env.clone(),
                    saved_provenance: self.binding_provenance.clone(),
                });
                self.frames.push(MachineFrame::TypedEval {
                    expression: *primary,
                });
            }
            crate::yao::HirKind::Map {
                collection,
                element,
                body,
            } => {
                match crate::yao::evaluate_pure(&collection, &mut self.env, &self.typed_definitions)
                {
                    Ok(JsonValue::Array(items)) if items.len() <= MAX_MAP_ELEMENTS => {
                        self.value_provenance = None;
                        if items.is_empty() {
                            self.signal = Some(MachineSignal::Value {
                                value: JsonValue::Array(Vec::new()),
                            });
                        } else {
                            let saved_env = self.env.clone();
                            let saved_provenance = self.binding_provenance.clone();
                            self.binding_provenance.remove(&element);
                            self.env.insert(element.clone(), items[0].clone());
                            self.frames.push(MachineFrame::TypedMapItem {
                                items,
                                next: 1,
                                element,
                                body: *body.clone(),
                                results: Vec::new(),
                                saved_env,
                                saved_provenance,
                            });
                            self.frames
                                .push(MachineFrame::TypedEval { expression: *body });
                        }
                    }
                    Ok(JsonValue::Array(items)) => self.raise(EvalError::from(format!(
                        "typed map collection has {} elements, exceeding the limit of {MAX_MAP_ELEMENTS}",
                        items.len()
                    ))),
                    Ok(_) => self.raise(EvalError::from(
                        "typed map collection is not a List at runtime".to_string(),
                    )),
                    Err(error) => {
                        self.raise(EvalError::from(format!("Yao value failure: {error}")))
                    }
                }
            }
            crate::yao::HirKind::Call { tool, arguments } => {
                if self.budget.calls_left == 0 {
                    self.raise(EvalError::from(format!(
                        "program exceeds the tool-call limit of {MAX_PROGRAM_CALLS}"
                    )));
                    return None;
                }
                if registry.get(&tool).is_none() {
                    self.raise(EvalError::from(format!("tool '{tool}' does not exist")));
                    return None;
                }
                match build_typed_arguments(&arguments, &mut self.env, &self.typed_definitions) {
                    Ok(arguments) => {
                        self.budget.calls_left -= 1;
                        let effect = PlanEffect::Call {
                            sequence: self.take_effect_sequence(),
                            tool,
                            arguments,
                        };
                        self.pending = Some(effect.clone());
                        return Some(PlanAdvance::Suspended(effect));
                    }
                    Err(error) => self.raise(error),
                }
            }
            crate::yao::HirKind::FunctionApplication {
                function,
                arguments,
                parameters,
                body,
            } => {
                let local_provenance = arguments
                    .iter()
                    .filter_map(|argument| {
                        (argument.values.len() == 1)
                            .then(|| self.provenance_for(&argument.values[0]))
                            .flatten()
                            .map(|source| (argument.name.clone(), source))
                    })
                    .collect();
                match build_typed_arguments(&arguments, &mut self.env, &self.typed_definitions) {
                    Ok(mut arguments) => {
                        let saved_env = self.env.clone();
                        let saved_provenance = self.binding_provenance.clone();
                        let mut local = HashMap::new();
                        if let Some(runtime) = saved_env.get("runtime") {
                            local.insert("runtime".to_string(), runtime.clone());
                        }
                        for parameter in parameters {
                            let Some(value) = arguments.remove(&parameter) else {
                                self.raise(EvalError::from(format!(
                                "function '{function}' is missing linked argument '{parameter}'"
                            )));
                                return None;
                            };
                            local.insert(parameter, value);
                        }
                        if let Some(unexpected) = arguments.keys().next() {
                            self.raise(EvalError::from(format!(
                            "function '{function}' received unexpected linked argument '{unexpected}'"
                        )));
                            return None;
                        }
                        self.env = local;
                        self.binding_provenance = local_provenance;
                        self.frames.push(MachineFrame::RestoreScope {
                            saved_env,
                            saved_provenance,
                        });
                        self.frames
                            .push(MachineFrame::TypedEval { expression: *body });
                    }
                    Err(error) => self.raise(error),
                }
            }
            crate::yao::HirKind::InferBody {
                body,
                captures,
                result,
                source,
            } => {
                if self.budget.infers_left == 0 {
                    self.raise(EvalError::from(format!(
                        "program exceeds the infer limit of {MAX_PROGRAM_INFERS}"
                    )));
                    return None;
                }
                let tools = body
                    .effects
                    .iter()
                    .filter_map(|effect| match effect {
                        crate::yao::Effect::Tool(name) => Some(name.clone()),
                        _ => None,
                    })
                    .collect::<Vec<_>>();
                let mut captured_values = JsonMap::new();
                for name in captures {
                    let Some(value) = self.env.get(&name).cloned() else {
                        self.raise(EvalError::from(format!(
                            "infer capture '{name}' is unavailable at the ownership boundary"
                        )));
                        return None;
                    };
                    captured_values.insert(name, value);
                }
                let mut request =
                    JsonMap::from_iter([("program".to_string(), JsonValue::String(source))]);
                if !captured_values.is_empty() {
                    request.insert("captures".to_string(), JsonValue::Object(captured_values));
                }
                if !self.typed_definitions.is_empty() {
                    let definitions = match serde_json::to_value(&self.typed_definitions) {
                        Ok(definitions) => definitions,
                        Err(error) => {
                            self.raise(EvalError::from(format!(
                                "Yao type definitions cannot cross the infer boundary: {error}"
                            )));
                            return None;
                        }
                    };
                    request.insert("type_definitions".to_string(), definitions);
                }
                self.budget.infers_left -= 1;
                // The result type determines transport. Source syntax never
                // selects a different inference meaning or decoder.
                let json_result =
                    crate::yao::json::validate_json_type(&result, &self.typed_definitions).is_ok();
                let result = if json_result {
                    InferResultKind::Json {
                        ty: result,
                        definitions: self.typed_definitions.clone(),
                        span,
                    }
                } else {
                    InferResultKind::Yao {
                        ty: result,
                        definitions: self.typed_definitions.clone(),
                        span,
                    }
                };
                let effect = PlanEffect::Infer {
                    sequence: self.take_effect_sequence(),
                    request,
                    tools: Some(tools),
                    result,
                };
                self.pending = Some(effect.clone());
                return Some(PlanAdvance::Suspended(effect));
            }
            crate::yao::HirKind::Par { branches } => {
                let tool_branch_count = branches
                    .iter()
                    .filter(|branch| {
                        branch
                            .body
                            .effects
                            .iter()
                            .any(|effect| matches!(effect, crate::yao::Effect::Tool(_)))
                    })
                    .count();
                let infer_branch_count = branches
                    .iter()
                    .filter(|branch| branch.body.effects.contains(&crate::yao::Effect::Infer))
                    .count();
                let program_branch_count = branches
                    .iter()
                    .filter(|branch| {
                        branch
                            .body
                            .effects
                            .iter()
                            .any(|effect| matches!(effect, crate::yao::Effect::Program(_)))
                    })
                    .count();
                let calls_per_branch = self
                    .budget
                    .calls_left
                    .checked_div(tool_branch_count)
                    .unwrap_or(0);
                let infers_per_branch = self
                    .budget
                    .infers_left
                    .checked_div(infer_branch_count)
                    .unwrap_or(0);
                let programs_per_branch = self
                    .budget
                    .programs_left
                    .checked_div(program_branch_count)
                    .unwrap_or(0);
                self.budget.calls_left = self
                    .budget
                    .calls_left
                    .saturating_sub(calls_per_branch.saturating_mul(tool_branch_count));
                self.budget.infers_left = self
                    .budget
                    .infers_left
                    .saturating_sub(infers_per_branch.saturating_mul(infer_branch_count));
                self.budget.programs_left = self
                    .budget
                    .programs_left
                    .saturating_sub(programs_per_branch.saturating_mul(program_branch_count));
                let children = branches
                    .into_iter()
                    .map(|branch| {
                        let budget = PlanBudget {
                            calls_left: if branch
                                .body
                                .effects
                                .iter()
                                .any(|effect| matches!(effect, crate::yao::Effect::Tool(_)))
                            {
                                calls_per_branch
                            } else {
                                0
                            },
                            infers_left: if branch.body.effects.contains(&crate::yao::Effect::Infer)
                            {
                                infers_per_branch
                            } else {
                                0
                            },
                            programs_left: if branch
                                .body
                                .effects
                                .iter()
                                .any(|effect| matches!(effect, crate::yao::Effect::Program(_)))
                            {
                                programs_per_branch
                            } else {
                                0
                            },
                        };
                        self.typed_parallel_branch(branch.name, branch.body, budget)
                    })
                    .collect::<Vec<_>>();
                let effect = PlanEffect::Parallel {
                    sequence: self.take_effect_sequence(),
                    branches: children,
                };
                self.pending = Some(effect.clone());
                return Some(PlanAdvance::Suspended(effect));
            }
            crate::yao::HirKind::Run { program } => {
                if self.budget.programs_left == 0 {
                    self.raise(EvalError::from(format!(
                        "Program Value nesting exceeds the limit of {MAX_PROGRAM_VALUE_NESTING}"
                    )));
                    return None;
                }
                match crate::yao::evaluate_pure(&program, &mut self.env, &self.typed_definitions)
                    .map_err(|error| format!("Yao value failure: {error}"))
                    .and_then(|value| decode_program_value(&value))
                {
                    Ok(value) => {
                        self.budget.programs_left -= 1;
                        let mut child = match PlanMachine::new(&value.program) {
                            Ok(machine) => machine,
                            Err(error) => {
                                self.raise(error);
                                return None;
                            }
                        };
                        // Program Values are isolated from caller-local bindings,
                        // but inherit the same immutable Runtime authority snapshot.
                        if let Some(runtime) = self.runtime_environment() {
                            if let Err(error) = child.bind_runtime_environment(runtime) {
                                self.raise(error);
                                return None;
                            }
                        }
                        // Transfer the remaining aggregate ceilings to the
                        // child. v0.1 deliberately does not refund unused
                        // child budget after join; this is conservative and
                        // restart-stable.
                        child.budget = self.budget.clone();
                        self.budget.calls_left = 0;
                        self.budget.infers_left = 0;
                        self.budget.programs_left = 0;
                        let effect = PlanEffect::Program {
                            sequence: self.take_effect_sequence(),
                            value: Box::new(value),
                            machine: Box::new(child),
                        };
                        self.pending = Some(effect.clone());
                        return Some(PlanAdvance::Suspended(effect));
                    }
                    Err(error) => self.raise(EvalError::from(error)),
                }
            }
            crate::yao::HirKind::Host {
                operation,
                arguments,
            } => match build_typed_arguments(&arguments, &mut self.env, &self.typed_definitions) {
                Ok(arguments) => {
                    let effect = PlanEffect::Host {
                        sequence: self.take_effect_sequence(),
                        operation,
                        arguments,
                        result: InferResultKind::Yao {
                            ty: expression.ty,
                            definitions: self.typed_definitions.clone(),
                            span,
                        },
                    };
                    self.pending = Some(effect.clone());
                    return Some(PlanAdvance::Suspended(effect));
                }
                Err(error) => self.raise(error),
            },
            _ => self.raise(EvalError::from(
                "effectful marker appeared on a typed HIR node that cannot produce effects"
                    .to_string(),
            )),
        }
        None
    }

    /// Supplies the result of the exact pending effect.  The sequence is a
    /// causal fence: an old child completion cannot resume a newer suspension.
    pub fn resume_effect(
        &mut self,
        sequence: u64,
        outcome: Result<JsonValue, String>,
    ) -> Result<(), EvalError> {
        let Some(effect) = self.pending.as_ref() else {
            return err("Plan Machine is not waiting for an effect".to_string());
        };
        if effect.sequence() != sequence {
            return err(format!(
                "Plan effect sequence mismatch: expected {}, received {sequence}",
                effect.sequence()
            ));
        }
        let effect = self.pending.take().expect("checked above");
        self.value_provenance = (outcome.is_ok() && matches!(effect, PlanEffect::Infer { .. }))
            .then(|| ValueProvenance {
                effect_sequence: sequence,
                path: Vec::new(),
            });
        self.signal = Some(match outcome {
            Ok(value) => MachineSignal::Value { value },
            Err(message) => MachineSignal::Failure {
                message: effect.failure(message),
            },
        });
        Ok(())
    }

    fn take_effect_sequence(&mut self) -> u64 {
        let sequence = self.next_effect_sequence;
        self.next_effect_sequence = self.next_effect_sequence.saturating_add(1);
        sequence
    }

    fn raise(&mut self, error: EvalError) {
        self.value_provenance = None;
        self.signal = Some(MachineSignal::Failure {
            message: error.message,
        });
    }

    pub fn result_provenance(&self) -> Option<&ValueProvenance> {
        self.value_provenance.as_ref()
    }

    fn provenance_for(&self, expression: &crate::yao::HirExpr) -> Option<ValueProvenance> {
        match &expression.kind {
            crate::yao::HirKind::Reference { root, path } => {
                let mut source = self.binding_provenance.get(root)?.clone();
                source.path.extend(path.iter().flatten().cloned());
                Some(source)
            }
            crate::yao::HirKind::Get { value, field } => {
                let mut source = self.provenance_for(value)?;
                source.path.push(field.clone());
                Some(source)
            }
            _ => None,
        }
    }

    fn fail_internal(&mut self, message: impl Into<String>) -> PlanAdvance {
        let terminal = MachineTerminal::Failed {
            message: message.into(),
        };
        self.terminal = Some(terminal.clone());
        terminal.into()
    }
}

impl From<MachineTerminal> for PlanAdvance {
    fn from(value: MachineTerminal) -> Self {
        match value {
            MachineTerminal::Complete { value } => Self::Complete(value),
            MachineTerminal::Failed { message } => Self::Failed(EvalError::from(message)),
        }
    }
}

/// Evaluates a validated program.
///
/// Every `call` goes through the registry, so each tool keeps its own path
/// resolution, jail and permission checks. This evaluator adds sequencing and
/// data flow; it does not add reach.
pub async fn evaluate(
    program: &Program,
    registry: Arc<Registry>,
    host: Arc<dyn RuntimeInference>,
) -> Result<JsonValue, EvalError> {
    evaluate_machine(PlanMachine::new(program)?, registry, host).await
}

async fn evaluate_machine(
    mut machine: PlanMachine,
    registry: Arc<Registry>,
    host: Arc<dyn RuntimeInference>,
) -> Result<JsonValue, EvalError> {
    loop {
        match machine.advance(&registry) {
            PlanAdvance::Complete(value) => return Ok(value),
            PlanAdvance::Failed(error) => return Err(error),
            PlanAdvance::Suspended(effect) => {
                let sequence = effect.sequence();
                let outcome = match effect {
                    PlanEffect::Call {
                        tool, arguments, ..
                    } => {
                        let runtime_tool = registry.get(&tool).ok_or_else(|| {
                            EvalError::from(format!("tool '{tool}' disappeared before effect delivery"))
                        })?;
                        let payload = serde_json::to_string(&JsonValue::Object(arguments))
                            .map_err(|error| EvalError::from(format!("failed to serialize arguments: {error}")))?;
                        runtime_tool
                            .execute(&payload)
                            .await
                            .map(as_json)
                            .map_err(|error| error.to_string())
                    }
                    PlanEffect::Infer {
                        request,
                        tools,
                        result,
                        ..
                    } => match host
                        .infer_typed(&request, tools.as_deref(), &result)
                        .await
                    {
                        Ok(value) => decode_infer_result_with_admission(
                            result,
                            JsonValue::String(value),
                            &registry,
                            ProgramValueProvenance {
                                parent_plan_execution_id: "in-process".to_string(),
                                producer_evaluation_id: "in-process".to_string(),
                                terminal_event_id: None,
                                validation_version: "yao-0.1".to_string(),
                            },
                        ),
                        Err(error) => Err(error.to_string()),
                    },
                    PlanEffect::Parallel { branches, .. } => {
                        // The convenience evaluator has no durable scheduler;
                        // it preserves the same isolated branch machines and
                        // deterministic join while executing them serially.
                        // Production Morphz lowers this effect to a durable
                        // Action Group whose branches may run concurrently.
                        let mut fields = Vec::with_capacity(branches.len());
                        let mut failures = Vec::new();
                        for branch in branches {
                            match Box::pin(evaluate_machine(
                                branch.machine,
                                Arc::clone(&registry),
                                Arc::clone(&host),
                            ))
                            .await
                            {
                                Ok(value) => fields.push((branch.name, value)),
                                Err(error) => failures.push((branch.name, error.message)),
                            }
                        }
                        if failures.is_empty() {
                            Ok(crate::yao::structural_record_value(fields))
                        } else {
                            Err(failures
                                .into_iter()
                                .map(|(name, error)| format!("{name}: {error}"))
                                .collect::<Vec<_>>()
                                .join("; "))
                        }
                    }
                    PlanEffect::Program { machine: child, .. } => Box::pin(evaluate_machine(
                        *child,
                        Arc::clone(&registry),
                        Arc::clone(&host),
                    ))
                    .await
                    .map_err(|error| error.message),
                    PlanEffect::Host { operation, .. } => Err(format!(
                        "in-process convenience evaluator has no Morphz authority and cannot execute host operation '{operation}'"
                    )),
                };
                machine.resume_effect(sequence, outcome)?;
            }
        }
    }
}

/// Turns `(name value...)` pair lists into the standard JSON tool arguments
/// the production contract speaks of. This is where the deterministic
/// evaluator does its own job instead of teaching the model notation: with
/// the tool's schema in hand, a lone value destined for an array parameter is
/// wrapped, and several values under one name form an array.
fn build_arguments(
    args: &[PlanArgument],
    env: &HashMap<String, JsonValue>,
    schema: Option<&JsonValue>,
) -> Result<JsonMap<String, JsonValue>, EvalError> {
    let properties = schema
        .and_then(|schema| schema.get("properties"))
        .and_then(|properties| properties.as_object());
    let mut arguments = JsonMap::new();
    for argument in args {
        let mut values = Vec::with_capacity(argument.values.len());
        for value in &argument.values {
            values.push(resolve_value(value, env)?);
        }
        let expects_array = properties
            .and_then(|properties| properties.get(argument.name.as_str()))
            .and_then(|property| property.get("type"))
            .and_then(|kind| kind.as_str())
            == Some("array");
        let value = if values.len() > 1 {
            JsonValue::Array(values)
        } else if expects_array {
            let single = values.pop().expect("length checked above");
            match single {
                JsonValue::Array(existing) => JsonValue::Array(existing),
                scalar => JsonValue::Array(vec![scalar]),
            }
        } else {
            values.pop().expect("length checked above")
        };
        arguments.insert(argument.name.clone(), value);
    }
    Ok(arguments)
}

fn build_typed_arguments(
    args: &[crate::yao::sema::NamedArgument],
    env: &mut HashMap<String, JsonValue>,
    definitions: &BTreeMap<String, crate::yao::TypeDefinition>,
) -> Result<JsonMap<String, JsonValue>, EvalError> {
    let mut output = JsonMap::new();
    for argument in args {
        let mut values = argument
            .values
            .iter()
            .map(|value| {
                crate::yao::evaluate_pure(value, env, definitions)
                    .map_err(|error| EvalError::from(format!("Yao argument failure: {error}")))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let value = if values.len() == 1 {
            values.pop().expect("length checked above")
        } else {
            JsonValue::Array(values)
        };
        if output.insert(argument.name.clone(), value).is_some() {
            return err(format!("typed argument '{}' is duplicated", argument.name));
        }
    }
    Ok(output)
}

/// Resolves a lowered value position. References read the environment while
/// literals retain the value written by historical Plan IR.
fn resolve_value(
    value: &PlanValue,
    env: &HashMap<String, JsonValue>,
) -> Result<JsonValue, EvalError> {
    let PlanValue::Reference(reference) = value else {
        let PlanValue::Literal(atom) = value else {
            unreachable!()
        };
        return Ok(literal(atom));
    };
    let mut parts = reference.split('.');
    let name = parts.next().unwrap_or_default();
    let mut current = env
        .get(name)
        .ok_or_else(|| EvalError::from(format!("binding '{name}' is unavailable")))?
        .clone();
    for field in parts {
        current = match current {
            JsonValue::Object(mut fields) => fields.remove(field).unwrap_or(JsonValue::Null),
            other => {
                return err(format!(
                    "cannot select a field from '{reference}': '{name}' is {}",
                    type_name(&other)
                ))
            }
        };
    }
    Ok(current)
}

/// Literals stay close to what the model wrote. Numbers and booleans are
/// recognized so a tool that expects them does not receive a string.
fn literal(atom: &str) -> JsonValue {
    match atom {
        "true" => JsonValue::Bool(true),
        "false" => JsonValue::Bool(false),
        "null" => JsonValue::Null,
        other => other
            .parse::<i64>()
            .map(JsonValue::from)
            .or_else(|_| other.parse::<f64>().map(JsonValue::from))
            .unwrap_or_else(|_| JsonValue::String(other.to_string())),
    }
}

/// Tool output is a string; when it happens to be JSON the program can address
/// into it, and when it does not it stays a string.
fn as_json(output: String) -> JsonValue {
    serde_json::from_str(&output).unwrap_or(JsonValue::String(output))
}

/// Applies the explicit result contract after a nested Evaluation completes.
///
/// No Markdown fence stripping or best-effort repair is performed: accepting
/// malformed output would make a supposedly typed Runtime program depend on a
/// heuristic parser.  A Harness can use `fallback` around the infer when it
/// wants a recovery path.
pub fn decode_infer_result(kind: InferResultKind, value: JsonValue) -> Result<JsonValue, String> {
    match kind {
        InferResultKind::Json {
            ty,
            definitions,
            span,
        } => {
            let transport = match value {
                JsonValue::String(text) => crate::yao::json::parse_strict_json(text.trim())
                    .map_err(|error| {
                        format!("infer result for {ty:?} is not valid JSON: {error}")
                    })?,
                value => value,
            };
            crate::yao::json::from_json(&ty, transport, &definitions, span)
                .map_err(|error| format!("infer result does not satisfy {ty:?}: {error}"))
        }
        InferResultKind::Yao {
            ty,
            definitions,
            span,
        } => {
            if matches!(ty, crate::yao::Type::Program { .. }) {
                return Err(
                    "Program candidate cannot be accepted by an ordinary decoder; Runtime admission is required"
                        .to_string(),
                );
            }
            let transport = match value {
                JsonValue::String(text) => {
                    serde_json::from_str(text.trim()).map_err(|error| {
                        format!(
                        "infer declared a typed Yao result, but the final body is not valid JSON transport: {error}"
                    )
                    })?
                }
                structured => structured,
            };
            crate::yao::decode_value(&ty, transport, &definitions, span)
                .map_err(|error| format!("infer result does not satisfy Yao type {ty:?}: {error}"))
        }
    }
}

pub fn decode_infer_result_with_admission(
    kind: InferResultKind,
    value: JsonValue,
    registry: &Registry,
    provenance: ProgramValueProvenance,
) -> Result<JsonValue, String> {
    match kind {
        InferResultKind::Yao {
            ty: crate::yao::Type::Program { output, effects },
            ..
        } => {
            let JsonValue::String(source) = value else {
                return Err(
                    "Program Value result must be one raw Yao (eval ...) or (infer ...) source"
                        .to_string(),
                );
            };
            admit_program_value_candidate(&output, &effects, &source, registry, provenance)
        }
        other => decode_infer_result(other, value),
    }
}

fn truthy(value: &JsonValue) -> bool {
    match value {
        JsonValue::Null => false,
        JsonValue::Bool(flag) => *flag,
        JsonValue::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        JsonValue::String(text) => !text.is_empty(),
        JsonValue::Array(items) => !items.is_empty(),
        JsonValue::Object(fields) => !fields.is_empty(),
    }
}

fn type_name(value: &JsonValue) -> &'static str {
    match value {
        JsonValue::Null => "null",
        JsonValue::Bool(_) => "boolean",
        JsonValue::Number(_) => "number",
        JsonValue::String(_) => "string",
        JsonValue::Array(_) => "array",
        JsonValue::Object(_) => "object",
    }
}

tokio::task_local! {
    /// Set by the Orchestrator around an `eval`, this is how a program reaches
    /// the model without the evaluator holding the Orchestrator that holds it.
    pub static CURRENT_INFERENCE: Option<Arc<dyn RuntimeInference>>;
}

/// Production execution boundary for a validated Runtime-owned Plan.
///
/// `EvalTool` owns only the Yao surface and static validation. The injected
/// implementation owns durable Plan identity, Scheduler hand-off, approval,
/// physical execution and recovery. Keeping this seam separate from
/// [`RuntimeInference`] prevents the legacy in-process interpreter from
/// accidentally becoming a second scheduler.
#[async_trait::async_trait]
pub trait RuntimePlanExecutor: Send + Sync {
    async fn execute_plan(
        &self,
        program: Program,
    ) -> Result<JsonValue, Box<dyn std::error::Error + Send + Sync>>;
}

tokio::task_local! {
    /// Set by the Orchestrator for one outer `eval` Function Call.
    ///
    /// Tests and embedders which have not assembled the Scheduler Kernel may
    /// omit it and exercise the legacy pure interpreter through
    /// [`CURRENT_INFERENCE`]. Product assembly always injects this channel.
    pub static CURRENT_PLAN_EXECUTOR: Option<Arc<dyn RuntimePlanExecutor>>;
}

tokio::task_local! {
    /// Exact canonical `(fn ...)` sources from the HNS bound to this
    /// Evaluation. The Orchestrator reconstructs this scope across spawned
    /// Tool tasks; an unbound Evaluation receives no package-local functions.
    pub static CURRENT_HARNESS_FUNCTIONS: Option<Arc<Vec<String>>>;
}

tokio::task_local! {
    /// Exact canonical `(types ...)` declarations from the HNS bound to this
    /// Evaluation. They make nominal types in exported `fn` signatures
    /// available without copying declarations into each model-authored call.
    pub static CURRENT_HARNESS_TYPES: Option<Arc<Vec<String>>>;
}

tokio::task_local! {
    /// Set only by the Runtime's bound-entry dispatcher, never by eval args.
    /// Internal functions are callable only by this exact package entry.
    pub static CURRENT_HARNESS_ENTRY_SOURCE: Option<String>;
}

/// Core physical tools an `eval` program may call when nothing is configured.
///
/// Whole-program admission grants none of these tools authority. Each concrete
/// effect is lowered to a durable ExecutionJob after its arguments are known,
/// then independently rechecks Target support, Permission Profile, approval,
/// retry safety and ownership fencing before crossing a reality boundary.
///
/// An operator may widen or narrow this deployment gate through configuration.
/// `call` reads the gate directly. A nested `infer` receives only the tools in
/// its statically referenced `call` effects, intersected with this gate. A
/// model-owned top-level `(infer ...)` Harness likewise narrows the ordinary
/// Function Calling surface and never executes through `EvalTool`.
pub const DEFAULT_CALLABLE_TOOLS: [&str; 7] = [
    "read", "write", "edit", "search", "exec", "transfer", "terminal",
];

/// Resolves one deployment allow-list against the live Registry and the Yao
/// physical-Plan boundary. Preserve configuration order so descriptions and
/// nested inference expose the exact same deterministic surface.
pub fn effective_callable_tools(registry: &Registry, configured: &[String]) -> Vec<String> {
    configured
        .iter()
        .filter(|name| {
            registry.get(name.as_str()).is_some_and(|tool| {
                tool.execution_class() == crate::tool::ToolExecutionClass::PhysicalJob
            })
        })
        .cloned()
        .collect()
}

pub struct EvalTool {
    registry: std::sync::Weak<Registry>,
    // A standalone tool owns its Registry. A tool installed into that same
    // Registry must borrow it instead, or it pins every tool and its Runtime.
    _owner: Option<Arc<Registry>>,
    callable: Vec<String>,
}

impl EvalTool {
    pub fn new(registry: Arc<Registry>, callable: Vec<String>) -> Self {
        Self {
            registry: Arc::downgrade(&registry),
            _owner: Some(registry),
            callable,
        }
    }

    pub(crate) fn registered(registry: &Arc<Registry>, callable: Vec<String>) -> Self {
        Self {
            registry: Arc::downgrade(registry),
            _owner: None,
            callable,
        }
    }

    /// Construction for callers with no configuration of their own, such as
    /// tests, so the default set lives in exactly one place.
    pub fn with_default_tools(registry: Arc<Registry>) -> Self {
        Self::new(
            registry,
            DEFAULT_CALLABLE_TOOLS
                .iter()
                .map(|name| (*name).to_string())
                .collect(),
        )
    }

    fn effective_callable_tools(&self) -> Vec<String> {
        self.registry
            .upgrade()
            .map(|registry| effective_callable_tools(&registry, &self.callable))
            .unwrap_or_default()
    }

    /// Deployment-specific boundary only. The language surface itself is
    /// published once as `protocol.language-card` in Context Encoding.
    pub fn description(callable: &[String]) -> String {
        let tools = if callable.is_empty() {
            "(this deployment exposes no tools inside the tree; structural ops + infer only)"
                .to_string()
        } else {
            callable.join(" ")
        };
        format!(
            "Execute a typed Yao program with an (eval ...) root (see protocol.language-card). Runtime validates before lowering to durable Plan IR. Callable tools: {tools}"
        )
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct EvalArgs {
    program: String,
}

#[async_trait::async_trait]
impl crate::tool::Tool for EvalTool {
    fn name(&self) -> &str {
        "eval"
    }

    /// The tree is a Runtime control construct, not a reality-facing action of
    /// its own: a physical Job could be dispatched to an edge worker, and
    /// `infer` has to reach the Orchestrator's model path from wherever it runs.
    fn execution_class(&self) -> crate::tool::ToolExecutionClass {
        crate::tool::ToolExecutionClass::LogicalInline
    }

    fn definition(&self) -> crate::llm::ToolDefinition {
        let callable = self.effective_callable_tools();
        crate::llm::ToolDefinition {
            name: "eval".to_string(),
            description: Self::description(&callable),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "program": {
                        "type": "string",
                        "description": "Typed Yao S-expr with (eval ...) root per protocol.language-card"
                    }
                },
                "required": ["program"]
            }),
        }
    }

    async fn execute(
        &self,
        arguments: &str,
    ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
        let args: EvalArgs = serde_json::from_str(arguments)?;
        let registry = self
            .registry
            .upgrade()
            .ok_or("eval Registry is no longer available")?;
        let gate = AllowList::new(effective_callable_tools(&registry, &self.callable));
        let function_sources = CURRENT_HARNESS_FUNCTIONS
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .unwrap_or_else(|| Arc::new(Vec::new()));
        let type_sources = CURRENT_HARNESS_TYPES
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .unwrap_or_else(|| Arc::new(Vec::new()));
        let program = validate_with_module(
            &args.program,
            type_sources.as_slice(),
            function_sources.as_slice(),
            CURRENT_HARNESS_ENTRY_SOURCE
                .try_with(|entry| entry.as_deref() == Some(args.program.as_str()))
                .unwrap_or(false),
            &registry,
            &gate,
        )?;
        if program.owner() != EvaluationOwner::Runtime {
            return Err("eval Tool accepts only a Runtime-owned (eval ...) root; Runtime creates a formal Evaluation for (infer ...)".into());
        }
        if let Some(executor) = CURRENT_PLAN_EXECUTOR.try_with(Clone::clone).ok().flatten() {
            let value = executor.execute_plan(program).await?;
            return Ok(serde_json::to_string(&value)?);
        }
        let inference = CURRENT_INFERENCE
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .ok_or("eval is missing the Runtime-injected model invocation channel")?;
        let value = evaluate(&program, registry, inference).await?;
        Ok(serde_json::to_string(&value)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    };

    fn contains_cjk(text: &str) -> bool {
        text.chars().any(|character| {
            matches!(
                character,
                '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
            )
        })
    }

    #[test]
    fn shared_language_card_and_eval_boundary_are_english_only() {
        assert!(!contains_cjk(crate::yao::LANGUAGE_CARD));
        let description = EvalTool::description(
            &DEFAULT_CALLABLE_TOOLS
                .iter()
                .map(|tool| (*tool).to_string())
                .collect::<Vec<_>>(),
        );
        assert!(!contains_cjk(&description), "eval tool: {description}");
    }

    /// Records every invocation so a test can assert on what physically ran,
    /// not merely on the value that came back.
    struct RecordingTool {
        name: &'static str,
        reply: JsonValue,
        seen: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl crate::tool::Tool for RecordingTool {
        fn name(&self) -> &str {
            self.name
        }

        fn definition(&self) -> crate::llm::ToolDefinition {
            crate::llm::ToolDefinition {
                name: self.name.to_string(),
                description: String::new(),
                parameters: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "query": {"type": "string"},
                        "input": {}
                    }
                }),
            }
        }

        async fn execute(
            &self,
            arguments: &str,
        ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
            self.seen
                .lock()
                .unwrap()
                .push(format!("{}:{arguments}", self.name));
            Ok(self.reply.to_string())
        }
    }

    fn fixture(replies: &[(&'static str, JsonValue)]) -> (Arc<Registry>, Arc<Mutex<Vec<String>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let registry = Registry::new();
        for (name, reply) in replies {
            registry.register(Arc::new(RecordingTool {
                name,
                reply: reply.clone(),
                seen: Arc::clone(&seen),
            }));
        }
        (Arc::new(registry), seen)
    }

    fn gate() -> AllowList {
        AllowList::new(["fixture_paths", "read", "search"])
    }

    /// Answers every `infer` with a fixed string and records the request, so a
    /// test can assert on the viewport the program actually handed the model.
    struct ScriptedHost {
        answer: String,
        seen: Arc<Mutex<Vec<JsonMap<String, JsonValue>>>>,
        tools_offered: Arc<Mutex<Vec<Option<Vec<String>>>>>,
    }

    struct ScriptedPlanExecutor {
        called: Arc<AtomicBool>,
        result: JsonValue,
    }

    #[async_trait::async_trait]
    impl RuntimePlanExecutor for ScriptedPlanExecutor {
        async fn execute_plan(
            &self,
            _program: Program,
        ) -> Result<JsonValue, Box<dyn std::error::Error + Send + Sync>> {
            self.called.store(true, Ordering::SeqCst);
            Ok(self.result.clone())
        }
    }

    #[async_trait::async_trait]
    impl RuntimeInference for ScriptedHost {
        async fn infer(
            &self,
            request: &JsonMap<String, JsonValue>,
            tools: Option<&[String]>,
        ) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
            self.seen.lock().unwrap().push(request.clone());
            self.tools_offered
                .lock()
                .unwrap()
                .push(tools.map(<[String]>::to_vec));
            Ok(self.answer.clone())
        }
    }

    type SeenRequests = Arc<Mutex<Vec<JsonMap<String, JsonValue>>>>;

    fn host(answer: &str) -> (Arc<dyn RuntimeInference>, SeenRequests) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let host = ScriptedHost {
            answer: answer.to_string(),
            seen: Arc::clone(&seen),
            tools_offered: Arc::new(Mutex::new(Vec::new())),
        };
        (Arc::new(host), seen)
    }

    async fn run(
        source: &str,
        replies: &[(&'static str, JsonValue)],
    ) -> (Result<JsonValue, EvalError>, Vec<String>) {
        let (registry, seen) = fixture(replies);
        let (inference, _) = host("inferred");
        let source = format!("(eval {source})");
        let outcome = match validate_legacy_source(&source, &registry, &gate()) {
            Ok(program) => evaluate(&program, Arc::clone(&registry), inference).await,
            Err(error) => Err(error),
        };
        let calls = seen.lock().unwrap().clone();
        (outcome, calls)
    }

    #[tokio::test]
    async fn a_bound_result_fans_out_through_map() {
        // The point of the whole evaluator: the collection is not known when
        // the model writes the program, so it cannot unroll this itself.
        let (outcome, calls) = run(
            r#"(seq
                 (bind files (call fixture_paths (path "src")))
                 (map $files entry (call read (path $entry))))"#,
            &[
                ("fixture_paths", serde_json::json!(["a.rs", "b.rs"])),
                ("read", serde_json::json!({"text": "ok"})),
            ],
        )
        .await;
        assert_eq!(
            outcome.unwrap(),
            serde_json::json!([{"text": "ok"}, {"text": "ok"}])
        );
        assert_eq!(calls.len(), 3);
        assert!(calls[1].contains("\"path\":\"a.rs\""), "calls: {calls:?}");
        assert!(calls[2].contains("\"path\":\"b.rs\""), "calls: {calls:?}");
    }

    #[tokio::test]
    async fn only_the_taken_branch_reaches_a_tool() {
        let (outcome, calls) = run(
            r#"(seq
                 (bind hits (call search (query "铜印")))
                 (if $hits (call read (path "found.rs")) (call read (path "missing.rs"))))"#,
            &[
                ("search", serde_json::json!([])),
                ("read", serde_json::json!("body")),
            ],
        )
        .await;
        assert_eq!(outcome.unwrap(), serde_json::json!("body"));
        assert_eq!(calls.len(), 2, "untaken branch must not run: {calls:?}");
        assert!(calls[1].contains("missing.rs"), "calls: {calls:?}");
    }

    #[tokio::test]
    async fn fallback_runs_only_after_a_classified_failure() {
        let (outcome, calls) = run(
            r#"(seq
                 (bind scalar (call read (path "shape.txt")))
                 (fallback
                   (map $scalar item (call read (path $item)))
                   (call read (path "backup.txt"))))"#,
            &[("read", serde_json::json!("not-an-array"))],
        )
        .await;
        assert_eq!(outcome.unwrap(), serde_json::json!("not-an-array"));
        assert_eq!(calls.len(), 2, "backup should run exactly once: {calls:?}");
        assert!(calls[1].contains("backup.txt"), "calls: {calls:?}");
    }

    #[tokio::test]
    async fn field_access_reads_into_a_bound_result() {
        let (outcome, _) = run(
            r#"(seq
                 (bind found (call search (query "x")))
                 (call read (path $found.path)))"#,
            &[
                ("search", serde_json::json!({"path": "hit.rs"})),
                ("read", serde_json::json!("body")),
            ],
        )
        .await;
        assert_eq!(outcome.unwrap(), serde_json::json!("body"));
    }

    #[tokio::test]
    async fn rejections_name_the_repair() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let cases = [
            // An operator the model was told it has, but which belongs to its
            // own evaluation rather than this one.
            ("(reply \"done\")", "reserved for model-owned evaluation"),
            ("(loop (call read (path \"a\")))", "unknown operator"),
            (
                "(call exec (command \"rm -rf /\"))",
                "not callable from an eval program",
            ),
            (
                "(call nope (path \"a\"))",
                "not callable from an eval program",
            ),
            ("(seq (call read (path $missing)))", "is unbound"),
            (
                "(seq (bind a (call read (path \"x\"))) (bind a (call read (path \"y\"))))",
                "cannot be shadowed",
            ),
            ("(call read (path))", "is missing its value"),
            ("(call read path)", "must be a (name value...) list"),
            (
                "(seq (bind $a (call read (path \"x\"))))",
                "must not include '$'",
            ),
        ];
        for (source, expected) in cases {
            let source = format!("(eval {source})");
            let error = validate_legacy_source(&source, &registry, &gate())
                .expect_err(&format!("must reject: {source}"))
                .message;
            assert!(
                error.contains(expected),
                "for {source}\n  expected to mention: {expected}\n  got: {error}"
            );
        }
    }

    #[tokio::test]
    async fn a_branch_binding_does_not_escape_its_branch() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let error = validate_legacy_source(
            r#"(eval (seq
                 (if true (bind inner (call read (path "a"))) (call read (path "b")))
                 (call read (path $inner))))"#,
            &registry,
            &gate(),
        )
        .expect_err("a binding from an untaken branch cannot be referenced")
        .message;
        assert!(error.contains("is unbound"), "got: {error}");
    }

    #[tokio::test]
    async fn iteration_is_bounded_and_typed() {
        let oversized = (0..MAX_MAP_ELEMENTS + 1)
            .map(|index| index.to_string())
            .collect::<Vec<_>>();
        let (outcome, _) = run(
            r#"(seq (bind files (call fixture_paths (path "src"))) (map $files e (call read (path $e))))"#,
            &[
                ("fixture_paths", serde_json::json!(oversized)),
                ("read", JsonValue::Null),
            ],
        )
        .await;
        assert!(outcome
            .unwrap_err()
            .message
            .contains("exceeding the per-map limit"));

        let (outcome, _) = run(
            r#"(seq (bind one (call read (path "a"))) (map $one e (call read (path $e))))"#,
            &[("read", serde_json::json!("not-an-array"))],
        )
        .await;
        assert!(outcome
            .unwrap_err()
            .message
            .contains("can iterate only an array"));
    }

    #[tokio::test]
    async fn depth_is_rejected_before_anything_runs() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let mut source = "(call read (path \"a\"))".to_string();
        for _ in 0..MAX_PROGRAM_DEPTH + 1 {
            source = format!("(seq {source})");
        }
        source = format!("(eval {source})");
        let error = validate_legacy_source(&source, &registry, &gate())
            .expect_err("deep programs are refused")
            .message;
        assert!(error.contains("nesting exceeds"), "got: {error}");
    }

    #[tokio::test]
    async fn declared_tools_are_reported_for_capability_settlement() {
        let registry = fixture(&[
            ("fixture_paths", JsonValue::Null),
            ("read", JsonValue::Null),
        ])
        .0;
        let program = validate_legacy_source(
            r#"(eval (seq (bind f (call fixture_paths (path "src"))) (map $f e (call read (path $e)))))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        assert_eq!(program.tools(), ["fixture_paths", "read"]);
    }

    #[tokio::test]
    async fn evaluation_hands_control_back_to_the_model_and_resumes() {
        // The trampoline: Runtime evaluates, stops at `infer`, takes the value
        // back, and keeps evaluating with it bound.
        let (registry, _) = fixture(&[
            ("read", serde_json::json!("沈砚握紧了铜印")),
            ("search", JsonValue::Null),
        ]);
        let (inference, requests) = host(r#""两半""#);
        let program = validate(
            r#"(eval
                 (requires (tools read search))
                 (seq
                 (bind body (call read (path "ch041.md")))
                 (bind form
                   (infer
                     (captures body)
                     (returns String)
                     "根据 body 判断铜印现在是什么形态"))
                 (call search (query form))))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        let value = evaluate(&program, Arc::clone(&registry), inference)
            .await
            .unwrap();
        assert_eq!(value, JsonValue::Null);

        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        // The source-authorized capture is the whole lexical viewport: the
        // tool result the program chose to pass, and nothing Runtime added.
        assert_eq!(
            requests[0]
                .get("captures")
                .and_then(JsonValue::as_object)
                .and_then(|captures| captures.get("body"))
                .and_then(JsonValue::as_str),
            Some("沈砚握紧了铜印")
        );
        assert!(requests[0]
            .get("program")
            .and_then(JsonValue::as_str)
            .is_some_and(|program| program.contains("根据 body 判断铜印现在是什么形态")));
    }

    #[tokio::test]
    async fn typed_infer_union_dispatches_through_match() {
        let (registry, _) = fixture(&[]);
        let (inference, _) = host(r#"{"case":"walk","fields":{"count":2}}"#);
        let program = validate(
            r#"(eval
                 (requires (tools))
                 (types (union Action (walk (count Int)) (stop)))
                 (seq
                   (bind action
                     (infer
                       (returns Action)
                       (variant Action.walk (count 1))))
                   (match action
                     ((case Action.walk (count steps)) steps)
                     ((case Action.stop) 0))))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();

        assert_eq!(
            evaluate(&program, registry, inference).await.unwrap(),
            serde_json::json!(2)
        );
    }

    #[tokio::test]
    async fn complete_yao_body_is_handed_to_the_model_without_task_request_lowering() {
        let registry = fixture(&[]).0;
        let program = validate(
            r#"(eval
                 (infer
                   (seq
                     (bind total (add 20 22))
                     (if (gt total 40) (mul total 2) 0))))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let (inference, requests) = host("84");

        assert_eq!(
            evaluate(&program, registry, inference).await.unwrap(),
            JsonValue::from(84)
        );
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0].get("program").and_then(JsonValue::as_str),
            Some("(infer (seq (bind total (add 20 22)) (if (gt total 40) (mul total 2) 0)))")
        );
        assert!(!requests[0].contains_key("task"));
        assert!(!requests[0].contains_key("evidence"));
        assert!(!requests[0].contains_key("returns"));
    }

    #[tokio::test]
    async fn complete_yao_body_sends_only_source_authorized_lexical_captures() {
        let registry = fixture(&[]).0;
        let program = validate(
            r#"(eval
                 (seq
                   (bind base 40)
                   (bind unrelated "must-not-cross")
                   (infer
                     (captures base)
                     (add base 2))))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let (inference, requests) = host("42");

        assert_eq!(
            evaluate(&program, registry, inference).await.unwrap(),
            JsonValue::from(42)
        );
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0].get("captures"),
            Some(&serde_json::json!({"base": 40}))
        );
        assert!(!requests[0]
            .get("captures")
            .and_then(JsonValue::as_object)
            .is_some_and(|values| values.contains_key("unrelated")));
        assert_eq!(
            requests[0].get("program").and_then(JsonValue::as_str),
            Some("(infer (captures base) (add base 2))")
        );
    }

    #[tokio::test]
    async fn json_infer_results_become_addressable_plan_data() {
        let (registry, seen) = fixture(&[("search", serde_json::json!(["matched"]))]);
        let program = validate(
            r#"(eval
                 (requires (tools search))
                 (types (record SearchDecision (query String)))
                 (seq
                   (bind decision
                     (infer
                       (returns SearchDecision)
                       (record SearchDecision (query "needle"))))
                   (call search (query decision.query))))"#,
            &registry,
            &AllowList::new(["search"]),
        )
        .unwrap();
        let (inference, requests) = host(r#"{"query":"needle"}"#);
        let value = evaluate(&program, registry, inference).await.unwrap();

        assert_eq!(value, serde_json::json!(["matched"]));
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            &[r#"search:{"query":"needle"}"#.to_string()]
        );
        assert!(requests.lock().unwrap()[0]["program"]
            .as_str()
            .is_some_and(|program| program.contains("(returns SearchDecision)")));
    }

    #[tokio::test]
    async fn malformed_json_infer_results_are_classified_failures_for_fallback() {
        let registry = fixture(&[]).0;
        let program = validate(
            r#"(eval
                 (fallback
                   (infer (returns Int) 1)
                   0))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let (inference, _) = host("not-json");

        assert_eq!(
            evaluate(&program, registry, inference).await.unwrap(),
            serde_json::json!(0)
        );
    }

    #[tokio::test]
    async fn infer_returns_named_data_and_preserves_full_body_and_captures() {
        let (registry, seen) = fixture(&[("search", serde_json::json!(["found"]))]);
        let program = validate(r#"(eval (requires (tools search))
          (types (record Decision (query String)))
          (seq (bind brief "find notes") (bind private "do-not-disclose")
            (bind decision (infer (captures brief) (returns Decision) (seq brief "Choose the query")))
            (call search (query decision.query))))"#,
          &registry, &AllowList::new(["search"])).unwrap();
        let (inference, requests) = host(r#"{"query":"needle"}"#);
        assert_eq!(
            evaluate(&program, registry, inference).await.unwrap(),
            serde_json::json!(["found"])
        );
        assert_eq!(seen.lock().unwrap().len(), 1);
        let requests = requests.lock().unwrap();
        assert_eq!(
            requests[0]["captures"],
            serde_json::json!({"brief":"find notes"})
        );
        assert!(requests[0]["program"]
            .as_str()
            .unwrap()
            .contains("(seq brief"));
        assert!(!serde_json::to_string(&requests[0])
            .unwrap()
            .contains("do-not-disclose"));
    }

    #[test]
    fn infer_result_decode_and_failure_survive_durable_machine_serialization() {
        let (registry, seen) = fixture(&[("search", serde_json::json!([]))]);
        let program = validate(
            r#"(eval (requires (tools search))
          (types (record Decision (query String)))
          (seq (bind decision (infer (returns Decision) "Choose query"))
               (call search (query decision.query))))"#,
            &registry,
            &AllowList::new(["search"]),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&program).unwrap();
        let PlanAdvance::Suspended(effect) = machine.advance(&registry) else {
            panic!("infer did not suspend");
        };
        let serialized = serde_json::to_string(&machine).unwrap();
        for body in [
            r#"{"query":3}"#,
            r#"{"query":"x","extra":true}"#,
            r#"{"query":"x","query":"y"}"#,
            "not-json",
        ] {
            let mut resumed: PlanMachine = serde_json::from_str(&serialized).unwrap();
            let PlanEffect::Infer {
                sequence, result, ..
            } = effect.clone()
            else {
                panic!("wrong effect");
            };
            let outcome = decode_infer_result(result, JsonValue::String(body.into()));
            assert!(outcome.is_err(), "{body}");
            resumed.resume_effect(sequence, outcome).unwrap();
            assert!(matches!(resumed.advance(&registry), PlanAdvance::Failed(_)));
            assert!(seen.lock().unwrap().is_empty());
        }
        let mut resumed: PlanMachine = serde_json::from_str(&serialized).unwrap();
        let PlanEffect::Infer {
            sequence, result, ..
        } = effect
        else {
            panic!("wrong effect");
        };
        resumed
            .resume_effect(
                sequence,
                decode_infer_result(result, JsonValue::String(r#"{"query":"needle"}"#.into())),
            )
            .unwrap();
        let PlanAdvance::Suspended(PlanEffect::Call { arguments, .. }) = resumed.advance(&registry)
        else {
            panic!("validated result did not reach call");
        };
        assert_eq!(arguments["query"], "needle");
    }

    #[test]
    fn infer_result_contract_is_static_and_known_before_execution() {
        let registry = fixture(&[]).0;
        for source in [
            r#"(eval (infer (returns yaml) "x"))"#,
            r#"(eval (infer (returns Json String) "x"))"#,
            r#"(eval (infer (returns Json) (returns String) "x"))"#,
            r#"(eval (infer (tools) "x"))"#,
        ] {
            let error = validate(source, &registry, &AllowList::new(Vec::<String>::new()))
                .unwrap_err()
                .message;
            assert!(
                error.contains("returns")
                    || error.contains("result type")
                    || error.contains("tools")
                    || error.contains("unknown type"),
                "{error}"
            );
        }
    }

    #[tokio::test]
    async fn fixed_infer_request_syntax_is_rejected_at_every_root() {
        let registry = fixture(&[]).0;
        for source in [
            r#"(infer (task "x"))"#,
            r#"(infer (evidence "x"))"#,
            r#"(infer (tools read) "x")"#,
            r#"(infer (model "gpt") "x")"#,
            r#"(infer (task "x") (returns String))"#,
            r#"(eval (infer (task "x")))"#,
        ] {
            validate(source, &registry, &gate()).expect_err(&format!(
                "fixed infer request field must be rejected: {source}"
            ));
        }
    }

    #[tokio::test]
    async fn model_requests_are_capped() {
        let items = (0..MAX_PROGRAM_INFERS + 1)
            .map(|index| index.to_string())
            .collect::<Vec<_>>();
        let (registry, _) = fixture(&[("fixture_paths", serde_json::json!(items))]);
        let (inference, requests) = host(r#""ok""#);
        let program = validate(
            r#"(eval
                 (requires (tools fixture_paths))
                 (seq
                   (bind raw (call fixture_paths (path "src")))
                   (bind files (decode (List String) raw))
                   (map files e
                     (infer
                       (captures e)
                       (returns String)
                       "查看 e"))))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        let error = evaluate(&program, registry, inference)
            .await
            .expect_err("the model request budget is enforced")
            .message;
        assert!(error.contains("exceeds the infer limit"), "got: {error}");
        assert_eq!(requests.lock().unwrap().len(), MAX_PROGRAM_INFERS);
    }

    #[tokio::test]
    async fn the_tool_validates_then_evaluates_behind_one_call() {
        use crate::tool::Tool;

        let (registry, calls) = fixture(&[
            ("fixture_paths", serde_json::json!(["a.rs", "b.rs"])),
            ("read", serde_json::json!("body")),
        ]);
        // The synthetic fixture returns a flat string list. A real directory
        // read is a paginated resource and has a different result shape.
        let tool = EvalTool::new(registry, vec!["fixture_paths".into(), "read".into()]);
        let arguments = serde_json::json!({
            "program": r#"(eval (seq (bind raw (call fixture_paths (path "src"))) (bind f (decode (List String) raw)) (map f e (call read (path e)))))"#
        })
        .to_string();
        let output = CURRENT_INFERENCE
            .scope(Some(host("unused").0), tool.execute(&arguments))
            .await
            .unwrap();
        assert_eq!(output, r#"["body","body"]"#);
        assert_eq!(calls.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn the_tool_hands_a_validated_program_to_the_runtime_plan_executor() {
        use crate::tool::Tool;

        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let tool = EvalTool::with_default_tools(registry);
        let called = Arc::new(AtomicBool::new(false));
        let executor: Arc<dyn RuntimePlanExecutor> = Arc::new(ScriptedPlanExecutor {
            called: Arc::clone(&called),
            result: serde_json::json!({"source": "durable-plan"}),
        });
        let arguments =
            serde_json::json!({"program": r#"(eval (call read (path "a.rs")))"#}).to_string();

        let output = CURRENT_PLAN_EXECUTOR
            .scope(
                Some(executor),
                CURRENT_INFERENCE.scope(None, tool.execute(&arguments)),
            )
            .await
            .unwrap();

        assert!(called.load(Ordering::SeqCst));
        assert_eq!(output, r#"{"source":"durable-plan"}"#);
    }

    #[tokio::test]
    async fn the_tool_resolves_only_the_exact_bound_hns_function_module() {
        use crate::tool::Tool;

        let registry = fixture(&[]).0;
        let tool = EvalTool::with_default_tools(registry);
        let types = Arc::new(vec![
            "(types (record Receipt (path String) (verified Bool)))".to_string(),
        ]);
        let functions = Arc::new(vec![r#"(fn make-receipt
                  (visibility exported)
                  (description "Build a typed receipt")
                  (params (path String))
                  (returns Receipt)
                  (effects)
                  (body (record Receipt (path path) (verified true))))"#
            .to_string()]);
        let arguments = serde_json::json!({
            "program": r#"(eval (make-receipt (path "README.md")))"#
        })
        .to_string();

        let output = CURRENT_HARNESS_TYPES
            .scope(
                Some(types),
                CURRENT_HARNESS_FUNCTIONS.scope(
                    Some(Arc::clone(&functions)),
                    CURRENT_INFERENCE.scope(Some(host("unused").0), tool.execute(&arguments)),
                ),
            )
            .await
            .unwrap();
        let value: JsonValue = serde_json::from_str(&output).unwrap();
        assert_eq!(value["$yao"]["fields"]["path"], "README.md");
        assert_eq!(value["$yao"]["fields"]["verified"], true);
        assert_eq!(value["$yao"]["type"], "Receipt");

        // A Runtime-owned package Entry carries its own type declarations;
        // the same exact function module links without injecting them twice.
        let entry_arguments = serde_json::json!({
            "program": r#"(eval
              (types (record Receipt (path String) (verified Bool)))
              (make-receipt (path "entry.md")))"#
        })
        .to_string();
        let entry_output = CURRENT_HARNESS_TYPES
            .scope(
                None,
                CURRENT_HARNESS_FUNCTIONS.scope(
                    Some(functions),
                    CURRENT_INFERENCE.scope(Some(host("unused").0), tool.execute(&entry_arguments)),
                ),
            )
            .await
            .unwrap();
        let entry_value: JsonValue = serde_json::from_str(&entry_output).unwrap();
        assert_eq!(entry_value["$yao"]["fields"]["path"], "entry.md");
    }

    #[tokio::test]
    async fn the_tool_refuses_a_program_before_running_any_of_it() {
        use crate::tool::Tool;

        let (registry, calls) = fixture(&[("read", JsonValue::Null), ("write", JsonValue::Null)]);
        let tool = EvalTool::new(Arc::clone(&registry), vec!["read".to_string()]);
        // A registered but deployment-hidden write sits after a legitimate
        // read: whole-tree validation must reject it before either call runs.
        let arguments = serde_json::json!({
            "program": r#"(eval (seq (call read (path "a")) (call write (input "x"))))"#
        })
        .to_string();
        let error = CURRENT_INFERENCE
            .scope(Some(host("unused").0), tool.execute(&arguments))
            .await
            .expect_err("an inadmissible tree is refused whole")
            .to_string();
        assert!(
            error.contains("not callable from an eval program"),
            "got: {error}"
        );
        assert!(
            calls.lock().unwrap().is_empty(),
            "validation must precede every side effect"
        );
    }

    #[tokio::test]
    async fn internal_hns_functions_are_reserved_for_the_exact_runtime_entry() {
        use crate::tool::Tool;
        let tool = EvalTool::with_default_tools(fixture(&[]).0);
        let functions = Arc::new(vec![
            "(fn private-answer (params) (returns Int) (body 42))".to_string()
        ]);
        let source = "(eval (private-answer))";
        let args = serde_json::json!({"program": source}).to_string();
        CURRENT_HARNESS_FUNCTIONS.scope(Some(functions), CURRENT_INFERENCE.scope(Some(host("unused").0), async {
            assert!(tool.execute(&args).await.unwrap_err().to_string().contains("internal"));
            let value = CURRENT_HARNESS_ENTRY_SOURCE.scope(Some(source.into()), tool.execute(&args)).await.unwrap();
            assert_eq!(value, "42");
            let forged = serde_json::json!({"program":"(eval (seq (private-answer) 0))", "harness_entry":true}).to_string();
            assert!(CURRENT_HARNESS_ENTRY_SOURCE.scope(Some(source.into()), tool.execute(&forged)).await.is_err());
        })).await;
    }

    #[tokio::test]
    async fn the_tool_says_so_when_the_model_channel_is_missing() {
        use crate::tool::Tool;

        let registry = fixture(&[]).0;
        let tool = EvalTool::with_default_tools(registry);
        let arguments =
            serde_json::json!({"program": r#"(eval (infer (returns String) "判断"))"#}).to_string();
        let error = CURRENT_INFERENCE
            .scope(None, tool.execute(&arguments))
            .await
            .expect_err("without the channel the program cannot be evaluated")
            .to_string();
        assert!(error.contains("model invocation channel"), "got: {error}");
    }

    #[test]
    fn eval_tool_refers_to_the_shared_language_card_instead_of_republishing_a_dialect() {
        let callable = DEFAULT_CALLABLE_TOOLS
            .iter()
            .map(|name| (*name).to_string())
            .collect::<Vec<_>>();
        let description = EvalTool::description(&callable);
        assert!(description.contains("language-card"));
        assert!(!description.contains("Operator contract"));
        assert!(!description.contains("(operator seq"));
        assert!(description.len() < crate::yao::LANGUAGE_CARD.len());
    }

    #[tokio::test]
    async fn the_configured_gate_replaces_the_default_one() {
        use crate::tool::Tool;

        let (registry, calls) = fixture(&[("read", JsonValue::Null), ("search", JsonValue::Null)]);
        // A deployment that narrows the set must actually narrow it, and the
        // description has to say so rather than advertise the default.
        let tool = EvalTool::new(Arc::clone(&registry), vec!["search".to_string()]);
        // The gate line lists only what is callable; operator forms elsewhere
        // in the contract may legitimately mention other names.
        assert!(tool
            .definition()
            .description
            .contains("Callable tools: search"));

        let arguments =
            serde_json::json!({"program": r#"(eval (call read (path "a")))"#}).to_string();
        let error = CURRENT_INFERENCE
            .scope(Some(host("unused").0), tool.execute(&arguments))
            .await
            .expect_err("a tool outside the configured gate is refused")
            .to_string();
        assert!(
            error.contains("not callable from an eval program"),
            "got: {error}"
        );
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn an_absent_configuration_keeps_the_default_gate() {
        // Nothing configured must mean the core physical-tool default, not an
        // empty gate that would silently disable every `call` in every program.
        let configured = crate::config::OrchestratorConfig::default().eval_callable_tools;
        assert_eq!(configured, DEFAULT_CALLABLE_TOOLS);
    }

    #[test]
    fn the_default_gate_admits_every_core_physical_tool() {
        let replies = DEFAULT_CALLABLE_TOOLS
            .iter()
            .map(|name| (*name, JsonValue::Null))
            .collect::<Vec<_>>();
        let (registry, _) = fixture(&replies);
        let configured = DEFAULT_CALLABLE_TOOLS
            .iter()
            .map(|name| (*name).to_string())
            .collect::<Vec<_>>();
        let source = format!(
            "(eval (requires (tools {})) (seq {}))",
            DEFAULT_CALLABLE_TOOLS.join(" "),
            DEFAULT_CALLABLE_TOOLS
                .iter()
                .enumerate()
                .map(|(index, name)| format!(
                    "(bind result-{index} (call {name} (input \"{name}\")))"
                ))
                .collect::<Vec<_>>()
                .join(" ")
        );

        let program = validate(&source, &registry, &AllowList::new(configured)).unwrap();
        let mut expected = DEFAULT_CALLABLE_TOOLS
            .iter()
            .map(|name| (*name).to_string())
            .collect::<Vec<_>>();
        expected.sort();
        assert_eq!(program.tools(), expected);
    }

    #[test]
    fn admission_distinguishes_a_hidden_registered_tool_from_an_unknown_name() {
        let registry = fixture(&[("write", JsonValue::Null)]).0;
        let hidden = validate(
            r#"(eval (call write (input "x")))"#,
            &registry,
            &AllowList::new(["read"]),
        )
        .unwrap_err();
        assert_eq!(
            hidden.diagnostic.as_deref().map(|error| error.code),
            Some(crate::yao::DiagnosticCode::EffectEscape)
        );
        assert!(
            hidden.message.contains("not callable from an eval program"),
            "{}",
            hidden.message
        );

        let unknown = validate(
            r#"(eval (call missing (input "x")))"#,
            &registry,
            &AllowList::new(["missing"]),
        )
        .unwrap_err();
        assert_eq!(
            unknown.diagnostic.as_deref().map(|error| error.code),
            Some(crate::yao::DiagnosticCode::UnknownName)
        );
        assert!(unknown.message.contains("unknown tool 'missing'"));
    }

    #[test]
    fn an_empty_configuration_closes_the_gate_and_says_so() {
        let description = EvalTool::description(&[]);
        assert!(
            description.contains("this deployment exposes no tools inside the tree"),
            "an empty gate must be described, not left looking like the default: {description}"
        );
    }

    #[tokio::test]
    async fn a_declaration_narrows_calls_and_bounds_infer() {
        // Declared: search only. A call to read is refused even though the
        // deployment gate would allow it, and the infer host is offered
        // exactly the declaration — the part static analysis cannot reach.
        let (registry, _) = fixture(&[("search", serde_json::json!([]))]);
        let error = validate_legacy_source(
            r#"(eval (requires (tools search)) (call read (path "a")))"#,
            &registry,
            &gate(),
        )
        .expect_err("an undeclared call must be refused")
        .message;
        assert!(error.contains("accepts only search"), "got: {error}");

        let program = validate(
            r#"(eval
                 (requires (tools search))
                 (seq
                   (bind r (call search (query "x")))
                   (infer
                     (captures r)
                     (returns String)
                     (seq
                       (call search (query "supporting evidence"))
                       "判断 r"))))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        assert_eq!(program.declared_tools(), Some(&["search".to_string()][..]));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let offered = Arc::new(Mutex::new(Vec::new()));
        let host: Arc<dyn RuntimeInference> = Arc::new(ScriptedHost {
            answer: r#""ok""#.to_string(),
            seen,
            tools_offered: Arc::clone(&offered),
        });
        evaluate(&program, Arc::clone(&registry), host)
            .await
            .unwrap();
        assert_eq!(
            offered.lock().unwrap().as_slice(),
            &[Some(vec!["search".to_string()])]
        );
    }

    #[tokio::test]
    async fn infer_can_explicitly_close_or_narrow_its_own_tool_scope() {
        let (registry, _) = fixture(&[
            ("read", serde_json::json!("evidence")),
            ("search", serde_json::json!([])),
        ]);
        let pure = validate(
            r#"(eval
                 (requires (tools read search))
                 (seq
                   (bind evidence (call read (path "a")))
                   (infer
                     (captures evidence)
                     (returns String)
                     "judge evidence")))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let offered = Arc::new(Mutex::new(Vec::new()));
        let host: Arc<dyn RuntimeInference> = Arc::new(ScriptedHost {
            answer: r#""ok""#.to_string(),
            seen,
            tools_offered: Arc::clone(&offered),
        });
        evaluate(&pure, Arc::clone(&registry), host).await.unwrap();
        assert_eq!(offered.lock().unwrap().as_slice(), &[Some(Vec::new())]);

        let narrowed = validate(
            r#"(eval
                 (requires (tools read search))
                 (infer
                   (returns String)
                   (seq
                     (call search (query "research"))
                     "research")))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let offered = Arc::new(Mutex::new(Vec::new()));
        let host: Arc<dyn RuntimeInference> = Arc::new(ScriptedHost {
            answer: r#""ok""#.to_string(),
            seen,
            tools_offered: Arc::clone(&offered),
        });
        evaluate(&narrowed, registry, host).await.unwrap();
        assert_eq!(
            offered.lock().unwrap().as_slice(),
            &[Some(vec!["search".to_string()])]
        );
    }

    #[test]
    fn a_declaration_cannot_widen_the_deployment_gate() {
        // Asking for exec does not grant exec: the gate is the outer bound and
        // a program only ever narrows it.
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let error = validate_legacy_source(
            r#"(eval (requires (tools exec)) (call exec (command "ls")))"#,
            &registry,
            &gate(),
        )
        .expect_err("a declaration outside the gate is refused")
        .message;
        assert!(
            error.contains("not callable from an eval program"),
            "got: {error}"
        );
    }

    #[tokio::test]
    async fn legacy_migration_fixture_preserves_undeclared_plan_ir_semantics() {
        let (outcome, calls) = run(
            r#"(seq (bind f (call fixture_paths (path "src"))) (map $f e (call read (path $e))))"#,
            &[
                ("fixture_paths", serde_json::json!(["a.rs"])),
                ("read", serde_json::json!("body")),
            ],
        )
        .await;
        assert_eq!(outcome.unwrap(), serde_json::json!(["body"]));
        assert_eq!(calls.len(), 2);
    }

    #[test]
    fn shared_language_card_is_the_only_model_visible_operator_contract() {
        let card = crate::yao::LANGUAGE_CARD;
        assert!(card.contains("(seq E...)"));
        assert!(card.contains("(bind NAME E)"));
        assert!(card.contains("(match VALUE"));
        assert!(card.contains("call TOOL"));
        assert!(card.contains("(par (branch NAME EXPR)..."));
        assert!(!EvalTool::description(&[]).contains("(operator seq"));
    }

    #[test]
    fn literals_keep_the_type_the_model_wrote() {
        assert_eq!(literal("12"), serde_json::json!(12));
        assert_eq!(literal("true"), serde_json::json!(true));
        assert_eq!(literal("src/foo.rs"), serde_json::json!("src/foo.rs"));
    }

    #[test]
    fn evaluator_ownership_is_explicit_and_bare_bodies_are_rejected() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let error = validate(r#"(call read (path "README.md"))"#, &registry, &gate())
            .unwrap_err()
            .message;
        assert!(error.contains("expected eval or infer"), "{error}");

        let model = validate(
            r#"(infer (returns String) "判断当前状态")"#,
            &registry,
            &gate(),
        )
        .unwrap();
        assert_eq!(model.owner(), EvaluationOwner::Model);
    }

    #[test]
    fn typed_source_is_the_only_public_source_language_and_rejects_version_forms() {
        let registry = fixture(&[]).0;
        validate(
            "(eval (dict (answer 1)))",
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .expect("unversioned typed source is admitted");
        let error = validate(
            r#"(eval (version "0.1") (dict (answer 1)))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap_err();
        assert!(error.message.contains("no in-band version"), "{error}");

        let error = validate(
            "(eval (seq (bind total (add 20 22)) (mul $total 2)))",
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap_err();
        assert!(
            error.message.contains("replace '$total' with 'total'"),
            "{error}"
        );
    }

    #[test]
    fn typed_plan_ir_round_trips_without_reparsing_yao() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let program = validate(
            r#"(eval
                 (requires (tools read))
                 (seq
                   (bind body (call read (path "README.md")))
                   (infer
                     (captures body)
                     (returns Json)
                     body)))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        let encoded = serde_json::to_string(&program).unwrap();
        let restored: Program = serde_json::from_str(&encoded).unwrap();
        assert_eq!(restored, program);
        assert!(encoded.contains("\"op\":\"call\""));
        assert!(encoded.contains("\"op\":\"reference\""));
    }

    #[test]
    fn plan_machine_replays_the_same_pending_effect_after_serialization() {
        let registry = fixture(&[
            ("fixture_paths", serde_json::json!(["a.rs", "b.rs"])),
            ("read", serde_json::json!("unused")),
        ])
        .0;
        let program = validate(
            r#"(eval
                 (seq
                   (bind raw (call fixture_paths (path "src")))
                   (bind files (decode (List String) raw))
                   (map files file (call read (path file)))))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&program).unwrap();
        let first = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect) => effect,
            other => panic!("expected first effect, got {other:?}"),
        };
        assert!(matches!(
            &first,
            PlanEffect::Call {
                sequence: 1,
                tool,
                arguments,
            } if tool == "fixture_paths" && arguments["path"] == "src"
        ));

        let encoded = serde_json::to_string(&machine).unwrap();
        let mut restored: PlanMachine = serde_json::from_str(&encoded).unwrap();
        assert_eq!(
            restored.advance(&registry),
            PlanAdvance::Suspended(first.clone())
        );
        assert!(restored
            .resume_effect(99, Ok(serde_json::json!(["wrong"])))
            .is_err());
        assert_eq!(restored.pending_effect(), Some(&first));

        restored
            .resume_effect(first.sequence(), Ok(serde_json::json!(["a.rs", "b.rs"])))
            .unwrap();
        let second = match restored.advance(&registry) {
            PlanAdvance::Suspended(effect) => effect,
            other => panic!("expected second effect, got {other:?}"),
        };
        assert!(matches!(
            &second,
            PlanEffect::Call {
                sequence: 2,
                tool,
                arguments,
            } if tool == "read" && arguments["path"] == "a.rs"
        ));
        restored
            .resume_effect(second.sequence(), Ok(serde_json::json!("A")))
            .unwrap();
        let third = match restored.advance(&registry) {
            PlanAdvance::Suspended(effect) => effect,
            other => panic!("expected third effect, got {other:?}"),
        };
        assert!(matches!(
            &third,
            PlanEffect::Call {
                sequence: 3,
                tool,
                arguments,
            } if tool == "read" && arguments["path"] == "b.rs"
        ));
        restored
            .resume_effect(third.sequence(), Ok(serde_json::json!("B")))
            .unwrap();
        assert_eq!(
            restored.advance(&registry),
            PlanAdvance::Complete(serde_json::json!(["A", "B"]))
        );
    }

    #[test]
    fn linked_hns_function_effect_resumes_after_plan_serialization() {
        let registry = fixture(&[("read", serde_json::json!("contents"))]).0;
        let functions = vec![r#"(fn load-file
                  (visibility exported)
                  (description "Load one file")
                  (params (path String))
                  (returns Json)
                  (effects (tool read))
                  (body (call read (path path))))"#
            .to_string()];
        let program = validate_with_functions(
            r#"(eval
                 (requires (tools read))
                 (load-file (path "README.md")))"#,
            &functions,
            false,
            &registry,
            &AllowList::new(["read"]),
        )
        .unwrap();
        let encoded_program = serde_json::to_string(&program).unwrap();
        assert!(encoded_program.contains("function_application"));
        assert!(encoded_program.contains("load-file"));

        let mut machine = PlanMachine::new(&program).unwrap();
        let effect = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Call { .. }) => effect,
            other => panic!("expected linked function call, got {other:?}"),
        };
        assert!(matches!(
            &effect,
            PlanEffect::Call {
                tool,
                arguments,
                ..
            } if tool == "read" && arguments["path"] == "README.md"
        ));

        let encoded_machine = serde_json::to_string(&machine).unwrap();
        let mut restored: PlanMachine = serde_json::from_str(&encoded_machine).unwrap();
        assert_eq!(restored.pending_effect(), Some(&effect));
        restored
            .resume_effect(effect.sequence(), Ok(serde_json::json!("contents")))
            .unwrap();
        assert_eq!(
            restored.advance(&registry),
            PlanAdvance::Complete(serde_json::json!("contents"))
        );
    }

    #[test]
    fn plan_machine_routes_a_failed_effect_through_fallback() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let program = validate(
            r#"(eval
                 (fallback
                   (call read (path "primary"))
                   (call read (path "backup"))))"#,
            &registry,
            &gate(),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&program).unwrap();
        let primary = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect) => effect,
            other => panic!("expected primary effect, got {other:?}"),
        };
        machine
            .resume_effect(primary.sequence(), Err("not found".to_string()))
            .unwrap();
        let backup = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect) => effect,
            other => panic!("expected backup effect, got {other:?}"),
        };
        assert!(matches!(
            &backup,
            PlanEffect::Call {
                tool,
                arguments,
                ..
            } if tool == "read" && arguments["path"] == "backup"
        ));
        machine
            .resume_effect(backup.sequence(), Ok(serde_json::json!("recovered")))
            .unwrap();
        assert_eq!(
            machine.advance(&registry),
            PlanAdvance::Complete(serde_json::json!("recovered"))
        );
    }

    #[test]
    fn typed_pure_program_executes_through_the_same_plan_machine() {
        let registry = fixture(&[]).0;
        let program = validate(
            r#"(eval
                 (seq
                   (bind x (add 2 3))
                   (if (eq x 5) (mul x 2) 0)))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        assert!(matches!(program.root(), PlanNode::Typed { .. }));

        let mut machine = PlanMachine::new(&program).unwrap();
        assert_eq!(
            machine.advance(&registry),
            PlanAdvance::Complete(serde_json::json!(10))
        );
    }

    #[test]
    fn typed_effects_decode_and_resume_identically_after_serialization() {
        let registry = fixture(&[("read", serde_json::json!("evidence"))]).0;
        let program = validate(
            r#"(eval
                 (requires (tools read))
                 (seq
                   (bind evidence (call read (path "a.txt")))
                   (bind score
                     (infer
                       (captures evidence)
                       (returns Int)
                       (if (eq (decode String evidence) "evidence") 41 0)))
                   (add score 1)))"#,
            &registry,
            &AllowList::new(["read"]),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&program).unwrap();

        let call = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Call { .. }) => effect,
            other => panic!("expected typed call, got {other:?}"),
        };
        let encoded = serde_json::to_string(&machine).unwrap();
        let mut machine: PlanMachine = serde_json::from_str(&encoded).unwrap();
        assert_eq!(machine.pending_effect(), Some(&call));
        machine
            .resume_effect(call.sequence(), Ok(serde_json::json!("evidence")))
            .unwrap();

        let inference = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) => effect,
            other => panic!("expected typed infer, got {other:?}"),
        };
        let PlanEffect::Infer { result, .. } = inference.clone() else {
            unreachable!()
        };
        assert!(matches!(
            result,
            InferResultKind::Json {
                ty: crate::yao::Type::Int,
                ..
            }
        ));
        let decoded = decode_infer_result(result, JsonValue::String("41".to_string())).unwrap();

        let encoded = serde_json::to_string(&machine).unwrap();
        let mut machine: PlanMachine = serde_json::from_str(&encoded).unwrap();
        assert_eq!(machine.pending_effect(), Some(&inference));
        machine
            .resume_effect(inference.sequence(), Ok(decoded))
            .unwrap();
        assert_eq!(
            machine.advance(&registry),
            PlanAdvance::Complete(serde_json::json!(42))
        );
    }

    #[test]
    fn infer_value_provenance_survives_alias_function_tail_and_restart_not_transformation() {
        use serde_json::json;

        let registry = fixture(&[]).0;
        let source = r#"(eval (requires (tools))
            (types (record Decision (execute Bool) (reply String)))
            (seq
                (bind decision (infer (returns Decision) "decide"))
                (bind alias decision)
                (if alias.execute "work" (unwrap (decision alias)))))"#;
        let functions = vec![
            r#"(fn unwrap (params (decision Decision)) (returns String) (body decision.reply))"#
                .to_string(),
        ];
        let program = validate_with_functions(
            source,
            &functions,
            true,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&program).unwrap();
        let PlanAdvance::Suspended(PlanEffect::Infer {
            sequence, result, ..
        }) = machine.advance(&registry)
        else {
            panic!("infer");
        };
        let decoded = decode_infer_result(
            result,
            JsonValue::String(r#"{"execute":false,"reply":"same words"}"#.into()),
        )
        .unwrap();
        machine.resume_effect(sequence, Ok(decoded)).unwrap();
        let mut machine: PlanMachine =
            serde_json::from_value(serde_json::to_value(machine).unwrap()).unwrap();
        assert_eq!(
            machine.advance(&registry),
            PlanAdvance::Complete(json!("same words"))
        );
        assert_eq!(
            machine.result_provenance(),
            Some(&ValueProvenance {
                effect_sequence: sequence,
                path: vec!["reply".into()]
            })
        );
        let program = validate(
            "(eval (seq (bind score (infer (returns Int) \"score\")) (add score 1)))",
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&program).unwrap();
        let PlanAdvance::Suspended(PlanEffect::Infer { sequence, .. }) = machine.advance(&registry)
        else {
            panic!("infer");
        };
        machine.resume_effect(sequence, Ok(json!(41))).unwrap();
        assert_eq!(machine.advance(&registry), PlanAdvance::Complete(json!(42)));
        assert_eq!(machine.result_provenance(), None);
    }

    #[test]
    fn string_infer_results_have_one_canonical_json_transport() {
        let result = || InferResultKind::Yao {
            ty: crate::yao::Type::String,
            definitions: BTreeMap::new(),
            span: crate::yao::SourceSpan::empty(crate::yao::SourceLocation::start()),
        };

        let decoded = decode_infer_result(
            result(),
            JsonValue::String(r#""./bin/morphz-microduck walk-steps --count 2""#.to_string()),
        )
        .unwrap();
        assert_eq!(
            decoded,
            JsonValue::String("./bin/morphz-microduck walk-steps --count 2".to_string())
        );

        let error = decode_infer_result(result(), JsonValue::String("A".to_string()))
            .expect_err("a bare model string is not valid JSON transport");
        assert!(error.contains("not valid JSON transport"), "{error}");
    }

    #[test]
    fn program_candidate_is_admitted_then_run_as_an_isolated_child_machine() {
        let registry = fixture(&[]).0;
        let parent = validate(
            r#"(eval
                 (seq
                   (bind generated
                     (infer
                       (returns (Program Int (effects)))
                       (seq
                         (bind target (add 20 22))
                         target)))
                   (run generated)))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&parent).unwrap();
        let inference = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) => effect,
            other => panic!("expected Program-producing infer, got {other:?}"),
        };
        let PlanEffect::Infer { result, .. } = inference.clone() else {
            unreachable!()
        };
        assert!(decode_infer_result_with_admission(
            result.clone(),
            serde_json::json!({"source": "(eval (add 20 22))"}),
            &registry,
            ProgramValueProvenance {
                parent_plan_execution_id: "parent-plan".into(),
                producer_evaluation_id: "child-eval".into(),
                terminal_event_id: Some("terminal-event".into()),
                validation_version: "yao-0.1".into(),
            },
        )
        .unwrap_err()
        .contains("raw Yao"));
        let admitted = decode_infer_result_with_admission(
            result,
            JsonValue::String("(eval (add 20 22))".to_string()),
            &registry,
            ProgramValueProvenance {
                parent_plan_execution_id: "parent-plan".into(),
                producer_evaluation_id: "child-eval".into(),
                terminal_event_id: Some("terminal-event".into()),
                validation_version: "yao-0.1".into(),
            },
        )
        .unwrap();
        assert_eq!(admitted["$yao"]["kind"], "program");
        assert!(admitted["$yao"]["hash"]
            .as_str()
            .unwrap()
            .starts_with("sha256:"));
        machine
            .resume_effect(inference.sequence(), Ok(admitted))
            .unwrap();

        let program_effect = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Program { .. }) => effect,
            other => panic!("expected durable Program child boundary, got {other:?}"),
        };
        let encoded = serde_json::to_string(&machine).unwrap();
        let mut restored: PlanMachine = serde_json::from_str(&encoded).unwrap();
        assert_eq!(restored.pending_effect(), Some(&program_effect));
        let PlanEffect::Program {
            sequence,
            mut machine,
            ..
        } = program_effect
        else {
            unreachable!()
        };
        assert_eq!(
            machine.advance(&registry),
            PlanAdvance::Complete(serde_json::json!(42))
        );
        restored
            .resume_effect(sequence, Ok(serde_json::json!(42)))
            .unwrap();
        assert_eq!(
            restored.advance(&registry),
            PlanAdvance::Complete(serde_json::json!(42))
        );
    }

    #[test]
    fn infer_root_program_value_is_admitted_and_runs_as_a_persisted_child_evaluation() {
        let registry = fixture(&[]).0;
        let parent = validate(
            r#"(eval
                 (seq
                   (bind generated
                     (infer
                       (returns (Program String (effects infer)))
                       (seq
                         (bind desired "continue model-owned evaluation")
                         desired)))
                   (run generated)))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let mut parent_machine = PlanMachine::new(&parent).unwrap();
        let producer = match parent_machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) => effect,
            other => panic!("expected Program-producing infer, got {other:?}"),
        };
        let PlanEffect::Infer { result, .. } = producer.clone() else {
            unreachable!()
        };
        let admitted = decode_infer_result_with_admission(
            result,
            JsonValue::String(r#"(infer "continue model-owned evaluation")"#.to_string()),
            &registry,
            ProgramValueProvenance {
                parent_plan_execution_id: "parent-plan".into(),
                producer_evaluation_id: "producer-evaluation".into(),
                terminal_event_id: Some("producer-terminal".into()),
                validation_version: "yao-0.1".into(),
            },
        )
        .unwrap();
        let decoded = decode_program_value(&admitted).unwrap();
        assert_eq!(decoded.program.owner(), EvaluationOwner::Model);

        parent_machine
            .resume_effect(producer.sequence(), Ok(admitted))
            .unwrap();
        let child = match parent_machine.advance(&registry) {
            PlanAdvance::Suspended(PlanEffect::Program { machine, .. }) => *machine,
            other => panic!("expected durable Program child boundary, got {other:?}"),
        };
        let encoded = serde_json::to_string(&child).unwrap();
        let mut restored: PlanMachine = serde_json::from_str(&encoded).unwrap();
        let child_evaluation = match restored.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) => effect,
            other => panic!("infer-root Program did not create a child Evaluation: {other:?}"),
        };
        let PlanEffect::Infer { result, .. } = child_evaluation.clone() else {
            unreachable!()
        };
        assert!(matches!(
            result,
            InferResultKind::Json {
                ty: crate::yao::Type::String,
                ..
            }
        ));
        restored
            .resume_effect(
                child_evaluation.sequence(),
                Ok(JsonValue::String("done".into())),
            )
            .unwrap();
        assert_eq!(
            restored.advance(&registry),
            PlanAdvance::Complete(JsonValue::String("done".into()))
        );
    }

    #[test]
    fn generated_program_inherits_only_the_runtime_snapshot() {
        let registry = fixture(&[]).0;
        let parent = validate(
            r#"(eval
                 (seq
                   (bind caller-local "must-not-leak")
                   (bind generated
                     (infer
                       (returns (Program (Ref Context) (effects)))
                       "produce a program that reads its Context Ref"))
                   (run generated)))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&parent).unwrap();
        machine
            .bind_runtime_environment(crate::yao::structural_record_value([
                (
                    "agent".into(),
                    crate::yao::reference_value("Agent", "agent-1"),
                ),
                (
                    "evaluation".into(),
                    crate::yao::reference_value("Evaluation", "evaluation-1"),
                ),
                (
                    "context".into(),
                    crate::yao::reference_value("Context", "context-1"),
                ),
                (
                    "objective".into(),
                    crate::yao::optional_reference_value("Objective", None),
                ),
                (
                    "harness".into(),
                    crate::yao::optional_reference_value("HarnessBinding", None),
                ),
                (
                    "capabilities".into(),
                    crate::yao::reference_value("CapabilitySet", "capabilities-1"),
                ),
                (
                    "principal".into(),
                    crate::yao::optional_reference_value("Principal", None),
                ),
                (
                    "execution_target".into(),
                    crate::yao::optional_reference_value("ExecutionTarget", None),
                ),
            ]))
            .unwrap();
        let inference = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) => effect,
            other => panic!("expected Program-producing infer, got {other:?}"),
        };
        let PlanEffect::Infer { result, .. } = inference.clone() else {
            unreachable!()
        };
        let admitted = decode_infer_result_with_admission(
            result,
            JsonValue::String("(eval runtime.context)".to_string()),
            &registry,
            ProgramValueProvenance {
                parent_plan_execution_id: "parent-plan".into(),
                producer_evaluation_id: "child-eval".into(),
                terminal_event_id: Some("terminal-event".into()),
                validation_version: "yao-0.1".into(),
            },
        )
        .unwrap();
        machine
            .resume_effect(inference.sequence(), Ok(admitted))
            .unwrap();
        let PlanEffect::Program {
            machine: mut child, ..
        } = (match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Program { .. }) => effect,
            other => panic!("expected Program child, got {other:?}"),
        })
        else {
            unreachable!()
        };
        assert!(!child.env.contains_key("caller-local"));
        assert_eq!(
            child.runtime_reference_id("context").as_deref(),
            Some("context-1")
        );
        assert_eq!(
            child.advance(&registry),
            PlanAdvance::Complete(crate::yao::reference_value("Context", "context-1"))
        );
    }

    #[test]
    fn v012_persisted_program_values_and_continuations_recover_without_recompilation() {
        let fixtures: Vec<JsonValue> = serde_json::from_str(include_str!(
            "../../yao/tests/fixtures/v0.1.2-programs.json"
        ))
        .unwrap();
        for fixture in fixtures {
            let old = &fixture["program"];
            let node = serde_json::json!({"op":"typed", "program":old});
            let program = serde_json::json!({
                "owner":"runtime", "root":node, "tools":[], "declared":null
            });
            let admitted = serde_json::json!({"$yao":{
                "kind":"program", "hash":old["source_hash"], "value":{
                    "hash":old["source_hash"], "source":old["canonical_source"],
                    "program":program, "output":old["output"], "effects":old["effects"],
                    "provenance":{
                        "parent_plan_execution_id":"fixture-parent",
                        "producer_evaluation_id":"fixture-evaluation",
                        "terminal_event_id":null, "validation_version":"yao-0.1"
                    }
                }
            }});
            let decoded = decode_program_value(&admitted).unwrap();
            assert_eq!(encode_program_value(&decoded).unwrap(), admitted);
            // v0.1.2 queued PlanMachine envelope, with the original typed body.
            let mut machine: PlanMachine = serde_json::from_value(serde_json::json!({
                "frames":[{"kind":"eval", "node":node}], "env":{},
                "signal":null, "pending":null, "terminal":null, "declared_tools":null,
                "budget":{"calls_left":32,"infers_left":8,"programs_left":8},
                "next_effect_sequence":1, "typed_definitions":old["types"]
            }))
            .unwrap();
            let registry = Registry::new();
            let expected = match fixture["name"].as_str().unwrap() {
                "infer_with_continuation" => serde_json::json!(43),
                "legacy_returns" => serde_json::json!("hello"),
                _ => serde_json::json!(42),
            };
            let mut result = machine.advance(&registry);
            if let PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) = result {
                let sequence = effect.sequence();
                // Restoring a suspended continuation must resume that effect,
                // not recompile/replay the enclosing program.
                machine = serde_json::from_value(serde_json::to_value(&machine).unwrap()).unwrap();
                let reply = if fixture["name"] == "legacy_returns" {
                    serde_json::json!("hello")
                } else {
                    serde_json::json!(42)
                };
                machine.resume_effect(sequence, Ok(reply)).unwrap();
                result = machine.advance(&registry);
            }
            assert_eq!(result, PlanAdvance::Complete(expected));
        }
    }

    #[test]
    fn program_admission_requires_raw_yao_and_rejects_version_contract_escape_and_forgery() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let provenance = || ProgramValueProvenance {
            parent_plan_execution_id: "parent-plan".into(),
            producer_evaluation_id: "child-eval".into(),
            terminal_event_id: None,
            validation_version: "yao-0.1".into(),
        };
        let empty = crate::yao::EffectSet::default();
        let admitted = admit_program_value_candidate(
            &crate::yao::Type::Int,
            &empty,
            "(eval   1 ; normalize me\n)",
            &registry,
            provenance(),
        )
        .expect("unversioned Program Value source is admitted");
        let decoded = decode_program_value(&admitted).expect("admitted Program Value is decodable");
        assert_eq!(decoded.source, "(eval 1)");
        let infer_effects = crate::yao::EffectSet::new([crate::yao::Effect::Infer]);
        let admitted_infer = admit_program_value_candidate(
            &crate::yao::Type::String,
            &infer_effects,
            r#"(infer "continue")"#,
            &registry,
            provenance(),
        )
        .expect("model-owned Yao root is a valid Program Value");
        let decoded_infer =
            decode_program_value(&admitted_infer).expect("infer Program Value is decodable");
        assert_eq!(decoded_infer.program.owner(), EvaluationOwner::Model);
        assert!(decoded_infer.effects.contains(&crate::yao::Effect::Infer));
        assert!(admit_program_value_candidate(
            &crate::yao::Type::String,
            &empty,
            r#"(infer "continue")"#,
            &registry,
            provenance(),
        )
        .unwrap_err()
        .contains("effects"));
        let mut tampered_source = admitted.clone();
        *tampered_source
            .pointer_mut("/$yao/value/source")
            .expect("encoded Program Value carries canonical source") =
            JsonValue::String("(eval 2)".to_string());
        assert!(decode_program_value(&tampered_source)
            .unwrap_err()
            .contains("content hash"));
        assert!(admit_program_value_candidate(
            &crate::yao::Type::Int,
            &empty,
            r#"(eval (version "0.1") 1)"#,
            &registry,
            provenance(),
        )
        .unwrap_err()
        .contains("version"));
        assert!(admit_program_value_candidate(
            &crate::yao::Type::Int,
            &empty,
            r#"(eval "wrong")"#,
            &registry,
            provenance(),
        )
        .unwrap_err()
        .contains("not assignable"));
        assert!(admit_program_value_candidate(
            &crate::yao::Type::Json,
            &empty,
            r#"(eval (requires (tools read)) (call read (path "x")))"#,
            &registry,
            provenance(),
        )
        .is_err());
        assert!(admit_program_value_candidate(
            &crate::yao::Type::Int,
            &empty,
            "```lisp\n(eval 1)\n```",
            &registry,
            provenance(),
        )
        .is_err());
        assert!(admit_program_value_candidate(
            &crate::yao::Type::Int,
            &empty,
            r#"{"source":"(eval 1)"}"#,
            &registry,
            provenance(),
        )
        .is_err());
        assert!(decode_program_value(&serde_json::json!({
            "$yao": {"kind": "program", "hash": "sha256:forged", "value": {}}
        }))
        .is_err());
    }

    #[test]
    fn nested_program_values_consume_the_shared_depth_budget_without_refill() {
        let registry = fixture(&[]).0;
        let parent_source = r#"(eval
              (seq
               (bind generated
                 (infer
                   (returns (Program Int (effects)))
                   (seq
                     (bind target 42)
                     target)))
               (run generated)))"#;
        let program = validate(
            parent_source,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .unwrap();
        let mut machine = PlanMachine::new(&program).unwrap();
        let provenance = || ProgramValueProvenance {
            parent_plan_execution_id: "recursive-parent".into(),
            producer_evaluation_id: "recursive-evaluation".into(),
            terminal_event_id: None,
            validation_version: "yao-0.1".into(),
        };
        let inference = match machine.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) => effect,
            other => panic!("expected Program-producing inference, got {other:?}"),
        };
        let PlanEffect::Infer { result, .. } = inference.clone() else {
            unreachable!()
        };
        let admitted = decode_infer_result_with_admission(
            result,
            JsonValue::String("(eval 42)".to_string()),
            &registry,
            provenance(),
        )
        .unwrap();
        machine
            .resume_effect(inference.sequence(), Ok(admitted.clone()))
            .unwrap();
        let child = match machine.advance(&registry) {
            PlanAdvance::Suspended(PlanEffect::Program { machine, .. }) => *machine,
            other => panic!("expected admitted child, got {other:?}"),
        };
        assert_eq!(machine.budget.programs_left, 0);
        assert_eq!(child.budget.programs_left, MAX_PROGRAM_VALUE_NESTING - 1);

        let mut exhausted = PlanMachine::new(&program).unwrap();
        let inference = match exhausted.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Infer { .. }) => effect,
            other => panic!("expected Program-producing inference, got {other:?}"),
        };
        exhausted
            .resume_effect(inference.sequence(), Ok(admitted))
            .unwrap();
        exhausted.budget.programs_left = 0;
        match exhausted.advance(&registry) {
            PlanAdvance::Failed(error) => assert!(
                error.message.contains("nesting exceeds the limit"),
                "unexpected error: {error}"
            ),
            other => panic!("depth budget was silently refilled: {other:?}"),
        }
    }

    #[test]
    fn typed_tool_arguments_are_rejected_before_effect_handoff() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let error = validate(
            r#"(eval
                 (requires (tools read))
                 (call read (path 42)))"#,
            &registry,
            &AllowList::new(["read"]),
        )
        .unwrap_err();
        assert!(error.message.contains("Yao typed admission"), "{error}");
        assert!(error.message.contains("type"), "{error}");
        assert!(error.diagnostic.is_some());
    }

    #[test]
    fn heterogeneous_dict_admission_is_english_and_explains_the_record_repair() {
        let registry = fixture(&[]).0;
        let error = validate(
            r#"(eval (dict (sum 42) (note "mixed")))"#,
            &registry,
            &AllowList::new(Vec::<String>::new()),
        )
        .expect_err("a Map<T> cannot mix Int and String values");

        assert_eq!(
            error.diagnostic.as_ref().map(|diagnostic| diagnostic.code),
            Some(crate::yao::DiagnosticCode::TypeMismatch)
        );
        assert!(
            error.message.contains("Yao typed admission failed"),
            "{error}"
        );
        assert!(
            error.message.contains("field 'note' has type String"),
            "{error}"
        );
        assert!(error.message.contains("homogeneous Map<T>"), "{error}");
        assert!(error.message.contains("named record"), "{error}");
        assert!(
            !error
                .message
                .chars()
                .any(|character| ('\u{4e00}'..='\u{9fff}').contains(&character)),
            "core admission diagnostics must remain canonical English: {error}"
        );
    }

    #[test]
    fn typed_par_persists_isolated_child_machines_and_joins_in_source_order() {
        let registry = fixture(&[("read", JsonValue::Null)]).0;
        let program = validate(
            r#"(eval
                 (requires (tools read))
                 (par
                   (branch alpha (call read (path "a")))
                   (branch beta (call read (path "b")))))"#,
            &registry,
            &AllowList::new(["read"]),
        )
        .unwrap();
        let mut parent = PlanMachine::new(&program).unwrap();
        let effect = match parent.advance(&registry) {
            PlanAdvance::Suspended(effect @ PlanEffect::Parallel { .. }) => effect,
            other => panic!("expected persistent par boundary, got {other:?}"),
        };
        let encoded = serde_json::to_string(&parent).unwrap();
        let mut parent: PlanMachine = serde_json::from_str(&encoded).unwrap();
        assert_eq!(parent.pending_effect(), Some(&effect));

        let PlanEffect::Parallel { branches, sequence } = effect else {
            unreachable!()
        };
        assert_eq!(
            branches
                .iter()
                .map(|branch| branch.name.as_str())
                .collect::<Vec<_>>(),
            ["alpha", "beta"]
        );
        let mut results = Vec::new();
        for (index, branch) in branches.into_iter().enumerate() {
            let mut child = branch.machine;
            let call = match child.advance(&registry) {
                PlanAdvance::Suspended(effect @ PlanEffect::Call { .. }) => effect,
                other => panic!("expected branch call, got {other:?}"),
            };
            let encoded = serde_json::to_string(&child).unwrap();
            let mut child: PlanMachine = serde_json::from_str(&encoded).unwrap();
            let value = serde_json::json!(format!("result-{index}"));
            child
                .resume_effect(call.sequence(), Ok(value.clone()))
                .unwrap();
            assert_eq!(
                child.advance(&registry),
                PlanAdvance::Complete(value.clone())
            );
            results.push((branch.name, value));
        }
        parent
            .resume_effect(sequence, Ok(crate::yao::structural_record_value(results)))
            .unwrap();
        let PlanAdvance::Complete(value) = parent.advance(&registry) else {
            panic!("joined par did not complete")
        };
        let fields = value["$yao"]["fields"].as_array().unwrap();
        assert_eq!(fields[0]["name"], "alpha");
        assert_eq!(fields[1]["name"], "beta");
        assert_eq!(fields[0]["value"], "result-0");
        assert_eq!(fields[1]["value"], "result-1");
    }

    #[tokio::test]
    async fn convenience_evaluator_preserves_par_isolation_and_result_order() {
        let (registry, calls) = fixture(&[("read", JsonValue::Null)]);
        let program = validate(
            r#"(eval
                 (requires (tools read))
                 (par
                   (branch first (call read (path "one")))
                   (branch second (call read (path "two")))))"#,
            &registry,
            &AllowList::new(["read"]),
        )
        .unwrap();
        let value = evaluate(&program, registry, host("unused").0)
            .await
            .unwrap();
        let fields = value["$yao"]["fields"].as_array().unwrap();
        assert_eq!(fields[0]["name"], "first");
        assert_eq!(fields[1]["name"], "second");
        assert_eq!(calls.lock().unwrap().len(), 2);
    }
}
