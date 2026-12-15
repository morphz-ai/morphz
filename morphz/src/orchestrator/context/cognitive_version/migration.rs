pub(super) async fn install_points(tx: &mut Conn, generation: &str) -> ResultOf<()> {
    let bytes = D.bytes("manifest");
    for q in [
        "CREATE TABLE mz_version_control(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            generation TEXT NOT NULL, used BIGINT NOT NULL CHECK(used>=0),
            capacity BIGINT NOT NULL CHECK(capacity>=used))".to_owned(),
        format!("CREATE TABLE mz_version_points(session_id TEXT NOT NULL,created TEXT NOT NULL,event_id TEXT NOT NULL,
            manifest TEXT NOT NULL,checksum TEXT NOT NULL,lease TEXT NOT NULL,bytes BIGINT NOT NULL CHECK(bytes={bytes} AND bytes BETWEEN 1 AND {LIMIT}),
            PRIMARY KEY(session_id,created,event_id))"),
    ]{ sqlx::query(&q).execute(&mut *tx).await?; }
    sqlx::query("INSERT INTO mz_version_control VALUES(1,$1,0,$2)")
        .bind(generation)
        .bind(QUOTA)
        .execute(&mut *tx)
        .await?;

    Ok(())
}
pub(super) async fn install_guards(tx: &mut Conn, fresh: bool, nonce: &str) -> ResultOf<()> {
    let token = if D.sqlite() {
        "lower(hex(randomblob(16)))"
    } else {
        "gen_random_uuid()::text"
    };
    // No volatile defaults: upgraded rows use the initial generation until
    // the relevant scope changes. A new binding rotates the session only.
    if fresh {
        let source=format!("ALTER TABLE cognitive_contexts ADD COLUMN mz_version_source TEXT NOT NULL DEFAULT '{nonce}'");
        for q in [
            source.as_str(),
            "ALTER TABLE sessions ADD COLUMN mz_version_epoch TEXT",
        ] {
            sqlx::query(q).execute(&mut *tx).await?;
        }
    }
    let index=format!("CREATE INDEX mz_version_mind_revision ON events(context_id,({})) WHERE topic='{MIND_TOPIC}'",schema::safe_revision(D));
    if fresh {
        sqlx::query(&index).execute(&mut *tx).await?;
    }
    // Rotate only on authority or immutable-source mutations. Never on an
    // ordinary message, a new event, a Mind commit or a title/activity update.
    let mut guards = vec![
        (
            "binding",
            "session_principal_bindings",
            "session_id,principal_id,bound_at,unbound_at",
            "session",
            "IUD",
        ),
        (
            "context",
            "cognitive_contexts",
            "status,agent_id,seed_context_id",
            "id",
            "U",
        ),
        (
            "session",
            "sessions",
            if D.sqlite() {
                "status,agent_id,context_id,parent_session_id,context_sharing,permission_mode,sandbox_mode"
            } else {
                "status,agent_id,context_id,parent_session_id,context_sharing,permission_mode,sandbox_mode,attention_state,mount_kind"
            },
            "context_id",
            "UD",
        ),
        (
            "agent",
            "agents",
            "status,root_context_id",
            "root_context_id",
            "U",
        ),
        (
            "source",
            "events",
            "payload,topic,actor,type,timestamp,context_id,session_id,lane_id,id",
            "context_id",
            "UD",
        ),
        (
            "receipt",
            "session_message_requests",
            "session_id,client_message_id,event_id,created_at,lane_id",
            "session",
            "UD",
        ),
    ];
    if D.sqlite() {
        guards.push((
            "mount",
            "session_mounts",
            "session_id,generation,context_id,mount_kind,unmounted_at,attention_state",
            "context_id",
            "UD",
        ));
    }
    for (name, table, cols, key, ops) in guards {
        for op in ops.chars() {
            let trigger = format!("mz_version_{name}_{}", op.to_ascii_lowercase());
            let rows: &[&str] = match op {
                'I' => &["NEW"],
                'D' => &["OLD"],
                _ => &["OLD", "NEW"],
            };
            let (table_to_mark, column, field) = match name {
                "binding" | "receipt" | "mount" => ("sessions", "mz_version_epoch", "session_id"),
                "session" => ("sessions", "mz_version_epoch", "id"),
                _ => ("cognitive_contexts", "mz_version_source", key),
            };
            let ids = rows
                .iter()
                .map(|r| format!("{r}.{field}"))
                .collect::<Vec<_>>()
                .join(",");
            let action = match op {
                'I' => "INSERT".into(),
                'D' => "DELETE".into(),
                _ => format!("UPDATE OF {cols}"),
            };
            let changed = if op == 'U' {
                cols.split(',')
                    .map(|c| format!("OLD.{c} IS DISTINCT FROM NEW.{c}"))
                    .collect::<Vec<_>>()
                    .join(" OR ")
            } else {
                "TRUE".into()
            };
            let body = format!("UPDATE {table_to_mark} SET {column}={token} WHERE id IN ({ids});");
            let sql = if D.sqlite() {
                format!("CREATE TRIGGER {trigger} AFTER {action} ON {table} WHEN {changed} BEGIN {body} END")
            } else {
                if fresh {
                    let schema: String = sqlx::query_scalar("SELECT quote_ident(current_schema())")
                        .fetch_one(&mut *tx)
                        .await?;
                    sqlx::query(&format!("CREATE FUNCTION {trigger}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,{schema},pg_temp AS $guard$ BEGIN {body} RETURN NULL; END $guard$")).execute(&mut *tx).await?;
                }
                format!("CREATE TRIGGER {trigger} AFTER {action} ON {table} FOR EACH ROW WHEN ({changed}) EXECUTE FUNCTION {trigger}()")
            };
            if fresh {
                sqlx::query(&sql).execute(&mut *tx).await?;
            } else if D.sqlite() {
                let stored: String = sqlx::query_scalar(
                    "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=$1",
                )
                .bind(&trigger)
                .fetch_one(&mut *tx)
                .await?;
                if stored != sql {
                    return Err("version invalidation trigger changed".into());
                }
            } else {
                let installed:i64=sqlx::query_scalar("SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_class c ON c.oid=t.tgrelid WHERE t.tgname=$1 AND p.proname=$1 AND c.relname=$2 AND c.relnamespace=current_schema()::regnamespace AND p.pronamespace=c.relnamespace AND t.tgenabled='O' AND p.prosrc=$3").bind(&trigger).bind(table).bind(format!(" BEGIN {body} RETURN NULL; END ")).fetch_one(&mut *tx).await?;
                if installed != 1 {
                    return Err("version invalidation trigger changed".into());
                }
            }
        }
    }
    Ok(())
}
