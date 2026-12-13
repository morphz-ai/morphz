//! Operator pending-approval inventory; a cursor is ordering, never authority.
use super::{ApprovalRecord, RuntimeDirectoryQuery};
use serde::{Deserialize, Serialize};
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PendingApprovalRecordsPage {
    pub records: Vec<ApprovalRecord>,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalPageRequest {
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}
impl ApprovalPageRequest {
    pub fn page_limit(&self) -> usize {
        self.limit.unwrap_or(50).clamp(1, 200)
    }
    pub fn validate(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if self.limit.is_some_and(|limit| limit == 0 || limit > 200) {
            return Err("Approval page limit must be between 1 and 200".into());
        }
        key(self.cursor.as_deref())?;
        Ok(())
    }
}
pub(crate) fn key(
    cursor: Option<&str>,
) -> Result<Option<super::directory::DirectoryCursor>, Box<dyn std::error::Error + Send + Sync>> {
    let query = RuntimeDirectoryQuery {
        cursor: cursor.map(str::to_owned),
        ..Default::default()
    };
    query.validate()?;
    query.decoded_cursor()
}
// A cursor issued for manual review must not silently skip pending automatic
// reviews when a caller switches back to the complete operator inventory.
const HUMAN_CURSOR: &str = "human.";

pub(crate) fn pending_key(
    cursor: Option<&str>,
    human_only: bool,
) -> Result<Option<super::directory::DirectoryCursor>, Box<dyn std::error::Error + Send + Sync>> {
    let native = match (cursor, human_only) {
        (Some(raw), true) => Some(
            raw.strip_prefix(HUMAN_CURSOR)
                .ok_or("Approval cursor scope changed")?,
        ),
        _ => cursor,
    };
    key(native)
}

pub(crate) fn pending_cursor(native: String, human_only: bool) -> String {
    if human_only {
        format!("{HUMAN_CURSOR}{native}")
    } else {
        native
    }
}

pub(crate) fn pending_statuses(human_only: bool) -> &'static [&'static str] {
    if human_only {
        &["pending_human"]
    } else {
        &["pending_auto", "pending_human"]
    }
}

macro_rules! pending_query {
    ($db:ty,$cursor:expr,$limit:expr) => {{
        crate::memory::approval_page::pending_query!($db, $cursor, $limit, false)
    }};
    ($db:ty,$cursor:expr,$limit:expr,$human_only:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static,$db>,Box<dyn std::error::Error+Send+Sync>> {
            let key=crate::memory::approval_page::pending_key($cursor,$human_only)?;
            let mut query=sqlx::QueryBuilder::<$db>::new("SELECT * FROM (");
            for (ordinal,&status) in crate::memory::approval_page::pending_statuses($human_only).iter().enumerate() {
                if ordinal>0 {query.push(" UNION ALL ");}
                query.push("SELECT * FROM (SELECT * FROM approval_requests WHERE status IN ('pending_auto','pending_human') AND status=").push_bind(status);
                if let Some(key)=&key {query.push(" AND (created_at,id) > (").push_bind(key.sort_at.clone()).push(",").push_bind(key.id.clone()).push(")");}
                query.push(" ORDER BY created_at,id LIMIT ").push_bind(($limit.clamp(1,200)+1) as i64).push(") pending_status_page");
            }
            query.push(") pending_page ORDER BY created_at,id LIMIT ").push_bind(($limit.clamp(1,200)+1) as i64);
            Ok(query)
        })()
    }};
}
pub(crate) use pending_query;

/// Each pending status owns an independently limited index range. Permission
/// predicates are native relations, evaluated before LIMIT; derived keys are
/// only the path into that range.
/// LIMIT 1 OFFSET 0 preserves each exact Job authorization lookup as a
/// correlated subquery. PostgreSQL must not pull it into a Job-led join that
/// sorts the whole authorized inventory before applying the Approval limit.
macro_rules! scoped_query {
    ($db:ty,$context:expr,$authority:expr,$cursor:expr,$fetch:expr) => {{
        (|| -> Result<sqlx::QueryBuilder<'static,$db>,Box<dyn std::error::Error+Send+Sync>> {
            let context:Option<&str>=$context;
            let authority:Option<&crate::memory::ApprovalDecisionAuthority>=$authority;
            if context.is_none()&&authority.is_none(){return Err("An Approval page requires an explicit scope".into());}
            let key=crate::memory::approval_page::key($cursor)?;
            let fetch=$fetch.clamp(1,201) as i64;
            let statuses=if authority.is_some(){vec!["pending_human"]}else{vec!["pending_auto","pending_human"]};
            let mut query=sqlx::QueryBuilder::<$db>::new("SELECT * FROM (");
            for (ordinal,status) in statuses.into_iter().enumerate(){
                if ordinal>0{query.push(" UNION ALL ");}
                query.push("SELECT * FROM (SELECT a.* FROM approval_requests a WHERE a.status=").push_bind(status);
                if let Some(context)=context{
                    query.push(" AND a.directory_context_id=").push_bind(context.to_owned());
                    query.push(" AND EXISTS(SELECT 1 FROM execution_jobs j WHERE j.id=a.job_id AND j.context_id=").push_bind(context.to_owned()).push(" LIMIT 1 OFFSET 0)");
                }
                if let Some(authority)=authority{
                    query.push(" AND a.directory_session_id=").push_bind(authority.session_id.clone()).push(" AND a.directory_principal_id=").push_bind(authority.principal_id.clone());
                    query.push(" AND EXISTS(SELECT 1 FROM execution_jobs j JOIN sessions s ON s.id=j.session_id JOIN session_principal_bindings b ON b.session_id=s.id JOIN threads t ON t.id=j.thread_id JOIN thread_activations activation ON activation.id=j.activation_id WHERE j.id=a.job_id AND s.id=").push_bind(authority.session_id.clone()).push(" AND b.principal_id=").push_bind(authority.principal_id.clone()).push(" AND b.unbound_at IS NULL AND j.initiating_principal_id=b.principal_id AND s.status='active' AND j.status='waiting_approval' AND t.status='open' AND activation.status IN ('queued','running') LIMIT 1 OFFSET 0)");
                }
                if let Some(key)=&key{query.push(" AND (a.created_at,a.id)>(").push_bind(key.sort_at.clone()).push(",").push_bind(key.id.clone()).push(")");}
                query.push(" ORDER BY a.created_at,a.id LIMIT ").push_bind(fetch).push(") scope_status_page");
            }
            query.push(") scoped_pending_page ORDER BY created_at,id LIMIT ").push_bind(fetch);Ok(query)
        })()
    }};
}
pub(crate) use scoped_query;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ExecutionApprovalScope {
    pub context_id: String,
    pub session_id: String,
    pub thread_id: Option<String>,
    pub root_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub human_only: bool,
}
impl ExecutionApprovalScope {
    pub fn cursor(
        &self,
        raw: Option<&str>,
    ) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
        use base64::Engine;
        if self.context_id.is_empty()
            || self.session_id.is_empty()
            || self.root_ids.len() > 32
            || std::iter::once(&self.context_id)
                .chain(std::iter::once(&self.session_id))
                .chain(self.thread_id.iter())
                .chain(self.root_ids.iter())
                .any(|id| id.is_empty() || id.len() > 512)
        {
            return Err("invalid Approval collection scope".into());
        }
        let scope = self.scope_key();
        raw.map(|raw| {
            if raw.len() > 8192 {
                return Err("invalid scoped Approval cursor".into());
            }
            let v: serde_json::Value = serde_json::from_slice(
                &base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(raw)?,
            )?;
            if v.get("scope").and_then(|v| v.as_str()) != Some(scope.as_str()) {
                return Err("Approval cursor scope changed".into());
            }
            Ok(v.get("native")
                .and_then(|n| n.as_str())
                .ok_or("missing Approval cursor")?
                .to_owned())
        })
        .transpose()
    }
    fn scope_key(&self) -> String {
        use sha2::{Digest, Sha256};
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(self).expect("scalar Approval scope"))
        )
    }
    pub fn wrap(&self, native: String) -> String {
        use base64::Engine;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&serde_json::json!({"scope":self.scope_key(),"native":native}))
                .unwrap(),
        )
    }
}
macro_rules! execution_query {($db:ty,$scope:expr,$cursor:expr,$limit:expr)=>{{
 (||->Result<sqlx::QueryBuilder<'static,$db>,Box<dyn std::error::Error+Send+Sync>> {
  let scope=$scope;let native=scope.cursor($cursor)?;let key=crate::memory::approval_page::key(native.as_deref())?;
  let mut q=sqlx::QueryBuilder::<$db>::new("SELECT * FROM (");
  for (i,&status) in crate::memory::approval_page::pending_statuses(scope.human_only).iter().enumerate(){
   if i>0{q.push(" UNION ALL ");}
   q.push("SELECT * FROM (SELECT a.* FROM approval_requests a WHERE a.directory_context_id=").push_bind(scope.context_id.clone()).push(" AND a.directory_session_id=").push_bind(scope.session_id.clone()).push(" AND a.status=").push_bind(status).push(" AND EXISTS(SELECT 1 FROM execution_jobs j WHERE j.id=a.job_id AND j.context_id=").push_bind(scope.context_id.clone()).push(" AND j.session_id=").push_bind(scope.session_id.clone());
   if let Some(id)=&scope.thread_id{q.push(" AND j.thread_id=").push_bind(id.clone());}
   if !scope.root_ids.is_empty(){q.push(" AND EXISTS(SELECT 1 FROM threads t WHERE t.id=j.thread_id AND t.root_turn_id IN (");{let mut v=q.separated(",");for id in &scope.root_ids{v.push_bind(id.clone());}}q.push(") LIMIT 1 OFFSET 0)");}
   q.push(" LIMIT 1 OFFSET 0)");if let Some(id)=&scope.thread_id{q.push(" AND a.directory_thread_id=").push_bind(id.clone());}if let Some(key)=&key{q.push(" AND (a.created_at,a.id)>(").push_bind(key.sort_at.clone()).push(",").push_bind(key.id.clone()).push(")");}
   q.push(" ORDER BY a.created_at,a.id LIMIT ").push_bind(($limit.clamp(1,200)+1) as i64).push(") exact_approval_range");
  }q.push(") exact_approval_page ORDER BY created_at,id LIMIT ").push_bind(($limit.clamp(1,200)+1) as i64);Ok(q)
 })()
}};}
pub(crate) use execution_query;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn human_approval_cursor_cannot_change_collection() {
        let native = super::super::directory::DirectoryCursor {
            sort_at: "2026-11-05T00:00:00Z".into(),
            id: "approval-route".into(),
        }
        .encode();
        let human = pending_cursor(native.clone(), true);
        assert!(pending_key(Some(&native), true).is_err());
        assert!(pending_key(Some(&human), false).is_err());
        assert!(pending_key(Some(&human), true).unwrap().is_some());
        let mut scope = ExecutionApprovalScope {
            context_id: "context".into(),
            session_id: "session".into(),
            thread_id: None,
            root_ids: vec![],
            human_only: false,
        };
        let all = scope.wrap(native.clone());
        scope.human_only = true;
        assert!(scope.cursor(Some(&all)).is_err());
        let filtered = scope.wrap(native.clone());
        assert_eq!(scope.cursor(Some(&filtered)).unwrap(), Some(native));
        scope.human_only = false;
        assert!(scope.cursor(Some(&filtered)).is_err());
    }
}
