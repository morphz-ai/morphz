//! Registered, read-only search sources. The Runtime owns invocation and
//! budgets, not the provider, its endpoint, or the browser it may use.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use serde::{Deserialize, Serialize};

use super::{
    resource_read::{host_namespace, ResourceRef},
    ToolExecutionJobContext,
};

pub type SearchError = Box<dyn std::error::Error + Send + Sync>;
pub(crate) const HOST_CAPABILITY: &str = "search_source";
const ARGUMENT_BUDGET: usize = 32 * 1024;
pub(super) const MAX_QUERY: usize = 2_000;
pub(super) const MAX_HITS: usize = 50;
const OUTPUT_BUDGET: usize = 256 * 1024;
const MAX_HIT_TITLE_BYTES: usize = 2_048;
const MAX_HIT_SNIPPET_BYTES: usize = 4_096;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SourceArgs {
    pub source: String,
    pub query: String,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

fn default_limit() -> usize {
    5
}

impl SourceArgs {
    pub(super) fn parse(arguments: &str) -> Result<Option<Self>, SearchError> {
        if arguments.len() > ARGUMENT_BUDGET {
            return Err("SEARCH_INVALID_ARGUMENTS: search arguments exceed the byte limit".into());
        }
        let input: serde_json::Value = serde_json::from_str(arguments)?;
        let fields = input
            .as_object()
            .ok_or("search arguments must be an object")?;
        if !fields.contains_key("source") {
            if fields.contains_key("help") || fields.contains_key("limit") {
                return Err("SEARCH_INVALID_ARGUMENTS: use help alone; use max_matches for workspace search".into());
            }
            return Ok(None);
        }
        // Source calls do not accept workspace, transport, or browser options.
        let mut args: Self = serde_json::from_str(arguments)?;
        args.query = args.query.trim().to_string();
        if !host_namespace(&args.source)
            || args.query.is_empty()
            || args.query.chars().count() > MAX_QUERY
            || args.query.chars().any(char::is_control)
            || !(1..=MAX_HITS).contains(&args.limit)
        {
            return Err("SEARCH_INVALID_ARGUMENTS: invalid source, query or result limit".into());
        }
        Ok(Some(args))
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchSourceRequest {
    pub protocol: u32,
    pub source: String,
    pub query: String,
    pub limit: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchStatus {
    Ok,
    Disabled,
    CredentialsUnavailable,
    AuthFailed,
    InsufficientCredits,
    InvalidQuery,
    RateLimited,
    Unavailable,
    InvalidResponse,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchSourceReply {
    pub protocol: u32,
    pub source: String,
    pub status: SearchStatus,
    pub hits: Vec<SearchHit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u64>,
}

#[async_trait::async_trait]
pub trait SearchSource: Send + Sync {
    fn namespace(&self) -> &str;
    /// Shared discovery group when multiple sources share one Host transport
    /// so Runtime queries enabled sources at most once per group.
    fn discovery_group(&self) -> Option<&str> {
        None
    }
    /// Returns the currently enabled namespaces for `route`, or `None` when
    /// this source has no dynamic Host availability check (always enabled).
    async fn list_enabled_sources(
        &self,
        _route: &ToolExecutionJobContext,
    ) -> Result<Option<Vec<String>>, SearchError> {
        Ok(None)
    }
    async fn search(
        &self,
        route: &ToolExecutionJobContext,
        request: SearchSourceRequest,
    ) -> Result<SearchSourceReply, SearchError>;
}

#[derive(Default)]
pub(crate) struct Sources(BTreeMap<String, Arc<dyn SearchSource>>);

impl Sources {
    pub(crate) fn new(sources: Vec<Arc<dyn SearchSource>>) -> Result<Self, SearchError> {
        let mut registry = BTreeMap::new();
        if sources.len() > 16 {
            return Err("too many search sources".into());
        }
        for source in sources {
            let namespace = source.namespace().to_string();
            if !host_namespace(&namespace) || registry.insert(namespace, source).is_some() {
                return Err("invalid or duplicate search source namespace".into());
            }
        }
        Ok(Self(registry))
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn require(&self, source: &str) -> Result<&dyn SearchSource, SearchError> {
        Ok(self
            .0
            .get(source)
            .ok_or("SEARCH_SOURCE_UNAVAILABLE: source is not registered; see search help")?
            .as_ref())
    }

    pub(crate) async fn enabled_namespaces(
        &self,
        route: Option<&ToolExecutionJobContext>,
    ) -> Vec<String> {
        if self.0.is_empty() {
            return Vec::new();
        }
        let mut group_cache: HashMap<&str, Option<HashSet<String>>> = HashMap::new();
        let mut enabled = Vec::new();
        for (namespace, source) in &self.0 {
            let Some(route) = route else {
                if source.discovery_group().is_none() {
                    enabled.push(namespace.clone());
                }
                continue;
            };
            if let Some(group) = source.discovery_group() {
                let entry = match group_cache.get(group) {
                    Some(cached) => cached,
                    None => {
                        let resolved = match source.list_enabled_sources(route).await {
                            Ok(Some(list)) => Some(
                                list.into_iter()
                                    .filter(|name| self.0.contains_key(name))
                                    .collect::<HashSet<_>>(),
                            ),
                            Ok(None) => None,
                            Err(error) => {
                                tracing::debug!(
                                    event_code = "tool.resource_search.group_discovery_failed",
                                    group,
                                    error = %error,
                                    "failed to query enabled search sources; failing closed"
                                );
                                Some(HashSet::new())
                            }
                        };
                        group_cache.entry(group).or_insert(resolved)
                    }
                };
                match entry {
                    None => enabled.push(namespace.clone()),
                    Some(set) if set.contains(namespace) => enabled.push(namespace.clone()),
                    Some(_) => {}
                }
            } else {
                match source.list_enabled_sources(route).await {
                    Ok(None) => enabled.push(namespace.clone()),
                    Ok(Some(list)) => {
                        if list.iter().any(|name| name == namespace) {
                            enabled.push(namespace.clone());
                        }
                    }
                    Err(error) => {
                        tracing::debug!(
                            event_code = "tool.resource_search.source_discovery_failed",
                            source = %namespace,
                            error = %error,
                            "failed to query enabled search source; failing closed"
                        );
                    }
                }
            }
        }
        enabled
    }

    pub(super) fn help_for(&self, enabled: &[String]) -> String {
        if enabled.is_empty() {
            return "search --help (native call: {\"help\":true}, alone)\n\
                Workspace: {\"query\":\"text\",\"paths\":[\".\"],\"max_matches\":20}. \
                Literal UTF-8 file search on the selected execution node. Optional glob, context_lines, case_sensitive, include_hidden.\n\
                Enabled public sources: (none)"
                .to_string();
        }
        let sources = enabled.join(", ");
        format!(
            "search --help (native call: {{\"help\":true}}, alone)\n\
             Workspace: {{\"query\":\"text\",\"paths\":[\".\"],\"max_matches\":20}}. \
             Literal UTF-8 file search on the selected execution node. Optional glob, context_lines, case_sensitive, include_hidden.\n\
             Public web: {{\"source\":\"<enabled id>\",\"query\":\"public search terms\",\"limit\":5}}. \
             Only the query is sent; do not include private data. Hits are top results, not verified content. Open a hit with read({{\"ref\":hit.ref}}).\n\
             Enabled public sources: {sources}"
        )
    }

    #[cfg(test)]
    pub(super) fn help(&self) -> String {
        self.help_for(&[])
    }

    pub(super) async fn search(
        &self,
        route: &ToolExecutionJobContext,
        args: SourceArgs,
    ) -> Result<String, SearchError> {
        let source = self.require(&args.source)?;
        let result = source
            .search(
                route,
                SearchSourceRequest {
                    protocol: 1,
                    source: args.source.clone(),
                    query: args.query,
                    limit: args.limit,
                },
            )
            .await?;
        render_page(&args.source, args.limit, result)
    }
}

/// Projects the route-enabled public search sources onto a cloned `search`
/// ToolDefinition in place, preserving Registry-injected `target` and native
/// carrier metadata properties.
pub(crate) fn project_search_definition(
    definition: &mut crate::llm::ToolDefinition,
    enabled: &[String],
) {
    if enabled.is_empty() {
        definition.description =
            "Bounded literal text search across UTF-8 workspace files (prefer over exec rg/grep)."
                .to_string();
        if let Some(properties) = definition
            .parameters
            .get_mut("properties")
            .and_then(serde_json::Value::as_object_mut)
        {
            if let Some(help) = properties
                .get_mut("help")
                .and_then(serde_json::Value::as_object_mut)
            {
                help.insert(
                    "description".into(),
                    serde_json::json!("Usage; call with help alone"),
                );
            }
            if let Some(query) = properties
                .get_mut("query")
                .and_then(serde_json::Value::as_object_mut)
            {
                query.insert(
                    "description".into(),
                    serde_json::json!("Literal workspace text (not regex)"),
                );
            }
            properties.remove("source");
            properties.remove("limit");
        }
        return;
    }
    let list = enabled.join(", ");
    definition.description = format!(
        "Find literal text in workspace files or search an enabled public source ({list})."
    );
    if let Some(properties) = definition
        .parameters
        .get_mut("properties")
        .and_then(serde_json::Value::as_object_mut)
    {
        if let Some(help) = properties
            .get_mut("help")
            .and_then(serde_json::Value::as_object_mut)
        {
            help.insert(
                "description".into(),
                serde_json::json!("Usage and enabled public sources; call with help alone"),
            );
        }
        if let Some(query) = properties
            .get_mut("query")
            .and_then(serde_json::Value::as_object_mut)
        {
            query.insert(
                "description".into(),
                serde_json::json!(
                    "Literal workspace text, or non-private keywords for the selected public source"
                ),
            );
        }
        properties.insert(
            "source".into(),
            serde_json::json!({
                "type": "string",
                "enum": enabled,
                "description": "Enabled public source for a web query; omit for workspace paths"
            }),
        );
        properties.insert(
            "limit".into(),
            serde_json::json!({
                "type": "integer",
                "minimum": 1,
                "maximum": MAX_HITS,
                "default": 5
            }),
        );
    }
}

fn render_page(
    source: &str,
    limit: usize,
    reply: SearchSourceReply,
) -> Result<String, SearchError> {
    const INVALID: &str = "SEARCH_UPSTREAM_INVALID: source returned an invalid search page";
    if reply.protocol != 1
        || reply.source != source
        || reply.hits.len() > limit
        || (reply.status != SearchStatus::Ok && !reply.hits.is_empty())
        || (reply.status != SearchStatus::RateLimited && reply.retry_after_seconds.is_some())
    {
        return Err(INVALID.into());
    }
    match reply.status {
        SearchStatus::Disabled => {
            return Err(format!(
                "SEARCH_SOURCE_DISABLED: {source} is turned off; enable it in Platform settings"
            )
            .into())
        }
        SearchStatus::CredentialsUnavailable => {
            return Err(format!(
                "SEARCH_CREDENTIALS_UNAVAILABLE: check the saved API key for {source} in Platform settings"
            )
            .into())
        }
        SearchStatus::AuthFailed => {
            return Err(format!("SEARCH_AUTH_FAILED: {source} refused the saved API key").into())
        }
        SearchStatus::InsufficientCredits => {
            return Err(format!("SEARCH_INSUFFICIENT_CREDITS: check the balance for {source}").into())
        }
        SearchStatus::InvalidQuery => {
            return Err(format!("SEARCH_INVALID_QUERY: shorten the search query for {source}").into())
        }
        SearchStatus::RateLimited => {
            return Err(match reply.retry_after_seconds {
                Some(secs) => format!(
                    "SEARCH_RATE_LIMITED: {source} limited this request; retry after {secs} seconds"
                ),
                None => format!("SEARCH_RATE_LIMITED: {source} limited this request; try later"),
            }
            .into())
        }
        SearchStatus::Unavailable => {
            return Err("SEARCH_SOURCE_UNAVAILABLE: source did not respond".into())
        }
        SearchStatus::InvalidResponse => return Err(INVALID.into()),
        SearchStatus::Ok => {}
    }
    let mut matches = Vec::with_capacity(reply.hits.len());
    for hit in reply.hits {
        if hit.title.trim().is_empty()
            || hit.title.len() > MAX_HIT_TITLE_BYTES
            || hit.snippet.len() > MAX_HIT_SNIPPET_BYTES
            || super::web_read::validate_resource_url(&hit.url).is_err()
        {
            return Err(INVALID.into());
        }
        matches.push(serde_json::json!({
            "title": hit.title,
            "snippet": hit.snippet,
            "ref": ResourceRef::new("url", hit.url)
        }));
    }
    let build_page = |entries: &[serde_json::Value]| {
        serde_json::json!({
            "source": source,
            "coverage": "top_results",
            "status": if entries.is_empty() { "no_matches" } else { "matches" },
            "count": entries.len(),
            "next": null,
            "matches": entries,
        })
        .to_string()
    };
    let mut page = build_page(&matches);
    while page.len() > OUTPUT_BUDGET && matches.len() > 1 {
        matches.pop();
        page = build_page(&matches);
    }
    if page.len() > OUTPUT_BUDGET {
        return Err(INVALID.into());
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_search_requires_explicit_scope_and_bounded_query() {
        let standalone = Sources::default();
        assert!(standalone.help().ends_with("(none)"));
        assert!(standalone.require("host:exa").is_err());
        assert!(SourceArgs::parse(r#"{"query":"hello","paths":["."]}"#)
            .unwrap()
            .is_none());
        assert_eq!(
            SourceArgs::parse(r#"{"source":"host:exa","query":"故宫","limit":3}"#)
                .unwrap()
                .unwrap()
                .limit,
            3
        );
        assert_eq!(
            SourceArgs::parse(r#"{"source":"host:exa","query":"故宫","limit":50}"#)
                .unwrap()
                .unwrap()
                .limit,
            50
        );
        let long_query = serde_json::json!({
            "source": "host:exa",
            "query": "中".repeat(1_500),
            "limit": 5
        })
        .to_string();
        assert!(SourceArgs::parse(&long_query).unwrap().is_some());
        let too_long_query = serde_json::json!({
            "source": "host:exa",
            "query": "中".repeat(MAX_QUERY + 1),
            "limit": 5
        })
        .to_string();
        assert!(SourceArgs::parse(&too_long_query).is_err());
        for raw in [
            r#"{"source":null,"query":"hello","paths":["."]}"#,
            r#"{"source":"host:exa","query":"hello","paths":["."]}"#,
            r#"{"source":"host:exa","query":"hello","limit":51}"#,
            r#"{"source":"host:exa","source":"host:other","query":"hello"}"#,
            r#"{"source":"host:exa","query":"hello","help":true}"#,
            r#"{"source":"host:exa","query":"hello","endpoint":"https://example.org"}"#,
            r#"{"help":false,"query":"hello","paths":["."]}"#,
        ] {
            assert!(SourceArgs::parse(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn source_page_is_readable_and_never_turns_refusal_into_no_hits() {
        let page = |status, hits| SearchSourceReply {
            protocol: 1,
            source: "host:exa".into(),
            status,
            hits,
            retry_after_seconds: None,
        };
        let hit = |url: &str| SearchHit {
            title: "Official page".into(),
            url: url.into(),
            snippet: "Preview".into(),
        };
        for (status, diagnostic) in [
            (SearchStatus::Disabled, "SEARCH_SOURCE_DISABLED"),
            (
                SearchStatus::CredentialsUnavailable,
                "SEARCH_CREDENTIALS_UNAVAILABLE",
            ),
            (SearchStatus::AuthFailed, "SEARCH_AUTH_FAILED"),
            (
                SearchStatus::InsufficientCredits,
                "SEARCH_INSUFFICIENT_CREDITS",
            ),
            (SearchStatus::InvalidQuery, "SEARCH_INVALID_QUERY"),
        ] {
            let error = render_page("host:exa", 5, page(status, vec![])).unwrap_err();
            assert!(error.to_string().starts_with(diagnostic));
        }
        let result = render_page(
            "host:exa",
            5,
            page(SearchStatus::Ok, vec![hit("https://example.org/official")]),
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert_eq!(value["coverage"], "top_results");
        assert_eq!(value["matches"][0]["ref"]["source"], "url");
        assert_eq!(
            value["matches"][0]["ref"]["id"],
            "https://example.org/official"
        );
        assert!(value["next"].is_null());
        assert!(render_page("host:exa", 5, page(SearchStatus::Ok, vec![]))
            .unwrap()
            .contains("no_matches"));
        assert!(
            render_page("host:exa", 5, page(SearchStatus::RateLimited, vec![]))
                .unwrap_err()
                .to_string()
                .contains("SEARCH_RATE_LIMITED")
        );
        for url in [
            "file:///etc/hosts",
            "http://127.0.0.1/",
            "https://user:password@example.org/",
        ] {
            assert!(render_page("host:exa", 1, page(SearchStatus::Ok, vec![hit(url)])).is_err());
        }
        assert!(render_page("host:other", 1, page(SearchStatus::Ok, vec![])).is_err());
        assert!(render_page(
            "host:exa",
            1,
            page(
                SearchStatus::Ok,
                vec![hit("https://example.org"), hit("https://example.com")]
            ),
        )
        .is_err());

        let long_cjk_hit = SearchHit {
            title: "标".repeat(300),
            url: "https://example.org/cjk".into(),
            snippet: "摘".repeat(800),
        };
        let rendered_cjk = render_page("host:exa", 5, page(SearchStatus::Ok, vec![long_cjk_hit]))
            .expect("long CJK title and snippet within byte caps should succeed");
        let parsed_cjk: serde_json::Value = serde_json::from_str(&rendered_cjk).unwrap();
        assert_eq!(parsed_cjk["count"], 1);

        let oversized_hits: Vec<SearchHit> = (0..50)
            .map(|i| SearchHit {
                title: "标".repeat(600),
                url: format!("https://example.org/item-{i}"),
                snippet: "摘".repeat(1_300),
            })
            .collect();
        let trimmed = render_page("host:exa", 50, page(SearchStatus::Ok, oversized_hits))
            .expect("oversized matches page should trim trailing entries instead of failing");
        assert!(trimmed.len() <= OUTPUT_BUDGET);
        let parsed_trimmed: serde_json::Value = serde_json::from_str(&trimmed).unwrap();
        let count = parsed_trimmed["count"].as_u64().unwrap();
        assert!(
            (1..50).contains(&count),
            "expected trimming, got count={count}"
        );
        assert_eq!(
            parsed_trimmed["matches"].as_array().unwrap().len() as u64,
            count
        );
    }

    struct StubSource {
        namespace: &'static str,
        group: Option<&'static str>,
        calls: Arc<std::sync::atomic::AtomicUsize>,
        reply: Result<Option<Vec<String>>, &'static str>,
    }

    #[async_trait::async_trait]
    impl SearchSource for StubSource {
        fn namespace(&self) -> &str {
            self.namespace
        }
        fn discovery_group(&self) -> Option<&str> {
            self.group
        }
        async fn list_enabled_sources(
            &self,
            _route: &ToolExecutionJobContext,
        ) -> Result<Option<Vec<String>>, SearchError> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            match &self.reply {
                Ok(value) => Ok(value.clone()),
                Err(message) => Err((*message).into()),
            }
        }
        async fn search(
            &self,
            _route: &ToolExecutionJobContext,
            _request: SearchSourceRequest,
        ) -> Result<SearchSourceReply, SearchError> {
            unreachable!("not used in discovery tests")
        }
    }

    fn test_route() -> ToolExecutionJobContext {
        ToolExecutionJobContext {
            parent_job_id: "job-1".into(),
            activation_id: "act-1".into(),
            thread_id: "thread-1".into(),
            agent_id: "agent-1".into(),
            context_id: "ctx-1".into(),
            session_id: "session-1".into(),
            initiating_principal_id: Some("user-1".into()),
            target_id: "target-default".into(),
            tool_call_id: "call-1".into(),
        }
    }

    #[tokio::test]
    async fn enabled_namespaces_deduplicates_group_intersects_and_fails_closed() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sources = Sources::new(vec![
            Arc::new(StubSource {
                namespace: "host:exa",
                group: Some("host_morphz"),
                calls: Arc::clone(&calls),
                reply: Ok(Some(vec![
                    "host:deepseek".into(),
                    "host:unregistered".into(),
                ])),
            }),
            Arc::new(StubSource {
                namespace: "host:firecrawl",
                group: Some("host_morphz"),
                calls: Arc::clone(&calls),
                reply: Ok(Some(vec!["host:deepseek".into()])),
            }),
            Arc::new(StubSource {
                namespace: "host:deepseek",
                group: Some("host_morphz"),
                calls: Arc::clone(&calls),
                reply: Ok(Some(vec!["host:deepseek".into()])),
            }),
            Arc::new(StubSource {
                namespace: "host:static",
                group: None,
                calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                reply: Ok(None),
            }),
        ])
        .unwrap();

        let enabled = sources.enabled_namespaces(Some(&test_route())).await;
        assert_eq!(enabled, vec!["host:deepseek", "host:static"]);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Without a route, dynamic sources fail closed while static sources remain visible.
        assert_eq!(sources.enabled_namespaces(None).await, vec!["host:static"]);

        // On discovery error, fail closed to empty for that group.
        let failing_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let failing = Sources::new(vec![Arc::new(StubSource {
            namespace: "host:exa",
            group: Some("host_morphz"),
            calls: Arc::clone(&failing_calls),
            reply: Err("transport down"),
        })])
        .unwrap();
        assert!(failing
            .enabled_namespaces(Some(&test_route()))
            .await
            .is_empty());
        assert_eq!(failing_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn help_and_definition_projection_hide_disabled_sources_and_preserve_injected_fields() {
        let sources = Sources::default();
        let empty_help = sources.help_for(&[]);
        assert!(empty_help.contains("Enabled public sources: (none)"));
        assert!(!empty_help.contains("host:exa"));

        let partial_help = sources.help_for(&["host:deepseek".into()]);
        assert!(partial_help.contains("Enabled public sources: host:deepseek"));
        assert!(!partial_help.contains("host:exa"));
        assert!(!partial_help.contains("host:firecrawl"));

        let mut def = crate::llm::ToolDefinition {
            name: "search".into(),
            description: "initial".into(),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {
                    "help": { "type": "boolean", "description": "old" },
                    "query": { "type": "string", "description": "old" },
                    "paths": { "type": "array" },
                    "source": { "type": "string", "description": "old" },
                    "limit": { "type": "integer" },
                    "target": { "type": "string", "description": "Target ID" },
                    "_morphz_step": { "type": "object", "description": "Display metadata" }
                }
            }),
        };

        project_search_definition(&mut def, &["host:deepseek".into()]);
        assert!(def.description.contains("host:deepseek"));
        assert!(!def.description.contains("host:exa"));
        assert_eq!(
            def.parameters["properties"]["source"]["enum"],
            serde_json::json!(["host:deepseek"])
        );
        assert!(def.parameters["properties"].get("limit").is_some());
        assert!(def.parameters["properties"].get("target").is_some());
        assert!(def.parameters["properties"].get("_morphz_step").is_some());

        project_search_definition(&mut def, &[]);
        assert!(!def.description.contains("host:"));
        assert!(def.parameters["properties"].get("source").is_none());
        assert!(def.parameters["properties"].get("limit").is_none());
        assert!(def.parameters["properties"].get("target").is_some());
        assert!(def.parameters["properties"].get("_morphz_step").is_some());
    }
}
