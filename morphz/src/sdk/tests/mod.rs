use super::errors::classify_node_pairing_store_error;
use super::*;
use crate::config::AppConfig;
use crate::event::Event;
use crate::identity::PrincipalAssertion;
use crate::llm::{Client, Message, Response, ToolDefinition};
use crate::memory::{
    NewAgent, NewCognitiveContext, NewSession, NodePairingCodeError, QueryFilter, SessionMountKind,
    SessionStatus, SessionUpdate,
};
use crate::test_sqlite::TempSqliteDb;
use async_trait::async_trait;
use std::sync::Arc;

#[test]
fn conversation_event_page_includes_durable_stream_publications() {
    let filter = SessionEventsQuery {
        session_id: "session".into(),
        after_sequence: None,
        before_sequence: None,
        conversation_only: true,
        limit: 250,
    }
    .into_filter()
    .unwrap();
    assert!(filter
        .topics
        .contains(&"runtime/model_public_output".to_string()));
}

struct OfflineClient;

#[async_trait]
impl Client for OfflineClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, Box<dyn std::error::Error + Send + Sync>> {
        Err("offline".into())
    }
}

fn principal(id: &str) -> PrincipalAssertion {
    PrincipalAssertion {
        principal_id: id.to_string(),
        provider_id: "morphz-site".to_string(),
        assurance: "trusted-gateway".to_string(),
        display_name: Some(id.to_string()),
    }
}

async fn thread_family_sdk_fixture() -> (TempSqliteDb, MorphzSdk) {
    use crate::memory::{NewThread, ThreadKind, ThreadStore, ThreadSupervision};
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
        .database_path(database.path().to_str().unwrap())
        .build()
        .await
        .unwrap();
    runtime
        .ensure_agent(NewAgent {
            id: "family-sdk-agent".into(),
            title: "Family SDK".into(),
            root_context_id: "family-sdk-context".into(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "family-sdk-context".into(),
            agent_id: "family-sdk-agent".into(),
            title: "Family SDK".into(),
        })
        .await
        .unwrap();
    let sdk = MorphzSdk::new(runtime);
    for (session, owner) in [
        ("family-sdk-a", "family-owner-a"),
        ("family-sdk-b", "family-owner-b"),
    ] {
        sdk.create_session(
            principal(owner),
            NewSession {
                id: session.into(),
                agent_id: "family-sdk-agent".into(),
                context_id: "family-sdk-context".into(),
                parent_session_id: None,
                title: session.into(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();
    }
    let store = crate::memory::sqlite::SqliteStore::new(database.path().to_str().unwrap())
        .await
        .unwrap();
    for (id, parent) in [
        ("family-sdk-parent", None),
        ("family-sdk-child", Some("family-sdk-parent")),
    ] {
        store
            .ensure_thread(NewThread {
                response_annotations: crate::response_annotations::Protocol::Off,
                model_alias: None,
                reasoning_effort: None,
                id: id.into(),
                agent_id: "family-sdk-agent".into(),
                context_id: "family-sdk-context".into(),
                session_id: "family-sdk-a".into(),
                initiating_principal_id: None,
                root_turn_id: format!("root-{id}"),
                kind: ThreadKind::Execution,
                executor_kind: "self".into(),
                executor_id: None,
                target_id: None,
                supervision: parent.map_or_else(ThreadSupervision::legacy, |parent| {
                    ThreadSupervision::attached(parent, 1, "family-sdk-evaluation")
                }),
            })
            .await
            .unwrap();
    }
    (database, sdk)
}

#[tokio::test]
async fn thread_family_sdk_checks_exact_session_scope_and_limits() {
    let (_database, sdk) = thread_family_sdk_fixture().await;
    let family = sdk
        .session_thread_family("family-owner-a", "family-sdk-a", "family-sdk-parent", 64)
        .await
        .unwrap();
    assert_eq!(
        family
            .threads
            .iter()
            .map(|thread| thread.id.as_str())
            .collect::<Vec<_>>(),
        ["family-sdk-parent", "family-sdk-child"]
    );
    assert!(!family.has_more);
    assert_eq!(
        sdk.session_thread_family("family-owner-b", "family-sdk-a", "family-sdk-parent", 64)
            .await
            .unwrap_err()
            .code,
        SdkErrorCode::Forbidden
    );
    assert_eq!(
        sdk.session_thread_family("family-owner-b", "family-sdk-b", "family-sdk-parent", 64)
            .await
            .unwrap_err()
            .code,
        SdkErrorCode::NotFound
    );
    for limit in [0, 65] {
        assert_eq!(
            sdk.session_thread_family("family-owner-a", "family-sdk-a", "family-sdk-parent", limit)
                .await
                .unwrap_err()
                .code,
            SdkErrorCode::InvalidArgument
        );
    }
}

#[tokio::test]
async fn thread_family_sdk_rechecks_real_participation_after_read() {
    let (database, sdk) = thread_family_sdk_fixture().await;
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(database.path()))
        .await
        .unwrap();
    let read_runtime = &sdk.runtime;
    let read_pool = &pool;
    let error = sdk.session_thread_family_read("family-owner-a", "family-sdk-a", 64, |context_id| async move {
            let family = read_runtime.session_thread_family(&context_id, "family-sdk-a", "family-sdk-parent", 64).await?;
            assert_eq!(family.as_ref().unwrap().threads.len(), 2);
            let revoked = sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL")
                .bind(chrono::Utc::now().to_rfc3339()).bind("family-sdk-a").bind("family-owner-a")
                .execute(read_pool).await?;
            assert_eq!(revoked.rows_affected(), 1);
            Ok(family)
        }).await.unwrap_err();
    assert_eq!(error.code, SdkErrorCode::Forbidden);
    pool.close().await;
}

#[tokio::test]
async fn execution_records_sdk_rechecks_real_participation_after_bounded_read() {
    let (database, sdk) = thread_family_sdk_fixture().await;
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(database.path()))
        .await
        .unwrap();
    let read_runtime = &sdk.runtime;
    let read_pool = &pool;
    let error = sdk.session_execution_records_read("family-owner-a", "family-sdk-a", |context_id| async move {
            let page = read_runtime.session_execution_records(&context_id, "family-sdk-a", "family-owner-a",
                crate::runtime::ExecutionRecordsQuery {
                    thread_id: Some("family-sdk-parent".into()), include_descendants: true,
                    metadata_only: true, ..Default::default()
                }).await?;
            assert_eq!(page.threads.len(), 2);
            let revoked = sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL")
                .bind(chrono::Utc::now().to_rfc3339()).bind("family-sdk-a").bind("family-owner-a")
                .execute(read_pool).await?;
            assert_eq!(revoked.rows_affected(), 1);
            Ok(page)
        }).await.unwrap_err();
    assert_eq!(error.code, SdkErrorCode::Forbidden);
    pool.close().await;
}

#[test]
fn node_pairing_classifies_only_typed_code_failures_as_unauthorized() {
    let credential_error = classify_node_pairing_store_error(Box::new(NodePairingCodeError::new(
        crate::memory::NodePairingCodeErrorKind::Used,
    )));
    assert_eq!(credential_error.code, SdkErrorCode::Unauthorized);
    assert_eq!(
        credential_error.message,
        "Node pairing code has already been used"
    );

    let contention = classify_node_pairing_store_error(Box::new(std::io::Error::other(
        "error returned from database: (code: 5) database is locked",
    )));
    assert_eq!(contention.code, SdkErrorCode::Unavailable);
    assert_eq!(
        contention.message,
        "Edge pairing storage is temporarily unavailable; retry the same request"
    );
    assert!(!contention.message.contains("database is locked"));

    let unexpected = classify_node_pairing_store_error(Box::new(std::io::Error::other(
        "unexpected storage failure",
    )));
    assert_eq!(unexpected.code, SdkErrorCode::Internal);
}

#[tokio::test]
async fn principal_scoped_contract_rejects_cross_session_access() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
        .database_path(database.path().to_str().unwrap())
        .build()
        .await
        .unwrap();
    runtime
        .ensure_agent(NewAgent {
            id: "agent-sdk".to_string(),
            title: "SDK".to_string(),
            root_context_id: "context-sdk".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "context-sdk".to_string(),
            agent_id: "agent-sdk".to_string(),
            title: "SDK".to_string(),
        })
        .await
        .unwrap();
    runtime
        .create_session(NewSession {
            id: "session-legacy-unbound".to_string(),
            agent_id: "agent-sdk".to_string(),
            context_id: "context-sdk".to_string(),
            parent_session_id: None,
            title: "Legacy unbound".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
        .unwrap();
    let raw_pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(database.path()))
        .await
        .unwrap();
    sqlx::query("UPDATE session_principal_bindings SET unbound_at = ? WHERE session_id = ?")
        .bind(chrono::Utc::now().to_rfc3339())
        .bind("session-legacy-unbound")
        .execute(&raw_pool)
        .await
        .unwrap();
    raw_pool.close().await;

    let sdk = MorphzSdk::new(runtime);
    sdk.create_session(
        principal("principal-a"),
        NewSession {
            id: "session-a".to_string(),
            agent_id: "agent-sdk".to_string(),
            context_id: "context-sdk".to_string(),
            parent_session_id: None,
            title: "A".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        },
    )
    .await
    .unwrap();

    assert_eq!(
        sdk.list_sessions_page("principal-a", Default::default())
            .await
            .unwrap()
            .sessions
            .len(),
        1
    );
    let parent_error = sdk
        .create_session(
            principal("principal-b"),
            NewSession {
                id: "session-b-child".to_string(),
                agent_id: "agent-sdk".to_string(),
                context_id: "context-sdk".to_string(),
                parent_session_id: Some("session-a".to_string()),
                title: "B child".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(parent_error.code, SdkErrorCode::Forbidden);

    let error = sdk
        .get_session("principal-b", "session-a")
        .await
        .unwrap_err();
    assert_eq!(error.code, SdkErrorCode::Forbidden);

    let default_principal = sdk.default_principal();
    assert_eq!(default_principal.principal_id, "principal-default");
    assert_eq!(
        sdk.adopt_sessions_for_default_principal(default_principal.clone(), true)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        sdk.list_sessions_page(&default_principal.principal_id, Default::default())
            .await
            .unwrap()
            .sessions
            .len(),
        1
    );
    assert_eq!(
        sdk.list_sessions_page(&default_principal.principal_id, Default::default())
            .await
            .unwrap()
            .sessions[0]
            .id,
        "session-legacy-unbound"
    );
    assert_eq!(
        sdk.list_sessions_page("principal-a", Default::default())
            .await
            .unwrap()
            .sessions
            .len(),
        1
    );
}

#[tokio::test]
async fn session_directory_sdk_preserves_scope_and_explicit_continuation() {
    use crate::memory::{RuntimeDirectoryKind, RuntimeDirectoryQuery};
    let (_database, sdk) = thread_family_sdk_fixture().await;
    for index in 0..4 {
        sdk.create_session(
            principal("family-owner-a"),
            NewSession {
                id: format!("page-sdk-{index}"),
                agent_id: "family-sdk-agent".into(),
                context_id: "family-sdk-context".into(),
                parent_session_id: None,
                title: format!("Page {index}"),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();
    }
    let query = RuntimeDirectoryQuery {
        // A caller cannot use this shared query type to change the SDK's
        // selected directory or authenticated participant scope.
        kind: RuntimeDirectoryKind::Agents,
        principal_id: Some("family-owner-b".into()),
        context_id: Some("family-sdk-context".into()),
        limit: 2,
        ..Default::default()
    };
    let mut page = sdk
        .list_sessions_page("family-owner-a", query.clone())
        .await
        .unwrap();
    assert_eq!(page.sessions.len(), 2);
    assert!(page.has_more);
    assert!(page.next_cursor.is_some());
    assert!(page.agents.is_empty() && page.contexts.is_empty());
    let mut ids = Vec::new();
    for _ in 0..3 {
        ids.extend(page.sessions.iter().map(|session| session.id.clone()));
        if !page.has_more {
            break;
        }
        let cursor = page.next_cursor.take().expect("a continuation is explicit");
        page = sdk
            .list_sessions_page(
                "family-owner-a",
                RuntimeDirectoryQuery {
                    cursor: Some(cursor),
                    ..query.clone()
                },
            )
            .await
            .unwrap();
    }
    assert!(!page.has_more);
    assert!(page.next_cursor.is_none());
    ids.sort();
    assert_eq!(
        ids,
        [
            "family-sdk-a",
            "page-sdk-0",
            "page-sdk-1",
            "page-sdk-2",
            "page-sdk-3"
        ]
    );
    let foreign = sdk
        .list_sessions_page("family-owner-b", query.clone())
        .await
        .unwrap();
    assert_eq!(foreign.sessions.len(), 1);
    assert_eq!(foreign.sessions[0].id, "family-sdk-b");
    assert!(!foreign.has_more);
    let invalid = sdk
        .list_sessions_page(
            "family-owner-a",
            RuntimeDirectoryQuery {
                cursor: Some("not-a-runtime-cursor".into()),
                ..query
            },
        )
        .await;
    assert!(invalid.is_err());
}

#[tokio::test]
async fn typed_session_reference_is_authorized_and_persisted_by_stable_id() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
        .database_path(database.path().to_str().unwrap())
        .build()
        .await
        .unwrap();
    runtime
        .ensure_agent(NewAgent {
            id: "agent-reference".to_string(),
            title: "Reference".to_string(),
            root_context_id: "context-reference-a".to_string(),
        })
        .await
        .unwrap();
    for (context_id, title) in [
        ("context-reference-a", "Source Context"),
        ("context-reference-b", "Target Context"),
    ] {
        runtime
            .ensure_context(NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: "agent-reference".to_string(),
                title: title.to_string(),
            })
            .await
            .unwrap();
    }
    let sdk = MorphzSdk::new(runtime.clone());
    for (session_id, context_id, title) in [
        ("session-reference-a", "context-reference-a", "Coordinator"),
        ("session-reference-b", "context-reference-b", "Research"),
    ] {
        sdk.create_session(
            principal("principal-reference"),
            NewSession {
                id: session_id.to_string(),
                agent_id: "agent-reference".to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: title.to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();
    }

    let receipt = sdk
        .send_message(
            &principal("principal-reference"),
            SendMessageCommand {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                session_id: "session-reference-a".to_string(),
                text: "Coordinate with @Research".to_string(),
                actor: "User-API".to_string(),
                client_message_id: Some("reference-message-1".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: vec![MessageReferenceInput::Session {
                    session_id: "session-reference-b".to_string(),
                }],
                harness: None,
                dispatch_mode: Some(MessageDispatchMode::Parallel),
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            },
        )
        .await
        .unwrap();
    let event = runtime
        .query_events(QueryFilter {
            event_id: Some(receipt.event_id),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(event.payload["references"][0]["kind"], "session");
    assert_eq!(
        event.payload["references"][0]["session_id"],
        "session-reference-b"
    );
    assert_eq!(event.payload["references"][0]["title"], "Research");
    assert_eq!(
        event.payload["references"][0]["context_id"],
        "context-reference-b"
    );
    assert!(runtime
        .query_events(QueryFilter {
            context_id: Some("context-reference-b".to_string()),
            topic: Some("chat/user_message".to_string()),
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .is_empty());

    sdk.create_session(
        principal("principal-private"),
        NewSession {
            id: "session-reference-private".to_string(),
            agent_id: "agent-reference".to_string(),
            context_id: "context-reference-a".to_string(),
            parent_session_id: None,
            title: "Private".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        },
    )
    .await
    .unwrap();
    let forbidden_source = sdk
        .send_message(
            &principal("principal-private"),
            SendMessageCommand {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                session_id: "session-reference-a".to_string(),
                text: "Attempt unbound ingress".to_string(),
                actor: "User-API".to_string(),
                client_message_id: Some("reference-message-unbound-source".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(forbidden_source.code, SdkErrorCode::Forbidden);
    assert!(runtime
        .query_events(QueryFilter {
            context_id: Some("context-reference-a".to_string()),
            actors: vec!["User-API".to_string()],
            ..QueryFilter::default()
        })
        .await
        .unwrap()
        .iter()
        .all(|event| event.payload["client_message_id"] != "reference-message-unbound-source"));
    let forbidden = sdk
        .send_message(
            &principal("principal-reference"),
            SendMessageCommand {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                session_id: "session-reference-a".to_string(),
                text: "Reference private".to_string(),
                actor: "User-API".to_string(),
                client_message_id: Some("reference-message-private".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: vec![MessageReferenceInput::Session {
                    session_id: "session-reference-private".to_string(),
                }],
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(forbidden.code, SdkErrorCode::Forbidden);

    sdk.update_session(
        "principal-reference",
        "session-reference-b",
        SessionUpdate {
            title: None,
            status: Some(SessionStatus::Archived),
            model_alias: None,
            reasoning_effort: None,
            permission_mode: None,
            sandbox_mode: None,
            default_target_id: None,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let archived = sdk
        .send_message(
            &principal("principal-reference"),
            SendMessageCommand {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                session_id: "session-reference-a".to_string(),
                text: "Reference archived".to_string(),
                actor: "User-API".to_string(),
                client_message_id: Some("reference-message-archived".to_string()),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: vec![MessageReferenceInput::Session {
                    session_id: "session-reference-b".to_string(),
                }],
                harness: None,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(archived.code, SdkErrorCode::Conflict);
}

#[tokio::test]
async fn session_subscription_never_exposes_another_session() {
    let database = TempSqliteDb::new().unwrap();
    let runtime = MorphzRuntime::builder(AppConfig::default(), Arc::new(OfflineClient))
        .database_path(database.path().to_str().unwrap())
        .build()
        .await
        .unwrap();
    runtime
        .ensure_agent(NewAgent {
            id: "agent-stream".to_string(),
            title: "Stream".to_string(),
            root_context_id: "context-stream".to_string(),
        })
        .await
        .unwrap();
    runtime
        .ensure_context(NewCognitiveContext {
            id: "context-stream".to_string(),
            agent_id: "agent-stream".to_string(),
            title: "Stream".to_string(),
        })
        .await
        .unwrap();
    let sdk = MorphzSdk::new(runtime.clone());
    for session_id in ["session-stream-a", "session-stream-b"] {
        sdk.create_session(
            principal("principal-stream"),
            NewSession {
                id: session_id.to_string(),
                agent_id: "agent-stream".to_string(),
                context_id: "context-stream".to_string(),
                parent_session_id: None,
                title: session_id.to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            },
        )
        .await
        .unwrap();
    }

    let mut events = sdk
        .subscribe_session("principal-stream", "session-stream-a", 8)
        .await
        .unwrap();
    for (event_id, session_id) in [
        ("event-stream-b", "session-stream-b"),
        ("event-stream-a", "session-stream-a"),
    ] {
        runtime
            .publish(Event::new(
                event_id.to_string(),
                "test".to_string(),
                "test".to_string(),
                "test/session-stream".to_string(),
                [("session_id".to_string(), serde_json::json!(session_id))]
                    .into_iter()
                    .collect(),
            ))
            .await
            .unwrap();
    }

    let received = tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(received.id, "event-stream-a");
}
