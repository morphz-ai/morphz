//! Real typed Session ingress on both SQL backends, without starting a model.
//! The scheduler transitions below are durable API calls, not seeded SQL rows.
use morphz::{
    config::AppConfig,
    event::Event,
    llm::{Client, Message, Response, ToolDefinition},
    memory::{
        postgres::PostgresStore, sqlite::SqliteStore, NewAgent, NewCognitiveContext, NewSession,
        NewThreadActivation, QueryFilter, RuntimeStore, SessionMountKind, ThreadActivationMutation,
        ThreadActivationStatus, ThreadLifecycle, ThreadSignalStatus,
    },
    runtime::{MorphzRuntime, RuntimeIdentity, SessionHandle},
    session_io::{AcceptedInput, Limits, Request},
};
use serde_json::json;
use std::{error::Error, path::Path, sync::Arc};
use tempfile::TempDir;

type TestError = Box<dyn Error + Send + Sync>;
const AGENT: &str = "typed-interrupt-agent";
const CONTEXT: &str = "typed-interrupt-context";
const PRINCIPAL: &str = "typed-interrupt-principal";

struct NoModel;
#[async_trait::async_trait]
impl Client for NoModel {
    async fn create_completion(
        &self,
        _: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<Response, TestError> {
        panic!("Ingress regression must never call a provider");
    }
}

async fn runtime(
    store: Arc<dyn RuntimeStore>,
    workspace: &Path,
) -> Result<MorphzRuntime, TestError> {
    let mut config = AppConfig::default();
    config.permissions.workspace_root = workspace.to_string_lossy().into_owned();
    config.background_task.artifact_dir =
        workspace.join("artifacts").to_string_lossy().into_owned();
    let runtime = MorphzRuntime::builder(config, Arc::new(NoModel))
        .identity(RuntimeIdentity {
            agent_id: AGENT.into(),
            context_id: CONTEXT.into(),
            principal_id: PRINCIPAL.into(),
        })
        .store("typed-interrupt-fixture", store)
        .build()
        .await?;
    runtime
        .ensure_agent(NewAgent {
            id: AGENT.into(),
            title: "Typed interrupt fixture".into(),
            root_context_id: CONTEXT.into(),
        })
        .await?;
    runtime
        .ensure_context(NewCognitiveContext {
            id: CONTEXT.into(),
            agent_id: AGENT.into(),
            title: "Typed interrupt fixture".into(),
        })
        .await?;
    Ok(runtime)
}

async fn session(runtime: &MorphzRuntime, id: &str) -> Result<SessionHandle, TestError> {
    runtime
        .ensure_session(NewSession {
            id: id.into(),
            agent_id: AGENT.into(),
            context_id: CONTEXT.into(),
            parent_session_id: None,
            title: "Typed interrupt fixture".into(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
}

fn request(id: &str, referenced_session: Option<&str>) -> Request {
    let mut content = json!({"text":format!("Synthetic input {id}")});
    if let Some(session_id) = referenced_session {
        content["references"] = json!([{"kind":"session", "session_id":session_id}]);
    }
    Request::parse(
        json!({
            "io_version":"1", "client_message_id":id,
            // The Application composer explicitly selects Interrupt; omission in
            // the low-level typed API intentionally retains its Parallel contract.
            "activation":{"dispatch_mode":"interrupt"},
            "message":{"format":{"id":"morphz.chat","version":"1"},
                "content":{"encoding":"json","value":content}},
        })
        .to_string()
        .as_bytes(),
        &Limits::default(),
    )
    .unwrap()
}

async fn running(
    store: &dyn RuntimeStore,
    session: &SessionHandle,
    event: &Event,
) -> Result<String, TestError> {
    let signal = store
        .next_pending_thread_signal(&store.get_thread_by_root(&event.id).await?.unwrap().id)
        .await?
        .unwrap();
    let id = format!("activation-{}", event.id);
    store
        .ensure_thread_activation(NewThreadActivation {
            id: id.clone(),
            agent_id: AGENT.into(),
            context_id: CONTEXT.into(),
            session_id: session.id().into(),
            initiating_principal_id: Some(PRINCIPAL.into()),
            trigger_event_id: event.id.clone(),
            trigger_sequence: signal.sequence,
            trigger_kind: event.topic.clone(),
            parent_activation_id: None,
            root_turn_id: event.id.clone(),
        })
        .await?;
    assert!(matches!(
        store
            .update_thread_activation(
                &id,
                1,
                ThreadActivationStatus::Running,
                Some("isolated-ingress-worker"),
                Some(chrono::Utc::now() + chrono::Duration::minutes(10)),
                Some(1),
            )
            .await?,
        ThreadActivationMutation::Updated(_)
    ));
    store
        .bind_activation_input_signals(&id, std::slice::from_ref(&event.id))
        .await?;
    Ok(id)
}

async fn conditional_interruption_is_scoped(
    runtime: &MorphzRuntime,
    store: &dyn RuntimeStore,
) -> Result<(), TestError> {
    use morphz::{
        memory::MessageDispatchMode,
        session_io::{ConditionalInterrupt, VisibleReply},
    };
    use sha2::{Digest, Sha256};

    let session = session(runtime, "conditional").await?;
    let parallel = |id| {
        let mut input = request(id, None);
        input.activation.dispatch_mode = Some(MessageDispatchMode::Parallel);
        input
    };
    let conditional = |id, preceding, visible_reply| {
        let mut input = request(id, None);
        input.activation.interrupt_if_pending = Some(ConditionalInterrupt {
            client_message_id: String::from(preceding),
            visible_reply,
        });
        input
    };

    // The newest input belongs to a different window. The sender's exact
    // earlier input can still be pending before any Activation exists.
    let first = session
        .send_io_as_principal(parallel("conditional-a1"), PRINCIPAL)
        .await?;
    let peer = session
        .send_io_as_principal(parallel("conditional-b1"), PRINCIPAL)
        .await?;
    let peer_activation = running(store, &session, &peer).await?;
    let supplemented = session
        .send_io_as_principal(
            conditional("conditional-a2", "conditional-a1", None),
            PRINCIPAL,
        )
        .await?;
    let old = store.get_thread_by_root(&first.id).await?.unwrap();
    assert_eq!(old.lifecycle, ThreadLifecycle::Cancelled);
    assert_eq!(
        store
            .get_thread_activation(&peer_activation)
            .await?
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );
    let replacement = store.get_thread_by_root(&supplemented.id).await?.unwrap();
    assert_eq!(
        store
            .next_pending_thread_signal(&replacement.id)
            .await?
            .unwrap()
            .event_id,
        first.id,
        "The unstarted predecessor is replayed before the supplementary input"
    );
    let activation = running(store, &session, &supplemented).await?;

    // The older ID was already superseded. Its migrated signal must not
    // redirect an interruption to the replacement.
    let stale = session
        .send_io_as_principal(
            conditional("conditional-stale", "conditional-a1", None),
            PRINCIPAL,
        )
        .await?;
    assert_eq!(stale.payload["dispatch_mode"], "parallel");
    assert_eq!(
        stale.payload["session_io"]["binding"]["execution"]["dispatch_mode"],
        "parallel"
    );
    assert_eq!(
        stale.payload["session_io"]["request"]["activation"]["dispatch_mode"],
        "interrupt"
    );
    let replay = session
        .send_io_as_principal(
            conditional("conditional-stale", "conditional-a1", None),
            PRINCIPAL,
        )
        .await?;
    assert_eq!(replay.id, stale.id);
    assert_eq!(replay.payload["session_io"], stale.payload["session_io"]);
    assert_eq!(
        store
            .get_thread_activation(&activation)
            .await?
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );

    let prefix = "已经显示的半截。";
    let extra = "客户端尚未收到的正文。";
    let attempt = "conditional-attempt";
    runtime
        .publish(Event::new(
            "conditional-public-delta".into(),
            "TEST".into(),
            "agent_call".into(),
            "runtime/model_stream".into(),
            json!({
                "context_id": CONTEXT,
                "session_id": session.id(),
                "root_turn_id": supplemented.id,
                "thread_id": replacement.id,
                "thread_generation": replacement.generation,
                "activation_id": activation,
                "model_attempt_id": attempt,
                "model_output_visibility": "public",
                "stream": {"kind": "text_delta", "text": format!("{prefix}{extra}")},
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await?;
    let mut wrong = VisibleReply {
        output_id: format!("io_text_{attempt}"),
        bytes: prefix.len(),
        sha256: "0".repeat(64),
    };
    let invalid = session
        .send_io_as_principal(
            conditional("conditional-invalid", "conditional-a2", Some(wrong.clone())),
            PRINCIPAL,
        )
        .await?;
    assert_eq!(invalid.payload["dispatch_mode"], "parallel");
    assert!(!invalid.payload.contains_key("concurrent_assistant_reply"));
    assert_eq!(
        store
            .get_thread_activation(&activation)
            .await?
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );

    // A public delta beat a client which had not yet observed it. It protects
    // the original turn without making unobserved bytes part of the new input.
    let race = session
        .send_io_as_principal(
            conditional("conditional-race", "conditional-a2", None),
            PRINCIPAL,
        )
        .await?;
    assert_eq!(race.payload["dispatch_mode"], "parallel");
    assert!(!race.payload.contains_key("concurrent_assistant_reply"));
    wrong.sha256 = format!("{:x}", Sha256::digest(prefix.as_bytes()));
    let visible = conditional("conditional-a3", "conditional-a2", Some(wrong.clone()));
    let after = session
        .send_io_as_principal(visible.clone(), PRINCIPAL)
        .await?;
    assert_eq!(after.payload["concurrent_assistant_reply"]["text"], prefix);
    assert_eq!(
        after.payload["concurrent_assistant_reply"]["root_turn_id"],
        supplemented.id
    );
    assert!(!after.payload.contains_key("interrupted_assistant_reply"));
    assert!(!after.payload.contains_key("interrupt_excerpt_candidate"));
    let duplicate = session.send_io_as_principal(visible, PRINCIPAL).await?;
    assert_eq!(duplicate.id, after.id);
    assert_eq!(duplicate.payload, after.payload);
    let other = session
        .send_io_as_principal(
            conditional("wrong-root", "conditional-b1", Some(wrong)),
            PRINCIPAL,
        )
        .await?;
    assert_eq!(other.payload["dispatch_mode"], "parallel");
    assert!(!other.payload.contains_key("concurrent_assistant_reply"));
    assert_eq!(
        store
            .get_thread_activation(&peer_activation)
            .await?
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );
    assert_eq!(after.payload["dispatch_mode"], "parallel");
    assert_eq!(
        after.payload["session_io"]["binding"]["execution"]["dispatch_mode"],
        "parallel"
    );
    assert_eq!(
        after.payload["session_io"]["request"]["activation"]["dispatch_mode"],
        "interrupt"
    );
    let outputs = store
        .query(QueryFilter {
            session_id: Some(session.id().into()),
            topic: Some("runtime/dialogue_interrupted".into()),
            top_k: Some(1),
            ..Default::default()
        })
        .await?;
    assert!(outputs.is_empty());
    assert_eq!(
        store.get_thread(&replacement.id).await?.unwrap().lifecycle,
        ThreadLifecycle::Open
    );
    assert_eq!(
        store
            .get_thread_activation(&activation)
            .await?
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );
    for duplicate in [false, true] {
        let receipt = session
            .send_as_principal_with_options(
                "new independent turn",
                "User",
                PRINCIPAL,
                Some("conditional-receipt".into()),
                morphz::runtime::SessionMessageOptions {
                    dispatch_mode: Some(MessageDispatchMode::Interrupt),
                    interrupt_if_pending: Some(ConditionalInterrupt {
                        client_message_id: "conditional-a1".into(),
                        visible_reply: None,
                    }),
                    ..Default::default()
                },
            )
            .await?;
        assert_eq!(receipt.duplicate, duplicate);
        assert!(!receipt.interrupted);
        assert_eq!(receipt.dispatch_mode, MessageDispatchMode::Parallel);
    }
    Ok(())
}

async fn write_roots_are_not_replayed_across_threads(
    runtime: &MorphzRuntime,
    store: &dyn RuntimeStore,
) -> Result<(), TestError> {
    let dir = TempDir::new()?;
    // The normal dialogue lane admits only one running Activation per Session.
    // Test both interrupt directions separately, as well as pending admission.
    for active in ["pending", "plain", "granted"] {
        let session = session(runtime, &format!("roots-{active}")).await?;
        let first = session
            .send_io_as_principal(request("plain", None), PRINCIPAL)
            .await?;
        let mut activation = None;
        if active == "plain" {
            activation = Some(running(store, &session, &first).await?);
        }
        let mut input = request("granted", None);
        input.activation.write_roots = vec![dir.path().display().to_string()];
        let granted = session
            .send_io_as_principal(input.clone(), PRINCIPAL)
            .await?;
        assert_eq!(
            session.send_io_as_principal(input, PRINCIPAL).await?.id,
            granted.id
        );
        assert!(session
            .send_io_as_principal(request("granted", None), PRINCIPAL)
            .await
            .is_err());
        if active == "granted" {
            activation = Some(running(store, &session, &granted).await?);
        }
        let last = session
            .send_io_as_principal(request("last", None), PRINCIPAL)
            .await?;
        for event in [&first, &granted, &last] {
            let thread = store.get_thread_by_root(&event.id).await?.unwrap();
            assert_eq!(thread.id, morphz::memory::stable_thread_id(&event.id));
            let leases = store
                .list_capability_leases(morphz::memory::CapabilityLeaseFilter {
                    principal_id: Some(PRINCIPAL.into()),
                    thread_id: Some(thread.id),
                    limit: Some(2),
                    ..Default::default()
                })
                .await?;
            assert_eq!(leases.len(), usize::from(event.id == granted.id));
        }
        if let Some(id) = activation {
            assert_eq!(
                store.get_thread_activation(&id).await?.unwrap().status,
                ThreadActivationStatus::Running
            );
        }
    }
    Ok(())
}

async fn conditional_interrupt_allows_identical_active_write_roots_only(
    runtime: &MorphzRuntime,
    store: &dyn RuntimeStore,
) -> Result<(), TestError> {
    use morphz::{memory::CapabilityLeaseMutation, session_io::ConditionalInterrupt};

    let dir_a = TempDir::new()?;
    let dir_b = TempDir::new()?;
    let path_a = dir_a.path().display().to_string();
    let path_b = dir_b.path().display().to_string();

    let with_roots = |id: &str, roots: &[&str], preceding: Option<&str>| {
        let mut req = request(id, None);
        req.activation.write_roots = roots.iter().map(|p| (*p).to_string()).collect();
        req.activation.interrupt_if_pending = preceding.map(|client_message_id| {
            ConditionalInterrupt {
                client_message_id: client_message_id.to_string(),
                visible_reply: None,
            }
        });
        req
    };

    // 1. Same principal + identical resolved write_roots + active lease:
    //    both running and pending-before-activation predecessors are interrupted and merged.
    for state in ["running", "pending"] {
        let session = session(runtime, &format!("same-roots-{state}")).await?;
        let first = session
            .send_io_as_principal(with_roots("same-a", &[&path_a], None), PRINCIPAL)
            .await?;
        let activation = if state == "running" {
            Some(running(store, &session, &first).await?)
        } else {
            None
        };
        let second = session
            .send_io_as_principal(
                with_roots("same-b", &[&path_a], Some("same-a")),
                PRINCIPAL,
            )
            .await?;
        assert_eq!(
            store.get_thread_by_root(&first.id).await?.unwrap().lifecycle,
            ThreadLifecycle::Cancelled,
            "identical active write_roots must allow conditional interrupt ({state})"
        );
        if let Some(act_id) = activation {
            assert_eq!(
                store.get_thread_activation(&act_id).await?.unwrap().status,
                ThreadActivationStatus::Cancelled
            );
        }
        let replacement = store.get_thread_by_root(&second.id).await?.unwrap();
        assert_eq!(
            store
                .next_pending_thread_signal(&replacement.id)
                .await?
                .unwrap()
                .event_id,
            first.id,
            "predecessor signal must replay before corrective message ({state})"
        );
        let replacement_leases = store
            .list_capability_leases(morphz::memory::CapabilityLeaseFilter {
                principal_id: Some(PRINCIPAL.into()),
                thread_id: Some(replacement.id),
                limit: Some(2),
                ..Default::default()
            })
            .await?;
        assert_eq!(replacement_leases.len(), 1);
    }

    // 2. Different write_roots (dir_a vs dir_b) must NOT interrupt.
    {
        let session = session(runtime, "diff-roots").await?;
        let first = session
            .send_io_as_principal(with_roots("diff-a", &[&path_a], None), PRINCIPAL)
            .await?;
        let act = running(store, &session, &first).await?;
        let second = session
            .send_io_as_principal(
                with_roots("diff-b", &[&path_b], Some("diff-a")),
                PRINCIPAL,
            )
            .await?;
        assert_eq!(second.payload["dispatch_mode"], "parallel");
        assert_eq!(
            store.get_thread_activation(&act).await?.unwrap().status,
            ThreadActivationStatus::Running
        );
    }

    // 3. Mismatched plain <-> granted with explicit interrupt_if_pending must NOT interrupt
    //    even while predecessor is pending before any Activation exists.
    {
        let session = session(runtime, "mismatch-pending").await?;
        let granted_first = session
            .send_io_as_principal(with_roots("mm-g1", &[&path_a], None), PRINCIPAL)
            .await?;
        let plain_second = session
            .send_io_as_principal(with_roots("mm-p2", &[], Some("mm-g1")), PRINCIPAL)
            .await?;
        assert_eq!(plain_second.payload["dispatch_mode"], "parallel");
        assert_eq!(
            store
                .get_thread_by_root(&granted_first.id)
                .await?
                .unwrap()
                .lifecycle,
            ThreadLifecycle::Open
        );
        let granted_third = session
            .send_io_as_principal(
                with_roots("mm-g3", &[&path_a], Some("mm-p2")),
                PRINCIPAL,
            )
            .await?;
        assert_eq!(granted_third.payload["dispatch_mode"], "parallel");
        assert_eq!(
            store
                .get_thread_by_root(&plain_second.id)
                .await?
                .unwrap()
                .lifecycle,
            ThreadLifecycle::Open
        );
    }

    // 4. Revoked predecessor write_roots lease must NOT be replayed into a fresh active lease.
    {
        let session = session(runtime, "revoked-roots").await?;
        let first = session
            .send_io_as_principal(with_roots("rev-a", &[&path_a], None), PRINCIPAL)
            .await?;
        let act = running(store, &session, &first).await?;
        let thread = store.get_thread_by_root(&first.id).await?.unwrap();
        let leases = store
            .list_capability_leases(morphz::memory::CapabilityLeaseFilter {
                principal_id: Some(PRINCIPAL.into()),
                thread_id: Some(thread.id),
                limit: Some(2),
                ..Default::default()
            })
            .await?;
        assert_eq!(leases.len(), 1);
        assert!(matches!(
            store
                .revoke_capability_lease(&leases[0].id, leases[0].revision, "test_revoke")
                .await?,
            CapabilityLeaseMutation::Updated(_)
        ));
        let second = session
            .send_io_as_principal(
                with_roots("rev-b", &[&path_a], Some("rev-a")),
                PRINCIPAL,
            )
            .await?;
        assert_eq!(second.payload["dispatch_mode"], "parallel");
        assert_eq!(
            store.get_thread_activation(&act).await?.unwrap().status,
            ThreadActivationStatus::Running
        );
    }

    Ok(())
}

async fn default_ingress_keeps_a_public_reply(
    runtime: &MorphzRuntime,
    store: &dyn RuntimeStore,
) -> Result<(), TestError> {
    let session = session(runtime, "streaming-default").await?;
    let first = session.send("A", "User", Some("plain-a".into())).await?;
    let input = store
        .query(QueryFilter {
            event_id: Some(first.event_id.clone()),
            top_k: Some(1),
            ..Default::default()
        })
        .await?
        .pop()
        .unwrap();
    let activation = running(store, &session, &input).await?;
    let thread = store.get_thread_by_root(&input.id).await?.unwrap();
    runtime
        .publish(Event::new(
            "plain-public-delta".into(),
            "TEST".into(),
            "agent_call".into(),
            "runtime/model_stream".into(),
            json!({
                "context_id": CONTEXT, "session_id": session.id(), "root_turn_id": input.id,
                "thread_id": thread.id, "thread_generation": thread.generation,
                "activation_id": activation, "model_attempt_id": "plain-attempt",
                "model_output_visibility": "public",
                "stream": {"kind":"text_delta", "text":"streaming A"}
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await?;
    for duplicate in [false, true] {
        let b = session.send("B", "User", Some("plain-b".into())).await?;
        assert_eq!(b.duplicate, duplicate);
        assert_eq!(
            b.dispatch_mode,
            morphz::memory::MessageDispatchMode::Parallel
        );
        assert!(!b.interrupted);
        assert_eq!(
            store
                .get_thread_activation(&activation)
                .await?
                .unwrap()
                .status,
            ThreadActivationStatus::Running
        );
    }
    Ok(())
}

async fn assertions(store: Arc<dyn RuntimeStore>, workspace: &Path) -> Result<(), TestError> {
    let runtime = runtime(store.clone(), workspace).await?;
    default_ingress_keeps_a_public_reply(&runtime, store.as_ref()).await?;
    write_roots_are_not_replayed_across_threads(&runtime, store.as_ref()).await?;
    conditional_interrupt_allows_identical_active_write_roots_only(&runtime, store.as_ref())
        .await?;
    conditional_interruption_is_scoped(&runtime, store.as_ref()).await?;
    for with_reference in [false, true] {
        // A real Session reference forces PostgreSQL's general transactional
        // path, while the other case also validates its optimized admission.
        let label = if with_reference {
            "referenced"
        } else {
            "ordinary"
        };
        let session = session(&runtime, label).await?;
        let first_request = request(&format!("{label}-first"), None);
        assert_eq!(
            first_request.activation.dispatch_mode,
            Some(morphz::memory::MessageDispatchMode::Interrupt),
            "Keep the real composer default interrupt"
        );
        let first = session
            .send_io_as_principal(first_request.clone(), PRINCIPAL)
            .await?;
        let first_snapshot = first.payload["session_io"].clone();
        let old_thread = store.get_thread_by_root(&first.id).await?.unwrap();
        let activation = running(store.as_ref(), &session, &first).await?;
        let mut second_request = request(
            &format!("{label}-second"),
            with_reference.then_some(session.id()),
        );
        second_request.activation.reasoning_effort = Some("high".into());
        second_request.activation.response_annotations =
            Some(morphz::response_annotations::Protocol::On);
        let second = session
            .send_io_as_principal(second_request.clone(), PRINCIPAL)
            .await?;
        assert_eq!(second.event_type, "session_message");
        let accepted: AcceptedInput = serde_json::from_value(second.payload["session_io"].clone())?;
        assert_eq!(
            accepted.request, second_request,
            "Typed request is immutable at acceptance"
        );
        let replacement = store.get_thread_by_root(&second.id).await?.unwrap();
        assert_ne!(replacement.id, old_thread.id);
        assert_eq!(replacement.generation, 1);
        assert_eq!(replacement.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(
            replacement.response_annotations,
            morphz::response_annotations::Protocol::On
        );
        assert_eq!(
            replacement.initiating_principal_id.as_deref(),
            Some(PRINCIPAL)
        );
        assert_eq!(
            store
                .get_thread_activation(&activation)
                .await?
                .unwrap()
                .status,
            ThreadActivationStatus::Cancelled
        );
        assert_eq!(
            store.get_thread(&old_thread.id).await?.unwrap().lifecycle,
            ThreadLifecycle::Cancelled
        );
        let replayed = store
            .list_context_thread_signals(CONTEXT, Some(ThreadSignalStatus::Pending))
            .await?
            .into_iter()
            .filter(|signal| signal.thread_id == replacement.id)
            .collect::<Vec<_>>();
        assert_eq!(
            replayed
                .iter()
                .map(|signal| signal.event_id.as_str())
                .collect::<Vec<_>>(),
            vec![first.id.as_str(), second.id.as_str()],
            "Original input receipt must be replayed once in order"
        );
        assert!(store.list_activation_signals(&activation).await?.is_empty());
        assert_eq!(
            store
                .message_event_id(session.id(), &first_request.client_message_id)
                .await?
                .as_deref(),
            Some(first.id.as_str()),
            "Interrupt must not rewrite the original idempotency receipt"
        );
        assert_eq!(
            session
                .send_io_as_principal(second_request.clone(), PRINCIPAL)
                .await?
                .id,
            second.id
        );
        assert_eq!(
            session
                .send_io_as_principal(first_request, PRINCIPAL)
                .await?
                .payload["session_io"],
            first_snapshot
        );
        let threads = store.list_context_threads(CONTEXT, true).await?;
        assert_eq!(
            threads
                .iter()
                .filter(|thread| thread.session_id == session.id())
                .count(),
            2,
            "Retries may not duplicate either root"
        );

        // Typed messages must not be merged into an unrelated queued/pending
        // root by broadening the legacy user_message batching probes.
        let mut third_request = request(&format!("{label}-third"), None);
        third_request.activation = second_request.activation.clone();
        let third = session
            .send_io_as_principal(third_request.clone(), PRINCIPAL)
            .await?;
        assert_ne!(
            store.get_thread_by_root(&third.id).await?.unwrap().id,
            replacement.id
        );
        let mut other_format = request(&format!("{label}-data"), None);
        other_format.activation = third_request.activation;
        other_format.message.format.id = "test.distinct-format".into();
        other_format.message.validation = "generic".into();
        let data = session
            .send_io_as_principal(other_format.clone(), PRINCIPAL)
            .await?;
        assert_ne!(
            store.get_thread_by_root(&data.id).await?.unwrap().id,
            store.get_thread_by_root(&third.id).await?.unwrap().id
        );
        let data_snapshot: AcceptedInput =
            serde_json::from_value(data.payload["session_io"].clone())?;
        assert_eq!(data_snapshot.request, other_format);
        let rejected = session
            .send_io_as_principal(
                request(&format!("{label}-forbidden"), None),
                "unbound-principal",
            )
            .await
            .unwrap_err();
        assert_eq!(rejected.status(), 403);
        assert!(store
            .message_event_id(session.id(), &format!("{label}-forbidden"))
            .await?
            .is_none());
    }

    for typed_first in [true, false] {
        let label = if typed_first {
            "typed-to-legacy"
        } else {
            "legacy-to-typed"
        };
        let mixed = session(&runtime, label).await?;
        let typed = if typed_first {
            Some(
                mixed
                    .send_io_as_principal(request(&format!("{label}-typed"), None), PRINCIPAL)
                    .await?,
            )
        } else {
            None
        };
        mixed
            .send_as_principal(
                "Synthetic legacy input",
                "Human",
                PRINCIPAL,
                Some(format!("{label}-legacy")),
            )
            .await?;
        let typed = if let Some(typed) = typed {
            typed
        } else {
            mixed
                .send_io_as_principal(request(&format!("{label}-typed"), None), PRINCIPAL)
                .await?
        };
        let legacy_id = store
            .message_event_id(mixed.id(), &format!("{label}-legacy"))
            .await?
            .unwrap();
        let legacy_thread = store.get_thread_by_root(&legacy_id).await?.unwrap();
        let typed_thread = store.get_thread_by_root(&typed.id).await?.unwrap();
        assert_ne!(
            legacy_thread.id, typed_thread.id,
            "Legacy and typed pending formats must not coalesce"
        );
        for thread in [legacy_thread, typed_thread] {
            let signals = store
                .list_context_thread_signals(CONTEXT, Some(ThreadSignalStatus::Pending))
                .await?
                .into_iter()
                .filter(|signal| signal.thread_id == thread.id)
                .collect::<Vec<_>>();
            assert_eq!(
                signals.len(),
                1,
                "Each protocol retains its own original input Signal"
            );
        }
    }

    let execution = session(&runtime, "released-execution").await?;
    let first = execution
        .send_io_as_principal(request("released-first", None), PRINCIPAL)
        .await?;
    let thread = store.get_thread_by_root(&first.id).await?.unwrap();
    let activation = running(store.as_ref(), &execution, &first).await?;
    assert!(
        store
            .release_dialogue_turn_activation(&activation, chrono::Utc::now())
            .await?
    );
    let second = execution
        .send_io_as_principal(request("released-second", None), PRINCIPAL)
        .await?;
    assert_eq!(
        store
            .get_thread_activation(&activation)
            .await?
            .unwrap()
            .status,
        ThreadActivationStatus::Running
    );
    assert_eq!(
        store.get_thread(&thread.id).await?.unwrap().lifecycle,
        ThreadLifecycle::Open
    );
    assert_eq!(
        store.list_activation_signals(&activation).await?.len(),
        1,
        "Physical execution keeps its original input, without replay or cancellation"
    );
    assert_ne!(
        store.get_thread_by_root(&second.id).await?.unwrap().id,
        thread.id
    );
    let events = store
        .query(QueryFilter {
            session_id: Some(execution.id().into()),
            topic: Some("chat/user_message".into()),
            ..Default::default()
        })
        .await?;
    assert_eq!(events.len(), 2);
    Ok(())
}

#[tokio::test]
async fn sqlite_typed_io_default_interrupt_reuses_exact_replacement() -> Result<(), TestError> {
    let _ = tracing_subscriber::fmt().with_test_writer().try_init();
    let temp = TempDir::new()?;
    let store = Arc::new(SqliteStore::new(temp.path().join("typed.db").to_str().unwrap()).await?);
    assertions(store, temp.path()).await
}

#[tokio::test]
#[ignore = "Requires dedicated PostgreSQL; postgres-conformance runs --include-ignored"]
async fn postgres_typed_io_default_interrupt_reuses_exact_replacement() -> Result<(), TestError> {
    let database_url = std::env::var("MORPHZ_TEST_POSTGRES_URL")
        .map_err(|_| "PostgreSQL regression requires the isolated test environment preflight")?;
    let admin = sqlx::PgPool::connect(&database_url).await?;
    let schema = format!(
        "morphz_typed_interrupt_{}_{}",
        std::process::id(),
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap()
            .unsigned_abs()
    );
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await?;
    let separator = if database_url.contains('?') { '&' } else { '?' };
    let scoped = format!("{database_url}{separator}options=-csearch_path%3D{schema}");
    let store = Arc::new(PostgresStore::new(&scoped, 8).await?);
    let temp = TempDir::new()?;
    let result = assertions(store, temp.path()).await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await?;
    result
}
