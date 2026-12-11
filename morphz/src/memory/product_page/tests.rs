//! Identical adversarial contracts exercise the real SQLite and PostgreSQL Stores.
macro_rules! fixture {
 ($db:ty,$store:expr)=>{crate::memory::product_page::tests::fixture!($db,$store,&($store).pool)};
 ($db:ty,$store:expr,$pool:expr)=>{{
    use crate::memory::{SessionDirectoryStore,NewAgent,NewCognitiveContext,NewPrincipal,NewSession,SessionMountKind};
    let store=$store;let pool=$pool;
    store.ensure_agent(NewAgent{id:"page-agent".into(),title:"TEST".into(),root_context_id:"page-context".into()}).await.unwrap();
    for id in ["page-context","page-other-context"] {store.ensure_context(NewCognitiveContext{id:id.into(),agent_id:"page-agent".into(),title:"TEST".into()}).await.unwrap();}
    for id in ["page-human","page-foreign"] {store.ensure_principal(NewPrincipal{id:id.into(),provider_id:"TEST".into(),assurance:"TEST".into(),display_name:None}).await.unwrap();}
    for id in ["page-session","page-other"] {store.create_session_for_principal(NewSession{id:id.into(),agent_id:"page-agent".into(),context_id:"page-context".into(),title:"TEST".into(),parent_session_id:None,mount_kind:SessionMountKind::ExistingContext},"page-human").await.unwrap();}
    // 10,000 irrelevant open Threads and 75 requested Threads. A poisoned
    // irrelevant body would fail a full-record mapper but cannot affect locators.
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO threads(id,kind,agent_id,context_id,session_id,root_turn_id,status,executor_kind,completion_contract_json,created_at,updated_at) SELECT 'page-noise-'||CAST(i AS TEXT),'execution','page-agent','page-context','page-other','page-noise-root-'||CAST(i AS TEXT),'open','test','{}','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z' FROM n").execute(pool).await.unwrap();
    let mut tx=pool.begin().await.unwrap();
    for i in 0..75 {
        let id=format!("page-thread-{i:04}");
        let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO threads(id,generation,kind,agent_id,context_id,session_id,root_turn_id,status,executor_kind,created_at,updated_at) VALUES(");
        q.push_bind(id).push(",2,'execution','page-agent','page-context','page-session',").push_bind(format!("page-root-{i:04}")).push(",'open','test','2026-11-01T00:00:00.100Z','2026-11-01T00:00:00.100Z')");q.build().execute(&mut *tx).await.unwrap();
    }
    sqlx::query("INSERT INTO threads(id,kind,agent_id,context_id,session_id,root_turn_id,status,executor_kind,created_at,updated_at) VALUES('page-future','execution','page-agent','page-context','page-session','page-future-root','open','test','2099-01-01T00:00:00Z','2099-01-01T00:00:00Z')").execute(&mut *tx).await.unwrap();
    for i in 0..180 {
        let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO thread_activations(id,generation,agent_id,context_id,session_id,trigger_event_id,trigger_sequence,trigger_kind,root_turn_id,status,created_at,updated_at) VALUES(");
        q.push_bind(format!("page-activation-{i:04}")).push(",").push_bind(if i<75 {2i64}else{1i64}).push(",'page-agent','page-context',").push_bind(if i<75 {"page-session"}else{"page-other"}).push(",").push_bind(format!("page-trigger-{i:04}")).push(",1,'user_message',").push_bind(if i<75 {format!("page-root-{i:04}")}else{format!("page-noise-root-{i}")}).push(",'queued','2026-11-01T00:00:00.100Z','2026-11-01T00:00:00.100Z')");q.build().execute(&mut *tx).await.unwrap();
    }
    // A later terminal attempt supersedes the earlier nonterminal attempt on
    // one activation. 5,000 other Session events cannot displace this head.
    for (id,attempt,terminal) in [("page-state-old","old",false),("page-state-new","new",true)] {
        let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO events(id,timestamp,actor,type,topic,payload) VALUES(");
        q.push_bind(id).push(",'2026-11-01T00:00:00Z','TEST','runtime_ephemeral','runtime/model_attempt_state',").push_bind(sqlx::types::Json(serde_json::json!({"context_id":"page-context","session_id":"page-session","activation_id":"page-activation-0000","attempt_id":attempt,"terminal":terminal}))).push(")");q.build().execute(&mut *tx).await.unwrap();
    }
    // Derived columns are explicitly authoritative for this fixture.
    sqlx::query("UPDATE events SET context_id='page-context',session_id='page-session',activation_id='page-activation-0000' WHERE id IN ('page-state-old','page-state-new')").execute(&mut *tx).await.unwrap();
    for i in 0..75 {
        let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO execution_jobs(id,activation_id,thread_id,agent_id,context_id,session_id,initiating_principal_id,target_id,tool_call_id,tool_name,request_json,status,retry_safety,created_at,updated_at) VALUES(");
        q.push_bind(format!("page-job-{i:04}")).push(",'page-activation-0000','page-thread-0000','page-agent','page-context','page-session','page-human','target-default',").push_bind(format!("page-call-{i:04}")).push(",'test',").push_bind(sqlx::types::Json(serde_json::json!({"secret_argument":"DO_NOT_PREFETCH","padding":"x".repeat(if i==0 {1024*1024}else{8})}))).push(",'queued','idempotent','2026-11-01T00:00:00.100Z','2026-11-01T00:00:00.100Z')");q.build().execute(&mut *tx).await.unwrap();
    }

    sqlx::query("INSERT INTO execution_targets(id,kind,name,status,policy_digest,created_at,updated_at) VALUES ('page-newest-target','in_process_local','TEST','online','','2026-11-01T00:00:00.100Z','2026-11-01T00:00:00.100Z')").execute(&mut *tx).await.unwrap();
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO execution_jobs(id,activation_id,thread_id,agent_id,context_id,session_id,initiating_principal_id,target_id,tool_call_id,tool_name,request_json,status,retry_safety,created_at,updated_at) SELECT 'page-noise-job-'||CAST(i AS TEXT),'page-activation-0075','page-noise-75','page-agent','page-context','page-other','page-foreign',CASE WHEN i=9999 THEN 'page-newest-target' ELSE 'target-default' END,'page-noise-call-'||CAST(i AS TEXT),'test','{}','succeeded','idempotent','2026-11-01T00:00:00.100Z','2026-11-01T00:00:00.100Z' FROM n").execute(&mut *tx).await.unwrap();
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO events(id,timestamp,actor,type,topic,payload,context_id,session_id,activation_id) SELECT 'page-noise-state-'||CAST(i AS TEXT),'2026-11-01T00:00:00Z','TEST','runtime_ephemeral','runtime/model_attempt_state','{}','page-context','page-other','page-activation-0075' FROM n").execute(&mut *tx).await.unwrap();
    for (prefix,scope) in [("public",None),("private",Some("page-human")),("foreign",Some("page-foreign"))] {for i in 0..8 {
        let id=format!("{prefix}-{i}");
        let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO agent_custom_heads(entry_id,agent_id,namespace,principal_scope,current_revision,created_at,updated_at) VALUES(");q.push_bind(id.clone()).push(",'page-agent',").push_bind(format!("profile{i}")).push(",").push_bind(scope).push(",1,'2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')");q.build().execute(&mut *tx).await.unwrap();
        let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO agent_custom_versions(entry_id,revision,schema_tag,canonical_sexpr,canonical_authoring_state,canonical_format_version,content_hash,enabled,created_by,created_at) VALUES(");q.push_bind(id).push(",1,'profile/v1',").push_bind("x".repeat(8192)).push(",").push_bind("editor".repeat(1000)).push(",1,'hash',").push_bind(false).push(",'TEST','2026-11-01T00:00:00Z')");q.build().execute(&mut *tx).await.unwrap();
    }}

    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO thread_activations(id,generation,agent_id,context_id,session_id,trigger_event_id,trigger_sequence,trigger_kind,root_turn_id,status,created_at,updated_at) SELECT 'page-old-activation-'||CAST(i AS TEXT),1,'page-agent','page-context','page-session','page-old-trigger-'||CAST(i AS TEXT),1,'synthetic','page-root-0000','completed','2025-11-01T00:00:00Z','2025-11-01T00:00:00Z' FROM n").execute(&mut *tx).await.unwrap();
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO attachment_stage_locators(root_scope,principal_id,session_id,client_message_id,stage_id,created_at,expires_at) SELECT 'stage-root','page-foreign','page-other','noise-draft','noise-stage-'||CAST(i AS TEXT),'2026-11-01T00:00:00Z','2099-01-01T00:00:00Z' FROM n").execute(&mut *tx).await.unwrap();
    sqlx::query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO events(id,timestamp,actor,type,topic,payload,context_id,session_id) SELECT 'page-own-history-'||CAST(i AS TEXT),'2026-11-01T00:00:00Z','TEST','test','history/irrelevant','{}','page-context','page-session' FROM n").execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE execution_jobs SET progress_ref='TEST progress reference' WHERE id='page-job-0000'").execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
 }};
}
pub(crate) use fixture;

macro_rules! contracts {
    ($db:ty,$store:expr) => {{
        use crate::memory::{
            ActivationStore, AttachmentStageIndexStore, CustomStore, ExecutionJobFilter,
            ExecutionJobStore, RuntimeDirectoryKind, RuntimeDirectoryQuery, SessionDirectoryStore,
            ThreadStore,
        };
        let store = $store;
        // Reproduce the race without relying on a scheduler interleaving:
        // all three Jobs were live in the candidate read. Before the route
        // read one finishes and a different one loses its active owner.
        let ids = [
            "page-job-0000".into(),
            "page-job-0001".into(),
            "page-job-0002".into(),
        ];
        let candidates = store
            .list_active_execution_jobs_for_contexts(&["page-context".into()], 100)
            .await
            .unwrap();
        assert!(ids
            .iter()
            .all(|id| candidates.iter().any(|job| &job.id == id)));
        sqlx::query("UPDATE execution_jobs SET status='succeeded' WHERE id='page-job-0001'")
            .execute(&store.pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE execution_jobs SET thread_id='page-thread-0001' WHERE id='page-job-0000'",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        let diagnostics = store
            .live_execution_job_route_diagnostics("page-context", &ids)
            .await
            .unwrap();
        assert_eq!(diagnostics.len(), 1);
        assert_eq!(
            diagnostics[0].id, "page-job-0000",
            "only the live broken route"
        );
        assert!(
            diagnostics[0].request.is_null(),
            "directory reads must not open the 1 MiB request"
        );
        assert_eq!(
            store
                .live_execution_job_routes("page-context", &ids)
                .await
                .unwrap(),
            ["page-job-0002"],
            "a terminal candidate and a live broken candidate are distinct from a healthy route",
        );
        assert!(store
            .live_execution_job_route_diagnostics("page-other-context", &ids)
            .await
            .unwrap()
            .is_empty());
        assert!(store
            .live_execution_job_route_diagnostics("page-context", &vec![String::new(); 202])
            .await
            .is_err());
        sqlx::query(
            "UPDATE execution_jobs SET thread_id='page-thread-0000' WHERE id='page-job-0000'",
        )
        .execute(&store.pool)
        .await
        .unwrap();
        // Among 10,000 jobs at the same timestamp, the highest ID is the head.
        let flags = store
            .thread_activity_flags("page-context", &["page-noise-75".into()])
            .await
            .unwrap();
        assert_eq!(flags.len(), 1);
        assert_eq!(
            flags[0].latest_job_target_id.as_deref(),
            Some("page-newest-target")
        );
        let generation = store
            .thread_generation_activation_page("page-context", "page-root-0000", 2, None, 7)
            .await
            .unwrap();
        assert_eq!(generation.items.len(), 1);
        assert!(!generation.has_more);
        assert_eq!(generation.items[0].id, "page-activation-0000");
        let jobs = store
            .activation_job_cancellation_page("page-activation-0000", None, 7)
            .await
            .unwrap();
        assert_eq!(jobs.items.len(), 7);
        assert!(jobs.has_more);
        let mut cursor = None;
        let mut ids = std::collections::BTreeSet::new();
        loop {
            let page = store
                .active_activation_page("page-context", Some("page-session"), cursor.as_deref(), 7)
                .await
                .unwrap();
            for row in &page.items {
                assert_eq!(row.session_id, "page-session");
                assert!(
                    ids.insert(row.id.clone()),
                    "cursor must retain raw legacy timestamp precision"
                );
            }
            if !page.has_more {
                break;
            }
            assert_ne!(page.next_cursor, cursor);
            cursor = page.next_cursor;
        }
        assert_eq!(ids.len(), 75);
        let attempt = store
            .active_attempt_page("page-context", "page-session", None, 1)
            .await
            .unwrap();
        assert!(attempt.has_more);
        assert_eq!(
            attempt.items[0].payload.as_ref().unwrap()["attempt_id"],
            "new"
        );
        assert_eq!(attempt.items[0].payload.as_ref().unwrap()["terminal"], true);
        assert!(store
            .active_attempt_page(
                "page-context",
                "page-other",
                attempt.next_cursor.as_deref(),
                1
            )
            .await
            .is_err());
        let filter = ExecutionJobFilter {
            session_id: Some("page-session".into()),
            visible_principal_id: Some("page-human".into()),
            include_terminal: true,
            newest_first: true,
            ..Default::default()
        };
        let mut cursor = None;
        let mut seen = std::collections::BTreeSet::new();
        loop {
            let page = store
                .job_metadata_page(filter.clone(), cursor.as_deref(), 7)
                .await
                .unwrap();
            assert!(serde_json::to_vec(&page).unwrap().len() < 16384);
            for row in page.items {
                assert!(!row.request_loaded);
                if row.id == "page-job-0000" {
                    assert_eq!(row.progress_ref.as_deref(), Some("TEST progress reference"));
                }
                assert!(seen.insert(row.id));
            }
            if !page.has_more {
                break;
            }
            assert!(store
                .job_metadata_page(
                    ExecutionJobFilter {
                        visible_principal_id: Some("page-foreign".into()),
                        ..filter.clone()
                    },
                    page.next_cursor.as_deref(),
                    7
                )
                .await
                .is_err());
            assert_ne!(page.next_cursor, cursor);
            cursor = page.next_cursor;
        }
        assert_eq!(seen.len(), 75);
        assert!(store
            .job_metadata_page(
                ExecutionJobFilter {
                    thread_id: Some("page-thread-0000".into()),
                    thread_ids: vec!["page-thread-0001".into()],
                    ..filter.clone()
                },
                None,
                7
            )
            .await
            .unwrap()
            .items
            .is_empty());
        assert!(store
            .job_metadata_page(
                ExecutionJobFilter {
                    visible_principal_id: Some("page-foreign".into()),
                    ..filter.clone()
                },
                None,
                7
            )
            .await
            .unwrap()
            .items
            .is_empty());
        assert_eq!(
            store
                .get_execution_job("page-job-0000")
                .await
                .unwrap()
                .unwrap()
                .request["padding"]
                .as_str()
                .unwrap()
                .len(),
            1024 * 1024
        );

        let mut cursor = None;
        let mut seen = std::collections::BTreeSet::new();
        loop {
            let page = store
                .custom_metadata_page("page-agent", Some("page-human"), cursor.as_deref(), 3)
                .await
                .unwrap();
            let json = serde_json::to_string(&page).unwrap();
            assert!(
                !json.contains("canonical_sexpr") && !json.contains("canonical_authoring_state")
            );
            assert!(json.len() < 8192);
            for row in page.entries {
                assert_eq!(row.key.principal_scope.as_deref(), Some("page-human"));
                assert!(seen.insert(row.entry_id));
            }
            if !page.has_more {
                break;
            }
            assert_ne!(cursor, page.next_cursor);
            cursor = page.next_cursor;
        }
        assert_eq!(seen.len(), 8);
        assert!(store
            .custom_metadata_page("page-agent", None, cursor.as_deref(), 3)
            .await
            .is_err());
        let exact = store
            .get_custom(&crate::context::CustomKey {
                agent_id: "page-agent".into(),
                namespace: "profile0".into(),
                principal_scope: Some("page-human".into()),
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(exact.canonical_sexpr.len(), 8192);
        assert_eq!(
            exact.canonical_authoring_state.as_ref().unwrap().len(),
            6000
        );
        let mut update = sqlx::QueryBuilder::<$db>::new("UPDATE execution_jobs SET progress_ref=");
        update
            .push_bind("x".repeat(9000))
            .push(" WHERE id='page-job-0067'");
        update.build().execute(&store.pool).await.unwrap();
        let valid = store
            .job_metadata_page(filter.clone(), None, 7)
            .await
            .unwrap();
        assert_eq!(valid.items.len(), 7);
        assert!(
            valid.has_more,
            "an oversized lookahead cannot hide the valid preceding page"
        );
        assert!(store
            .job_metadata_page(filter.clone(), valid.next_cursor.as_deref(), 7)
            .await
            .is_err());
        assert_eq!(
            store
                .get_execution_job("page-job-0067")
                .await
                .unwrap()
                .unwrap()
                .progress_ref
                .unwrap()
                .len(),
            9000
        );
        sqlx::query("UPDATE execution_jobs SET progress_ref=NULL WHERE id='page-job-0067'")
            .execute(&store.pool)
            .await
            .unwrap();
        // Indexed staging locators are independent pages, never upload-body reads.
        for i in 0..80 {
            store
                .upsert_stage_locator(&crate::memory::stage_index::StageLocator {
                    root_scope: "stage-root".into(),
                    principal_id: if i < 75 { "page-human" } else { "page-foreign" }.into(),
                    session_id: "page-session".into(),
                    client_message_id: if i % 2 == 0 { "draft-a" } else { "draft-b" }.into(),
                    stage_id: format!("stage-{i:04}"),
                    created_at: "2026-11-01T00:00:00Z".into(),
                    expires_at: "2099-01-01T00:00:00Z".into(),
                })
                .await
                .unwrap();
        }
        assert!(!store.stage_index_ready("stage-root").await.unwrap());
        store.complete_stage_index("stage-root").await.unwrap();
        assert!(store.stage_index_ready("stage-root").await.unwrap());
        let mut cursor = None;
        let mut seen = std::collections::BTreeSet::new();
        loop {
            let page = store
                .stage_locator_page(
                    "stage-root",
                    crate::memory::stage_index::StageLocatorFilter::owner(
                        "page-human",
                        "page-session",
                        Some("draft-a"),
                    ),
                    cursor.as_deref(),
                    7,
                )
                .await
                .unwrap();
            for row in page.items {
                assert_eq!(row.client_message_id, "draft-a");
                assert_eq!(row.principal_id, "page-human");
                assert!(seen.insert(row.stage_id));
            }
            if !page.has_more {
                break;
            }
            assert_ne!(cursor, page.next_cursor);
            cursor = page.next_cursor;
        }
        assert_eq!(seen.len(), 38);
        assert!(store
            .stage_locator_page(
                "stage-root",
                crate::memory::stage_index::StageLocatorFilter::owner(
                    "page-foreign",
                    "page-session",
                    Some("draft-a")
                ),
                cursor.as_deref(),
                7
            )
            .await
            .is_err());
        assert!(store
            .stage_locator_page(
                "stage-root",
                crate::memory::stage_index::StageLocatorFilter {
                    expired: false,
                    ..crate::memory::stage_index::StageLocatorFilter::expired()
                },
                None,
                7,
            )
            .await
            .is_err());
        let mut cursor = None;
        let mut seen = std::collections::BTreeSet::new();
        loop {
            let page = store
                .cancellation_thread_page(
                    "page-context",
                    "page-session",
                    "2026-11-02T00:00:00Z",
                    cursor.as_deref(),
                    7,
                )
                .await
                .unwrap();
            assert!(page.items.len() <= 7);
            for row in &page.items {
                assert!(seen.insert(row.id.clone()));
                assert_eq!(row.revision, 1);
                assert!(matches!(
                    store
                        .control_thread(
                            &row.id,
                            row.revision,
                            crate::memory::ThreadControlAction::Cancel,
                            Some("TEST bounded cancellation"),
                            Some("TEST")
                        )
                        .await
                        .unwrap(),
                    crate::memory::ThreadMutation::Updated(_)
                ));
            }
            if !page.has_more {
                assert!(page.next_cursor.is_none());
                break;
            }
            assert_ne!(page.next_cursor, cursor);
            cursor = page.next_cursor;
        }
        assert_eq!(
            seen.len(),
            75,
            "mutating a batch cannot skip the next batch"
        );
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM threads WHERE status='open'")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(
            remaining, 10001,
            "other Session and future work must remain open"
        );
        assert!(store
            .cancellation_thread_page(
                "page-context",
                "page-other",
                "2026-11-02T00:00:00Z",
                cursor.as_deref(),
                7
            )
            .await
            .is_err());
        // Enforce the same title contract on trusted native writes. Legacy bytes
        // remain accessible by exact ID, and cause an explicit metadata error.
        let long = "x".repeat(900);
        assert!(store
            .ensure_agent(crate::memory::NewAgent {
                id: "overlong-agent".into(),
                title: long.clone(),
                root_context_id: "unused".into()
            })
            .await
            .is_err());
        let mut update = sqlx::QueryBuilder::<$db>::new("UPDATE sessions SET title=");
        update
            .push_bind(long.clone())
            .push(" WHERE id='page-session'");
        update.build().execute(&store.pool).await.unwrap();
        let page = RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Sessions,
            ids: Some(vec!["page-session".into()]),
            limit: 7,
            ..Default::default()
        };
        assert!(store.read_runtime_directory_page(page).await.is_err());
        assert_eq!(
            store
                .get_session("page-session")
                .await
                .unwrap()
                .unwrap()
                .title,
            long
        );
        let mut request = RuntimeDirectoryQuery {
            kind: RuntimeDirectoryKind::Sessions,
            context_id: Some("page-context".into()),
            identity_order: true,
            limit: 1,
            ..Default::default()
        };
        let first = store
            .read_runtime_directory_page(request.clone())
            .await
            .unwrap();
        assert_eq!(first.sessions[0].id, "page-other");
        assert!(first.has_more);
        request.cursor = first.next_cursor;
        assert!(store.read_runtime_directory_page(request).await.is_err());
    }};
}
pub(crate) use contracts;

macro_rules! plans {
    ($db:ty) => {{
        use crate::memory::product_page::*;
        let cancel = ReadPage::new(
            serde_json::to_string(&(
                "cancel",
                "page-context",
                "page-session",
                "2026-11-02T00:00:00Z",
            ))
            .unwrap(),
            None,
            7,
        );
        let active = ReadPage::new(
            serde_json::to_string(&("activations", "page-context", Some("page-session"))).unwrap(),
            None,
            7,
        );
        let attempts = ReadPage::new(
            serde_json::to_string(&("attempts", "page-context", "page-session")).unwrap(),
            None,
            7,
        );
        let foreign_attempts = ReadPage::new(
            serde_json::to_string(&("attempts", "page-context", "page-other")).unwrap(),
            None,
            7,
        );
        let custom = ReadPage::new(
            serde_json::to_string(&("custom", "page-agent", None::<&str>)).unwrap(),
            None,
            7,
        );
        let filter = crate::memory::ExecutionJobFilter {
            session_id: Some("page-session".into()),
            visible_principal_id: Some("page-human".into()),
            include_terminal: true,
            newest_first: true,
            ..Default::default()
        };
        let jobs = ReadPage::new(job_scope(&filter), None, 7);
        let stages = ReadPage::new(
            serde_json::to_string(&(
                "stages",
                "stage-root",
                Some("page-human"),
                Some("page-session"),
                None::<&str>,
                false,
            ))
            .unwrap(),
            None,
            7,
        );
        let generation = ReadPage::new(
            serde_json::to_string(&("generation", "page-context", "page-root-0000", 2u64)).unwrap(),
            None,
            7,
        );
        let cancellation = ReadPage::new(
            serde_json::to_string(&("cancel-jobs", "page-activation-0000")).unwrap(),
            None,
            7,
        );
        let mut execution_target = sqlx::QueryBuilder::<$db>::new("SELECT ");
        execution_target
            .push(crate::memory::job_header::LATEST_EXECUTION_TARGET)
            .push(" FROM threads t WHERE t.context_id=")
            .push_bind("page-context")
            .push(" AND t.id=")
            .push_bind("page-noise-75");
        let file_scope = crate::memory::SessionFileSourceScope {
            context_id: "page-context",
            session_id: "page-session",
            agent_id: "page-agent",
            principal_id: "page-human",
            include_legacy_principal: true,
            thread_id: Some("page-thread-0000"),
            root_turn_id: None,
        };
        let file_source_thread =
            crate::memory::thread_sources::file_source_query!($db, &file_scope);
        let file_scope = crate::memory::SessionFileSourceScope {
            thread_id: None,
            root_turn_id: Some("page-root-0000"),
            ..file_scope
        };
        let file_source_root = crate::memory::thread_sources::file_source_query!($db, &file_scope);
        let route_ids = ["page-job-0000", "page-job-0001", "page-job-0002"];
        let route_diagnostics =
            crate::memory::job_header::live_job_route_query!($db, "page-context", route_ids, true);
        vec![
            ("live_job_route_diagnostics", route_diagnostics),
            ("latest_execution_target", execution_target),
            ("file_source_thread", file_source_thread),
            ("file_source_root", file_source_root),
            (
                "attempts_other",
                attempt_query!($db, "page-context", "page-other", &foreign_attempts).unwrap(),
            ),
            (
                "stages",
                crate::memory::stage_index::locator_query!(
                    $db,
                    "stage-root",
                    Some("page-human"),
                    Some("page-session"),
                    None::<&str>,
                    false,
                    &stages
                )
                .unwrap(),
            ),
            (
                "generation",
                generation_query!($db, "page-context", "page-root-0000", 2u64, &generation)
                    .unwrap(),
            ),
            (
                "job_cancel",
                job_cancel_query!($db, "page-activation-0000", &cancellation).unwrap(),
            ),
            (
                "cancel",
                cancellation_query!(
                    $db,
                    "page-context",
                    "page-session",
                    "2026-11-02T00:00:00Z",
                    &cancel
                )
                .unwrap(),
            ),
            (
                "active",
                active_query!($db, "page-context", Some("page-session"), &active).unwrap(),
            ),
            (
                "attempts",
                attempt_query!($db, "page-context", "page-session", &attempts).unwrap(),
            ),
            (
                "custom",
                custom_query!($db, "page-agent", None::<&str>, &custom).unwrap(),
            ),
            ("jobs", job_query!($db, &filter, &jobs).unwrap()),
        ]
    }};
}
pub(crate) use plans;

#[test]
fn byte_pages_resume_at_last_returned_object_and_never_claim_an_oversized_record_is_absent() {
    use super::*;
    let page = ReadPage::new("test".into(), None, 100);
    let rows = (0..10)
        .map(|i| (format!("{i}"), "x".repeat(60000)))
        .collect();
    let result = page
        .finish(rows, |row| (String::new(), row.0.clone()))
        .unwrap();
    assert_eq!(result.items.len(), 4);
    assert!(result.has_more);
    assert_eq!(
        ReadPage::new("test".into(), result.next_cursor, 100)
            .key()
            .unwrap()
            .unwrap()
            .id,
        "3"
    );
    assert!(page
        .finish(vec!["x".repeat(MAX_BYTES + 1)], |_| (
            String::new(),
            "a".into()
        ))
        .is_err());
}
