//! Durable locators for upload drafts; manifests and bytes remain authoritative.
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageLocator {
    pub root_scope: String,
    pub principal_id: String,
    pub session_id: String,
    pub client_message_id: String,
    pub stage_id: String,
    pub created_at: String,
    pub expires_at: String,
}

/// Selection scope for one bounded attachment-locator page.
#[derive(Debug, Clone, Copy)]
pub struct StageLocatorFilter<'a> {
    pub principal: Option<&'a str>,
    pub session: Option<&'a str>,
    pub draft: Option<&'a str>,
    pub expired: bool,
}

impl<'a> StageLocatorFilter<'a> {
    pub fn owner(principal: &'a str, session: &'a str, draft: Option<&'a str>) -> Self {
        Self {
            principal: Some(principal),
            session: Some(session),
            draft,
            expired: false,
        }
    }

    pub fn expired() -> Self {
        Self {
            principal: None,
            session: None,
            draft: None,
            expired: true,
        }
    }
}

pub const SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS attachment_stage_roots(root_scope TEXT PRIMARY KEY,complete INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS attachment_stage_locators(root_scope TEXT NOT NULL,session_id TEXT NOT NULL,stage_id TEXT NOT NULL,principal_id TEXT NOT NULL,client_message_id TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,PRIMARY KEY(root_scope,session_id,stage_id))",
    "CREATE INDEX IF NOT EXISTS attachment_stage_owner_page ON attachment_stage_locators(root_scope,principal_id,session_id,expires_at,stage_id)",
    "CREATE INDEX IF NOT EXISTS attachment_stage_draft_page ON attachment_stage_locators(root_scope,principal_id,session_id,client_message_id,expires_at,stage_id)",
    "CREATE INDEX IF NOT EXISTS attachment_stage_expiry_page ON attachment_stage_locators(root_scope,expires_at,session_id,stage_id)",
];

macro_rules! locator_query {
    ($db:ty,$root:expr,$principal:expr,$session:expr,$draft:expr,$expired:expr,$page:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static, $db>, crate::memory::product_page::Error> {
            let (root, principal, session, draft, expired, page) =
                ($root, $principal, $session, $draft, $expired, $page);
            if principal.is_some() != session.is_some()
                || (principal.is_none() && (!expired || draft.is_some()))
            {
                return Err("invalid attachment index read scope".into());
            }
            let key = page.key()?;
            let mut q = sqlx::QueryBuilder::<$db>::new(
                "SELECT * FROM attachment_stage_locators WHERE root_scope=",
            );
            q.push_bind(root.to_owned());
            if let (Some(principal), Some(session)) = (principal, session) {
                q.push(" AND principal_id=")
                    .push_bind(principal.to_owned())
                    .push(" AND session_id=")
                    .push_bind(session.to_owned());
            }
            if let Some(draft) = draft {
                q.push(" AND client_message_id=")
                    .push_bind(draft.to_owned());
            }
            q.push(if expired {
                " AND expires_at<="
            } else {
                " AND expires_at>"
            })
            .push_bind(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true));
            if let Some(key) = key {
                q.push(" AND (expires_at,session_id,stage_id)>(")
                    .push_bind(key.clock)
                    .push(",");
                let ids: (String, String) = serde_json::from_str(&key.id)?;
                q.push_bind(ids.0).push(",").push_bind(ids.1).push(")");
            }
            q.push(" ORDER BY expires_at,session_id,stage_id LIMIT ")
                .push_bind((page.limit + 1) as i64);
            Ok(q)
        })()
    }};
}
pub(crate) use locator_query;

macro_rules! implement {
    ($store:ty,$db:ty) => {
        #[async_trait::async_trait]
        impl crate::memory::AttachmentStageIndexStore for $store {
            async fn stage_index_ready(&self, root: &str) -> Result<bool, crate::memory::product_page::Error> {
                let mut q=sqlx::QueryBuilder::<$db>::new("SELECT CAST(complete AS BIGINT) FROM attachment_stage_roots WHERE root_scope=");
                q.push_bind(root);
                Ok(q.build_query_scalar::<i64>().fetch_optional(&self.pool).await?==Some(1))
            }
            async fn complete_stage_index(&self, root: &str) -> Result<(), crate::memory::product_page::Error> {
                let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO attachment_stage_roots(root_scope,complete) VALUES(");
                q.push_bind(root).push(",1) ON CONFLICT(root_scope) DO UPDATE SET complete=1");
                q.build().execute(&self.pool).await?;Ok(())
            }
            async fn upsert_stage_locator(&self, locator: &crate::memory::stage_index::StageLocator) -> Result<(), crate::memory::product_page::Error> {
                let mut q=sqlx::QueryBuilder::<$db>::new("INSERT INTO attachment_stage_locators(root_scope,session_id,stage_id,principal_id,client_message_id,created_at,expires_at) VALUES(");
                q.push_bind(&locator.root_scope).push(",").push_bind(&locator.session_id).push(",").push_bind(&locator.stage_id).push(",").push_bind(&locator.principal_id).push(",").push_bind(&locator.client_message_id).push(",").push_bind(&locator.created_at).push(",").push_bind(&locator.expires_at)
                    .push(") ON CONFLICT(root_scope,session_id,stage_id) DO UPDATE SET principal_id=excluded.principal_id,client_message_id=excluded.client_message_id,created_at=excluded.created_at,expires_at=excluded.expires_at");
                q.build().execute(&self.pool).await?;Ok(())
            }
            async fn delete_stage_locator(&self, root: &str, session: &str, stage: &str) -> Result<(), crate::memory::product_page::Error> {
                let mut q=sqlx::QueryBuilder::<$db>::new("DELETE FROM attachment_stage_locators WHERE root_scope=");
                q.push_bind(root).push(" AND session_id=").push_bind(session).push(" AND stage_id=").push_bind(stage);
                q.build().execute(&self.pool).await?;Ok(())
            }
            async fn stage_locator_page(&self, root: &str, filter: crate::memory::stage_index::StageLocatorFilter<'_>, cursor: Option<&str>, limit: usize) -> Result<crate::memory::product_page::CursorPage<crate::memory::stage_index::StageLocator>, crate::memory::product_page::Error> {
                use sqlx::Row;
                use crate::memory::stage_index::*;
                use crate::memory::product_page::{Error, ReadPage};
                let StageLocatorFilter { principal, session, draft, expired } = filter;
                if principal.is_some()!=session.is_some() || (principal.is_none() && (!expired || draft.is_some())) {return Err("invalid attachment index read scope".into());}
                let page=ReadPage::new(serde_json::to_string(&("stages",root,principal,session,draft,expired))?,cursor.map(str::to_owned),limit);
                let mut q=crate::memory::stage_index::locator_query!($db,root,principal,session,draft,expired,&page)?;
                let records=q.build().fetch_all(&self.pool).await?.into_iter().map(|row| -> Result<_,Error> {
                    Ok(StageLocator {root_scope:row.try_get("root_scope")?,principal_id:row.try_get("principal_id")?,session_id:row.try_get("session_id")?,client_message_id:row.try_get("client_message_id")?,stage_id:row.try_get("stage_id")?,created_at:row.try_get("created_at")?,expires_at:row.try_get("expires_at")?})
                }).collect::<Result<Vec<_>,_>>()?;
                page.finish(records,|row| (row.expires_at.clone(),serde_json::to_string(&(&row.session_id,&row.stage_id)).expect("identity")))
            }
        }
    };
}
pub(crate) use implement;
