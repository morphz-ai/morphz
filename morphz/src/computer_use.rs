//! Window-scoped computer operations. Agent actions are ordinary physical Jobs.
//! Control and preview state is ephemeral, never model-supplied or a Job replay.
use crate::approval::{ApprovalAction, ApprovalScope, CapabilityDelta};
use crate::llm::{ModelAttachment, ToolDefinition};
use crate::memory::{EdgeCommandRecord, ExecutionJobRecord};
use crate::permission::{ApprovalRequirement, PermissionBroker, PermissionError};
use crate::tool::{Tool, ToolExecutionResult, CURRENT_EXECUTION_JOB};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

mod control;
#[cfg(target_os = "macos")]
mod helper;
mod input;
use input::Input;
mod native;
mod ownership;
pub(crate) mod relay;
#[cfg(target_os = "macos")]
mod stream;
pub(crate) use control::{Computer, Control};
pub(crate) use native::installed;
#[cfg(test)]
mod tests;

// Also used by bounded job headers. Only recognized action names may be projected.
pub(crate) const ACTIONS: &[&str] = &[
    "status",
    "windows",
    "displays",
    "launch",
    "observe",
    "press",
    "show_menu",
    "set_value",
    "read_text",
    "replace_text",
    "set_scroll",
    "click",
    "double_click",
    "right_click",
    "long_press",
    "hover",
    "drag",
    "scroll",
    "horizontal_scroll",
    "type",
    "key",
    "shortcut",
    "focus",
    "move_window",
    "resize_window",
    "minimize",
    "zoom",
    "menu_pick",
    "menu_item",
    "clipboard_read",
    "clipboard_write",
    "release",
];

pub(crate) const TOOL: &str = "computer_use";
type Result<T> = std::result::Result<T, PermissionError>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Owner {
    principal: String,
    agent: String,
    context: String,
    session: String,
    thread: String,
    pub(crate) target: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Work {
    pub(crate) job: String,
    pub(crate) owner: Owner,
}

tokio::task_local! {
    static EDGE_WORK: Work;
    // Preflight runs before a Job exists. This key can only select the
    // human-readable name from observations made by the same owner.
    static APPROVAL_OWNER: Owner;
}

pub(crate) fn describe_local_approval<T>(
    thread: &crate::memory::ThreadRecord,
    target: &str,
    f: impl FnOnce() -> T,
) -> T {
    let Some(principal) = thread.initiating_principal_id.clone() else {
        return f();
    };
    APPROVAL_OWNER.sync_scope(
        Owner {
            principal,
            agent: thread.agent_id.clone(),
            context: thread.context_id.clone(),
            session: thread.session_id.clone(),
            thread: thread.id.clone(),
            target: target.to_owned(),
        },
        f,
    )
}

pub(crate) fn describe_edge_approval<T>(command: &EdgeCommandRecord, f: impl FnOnce() -> T) -> T {
    match edge_work(command) {
        Ok(work) => APPROVAL_OWNER.sync_scope(work.owner, f),
        Err(_) => f(),
    }
}

impl Work {
    pub(crate) fn from_job(job: &ExecutionJobRecord) -> Result<Self> {
        if !matches!(
            job.tool_name.as_str(),
            TOOL | crate::host_tools::BROWSER_USE
        ) || job.cancel_requested_at.is_some()
        {
            return Err("not an active computer operation".into());
        }
        Ok(Self {
            job: job.id.clone(),
            owner: Owner {
                principal: job
                    .initiating_principal_id
                    .clone()
                    .ok_or("missing principal")?,
                agent: job.agent_id.clone(),
                context: job.context_id.clone(),
                session: job.session_id.clone(),
                thread: job.thread_id.clone(),
                target: job.target_id.clone(),
            },
        })
    }

    pub(crate) fn current() -> Result<Self> {
        if let Ok(work) = EDGE_WORK.try_with(Clone::clone) {
            return Ok(work);
        }
        let job = CURRENT_EXECUTION_JOB
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .ok_or("computer_use requires a physical execution job")?;
        Ok(Self {
            job: job.parent_job_id,
            owner: Owner {
                principal: job.initiating_principal_id.ok_or("missing principal")?,
                agent: job.agent_id,
                context: job.context_id,
                session: job.session_id,
                thread: job.thread_id,
                target: job.target_id,
            },
        })
    }
}

fn edge_work(command: &EdgeCommandRecord) -> Result<Work> {
    let scope = crate::execution_target::edge_execution_scope_from_route(&command.route)?;
    Ok(Work {
        job: command.job_id.clone(),
        owner: Owner {
            principal: scope.principal_id,
            agent: scope.agent_id,
            context: scope.context_id,
            session: scope.session_id,
            thread: scope.thread_id,
            target: command.target_id.clone(),
        },
    })
}

pub(crate) async fn execute_edge(tool: &dyn Tool, command: &EdgeCommandRecord) -> Result<String> {
    EDGE_WORK
        .scope(edge_work(command)?, tool.execute(&command.arguments))
        .await
}

fn digits(s: &str, delimiter: char, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.split(delimiter).count() <= max
        && s.split(delimiter).all(|n| {
            !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()) && n.parse::<u64>().is_ok()
        })
}
pub(crate) fn window_key(s: &str) -> bool {
    digits(s, '-', 4) && s.split('-').count() == 4 && !s.starts_with('0')
}

// The caller only supplies a job ID. Derive the resource from its frozen
// request; never allow a supplied window to select the other driver.
pub(crate) fn surface(tool: &str, request: &Value) -> Option<String> {
    match tool {
        TOOL if request["action"] == "observe" => request["window"]
            .as_str()
            .filter(|s| window_key(s))
            .map(str::to_owned),
        crate::host_tools::BROWSER_USE
            if request["command"]["type"] == "snapshot"
                && request.get("frame").is_none()
                && request["command"].get("cursor").is_none() =>
        {
            let id = request["pageId"].as_str()?;
            crate::browser_use::page_id(id).then(|| format!("tab:{id}"))
        }
        _ => None,
    }
}

pub(crate) fn viewer_capability(window: &str) -> &'static str {
    if window.starts_with("tab:") {
        crate::host_tools::BROWSER_USE
    } else {
        TOOL
    }
}

#[derive(Debug, Deserialize)]
struct Args {
    action: String,
    #[serde(default)]
    access: Option<String>,
    #[serde(default)]
    window: Option<String>,
    #[serde(default)]
    frame: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    after: Option<String>,
    #[serde(default)]
    bundle_id: Option<String>,
    #[serde(flatten)]
    fields: serde_json::Map<String, Value>,
    #[serde(default)]
    justification: String,
    #[serde(default)]
    approval_scope: ApprovalScope,
}

enum Action {
    Status,
    Launch(String),
    Displays,
    Windows(Option<String>),
    Observe(String, Option<String>),
    Input(String, String, Input),
    Release(String),
}

impl Args {
    fn parse(arguments: &str) -> Result<(Self, Action)> {
        if arguments.len() > 80_000 {
            return Err("computer request too large".into());
        }
        let a: Self = serde_json::from_str(arguments)?;
        if a.justification.len() > 1024
            || a.window.as_deref().is_some_and(|s| !window_key(s))
            || a.after.as_deref().is_some_and(|s| !window_key(s))
            || a.cursor.as_deref().is_some_and(|s| {
                !digits(s, '.', 24)
                    && !s
                        .strip_prefix("menu.")
                        .is_some_and(|n| digits(n, '.', 1) && n.parse::<u32>().is_ok())
            })
        {
            return Err("invalid window, cursor or justification".into());
        }
        let window = || {
            a.window.clone().ok_or(match a.action.as_str() {
                "release" => "release requires the original window ID without a frame",
                _ => "window required",
            })
        };
        if a.access.as_deref().is_some_and(|access| {
            a.action != "observe" || a.cursor.is_some() || access != "control"
        }) || (a.action != "windows" && a.after.is_some())
            || (a.action != "observe" && a.cursor.is_some())
            || (a.action != "launch" && a.bundle_id.is_some())
            || (matches!(
                a.action.as_str(),
                "status" | "windows" | "observe" | "release" | "launch" | "displays"
            ) && (a.frame.is_some() || !a.fields.is_empty()))
        {
            return Err("unexpected computer action fields".into());
        }
        let act = match a.action.as_str() {
            "status" if a.window.is_none() => Action::Status,
            "displays" if a.window.is_none() => Action::Displays,
            "launch" if a.window.is_none() => {
                let id = a.bundle_id.as_deref().ok_or("bundle_id required")?;
                if id.len() > 255
                    || !id.contains('.')
                    || !id.split('.').all(|part| {
                        !part.is_empty()
                            && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                    })
                {
                    return Err("expected an installed macOS bundle identifier".into());
                }
                Action::Launch(id.to_owned())
            }
            "windows" if a.window.is_none() => Action::Windows(a.after.clone()),
            "observe" => Action::Observe(window()?, a.cursor.clone()),
            "release" => Action::Release(window()?),
            _ => {
                let mut fields = a.fields.clone();
                fields.insert("action".into(), json!(a.action));
                let input: Input = serde_json::from_value(Value::Object(fields))?;
                input.validate()?;
                let frame = a
                    .frame
                    .clone()
                    .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                    .ok_or("use frame from the most recent observe")?;
                Action::Input(window()?, frame, input)
            }
        };
        Ok((a, act))
    }

    fn approval(&self, action: &Action) -> Option<(ApprovalAction, String)> {
        let operation = match action {
            Action::Status | Action::Release(_) => return None,
            Action::Windows(_) => "list_windows".to_string(),
            Action::Launch(id) => format!("launch:{id}"),
            Action::Displays => "displays".to_string(),
            Action::Observe(win, _) if self.access.is_some() => format!("observe_control:{win}"),
            Action::Observe(win, _) => format!("observe:{win}"),
            Action::Input(win, _, Input::Shortcut { key, modifiers }) => {
                let mut names = modifiers
                    .iter()
                    .map(|m| format!("{m:?}"))
                    .collect::<Vec<_>>();
                names.sort();
                format!("shortcut:{win}:{}+{key}", names.join("+"))
            }
            Action::Input(win, _, Input::Key { key }) => format!("key:{win}:{key}"),
            Action::Input(win, _, Input::MenuPick { menu_path }) => {
                format!("menu_pick:{win}:{}", json!(menu_path))
            }
            Action::Input(win, _, _) => format!("{}:{win}", self.action),
        };
        let label = match self.action.as_str() {
            "windows" => "查看可用窗口",
            "displays" => "查看显示器布局",
            "launch" => "打开应用",
            "observe" if self.access.is_some() => "查看窗口并请求操作应用",
            "observe" => "查看窗口",
            "press" => "按下控件",
            "show_menu" => "显示菜单",
            "set_value" => "修改控件内容",
            "read_text" => "读取文字",
            "replace_text" => "替换文字",
            "set_scroll" | "scroll" | "horizontal_scroll" => "滚动页面",
            "click" => "点击",
            "double_click" => "双击",
            "right_click" => "右键点击",
            "long_press" => "长按",
            "hover" => "悬停",
            "drag" => "拖动",
            "type" => "输入文字",
            "key" => "按键",
            "shortcut" => "使用快捷键",
            "focus" => "将窗口切到前台",
            "move_window" => "移动窗口",
            "resize_window" => "调整窗口大小",
            "minimize" => "最小化窗口",
            "zoom" => "缩放窗口",
            "menu_pick" | "menu_item" => "选择菜单项",
            "clipboard_read" => "读取剪贴板",
            "clipboard_write" => "写入剪贴板",
            _ => "操作电脑",
        };
        let mut why = label.to_string();
        let mut reason = self.justification.trim().to_string();
        if let Some(window) = &self.window {
            reason = reason.replace(window, "当前窗口");
        }
        if !reason.is_empty() {
            why.push_str(" — ");
            why.push_str(&reason);
        }
        Some((
            ApprovalAction::ToolOperation {
                tool: TOOL.into(),
                operation,
                target: None,
            },
            why,
        ))
    }
}

pub(crate) struct ComputerTool {
    pub(crate) manager: Arc<Computer>,
    pub(crate) permissions: Arc<PermissionBroker>,
}

#[async_trait::async_trait]
impl Tool for ComputerTool {
    fn name(&self) -> &str {
        TOOL
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name:TOOL.into(),
            description:concat!(
                "Use a Mac execution node. status checks permissions. windows lists visible windows (after to continue); displays lists display bounds. ",
                "launch an installed app by bundle_id without forcing focus. observe(window, cursor?) returns an image and controls. ",
                "For explicitly delegated multi-step interaction, use access=control on the first observe of the application, with a clear justification. It can offer one task-scoped approval for navigation across this app's windows. Omit access for read-only observation, paging or later frames. Never include window IDs in justification. ",
                "Prefer background operations by element path: press, show_menu, set_scroll (position 0..1), set_value (whole field). Avoid focusing or using the clipboard. ",
                "For text editors read_text(element,offset=0,limit=2048) returns a live range in UTF-16 units. Only read what you need. Use next on the same frame. replace_text(element,offset,old_text,text) replaces an exact nonempty range without typing. Recheck any changed text. ",
                "focus only on explicit need. If foreground_required prevented delivery after approval, observe the intended window and check for user control. If still authorized, focus it, observe again and re-evaluate the action on the new frame. Never replay stale input. move_window (left,top), resize_window (width,height) use global points. ",
                "Foreground pointer x,y and drag end_x,end_y are window fractions in [0,1). Scroll delta in pixels. After right_click observe again; use menu_item with the observed index for visible menus (menu_next resumes via observe cursor menu.N), or menu_pick by exact application menu_path titles. ",
                "type up to 256 UTF-16 units. shortcut takes a physical key (lowercase US layout, f1-f12 or navigation) and modifiers. ",
                "cut/copy/paste use the node clipboard. clipboard_read returns plain text; continue with next offset and revision. clipboard_write replaces its contents. Only use clipboard when needed. ",
                "Each window input needs window and a fresh observe frame. Verify results by observing. Never retry uncertain input, bypass denial or act during takeover. Finish with release(window) using the original window ID without frame or element."
            ).into(),
            parameters:json!({"type":"object","additionalProperties":false,"required":["action"],"properties":{
                "action":{"type":"string","enum":ACTIONS},
                "access":{"type":"string","enum":["control"],"description":"Only on the initial observe when the user asked to operate the application."},
                "window":{"type":"string","description":"Required for observe, release and all window inputs. Keep the same window ID across handback."},"frame":{"type":"string"},"element":{"type":"string"},
                "after":{"type":"string"},"cursor":{"type":"string"},"text":{"type":"string"},
                "bundle_id":{"type":"string"},
                "key":{"type":"string","description":format!("For key: {}. For shortcut use a single physical key.",input::KEYS.join(", "))},
                "modifiers":{"type":"array","items":{"type":"string","enum":["command","option","control","shift"]}},
                "x":{"type":"number"},"y":{"type":"number"},"delta":{"type":"integer"},
                "end_x":{"type":"number"},"end_y":{"type":"number"},
                "left":{"type":"integer"},"top":{"type":"integer"},"width":{"type":"integer"},"height":{"type":"integer"},
                "menu_path":{"type":"array","items":{"type":"string"}},"index":{"type":"integer"},
                "offset":{"type":"integer"},"revision":{"type":"integer"},
                "limit":{"type":"integer","minimum":2,"maximum":2048},"old_text":{"type":"string"},
                "position":{"type":"number","minimum":0,"maximum":1},
                "justification":{"type":"string"},"approval_scope":{"type":"string","enum":["once","thread","objective","session"]}
            }}),
        }
    }

    fn max_model_input_attachment_bytes(&self) -> Option<usize> {
        Some(2 * 1024 * 1024)
    }

    fn approval_requirement(&self, arguments: &str) -> Result<Option<ApprovalRequirement>> {
        let (args, act) = Args::parse(arguments)?;
        let Some((action, mut why)) = args.approval(&act) else {
            return Ok(None);
        };
        if let Some(name) = args
            .window
            .as_deref()
            .and_then(|window| self.manager.known_app(window))
        {
            let end = why.find(" — ").unwrap_or(why.len());
            why.insert_str(end, &format!(" · {name}"));
        }
        let scope = action.bounded_scope(args.approval_scope);
        let mut need = self.permissions.approval_requirement_for_delta(
            action,
            CapabilityDelta::default(),
            why,
        )?;
        if let Some(requirement) = &mut need {
            requirement.requested_scope = scope;
        }
        Ok(need)
    }
    async fn execute(&self, arguments: &str) -> Result<String> {
        Ok(self.execute_result(arguments).await?.encode_transport()?)
    }
    async fn execute_result(&self, arguments: &str) -> Result<Box<ToolExecutionResult>> {
        let (args, act) = Args::parse(arguments)?;
        let work = Work::current()?;
        if let Some((action, why)) = args.approval(&act) {
            self.permissions
                .authorize_delta(
                    action,
                    CapabilityDelta::default(),
                    why,
                    crate::tool::current_approval_context(),
                )
                .await?;
        }
        self.manager.wait_for_handback(&work, &act).await?;
        let mut info = self.manager.agent(work, act).await?;
        let mut attachments = vec![];
        if let Some(image) = info.as_object_mut().and_then(|o| o.remove("jpeg")) {
            attachments.push(ModelAttachment {
                name: "window.jpg".into(),
                media_type: "image/jpeg".into(),
                data_base64: image.as_str().ok_or("invalid screenshot")?.to_owned(),
            });
        }
        Ok(ToolExecutionResult::with_attachments(
            info.to_string(),
            attachments,
        ))
    }
}
