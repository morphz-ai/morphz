//! Native presentation scopes for Session Lanes (parallel dialogue tracks
//! anchored to a message, document passage, business object, or alert).
//! Session, Context and execution authority never come from client-owned locators.
use crate::event::Event;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_SOURCE_BYTES: usize = 128 * 1024;
pub const MAX_PAGE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PAGE_ROWS: usize = 50;

#[derive(Debug)]
pub struct PageBudgetBoundary {
    pub entry_id: String,
    pub event_id: String,
    pub root_turn_id: String,
    pub visible_at_micros: i64,
    pub display_kind: String,
    pub attempt_id: Option<String>,
    pub final_event: bool,
    pub content_bytes: i64,
}
impl std::fmt::Display for PageBudgetBoundary {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Lane message requires an explicit content read")
    }
}
impl std::error::Error for PageBudgetBoundary {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageChunk {
    pub id: String,
    pub event_id: String,
    pub root_id: String,
    pub created_at_micros: i64,
    pub kind: String,
    pub text: String,
    pub next_offset: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct LaneAnchor {
    pub key: String,
    pub title: String,
    pub text: String,
    /// A versioned client locator, never an authorization grant.
    pub locator: Value,
}

impl LaneAnchor {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.key.is_empty()
            || self.key.len() > 512
            || self.key.chars().any(char::is_control)
            || self.title.trim().is_empty()
            || self.title.chars().count() > 500
            || self.text.trim().is_empty()
            || self.text.chars().count() > 30_000
            || !self.locator.is_object()
            || serde_json::to_vec(&self.locator)
                .map_err(|_| "Invalid lane anchor locator")?
                .len()
                > 16 * 1024
            || serde_json::to_vec(self)
                .map_err(|_| "Invalid lane anchor")?
                .len()
                > MAX_SOURCE_BYTES
        {
            return Err("Lane anchor exceeds its declared bounds");
        }
        Ok(())
    }
}

/// The first command ID is the lane identity. Subsequent commands name
/// that accepted input; they cannot replace its anchor or publication choice.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct LaneInput {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<LaneAnchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publish_to_session: Option<bool>,
}

impl LaneInput {
    pub fn validate(&self, client_message_id: &str) -> Result<(), &'static str> {
        if self.id.is_empty()
            || self.id.len() > 128
            || self.id == "main"
            || self.id.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err("Invalid lane identity");
        }
        if self.id == client_message_id {
            self.source
                .as_ref()
                .ok_or("A new lane requires its source anchor")?
                .validate()?;
        } else if self.source.is_some() || self.publish_to_session.is_some() {
            return Err("An existing lane's source and publication are immutable");
        }
        Ok(())
    }
}

pub fn from_event(event: &Event) -> Result<Option<LaneInput>, serde_json::Error> {
    event
        .payload
        .get("lane")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LaneDescriptor {
    pub id: String,
    pub session_id: String,
    pub principal_id: String,
    pub source_event_id: String,
    pub source_key: String,
    pub title: String,
    pub preview: String,
    pub locator: Value,
    pub publish_to_session: bool,
    pub created_at_micros: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LaneRootRoute {
    pub lane_id: String,
    pub principal_id: String,
    pub main_visible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LaneCursor {
    pub created_at_micros: i64,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TimelineScope {
    Main,
    Lane { id: String },
}

impl TimelineScope {
    /// Parse the unified `?lane=main|<lane_id>` query parameter.
    pub fn parse_lane_query(lane: Option<&str>) -> Result<Option<Self>, &'static str> {
        match lane {
            None => Ok(None),
            Some("main") => Ok(Some(Self::Main)),
            Some(id)
                if !id.is_empty()
                    && id.len() <= 128
                    && !id.chars().any(|c| c.is_control() || c.is_whitespace()) =>
            {
                Ok(Some(Self::Lane { id: id.to_owned() }))
            }
            Some(_) => Err("Invalid timeline lane parameter"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn first() -> LaneInput {
        LaneInput {
            id: "command-a".into(),
            source: Some(LaneAnchor {
                key: "message:session-a:event-a:3:7".into(),
                title: "A source message".into(),
                text: "passage".into(),
                locator: json!({"event_id":"event-a", "anchor":{"start":3,"end":7}}),
            }),
            publish_to_session: None,
        }
    }

    #[test]
    fn first_input_and_continuation_have_distinct_immutable_shapes() {
        assert!(first().validate("command-a").is_ok());
        assert!(first().validate("command-b").is_err());
        let continuation = LaneInput {
            id: "command-a".into(),
            source: None,
            publish_to_session: None,
        };
        assert!(continuation.validate("command-b").is_ok());
        assert!(continuation.validate("command-a").is_err());
        let mut changed = continuation;
        changed.publish_to_session = Some(true);
        assert!(changed.validate("command-b").is_err());
        let reserved = LaneInput {
            id: "main".into(),
            source: first().source,
            publish_to_session: None,
        };
        assert!(reserved.validate("main").is_err());
    }

    #[test]
    fn source_and_native_route_are_bounded_and_not_response_annotations() {
        let mut input = first();
        input.source.as_mut().unwrap().text = "x".repeat(30_001);
        assert!(input.validate("command-a").is_err());
        assert!(
            serde_json::from_value::<LaneInput>(json!({"id":"a","response_annotations":"on"}))
                .is_err()
        );
        assert_eq!(
            serde_json::from_value::<LaneInput>(json!(first())).unwrap(),
            first()
        );
        assert!(serde_json::from_value::<LaneInput>(json!({"id":"a","unknown":true})).is_err());
    }

    #[test]
    fn parse_lane_query_accepts_main_and_lane_ids_and_rejects_invalid() {
        assert_eq!(TimelineScope::parse_lane_query(None).unwrap(), None);
        assert_eq!(
            TimelineScope::parse_lane_query(Some("main")).unwrap(),
            Some(TimelineScope::Main)
        );
        assert_eq!(
            TimelineScope::parse_lane_query(Some("order-123")).unwrap(),
            Some(TimelineScope::Lane {
                id: "order-123".into()
            })
        );
        assert!(TimelineScope::parse_lane_query(Some("")).is_err());
        assert!(TimelineScope::parse_lane_query(Some("has space")).is_err());
        assert!(TimelineScope::parse_lane_query(Some(&"a".repeat(129))).is_err());
    }
}
