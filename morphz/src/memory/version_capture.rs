//! Task-scoped, read-only cut at admission. No store-wide switch, trigger,
//! background queue or writes to a history table in the claim transaction.
use sqlx::{Acquire, Row};
use std::cell::RefCell;

type ResultOf<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub(crate) struct Capture {
    pub sql: std::sync::Arc<str>,
    pub data: RefCell<Option<String>>,
}
tokio::task_local! {
    pub(crate) static CURRENT: Capture;
}
pub(crate) fn active() -> bool {
    CURRENT.try_with(|_| ()).is_ok()
}

macro_rules! backend {
    ($fn:ident,$db:ty) => {
        pub(crate) async fn $fn(
            tx: &mut sqlx::Transaction<'_, $db>,
            session: &str,
            principal: &str,
        ) -> ResultOf<()> {
            let Ok(query) = CURRENT.try_with(|p| p.sql.clone()) else {
                return Ok(());
            };
            // A statement error (in particular on PostgreSQL) must not poison
            // the ingress transaction. Never swallow a failed savepoint rollback.
            let mut sp = tx.begin().await?;
            let result = sqlx::query(&query)
                .bind(session)
                .bind(principal)
                .fetch_optional(&mut *sp)
                .await;
            let data = result
                .ok()
                .flatten()
                .and_then(|r| r.try_get::<String, _>(0).ok());
            sp.rollback().await?;
            CURRENT.with(|p| *p.data.borrow_mut() = data);
            Ok(())
        }
    };
}
backend!(sqlite, sqlx::Sqlite);
backend!(pg, sqlx::Postgres);
