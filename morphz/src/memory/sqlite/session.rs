use super::*;
use crate::memory::{PrincipalPolicyMutation, PrincipalPolicyRecord, PrincipalPolicyUpdate};
use crate::orchestrator::context::cognitive_version::{sqlite as branch, writable};

pub(super) fn build_update_session_query<'a>(
    id: &'a str,
    update: SessionUpdate,
    now: String,
) -> QueryBuilder<'a, Sqlite> {
    let mut query = QueryBuilder::<Sqlite>::new("UPDATE sessions SET ");
    {
        let mut separated = query.separated(", ");
        if let Some(title) = update.title {
            separated.push("title = ").push_bind_unseparated(title);
        }
        if let Some(status) = update.status {
            separated
                .push("status = ")
                .push_bind_unseparated(status.as_str());
        }
        if let Some(model_alias) = update.model_alias {
            separated
                .push("model_alias = ")
                .push_bind_unseparated(model_alias);
        }
        if let Some(reasoning_effort) = update.reasoning_effort {
            separated
                .push("reasoning_effort = ")
                .push_bind_unseparated(reasoning_effort);
        }
        if let Some(permission_mode) = update.permission_mode {
            separated
                .push("permission_mode = ")
                .push_bind_unseparated(permission_mode.map(|mode| mode.as_str()));
        }
        if let Some(sandbox_mode) = update.sandbox_mode {
            separated
                .push("sandbox_mode = ")
                .push_bind_unseparated(sandbox_mode.map(|mode| mode.as_str()));
        }
        if let Some(default_target_id) = update.default_target_id {
            if update.default_target_if_unset {
                separated
                    .push("default_target_id = COALESCE(default_target_id, ")
                    .push_bind_unseparated(default_target_id)
                    .push_unseparated(")");
            } else {
                separated
                    .push("default_target_id = ")
                    .push_bind_unseparated(default_target_id);
            }
        }
        if let Some(context_sharing) = update.context_sharing {
            separated
                .push("context_sharing = ")
                .push_bind_unseparated(context_sharing.as_str());
        }
        separated.push("updated_at = ").push_bind_unseparated(now);
    }
    query.push(" WHERE id = ").push_bind(id);
    query
}

#[async_trait::async_trait]
impl SessionDirectoryStore for SqliteStore {
    async fn ensure_principal(
        &self,
        principal: NewPrincipal,
    ) -> Result<PrincipalRecord, Box<dyn std::error::Error + Send + Sync>> {
        if principal.id.trim().is_empty()
            || principal.provider_id.trim().is_empty()
            || principal.assurance.trim().is_empty()
        {
            return Err("Principal id/provider_id/assurance 不能为空".into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO principals
               (id, provider_id, assurance, display_name, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 assurance = excluded.assurance,
                 display_name = COALESCE(excluded.display_name, principals.display_name),
                 updated_at = excluded.updated_at
               WHERE principals.provider_id = excluded.provider_id"#,
        )
        .bind(&principal.id)
        .bind(&principal.provider_id)
        .bind(&principal.assurance)
        .bind(&principal.display_name)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        let existing = self
            .get_principal(&principal.id)
            .await?
            .ok_or("Principal ensure 后无法读取")?;
        if existing.provider_id != principal.provider_id {
            return Err(format!(
                "Principal '{}' 已由 Provider '{}' 管理，不能改由 '{}' 接管",
                principal.id, existing.provider_id, principal.provider_id
            )
            .into());
        }
        Ok(existing)
    }

    async fn get_principal(
        &self,
        id: &str,
    ) -> Result<Option<PrincipalRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            "SELECT id, provider_id, assurance, display_name, created_at, updated_at FROM principals WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(principal_from_row))
    }

    async fn search_principals(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<PrincipalDirectoryPage, Box<dyn std::error::Error + Send + Sync>> {
        let normalized = query.trim().to_lowercase();
        let escaped = normalized
            .replace('\\', r"\\")
            .replace('%', r"\%")
            .replace('_', r"\_");
        let pattern = format!("%{escaped}%");
        let fetch_limit = limit.clamp(1, 100).saturating_add(1);
        let rows = sqlx::query(
            r#"WITH matched AS (
                 SELECT id, provider_id, assurance, display_name, created_at, updated_at
                 FROM principals
                 WHERE (? = ''
                    OR id LIKE ? ESCAPE '\' COLLATE NOCASE
                    OR COALESCE(display_name, '') LIKE ? ESCAPE '\' COLLATE NOCASE
                    OR provider_id LIKE ? ESCAPE '\' COLLATE NOCASE)
                   AND (? IS NULL OR id > ?)
                 ORDER BY id
                 LIMIT ?
               )
               SELECT m.id, m.provider_id, m.assurance, m.display_name,
                      m.created_at, m.updated_at,
                      COUNT(DISTINCT b.session_id) AS session_count,
                      COUNT(DISTINCT CASE WHEN s.status = 'active' THEN b.session_id END)
                        AS active_session_count,
                      COUNT(DISTINCT s.context_id) AS context_count,
                      MAX(s.last_activity_at) AS last_activity_at
               FROM matched m
               LEFT JOIN session_principal_bindings b
                 ON b.principal_id = m.id AND b.unbound_at IS NULL
               LEFT JOIN sessions s ON s.id = b.session_id
               GROUP BY m.id, m.provider_id, m.assurance, m.display_name,
                        m.created_at, m.updated_at
               ORDER BY m.id"#,
        )
        .bind(&normalized)
        .bind(&pattern)
        .bind(&pattern)
        .bind(&pattern)
        .bind(cursor)
        .bind(cursor)
        .bind(i64::try_from(fetch_limit)?)
        .fetch_all(&self.pool)
        .await?;
        let has_more = rows.len() > fetch_limit.saturating_sub(1);
        let mut entries = rows
            .iter()
            .take(fetch_limit.saturating_sub(1))
            .map(|row| {
                let last_activity_at = row
                    .get::<Option<String>, _>("last_activity_at")
                    .as_deref()
                    .map(parse_time);
                Ok(PrincipalDirectoryEntry {
                    principal: principal_from_row(row),
                    session_count: u64::try_from(row.get::<i64, _>("session_count"))?,
                    active_session_count: u64::try_from(row.get::<i64, _>("active_session_count"))?,
                    context_count: u64::try_from(row.get::<i64, _>("context_count"))?,
                    last_activity_at,
                })
            })
            .collect::<Result<Vec<_>, Box<dyn std::error::Error + Send + Sync>>>()?;
        let next_cursor = has_more
            .then(|| entries.last().map(|entry| entry.principal.id.clone()))
            .flatten();
        Ok(PrincipalDirectoryPage {
            entries: std::mem::take(&mut entries),
            next_cursor,
        })
    }

    async fn bind_session_principal(
        &self,
        session_id: &str,
        principal_id: &str,
    ) -> Result<SessionPrincipalBinding, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            r#"INSERT INTO session_principal_bindings
               (session_id, principal_id, bound_at, unbound_at)
               VALUES (?, ?, ?, NULL)
               ON CONFLICT(session_id, principal_id) DO UPDATE SET unbound_at = NULL"#,
        )
        .bind(session_id)
        .bind(principal_id)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        let row = sqlx::query(
            "SELECT session_id, principal_id, bound_at, unbound_at FROM session_principal_bindings WHERE session_id = ? AND principal_id = ?",
        )
        .bind(session_id)
        .bind(principal_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(session_principal_binding_from_row(&row))
    }

    async fn bind_unbound_sessions_to_principal(
        &self,
        principal_id: &str,
        include_archived: bool,
    ) -> Result<usize, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"INSERT INTO session_principal_bindings
               (session_id, principal_id, bound_at, unbound_at)
               SELECT s.id, ?, ?, NULL FROM sessions AS s
               WHERE (? OR s.status != 'archived')
                 AND NOT EXISTS (
                   SELECT 1 FROM session_principal_bindings AS active
                   WHERE active.session_id = s.id AND active.unbound_at IS NULL
                 )
               ON CONFLICT(session_id, principal_id) DO UPDATE SET unbound_at = NULL
               WHERE session_principal_bindings.unbound_at IS NOT NULL"#,
        )
        .bind(principal_id)
        .bind(&now)
        .bind(include_archived)
        .execute(&self.pool)
        .await?;
        usize::try_from(result.rows_affected())
            .map_err(|_| "Session Principal 批量绑定数超出 usize".into())
    }

    async fn list_session_principals(
        &self,
        session_id: &str,
    ) -> Result<Vec<SessionPrincipalBinding>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            "SELECT session_id, principal_id, bound_at, unbound_at FROM session_principal_bindings WHERE session_id = ? AND unbound_at IS NULL ORDER BY principal_id",
        )
        .bind(session_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .iter()
            .map(session_principal_binding_from_row)
            .collect())
    }

    async fn list_context_principal_bindings(
        &self,
        context_id: &str,
    ) -> Result<Vec<SessionPrincipalBinding>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = sqlx::query(
            r#"SELECT b.session_id, b.principal_id, b.bound_at, b.unbound_at
               FROM session_principal_bindings b
               JOIN sessions s ON s.id = b.session_id
               WHERE s.context_id = ? AND b.unbound_at IS NULL
               ORDER BY b.session_id, b.principal_id"#,
        )
        .bind(context_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .iter()
            .map(session_principal_binding_from_row)
            .collect())
    }

    async fn list_session_principal_bindings_bounded(
        &self,
        session_ids: &[String],
    ) -> Result<Vec<SessionPrincipalBinding>, Box<dyn std::error::Error + Send + Sync>> {
        if session_ids.len() > 1000 {
            return Err("participant head scope exceeds 1000".into());
        }
        let mut result = Vec::new();
        for ids in session_ids.chunks(50) {
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
            for (index, id) in ids.iter().enumerate() {
                if index > 0 {
                    query.push(" UNION ALL ");
                }
                query.push("SELECT * FROM (SELECT session_id,principal_id,bound_at,unbound_at FROM session_principal_bindings WHERE session_id=").push_bind(id.clone()).push(" AND unbound_at IS NULL ORDER BY principal_id LIMIT 2) participant_head");
            }
            let rows = query.build().fetch_all(&self.pool).await?;
            result.extend(rows.iter().map(session_principal_binding_from_row));
        }
        Ok(result)
    }
    async fn count_session_principals(
        &self,
        session_ids: &[String],
    ) -> Result<Vec<(String, usize)>, Box<dyn std::error::Error + Send + Sync>> {
        if session_ids.len() > 1000 {
            return Err("participant count scope exceeds 1000".into());
        }
        let mut result = Vec::new();
        for ids in session_ids.chunks(50) {
            let mut query=sqlx::QueryBuilder::<sqlx::Sqlite>::new("SELECT session_id,COUNT(*) AS count FROM session_principal_bindings WHERE unbound_at IS NULL AND session_id IN (");
            {
                let mut values = query.separated(",");
                for id in ids {
                    values.push_bind(id.clone());
                }
            }
            query.push(") GROUP BY session_id");
            for row in query.build().fetch_all(&self.pool).await? {
                result.push((
                    row.get("session_id"),
                    usize::try_from(row.get::<i64, _>("count"))?,
                ));
            }
        }
        Ok(result)
    }

    async fn verify_session_principal(
        &self,
        session_id: &str,
        principal_id: &str,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let exists = sqlx::query_scalar::<_, i64>(
            "SELECT EXISTS(SELECT 1 FROM session_principal_bindings WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL)",
        )
        .bind(session_id)
        .bind(principal_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(exists != 0)
    }

    async fn create_agent_bundle(
        &self,
        agent: NewAgent,
        root_context: NewCognitiveContext,
        initial_session: NewSession,
    ) -> Result<AgentBootstrapRecord, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::product_page::validate_title(&agent.title)?;
        crate::memory::product_page::validate_title(&root_context.title)?;
        crate::memory::product_page::validate_title(&initial_session.title)?;
        if agent.id != root_context.agent_id
            || agent.id != initial_session.agent_id
            || agent.root_context_id != root_context.id
            || root_context.id != initial_session.context_id
            || initial_session.parent_session_id.is_some()
            || initial_session.mount_kind != SessionMountKind::NewBlankContext
        {
            return Err("Agent Bootstrap 的 Agent/Root Context/Initial Session 路由不一致".into());
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO agents (id, title, status, root_context_id, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?)",
        )
        .bind(&agent.id)
        .bind(&agent.title)
        .bind(&agent.root_context_id)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO agent_provider_binding_scopes
               (agent_id, revision, mode, created_at, updated_at) VALUES (?, 1, 'inherit', ?, ?)"#,
        )
        .bind(&agent.id)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
        )
        .bind(&root_context.id)
        .bind(&root_context.agent_id)
        .bind(&root_context.title)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO sessions
               (id, agent_id, context_id, parent_session_id, title, status, created_at, updated_at, last_activity_at)
               VALUES (?, ?, ?, NULL, ?, 'active', ?, ?, ?)"#,
        )
        .bind(&initial_session.id)
        .bind(&initial_session.agent_id)
        .bind(&initial_session.context_id)
        .bind(&initial_session.title)
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO session_mounts (session_id, generation, context_id, mount_kind, mounted_at, unmounted_at) VALUES (?, 1, ?, 'new_blank_context', ?, NULL)",
        )
        .bind(&initial_session.id)
        .bind(&initial_session.context_id)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(AgentBootstrapRecord {
            agent: self
                .get_agent(&agent.id)
                .await?
                .ok_or("Agent Bootstrap 提交后无法读取 Agent")?,
            root_context: self
                .get_context(&root_context.id)
                .await?
                .ok_or("Agent Bootstrap 提交后无法读取 Root Context")?,
            initial_session: self
                .get_session(&initial_session.id)
                .await?
                .ok_or("Agent Bootstrap 提交后无法读取 Initial Session")?,
        })
    }

    async fn create_agent(
        &self,
        agent: NewAgent,
    ) -> Result<AgentRecord, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            "INSERT INTO agents (id, title, status, root_context_id, created_at, updated_at) VALUES (?, ?, 'active', ?, ?, ?)",
        )
        .bind(&agent.id)
        .bind(&agent.title)
        .bind(&agent.root_context_id)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        self.get_agent(&agent.id)
            .await?
            .ok_or_else(|| "Agent 创建后无法读取".into())
    }

    async fn ensure_agent(
        &self,
        agent: NewAgent,
    ) -> Result<AgentRecord, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::product_page::validate_title(&agent.title)?;
        if let Some(existing) = self.get_agent(&agent.id).await? {
            if existing.root_context_id != agent.root_context_id {
                return Err(format!(
                    "Agent '{}' 的 Root Context 已是 '{}'，不能改为 '{}'",
                    agent.id, existing.root_context_id, agent.root_context_id
                )
                .into());
            }
            return Ok(existing);
        }
        match self.create_agent(agent.clone()).await {
            Ok(created) => Ok(created),
            Err(_) => self
                .get_agent(&agent.id)
                .await?
                .ok_or_else(|| "并发创建 Agent 失败".into()),
        }
    }

    async fn get_agent(
        &self,
        id: &str,
    ) -> Result<Option<AgentRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            "SELECT id, title, status, root_context_id, created_at, updated_at FROM agents WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(agent_from_row))
    }

    async fn read_operator_inventory_page(
        &self,
        request: crate::memory::RuntimeInventoryQuery,
    ) -> Result<crate::memory::RuntimeInventoryPage, Box<dyn std::error::Error + Send + Sync>> {
        use crate::memory::{RuntimeInventoryKind::*, RuntimeInventoryPage};
        request.validate()?;
        let mut query = crate::memory::inventory::inventory_query!(sqlx::Sqlite, &request)?;
        let rows = query.build().fetch_all(&self.pool).await?;
        let limit = request.page_limit();
        let mut page = RuntimeInventoryPage::default();
        for row in rows.iter().take(limit) {
            if request.kind == Leases && row.try_get::<i64, _>("inventory_over_budget")? != 0 {
                return Err(format!("Capability Lease '{}' metadata exceeds byte budget; the exact lease and its permissions are preserved",row.try_get::<String,_>("id")?).into());
            }
            match request.kind {
            Targets=>page.targets.push(execution_target_from_row(row)?), Nodes=>page.nodes.push(execution_node_from_row(row)?), Leases=>page.leases.push(capability_lease_from_row(row)?),
            Objectives=>page.objectives.push(serde_json::json!({"id":row.get::<String,_>("id"),"context_id":row.get::<String,_>("context_id"),"stated_objective":row.get::<String,_>("stated_objective"),"status":row.get::<String,_>("status")})),
        }
        }
        let retained = match request.kind {
            Targets => crate::memory::product_page::bounded_len(&page.targets, limit)?,
            Nodes => crate::memory::product_page::bounded_len(&page.nodes, limit)?,
            Leases => crate::memory::product_page::bounded_len(&page.leases, limit)?,
            Objectives => crate::memory::product_page::bounded_len(&page.objectives, limit)?,
        };
        page.targets.truncate(retained);
        page.nodes.truncate(retained);
        page.leases.truncate(retained);
        page.objectives.truncate(retained);
        page.has_more = rows.len() > retained;
        page.next_cursor = if page.has_more {
            retained.checked_sub(1).map(|index| {
                let row = &rows[index];
                crate::memory::directory::DirectoryCursor {
                    sort_at: row.get(if request.kind == Leases {
                        "issued_at"
                    } else {
                        "updated_at"
                    }),
                    id: row.get("id"),
                }
                .encode()
            })
        } else {
            None
        };
        Ok(page)
    }

    async fn read_runtime_directory_page(
        &self,
        request: crate::memory::RuntimeDirectoryQuery,
    ) -> Result<crate::memory::RuntimeDirectoryPage, Box<dyn std::error::Error + Send + Sync>> {
        use crate::memory::{RuntimeDirectoryKind, RuntimeDirectoryPage};
        request.validate()?;
        if request.ids.as_ref().is_some_and(|ids| ids.is_empty()) {
            return Ok(RuntimeDirectoryPage::default());
        }
        let mut query = crate::memory::directory::directory_query!(sqlx::Sqlite, &request, false)?;
        let rows = query.build().fetch_all(&self.pool).await?;
        for row in rows.iter().take(request.page_limit()) {
            if row.try_get::<i64, _>("directory_over_budget")? != 0 {
                return Err(format!("directory metadata exceeds byte budget for '{}'; original record is preserved and available by exact ID",row.try_get::<String,_>("id")?).into());
            }
        }
        let mut page = RuntimeDirectoryPage::default();
        match request.kind {
            RuntimeDirectoryKind::Agents => {
                page.agents = rows
                    .iter()
                    .take(request.page_limit())
                    .map(agent_from_row)
                    .collect()
            }
            RuntimeDirectoryKind::Contexts => {
                page.contexts = rows
                    .iter()
                    .take(request.page_limit())
                    .map(context_from_row)
                    .collect()
            }
            RuntimeDirectoryKind::Sessions => {
                page.sessions = rows
                    .iter()
                    .take(request.page_limit())
                    .map(session_from_row)
                    .collect()
            }
        }
        let retained = match request.kind {
            RuntimeDirectoryKind::Agents => {
                crate::memory::product_page::bounded_len(&page.agents, request.page_limit())?
            }
            RuntimeDirectoryKind::Contexts => {
                crate::memory::product_page::bounded_len(&page.contexts, request.page_limit())?
            }
            RuntimeDirectoryKind::Sessions => {
                crate::memory::product_page::bounded_len(&page.sessions, request.page_limit())?
            }
        };
        let cursor = retained
            .checked_sub(1)
            .and_then(|index| rows.get(index))
            .map(|row| {
                crate::memory::directory::DirectoryCursor {
                    sort_at: row.get("directory_sort_at"),
                    id: row.get("id"),
                }
                .encode()
            });
        page.finish(request.kind, retained, cursor.clone());
        page.has_more = rows.len() > retained;
        page.next_cursor = if page.has_more { cursor } else { None };
        Ok(page)
    }

    async fn list_agents(
        &self,
        include_archived: bool,
    ) -> Result<Vec<AgentRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if include_archived {
            sqlx::query("SELECT id, title, status, root_context_id, created_at, updated_at FROM agents ORDER BY updated_at DESC")
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query("SELECT id, title, status, root_context_id, created_at, updated_at FROM agents WHERE status = 'active' ORDER BY updated_at DESC")
                .fetch_all(&self.pool)
                .await?
        };
        Ok(rows.iter().map(agent_from_row).collect())
    }

    async fn create_context(
        &self,
        context: NewCognitiveContext,
    ) -> Result<CognitiveContextRecord, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::product_page::validate_title(&context.title)?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query(
            "INSERT INTO cognitive_contexts (id, agent_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
        )
        .bind(&context.id)
        .bind(&context.agent_id)
        .bind(&context.title)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await?;
        self.get_context(&context.id)
            .await?
            .ok_or_else(|| "Context 创建后无法读取".into())
    }

    async fn ensure_context(
        &self,
        context: NewCognitiveContext,
    ) -> Result<CognitiveContextRecord, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::product_page::validate_title(&context.title)?;
        if let Some(existing) = self.get_context(&context.id).await? {
            if existing.agent_id != context.agent_id {
                return Err(format!(
                    "Context '{}' 已属于 Agent '{}'，不能重新挂载到 '{}'",
                    context.id, existing.agent_id, context.agent_id
                )
                .into());
            }
            return Ok(existing);
        }
        match self.create_context(context.clone()).await {
            Ok(created) => Ok(created),
            Err(_) => self
                .get_context(&context.id)
                .await?
                .ok_or_else(|| "并发创建 Context 失败".into()),
        }
    }

    async fn get_context(
        &self,
        id: &str,
    ) -> Result<Option<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            "SELECT id, agent_id, title, status, created_at, updated_at, seed_context_id, seed_context_version, seed_snapshot_hash, seed_projection, requested_hard_token_limit, token_budget_revision FROM cognitive_contexts WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(context_from_row))
    }

    async fn list_contexts(
        &self,
        include_archived: bool,
    ) -> Result<Vec<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if include_archived {
            sqlx::query("SELECT id, agent_id, title, status, created_at, updated_at, seed_context_id, seed_context_version, seed_snapshot_hash, seed_projection, requested_hard_token_limit, token_budget_revision FROM cognitive_contexts ORDER BY updated_at DESC")
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query("SELECT id, agent_id, title, status, created_at, updated_at, seed_context_id, seed_context_version, seed_snapshot_hash, seed_projection, requested_hard_token_limit, token_budget_revision FROM cognitive_contexts WHERE status = 'active' ORDER BY updated_at DESC")
                .fetch_all(&self.pool)
                .await?
        };
        Ok(rows.iter().map(context_from_row).collect())
    }

    async fn list_recent_contexts(
        &self,
        include_archived: bool,
        limit: usize,
    ) -> Result<Vec<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut query =
            crate::memory::directory::recent_contexts_query!(sqlx::Sqlite, include_archived, limit);
        let rows = query.build().fetch_all(&self.pool).await?;
        Ok(rows.iter().map(context_from_row).collect())
    }

    async fn update_context(
        &self,
        id: &str,
        update: ContextUpdate,
    ) -> Result<Option<CognitiveContextRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if let Some(title) = &update.title {
            crate::memory::product_page::validate_title(title)?;
        }
        if update.title.is_none() && update.status.is_none() {
            return self.get_context(id).await;
        }
        let Some(existing) = self.get_context(id).await? else {
            return Ok(None);
        };
        let title = update.title.unwrap_or(existing.title);
        let status = update.status.unwrap_or(existing.status);
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            "UPDATE cognitive_contexts SET title = ?, status = ?, updated_at = ? WHERE id = ?",
        )
        .bind(title)
        .bind(status.as_str())
        .bind(&now)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(None);
        }
        if status == SessionStatus::Archived {
            sqlx::query(
                "UPDATE sessions SET status = 'archived', updated_at = ? WHERE context_id = ? AND status != 'archived'",
            )
            .bind(&now)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        self.get_context(id).await
    }

    async fn update_context_token_budget(
        &self,
        id: &str,
        requested_hard_token_limit: Option<u64>,
        expected_revision: u64,
    ) -> Result<ContextTokenBudgetMutation, Box<dyn std::error::Error + Send + Sync>> {
        if requested_hard_token_limit == Some(0) {
            return Err("Context hard token limit 必须大于 0".into());
        }
        let requested = requested_hard_token_limit
            .map(i64::try_from)
            .transpose()
            .map_err(|_| "Context hard token limit 超出 SQLite INTEGER 范围")?;
        let expected = i64::try_from(expected_revision)
            .map_err(|_| "Context token budget revision 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE cognitive_contexts
               SET requested_hard_token_limit = ?,
                   token_budget_revision = token_budget_revision + 1,
                   updated_at = ?
               WHERE id = ? AND token_budget_revision = ?"#,
        )
        .bind(requested)
        .bind(&now)
        .bind(id)
        .bind(expected)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 1 {
            return Ok(ContextTokenBudgetMutation::Updated(
                self.get_context(id)
                    .await?
                    .ok_or("Context budget 更新后无法读取")?,
            ));
        }
        Ok(match self.get_context(id).await? {
            Some(current) => ContextTokenBudgetMutation::Conflict(current),
            None => ContextTokenBudgetMutation::NotFound,
        })
    }

    async fn set_context_seed(
        &self,
        context_id: &str,
        source_context_id: &str,
        source_version: u64,
        snapshot_hash: &str,
        projection: &str,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let source_version = i64::try_from(source_version)
            .map_err(|_| "Context seed version 超出 SQLite INTEGER 范围")?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            "UPDATE cognitive_contexts SET seed_context_id = ?, seed_context_version = ?, seed_snapshot_hash = ?, seed_projection = ?, updated_at = ? WHERE id = ?",
        )
        .bind(source_context_id)
        .bind(source_version)
        .bind(snapshot_hash)
        .bind(projection)
        .bind(&now)
        .bind(context_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() != 1 {
            return Err(format!("目标 Context '{}' 不存在", context_id).into());
        }
        Ok(())
    }

    async fn create_session(
        &self,
        session: NewSession,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>> {
        crate::memory::product_page::validate_title(&session.title)?;
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let context = self
            .get_context(&session.context_id)
            .await?
            .ok_or_else(|| format!("父 Context '{}' 不存在", session.context_id))?;
        if context.agent_id != session.agent_id {
            return Err(format!(
                "Session '{}' 的 Agent '{}' 与 Context '{}' 的 Agent '{}' 不一致",
                session.id, session.agent_id, session.context_id, context.agent_id
            )
            .into());
        }
        if let Some(parent_id) = session.parent_session_id.as_deref() {
            let parent = self
                .get_session(parent_id)
                .await?
                .ok_or_else(|| format!("父 Session '{}' 不存在", parent_id))?;
            if parent.context_id != session.context_id {
                return Err(format!(
                    "父 Session '{}' 属于 Context '{}'，不能作为 Context '{}' 内 Session 的父级",
                    parent_id, parent.context_id, session.context_id
                )
                .into());
            }
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            r#"INSERT INTO sessions
               (id, agent_id, context_id, parent_session_id, title, status, created_at, updated_at, last_activity_at)
               VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)"#,
        )
        .bind(&session.id)
        .bind(&session.agent_id)
        .bind(&session.context_id)
        .bind(&session.parent_session_id)
        .bind(&session.title)
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO session_mounts (session_id, generation, context_id, mount_kind, mounted_at, unmounted_at) VALUES (?, 1, ?, ?, ?, NULL)",
        )
        .bind(&session.id)
        .bind(&session.context_id)
        .bind(session.mount_kind.as_str())
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.get_session(&session.id)
            .await?
            .ok_or_else(|| "Session 创建后无法读取".into())
    }

    async fn create_session_for_principal(
        &self,
        session: NewSession,
        principal_id: &str,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>> {
        self.create_session_for_principal_with_evaluation(
            session,
            principal_id,
            crate::memory::InitialSessionEvaluation::default(),
        )
        .await
    }

    async fn create_session_for_principal_with_evaluation(
        &self,
        session: NewSession,
        principal_id: &str,
        evaluation: crate::memory::InitialSessionEvaluation,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>> {
        self.create_session_for_principal_with_options(
            session,
            principal_id,
            crate::memory::InitialSessionOptions {
                evaluation,
                context_sharing: SessionContextSharing::Shared,
            },
        )
        .await
    }

    async fn create_session_for_principal_with_options(
        &self,
        session: NewSession,
        principal_id: &str,
        options: crate::memory::InitialSessionOptions,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>> {
        let evaluation = options.evaluation;
        let context_sharing = options.context_sharing;
        crate::memory::product_page::validate_title(&session.title)?;
        if self.get_principal(principal_id).await?.is_none() {
            return Err(format!("Principal '{principal_id}' 不存在").into());
        }
        let context = self
            .get_context(&session.context_id)
            .await?
            .ok_or_else(|| format!("父 Context '{}' 不存在", session.context_id))?;
        if context.agent_id != session.agent_id {
            return Err(format!(
                "Session '{}' 的 Agent '{}' 与 Context '{}' 的 Agent '{}' 不一致",
                session.id, session.agent_id, session.context_id, context.agent_id
            )
            .into());
        }
        if let Some(parent_id) = session.parent_session_id.as_deref() {
            let parent = self
                .get_session(parent_id)
                .await?
                .ok_or_else(|| format!("父 Session '{parent_id}' 不存在"))?;
            if parent.context_id != session.context_id {
                return Err(format!(
                    "父 Session '{}' 属于 Context '{}'，不能作为 Context '{}' 内 Session 的父级",
                    parent_id, parent.context_id, session.context_id
                )
                .into());
            }
        }

        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let mut tx = self.pool.begin().await?;
        // Acquire the writer before re-reading every mutable authority used by
        // this creation. Preflight above provides fast errors; these reads are
        // the commit-time source of truth.
        let context_locked =
            sqlx::query("UPDATE cognitive_contexts SET updated_at = updated_at WHERE id = ?")
                .bind(&session.context_id)
                .execute(&mut *tx)
                .await?;
        if context_locked.rows_affected() != 1 {
            return Err(format!("父 Context '{}' 不存在", session.context_id).into());
        }
        let context_row =
            sqlx::query("SELECT agent_id, status FROM cognitive_contexts WHERE id = ?")
                .bind(&session.context_id)
                .fetch_one(&mut *tx)
                .await?;
        if context_row.get::<String, _>("agent_id") != session.agent_id {
            return Err("Session 与 Context 的 Agent 不一致".into());
        }
        if context_row.get::<String, _>("status") != "active" {
            return Err("归档 Context 不能创建新 Session".into());
        }
        let principal_exists =
            sqlx::query_scalar::<_, i64>("SELECT EXISTS(SELECT 1 FROM principals WHERE id = ?)")
                .bind(principal_id)
                .fetch_one(&mut *tx)
                .await?
                != 0;
        if !principal_exists {
            return Err(format!("Principal '{principal_id}' 不存在").into());
        }
        if let Some(parent_id) = session.parent_session_id.as_deref() {
            let parent = sqlx::query("SELECT context_id, status FROM sessions WHERE id = ?")
                .bind(parent_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| format!("父 Session '{parent_id}' 不存在"))?;
            if parent.get::<String, _>("context_id") != session.context_id {
                return Err(format!("父 Session '{parent_id}' 不属于目标 Context").into());
            }
            if parent.get::<String, _>("status") != "active" {
                return Err("归档父 Session 不能创建子 Session".into());
            }
            let bound = sqlx::query_scalar::<_, i64>(
                r#"SELECT EXISTS(
                     SELECT 1 FROM session_principal_bindings
                     WHERE session_id = ? AND principal_id = ? AND unbound_at IS NULL
                   )"#,
            )
            .bind(parent_id)
            .bind(principal_id)
            .fetch_one(&mut *tx)
            .await?
                != 0;
            if !bound {
                return Err(
                    format!("Principal '{principal_id}' 未参与父 Session '{parent_id}'").into(),
                );
            }
        }
        sqlx::query(
            r#"INSERT INTO sessions
               (id, agent_id, context_id, parent_session_id, title, status, created_at, updated_at, last_activity_at, model_alias, reasoning_effort, context_sharing)
               VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)"#,
        )
        .bind(&session.id)
        .bind(&session.agent_id)
        .bind(&session.context_id)
        .bind(&session.parent_session_id)
        .bind(&session.title)
        .bind(&now)
        .bind(&now)
        .bind(&now)
        .bind(evaluation.model_alias.as_deref())
        .bind(evaluation.reasoning_effort.map(|effort| effort.as_str()))
        .bind(context_sharing.as_str())
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO session_mounts (session_id, generation, context_id, mount_kind, mounted_at, unmounted_at) VALUES (?, 1, ?, ?, ?, NULL)",
        )
        .bind(&session.id)
        .bind(&session.context_id)
        .bind(session.mount_kind.as_str())
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO session_principal_bindings
               (session_id, principal_id, bound_at, unbound_at)
               VALUES (?, ?, ?, NULL)"#,
        )
        .bind(&session.id)
        .bind(principal_id)
        .bind(&now)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.get_session(&session.id)
            .await?
            .ok_or_else(|| "Session 与 Principal 原子创建后无法读取".into())
    }

    async fn ensure_session(
        &self,
        session: NewSession,
    ) -> Result<SessionRecord, Box<dyn std::error::Error + Send + Sync>> {
        if let Some(existing) = self.get_session(&session.id).await? {
            if existing.context_id != session.context_id || existing.agent_id != session.agent_id {
                return Err(format!(
                    "Session '{}' 已挂载到 Agent '{}'/Context '{}'，拒绝重新路由到 Agent '{}'/Context '{}'",
                    session.id,
                    existing.agent_id,
                    existing.context_id,
                    session.agent_id,
                    session.context_id
                )
                .into());
            }
            return Ok(existing);
        }
        match self.create_session(session.clone()).await {
            Ok(created) => Ok(created),
            Err(_) => self
                .get_session(&session.id)
                .await?
                .ok_or_else(|| "并发创建 Session 失败".into()),
        }
    }

    async fn get_session(
        &self,
        id: &str,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status, s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                      s.created_at, s.updated_at, s.last_activity_at,
                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                      sm.attention_changed_at, sm.attention_event_id
               FROM sessions s
               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
               WHERE s.id = ?"#,
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(session_from_row))
    }

    async fn list_sessions(
        &self,
        include_archived: bool,
    ) -> Result<Vec<SessionRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if include_archived {
            sqlx::query(r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status, s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                                      s.created_at, s.updated_at, s.last_activity_at,
                                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                                      sm.attention_changed_at, sm.attention_event_id
                               FROM sessions s
                               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
                               ORDER BY s.last_activity_at DESC, s.id ASC"#)
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query(r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status, s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                                      s.created_at, s.updated_at, s.last_activity_at,
                                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                                      sm.attention_changed_at, sm.attention_event_id
                               FROM sessions s
                               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
                               WHERE s.status = 'active'
                               ORDER BY s.last_activity_at DESC, s.id ASC"#)
                .fetch_all(&self.pool)
                .await?
        };
        Ok(rows.iter().map(session_from_row).collect())
    }

    async fn list_context_sessions(
        &self,
        context_id: &str,
        include_archived: bool,
    ) -> Result<Vec<SessionRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let rows = if include_archived {
            sqlx::query(r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status, s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                                      s.created_at, s.updated_at, s.last_activity_at,
                                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                                      sm.attention_changed_at, sm.attention_event_id
                               FROM sessions s
                               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
                               WHERE s.context_id = ?
                               ORDER BY s.last_activity_at DESC, s.id ASC"#)
                .bind(context_id)
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query(r#"SELECT s.id, s.agent_id, s.context_id, s.parent_session_id, s.title, s.status, s.model_alias, s.reasoning_effort, s.permission_mode, s.sandbox_mode, s.default_target_id, s.context_sharing,
                                      s.created_at, s.updated_at, s.last_activity_at,
                                      sm.attention_state, sm.attention_revision, sm.attention_reason,
                                      sm.attention_changed_at, sm.attention_event_id
                               FROM sessions s
                               JOIN session_mounts sm ON sm.session_id = s.id AND sm.unmounted_at IS NULL
                               WHERE s.context_id = ? AND s.status = 'active'
                               ORDER BY s.last_activity_at DESC, s.id ASC"#)
                .bind(context_id)
                .fetch_all(&self.pool)
                .await?
        };
        Ok(rows.iter().map(session_from_row).collect())
    }

    async fn list_context_sessions_bounded(
        &self,
        context_ids: &[String],
        include_archived: bool,
        per_context_limit: usize,
    ) -> Result<Vec<SessionRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if context_ids.is_empty() || per_context_limit == 0 {
            return Ok(Vec::new());
        }
        let mut query = crate::memory::directory::priority::session_heads_query!(
            sqlx::Sqlite,
            context_ids,
            include_archived,
            per_context_limit,
            false
        )?;
        let rows = query.build().fetch_all(&self.pool).await?;
        Ok(rows.iter().map(session_from_row).collect())
    }

    async fn count_context_sessions(
        &self,
        context_ids: &[String],
    ) -> Result<Vec<ContextSessionCount>, Box<dyn std::error::Error + Send + Sync>> {
        if context_ids.is_empty() {
            return Ok(Vec::new());
        }
        let context_ids_json = serde_json::to_string(context_ids)?;
        let rows = sqlx::query(
            r#"SELECT context_id,
                      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_sessions,
                      COUNT(*) AS total_sessions,
                      MAX(last_activity_at) AS last_activity_at
               FROM sessions
               WHERE context_id IN (SELECT value FROM json_each(?))
               GROUP BY context_id"#,
        )
        .bind(context_ids_json)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                let active_sessions = row.try_get::<i64, _>("active_sessions")?;
                let total_sessions = row.try_get::<i64, _>("total_sessions")?;
                Ok(ContextSessionCount {
                    context_id: row.try_get("context_id")?,
                    active_sessions: u64::try_from(active_sessions)
                        .map_err(|_| "Context active Session 数量为负数")?,
                    total_sessions: u64::try_from(total_sessions)
                        .map_err(|_| "Context Session 数量为负数")?,
                    last_activity_at: row
                        .try_get::<Option<String>, _>("last_activity_at")?
                        .map(|value| {
                            DateTime::parse_from_rfc3339(&value).map(|dt| dt.with_timezone(&Utc))
                        })
                        .transpose()?,
                })
            })
            .collect()
    }

    async fn update_session(
        &self,
        id: &str,
        update: SessionUpdate,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>> {
        if let Some(title) = &update.title {
            crate::memory::product_page::validate_title(title)?;
        }
        if update.title.is_none()
            && update.status.is_none()
            && update.model_alias.is_none()
            && update.reasoning_effort.is_none()
            && update.permission_mode.is_none()
            && update.sandbox_mode.is_none()
            && update.default_target_id.is_none()
            && update.context_sharing.is_none()
        {
            return self.get_session(id).await;
        }
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = build_update_session_query(id, update, now)
            .build()
            .execute(&self.pool)
            .await?;
        if result.rows_affected() == 0 {
            return Ok(None);
        }
        self.get_session(id).await
    }

    async fn touch_session(
        &self,
        id: &str,
        at: DateTime<Utc>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let at = at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        sqlx::query("UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
            .bind(&at)
            .bind(&at)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn set_session_context_sharing(
        &self,
        id: &str,
        sharing: SessionContextSharing,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result =
            sqlx::query("UPDATE sessions SET context_sharing = ?, updated_at = ? WHERE id = ?")
                .bind(sharing.as_str())
                .bind(now)
                .bind(id)
                .execute(&self.pool)
                .await?;
        if result.rows_affected() == 0 {
            return Ok(None);
        }
        self.get_session(id).await
    }

    async fn update_session_attention(
        &self,
        update: SessionAttentionUpdate,
    ) -> Result<Option<SessionRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let expected_revision = i64::try_from(update.expected_revision)
            .map_err(|_| "Session attention revision 超出 SQLite INTEGER 范围")?;
        let changed_at = update
            .changed_at
            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let result = sqlx::query(
            r#"UPDATE session_mounts
               SET attention_state = ?, attention_revision = attention_revision + 1,
                   attention_reason = ?, attention_changed_at = ?, attention_event_id = ?
               WHERE session_id = ? AND context_id = ? AND unmounted_at IS NULL
                 AND attention_revision = ?"#,
        )
        .bind(update.state.as_str())
        .bind(update.reason)
        .bind(changed_at)
        .bind(update.event_id)
        .bind(&update.session_id)
        .bind(update.context_id)
        .bind(expected_revision)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Ok(None);
        }
        self.get_session(&update.session_id).await
    }

    async fn get_principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
    ) -> Result<Option<PrincipalPolicyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let row = sqlx::query(
            r#"SELECT agent_id, principal_id, permission_mode, sandbox_mode,
                      revision, created_at, updated_at
               FROM principal_policies
               WHERE agent_id = ? AND principal_id = ?"#,
        )
        .bind(agent_id)
        .bind(principal_id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(principal_policy_from_row).transpose()
    }

    async fn list_principal_policies(
        &self,
        agent_id: Option<&str>,
        principal_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<PrincipalPolicyRecord>, Box<dyn std::error::Error + Send + Sync>> {
        let bounded = i64::try_from(limit.clamp(1, 10_000)).unwrap_or(10_000);
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT agent_id, principal_id, permission_mode, sandbox_mode, revision, created_at, updated_at FROM principal_policies WHERE 1 = 1",
        );
        if let Some(agent_id) = agent_id {
            qb.push(" AND agent_id = ").push_bind(agent_id);
        }
        if let Some(principal_id) = principal_id {
            qb.push(" AND principal_id = ").push_bind(principal_id);
        }
        qb.push(" ORDER BY agent_id ASC, principal_id ASC LIMIT ")
            .push_bind(bounded);
        let rows = qb.build().fetch_all(&self.pool).await?;
        rows.into_iter().map(principal_policy_from_row).collect()
    }

    async fn upsert_principal_policy(
        &self,
        agent_id: &str,
        principal_id: &str,
        update: PrincipalPolicyUpdate,
    ) -> Result<PrincipalPolicyMutation, Box<dyn std::error::Error + Send + Sync>> {
        if matches!(
            update.permission_mode,
            Some(Some(crate::permission::PermissionMode::Custom))
        ) {
            return Err("Custom permission mode cannot be persisted as a Principal policy".into());
        }
        let mut tx = self.pool.begin().await?;
        let current = sqlx::query(
            r#"SELECT agent_id, principal_id, permission_mode, sandbox_mode,
                      revision, created_at, updated_at
               FROM principal_policies
               WHERE agent_id = ? AND principal_id = ?"#,
        )
        .bind(agent_id)
        .bind(principal_id)
        .fetch_optional(&mut *tx)
        .await?
        .map(principal_policy_from_row)
        .transpose()?;

        let current_revision = current.as_ref().map(|r| r.revision).unwrap_or(0);
        if let Some(expected) = update.expected_revision {
            if expected != current_revision {
                tx.rollback().await?;
                return Ok(PrincipalPolicyMutation::Conflict { current });
            }
        }

        let mut next_permission = current.as_ref().and_then(|r| r.permission_mode);
        let mut next_sandbox = current.as_ref().and_then(|r| r.sandbox_mode);
        if let Some(pm) = update.permission_mode {
            next_permission = pm;
            if pm.is_some() {
                next_sandbox = None;
            }
        }
        if let Some(sm) = update.sandbox_mode {
            next_sandbox = sm;
            if sm.is_some() {
                next_permission = None;
            }
        }

        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let next_permission_str = next_permission.map(|m| m.as_str());
        let next_sandbox_str = next_sandbox.map(|m| m.as_str());
        let record = if let Some(existing) = current {
            let next_revision = existing.revision + 1;
            let affected = sqlx::query(
                r#"UPDATE principal_policies
                   SET permission_mode = ?, sandbox_mode = ?, revision = ?, updated_at = ?
                   WHERE agent_id = ? AND principal_id = ? AND revision = ?"#,
            )
            .bind(next_permission_str)
            .bind(next_sandbox_str)
            .bind(i64::try_from(next_revision).unwrap_or(i64::MAX))
            .bind(&now)
            .bind(agent_id)
            .bind(principal_id)
            .bind(i64::try_from(existing.revision).unwrap_or(i64::MAX))
            .execute(&mut *tx)
            .await?
            .rows_affected();
            if affected == 0 {
                let latest = sqlx::query(
                    r#"SELECT agent_id, principal_id, permission_mode, sandbox_mode,
                              revision, created_at, updated_at
                       FROM principal_policies
                       WHERE agent_id = ? AND principal_id = ?"#,
                )
                .bind(agent_id)
                .bind(principal_id)
                .fetch_optional(&mut *tx)
                .await?
                .map(principal_policy_from_row)
                .transpose()?;
                tx.rollback().await?;
                return Ok(PrincipalPolicyMutation::Conflict { current: latest });
            }
            let updated_at = chrono::DateTime::parse_from_rfc3339(&now)?.with_timezone(&Utc);
            PrincipalPolicyRecord {
                agent_id: existing.agent_id,
                principal_id: existing.principal_id,
                permission_mode: next_permission,
                sandbox_mode: next_sandbox,
                revision: next_revision,
                created_at: existing.created_at,
                updated_at,
            }
        } else {
            let inserted = sqlx::query(
                r#"INSERT OR IGNORE INTO principal_policies
                   (agent_id, principal_id, permission_mode, sandbox_mode, revision, created_at, updated_at)
                   VALUES (?, ?, ?, ?, 1, ?, ?)"#,
            )
            .bind(agent_id)
            .bind(principal_id)
            .bind(next_permission_str)
            .bind(next_sandbox_str)
            .bind(&now)
            .bind(&now)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            if inserted == 0 {
                let latest = sqlx::query(
                    r#"SELECT agent_id, principal_id, permission_mode, sandbox_mode,
                              revision, created_at, updated_at
                       FROM principal_policies
                       WHERE agent_id = ? AND principal_id = ?"#,
                )
                .bind(agent_id)
                .bind(principal_id)
                .fetch_optional(&mut *tx)
                .await?
                .map(principal_policy_from_row)
                .transpose()?;
                tx.rollback().await?;
                return Ok(PrincipalPolicyMutation::Conflict { current: latest });
            }
            let ts = chrono::DateTime::parse_from_rfc3339(&now)?.with_timezone(&Utc);
            PrincipalPolicyRecord {
                agent_id: agent_id.to_string(),
                principal_id: principal_id.to_string(),
                permission_mode: next_permission,
                sandbox_mode: next_sandbox,
                revision: 1,
                created_at: ts,
                updated_at: ts,
            }
        };
        tx.commit().await?;
        Ok(PrincipalPolicyMutation::Updated(record))
    }
}

fn principal_policy_from_row(
    row: sqlx::sqlite::SqliteRow,
) -> Result<PrincipalPolicyRecord, Box<dyn std::error::Error + Send + Sync>> {
    let permission_mode = row
        .get::<Option<String>, _>("permission_mode")
        .map(|value| crate::permission::PermissionMode::parse(&value))
        .transpose()?;
    let sandbox_mode = row
        .get::<Option<String>, _>("sandbox_mode")
        .map(|value| crate::permission::SandboxMode::parse(&value))
        .transpose()?;
    let revision = u64::try_from(row.get::<i64, _>("revision"))
        .map_err(|_| "Principal policy revision is negative")?;
    let created_at = chrono::DateTime::parse_from_rfc3339(&row.get::<String, _>("created_at"))?
        .with_timezone(&Utc);
    let updated_at = chrono::DateTime::parse_from_rfc3339(&row.get::<String, _>("updated_at"))?
        .with_timezone(&Utc);
    Ok(PrincipalPolicyRecord {
        agent_id: row.get("agent_id"),
        principal_id: row.get("principal_id"),
        permission_mode,
        sandbox_mode,
        revision,
        created_at,
        updated_at,
    })
}

#[async_trait::async_trait]
impl crate::memory::SessionTimelineStore for SqliteStore {
    async fn lane_message_chunk(
        &self,
        session: &str,
        principal: Option<&str>,
        lane: &str,
        entry: &str,
        event: &str,
        offset: i64,
    ) -> Result<Option<crate::lane::MessageChunk>, Box<dyn std::error::Error + Send + Sync>> {
        if self.session_lane(session, principal, lane).await?.is_none() {
            return Err(crate::steering::conflict(
                "Lane is unavailable in this scope",
            ));
        }
        read_lane_chunk(&self.pool, session, lane, entry, event, offset).await
    }
    async fn session_event_sequence(
        &self,
        session_id: &str,
    ) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(sqlx::query_scalar::<_, i64>(
            "SELECT rowid FROM events WHERE session_id = ? ORDER BY rowid DESC LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?
        .map(u64::try_from)
        .transpose()?)
    }
    async fn lane_root_route(
        &self,
        session_id: &str,
        root_turn_id: &str,
    ) -> Result<Option<crate::lane::LaneRootRoute>, Box<dyn std::error::Error + Send + Sync>> {
        read_lane_root_route(&self.pool, session_id, root_turn_id).await
    }

    async fn query_scoped_session_timeline(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        scope: &crate::lane::TimelineScope,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
        text_only: bool,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        if let crate::lane::TimelineScope::Lane { id } = scope {
            if self
                .session_lane(session_id, principal_id, id)
                .await?
                .is_none()
            {
                return Err(crate::steering::conflict(
                    "Lane is unavailable in this Principal/Session scope",
                ));
            }
        }
        self.session_timeline_page(
            session_id,
            before,
            limit.clamp(1, crate::lane::MAX_PAGE_ROWS + 1),
            None,
            text_only,
            Some(scope),
        )
        .await
    }

    async fn session_lane(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        lane_id: &str,
    ) -> Result<Option<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(read_lane_descriptors(
            &self.pool,
            session_id,
            principal_id,
            None,
            Some(lane_id),
            None,
            1,
        )
        .await?
        .pop())
    }

    async fn session_lanes(
        &self,
        session_id: &str,
        principal_id: Option<&str>,
        source_key: Option<&str>,
        before: Option<&crate::lane::LaneCursor>,
        limit: usize,
    ) -> Result<Vec<crate::lane::LaneDescriptor>, Box<dyn std::error::Error + Send + Sync>> {
        if let Some(key) = source_key {
            if key.is_empty() || key.len() > 512 {
                return Err("A bounded source key is required".into());
            }
        }
        read_lane_descriptors(
            &self.pool,
            session_id,
            principal_id,
            source_key,
            None,
            before,
            limit,
        )
        .await
    }

    async fn session_timeline_entry(
        &self,
        session_id: &str,
        entry_id: &str,
    ) -> Result<Option<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        Ok(self
            .session_timeline_page(session_id, None, 1, Some(entry_id), false, None)
            .await?
            .pop())
    }

    async fn query_session_timeline(
        &self,
        session_id: &str,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        self.session_timeline_page(session_id, before, limit, None, false, None)
            .await
    }
    async fn query_session_text_timeline(
        &self,
        session_id: &str,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        self.session_timeline_page(session_id, before, limit, None, true, None)
            .await
    }
}

pub(super) fn session_timeline_page_statement(
    entry_id: bool,
    has_before: bool,
    text_only: bool,
) -> String {
    let statement = if entry_id {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.rowid AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.rowid AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = ? AND t.entry_id = ? LIMIT ?"
    } else if has_before {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.rowid AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.rowid AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = ? AND \
               (t.visible_at_micros, t.entry_id) < (?, ?) \
             ORDER BY t.visible_at_micros DESC, t.entry_id DESC LIMIT ?"
    } else {
        "SELECT t.entry_id, t.visible_at_micros, t.root_turn_id, t.attempt_id, \
                    t.display_kind, t.is_final, e.rowid AS event_sequence, e.id, \
                    e.timestamp, e.actor, e.type, e.topic, e.payload, \
                    r.rowid AS root_event_sequence, r.id AS root_event_id, \
                    r.timestamp AS root_timestamp, r.actor AS root_actor, \
                    r.type AS root_type, r.topic AS root_topic, r.payload AS root_payload \
             FROM session_message_timeline t JOIN events e ON e.id = t.source_event_id \
             LEFT JOIN events r ON r.id = t.root_turn_id AND r.session_id = t.session_id AND r.id <> e.id \
             WHERE t.session_id = ? \
             ORDER BY t.visible_at_micros DESC, t.entry_id DESC LIMIT ?"
    };
    if text_only {
        statement.replace(
            "WHERE t.session_id",
            "WHERE t.metadata_only = 0 AND t.session_id",
        )
    } else {
        statement.to_owned()
    }
}

impl SqliteStore {
    pub(in crate::memory::sqlite) async fn session_timeline_page(
        &self,
        session_id: &str,
        before: Option<&crate::memory::SessionTimelineCursor>,
        limit: usize,
        entry_id: Option<&str>,
        text_only: bool,
        scope: Option<&crate::lane::TimelineScope>,
    ) -> Result<Vec<crate::memory::SessionTimelineItem>, Box<dyn std::error::Error + Send + Sync>>
    {
        let limit = i64::try_from(limit.clamp(1, 1_000))?;
        let (limit, earlier_omitted) = if let Some(crate::lane::TimelineScope::Lane { id }) = scope
        {
            lane_page_budget(&self.pool, session_id, id, before, limit, text_only).await?
        } else {
            (limit, false)
        };
        if limit == 0 {
            return Ok(Vec::new());
        }
        let statement = if let Some(scope) = scope {
            if entry_id.is_some() {
                return Err("An exact entry read cannot also select a lane page".into());
            }
            crate::memory::lanes::scoped_timeline_statement(
                &session_timeline_page_statement(false, before.is_some(), false),
                before.is_some(),
                scope,
                false,
                text_only,
            )
        } else {
            session_timeline_page_statement(entry_id.is_some(), before.is_some(), text_only)
        };
        let mut query = sqlx::query(&statement).bind(session_id);
        if let Some(crate::lane::TimelineScope::Lane { id }) = scope {
            query = query.bind(id);
        }
        if let Some(entry_id) = entry_id {
            query = query.bind(entry_id);
        }
        if let Some(before) = before {
            query = query.bind(before.visible_at_micros).bind(&before.entry_id);
        }
        let rows = query.bind(limit).fetch_all(&self.pool).await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let micros = row.get::<i64, _>("visible_at_micros");
            let root_event = row
                .get::<Option<String>, _>("root_event_id")
                .map(|id| {
                    Ok::<_, Box<dyn std::error::Error + Send + Sync>>(Event {
                        id,
                        sequence: row
                            .get::<Option<i64>, _>("root_event_sequence")
                            .and_then(|sequence| u64::try_from(sequence).ok()),
                        timestamp: parse_time(
                            &row.get::<Option<String>, _>("root_timestamp")
                                .ok_or("Missing timeline root timestamp")?,
                        ),
                        actor: row
                            .get::<Option<String>, _>("root_actor")
                            .ok_or("Missing timeline root actor")?,
                        event_type: row
                            .get::<Option<String>, _>("root_type")
                            .ok_or("Missing timeline root type")?,
                        topic: row
                            .get::<Option<String>, _>("root_topic")
                            .ok_or("Missing timeline root topic")?,
                        payload: serde_json::from_str(
                            &row.get::<Option<String>, _>("root_payload")
                                .ok_or("Missing timeline root payload")?,
                        )?,
                    })
                })
                .transpose()?;
            items.push(crate::memory::SessionTimelineItem {
                earlier_omitted: false,
                entry_id: row.get("entry_id"),
                visible_at: chrono::DateTime::<Utc>::from_timestamp_micros(micros)
                    .ok_or("Invalid Session timeline timestamp")?,
                visible_at_micros: micros,
                root_turn_id: row.get("root_turn_id"),
                attempt_id: row.get("attempt_id"),
                display_kind: row.get("display_kind"),
                final_event: row.get::<i64, _>("is_final") != 0,
                event: Event {
                    id: row.get("id"),
                    sequence: u64::try_from(row.get::<i64, _>("event_sequence")).ok(),
                    timestamp: parse_time(&row.get::<String, _>("timestamp")),
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: serde_json::from_str(&row.get::<String, _>("payload"))?,
                },
                root_event,
                input_event: None,
            });
        }
        items.reverse();
        if let Some(first) = items.first_mut() {
            first.earlier_omitted = earlier_omitted;
        }
        Ok(items)
    }
}

#[async_trait::async_trait]
impl SessionProjectionStore for SqliteStore {
    async fn delegation_projection(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> Result<Vec<Event>, Box<dyn std::error::Error + Send + Sync>> {
        use futures_util::TryStreamExt;
        // One complete live projection or explicit refusal. No lifetime
        // event scan and no success with a partially inherited Inbox.
        let mut rows=sqlx::query("SELECT p.event_sequence,e.id,e.timestamp,e.actor,e.type,e.topic,
            CASE WHEN length(CAST(e.payload AS BLOB))<=8388608 THEN e.payload END AS body
            FROM session_projections p LEFT JOIN events e ON e.id=p.event_id AND e.session_id=p.session_id AND e.context_id=p.context_id
            WHERE p.context_id=$1 AND p.session_id=$2 ORDER BY p.event_sequence LIMIT 4097")
            .bind(context_id).bind(session_id).fetch(&self.pool);
        let mut out = Vec::new();
        let mut remaining = 16usize * 1024 * 1024;
        while let Some(row) = rows.try_next().await? {
            let body = row
                .try_get::<Option<String>, _>("body")?
                .ok_or("missing or oversized delegation observation")?;
            remaining = remaining
                .checked_sub(body.len())
                .ok_or("DELEGATION_CONTEXT_LIMIT_EXCEEDED: projection bytes")?;
            if out.len() == 4096 {
                return Err("DELEGATION_CONTEXT_LIMIT_EXCEEDED: projection rows".into());
            }
            out.push(Event {
                id: row.try_get("id")?,
                sequence: Some(row.try_get::<i64, _>("event_sequence")?.try_into()?),
                timestamp: parse_time(&row.try_get::<String, _>("timestamp")?),
                actor: row.try_get("actor")?,
                event_type: row.try_get("type")?,
                topic: row.try_get("topic")?,
                payload: serde_json::from_str(&body)?,
            });
        }
        drop(rows);
        if writable::is_branch(context_id) {
            branch::hydrate(&mut *self.pool.acquire().await?, context_id, &mut out).await?;
            if out
                .iter()
                .filter_map(|e| e.payload.get("text")?.as_str())
                .map(str::len)
                .sum::<usize>()
                > remaining
            {
                return Err("DELEGATION_CONTEXT_LIMIT_EXCEEDED: projection bytes".into());
            }
        }
        Ok(out)
    }
    async fn query_session_projections(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
    ) -> Result<Vec<Event>, Box<dyn std::error::Error + Send + Sync>> {
        let mut builder = QueryBuilder::new(
            r#"SELECT e.rowid AS event_sequence, e.id, e.timestamp, e.actor,
                      e.type, e.topic, e.payload
               FROM session_projections projection
               JOIN events e ON e.id = projection.event_id
               WHERE projection.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(" AND (");
        if include_context_wide {
            builder.push("projection.session_id IS NULL");
            if !session_ids.is_empty() {
                builder.push(" OR ");
            }
        }
        if !session_ids.is_empty() {
            builder.push("projection.session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in session_ids {
                separated.push_bind(session_id);
            }
            builder.push(")");
        } else if !include_context_wide {
            builder.push("0");
        }
        builder.push(") ORDER BY projection.event_sequence ASC");
        let rows = builder.build().fetch_all(&self.pool).await?;
        let mut events = rows
            .into_iter()
            .map(|row| {
                Ok(Event {
                    id: row.get("id"),
                    sequence: u64::try_from(row.get::<i64, _>("event_sequence")).ok(),
                    timestamp: parse_time(&row.get::<String, _>("timestamp")),
                    actor: row.get("actor"),
                    event_type: row.get("type"),
                    topic: row.get("topic"),
                    payload: serde_json::from_str(&row.get::<String, _>("payload"))?,
                })
            })
            .collect::<Result<Vec<_>, Box<dyn std::error::Error + Send + Sync>>>()?;
        if writable::is_branch(context_id) {
            branch::hydrate(&mut *self.pool.acquire().await?, context_id, &mut events).await?;
        }
        Ok(events)
    }

    async fn read_context_encoding_state_snapshot(
        &self,
        context_id: &str,
        session_ids: &[String],
        include_context_wide: bool,
        known_context_state_revision: Option<u64>,
    ) -> Result<ContextEncodingStateSnapshot, Box<dyn std::error::Error + Send + Sync>> {
        let known_revision_i64 = known_context_state_revision
            .map(i64::try_from)
            .transpose()?;
        let mut builder = QueryBuilder::new(
            r#"SELECT snapshot.row_kind, snapshot.event_sequence,
                      snapshot.event_id, snapshot.event_timestamp,
                      snapshot.event_actor, snapshot.event_type,
                      snapshot.event_topic, snapshot.event_payload,
                      snapshot.mind_context_id, snapshot.mind_revision,
                      snapshot.mind_state_json, snapshot.mind_state_hash,
                      snapshot.mind_head_event_id, snapshot.mind_updated_at
               FROM (
                 SELECT 0 AS sort_key, 'mind' AS row_kind,
                        NULL AS event_sequence, NULL AS event_id,
                        NULL AS event_timestamp, NULL AS event_actor,
                        NULL AS event_type, NULL AS event_topic,
                        NULL AS event_payload,
                        context_db.context_id AS mind_context_id,
                        runtime_head.revision AS mind_revision,
                        CASE WHEN runtime_head.revision = "#,
        );
        builder.push_bind(known_revision_i64);
        builder.push(
            r#" THEN NULL ELSE json_object(
                          'context_id', context_db.context_id,
                          'revision', context_db.revision,
                          'root_node_id', context_db.root_node_id,
                          'root_hash', context_db.root_hash,
                          'nodes', json(COALESCE(
                            (SELECT json_group_array(json(node_value))
                             FROM (
                               SELECT json_object(
                                 'node_id', node.node_id,
                                 'parent_id', node.parent_id,
                                 'order_key', node.order_key,
                                 'owner_domain', node.owner_domain,
                                 'node_revision', node.node_revision,
                                 'body_sexpr', node.body_sexpr,
                                 'content_hash', node.content_hash,
                                 'subtree_hash', node.subtree_hash
                               ) AS node_value
                               FROM contextdb_nodes node
                               WHERE node.context_id = context_db.context_id
                               ORDER BY node.parent_id, node.order_key, node.node_id
                             )),
                            '[]'
                          ))
                        ) END AS mind_state_json,
                        runtime_head.state_hash AS mind_state_hash,
                        runtime_head.head_event_id AS mind_head_event_id,
                        runtime_head.updated_at AS mind_updated_at
                 FROM contextdb_contexts context_db
                 JOIN contextdb_runtime_heads runtime_head
                   ON runtime_head.context_id = context_db.context_id
                 WHERE context_db.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(
            r#" AND context_db.schema_version = 1
                 UNION ALL
                 SELECT 1 AS sort_key, 'event' AS row_kind,
                        e.rowid AS event_sequence, e.id AS event_id,
                        e.timestamp AS event_timestamp, e.actor AS event_actor,
                        e.type AS event_type, e.topic AS event_topic,
                        e.payload AS event_payload,
                        NULL AS mind_context_id, NULL AS mind_revision,
                        NULL AS mind_state_json, NULL AS mind_state_hash,
                        NULL AS mind_head_event_id, NULL AS mind_updated_at
                 FROM session_projections projection
                 JOIN events e ON e.id = projection.event_id
                 WHERE projection.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(" AND (");
        if include_context_wide {
            builder.push("projection.session_id IS NULL");
            if !session_ids.is_empty() {
                builder.push(" OR ");
            }
        }
        if !session_ids.is_empty() {
            builder.push("projection.session_id IN (");
            let mut separated = builder.separated(", ");
            for session_id in session_ids {
                separated.push_bind(session_id);
            }
            builder.push(")");
        } else if !include_context_wide {
            builder.push("0");
        }
        builder.push(
            r#")
                 UNION ALL
                 SELECT 2 AS sort_key, 'frontier' AS row_kind,
                        COALESCE(MAX(e.rowid), 0) AS event_sequence,
                        NULL AS event_id, NULL AS event_timestamp,
                        NULL AS event_actor, NULL AS event_type,
                        NULL AS event_topic, NULL AS event_payload,
                        NULL AS mind_context_id, NULL AS mind_revision,
                        NULL AS mind_state_json, NULL AS mind_state_hash,
                        NULL AS mind_head_event_id, NULL AS mind_updated_at
                 FROM events e WHERE e.context_id = "#,
        );
        builder.push_bind(context_id);
        builder.push(") snapshot ORDER BY snapshot.sort_key, snapshot.event_sequence ASC");
        let mut consistent = if writable::is_branch(context_id) {
            Some(branch::begin_read(&self.pool).await?)
        } else {
            None
        };
        let rows = if let Some(tx) = consistent.as_deref_mut() {
            builder.build().fetch_all(tx).await?
        } else {
            builder.build().fetch_all(&self.pool).await?
        };
        let mut context_state_head = None;
        let mut context_state = None;
        let mut events = Vec::with_capacity(rows.len().saturating_sub(2));
        let mut event_sequence_upper_bound = 0;
        for row in rows {
            match row.get::<String, _>("row_kind").as_str() {
                "mind" => {
                    let mind_context_id = row
                        .get::<Option<String>, _>("mind_context_id")
                        .ok_or("Context state snapshot 缺少 context_id")?;
                    let revision = u64::try_from(
                        row.get::<Option<i64>, _>("mind_revision")
                            .ok_or("Context state snapshot 缺少 revision")?,
                    )?;
                    let updated_at = parse_time(
                        &row.get::<Option<String>, _>("mind_updated_at")
                            .ok_or("Context state snapshot 缺少 updated_at")?,
                    );
                    let state_hash = row
                        .get::<Option<String>, _>("mind_state_hash")
                        .ok_or("Context state snapshot 缺少 state_hash")?;
                    let head_event_id: Option<String> = row.get("mind_head_event_id");
                    context_state_head = Some(ContextStateHead {
                        context_id: mind_context_id,
                        revision,
                        state_hash,
                        head_event_id,
                        updated_at,
                    });
                    if let Some(encoded) = row.get::<Option<String>, _>("mind_state_json") {
                        context_state = if writable::is_branch(context_id) {
                            branch::decode_branch(
                                consistent.as_deref_mut().ok_or("fork read view missing")?,
                                context_id,
                                serde_json::from_str(&encoded)?,
                                context_state_head.as_ref().ok_or("missing branch head")?,
                            )
                            .await?
                        } else {
                            self.context_db
                                .decode_context_state_snapshot_json(&encoded)?
                        };
                    }
                }
                "event" => events.push(Event {
                    id: row.get("event_id"),
                    sequence: Some(u64::try_from(row.get::<i64, _>("event_sequence"))?),
                    timestamp: parse_time(&row.get::<String, _>("event_timestamp")),
                    actor: row.get("event_actor"),
                    event_type: row.get("event_type"),
                    topic: row.get("event_topic"),
                    payload: serde_json::from_str(&row.get::<String, _>("event_payload"))?,
                }),
                "frontier" => {
                    event_sequence_upper_bound =
                        u64::try_from(row.get::<i64, _>("event_sequence"))?;
                }
                other => {
                    return Err(format!("未知 Context encoding snapshot 行类型: {other}").into())
                }
            }
        }
        if let Some(mut tx) = consistent.take() {
            branch::hydrate(&mut tx, context_id, &mut events).await?;
            tx.commit().await?;
        }
        crate::context_store::ensure_context_head_matches_state(
            context_state_head.as_ref(),
            context_state.as_ref(),
        )?;
        if context_state.is_none()
            && context_state_head
                .as_ref()
                .is_some_and(|head| Some(head.revision) != known_context_state_revision)
        {
            return Err(
                "ContextStore encoding state snapshot omitted a non-matching state payload".into(),
            );
        }
        Ok(ContextEncodingStateSnapshot {
            context_state_head,
            context_state,
            events,
            event_sequence_upper_bound,
            event_visibility_snapshot: None,
        })
    }
}
