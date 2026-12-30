//! Model-only discovery. Operator inventories have different authority.
//! A cursor is only a seek position. Recheck the live owner, browser
//! session and durable thread grants on every page, including point reads.
use super::{ExecutionTargetRecord, ExecutionTargetStatus};

#[derive(Clone, Debug, Default)]
pub struct TargetDiscoveryQuery {
    pub principal_id: Option<String>,
    pub session_id: Option<String>,
    pub context_id: Option<String>,
    /// From the runtime-owned causal route, never tool arguments.
    pub thread: Option<(String, String)>, // thread ID, root turn ID
    pub target_id: Option<String>,
    pub status: Option<ExecutionTargetStatus>,
    pub include_browsers: bool,
    pub cursor: Option<String>,
    pub limit: usize,
}

#[derive(Debug)]
pub struct TargetDiscoveryPage {
    pub targets: Vec<ExecutionTargetRecord>,
    pub next_cursor: Option<String>,
}

// Independent indexed seeks avoid sorting the owner's entire registry with
// global and session-only rows. Only the bounded heads of the seeks merge.
impl TargetDiscoveryQuery {
    pub(crate) fn page_limit(&self) -> usize {
        self.limit.clamp(1, 256)
    }

    pub(crate) fn sql<'a, DB: sqlx::Database>(
        &'a self,
        session_field: &'static str,
    ) -> Result<Option<sqlx::QueryBuilder<'a, DB>>, crate::memory::product_page::Error>
    where
        DB::Arguments<'a>: Default,
        &'a str: sqlx::Encode<'a, DB> + sqlx::Type<DB>,
        String: sqlx::Encode<'a, DB> + sqlx::Type<DB>,
        i64: sqlx::Encode<'a, DB> + sqlx::Type<DB>,
    {
        use crate::memory::RuntimeDirectoryQuery;

        let key = RuntimeDirectoryQuery {
            cursor: self.cursor.clone(),
            ..Default::default()
        }
        .decoded_cursor()?;
        let limit = self.page_limit();
        let budget = (limit + 1) as i64;
        let mut query = sqlx::QueryBuilder::<DB>::new("SELECT * FROM (");
        let mut first = true;
        // Keep freshly paired browsers first, then the owner's and shared
        // non-browser nodes in activity order. No browser belongs to all users.
        for (browser, owned) in [(true, true), (false, true), (false, false)] {
            if owned && self.principal_id.is_none() {
                continue;
            }
            if browser
                && (!self.include_browsers
                    || self.session_id.is_none()
                    || self
                        .status
                        .is_some_and(|s| s != crate::memory::ExecutionTargetStatus::Online))
            {
                continue;
            }
            if let Some(id) = &self.target_id {
                if browser != crate::browser_edge::is_browser_edge(id) {
                    continue;
                }
            }
            let after = match &key {
                Some(k) if crate::browser_edge::is_browser_edge(&k.id) == browser => Some(k),
                Some(_) if browser => continue,
                _ => None,
            };
            let sort = if browser {
                "last_seen_at"
            } else {
                "updated_at"
            };
            for tie in 0..=usize::from(after.is_some()) {
                if !first {
                    query.push(" UNION ALL ");
                }
                first = false;
                query
                    .push("SELECT * FROM (SELECT t.*, ")
                    .push(if browser { "0" } else { "1" })
                    .push(" AS lane, ")
                    .push(sort)
                    .push(" AS sort_at FROM execution_targets t WHERE ");
                if owned {
                    query
                        .push("t.owner_principal_id = ")
                        .push_bind(self.principal_id.as_deref().unwrap());
                    query.push(" AND (NOT EXISTS (SELECT 1 FROM execution_target_authorizations h WHERE h.target_id=t.id)");
                    if let (Some((thread, root)), Some(session), Some(context)) =
                        (&self.thread, &self.session_id, &self.context_id)
                    {
                        query
                            .push(" OR EXISTS (SELECT 1 FROM threads r WHERE r.id=")
                            .push_bind(thread.as_str())
                            .push(" AND r.root_turn_id=")
                            .push_bind(root.as_str())
                            .push(" AND r.session_id=")
                            .push_bind(session.as_str())
                            .push(" AND r.context_id=")
                            .push_bind(context.as_str())
                            .push(" AND r.initiating_principal_id=t.owner_principal_id AND (");
                        // Three exact index probes, even with thousands of prior
                        // authorizations on the same node.
                        for (i, (scope, id)) in [
                            ("thread", "r.id"),
                            ("context", "r.context_id"),
                            ("agent", "r.agent_id"),
                        ]
                        .into_iter()
                        .enumerate()
                        {
                            if i > 0 {
                                query.push(" OR ");
                            }
                            query.push("EXISTS (SELECT 1 FROM execution_target_authorizations a \
                                    WHERE a.target_id=t.id AND a.owner_principal_id=t.owner_principal_id \
                                    AND a.status='active' AND a.scope=")
                                .push_bind(scope).push(" AND a.scope_id=").push(id).push(")");
                        }
                        query.push("))");
                    }
                    query.push(")");
                } else {
                    query.push("t.owner_principal_id IS NULL");
                }
                if browser {
                    query.push(" AND t.id LIKE 'browser-edge-%' AND t.kind='edge_node' AND t.provider_node_id=t.id AND ")
                        .push(session_field).push(" = ").push_bind(self.session_id.as_deref().unwrap());
                    // Explicitly inspecting a session-owned offline node is
                    // still useful. Only list live browsers as candidates.
                    if self.target_id.is_none() {
                        let cutoff = crate::browser_edge::freshness_cutoff()
                            .to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
                        query
                            .push(" AND t.status='online' AND t.last_seen_at >= ")
                            .push_bind(cutoff);
                    }
                } else {
                    query.push(" AND t.id NOT LIKE 'browser-edge-%'");
                    if let Some(status) = self.status {
                        query.push(" AND t.status=").push_bind(status.as_str());
                    }
                }
                if let Some(id) = &self.target_id {
                    query.push(" AND t.id=").push_bind(id.as_str());
                }
                if let Some(k) = after {
                    query
                        .push(" AND ")
                        .push(sort)
                        .push(if tie == 0 { " < " } else { " = " })
                        .push_bind(k.sort_at.clone());
                    if tie != 0 {
                        query.push(" AND t.id > ").push_bind(k.id.clone());
                    }
                }
                query
                    .push(" ORDER BY ")
                    .push(sort)
                    .push(" DESC, t.id LIMIT ")
                    .push_bind(budget)
                    .push(") AS head");
            }
        }
        if first {
            return Ok(None);
        }
        query
            .push(") AS heads ORDER BY lane,sort_at DESC,id LIMIT ")
            .push_bind(budget);
        Ok(Some(query))
    }
}

macro_rules! discover {
    ($db:ty, $pool:expr, $request:expr, $parse:expr, $session:literal) => {{
        use crate::memory::{directory::DirectoryCursor, TargetDiscoveryPage};
        use sqlx::Row as _;
        let limit = $request.page_limit();
        let Some(mut query) = $request.sql::<$db>($session)? else {
            return Ok(TargetDiscoveryPage {
                targets: Vec::new(),
                next_cursor: None,
            });
        };
        let rows = query.build().fetch_all($pool).await?;
        let next_cursor = (rows.len() > limit).then(|| {
            let last = &rows[limit - 1];
            DirectoryCursor {
                sort_at: last.get("sort_at"),
                id: last.get("id"),
            }
            .encode()
        });
        let targets = rows
            .iter()
            .take(limit)
            .map($parse)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(TargetDiscoveryPage {
            targets,
            next_cursor,
        })
    }};
}
pub(crate) use discover;

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::memory::ExecutionTargetStore;

    macro_rules! plan {
        ($db:ty, $store:expr) => {{
            use sqlx::{Execute as _, Row as _};
            let pg = stringify!($db).contains("Postgres");
            let request = crate::memory::TargetDiscoveryQuery {
                principal_id: Some("dir-human-a".into()),
                session_id: Some("s-0004".into()),
                context_id: Some("dir-a".into()),
                thread: Some((
                    "group-page-thread-0001".into(),
                    "root-group-page-thread-0001".into(),
                )),
                limit: 7,
                ..Default::default()
            };
            let mut query = request.sql::<$db>("NULL").unwrap().unwrap();
            let mut built = query.build();
            let args = built.take_arguments().unwrap().unwrap();
            let explain = if pg {
                "EXPLAIN ANALYZE "
            } else {
                "EXPLAIN QUERY PLAN "
            };
            let rows = sqlx::query_with(&format!("{explain}{}", built.sql()), args)
                .fetch_all(&$store.pool)
                .await
                .unwrap();
            let plan = rows
                .iter()
                .map(|r| r.get::<String, _>(if pg { 0 } else { 3 }))
                .collect::<Vec<_>>()
                .join("\n");
            assert!(
                plan.contains("target_authorizations")
                    && !plan.contains("Seq Scan on execution_target_authorizations")
                    && !plan.lines().any(|row| matches!(row, "SCAN h" | "SCAN a")),
                "{plan}"
            );
        }};
    }
    pub(crate) use plan;

    // Both stores run this on the directory fixture with 55 global,
    // 55 owned and 55 other-principal targets at one shared timestamp.
    pub(crate) async fn pages(store: &dyn ExecutionTargetStore) {
        let mut request = TargetDiscoveryQuery {
            principal_id: Some("dir-human-a".into()),
            session_id: Some("s-0004".into()),
            context_id: Some("dir-a".into()),
            thread: Some((
                "group-page-thread-0001".into(),
                "root-group-page-thread-0001".into(),
            )),
            limit: 7,
            include_browsers: true,
            ..Default::default()
        };
        let mut seen = std::collections::BTreeSet::new();
        loop {
            let page = store
                .read_target_discovery_page(request.clone())
                .await
                .unwrap();
            assert!(page.targets.len() <= 7);
            for row in page.targets {
                assert!(
                    row.owner_principal_id.is_none()
                        || row.owner_principal_id == request.principal_id
                );
                assert!(seen.insert(row.id));
            }
            if page.next_cursor.is_none() {
                break;
            }
            assert_ne!(request.cursor, page.next_cursor);
            request.cursor = page.next_cursor;
        }
        assert_eq!(
            seen.iter()
                .filter(|id| id.starts_with("target-page-"))
                .count(),
            109
        );
        assert!(!seen.contains("target-page-dir-human-a-0001"));
        request.cursor = Some("invalid".into());
        assert!(store
            .read_target_discovery_page(request.clone())
            .await
            .is_err());
        request.cursor = None;
        request.target_id = Some("target-page-dir-human-a-0001".into());
        assert!(store
            .read_target_discovery_page(request.clone())
            .await
            .unwrap()
            .targets
            .is_empty());
        request.target_id = Some("target-page-dir-human-b-0001".into());
        assert!(store
            .read_target_discovery_page(request)
            .await
            .unwrap()
            .targets
            .is_empty());
    }
}
