//! Only the host-supplied invocation may attest a browser operation. The
//! model's task names the requested scope, never the approval decision.
use super::{Error, HostTool, Value, BROWSER_USE};
use crate::approval::{ApprovalAction, ApprovalScope, CapabilityDelta};
use crate::permission::{ApprovalRequirement, PermissionBroker};
use serde_json::json;

pub(crate) struct Access {
    pub(crate) action: ApprovalAction,
    pub(crate) why: String,
    pub(crate) scope: ApprovalScope,
    pub(crate) grant: Value,
}

fn browser(args: &Value) -> Option<&Value> {
    match args.get("action")?.as_str()? {
        "browser" => args.pointer("/browser"),
        "operations"
            if args.pointer("/operations/action")?.as_str()? == "invoke"
                && args.pointer("/operations/operationId")?.as_str()? == "browser.control" =>
        {
            args.pointer("/operations/parameters/browser")
        }
        _ => None,
    }
}
fn parse(args: &Value) -> Result<Option<Access>, Error> {
    let Some(input) = browser(args) else {
        return Ok(None);
    };
    // Foreground operations share one thread grant for the visible document.
    // Navigation and a Human stop rotate the epoch in Desktop. A page listing
    // or receipt lookup does not authorize driving a page.
    if let Some(action) = input.get("action") {
        if ["task", "requestId", "taskReceipt"]
            .iter()
            .any(|key| input.get(key).is_some())
            || !matches!(action["type"].as_str(), Some("snapshot" | "fill" | "click"))
        {
            return Err("expected a single foreground browser action".into());
        }
        let grant = json!({
            "mode":"current-page",
            "pageId":max_string(&input["pageId"], 36)?,
            "epoch":max_string(&input["epoch"], 36)?,
        });
        return Ok(Some(Access {
            action: ApprovalAction::ToolOperation {
                tool: BROWSER_USE.into(),
                operation: grant.to_string(),
                target: None,
            },
            why: "在这项任务中读取内置浏览器当前页面、点击或填写表单。网页变化或停止操作后失效。"
                .into(),
            scope: ApprovalScope::Thread,
            grant,
        }));
    }
    let Some(t) = input.get("task") else {
        return Ok(None);
    };
    // The embedded broker lists only pages belonging to this task. An old
    // epoch identifies one particular view and cannot scope a list request.
    match t.pointer("/command/type").and_then(Value::as_str) {
        Some("open" | "pages") => {
            if t.get("pageId").is_some() || t.get("epoch").is_some() {
                return Err("browser.task: omit both pageId and epoch for open or pages. After navigation, list pages without either field, then use the returned pageId and epoch for a new snapshot.".into());
            }
        }
        Some(_)
            if ["pageId", "epoch"]
                .iter()
                .any(|key| t[*key].as_str().is_none_or(str::is_empty)) =>
        {
            return Err("browser.task: use the current pageId and epoch. To recover them, send pages without pageId or epoch.".into());
        }
        _ => {}
    }
    access(t, None).map(Some)
}

/// Recover the exact proposal from the frozen tool call. Embedded tasks can
/// be nested; extension tasks carry a profile. Neither uses approval_scope.
/// This only parses the grant and never opens the upload or connects a driver.
pub(crate) fn approval_scope(request: &Value, action: &ApprovalAction) -> ApprovalScope {
    let recovered = match parse(request) {
        Ok(Some(embedded)) => Some(embedded),
        Ok(None) => crate::browser_use::parse(&request.to_string())
            .ok()
            .map(|(_, scope)| scope),
        Err(_) => None,
    };
    recovered
        .filter(|access| &access.action == action)
        .map_or(ApprovalScope::Once, |access| access.scope)
}

pub(crate) fn access(t: &Value, driver: Option<&Value>) -> Result<Access, Error> {
    let field = |name: &str| max_string(&t[name], 512);
    let site = field("site")?;
    let origin = url::Url::parse(site)?;
    if !matches!(origin.scheme(), "http" | "https") || origin.origin().ascii_serialization() != site
    {
        return Err("browser task needs an exact web origin without a path or login".into());
    }
    let purpose = field("purpose")?;
    let mode = field("mode")?;
    let account = t.get("account").map(|v| max_string(v, 160)).transpose()?;
    let cmd = &t["command"];
    let op = max_string(&cmd["type"], 32)?;
    let mut scope = match t.get("approvalScope") {
        None => ApprovalScope::Thread,
        Some(s) => serde_json::from_value(s.clone())?,
    };
    let mut grant = json!({"site":site,"mode":mode,"purpose":purpose,"account":account});
    let effect = match mode {
        "browse" => "read a signed-in site and navigate",
        "interact" => "navigate, click and fill forms; site scripts may auto-save",
        "download" => "download to this task's local file area",
        "upload" => {
            let file = max_string(&cmd["file"], if driver.is_some() { 4096 } else { 128 })?;
            grant["file"] = json!(file);
            if driver.is_some() && file.starts_with("browser:") {
                let path = file
                    .strip_prefix("browser:/workspace/")
                    .ok_or("expected browser:/workspace/ path")?;
                if path.contains('\\')
                    || path.split('/').any(|p| matches!(p, "" | "." | ".."))
                    || path
                        .split('/')
                        .next()
                        .is_some_and(|p| p.eq_ignore_ascii_case(".morphz-programs"))
                {
                    return Err("invalid browser workspace file".into());
                }
                let version = max_string(&cmd["version"], 71)?;
                let sha = version.strip_prefix("sha256:").unwrap_or(version);
                if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err("expected SHA-256 file version".into());
                }
                scope = ApprovalScope::Once;
                grant["version"] = json!(sha.to_ascii_lowercase());
                grant["snapshotId"] = json!(max_string(&cmd["snapshotId"], 128)?);
                grant["ref"] = json!(max_string(&cmd["ref"], 64)?);
                grant["pageId"] = json!(max_string(&t["pageId"], 128)?);
            } else if driver.is_some() && crate::browser_use::is_host_absolute_path(file) {
                scope = ApprovalScope::Once;
                if let Some(value) = cmd.get("version") {
                    let version = max_string(value, 71)?;
                    let sha = version.strip_prefix("sha256:").unwrap_or(version);
                    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err("expected SHA-256 file version".into());
                    }
                    grant["version"] = json!(sha.to_ascii_lowercase());
                }
            }
            "send this specific file to the site"
        }
        "submit" | "publish" => {
            // Approval of one visible form must not authorize another
            // external commitment, even with the same task description.
            scope = ApprovalScope::Once;
            grant["snapshotId"] = json!(max_string(&cmd["snapshotId"], 128)?);
            grant["ref"] = json!(max_string(&cmd["ref"], 64)?);
            "submit or publish this specific selection on the site"
        }
        _ => return Err("invalid browser task mode".into()),
    };
    let driver_label = driver.map(|d| format!(" · {d}")).unwrap_or_default();
    let mut why = format!("Browser{driver_label} · {site} · {op} · {effect} · {purpose}");
    if mode == "upload" {
        why.push_str(&format!(" · {}", grant["file"]));
        if let Some(version) = grant["version"].as_str() {
            why.push_str(&format!(" · SHA-256 {version}"));
        }
    }
    let operation = match driver {
        Some(d) => json!({"extension":d,"grant":grant}).to_string(),
        None => grant.to_string(),
    };
    Ok(Access {
        action: ApprovalAction::ToolOperation {
            tool: BROWSER_USE.into(),
            operation,
            target: None,
        },
        why,
        scope,
        grant,
    })
}

fn max_string(v: &Value, n: usize) -> Result<&str, Error> {
    v.as_str()
        .filter(|s| {
            !s.trim().is_empty() && s.chars().count() <= n && !s.chars().any(char::is_control)
        })
        .ok_or_else(|| "invalid browser approval scope".into())
}
fn broker(tool: &HostTool) -> Result<&PermissionBroker, Error> {
    tool.permissions
        .as_deref()
        .ok_or_else(|| "browser task requires the Runtime approval broker".into())
}
pub(super) fn requirement(
    tool: &HostTool,
    args: &Value,
) -> Result<Option<ApprovalRequirement>, Error> {
    let Some(access) = parse(args)? else {
        return Ok(None);
    };
    let mut need = broker(tool)?.approval_requirement_for_delta(
        access.action,
        CapabilityDelta::default(),
        access.why,
    )?;
    if let Some(need) = &mut need {
        need.requested_scope = access.scope
    }
    Ok(need)
}
pub(super) async fn authorize(tool: &HostTool, args: &Value) -> Result<Option<Value>, Error> {
    let Some(access) = parse(args)? else {
        return Ok(None);
    };
    broker(tool)?
        .authorize_delta(
            access.action,
            CapabilityDelta::default(),
            access.why,
            crate::tool::current_approval_context(),
        )
        .await?;
    Ok(Some(access.grant))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request() -> Value {
        json!({"action":"browser","browser":{"task":{"site":"https://shop.test","mode":"interact","purpose":"Filter reports","command":{"type":"open","url":"https://shop.test/reports"}}}})
    }
    #[test]
    fn foreground_page_uses_the_permission_profile_and_one_document_grant() {
        use crate::approval::DenyAllApprovalProvider;
        use crate::permission::{PermissionConfig, PermissionMode, PermissionProfile};
        use std::sync::Arc;
        let mut args = json!({"action":"browser","browser":{"pageId":"page","epoch":"v1","action":{"type":"snapshot"}}});
        let a = parse(&args).unwrap().unwrap();
        assert_eq!(
            a.grant,
            json!({"mode":"current-page","pageId":"page","epoch":"v1"})
        );
        for op in ["fill", "click"] {
            args["browser"]["action"] = json!({"type":op,"ref":"e1","snapshotId":"snapshot"});
            let catalog = json!({"action":"operations","operations":{"action":"invoke","operationId":"browser.control","parameters":{"browser":args["browser"]}}});
            assert_eq!(a.action, parse(&catalog).unwrap().unwrap().action);
            assert_eq!(a.action.scope_for_request(&catalog), ApprovalScope::Thread);
        }
        for key in ["pageId", "epoch"] {
            let mut next = args.clone();
            next["browser"][key] = json!("changed");
            assert_ne!(a.action, parse(&next).unwrap().unwrap().action);
            next["browser"][key] = Value::Null;
            assert!(parse(&next).is_err());
        }
        args["browser"]["task"] = json!({});
        assert!(parse(&args).is_err());
        assert!(
            parse(&json!({"action":"browser","browser":{"requestId":"r"}}))
                .unwrap()
                .is_none()
        );
        let root = tempfile::tempdir().unwrap();
        for mode in [
            PermissionMode::FullAccess,
            PermissionMode::AutoReview,
            PermissionMode::RequestApproval,
        ] {
            let profile = PermissionProfile::from_config(&PermissionConfig {
                mode,
                workspace_root: root.path().to_string_lossy().into_owned(),
                ..PermissionConfig::default()
            })
            .unwrap();
            let check = |profile| {
                PermissionBroker::new(
                    Arc::new(profile),
                    Arc::new(DenyAllApprovalProvider::new("unexpected prompt")),
                )
                .approval_requirement_for_delta(
                    a.action.clone(),
                    CapabilityDelta::default(),
                    a.why.clone(),
                )
            };
            assert_eq!(
                check(profile.clone()).unwrap().is_none(),
                mode == PermissionMode::FullAccess
            );
            assert!(check(profile.confine_to_workspace()).is_err());
        }
    }

    #[test]
    fn catalog_and_direct_have_identical_boundaries() {
        let args = request();
        let a = parse(&args).unwrap().unwrap();
        let catalog = json!({"action":"operations","operations":{"action":"invoke","operationId":"browser.control","parameters":{"browser":args["browser"]}}});
        assert_eq!(a.action, parse(&catalog).unwrap().unwrap().action);
        assert!(parse(&json!({"action":"browser","browser":{}}))
            .unwrap()
            .is_none());
        for (field, value) in [
            ("site", "https://other.test"),
            ("account", "New"),
            ("mode", "browse"),
            ("purpose", "different"),
        ] {
            let mut other = args.clone();
            other["browser"]["task"][field] = json!(value);
            assert_ne!(a.action, parse(&other).unwrap().unwrap().action);
        }
        for field in [
            "https://u@shop.test",
            "https://shop.test/x",
            "file:///x",
            "javascript:void(0)",
        ] {
            let mut other = args.clone();
            other["browser"]["task"]["site"] = json!(field);
            assert!(parse(&other).is_err());
        }
    }
    #[test]
    fn page_listing_cannot_reuse_a_navigation_epoch() {
        let mut a = request();
        for kind in ["open", "pages", "snapshot"] {
            a["browser"]["task"]["command"]["type"] = json!(kind);
            for with_id in [false, true] {
                for with_epoch in [false, true] {
                    let mut params = a["browser"].clone();
                    if with_id {
                        params["task"]["pageId"] = json!("p");
                    }
                    if with_epoch {
                        params["task"]["epoch"] = json!("v");
                    }
                    let expected = if kind == "snapshot" {
                        with_id && with_epoch
                    } else {
                        !with_id && !with_epoch
                    };
                    for request in [
                        json!({"action":"browser","browser":params}),
                        json!({"action":"operations","operations":{"action":"invoke","operationId":"browser.control","parameters":{"browser":params}}}),
                    ] {
                        let result = parse(&request);
                        if expected {
                            assert!(matches!(result, Ok(Some(_))));
                        } else {
                            let message = result.err().unwrap().to_string();
                            assert!(message.contains("pageId") && message.contains("epoch"));
                        }
                    }
                }
            }
        }
    }
    #[test]
    fn upload_and_commit_are_bound_to_concrete_objects() {
        let mut a = request();
        let t = &mut a["browser"]["task"];
        t["pageId"] = json!("page");
        t["epoch"] = json!("version");
        t["mode"] = json!("upload");
        t["command"] = json!({"type":"upload","file":"A"});
        let old = parse(&a).unwrap().unwrap();
        a["browser"]["task"]["command"]["file"] = json!("B");
        assert_ne!(old.action, parse(&a).unwrap().unwrap().action);
        a["browser"]["task"]["mode"] = json!("publish");
        assert!(parse(&a).is_err());
        a["browser"]["task"]["command"] = json!({"type":"click","ref":"e0","snapshotId":"exact"});
        a["browser"]["task"]["approvalScope"] = json!("session");
        let publish = parse(&a).unwrap().unwrap();
        assert_eq!(publish.scope, ApprovalScope::Once);
        assert_eq!(publish.action.scope_for_request(&a), ApprovalScope::Once);
        let nested = json!({"action":"operations","operations":{"action":"invoke","operationId":"browser.control","parameters":{"browser":a["browser"]}}});
        assert_eq!(
            publish.action.scope_for_request(&nested),
            ApprovalScope::Once
        );
        let mut ordinary = request();
        ordinary["browser"]["task"]["approvalScope"] = json!("session");
        let action = parse(&ordinary).unwrap().unwrap().action;
        assert_eq!(action.scope_for_request(&ordinary), ApprovalScope::Session);
        assert_eq!(
            publish.action.scope_for_request(&ordinary),
            ApprovalScope::Once
        );
    }
}
