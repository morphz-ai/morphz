use super::*;
use crate::approval::DenyAllApprovalProvider;
use crate::permission::{PermissionConfig, PermissionMode, PermissionProfile};

const WINDOW: &str = "811-41-678-8";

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
        "observe" | "preview" => Ok(
            json!({"source":{"window":args["window"]},"jpeg":"YWJj","elements":[{"element":"0.1","role":"AXTextArea"}]}),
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
async fn live_viewer_retains_its_job_without_unbounded_history() {
    let host = Computer::testing(fixture);
    let viewer = owner();
    host.agent(viewer.clone(), observe()).await.unwrap();
    let view = || Control::View {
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
