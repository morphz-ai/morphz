//! Compile-time API specification, schema extraction, and Explorer generator.
//!
//! All HTTP routes are extracted directly from `web.rs`, all request/query/
//! response/WebSocket schemas come from `schemars::JsonSchema` on compiled
//! Morphz structs, and all JSON examples are validated against real `serde`
//! types so documentation cannot silently drift from the server.

use crate::approval::{ApprovalAction, ApprovalScope, CapabilityDelta};
use crate::context::{
    Custom, CustomCommandReceipt, CustomKey, CustomMutation, CustomPage, CustomSummary,
    PutCustomCommand, ThreadCustomManifest,
};
use crate::event::{
    Event, TYPE_AGENT_CALL, TYPE_CONTEXT_SEED, TYPE_CONTEXT_TRANSACTION, TYPE_EXCEPTION,
    TYPE_FILE_CHANGE, TYPE_INFER_REQUEST, TYPE_PROPOSAL, TYPE_RUNTIME_WAKE, TYPE_SESSION_MESSAGE,
    TYPE_SESSION_SIGNAL, TYPE_TOOL_OUTPUT, TYPE_USER_MESSAGE,
};
use crate::lane::{LaneAnchor, LaneInput};
use crate::llm::{ModelStreamEvent, ModelUsage, ReasoningEffort};
use crate::memory::{
    AgentRecord, ApprovalStatus, CognitiveContextRecord, InitialSessionEvaluation,
    MessageDispatchMode, PrincipalRecord, RuntimeDirectoryPage, SessionAttentionState,
    SessionContextSharing, SessionMountKind, SessionRecord, SessionStatus, SessionTimelineCursor,
    SessionTimelineItem, ThreadKind, ThreadLifecycle,
};
use crate::model_input::{
    MessageAttachmentStage, MessageAttachmentStagePage, MessageAttachmentStageStatus,
};
use crate::permission::{PermissionMode, SandboxMode};
use crate::runtime::{
    SessionApprovalChoice, SessionApprovalCommand, SessionApprovalPage, SessionApprovalView,
    SessionTargetFileLocation, SessionTargetFileRead,
};
use crate::web::{
    ApiErrorDetail, ApiErrorEnvelope, AuthQuery, AuthTicketPurpose, CancelSessionTurnRequest,
    ContextMountRequest, CreateAgentRequest, CreateContextRequest,
    CreateMessageAttachmentStageRequest, CreateSessionRequest, CustomQuery,
    EnsureSelfPrincipalResponse, EventQuery, IncomingMessageAttachment, IssueAuthTicketRequest,
    IssueAuthTicketResponse, MessageAttachmentStagesQuery, RetryDialogueTurnRequest,
    SendMessageRequest, SendMessageResponse, SessionEventsResponse, SessionListQuery,
    SessionListResponse, SessionPermissionModePatch, SessionTimelineHttpQuery,
    SessionTimelineResponse, SessionTurnThreadView, UpdateContextRequest,
    UpdateSessionPolicyRequest, UpdateSessionRequest, WebSocketReadQuery,
};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

const EXPLORER_TEMPLATE: &str = include_str!("api_explorer_template.html");
const EXPLORER_SPEC_PLACEHOLDER: &str = "/*__MORPHZ_OPENAPI_SPEC__*/{}";
const WEB_SOURCE: &str = include_str!("web.rs");

const STATIC_ASSET_PATHS: &[&str] = &[
    "/",
    "/assets/app.js",
    "/assets/app.css",
    "/favicon.svg",
    "/icons.svg",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountedRoute {
    pub path: String,
    pub openapi_path: String,
    pub method: String,
    pub handler: String,
}

#[derive(Debug, Clone)]
struct OperationMeta {
    summary: &'static str,
    description: &'static str,
    sdk_method: Option<&'static str>,
    request_schema: Option<&'static str>,
    query_schema: Option<&'static str>,
    response_schema: Option<&'static str>,
    scenarios: &'static [&'static str],
}

fn fixed_timestamp() -> DateTime<Utc> {
    DateTime::parse_from_rfc3339("2026-12-06T08:00:00Z")
        .expect("fixed timestamp is valid RFC3339")
        .with_timezone(&Utc)
}

pub fn to_openapi_path(path: &str) -> String {
    path.split('/')
        .map(|segment| {
            if let Some(param) = segment.strip_prefix(':') {
                format!("{{{param}}}")
            } else {
                segment.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn capitalize_ascii_token(token: &str) -> String {
    let mut chars = token.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::new();
    out.push(first.to_ascii_uppercase());
    for ch in chars {
        out.push(ch.to_ascii_lowercase());
    }
    out
}

fn pascal_segments(input: &str) -> String {
    input
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .map(capitalize_ascii_token)
        .collect()
}

pub fn stable_operation_id(method: &str, openapi_path: &str) -> String {
    let mut out = method.to_ascii_lowercase();
    for segment in openapi_path.trim_matches('/').split('/') {
        if segment.is_empty() {
            continue;
        }
        if let Some(param) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            out.push_str("By");
            out.push_str(&pascal_segments(param));
        } else {
            out.push_str(&pascal_segments(segment));
        }
    }
    out
}

fn operation_success_responses(
    method: &str,
    path: &str,
) -> &'static [(&'static str, &'static str, bool)] {
    match (method, path) {
        ("POST", "/api/admin/agents")
        | ("POST", "/api/admin/contexts/:context_id/trajectories/rewards")
        | ("POST", "/api/admin/contexts/:context_id/trajectories/verifiers")
        | ("POST", "/api/admin/providers/accounts/:account_id/oauth/start")
        | ("POST", "/api/admin/providers/accounts/:account_id/oauth/start/:adapter_id")
        | ("POST", "/api/admin/providers/oauth/start")
        | ("POST", "/api/admin/secrets")
        | ("POST", "/api/admin/secrets/import")
        | ("POST", "/api/contexts")
        | ("POST", "/api/edge/pair")
        | ("POST", "/api/edge/pairing-codes")
        | ("POST", "/api/execution-target-authorizations")
        | ("POST", "/api/execution-targets")
        | ("POST", "/api/objectives")
        | ("POST", "/api/sessions") => &[("201", "Created", true)],
        ("POST", "/api/artifact-transfers") => &[("202", "Accepted", true)],
        ("POST", "/api/sessions/:session_id/target-file/read") => &[
            (
                "200",
                "Authorized file bytes or requested native-open location",
                false,
            ),
            (
                "503",
                "The original execution node is currently unavailable",
                false,
            ),
        ],
        ("POST", "/api/sessions/:session_id/messages") => &[
            ("202", "Message accepted for execution", true),
            ("200", "Idempotent duplicate receipt", true),
        ],
        ("POST", "/api/sessions/:session_id/dialogue-turns/:root_turn_id/retry") => &[
            ("202", "Retry accepted", true),
            ("200", "Idempotent duplicate receipt", true),
        ],
        ("POST", "/api/edge/nodes/:node_id/computer")
        | ("DELETE", "/api/admin/providers/oauth/:login_id/continue")
        | ("DELETE", "/api/admin/secrets/:name")
        | ("DELETE", "/api/sessions/:session_id/attachment-stages/:stage_id") => {
            &[("204", "No Content", false)]
        }
        ("POST", "/api/edge/nodes/:node_id/jobs/claim") => &[
            ("200", "Execution job claimed", true),
            ("204", "No pending execution job", false),
        ],
        ("GET", "/api/edge/nodes/:node_id/jobs/:job_id/artifact/download") => &[
            ("200", "Full artifact content", false),
            ("206", "Partial artifact content (when offset > 0)", false),
        ],
        ("GET", "/ws") => &[("101", "Switching Protocols (WebSocket upgrade)", false)],
        ("GET", "/ready") => &[
            ("200", "Runtime is ready to accept traffic", false),
            (
                "503",
                "Runtime is not ready (shutting down, parking, or storage unavailable)",
                false,
            ),
        ],
        _ => &[("200", "Successful response", true)],
    }
}

pub fn extract_mounted_routes() -> Vec<MountedRoute> {
    let router_section = WEB_SOURCE
        .split("let app = Router::new()")
        .nth(1)
        .and_then(|s| s.split(".fallback(").next())
        .expect("Router::new() block in web.rs");
    let custom_section = WEB_SOURCE
        .split("fn custom_operator_routes()")
        .nth(1)
        .and_then(|s| s.split("\nfn ").next())
        .expect("custom_operator_routes() block in web.rs");
    let combined = format!("{router_section}\n{custom_section}");

    let mut routes = Vec::new();
    for segment in combined.split(".route(").skip(1) {
        let Some(first_quote) = segment.find('"') else {
            continue;
        };
        let after_first = &segment[first_quote + 1..];
        let Some(end_quote) = after_first.find('"') else {
            continue;
        };
        let path = after_first[..end_quote].to_string();
        if STATIC_ASSET_PATHS.contains(&path.as_str()) {
            continue;
        }
        let rest = &after_first[end_quote + 1..];
        let expr = slice_balanced_call_arg(rest);
        let openapi_path = to_openapi_path(&path);
        for (method, handler) in parse_axum_method_chain(expr) {
            routes.push(MountedRoute {
                path: path.clone(),
                openapi_path: openapi_path.clone(),
                method,
                handler,
            });
        }
    }
    routes
}

fn slice_balanced_call_arg(input: &str) -> &str {
    let mut depth = 1usize;
    let mut in_string = false;
    let mut escaped = false;
    for (idx, ch) in input.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '(' => depth += 1,
            ')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return input[..idx].trim_start_matches([',', ' ', '\n', '\r', '\t']);
                }
            }
            _ => {}
        }
    }
    input
}

fn parse_axum_method_chain(expr: &str) -> Vec<(String, String)> {
    const METHODS: &[(&str, &str)] = &[
        ("axum::routing::get(", "GET"),
        ("axum::routing::post(", "POST"),
        ("axum::routing::put(", "PUT"),
        ("axum::routing::patch(", "PATCH"),
        ("axum::routing::delete(", "DELETE"),
        ("get(", "GET"),
        ("post(", "POST"),
        ("put(", "PUT"),
        ("patch(", "PATCH"),
        ("delete(", "DELETE"),
    ];
    let mut out = Vec::new();
    let mut idx = 0;
    let bytes = expr.as_bytes();
    while idx < bytes.len() {
        let slice = &expr[idx..];
        let boundary_ok = idx == 0
            || matches!(
                bytes[idx - 1],
                b'.' | b' ' | b'\n' | b'\r' | b'\t' | b',' | b'('
            );
        if boundary_ok {
            if let Some(&(prefix, http_method)) =
                METHODS.iter().find(|&&(p, _)| slice.starts_with(p))
            {
                let arg_start = idx + prefix.len();
                let arg = extract_paren_inner(&expr[arg_start..]);
                let clean = arg.split_whitespace().collect::<Vec<_>>().join(" ");
                let handler = if clean.starts_with("||") {
                    "inline_health_probe".to_string()
                } else {
                    clean
                };
                out.push((http_method.to_string(), handler));
                idx = arg_start + arg.len();
                continue;
            }
        }
        idx += slice.chars().next().map_or(1, char::len_utf8);
    }
    out
}

fn extract_paren_inner(s: &str) -> &str {
    let mut depth = 1usize;
    for (idx, ch) in s.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return s[..idx].trim();
                }
            }
            _ => {}
        }
    }
    s.trim()
}

fn register_schema<T: schemars::JsonSchema>(
    generator: &mut schemars::r#gen::SchemaGenerator,
    extra: &mut BTreeMap<String, Value>,
) {
    let schema = generator.subschema_for::<T>();
    let value = serde_json::to_value(schema).expect("schema serializes to JSON");
    // Ensure top-level enums/structs without `$ref` indirection still exist in components.schemas.
    if let Some(obj) = value.as_object() {
        if !obj.contains_key("$ref") {
            let short_name = T::schema_name();
            extra.insert(short_name, value);
        }
    }
}

pub fn collect_schemas() -> Map<String, Value> {
    let settings = schemars::r#gen::SchemaSettings::openapi3().with(|s| {
        s.definitions_path = "#/components/schemas/".to_string();
    });
    let mut generator = settings.into_generator();
    let mut extra = BTreeMap::new();

    // WebSocket & Events
    register_schema::<Event>(&mut generator, &mut extra);
    register_schema::<ModelStreamEvent>(&mut generator, &mut extra);
    register_schema::<ModelUsage>(&mut generator, &mut extra);
    register_schema::<ReasoningEffort>(&mut generator, &mut extra);

    // HTTP Requests & Queries
    register_schema::<AuthTicketPurpose>(&mut generator, &mut extra);
    register_schema::<IssueAuthTicketRequest>(&mut generator, &mut extra);
    register_schema::<AuthQuery>(&mut generator, &mut extra);
    register_schema::<WebSocketReadQuery>(&mut generator, &mut extra);
    register_schema::<CreateSessionRequest>(&mut generator, &mut extra);
    register_schema::<ContextMountRequest>(&mut generator, &mut extra);
    register_schema::<UpdateSessionRequest>(&mut generator, &mut extra);
    register_schema::<UpdateSessionPolicyRequest>(&mut generator, &mut extra);
    register_schema::<SessionPermissionModePatch>(&mut generator, &mut extra);
    register_schema::<SessionListQuery>(&mut generator, &mut extra);
    register_schema::<crate::session_io::Request>(&mut generator, &mut extra);
    register_schema::<crate::web::SessionIoReceipt>(&mut generator, &mut extra);
    register_schema::<SendMessageRequest>(&mut generator, &mut extra);
    register_schema::<IncomingMessageAttachment>(&mut generator, &mut extra);
    register_schema::<CreateMessageAttachmentStageRequest>(&mut generator, &mut extra);
    register_schema::<MessageAttachmentStagesQuery>(&mut generator, &mut extra);
    register_schema::<SessionTimelineHttpQuery>(&mut generator, &mut extra);
    register_schema::<EventQuery>(&mut generator, &mut extra);
    register_schema::<CancelSessionTurnRequest>(&mut generator, &mut extra);
    register_schema::<RetryDialogueTurnRequest>(&mut generator, &mut extra);
    register_schema::<CreateAgentRequest>(&mut generator, &mut extra);
    register_schema::<CreateContextRequest>(&mut generator, &mut extra);
    register_schema::<UpdateContextRequest>(&mut generator, &mut extra);
    register_schema::<CustomQuery>(&mut generator, &mut extra);
    register_schema::<PutCustomCommand>(&mut generator, &mut extra);
    register_schema::<CustomKey>(&mut generator, &mut extra);
    register_schema::<SessionApprovalCommand>(&mut generator, &mut extra);
    register_schema::<SessionApprovalChoice>(&mut generator, &mut extra);
    register_schema::<SessionTargetFileLocation>(&mut generator, &mut extra);
    register_schema::<SessionTargetFileRead>(&mut generator, &mut extra);

    // HTTP Responses & Domain Models
    register_schema::<IssueAuthTicketResponse>(&mut generator, &mut extra);
    register_schema::<EnsureSelfPrincipalResponse>(&mut generator, &mut extra);
    register_schema::<ApiErrorEnvelope>(&mut generator, &mut extra);
    register_schema::<ApiErrorDetail>(&mut generator, &mut extra);
    register_schema::<SessionRecord>(&mut generator, &mut extra);
    register_schema::<SessionStatus>(&mut generator, &mut extra);
    register_schema::<SessionMountKind>(&mut generator, &mut extra);
    register_schema::<SessionContextSharing>(&mut generator, &mut extra);
    register_schema::<SessionAttentionState>(&mut generator, &mut extra);
    register_schema::<InitialSessionEvaluation>(&mut generator, &mut extra);
    register_schema::<SessionListResponse>(&mut generator, &mut extra);
    register_schema::<RuntimeDirectoryPage>(&mut generator, &mut extra);
    register_schema::<PrincipalRecord>(&mut generator, &mut extra);
    register_schema::<AgentRecord>(&mut generator, &mut extra);
    register_schema::<CognitiveContextRecord>(&mut generator, &mut extra);
    register_schema::<SendMessageResponse>(&mut generator, &mut extra);
    register_schema::<MessageDispatchMode>(&mut generator, &mut extra);
    register_schema::<SessionTimelineResponse>(&mut generator, &mut extra);
    register_schema::<SessionTimelineItem>(&mut generator, &mut extra);
    register_schema::<SessionTimelineCursor>(&mut generator, &mut extra);
    register_schema::<SessionEventsResponse>(&mut generator, &mut extra);
    register_schema::<SessionTurnThreadView>(&mut generator, &mut extra);
    register_schema::<ThreadKind>(&mut generator, &mut extra);
    register_schema::<ThreadLifecycle>(&mut generator, &mut extra);
    register_schema::<LaneInput>(&mut generator, &mut extra);
    register_schema::<LaneAnchor>(&mut generator, &mut extra);
    register_schema::<MessageAttachmentStage>(&mut generator, &mut extra);
    register_schema::<MessageAttachmentStagePage>(&mut generator, &mut extra);
    register_schema::<MessageAttachmentStageStatus>(&mut generator, &mut extra);
    register_schema::<SessionApprovalView>(&mut generator, &mut extra);
    register_schema::<SessionApprovalPage>(&mut generator, &mut extra);
    register_schema::<ApprovalStatus>(&mut generator, &mut extra);
    register_schema::<ApprovalAction>(&mut generator, &mut extra);
    register_schema::<ApprovalScope>(&mut generator, &mut extra);
    register_schema::<CapabilityDelta>(&mut generator, &mut extra);
    register_schema::<Custom>(&mut generator, &mut extra);
    register_schema::<CustomSummary>(&mut generator, &mut extra);
    register_schema::<CustomPage>(&mut generator, &mut extra);
    register_schema::<CustomCommandReceipt>(&mut generator, &mut extra);
    register_schema::<CustomMutation>(&mut generator, &mut extra);
    register_schema::<ThreadCustomManifest>(&mut generator, &mut extra);
    register_schema::<PermissionMode>(&mut generator, &mut extra);
    register_schema::<SandboxMode>(&mut generator, &mut extra);

    let mut combined = BTreeMap::new();
    for (name, schema) in generator.take_definitions() {
        combined.insert(
            name,
            serde_json::to_value(schema).expect("definition schema serializes"),
        );
    }
    for (name, schema) in extra {
        combined.entry(name).or_insert(schema);
    }
    combined.into_iter().collect()
}

fn operation_catalog() -> BTreeMap<(&'static str, &'static str), OperationMeta> {
    let entries: &[((&str, &str), OperationMeta)] = &[
        (
            ("POST", "/api/auth/ticket"),
            OperationMeta {
                summary: "换取 30 秒单次有效传输票据（WebSocket / 资源直链专用）",
                description: "用 Authorization: Bearer 请求头换取 30 秒内只能消费一次的短票据，避免长期令牌出现在 URL Query 或代理日志中。",
                sdk_method: Some("sessionWebSocketUrl / exchangeTicket"),
                request_schema: Some("IssueAuthTicketRequest"),
                query_schema: None,
                response_schema: Some("IssueAuthTicketResponse"),
                scenarios: &["core", "ws"],
            },
        ),
        (
            ("POST", "/api/principal/self"),
            OperationMeta {
                summary: "登记或确认当前可信请求头中的 Principal 身份",
                description: "Trusted Gateway 接入第一步：由受信任网关携带服务令牌与 X-Morphz-Principal / X-Morphz-Principal-Name 调用。",
                sdk_method: Some("ensureAuthenticatedPrincipal"),
                request_schema: None,
                query_schema: Some("AuthQuery"),
                response_schema: Some("EnsureSelfPrincipalResponse"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("POST", "/api/sessions"),
            OperationMeta {
                summary: "创建会话（支持已有 Context、新建空白 Context 或派生 Mind，且可原子设置 context_sharing）",
                description: "可选顶层字段 context_sharing（\"shared\" | \"isolated\"，默认 \"shared\"）在创建事务内原子写入，消除先创建再 PATCH 之间的共享暴露窗口。",
                sdk_method: Some("createSession"),
                request_schema: Some("CreateSessionRequest"),
                query_schema: Some("AuthQuery"),
                response_schema: Some("SessionRecord"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("GET", "/api/sessions"),
            OperationMeta {
                summary: "按游标分页列出当前 Principal 可见的会话列表",
                description: "严格数据库 Keyset 分页，单页默认 50 条（上限 200）。",
                sdk_method: Some("listSessions"),
                request_schema: None,
                query_schema: Some("SessionListQuery"),
                response_schema: Some("SessionListResponse"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id"),
            OperationMeta {
                summary: "读取单个会话权威元数据",
                description: "精确点查单个 Session（含 status、model_alias、permission_mode、context_sharing 等）。",
                sdk_method: Some("getSession"),
                request_schema: None,
                query_schema: Some("AuthQuery"),
                response_schema: Some("SessionRecord"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("PATCH", "/api/sessions/:session_id"),
            OperationMeta {
                summary: "更新会话基础资料、归档状态或默认模型选择",
                description: "严格模式 deny_unknown_fields：仅接受 title、status、model_alias、reasoning_effort；权限/沙箱/context_sharing 请调用 /policy。",
                sdk_method: Some("updateSession"),
                request_schema: Some("UpdateSessionRequest"),
                query_schema: Some("AuthQuery"),
                response_schema: Some("SessionRecord"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("PATCH", "/api/sessions/:session_id/policy"),
            OperationMeta {
                summary: "更新会话安全策略、执行目标或上下文共享开关（context_sharing）",
                description: "严格模式 deny_unknown_fields：所属 Principal 与 Operator 均可切换 permission_mode、sandbox_mode、default_target_id 与 context_sharing；非所属 Principal 返回 403 Forbidden。",
                sdk_method: Some("updateSessionPolicy / updateSessionPolicyAsOperator"),
                request_schema: Some("UpdateSessionPolicyRequest"),
                query_schema: Some("AuthQuery"),
                response_schema: Some("SessionRecord"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("GET", "/ws"),
            OperationMeta {
                summary: "建立实时 WebSocket 推送流（推送 Event 信封与打字机 ModelStreamEvent）",
                description: "支持 ?ticket=<30s一次性票据> 鉴权，建连后长期有效；推送帧统一为 crate::event::Event JSON，由 topic 区分瞬时打字机流与落库账本事件。",
                sdk_method: Some("sessionWebSocketUrl"),
                request_schema: None,
                query_schema: Some("WebSocketReadQuery"),
                response_schema: Some("Event"),
                scenarios: &["core", "ws"],
            },
        ),
        (
            ("POST", "/api/sessions/:session_id/messages"),
            OperationMeta {
                summary: "幂等发送消息（支持中断/并行/排队策略、分段附件及跨会话引用）",
                description: "传入稳定 client_message_id 保证幂等，重复请求返回 200 (duplicate: true)。可选 write_roots 为当前线程增加最多 8 个本机可读写目录（绝对路径，仅 Operator）；省略或 [] 不增加权限。非空时返回 write_lease，可通过 DELETE /api/capability-leases/{lease_id} 撤销。",
                sdk_method: Some("sendMessage"),
                request_schema: Some("SendMessageRequest"),
                query_schema: Some("AuthQuery"),
                response_schema: Some("SendMessageResponse"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("POST", "/api/sessions/:session_id/attachment-stages"),
            OperationMeta {
                summary: "创建二进制附件分段上传槽位（不进入 Event 账本）",
                description: "绑定 Principal + Session + client_message_id，就绪后随消息 staged_attachment_ids 引用消费。",
                sdk_method: Some("createMessageAttachmentStage"),
                request_schema: Some("CreateMessageAttachmentStageRequest"),
                query_schema: Some("AuthQuery"),
                response_schema: Some("MessageAttachmentStage"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id/attachment-stages"),
            OperationMeta {
                summary: "分页查询会话内附件上传槽位",
                description: "支持按 client_message_id 与游标分页查询上传状态。",
                sdk_method: Some("listMessageAttachmentStages"),
                request_schema: None,
                query_schema: Some("MessageAttachmentStagesQuery"),
                response_schema: Some("MessageAttachmentStagePage"),
                scenarios: &["sessions"],
            },
        ),
        (
            ("PUT", "/api/sessions/:session_id/attachment-stages/:stage_id/content"),
            OperationMeta {
                summary: "按偏移量上传附件二进制内容",
                description: "使用 application/octet-stream 与 Content-Range / 偏移上传原始字节。",
                sdk_method: Some("uploadMessageAttachmentStageContent"),
                request_schema: None,
                query_schema: None,
                response_schema: Some("MessageAttachmentStage"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("POST", "/api/sessions/:session_id/io/messages"),
            OperationMeta {
                summary: "提交 Session IO v1 结构化消息（支持独立锚定支线 Lane）",
                description: "传入 io_version=\"1\"、message{format,content} 与可选 lane{id,publish_to_session,anchor}；anchor 一经创建不可修改。可选 activation.write_roots: string[] 在本次新线程增加最多 8 个本机可读写目录（绝对路径，仅 Operator）。省略或 [] 不增加权限；非空时返回顶层 write_lease{id,revision,expires_at}。定向补充不得扩权。",
                sdk_method: None,
                request_schema: Some("SessionIoRequest"),
                query_schema: None,
                response_schema: Some("SessionIoReceipt"),
                scenarios: &["core", "io"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id/io/stream"),
            OperationMeta {
                summary: "订阅 Session IO v1 SSE 实时流",
                description: "面向结构化消息协议（如文档批注、卡片交互）的 Server-Sent Events 增量流。",
                sdk_method: None,
                request_schema: None,
                query_schema: None,
                response_schema: None,
                scenarios: &["core", "io", "ws"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id/lanes"),
            OperationMeta {
                summary: "分页列出当前会话可见的锚定支线 Lane 目录",
                description: "仅返回当前 Principal 有权限读取的锚定支线（不含隔离他人私密 Lane）。",
                sdk_method: None,
                request_schema: None,
                query_schema: None,
                response_schema: None,
                scenarios: &["core", "io"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id/timeline"),
            OperationMeta {
                summary: "按游标读取会话呈现时间线（支持主线或指定 Lane）",
                description: "返回 { entries: SessionTimelineItem[], next_before: SessionTimelineCursor | null, text_only, lane? }。",
                sdk_method: Some("sessionTimeline"),
                request_schema: None,
                query_schema: Some("SessionTimelineHttpQuery"),
                response_schema: Some("SessionTimelineResponse"),
                scenarios: &["core", "sessions", "io"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id/events"),
            OperationMeta {
                summary: "按 sequence 双向游标读取不可变 Event 账本",
                description: "支持 head_only=true、after_sequence（断线补齐）或 before_sequence（向上翻历史）。",
                sdk_method: Some("sessionEvents"),
                request_schema: None,
                query_schema: Some("EventQuery"),
                response_schema: Some("SessionEventsResponse"),
                scenarios: &["core", "sessions"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id/approvals"),
            OperationMeta {
                summary: "分页查询本人在该会话下的待处理人工审批列表",
                description: "返回 SessionApprovalPage（approvals、truncated、has_more、next_cursor）。",
                sdk_method: Some("sessionApprovals"),
                request_schema: None,
                query_schema: None,
                response_schema: Some("SessionApprovalPage"),
                scenarios: &["core", "approvals"],
            },
        ),
        (
            ("POST", "/api/sessions/:session_id/approvals/:approval_id"),
            OperationMeta {
                summary: "提交人工审批裁决（带 expected_revision 乐观锁）",
                description: "decision 取值：allow_once | allow_thread | allow_objective | allow_session | deny。",
                sdk_method: Some("decideSessionApproval"),
                request_schema: Some("SessionApprovalCommand"),
                query_schema: None,
                response_schema: Some("SessionApprovalView"),
                scenarios: &["core", "approvals"],
            },
        ),
        (
            ("POST", "/api/sessions/:session_id/turns/:root_turn_id/cancel"),
            OperationMeta {
                summary: "幂等取消指定对话轮次根 Thread（带 expected_revision 乐观锁）",
                description: "严格模式 deny_unknown_fields：仅传 expected_revision；返回 SessionTurnThreadView。",
                sdk_method: Some("cancelSessionTurn"),
                request_schema: Some("CancelSessionTurnRequest"),
                query_schema: Some("AuthQuery"),
                response_schema: Some("SessionTurnThreadView"),
                scenarios: &["core", "approvals"],
            },
        ),
        (
            ("POST", "/api/sessions/:session_id/dialogue-turns/:root_turn_id/retry"),
            OperationMeta {
                summary: "对终态失败的对话轮次发起幂等重试",
                description: "需校验 expected_thread_revision 与 expected_result_event_id。",
                sdk_method: None,
                request_schema: Some("RetryDialogueTurnRequest"),
                query_schema: Some("AuthQuery"),
                response_schema: None,
                scenarios: &["core", "approvals"],
            },
        ),
        (
            ("POST", "/api/sessions/:session_id/target-file/read"),
            OperationMeta {
                summary: "读取会话执行节点上的文件",
                description: "按原线程或根事件核对执行节点及访问权限。默认缓冲读取上限 32 MiB。大文件请指定 X-Morphz-File-Delivery: stream 分块下载，显式 max_bytes 仍生效。两种方式均返回 Content-Length 和 X-Morphz-File-* 回执头。X-Morphz-Local-Open-Target 与实际来源一致时，仅返回本机打开所需的路径信息，不读取或传输文件内容。",
                sdk_method: None,
                request_schema: Some("SessionTargetFileRead"),
                query_schema: None,
                response_schema: None,
                scenarios: &["sessions"],
            },
        ),
        (
            ("GET", "/api/sessions/:session_id/context"),
            OperationMeta {
                summary: "读取会话关联认知上下文（Mind + Session 工作集）结构化投影",
                description: "返回当前 Cognitive Context 的投影状态（frames、relations、working set 等）。",
                sdk_method: None,
                request_schema: None,
                query_schema: Some("AuthQuery"),
                response_schema: None,
                scenarios: &["context"],
            },
        ),
        (
            ("POST", "/api/contexts"),
            OperationMeta {
                summary: "创建新的 Cognitive Context（通常随创建 Session 的 mount 参数一并完成）",
                description: "显式创建一个空白或指定 Agent 的 Cognitive Context。",
                sdk_method: Some("createContext"),
                request_schema: Some("CreateContextRequest"),
                query_schema: None,
                response_schema: Some("CognitiveContextRecord"),
                scenarios: &["context"],
            },
        ),
        (
            ("GET", "/api/admin/agents/:agent_id/custom"),
            OperationMeta {
                summary: "分页查询 Agent 只读自定义配置目录（仅摘要元数据）",
                description: "Operator 专用：按 agent_id 与可选 principal_scope 分页列出 CustomSummary，不拉取大正文。",
                sdk_method: Some("listCustomAsOperator"),
                request_schema: None,
                query_schema: Some("CustomQuery"),
                response_schema: Some("CustomPage"),
                scenarios: &["admin-custom", "context"],
            },
        ),
        (
            ("GET", "/api/admin/agents/:agent_id/custom/:namespace"),
            OperationMeta {
                summary: "读取精确命名空间的 Agent Custom（可选指定版本 revision）",
                description: "Operator 专用：点读完整 Custom 记录（含 canonical_sexpr 与可选 canonical_authoring_state）。",
                sdk_method: Some("getCustomAsOperator"),
                request_schema: None,
                query_schema: Some("CustomQuery"),
                response_schema: Some("Custom"),
                scenarios: &["admin-custom", "context"],
            },
        ),
        (
            ("PUT", "/api/admin/agents/:agent_id/custom/:namespace"),
            OperationMeta {
                summary: "以幂等命令 + CAS 版本号写入 Agent Custom（agent_custom_*）",
                description: "Operator 专用：带 command_id 与 expected_revision（新建传 0），校验 route/query 与 command.key 一致。",
                sdk_method: Some("putCustomAsOperator"),
                request_schema: Some("PutCustomCommand"),
                query_schema: Some("CustomQuery"),
                response_schema: Some("CustomMutation"),
                scenarios: &["admin-custom", "context"],
            },
        ),
        (
            ("GET", "/api/admin/threads/:thread_id/custom"),
            OperationMeta {
                summary: "读取某条 Thread 启动时锁定的不可变 Custom 快照清单",
                description: "Operator 专用：返回 ThreadCustomManifest（自动剥离 authoring_state）。",
                sdk_method: Some("getThreadCustomManifestAsOperator"),
                request_schema: None,
                query_schema: None,
                response_schema: Some("ThreadCustomManifest"),
                scenarios: &["admin-custom", "context"],
            },
        ),
        (
            ("POST", "/api/admin/contexts/:context_id/trajectories/export"),
            OperationMeta {
                summary: "按事件/字节预算与游标导出标准化 Agent Trajectory 包",
                description: "Operator 专用：支持 AT-Core / AT-Verify profiles、rights 隐私分级与 cursor 续导。",
                sdk_method: None,
                request_schema: None,
                query_schema: None,
                response_schema: None,
                scenarios: &["context"],
            },
        ),
    ];

    entries.iter().cloned().collect()
}

fn validate_request<T: serde::de::DeserializeOwned>(value: Value) -> Value {
    let serialized = serde_json::to_string(&value).expect("example JSON serializes");
    if let Err(error) = serde_json::from_str::<T>(&serialized) {
        panic!(
            "API example failed validation against Rust type {}: {error}\nJSON: {serialized}",
            std::any::type_name::<T>()
        );
    }
    value
}

fn validate_session_io_request(value: Value) -> Value {
    let bytes = serde_json::to_vec(&value).expect("session_io example serializes");
    let parsed = crate::session_io::Request::parse(&bytes, &crate::session_io::Limits::default())
        .unwrap_or_else(|error| {
            panic!("API example failed session_io::Request::parse validation: {error}")
        });
    if let Some(lane) = parsed.lane.as_ref() {
        lane.validate(&parsed.client_message_id)
            .expect("LaneInput example passes LaneInput::validate");
    }
    value
}

fn sample_session(context_sharing: SessionContextSharing) -> SessionRecord {
    let ts = fixed_timestamp();
    SessionRecord {
        id: "sess_01j9a001".to_string(),
        agent_id: "default-agent".to_string(),
        context_id: "context-default".to_string(),
        parent_session_id: None,
        title: "新产品方案讨论".to_string(),
        status: SessionStatus::Active,
        model_alias: None,
        reasoning_effort: None,
        permission_mode: Some(PermissionMode::RequestApproval),
        sandbox_mode: Some(SandboxMode::WorkspaceWrite),
        default_target_id: None,
        context_sharing,
        created_at: ts,
        updated_at: ts,
        last_activity_at: ts,
        attention_state: SessionAttentionState::Active,
        attention_revision: 0,
        attention_reason: None,
        attention_changed_at: None,
        attention_event_id: None,
    }
}

fn sample_user_event() -> Event {
    let mut ev = Event::new(
        "evt_user_01j9".to_string(),
        "User-API".to_string(),
        TYPE_USER_MESSAGE.to_string(),
        "chat/user_message".to_string(),
        vec![
            ("context_id".to_string(), json!("context-default")),
            ("session_id".to_string(), json!("sess_01j9a001")),
            ("principal_id".to_string(), json!("user-42")),
            ("text".to_string(), json!("请分析这份架构文档并给出建议")),
        ]
        .into_iter()
        .collect(),
    );
    ev.sequence = Some(41);
    ev.timestamp = fixed_timestamp();
    ev
}

fn sample_reply_event() -> Event {
    let mut ev = Event::new(
        "evt_reply_01j9".to_string(),
        "Agent-Morphz".to_string(),
        TYPE_AGENT_CALL.to_string(),
        "chat/reply".to_string(),
        vec![
            ("context_id".to_string(), json!("context-default")),
            ("session_id".to_string(), json!("sess_01j9a001")),
            ("root_turn_id".to_string(), json!("evt_user_01j9")),
            (
                "text".to_string(),
                json!("已读取文档，建议优先落实三条边界……"),
            ),
        ]
        .into_iter()
        .collect(),
    );
    ev.sequence = Some(42);
    ev.timestamp = fixed_timestamp();
    ev
}

fn build_validated_examples() -> BTreeMap<&'static str, Value> {
    let ts = fixed_timestamp();
    let mut examples = BTreeMap::new();

    examples.insert(
        "POST /api/auth/ticket",
        json!({
            "request": validate_request::<IssueAuthTicketRequest>(json!({ "purpose": "ws" })),
            "response": serde_json::to_value(IssueAuthTicketResponse {
                ticket: "tkt_01j9a_one_time_30s".to_string(),
                purpose: AuthTicketPurpose::Ws,
                expires_in_secs: 30,
            }).unwrap(),
            "typescript": "const wsUrl = await client.sessionWebSocketUrl({ id: \"user-42\" }, session.id);"
        }),
    );

    examples.insert(
        "POST /api/principal/self",
        json!({
            "response": serde_json::to_value(EnsureSelfPrincipalResponse {
                principal_id: "user-42".to_string(),
            }).unwrap(),
            "typescript": "const ensured = await client.ensureAuthenticatedPrincipal({\n  id: \"user-42\",\n  displayName: \"Alice\",\n});"
        }),
    );

    examples.insert(
        "POST /api/sessions",
        json!({
            "request": validate_request::<CreateSessionRequest>(json!({
                "title": "新产品方案讨论",
                "agent_id": "default-agent",
                "context_sharing": "isolated",
                "mount": {
                    "type": "existing_context",
                    "context_id": "context-default"
                }
            })),
            "response": serde_json::to_value(sample_session(SessionContextSharing::Isolated)).unwrap(),
            "typescript": "const session = await client.createSession(\n  { id: \"user-42\", displayName: \"Alice\" },\n  {\n    title: \"新产品方案讨论\",\n    context_sharing: \"isolated\",\n    mount: { type: \"existing_context\", context_id: \"context-default\" },\n  },\n);"
        }),
    );

    examples.insert(
        "GET /api/sessions",
        json!({
            "response": serde_json::to_value(SessionListResponse {
                page: RuntimeDirectoryPage {
                    agents: Vec::new(),
                    contexts: Vec::new(),
                    sessions: vec![sample_session(SessionContextSharing::Shared)],
                    has_more: false,
                    next_cursor: None,
                },
                principal_id: Some("user-42".to_string()),
            }).unwrap(),
            "typescript": "const page = await client.listSessions({ id: \"user-42\" }, {\n  includeArchived: false,\n  limit: 50,\n});"
        }),
    );

    examples.insert(
        "GET /api/sessions/:session_id",
        json!({
            "response": serde_json::to_value(sample_session(SessionContextSharing::Shared)).unwrap(),
            "typescript": "const session = await client.getSession({ id: \"user-42\" }, \"sess_01j9a001\");"
        }),
    );

    examples.insert(
        "PATCH /api/sessions/:session_id",
        json!({
            "request": validate_request::<UpdateSessionRequest>(json!({
                "title": "API 定型评审",
                "status": "active",
                "reasoning_effort": "high"
            })),
            "response": serde_json::to_value(sample_session(SessionContextSharing::Shared)).unwrap(),
            "typescript": "const updated = await client.updateSession({ id: \"user-42\" }, session.id, {\n  title: \"API 定型评审\",\n  reasoning_effort: \"high\",\n});"
        }),
    );

    examples.insert(
        "PATCH /api/sessions/:session_id/policy",
        json!({
            "request": validate_request::<UpdateSessionPolicyRequest>(json!({
                "permission_mode": "request_approval",
                "sandbox_mode": "workspace-write",
                "default_target_id": "inherit",
                "context_sharing": "isolated"
            })),
            "response": serde_json::to_value(sample_session(SessionContextSharing::Isolated)).unwrap(),
            "typescript": "// 所属 Principal 可自主修改包含 context_sharing 在内的策略：\nawait client.updateSessionPolicy({ id: \"user-42\" }, session.id, {\n  permission_mode: \"request_approval\",\n  sandbox_mode: \"workspace-write\",\n  context_sharing: \"isolated\",\n});\n\n// Operator 也可通过管理令牌修改：\nawait operatorClient.updateSessionPolicyAsOperator(session.id, {\n  context_sharing: \"shared\",\n});"
        }),
    );

    examples.insert(
        "POST /api/sessions/:session_id/messages",
        json!({
            "request": validate_request::<SendMessageRequest>(json!({
                "text": "请分析这份架构文档并给出建议",
                "client_message_id": "msg-20261206-001",
                "dispatch_mode": "interrupt",
                "staged_attachment_ids": ["stage-pdf-01"]
            })),
            "response": serde_json::to_value(SendMessageResponse {
                write_lease: None,
                accepted: true,
                duplicate: false,
                interrupted: false,
                dispatch_mode: MessageDispatchMode::Interrupt,
                event_id: "evt_user_01j9".to_string(),
                client_message_id: "msg-20261206-001".to_string(),
            }).unwrap(),
            "typescript": "const receipt = await client.sendMessage(\n  { id: \"user-42\", displayName: \"Alice\" },\n  session.id,\n  \"请分析这份架构文档并给出建议\",\n  \"msg-20261206-001\",\n  { dispatch_mode: \"interrupt\", staged_attachment_ids: [\"stage-pdf-01\"] },\n);"
        }),
    );

    examples.insert(
        "POST /api/sessions/:session_id/attachment-stages",
        json!({
            "request": validate_request::<CreateMessageAttachmentStageRequest>(json!({
                "stage_id": "stage-pdf-01",
                "client_message_id": "msg-20261206-001",
                "name": "architecture.pdf",
                "media_type": "application/pdf",
                "size_bytes": 102400
            })),
            "response": serde_json::to_value(MessageAttachmentStage {
                stage_id: "stage-pdf-01".to_string(),
                principal_id: "user-42".to_string(),
                session_id: "sess_01j9a001".to_string(),
                client_message_id: "msg-20261206-001".to_string(),
                name: "architecture.pdf".to_string(),
                media_type: "application/pdf".to_string(),
                size_bytes: 102400,
                offset: 0,
                expected_sha256: None,
                sha256: None,
                status: MessageAttachmentStageStatus::Uploading,
                created_at: ts,
                expires_at: ts,
                consumed_event_id: None,
            }).unwrap(),
            "typescript": "const stage = await client.createMessageAttachmentStage({ id: \"user-42\" }, session.id, {\n  client_message_id: \"msg-20261206-001\",\n  name: \"architecture.pdf\",\n  media_type: \"application/pdf\",\n  size_bytes: bytes.byteLength,\n});"
        }),
    );

    examples.insert(
        "POST /api/sessions/:session_id/io/messages",
        json!({
            "request": validate_session_io_request(json!({
                "io_version": "1",
                "client_message_id": "lane-sec2-01",
                "message": {
                    "format": { "id": "morphz.chat", "version": "1" },
                    "content": { "encoding": "utf8", "value": "这段超时重试逻辑能再简化吗？" }
                },
                "lane": {
                    "id": "lane-sec2-01",
                    "publish_to_session": false,
                    "source": {
                        "key": "doc:design.md#L42",
                        "title": "重试策略章节",
                        "text": "最多重试 3 次，每次指数退避。",
                        "locator": { "kind": "doc_selection", "line": 42 }
                    }
                }
            })),
            "response": json!({
                "io_version": "1",
                "status": "accepted",
                "accepted": true,
                "message_id": "evt_lane_01j9",
                "event_id": "evt_lane_01j9",
                "session_id": "sess_01j9a001",
                "cursor": "eyJzZXNzaW9uIjoic2Vzc18wMWo5YTAwMSJ9",
                "binding": { "lane_id": "lane-sec2-01" }
            })
        }),
    );

    examples.insert(
        "GET /api/sessions/:session_id/timeline",
        json!({
            "response": serde_json::to_value(SessionTimelineResponse {
                entries: vec![SessionTimelineItem {
                    earlier_omitted: false,
                    entry_id: "ent_01j9_reply".to_string(),
                    visible_at: ts,
                    visible_at_micros: 1_796_544_000_000_000,
                    root_turn_id: "evt_user_01j9".to_string(),
                    attempt_id: Some("att_01j9".to_string()),
                    display_kind: "reply".to_string(),
                    final_event: true,
                    event: sample_reply_event(),
                    root_event: Some(sample_user_event()),
                    input_event: None,
                }],
                next_before: None,
                text_only: false,
                lane: None,
            }).unwrap(),
            "typescript": "const page = await client.sessionTimeline({ id: \"user-42\" }, session.id, {\n  limit: 50,\n  lane: \"main\",\n});"
        }),
    );

    examples.insert(
        "GET /api/sessions/:session_id/events",
        json!({
            "response": serde_json::to_value(SessionEventsResponse {
                events: vec![sample_user_event(), sample_reply_event()],
                next_before_sequence: None,
                latest_sequence: Some(42),
            }).unwrap(),
            "typescript": "const gap = await client.sessionEvents({ id: \"user-42\" }, session.id, {\n  afterSequence: 40,\n  limit: 100,\n  lane: \"main\",\n});"
        }),
    );

    examples.insert(
        "POST /api/sessions/:session_id/approvals/:approval_id",
        json!({
            "request": validate_request::<SessionApprovalCommand>(json!({
                "expected_revision": 1,
                "decision": "allow_once"
            })),
            "response": serde_json::to_value(SessionApprovalView {
                id: "apr_01j9".to_string(),
                revision: 2,
                status: ApprovalStatus::Allowed,
                action: ApprovalAction::ToolOperation {
                    tool: "bash".to_string(),
                    operation: "exec".to_string(),
                    target: None,
                },
                requested: CapabilityDelta::default(),
                justification: "Run cargo check in workspace".to_string(),
                secret_request: None,
                thread_id: "thr_01j9".to_string(),
                target_id: "local".to_string(),
                objective_id: None,
                requested_scope: ApprovalScope::Once,
                available_scopes: vec![ApprovalScope::Once, ApprovalScope::Thread],
                lease_duration_secs: None,
                created_at: ts,
                decided_at: Some(ts),
            }).unwrap(),
            "typescript": "await client.decideSessionApproval({ id: \"user-42\" }, session.id, \"apr_01j9\", {\n  expected_revision: 1,\n  decision: \"allow_once\",\n});"
        }),
    );

    examples.insert(
        "POST /api/sessions/:session_id/turns/:root_turn_id/cancel",
        json!({
            "request": validate_request::<CancelSessionTurnRequest>(json!({
                "expected_revision": 2
            })),
            "response": serde_json::to_value(SessionTurnThreadView {
                thread_id: "thr_01j9".to_string(),
                session_id: "sess_01j9a001".to_string(),
                root_turn_id: "evt_user_01j9".to_string(),
                revision: 3,
                kind: ThreadKind::DialogueTurn,
                lifecycle: ThreadLifecycle::Cancelled,
            }).unwrap(),
            "typescript": "await client.cancelSessionTurn({ id: \"user-42\" }, session.id, \"evt_user_01j9\", 2);"
        }),
    );

    examples.insert(
        "POST /api/sessions/:session_id/dialogue-turns/:root_turn_id/retry",
        json!({
            "request": validate_request::<RetryDialogueTurnRequest>(json!({
                "expected_thread_revision": 3,
                "expected_result_event_id": "evt_err_01j9",
                "retry_request_id": "retry-001"
            }))
        }),
    );

    let custom_key = CustomKey {
        agent_id: "default-agent".to_string(),
        namespace: "morphz.profile.agent".to_string(),
        principal_scope: None,
    };
    let custom_cmd = PutCustomCommand {
        command_id: "save-profile-01".to_string(),
        expected_revision: 0,
        key: custom_key.clone(),
        schema_tag: "morphz-agent-profile/v2".to_string(),
        body_sexpr: "(agent-profile (version 2) (identity (name \"Nora\")))".to_string(),
        authoring_state_sexpr: None,
        enabled: true,
    };
    let custom_record = Custom {
        entry_id: "cust_01j9".to_string(),
        key: custom_key,
        revision: 1,
        schema_tag: "morphz-agent-profile/v2".to_string(),
        canonical_sexpr: "(agent-profile (version 2) (identity (name \"Nora\")))".to_string(),
        canonical_authoring_state: None,
        canonical_format_version: 1,
        content_hash: "sha256:0000".to_string(),
        enabled: true,
        created_by: "http-operator".to_string(),
        created_at: ts,
    };
    examples.insert(
        "PUT /api/admin/agents/:agent_id/custom/:namespace",
        json!({
            "request": validate_request::<PutCustomCommand>(serde_json::to_value(&custom_cmd).unwrap()),
            "response": serde_json::to_value(CustomMutation::Committed {
                record: custom_record,
                receipt: CustomCommandReceipt {
                    command_id: "save-profile-01".to_string(),
                    actor_authority_id: "http-operator".to_string(),
                    request_hash: "sha256:cmd0".to_string(),
                    entry_id: "cust_01j9".to_string(),
                    expected_revision: 0,
                    committed_revision: 1,
                    committed_at: ts,
                },
                duplicate: false,
            }).unwrap(),
            "typescript": "const res = await operatorClient.putCustomAsOperator({\n  command_id: \"save-profile-01\",\n  expected_revision: 0,\n  key: { agent_id: \"default-agent\", namespace: \"morphz.profile.agent\" },\n  schema_tag: \"morphz-agent-profile/v2\",\n  body_sexpr: `(agent-profile (version 2) (identity (name \"Nora\")))`,\n  enabled: true,\n});"
        }),
    );

    examples.insert(
        "GET /api/admin/agents/:agent_id/custom",
        json!({
            "response": serde_json::to_value(CustomPage {
                entries: vec![CustomSummary {
                    entry_id: "cust_01j9".to_string(),
                    key: CustomKey {
                        agent_id: "default-agent".to_string(),
                        namespace: "morphz.profile.agent".to_string(),
                        principal_scope: None,
                    },
                    revision: 1,
                    schema_tag: "morphz-agent-profile/v2".to_string(),
                    content_hash: "sha256:0000".to_string(),
                    enabled: true,
                    created_at: ts,
                }],
                has_more: false,
                next_cursor: None,
            }).unwrap(),
            "typescript": "const page = await operatorClient.listCustomAsOperator(\"default-agent\");"
        }),
    );

    examples.insert(
        "GET /ws",
        json!({
            "response": build_ws_sample_frames()[0]["frame"].clone(),
            "typescript": "const wsUrl = await client.sessionWebSocketUrl({ id: \"user-42\" }, session.id);\nconst ws = new WebSocket(wsUrl);\nws.onmessage = (event) => {\n  const frame = JSON.parse(event.data);\n  if (frame.topic === \"runtime/model_stream\" && frame.payload?.stream?.kind === \"text_delta\") {\n    process.stdout.write(frame.payload.stream.text);\n  } else if (frame.topic === \"chat/reply\") {\n    console.log(\"Authoritative reply:\", frame.payload.text);\n  }\n};"
        }),
    );

    examples
}

fn build_ws_sample_frames() -> Vec<Value> {
    let ts = fixed_timestamp();
    let mut stream_text_delta = Event::new(
        "model_stream_01j9_1".to_string(),
        "Model-Provider".to_string(),
        "runtime_ephemeral".to_string(),
        "runtime/model_stream".to_string(),
        vec![
            ("context_id".to_string(), json!("context-default")),
            ("session_id".to_string(), json!("sess_01j9a001")),
            ("attempt_id".to_string(), json!("att_01j9")),
            ("activation_id".to_string(), json!("act_01j9")),
            ("thread_id".to_string(), json!("thr_01j9")),
            ("root_turn_id".to_string(), json!("evt_user_01j9")),
            ("thread_kind".to_string(), json!("dialogue_turn")),
            (
                "stream".to_string(),
                serde_json::to_value(ModelStreamEvent::TextDelta {
                    text: "你好！这是流式正文分片。".to_string(),
                })
                .unwrap(),
            ),
        ]
        .into_iter()
        .collect(),
    );
    stream_text_delta.timestamp = ts;

    let mut stream_tool = Event::new(
        "model_stream_01j9_2".to_string(),
        "Model-Provider".to_string(),
        "runtime_ephemeral".to_string(),
        "runtime/model_stream".to_string(),
        vec![
            ("context_id".to_string(), json!("context-default")),
            ("session_id".to_string(), json!("sess_01j9a001")),
            ("attempt_id".to_string(), json!("att_01j9")),
            ("root_turn_id".to_string(), json!("evt_user_01j9")),
            (
                "stream".to_string(),
                serde_json::to_value(ModelStreamEvent::ToolCallStarted {
                    index: 0,
                    id: "call_01".to_string(),
                    name: "read_file".to_string(),
                })
                .unwrap(),
            ),
        ]
        .into_iter()
        .collect(),
    );
    stream_tool.timestamp = ts;

    let reply_frame = sample_reply_event();

    vec![
        json!({
            "title": "打字机增量帧（topic = runtime/model_stream, stream.kind = text_delta）",
            "frame": serde_json::to_value(&stream_text_delta).unwrap(),
        }),
        json!({
            "title": "工具调用流开始帧（topic = runtime/model_stream, stream.kind = tool_call_started）",
            "frame": serde_json::to_value(&stream_tool).unwrap(),
        }),
        json!({
            "title": "正式回复入账帧（topic = chat/reply，权威替换打字机草稿）",
            "frame": serde_json::to_value(&reply_frame).unwrap(),
        }),
        json!({
            "title": "瘦身失效通知帧（建连 query 带 changes_only=true）",
            "frame": {
                "id": reply_frame.id,
                "sequence": reply_frame.sequence,
                "topic": reply_frame.topic,
                "payload": {
                    "context_id": "context-default",
                    "session_id": "sess_01j9a001"
                }
            }
        }),
    ]
}

fn build_websocket_protocol() -> Value {
    json!({
        "summary": "所有 /ws 推送帧共用统一的外层 crate::event::Event JSON 信封；前端应根据 `topic` 进行路由分发（而非顶层 `type`）。若携带 `?changes_only=true`，则只推送仅含 id / sequence / topic / { context_id, session_id } 的瘦身失效信号。",
        "connect_flow": "1) POST /api/auth/ticket {\"purpose\":\"ws\"} (带 Authorization: Bearer + x-morphz-principal) -> 获取 30 秒一次性 ticket\n2) new WebSocket(\"wss://<host>/ws?ticket=<ticket>&session_id=<id>&principal_id=<principal>\")\n   说明：30 秒仅为握手入场有效期（握手时服务端 consume 并销毁该票据），建连成功后连接长期保持；断线重连需重新换票。",
        "envelope_schema": "#/components/schemas/Event",
        "stream_payload_schema": "#/components/schemas/ModelStreamEvent",
        "event_types": [
            { "value": "runtime_ephemeral", "durable": false, "description": "瞬时流（无 sequence）：实时打字机增量、建连初始活跃草稿快照、模型请求观测快照" },
            { "value": "runtime_control", "durable": true, "description": "运行态控制与统计事件：模型调用状态变更、工具选择、推理摘要与权威 Token 用量" },
            { "value": TYPE_USER_MESSAGE, "durable": true, "description": "普通对话用户输入消息" },
            { "value": TYPE_SESSION_MESSAGE, "durable": true, "description": "Session IO 结构化消息输入（含锚定 Lane 路由）" },
            { "value": TYPE_AGENT_CALL, "durable": true, "description": "助手正式回复（chat/reply）与工具调用请求（chat/assistant_call）" },
            { "value": TYPE_TOOL_OUTPUT, "durable": true, "description": "工具执行输出或子 Agent 委派结果返回" },
            { "value": TYPE_FILE_CHANGE, "durable": true, "description": "工作区文件变更审计记录" },
            { "value": TYPE_EXCEPTION, "durable": true, "description": "运行期异常或执行错误事件" },
            { "value": TYPE_CONTEXT_TRANSACTION, "durable": true, "description": "Mind 认知状态事务提交" },
            { "value": TYPE_CONTEXT_SEED, "durable": true, "description": "上下文派生种子记录" },
            { "value": TYPE_PROPOSAL, "durable": true, "description": "认知变更提案记录" },
            { "value": TYPE_INFER_REQUEST, "durable": true, "description": "Yao 程序求值内部发起的 infer 请求" },
            { "value": TYPE_SESSION_SIGNAL, "durable": true, "description": "跨 Session 内部协同信号" },
            { "value": TYPE_RUNTIME_WAKE, "durable": true, "description": "后台长任务定时/完成唤醒事件" },
            { "value": crate::objective::TYPE_OBJECTIVE_CONTROL, "durable": true, "description": "Objective 长程目标生命周期控制事件" }
        ],
        "topics": [
            { "topic": "runtime/model_attempt_snapshot", "event_type": "runtime_ephemeral", "description": "WebSocket 建连后首帧推送当前正在进行的模型草稿与激活状态快照" },
            { "topic": "runtime/model_stream", "event_type": "runtime_ephemeral", "description": "实时模型流分片，`payload.stream` 为 ModelStreamEvent（由 `kind` 区分）" },
            { "topic": "runtime/model_attempt_state", "event_type": "runtime_control", "description": "某次模型调用进度状态变化（`payload.terminal === true` 表示进入终态）" },
            { "topic": "runtime/tool_calls_selected", "event_type": "runtime_control", "description": "模型已选中待执行的工具清单（`payload.calls`）" },
            { "topic": "runtime/model_reasoning_summary", "event_type": "runtime_control", "description": "单次调用收敛后的推理摘要" },
            { "topic": "runtime/model_public_output", "event_type": "runtime_control", "description": "模型对外可见文本输出汇总" },
            { "topic": "runtime/model_usage", "event_type": "runtime_control", "description": "单次模型调用的权威 Token 计费统计" },
            { "topic": "runtime/model_request_snapshot", "event_type": "runtime_ephemeral", "description": "仅 URL 显式传 `observe_model_requests=true` 且非 `changes_only` 时推送" },
            { "topic": "chat/user_message", "event_type": TYPE_USER_MESSAGE, "description": "用户消息正式落库入账确认" },
            { "topic": "chat/reply", "event_type": TYPE_AGENT_CALL, "description": "助手本轮正式最终回复（收到后应以此替换流式草稿）" },
            { "topic": "chat/assistant_call", "event_type": TYPE_AGENT_CALL, "description": "助手发起工具调用的正式记录" },
            { "topic": "chat/tool_output", "event_type": TYPE_TOOL_OUTPUT, "description": "工具执行完成回传结果" },
            { "topic": "chat/file_change", "event_type": TYPE_FILE_CHANGE, "description": "文件改动事件" },
            { "topic": "chat/progress", "event_type": TYPE_AGENT_CALL, "description": "长程任务或执行阶段进度消息" },
            { "topic": "chat/no_reply", "event_type": TYPE_AGENT_CALL, "description": "明确声明本轮无需对外回复的静默终态" },
            { "topic": "chat/cancelled", "event_type": "runtime_control", "description": "轮次/会话被取消" },
            { "topic": "chat/runtime_error", "event_type": TYPE_EXCEPTION, "description": "本轮模型或运行期故障终态" },
            { "topic": "chat/context_tx_committed", "event_type": TYPE_CONTEXT_TRANSACTION, "description": "共享 Mind 投影事务已提交，触发前端上下文视图刷新" },
            { "topic": "session/io_state", "event_type": "runtime_control", "description": "Session IO 状态机/等待态变化通知" },
            { "topic": "runtime/thread_result", "event_type": "runtime_control", "description": "后台 Thread 异步结果就绪" }
        ],
        "model_stream_kinds": [
            { "kind": "started", "description": "模型流开始建立" },
            { "kind": "text_delta", "description": "正文打字机增量 `{ kind: \"text_delta\", text }`（追加拼接）" },
            { "kind": "text_snapshot", "description": "临时正文整段覆盖 `{ kind: \"text_snapshot\", text }`（替换而非追加）" },
            { "kind": "provider_message_item", "description": "原生消息项身份/阶段元数据 `{ index, id?, phase?, text? }`（非展示文本）" },
            { "kind": "provider_message_delta", "description": "原生多段消息索引增量 `{ index, content_index, text }`" },
            { "kind": "reasoning_started", "description": "模型开始思考" },
            { "kind": "reasoning_summary_delta", "description": "思考摘要流式增量 `{ kind: \"reasoning_summary_delta\", text }`（仅 UI 展示，不拼入正文）" },
            { "kind": "reasoning_summary_completed", "description": "思考摘要流结束" },
            { "kind": "reasoning_completed", "description": "模型思考阶段完成" },
            { "kind": "tool_call_started", "description": "工具调用流开始 `{ index, id, name }`" },
            { "kind": "tool_argument_sample", "description": "工具参数速率采样 `{ estimated_tokens, sampled_at_ms }`。按 Runtime 接收原始分片的 Unix 毫秒计时，仅供实时估算，不含参数、不可用于计费。无分片时序时缺省。" },
            { "kind": "tool_arguments_delta", "description": "工具 JSON 参数展示增量 `{ index, delta }`，可能是校验完成后一次交付的整包，不用于速率统计" },
            { "kind": "tool_call_completed", "description": "单个工具参数流结束 `{ index }`" },
            { "kind": "usage", "description": "流末附带 Token 用量 `{ usage: ModelUsage }`" },
            { "kind": "incomplete", "description": "Provider 因长度或中断处于 incomplete 状态 `{ reason }`" },
            { "kind": "completed", "description": "本次模型流正常结束" },
            { "kind": "failed", "description": "本次模型流失败 `{ message }`" }
        ],
        "validated_frames": build_ws_sample_frames()
    })
}

fn classify_route(path: &str) -> (&'static str, &'static str, Vec<&'static str>) {
    if path == "/health" || path == "/ready" {
        return ("Probes", "Public", vec![]);
    }
    if path == "/metrics" {
        return ("Probes", "OperatorToken", vec!["admin"]);
    }
    if path == "/ws" {
        return ("WebSocket", "OneTimeTicketOrBearer", vec!["core", "ws"]);
    }
    if path == "/api/auth/ticket" {
        return ("Auth", "GatewayOrOperatorToken", vec!["core", "ws"]);
    }
    if path.starts_with("/api/admin/agents/") && path.contains("/custom")
        || path.starts_with("/api/admin/threads/") && path.contains("/custom")
    {
        return (
            "Admin · Custom",
            "OperatorToken",
            vec!["admin", "admin-custom", "context"],
        );
    }
    if path.starts_with("/api/admin/contexts/") && path.contains("/trajectories") {
        return (
            "Admin · Trajectories",
            "OperatorToken",
            vec!["admin", "context"],
        );
    }
    if path.starts_with("/api/admin/trajectories/") {
        return (
            "Admin · Trajectories",
            "OperatorToken",
            vec!["admin", "context"],
        );
    }
    if path.starts_with("/api/admin/providers") {
        return ("Admin · Providers", "OperatorToken", vec!["admin"]);
    }
    if path.starts_with("/api/admin/secrets") {
        return ("Admin · Secrets", "OperatorToken", vec!["admin"]);
    }
    if path.starts_with("/api/admin/") {
        return ("Admin · Runtime", "OperatorToken", vec!["admin"]);
    }
    if path.starts_with("/api/edge/") {
        return ("Edge Nodes", "EdgeNodeSignature", vec![]);
    }
    if path.starts_with("/api/contexts") {
        return (
            "Agents & Contexts",
            "GatewayOrOperatorToken",
            vec!["context"],
        );
    }
    if path.contains("/io/") || path.starts_with("/api/session-io") || path.contains("/lanes") {
        return ("Session IO & Lanes", "GatewayOrOperatorToken", vec!["io"]);
    }
    if path.contains("/approvals")
        || path.starts_with("/api/objectives")
        || path.contains("/schedules")
    {
        return (
            "Approvals & Objectives",
            "GatewayOrOperatorToken",
            vec!["approvals"],
        );
    }
    (
        "Sessions & Messaging",
        "GatewayOrOperatorToken",
        vec!["sessions"],
    )
}

fn path_parameters(openapi_path: &str) -> Vec<Value> {
    let mut params = Vec::new();
    for segment in openapi_path.split('/') {
        if let Some(name) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            params.push(json!({
                "name": name,
                "in": "path",
                "required": true,
                "schema": { "type": "string" }
            }));
        }
    }
    params
}

fn query_parameters_from_schema(schemas: &Map<String, Value>, schema_name: &str) -> Vec<Value> {
    let Some(schema) = schemas.get(schema_name).and_then(Value::as_object) else {
        return Vec::new();
    };
    let required: BTreeSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut params = Vec::new();
    for (name, prop) in props {
        let mut p = Map::new();
        p.insert("name".to_string(), json!(name));
        p.insert("in".to_string(), json!("query"));
        p.insert(
            "required".to_string(),
            json!(required.contains(name.as_str())),
        );
        p.insert("schema".to_string(), prop.clone());
        if let Some(desc) = prop.get("description").and_then(Value::as_str) {
            p.insert("description".to_string(), json!(desc));
        }
        params.push(Value::Object(p));
    }
    params
}

pub fn generate_openapi_document() -> Value {
    let routes = extract_mounted_routes();
    let schemas = collect_schemas();
    let catalog = operation_catalog();
    let examples = build_validated_examples();

    let mut paths_map: BTreeMap<String, Map<String, Value>> = BTreeMap::new();

    for route in &routes {
        let entry = paths_map
            .entry(route.openapi_path.clone())
            .or_insert_with(|| {
                let mut m = Map::new();
                let p_params = path_parameters(&route.openapi_path);
                if !p_params.is_empty() {
                    m.insert("parameters".to_string(), Value::Array(p_params));
                }
                m
            });

        let (default_tag, auth_scope, mut scenarios) = classify_route(&route.path);
        let meta = catalog.get(&(route.method.as_str(), route.path.as_str()));
        if let Some(m) = meta {
            for &sc in m.scenarios {
                if !scenarios.contains(&sc) {
                    scenarios.push(sc);
                }
            }
        }

        let summary = meta
            .map(|m| m.summary.to_string())
            .unwrap_or_else(|| format!("{} {}", route.method, route.path));
        let description = meta
            .map(|m| m.description.to_string())
            .unwrap_or_else(|| format!("由 web.rs `{}` 处理。", route.handler));

        let mut op = Map::new();
        op.insert("tags".to_string(), json!([default_tag]));
        op.insert("summary".to_string(), json!(summary));
        op.insert("description".to_string(), json!(description));
        op.insert(
            "operationId".to_string(),
            json!(stable_operation_id(&route.method, &route.openapi_path)),
        );
        op.insert("x-handler".to_string(), json!(route.handler));
        op.insert("x-auth-scope".to_string(), json!(auth_scope));
        op.insert("x-scenarios".to_string(), json!(scenarios));
        if let Some(sdk) = meta.and_then(|m| m.sdk_method) {
            op.insert("x-sdk-method".to_string(), json!(sdk));
        }

        if let Some(q_schema) = meta.and_then(|m| m.query_schema) {
            let q_params = query_parameters_from_schema(&schemas, q_schema);
            if !q_params.is_empty() {
                op.insert("parameters".to_string(), Value::Array(q_params));
            }
        }

        if let Some(req_schema) = meta.and_then(|m| m.request_schema) {
            op.insert(
                "requestBody".to_string(),
                json!({
                    "required": true,
                    "content": {
                        "application/json": {
                            "schema": { "$ref": format!("#/components/schemas/{req_schema}") }
                        }
                    }
                }),
            );
        }

        let mut responses = Map::new();
        for &(status_code, resp_desc, has_json_body) in
            operation_success_responses(&route.method, &route.path)
        {
            let mut success_resp = Map::new();
            success_resp.insert("description".to_string(), json!(resp_desc));
            if has_json_body {
                if let Some(resp_schema) = meta.and_then(|m| m.response_schema) {
                    success_resp.insert(
                        "content".to_string(),
                        json!({
                            "application/json": {
                                "schema": { "$ref": format!("#/components/schemas/{resp_schema}") }
                            }
                        }),
                    );
                }
            }
            if route.method == "POST" && route.path == "/api/sessions/:session_id/target-file/read"
            {
                if status_code == "200" {
                    op.insert("parameters".to_string(), json!([{
                        "name": "X-Morphz-File-Delivery", "in": "header",
                        "required": false, "schema": { "type": "string", "enum": ["stream", "location"] },
                        "description": "stream 分块下载完整文件，本机打开偏好命中时仍仅返回路径。location 仅定位本机原件，来源不匹配时拒绝，绝不下载。"
                    }, {
                        "name": "X-Morphz-Local-Open-Target", "in": "header",
                        "required": false, "schema": { "type": "string", "maxLength": 512 },
                        "description": "Desktop 本机执行节点标识，仅决定返回格式，不能更改来源或授予访问权限。"
                    }]));
                    success_resp.insert("content".to_string(), json!({
                        "application/octet-stream": { "schema": { "type": "string", "format": "binary" }},
                        "application/json": { "schema": { "$ref": "#/components/schemas/SessionTargetFileLocation" }}
                    }));
                } else {
                    success_resp.insert("content".to_string(), json!({
                        "application/json": { "schema": { "$ref": "#/components/schemas/ApiErrorEnvelope" }}
                    }));
                }
            }
            responses.insert(status_code.to_string(), Value::Object(success_resp));
        }
        responses.insert(
            "4XX".to_string(),
            json!({
                "description": "Error response envelope",
                "content": {
                    "application/json": {
                        "schema": { "$ref": "#/components/schemas/ApiErrorEnvelope" }
                    }
                }
            }),
        );
        op.insert("responses".to_string(), Value::Object(responses));

        entry.insert(route.method.to_ascii_lowercase(), Value::Object(op));
    }

    let paths_value: Map<String, Value> = paths_map
        .into_iter()
        .map(|(k, v)| (k, Value::Object(v)))
        .collect();

    let x_examples: Map<String, Value> = examples
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();

    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "Morphz Cognitive Runtime API",
            "version": env!("CARGO_PKG_VERSION"),
            "summary": "Code-generated OpenAPI specification & WebSocket Event contract for Morphz Runtime.",
            "description": "本规范由 `morphz-api-docs` 直接从 `web.rs` 挂载路由、`schemars::JsonSchema` Rust 结构体与 `event.rs`/`llm.rs` 真实类型生成。"
        },
        "servers": [
            { "url": "http://127.0.0.1:8080", "description": "Local Morphz Runtime" }
        ],
        "security": [{ "bearerAuth": [] }],
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "description": "使用 Authorization: Bearer <token>；Trusted Gateway 模式下同时附带 X-Morphz-Principal。"
                }
            },
            "schemas": Value::Object(schemas)
        },
        "paths": Value::Object(paths_value),
        "x-quickstart-steps": [
            { "step": "① 换票/鉴权", "title": "POST /api/auth/ticket（WS/直链）", "key": "POST /api/auth/ticket" },
            { "step": "② 登记身份", "title": "确认 Gateway Principal", "key": "POST /api/principal/self" },
            { "step": "③ 创建会话", "title": "支持原子 context_sharing", "key": "POST /api/sessions" },
            { "step": "④ 建立实时流", "title": "Event + ModelStreamEvent", "key": "GET /ws" },
            { "step": "⑤ 发送消息", "title": "幂等发送文本与分段附件", "key": "POST /api/sessions/:session_id/messages" },
            { "step": "⑥ 时间线与策略", "title": "读取时间线 / 切分享与审批", "key": "PATCH /api/sessions/:session_id/policy" }
        ],
        "x-websocket-protocol": build_websocket_protocol(),
        "x-examples": Value::Object(x_examples)
    })
}

pub fn render_openapi_json() -> String {
    let mut out = serde_json::to_string_pretty(&generate_openapi_document())
        .expect("OpenAPI document serializes to JSON");
    out.push('\n');
    out
}

pub fn render_openapi_yaml() -> String {
    let doc = generate_openapi_document();
    let mut out = String::from(
        "# Code-generated by `morphz-api-docs` from Rust source types. Do not hand-edit.\n",
    );
    write_yaml_value(&doc, 0, &mut out);
    out
}

pub fn render_api_explorer_html() -> String {
    let compact = serde_json::to_string(&generate_openapi_document())
        .expect("OpenAPI document serializes for HTML");
    // Prevent accidental `</script>` premature termination inside inline JS.
    let script_safe = compact.replace("</", "<\\/");
    assert!(
        EXPLORER_TEMPLATE.contains(EXPLORER_SPEC_PLACEHOLDER),
        "api_explorer_template.html missing placeholder"
    );
    EXPLORER_TEMPLATE.replace(EXPLORER_SPEC_PLACEHOLDER, &script_safe)
}

fn yaml_needs_quotes(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    let lower = s.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "true" | "false" | "yes" | "no" | "on" | "off" | "null" | "~"
    ) {
        return true;
    }
    if s.parse::<f64>().is_ok() {
        return true;
    }
    if s.starts_with([
        ' ', '\t', '-', '?', ':', ',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', '\'', '"',
        '%', '@', '`',
    ]) || s.ends_with([' ', '\t'])
    {
        return true;
    }
    s.chars()
        .any(|c| c == '\n' || c == '\r' || c == ':' || c == '#' || c.is_control())
        || s.contains(": ")
}

fn format_yaml_scalar(s: &str) -> String {
    if !yaml_needs_quotes(s) {
        return s.to_string();
    }
    let mut escaped = String::with_capacity(s.len() + 2);
    escaped.push('"');
    for ch in s.chars() {
        match ch {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            c if c.is_control() => {
                escaped.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => escaped.push(c),
        }
    }
    escaped.push('"');
    escaped
}

fn write_yaml_value(val: &Value, indent: usize, out: &mut String) {
    let pad = "  ".repeat(indent);
    match val {
        Value::Null => {
            out.push_str("null\n");
        }
        Value::Bool(b) => {
            out.push_str(if *b { "true\n" } else { "false\n" });
        }
        Value::Number(n) => {
            out.push_str(&n.to_string());
            out.push('\n');
        }
        Value::String(s) => {
            out.push_str(&format_yaml_scalar(s));
            out.push('\n');
        }
        Value::Array(arr) => {
            if arr.is_empty() {
                out.push_str("[]\n");
                return;
            }
            for item in arr {
                out.push_str(&pad);
                out.push_str("- ");
                match item {
                    Value::Object(map) if !map.is_empty() => {
                        let mut iter = map.iter();
                        if let Some((first_k, first_v)) = iter.next() {
                            out.push_str(&format_yaml_scalar(first_k));
                            out.push(':');
                            match first_v {
                                Value::Object(m) if !m.is_empty() => {
                                    out.push('\n');
                                    write_yaml_value(first_v, indent + 2, out);
                                }
                                Value::Array(a) if !a.is_empty() => {
                                    out.push('\n');
                                    write_yaml_value(first_v, indent + 2, out);
                                }
                                _ => {
                                    out.push(' ');
                                    write_yaml_value(first_v, indent + 2, out);
                                }
                            }
                            for (k, v) in iter {
                                out.push_str(&"  ".repeat(indent + 1));
                                write_yaml_kv(k, v, indent + 1, out);
                            }
                        }
                    }
                    Value::Array(a) if !a.is_empty() => {
                        out.push('\n');
                        write_yaml_value(item, indent + 1, out);
                    }
                    _ => {
                        write_yaml_value(item, indent + 1, out);
                    }
                }
            }
        }
        Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}\n");
                return;
            }
            for (k, v) in map {
                out.push_str(&pad);
                write_yaml_kv(k, v, indent, out);
            }
        }
    }
}

fn write_yaml_kv(k: &str, v: &Value, indent: usize, out: &mut String) {
    out.push_str(&format_yaml_scalar(k));
    out.push(':');
    match v {
        Value::Object(m) if !m.is_empty() => {
            out.push('\n');
            write_yaml_value(v, indent + 1, out);
        }
        Value::Array(a) if !a.is_empty() => {
            out.push('\n');
            write_yaml_value(v, indent + 1, out);
        }
        _ => {
            out.push(' ');
            write_yaml_value(v, indent + 1, out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn docs_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("workspace root")
            .join("docs")
    }

    #[test]
    fn openapi_routes_match_mounted_axum_router_exactly() {
        let mounted = extract_mounted_routes();
        assert!(
            mounted.len() >= 150,
            "expected >= 150 mounted HTTP/WS operations, got {}",
            mounted.len()
        );
        let doc = generate_openapi_document();
        let paths = doc["paths"].as_object().expect("paths object");

        let mut mounted_set = BTreeSet::new();
        for route in &mounted {
            mounted_set.insert((
                route.openapi_path.clone(),
                route.method.to_ascii_lowercase(),
            ));
        }

        let mut doc_set = BTreeSet::new();
        for (path, item) in paths {
            for (method, _) in item.as_object().expect("path item object") {
                if matches!(method.as_str(), "get" | "post" | "put" | "patch" | "delete") {
                    doc_set.insert((path.clone(), method.clone()));
                }
            }
        }

        assert_eq!(mounted_set, doc_set);
    }

    #[test]
    fn openapi_examples_validate_against_compiled_rust_types() {
        let doc = generate_openapi_document();
        let schemas = doc["components"]["schemas"]
            .as_object()
            .expect("components.schemas");
        for required_schema in [
            "Event",
            "ModelStreamEvent",
            "CreateSessionRequest",
            "UpdateSessionPolicyRequest",
            "SendMessageRequest",
            "SendMessageResponse",
            "SessionTimelineItem",
            "SessionTimelineResponse",
            "SessionTurnThreadView",
            "SessionApprovalCommand",
            "PutCustomCommand",
            "CustomMutation",
        ] {
            assert!(
                schemas.contains_key(required_schema),
                "missing schema `{required_schema}` in components.schemas"
            );
        }

        // Verify WS Event example deserializes cleanly back into crate::event::Event
        // and contains only real topic / stream.kind values.
        let frames = doc["x-websocket-protocol"]["validated_frames"]
            .as_array()
            .expect("validated_frames array");
        assert!(frames.len() >= 4);
        for item in &frames[..3] {
            let frame = item["frame"].clone();
            let ev: Event = serde_json::from_value(frame).expect("WS frame deserializes as Event");
            assert!(
                ev.topic == "runtime/model_stream" || ev.topic == "chat/reply",
                "unexpected sample frame topic {}",
                ev.topic
            );
            if ev.topic == "runtime/model_stream" {
                let stream = ev
                    .payload
                    .get("stream")
                    .cloned()
                    .expect("model_stream has payload.stream");
                let parsed: ModelStreamEvent = serde_json::from_value(stream)
                    .expect("payload.stream deserializes as ModelStreamEvent");
                assert!(matches!(
                    parsed,
                    ModelStreamEvent::TextDelta { .. } | ModelStreamEvent::ToolCallStarted { .. }
                ));
            }
        }
    }

    #[test]
    fn generated_api_docs_have_no_drift() {
        let dir = docs_dir();
        let mut drifted = Vec::new();
        for (name, expected) in [
            ("openapi.json", render_openapi_json()),
            ("openapi.yaml", render_openapi_yaml()),
            ("api-explorer.html", render_api_explorer_html()),
        ] {
            let path = dir.join(name);
            match std::fs::read_to_string(&path) {
                Ok(actual) if actual == expected => {}
                Ok(_) => drifted.push(format!("docs/{name}: contents drifted")),
                Err(error) => drifted.push(format!("docs/{name}: {error}")),
            }
        }
        // A mismatch should identify each affected file, not dump both specs
        // (or the explorer's complete embedded JSON) into the test log.
        assert!(
            drifted.is_empty(),
            "API docs are not current:\n{}\nRegenerate with `cargo run --release -p morphz --bin morphz-api-docs`",
            drifted.join("\n")
        );
    }

    #[test]
    fn openapi_operation_ids_are_unique_and_valid_identifiers() {
        let doc = generate_openapi_document();
        let paths = doc["paths"].as_object().expect("paths object");
        let mut seen = BTreeMap::<String, (String, String)>::new();

        for (path, item) in paths {
            for (method, op) in item.as_object().expect("path item object") {
                if !matches!(method.as_str(), "get" | "post" | "put" | "patch" | "delete") {
                    continue;
                }
                let op_id = op["operationId"]
                    .as_str()
                    .unwrap_or_else(|| panic!("missing operationId on {method} {path}"));
                let mut chars = op_id.chars();
                let first = chars
                    .next()
                    .unwrap_or_else(|| panic!("empty operationId on {method} {path}"));
                assert!(
                    first.is_ascii_lowercase() && chars.all(|c| c.is_ascii_alphanumeric()),
                    "invalid operationId `{op_id}` on {method} {path}"
                );
                if let Some((prev_method, prev_path)) =
                    seen.insert(op_id.to_string(), (method.clone(), path.clone()))
                {
                    panic!(
                        "duplicate operationId `{op_id}` on {prev_method} {prev_path} and {method} {path}"
                    );
                }
            }
        }

        assert_eq!(
            paths["/api/artifact-transfers/{job_id}/cancel"]["post"]["operationId"],
            "postApiArtifactTransfersByJobIdCancel"
        );
        assert_eq!(
            paths["/api/execution-jobs/{job_id}/cancel"]["post"]["operationId"],
            "postApiExecutionJobsByJobIdCancel"
        );
    }

    fn extract_rust_fn_body<'a>(src: &'a str, fn_name: &str) -> Option<&'a str> {
        let needle_sync = format!("fn {fn_name}(");
        let mut pos = 0;
        let decl_start = loop {
            let idx = src[pos..].find(&needle_sync)? + pos;
            let prev_ok = idx == 0 || src.as_bytes()[idx - 1].is_ascii_whitespace();
            if prev_ok {
                break idx;
            }
            pos = idx + needle_sync.len();
        };

        let bytes = src.as_bytes();
        let mut i = decl_start + needle_sync.len() - 1;
        let mut paren_depth = 0usize;
        while i < bytes.len() {
            match bytes[i] {
                b'(' => paren_depth += 1,
                b')' => {
                    paren_depth = paren_depth.saturating_sub(1);
                    if paren_depth == 0 {
                        i += 1;
                        break;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        while i < bytes.len() && bytes[i] != b'{' {
            i += 1;
        }
        let body_start = i;
        if body_start >= bytes.len() {
            return None;
        }

        let mut depth = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                i += 2;
                let mut cdepth = 1usize;
                while i + 1 < bytes.len() && cdepth > 0 {
                    if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        cdepth += 1;
                        i += 2;
                    } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        cdepth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            if bytes[i] == b'r'
                && (i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_'))
            {
                let mut k = i + 1;
                while k < bytes.len() && bytes[k] == b'#' {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b'"' {
                    let hashes = k - (i + 1);
                    i = k + 1;
                    while i < bytes.len() {
                        if bytes[i] == b'"' {
                            let mut h = 0;
                            while h < hashes && i + 1 + h < bytes.len() && bytes[i + 1 + h] == b'#'
                            {
                                h += 1;
                            }
                            if h == hashes {
                                i += 1 + hashes;
                                break;
                            }
                        }
                        i += 1;
                    }
                    continue;
                }
            }
            if bytes[i] == b'"' {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i += 2;
                    } else if bytes[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            if bytes[i] == b'\'' {
                if i + 2 < bytes.len() && bytes[i + 1] != b'\\' && bytes[i + 2] == b'\'' {
                    i += 3;
                    continue;
                }
                if i + 3 < bytes.len() && bytes[i + 1] == b'\\' && bytes[i + 3] == b'\'' {
                    i += 4;
                    continue;
                }
            }
            match bytes[i] {
                b'{' => depth += 1,
                b'}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(&src[body_start..=i]);
                    }
                }
                _ => {}
            }
            i += 1;
        }
        None
    }

    #[test]
    fn openapi_success_status_codes_match_handler_implementations() {
        let web_prod = WEB_SOURCE
            .split("\n#[cfg(test)]\nmod tests {")
            .next()
            .unwrap_or(WEB_SOURCE);
        let web_sources = [
            web_prod,
            include_str!("web/admin.rs"),
            include_str!("web/auth.rs"),
            include_str!("web/coordination.rs"),
            include_str!("web/edge.rs"),
            include_str!("web/objectives.rs"),
            include_str!("web/providers.rs"),
            include_str!("web/recall.rs"),
            include_str!("web/sessions.rs"),
            include_str!("web/ws.rs"),
        ];
        let io_src = include_str!("web_session_io.rs");
        let lanes_src = include_str!("web_session_lanes.rs");
        let traj_src = include_str!("web_trajectories.rs");

        let doc = generate_openapi_document();
        let paths = doc["paths"].as_object().expect("paths object");

        // Verify POST /api/admin/agents explicitly records 201 Created and not 200.
        let create_agent_resps = paths["/api/admin/agents"]["post"]["responses"]
            .as_object()
            .expect("create agent responses");
        assert!(create_agent_resps.contains_key("201"));
        assert!(!create_agent_resps.contains_key("200"));

        // Verify GET /ws explicitly records 101 Switching Protocols (without a JSON HTTP body or 200).
        let ws_resps = paths["/ws"]["get"]["responses"]
            .as_object()
            .expect("ws responses");
        assert!(ws_resps.contains_key("101"));
        assert!(!ws_resps.contains_key("200"));
        assert!(
            !ws_resps["101"]
                .as_object()
                .expect("101 object")
                .contains_key("content"),
            "101 Switching Protocols must not declare an HTTP JSON body"
        );

        // Verify GET /ready explicitly records both 200 Ready and 503 Not Ready.
        let ready_resps = paths["/ready"]["get"]["responses"]
            .as_object()
            .expect("ready responses");
        assert!(ready_resps.contains_key("200"));
        assert!(ready_resps.contains_key("503"));

        for route in extract_mounted_routes() {
            let responses = paths[&route.openapi_path][&route.method.to_ascii_lowercase()]
                ["responses"]
                .as_object()
                .expect("responses map");
            if let Some(resp_204) = responses.get("204").and_then(Value::as_object) {
                assert!(
                    !resp_204.contains_key("content"),
                    "204 response must not declare a body on {} {}",
                    route.method,
                    route.openapi_path
                );
            }
            if route.handler == "inline_health_probe" {
                continue;
            }
            let body = if let Some((module, name)) = route.handler.rsplit_once("::") {
                let s = match module {
                    "computer" => include_str!("web/computer.rs"),
                    "session_io_http" => io_src,
                    "session_lanes_http" => lanes_src,
                    "trajectories_http" => traj_src,
                    other => panic!("unexpected handler module `{other}` on {}", route.path),
                };
                extract_rust_fn_body(s, name)
            } else {
                web_sources
                    .iter()
                    .find_map(|src| extract_rust_fn_body(src, route.handler.as_str()))
            }
            .unwrap_or_else(|| {
                panic!(
                    "failed to extract body for handler `{}` ({} {})",
                    route.handler, route.method, route.path
                )
            });

            for (needle, code) in [
                ("StatusCode::CREATED", "201"),
                ("StatusCode::ACCEPTED", "202"),
                ("StatusCode::NO_CONTENT", "204"),
                ("StatusCode::PARTIAL_CONTENT", "206"),
                ("on_upgrade(", "101"),
            ] {
                assert_eq!(
                    body.contains(needle),
                    responses.contains_key(code),
                    "handler `{}` ({} {}) mismatch for {needle} vs OpenAPI {code}",
                    route.handler,
                    route.method,
                    route.path
                );
            }
            if body.contains("on_upgrade(") {
                assert!(
                    !responses.contains_key("200"),
                    "WebSocket upgrade handler `{}` ({} {}) must not record 200 OK",
                    route.handler,
                    route.method,
                    route.path
                );
            }
            if route.path == "/ready" {
                assert!(
                    body.contains("StatusCode::SERVICE_UNAVAILABLE") && responses.contains_key("503"),
                    "readiness probe `{}` must pair StatusCode::SERVICE_UNAVAILABLE with OpenAPI 503",
                    route.handler
                );
            }
        }
    }
}
