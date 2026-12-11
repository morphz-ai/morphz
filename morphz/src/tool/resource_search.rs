//! Registered, read-only search sources. The Runtime owns invocation and
//! budgets, not the provider, its endpoint, or the browser it may use.
use std::{collections::BTreeMap, sync::Arc};

use serde::{Deserialize, Serialize};

use super::{
    resource_read::{host_namespace, ResourceRef},
    ToolExecutionJobContext,
};

pub type SearchError = Box<dyn std::error::Error + Send + Sync>;
pub(crate) const HOST_CAPABILITY: &str = "search_source";
const ARGUMENT_BUDGET: usize = 8 * 1024;
pub(super) const MAX_QUERY: usize = 512;
pub(super) const MAX_HITS: usize = 10;
const OUTPUT_BUDGET: usize = 16 * 1024;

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

    pub(super) fn help(&self) -> String {
        let sources = self.0.keys().cloned().collect::<Vec<_>>().join(", ");
        format!(
            "search --help (native call: {{\"help\":true}}, alone)\n\
             Workspace: {{\"query\":\"text\",\"paths\":[\".\"],\"max_matches\":20}}. \
             Literal UTF-8 file search on the selected execution node. Optional glob, context_lines, case_sensitive, include_hidden.\n\
             Public web: {{\"source\":\"<registered id>\",\"query\":\"public search terms\",\"limit\":5}}. \
             Only the query is sent; do not include private data. Hits are top results, not verified content. Open a hit with read({{\"ref\":hit.ref}}).\n\
             Registered public sources (subject to Host settings): {}",
            if sources.is_empty() { "(none)" } else { &sources }
        )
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
            || hit.title.len() > 640
            || hit.snippet.len() > 1_280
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
    let page = serde_json::json!({
        "source": source,
        "coverage": "top_results",
        "status": if matches.is_empty() { "no_matches" } else { "matches" },
        "count": matches.len(),
        "next": null,
        "matches": matches,
    })
    .to_string();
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
        for raw in [
            r#"{"source":null,"query":"hello","paths":["."]}"#,
            r#"{"source":"host:exa","query":"hello","paths":["."]}"#,
            r#"{"source":"host:exa","query":"hello","limit":11}"#,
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
    }
}
