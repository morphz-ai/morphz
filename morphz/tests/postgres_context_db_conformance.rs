use morphz::context_store::{
    context_state_commitment, relation_logical_id, ContextCollection, ContextMutationPlan,
    ContextNodeValue, ContextStateCommit, ContextStateMutation,
};
use morphz::event::Event;
use morphz::memory::postgres::PostgresStore;
use morphz::memory::{
    ContextRuntimeDirectoryRequest, ContextRuntimeSessionFilter, ContextRuntimeSnapshotStore,
    ContextStore, EventStore, NewAgent, NewCognitiveContext, NewSession, QueryFilter,
    RecallDocumentSearchRequest, RecallProjectionStore, SessionAttentionState,
    SessionAttentionUpdate, SessionDirectoryStore, SessionMountKind, SessionProjectionMutation,
    SessionProjectionStore,
};
use morphz::observability::Observability;
use morphz::orchestrator::context::{
    ContextFrame, ContextMutationClocks, ContextRelation, FrameIdentityProvenance, FrameRetirement,
    MindCheckpoint, MindState,
};
use morphz::session_io::fence;
use serde_json::json;
use sqlx::Connection;
use std::collections::BTreeSet;
use std::sync::Arc;

type TestError = Box<dyn std::error::Error + Send + Sync>;

fn state_hash(state: &MindState) -> String {
    morphz::context_store::context_state_hash(state).unwrap()
}

fn mutation_plan(context_id: &str, current: &MindState, next: &MindState) -> ContextMutationPlan {
    mutation_plan_with(
        context_id,
        current,
        next,
        vec![ContextStateMutation::Upsert {
            value: ContextNodeValue::MutationClocks(next.mutation_clocks.clone()),
            order: None,
        }],
    )
}

fn mutation_plan_with(
    context_id: &str,
    current: &MindState,
    next: &MindState,
    mutations: Vec<ContextStateMutation>,
) -> ContextMutationPlan {
    ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: current.version,
        next_revision: next.version,
        expected_state_hash: state_hash(current),
        next_state_hash: state_hash(next),
        mutations,
    }
}

fn context_event(id: &str, context_id: &str) -> Event {
    Event::new(
        id.to_string(),
        "Postgres-ContextDB-Conformance".to_string(),
        "context_transaction".to_string(),
        "chat/context_tx_committed".to_string(),
        json!({"context_id": context_id})
            .as_object()
            .unwrap()
            .clone(),
    )
}

async fn isolated_database_url(
    database_url: &str,
    label: &str,
) -> Result<(sqlx::PgPool, String, String), TestError> {
    let suffix = chrono::Utc::now()
        .timestamp_nanos_opt()
        .ok_or("timestamp does not fit i64")?;
    let schema = format!(
        "morphz_contextdb_{label}_{}_{}",
        std::process::id(),
        suffix.unsigned_abs()
    );
    let administration = sqlx::PgPool::connect(database_url).await?;
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&administration)
        .await?;
    let separator = if database_url.contains('?') { '&' } else { '?' };
    let scoped = format!("{database_url}{separator}options=-csearch_path%3D{schema}%2Cpublic");
    Ok((administration, schema, scoped))
}

async fn create_bundle(store: &PostgresStore, agent_id: &str, context_id: &str, session_id: &str) {
    store
        .create_agent_bundle(
            NewAgent {
                id: agent_id.to_string(),
                title: "PostgreSQL ContextDB Agent".to_string(),
                root_context_id: context_id.to_string(),
            },
            NewCognitiveContext {
                id: context_id.to_string(),
                agent_id: agent_id.to_string(),
                title: "PostgreSQL ContextDB Context".to_string(),
            },
            NewSession {
                id: session_id.to_string(),
                agent_id: agent_id.to_string(),
                context_id: context_id.to_string(),
                parent_session_id: None,
                title: "PostgreSQL ContextDB Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn postgres_context_db_is_atomic_fenced_restartable_and_directory_consistent_when_configured(
) -> Result<(), TestError> {
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    let (administration, schema, scoped_url) =
        isolated_database_url(&database_url, "authority").await?;
    let store = Arc::new(
        PostgresStore::new_for_runtime(&scoped_url, 8, Arc::new(Observability::default()), true)
            .await?,
    );
    let agent_id = "contextdb-pg-agent";
    let context_id = "contextdb-pg-context";
    let session_id = "contextdb-pg-session";
    create_bundle(&store, agent_id, context_id, session_id).await;

    let initial = MindState::default();
    let initial_state = store
        .initialize_context_state(
            context_id,
            &initial,
            &context_state_commitment(&initial)?,
            None,
            &[],
        )
        .await?;
    assert_eq!(initial_state.state, initial);

    // Reject a validly fenced but incomplete local plan atomically. This
    // catches emitter regressions before a later full read discovers that the
    // projection metadata and authoritative AST disagree.
    let mut omitted = initial.clone();
    omitted.version = 1;
    omitted
        .protected
        .insert("omitted-protected-frame".to_string());
    let omitted_event = context_event("contextdb-pg-event-omitted", context_id);
    let omitted_plan = ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: 0,
        next_revision: 1,
        expected_state_hash: state_hash(&initial),
        next_state_hash: state_hash(&omitted),
        mutations: Vec::new(),
    };
    let omission = store
        .commit_context_mutation_transaction(
            &omitted_event,
            &[],
            &SessionProjectionMutation::default(),
            &omitted_plan,
            &omitted,
            &context_state_commitment(&omitted)?,
            &[],
        )
        .await
        .unwrap_err();
    assert!(omission.to_string().contains("commits native state"));
    assert_eq!(
        store.get_context_state(context_id).await?.unwrap().state,
        initial
    );
    assert!(store
        .query(QueryFilter {
            event_id: Some(omitted_event.id),
            ..QueryFilter::default()
        })
        .await?
        .is_empty());

    let mut next = initial.clone();
    next.version = 1;
    next.mutation_clocks.tracking_started_version = Some(1);
    next.mutation_clocks.global_barrier_version = 1;
    let event = context_event("contextdb-pg-event-1", context_id);
    let committed = store
        .commit_context_mutation_transaction(
            &event,
            &[],
            &SessionProjectionMutation::default(),
            &mutation_plan(context_id, &initial, &next),
            &next,
            &context_state_commitment(&next)?,
            &[],
        )
        .await?;
    assert!(matches!(committed, ContextStateCommit::Committed { .. }));

    // A failure in a later Runtime projection must roll the earlier Context
    // AST mutation and Event append back in the same PostgreSQL transaction.
    let mut rejected = next.clone();
    rejected.version = 2;
    rejected.mutation_clocks.global_barrier_version = 2;
    let rejected_event = context_event("contextdb-pg-event-rejected", context_id);
    assert!(store
        .commit_context_mutation_transaction(
            &rejected_event,
            &[SessionAttentionUpdate {
                session_id: session_id.to_string(),
                context_id: context_id.to_string(),
                expected_revision: 99,
                state: SessionAttentionState::Retired,
                reason: Some("force transaction rollback".to_string()),
                changed_at: chrono::Utc::now(),
                event_id: rejected_event.id.clone(),
            }],
            &SessionProjectionMutation::default(),
            &mutation_plan(context_id, &next, &rejected),
            &rejected,
            &context_state_commitment(&rejected)?,
            &[],
        )
        .await
        .is_err());
    assert_eq!(
        store.get_context_state(context_id).await?.unwrap().state,
        next
    );
    assert!(store
        .query(QueryFilter {
            event_id: Some(rejected_event.id),
            ..QueryFilter::default()
        })
        .await?
        .is_empty());

    // Two independent commits sharing the same revision fence may race, but
    // exactly one Context authority transition may win.
    let mut final_state = next.clone();
    final_state.version = 2;
    final_state.mutation_clocks.frame_order_version = 2;
    let plan = mutation_plan(context_id, &next, &final_state);
    let first_event = context_event("contextdb-pg-event-race-a", context_id);
    let second_event = context_event("contextdb-pg-event-race-b", context_id);
    let first = {
        let store = Arc::clone(&store);
        let state = final_state.clone();
        let plan = plan.clone();
        tokio::spawn(async move {
            store
                .commit_context_mutation_transaction(
                    &first_event,
                    &[],
                    &SessionProjectionMutation::default(),
                    &plan,
                    &state,
                    &context_state_commitment(&state)?,
                    &[],
                )
                .await
        })
    };
    let second = {
        let store = Arc::clone(&store);
        let state = final_state.clone();
        tokio::spawn(async move {
            store
                .commit_context_mutation_transaction(
                    &second_event,
                    &[],
                    &SessionProjectionMutation::default(),
                    &plan,
                    &state,
                    &context_state_commitment(&state)?,
                    &[],
                )
                .await
        })
    };
    let outcomes = [first.await??, second.await??];
    assert_eq!(
        outcomes
            .iter()
            .filter(|outcome| matches!(outcome, ContextStateCommit::Committed { .. }))
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|outcome| matches!(outcome, ContextStateCommit::Conflict { .. }))
            .count(),
        1
    );

    // Exercise every structural collection through the real PostgreSQL
    // adapter, then revise/reorder and remove them. Pure codec tests alone
    // cannot catch SQL binding, bulk-patch, ordering or delete regressions.
    let frame_a = ContextFrame {
        id: "pg-frame-a".to_string(),
        body: "(fact a)".to_string(),
        sources: vec!["pg-observation-a".to_string()],
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 3,
        updated_version: 3,
    };
    let frame_b = ContextFrame {
        id: "pg-frame-b".to_string(),
        body: "(fact b)".to_string(),
        sources: vec!["pg-observation-b".to_string()],
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 3,
        updated_version: 3,
    };
    let relation = ContextRelation {
        subject: frame_a.id.clone(),
        relation: "supports".to_string(),
        object: frame_b.id.clone(),
        created_version: 3,
    };
    let retirement = FrameRetirement {
        frame_id: frame_a.id.clone(),
        requested_frame_revision: 1,
        requested_mind_version: 3,
        requested_at_tick: 10,
        eligible_at_tick: 20,
        generation: 1,
        reason: "postgres conformance".to_string(),
    };
    let checkpoint = MindCheckpoint {
        id: "pg-checkpoint".to_string(),
        frames: vec![frame_a.clone(), frame_b.clone()],
        relations: vec![relation.clone()],
        retired: BTreeSet::from(["pg-retired-observation".to_string()]),
        retiring: Default::default(),
        protected: BTreeSet::from([frame_b.id.clone()]),
        created_version: 3,
    };
    let mut expanded = final_state.clone();
    expanded.version = 3;
    expanded.frames = vec![frame_a.clone(), frame_b.clone()];
    expanded.relations = vec![relation.clone()];
    expanded
        .retired
        .insert("pg-retired-observation".to_string());
    expanded
        .retiring
        .insert(frame_a.id.clone(), retirement.clone());
    expanded.protected.insert(frame_b.id.clone());
    expanded.checkpoints = vec![checkpoint.clone()];
    expanded.mutation_clocks.global_barrier_version = 3;
    let relation_id = relation_logical_id(&relation.subject, &relation.relation, &relation.object);
    let expanded_plan = mutation_plan_with(
        context_id,
        &final_state,
        &expanded,
        vec![
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Frame(frame_a.clone()),
                order: Some(0),
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Frame(frame_b.clone()),
                order: Some(1),
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Relation(relation.clone()),
                order: Some(0),
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Retired("pg-retired-observation".to_string()),
                order: None,
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Retiring(retirement.clone()),
                order: None,
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Protected(frame_b.id.clone()),
                order: None,
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Checkpoint(checkpoint.clone()),
                order: Some(0),
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::MutationClocks(expanded.mutation_clocks.clone()),
                order: None,
            },
        ],
    );
    let expanded_event = context_event("contextdb-pg-event-expanded", context_id);
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &expanded_event,
                &[],
                &SessionProjectionMutation::default(),
                &expanded_plan,
                &expanded,
                &context_state_commitment(&expanded)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));

    let mut reordered = expanded.clone();
    reordered.version = 4;
    reordered.frames.swap(0, 1);
    reordered.frames[0].body = "(fact b revised)".to_string();
    reordered.frames[0].revision = 2;
    reordered.frames[0].updated_version = 4;
    reordered.mutation_clocks.frame_order_version = 4;
    let reordered_plan = mutation_plan_with(
        context_id,
        &expanded,
        &reordered,
        vec![
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Frame(reordered.frames[0].clone()),
                order: Some(0),
            },
            ContextStateMutation::SetOrder {
                collection: ContextCollection::Frame,
                logical_ids: reordered
                    .frames
                    .iter()
                    .map(|frame| frame.id.clone())
                    .collect(),
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::MutationClocks(reordered.mutation_clocks.clone()),
                order: None,
            },
        ],
    );
    let reordered_event = context_event("contextdb-pg-event-reordered", context_id);
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &reordered_event,
                &[],
                &SessionProjectionMutation::default(),
                &reordered_plan,
                &reordered,
                &context_state_commitment(&reordered)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));

    let mut pruned = reordered.clone();
    pruned.version = 5;
    pruned.frames.retain(|frame| frame.id == frame_b.id);
    pruned.relations.clear();
    pruned.retired.clear();
    pruned.retiring.clear();
    pruned.protected.clear();
    pruned.checkpoints.clear();
    pruned.mutation_clocks.global_barrier_version = 5;
    let pruned_plan = mutation_plan_with(
        context_id,
        &reordered,
        &pruned,
        vec![
            ContextStateMutation::Remove {
                collection: ContextCollection::Frame,
                logical_id: frame_a.id.clone(),
            },
            ContextStateMutation::SetOrder {
                collection: ContextCollection::Frame,
                logical_ids: vec![frame_b.id.clone()],
            },
            ContextStateMutation::Remove {
                collection: ContextCollection::Relation,
                logical_id: relation_id,
            },
            ContextStateMutation::Remove {
                collection: ContextCollection::Retired,
                logical_id: "pg-retired-observation".to_string(),
            },
            ContextStateMutation::Remove {
                collection: ContextCollection::Retiring,
                logical_id: frame_a.id,
            },
            ContextStateMutation::Remove {
                collection: ContextCollection::Protected,
                logical_id: frame_b.id,
            },
            ContextStateMutation::Remove {
                collection: ContextCollection::Checkpoint,
                logical_id: checkpoint.id,
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::MutationClocks(pruned.mutation_clocks.clone()),
                order: None,
            },
        ],
    );
    let pruned_event = context_event("contextdb-pg-event-pruned", context_id);
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &pruned_event,
                &[],
                &SessionProjectionMutation::default(),
                &pruned_plan,
                &pruned,
                &context_state_commitment(&pruned)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));

    // Rollback/checkpoint restoration intentionally crosses the broad
    // replacement barrier. Exercise that separate PostgreSQL path against a
    // real database instead of assuming the bounded local patch covers it.
    let replacement_frame = ContextFrame {
        id: "pg-replacement-frame".to_string(),
        body: "(fact broad-replacement)".to_string(),
        sources: vec!["pg-replacement-observation".to_string()],
        provenance: FrameIdentityProvenance::default(),
        revision: 1,
        created_version: 6,
        updated_version: 6,
    };
    let replaced = MindState {
        version: 6,
        frames: vec![replacement_frame],
        mutation_clocks: ContextMutationClocks {
            global_barrier_version: 6,
            ..ContextMutationClocks::default()
        },
        ..MindState::default()
    };
    let replaced_event = context_event("contextdb-pg-event-replaced", context_id);
    let replaced_plan = ContextMutationPlan {
        context_id: context_id.to_string(),
        expected_revision: 5,
        next_revision: 6,
        expected_state_hash: state_hash(&pruned),
        next_state_hash: state_hash(&replaced),
        mutations: vec![ContextStateMutation::ReplaceMind {
            state: replaced.clone(),
        }],
    };
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &replaced_event,
                &[],
                &SessionProjectionMutation::default(),
                &replaced_plan,
                &replaced,
                &context_state_commitment(&replaced)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));

    // Mind seeding keeps revision zero but replaces the empty authoritative
    // AST, records provenance and appends the seed Event in one transaction.
    // It is a distinct production path and must remain replay-fenced.
    let seed_context_id = "contextdb-pg-seed-context";
    create_bundle(
        &store,
        "contextdb-pg-seed-agent",
        seed_context_id,
        "contextdb-pg-seed-session",
    )
    .await;
    let empty_seed = MindState::default();
    store
        .initialize_context_state(
            seed_context_id,
            &empty_seed,
            &context_state_commitment(&empty_seed)?,
            None,
            &[],
        )
        .await?;
    let seeded = MindState {
        frames: vec![ContextFrame {
            id: "pg-seeded-frame".to_string(),
            body: "(fact seeded)".to_string(),
            sources: vec!["pg-seed-source".to_string()],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 0,
            updated_version: 0,
        }],
        ..MindState::default()
    };
    let seed_event = context_event("contextdb-pg-seed-event", seed_context_id);
    assert!(matches!(
        store
            .commit_context_seed_transaction(
                &seed_event,
                seed_context_id,
                context_id,
                replaced.version,
                "pg-seed-snapshot-hash",
                "mind_snapshot",
                &seeded,
                &context_state_commitment(&seeded)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));
    assert_eq!(
        store
            .get_context_state(seed_context_id)
            .await?
            .unwrap()
            .state,
        seeded
    );
    let seed_snapshot = store
        .get_latest_context_snapshot(seed_context_id)
        .await?
        .expect("a seed transaction must establish its revision-zero recovery boundary");
    assert_eq!(seed_snapshot.revision, 0);
    assert_eq!(seed_snapshot.state, serde_json::to_value(&seeded)?);
    assert_eq!(seed_snapshot.state_hash, state_hash(&seeded));
    assert_eq!(seed_snapshot.head_event_id, seed_event.id);
    let seed_provenance = sqlx::query_as::<_, (Option<String>, Option<i64>, Option<String>)>(
        r#"SELECT seed_context_id, seed_context_version, seed_snapshot_hash
           FROM cognitive_contexts WHERE id = $1"#,
    )
    .bind(seed_context_id)
    .fetch_one(store.pool())
    .await?;
    assert_eq!(seed_provenance.0.as_deref(), Some(context_id));
    assert_eq!(seed_provenance.1, Some(i64::try_from(replaced.version)?));
    assert_eq!(seed_provenance.2.as_deref(), Some("pg-seed-snapshot-hash"));
    assert_eq!(
        store
            .query(QueryFilter {
                context_id: Some(seed_context_id.to_string()),
                event_id: Some(seed_event.id.clone()),
                ..QueryFilter::default()
            })
            .await?
            .len(),
        1,
    );
    assert!(matches!(
        store
            .commit_context_seed_transaction(
                &seed_event,
                seed_context_id,
                context_id,
                replaced.version,
                "pg-seed-snapshot-hash",
                "mind_snapshot",
                &seeded,
                &context_state_commitment(&seeded)?,
                &[],
            )
            .await?,
        ContextStateCommit::Conflict {
            current_revision: Some(0)
        }
    ));

    let audit_pool = sqlx::PgPool::connect(&scoped_url).await?;
    let retired_or_legacy_count: i64 = sqlx::query_scalar(
        r#"SELECT COUNT(*) FROM pg_tables
           WHERE schemaname = current_schema()
             AND tablename = ANY($1)"#,
    )
    .bind(vec![
        "context_heads",
        "mind_projections",
        "cognitive_store_control",
        "signal_outbox",
        "experimental_contextdb_contexts",
        "experimental_contextdb_runtime_heads",
        "experimental_contextdb_nodes",
        "experimental_contextdb_receipts",
    ])
    .fetch_one(&audit_pool)
    .await?;
    assert_eq!(retired_or_legacy_count, 0);
    assert_eq!(
        store.get_context_state(context_id).await?.unwrap().state,
        replaced
    );
    let heads = store
        .list_context_state_summaries(&[context_id.to_string()])
        .await?;
    assert_eq!(heads.len(), 1);
    assert_eq!(heads[0].revision, replaced.version);

    let directory_request = ContextRuntimeDirectoryRequest {
        context_id: context_id.to_string(),
        active_session_id: session_id.to_string(),
        active_after: chrono::Utc::now() - chrono::Duration::hours(24),
        max_full_sessions: 50,
        max_metadata_sessions: 50,
        known_context_state_revision: None,
        session_filter: ContextRuntimeSessionFilter::default(),
    };
    let directory = store
        .read_context_runtime_directory_snapshot(&directory_request)
        .await?
        .unwrap();
    let directory_revision = directory.revision.clone();
    let directory_head = directory
        .context_state_head
        .clone()
        .expect("ContextDB directory must expose its authoritative Mind head");
    assert_eq!(directory.context_state.unwrap().state, replaced);
    let mut resident_directory_request = directory_request.clone();
    resident_directory_request.known_context_state_revision = Some(directory_head.revision);
    let resident_directory = store
        .read_context_runtime_directory_snapshot(&resident_directory_request)
        .await?
        .unwrap();
    assert_eq!(resident_directory.context_state_head, Some(directory_head));
    assert!(resident_directory.context_state.is_none());
    assert_eq!(resident_directory.revision, directory_revision);
    let encoding_snapshot = store
        .read_context_encoding_state_snapshot(context_id, &[session_id.to_string()], true, None)
        .await?;
    let encoding_revision = encoding_snapshot
        .context_state_head
        .as_ref()
        .expect("ContextDB snapshot must expose its authoritative Mind head")
        .revision;
    assert_eq!(
        encoding_snapshot.context_state.as_ref().unwrap().state,
        replaced,
        "the physical model Context snapshot must read ContextDB rather than the conflicting legacy projection"
    );
    let resident_encoding_snapshot = store
        .read_context_encoding_state_snapshot(
            context_id,
            &[session_id.to_string()],
            true,
            Some(encoding_revision),
        )
        .await?;
    assert!(
        resident_encoding_snapshot.context_state.is_none(),
        "a revision-fenced resident Context must not transfer and rebuild every ContextDB Node"
    );
    assert_eq!(
        resident_encoding_snapshot
            .context_state_head
            .as_ref()
            .map(|head| head.revision),
        Some(encoding_revision)
    );

    // PostgreSQL BIGSERIAL values are reserved before commit. Reproduce the
    // dangerous order explicitly: transaction A owns the lower sequence but
    // remains uncommitted; transaction B commits the higher sequence; the
    // physical View is captured; only then does A commit. A numeric MAX fence
    // alone would let A leak backwards into that already-built model request.
    let mut delayed = audit_pool.begin().await?;
    let delayed_sequence = sqlx::query_scalar::<_, i64>(
        r#"INSERT INTO events
           (id, timestamp, actor, type, topic, context_id, session_id,
            thread_id, activation_id, root_turn_id, objective_id, payload)
           VALUES ($1, $2, 'Concurrent writer', $3, 'chat/user_message', $4, $5,
                   NULL, NULL, NULL, NULL, $6)
           RETURNING sequence"#,
    )
    .bind("pg-causal-delayed-low-sequence")
    .bind(chrono::Utc::now().to_rfc3339())
    .bind(morphz::event::TYPE_USER_MESSAGE)
    .bind(context_id)
    .bind(session_id)
    .bind(json!({
        "context_id": context_id,
        "session_id": session_id,
        "text": "must not leak into an earlier physical View"
    }))
    .fetch_one(&mut *delayed)
    .await?;
    let delayed_outbox_time =
        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    sqlx::query(
        r#"INSERT INTO recall_projection_outbox
           (context_id, document_kind, document_id, generation, document_json,
            status, attempts, available_at, created_at, updated_at)
           VALUES ($1, 'event', $2, 1, $3, 'pending', 0, $4, $4, $4)"#,
    )
    .bind(context_id)
    .bind("pg-causal-delayed-low-sequence")
    .bind(json!({"retired": false}))
    .bind(&delayed_outbox_time)
    .execute(&mut *delayed)
    .await?;
    store
        .append(Event::new(
            "pg-causal-visible-high-sequence".to_string(),
            "Committed writer".to_string(),
            morphz::event::TYPE_USER_MESSAGE.to_string(),
            "chat/user_message".to_string(),
            json!({
                "context_id": context_id,
                "session_id": session_id,
                "text": "visible before the physical View"
            })
            .as_object()
            .unwrap()
            .clone(),
        ))
        .await?;
    let causal_view = store
        .read_context_encoding_state_snapshot(context_id, &[session_id.to_string()], true, None)
        .await?;
    let visibility_snapshot = causal_view
        .event_visibility_snapshot
        .clone()
        .expect("PostgreSQL must issue a transaction visibility snapshot");
    assert!(
        i64::try_from(causal_view.event_sequence_upper_bound)? > delayed_sequence,
        "the committed Event must establish a higher numeric frontier"
    );
    delayed.commit().await?;
    let causally_visible = store
        .query(QueryFilter {
            context_id: Some(context_id.to_string()),
            through_sequence: Some(causal_view.event_sequence_upper_bound),
            event_visibility_snapshot: Some(visibility_snapshot),
            latest_k: Some(32),
            ..Default::default()
        })
        .await?;
    let causally_visible_ids = causally_visible
        .iter()
        .map(|event| event.id.as_str())
        .collect::<BTreeSet<_>>();
    assert!(causally_visible_ids.contains("pg-causal-visible-high-sequence"));
    assert!(
        !causally_visible_ids.contains("pg-causal-delayed-low-sequence"),
        "a transaction committed after the physical View must remain invisible even when its reserved sequence is below MAX(sequence)"
    );
    loop {
        let projected = store
            .project_recall_outbox_batch("pg-causal-visibility-worker", 64)
            .await?;
        if projected.claimed == 0 {
            break;
        }
    }
    let causally_recalled = store
        .query_recall_documents(RecallDocumentSearchRequest {
            context_id: context_id.to_string(),
            normalized_query: Some(morphz::memory::normalize_recall_text("physical View")),
            start_time: None,
            end_time: None,
            before_sequence: None,
            through_sequence: Some(causal_view.event_sequence_upper_bound),
            through_mind_version: Some(replaced.version),
            event_visibility_snapshot: causal_view.event_visibility_snapshot,
            excluded_event_ids: Vec::new(),
            excluded_frame_ids: Vec::new(),
            limit: 16,
        })
        .await?;
    let causally_recalled_ids = causally_recalled
        .iter()
        .map(|hit| hit.document_id.as_str())
        .collect::<BTreeSet<_>>();
    assert!(causally_recalled_ids.contains("pg-causal-visible-high-sequence"));
    assert!(
        !causally_recalled_ids.contains("pg-causal-delayed-low-sequence"),
        "the Recall projection must preserve the PostgreSQL transaction snapshot before ranking and LIMIT"
    );
    audit_pool.close().await;

    drop(store);
    let restarted =
        PostgresStore::new_for_runtime(&scoped_url, 4, Arc::new(Observability::default()), true)
            .await?;
    assert_eq!(
        restarted
            .get_context_state(context_id)
            .await?
            .unwrap()
            .state,
        replaced
    );
    assert_eq!(
        restarted
            .get_context_state(seed_context_id)
            .await?
            .expect("seeded Context must survive PostgreSQL Runtime restart")
            .state,
        seeded,
    );
    assert_eq!(
        restarted
            .get_latest_context_snapshot(seed_context_id)
            .await?
            .expect("seed recovery boundary must survive PostgreSQL Runtime restart"),
        seed_snapshot,
    );
    drop(restarted);
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&administration)
        .await?;
    Ok(())
}

#[tokio::test]
async fn postgres_cognitive_snapshot_fences_late_commits_and_reuses_directory(
) -> Result<(), TestError> {
    use morphz::memory::{
        cognitive_snapshot::{Collection, Directory, Scope},
        NewPrincipal,
    };
    use morphz::orchestrator::context::{ContextEngine, ContextViewManifest};
    let Ok(url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    let (admin, schema, scoped) = isolated_database_url(&url, "cognitive_fork").await?;
    let store = Arc::new(PostgresStore::new(&scoped, 6).await?);
    create_bundle(&store, "agent", "parent", "origin").await;
    store
        .ensure_principal(NewPrincipal {
            id: "owner".into(),
            provider_id: "test".into(),
            assurance: "test".into(),
            display_name: None,
        })
        .await?;
    store.bind_session_principal("origin", "owner").await?;
    let scope = Scope {
        principal_id: "owner".into(),
        session_id: "origin".into(),
        context_id: "parent".into(),
    };
    let engine = ContextEngine::new(store.clone(), Default::default())
        .with_session_store(store.clone())
        .with_context_store(store.clone())
        .with_session_projection_store(store.clone())
        .with_recall_projection_store(store.clone());
    engine
        .apply_context_transaction(
            "parent",
            "origin",
            "(context-tx (base-version 0) (create f (fact initial)))",
        )
        .await?;
    let mut delayed = store.pool().begin().await?;
    let seq:i64=sqlx::query_scalar("INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,payload)
        VALUES ('low',$1,'User','user_message','chat/user_message','parent','origin',$2) RETURNING sequence")
        .bind(chrono::Utc::now().to_rfc3339()).bind(json!({"context_id":"parent","session_id":"origin","text":"late"}))
        .fetch_one(&mut *delayed).await?;
    sqlx::query(
        "INSERT INTO session_projections(event_id,context_id,session_id,event_sequence)
       VALUES ('low','parent','origin',$1)",
    )
    .bind(seq)
    .execute(&mut *delayed)
    .await?;
    store
        .append(Event::new(
            "high".into(),
            "User".into(),
            morphz::event::TYPE_USER_MESSAGE.into(),
            "chat/user_message".into(),
            json!({"context_id":"parent","session_id":"origin","text":"seen"})
                .as_object()
                .unwrap()
                .clone(),
        ))
        .await?;
    let root = store
        .read_context_encoding_state_snapshot("parent", &["origin".to_string()], false, None)
        .await?;
    assert!(root.event_sequence_upper_bound > seq as u64);
    let mut view =
        ContextViewManifest::context_wide("parent", 1, root.event_sequence_upper_bound, [], []);
    view.event_visibility_snapshot = root.event_visibility_snapshot;
    let first = engine
        .capture_cognitive_snapshot(&scope, &view, "capture")
        .await?;
    delayed.commit().await?;
    assert_eq!(
        engine
            .capture_cognitive_snapshot(&scope, &view, "capture")
            .await?,
        first
    );
    assert!(engine
        .capture_cognitive_snapshot(&scope, &view, "stale")
        .await
        .unwrap_err()
        .to_string()
        .contains("VIEW_CHANGED"));
    let page = store
        .list_cognitive_snapshot(
            &scope,
            &Directory {
                snapshot_id: first.snapshot_id.clone(),
                collection: Collection::Inbox,
                limit: 10,
                cursor: None,
            },
        )
        .await?;
    assert_eq!(page.items.len(), 1);
    assert!(
        matches!(&page.items[0],morphz::memory::cognitive_snapshot::Member::Observation{id,..} if id=="high")
    );
    store
        .release_cognitive_snapshot(&scope, &first.snapshot_id)
        .await?;
    assert!(store
        .read_cognitive_snapshot(&scope, &first.snapshot_id)
        .await
        .is_err());
    store.pool().close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await?;
    Ok(())
}

#[tokio::test]
async fn postgres_context_db_periodic_snapshot_boundary_is_atomic_sparse_and_restartable_when_configured(
) -> Result<(), TestError> {
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    let (administration, schema, scoped_url) =
        isolated_database_url(&database_url, "snapshot_boundary").await?;
    let store =
        PostgresStore::new_for_runtime(&scoped_url, 8, Arc::new(Observability::default()), true)
            .await?;
    let context_id = "contextdb-pg-snapshot-boundary";
    create_bundle(
        &store,
        "contextdb-pg-snapshot-agent",
        context_id,
        "contextdb-pg-snapshot-session",
    )
    .await;

    let at_63 = MindState {
        version: 63,
        mutation_clocks: ContextMutationClocks {
            global_barrier_version: 63,
            ..ContextMutationClocks::default()
        },
        ..MindState::default()
    };
    store
        .initialize_context_state(
            context_id,
            &at_63,
            &context_state_commitment(&at_63)?,
            Some("import-at-63"),
            &[],
        )
        .await?;

    let at_64 = MindState {
        version: 64,
        mutation_clocks: ContextMutationClocks {
            global_barrier_version: 64,
            ..at_63.mutation_clocks.clone()
        },
        ..at_63.clone()
    };
    let rejected_event = context_event("contextdb-pg-snapshot-rejected-64", context_id);
    store
        .append(Event::new(
            rejected_event.id.clone(),
            "Conflicting-Actor".to_string(),
            "test-conflict".to_string(),
            "test/conflict".to_string(),
            serde_json::Map::new(),
        ))
        .await?;
    assert!(store
        .commit_context_mutation_transaction(
            &rejected_event,
            &[],
            &SessionProjectionMutation::default(),
            &mutation_plan(context_id, &at_63, &at_64),
            &at_64,
            &context_state_commitment(&at_64)?,
            &[],
        )
        .await
        .is_err());
    assert_eq!(
        store
            .get_context_state(context_id)
            .await?
            .expect("revision-63 Context must remain installed")
            .state,
        at_63,
        "a later Event failure must roll the native revision-64 AST mutation back",
    );
    assert!(store
        .get_latest_context_snapshot(context_id)
        .await?
        .is_none());

    let event_64 = context_event("contextdb-pg-snapshot-event-64", context_id);
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &event_64,
                &[],
                &SessionProjectionMutation::default(),
                &mutation_plan(context_id, &at_63, &at_64),
                &at_64,
                &context_state_commitment(&at_64)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));
    let snapshot_64 = store
        .get_latest_context_snapshot(context_id)
        .await?
        .expect("revision 64 must create the periodic full-state snapshot");
    assert_eq!(snapshot_64.revision, 64);
    assert_eq!(snapshot_64.state, serde_json::to_value(&at_64)?);
    assert_eq!(snapshot_64.state_hash, state_hash(&at_64));
    assert_eq!(snapshot_64.head_event_id, event_64.id);
    assert!(store
        .get_context_snapshot_at_or_before(context_id, 63)
        .await?
        .is_none());
    assert_eq!(
        store
            .get_context_snapshot_at_or_before(context_id, 64)
            .await?,
        Some(snapshot_64.clone())
    );

    let at_65 = MindState {
        version: 65,
        mutation_clocks: ContextMutationClocks {
            global_barrier_version: 65,
            ..at_64.mutation_clocks.clone()
        },
        ..at_64.clone()
    };
    let event_65 = context_event("contextdb-pg-snapshot-event-65", context_id);
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &event_65,
                &[],
                &SessionProjectionMutation::default(),
                &mutation_plan(context_id, &at_64, &at_65),
                &at_65,
                &context_state_commitment(&at_65)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM mind_snapshots WHERE context_id = $1",)
            .bind(context_id)
            .fetch_one(store.pool())
            .await?,
        1,
        "revision 65 must not materialize a second full-state snapshot",
    );
    let step = store
        .next_mind_transaction(context_id, 0, i64::MAX as u64)
        .await?
        .unwrap();
    assert_eq!(step.id, event_64.id);
    let seq = step.sequence.unwrap();
    assert!(store
        .next_mind_transaction(context_id, seq, seq)
        .await?
        .is_none());
    let step = store
        .next_mind_transaction(context_id, seq, i64::MAX as u64)
        .await?
        .unwrap();
    assert_eq!(step.id, event_65.id);

    store.pool().close().await;
    drop(store);
    let restarted =
        PostgresStore::new_for_runtime(&scoped_url, 4, Arc::new(Observability::default()), true)
            .await?;
    assert_eq!(
        restarted
            .get_context_state(context_id)
            .await?
            .expect("Context must survive PostgreSQL Runtime restart")
            .state,
        at_65,
    );
    assert_eq!(
        restarted
            .get_latest_context_snapshot(context_id)
            .await?
            .expect("periodic snapshot must survive PostgreSQL Runtime restart"),
        snapshot_64,
    );
    restarted.pool().close().await;
    drop(restarted);
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&administration)
        .await?;
    Ok(())
}

#[tokio::test]
async fn postgres_batch2_startup_renames_experimental_contextdb_and_retires_legacy_tables_idempotently(
) -> Result<(), TestError> {
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    let (administration, schema, scoped_url) =
        isolated_database_url(&database_url, "batch2_upgrade").await?;
    let (_, peer_schema, _) = isolated_database_url(&database_url, "batch2_peer").await?;
    sqlx::query(&format!(
        "CREATE TABLE {peer_schema}.experimental_contextdb_nodes (context_id TEXT NOT NULL, parent_id TEXT, order_key BIGINT NOT NULL, node_id TEXT NOT NULL)"
    ))
    .execute(&administration)
    .await?;
    sqlx::query(&format!(
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON {peer_schema}.experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)"
    ))
    .execute(&administration)
    .await?;
    sqlx::query(&format!(
        "CREATE TABLE {peer_schema}.contextdb_nodes AS SELECT 'peer-node'::text AS node_id"
    ))
    .execute(&administration)
    .await?;
    let separator = if database_url.contains('?') { '&' } else { '?' };
    let search_url = format!(
        "{database_url}{separator}options=-csearch_path%3D{schema}%2C{peer_schema}%2Cpublic"
    );

    let store = PostgresStore::new(&scoped_url, 4).await?;
    create_bundle(&store, "agent-upgrade", "ctx-upgrade", "sess-upgrade").await;
    let state = MindState {
        version: 1,
        frames: vec![ContextFrame {
            id: "frame-upgrade".to_string(),
            body: "(fact pg-survived-rename)".to_string(),
            sources: vec!["evt-1".to_string()],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        }],
        ..MindState::default()
    };
    let expected_hash = state_hash(&state);
    store
        .initialize_context_state(
            "ctx-upgrade",
            &state,
            &context_state_commitment(&state)?,
            None,
            &[],
        )
        .await?;
    store.pool().close().await;
    drop(store);

    let mut conn = sqlx::PgConnection::connect(&scoped_url).await?;
    for sql in [
        "DROP INDEX IF EXISTS idx_contextdb_nodes_parent",
        "ALTER TABLE contextdb_receipts RENAME TO experimental_contextdb_receipts",
        "ALTER TABLE contextdb_nodes RENAME TO experimental_contextdb_nodes",
        "ALTER TABLE contextdb_runtime_heads RENAME TO experimental_contextdb_runtime_heads",
        "ALTER TABLE contextdb_contexts RENAME TO experimental_contextdb_contexts",
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
        "CREATE TABLE cognitive_store_control (singleton BIGINT PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
        "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
        "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, signal_id TEXT, created_at TEXT NOT NULL, resolved_at TEXT)",
        "INSERT INTO signal_outbox VALUES ('evt-resolved', 'discarded', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z')",
    ] {
        sqlx::query(sql).execute(&mut conn).await?;
    }
    let state_json = serde_json::to_string(&state)?;
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-upgrade', 1, $1::jsonb, $2, '2026-01-01T00:00:00Z')",
    )
    .bind(&state_json)
    .bind(&expected_hash)
    .execute(&mut conn)
    .await?;
    sqlx::query(
        "INSERT INTO context_heads VALUES ('ctx-upgrade', 1, $1, NULL, '2026-01-01T00:00:00Z')",
    )
    .bind(&expected_hash)
    .execute(&mut conn)
    .await?;
    conn.close().await?;

    let refusal = PostgresStore::new(&search_url, 4)
        .await
        .err()
        .expect("unfenced writer must not migrate");
    assert!(
        refusal.to_string().contains("fence-aware Runtime writer"),
        "{refusal}"
    );
    let mut check = sqlx::PgConnection::connect(&search_url).await?;
    // The CI database also holds a separate Runtime in public. The migrator
    // owns only its current schema; absence must not resolve through search_path.
    let tables: (bool, bool, bool, bool) = sqlx::query_as(
        "SELECT
           to_regclass(format('%I.mind_projections', $1::text)) IS NOT NULL,
           to_regclass(format('%I.experimental_contextdb_nodes', $1::text)) IS NOT NULL,
           to_regclass(format('%I.contextdb_nodes', $1::text)) IS NOT NULL,
           to_regclass(format('%I.morphz_session_io_guard', $1::text)) IS NOT NULL",
    )
    .bind(&schema)
    .fetch_one(&mut check)
    .await?;
    assert_eq!(tables, (true, true, false, false));
    check.close().await?;

    for _ in 0..2 {
        let reopened = PostgresStore::new_for_runtime(
            &search_url,
            4,
            Arc::new(Observability::default()),
            true,
        )
        .await?;
        for table in [
            "contextdb_contexts",
            "contextdb_runtime_heads",
            "contextdb_nodes",
            "contextdb_receipts",
        ] {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2)",
            )
            .bind(&schema)
            .bind(table)
            .fetch_one(reopened.pool())
            .await?;
            assert!(
                exists,
                "{table} must exist after PostgreSQL Batch 2 startup"
            );
        }
        let idx_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_contextdb_nodes_parent')",
        )
        .bind(&schema)
        .fetch_one(reopened.pool())
        .await?;
        assert!(idx_exists);
        let peer_idx_preserved: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_experimental_contextdb_nodes_parent')",
        )
        .bind(&peer_schema)
        .fetch_one(&administration)
        .await?;
        assert!(
            peer_idx_preserved,
            "upgrading one schema must never drop idx_experimental_contextdb_nodes_parent from peer schema"
        );
        let peer_node: String = sqlx::query_scalar(&format!(
            "SELECT node_id FROM {peer_schema}.contextdb_nodes"
        ))
        .fetch_one(&administration)
        .await?;
        assert_eq!(peer_node, "peer-node");
        for gone in [
            "experimental_contextdb_contexts",
            "experimental_contextdb_runtime_heads",
            "experimental_contextdb_nodes",
            "experimental_contextdb_receipts",
            "signal_outbox",
            "mind_projections",
            "context_heads",
            "cognitive_store_control",
        ] {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2)",
            )
            .bind(&schema)
            .bind(gone)
            .fetch_one(reopened.pool())
            .await?;
            assert!(!exists, "{gone} must be retired/dropped in PostgreSQL");
        }
        assert_eq!(
            reopened
                .get_context_state("ctx-upgrade")
                .await?
                .unwrap()
                .state,
            state
        );
        reopened.pool().close().await;
    }

    sqlx::query(&format!("DROP SCHEMA {peer_schema} CASCADE"))
        .execute(&administration)
        .await?;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&administration)
        .await?;
    Ok(())
}

#[tokio::test]
async fn postgres_batch2_startup_migration_fails_closed_on_unmigrated_pending_or_dual_tables(
) -> Result<(), TestError> {
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    for case in [
        "legacy_control",
        "unsupported_control",
        "unmigrated_mind_projections",
        "stale_contextdb_behind_mind_projections",
        "divergent_equal_revision_mind_projections",
        "unmigrated_context_heads",
        "divergent_equal_revision_context_heads_head_event_id",
        "pending_signal_outbox",
        "unknown_signal_outbox_status",
        "dual_contextdb_tables",
        "mixed_contextdb_family",
    ] {
        let (administration, schema, scoped_url) =
            isolated_database_url(&database_url, &format!("batch2_fail_{case}")).await?;
        let store = PostgresStore::new(&scoped_url, 2).await?;
        let mut base_hash = String::new();
        if matches!(
            case,
            "stale_contextdb_behind_mind_projections"
                | "divergent_equal_revision_mind_projections"
                | "divergent_equal_revision_context_heads_head_event_id"
        ) {
            create_bundle(&store, "agent-existing", "ctx-existing", "sess-existing").await;
            let state = MindState {
                version: 1,
                ..MindState::default()
            };
            base_hash = state_hash(&state);
            store
                .initialize_context_state(
                    "ctx-existing",
                    &state,
                    &context_state_commitment(&state)?,
                    None,
                    &[],
                )
                .await?;
        }
        store.pool().close().await;
        drop(store);

        let mut conn = sqlx::PgConnection::connect(&scoped_url).await?;
        match case {
            "legacy_control" | "unsupported_control" => {
                let value = if case == "legacy_control" {
                    "legacy"
                } else {
                    "unknown_engine"
                };
                sqlx::query(
                    "CREATE TABLE cognitive_store_control (singleton BIGINT PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await?;
                sqlx::query(
                    "INSERT INTO cognitive_store_control VALUES (1, $1, '2026-01-01T00:00:00Z')",
                )
                .bind(value)
                .execute(&mut conn)
                .await?;
            }
            "unmigrated_mind_projections"
            | "stale_contextdb_behind_mind_projections"
            | "divergent_equal_revision_mind_projections" => {
                sqlx::query(
                    "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await?;
                let (ctx_id, rev, hash) = match case {
                    "unmigrated_mind_projections" => ("ctx-missing", 0_i64, "h".to_string()),
                    "stale_contextdb_behind_mind_projections" => ("ctx-existing", 2_i64, base_hash),
                    "divergent_equal_revision_mind_projections" => {
                        ("ctx-existing", 1_i64, "different-hash".to_string())
                    }
                    _ => unreachable!(),
                };
                sqlx::query(
                    "INSERT INTO mind_projections VALUES ($1, $2, '{}'::jsonb, $3, '2026-01-01T00:00:00Z')",
                )
                .bind(ctx_id)
                .bind(rev)
                .bind(hash)
                .execute(&mut conn)
                .await?;
            }
            "unmigrated_context_heads" | "divergent_equal_revision_context_heads_head_event_id" => {
                sqlx::query(
                    "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await?;
                if case == "unmigrated_context_heads" {
                    sqlx::query(
                        "INSERT INTO context_heads VALUES ('ctx-missing', 0, 'h', NULL, '2026-01-01T00:00:00Z')",
                    )
                    .execute(&mut conn)
                    .await?;
                } else {
                    sqlx::query(
                        "INSERT INTO context_heads VALUES ('ctx-existing', 1, $1, 'evt-seed', '2026-01-01T00:00:00Z')",
                    )
                    .bind(&base_hash)
                    .execute(&mut conn)
                    .await?;
                }
            }
            "pending_signal_outbox" | "unknown_signal_outbox_status" => {
                let status = if case == "pending_signal_outbox" {
                    "pending"
                } else {
                    "unknown"
                };
                sqlx::query(
                    "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL)",
                )
                .execute(&mut conn)
                .await?;
                sqlx::query(
                    "INSERT INTO signal_outbox VALUES ('evt-unresolved', $1, '2026-01-01T00:00:00Z')",
                )
                .bind(status)
                .execute(&mut conn)
                .await?;
            }
            "dual_contextdb_tables" => {
                sqlx::query(
                    "CREATE TABLE experimental_contextdb_contexts (context_id TEXT PRIMARY KEY)",
                )
                .execute(&mut conn)
                .await?;
            }
            "mixed_contextdb_family" => {
                sqlx::query("DROP TABLE contextdb_receipts")
                    .execute(&mut conn)
                    .await?;
                sqlx::query(
                    "CREATE TABLE experimental_contextdb_receipts (context_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, receipt_json JSONB NOT NULL, committed_at TEXT NOT NULL, PRIMARY KEY(context_id, idempotency_key))",
                )
                .execute(&mut conn)
                .await?;
            }
            _ => unreachable!(),
        }
        conn.close().await?;

        let err = PostgresStore::new(&scoped_url, 2)
            .await
            .err()
            .unwrap_or_else(|| panic!("{case} must fail closed"));
        let msg = err.to_string();
        match case {
            "legacy_control" => assert!(msg.contains("retired 'legacy'"), "{msg}"),
            "unsupported_control" => assert!(msg.contains("unsupported store"), "{msg}"),
            "unmigrated_mind_projections"
            | "stale_contextdb_behind_mind_projections"
            | "unmigrated_context_heads"
            | "divergent_equal_revision_context_heads_head_event_id" => {
                assert!(msg.contains("unmigrated"), "{msg}")
            }
            "divergent_equal_revision_mind_projections" => {
                assert!(msg.contains("corrupt") || msg.contains("diverges"), "{msg}")
            }
            "pending_signal_outbox" | "unknown_signal_outbox_status" => {
                assert!(msg.contains("still contains pending"), "{msg}")
            }
            "dual_contextdb_tables" | "mixed_contextdb_family" => {
                assert!(msg.contains("simultaneously contains"), "{msg}")
            }
            _ => unreachable!(),
        }
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&administration)
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn postgres_batch2_fenced_upgrade_reconciles_session_io_guard_across_double_reboot(
) -> Result<(), TestError> {
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    let (administration, schema, scoped_url) =
        isolated_database_url(&database_url, "batch2_fence").await?;
    let store =
        PostgresStore::new_for_runtime(&scoped_url, 4, Arc::new(Observability::default()), true)
            .await?;
    create_bundle(&store, "agent-fence", "ctx-fence", "sess-fence").await;
    let initial = MindState::default();
    let initial_hash = state_hash(&initial);
    store
        .initialize_context_state(
            "ctx-fence",
            &initial,
            &context_state_commitment(&initial)?,
            None,
            &[],
        )
        .await?;
    store.pool().close().await;
    drop(store);

    let mut conn = sqlx::PgConnection::connect(&scoped_url).await?;
    for sql in [
        "DROP INDEX IF EXISTS idx_contextdb_nodes_parent",
        "ALTER TABLE contextdb_receipts RENAME TO experimental_contextdb_receipts",
        "ALTER TABLE contextdb_nodes RENAME TO experimental_contextdb_nodes",
        "ALTER TABLE contextdb_runtime_heads RENAME TO experimental_contextdb_runtime_heads",
        "ALTER TABLE contextdb_contexts RENAME TO experimental_contextdb_contexts",
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
        "CREATE TABLE cognitive_store_control (singleton BIGINT PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
        "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
        "CREATE TABLE signal_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL)",
        "INSERT INTO signal_outbox VALUES ('evt-done', 'discarded', '2026-01-01T00:00:00Z')",
    ] {
        sqlx::query(sql).execute(&mut conn).await?;
    }
    let initial_json = serde_json::to_string(&initial)?;
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-fence', 0, $1::jsonb, $2, '2026-01-01T00:00:00Z')",
    )
    .bind(&initial_json)
    .bind(&initial_hash)
    .execute(&mut conn)
    .await?;
    sqlx::query(
        "INSERT INTO context_heads VALUES ('ctx-fence', 0, $1, NULL, '2026-01-01T00:00:00Z')",
    )
    .bind(&initial_hash)
    .execute(&mut conn)
    .await?;
    conn.close().await?;

    fence::install_postgres(&scoped_url).await?;
    assert!(fence::postgres_status(&scoped_url).await?.installed);

    // Non-IO writer must stay fenced before and after reconciliation.
    assert!(PostgresStore::new_for_runtime(
        &scoped_url,
        2,
        Arc::new(Observability::default()),
        false
    )
    .await
    .is_err());

    // Double reboot with session_io = true reconciles the guard and allows writes.
    for boot in 1..=2 {
        let reopened = PostgresStore::new_for_runtime(
            &scoped_url,
            4,
            Arc::new(Observability::default()),
            true,
        )
        .await?;
        assert!(fence::postgres_status(&scoped_url).await?.installed);
        let current = reopened.get_context_state("ctx-fence").await?.unwrap();
        let mut next = current.state.clone();
        next.version = current.revision + 1;
        next.retired.insert(format!("boot-{boot}"));
        let plan = ContextMutationPlan {
            context_id: "ctx-fence".to_string(),
            expected_revision: current.revision,
            next_revision: next.version,
            expected_state_hash: current.state_hash.clone(),
            next_state_hash: state_hash(&next),
            mutations: vec![ContextStateMutation::Upsert {
                value: ContextNodeValue::Retired(format!("boot-{boot}")),
                order: None,
            }],
        };
        let committed = reopened
            .commit_context_mutation_transaction(
                &context_event(&format!("ctx-fence-boot-{boot}"), "ctx-fence"),
                &[],
                &SessionProjectionMutation::default(),
                &plan,
                &next,
                &context_state_commitment(&next)?,
                &[],
            )
            .await?;
        assert!(matches!(committed, ContextStateCommit::Committed { .. }));
        reopened.pool().close().await;
    }

    assert!(PostgresStore::new_for_runtime(
        &scoped_url,
        2,
        Arc::new(Observability::default()),
        false
    )
    .await
    .is_err());

    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&administration)
        .await?;
    Ok(())
}

#[tokio::test]
async fn postgres_batch2_incomplete_ast_and_unfenced_atomic_v2_seal() -> Result<(), TestError> {
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    for corrupt_kind in ["missing_node", "tampered_meta_head"] {
        let (administration, schema, scoped_url) =
            isolated_database_url(&database_url, &format!("ast_{corrupt_kind}")).await?;
        let store = PostgresStore::new(&scoped_url, 2).await?;
        create_bundle(&store, "agent-ast", "ctx-ast", "sess-ast").await;
        let state = MindState {
            version: 1,
            frames: vec![ContextFrame {
                id: "frame-ast".into(),
                body: "(fact pg-keep-me)".into(),
                sources: vec!["evt-ast-1".into()],
                provenance: FrameIdentityProvenance::default(),
                revision: 1,
                created_version: 1,
                updated_version: 1,
            }],
            ..MindState::default()
        };
        let expected_hash = state_hash(&state);
        store
            .initialize_context_state(
                "ctx-ast",
                &state,
                &context_state_commitment(&state)?,
                Some("evt-ast-1"),
                &[],
            )
            .await?;
        store.pool().close().await;
        drop(store);

        let mut conn = sqlx::PgConnection::connect(&scoped_url).await?;
        for sql in [
            "DROP INDEX IF EXISTS idx_contextdb_nodes_parent",
            "ALTER TABLE contextdb_receipts RENAME TO experimental_contextdb_receipts",
            "ALTER TABLE contextdb_nodes RENAME TO experimental_contextdb_nodes",
            "ALTER TABLE contextdb_runtime_heads RENAME TO experimental_contextdb_runtime_heads",
            "ALTER TABLE contextdb_contexts RENAME TO experimental_contextdb_contexts",
            "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
            "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
            "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
        ] {
            sqlx::query(sql).execute(&mut conn).await?;
        }
        sqlx::query(
            "INSERT INTO mind_projections VALUES ('ctx-ast', 1, $1::jsonb, $2, '2026-01-01T00:00:00Z')",
        )
        .bind(serde_json::to_string(&state)?)
        .bind(&expected_hash)
        .execute(&mut conn)
        .await?;
        sqlx::query(
            "INSERT INTO context_heads VALUES ('ctx-ast', 1, $1, 'evt-ast-1', '2026-01-01T00:00:00Z')",
        )
        .bind(&expected_hash)
        .execute(&mut conn)
        .await?;
        if corrupt_kind == "missing_node" {
            let deleted = sqlx::query(
                "DELETE FROM experimental_contextdb_nodes WHERE context_id = 'ctx-ast' AND parent_id = 'morphz/frames'",
            )
            .execute(&mut conn)
            .await?;
            assert_eq!(deleted.rows_affected(), 1);
        } else {
            let meta_body: String = sqlx::query_scalar(
                "SELECT body_sexpr FROM experimental_contextdb_nodes WHERE context_id = 'ctx-ast' AND node_id = 'morphz/meta'",
            )
            .fetch_one(&mut conn)
            .await?;
            let tampered = meta_body.replace("evt-ast-1", "evt-tampered");
            assert_ne!(tampered, meta_body);
            let updated = sqlx::query(
                "UPDATE experimental_contextdb_nodes SET body_sexpr = $1 WHERE context_id = 'ctx-ast' AND node_id = 'morphz/meta'",
            )
            .bind(tampered)
            .execute(&mut conn)
            .await?;
            assert_eq!(updated.rows_affected(), 1);
        }
        conn.close().await?;

        let err = PostgresStore::new_for_runtime(
            &scoped_url,
            2,
            Arc::new(Observability::default()),
            true,
        )
        .await
        .err()
        .expect("corrupt PG ContextDB AST must fail closed");
        let msg = err.to_string();
        assert!(
            msg.contains("ContextDB AST")
                || msg.contains("ContextDB integrity")
                || msg.contains("diverges")
                || msg.contains("corrupt"),
            "{corrupt_kind}: {msg}"
        );

        let mut verify_conn = sqlx::PgConnection::connect(&scoped_url).await?;
        for kept in [
            "mind_projections",
            "context_heads",
            "experimental_contextdb_nodes",
        ] {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = $1)",
            )
            .bind(kept)
            .fetch_one(&mut verify_conn)
            .await?;
            assert!(exists, "{kept} must be preserved when validation fails");
        }
        verify_conn.close().await?;
        sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
            .execute(&administration)
            .await?;
    }

    // Unfenced pre-Batch-2 PostgreSQL upgrade atomically seals Session IO v2 fence.
    let (administration, schema, scoped_url) =
        isolated_database_url(&database_url, "b2_unfenced_atomic").await?;
    let store = PostgresStore::new(&scoped_url, 2).await?;
    create_bundle(&store, "agent-u", "ctx-u", "sess-u").await;
    let state = MindState {
        version: 1,
        frames: vec![ContextFrame {
            id: "frame-u".into(),
            body: "(fact pg-atomic-upgrade)".into(),
            sources: vec![],
            provenance: FrameIdentityProvenance::default(),
            revision: 1,
            created_version: 1,
            updated_version: 1,
        }],
        ..MindState::default()
    };
    let hash = state_hash(&state);
    store
        .initialize_context_state(
            "ctx-u",
            &state,
            &context_state_commitment(&state)?,
            None,
            &[],
        )
        .await?;
    store.pool().close().await;
    drop(store);

    let mut conn = sqlx::PgConnection::connect(&scoped_url).await?;
    for sql in [
        "DROP INDEX IF EXISTS idx_contextdb_nodes_parent",
        "ALTER TABLE contextdb_receipts RENAME TO experimental_contextdb_receipts",
        "ALTER TABLE contextdb_nodes RENAME TO experimental_contextdb_nodes",
        "ALTER TABLE contextdb_runtime_heads RENAME TO experimental_contextdb_runtime_heads",
        "ALTER TABLE contextdb_contexts RENAME TO experimental_contextdb_contexts",
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
        "CREATE TABLE cognitive_store_control (singleton BIGINT PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
    ] {
        sqlx::query(sql).execute(&mut conn).await?;
    }
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-u', 1, $1::jsonb, $2, '2026-01-01T00:00:00Z')",
    )
    .bind(serde_json::to_string(&state)?)
    .bind(&hash)
    .execute(&mut conn)
    .await?;
    conn.close().await?;

    let upgraded =
        PostgresStore::new_for_runtime(&scoped_url, 2, Arc::new(Observability::default()), true)
            .await?;
    let status = fence::postgres_status(&scoped_url).await?;
    assert!(status.installed);
    assert_eq!(status.min_writer_version, Some(2));
    assert_eq!(
        upgraded
            .get_context_state("ctx-u")
            .await?
            .expect("ctx-u must remain readable")
            .state,
        state
    );
    upgraded.pool().close().await;

    assert!(PostgresStore::new_for_runtime(
        &scoped_url,
        2,
        Arc::new(Observability::default()),
        false
    )
    .await
    .is_err());

    let mut legacy_conn = sqlx::PgConnection::connect(&scoped_url).await?;
    let writer_err = sqlx::query("SELECT set_config('morphz.session_io_writer', '1', false)")
        .execute(&mut legacy_conn)
        .await;
    assert!(writer_err.is_ok());
    let write_rejected = sqlx::query(
        "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES ('v1-ctx', 'agent-u', 'V1', 'active', 'now', 'now')",
    )
    .execute(&mut legacy_conn)
    .await;
    assert!(
        write_rejected.is_err(),
        "v1 writer must be rejected after unfenced PG Batch 2 atomic v2 seal"
    );
    let retired_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename IN ('signal_outbox', 'mind_projections', 'context_heads', 'cognitive_store_control', 'experimental_contextdb_contexts'))",
    )
    .bind(&schema)
    .fetch_one(&mut legacy_conn)
    .await?;
    assert!(!retired_exists, "retired tables must stay absent");
    legacy_conn.close().await?;

    let reopened =
        PostgresStore::new_for_runtime(&scoped_url, 2, Arc::new(Observability::default()), true)
            .await?;
    assert_eq!(
        reopened
            .get_context_state("ctx-u")
            .await?
            .expect("ctx-u must survive legacy rollback rejection")
            .state,
        state
    );
    reopened.pool().close().await;

    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&administration)
        .await?;
    Ok(())
}

#[tokio::test]
async fn postgres_schema_bootstrap_never_removes_a_peer_runtime_fast_path() -> Result<(), TestError>
{
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    let (administration, peer_schema, peer_url) =
        isolated_database_url(&database_url, "peer_runtime").await?;
    let peer = PostgresStore::new(&peer_url, 2).await?;
    drop(peer);

    let suffix = chrono::Utc::now()
        .timestamp_nanos_opt()
        .ok_or("timestamp does not fit i64")?;
    let transient_schema = format!(
        "morphz_contextdb_transient_runtime_{}_{}",
        std::process::id(),
        suffix.unsigned_abs()
    );
    sqlx::query(&format!("CREATE SCHEMA {transient_schema}"))
        .execute(&administration)
        .await?;
    let separator = if database_url.contains('?') { '&' } else { '?' };
    let transient_url = format!(
        "{database_url}{separator}options=-csearch_path%3D{transient_schema}%2C{peer_schema}"
    );
    let transient =
        PostgresStore::new_for_runtime(&transient_url, 2, Arc::new(Observability::default()), true)
            .await?;
    drop(transient);
    sqlx::query(&format!("DROP SCHEMA {transient_schema} CASCADE"))
        .execute(&administration)
        .await?;

    for function_name in [
        "morphz_try_claim_fresh_dialogue_activation_v1",
        "morphz_update_thread_activation_v1",
    ] {
        let exists = sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS (
                 SELECT 1
                   FROM pg_proc function
                   JOIN pg_namespace namespace
                     ON namespace.oid = function.pronamespace
                  WHERE namespace.nspname = $1
                    AND function.proname = $2
               )"#,
        )
        .bind(&peer_schema)
        .bind(function_name)
        .fetch_one(&administration)
        .await?;
        assert!(
            exists,
            "bootstrapping and removing another schema must not delete {peer_schema}.{function_name}"
        );
    }

    sqlx::query(&format!("DROP SCHEMA {peer_schema} CASCADE"))
        .execute(&administration)
        .await?;
    Ok(())
}

#[tokio::test]
async fn postgres_batch2_retired_event_migrations_preserve_context_scope() -> Result<(), TestError>
{
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };
    let (administration, schema, scoped_url) =
        isolated_database_url(&database_url, "batch2_retired_scope").await?;
    let store = PostgresStore::new(&scoped_url, 4).await?;
    create_bundle(&store, "agent-a", "ctx-a", "sess-a").await;
    create_bundle(&store, "agent-b", "ctx-b", "sess-b").await;
    let initial = MindState::default();
    for ctx_id in ["ctx-a", "ctx-b"] {
        store
            .initialize_context_state(
                ctx_id,
                &initial,
                &context_state_commitment(&initial)?,
                None,
                &[],
            )
            .await?;
    }

    let msg_active = Event::new(
        "evt-b-msg-active".to_string(),
        "User".to_string(),
        "user_message".to_string(),
        "chat/user_message".to_string(),
        json!({
            "context_id": "ctx-b",
            "session_id": "sess-b",
            "text": "hello"
        })
        .as_object()
        .unwrap()
        .clone(),
    );
    let make_call = |id: &str| {
        Event::new(
            id.to_string(),
            "Agent-Morphz".to_string(),
            "agent_call".to_string(),
            "chat/assistant_call".to_string(),
            json!({
                "context_id": "ctx-b",
                "session_id": "sess-b",
                "attempt_id": format!("attempt-{id}"),
                "text": "",
                "tool_calls": [{
                    "id": format!("tool-{id}"),
                    "function": {"name": "search", "arguments": "{}"}
                }]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
    };
    let call_active = make_call("evt-b-call-active");
    let call_retired = make_call("evt-b-call-retired");
    store.append(msg_active.clone()).await?;
    store.append(call_active.clone()).await?;
    store.append(call_retired.clone()).await?;

    let mut next_a = initial.clone();
    next_a.version = 1;
    next_a.retired.insert(msg_active.id.clone());
    next_a.retired.insert(call_active.id.clone());
    let plan_a = mutation_plan_with(
        "ctx-a",
        &initial,
        &next_a,
        vec![
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Retired(msg_active.id.clone()),
                order: None,
            },
            ContextStateMutation::Upsert {
                value: ContextNodeValue::Retired(call_active.id.clone()),
                order: None,
            },
        ],
    );
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &context_event("ctx-a-retire", "ctx-a"),
                &[],
                &SessionProjectionMutation::default(),
                &plan_a,
                &next_a,
                &context_state_commitment(&next_a)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));

    let mut next_b = initial.clone();
    next_b.version = 1;
    next_b.retired.insert(call_retired.id.clone());
    let plan_b = mutation_plan_with(
        "ctx-b",
        &initial,
        &next_b,
        vec![ContextStateMutation::Upsert {
            value: ContextNodeValue::Retired(call_retired.id.clone()),
            order: None,
        }],
    );
    assert!(matches!(
        store
            .commit_context_mutation_transaction(
                &context_event("ctx-b-retire", "ctx-b"),
                &[],
                &SessionProjectionMutation::default(),
                &plan_b,
                &next_b,
                &context_state_commitment(&next_b)?,
                &[],
            )
            .await?,
        ContextStateCommit::Committed { .. }
    ));

    sqlx::query("DELETE FROM session_projections")
        .execute(store.pool())
        .await?;
    sqlx::query("DELETE FROM recall_projection_outbox")
        .execute(store.pool())
        .await?;
    sqlx::query(
        "DELETE FROM schema_migrations WHERE version IN ('20260719_01_session_projections', '20260820_01_tool_call_history')",
    )
    .execute(store.pool())
    .await?;
    store.pool().close().await;
    drop(store);

    let reopened = PostgresStore::new(&scoped_url, 4).await?;
    let projected_ids: BTreeSet<String> =
        sqlx::query_scalar("SELECT event_id FROM session_projections WHERE context_id = 'ctx-b'")
            .fetch_all(reopened.pool())
            .await?
            .into_iter()
            .collect();
    assert!(
        projected_ids.contains(&msg_active.id),
        "ctx-a retirement must not delete ctx-b message projection: {projected_ids:?}"
    );
    assert!(
        projected_ids.contains(&call_active.id),
        "ctx-a retirement must not suppress ctx-b tool_call projection: {projected_ids:?}"
    );
    assert!(
        !projected_ids.contains(&call_retired.id),
        "ctx-b's own retirement must still suppress evt-b-call-retired: {projected_ids:?}"
    );
    let outbox_call_ids: BTreeSet<String> = sqlx::query_scalar(
        "SELECT document_id FROM recall_projection_outbox WHERE context_id = 'ctx-b' AND document_kind = 'event'",
    )
    .fetch_all(reopened.pool())
    .await?
    .into_iter()
    .collect();
    assert!(
        outbox_call_ids.contains(&call_active.id),
        "ctx-a retirement must not suppress ctx-b tool_call recall backfill: {outbox_call_ids:?}"
    );
    assert!(
        !outbox_call_ids.contains(&call_retired.id),
        "ctx-b's own retirement must suppress evt-b-call-retired recall backfill: {outbox_call_ids:?}"
    );
    reopened.pool().close().await;

    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&administration)
        .await?;
    Ok(())
}

fn pg_mind_v20_hash(state: &MindState) -> String {
    use sha2::{Digest, Sha256};

    #[derive(serde::Serialize)]
    struct V20State<'a> {
        version: u64,
        frames: Vec<()>,
        relations: &'a [ContextRelation],
        retired: &'a BTreeSet<String>,
        protected: &'a BTreeSet<String>,
        checkpoints: Vec<()>,
    }

    assert!(
        state.frames.is_empty() && state.checkpoints.is_empty(),
        "helper computes v20 hash for frameless/checkpointless state"
    );
    let bytes = serde_json::to_vec(&V20State {
        version: state.version,
        frames: Vec::new(),
        relations: &state.relations,
        retired: &state.retired,
        protected: &state.protected,
        checkpoints: Vec::new(),
    })
    .unwrap();
    format!("{:x}", Sha256::digest(bytes))
}

async fn setup_pre_batch2_pg_v20_schema(
    database_url: &str,
    label: &str,
    state: &MindState,
    mp_state: &MindState,
    mp_hash: &str,
    ch_hash: &str,
) -> Result<(sqlx::PgPool, String, String), TestError> {
    let head_event = "evt-pg-v20";
    let (administration, schema, scoped_url) = isolated_database_url(database_url, label).await?;
    let store = PostgresStore::new(&scoped_url, 2).await?;
    morphz::memory::EventStore::append(&store, context_event(head_event, "ctx-pg-v20")).await?;
    create_bundle(&store, "agent-pg-v20", "ctx-pg-v20", "sess-pg-v20").await;
    store
        .initialize_context_state(
            "ctx-pg-v20",
            state,
            &context_state_commitment(state)?,
            Some(head_event),
            &[],
        )
        .await?;
    store.pool().close().await;
    drop(store);

    let mut conn = sqlx::PgConnection::connect(&scoped_url).await?;
    for sql in [
        "DROP INDEX IF EXISTS idx_contextdb_nodes_parent",
        "ALTER TABLE contextdb_receipts RENAME TO experimental_contextdb_receipts",
        "ALTER TABLE contextdb_nodes RENAME TO experimental_contextdb_nodes",
        "ALTER TABLE contextdb_runtime_heads RENAME TO experimental_contextdb_runtime_heads",
        "ALTER TABLE contextdb_contexts RENAME TO experimental_contextdb_contexts",
        "CREATE INDEX idx_experimental_contextdb_nodes_parent ON experimental_contextdb_nodes(context_id, parent_id, order_key, node_id)",
        "CREATE TABLE cognitive_store_control (singleton BIGINT PRIMARY KEY CHECK(singleton = 1), active_store TEXT NOT NULL, updated_at TEXT NOT NULL)",
        "INSERT INTO cognitive_store_control VALUES (1, 'context_db', '2026-01-01T00:00:00Z')",
        "CREATE TABLE mind_projections (context_id TEXT PRIMARY KEY, revision BIGINT NOT NULL, state_json JSONB NOT NULL, state_hash TEXT NOT NULL, updated_at TEXT NOT NULL)",
        "CREATE TABLE context_heads (context_id TEXT PRIMARY KEY, revision BIGINT NOT NULL, projection_hash TEXT NOT NULL, head_event_id TEXT, updated_at TEXT NOT NULL)",
    ] {
        sqlx::query(sql).execute(&mut conn).await?;
    }
    sqlx::query(
        "INSERT INTO mind_projections VALUES ('ctx-pg-v20', $1, $2, $3, '2026-01-01T00:00:00Z')",
    )
    .bind(i64::try_from(mp_state.version)?)
    .bind(serde_json::to_value(mp_state)?)
    .bind(mp_hash)
    .execute(&mut conn)
    .await?;
    sqlx::query(
        "INSERT INTO context_heads VALUES ('ctx-pg-v20', $1, $2, $3, '2026-01-01T00:00:00Z')",
    )
    .bind(i64::try_from(state.version)?)
    .bind(ch_hash)
    .bind(head_event)
    .execute(&mut conn)
    .await?;
    conn.close().await?;
    Ok((administration, schema, scoped_url))
}

#[tokio::test]
async fn postgres_batch2_v1_fenced_and_unfenced_upgrades_seal_to_v2_and_accept_v20_hashes(
) -> Result<(), TestError> {
    let Ok(database_url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
        return Ok(());
    };

    // Fresh schema opened with session_io=true remains unfenced.
    let (administration, fresh_schema, fresh_url) =
        isolated_database_url(&database_url, "batch2_fresh_io").await?;
    let fresh =
        PostgresStore::new_for_runtime(&fresh_url, 2, Arc::new(Observability::default()), true)
            .await?;
    fresh.pool().close().await;
    drop(fresh);
    assert!(!fence::postgres_status(&fresh_url).await?.installed);
    sqlx::query(&format!("DROP SCHEMA {fresh_schema} CASCADE"))
        .execute(&administration)
        .await?;

    let mut state = MindState {
        version: 1,
        ..MindState::default()
    };
    state.retired.insert("ret-v20".to_string());
    let canonical_hash = state_hash(&state);
    let v20_hash = pg_mind_v20_hash(&state);
    assert_ne!(v20_hash, canonical_hash);

    // 1. Unfenced pre-Batch-2 PG schema with v20 legacy hashes upgraded with session_io=true
    //    must accept v20 hashes AND auto-install v2 fence blocking pre-Batch-2 v1 rollback.
    let (_, unfenced_schema, unfenced_url) = setup_pre_batch2_pg_v20_schema(
        &database_url,
        "batch2_unfenced_v20",
        &state,
        &state,
        &v20_hash,
        &v20_hash,
    )
    .await?;
    assert!(!fence::postgres_status(&unfenced_url).await?.installed);
    let upgraded =
        PostgresStore::new_for_runtime(&unfenced_url, 4, Arc::new(Observability::default()), true)
            .await?;
    assert_eq!(
        upgraded
            .get_context_state("ctx-pg-v20")
            .await?
            .unwrap()
            .state,
        state
    );
    upgraded.pool().close().await;
    drop(upgraded);

    let status = fence::postgres_status(&unfenced_url).await?;
    assert!(status.installed);
    assert_eq!(status.min_writer_version, Some(2));

    // Verify simulated pre-Batch-2 v1 writer fails pre-DDL and on DML.
    assert!(PostgresStore::new(&unfenced_url, 2).await.is_err());
    let mut v1_conn = sqlx::PgConnection::connect(&unfenced_url).await?;
    let version: i64 = sqlx::query_scalar(
        "SELECT min_writer_version FROM morphz_session_io_guard WHERE singleton = 1",
    )
    .fetch_one(&mut v1_conn)
    .await?;
    assert_ne!(
        version, 1,
        "HEAD pre-DDL check (version != 1) must reject rollback before creating retired tables"
    );
    sqlx::query("SELECT set_config('morphz.session_io_writer', '1', false)")
        .execute(&mut v1_conn)
        .await?;
    for stmt in ["DELETE FROM events", "DELETE FROM contextdb_contexts"] {
        assert!(
            sqlx::query(stmt).execute(&mut v1_conn).await.is_err(),
            "{stmt} must fail for live v1 writer"
        );
    }
    v1_conn.close().await?;
    sqlx::query(&format!("DROP SCHEMA {unfenced_schema} CASCADE"))
        .execute(&administration)
        .await?;

    // 2. Genuine v1-fenced pre-Batch-2 PG schema upgrades to v2 and blocks live v1 writers.
    let (_, v1_schema, v1_url) = setup_pre_batch2_pg_v20_schema(
        &database_url,
        "batch2_v1_to_v2",
        &state,
        &state,
        &v20_hash,
        &v20_hash,
    )
    .await?;
    fence::install_postgres(&v1_url).await?;
    // Downgrade the freshly installed guard back to legacy v1 schema + function in-place.
    let mut conn = sqlx::PgConnection::connect(&v1_url).await?;
    sqlx::query("SELECT set_config('morphz.session_io_writer', '2', false)")
        .execute(&mut conn)
        .await?;
    let guard_trigger: String = sqlx::query_scalar(
        "SELECT tgname::text FROM pg_trigger WHERE tgrelid = 'morphz_session_io_guard'::regclass AND NOT tgisinternal",
    )
    .fetch_one(&mut conn)
    .await?;
    sqlx::query(&format!(
        "DROP TRIGGER \"{guard_trigger}\" ON morphz_session_io_guard"
    ))
    .execute(&mut conn)
    .await?;
    sqlx::query("UPDATE morphz_session_io_guard SET min_writer_version = 1 WHERE singleton = 1")
        .execute(&mut conn)
        .await?;
    let v1_body = format!(
        "BEGIN\nIF TG_TABLE_NAME = 'morphz_session_io_guard' THEN RAISE EXCEPTION 'Immutable Session IO guard'; END IF;\nIF COALESCE(pg_catalog.current_setting('morphz.session_io_writer', true), '') <> '1' OR COALESCE((SELECT min_writer_version FROM \"{}\".morphz_session_io_guard WHERE singleton=1), -1) <> 1 THEN RAISE EXCEPTION 'Incompatible Session IO writer'; END IF;\nRETURN NULL;\nEND;",
        v1_schema.replace('"', "\"\"")
    );
    sqlx::query(&format!(
        "CREATE OR REPLACE FUNCTION \"{}\".morphz_session_io_check_writer() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $f${v1_body}$f$",
        v1_schema.replace('"', "\"\"")
    ))
    .execute(&mut conn)
    .await?;
    sqlx::query(&format!(
        "CREATE TRIGGER \"{guard_trigger}\" BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON morphz_session_io_guard FOR EACH STATEMENT EXECUTE FUNCTION \"{}\".morphz_session_io_check_writer()",
        v1_schema.replace('"', "\"\"")
    ))
    .execute(&mut conn)
    .await?;
    sqlx::query(&format!(
        "ALTER TABLE morphz_session_io_guard ENABLE ALWAYS TRIGGER \"{guard_trigger}\""
    ))
    .execute(&mut conn)
    .await?;
    conn.close().await?;
    assert_eq!(
        fence::postgres_status(&v1_url).await?.min_writer_version,
        Some(1)
    );

    let upgraded_v1 =
        PostgresStore::new_for_runtime(&v1_url, 4, Arc::new(Observability::default()), true)
            .await?;
    upgraded_v1.pool().close().await;
    drop(upgraded_v1);
    assert_eq!(
        fence::postgres_status(&v1_url).await?.min_writer_version,
        Some(2)
    );
    let mut blocked_v1 = sqlx::PgConnection::connect(&v1_url).await?;
    sqlx::query("SELECT set_config('morphz.session_io_writer', '1', false)")
        .execute(&mut blocked_v1)
        .await?;
    for stmt in ["DELETE FROM events", "DELETE FROM contextdb_contexts"] {
        assert!(
            sqlx::query(stmt).execute(&mut blocked_v1).await.is_err(),
            "{stmt} must fail on v1 writer after upgrade to v2"
        );
    }
    blocked_v1.close().await?;
    sqlx::query(&format!("DROP SCHEMA {v1_schema} CASCADE"))
        .execute(&administration)
        .await?;

    // 3. True divergence with valid self-consistent v20 hash MUST still fail closed.
    let mut tampered = state.clone();
    tampered.retired.insert("tampered".to_string());
    let tampered_v20 = pg_mind_v20_hash(&tampered);
    let (_, bad_schema, bad_url) = setup_pre_batch2_pg_v20_schema(
        &database_url,
        "batch2_bad_v20",
        &state,
        &tampered,
        &tampered_v20,
        &v20_hash,
    )
    .await?;
    assert!(PostgresStore::new(&bad_url, 2).await.is_err());
    sqlx::query(&format!("DROP SCHEMA {bad_schema} CASCADE"))
        .execute(&administration)
        .await?;

    Ok(())
}
