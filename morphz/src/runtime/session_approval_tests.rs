use super::*;
#[path = "computer_approval_flow_tests.rs"]
mod computer_approval_flow;
use crate::approval_authority::stable_approval_identity;
use crate::llm::{Message, Response, ToolDefinition};
use crate::memory::{
    ApprovalFilter, ExecutionApprovalMutation, ExecutionRetrySafety, NewApprovalRequest,
    NewExecutionJob, SessionMountKind,
};
use crate::sdk::{MorphzSdk, SdkErrorCode};
use serde_json::json;

struct OfflineClient;
#[async_trait::async_trait]
impl Client for OfflineClient {
    async fn create_completion(
        &self,
        _: Vec<Message>,
        _: Vec<ToolDefinition>,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        panic!("approval contract tests must never call a Provider");
    }
}
fn principal(id: &str) -> PrincipalAssertion {
    PrincipalAssertion {
        principal_id: id.into(),
        provider_id: "test".into(),
        assurance: "test".into(),
        display_name: None,
    }
}
fn authority(session_id: &str, principal_id: &str) -> ApprovalDecisionAuthority {
    ApprovalDecisionAuthority {
        session_id: session_id.into(),
        principal_id: principal_id.into(),
    }
}

async fn fixture(store: Arc<dyn RuntimeStore>) -> (MorphzRuntime, MorphzSdk) {
    fixture_with_config(store, AppConfig::default()).await
}

async fn fixture_with_config(
    store: Arc<dyn RuntimeStore>,
    config: AppConfig,
) -> (MorphzRuntime, MorphzSdk) {
    let runtime = MorphzRuntime::builder(config, Arc::new(OfflineClient))
        .store("session-approval-test", store)
        .build()
        .await
        .unwrap();
    runtime
        .ensure_agent(NewAgent {
            id: "approval-agent".into(),
            title: "Test".into(),
            root_context_id: "approval-context".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "approval-context".into(),
            agent_id: "approval-agent".into(),
            title: "Test".into(),
        })
        .await
        .unwrap();
    (runtime.clone(), MorphzSdk::new(runtime))
}

async fn seed(
    runtime: &MorphzRuntime,
    suffix: &str,
    status: ApprovalStatus,
    scope: ApprovalScope,
) -> (ExecutionJobRecord, ApprovalRecord) {
    seed_operation(runtime, suffix, status, scope, None).await
}

async fn seed_operation(
    runtime: &MorphzRuntime,
    suffix: &str,
    status: ApprovalStatus,
    scope: ApprovalScope,
    computer_action: Option<&str>,
) -> (ExecutionJobRecord, ApprovalRecord) {
    let session_id = format!("session-{suffix}");
    runtime
        .create_session_for_principal(
            NewSession {
                id: session_id.clone(),
                agent_id: "approval-agent".into(),
                context_id: "approval-context".into(),
                parent_session_id: None,
                title: "Test".into(),
                mount_kind: SessionMountKind::ExistingContext,
            },
            principal("alice"),
        )
        .await
        .unwrap();
    let thread_id = format!("thread-{suffix}");
    let root_turn_id = format!("root-{suffix}");
    let store = &runtime.inner.store;
    store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::Off,
            model_alias: None,
            reasoning_effort: None,
            id: thread_id.clone(),
            agent_id: "approval-agent".into(),
            context_id: "approval-context".into(),
            session_id: session_id.clone(),
            initiating_principal_id: Some("alice".into()),
            root_turn_id: root_turn_id.clone(),
            kind: ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::legacy(),
        })
        .await
        .unwrap();
    let activation_id = format!("activation-{suffix}");
    store
        .ensure_thread_activation(NewThreadActivation {
            id: activation_id.clone(),
            agent_id: "approval-agent".into(),
            context_id: "approval-context".into(),
            session_id: session_id.clone(),
            initiating_principal_id: Some("alice".into()),
            trigger_event_id: format!("trigger-{suffix}"),
            trigger_sequence: 1,
            trigger_kind: "chat/user_message".into(),
            parent_activation_id: None,
            root_turn_id,
        })
        .await
        .unwrap();
    let (tool, request, action, requested, justification) = match computer_action {
        Some(verb) => (
            "computer_use",
            json!({"action": verb, "window": "52-400-123-456", "approval_scope": scope}),
            json!(ApprovalAction::ToolOperation {
                tool: "computer_use".into(),
                operation: format!("{verb}:52-400-123-456"),
                target: None,
            }),
            json!(CapabilityDelta::default()),
            "Inspect the selected application",
        ),
        None => (
            "exec",
            json!({"command":"printf test", "approval_scope": scope}),
            json!({"kind":"shell", "command":"printf test", "cwd":"/workspace"}),
            json!({"network":false, "write_roots":["/new-project"], "read_roots":[], "secret_env":[]}),
            "Write the requested project",
        ),
    };
    let job = NewExecutionJob {
        id: format!("job-{suffix}"),
        activation_id,
        thread_id,
        agent_id: "approval-agent".into(),
        context_id: "approval-context".into(),
        session_id,
        initiating_principal_id: Some("alice".into()),
        target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.into(),
        tool_call_id: format!("call-{suffix}"),
        tool_name: tool.into(),
        request,
        retry_safety: ExecutionRetrySafety::AtMostOnce,
        requires_approval: true,
    };
    let identity = stable_approval_identity(&job.id, &action, &requested, "policy-test").unwrap();
    let approval = NewApprovalRequest {
        id: identity.approval_id,
        job_id: job.id.clone(),
        request_digest: identity.request_digest,
        policy_digest: identity.policy_digest,
        action,
        requested,
        justification: justification.into(),
        pending_status: status,
    };
    let event = Event::new(format!("request-{suffix}"), "test".into(), "approval_requested".into(), "runtime/approval_requested".into(), json!({
        "approval_id":approval.id, "job_id":job.id, "request_digest":approval.request_digest, "policy_digest":approval.policy_digest,
        "activation_id":job.activation_id, "thread_id":job.thread_id, "context_id":job.context_id, "session_id":job.session_id,
        "tool_call_id":job.tool_call_id, "action":approval.action, "requested":approval.requested, "justification":approval.justification,
    }).as_object().unwrap().clone());
    match store
        .ensure_execution_job_with_approval(job, approval, &event)
        .await
        .unwrap()
    {
        ExecutionApprovalMutation::Created { job, approval } => (job, approval),
        other => panic!("unexpected seed: {other:?}"),
    }
}

async fn conformance(runtime: &MorphzRuntime, sdk: &MorphzSdk) {
    let (race_job, race_approval) = seed(
        runtime,
        "race",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    let actor = authority(&race_job.session_id, "alice");
    let store = &runtime.inner.store;
    let (allow, deny) = tokio::join!(
        store.commit_authorized_approval_decision(
            &race_approval.id,
            race_approval.revision,
            ApprovalResolution::Allow {
                rationale: "allow race".into(),
                risk_tags: vec![]
            },
            Some(actor.clone())
        ),
        store.commit_authorized_approval_decision(
            &race_approval.id,
            race_approval.revision,
            ApprovalResolution::Deny {
                rationale: "deny race".into(),
                risk_tags: vec![]
            },
            Some(actor)
        ),
    );
    let results = [allow.unwrap(), deny.unwrap()];
    assert_eq!(
        results
            .iter()
            .filter(|result| matches!(result.mutation, ApprovalMutation::Updated(_)))
            .count(),
        1
    );
    assert_eq!(
        results.iter().filter(|result| result.event_created).count(),
        1
    );
    assert_eq!(
        results
            .iter()
            .filter(|result| matches!(
                result.mutation,
                ApprovalMutation::Conflict { .. } | ApprovalMutation::Rejected { .. }
            ))
            .count(),
        1
    );
    let (job, approval) = seed(
        runtime,
        "normal",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    let alice = authority(&job.session_id, "alice");
    runtime
        .bind_session_principal(&job.session_id, principal("bob"))
        .await
        .unwrap();
    let list = sdk
        .session_pending_approvals("alice", &job.session_id)
        .await
        .unwrap();
    assert_eq!(list.approvals.len(), 1);
    assert!(!list.truncated);
    let view = &list.approvals[0];
    assert_eq!(
        view.available_scopes,
        vec![
            ApprovalScope::Once,
            ApprovalScope::Thread,
            ApprovalScope::Session,
            ApprovalScope::Principal
        ]
    );
    assert_eq!(
        view.requested.write_roots,
        vec![std::path::PathBuf::from("/new-project")]
    );
    assert_eq!(view.lease_duration_secs, Some(8 * 60 * 60));
    assert!(sdk
        .session_pending_approvals("bob", &job.session_id)
        .await
        .unwrap()
        .approvals
        .is_empty());
    assert_eq!(
        sdk.session_approval("bob", &job.session_id, &approval.id)
            .await
            .unwrap_err()
            .code,
        SdkErrorCode::NotFound
    );
    assert_eq!(
        sdk.session_pending_approvals("eve", &job.session_id)
            .await
            .unwrap_err()
            .code,
        SdkErrorCode::Forbidden
    );
    let allow = SessionApprovalCommand {
        expected_revision: approval.revision,
        decision: SessionApprovalChoice::AllowSession,
        app_interaction: false,
    };
    assert_eq!(
        sdk.decide_session_approval(
            &principal("bob"),
            &job.session_id,
            &approval.id,
            allow.clone()
        )
        .await
        .unwrap_err()
        .code,
        SdkErrorCode::NotFound
    );
    let wrong_revision = SessionApprovalCommand {
        expected_revision: approval.revision + 1,
        ..allow.clone()
    };
    assert_eq!(
        sdk.decide_session_approval(
            &principal("alice"),
            &job.session_id,
            &approval.id,
            wrong_revision
        )
        .await
        .unwrap_err()
        .code,
        SdkErrorCode::Conflict
    );
    assert!(matches!(
        runtime
            .inner
            .store
            .commit_authorized_approval_decision(
                &approval.id,
                approval.revision,
                ApprovalResolution::Allow {
                    rationale: "forged actor".into(),
                    risk_tags: vec![]
                },
                Some(authority(&job.session_id, "bob"))
            )
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::NotFound
    ));
    let allowed = sdk
        .decide_session_approval(
            &principal("alice"),
            &job.session_id,
            &approval.id,
            allow.clone(),
        )
        .await
        .unwrap();
    assert_eq!(allowed.status, ApprovalStatus::Allowed);
    assert!(allowed.available_scopes.is_empty());
    let replay = sdk
        .decide_session_approval(&principal("alice"), &job.session_id, &approval.id, allow)
        .await
        .unwrap();
    assert_eq!(replay.revision, allowed.revision);
    assert_eq!(
        sdk.decide_session_approval(
            &principal("alice"),
            &job.session_id,
            &approval.id,
            SessionApprovalCommand {
                expected_revision: allowed.revision,
                decision: SessionApprovalChoice::Deny,
                app_interaction: false,
            }
        )
        .await
        .unwrap_err()
        .code,
        SdkErrorCode::Conflict
    );
    assert!(sdk
        .session_pending_approvals("alice", &job.session_id)
        .await
        .unwrap()
        .approvals
        .is_empty());
    let record = runtime
        .inner
        .store
        .get_principal_approval(&alice, &approval.id)
        .await
        .unwrap()
        .unwrap();
    assert!(record
        .risk_tags
        .iter()
        .any(|tag| tag == capability_lease_scope_risk_tag(CapabilityLeaseScope::Session)));
    assert!(record
        .risk_tags
        .iter()
        .any(|tag| tag == CAPABILITY_LEASE_APPROVED_RISK_TAG));
    // Approval never changes the Session's preset into Full Access.
    assert_ne!(
        runtime
            .get_session(&job.session_id)
            .await
            .unwrap()
            .unwrap()
            .permission_mode,
        Some(crate::permission::PermissionMode::FullAccess)
    );

    for (suffix, choice, scope) in [
        (
            "once",
            SessionApprovalChoice::AllowOnce,
            ApprovalScope::Once,
        ),
        (
            "thread",
            SessionApprovalChoice::AllowThread,
            ApprovalScope::Thread,
        ),
        ("deny", SessionApprovalChoice::Deny, ApprovalScope::Thread),
    ] {
        let (job, approval) = seed(runtime, suffix, ApprovalStatus::PendingHuman, scope).await;
        let decision = SessionApprovalCommand {
            expected_revision: approval.revision,
            decision: choice,
            app_interaction: false,
        };
        let view = sdk
            .session_approval("alice", &job.session_id, &approval.id)
            .await
            .unwrap();
        if scope == ApprovalScope::Once {
            assert_eq!(view.available_scopes, vec![ApprovalScope::Once]);
        }
        let receipt = sdk
            .decide_session_approval(
                &principal("alice"),
                &job.session_id,
                &approval.id,
                decision.clone(),
            )
            .await
            .unwrap();
        assert_eq!(
            receipt.status,
            if choice == SessionApprovalChoice::Deny {
                ApprovalStatus::Denied
            } else {
                ApprovalStatus::Allowed
            }
        );
        assert_eq!(
            sdk.decide_session_approval(
                &principal("alice"),
                &job.session_id,
                &approval.id,
                decision
            )
            .await
            .unwrap()
            .revision,
            receipt.revision
        );
    }
    let (job, approval) = seed(
        runtime,
        "auto",
        ApprovalStatus::PendingAuto,
        ApprovalScope::Thread,
    )
    .await;
    assert!(sdk
        .session_pending_approvals("alice", &job.session_id)
        .await
        .unwrap()
        .approvals
        .is_empty());
    assert_eq!(
        sdk.decide_session_approval(
            &principal("alice"),
            &job.session_id,
            &approval.id,
            SessionApprovalCommand {
                expected_revision: approval.revision,
                decision: SessionApprovalChoice::Deny,
                app_interaction: false,
            }
        )
        .await
        .unwrap_err()
        .code,
        SdkErrorCode::Conflict
    );
    let (job, approval) = seed(
        runtime,
        "cancel",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    runtime
        .inner
        .store
        .commit_approval_cancellation(&approval.id, approval.revision, "test cancellation")
        .await
        .unwrap();
    assert_eq!(
        sdk.decide_session_approval(
            &principal("alice"),
            &job.session_id,
            &approval.id,
            SessionApprovalCommand {
                expected_revision: approval.revision,
                decision: SessionApprovalChoice::AllowOnce,
                app_interaction: false,
            }
        )
        .await
        .unwrap_err()
        .code,
        SdkErrorCode::Conflict
    );
    let (job, approval) = seed(
        runtime,
        "terminal",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    let thread = runtime
        .inner
        .store
        .get_thread(&job.thread_id)
        .await
        .unwrap()
        .unwrap();
    runtime
        .inner
        .store
        .control_thread(
            &thread.id,
            thread.revision,
            ThreadControlAction::Cancel,
            Some("test"),
            Some("test"),
        )
        .await
        .unwrap();
    assert!(runtime
        .inner
        .store
        .list_principal_pending_approvals(&authority(&job.session_id, "alice"), 100)
        .await
        .unwrap()
        .is_empty());
    assert!(matches!(
        runtime
            .inner
            .store
            .commit_authorized_approval_decision(
                &approval.id,
                approval.revision,
                ApprovalResolution::Allow {
                    rationale: "late".into(),
                    risk_tags: vec![]
                },
                Some(authority(&job.session_id, "alice"))
            )
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::Rejected { .. } | ApprovalMutation::Conflict { .. }
    ));
}

#[tokio::test]
async fn computer_use_sqlite_app_interaction_requires_explicit_thread_approval() {
    use crate::approval::{stable_capability_lease_id, APP_INTERACTION_TAG};
    use crate::orchestrator::orchestrator::{
        covering_capability_lease_grant, ensure_approved_capability_lease,
    };

    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let (runtime, sdk) = fixture(store.clone()).await;
    let services = DurableApprovalServices::new(
        runtime.inner.permissions.clone(),
        store.clone(),
        store.clone(),
        store.clone(),
        runtime.inner.human_approval_hub.clone(),
        true,
        runtime
            .inner
            .config
            .edge_execution
            .capability_leases_enabled,
        runtime
            .inner
            .config
            .edge_execution
            .capability_lease_ttl
            .as_secs(),
    );
    for (suffix, group) in [("app", true), ("exact", false)] {
        let (job, approval) = seed_operation(
            &runtime,
            suffix,
            ApprovalStatus::PendingHuman,
            ApprovalScope::Session,
            Some("focus"),
        )
        .await;
        let id = &approval.id;
        let view = sdk
            .session_approval("alice", &job.session_id, id)
            .await
            .unwrap();
        assert_eq!(view.requested_scope, ApprovalScope::Thread);
        assert_eq!(
            view.available_scopes,
            [
                ApprovalScope::Once,
                ApprovalScope::Thread,
                ApprovalScope::Principal,
            ]
        );
        let pending = runtime
            .get_pending_human_approval(id)
            .await
            .unwrap()
            .unwrap();
        let offer = pending.request.lease_offer.unwrap();
        assert_eq!(offer.scope, CapabilityLeaseScope::Thread);
        assert_eq!(offer.scope_id, job.thread_id);
        assert_eq!(
            offer.capabilities,
            ["computer_use:app_interaction:400-123-456"]
        );
        assert_eq!(offer.capability, "computer_use:focus:52-400-123-456");
        assert!(runtime
            .allow_scoped_approval(id, CapabilityLeaseScope::Session, "invalid".into(), group)
            .await
            .is_err());
        assert_eq!(
            sdk.decide_session_approval(
                &principal("alice"),
                &job.session_id,
                id,
                SessionApprovalCommand {
                    expected_revision: approval.revision,
                    decision: SessionApprovalChoice::AllowSession,
                    app_interaction: false,
                }
            )
            .await
            .unwrap_err()
            .code,
            SdkErrorCode::Conflict
        );
        let scope = CapabilityLeaseScope::Thread;
        for _ in 0..2 {
            if group {
                runtime
                    .allow_scoped_approval(id, scope, "allow".into(), true)
                    .await
                    .unwrap();
            } else {
                runtime
                    .allow_approval_capability_scope(id, scope, "allow".into())
                    .await
                    .unwrap();
            }
        }
        assert!(runtime
            .allow_scoped_approval(id, scope, "allow".into(), !group)
            .await
            .is_err());
        let record = store.get_approval(id).await.unwrap().unwrap();
        assert_eq!(record.status, ApprovalStatus::Allowed);
        assert_eq!(record.revision, approval.revision + 1);
        assert_eq!(
            record
                .risk_tags
                .iter()
                .any(|tag| tag == APP_INTERACTION_TAG),
            group
        );
        // Exercise the durable recovery path too. Rebuilding the offer must
        // never widen an older allow_thread decision to other operations.
        for _ in 0..2 {
            ensure_approved_capability_lease(&services, &record, Some(&offer), None)
                .await
                .unwrap();
        }
        let lease = runtime
            .inner
            .store
            .get_capability_lease(&stable_capability_lease_id(id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(lease.scope, scope);
        assert_eq!(lease.scope_id, job.thread_id);
        assert_eq!(
            lease.capabilities,
            if group {
                offer.capabilities
            } else {
                vec![offer.capability]
            }
        );
        let thread = runtime
            .inner
            .store
            .get_thread(&job.thread_id)
            .await
            .unwrap()
            .unwrap();
        let target = runtime
            .inner
            .store
            .get_execution_target(&job.target_id)
            .await
            .unwrap()
            .unwrap();
        for (operation, owner, covered) in [
            ("focus:52-400-123-456", "alice", true),
            ("click:53-400-123-456", "alice", group),
            ("observe:53-400-123-456", "alice", group),
            ("click:53-400-123-457", "alice", false),
            ("click:53-401-123-456", "alice", false),
            ("click:53-400-123-456", "bob", false),
            ("type:52-400-123-456", "alice", false),
        ] {
            let requirement = ApprovalRequirement {
                action: ApprovalAction::ToolOperation {
                    tool: "computer_use".into(),
                    operation: operation.into(),
                    target: None,
                },
                requested: CapabilityDelta::default(),
                requested_scope: ApprovalScope::Thread,
                justification: "test".into(),
            };
            let grant = covering_capability_lease_grant(
                &services,
                &requirement,
                owner,
                &thread,
                None,
                &target,
            )
            .await
            .unwrap();
            assert_eq!(grant.is_some(), covered, "{suffix} {operation} {owner}");
        }
    }
}

#[tokio::test]
async fn computer_use_principal_scope_reuses_across_sessions_and_isolates_other_principals() {
    use crate::approval::{stable_capability_lease_id, APP_INTERACTION_TAG};
    use crate::memory::{CapabilityLeaseStore, ThreadStore};
    use crate::orchestrator::orchestrator::{
        covering_capability_lease_grant, ensure_approved_capability_lease,
    };

    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let (runtime, sdk) = fixture(store.clone()).await;
    let services = DurableApprovalServices::new(
        runtime.inner.permissions.clone(),
        store.clone(),
        store.clone(),
        store.clone(),
        runtime.inner.human_approval_hub.clone(),
        true,
        runtime
            .inner
            .config
            .edge_execution
            .capability_leases_enabled,
        runtime
            .inner
            .config
            .edge_execution
            .capability_lease_ttl
            .as_secs(),
    );
    let (job_a, approval_a) = seed_operation(
        &runtime,
        "principal-a",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Principal,
        Some("focus"),
    )
    .await;
    let (job_b, _) = seed_operation(
        &runtime,
        "principal-b",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Principal,
        Some("click"),
    )
    .await;
    let pending = runtime
        .get_pending_human_approval(&approval_a.id)
        .await
        .unwrap()
        .unwrap();
    let offer = pending.request.lease_offer.unwrap();

    // Approve via SessionApprovalCommand with AllowPrincipal + app_interaction: true
    let decided = sdk
        .decide_session_approval(
            &principal("alice"),
            &job_a.session_id,
            &approval_a.id,
            SessionApprovalCommand {
                expected_revision: approval_a.revision,
                decision: SessionApprovalChoice::AllowPrincipal,
                app_interaction: true,
            },
        )
        .await
        .unwrap();
    assert_eq!(decided.status, ApprovalStatus::Allowed);

    let record = store.get_approval(&approval_a.id).await.unwrap().unwrap();
    assert!(record.risk_tags.iter().any(|t| t == APP_INTERACTION_TAG));
    ensure_approved_capability_lease(&services, &record, Some(&offer), None)
        .await
        .unwrap();

    let lease = store
        .get_capability_lease(&stable_capability_lease_id(&approval_a.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(lease.scope, CapabilityLeaseScope::Principal);
    assert_eq!(lease.scope_id, job_a.agent_id);
    assert_eq!(
        lease.capabilities,
        ["computer_use:app_interaction:400-123-456"]
    );

    let thread_b = store.get_thread(&job_b.thread_id).await.unwrap().unwrap();
    let target_b = store
        .get_execution_target(&job_b.target_id)
        .await
        .unwrap()
        .unwrap();
    for (operation, owner, covered) in [
        ("click:53-400-123-456", "alice", true),
        ("observe:53-400-123-456", "alice", true),
        ("click:53-400-123-457", "alice", false),
        ("click:53-401-123-456", "alice", false),
        ("click:53-400-123-456", "bob", false),
        ("type:52-400-123-456", "alice", false),
    ] {
        let requirement = ApprovalRequirement {
            action: ApprovalAction::ToolOperation {
                tool: "computer_use".into(),
                operation: operation.into(),
                target: None,
            },
            requested: CapabilityDelta::default(),
            requested_scope: ApprovalScope::Thread,
            justification: "cross-session test".into(),
        };
        let grant = covering_capability_lease_grant(
            &services,
            &requirement,
            owner,
            &thread_b,
            None,
            &target_b,
        )
        .await
        .unwrap();
        assert_eq!(grant.is_some(), covered, "{operation} {owner}");
    }
}

#[tokio::test]
async fn computer_use_sqlite_auto_once_and_observe_cannot_grant_app_interaction() {
    use crate::approval::APP_INTERACTION_TAG;
    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let (runtime, _) = fixture(store.clone()).await;
    for (suffix, status, scope, verb) in [
        (
            "auto-focus",
            ApprovalStatus::PendingAuto,
            ApprovalScope::Thread,
            "focus",
        ),
        (
            "once-focus",
            ApprovalStatus::PendingHuman,
            ApprovalScope::Once,
            "focus",
        ),
        (
            "read",
            ApprovalStatus::PendingHuman,
            ApprovalScope::Thread,
            "observe",
        ),
    ] {
        let (_, approval) = seed_operation(&runtime, suffix, status, scope, Some(verb)).await;
        let id = &approval.id;
        assert!(runtime
            .allow_scoped_approval(id, CapabilityLeaseScope::Thread, "invalid".into(), true)
            .await
            .is_err());
        if scope == ApprovalScope::Once {
            assert!(runtime
                .allow_approval_capability_scope(id, CapabilityLeaseScope::Thread, "invalid".into())
                .await
                .is_err());
        }
        let once = || ApprovalDecision::AllowOnce {
            rationale: "one operation".into(),
            risk_tags: vec![
                APP_INTERACTION_TAG.into(),
                CAPABILITY_LEASE_APPROVED_RISK_TAG.into(),
            ],
        };
        if status == ApprovalStatus::PendingAuto {
            assert!(runtime.decide_approval(id, once()).await.is_err());
            let record = store.get_approval(id).await.unwrap().unwrap();
            assert_eq!(record.revision, approval.revision);
            assert_eq!(record.status, ApprovalStatus::PendingAuto);
            continue;
        }
        runtime.decide_approval(id, once()).await.unwrap();
        runtime.decide_approval(id, once()).await.unwrap();
        let record = store.get_approval(id).await.unwrap().unwrap();
        assert_eq!(record.status, ApprovalStatus::Allowed);
        assert_eq!(record.revision, approval.revision + 1);
        assert!(record.risk_tags.is_empty());
        assert!(runtime
            .allow_scoped_approval(id, CapabilityLeaseScope::Thread, "upgrade".into(), true)
            .await
            .is_err());
    }
}

#[tokio::test]
async fn delayed_human_approval_starts_its_finite_lifetime_at_the_durable_decision() {
    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let raw = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(db.path()))
        .await
        .unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let (runtime, sdk) = fixture(store.clone()).await;
    let (job, approval) = seed(
        &runtime,
        "delayed",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    let old = chrono::Utc::now() - chrono::Duration::days(2);
    sqlx::query("UPDATE approval_requests SET created_at = ? WHERE id = ?")
        .bind(old.to_rfc3339())
        .bind(&approval.id)
        .execute(&raw)
        .await
        .unwrap();
    let pending = runtime.pending_approvals().await;
    let request = pending
        .iter()
        .find(|pending| pending.request.approval_id == approval.id)
        .unwrap();
    assert_eq!(
        request.request.lease_offer.as_ref().unwrap().duration_secs,
        8 * 60 * 60
    );
    assert_eq!(
        serde_json::to_value(&pending).unwrap(),
        serde_json::to_value(runtime.pending_approvals().await).unwrap(),
        "reading an offer must not renew it or change its confirmation fingerprint"
    );
    let page = sdk
        .session_pending_approvals("alice", &job.session_id)
        .await
        .unwrap();
    assert!(page.approvals[0]
        .available_scopes
        .contains(&ApprovalScope::Session));
    let command = SessionApprovalCommand {
        expected_revision: approval.revision,
        decision: SessionApprovalChoice::AllowSession,
        app_interaction: false,
    };
    let receipt = sdk
        .decide_session_approval(
            &principal("alice"),
            &job.session_id,
            &approval.id,
            command.clone(),
        )
        .await
        .unwrap();
    let decided = store.get_approval(&approval.id).await.unwrap().unwrap();
    assert_eq!(
        approved_capability_lease_duration(&decided.risk_tags).unwrap(),
        Some(8 * 60 * 60)
    );
    let expiry = crate::approval::capability_lease_expires_at(&decided)
        .unwrap()
        .unwrap();
    assert_eq!(
        expiry,
        decided.decided_at.unwrap() + chrono::Duration::hours(8)
    );
    assert!(expiry > chrono::Utc::now());
    let (_, once) = seed(
        &runtime,
        "once-duration",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    runtime
        .decide_approval(
            &once.id,
            ApprovalDecision::AllowOnce {
                rationale: "TEST exact operation only".into(),
                risk_tags: vec![
                    CAPABILITY_LEASE_APPROVED_RISK_TAG.into(),
                    "capability-lease-scope:session".into(),
                    "capability-lease-duration-secs:999999".into(),
                    "explanation".into(),
                ],
            },
        )
        .await
        .unwrap();
    let once = store.get_approval(&once.id).await.unwrap().unwrap();
    assert_eq!(once.risk_tags, vec!["explanation"]);
    assert_eq!(
        crate::approval::capability_lease_expires_at(&once).unwrap(),
        None
    );
    let (_, operator_approval) = seed(
        &runtime,
        "operator-duration",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    runtime
        .allow_approval_session_capability(
            &operator_approval.id,
            "TEST explicit Human decision".into(),
        )
        .await
        .unwrap();
    let operator_record = store
        .get_approval(&operator_approval.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        operator_record.risk_tags,
        bind_capability_lease_duration(operator_record.risk_tags.clone(), 8 * 60 * 60),
        "waking the Reviewer must preserve the exact committed decision, including tag order"
    );
    // A later process/config cannot restart or enlarge this already approved lifetime.
    drop(sdk);
    drop(runtime);
    let mut config = AppConfig::default();
    config.edge_execution.capability_lease_ttl =
        crate::config::HumanDuration::from_secs(48 * 60 * 60);
    let (_, restored) = fixture_with_config(store.clone(), config).await;
    let replay = restored
        .decide_session_approval(&principal("alice"), &job.session_id, &approval.id, command)
        .await
        .unwrap();
    assert_eq!(receipt.revision, replay.revision);
    let record = store.get_approval(&approval.id).await.unwrap().unwrap();
    assert_eq!(
        crate::approval::capability_lease_expires_at(&record)
            .unwrap()
            .unwrap(),
        expiry
    );
    // Previously issued grants keep their stored expiry; old decisions cannot
    // recreate them with the current configuration's potentially longer TTL.
    let mut previous = record;
    previous
        .risk_tags
        .retain(|tag| !tag.starts_with("capability-lease-duration-secs:"));
    assert_eq!(
        crate::approval::capability_lease_expires_at(&previous).unwrap(),
        None
    );
    let mut expired = decided;
    expired.decided_at = Some(old);
    assert!(
        crate::approval::capability_lease_expires_at(&expired)
            .unwrap()
            .unwrap()
            < chrono::Utc::now()
    );
    let tags =
        bind_capability_lease_duration(vec!["capability-lease-duration-secs:999999".into()], 300);
    assert_eq!(
        approved_capability_lease_duration(&tags).unwrap(),
        Some(300)
    );
    assert!(
        approved_capability_lease_duration(&["capability-lease-duration-secs:0".into()]).is_err()
    );
    assert!(approved_capability_lease_duration(&[
        "capability-lease-duration-secs:300".into(),
        "capability-lease-duration-secs:400".into()
    ])
    .is_err());
    raw.close().await;
}

#[tokio::test]
async fn session_approval_sqlite_contract_and_recovery() {
    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let raw = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(db.path()))
        .await
        .unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let (runtime, sdk) = fixture(store.clone()).await;
    conformance(&runtime, &sdk).await;
    let (job, approval) = seed(
        &runtime,
        "revoke",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    let actor = authority(&job.session_id, "alice");
    sqlx::query("UPDATE session_principal_bindings SET unbound_at = 'test' WHERE session_id = ? AND principal_id = 'alice'")
        .bind(&job.session_id).execute(&raw).await.unwrap();
    assert!(store
        .get_principal_approval(&actor, &approval.id)
        .await
        .unwrap()
        .is_none());
    assert!(matches!(
        store
            .commit_authorized_approval_decision(
                &approval.id,
                approval.revision,
                ApprovalResolution::Deny {
                    rationale: "late".into(),
                    risk_tags: vec![]
                },
                Some(actor)
            )
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::NotFound
    ));
    // Even an exact replay must re-check current participation.
    let normal = store
        .get_execution_job("job-normal")
        .await
        .unwrap()
        .unwrap();
    let record = store
        .list_approvals(ApprovalFilter {
            job_id: Some(normal.id),
            ..Default::default()
        })
        .await
        .unwrap()
        .remove(0);
    sqlx::query("UPDATE session_principal_bindings SET unbound_at = 'test' WHERE session_id = 'session-normal' AND principal_id = 'alice'")
        .execute(&raw).await.unwrap();
    assert!(matches!(
        store
            .commit_authorized_approval_decision(
                &record.id,
                record.revision,
                ApprovalResolution::Allow {
                    rationale: record.rationale.unwrap(),
                    risk_tags: record.risk_tags
                },
                Some(authority("session-normal", "alice"))
            )
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::NotFound
    ));
    let (job, approval) = seed(
        &runtime,
        "restart",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    drop(sdk);
    drop(runtime);
    raw.close().await;
    drop(store);
    let restored = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let (_, sdk) = fixture(restored.clone()).await;
    assert_eq!(
        sdk.session_pending_approvals("alice", &job.session_id)
            .await
            .unwrap()
            .approvals[0]
            .id,
        approval.id
    );
    let command = SessionApprovalCommand {
        expected_revision: approval.revision,
        decision: SessionApprovalChoice::AllowOnce,
        app_interaction: false,
    };
    let receipt = sdk
        .decide_session_approval(
            &principal("alice"),
            &job.session_id,
            &approval.id,
            command.clone(),
        )
        .await
        .unwrap();
    let receipt2 = sdk
        .decide_session_approval(&principal("alice"), &job.session_id, &approval.id, command)
        .await
        .unwrap();
    assert_eq!(receipt.revision, receipt2.revision);
    let claimed = restored
        .claim_execution_job_with_grant(
            &job.id,
            job.revision,
            &approval.id,
            receipt.revision,
            "restored-worker",
            "claim-once",
            chrono::Utc::now() + chrono::Duration::minutes(1),
        )
        .await
        .unwrap();
    assert!(
        matches!(claimed, ExecutionApprovalMutation::Updated { job, .. } if job.status == ExecutionJobStatus::Running)
    );
}

#[tokio::test]
#[ignore = "requires an explicitly configured isolated PostgreSQL test database"]
async fn session_approval_postgres_contract() {
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").expect("isolated PostgreSQL URL required");
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    let schema = format!(
        "approval_test_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap()
    );
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    let scoped = format!("{url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
    let store = Arc::new(PostgresStore::new(&scoped, 4).await.unwrap());
    let (runtime, sdk) = fixture(store.clone()).await;
    conformance(&runtime, &sdk).await;
    let (job, approval) = seed(
        &runtime,
        "revoke",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
    )
    .await;
    sqlx::query("UPDATE session_principal_bindings SET unbound_at = 'test' WHERE session_id = $1 AND principal_id = 'alice'")
        .bind(&job.session_id).execute(store.pool()).await.unwrap();
    assert!(matches!(
        store
            .commit_authorized_approval_decision(
                &approval.id,
                approval.revision,
                ApprovalResolution::Deny {
                    rationale: "late".into(),
                    risk_tags: vec![]
                },
                Some(authority(&job.session_id, "alice"))
            )
            .await
            .unwrap()
            .mutation,
        ApprovalMutation::NotFound
    ));
    drop(sdk);
    drop(runtime);
    store.pool().close().await;
    drop(store);
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

#[test]
fn session_approval_command_rejects_identity_and_capability_injection() {
    for extra in [
        json!({"principal_id":"bob"}),
        json!({"requested":{"write_roots":["/"]}}),
        json!({"risk_tags":["full_access"]}),
    ] {
        let mut command = json!({"expected_revision":1, "decision":"allow_once"});
        command
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert!(serde_json::from_value::<SessionApprovalCommand>(command).is_err());
    }
    assert!(serde_json::from_value::<SessionApprovalCommand>(
        json!({"expected_revision":1,"decision":"full_access"})
    )
    .is_err());
}

#[tokio::test]
async fn approval_lease_offer_matches_covering_lease_when_session_or_request_mode_differs() {
    use crate::approval::CapabilityDelta;
    use crate::event::{Event, TYPE_USER_MESSAGE};
    use crate::memory::{
        CapabilityLeaseFilter, CapabilityLeaseStore, EventStore, ExecutionTargetKind,
        ExecutionTargetRegistration, ExecutionTargetStatus, SessionDirectoryStore, ThreadStore,
    };
    use crate::orchestrator::orchestrator::{
        covering_capability_lease_grant, ensure_approved_capability_lease, DurableApprovalServices,
    };
    use crate::permission::{ApprovalRequirement, PermissionMode, CURRENT_REQUEST_PERMISSION_MODE};

    let db = tempfile::NamedTempFile::new().unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::AutoReview;
    let (runtime, sdk) = fixture_with_config(store.clone(), config).await;

    let (job, approval) = seed_operation(
        &runtime,
        "mode-override",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Thread,
        None,
    )
    .await;
    // Session overrides standing permission mode relative to startup AutoReview.
    store
        .update_session(
            &job.session_id,
            crate::memory::SessionUpdate {
                permission_mode: Some(Some(PermissionMode::RequestApproval)),
                sandbox_mode: None,
                default_target_id: None,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    runtime
        .inner
        .permissions
        .set_session_permission_mode(&job.session_id, Some(PermissionMode::RequestApproval));

    // Request also carries explicit per-request mode (RequestApproval).
    let mut payload = serde_json::Map::new();
    payload.insert("context_id".into(), json!(job.context_id));
    payload.insert("session_id".into(), json!(job.session_id));
    payload.insert("principal_id".into(), json!("alice"));
    payload.insert(
        "request_permission_mode".into(),
        json!(PermissionMode::RequestApproval),
    );
    store
        .append(Event::new(
            "root-mode-override".to_string(),
            "User-alice".into(),
            TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            payload,
        ))
        .await
        .unwrap();

    let pending = runtime
        .get_pending_approval(&approval.id)
        .await
        .unwrap()
        .unwrap();
    let offer = pending
        .request
        .lease_offer
        .expect("pending request should carry a CapabilityLeaseOffer");

    let view = sdk
        .session_approval("alice", &job.session_id, &approval.id)
        .await
        .unwrap();
    assert!(view.available_scopes.contains(&ApprovalScope::Thread));

    sdk.decide_session_approval(
        &principal("alice"),
        &job.session_id,
        &approval.id,
        SessionApprovalCommand {
            expected_revision: approval.revision,
            decision: SessionApprovalChoice::AllowThread,
            app_interaction: false,
        },
    )
    .await
    .unwrap();

    let services = DurableApprovalServices::new(
        Arc::clone(&runtime.inner.permissions),
        Arc::clone(&runtime.inner.store) as Arc<dyn crate::memory::ApprovalStore>,
        Arc::clone(&runtime.inner.store) as Arc<dyn crate::memory::ExecutionApprovalStore>,
        Arc::clone(&runtime.inner.store) as Arc<dyn crate::memory::CapabilityLeaseStore>,
        runtime.inner.human_approval_hub.clone(),
        true,
        true,
        runtime
            .inner
            .config
            .edge_execution
            .capability_lease_ttl
            .as_secs(),
    );
    let record = store.get_approval(&approval.id).await.unwrap().unwrap();
    ensure_approved_capability_lease(&services, &record, Some(&offer), None)
        .await
        .unwrap();
    let thread = store.get_thread(&job.thread_id).await.unwrap().unwrap();
    let target = store
        .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
        .await
        .unwrap()
        .unwrap_or_else(|| {
            let reg = ExecutionTargetRegistration {
                id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.into(),
                owner_principal_id: None,
                provider_node_id: None,
                kind: ExecutionTargetKind::InProcessLocal,
                name: "default".into(),
                status: ExecutionTargetStatus::Online,
                platform: None,
                workspace_root: Some("/workspace".into()),
                capabilities: vec!["exec".into()],
                metadata: serde_json::json!({}),
                policy_digest: "".into(),
                last_seen_at: None,
            };
            crate::memory::ExecutionTargetRecord {
                id: reg.id,
                revision: 1,
                owner_principal_id: reg.owner_principal_id,
                provider_node_id: reg.provider_node_id,
                kind: reg.kind,
                name: reg.name,
                status: reg.status,
                platform: reg.platform,
                workspace_root: reg.workspace_root,
                capabilities: reg.capabilities,
                metadata: reg.metadata,
                policy_digest: reg.policy_digest,
                last_seen_at: reg.last_seen_at,
                created_at: chrono::Utc::now(),
                updated_at: chrono::Utc::now(),
            }
        });
    let requirement = ApprovalRequirement {
        action: ApprovalAction::Shell {
            command: "printf again".into(),
            cwd: "/workspace".into(),
        },
        requested: CapabilityDelta {
            write_roots: vec!["/new-project".into()],
            ..CapabilityDelta::default()
        },
        justification: "Follow-up write in approved thread".into(),
        requested_scope: ApprovalScope::Thread,
    };

    let matched = CURRENT_REQUEST_PERMISSION_MODE
        .scope(
            (
                job.session_id.clone(),
                Some(PermissionMode::RequestApproval),
            ),
            crate::tool::CURRENT_SESSION_ID.scope(
                job.session_id.clone(),
                covering_capability_lease_grant(
                    &services,
                    &requirement,
                    "alice",
                    &thread,
                    None,
                    &target,
                ),
            ),
        )
        .await
        .unwrap();
    assert!(
        matched.is_some(),
        "approved Thread lease must match subsequent request under overridden session/request mode"
    );

    // Negative checks: unrelated principal must not match, and revoking lease removes coverage.
    let foreign = CURRENT_REQUEST_PERMISSION_MODE
        .scope(
            (
                job.session_id.clone(),
                Some(PermissionMode::RequestApproval),
            ),
            crate::tool::CURRENT_SESSION_ID.scope(
                job.session_id.clone(),
                covering_capability_lease_grant(
                    &services,
                    &requirement,
                    "bob",
                    &thread,
                    None,
                    &target,
                ),
            ),
        )
        .await
        .unwrap();
    assert!(foreign.is_none());

    let leases = store
        .list_capability_leases(CapabilityLeaseFilter {
            session_id: Some(job.session_id.clone()),
            ..CapabilityLeaseFilter::default()
        })
        .await
        .unwrap();
    assert_eq!(leases.len(), 1);
    store
        .revoke_capability_lease(&leases[0].id, leases[0].revision, "test revoke")
        .await
        .unwrap();
    let after_revoke = CURRENT_REQUEST_PERMISSION_MODE
        .scope(
            (
                job.session_id.clone(),
                Some(PermissionMode::RequestApproval),
            ),
            crate::tool::CURRENT_SESSION_ID.scope(
                job.session_id.clone(),
                covering_capability_lease_grant(
                    &services,
                    &requirement,
                    "alice",
                    &thread,
                    None,
                    &target,
                ),
            ),
        )
        .await
        .unwrap();
    assert!(after_revoke.is_none());
}

#[tokio::test]
async fn principal_scoped_capability_lease_reuses_across_sessions_isolates_principals_and_revokes_globally(
) {
    use crate::memory::{
        ExecutionTargetStore, NewSession, NewThread, SessionDirectoryStore, ThreadStore,
        ThreadSupervision,
    };
    use crate::orchestrator::orchestrator::{
        covering_capability_lease_grant, ensure_approved_capability_lease, DurableApprovalServices,
    };
    use crate::permission::{ApprovalRequirement, PermissionMode, CURRENT_REQUEST_PERMISSION_MODE};

    let db = tempfile::NamedTempFile::new().unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let mut config = AppConfig::default();
    config.permissions.mode = PermissionMode::RequestApproval;
    let (runtime, sdk) = fixture_with_config(store.clone(), config).await;

    let (job_a, approval) = seed_operation(
        &runtime,
        "principal-lease-a",
        ApprovalStatus::PendingHuman,
        ApprovalScope::Session,
        None,
    )
    .await;
    let pending = runtime
        .get_pending_approval(&approval.id)
        .await
        .unwrap()
        .unwrap();
    let offer = pending
        .request
        .lease_offer
        .expect("pending request should carry a CapabilityLeaseOffer");

    let view = sdk
        .session_approval("alice", &job_a.session_id, &approval.id)
        .await
        .unwrap();
    assert!(view.available_scopes.contains(&ApprovalScope::Principal));

    sdk.decide_session_approval(
        &principal("alice"),
        &job_a.session_id,
        &approval.id,
        SessionApprovalCommand {
            expected_revision: approval.revision,
            decision: SessionApprovalChoice::AllowPrincipal,
            app_interaction: false,
        },
    )
    .await
    .unwrap();

    let services = DurableApprovalServices::new(
        Arc::clone(&runtime.inner.permissions),
        Arc::clone(&runtime.inner.store) as Arc<dyn crate::memory::ApprovalStore>,
        Arc::clone(&runtime.inner.store) as Arc<dyn crate::memory::ExecutionApprovalStore>,
        Arc::clone(&runtime.inner.store) as Arc<dyn crate::memory::CapabilityLeaseStore>,
        runtime.inner.human_approval_hub.clone(),
        true,
        true,
        runtime
            .inner
            .config
            .edge_execution
            .capability_lease_ttl
            .as_secs(),
    );
    let record = store.get_approval(&approval.id).await.unwrap().unwrap();
    ensure_approved_capability_lease(&services, &record, Some(&offer), None)
        .await
        .unwrap();

    let thread_a = store.get_thread(&job_a.thread_id).await.unwrap().unwrap();
    let sess_b = store
        .create_session_for_principal(
            NewSession {
                id: "sess-principal-lease-b".into(),
                agent_id: thread_a.agent_id.clone(),
                context_id: thread_a.context_id.clone(),
                parent_session_id: None,
                title: "Session B".into(),
                mount_kind: SessionMountKind::ExistingContext,
            },
            "alice",
        )
        .await
        .unwrap();
    let thread_b = store
        .ensure_thread(NewThread {
            response_annotations: crate::response_annotations::Protocol::default(),
            model_alias: None,
            reasoning_effort: None,
            id: "thread-principal-lease-b".into(),
            agent_id: thread_a.agent_id.clone(),
            context_id: thread_a.context_id.clone(),
            session_id: sess_b.id.clone(),
            initiating_principal_id: Some("alice".into()),
            root_turn_id: "root-principal-lease-b".into(),
            kind: ThreadKind::DialogueTurn,
            executor_kind: "dialogue".into(),
            executor_id: None,
            target_id: None,
            supervision: ThreadSupervision::runtime("dialogue"),
        })
        .await
        .unwrap();
    let mut thread_other_agent = thread_b.clone();
    thread_other_agent.agent_id = "agent-other".into();

    let target = store
        .get_execution_target(crate::execution_target::DEFAULT_EXECUTION_TARGET_ID)
        .await
        .unwrap()
        .unwrap();
    let requirement = ApprovalRequirement {
        action: ApprovalAction::Shell {
            command: "printf again".into(),
            cwd: "/workspace".into(),
        },
        requested: CapabilityDelta {
            write_roots: vec!["/new-project".into()],
            ..CapabilityDelta::default()
        },
        justification: "Reuse across sessions".into(),
        requested_scope: ApprovalScope::Session,
    };

    // 1. Reused in Session B for same (agent_id, principal_id)
    let matched_b = CURRENT_REQUEST_PERMISSION_MODE
        .scope(
            (sess_b.id.clone(), Some(PermissionMode::RequestApproval)),
            crate::tool::CURRENT_SESSION_ID.scope(
                sess_b.id.clone(),
                covering_capability_lease_grant(
                    &services,
                    &requirement,
                    "alice",
                    &thread_b,
                    None,
                    &target,
                ),
            ),
        )
        .await
        .unwrap();
    assert!(
        matched_b.is_some(),
        "principal lease must reuse in Session B"
    );

    // 2. Denied for different principal
    let denied_bob = CURRENT_REQUEST_PERMISSION_MODE
        .scope(
            (sess_b.id.clone(), Some(PermissionMode::RequestApproval)),
            crate::tool::CURRENT_SESSION_ID.scope(
                sess_b.id.clone(),
                covering_capability_lease_grant(
                    &services,
                    &requirement,
                    "bob",
                    &thread_b,
                    None,
                    &target,
                ),
            ),
        )
        .await
        .unwrap();
    assert!(denied_bob.is_none());

    // 3. Denied for different agent
    let denied_agent = CURRENT_REQUEST_PERMISSION_MODE
        .scope(
            (sess_b.id.clone(), Some(PermissionMode::RequestApproval)),
            crate::tool::CURRENT_SESSION_ID.scope(
                sess_b.id.clone(),
                covering_capability_lease_grant(
                    &services,
                    &requirement,
                    "alice",
                    &thread_other_agent,
                    None,
                    &target,
                ),
            ),
        )
        .await
        .unwrap();
    assert!(denied_agent.is_none());

    // 4. Global principal revocation invalidates across BOTH sessions immediately
    let (revoked_count, has_more) = runtime
        .revoke_principal_capability_leases(&thread_a.agent_id, "alice", "global revoke", 500)
        .await
        .unwrap();
    assert_eq!(revoked_count, 1);
    assert!(!has_more);

    for (sid, thr) in [(&job_a.session_id, &thread_a), (&sess_b.id, &thread_b)] {
        let after = CURRENT_REQUEST_PERMISSION_MODE
            .scope(
                (sid.clone(), Some(PermissionMode::RequestApproval)),
                crate::tool::CURRENT_SESSION_ID.scope(
                    sid.clone(),
                    covering_capability_lease_grant(
                        &services,
                        &requirement,
                        "alice",
                        thr,
                        None,
                        &target,
                    ),
                ),
            )
            .await
            .unwrap();
        assert!(
            after.is_none(),
            "revoked principal lease must not match {sid}"
        );
    }
}
