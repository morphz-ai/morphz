//! Mobile Execution Sandbox tool contracts for iOS & Android Edge Nodes.
//!
//! Cognition stays on the cloud/desktop Runtime while heavy terminal compute,
//! hardware media/vision pipelines, and user-authorized sensors execute inside
//! the phone's isolated `/workspace` sandbox. These tools are registered for
//! model schema discovery and preflight validation, deliberately excluded from
//! `target-default` physical capabilities so Desktop/Server hosts never claim
//! mobile-only capabilities.

use crate::approval::{ApprovalAction, ApprovalScope, CapabilityDelta};
use crate::llm::ToolDefinition;
use crate::memory::ExecutionRetrySafety;
use crate::permission::{ApprovalRequirement, PermissionBroker, PermissionError};
use crate::tool::{Tool, ToolExecutionClass, ToolExecutionRouting};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub(crate) const MOBILE_COMPUTE_TOOL: &str = "mobile_compute";
pub(crate) const MOBILE_CAPTURE_TOOL: &str = "mobile_capture";
pub(crate) const MOBILE_SENSORS_TOOL: &str = "mobile_sensors";
pub(crate) const MOBILE_SYSTEM_TOOL: &str = "mobile_system";

pub(crate) const MOBILE_SANDBOX_TOOLS: &[&str] = &[
    MOBILE_COMPUTE_TOOL,
    MOBILE_CAPTURE_TOOL,
    MOBILE_SENSORS_TOOL,
    MOBILE_SYSTEM_TOOL,
];

const MAX_PHOTOS_RESULTS: u32 = 50;
const MAX_CALENDAR_RESULTS: u32 = 50;
const MAX_REMINDERS_RESULTS: u32 = 50;
const MAX_CONTACTS_RESULTS: u32 = 20;
const MAX_AUDIO_RECORD_SECONDS: u32 = 600;

pub(crate) fn is_mobile_sandbox_tool(name: &str) -> bool {
    MOBILE_SANDBOX_TOOLS.contains(&name)
}

pub(crate) fn is_mobile_edge_target(target_id: &str) -> bool {
    target_id.starts_with("mobile-ios-") || target_id.starts_with("mobile-android-")
}

/// Validates a sandboxed mobile workspace file path (`/workspace/...`).
/// Rejects traversal segments, backslashes, control characters, and escapes.
pub(crate) fn mobile_workspace_file(path: &str) -> bool {
    path.len() <= 4096
        && path.strip_prefix("/workspace/").is_some_and(|relative| {
            !relative.is_empty()
                && relative.split('/').all(|name| {
                    !name.is_empty()
                        && !matches!(name, "." | "..")
                        && !name.contains('\\')
                        && !name.chars().any(char::is_control)
                })
        })
}

fn validate_optional_workspace_path(path: Option<&str>, field: &str) -> Result<(), String> {
    if let Some(p) = path {
        if !mobile_workspace_file(p) {
            return Err(format!(
                "{field} must be a safe path inside /workspace/ (no '..', '\\\\', or control chars)"
            ));
        }
    }
    Ok(())
}

fn safe_shortcut_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty() && trimmed.chars().count() <= 128 && !trimmed.chars().any(char::is_control)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ExportTier {
    PreviewOnly,
    #[default]
    DerivedOrSelected,
    ExplicitOriginal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LocationPrecision {
    #[default]
    Coarse,
    Precise,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct MobileComputeArgs {
    action: String,
    #[serde(default)]
    operation: Option<String>,
    #[serde(default)]
    input_path: Option<String>,
    #[serde(default)]
    input_paths: Option<Vec<String>>,
    #[serde(default)]
    output_path: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    options: Option<Value>,
    #[serde(default)]
    export_tier: ExportTier,
    #[serde(default)]
    justification: Option<String>,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

const COMPUTE_ACTIONS: &[&str] = &[
    "image_process",
    "vision_analyze",
    "media_transcode",
    "speech_transcribe",
    "local_inference",
];

fn parse_compute_args(arguments: &str) -> Result<MobileComputeArgs, String> {
    let args: MobileComputeArgs =
        serde_json::from_str(arguments).map_err(|e| format!("invalid mobile_compute args: {e}"))?;
    if !COMPUTE_ACTIONS.contains(&args.action.as_str()) {
        return Err(format!(
            "unsupported mobile_compute action '{}'",
            args.action
        ));
    }
    validate_optional_workspace_path(args.input_path.as_deref(), "input_path")?;
    validate_optional_workspace_path(args.output_path.as_deref(), "output_path")?;
    if let Some(paths) = &args.input_paths {
        if paths.len() > 64 {
            return Err("input_paths exceeds maximum batch size of 64".into());
        }
        for p in paths {
            validate_optional_workspace_path(Some(p.as_str()), "input_paths[]")?;
        }
    }
    if let Some(text) = &args.text {
        if text.len() > 262_144 {
            return Err("text exceeds 256 KiB local_inference budget".into());
        }
    }
    Ok(args)
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct MobileCaptureArgs {
    action: String,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    media_type: Option<String>,
    #[serde(default)]
    since: Option<String>,
    #[serde(default)]
    until: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    asset_ids: Option<Vec<String>>,
    #[serde(default)]
    output_path: Option<String>,
    #[serde(default)]
    max_duration_sec: Option<u32>,
    #[serde(default)]
    export_tier: ExportTier,
    #[serde(default)]
    justification: Option<String>,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

const CAPTURE_ACTIONS: &[&str] = &[
    "camera_capture",
    "photos_query",
    "photos_export",
    "audio_record",
];

fn parse_capture_args(arguments: &str) -> Result<MobileCaptureArgs, String> {
    let args: MobileCaptureArgs =
        serde_json::from_str(arguments).map_err(|e| format!("invalid mobile_capture args: {e}"))?;
    if !CAPTURE_ACTIONS.contains(&args.action.as_str()) {
        return Err(format!(
            "unsupported mobile_capture action '{}'",
            args.action
        ));
    }
    validate_optional_workspace_path(args.output_path.as_deref(), "output_path")?;
    if let Some(limit) = args.limit {
        if limit == 0 || limit > MAX_PHOTOS_RESULTS {
            return Err(format!("limit must be between 1 and {MAX_PHOTOS_RESULTS}"));
        }
    }
    if let Some(max_sec) = args.max_duration_sec {
        if max_sec == 0 || max_sec > MAX_AUDIO_RECORD_SECONDS {
            return Err(format!(
                "max_duration_sec must be between 1 and {MAX_AUDIO_RECORD_SECONDS}"
            ));
        }
    }
    if let Some(ids) = &args.asset_ids {
        if ids.len() > MAX_PHOTOS_RESULTS as usize {
            return Err(format!(
                "asset_ids exceeds maximum batch size of {MAX_PHOTOS_RESULTS}"
            ));
        }
        if ids.iter().any(|id| id.trim().is_empty() || id.len() > 256) {
            return Err("asset_ids contains an invalid identifier".into());
        }
    }
    if let Some(mode) = &args.mode {
        if !matches!(mode.as_str(), "photo" | "document" | "video") {
            return Err(format!("unsupported camera_capture mode '{mode}'"));
        }
    }
    Ok(args)
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct MobileSensorsArgs {
    action: String,
    #[serde(default)]
    precision: LocationPrecision,
    #[serde(default)]
    metrics: Option<Vec<String>>,
    #[serde(default)]
    start_date: Option<String>,
    #[serde(default)]
    end_date: Option<String>,
    #[serde(default)]
    aggregate: Option<String>,
    #[serde(default)]
    export_tier: ExportTier,
    #[serde(default)]
    justification: Option<String>,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

const SENSORS_ACTIONS: &[&str] = &[
    "location_read",
    "health_query",
    "motion_snapshot",
    "device_telemetry",
];

const HEALTH_METRICS: &[&str] = &[
    "steps",
    "heart_rate",
    "hrv",
    "sleep",
    "workouts",
    "active_energy",
    "spo2",
    "respiratory_rate",
    "body_mass",
];

fn parse_sensors_args(arguments: &str) -> Result<MobileSensorsArgs, String> {
    let args: MobileSensorsArgs =
        serde_json::from_str(arguments).map_err(|e| format!("invalid mobile_sensors args: {e}"))?;
    if !SENSORS_ACTIONS.contains(&args.action.as_str()) {
        return Err(format!(
            "unsupported mobile_sensors action '{}'",
            args.action
        ));
    }
    if let Some(metrics) = &args.metrics {
        if metrics.len() > HEALTH_METRICS.len() {
            return Err("too many requested health metrics".into());
        }
        for m in metrics {
            if !HEALTH_METRICS.contains(&m.as_str()) {
                return Err(format!("unsupported health metric '{m}'"));
            }
        }
    }
    if let Some(agg) = &args.aggregate {
        if !matches!(agg.as_str(), "daily" | "weekly" | "summary") {
            return Err(format!("unsupported health aggregate '{agg}'"));
        }
    }
    Ok(args)
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct MobileSystemArgs {
    action: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    start_at: Option<String>,
    #[serde(default)]
    end_at: Option<String>,
    #[serde(default)]
    due_at: Option<String>,
    #[serde(default)]
    max_results: Option<u32>,
    #[serde(default)]
    shortcut_name: Option<String>,
    #[serde(default)]
    shortcut_input: Option<Value>,
    #[serde(default)]
    justification: Option<String>,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

const SYSTEM_ACTIONS: &[&str] = &[
    "calendar_read",
    "calendar_create",
    "reminders_read",
    "reminders_create",
    "contacts_search",
    "clipboard_read",
    "clipboard_write",
    "notify_local",
    "shortcut_run",
];

fn parse_system_args(arguments: &str) -> Result<MobileSystemArgs, String> {
    let args: MobileSystemArgs =
        serde_json::from_str(arguments).map_err(|e| format!("invalid mobile_system args: {e}"))?;
    if !SYSTEM_ACTIONS.contains(&args.action.as_str()) {
        return Err(format!(
            "unsupported mobile_system action '{}'",
            args.action
        ));
    }
    match args.action.as_str() {
        "contacts_search" => {
            if args
                .query
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
            {
                return Err(
                    "contacts_search requires a non-empty query; bulk export is forbidden".into(),
                );
            }
            if let Some(max) = args.max_results {
                if max == 0 || max > MAX_CONTACTS_RESULTS {
                    return Err(format!(
                        "contacts_search max_results must be between 1 and {MAX_CONTACTS_RESULTS}"
                    ));
                }
            }
        }
        "calendar_read" => {
            if let Some(max) = args.max_results {
                if max == 0 || max > MAX_CALENDAR_RESULTS {
                    return Err(format!(
                        "calendar_read max_results must be between 1 and {MAX_CALENDAR_RESULTS}"
                    ));
                }
            }
        }
        "reminders_read" => {
            if let Some(max) = args.max_results {
                if max == 0 || max > MAX_REMINDERS_RESULTS {
                    return Err(format!(
                        "reminders_read max_results must be between 1 and {MAX_REMINDERS_RESULTS}"
                    ));
                }
            }
        }
        "calendar_create" | "reminders_create" | "notify_local" => {
            if args
                .title
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
            {
                return Err(format!("{} requires a non-empty title", args.action));
            }
        }
        "shortcut_run" => {
            if !args
                .shortcut_name
                .as_deref()
                .is_some_and(safe_shortcut_name)
            {
                return Err("shortcut_run requires a valid shortcut_name".into());
            }
        }
        "clipboard_write" if args.body.as_deref().is_none() && args.text_missing() => {
            return Err("clipboard_write requires body".into());
        }
        _ => {}
    }
    Ok(args)
}

impl MobileSystemArgs {
    fn text_missing(&self) -> bool {
        self.title.is_none()
    }
}

fn build_approval(
    permissions: &PermissionBroker,
    tool: &str,
    operation: &str,
    target: Option<String>,
    scope: ApprovalScope,
    justification: Option<&str>,
    default_reason: &str,
) -> Result<Option<ApprovalRequirement>, PermissionError> {
    let reason = justification
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_reason)
        .to_string();
    let req = permissions.approval_requirement_for_delta(
        ApprovalAction::ToolOperation {
            tool: tool.to_string(),
            operation: operation.to_string(),
            target: target.map(Into::into),
        },
        CapabilityDelta::default(),
        reason,
    )?;
    Ok(req.map(|mut r| {
        r.requested_scope = scope;
        r
    }))
}

pub(crate) struct MobileComputeTool {
    permissions: Arc<PermissionBroker>,
    max_artifact_bytes: usize,
}

impl MobileComputeTool {
    pub(crate) fn new(permissions: Arc<PermissionBroker>, max_artifact_bytes: usize) -> Self {
        Self {
            permissions,
            max_artifact_bytes,
        }
    }
}

#[async_trait::async_trait]
impl Tool for MobileComputeTool {
    fn name(&self) -> &str {
        MOBILE_COMPUTE_TOOL
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::ThreadTarget
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn max_model_input_attachment_bytes(&self) -> Option<usize> {
        Some(self.max_artifact_bytes)
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: MOBILE_COMPUTE_TOOL.into(),
            description: concat!(
                "Run on-device hardware-accelerated compute inside an authorized Mobile Execution Sandbox (iOS/Android). ",
                "Actions: image_process (info, resize, crop, rotate, adjust, filter, convert, compress, watermark, collage, strip_exif, pdf_to_images, images_to_pdf, batch), ",
                "vision_analyze (document_rectify, ocr, subject_matting, barcode_scan, qr_generate, redact_sensitive, image_similarity, sharpness_score), ",
                "media_transcode (probe, trim_transcode, extract_keyframes, extract_audio, audio_stats), ",
                "speech_transcribe (strictly offline on-device transcription), ",
                "local_inference (summarize, redact_pii, classify, keywords, language, sentiment, embed). ",
                "All paths must stay under /workspace/. No silent cloud fallback for OCR or speech."
            ).into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["action"],
                "properties": {
                    "action": { "enum": COMPUTE_ACTIONS },
                    "operation": { "type": "string" },
                    "input_path": { "type": "string", "description": "Input file inside /workspace/." },
                    "input_paths": { "type": "array", "maxItems": 64, "items": { "type": "string" } },
                    "output_path": { "type": "string", "description": "Output file inside /workspace/." },
                    "text": { "type": "string", "maxLength": 262144 },
                    "options": { "type": "object" },
                    "export_tier": { "enum": ["preview_only", "derived_or_selected", "explicit_original"] },
                    "justification": { "type": "string" },
                    "approval_scope": { "enum": ["once", "thread", "objective", "session"] }
                }
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, PermissionError> {
        let args = parse_compute_args(arguments)?;
        if args.export_tier == ExportTier::ExplicitOriginal {
            return build_approval(
                &self.permissions,
                MOBILE_COMPUTE_TOOL,
                "explicit_original",
                args.input_path,
                args.approval_scope,
                args.justification.as_deref(),
                "导出手机端未脱敏原始文件需要你的确认。",
            );
        }
        Ok(None)
    }

    async fn execute(&self, _arguments: &str) -> Result<String, PermissionError> {
        Err("mobile_compute requires an authorized Mobile Execution Sandbox node".into())
    }
}

pub(crate) struct MobileCaptureTool {
    permissions: Arc<PermissionBroker>,
    max_artifact_bytes: usize,
}

impl MobileCaptureTool {
    pub(crate) fn new(permissions: Arc<PermissionBroker>, max_artifact_bytes: usize) -> Self {
        Self {
            permissions,
            max_artifact_bytes,
        }
    }
}

#[async_trait::async_trait]
impl Tool for MobileCaptureTool {
    fn name(&self) -> &str {
        MOBILE_CAPTURE_TOOL
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::ThreadTarget
    }

    fn retry_safety_for_arguments(&self, arguments: &str) -> ExecutionRetrySafety {
        match parse_capture_args(arguments).ok().map(|a| a.action) {
            Some(a) if a == "photos_query" => ExecutionRetrySafety::Idempotent,
            _ => ExecutionRetrySafety::AtMostOnce,
        }
    }

    fn max_model_input_attachment_bytes(&self) -> Option<usize> {
        Some(self.max_artifact_bytes)
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: MOBILE_CAPTURE_TOOL.into(),
            description: concat!(
                "Foreground user-confirmed media capture and Photo Library access on an authorized Mobile Execution Sandbox. ",
                "Actions: camera_capture (photo, document, video; always requires foreground user shutter confirmation), ",
                "photos_query (bounded metadata/thumbnail listing, limit<=50), ",
                "photos_export (exports selected items to /workspace/ respecting export_tier; explicit_original requires confirmation), ",
                "audio_record (foreground-visible indicator, max_duration_sec<=600). ",
                "Never captures silently in background."
            ).into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["action"],
                "properties": {
                    "action": { "enum": CAPTURE_ACTIONS },
                    "mode": { "enum": ["photo", "document", "video"] },
                    "media_type": { "enum": ["image", "video", "all"] },
                    "since": { "type": "string" },
                    "until": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "asset_ids": { "type": "array", "maxItems": 50, "items": { "type": "string" } },
                    "output_path": { "type": "string" },
                    "max_duration_sec": { "type": "integer", "minimum": 1, "maximum": 600 },
                    "export_tier": { "enum": ["preview_only", "derived_or_selected", "explicit_original"] },
                    "justification": { "type": "string" },
                    "approval_scope": { "enum": ["once", "thread", "objective", "session"] }
                }
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, PermissionError> {
        let args = parse_capture_args(arguments)?;
        let default_reason = match args.action.as_str() {
            "camera_capture" => "在前台打开手机相机采集素材需要你的确认。",
            "photos_query" => "读取手机相册缩略图与元信息需要你的确认。",
            "photos_export" => "导出所选相册项目到沙盒工作区需要你的确认。",
            "audio_record" => "在前台开启手机麦克风录音需要你的确认。",
            _ => "访问手机采集能力需要你的确认。",
        };
        build_approval(
            &self.permissions,
            MOBILE_CAPTURE_TOOL,
            &args.action,
            args.output_path,
            args.approval_scope,
            args.justification.as_deref(),
            default_reason,
        )
    }

    async fn execute(&self, _arguments: &str) -> Result<String, PermissionError> {
        Err("mobile_capture requires an authorized Mobile Execution Sandbox node".into())
    }
}

pub(crate) struct MobileSensorsTool {
    permissions: Arc<PermissionBroker>,
}

impl MobileSensorsTool {
    pub(crate) fn new(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[async_trait::async_trait]
impl Tool for MobileSensorsTool {
    fn name(&self) -> &str {
        MOBILE_SENSORS_TOOL
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::ThreadTarget
    }

    fn retry_safety(&self) -> ExecutionRetrySafety {
        ExecutionRetrySafety::Idempotent
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: MOBILE_SENSORS_TOOL.into(),
            description: concat!(
                "Read authorized sensors, HealthKit/Health Connect summaries, and hardware telemetry on a Mobile Execution Sandbox. ",
                "Actions: location_read (one-shot coarse ~5km or precise GPS, never continuous background tracking), ",
                "health_query (read-only metrics aggregated on-device by daily/weekly/summary; bulk raw dumps forbidden), ",
                "motion_snapshot (step counter, relative altitude/pressure, heading), ",
                "device_telemetry (battery, charging, thermal state, storage, memory, hardware compute profile)."
            ).into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["action"],
                "properties": {
                    "action": { "enum": SENSORS_ACTIONS },
                    "precision": { "enum": ["coarse", "precise"] },
                    "metrics": { "type": "array", "items": { "enum": HEALTH_METRICS } },
                    "start_date": { "type": "string" },
                    "end_date": { "type": "string" },
                    "aggregate": { "enum": ["daily", "weekly", "summary"] },
                    "export_tier": { "enum": ["preview_only", "derived_or_selected", "explicit_original"] },
                    "justification": { "type": "string" },
                    "approval_scope": { "enum": ["once", "thread", "objective", "session"] }
                }
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, PermissionError> {
        let args = parse_sensors_args(arguments)?;
        match args.action.as_str() {
            "location_read" => build_approval(
                &self.permissions,
                MOBILE_SENSORS_TOOL,
                if args.precision == LocationPrecision::Precise {
                    "location_precise"
                } else {
                    "location_coarse"
                },
                None,
                args.approval_scope,
                args.justification.as_deref(),
                "读取手机当前位置信息需要你的确认。",
            ),
            "health_query" => build_approval(
                &self.permissions,
                MOBILE_SENSORS_TOOL,
                if args.export_tier == ExportTier::ExplicitOriginal {
                    "health_original"
                } else {
                    "health_summary"
                },
                None,
                args.approval_scope,
                args.justification.as_deref(),
                "读取手机端侧聚合健康数据摘要需要你的确认。",
            ),
            _ => Ok(None),
        }
    }

    async fn execute(&self, _arguments: &str) -> Result<String, PermissionError> {
        Err("mobile_sensors requires an authorized Mobile Execution Sandbox node".into())
    }
}

pub(crate) struct MobileSystemTool {
    permissions: Arc<PermissionBroker>,
}

impl MobileSystemTool {
    pub(crate) fn new(permissions: Arc<PermissionBroker>) -> Self {
        Self { permissions }
    }
}

#[async_trait::async_trait]
impl Tool for MobileSystemTool {
    fn name(&self) -> &str {
        MOBILE_SYSTEM_TOOL
    }

    fn execution_class(&self) -> ToolExecutionClass {
        ToolExecutionClass::PhysicalJob
    }

    fn execution_routing(&self) -> ToolExecutionRouting {
        ToolExecutionRouting::ThreadTarget
    }

    fn retry_safety_for_arguments(&self, arguments: &str) -> ExecutionRetrySafety {
        match parse_system_args(arguments).ok().map(|a| a.action) {
            Some(a)
                if matches!(
                    a.as_str(),
                    "calendar_read" | "reminders_read" | "contacts_search" | "clipboard_read"
                ) =>
            {
                ExecutionRetrySafety::Idempotent
            }
            _ => ExecutionRetrySafety::AtMostOnce,
        }
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: MOBILE_SYSTEM_TOOL.into(),
            description: concat!(
                "Personal productivity and allowlisted automation bridge on an authorized Mobile Execution Sandbox. ",
                "Actions: calendar_read, calendar_create, reminders_read, reminders_create, ",
                "contacts_search (non-empty query required, bulk export forbidden), ",
                "clipboard_read (foreground only), clipboard_write (foreground only), ",
                "notify_local, shortcut_run (only user-allowlisted Shortcuts/Intents)."
            ).into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["action"],
                "properties": {
                    "action": { "enum": SYSTEM_ACTIONS },
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "notes": { "type": "string" },
                    "query": { "type": "string" },
                    "start_at": { "type": "string" },
                    "end_at": { "type": "string" },
                    "due_at": { "type": "string" },
                    "max_results": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Use the bound for the selected action only.",
                        "anyOf": [
                            {"type":"integer","description":"contacts_search","maximum":MAX_CONTACTS_RESULTS},
                            {"type":"integer","description":"calendar_read","maximum":MAX_CALENDAR_RESULTS},
                            {"type":"integer","description":"reminders_read","maximum":MAX_REMINDERS_RESULTS}
                        ]
                    },
                    "shortcut_name": { "type": "string" },
                    "shortcut_input": { "type": "object" },
                    "justification": { "type": "string" },
                    "approval_scope": { "enum": ["once", "thread", "objective", "session"] }
                }
            }),
        }
    }

    fn approval_requirement(
        &self,
        arguments: &str,
    ) -> Result<Option<ApprovalRequirement>, PermissionError> {
        let args = parse_system_args(arguments)?;
        let default_reason = match args.action.as_str() {
            "calendar_create" => "在手机日历中创建日程需要你的确认。",
            "reminders_create" => "在手机提醒事项中创建待办需要你的确认。",
            "contacts_search" => "按关键词检索手机联系人需要你的确认。",
            "clipboard_read" => "读取手机剪贴板内容需要你的确认。",
            "clipboard_write" => "写入手机剪贴板需要你的确认。",
            "shortcut_run" => "运行白名单快捷指令需要你的确认。",
            _ => return Ok(None),
        };
        build_approval(
            &self.permissions,
            MOBILE_SYSTEM_TOOL,
            &args.action,
            args.shortcut_name.or(args.title),
            args.approval_scope,
            args.justification.as_deref(),
            default_reason,
        )
    }

    async fn execute(&self, _arguments: &str) -> Result<String, PermissionError> {
        Err("mobile_system requires an authorized Mobile Execution Sandbox node".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approval::DenyAllApprovalProvider;
    use crate::permission::{PermissionConfig, PermissionMode, PermissionProfile, ReviewerKind};

    fn test_broker() -> Arc<PermissionBroker> {
        let config = PermissionConfig {
            mode: PermissionMode::RequestApproval,
            reviewer: ReviewerKind::User,
            ..Default::default()
        };
        let profile = Arc::new(PermissionProfile::from_config(&config).unwrap());
        Arc::new(PermissionBroker::new(
            profile,
            Arc::new(DenyAllApprovalProvider::new("denied")),
        ))
    }

    #[test]
    fn validates_mobile_workspace_paths_strictly() {
        assert!(mobile_workspace_file("/workspace/photo.jpg"));
        assert!(mobile_workspace_file("/workspace/runs/job-1/out.png"));
        assert!(!mobile_workspace_file("/etc/passwd"));
        assert!(!mobile_workspace_file("/workspace/"));
        assert!(!mobile_workspace_file("/workspace/../secret"));
        assert!(!mobile_workspace_file("/workspace/a\\b"));
        assert!(!mobile_workspace_file("/workspace/a\0b"));
    }

    #[test]
    fn identifies_mobile_tools_and_targets() {
        assert!(is_mobile_sandbox_tool("mobile_compute"));
        assert!(is_mobile_sandbox_tool("mobile_capture"));
        assert!(is_mobile_sandbox_tool("mobile_sensors"));
        assert!(is_mobile_sandbox_tool("mobile_system"));
        assert!(!is_mobile_sandbox_tool("exec"));
        assert!(is_mobile_edge_target("mobile-ios-abc"));
        assert!(is_mobile_edge_target("mobile-android-xyz"));
        assert!(!is_mobile_edge_target("browser-edge-123"));
        assert!(!is_mobile_edge_target("target-default"));
    }

    #[test]
    fn compute_tool_bounds_and_export_approval() {
        let tool = MobileComputeTool::new(test_broker(), 6 * 1024 * 1024);
        assert_eq!(
            tool.max_model_input_attachment_bytes(),
            Some(6 * 1024 * 1024)
        );
        assert_eq!(tool.retry_safety(), ExecutionRetrySafety::Idempotent);

        let derived =
            r#"{"action":"vision_analyze","operation":"ocr","input_path":"/workspace/a.png"}"#;
        assert!(tool.approval_requirement(derived).unwrap().is_none());

        let original = r#"{"action":"image_process","operation":"info","input_path":"/workspace/a.png","export_tier":"explicit_original"}"#;
        assert!(tool.approval_requirement(original).unwrap().is_some());

        let traversal = r#"{"action":"image_process","input_path":"/workspace/../escape.png"}"#;
        assert!(tool.approval_requirement(traversal).is_err());

        let bad_action = r#"{"action":"shell_exec"}"#;
        assert!(tool.approval_requirement(bad_action).is_err());
    }

    #[test]
    fn capture_and_sensors_enforce_bounds_and_approvals() {
        let capture = MobileCaptureTool::new(test_broker(), 6 * 1024 * 1024);
        assert_eq!(
            capture.retry_safety_for_arguments(r#"{"action":"photos_query","limit":10}"#),
            ExecutionRetrySafety::Idempotent
        );
        assert_eq!(
            capture.retry_safety_for_arguments(r#"{"action":"camera_capture","mode":"photo"}"#),
            ExecutionRetrySafety::AtMostOnce
        );
        assert!(capture
            .approval_requirement(r#"{"action":"camera_capture","mode":"document"}"#)
            .unwrap()
            .is_some());
        assert!(capture
            .approval_requirement(r#"{"action":"photos_query","limit":51}"#)
            .is_err());
        assert!(capture
            .approval_requirement(r#"{"action":"audio_record","max_duration_sec":601}"#)
            .is_err());

        let sensors = MobileSensorsTool::new(test_broker());
        assert!(sensors
            .approval_requirement(r#"{"action":"device_telemetry"}"#)
            .unwrap()
            .is_none());
        assert!(sensors
            .approval_requirement(r#"{"action":"motion_snapshot"}"#)
            .unwrap()
            .is_none());
        assert!(sensors
            .approval_requirement(r#"{"action":"location_read","precision":"coarse"}"#)
            .unwrap()
            .is_some());
        assert!(sensors
            .approval_requirement(
                r#"{"action":"health_query","metrics":["sleep","hrv"],"aggregate":"weekly"}"#
            )
            .unwrap()
            .is_some());
        assert!(sensors
            .approval_requirement(r#"{"action":"health_query","metrics":["dna_sequence"]}"#)
            .is_err());
    }

    #[test]
    fn system_tool_forbids_bulk_contacts_and_guards_mutations() {
        let sys = MobileSystemTool::new(test_broker());
        let schema = sys.definition().parameters;
        let limits = &schema["properties"]["max_results"];
        assert!(limits.get("maximum").is_none());
        let bounds = limits["anyOf"].as_array().unwrap();
        for (action, max) in [
            ("contacts_search", MAX_CONTACTS_RESULTS),
            ("calendar_read", MAX_CALENDAR_RESULTS),
            ("reminders_read", MAX_REMINDERS_RESULTS),
        ] {
            assert!(bounds
                .iter()
                .any(|b| b["description"] == action && b["maximum"] == max));
            for (value, accepted) in [(max, true), (max + 1, false)] {
                let args = json!({"action":action, "query":"name", "max_results":value});
                assert_eq!(
                    sys.approval_requirement(&args.to_string()).is_ok(),
                    accepted
                );
            }
        }
        assert!(sys
            .approval_requirement(r#"{"action":"contacts_search"}"#)
            .is_err());
        assert!(sys
            .approval_requirement(
                r#"{"action":"contacts_search","query":"Alice","max_results":21}"#
            )
            .is_err());
        assert!(sys
            .approval_requirement(r#"{"action":"contacts_search","query":"Alice","max_results":5}"#)
            .unwrap()
            .is_some());
        assert!(sys
            .approval_requirement(r#"{"action":"calendar_read","max_results":20}"#)
            .unwrap()
            .is_none());
        assert!(sys
            .approval_requirement(r#"{"action":"calendar_create","title":"站会"}"#)
            .unwrap()
            .is_some());
        assert!(sys
            .approval_requirement(r#"{"action":"shortcut_run","shortcut_name":"开灯"}"#)
            .unwrap()
            .is_some());
        assert_eq!(
            sys.retry_safety_for_arguments(r#"{"action":"shortcut_run","shortcut_name":"开灯"}"#),
            ExecutionRetrySafety::AtMostOnce
        );
    }

    #[test]
    fn registry_excludes_mobile_tools_from_default_physical_names() {
        let registry = crate::tool::Registry::new();
        let broker = test_broker();
        registry.register(Arc::new(MobileComputeTool::new(
            broker.clone(),
            6 * 1024 * 1024,
        )));
        registry.register(Arc::new(MobileCaptureTool::new(
            broker.clone(),
            6 * 1024 * 1024,
        )));
        registry.register(Arc::new(MobileSensorsTool::new(broker.clone())));
        registry.register(Arc::new(MobileSystemTool::new(broker)));

        let names = registry.physical_tool_names();
        for tool in MOBILE_SANDBOX_TOOLS {
            assert!(
                !names.iter().any(|n| n == tool),
                "target-default physical_tool_names must exclude {tool}"
            );
        }
    }

    #[test]
    fn mobile_escalate_approval_payload_matches_runtime_contract() {
        let raw = json!({
            "expected_revision": 3,
            "claim_token": "claim-token-abc",
            "escalation": {
                "requirement": {
                    "action": {
                        "kind": "tool_operation",
                        "tool": "run_program",
                        "operation": "network",
                        "target": Value::Null
                    },
                    "requested": {
                        "network": true,
                        "read_roots": [],
                        "write_roots": [],
                        "secret_env": []
                    },
                    "justification": "手机代码沙盒请求联网访问外部接口，需要你的确认。",
                    "requested_scope": "once"
                },
                "edge_policy_digest": "mobile-sandbox-v1",
                "workspace_root": "/workspace",
                "escalated_at": "2026-12-20T15:00:00Z"
            }
        });
        let parsed: crate::sdk::EscalateEdgeCommandApproval = serde_json::from_value(raw)
            .expect("mobile escalation payload must match runtime schema");
        assert_eq!(parsed.expected_revision, 3);
        assert!(parsed.escalation.requirement.requested.network);
        assert_eq!(
            parsed.escalation.requirement.requested_scope,
            ApprovalScope::Once
        );
        assert_eq!(parsed.escalation.workspace_root, "/workspace");
    }
}
