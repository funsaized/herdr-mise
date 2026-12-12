pub mod canvas;
#[cfg(test)]
mod golden;
pub mod recap;
pub mod scene;
pub mod state;
pub mod theme;
pub mod view;

use std::{
    io::{self, stdout},
    panic,
    sync::OnceLock,
    time::Duration,
};

use crossterm::{
    event::{
        DisableMouseCapture, EnableMouseCapture, Event, EventStream, KeyCode, KeyEventKind,
        MouseButton, MouseEvent, MouseEventKind,
    },
    execute,
    terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen},
};
use futures_util::StreamExt;
use ratatui::{backend::CrosstermBackend, layout::Rect, Terminal};
use time::UtcDateTime;
use tokio::sync::broadcast::error::RecvError;
use tokio_util::sync::CancellationToken;

use crate::feed::Feed;
use state::AgentTable;

const SCENE_TICK_INTERVAL: Duration = Duration::from_millis(100);

fn unix_millis(timestamp: UtcDateTime) -> i64 {
    timestamp.unix_timestamp() * 1_000 + i64::from(timestamp.millisecond())
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum SceneView {
    #[default]
    Kitchen,
    Freezer,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Scope {
    pub(crate) id: Option<String>,
    pub(crate) label: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct HitRegion {
    pub(crate) area: Rect,
    pub(crate) agent_id: String,
    pub(crate) table_row: bool,
}

impl HitRegion {
    fn contains(&self, column: u16, row: u16) -> bool {
        column >= self.area.x
            && column < self.area.right()
            && row >= self.area.y
            && row < self.area.bottom()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct TerminalCapabilities {
    color_mode: canvas::ColorMode,
    scene_supported: bool,
    reduced_motion: bool,
}

fn terminal_capabilities(
    term: Option<&str>,
    colorterm: Option<&str>,
    no_color: bool,
    reduced_motion: bool,
) -> TerminalCapabilities {
    let color_mode = if colorterm.is_some_and(|value| {
        let value = value.to_ascii_lowercase();
        value.contains("truecolor") || value.contains("24bit")
    }) {
        canvas::ColorMode::Truecolor
    } else {
        canvas::ColorMode::Xterm256
    };
    TerminalCapabilities {
        color_mode,
        scene_supported: !no_color && !term.is_some_and(|value| value.eq_ignore_ascii_case("dumb")),
        reduced_motion,
    }
}

fn startup_terminal_capabilities() -> TerminalCapabilities {
    let term = std::env::var_os("TERM");
    let colorterm = std::env::var_os("COLORTERM");
    terminal_capabilities(
        term.as_deref().and_then(std::ffi::OsStr::to_str),
        colorterm.as_deref().and_then(std::ffi::OsStr::to_str),
        std::env::var_os("NO_COLOR").is_some(),
        std::env::var_os("HERDR_MISE_REDUCED_MOTION").is_some(),
    )
}

#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(test)]
static PANIC_RESTORE_INSTALL_COUNT: AtomicUsize = AtomicUsize::new(0);
static PANIC_RESTORE_HOOK: OnceLock<()> = OnceLock::new();

fn restore_terminal() {
    let _ = disable_raw_mode();
    let _ = execute!(stdout(), DisableMouseCapture, LeaveAlternateScreen);
}

pub fn install_panic_restore_hook() {
    PANIC_RESTORE_HOOK.get_or_init(|| {
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            restore_terminal();
            previous(info);
        }));
        #[cfg(test)]
        PANIC_RESTORE_INSTALL_COUNT.fetch_add(1, Ordering::SeqCst);
    });
}

pub(crate) fn retain_selection(
    selected_id: &mut Option<String>,
    table: &AgentTable,
    scope: &Scope,
) {
    if selected_id.as_ref().is_some_and(|id| {
        !table
            .scoped_agents(scope.id.as_deref())
            .any(|agent| &agent.id == id)
    }) {
        *selected_id = None;
    }
}

fn retain_board_selection(selected_id: &mut Option<String>, table: &AgentTable) {
    if selected_id
        .as_ref()
        .is_some_and(|id| table.board_entry(id).is_none())
    {
        *selected_id = None;
    }
}

fn reconcile_scope(scope: &mut Scope, table: &AgentTable) {
    match scope.id.as_deref() {
        None => scope.label = None,
        Some(id) => {
            if let Some(workspace) = table.workspace(id) {
                scope.label = Some(workspace.label.clone());
            }
            // An id missing from the catalog keeps its prior label and reads
            // as unavailable; a same-label new id is a distinct scope and never
            // revives this one.
        }
    }
}

fn cycle_scope(scope: &mut Scope, table: &AgentTable) {
    let catalog = table.workspaces();
    let current = catalog
        .iter()
        .position(|workspace| Some(&workspace.id) == scope.id.as_ref());
    if let Some(next) = catalog.get(current.map_or(0, |i| i + 1)) {
        scope.id = Some(next.id.clone());
        scope.label = Some(next.label.clone());
    } else {
        select_all(scope);
    }
}

fn cycle_recap_scope(scope: &mut Scope, table: &AgentTable) {
    let options = table.recap_workspaces();
    let index = (scope.id.is_some() || scope.label.is_some())
        .then(|| options.iter().position(|w| w.id == scope.id))
        .flatten();
    if let Some(next) = options.get(index.map_or(0, |i| i + 1)) {
        scope.id = next.id.clone();
        scope.label = Some(next.label.clone());
    } else {
        select_all(scope);
    }
}

fn select_all(scope: &mut Scope) {
    scope.id = None;
    scope.label = None;
}

pub(super) const KEY_HELP: &str = "? help";
pub(super) const KEY_INSPECT: &str = "Tab / Shift+Tab inspect";
pub(super) const KEY_SELECT: &str = "Tab / Shift+Tab select";
pub(super) const KEY_BLOCKED: &str = "b next blocked";
pub(super) const KEY_FREEZER: &str = "f freezer";
pub(super) const KEY_SCOPE: &str = "w scope";
pub(super) const KEY_ALL: &str = "a all";
pub(super) const KEY_ESC_CLOSE: &str = "Esc close";
pub(super) const KEY_QUIT: &str = "q quit";
pub(super) const KEY_QUIT_ESC: &str = "q / Esc quit";
pub(super) const KEY_KITCHEN: &str = "f kitchen";
pub(super) const KEY_ESC_KITCHEN: &str = "Esc kitchen";
pub(super) const HELP_LINES: [&str; 8] = [
    KEY_HELP,
    KEY_SELECT,
    KEY_BLOCKED,
    KEY_FREEZER,
    "w scope · R recap",
    KEY_ALL,
    "Esc close / leave / quit",
    KEY_QUIT,
];

fn cycle_selection<'a>(
    selected: &mut Option<String>,
    ids: impl DoubleEndedIterator<Item = &'a str>,
    backwards: bool,
) {
    fn next<'a>(current: Option<&str>, ids: impl Iterator<Item = &'a str>) -> Option<&'a str> {
        let mut ids = ids.peekable();
        let first = ids.peek().copied();
        ids.find(|id| Some(*id) == current)
            .and_then(|_| ids.next())
            .or(first)
    }
    let id = if backwards {
        next(selected.as_deref(), ids.rev())
    } else {
        next(selected.as_deref(), ids)
    };
    *selected = id.map(str::to_owned);
}

fn handle_mouse(
    event: MouseEvent,
    regions: &[HitRegion],
    selected_id: &mut Option<String>,
    overlay_open: bool,
) -> bool {
    if overlay_open || event.kind != MouseEventKind::Down(MouseButton::Left) {
        return false;
    }
    if let Some(region) = regions
        .iter()
        .find(|region| region.contains(event.column, event.row))
    {
        *selected_id = Some(region.agent_id.clone());
        return true;
    }
    false
}

fn scroll_help(code: KeyCode, offset: &mut u16) {
    *offset = match code {
        KeyCode::Up => offset.saturating_sub(1),
        KeyCode::Down => offset.saturating_add(1),
        KeyCode::PageUp => offset.saturating_sub(8),
        KeyCode::PageDown => offset.saturating_add(8),
        _ => *offset,
    };
}

struct TerminalGuard {
    board_len: usize,
}
impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        install_panic_restore_hook();
        enable_raw_mode()?;
        if let Err(error) = execute!(stdout(), EnterAlternateScreen, EnableMouseCapture) {
            restore_terminal();
            return Err(error);
        }
        Ok(Self { board_len: 0 })
    }
}
impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore_terminal();
        eprintln!("86 board length: {}", self.board_len);
    }
}

#[derive(Debug, Default, PartialEq)]
enum Overlay {
    #[default]
    None,
    Help(u16),
    Recap(Scope, usize),
}

#[derive(Debug, Default, PartialEq)]
struct Navigation {
    selected: Option<String>,
    freezer_selected: Option<String>,
    view: SceneView,
    scope: Scope,
    offset: usize,
    overlay: Overlay,
}

impl Navigation {
    fn selection(&self) -> Option<&str> {
        match self.view {
            SceneView::Kitchen => self.selected.as_deref(),
            SceneView::Freezer => self.freezer_selected.as_deref(),
        }
    }

    fn receive(&mut self, table: &mut AgentTable, event: crate::protocol::AgentStateEvent) {
        let mode = table.mode();
        table.apply(event);
        if table.mode() != mode {
            let help = self.help_scroll();
            *self = Self::default();
            if let Some(offset) = help {
                self.overlay = Overlay::Help(offset);
            }
            return;
        }
        reconcile_scope(&mut self.scope, table);
        retain_selection(&mut self.selected, table, &self.scope);
        retain_board_selection(&mut self.freezer_selected, table);
        if let Overlay::Recap(scope, offset) = &mut self.overlay {
            if scope.label.is_some() {
                match table
                    .recap_workspaces()
                    .into_iter()
                    .find(|w| w.id == scope.id)
                {
                    Some(workspace) => scope.label = Some(workspace.label),
                    None => {
                        select_all(scope);
                        *offset = 0;
                    }
                }
            }
        }
    }

    fn help_scroll(&self) -> Option<u16> {
        if let Overlay::Help(scroll) = self.overlay {
            Some(scroll)
        } else {
            None
        }
    }

    fn key(&mut self, key: KeyCode, table: &AgentTable, shutdown: &CancellationToken) -> bool {
        use KeyCode::{BackTab, Char, Down, Esc, PageDown, PageUp, Tab, Up};
        match (&mut self.overlay, key) {
            (_, Char('q')) => shutdown.cancel(),
            (Overlay::Help(_), Esc | Char('?')) | (Overlay::Recap(..), Esc | Char('r' | 'R')) => {
                self.overlay = Overlay::None
            }
            (Overlay::Help(scroll), key) => scroll_help(key, scroll),
            (Overlay::Recap(scope, offset), key) => match key {
                Char('w' | 'a') => {
                    if key == Char('w') {
                        cycle_recap_scope(scope, table);
                    } else {
                        select_all(scope);
                    }
                    *offset = 0;
                }
                Down | PageDown => *offset = offset.saturating_add(if key == Down { 1 } else { 8 }),
                Up | PageUp => *offset = offset.saturating_sub(if key == Up { 1 } else { 8 }),
                _ => {}
            },
            (Overlay::None, Char('?')) => self.overlay = Overlay::Help(0),
            (Overlay::None, Char('r' | 'R')) => {
                let mut scope = self.scope.clone();
                if scope.id.is_some()
                    && !table.recap().workspaces().iter().any(|w| w.id == scope.id)
                {
                    select_all(&mut scope);
                }
                self.overlay = Overlay::Recap(scope, 0);
            }
            (Overlay::None, Esc) => match self.view {
                SceneView::Freezer => {
                    if self.freezer_selected.take().is_none() {
                        self.view = SceneView::Kitchen;
                    }
                }
                SceneView::Kitchen => {
                    if self.selected.take().is_none() {
                        shutdown.cancel();
                    }
                }
            },
            (Overlay::None, Char('f')) => {
                self.view = match self.view {
                    SceneView::Kitchen => SceneView::Freezer,
                    SceneView::Freezer => SceneView::Kitchen,
                };
            }
            (Overlay::None, Char('w' | 'a')) => {
                if key == Char('w') {
                    cycle_scope(&mut self.scope, table);
                } else {
                    select_all(&mut self.scope);
                }
                retain_selection(&mut self.selected, table, &self.scope);
            }
            (Overlay::None, Char('b')) if !table.disconnected() => {
                let blocked = table.service_summary(self.scope.id.as_deref()).blocked;
                if !blocked.is_empty() {
                    if self.view == SceneView::Freezer {
                        self.view = SceneView::Kitchen;
                        self.selected = None;
                    }
                    cycle_selection(
                        &mut self.selected,
                        blocked.into_iter().map(|agent| agent.id.as_str()),
                        false,
                    );
                }
            }
            (Overlay::None, Tab | BackTab) => match self.view {
                SceneView::Kitchen => cycle_selection(
                    &mut self.selected,
                    table
                        .scoped_agents(self.scope.id.as_deref())
                        .map(|agent| agent.id.as_str()),
                    key == BackTab,
                ),
                SceneView::Freezer => cycle_selection(
                    &mut self.freezer_selected,
                    table
                        .board()
                        .iter()
                        .rev()
                        .map(|entry| entry.lifetime_id.as_str()),
                    key == BackTab,
                ),
            },
            (Overlay::None, _) => {}
        }
        shutdown.is_cancelled()
    }
}

pub async fn run(feed: Feed, shutdown: CancellationToken, warning: Option<&str>) -> io::Result<()> {
    let capabilities = startup_terminal_capabilities();
    let mut guard = TerminalGuard::enter()?;
    let mut terminal = Terminal::new(CrosstermBackend::new(stdout()))?;
    let mut events = EventStream::new();
    let (mut receiver, snapshot) = tokio::select! {
        ready = feed.subscribe_snapshot() => ready,
        _ = shutdown.cancelled() => return Ok(()),
        result = async {
            tokio::time::sleep(SCENE_TICK_INTERVAL).await;
            terminal.draw(|frame| {
                frame.render_widget("Connecting to Herdr…  q quit", frame.area());
            })?;
            while let Some(event) = events.next().await {
                if matches!(event?, Event::Key(key) if key.code == KeyCode::Char('q')) {
                    break;
                }
            }
            Ok(())
        } => return result,
    };
    let mut table = AgentTable::default();
    table.apply_at(snapshot, unix_millis(UtcDateTime::now()));
    guard.board_len = table.board().len();
    let mut interval = tokio::time::interval(SCENE_TICK_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tick = 0_u64;
    let mut navigation = Navigation::default();
    let mut hit_regions = Vec::new();
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = interval.tick() => tick = tick.wrapping_add(1),
            event = receiver.recv() => {
                let update = match event {
                    Ok(update) => update,
                    Err(RecvError::Lagged(_)) => {
                        table.gap_at(unix_millis(UtcDateTime::now()));
                        let (cursor, snapshot) = feed.subscribe_snapshot().await;
                        receiver = cursor;
                        snapshot
                    }
                    Err(RecvError::Closed) => break,
                };
                navigation.receive(&mut table, update);
                guard.board_len = table.board().len();
                // Keep every transition, but paint a burst together. Ticks and
                // input still repaint even if the feed stays busy.
                if !receiver.is_empty() { continue; }
            },
            event = events.next() => match event {
                Some(Ok(Event::Key(key))) if key.kind == KeyEventKind::Press => {
                    if navigation.key(key.code, &table, &shutdown) { break; }
                },
                Some(Ok(Event::Mouse(mouse))) if navigation.view == SceneView::Kitchen => {
                    if !handle_mouse(mouse, &hit_regions, &mut navigation.selected, navigation.overlay != Overlay::None) {continue;}
                }
                Some(Ok(Event::Resize(_, _))) => hit_regions.clear(),
                Some(Err(error)) => return Err(error),
                None => break,
                _ => continue,
            }
        }
        let now = UtcDateTime::now();
        terminal.draw(|frame| {
            if let Overlay::Recap(scope, offset) = &mut navigation.overlay {
                *offset = scene::draw_recap(frame, &table, scope, now, *offset);
                hit_regions.clear();
                return;
            }
            (navigation.offset, hit_regions) = scene::Screen {
                table: &table,
                navigation: &navigation,
                warning,
                capabilities,
                now,
                tick,
            }
            .draw(frame);
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn service_recap_navigates_retained_departed_workspaces() {
        use crate::protocol::{
            AgentRecord, AgentState, AgentStateEvent, AppMode, DeltaOperation, SessionStats,
            SourceStatus,
        };
        let mut table = AgentTable::default();
        let agent = |id: String, state: AgentState, workspace_id: String| AgentRecord {
            id: id.clone(),
            name: id,
            state,
            state_known: None,
            state_entered_at: "2026-01-01T00:00:00Z".into(),
            workspace_id: Some(workspace_id),
            workspace: "old".into(),
            pane_id: None,
            agent_kind: None,
            progress: None,
            accent_index: 0,
            model: "".into(),
            session: SessionStats {
                runtime_ms: 0,
                tickets: 0,
                tickets_available: None,
            },
        };
        table.apply_at(
            AgentStateEvent::Snapshot {
                version: 1,
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                source_diagnostic: None,
                agents: vec![agent("departed".into(), AgentState::Working, "old".into())],
                workspaces: None,
            },
            100,
        );
        table.apply_at(
            AgentStateEvent::Snapshot {
                version: 1,
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                source_diagnostic: None,
                agents: Vec::new(),
                workspaces: Some(vec![crate::protocol::WorkspaceRecord {
                    id: "old".into(),
                    label: "new label".into(),
                }]),
            },
            200,
        );
        let mut scope = Scope::default();
        cycle_recap_scope(&mut scope, &table);
        assert_eq!(scope.id.as_deref(), Some("old"));
        assert_eq!(scope.label.as_deref(), Some("new label"));
        assert_eq!(
            table.recap().rows(scope.id.as_deref(), 200)[0].id,
            "departed"
        );
        for index in 0..=crate::tui::recap::RECAP_CAP {
            table.apply_at(
                AgentStateEvent::Delta {
                    version: 1,
                    mode: AppMode::Live,
                    operation: DeltaOperation::upsert(agent(
                        format!("new-{index}"),
                        AgentState::Ended,
                        format!("new-{index}"),
                    )),
                },
                300 + index as i64,
            );
        }
        if !table
            .recap()
            .workspaces()
            .iter()
            .any(|w| w.id.as_deref() == scope.id.as_deref())
        {
            select_all(&mut scope);
        }
        assert_eq!(scope.id, None);
    }
    #[test]
    fn startup_capability_detection_is_injectable_and_non_interactive() {
        assert_eq!(
            terminal_capabilities(Some("xterm-256color"), Some("truecolor"), false, false),
            TerminalCapabilities {
                color_mode: canvas::ColorMode::Truecolor,
                scene_supported: true,
                reduced_motion: false,
            }
        );
        assert_eq!(
            terminal_capabilities(Some("xterm-256color"), None, false, true),
            TerminalCapabilities {
                color_mode: canvas::ColorMode::Xterm256,
                scene_supported: true,
                reduced_motion: true,
            }
        );
        assert!(
            !terminal_capabilities(Some("dumb"), Some("truecolor"), false, false).scene_supported
        );
        assert!(
            !terminal_capabilities(Some("xterm-256color"), Some("truecolor"), true, false)
                .scene_supported
        );
    }

    #[test]
    fn scene_tick_interval_is_ten_hertz() {
        assert_eq!(SCENE_TICK_INTERVAL, Duration::from_millis(100));
    }

    #[test]
    fn panic_hook_contract_is_installed_before_raw_mode_helper_returns() {
        install_panic_restore_hook();
        install_panic_restore_hook();
        assert!(PANIC_RESTORE_HOOK.get().is_some());
        assert_eq!(PANIC_RESTORE_INSTALL_COUNT.load(Ordering::SeqCst), 1);
    }
    #[test]
    fn quit_keys_cancel_shared_token() {
        let table = AgentTable::default();
        for code in [KeyCode::Char('q'), KeyCode::Esc] {
            let token = CancellationToken::new();
            assert!(Navigation::default().key(code, &table, &token));
            assert!(token.is_cancelled());
        }
    }

    #[test]
    fn station_keys_cycle_dismiss_then_quit() {
        use crate::protocol::{
            AgentRecord, AgentState, AgentStateEvent, AppMode, DeltaOperation, SessionStats,
            SourceStatus,
        };

        let agent = |id: &str| AgentRecord {
            state_known: None,
            id: id.into(),
            pane_id: None,
            agent_kind: None,
            name: id.into(),
            state: AgentState::Working,
            progress: None,
            state_entered_at: String::new(),
            accent_index: 0,
            model: String::new(),
            workspace: String::new(),
            workspace_id: None,
            session: SessionStats {
                tickets_available: None,
                runtime_ms: 0,
                tickets: 0,
            },
        };
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![agent("a"), agent("b")],
            workspaces: None,
        });
        let quit = CancellationToken::new();
        let mut nav = Navigation {
            selected: Some("a".into()),
            ..Default::default()
        };
        assert!(nav.key(KeyCode::Char('q'), &table, &quit));
        assert!(quit.is_cancelled());

        let shutdown = CancellationToken::new();
        let mut nav = Navigation::default();

        assert!(!nav.key(KeyCode::Tab, &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("a"));
        assert!(!nav.key(KeyCode::Tab, &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("b"));
        assert!(!nav.key(KeyCode::BackTab, &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("a"));
        assert!(!nav.key(KeyCode::Char('b'), &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("a"));
        assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
        assert_eq!(nav.selected, None);
        assert!(!shutdown.is_cancelled());
        assert!(nav.key(KeyCode::Esc, &table, &shutdown));
        assert!(shutdown.is_cancelled());

        nav.selected = Some("b".into());
        table.apply(AgentStateEvent::Delta {
            version: 1,
            mode: AppMode::Live,
            operation: DeltaOperation::Remove {
                agent_id: "b".into(),
            },
        });
        retain_selection(&mut nav.selected, &table, &Scope::default());
        assert_eq!(nav.selected, None);
    }

    #[test]
    fn blocked_key_cycles_oldest_first_and_wraps() {
        use crate::protocol::{
            AgentRecord, AgentState, AgentStateEvent, AppMode, SessionStats, SourceStatus,
        };
        let blocked = |id: &str, entered: &str| AgentRecord {
            state_known: Some(true),
            id: id.into(),
            pane_id: None,
            agent_kind: None,
            name: id.into(),
            state: AgentState::Blocked,
            progress: None,
            state_entered_at: entered.into(),
            accent_index: 0,
            model: String::new(),
            workspace: String::new(),
            workspace_id: None,
            session: SessionStats {
                tickets_available: None,
                runtime_ms: 0,
                tickets: 0,
            },
        };
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![
                blocked("newer", "2026-08-01T12:02:00Z"),
                blocked("oldest", "2026-08-01T12:01:00Z"),
            ],
            workspaces: None,
        });
        let shutdown = CancellationToken::new();
        let mut nav = Navigation::default();
        assert!(!nav.key(KeyCode::Char('b'), &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("oldest"));
        assert!(!nav.key(KeyCode::Char('b'), &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("newer"));
        assert!(!nav.key(KeyCode::Char('b'), &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("oldest"));
    }

    #[test]
    fn blocked_shortcut_from_freezer_respects_scope_and_keeps_room_selections_separate() {
        let mut table = AgentTable::default();
        let source = include_str!("../../tests/fixtures/snapshot-herdr-0.9.0-p22.json");
        let snapshot = crate::adapter::Normalizer::default()
            .normalize_snapshot_value(
                serde_json::from_str(source).unwrap(),
                "2026-10-01T10:00:00Z",
            )
            .unwrap();
        table.apply(crate::protocol::AgentStateEvent::Snapshot {
            version: 1,
            mode: crate::protocol::AppMode::Live,
            source_status: crate::protocol::SourceStatus::Connected,
            source_diagnostic: None,
            agents: snapshot.agents,
            workspaces: Some(snapshot.workspaces),
        });
        let shutdown = CancellationToken::new();
        let mut nav = Navigation {
            view: SceneView::Freezer,
            freezer_selected: Some("visit".into()),
            ..Default::default()
        };
        nav.scope.id = Some("missing".into());
        nav.key(KeyCode::Char('b'), &table, &shutdown);
        assert_eq!(nav.view, SceneView::Freezer);
        nav.key(KeyCode::Char('a'), &table, &shutdown);
        assert_eq!(nav.scope, Scope::default());
        nav.key(KeyCode::Char('b'), &table, &shutdown);
        assert_eq!(nav.view, SceneView::Kitchen);
        assert_eq!(nav.selected.as_deref(), Some("fictional-terminal-current"));
        assert_eq!(nav.freezer_selected.as_deref(), Some("visit"));
    }

    #[test]
    fn freezer_key_toggles_and_escape_returns_to_kitchen_before_quitting() {
        let table = AgentTable::default();
        let shutdown = CancellationToken::new();
        let mut nav = Navigation::default();
        assert_eq!(nav.view, SceneView::Kitchen);
        assert!(!nav.key(KeyCode::Char('f'), &table, &shutdown));
        assert_eq!(nav.view, SceneView::Freezer);
        assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
        assert_eq!(nav.view, SceneView::Kitchen);
        assert!(!shutdown.is_cancelled());
        assert!(nav.key(KeyCode::Esc, &table, &shutdown));
        assert!(shutdown.is_cancelled());
    }

    #[test]
    fn workspace_scope_keys_cycle_by_id_retain_rename_and_return_to_all() {
        use crate::protocol::{AgentStateEvent, AppMode, SourceStatus, WorkspaceRecord};
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![],
            workspaces: Some(vec![WorkspaceRecord {
                id: "ws-1".into(),
                label: "old".into(),
            }]),
        });
        let shutdown = CancellationToken::new();
        let mut nav = Navigation::default();
        assert!(!nav.key(KeyCode::Char('w'), &table, &shutdown));
        assert_eq!(nav.scope.id.as_deref(), Some("ws-1"));

        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![],
            workspaces: Some(vec![WorkspaceRecord {
                id: "ws-1".into(),
                label: "renamed".into(),
            }]),
        });
        reconcile_scope(&mut nav.scope, &table);
        assert_eq!(nav.scope.label.as_deref(), Some("renamed"));

        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![],
            workspaces: Some(vec![WorkspaceRecord {
                id: "ws-2".into(),
                label: "renamed".into(),
            }]),
        });
        reconcile_scope(&mut nav.scope, &table);
        assert_eq!(nav.scope.id.as_deref(), Some("ws-1"));
        assert_eq!(nav.scope.label.as_deref(), Some("renamed"));
        assert!(!nav.key(KeyCode::Char('a'), &table, &shutdown));
        assert_eq!(nav.scope, Scope::default());
    }

    #[test]
    fn demo_choices_cannot_hide_live_work_after_a_source_change() {
        use crate::protocol::{AgentStateEvent, AppMode, SourceStatus};
        let mut table = AgentTable::default();
        let mut navigation = Navigation {
            scope: Scope {
                id: Some("demo-workspace-0".into()),
                label: Some("checkout-api".into()),
            },
            selected: Some("demo-0".into()),
            freezer_selected: Some("demo-1".into()),
            view: SceneView::Freezer,
            offset: 5,
            overlay: Overlay::Recap(Scope::default(), 1),
        };
        navigation.receive(
            &mut table,
            AgentStateEvent::Snapshot {
                version: 1,
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                source_diagnostic: None,
                agents: vec![],
                workspaces: Some(vec![]),
            },
        );
        assert_eq!(navigation, Navigation::default());
    }
}
