use std::{
    collections::{BTreeMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use time::{SignedDuration, UtcDateTime};
use tokio::sync::{broadcast, Notify, OwnedRwLockWriteGuard, RwLock};
use tokio_util::sync::CancellationToken;

use crate::{
    adapter::{self, NormalizedSnapshot, Normalizer},
    demo,
    protocol::{
        format_timestamp, AgentRecord, AgentState, AgentStateEvent, AppMode, DeltaOperation,
        SourceDiagnostic, SourceStatus, WorkspaceRecord, PROTOCOL_VERSION,
    },
};

const CHANGE_CAPACITY: usize = 256;

#[derive(Clone)]
pub struct Feed {
    inner: Arc<RwLock<FeedState>>,
}

struct FeedState {
    mode: AppMode,
    source_status: SourceStatus,
    source_diagnostic: Option<SourceDiagnostic>,
    agents: BTreeMap<String, AgentRecord>,
    workspaces: Option<Vec<WorkspaceRecord>>,
    // Defer notifications only. Every snapshot reads the latest records.
    pending: HashSet<String>,
    changes: broadcast::Sender<AgentStateEvent>,
}

impl FeedState {
    fn set_source_error(&mut self, error: &adapter::AdapterError, expected: AppMode) {
        let status = error.source_status();
        let diagnostic = error.source_diagnostic();
        if self.mode != expected
            || (self.source_status == status && self.source_diagnostic == diagnostic)
        {
            return;
        }
        self.source_status = status;
        self.source_diagnostic = diagnostic;
        self.send_snapshot();
    }

    fn apply_live(&mut self, snapshot: NormalizedSnapshot) {
        let NormalizedSnapshot {
            agents,
            ended_ids,
            workspaces,
        } = snapshot;
        let replace = self.mode == AppMode::Demo
            || self.source_status != SourceStatus::Connected
            || self.workspaces.as_deref().unwrap_or_default() != workspaces;
        self.source_status = SourceStatus::Connected;
        self.source_diagnostic = None;
        self.end_live(&ended_ids);
        if replace {
            self.mode = AppMode::Live;
            self.agents = agents.into_iter().map(|a| (a.id.clone(), a)).collect();
            self.workspaces = Some(workspaces);
            self.send_snapshot();
        } else {
            self.update_live(agents);
        }
    }

    fn replace_demo(&mut self, agents: Vec<AgentRecord>) {
        self.workspaces = Some(
            agents
                .iter()
                .filter_map(|agent| {
                    agent.workspace_id.as_ref().map(|id| WorkspaceRecord {
                        id: id.clone(),
                        label: agent.workspace.clone(),
                    })
                })
                .collect(),
        );
        // The demo has at most twelve cooks and supplies its own ended records.
        let mut missing = self.agents.keys().cloned().collect::<HashSet<_>>();
        for agent in agents {
            missing.remove(&agent.id);
            self.publish(agent);
        }
        for agent_id in missing {
            self.agents.remove(&agent_id);
            self.delta(DeltaOperation::Remove { agent_id });
        }
    }

    fn snapshot(&self) -> AgentStateEvent {
        AgentStateEvent::Snapshot {
            version: PROTOCOL_VERSION,
            mode: self.mode.clone(),
            source_status: self.source_status.clone(),
            source_diagnostic: self.source_diagnostic.clone(),
            agents: self.agents.values().cloned().collect(),
            workspaces: self.workspaces.clone(),
        }
    }

    fn send_snapshot(&mut self) {
        self.pending.clear();
        let _ = self.changes.send(self.snapshot());
    }

    fn delta(&self, operation: DeltaOperation) {
        let _ = self.changes.send(AgentStateEvent::Delta {
            version: PROTOCOL_VERSION,
            mode: self.mode.clone(),
            operation,
        });
    }

    fn publish(&mut self, agent: AgentRecord) {
        let pending = self.pending.remove(&agent.id);
        if agent.state == AgentState::Ended {
            if self.agents.remove(&agent.id).is_none() {
                return;
            }
        } else {
            if !pending && self.agents.get(&agent.id) == Some(&agent) {
                return;
            }
            self.agents.insert(agent.id.clone(), agent.clone());
        }
        self.delta(DeltaOperation::upsert(agent));
    }

    fn update_live(&mut self, agents: Vec<AgentRecord>) {
        let mut changed = Vec::new();
        for agent in agents {
            if let Some(prior) = self.agents.get_mut(&agent.id) {
                if *prior == agent {
                    continue;
                }
                // Only counters and progress may wait. Any remaining difference,
                // including a new field on the record, reaches both views now.
                prior.progress = agent.progress;
                prior.session.clone_from(&agent.session);
                if *prior == agent {
                    self.pending.insert(agent.id);
                    continue;
                }
            }
            changed.push(agent.id.clone());
            self.agents.insert(agent.id.clone(), agent);
        }
        self.announce(changed.iter());
    }

    fn end_live(&mut self, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let stamp = now();
        // Mark departures on the previous roster. Even a complete replacement
        // fits the same frame budgets as the two validated Herdr snapshots.
        for id in ids {
            if let Some(agent) = self.agents.get_mut(id) {
                agent.state = AgentState::Ended;
                agent.state_entered_at.clone_from(&stamp);
                agent.pane_id = None;
                agent.progress = None;
            }
        }
        self.announce(ids.iter());
        for id in ids {
            self.agents.remove(id);
        }
    }

    fn announce<'a>(&mut self, ids: impl ExactSizeIterator<Item = &'a String>) {
        // One poll can retire a roster and introduce its replacement.
        // Keep each half within the buffer and publish broad changes together.
        let count = ids.len();
        if count >= CHANGE_CAPACITY / 2 || (count > 1 && count * 2 >= self.agents.len()) {
            self.send_snapshot();
            return;
        }
        for id in ids {
            self.pending.remove(id);
            if let Some(agent) = self.agents.get(id) {
                self.delta(DeltaOperation::upsert(agent.clone()));
            }
        }
    }

    fn flush_metrics(&mut self) {
        let ids = std::mem::take(&mut self.pending);
        self.announce(ids.iter());
    }
}

impl Feed {
    fn new(mode: AppMode, agents: Vec<AgentRecord>, shutdown: CancellationToken) -> Self {
        let inner = Arc::new(RwLock::new(FeedState {
            source_status: match mode {
                AppMode::Live => SourceStatus::Connected,
                AppMode::Demo => SourceStatus::UnavailableSocket,
            },
            source_diagnostic: None,
            mode,
            agents: agents.into_iter().map(|a| (a.id.clone(), a)).collect(),
            workspaces: None,
            pending: HashSet::new(),
            changes: broadcast::channel(CHANGE_CAPACITY).0,
        }));
        tokio::spawn(run_coalescer(Arc::downgrade(&inner), shutdown));
        Self { inner }
    }

    pub async fn start(
        path: PathBuf,
        probe_timeout: Duration,
        shutdown: CancellationToken,
    ) -> Self {
        let feed = Self::new(AppMode::Demo, vec![], shutdown.clone());
        // Let HTTP and terminal input start immediately, but keep the first
        // snapshot private until the bounded probe has a real result.
        let first = feed.inner.clone().write_owned().await;
        tokio::spawn(run_startup_recovery(
            feed.clone(),
            first,
            path,
            probe_timeout,
            shutdown,
        ));
        feed
    }

    pub async fn fixed(mode: AppMode, agents: Vec<AgentRecord>) -> Self {
        Self::new(mode, agents, CancellationToken::new())
    }

    pub async fn snapshot(&self) -> AgentStateEvent {
        self.inner.read().await.snapshot()
    }

    /// The cursor and snapshot share a read lock: no queued event predates it.
    pub async fn subscribe_snapshot(
        &self,
    ) -> (broadcast::Receiver<AgentStateEvent>, AgentStateEvent) {
        let state = self.inner.read().await;
        (state.changes.subscribe(), state.snapshot())
    }

    pub async fn publish(&self, agent: AgentRecord) {
        self.inner.write().await.publish(agent);
    }

    pub(crate) async fn apply_live(&self, snapshot: NormalizedSnapshot) {
        self.inner.write().await.apply_live(snapshot);
    }
}

const RETRY_INITIAL: Duration = Duration::from_millis(250);
const RETRY_MAX: Duration = Duration::from_secs(4);

fn parse_demo_start_step(value: Option<&str>) -> u64 {
    value
        .and_then(|value| value.parse().ok())
        .unwrap_or(0)
        .min(86_400)
}

async fn run_startup_recovery(
    feed: Feed,
    first: OwnedRwLockWriteGuard<FeedState>,
    path: PathBuf,
    probe_timeout: Duration,
    shutdown: CancellationToken,
) {
    let mut first = Some(first);
    let mut step =
        parse_demo_start_step(std::env::var("HERDR_MISE_DEMO_START_STEP").ok().as_deref());
    let started_at = UtcDateTime::now() - SignedDuration::seconds(step as i64);
    let mut normalizer = Normalizer::default();
    let mut backoff = RETRY_INITIAL;
    let mut demo_tick = tokio::time::interval(Duration::from_secs(1));
    demo_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    demo_tick.tick().await;
    loop {
        let attempt = adapter::fetch_snapshot(&path, probe_timeout);
        let result = tokio::select! {
            _ = shutdown.cancelled() => return,
            result = attempt => result.and_then(|raw| normalizer.normalize_snapshot_value(raw, &now())),
        };
        {
            let mut state = match first.take() {
                Some(initial) => initial,
                None => feed.inner.clone().write_owned().await,
            };
            match result {
                Ok(snapshot) => {
                    state.apply_live(snapshot);
                    break;
                }
                Err(error) => {
                    if state.workspaces.is_none() {
                        state.replace_demo(demo::agents(step, started_at));
                        step += 1;
                    }
                    state.set_source_error(&error, AppMode::Demo);
                }
            }
        }
        let delay = tokio::time::sleep(backoff);
        tokio::pin!(delay);
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = &mut delay => break,
                _ = demo_tick.tick() => {
                    feed.inner.write().await.replace_demo(demo::agents(step, started_at));
                    step += 1;
                }
            }
        }
        backoff = std::cmp::min(backoff.saturating_mul(2), RETRY_MAX);
    }
    run_live(feed, path, normalizer, shutdown).await;
}

async fn run_coalescer(inner: std::sync::Weak<RwLock<FeedState>>, shutdown: CancellationToken) {
    // 12 active cooks need a slower cadence than the 4 Hz limit to stay below 5 KB/s.
    let mut interval = tokio::time::interval(Duration::from_millis(1_250));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    interval.tick().await;
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = interval.tick() => {},
        }
        let Some(inner) = inner.upgrade() else { return };
        inner.write().await.flush_metrics();
    }
}

async fn run_live(
    feed: Feed,
    path: PathBuf,
    mut normalizer: Normalizer,
    shutdown: CancellationToken,
) {
    let wake = Arc::new(Notify::new());
    tokio::spawn(watch_events(path.clone(), wake.clone(), shutdown.clone()));
    let mut interval = tokio::time::interval(Duration::from_secs(1));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    interval.tick().await;
    let mut failures = 0_u8;
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = interval.tick() => {},
            _ = wake.notified() => {},
        }
        let result = tokio::select! {
            _ = shutdown.cancelled() => return,
            result = adapter::fetch_snapshot(&path, Duration::from_secs(2)) => {
                result.and_then(|raw| normalizer.normalize_snapshot_value(raw, &now()))
            }
        };
        match result {
            Ok(snapshot) => {
                failures = 0;
                feed.apply_live(snapshot).await;
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                if failures >= 3 {
                    feed.inner
                        .write()
                        .await
                        .set_source_error(&error, AppMode::Live);
                }
            }
        }
    }
}

async fn watch_events(path: PathBuf, wake: Arc<Notify>, shutdown: CancellationToken) {
    loop {
        let subscription = tokio::select! {
            _ = shutdown.cancelled() => return,
            result = adapter::subscribe_events(&path, Duration::from_secs(2)) => result,
        };
        if let Ok(mut events) = subscription {
            // Events are hints. Only a fresh snapshot can change the roster.
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    event = events.next() => match event {
                        Ok(()) => wake.notify_one(),
                        Err(_) => break,
                    }
                }
            }
        }
        tokio::select! {
            _ = shutdown.cancelled() => return,
            _ = tokio::time::sleep(Duration::from_millis(500)) => {},
        }
    }
}

fn now() -> String {
    format_timestamp(UtcDateTime::now())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn update(agent: AgentRecord) -> NormalizedSnapshot {
        NormalizedSnapshot {
            agents: vec![agent],
            ..Default::default()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stale_progress_cannot_overwrite_an_update_or_cross_a_source_gap() {
        for disconnect in [false, true] {
            let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
            let (mut changes, _) = feed.subscribe_snapshot().await;
            feed.apply_live(update(record(0.2))).await;
            if disconnect {
                feed.inner
                    .write()
                    .await
                    .set_source_error(&adapter::AdapterError::Timeout, AppMode::Live);
            } else {
                let mut blocked = record(0.3);
                blocked.state = AgentState::Blocked;
                feed.publish(blocked).await;
            }
            changes.try_recv().unwrap();
            tokio::time::sleep(Duration::from_millis(1_400)).await;
            assert!(
                changes.try_recv().is_err(),
                "stale progress after disconnect={disconnect}"
            );
        }
    }

    #[tokio::test]
    async fn knowledge_of_a_state_is_not_a_progress_update() {
        let mut agent = record(0.0);
        agent.state = AgentState::Idle;
        agent.state_known = Some(false);
        let feed = Feed::fixed(AppMode::Live, vec![agent.clone()]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        agent.state_known = Some(true);
        feed.apply_live(update(agent)).await;
        assert!(
            changes.try_recv().is_ok(),
            "known state must arrive immediately"
        );
    }

    #[tokio::test]
    async fn observed_blocked_transitions_bypass_metric_coalescing() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let mut blocked = record(0.2);
        blocked.state = crate::protocol::AgentState::Blocked;
        feed.apply_live(update(blocked.clone())).await;
        assert!(
            matches!(changes.try_recv().unwrap(), AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent }, .. } if agent.state == crate::protocol::AgentState::Blocked)
        );
        feed.apply_live(update(record(0.3))).await;
        assert!(
            matches!(changes.try_recv().unwrap(), AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent }, .. } if agent.state == crate::protocol::AgentState::Working)
        );
    }
    #[tokio::test]
    async fn workspace_scope_catalog_changes_publish_one_full_snapshot() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let first = vec![WorkspaceRecord {
            id: "ws-1".into(),
            label: "one".into(),
        }];
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        feed.apply_live(NormalizedSnapshot {
            agents: vec![],
            ended_ids: vec!["a".into()],
            workspaces: first.clone(),
        })
        .await;
        table.apply(changes.recv().await.unwrap());
        assert!(
            matches!(changes.recv().await.unwrap(), AgentStateEvent::Snapshot { agents, workspaces: Some(ref value), .. } if agents.is_empty() && value == &first)
        );
        assert!(
            matches!(table.board(), [entry] if entry.id == "a" && entry.final_state == Some(AgentState::Working))
        );
        assert!(changes.try_recv().is_err());

        let renamed = vec![WorkspaceRecord {
            id: "ws-1".into(),
            label: "renamed".into(),
        }];
        feed.apply_live(NormalizedSnapshot {
            agents: vec![record(0.2)],
            ended_ids: vec![],
            workspaces: renamed.clone(),
        })
        .await;
        assert!(
            matches!(changes.recv().await.unwrap(), AgentStateEvent::Snapshot { workspaces: Some(ref value), .. } if value == &renamed)
        );

        let mut blocked = record(0.3);
        blocked.state = AgentState::Blocked;
        feed.apply_live(NormalizedSnapshot {
            agents: vec![blocked],
            ended_ids: vec![],
            workspaces: renamed,
        })
        .await;
        assert!(matches!(
            changes.recv().await.unwrap(),
            AgentStateEvent::Delta { .. }
        ));
    }
    #[tokio::test]
    async fn workspace_identity_changes_bypass_metric_coalescing() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let mut moved = record(0.2);
        moved.workspace_id = Some("workspace-b".into());
        feed.apply_live(update(moved)).await;
        assert!(matches!(
            changes.try_recv().unwrap(),
            AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent }, .. }
                if agent.workspace_id.as_deref() == Some("workspace-b")
        ));
    }
    #[tokio::test]
    async fn workspace_scope_demo_replacement_updates_one_projection() {
        let feed = Feed::fixed(AppMode::Demo, vec![record(0.0)]).await;
        let mut replacement = record(0.4);
        replacement.id = "replacement".into();
        replacement.workspace_id = Some("workspace-b".into());
        replacement.workspace = "Workspace B".into();

        feed.inner
            .write()
            .await
            .replace_demo(vec![replacement.clone()]);

        assert!(matches!(
            feed.snapshot().await,
            AgentStateEvent::Snapshot { agents, workspaces: Some(workspaces), .. }
                if agents == vec![replacement]
                    && workspaces == vec![WorkspaceRecord {
                        id: "workspace-b".into(),
                        label: "Workspace B".into(),
                    }]
        ));
    }
    #[tokio::test]
    async fn observed_timestamp_refresh_bypasses_metric_coalescing() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        feed.apply_live(update(record(0.2))).await;
        assert!(changes.try_recv().is_err());

        let mut reentered = record(0.3);
        reentered.state_entered_at = "2026-07-31T00:00:01Z".into();
        feed.apply_live(update(reentered)).await;
        assert!(matches!(
            changes.try_recv().unwrap(),
            AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent }, .. }
                if agent.state_entered_at == "2026-07-31T00:00:01Z"
        ));
        assert!(!feed.inner.read().await.pending.contains("a"));
    }
    #[tokio::test]
    async fn only_session_and_progress_may_wait() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let mut agent = record(0.1);
        agent.session.runtime_ms = 2000;
        feed.apply_live(update(agent.clone())).await;
        assert!(changes.is_empty());
        for change in [
            |a: &mut AgentRecord| a.agent_kind = Some("codex".into()),
            |a: &mut AgentRecord| a.pane_id = Some("p-2".into()),
            |a: &mut AgentRecord| a.accent_index = 2,
            |a: &mut AgentRecord| a.model = "another".into(),
        ] {
            change(&mut agent);
            feed.apply_live(update(agent.clone())).await;
            assert!(matches!(
                changes.try_recv().unwrap(),
                AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent: actual }, .. }
                    if *actual == agent
            ));
        }
    }
    #[tokio::test]
    async fn cross_workspace_move_preserves_continuity() {
        let mut normalizer = Normalizer::default();
        let before = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
                ))
                .unwrap(),
                "2026-08-13T12:00:00Z",
            )
            .unwrap();
        let initial = before.agents[0].clone();
        let moved = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../tests/fixtures/snapshot-herdr-0.8.2-p20-moved.json"
                ))
                .unwrap(),
                "2026-08-13T12:00:01Z",
            )
            .unwrap();
        assert!(moved.ended_ids.is_empty());
        let moved_agent = moved.agents[0].clone();
        assert_eq!(moved_agent.id, initial.id);
        assert_eq!(moved_agent.state_entered_at, initial.state_entered_at);
        assert_eq!(moved_agent.accent_index, initial.accent_index);
        assert!(moved_agent.session.runtime_ms > initial.session.runtime_ms);

        let feed = Feed::fixed(AppMode::Live, vec![initial]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        let mut selected = Some("fictional-terminal-20".into());
        feed.apply_live(NormalizedSnapshot {
            agents: moved.agents.clone(),
            ended_ids: moved.ended_ids.clone(),
            workspaces: vec![],
        })
        .await;
        let event = changes.try_recv().expect("move must bypass coalescing");
        assert!(matches!(
            &event,
            AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent }, .. }
                if agent.state != AgentState::Ended
                    && agent.pane_id.as_deref() == Some("fictional-pane-20-moved")
        ));
        table.apply(event);
        let current = table.agents().next().unwrap();
        assert_eq!(current.id, "fictional-terminal-20");
        assert_eq!(current.workspace, "Example Pantry");
        retain_selection(&mut selected, &table, &Scope::default());
        assert_eq!(selected.as_deref(), Some("fictional-terminal-20"));
        assert!(table.board().is_empty());
        let kitchen =
            crate::tui::scene::tests::render_selected(&table, 80, 24, 0, selected.as_deref());
        let kitchen_text = crate::tui::scene::tests::text(&kitchen);
        assert!(kitchen_text.contains("WORKSPACE"));
        assert!(kitchen_text.contains("Exam…ntry"), "{kitchen_text}");
        let wide_kitchen =
            crate::tui::scene::tests::render_selected(&table, 120, 42, 0, selected.as_deref());
        assert!(crate::tui::scene::tests::text(&wide_kitchen).contains("Example Pantry"));
        // The coalesced move is a delta; the subsequent catalog snapshot makes
        // the destination scope available without changing terminal identity.
        feed.apply_live(moved).await;
        table.apply(changes.try_recv().expect("workspace catalog snapshot"));
        let render_scope = |width, height, scope: &Scope| {
            let mut terminal =
                ratatui::Terminal::new(ratatui::backend::TestBackend::new(width, height)).unwrap();
            let mut hits = Vec::new();
            terminal
                .draw(|frame| {
                    hits = crate::tui::scene::tests::draw_scoped_fixture(
                        frame,
                        &table,
                        selected.as_deref(),
                        scope,
                        time::macros::utc_datetime!(2026-08-13 12:00:01),
                    )
                })
                .unwrap();
            let buffer = terminal.backend().buffer();
            let rows = hits
                .iter()
                .filter(|hit| hit.table_row)
                .map(|hit| {
                    (0..width)
                        .map(|x| buffer[(x, hit.area.y)].symbol())
                        .collect::<String>()
                })
                .collect::<Vec<_>>();
            (crate::tui::scene::tests::text(buffer), rows)
        };
        let destination = Scope {
            id: Some("fictional-pantry".into()),
            label: Some("Example Pantry".into()),
        };
        for (width, height, workspace) in [(80, 24, "Exam…ntry"), (120, 42, "Example Pantry")] {
            let (_, all_rows) = render_scope(width, height, &Scope::default());
            let (_, scoped_rows) = render_scope(width, height, &destination);
            assert_eq!(all_rows.len(), 1);
            assert_eq!(scoped_rows.len(), 1);
            assert!(
                all_rows[0].contains(workspace),
                "{width}x{height}: {all_rows:?}"
            );
            assert!(
                scoped_rows[0].contains(workspace),
                "{width}x{height}: {scoped_rows:?}"
            );
        }
        assert!(render_scope(120, 42, &destination)
            .0
            .contains("Workspace: Example Pantry"));
        let source = Scope {
            id: Some("fictional-kitchen".into()),
            label: Some("Example Kitchen".into()),
        };
        let (source_text, source_rows) = render_scope(120, 42, &source);
        assert!(source_rows.is_empty());
        assert!(!source_text.contains("example-cook"), "{source_text}");
        assert!(!source_text.contains("Example Pantry"), "{source_text}");
        let freezer = crate::tui::scene::tests::render_freezer(&table, 80, 24);
        assert!(crate::tui::scene::tests::text(&freezer).contains("FREEZER EMPTY"));
        assert!(changes.try_recv().is_err());
    }
    #[tokio::test]
    async fn resnapshot_cursor_cannot_replay_old_queued_states() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut cursor, _) = feed.subscribe_snapshot().await;
        for index in 1..300 {
            feed.publish(record(index as f64 / 300.0)).await;
        }
        assert!(matches!(
            cursor.recv().await,
            Err(broadcast::error::RecvError::Lagged(_))
        ));
        let (mut cursor, snapshot) = feed.subscribe_snapshot().await;
        assert_eq!(snapshot, feed.snapshot().await);
        assert!(matches!(
            cursor.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        feed.publish(record(1.0)).await;
        assert!(
            matches!(cursor.recv().await.unwrap(), AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent }, .. } if agent.progress == Some(1.0))
        );
    }

    #[tokio::test]
    async fn fixed_feed_coalescer_does_not_own_the_feed_forever() {
        let feed = Feed::fixed(AppMode::Live, vec![]).await;
        let weak = Arc::downgrade(&feed.inner);
        drop(feed);
        assert!(weak.upgrade().is_none());
    }
    use crate::{
        protocol::{AgentState, SessionStats},
        tui::{retain_selection, state::AgentTable, Scope},
    };
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::UnixListener,
    };

    #[test]
    fn demo_start_step_is_bounded_and_defaults_to_zero() {
        assert_eq!(parse_demo_start_step(None), 0);
        assert_eq!(parse_demo_start_step(Some("290")), 290);
        assert_eq!(parse_demo_start_step(Some("invalid")), 0);
        assert_eq!(parse_demo_start_step(Some("999999")), 86_400);
    }

    fn record(progress: f64) -> AgentRecord {
        AgentRecord {
            state_known: None,
            id: "a".into(),
            pane_id: None,
            agent_kind: None,
            name: "A".into(),
            state: AgentState::Working,
            progress: Some(progress),
            state_entered_at: "2026-07-31T00:00:00Z".into(),
            accent_index: 0,
            model: "".into(),
            workspace: "".into(),
            workspace_id: Some("workspace-a".into()),
            session: SessionStats {
                tickets_available: None,
                runtime_ms: 0,
                tickets: 0,
            },
        }
    }

    fn serve_snapshots(listener: UnixListener) -> tokio::task::JoinHandle<()> {
        serve_snapshot_response(
            listener,
            include_bytes!("../tests/fixtures/snapshot-working.json"),
        )
    }

    fn serve_snapshot_response(
        listener: UnixListener,
        response: &'static [u8],
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut stream = BufReader::new(stream);
                    let mut request = String::new();
                    stream.read_line(&mut request).await.unwrap();
                    stream.get_mut().write_all(response).await.unwrap();
                    stream.get_mut().write_all(b"\n").await.unwrap();
                });
            }
        })
    }

    async fn wait_for_source_status(feed: &Feed, expected: SourceStatus) {
        loop {
            if matches!(
                feed.snapshot().await,
                AgentStateEvent::Snapshot { source_status, .. } if source_status == expected
            ) {
                return;
            }
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn unsupported_snapshot_exposes_safe_actionable_diagnostic() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("unsupported.sock");
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                panic!("required socket integration unavailable: {error}")
            }
            Err(error) => panic!("bind stub socket: {error}"),
        };
        const UNSUPPORTED: &[u8] = br#"{"version":"9.9.9","protocol":23,"workspaces":[],"tabs":[],"panes":[],"layouts":[],"agents":[]}"#;
        let server = serve_snapshot_response(listener, UNSUPPORTED);
        let shutdown = CancellationToken::new();
        let feed = Feed::start(path, Duration::from_secs(1), shutdown.clone()).await;
        match feed.snapshot().await {
            AgentStateEvent::Snapshot {
                source_status: SourceStatus::UnsupportedProtocol,
                source_diagnostic: Some(diagnostic),
                ..
            } => {
                assert_eq!(diagnostic.observed_protocol, 23);
                assert_eq!(diagnostic.supported_protocols, vec![17, 19, 20, 21, 22]);
                assert!(diagnostic.next_action.contains("retry"));
            }
            event => panic!("missing unsupported diagnostic: {event:?}"),
        }
        shutdown.cancel();
        server.abort();
    }

    #[tokio::test]
    async fn protocol_21_and_22_snapshots_recover_after_unsupported_protocol() {
        const UNSUPPORTED: &[u8] = br#"{"version":"future","protocol":99,"changed_shape":true}"#;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("preview-canary-feed.sock");
        let listener = UnixListener::bind(&path)
            .unwrap_or_else(|error| panic!("required socket integration unavailable: {error}"));
        let response_index = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let server_index = Arc::clone(&response_index);
        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let response_index = Arc::clone(&server_index);
                tokio::spawn(async move {
                    let mut stream = BufReader::new(stream);
                    let mut request = String::new();
                    stream.read_line(&mut request).await.unwrap();
                    let request: serde_json::Value = serde_json::from_str(&request).unwrap();
                    if request["method"] == "events.subscribe" {
                        stream.get_mut().write_all(b"{\"id\":\"herdr-mise-events\",\"result\":{\"type\":\"subscription_started\"}}\n").await.unwrap();
                        std::future::pending::<()>().await;
                    }
                    let response: &'static [u8] =
                        match response_index.load(std::sync::atomic::Ordering::SeqCst) {
                            0 => UNSUPPORTED,
                            1 => include_bytes!("../tests/fixtures/snapshot-herdr-0.8.2-p21.json"),
                            _ => include_bytes!("../tests/fixtures/snapshot-herdr-0.9.0-p22.json"),
                        };
                    let value: serde_json::Value = serde_json::from_slice(response).unwrap();
                    stream
                        .get_mut()
                        .write_all(serde_json::to_string(&value).unwrap().as_bytes())
                        .await
                        .unwrap();
                    stream.get_mut().write_all(b"\n").await.unwrap();
                });
            }
        });
        let shutdown = CancellationToken::new();
        let feed = Feed::start(path, Duration::from_millis(50), shutdown.clone()).await;
        wait_for_source_status(&feed, SourceStatus::UnsupportedProtocol).await;
        assert!(matches!(
            feed.snapshot().await,
            AgentStateEvent::Snapshot {
                source_diagnostic: Some(SourceDiagnostic {
                    observed_protocol: 99,
                    ..
                }),
                ..
            }
        ));
        response_index.store(1, std::sync::atomic::Ordering::SeqCst);
        loop {
            if matches!(feed.snapshot().await, AgentStateEvent::Snapshot { source_status: SourceStatus::Connected, ref agents, .. } if agents.first().is_some_and(|agent| agent.id == "fictional-terminal-current" && agent.state == AgentState::Working))
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        response_index.store(2, std::sync::atomic::Ordering::SeqCst);
        loop {
            if matches!(feed.snapshot().await, AgentStateEvent::Snapshot { source_status: SourceStatus::Connected, ref agents, .. } if agents.first().is_some_and(|agent| agent.id == "fictional-terminal-current" && agent.state == AgentState::Blocked))
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(matches!(
            feed.snapshot().await,
            AgentStateEvent::Snapshot {
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                source_diagnostic: None,
                agents,
                ..
            } if agents.first().is_some_and(|agent|
                agent.id == "fictional-terminal-current"
                    && agent.pane_id.as_deref() == Some("fictional-pane-22")
                    && agent.workspace_id.as_deref() == Some("fictional-workspace-22")
            )
        ));
        shutdown.cancel();
        server.abort();
    }

    #[tokio::test]
    async fn authoritative_disappearance_is_broadcast_once_then_evicted() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        feed.apply_live(NormalizedSnapshot {
            ended_ids: vec!["a".into()],
            ..Default::default()
        })
        .await;
        assert!(
            matches!(changes.try_recv().unwrap(),AgentStateEvent::Delta { operation: DeltaOperation::Upsert { agent }, .. } if agent.state==AgentState::Ended)
        );
        for _reconnect in 0..3 {
            assert!(
                matches!(feed.snapshot().await,AgentStateEvent::Snapshot{agents,..} if agents.is_empty())
            );
        }
        feed.apply_live(NormalizedSnapshot {
            ended_ids: vec!["a".into()],
            ..Default::default()
        })
        .await;
        assert!(changes.try_recv().is_err(), "ended must not repeat");
        assert!(
            matches!(feed.snapshot().await,AgentStateEvent::Snapshot{agents,..} if agents.is_empty())
        );
    }

    #[tokio::test]
    async fn freezer_board_membership_from_disappearance_snapshots() {
        let mut normalizer = Normalizer::default();
        let first = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!("../tests/fixtures/snapshot-working.json"))
                    .unwrap(),
                "2026-08-13T12:00:00Z",
            )
            .unwrap();
        let second = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../tests/fixtures/snapshot-protocol-19-empty-agents.json"
                ))
                .unwrap(),
                "2026-08-13T12:01:00Z",
            )
            .unwrap();
        assert_eq!(second.ended_ids, ["t-1"]);

        let feed = Feed::fixed(AppMode::Live, vec![]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let mut table = AgentTable::default();
        feed.apply_live(first).await;
        table.apply(changes.recv().await.unwrap());
        feed.apply_live(second).await;
        table.apply(changes.recv().await.unwrap());
        assert_eq!(
            table
                .board()
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            ["t-1"]
        );
        assert!(table.agents().all(|agent| agent.id != "t-1"));
        let freezer = crate::tui::scene::tests::render_freezer(&table, 80, 24);
        let freezer_text = crate::tui::scene::tests::text(&freezer);
        assert!(freezer_text.contains("WALK-IN FREEZER"));
        assert!(freezer_text.contains("CODEX"));
    }

    #[tokio::test]
    async fn reconnect_snapshot_ends_ids_before_live_replace() {
        let mut normalizer = Normalizer::default();
        let first = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!("../tests/fixtures/snapshot-working.json"))
                    .unwrap(),
                "2026-08-13T12:00:00Z",
            )
            .unwrap();
        let second = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../tests/fixtures/snapshot-protocol-19-empty-agents.json"
                ))
                .unwrap(),
                "2026-08-13T12:01:00Z",
            )
            .unwrap();
        let feed = Feed::fixed(AppMode::Live, vec![]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let mut table = AgentTable::default();
        feed.apply_live(first).await;
        table.apply(changes.recv().await.unwrap());
        feed.inner
            .write()
            .await
            .set_source_error(&adapter::AdapterError::Timeout, AppMode::Live);
        table.apply(changes.recv().await.unwrap());
        feed.apply_live(second).await;
        table.apply(changes.recv().await.unwrap());
        table.apply(changes.recv().await.unwrap());
        assert!(table.agents().all(|agent| agent.id != "t-1"));
        assert_eq!(
            table
                .board()
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            ["t-1"]
        );
    }

    #[tokio::test]
    async fn demo_history_does_not_survive_live_recovery() {
        let mut normalizer = Normalizer::default();
        let live = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!("../tests/fixtures/snapshot-working.json"))
                    .unwrap(),
                "2026-08-13T12:00:00Z",
            )
            .unwrap();
        let demo_agent = live.agents[0].clone();
        let feed = Feed::fixed(AppMode::Demo, vec![demo_agent.clone()]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);

        let mut ended = demo_agent;
        ended.state = AgentState::Ended;
        feed.inner.write().await.replace_demo(vec![ended]);
        table.apply(changes.recv().await.unwrap());
        assert_eq!(table.board()[0].id, "t-1");

        feed.apply_live(NormalizedSnapshot {
            agents: live.agents.clone(),
            workspaces: live.workspaces.clone(),
            ..Default::default()
        })
        .await;
        table.apply(changes.recv().await.unwrap());
        assert!(table.board().is_empty());
        assert_eq!(table.agents().next().unwrap().id, "t-1");

        feed.apply_live(NormalizedSnapshot {
            ended_ids: vec!["t-1".into()],
            ..Default::default()
        })
        .await;
        table.apply(changes.recv().await.unwrap());
        assert_eq!(table.board()[0].id, "t-1");
        feed.inner
            .write()
            .await
            .set_source_error(&adapter::AdapterError::Timeout, AppMode::Live);
        table.apply(changes.recv().await.unwrap());
        feed.apply_live(live).await;
        table.apply(changes.recv().await.unwrap());
        assert_eq!(table.board()[0].id, "t-1");
    }

    #[tokio::test(start_paused = true)]
    async fn fifty_hz_updates_reach_every_cook_within_the_wire_budget() {
        let sample = Normalizer::default()
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
                ))
                .unwrap(),
                "2026-08-13T12:00:00Z",
            )
            .unwrap();
        let heartbeat = websocket_frame_bytes(&AgentStateEvent::Heartbeat {
            version: PROTOCOL_VERSION,
        });
        for count in [1, 12] {
            let roster = |tick: u64| NormalizedSnapshot {
                agents: (0..count)
                    .map(|i| {
                        let mut agent = sample.agents[0].clone();
                        agent.id = format!("{}-{i:02}", agent.id);
                        agent.pane_id = Some(format!("pane-{i}"));
                        agent.progress = Some(tick as f64 / 500.0);
                        agent.session.runtime_ms = tick * 20;
                        agent
                    })
                    .collect(),
                workspaces: sample.workspaces.clone(),
                ..Default::default()
            };
            let feed = Feed::fixed(AppMode::Live, vec![]).await;
            feed.apply_live(roster(0)).await;
            let (mut changes, initial) = feed.subscribe_snapshot().await;
            let mut table = AgentTable::default();
            table.apply(initial);
            let mut bytes = 0;
            let start = tokio::time::Instant::now();
            // Ten seconds at 50 Hz. Consume the actual events, counting a
            // single heartbeat per second and excluding the initial roster.
            for tick in 1..=500 {
                feed.apply_live(roster(tick)).await;
                tokio::time::sleep_until(start + Duration::from_millis(tick * 20)).await;
                if tick % 50 == 0 {
                    // Let a flush due at the same instant run before sampling.
                    tokio::task::yield_now().await;
                    let frames = changes.len();
                    assert!(frames <= 4, "{frames} frames in one second");
                    for _ in 0..frames {
                        let event = changes.try_recv().unwrap();
                        bytes += websocket_frame_bytes(&event);
                        table.apply(event);
                    }
                }
            }
            assert!(
                table.agents().eq(&roster(500).agents),
                "stale {count}-cook roster"
            );
            let rate = bytes as f64 / 10.0 + heartbeat as f64;
            eprintln!("{count}-cook wire rate: {rate:.1} bytes/s");
            assert!(rate <= 5_000.0);
        }
    }

    fn websocket_frame_bytes(event: &AgentStateEvent) -> usize {
        let payload = serde_json::to_vec(event).unwrap().len();
        payload
            + if payload <= 125 {
                2
            } else if payload <= u16::MAX as usize {
                4
            } else {
                10
            }
    }

    #[tokio::test]
    async fn subscription_wakes_on_complete_frames_and_never_spins_on_eof() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("eof.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let wake = Arc::new(Notify::new());
        let shutdown = CancellationToken::new();
        let watcher = tokio::spawn(watch_events(path, wake.clone(), shutdown.clone()));
        let (stream, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
            .await
            .unwrap()
            .unwrap();
        let mut stream = BufReader::new(stream);
        stream.read_line(&mut String::new()).await.unwrap();
        stream
            .get_mut()
            .write_all(b"{\"result\":{\"type\":\"subscription_started\"}}\n")
            .await
            .unwrap();
        for bytes in [
            include_bytes!("../tests/fixtures/event-status-working.json").as_slice(),
            include_bytes!("../tests/fixtures/event-status-blocked.json").as_slice(),
            include_bytes!("../tests/fixtures/event-pane-exited.json").as_slice(),
        ] {
            let (first, last) = bytes.split_at(bytes.len() / 2);
            stream.get_mut().write_all(first).await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(25), wake.notified())
                    .await
                    .is_err(),
                "incomplete event woke a refresh"
            );
            stream.get_mut().write_all(last).await.unwrap();
            tokio::time::timeout(Duration::from_secs(1), wake.notified())
                .await
                .expect("complete frame must wake a fresh snapshot");
        }
        drop(stream);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), listener.accept())
                .await
                .is_err(),
            "immediate resubscription on EOF"
        );
        tokio::time::timeout(Duration::from_secs(2), listener.accept())
            .await
            .expect("must eventually retry")
            .unwrap();
        shutdown.cancel();
        tokio::time::timeout(Duration::from_millis(300), watcher)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_single_poll_cannot_overrun_a_healthy_subscriber() {
        let mut agents: Vec<_> = (0..4096)
            .map(|i| AgentRecord {
                id: format!("t-{i:04}"),
                ..record(0.0)
            })
            .collect();
        let feed = Feed::fixed(AppMode::Live, agents.clone()).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        for agent in &mut agents {
            agent.session.runtime_ms = 1_000;
        }
        for state in [AgentState::Working, AgentState::Blocked] {
            for agent in &mut agents {
                agent.state = state.clone();
            }
            feed.apply_live(NormalizedSnapshot {
                agents: agents.clone(),
                ..Default::default()
            })
            .await;
            if state == AgentState::Working {
                assert!(changes.is_empty());
                tokio::time::sleep(Duration::from_millis(1_400)).await;
            }
            assert_eq!(changes.try_recv().unwrap(), feed.snapshot().await);
            assert!(changes.is_empty());
        }

        // Even replacing all 4,096 cooks must preserve the explicit endings
        // for current subscribers and keep them out of new subscriptions.
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        let ended_ids = agents.iter().map(|agent| agent.id.clone()).collect();
        for agent in &mut agents {
            agent.id.push('x');
        }
        feed.apply_live(NormalizedSnapshot {
            agents,
            ended_ids,
            ..Default::default()
        })
        .await;
        let departures = changes.try_recv().unwrap();
        assert!(
            matches!(&departures, AgentStateEvent::Snapshot { agents, .. }
            if agents.len() == 4096 && agents.iter().all(|a| a.state == AgentState::Ended))
        );
        table.apply(departures);
        assert_eq!(table.board().len(), crate::tui::state::BOARD_CAP);
        assert!(table
            .board()
            .iter()
            .all(|entry| entry.final_state == Some(AgentState::Blocked)));
        let arrivals = changes.try_recv().unwrap();
        assert_eq!(arrivals, feed.snapshot().await);
        table.apply(arrivals);
        assert_eq!(table.agents().count(), 4096);
        assert!(table.agents().all(|agent| agent.id.ends_with('x')));
        assert!(changes.is_empty());
    }

    #[tokio::test]
    async fn production_live_updates_flow_through_coalescer() {
        let feed = Feed::fixed(AppMode::Live, vec![record(0.0)]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        feed.apply_live(update(record(0.9))).await;
        assert!(
            changes.try_recv().is_err(),
            "production update published directly"
        );
        assert!(
            matches!(feed.snapshot().await, AgentStateEvent::Snapshot { agents, .. }
            if agents[0].progress == Some(0.9)),
            "new subscribers should see the latest state"
        );
        tokio::time::timeout(Duration::from_millis(1_500), changes.recv())
            .await
            .expect("coalescer deadline")
            .expect("coalesced update");
    }

    #[tokio::test]
    async fn health_recovers_after_all_subscribers_dropped() {
        // Closing all websockets after source loss must not hide recovery from the next client.
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("feed.sock");
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                panic!("required socket integration unavailable: {error}")
            }
            Err(error) => panic!("bind stub socket: {error}"),
        };
        let server = serve_snapshots(listener);
        let shutdown = CancellationToken::new();
        let feed = Feed::start(path.clone(), Duration::from_secs(1), shutdown.clone()).await;
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if matches!(
                    feed.snapshot().await,
                    AgentStateEvent::Snapshot {
                        mode: AppMode::Live,
                        source_status: SourceStatus::Connected,
                        agents,
                        ..
                    } if agents.len() == 1
                ) {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("initial connected snapshot");
        let (mut changes, _) = feed.subscribe_snapshot().await;
        server.abort();
        std::fs::remove_file(&path).unwrap();
        tokio::time::timeout(Duration::from_secs(6), async {
            while !changes.recv().await.unwrap().disconnected() {}
        })
        .await
        .expect("source loss surfaced");
        drop(changes);

        let restored = serve_snapshots(UnixListener::bind(&path).unwrap());
        tokio::time::timeout(
            Duration::from_secs(4),
            wait_for_source_status(&feed, SourceStatus::Connected),
        )
        .await
        .expect("source must recover without listeners");
        let (_, snapshot) = feed.subscribe_snapshot().await;
        assert!(
            matches!(snapshot, AgentStateEvent::Snapshot { mode: AppMode::Live, source_status: SourceStatus::Connected, agents, .. } if agents.len() == 1)
        );
        shutdown.cancel();
        restored.abort();
    }

    #[tokio::test]
    async fn stub_socket_selects_live_mode() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("feed.sock");
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                panic!("required socket integration unavailable: {error}")
            }
            Err(error) => panic!("bind stub socket: {error}"),
        };
        let shutdown = CancellationToken::new();
        let feed = Feed::start(path.clone(), Duration::from_secs(1), shutdown.clone()).await;
        // An open socket has not yet replied. A new subscriber must not
        // see made-up cooks or a claim that the socket is unavailable.
        let first = feed.subscribe_snapshot();
        tokio::pin!(first);
        assert!(futures_util::poll!(&mut first).is_pending());
        let server = serve_snapshots(listener);
        let (mut changes, snapshot) = tokio::time::timeout(Duration::from_secs(2), first)
            .await
            .expect("startup snapshot");
        assert!(matches!(
            snapshot,
            AgentStateEvent::Snapshot {
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                agents,
                ..
            } if agents.len() == 1 && agents[0].id == "t-1"
        ));
        server.abort();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !changes.recv().await.unwrap().disconnected() {}
        })
        .await
        .expect("source loss surfaced");
        assert!(matches!(
            feed.snapshot().await,
            AgentStateEvent::Snapshot {
                mode: AppMode::Live,
                source_status: SourceStatus::UnavailableSocket | SourceStatus::Timeout,
                ..
            }
        ));
        std::fs::remove_file(&path).unwrap();
        const RESTORED: &[u8] = br#"{"result":{"snapshot":{"version":"0.7.5","protocol":17,"workspaces":[],"tabs":[],"panes":[],"layouts":[],"agents":[{"terminal_id":"t-restored","pane_id":"p-restored","agent_status":"idle"}]}}}"#;
        let restored = serve_snapshot_response(UnixListener::bind(&path).unwrap(), RESTORED);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !matches!(
                changes.recv().await.unwrap(),
                AgentStateEvent::Snapshot {
                    source_status: SourceStatus::Connected,
                    ..
                }
            ) {}
        })
        .await
        .expect("source reconnected");
        assert!(
            matches!(feed.snapshot().await,AgentStateEvent::Snapshot{mode:AppMode::Live,agents,..} if agents.len()==1 && agents[0].id == "t-restored")
        );
        shutdown.cancel();
        restored.abort();
    }

    #[tokio::test]
    async fn missing_source_then_live_source_replaces_demo_atomically() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("late.sock");
        let shutdown = CancellationToken::new();
        let feed = Feed::start(path.clone(), Duration::from_millis(100), shutdown.clone()).await;
        assert!(matches!(
            feed.snapshot().await,
            AgentStateEvent::Snapshot {
                mode: AppMode::Demo,
                source_status: SourceStatus::UnavailableSocket,
                agents,
                ..
            } if !agents.is_empty()
        ));
        let (mut changes, _) = feed.subscribe_snapshot().await;
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                panic!("required socket integration unavailable: {error}")
            }
            Err(error) => panic!("bind stub socket: {error}"),
        };
        let server = serve_snapshots(listener);
        let transition = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let AgentStateEvent::Snapshot {
                    mode: AppMode::Live,
                    source_status: SourceStatus::Connected,
                    agents,
                    ..
                } = changes.recv().await.unwrap()
                {
                    break agents;
                }
            }
        })
        .await
        .expect("same feed recovers without restart");
        assert_eq!(transition.len(), 1);
        assert_eq!(transition[0].id, "t-1");
        assert!(matches!(
            feed.snapshot().await,
            AgentStateEvent::Snapshot { mode: AppMode::Live, source_status: SourceStatus::Connected, agents, .. }
                if agents.len() == 1 && agents[0].id == "t-1"
        ));
        shutdown.cancel();
        server.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn startup_retry_uses_exponential_backoff_and_stops_on_shutdown() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("malformed.sock");
        let listener = match UnixListener::bind(&path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                panic!("required socket integration unavailable: {error}")
            }
            Err(error) => panic!("bind stub socket: {error}"),
        };
        let (attempt_tx, mut attempt_rx) = tokio::sync::mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            let mut attempt = 0;
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                // Consume the request before closing so unread bytes cannot reset the socket.
                let mut stream = BufReader::new(stream);
                let mut request = String::new();
                stream.read_line(&mut request).await.unwrap();
                attempt += 1;
                let response: &[u8] = if attempt % 2 == 0 {
                    b"{\"version\":\"0.7.5\",\"protocol\":999,\"workspaces\":[],\"tabs\":[],\"layouts\":[],\"agents\":[]}\n"
                } else {
                    b"not-json\n"
                };
                stream.get_mut().write_all(response).await.unwrap();
                attempt_tx.send(attempt).unwrap();
            }
        });
        let shutdown = CancellationToken::new();
        let feed = Feed::start(path, Duration::from_secs(2), shutdown.clone()).await;
        assert_eq!(attempt_rx.recv().await, Some(1));
        wait_for_source_status(&feed, SourceStatus::IncompatibleResponse).await;
        tokio::time::advance(Duration::from_millis(249)).await;
        assert!(matches!(
            attempt_rx.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(attempt_rx.recv().await, Some(2));
        wait_for_source_status(&feed, SourceStatus::UnsupportedProtocol).await;
        tokio::time::advance(Duration::from_millis(499)).await;
        assert!(matches!(
            attempt_rx.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(attempt_rx.recv().await, Some(3));
        wait_for_source_status(&feed, SourceStatus::IncompatibleResponse).await;
        for (delay, expected) in [
            (Duration::from_secs(1), 4),
            (Duration::from_secs(2), 5),
            (Duration::from_secs(4), 6),
            (Duration::from_secs(4), 7),
        ] {
            tokio::time::advance(delay).await;
            assert_eq!(attempt_rx.recv().await, Some(expected));
            let status = if expected % 2 == 0 {
                SourceStatus::UnsupportedProtocol
            } else {
                SourceStatus::IncompatibleResponse
            };
            wait_for_source_status(&feed, status).await;
        }
        shutdown.cancel();
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(30)).await;
        tokio::task::yield_now().await;
        assert!(matches!(
            attempt_rx.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
        server.abort();
    }
}
