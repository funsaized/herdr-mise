//! The only module containing Herdr protocol schema knowledge.
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, io, path::Path, sync::LazyLock, time::Duration};
use time::{format_description::well_known::Rfc3339, UtcDateTime};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

use crate::protocol::{
    AgentRecord, AgentState, SessionStats, SourceDiagnostic, SourceStatus, WorkspaceRecord,
};

const MAX_TEXT_UTF16_UNITS: usize = 4096;
const MAX_FEED_FRAME_UTF16_UNITS: usize = 4 * 1024 * 1024;
// Reserve space for the snapshot envelope, including a later source diagnostic.
const SNAPSHOT_OVERHEAD: usize = 512;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompatibilityManifest {
    schema_version: u64,
    supported: Vec<CompatibilityEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompatibilityEntry {
    protocol: u64,
}

static COMPATIBILITY: LazyLock<CompatibilityManifest> = LazyLock::new(|| {
    let manifest: CompatibilityManifest =
        serde_json::from_str(include_str!("../../compatibility/herdr.json"))
            .expect("checked Herdr compatibility manifest");
    assert_eq!(manifest.schema_version, 1, "supported manifest schema");
    manifest
});

pub fn supported_protocols() -> Vec<u64> {
    COMPATIBILITY
        .supported
        .iter()
        .map(|entry| entry.protocol)
        .collect()
}

#[derive(Debug, thiserror::Error)]
pub enum AdapterError {
    #[error("socket unavailable: {0}")]
    Io(#[from] io::Error),
    #[error("operation timed out")]
    Timeout,
    #[error("malformed response: {0}")]
    Json(#[from] serde_json::Error),
    #[error("remote error: {0}")]
    Remote(&'static str),
    #[error("incompatible snapshot: {next_action}")]
    IncompatibleSnapshot {
        observed_protocol: u64,
        next_action: &'static str,
    },
    #[error("unsupported herdr protocol: {0}")]
    Protocol(u64),
    #[error("missing snapshot result")]
    MissingSnapshot,
}

impl AdapterError {
    pub fn source_status(&self) -> SourceStatus {
        match self {
            Self::Io(_) => SourceStatus::UnavailableSocket,
            Self::Timeout => SourceStatus::Timeout,
            Self::Protocol(_) => SourceStatus::UnsupportedProtocol,
            Self::Json(_)
            | Self::Remote(_)
            | Self::IncompatibleSnapshot { .. }
            | Self::MissingSnapshot => SourceStatus::IncompatibleResponse,
        }
    }

    pub fn source_diagnostic(&self) -> Option<SourceDiagnostic> {
        let (observed, action) = match self {
            Self::Protocol(version) => (
                *version,
                "upgrade or downgrade Herdr to a tested release, then retry",
            ),
            Self::IncompatibleSnapshot {
                observed_protocol,
                next_action,
            } => (*observed_protocol, *next_action),
            _ => return None,
        };
        // An unsafe integer would make the browser reject the entire snapshot.
        (observed < 1 << 53).then(|| SourceDiagnostic {
            observed_protocol: observed,
            supported_protocols: supported_protocols(),
            next_action: action.to_owned(),
        })
    }
}

#[derive(Deserialize)]
struct Workspace {
    workspace_id: String,
    #[serde(default)]
    label: String,
}

#[derive(Deserialize)]
struct RawAgent {
    terminal_id: String,
    pane_id: String,
    #[serde(default)]
    workspace_id: String,
    agent: Option<String>,
    display_agent: Option<String>,
    name: Option<String>,
    title: Option<String>,
    agent_status: RawStatus,
    state_change_seq: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum RawStatus {
    Idle,
    Working,
    Blocked,
    Done,
    Unknown,
}

#[derive(Deserialize)]
struct RawSnapshot {
    version: String,
    protocol: u64,
    workspaces: Vec<Workspace>,
    agents: Vec<RawAgent>,
    tabs: Vec<Value>,
    layouts: Vec<Value>,
}

#[derive(Debug)]
struct Observation {
    status: RawStatus,
    sequence: Option<u64>,
    entered_at: String,
    first_seen: Option<UtcDateTime>,
}

impl Observation {
    fn continues(&self, agent: &RawAgent) -> bool {
        self.status == agent.agent_status
            && !matches!(
                (self.sequence, agent.state_change_seq),
                (Some(before), Some(now)) if now > before
            )
    }
}

#[derive(Debug, Default)]
pub struct Normalizer {
    terminals: BTreeMap<String, Observation>,
}

#[derive(Debug, Default)]
pub struct NormalizedSnapshot {
    pub agents: Vec<AgentRecord>,
    pub ended_ids: Vec<String>,
    pub workspaces: Vec<WorkspaceRecord>,
}

impl Normalizer {
    pub fn normalize_snapshot_value(
        &mut self,
        mut value: Value,
        received_at: &str,
    ) -> Result<NormalizedSnapshot, AdapterError> {
        let snapshot_value = if let Some(snapshot) = value.pointer_mut("/result/snapshot") {
            snapshot.take()
        } else if let Some(snapshot) = value.get_mut("snapshot") {
            snapshot.take()
        } else {
            value
        };
        if let Some(protocol) = snapshot_value.get("protocol").and_then(Value::as_u64) {
            if !COMPATIBILITY
                .supported
                .iter()
                .any(|pin| pin.protocol == protocol)
            {
                return Err(AdapterError::Protocol(protocol));
            }
        }
        let raw: RawSnapshot = serde_json::from_value(snapshot_value)?;
        // Every manifest-supported protocol exposes the snapshot fields consumed below.
        // The product version is intentionally descriptive so patch releases keep working.
        let _server_version = &raw.version;
        let _ = (&raw.tabs, &raw.layouts);
        if raw.workspaces.len() > 4096 {
            return Err(AdapterError::Remote(
                "snapshot exceeds 4096 workspace limit",
            ));
        }
        let mut labels = BTreeMap::new();
        for workspace in raw.workspaces {
            if workspace.workspace_id.is_empty() {
                continue;
            }
            if workspace.workspace_id.len() > 4096 {
                return Err(AdapterError::Remote(
                    "workspace identity exceeds 4096 byte limit",
                ));
            }
            labels
                .entry(workspace.workspace_id)
                .or_insert_with(|| truncate_utf16(workspace.label));
        }
        if raw.agents.len() > 4096 {
            return Err(AdapterError::Remote("snapshot exceeds 4096 agent limit"));
        }
        // Build the next roster independently. A malformed or oversized snapshot
        // must not start a clock, advance a sequence or end an existing cook.
        let now = UtcDateTime::parse(received_at, &Rfc3339).ok();
        let mut budget = MAX_FEED_FRAME_UTF16_UNITS - SNAPSHOT_OVERHEAD;
        let mut current = BTreeMap::new();
        let mut agents = Vec::with_capacity(raw.agents.len());
        for agent in raw.agents {
            if agent.terminal_id.trim().is_empty()
                || agent.terminal_id.encode_utf16().count() > MAX_TEXT_UTF16_UNITS
                || agent.pane_id.trim().is_empty()
                || agent.pane_id.encode_utf16().count() > MAX_TEXT_UTF16_UNITS
                || agent.pane_id.chars().any(char::is_control)
            {
                return Err(AdapterError::IncompatibleSnapshot {
                    observed_protocol: raw.protocol,
                    next_action:
                        "ensure every agent has a valid terminal identity and pane locator, then retry",
                });
            }
            if agent.workspace_id.len() > 4096 {
                return Err(AdapterError::Remote(
                    "agent workspace identity exceeds 4096 byte limit",
                ));
            }
            let prior = self.terminals.get(&agent.terminal_id);
            let first_seen = prior.map_or(now, |old| old.first_seen);
            let entered_at = prior
                .filter(|old| old.continues(&agent))
                .map_or(received_at, |old| old.entered_at.as_str());
            let observation = Observation {
                status: agent.agent_status,
                sequence: agent.state_change_seq,
                entered_at: entered_at.to_owned(),
                first_seen,
            };
            let id = agent.terminal_id;
            if current.insert(id.clone(), observation).is_some() {
                return Err(AdapterError::IncompatibleSnapshot {
                    observed_protocol: raw.protocol,
                    next_action:
                        "ensure terminal identities are unique within the Herdr snapshot, then retry",
                });
            }
            let agent_kind = agent
                .agent
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| truncate_utf16(value.to_owned()));
            let state_known = !matches!(agent.agent_status, RawStatus::Unknown);
            let state = match agent.agent_status {
                RawStatus::Idle | RawStatus::Unknown => AgentState::Idle,
                RawStatus::Working => AgentState::Working,
                RawStatus::Blocked => AgentState::Blocked,
                RawStatus::Done => AgentState::Done,
            };
            let name = truncate_utf16(
                [agent.name, agent.display_agent, agent.agent, agent.title]
                    .into_iter()
                    .flatten()
                    .find(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("agent-{}", agent.pane_id)),
            );
            let workspace = labels
                .get(&agent.workspace_id)
                .filter(|label| !label.is_empty())
                .unwrap_or(&agent.workspace_id)
                .clone();
            let workspace_id = (!agent.workspace_id.is_empty()).then_some(agent.workspace_id);
            let runtime_ms = first_seen.zip(now).map_or(0, |(start, end)| {
                (end - start).whole_milliseconds().max(0) as u64
            });
            let record = AgentRecord {
                state_known: Some(state_known),
                accent_index: accent(&id),
                id,
                pane_id: Some(agent.pane_id),
                agent_kind,
                name,
                state,
                progress: None,
                state_entered_at: entered_at.to_owned(),
                model: String::new(),
                workspace,
                workspace_id,
                session: SessionStats {
                    tickets_available: Some(false),
                    runtime_ms,
                    tickets: 0,
                },
            };
            count_record(&mut budget, &record)?;
            agents.push(record);
        }
        agents.sort_by(|a, b| a.id.cmp(&b.id));
        let mut workspaces = Vec::with_capacity(labels.len());
        for (id, label) in labels {
            let record = WorkspaceRecord { id, label };
            count_record(&mut budget, &record)?;
            workspaces.push(record);
        }
        let ended_ids = std::mem::replace(&mut self.terminals, current)
            .into_keys()
            .filter(|id| !self.terminals.contains_key(id))
            .collect();
        Ok(NormalizedSnapshot {
            agents,
            ended_ids,
            workspaces,
        })
    }
}

// A shared workspace label can expand thousands of times. Count one escaped
// record and a separator at a time, before constructing the rest of the roster.
fn count_record(remaining: &mut usize, record: &impl serde::Serialize) -> Result<(), AdapterError> {
    let size = serde_json::to_string(record)?.encode_utf16().count() + 1;
    *remaining = remaining.checked_sub(size).ok_or(AdapterError::Remote(
        "normalized snapshot exceeds browser frame limit",
    ))?;
    Ok(())
}

fn truncate_utf16(value: String) -> String {
    if value.len() <= MAX_TEXT_UTF16_UNITS {
        return value;
    }
    let mut units = 0;
    value
        .chars()
        .take_while(|character| {
            units += character.len_utf16();
            units <= MAX_TEXT_UTF16_UNITS
        })
        .collect()
}

fn accent(id: &str) -> u8 {
    use sha2::{Digest, Sha256};
    Sha256::digest(id.as_bytes())[0] % 12
}

// Read just the first reply. A subscription keeps the reader, including any
// events that arrived in the same packet as its acknowledgement.
async fn request(
    path: &Path,
    bound: Duration,
    message: Value,
) -> Result<(Value, BufReader<UnixStream>), AdapterError> {
    timeout(bound, async {
        let mut stream = UnixStream::connect(path).await?;
        let mut data = serde_json::to_vec(&message)?;
        data.push(b'\n');
        stream.write_all(&data).await?;
        let mut reader = BufReader::new(stream);
        let reply = read_frame(&mut reader).await?;
        if reply.get("error").is_some() {
            return Err(AdapterError::Remote("Herdr rejected the request"));
        }
        Ok((reply, reader))
    })
    .await
    .map_err(|_| AdapterError::Timeout)?
}

pub async fn fetch_snapshot(path: &Path, bound: Duration) -> Result<Value, AdapterError> {
    let message = json!({"id":"herdr-mise-snapshot","method":"session.snapshot","params":{}});
    let (snapshot, _) = request(path, bound, message).await?;
    Ok(snapshot)
}

const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

async fn read_frame(reader: &mut (impl AsyncBufRead + Unpin)) -> Result<Value, AdapterError> {
    let mut frame = Vec::new();
    reader
        .take(MAX_FRAME_BYTES as u64)
        .read_until(b'\n', &mut frame)
        .await?;
    if frame.last() != Some(&b'\n') {
        return Err(if frame.len() == MAX_FRAME_BYTES {
            AdapterError::Remote("response exceeds 4 MiB frame limit")
        } else {
            AdapterError::MissingSnapshot
        });
    }
    Ok(serde_json::from_slice(&frame)?)
}

pub(crate) struct EventStream(BufReader<UnixStream>);

impl EventStream {
    // Socket events only request a refresh. They never change the roster.
    pub(crate) async fn next(&mut self) -> Result<(), AdapterError> {
        read_frame(&mut self.0).await.map(drop)
    }
}

pub(crate) async fn subscribe_events(
    path: &Path,
    bound: Duration,
) -> Result<EventStream, AdapterError> {
    let subscriptions = [
        "workspace.created",
        "workspace.updated",
        "workspace.renamed",
        "workspace.closed",
        "tab.created",
        "tab.closed",
        "tab.renamed",
        "pane.created",
        "pane.closed",
        "pane.updated",
        "pane.moved",
        "pane.exited",
        "pane.agent_detected",
        "layout.updated",
    ]
    .map(|kind| json!({"type":kind}));
    let message = json!({
        "id": "herdr-mise-events",
        "method": "events.subscribe",
        "params": {"subscriptions": subscriptions},
    });
    let (reply, reader) = request(path, bound, message).await?;
    if reply.pointer("/result/type").and_then(Value::as_str) != Some("subscription_started") {
        return Err(AdapterError::MissingSnapshot);
    }
    Ok(EventStream(reader))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::AsyncBufReadExt, net::UnixListener};
    #[tokio::test]
    async fn bounded_frames_reject_oversize_and_keep_following_frame() {
        let mut reader = BufReader::new(&b"{\"one\":1}\n{\"two\":2}\n"[..]);
        assert_eq!(read_frame(&mut reader).await.unwrap()["one"], 1);
        assert_eq!(read_frame(&mut reader).await.unwrap()["two"], 2);
        let mut limit = vec![b' '; MAX_FRAME_BYTES];
        limit[..2].copy_from_slice(b"{}");
        limit[MAX_FRAME_BYTES - 1] = b'\n';
        let mut exact = BufReader::with_capacity(1023, limit.as_slice());
        assert_eq!(read_frame(&mut exact).await.unwrap(), json!({}));
        let mut truncated = &b"{\"ok\":true}"[..];
        assert!(matches!(
            read_frame(&mut truncated).await,
            Err(AdapterError::MissingSnapshot)
        ));
        let oversized = vec![b'x'; MAX_FRAME_BYTES + 1];
        let mut reader = oversized.as_slice();
        assert!(matches!(
            read_frame(&mut reader).await,
            Err(AdapterError::Remote(_))
        ));
        assert_eq!(reader.len(), 1, "must stop at the frame limit");
    }

    #[test]
    fn departed_panes_release_timestamps_and_reentry_starts_now() {
        let mut normalizer = Normalizer::default();
        normalizer
            .normalize_snapshot_value(raw("working"), "2026-07-31T00:00:00Z")
            .unwrap();
        let mut empty = raw("working");
        empty["agents"] = json!([]);
        normalizer
            .normalize_snapshot_value(empty, "2026-07-31T00:00:01Z")
            .unwrap();
        let again = normalizer
            .normalize_snapshot_value(raw("working"), "2026-07-31T00:01:00Z")
            .unwrap();
        assert_eq!(again.agents[0].state_entered_at, "2026-07-31T00:01:00Z");
        assert_eq!(again.agents[0].session.runtime_ms, 0);
    }

    #[test]
    fn state_sequence_marks_only_verified_same_state_reentry() {
        let baseline: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
        ))
        .unwrap();
        let advanced: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/snapshot-herdr-0.8.2-p20-state-sequence-advanced.json"
        ))
        .unwrap();
        let mut normalizer = Normalizer::default();
        let stamp = |normalizer: &mut Normalizer, snapshot: Value, received_at: &str| {
            normalizer
                .normalize_snapshot_value(snapshot, received_at)
                .unwrap()
                .agents[0]
                .state_entered_at
                .clone()
        };

        assert_eq!(stamp(&mut normalizer, baseline.clone(), "t0"), "t0");
        assert_eq!(stamp(&mut normalizer, baseline.clone(), "t1"), "t0");
        assert_eq!(stamp(&mut normalizer, advanced.clone(), "t2"), "t2");

        let mut absent = advanced.clone();
        absent["agents"][0]
            .as_object_mut()
            .unwrap()
            .remove("state_change_seq");
        assert_eq!(stamp(&mut normalizer, absent, "t3"), "t2");
        assert_eq!(stamp(&mut normalizer, advanced.clone(), "t4"), "t2");

        let mut regressed = advanced.clone();
        regressed["agents"][0]["state_change_seq"] = json!(1);
        assert_eq!(stamp(&mut normalizer, regressed, "t5"), "t2");
        assert_eq!(stamp(&mut normalizer, baseline.clone(), "t6"), "t6");

        let absent_release: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/snapshot-herdr-0.7.5-p17.json"
        ))
        .unwrap();
        let mut fallback = Normalizer::default();
        assert_eq!(stamp(&mut fallback, absent_release.clone(), "f0"), "f0");
        assert_eq!(stamp(&mut fallback, absent_release.clone(), "f1"), "f0");

        let mut blocked = baseline.clone();
        blocked["agents"][0]["agent_status"] = json!("blocked");
        assert_eq!(stamp(&mut normalizer, blocked, "t7"), "t7");
        let mut idle = baseline.clone();
        idle["agents"][0]["agent_status"] = json!("idle");
        assert_eq!(stamp(&mut normalizer, idle.clone(), "t8"), "t8");
        idle["agents"][0]["agent_status"] = json!("unknown");
        assert_eq!(stamp(&mut normalizer, idle, "t9"), "t9");

        let released = normalizer
            .normalize_snapshot_value(absent_release, "t10")
            .unwrap();
        assert_eq!(released.ended_ids, vec!["fictional-terminal-20"]);
        assert_eq!(stamp(&mut normalizer, baseline, "t11"), "t11");
    }
    fn raw(status: &str) -> Value {
        json!({"version":"0.7.5","protocol":17,"workspaces":[{"workspace_id":"ws-1","label":"demo"}],"tabs":[],"panes":[],"layouts":[],"agents":[{"terminal_id":"t-1","pane_id":"p-1","workspace_id":"ws-1","agent":"codex","agent_status":status,"agent_session":null}]})
    }
    #[test]
    fn joins_and_defaults() {
        let mut n = Normalizer::default();
        let out = n
            .normalize_snapshot_value(raw("working"), "2026-07-31T00:00:00Z")
            .unwrap();
        let a = &out.agents[0];
        assert_eq!(a.id, "t-1");
        assert_eq!(a.pane_id.as_deref(), Some("p-1"));
        assert_eq!(a.workspace, "demo");
        assert_eq!(a.workspace_id.as_deref(), Some("ws-1"));
        assert_eq!(a.progress, None);
        assert_eq!(a.model, "");
        assert_eq!(a.session.runtime_ms, 0);
    }
    #[test]
    fn workspace_scope_catalog_keeps_empty_deduplicated_ids_and_unknown_agent_identity() {
        let value = json!({
            "version":"0.8.0","protocol":19,"tabs":[],"panes":[],"layouts":[],
            "workspaces":[
                {"workspace_id":"ws-b","label":"same"},
                {"workspace_id":"ws-a","label":"same"},
                {"workspace_id":"ws-a","label":"ignored"}
            ],
            "agents":[{"terminal_id":"t-1","pane_id":"p-1","workspace_id":"ws-unknown","agent":"codex","agent_status":"blocked"}]
        });
        let out = Normalizer::default()
            .normalize_snapshot_value(value, "2026-07-31T00:00:00Z")
            .unwrap();
        assert_eq!(
            out.workspaces
                .iter()
                .map(|w| w.id.as_str())
                .collect::<Vec<_>>(),
            ["ws-a", "ws-b"]
        );
        assert_eq!(out.agents[0].workspace, "ws-unknown");
        assert_eq!(out.agents[0].workspace_id.as_deref(), Some("ws-unknown"));
    }
    #[test]
    fn bounds_fixture_labels_for_browser_decoding() {
        let mut snapshot: Value =
            serde_json::from_str(include_str!("../tests/fixtures/snapshot-working.json")).unwrap();
        snapshot["result"]["snapshot"]["agents"][0]["name"] = json!("😀".repeat(4096));
        snapshot["result"]["snapshot"]["workspaces"][0]["label"] =
            json!("workspace😀".repeat(4096));
        let normalized = Normalizer::default()
            .normalize_snapshot_value(snapshot, "2026-07-31T00:00:00Z")
            .unwrap();
        let agent = &normalized.agents[0];

        assert_eq!(agent.name.encode_utf16().count(), MAX_TEXT_UTF16_UNITS);
        assert!(agent.workspace.encode_utf16().count() <= MAX_TEXT_UTF16_UNITS);
        assert!(!agent.name.is_empty());
        assert!(serde_json::to_string(agent).unwrap().len() < MAX_FRAME_BYTES);

        let mut amplified: Value =
            serde_json::from_str(include_str!("../tests/fixtures/snapshot-working.json")).unwrap();
        amplified["result"]["snapshot"]["workspaces"][0]["label"] = json!("😀".repeat(2048));
        let template = amplified["result"]["snapshot"]["agents"][0].clone();
        amplified["result"]["snapshot"]["agents"] = Value::Array(
            (0..4096)
                .map(|index| {
                    let mut agent = template.clone();
                    agent["terminal_id"] = json!(format!("t-{index}"));
                    agent["pane_id"] = json!(format!("p-{index}"));
                    agent
                })
                .collect(),
        );
        assert!(matches!(
            Normalizer::default().normalize_snapshot_value(amplified, "2026-07-31T00:00:00Z"),
            Err(AdapterError::Remote(
                "normalized snapshot exceeds browser frame limit"
            ))
        ));

        let mut workspace_heavy: Value =
            serde_json::from_str(include_str!("../tests/fixtures/snapshot-working.json")).unwrap();
        workspace_heavy["result"]["snapshot"]["agents"] = json!([]);
        workspace_heavy["result"]["snapshot"]["workspaces"] = json!((0..1_200)
            .map(|index| json!({
                "workspace_id": format!("ws-{index}"),
                "label": "w".repeat(MAX_TEXT_UTF16_UNITS),
            }))
            .collect::<Vec<_>>());
        assert!(matches!(
            Normalizer::default().normalize_snapshot_value(workspace_heavy, "2026-07-31T00:00:00Z"),
            Err(AdapterError::Remote(
                "normalized snapshot exceeds browser frame limit"
            ))
        ));
    }
    #[test]
    fn mise_time_accumulates_from_first_sighting_and_resets_on_end() {
        let mut n = Normalizer::default();
        n.normalize_snapshot_value(raw("working"), "2026-07-31T00:00:00Z")
            .unwrap();
        let later = n
            .normalize_snapshot_value(raw("working"), "2026-07-30T19:00:05.123456-05:00")
            .unwrap();
        assert_eq!(later.agents[0].session.runtime_ms, 5_123);
        n.normalize_snapshot_value(
            json!({"version":"0.7.5","protocol":17,"workspaces":[],"tabs":[],"panes":[],"layouts":[],"agents":[]}),
            "2026-07-31T00:00:06Z",
        )
        .unwrap();
        let again = n
            .normalize_snapshot_value(raw("idle"), "2026-07-31T00:01:00Z")
            .unwrap();
        assert_eq!(again.agents[0].session.runtime_ms, 0);
    }
    #[test]
    fn unknown_is_not_ended_and_disappearance_is() {
        let mut n = Normalizer::default();
        assert_eq!(
            n.normalize_snapshot_value(raw("unknown"), "a")
                .unwrap()
                .agents[0]
                .state,
            AgentState::Idle
        );
        let out = n
            .normalize_snapshot_value(json!({"version":"0.7.5","protocol":17,"workspaces":[],"tabs":[],"panes":[],"layouts":[],"agents":[]}), "b")
            .unwrap();
        assert_eq!(out.ended_ids, vec!["t-1"]);
    }

    #[test]
    fn simultaneous_disappearances_are_ordered_by_id() {
        let mut n = Normalizer::default();
        let mut snapshot = raw("working");
        snapshot["agents"] = json!(["z", "a", "m"]
            .map(|id| { json!({"terminal_id": id, "pane_id": id, "agent_status": "working"}) }));
        n.normalize_snapshot_value(snapshot.clone(), "a").unwrap();
        snapshot["agents"] = json!([]);
        let out = n.normalize_snapshot_value(snapshot, "b").unwrap();
        assert_eq!(out.ended_ids, ["a", "m", "z"]);
    }

    #[test]
    fn starting_agent_session_does_not_end_its_pane() {
        let mut normalizer = Normalizer::default();
        let mut snapshot: Value =
            serde_json::from_str(include_str!("../tests/fixtures/snapshot-working.json")).unwrap();
        let first = normalizer
            .normalize_snapshot_value(snapshot.clone(), "before-message")
            .unwrap();
        snapshot["result"]["snapshot"]["agents"][0]["agent_session"] =
            json!({"value": "new-session"});
        let after_message = normalizer
            .normalize_snapshot_value(snapshot, "after-message")
            .unwrap();

        assert_eq!(first.agents[0].id, "t-1");
        assert_eq!(after_message.agents[0].id, "t-1");
        assert!(after_message.ended_ids.is_empty());
    }
    #[test]
    fn rejects_protocol_mismatch_and_malformed() {
        let mut n = Normalizer::default();
        assert!(matches!(
            n.normalize_snapshot_value(json!({"version":"0.7.5","protocol":16,"agents":[],"workspaces":[],"tabs":[],"panes":[],"layouts":[]}), "a"),
            Err(AdapterError::Protocol(16))
        ));
        assert!(n
            .normalize_snapshot_value(json!({"version":"0.7.5","protocol":17,"agents":[{}],"workspaces":[],"tabs":[],"panes":[],"layouts":[]}), "a")
            .is_err());
    }

    #[test]
    fn rejects_empty_or_duplicate_identity_before_mutating_lifecycle_state() {
        let mut normalizer = Normalizer::default();
        normalizer
            .normalize_snapshot_value(raw("working"), "2026-07-31T00:00:00Z")
            .unwrap();
        for (invalid, expected) in [
            (
                json!({"version":"0.7.5","protocol":17,"workspaces":[],"tabs":[],"panes":[],"layouts":[],"agents":[{"terminal_id":"","pane_id":"p","agent_status":"idle"}]}),
                "valid terminal identity and pane locator",
            ),
            (
                json!({"version":"0.7.5","protocol":17,"workspaces":[],"tabs":[],"panes":[],"layouts":[],"agents":[{"terminal_id":"same","pane_id":"p-1","agent_status":"idle"},{"terminal_id":"same","pane_id":"p-2","agent_status":"idle"}]}),
                "terminal identities are unique",
            ),
        ] {
            let error = normalizer
                .normalize_snapshot_value(invalid, "later")
                .expect_err("invalid identity");
            assert!(matches!(&error, AdapterError::IncompatibleSnapshot { .. }));
            assert!(error
                .source_diagnostic()
                .is_some_and(|diagnostic| diagnostic.next_action.contains(expected)));
        }
        // This invalid workspace follows a valid state change and a new cook.
        // Nothing in a rejected response may alter a later arrival or departure.
        let mut late_failure = raw("blocked");
        late_failure["agents"].as_array_mut().unwrap().extend([
            json!({"terminal_id":"new","pane_id":"p-2","agent_status":"idle"}),
            json!({"terminal_id":"bad","pane_id":"p-3","agent_status":"working","workspace_id":"x".repeat(4097)}),
        ]);
        assert!(normalizer
            .normalize_snapshot_value(late_failure, "later")
            .is_err());
        let next = normalizer
            .normalize_snapshot_value(raw("working"), "2026-07-31T00:00:02Z")
            .unwrap();
        assert!(next.ended_ids.is_empty());
        assert_eq!(next.agents[0].state_entered_at, "2026-07-31T00:00:00Z");
        assert_eq!(next.agents[0].session.runtime_ms, 2_000);
    }

    #[test]
    fn maps_adapter_failures_to_non_sensitive_source_statuses() {
        assert_eq!(
            AdapterError::Io(io::Error::new(io::ErrorKind::NotFound, "/private/socket"))
                .source_status(),
            SourceStatus::UnavailableSocket
        );
        assert_eq!(AdapterError::Timeout.source_status(), SourceStatus::Timeout);
        assert_eq!(
            AdapterError::Protocol(999).source_status(),
            SourceStatus::UnsupportedProtocol
        );
        assert_eq!(
            AdapterError::MissingSnapshot.source_status(),
            SourceStatus::IncompatibleResponse
        );
    }

    #[test]
    fn a_full_roster_still_has_room_for_a_source_error() {
        use crate::protocol::{AgentStateEvent, AppMode, PROTOCOL_VERSION};
        let mut invalid = raw("working");
        invalid["agents"][0]["terminal_id"] = json!("");
        let error = Normalizer::default()
            .normalize_snapshot_value(invalid, "now")
            .unwrap_err();
        for error in [error, AdapterError::Protocol(9_007_199_254_740_991)] {
            let envelope = AgentStateEvent::Snapshot {
                version: PROTOCOL_VERSION,
                mode: AppMode::Live,
                source_status: error.source_status(),
                source_diagnostic: error.source_diagnostic(),
                agents: vec![],
                workspaces: Some(vec![]),
            };
            let size = serde_json::to_string(&envelope)
                .unwrap()
                .encode_utf16()
                .count();
            assert!(size <= SNAPSHOT_OVERHEAD, "{size} UTF-16 units needed");
        }
    }

    #[test]
    fn unsupported_diagnostic_is_actionable_and_malformed_remains_distinct() {
        // Keep the status without sending an integer the browser cannot represent.
        assert_eq!(AdapterError::Protocol(u64::MAX).source_diagnostic(), None);
        let unsupported = AdapterError::Protocol(99);
        let diagnostic = unsupported.source_diagnostic().expect("diagnostic");
        assert_eq!(diagnostic.observed_protocol, 99);
        assert_eq!(diagnostic.supported_protocols, vec![17, 19, 20, 21, 22]);
        assert!(diagnostic
            .next_action
            .contains("upgrade or downgrade Herdr"));
        assert!(!diagnostic.next_action.contains('/'));

        let malformed =
            AdapterError::Json(serde_json::from_str::<Value>("private-token=secret").unwrap_err());
        assert_eq!(
            malformed.source_status(),
            SourceStatus::IncompatibleResponse
        );
        assert_eq!(malformed.source_diagnostic(), None);

        let future = json!({"version":"future","protocol":99,"changed_shape":true});
        assert!(matches!(
            Normalizer::default().normalize_snapshot_value(future, "now"),
            Err(AdapterError::Protocol(99))
        ));
        let malformed_supported = json!({"version":"0.9.0","protocol":22});
        assert!(matches!(
            Normalizer::default().normalize_snapshot_value(malformed_supported, "now"),
            Err(AdapterError::Json(_))
        ));
    }

    #[test]
    fn accepts_compatible_protocol_across_patch_versions() {
        let mut n = Normalizer::default();
        let mut compatible = raw("idle");
        compatible["version"] = json!("0.7.99");
        assert!(n
            .normalize_snapshot_value(compatible, "2026-07-31T00:00:00Z")
            .is_ok());
    }

    #[test]
    fn compatibility_manifest_drives_runtime_protocols_and_fixture_mapping() {
        assert_eq!(supported_protocols(), vec![17, 19, 20, 21, 22]);

        let cases = [
            (
                include_str!("../tests/fixtures/snapshot-herdr-0.7.5-p17.json"),
                "fictional-terminal-17",
                "fictional-pane-17",
                AgentState::Working,
                "Example Kitchen",
            ),
            (
                include_str!("../tests/fixtures/snapshot-herdr-0.8.0-p19.json"),
                "fictional-terminal-19",
                "fictional-pane-19",
                AgentState::Blocked,
                "/work/example-pantry",
            ),
            (
                include_str!("../tests/fixtures/snapshot-herdr-0.8.2-p20.json"),
                "fictional-terminal-20",
                "fictional-pane-20",
                AgentState::Working,
                "Example Kitchen",
            ),
            (
                include_str!("../tests/fixtures/snapshot-herdr-0.8.2-p21.json"),
                "fictional-terminal-current",
                "fictional-pane-21",
                AgentState::Working,
                "Example Galley",
            ),
            (
                include_str!("../tests/fixtures/snapshot-herdr-0.9.0-p22.json"),
                "fictional-terminal-current",
                "fictional-pane-22",
                AgentState::Blocked,
                "Example Pastry",
            ),
        ];
        for (fixture, id, pane_id, state, workspace) in cases {
            let mut normalizer = Normalizer::default();
            let normalized = normalizer
                .normalize_snapshot_value(serde_json::from_str(fixture).unwrap(), "fixture-time")
                .unwrap();
            assert_eq!(normalized.agents.len(), 1);
            assert_eq!(normalized.agents[0].id, id);
            assert_eq!(normalized.agents[0].pane_id.as_deref(), Some(pane_id));
            assert_eq!(normalized.agents[0].state, state);
            assert_eq!(normalized.agents[0].workspace, workspace);
            assert_eq!(normalized.agents[0].session.tickets_available, Some(false));
            assert_eq!(normalized.agents[0].session.tickets, 0);
        }
    }

    #[test]
    fn accepts_herdr_0_8_protocol_19_snapshot() {
        let mut n = Normalizer::default();
        let current = json!({
            "version": "0.8.0",
            "protocol": 19,
            "focused_workspace_id": "ws-1",
            "focused_tab_id": "tab-1",
            "focused_pane_id": "p-1",
            "workspaces": [{"workspace_id": "ws-1", "label": "demo"}],
            "tabs": [],
            "panes": [],
            "layouts": [],
            "agents": [{
                "terminal_id": "t-1",
                "pane_id": "p-1",
                "workspace_id": "ws-1",
                "agent": "codex",
                "agent_status": "working",
                "revision": 1,
                "state_change_seq": 1
            }]
        });

        let snapshot = n
            .normalize_snapshot_value(current, "2026-08-07T00:00:00Z")
            .unwrap();

        assert_eq!(snapshot.agents.len(), 1);
        assert_eq!(snapshot.agents[0].state, AgentState::Working);
        assert_eq!(snapshot.agents[0].agent_kind.as_deref(), Some("codex"));
        assert!(snapshot.agents[0].model.is_empty());
    }

    #[test]
    fn protocol_19_empty_agents_ignores_ordinary_panes() {
        let mut n = Normalizer::default();
        let snapshot = serde_json::from_str(include_str!(
            "../tests/fixtures/snapshot-protocol-19-empty-agents.json"
        ))
        .unwrap();

        let normalized = n
            .normalize_snapshot_value(snapshot, "2026-08-11T00:00:00Z")
            .unwrap();

        assert!(normalized.agents.is_empty());
        assert!(normalized.ended_ids.is_empty());
    }

    #[test]
    fn protocol_19_unknown_status_agent_remains_visible() {
        let mut n = Normalizer::default();
        let snapshot = json!({
            "version": "0.8.0",
            "protocol": 19,
            "workspaces": [],
            "tabs": [],
            "panes": [],
            "layouts": [],
            "agents": [{
                "terminal_id": "t-unknown",
                "pane_id": "p-unknown",
                "workspace_id": "",
                "agent": "codex",
                "agent_status": "unknown"
            }]
        });

        let normalized = n
            .normalize_snapshot_value(snapshot, "2026-08-11T00:00:00Z")
            .unwrap();

        assert_eq!(normalized.agents.len(), 1);
        assert_eq!(normalized.agents[0].state, AgentState::Idle);
        assert!(normalized.ended_ids.is_empty());
    }

    #[tokio::test]
    async fn newline_transport_reads_stub_snapshot() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("stub.sock");
        let listener = UnixListener::bind(&path).expect("required socket integration unavailable");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut request = String::new();
            let mut stream = BufReader::new(stream);
            stream.read_line(&mut request).await.unwrap();
            assert!(request.ends_with('\n'));
            assert_eq!(
                serde_json::from_str::<Value>(&request).unwrap()["method"],
                "session.snapshot"
            );
            let response = include_bytes!("../tests/fixtures/snapshot-working.json");
            assert!(response.ends_with(b"\n"));
            stream.get_mut().write_all(response).await.unwrap();
        });
        let response = fetch_snapshot(&path, Duration::from_secs(1)).await.unwrap();
        assert_eq!(response["result"]["snapshot"]["protocol"], 17);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn supported_protocols_and_preview_canary_flow_over_unix_socket() {
        async fn normalize_fixture(
            bytes: &'static [u8],
        ) -> Result<NormalizedSnapshot, AdapterError> {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("preview-canary.sock");
            let listener = UnixListener::bind(&path)
                .unwrap_or_else(|error| panic!("required socket integration unavailable: {error}"));
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = String::new();
                let mut stream = BufReader::new(&mut stream);
                stream.read_line(&mut request).await.unwrap();
                assert_eq!(
                    serde_json::from_str::<Value>(&request).unwrap()["method"],
                    "session.snapshot"
                );
                let value: Value = serde_json::from_slice(bytes).unwrap();
                stream
                    .get_mut()
                    .write_all(serde_json::to_string(&value).unwrap().as_bytes())
                    .await
                    .unwrap();
                stream.get_mut().write_all(b"\n").await.unwrap();
            });
            let value = fetch_snapshot(&path, Duration::from_secs(1)).await.unwrap();
            server.await.unwrap();
            Normalizer::default().normalize_snapshot_value(value, "2026-09-12T00:00:00Z")
        }

        let stable = normalize_fixture(include_bytes!(
            "../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
        ))
        .await
        .unwrap();
        assert_eq!(stable.agents.len(), 1);
        for fixture in [
            include_bytes!("../tests/fixtures/snapshot-herdr-0.8.2-p21.json").as_slice(),
            include_bytes!("../tests/fixtures/snapshot-herdr-0.9.0-p22.json").as_slice(),
            include_bytes!("../tests/fixtures/snapshot-herdr-preview-2026-09-06-p22.json")
                .as_slice(),
        ] {
            assert_eq!(normalize_fixture(fixture).await.unwrap().agents.len(), 1);
        }
    }

    #[tokio::test]
    async fn rpc_errors_never_include_the_remote_message() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("errors.sock");
        let listener = UnixListener::bind(&path).expect("required socket integration unavailable");
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                stream.read_line(&mut String::new()).await.unwrap();
                stream
                    .get_mut()
                    .write_all(b"{\"error\":\"fictional-private-detail\"}\n")
                    .await
                    .unwrap();
            }
        });
        let bound = Duration::from_secs(1);
        let snapshot = fetch_snapshot(&path, bound).await.unwrap_err();
        let Err(events) = subscribe_events(&path, bound).await else {
            panic!("subscription should fail")
        };
        server.await.unwrap();
        for error in [snapshot, events] {
            assert_eq!(error.source_status(), SourceStatus::IncompatibleResponse);
            assert!(!error.to_string().contains("fictional-private-detail"));
        }
    }

    #[tokio::test]
    async fn response_timeout_is_bounded() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("silent.sock");
        let listener = UnixListener::bind(&path).expect("required socket integration unavailable");
        let server = tokio::spawn(async move {
            let _connection = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(2)).await;
        });
        let started = std::time::Instant::now();
        assert!(matches!(
            fetch_snapshot(&path, Duration::from_millis(75)).await,
            Err(AdapterError::Timeout)
        ));
        assert!(started.elapsed() < Duration::from_millis(500));
        server.abort();
    }

    #[tokio::test]
    async fn subscription_requests_only_unfiltered_structural_events() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("events.sock");
        let listener = UnixListener::bind(&path).expect("required socket integration unavailable");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut request = String::new();
            stream.read_line(&mut request).await.unwrap();
            let request: Value = serde_json::from_str(&request).unwrap();
            assert_eq!(request["method"], "events.subscribe");
            let encoded = request.to_string();
            assert!(!encoded.contains("output_matched"));
            assert!(!encoded.contains("scroll_changed"));
            assert!(!encoded.contains("agent_status_changed"));
            stream.get_mut().write_all(b"{\"id\":\"herdr-mise-events\",\"result\":{\"type\":\"subscription_started\"}}\n").await.unwrap();
            stream
                .get_mut()
                .write_all(b"{\"event\":\"pane.updated\",\"data\":{\"pane_id\":\"p-1\"}}\n{\"event\":\"pane.moved\",\"data\":{\"pane_id\":\"p-1\"}}\n")
                .await
                .unwrap();
        });
        let mut events = subscribe_events(&path, Duration::from_secs(1))
            .await
            .unwrap();
        for _ in 0..2 {
            timeout(Duration::from_secs(1), events.next())
                .await
                .unwrap()
                .unwrap();
        }
        server.await.unwrap();
    }
}
