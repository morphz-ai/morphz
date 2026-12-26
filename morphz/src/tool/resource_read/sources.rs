//! Trusted extension boundary. An extension sees an immutable Runtime Job
//! identity, never a model-supplied caller, bearer token or endpoint.
use super::*;
use crate::tool::{ToolExecutionJobContext, CURRENT_EXECUTION_JOB, CURRENT_PRINCIPAL_ID};
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Clone, Debug, Serialize)]
pub struct ReadSourceRequest {
    pub protocol: u32,
    #[serde(rename = "ref")]
    pub reference: ResourceRef,
    pub view: ReadView,
    pub select: ReadSelection,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadSourceReply {
    pub protocol: u32,
    #[serde(rename = "ref")]
    pub reference: ResourceRef,
    pub view: ReadView,
    #[serde(default)]
    pub value: Option<Value>,
    #[serde(default)]
    pub bytes: Option<SourceBytes>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceBytes {
    pub name: String,
    pub media_type: Option<String>,
    pub data_base64: String,
}

#[async_trait::async_trait]
pub trait ReadSource: Send + Sync {
    fn namespace(&self) -> &str;
    fn views(&self) -> &[ReadView];
    /// Called on every request including continuations. Implementations must
    /// point-read by exact scoped object ID; perform the current ACL check
    /// before opening data and again before publishing delayed observations.
    /// Cursor keys must be bound to the invoking identity and this revision.
    async fn read(
        &self,
        route: &ToolExecutionJobContext,
        input: ReadSourceRequest,
    ) -> Result<ReadSourceReply, ReadError>;
}

#[derive(Default, Clone)]
pub(crate) struct Sources(BTreeMap<String, Arc<dyn ReadSource>>);

impl Sources {
    pub(crate) fn new(entries: Vec<Arc<dyn ReadSource>>) -> Result<Self, ReadError> {
        if entries.len() > 16 {
            return Err("too many registered Read sources".into());
        }
        let mut map = Self::default();
        for source in entries {
            let name = source.namespace().to_owned();
            let views = source.views();
            if !host_namespace(&name)
                || views.is_empty()
                || views.len() > 12
                || views.contains(&ReadView::Auto)
                || views
                    .iter()
                    .enumerate()
                    .any(|(i, v)| views[..i].contains(v))
                || map.0.contains_key(&name)
            {
                return Err("invalid or duplicate registered Read source namespace/views".into());
            }
            map.0.insert(name, source);
        }
        Ok(map)
    }

    pub(crate) fn accepts(&self, reference: &ResourceRef, view: ReadView) -> Result<(), ReadError> {
        let source = self
            .0
            .get(&reference.source)
            .ok_or("READ_UNSUPPORTED_SOURCE: this host resource namespace is not registered")?;
        if view != ReadView::Auto && !source.views().contains(&view) {
            return Err(
                "READ_UNSUPPORTED_VIEW: this host source does not advertise that view".into(),
            );
        }
        Ok(())
    }

    pub(crate) fn description(&self) -> String {
        if self.0.is_empty() {
            return String::new();
        }
        let registered = self
            .0
            .values()
            .map(|source| format!("{} {}", source.namespace(), json!(source.views())))
            .collect::<Vec<_>>();
        format!(
            " Registered sources (use exact known IDs): {}.",
            registered.join("; ")
        )
    }

    pub(crate) async fn read(
        &self,
        reference: &ResourceRef,
        request: &ReadRequest,
        max_attachment: usize,
        decoders: Decoders,
    ) -> Result<Box<ToolExecutionResult>, ReadError> {
        self.accepts(reference, request.view)?;
        let route = CURRENT_EXECUTION_JOB
            .try_with(Clone::clone)
            .ok()
            .flatten()
            .ok_or("READ_FORBIDDEN: Host resources require a Runtime-owned read Job")?;
        let principal = CURRENT_PRINCIPAL_ID.try_with(Clone::clone).ok().flatten();
        if route.initiating_principal_id.is_none()
            || route.initiating_principal_id != principal
            || route.context_id.is_empty()
            || route.session_id.is_empty()
            || route.parent_job_id.is_empty()
        {
            return Err(
                "READ_FORBIDDEN: a Host source requires the exact initiating identity".into(),
            );
        }
        if request.cursor.is_some() && reference.revision.is_none() {
            return Err(
                "READ_INVALID: a Host continuation must include the observed revision".into(),
            );
        }
        let source = &self.0[&reference.source];
        static HOST_READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(128);
        let reply = tokio::time::timeout(std::time::Duration::from_secs(120), async {
            let _permit = HOST_READS
                .acquire()
                .await
                .map_err(|_| "READ_BUSY: too many Host reads")?;
            source
                .read(
                    &route,
                    ReadSourceRequest {
                        protocol: 1,
                        reference: reference.clone(),
                        view: request.view,
                        select: request.select.clone(),
                        cursor: request.cursor.clone(),
                    },
                )
                .await
        })
        .await
        .map_err(|_| "READ_UPSTREAM_TIMEOUT: Host did not complete the bounded point read")??;
        let actual = reply
            .reference
            .revision
            .as_deref()
            .filter(|v| !v.is_empty() && v.len() <= 256 && !v.chars().any(char::is_control))
            .ok_or("READ_UPSTREAM_INVALID: Host did not identify the observed revision")?;
        if reply.protocol != 1
            || reply.reference.source != reference.source
            || reply.reference.id != reference.id
            || reply.view == ReadView::Auto
            || !source.views().contains(&reply.view)
            || request.view != ReadView::Auto && reply.view != request.view
            || reply.next_cursor.as_ref().is_some_and(|v| {
                v.is_empty() || v.len() > 128 || !v.is_ascii() || request.cursor.as_ref() == Some(v)
            })
        {
            return Err("READ_UPSTREAM_INVALID: Host returned a different source, object, view, or invalid continuation".into());
        }
        reference.check_revision(actual)?;
        let pinned = reply.reference;
        match (reply.value, reply.bytes) {
            (Some(value), None) => {
                let encoded = serde_json::to_vec(&value)?;
                if encoded.len() > PAGE_BUDGET {
                    return Err("READ_OUTPUT_LIMIT: Host fragment exceeded the page budget".into());
                }
                let label = serde_json::to_value(reply.view)?;
                let label = label
                    .as_str()
                    .ok_or("READ_UPSTREAM_INVALID: invalid view")?;
                let next=reply.next_cursor.map(|cursor|json!({"ref":pinned,"view":reply.view,"select":request.select,"cursor":cursor}));
                result(observation(&pinned, label, value, next))
            }
            (None, Some(raw)) if reply.next_cursor.is_none() && request.cursor.is_none() => {
                if raw.name.is_empty()
                    || raw.name.len() > 512
                    || raw.name.contains(['/', '\\'])
                    || raw.name.chars().any(char::is_control)
                    || raw
                        .media_type
                        .as_ref()
                        .is_some_and(|mime| mime.len() > 128 || mime.parse::<mime::Mime>().is_err())
                    || raw.data_base64.len() > 2 * 1024 * 1024
                {
                    return Err(
                        "READ_UPSTREAM_INVALID: Host returned an invalid byte representation"
                            .into(),
                    );
                }
                let bytes = STANDARD.decode(raw.data_base64)?;
                let mut input = request.clone();
                input.view = reply.view;
                run_blocking(move || {
                    read_pinned_bytes(
                        &pinned,
                        &raw.name,
                        raw.media_type.as_deref(),
                        &input,
                        bytes,
                        max_attachment,
                        &decoders,
                    )
                })
                .await
            }
            _ => Err(
                "READ_UPSTREAM_INVALID: expected exactly one bounded Host representation".into(),
            ),
        }
    }
}
