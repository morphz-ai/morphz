use super::*;

fn view(key: Option<String>) -> Control {
    Control::View {
        previous: None,
        menu_offset: None,
        thumbnail: false,
        key,
    }
}

async fn take(host: &Computer, original: &Value) -> String {
    let grant = host
        .control(
            &owner(),
            WINDOW,
            Control::Take {
                epoch: original["epoch"].as_str().unwrap().into(),
            },
        )
        .await
        .unwrap();
    grant["key"].as_str().unwrap().into()
}

#[tokio::test]
async fn missing_local_revision_never_arms_agent_or_operator_input() {
    let legacy = Computer::testing(|_| Ok(json!({"source":{"window":WINDOW}})));
    assert!(legacy.agent(owner(), observe()).await.is_err());
    let host = Computer::testing(|args| {
        if args["action"] == "preview" {
            return Ok(json!({"source":{"window":WINDOW},"local_revision":""}));
        }
        fixture(args)
    });
    let obs = host.agent(owner(), observe()).await.unwrap();
    let key = take(&host, &obs).await;
    assert!(host
        .control(&owner(), WINDOW, view(Some(key)))
        .await
        .is_err());
    let next = host.control(&owner(), WINDOW, view(None)).await.unwrap();
    assert_eq!(next["controller"], "paused");
}

#[tokio::test]
async fn local_takeover_blocks_unconfirmed_transfer_in_both_directions() {
    for rejected in ["agent", "human"] {
        fn signal(args: Value, blocked: &str) -> Result<Value> {
            if args["action"] == "control_status" && args["controller"] == blocked {
                return Err("local_user_control".into());
            }
            fixture(args)
        }
        let host = if rejected == "human" {
            Computer::testing(|args| signal(args, "human"))
        } else {
            Computer::testing(|args| signal(args, "agent"))
        };
        let original = host.agent(owner(), observe()).await.unwrap();
        let command = if rejected == "human" {
            Control::Take {
                epoch: original["epoch"].as_str().unwrap().into(),
            }
        } else {
            Control::HandBack {
                key: take(&host, &original).await,
            }
        };
        assert!(host.control(&owner(), WINDOW, command).await.is_err());
        let next = host.control(&owner(), WINDOW, view(None)).await.unwrap();
        assert_eq!(next["controller"], "paused");
        assert!(host.agent(owner(), observe()).await.is_err());
    }
}

#[tokio::test]
async fn only_an_explicit_passive_preview_timeout_or_busy_preserves_agent_input() {
    fn check(args: Value, error: &str) -> Result<Value> {
        if args["action"] == "preview" {
            return Err(error.to_owned().into());
        }
        fixture(args)
    }
    type Driver = fn(Value) -> Result<Value>;
    let cases: [(Driver, bool); 6] = [
        (|args| check(args, "window_stream_timeout"), true),
        (|args| check(args, "window_stream_busy"), true),
        (|args| check(args, "window_stream_unavailable"), false),
        (|args| check(args, "screen_locked"), false),
        (
            |args| check(args, "screen_recording_permission_required"),
            false,
        ),
        (|args| check(args, "local_user_control"), false),
    ];
    for (driver, transient) in cases {
        let host = Computer::testing(driver);
        let original = host.agent(owner(), observe()).await.unwrap();
        assert!(host.control(&owner(), WINDOW, view(None)).await.is_err());
        let send = host
            .agent(owner(), input(original["frame"].as_str().unwrap()))
            .await;
        assert_eq!(send.is_ok(), transient);
        if !transient {
            let next = host.control(&owner(), WINDOW, view(None)).await.unwrap();
            assert_eq!(next["controller"], "paused");
            continue;
        }
        let key = take(&host, &original).await;
        assert!(host
            .control(&owner(), WINDOW, view(Some(key)))
            .await
            .is_err());
        let paused = host.control(&owner(), WINDOW, view(None)).await.unwrap();
        assert_eq!(paused["controller"], "paused");
    }
}
