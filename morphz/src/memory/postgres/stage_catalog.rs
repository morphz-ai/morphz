use super::PostgresStore;
crate::memory::stage_index::implement!(PostgresStore, sqlx::Postgres);
