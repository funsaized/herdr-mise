//! Generated-shape bindings for protocol/schema/agent-state-event.v1.schema.json.

use serde::{Deserialize, Serialize};
use time::{macros::format_description, UtcDateTime};

pub const PROTOCOL_VERSION: u8 = 1;

pub(crate) fn format_timestamp(timestamp: UtcDateTime) -> String {
    timestamp
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
        ))
        .expect("UTC date and time must format with millisecond precision")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentState {
    Idle,
    Working,
    Blocked,
    Done,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppMode {
    Live,
    Demo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceStatus {
    UnavailableSocket,
    Timeout,
    UnsupportedProtocol,
    IncompatibleResponse,
    Connected,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDiagnostic {
    pub observed_protocol: u64,
    pub supported_protocols: Vec<u64>,
    pub next_action: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum DeltaOperation {
    Upsert { agent: Box<AgentRecord> },
    Remove { agent_id: String },
}

impl DeltaOperation {
    pub fn upsert(agent: AgentRecord) -> Self {
        Self::Upsert {
            agent: Box::new(agent),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStats {
    pub runtime_ms: u64,
    pub tickets: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tickets_available: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_known: Option<bool>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_kind: Option<String>,
    pub name: String,
    pub state: AgentState,
    pub progress: Option<f64>,
    pub state_entered_at: String,
    pub accent_index: u8,
    pub model: String,
    pub workspace: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub session: SessionStats,
}

impl AgentRecord {
    pub fn observed_state(&self) -> Option<&AgentState> {
        (self.state_known != Some(false)).then_some(&self.state)
    }

    pub fn is_blocked(&self) -> bool {
        self.observed_state() == Some(&AgentState::Blocked)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub id: String,
    pub label: String,
}

impl SessionStats {
    pub fn observed_tickets(&self) -> Option<u64> {
        self.tickets_available
            .unwrap_or(self.tickets > 0)
            .then_some(self.tickets)
    }

    pub fn tickets_text(&self) -> String {
        self.observed_tickets()
            .map_or_else(|| "Unavailable".into(), |n| n.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum AgentStateEvent {
    Snapshot {
        version: u8,
        mode: AppMode,
        source_status: SourceStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        source_diagnostic: Option<SourceDiagnostic>,
        agents: Vec<AgentRecord>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspaces: Option<Vec<WorkspaceRecord>>,
    },
    Delta {
        version: u8,
        mode: AppMode,
        #[serde(flatten)]
        operation: DeltaOperation,
    },
    Heartbeat {
        version: u8,
    },
}

impl AgentStateEvent {
    pub(crate) fn disconnected(&self) -> bool {
        matches!(self, Self::Snapshot { mode: AppMode::Live, source_status, .. }
            if *source_status != SourceStatus::Connected)
    }
}

#[cfg(test)]
mod tests {
    use super::AgentStateEvent;
    use serde_json::Value;
    use std::fs;

    fn schema() -> jsonschema::Validator {
        let schema: Value = serde_json::from_str(include_str!(
            "../../protocol/schema/agent-state-event.v1.schema.json"
        ))
        .unwrap();
        jsonschema::validator_for(&schema).unwrap()
    }

    #[test]
    fn deltas_require_exactly_the_payload_for_their_operation() {
        let upsert: Value =
            serde_json::from_str(include_str!("../../protocol/fixtures/delta-upsert.v1.json"))
                .unwrap();
        for operation in ["upsert", "remove"] {
            let mut event = serde_json::json!({"version":1, "type":"delta", "mode":"live", "operation":operation});
            assert!(serde_json::from_value::<AgentStateEvent>(event.clone()).is_err());
            event["agent"] = upsert["agent"].clone();
            event["agentId"] = "agent-01".into();
            assert!(serde_json::from_value::<AgentStateEvent>(event).is_err());
        }
    }

    #[test]
    fn golden_fixtures_validate_and_round_trip() {
        let schema = schema();
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../protocol/fixtures");
        let mut checked = 0;
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_str().unwrap();
            if !name.ends_with(".v1.json") {
                continue;
            }
            let value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            checked += 1;
            assert!(
                schema.is_valid(&value),
                "{name} must match the shared schema"
            );
            let event: AgentStateEvent =
                serde_json::from_value(value.clone()).expect("deserialize");
            assert_eq!(
                serde_json::to_value(event).expect("serialize"),
                value,
                "{name}"
            );
        }
        assert!(checked > 0, "expected Feed v1 fixtures");
    }

    #[test]
    fn schema_rejects_unknown_properties_wrong_version_and_missing_agents() {
        let schema = schema();
        let fixture: Value =
            serde_json::from_str(include_str!("../../protocol/fixtures/snapshot.v1.json")).unwrap();
        assert!(schema.is_valid(&fixture));

        let mut unknown_top_level = fixture.clone();
        unknown_top_level["unknown"] = Value::Bool(true);
        assert!(!schema.is_valid(&unknown_top_level));

        let mut unknown_agent = fixture.clone();
        unknown_agent["agents"][0]["unknown"] = Value::Bool(true);
        assert!(!schema.is_valid(&unknown_agent));

        let mut invalid_version = fixture.clone();
        invalid_version["version"] = Value::String("1".to_owned());
        assert!(!schema.is_valid(&invalid_version));

        let mut missing_agents = fixture.clone();
        missing_agents
            .as_object_mut()
            .expect("snapshot fixture is an object")
            .remove("agents");
        assert!(!schema.is_valid(&missing_agents));
    }
}
