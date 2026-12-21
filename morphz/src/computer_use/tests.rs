use super::*;
use crate::approval::DenyAllApprovalProvider;
use crate::permission::{PermissionConfig, PermissionMode, PermissionProfile};

mod preview;

const WINDOW: &str = "811-41-678-8";

#[tokio::test]
async fn computer_use_explicit_control_has_an_app_label_and_respects_request_policy() {
    use crate::permission::CURRENT_REQUEST_PERMISSION_MODE;
    let mut computer = tool(PermissionMode::RequestApproval);
    computer.manager = Arc::new(Computer::testing(|input| {
        assert_eq!(input["action"], "windows");
        Ok(json!({"windows":[{"app":"预览","window":WINDOW}]}))
    }));
    let work = owner();
    computer
        .manager
        .agent(work.clone(), Action::Windows(None))
        .await
        .unwrap();
    let request = json!({
        "action":"observe", "access":"control", "window":WINDOW,
        "justification":format!("检查 {WINDOW} 的第二页"), "approval_scope":"session"
    })
    .to_string();
    let check = || computer.approval_requirement(&request).unwrap();
    let need = APPROVAL_OWNER
        .sync_scope(work.owner.clone(), check)
        .unwrap();
    assert_eq!(need.requested_scope, ApprovalScope::Thread);
    assert!(need.justification.contains("预览"));
    assert!(!need.justification.contains(WINDOW));
    assert!(need.justification.contains("第二页"));
    assert_eq!(
        need.action.offered_capabilities(&need.requested),
        ["computer_use:app_interaction:41-678-8"]
    );
    let mut another = work.owner.clone();
    another.thread.push_str("-other");
    assert!(!APPROVAL_OWNER
        .sync_scope(another, check)
        .unwrap()
        .justification
        .contains("预览"));
    CURRENT_REQUEST_PERMISSION_MODE.sync_scope(
        (work.owner.session.clone(), Some(PermissionMode::FullAccess)),
        || {
            assert!(check().is_none());
            for args in [
                json!({"action":"windows"}),
                json!({"action":"focus","window":WINDOW,"frame":"a".repeat(32)}),
                json!({"action":"click","window":WINDOW,"frame":"b".repeat(32),"x":0.3,"y":0.3}),
                json!({"action":"type","window":WINDOW,"frame":"c".repeat(32),"text":"hello world"}),
                json!({"action":"shortcut","window":WINDOW,"frame":"d".repeat(32),"key":"c","modifiers":["command"]}),
            ] {
                assert!(computer
                    .approval_requirement(&args.to_string())
                    .unwrap()
                    .is_none());
            }
        },
    );
    assert!(check().is_some());
    for invalid in [
        json!({"action":"observe","access":"always","window":WINDOW}),
        json!({"action":"observe","access":"control","window":WINDOW,"cursor":"1"}),
        json!({"action":"windows","access":"control"}),
    ] {
        assert!(Args::parse(&invalid.to_string()).is_err());
    }
}

#[test]
fn release_targets_the_observed_window_without_an_input_frame() {
    let definition = tool(PermissionMode::RequestApproval).definition();
    assert!(definition.description.contains("release(window)"));
    let mut command = json!({"action":"release"});
    let Err(error) = Args::parse(&command.to_string()) else {
        panic!("release without a window could release another task");
    };
    assert!(error.to_string().contains("original window ID"));
    command["window"] = json!(WINDOW);
    let (_, action) = Args::parse(&command.to_string()).unwrap();
    assert!(matches!(action, Action::Release(id) if id == WINDOW));
    command["frame"] = json!("stale");
    assert!(Args::parse(&command.to_string()).is_err());
}

#[test]
fn operator_surface_is_derived_only_from_the_observed_driver() {
    let tab = "fcd217d2-0dcf-4109-b914-4065dbcef2bc";
    let page = json!({"command":{"type":"snapshot"},"pageId":tab});
    let name = crate::host_tools::BROWSER_USE;
    assert_eq!(surface(name, &page), Some(format!("tab:{tab}")));
    assert_eq!(surface(TOOL, &page), None);
    assert_eq!(
        surface(TOOL, &json!({"action":"observe","window":WINDOW})),
        Some(WINDOW.into())
    );
    assert_eq!(
        surface(
            TOOL,
            &json!({"action":"observe","window":format!("tab:{tab}")})
        ),
        None
    );
    for invalid in [
        json!({"pageId":WINDOW}),
        json!({"pageId":format!("tab:{tab}")}),
        json!({"command":{"type":"click"}}),
        json!({"command":{"type":"snapshot","cursor":"later"}}),
        json!({"frame":"other"}),
    ] {
        let mut v = page.clone();
        v.as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        assert_eq!(surface(name, &v), None);
    }
}

pub(super) fn owner() -> Work {
    Work {
        job: "job".into(),
        owner: Owner {
            agent: "agent".into(),
            session: "session".into(),
            thread: "thread".into(),
            target: "target".into(),
            principal: "principal".into(),
            context: "context".into(),
        },
    }
}
fn fixture(args: Value) -> Result<Value> {
    match args["action"].as_str().unwrap() {
        "control_status" => Ok(json!({})),
        "observe" | "preview" => Ok(
            json!({"local_revision":"private-on-Mac","source":{"window":args["window"]},"jpeg":"YWJj","elements":[{"element":"0.1","role":"AXTextArea"}]}),
        ),
        "set_value" | "type" => {
            assert_eq!(args["window"], args["expected"]["window"]);
            Ok(json!({"delivered":true}))
        }
        _ => panic!("unexpected native input"),
    }
}

fn tool(mode: PermissionMode) -> ComputerTool {
    let config = PermissionConfig {
        mode,
        ..Default::default()
    };
    let profile = Arc::new(PermissionProfile::from_config(&config).unwrap());
    let broker = PermissionBroker::new(profile, Arc::new(DenyAllApprovalProvider::new("denied")));
    ComputerTool {
        manager: Arc::new(Computer::testing(fixture)),
        permissions: Arc::new(broker),
    }
}
fn observe() -> Action {
    Action::Observe(WINDOW.into(), None)
}
fn input(token: &str) -> Action {
    Action::Input(
        WINDOW.into(),
        token.into(),
        Input::SetValue {
            element: "0.1".into(),
            text: "标题".into(),
        },
    )
}

#[test]
fn reject_self_declared_authority_and_bad_coordinates() {
    for args in [
        json!({"action":"observe","window":WINDOW,"principal":"self"}),
        json!({"action":"observe","window":WINDOW,"expected":{}}),
        json!({"action":"observe","window":WINDOW,"cursor":"-1.0"}),
        json!({"action":"press","window":WINDOW,"element":"0.0"}),
        json!({"action":"click","window":WINDOW,"frame":"a".repeat(32),"x":1,"y":0.5}),
        json!({"action":"type","window":WINDOW,"frame":"a".repeat(32),"text":"🦋".repeat(129)}),
        json!({"action":"windows","after":"stale"}),
        json!({"action":"take","window":WINDOW}),
    ] {
        assert!(Args::parse(&args.to_string()).is_err(), "{args}");
    }
}

#[tokio::test]
async fn empty_file_delta_does_not_authorize_windows_and_grants_do_not_expand() {
    let tool = tool(PermissionMode::RequestApproval);
    let args = json!({"action":"observe","window":WINDOW,"approval_scope":"once"}).to_string();
    let need = tool.approval_requirement(&args).unwrap().unwrap();
    assert_eq!(need.requested_scope, ApprovalScope::Once);
    assert!(need.requested.is_empty());
    assert_eq!(
        need.action.lease_capability(),
        format!("computer_use:observe:{WINDOW}")
    );
    let other = args.replace(WINDOW, "872-89-24-1");
    assert_ne!(
        tool.approval_requirement(&other).unwrap().unwrap().action,
        need.action
    );
    assert!(EDGE_WORK.scope(owner(), tool.execute(&args)).await.is_err());
    let grant = crate::permission::DurableApprovalGrant {
        approval_id: "a".into(),
        grant_id: "g".into(),
        policy_digest: tool.permissions.policy_digest(),
        action: need.action,
        requested: need.requested,
    };
    crate::permission::CURRENT_DURABLE_APPROVAL
        .scope(Some(grant), async {
            assert!(EDGE_WORK
                .scope(owner(), tool.execute(&other))
                .await
                .is_err());
            let envelope = EDGE_WORK.scope(owner(), tool.execute(&args)).await.unwrap();
            assert!(envelope.contains("image/jpeg"));
        })
        .await;
}

#[tokio::test]
async fn same_window_one_owner_single_use_and_scoped_view() {
    let host = Computer::testing(fixture);
    let work = owner();
    let obs = host.agent(work.clone(), observe()).await.unwrap();
    let frame = obs["frame"].as_str().unwrap();
    let mut other = work.clone();
    other.owner.thread = "another".into();
    assert!(host.agent(other.clone(), observe()).await.is_err());
    assert!(host
        .control(
            &other,
            WINDOW,
            Control::View {
                previous: None,
                menu_offset: None,
                thumbnail: true,
                key: None
            }
        )
        .await
        .is_err());
    other = work.clone();
    other.job = "invalid".into();
    assert!(host
        .control(
            &other,
            WINDOW,
            Control::View {
                previous: None,
                menu_offset: None,
                thumbnail: false,
                key: None
            }
        )
        .await
        .is_err());
    assert!(host.agent(work.clone(), input(frame)).await.is_ok());
    assert!(host.agent(work.clone(), input(frame)).await.is_err());
    host.agent(work.clone(), Action::Release(WINDOW.into()))
        .await
        .unwrap();
    assert!(host.agent(work, input(frame)).await.is_err());
}

#[tokio::test]
async fn mac_local_revision_is_private_and_tracks_explicit_control_changes() {
    static MODES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    let host = Computer::testing(|args| match args["action"].as_str().unwrap() {
        "control_status" => {
            assert_eq!(args["window"], WINDOW);
            MODES
                .lock()
                .unwrap()
                .push(args["controller"].as_str().unwrap().into());
            Ok(json!({}))
        }
        "observe" | "preview" => {
            assert_eq!(args["local_control"], true);
            let mut out = fixture(args)?;
            out["local_revision"] = json!("private-on-Mac");
            Ok(out)
        }
        _ => {
            assert_eq!(args["local_revision"], "private-on-Mac");
            fixture(args)
        }
    });
    let work = owner();
    let first = host.agent(work.clone(), observe()).await.unwrap();
    assert!(first.get("local_revision").is_none());
    host.agent(work.clone(), input(first["frame"].as_str().unwrap()))
        .await
        .unwrap();
    let take = host
        .control(
            &work,
            WINDOW,
            Control::Take {
                epoch: first["epoch"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    let key = take["key"].as_str().unwrap().to_owned();
    let view = host
        .control(
            &work,
            WINDOW,
            Control::View {
                key: Some(key.clone()),
                thumbnail: false,
                menu_offset: None,
                previous: None,
            },
        )
        .await
        .unwrap();
    assert!(view.get("local_revision").is_none());
    host.control(&work, WINDOW, Control::HandBack { key })
        .await
        .unwrap();
    host.agent(work, Action::Release(WINDOW.into()))
        .await
        .unwrap();
    assert_eq!(*MODES.lock().unwrap(), ["human", "agent", "stopped"]);
}

#[tokio::test]
async fn failed_initial_observation_does_not_reserve_a_window() {
    let host = Computer::testing(|args| {
        if args.get("cursor").is_some() {
            Err("window unavailable".into())
        } else {
            fixture(args)
        }
    });
    let mut next = owner();
    assert!(host
        .agent(
            next.clone(),
            Action::Observe(WINDOW.into(), Some("0.1".into()))
        )
        .await
        .is_err());
    next.owner.thread = "another-thread".into();
    assert!(host.agent(next, observe()).await.is_ok());
}

#[tokio::test]
async fn takeover_fences_agent_view_input_and_replay_until_fresh_observation() {
    let host = Computer::testing(fixture);
    let who = owner();
    let original = host.agent(who.clone(), observe()).await.unwrap();
    let epoch = original["epoch"].as_str().unwrap().to_string();
    let take = host
        .control(
            &who,
            WINDOW,
            Control::Take {
                epoch: epoch.clone(),
            },
        )
        .await
        .unwrap();
    let key = take["key"].as_str().unwrap().to_string();
    assert!(host
        .control(&who, WINDOW, Control::Take { epoch })
        .await
        .is_err());
    let old = original["frame"].as_str().unwrap();
    assert!(host.agent(who.clone(), input(old)).await.is_err());
    assert!(host.agent(who.clone(), observe()).await.is_err());
    let hidden = host
        .control(
            &who,
            WINDOW,
            Control::View {
                previous: None,
                menu_offset: None,
                thumbnail: false,
                key: None,
            },
        )
        .await
        .unwrap();
    assert!(hidden.get("jpeg").is_none());
    let frame = host
        .control(
            &who,
            WINDOW,
            Control::View {
                previous: None,
                menu_offset: None,
                thumbnail: false,
                key: Some(key.clone()),
            },
        )
        .await
        .unwrap();
    let user = || Control::Input {
        key: key.clone(),
        frame: frame["frame"].as_str().unwrap().into(),
        sequence: 1,
        input: Input::Type {
            text: "补充".into(),
        },
    };
    host.control(&who, WINDOW, user()).await.unwrap();
    assert!(host.control(&who, WINDOW, user()).await.is_err());
    host.control(&who, WINDOW, Control::HandBack { key: key.clone() })
        .await
        .unwrap();
    assert!(host.control(&who, WINDOW, user()).await.is_err());
    assert!(host.agent(who.clone(), input(old)).await.is_err());
    let next = host.agent(who.clone(), observe()).await.unwrap();
    host.agent(who, input(next["frame"].as_str().unwrap()))
        .await
        .unwrap();
}

#[tokio::test]
async fn parallel_nodes_are_independent_and_stop_cannot_be_undone_by_agent() {
    let a = Computer::testing(fixture);
    let b = Computer::testing(fixture);
    let first = owner();
    let mut second = first.clone();
    second.owner.target = "second".into();
    let (fa, fb) = tokio::join!(
        a.agent(first.clone(), observe()),
        b.agent(second.clone(), observe())
    );
    let (fa, fb) = (fa.unwrap(), fb.unwrap());
    a.control(
        &first,
        WINDOW,
        Control::Stop {
            epoch: fa["epoch"].as_str().unwrap().into(),
        },
    )
    .await
    .unwrap();
    assert!(a.agent(first.clone(), observe()).await.is_err());
    assert!(a
        .agent(first.clone(), Action::Release(WINDOW.into()))
        .await
        .is_err());
    assert!(a
        .agent(first, input(fa["frame"].as_str().unwrap()))
        .await
        .is_err());
    assert!(b
        .agent(second, input(fb["frame"].as_str().unwrap()))
        .await
        .is_ok());
}

#[tokio::test]
async fn live_observation_waits_for_explicit_handback_even_after_disconnect() {
    let host = Computer::testing(fixture);
    let who = owner();
    let first = host.agent(who.clone(), observe()).await.unwrap();
    let takeover = |v: &Value| Control::Take {
        epoch: v["epoch"].as_str().unwrap().into(),
    };
    let user = host.control(&who, WINDOW, takeover(&first)).await.unwrap();
    let action = observe();
    let mut waiter = std::pin::pin!(host.wait_for_handback(&who, &action));
    assert!(futures_util::poll!(&mut waiter).is_pending());
    host.disconnect().await;
    assert!(futures_util::poll!(&mut waiter).is_pending());
    let view = || Control::View {
        previous: None,
        menu_offset: None,
        thumbnail: true,
        key: None,
    };
    let pause = host.control(&who, WINDOW, view()).await.unwrap();
    assert_eq!(pause["controller"], "paused");
    let handback = |v: &Value| Control::HandBack {
        key: v["key"].as_str().unwrap().into(),
    };
    assert!(host.control(&who, WINDOW, handback(&user)).await.is_err());
    let next = host.control(&who, WINDOW, takeover(&pause)).await.unwrap();
    let pause = host
        .control(
            &who,
            WINDOW,
            Control::Pause {
                key: next["key"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    assert!(futures_util::poll!(&mut waiter).is_pending());
    let final_user = host.control(&who, WINDOW, takeover(&pause)).await.unwrap();
    host.control(&who, WINDOW, handback(&final_user))
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(1), waiter)
        .await
        .unwrap()
        .unwrap();
    assert!(host
        .agent(who.clone(), input(first["frame"].as_str().unwrap()))
        .await
        .is_err());
    assert!(host.agent(who.clone(), observe()).await.is_ok());
}

#[tokio::test]
async fn shutdown_stops_all_live_windows_while_disconnect_only_pauses_human() {
    static MODES: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());
    MODES.lock().unwrap().clear();
    let host = Computer::testing(|args| match args["action"].as_str().unwrap() {
        "control_status" => {
            MODES.lock().unwrap().push((
                args["window"].as_str().unwrap().into(),
                args["controller"].as_str().unwrap().into(),
            ));
            Ok(json!({}))
        }
        _ => fixture(args),
    });
    let who = owner();
    let win_agent = WINDOW;
    let win_human = "812-42-679-9";
    host.agent(who.clone(), Action::Observe(win_agent.into(), None))
        .await
        .unwrap();
    let obs_human = host
        .agent(who.clone(), Action::Observe(win_human.into(), None))
        .await
        .unwrap();
    host.control(
        &who,
        win_human,
        Control::Take {
            epoch: obs_human["epoch"].as_str().unwrap().into(),
        },
    )
    .await
    .unwrap();
    MODES.lock().unwrap().clear();

    host.disconnect().await;
    assert_eq!(
        *MODES.lock().unwrap(),
        vec![(win_human.to_string(), "paused".to_string())]
    );
    MODES.lock().unwrap().clear();

    host.shutdown().await;
    let mut stopped = MODES.lock().unwrap().clone();
    stopped.sort();
    let mut expected = vec![
        (win_agent.to_string(), "stopped".to_string()),
        (win_human.to_string(), "stopped".to_string()),
    ];
    expected.sort();
    assert_eq!(stopped, expected);
    assert!(host
        .control(
            &who,
            win_agent,
            Control::View {
                previous: None,
                thumbnail: true,
                menu_offset: None,
                key: None,
            },
        )
        .await
        .is_err());
    assert!(host
        .control(
            &who,
            win_human,
            Control::View {
                previous: None,
                thumbnail: true,
                menu_offset: None,
                key: None,
            },
        )
        .await
        .is_err());
}

#[tokio::test]
async fn live_viewer_retains_its_job_without_unbounded_history() {
    let host = Computer::testing(fixture);
    let viewer = owner();
    host.agent(viewer.clone(), observe()).await.unwrap();
    let view = || Control::View {
        previous: None,
        menu_offset: None,
        key: None,
        thumbnail: true,
    };
    for index in 0..48 {
        let mut agent = viewer.clone();
        agent.job = format!("job-{index}");
        host.agent(agent, observe()).await.unwrap();
        host.control(&viewer, WINDOW, view()).await.unwrap();
    }
    let mut stale = viewer.clone();
    stale.job = "job-0".into();
    assert!(host.control(&stale, WINDOW, view()).await.is_err());
    host.control(&viewer, WINDOW, view()).await.unwrap();
}

#[tokio::test]
async fn lost_window_or_screen_permission_invalidates_both_control_and_agent_frames() {
    let host = Computer::testing(|args| {
        if args["action"] == "preview" {
            return Err("screen_locked".into());
        }
        fixture(args)
    });
    let who = owner();
    let original = host.agent(who.clone(), observe()).await.unwrap();
    let take = host
        .control(
            &who,
            WINDOW,
            Control::Take {
                epoch: original["epoch"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    let key = take["key"].as_str().unwrap().to_owned();
    let denied = host
        .control(
            &who,
            WINDOW,
            Control::View {
                previous: None,
                menu_offset: None,
                key: Some(key.clone()),
                thumbnail: false,
            },
        )
        .await;
    assert!(denied.is_err());
    assert!(host
        .control(&who, WINDOW, Control::HandBack { key })
        .await
        .is_err());
    assert!(host
        .agent(who.clone(), input(original["frame"].as_str().unwrap()))
        .await
        .is_err());
    let paused = host
        .control(
            &who,
            WINDOW,
            Control::View {
                previous: None,
                menu_offset: None,
                key: None,
                thumbnail: false,
            },
        )
        .await
        .unwrap();
    assert_eq!(paused["controller"], "paused");
    assert!(paused.get("jpeg").is_none());
}

#[tokio::test]
async fn revoked_input_privilege_consumes_the_frame_and_rejects_replay() {
    let host = Computer::testing(|args| {
        if args["action"] == "set_value" {
            return Err("accessibility_permission_required".into());
        }
        fixture(args)
    });
    let who = owner();
    let first = host.agent(who.clone(), observe()).await.unwrap();
    let frame = first["frame"].as_str().unwrap();
    let error = host.agent(who.clone(), input(frame)).await.unwrap_err();
    assert!(error
        .to_string()
        .contains("accessibility_permission_required"));
    let replay = host.agent(who, input(frame)).await.unwrap_err();
    assert!(replay.to_string().contains("stale frame"));
}

fn operation(mut body: Value) -> String {
    body["window"] = json!(WINDOW);
    body["frame"] = json!("c".repeat(32));
    body.to_string()
}

#[test]
fn extended_actions_have_closed_shapes_and_scoped_approvals() {
    let actions = [
        json!({"action":"double_click","x":0.3,"y":0.8}),
        json!({"action":"right_click","x":0.0,"y":0.8}),
        json!({"action":"hover","x":0.9,"y":0.01}),
        json!({"action":"long_press","x":0.5,"y":0.5}),
        json!({"action":"drag","x":0.5,"y":0.5,"end_x":0.95,"end_y":0.0}),
        json!({"action":"horizontal_scroll","x":0.1,"y":0.2,"delta":-45}),
        json!({"action":"show_menu","element":"1.2"}),
        json!({"action":"shortcut","key":"z","modifiers":["shift","command"]}),
        json!({"action":"key","key":"paste"}),
        json!({"action":"focus"}),
        json!({"action":"move_window","left":-901,"top":10}),
        json!({"action":"resize_window","width":800,"height":500}),
        json!({"action":"zoom"}),
        json!({"action":"minimize"}),
        json!({"action":"menu_pick","menu_path":["文件","导出"]}),
        json!({"action":"menu_item","index":2}),
        json!({"action":"clipboard_write","text":"你好"}),
        json!({"action":"clipboard_read","offset":2048,"revision":7}),
    ];
    let mut scopes = std::collections::HashSet::new();
    for mut body in actions {
        let (args, act) = Args::parse(&operation(body.clone())).unwrap();
        let (approval, _) = args.approval(&act).unwrap();
        let key = approval.lease_capability();
        assert!(key.contains(WINDOW) && scopes.insert(key));
        body["malformed"] = json!(true);
        assert!(Args::parse(&operation(body)).is_err());
    }
    for bad in [
        json!({"action":"focus","x":0.2}),
        json!({"action":"double_click","x":-0.01,"y":0.8}),
        json!({"action":"drag","x":0.5,"y":0.5,"end_x":1.0,"end_y":0.0}),
        json!({"action":"drag","x":0.5,"y":0.5,"end_x":0.5,"end_y":0.5}),
        json!({"action":"horizontal_scroll","x":0.1,"y":0.2,"delta":0}),
        json!({"action":"shortcut","key":"z","modifiers":["command","command"]}),
        json!({"action":"shortcut","key":"paste","modifiers":["command"]}),
        json!({"action":"shortcut","key":"z","modifiers":["fake"]}),
        json!({"action":"clipboard_read","offset":5}),
        json!({"action":"menu_pick","menu_path":[""]}),
        json!({"action":"resize_window","width":0,"height":500}),
        json!({"action":"observe","admin":true}),
    ] {
        assert!(Args::parse(&operation(bad.clone())).is_err(), "{bad}");
    }
    for id in [
        "file:///tmp/app",
        "/Applications/Foo.app",
        "a..b",
        "remote://example.com",
    ] {
        assert!(Args::parse(&json!({"action":"launch","bundle_id":id}).to_string()).is_err());
    }
    let (args, act) =
        Args::parse(r#"{"action":"launch","bundle_id":"com.apple.TextEdit"}"#).unwrap();
    assert_eq!(
        args.approval(&act).unwrap().0.lease_capability(),
        "computer_use:launch:com.apple.TextEdit"
    );
    assert!(Args::parse(r#"{"action":"windows","bundle_id":"com.apple.TextEdit"}"#).is_err());
}

#[tokio::test]
async fn gesture_uses_one_frame_and_menu_selection_is_observation_bound() {
    let host = Computer::testing(|args| match args["action"].as_str().unwrap() {
        "control_status" => Ok(json!({})),
        "observe" | "preview" => Ok(
            json!({"local_revision":"private","source":{"window":WINDOW},"menu":[{"index":2,"title":"拷贝","enabled":true},{"index":3,"title":"粘贴","enabled":false}]}),
        ),
        "menu_item" => {
            assert_eq!(args["expected_menu_item"]["title"], "拷贝");
            Ok(json!({"delivered":true}))
        }
        "double_click" | "right_click" | "drag" => {
            assert_eq!(args["expected"]["window"], WINDOW);
            Ok(json!({"delivered":true}))
        }
        _ => panic!("unexpected input {args}"),
    });
    let who = owner();
    let obs = host.agent(who.clone(), observe()).await.unwrap();
    let op = |index| {
        Action::Input(
            WINDOW.into(),
            obs["frame"].as_str().unwrap().into(),
            Input::MenuItem { index },
        )
    };
    assert!(host.agent(who.clone(), op(0)).await.is_err());
    assert!(host.agent(who.clone(), op(3)).await.is_err());
    host.agent(who.clone(), op(2)).await.unwrap();
    assert!(host.agent(who.clone(), op(2)).await.is_err());
    let take = host
        .control(
            &who,
            WINDOW,
            Control::Take {
                epoch: obs["epoch"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    let key = take["key"].as_str().unwrap().to_string();
    let frame = host
        .control(
            &who,
            WINDOW,
            Control::View {
                previous: None,
                menu_offset: None,
                thumbnail: false,
                key: Some(key.clone()),
            },
        )
        .await
        .unwrap();
    let send = |sequence, input| Control::Input {
        key: key.clone(),
        frame: frame["frame"].as_str().unwrap().to_string(),
        sequence,
        input,
    };
    assert!(host
        .control(
            &who,
            WINDOW,
            send(
                1,
                Input::ClipboardRead {
                    offset: None,
                    revision: None
                }
            )
        )
        .await
        .is_err());
    for (index, input) in [
        Input::DoubleClick { x: 0.1, y: 0.2 },
        Input::RightClick { x: 0.1, y: 0.2 },
        Input::Drag {
            x: 0.1,
            y: 0.2,
            end_x: 0.3,
            end_y: 0.4,
        },
    ]
    .into_iter()
    .enumerate()
    {
        let sequence = index as u64 + 1;
        host.control(&who, WINDOW, send(sequence, input.clone()))
            .await
            .unwrap();
        assert!(host
            .control(&who, WINDOW, send(sequence, input))
            .await
            .is_err());
    }
}

#[tokio::test]
async fn menu_continuation_is_separate_from_control_cursor_and_blanket_grants() {
    let host = Computer::testing(|req| {
        assert_eq!(req["action"], "observe");
        assert_eq!(req["menu_offset"], 24);
        assert!(req.get("cursor").is_none());
        Ok(
            json!({"local_revision":"private","source":{"window":WINDOW},"menu":[{"index":24,"title":"拷贝","enabled":true}]}),
        )
    });
    let (_, action) =
        Args::parse(&json!({"action":"observe","window":WINDOW,"cursor":"menu.24"}).to_string())
            .unwrap();
    host.agent(owner(), action).await.unwrap();
    for cursor in ["menu.123.4", "menu.-1", "menu.4294967296"] {
        assert!(Args::parse(
            &json!({"action":"observe","window":WINDOW,"cursor":cursor}).to_string()
        )
        .is_err());
    }
    let cap = |op| {
        let (args, action) = Args::parse(&operation(op)).unwrap();
        args.approval(&action).unwrap().0.lease_capability()
    };
    assert_ne!(
        cap(json!({"action":"key","key":"copy"})),
        cap(json!({"action":"key","key":"paste"}))
    );
    assert_ne!(
        cap(json!({"action":"shortcut","key":"c","modifiers":["command"]})),
        cap(json!({"action":"shortcut","key":"v","modifiers":["command"]}))
    );
    assert_ne!(
        cap(json!({"action":"menu_pick","menu_path":["文件","导出"]})),
        cap(json!({"action":"menu_pick","menu_path":["文件","关闭"]}))
    );
}

#[tokio::test]
async fn eight_windows_can_be_watched_and_only_one_is_taken_over() {
    let computer = Computer::testing(fixture);
    let ops = (1..=8).map(|i| {
        let host = &computer;
        async move {
            let mut work = owner();
            work.owner.thread = format!("t-{i}");
            let window = format!("{}-41-67-1", 100 + i);
            let obs = host
                .agent(work.clone(), Action::Observe(window.clone(), None))
                .await
                .unwrap();
            let epoch = obs["epoch"].as_str().unwrap().to_string();
            if i == 1 {
                host.control(&work, &window, Control::Take { epoch })
                    .await
                    .unwrap();
            }
            let view = host
                .control(
                    &work,
                    &window,
                    Control::View {
                        previous: None,
                        thumbnail: true,
                        key: None,
                        menu_offset: None,
                    },
                )
                .await
                .unwrap();
            assert_eq!(view["controller"], if i == 1 { "human" } else { "agent" });
            assert_eq!(view["jpeg"].is_string(), i != 1);
        }
    });
    futures_util::future::join_all(ops).await;
}

#[tokio::test]
async fn editor_reads_are_bounded_and_retire_on_write_or_takeover() {
    let host = Computer::testing(|args| match args["action"].as_str().unwrap() {
        "observe" | "control_status" => fixture(args),
        "read_text" => {
            assert_eq!(args["expected_element"]["element"], "0.1");
            assert_eq!(args["limit"], 32);
            Ok(json!({"text":"文稿","offset":args["offset"]}))
        }
        "replace_text" | "set_scroll" => {
            assert_eq!(args["expected_element"]["element"], "0.1");
            Ok(json!({"delivered":true}))
        }
        _ => panic!("wrong driver"),
    });
    let who = owner();
    let read = |frame: &str, path: &str, offset: u32| {
        Action::Input(
            WINDOW.into(),
            frame.into(),
            Input::ReadText {
                element: path.into(),
                offset,
                limit: 32,
            },
        )
    };
    let a = host.agent(who.clone(), observe()).await.unwrap();
    let frame = a["frame"].as_str().unwrap();
    assert!(host
        .agent(who.clone(), read(frame, "0.2", 0))
        .await
        .is_err());
    for offset in [0, 32] {
        let page = host
            .agent(who.clone(), read(frame, "0.1", offset))
            .await
            .unwrap();
        assert_eq!(page["offset"], offset);
    }
    let edit = Input::ReplaceText {
        element: "0.1".into(),
        offset: 0,
        old_text: "文稿".into(),
        text: "标题".into(),
    };
    assert!(!edit.controller_input());
    host.agent(
        who.clone(),
        Action::Input(WINDOW.into(), frame.into(), edit),
    )
    .await
    .unwrap();
    assert!(host
        .agent(who.clone(), read(frame, "0.1", 0))
        .await
        .is_err());
    let a = host.agent(who.clone(), observe()).await.unwrap();
    let frame = a["frame"].as_str().unwrap();
    let take = host
        .control(
            &who,
            WINDOW,
            Control::Take {
                epoch: a["epoch"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    assert!(host
        .agent(who.clone(), read(frame, "0.1", 0))
        .await
        .is_err());
    host.control(
        &who,
        WINDOW,
        Control::HandBack {
            key: take["key"].as_str().unwrap().into(),
        },
    )
    .await
    .unwrap();
    assert!(host.agent(who, read(frame, "0.1", 0)).await.is_err());
}

#[test]
fn background_actions_are_distinct_window_scoped_capabilities() {
    for body in [
        json!({"action":"read_text","element":"0.1"}),
        json!({"action":"replace_text","element":"0.1","offset":1,"old_text":"旧","text":"新"}),
        json!({"action":"set_scroll","element":"0.2","position":0.5}),
    ] {
        let (args, act) = Args::parse(&operation(body.clone())).unwrap();
        let cap = args.approval(&act).unwrap().0.lease_capability();
        assert_eq!(
            cap,
            format!("computer_use:{}:{WINDOW}", body["action"].as_str().unwrap())
        );
        let Action::Input(_, _, input) = act else {
            panic!()
        };
        assert!(!input.controller_input());
    }
    for bad in [
        json!({"action":"read_text","element":"0.1","limit":1}),
        json!({"action":"read_text","element":"0.1","limit":2049}),
        json!({"action":"read_text","element":"0.1","offset":-1}),
        json!({"action":"read_text","element":"0.1","expected_element":{}}),
        json!({"action":"replace_text","element":"0.1","offset":0,"old_text":"","text":"new"}),
        json!({"action":"replace_text","element":"0.1","offset":0,"old_text":"🦋".repeat(1025),"text":"new"}),
        json!({"action":"set_scroll","element":"0.1","position":1.25}),
    ] {
        assert!(Args::parse(&operation(bad)).is_err());
    }
}

#[tokio::test]
async fn live_indicator_is_window_scoped_and_discarded_on_takeover() {
    let host = Computer::testing(|args| match args["action"].as_str().unwrap() {
        "control_status" => Ok(json!({})),
        "observe" | "preview" => Ok(
            json!({"local_revision":"private","source":{"window":args["window"],"bounds":[-100,20,800,400]},
                "elements":[{"element":"0.1","bounds":[0,80,200,80]}]}),
        ),
        "drag" | "set_value" => Ok(json!({"delivered":true})),
        _ => panic!("unexpected operation"),
    });
    let who = owner();
    let view = |key| Control::View {
        previous: None,
        thumbnail: false,
        key,
        menu_offset: None,
    };
    let obs = host.agent(who.clone(), observe()).await.unwrap();
    host.agent(who.clone(), input(obs["frame"].as_str().unwrap()))
        .await
        .unwrap();
    let first = host.control(&who, WINDOW, view(None)).await.unwrap();
    assert_eq!(first["pointer"], json!({"x":0.25,"y":0.25,"element":true}));
    let other = "901-41-678-8";
    host.agent(who.clone(), Action::Observe(other.into(), None))
        .await
        .unwrap();
    assert!(host.control(&who, other, view(None)).await.unwrap()["pointer"].is_null());
    let obs = host.agent(who.clone(), observe()).await.unwrap();
    host.agent(
        who.clone(),
        Action::Input(
            WINDOW.into(),
            obs["frame"].as_str().unwrap().into(),
            Input::Drag {
                x: 0.4,
                y: 0.7,
                end_x: 0.8,
                end_y: 0.3,
            },
        ),
    )
    .await
    .unwrap();
    let last = host.control(&who, WINDOW, view(None)).await.unwrap();
    assert_eq!(last["pointer"], json!({"x":0.8,"y":0.3,"element":false}));
    let grant = host
        .control(
            &who,
            WINDOW,
            Control::Take {
                epoch: last["epoch"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    let after = host
        .control(
            &who,
            WINDOW,
            view(Some(grant["key"].as_str().unwrap().into())),
        )
        .await
        .unwrap();
    assert!(after["pointer"].is_null());
}

#[tokio::test]
async fn repeated_window_pixels_can_be_reused_only_inside_one_control_epoch() {
    let host = Computer::testing(|args| {
        let mut out =
            json!({"local_revision":"private","source":{"window":WINDOW},"width":800,"height":600});
        if args["action"] == "preview" {
            assert_eq!(args["view_epoch"].as_str().unwrap().len(), 32);
            // Stand in for a fresh native buffer on each control transition.
            out["preview_id"] = args["view_epoch"].clone();
            if args["previous"] == out["preview_id"] {
                out["unchanged"] = json!(true);
                return Ok(out);
            }
        }
        out["jpeg"] = json!("YWJj");
        Ok(out)
    });
    let who = owner();
    host.agent(who.clone(), observe()).await.unwrap();
    let view = |previous: Option<String>, key| Control::View {
        previous,
        key,
        thumbnail: false,
        menu_offset: None,
    };
    let first = host.control(&who, WINDOW, view(None, None)).await.unwrap();
    let prev = first["preview_id"].as_str().map(str::to_owned);
    let same = host
        .control(&who, WINDOW, view(prev.clone(), None))
        .await
        .unwrap();
    assert_eq!(same["unchanged"], true);
    assert!(same["jpeg"].is_null());
    assert!(host
        .control(&who, WINDOW, view(Some("bad".into()), None))
        .await
        .is_err());
    let take = host
        .control(
            &who,
            WINDOW,
            Control::Take {
                epoch: first["epoch"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    let next = host
        .control(
            &who,
            WINDOW,
            view(prev, take["key"].as_str().map(str::to_owned)),
        )
        .await
        .unwrap();
    assert_ne!(next["preview_id"], first["preview_id"]);
    assert!(next["jpeg"].is_string() && next["frame"].is_string());
}
