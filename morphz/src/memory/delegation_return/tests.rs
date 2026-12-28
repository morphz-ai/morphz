use super::*;
use crate::memory::*;

async fn return_once(s: &(impl SessionStore + EventStore)) {
    s.ensure_agent(NewAgent {
        id: "a".into(),
        title: "owner".into(),
        root_context_id: "c".into(),
    })
    .await
    .unwrap();
    let context = |id: &str| NewCognitiveContext {
        id: id.into(),
        agent_id: "a".into(),
        title: id.into(),
    };
    let session = |id: &str, ctx: &str, mount_kind| NewSession {
        id: id.into(),
        agent_id: "a".into(),
        context_id: ctx.into(),
        parent_session_id: None,
        title: id.into(),
        mount_kind,
    };
    s.create_context(context("c")).await.unwrap();
    s.create_session(session("s", "c", SessionMountKind::ExistingContext))
        .await
        .unwrap();
    let event = |id: &str, actor: &str, typ: &str, topic: &str, fields: Value| {
        let mut p = fields.as_object().unwrap().clone();
        p.insert("context_id".into(), json!("c"));
        p.insert("session_id".into(), json!("s"));
        Event::new(id.into(), actor.into(), typ.into(), topic.into(), p)
    };
    s.append(event(
        "root",
        "Human",
        "user_message",
        "chat/user_message",
        json!({"text":"review"}),
    ))
    .await
    .unwrap();
    let owner = s
        .ensure_thread(NewThread {
            id: "t".into(),
            root_turn_id: "root".into(),
            agent_id: "a".into(),
            context_id: "c".into(),
            session_id: "s".into(),
            initiating_principal_id: None,
            kind: ThreadKind::Execution,
            executor_kind: "self".into(),
            executor_id: None,
            target_id: None,
            model_alias: None,
            reasoning_effort: None,
            response_annotations: crate::response_annotations::Protocol::On,
            supervision: ThreadSupervision::runtime("user"),
        })
        .await
        .unwrap();
    let activation = s
        .ensure_thread_activation(NewThreadActivation {
            id: "start".into(),
            agent_id: "a".into(),
            context_id: "c".into(),
            session_id: "s".into(),
            initiating_principal_id: None,
            root_turn_id: "root".into(),
            trigger_event_id: "root".into(),
            trigger_sequence: 1,
            trigger_kind: "chat/user_message".into(),
            parent_activation_id: None,
        })
        .await
        .unwrap();
    for (i, mode, status) in [
        (0, "detached", "success"),
        (1, "detached", "error"),
        (2, "detached", "success"),
        (3, "attached", "success"),
        (4, "detached", "cancelled"),
    ] {
        let child = format!("child-{i}");
        let ctx = format!("ctx-{i}");
        let id = format!("delegation_{i}");
        s.create_delegation_scaffold(
            context(&ctx),
            session(&child, &ctx, SessionMountKind::DelegationProjection),
            NewDelegation {
                id: id.clone(),
                agent_id: "a".into(),
                parent_context_id: "c".into(),
                parent_session_id: "s".into(),
                child_context_id: ctx.clone(),
                child_session_id: child.clone(),
                initiating_principal_id: None,
                task: "review".into(),
                success_when: None,
                context_scope: "blank".into(),
            },
        )
        .await
        .unwrap();
        let request = event(
            &format!("delegate_request_{i}"),
            "Parent-Agent-s",
            "agent_call",
            "chat/delegate",
            json!({
                "parent_context_id":"c","parent_session_id":"s","mode":mode,"delegation_id":id,
                "thread_id":"t","root_turn_id":"root","activation_id":"start","child_session_id":child,
                "child_context_id":if i == 2 {"other"} else {ctx.as_str()}
            }),
        );
        s.append(request).await.unwrap();
        let result = event(
            &format!("receipt-{i}"),
            &format!("Sub-Agent-{child}"),
            TYPE_TOOL_OUTPUT,
            "chat/tool_output",
            json!({
                "delegation_id":id, "tool_name":"delegate","tool_status":status,"subagent_context_id":ctx,
                "subagent_session_id":child,"text":"verified"
            }),
        );
        let (a, b) = tokio::join!(
            s.commit_routed_delegation_result(&id, result.clone()),
            s.commit_routed_delegation_result(&id, result.clone())
        );
        let mut accepted = [a.unwrap(), b.unwrap()].into_iter().flatten();
        let routed = accepted.next().unwrap();
        assert!(accepted.next().is_none(), "duplicate winner");
        let signal = s
            .thread_signal_for_event("c", &result.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(signal.thread_id == owner.id, i == 0);
        assert_eq!(routed.payload.contains_key("thread_id"), i == 0);
        if i == 0 {
            assert_eq!(routed.payload["root_turn_id"], "root");
            assert_eq!(routed.payload["response_annotations"], "on");
            assert_eq!(routed.payload["thread_generation"], owner.generation);
            assert_eq!(signal.parent_activation_id.as_deref(), Some("start"));
            let outcome = s
                .update_thread_activation(
                    &activation.id,
                    activation.revision,
                    ThreadActivationStatus::Running,
                    Some("test-runtime"),
                    Some(chrono::Utc::now() + chrono::Duration::seconds(60)),
                    None,
                )
                .await
                .unwrap();
            assert!(matches!(outcome, ThreadActivationMutation::Updated(_)));
            let early = event(
                "late",
                "Agent",
                "agent_call",
                "chat/reply",
                json!({
                    "thread_id":"t","root_turn_id":"root","disposition":"deliver","text":"early"
                }),
            );
            assert_eq!(
                s.commit_activation_outcome("start", &early).await.unwrap(),
                ActivationOutcomeCommit::DeferredByDelegationReturn
            );
            assert!(s
                .query(QueryFilter {
                    event_id: Some(early.id),
                    ..Default::default()
                })
                .await
                .unwrap()
                .is_empty());
        } else if status == "success" {
            assert_eq!(routed.payload["root_turn_id"], result.id);
        }
    }
}

// Bulk history is produced inside the isolated database, not loaded by the
// Runtime. An unrelated pending queue must not become a scan of all signals.
macro_rules! history {
    ($store:ident) => {{
        let db = $store.pool();
        for statement in [
            "INSERT INTO events(id,timestamp,actor,type,topic,context_id,session_id,payload)
             SELECT 'prior-'||n,'2026-01-01','Runtime','tool_output','chat/tool_output','c','s','{}' FROM old",
            "INSERT INTO thread_activations(id,agent_id,context_id,session_id,trigger_event_id,trigger_sequence,trigger_kind,root_turn_id,status,created_at,updated_at)
             SELECT 'act-'||n,'a','c','s','prior-'||n,n,'chat/tool_output','root','completed','2026-01-01','2026-01-01' FROM old",
            "INSERT INTO thread_signals(id,thread_id,event_id,sequence,kind,status,created_at)
             SELECT 'sig-'||n,CASE WHEN n<4000 THEN 't' ELSE
                  (SELECT thread_id FROM thread_signals WHERE event_id='receipt-1') END,
                  'prior-'||n,n,'chat/tool_output',CASE WHEN n<4000 THEN 'acknowledged' ELSE 'pending' END,'2026-01-01' FROM old",
        ] {
            let sql = format!("WITH RECURSIVE old(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM old WHERE n<5000) {statement}");
            sqlx::query(&sql).execute(db).await.unwrap();
        }
        for sql in ["ANALYZE thread_signals", "ANALYZE thread_activations", "ANALYZE events"] {
            sqlx::query(sql).execute(db).await.unwrap();
        }
        for (generation,want) in [(1_i64,Some("delegation")), (2,None)] {
            let pending = sqlx::query_scalar::<_,Option<String>>(PENDING_INPUT)
                .bind("t").bind(generation).fetch_one(db).await.unwrap();
            assert_eq!(pending.as_deref(), want);
        }
        // A stale origin, a closed owner, or lack of an active evaluator
        // must leave the independent delivery route intact.
        for sql in [
            "UPDATE threads SET generation=2 WHERE id='t'",
            "UPDATE threads SET status='completed' WHERE id='t'",
            "UPDATE thread_activations SET status='completed' WHERE id='start'",
        ] {
            let mut tx=db.begin().await.unwrap();
            sqlx::query(sql).execute(&mut *tx).await.unwrap();
            assert!(sqlx::query_as::<_,Parent>(LIVE_PARENT)
                .bind("delegate_request_0").bind("delegation_0")
                .fetch_optional(&mut *tx).await.unwrap().is_none());
            tx.rollback().await.unwrap();
        }
    }};
}

#[tokio::test]
async fn sqlite_returns_to_one_owner() {
    let dir = tempfile::tempdir().unwrap();
    let store = sqlite::SqliteStore::new(dir.path().join("owner.db").to_str().unwrap())
        .await
        .unwrap();
    return_once(&store).await;
    history!(store);
    for (sql, second, index) in [
        (LIVE_PARENT, "delegation_0", "root_turn_id=?"),
        (PENDING_INPUT, "1", "thread_id=? AND status=?"),
    ] {
        let explain = format!("EXPLAIN QUERY PLAN {sql}");
        let plan = sqlx::query(&explain)
            .bind(if sql == LIVE_PARENT {
                "delegate_request_0"
            } else {
                "t"
            })
            .bind(second)
            .fetch_all(store.pool())
            .await
            .unwrap()
            .iter()
            .map(|row| sqlx::Row::get::<String, _>(row, 3))
            .collect::<Vec<_>>()
            .join("\n");
        eprintln!("{plan}");
        assert!(
            plan.contains(index)
                && !plan.contains("SCAN s ")
                && !plan.contains("SCAN live ")
                && !plan.contains("SCAN e ")
                && !plan.contains("USE TEMP B-TREE"),
            "{plan}"
        );
    }
}

#[tokio::test]
#[ignore = "requires a dedicated MORPHZ_TEST_POSTGRES_URL"]
async fn postgres_returns_to_one_owner() {
    let url = std::env::var("MORPHZ_TEST_POSTGRES_URL").unwrap();
    let schema = format!("parallel_return_{}", std::process::id());
    let admin = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&admin)
        .await
        .unwrap();
    let sep = if url.contains('?') { '&' } else { '?' };
    let store = postgres::PostgresStore::new(
        &format!("{url}{sep}options=-csearch_path%3D{schema}%2Cpublic"),
        4,
    )
    .await
    .unwrap();
    return_once(&store).await;
    history!(store);
    let plan = sqlx::query_scalar::<_, String>(&format!(
        "EXPLAIN (ANALYZE, BUFFERS) {LIVE_PARENT} FOR UPDATE OF t"
    ))
    .bind("delegate_request_0")
    .bind("delegation_0")
    .fetch_all(store.pool())
    .await
    .unwrap()
    .join("\n");
    eprintln!("{plan}");
    assert!(
        plan.lines()
            .any(|l| l.contains("Index Cond:") && l.contains("root_turn_id ="))
            && !plan.contains("Seq Scan on thread_activations")
            && !plan.contains("Seq Scan on events"),
        "{plan}"
    );
    let plan =
        sqlx::query_scalar::<_, String>(&format!("EXPLAIN (ANALYZE, BUFFERS) {PENDING_INPUT}"))
            .bind("t")
            .bind(1_i64)
            .fetch_all(store.pool())
            .await
            .unwrap()
            .join("\n");
    eprintln!("{plan}");
    assert!(
        plan.lines()
            .filter(|l| l.contains("Index Cond:") && l.contains("thread_id ="))
            .count()
            == 2
            && !plan.contains("Seq Scan on events")
            && !plan.contains("Seq Scan on thread_signals"),
        "{plan}"
    );
    store.pool().close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&admin)
        .await
        .unwrap();
}
