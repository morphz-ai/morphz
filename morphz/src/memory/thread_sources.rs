//! A source page is a merge of bounded indexed tails, never a window over
//! every historical Event. Shared by SQLite and PostgreSQL adapters.
use crate::event::Event;
use std::collections::{BTreeMap, BTreeSet};

pub(super) const PAIR_BATCH: usize = 128;

// Both adapters seek from the Thread primary key or its unique root. Do not
// read result bodies or any Job history to resolve a pinned execution route.
macro_rules! file_source_query {
    ($db:ty, $scope:expr) => {{
        let scope = $scope;
        let mut q =
            sqlx::QueryBuilder::<$db>::new("SELECT id,target_id FROM threads WHERE context_id=");
        q.push_bind(scope.context_id)
            .push(" AND session_id=")
            .push_bind(scope.session_id)
            .push(" AND agent_id=")
            .push_bind(scope.agent_id)
            .push(" AND (initiating_principal_id=")
            .push_bind(scope.principal_id);
        if scope.include_legacy_principal {
            q.push(" OR initiating_principal_id IS NULL");
        }
        q.push(")");
        if let Some(thread) = scope.thread_id {
            q.push(" AND id=").push_bind(thread);
        }
        if let Some(root) = scope.root_turn_id {
            q.push(" AND root_turn_id=").push_bind(root);
        }
        q
    }};
}
pub(super) use file_source_query;

pub(super) fn pairs(thread_ids: &[String], topics: &[&str]) -> Vec<(String, String)> {
    let ids = thread_ids.iter().take(2_000).collect::<BTreeSet<_>>();
    let topics = topics.iter().copied().collect::<BTreeSet<_>>();
    ids.into_iter()
        .flat_map(|id| {
            topics
                .iter()
                .map(move |topic| (id.to_string(), topic.to_string()))
        })
        .collect()
}

pub(super) struct Sources {
    limit: usize,
    threads: BTreeMap<String, BTreeMap<i64, Event>>,
}
impl Sources {
    pub(super) fn new(limit: usize) -> Self {
        Self {
            limit: limit.clamp(1, 129),
            threads: BTreeMap::new(),
        }
    }
    pub(super) fn insert(&mut self, thread_id: String, sequence: i64, event: Event) {
        let tail = self.threads.entry(thread_id).or_default();
        tail.insert(sequence, event);
        if tail.len() > self.limit {
            tail.pop_first();
        }
    }
    pub(super) fn finish(self) -> Vec<Event> {
        let mut rows = self
            .threads
            .into_values()
            .flat_map(BTreeMap::into_iter)
            .collect::<Vec<_>>();
        rows.sort_unstable_by_key(|(sequence, _)| *sequence);
        rows.into_iter().map(|(_, event)| event).collect()
    }
}
