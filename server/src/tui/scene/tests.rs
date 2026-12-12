use super::layout::{compute_layout, LayoutDecision};
use super::*;
use crate::adapter::Normalizer;
use crate::protocol::{
    AgentStateEvent, AppMode, DeltaOperation, SessionStats, SourceDiagnostic, WorkspaceRecord,
};
use crate::tui::{Overlay, Scope};
use crossterm::event::{KeyCode, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::{backend::TestBackend, buffer::Buffer, Terminal};
use time::macros::utc_datetime;
use tokio_util::sync::CancellationToken;

impl<'a> Screen<'a> {
    pub(in crate::tui) fn sample(table: &'a AgentTable, navigation: &'a Navigation) -> Self {
        Self {
            table,
            navigation,
            warning: None,
            now: utc_datetime!(2026-08-13 12:00),
            tick: 0,
            capabilities: TerminalCapabilities {
                color_mode: ColorMode::Xterm256,
                scene_supported: true,
                reduced_motion: false,
            },
        }
    }
}

pub(in crate::tui) fn navigation(view: SceneView, selected: Option<&str>) -> Navigation {
    let mut nav = Navigation {
        view,
        ..Default::default()
    };
    let selection = selected.map(str::to_owned);
    match view {
        SceneView::Kitchen => nav.selected = selection,
        SceneView::Freezer => nav.freezer_selected = selection,
    }
    nav
}

pub(crate) fn draw_scoped_fixture(
    frame: &mut Frame<'_>,
    table: &AgentTable,
    selected: Option<&str>,
    scope: &Scope,
    now: UtcDateTime,
) -> Vec<HitRegion> {
    let nav = Navigation {
        selected: selected.map(str::to_owned),
        scope: scope.clone(),
        ..Default::default()
    };
    Screen {
        now,
        ..Screen::sample(table, &nav)
    }
    .draw(frame)
    .1
}

fn record(id: &str, state: AgentState) -> AgentRecord {
    AgentRecord {
        state_known: None,
        id: id.into(),
        pane_id: None,
        agent_kind: None,
        name: format!("Cook {id}"),
        state,
        progress: Some(0.5),
        state_entered_at: "2026-08-13T12:00:00Z".into(),
        accent_index: 2,
        model: "gpt-5.6-sol".into(),
        workspace: "/work/customer-api".into(),
        workspace_id: None,
        session: SessionStats {
            tickets_available: None,
            runtime_ms: 61_000,
            tickets: 7,
        },
    }
}

fn live_table(agents: Vec<AgentRecord>) -> AgentTable {
    let mut table = AgentTable::default();
    table.apply(AgentStateEvent::Snapshot {
        version: 1,
        mode: AppMode::Live,
        source_status: SourceStatus::Connected,
        source_diagnostic: None,
        agents,
        workspaces: None,
    });
    table
}

fn render(table: &AgentTable, width: u16, height: u16, tick: u64) -> Buffer {
    render_selected(table, width, height, tick, None)
}

pub(crate) fn render_selected(
    table: &AgentTable,
    width: u16,
    height: u16,
    tick: u64,
    selected_id: Option<&str>,
) -> Buffer {
    render_view(
        table,
        width,
        height,
        tick,
        selected_id,
        SceneView::Kitchen,
        false,
    )
}

fn render_view(
    table: &AgentTable,
    width: u16,
    height: u16,
    tick: u64,
    selected_id: Option<&str>,
    scene_view: SceneView,
    reduced_motion: bool,
) -> Buffer {
    render_view_with_warning(
        table,
        width,
        height,
        tick,
        selected_id,
        scene_view,
        reduced_motion,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn render_view_with_warning(
    table: &AgentTable,
    width: u16,
    height: u16,
    tick: u64,
    selected_id: Option<&str>,
    scene_view: SceneView,
    reduced_motion: bool,
    warning: Option<&str>,
) -> Buffer {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            let nav = navigation(scene_view, selected_id);
            let mut screen = Screen::sample(table, &nav);
            screen.warning = warning;
            screen.tick = tick;
            screen.capabilities.reduced_motion = reduced_motion;
            screen.draw(frame);
        })
        .unwrap();
    terminal.backend().buffer().clone()
}

fn render_capability(table: &AgentTable, width: u16, height: u16, scene_supported: bool) -> Buffer {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            let nav = Navigation::default();
            let mut screen = Screen::sample(table, &nav);
            screen.tick = 7;
            screen.capabilities.color_mode = ColorMode::Truecolor;
            screen.capabilities.scene_supported = scene_supported;
            screen.draw(frame);
        })
        .unwrap();
    terminal.backend().buffer().clone()
}

fn render_help(
    table: &AgentTable,
    width: u16,
    height: u16,
    scroll: u16,
    selected: Option<&str>,
) -> Buffer {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            let nav = Navigation {
                selected: selected.map(str::to_owned),
                overlay: Overlay::Help(scroll),
                ..Default::default()
            };
            Screen::sample(table, &nav).draw(frame);
        })
        .unwrap();
    terminal.backend().buffer().clone()
}

pub(crate) fn render_freezer(table: &AgentTable, width: u16, height: u16) -> Buffer {
    render_view(table, width, height, 9, None, SceneView::Freezer, false)
}

pub(crate) fn text(buffer: &Buffer) -> String {
    buffer.content.iter().map(|cell| cell.symbol()).collect()
}

#[test]
fn workspace_scope_scene_filters_stations_and_keeps_global_blocked_count() {
    let mut here = record("here", AgentState::Working);
    here.workspace_id = Some("ws-1".into());
    let mut elsewhere = record("elsewhere", AgentState::Blocked);
    elsewhere.workspace_id = Some("ws-2".into());
    let mut table = live_table(vec![here, elsewhere]);
    let agents = table.agents().cloned().collect();
    table.apply(AgentStateEvent::Snapshot {
        version: 1,
        mode: AppMode::Live,
        source_status: SourceStatus::Connected,
        source_diagnostic: None,
        agents,
        workspaces: Some(vec![WorkspaceRecord {
            id: "ws-1".into(),
            label: "Kitchen One".into(),
        }]),
    });
    let scope = super::super::Scope {
        id: Some("ws-1".into()),
        label: Some("Kitchen One".into()),
    };
    let mut terminal = Terminal::new(TestBackend::new(110, 40)).unwrap();
    terminal
        .draw(|frame| {
            let nav = Navigation {
                scope: scope.clone(),
                ..Default::default()
            };
            Screen::sample(&table, &nav).draw(frame);
        })
        .unwrap();
    let output = text(terminal.backend().buffer());
    assert!(output.contains("Workspace: Kitchen One · 1 blocked elsewhere"));
    assert!(output.contains("Cook here"));
    assert!(output.contains("a all"));
    assert!(!output.contains("‼ BLOCKED  Cook elsewhere"));
    assert!(!output.contains("— all stations clear —"));

    let nav = Navigation {
        view: SceneView::Freezer,
        scope,
        ..Default::default()
    };
    for scene_supported in [true, false] {
        let mut screen = Screen::sample(&table, &nav);
        screen.capabilities.scene_supported = scene_supported;
        terminal
            .draw(|frame| {
                screen.draw(frame);
            })
            .unwrap();
        let output = text(terminal.backend().buffer());
        assert!(output.contains("Workspace: Kitchen One · 1 blocked elsewhere"));
        assert!(output.contains("a all · b next blocked"));
        assert!(!output.contains("Cook elsewhere"));
    }
}

#[test]
fn blocked_header_identifies_the_pane_and_stops_calling_for_help_after_source_loss() {
    let mut agent = record("first", AgentState::Blocked);
    agent.pane_id = Some("pane-28".into());
    let mut other = agent.clone();
    other.id = "second".into();
    other.pane_id = Some("pane-32".into());
    let live = live_table(vec![agent.clone(), other]);
    let lost = snapshot(AppMode::Live, SourceStatus::Timeout, None, vec![agent]);
    for scene in [true, false] {
        for (width, height) in [(80, 24), (120, 42)] {
            let header = |table: &AgentTable| {
                render_capability(table, width, height, scene)
                    .content
                    .iter()
                    .take(6 * width as usize)
                    .map(|cell| cell.symbol())
                    .collect::<String>()
            };
            let connected = header(&live);
            assert!(
                connected.contains("pane-28") && connected.contains("2 blocked"),
                "{connected}"
            );
            let disconnected = header(&lost);
            assert!(
                disconnected.contains("MISE — DISCONNECTED") && disconnected.contains("Last known"),
                "{disconnected}"
            );
            assert!(!disconnected.contains("MISE — LIVE") && !disconnected.contains("‼ BLOCKED"));
            assert!(
                !text(&render_capability(&lost, width, height, scene)).contains("b next blocked")
            );
        }
    }
}

fn snapshot(
    mode: AppMode,
    status: SourceStatus,
    diagnostic: Option<SourceDiagnostic>,
    agents: Vec<AgentRecord>,
) -> AgentTable {
    let mut table = AgentTable::default();
    table.apply(AgentStateEvent::Snapshot {
        version: 1,
        mode,
        source_status: status,
        source_diagnostic: diagnostic,
        agents,
        workspaces: None,
    });
    table
}

fn golden_cases() -> Vec<(&'static str, AgentTable, u16, u16)> {
    let state = |name, state| {
        snapshot(
            AppMode::Live,
            SourceStatus::Connected,
            None,
            vec![record(name, state)],
        )
    };
    let mut ended = state("ended", AgentState::Done);
    ended.apply(AgentStateEvent::Delta {
        version: 1,
        mode: AppMode::Live,
        operation: DeltaOperation::upsert(record("ended", AgentState::Ended)),
    });
    vec![
        ("idle", state("idle", AgentState::Idle), 80, 24),
        ("working", state("working", AgentState::Working), 80, 24),
        ("blocked", state("blocked", AgentState::Blocked), 80, 24),
        ("done", state("done", AgentState::Done), 80, 24),
        ("ended", ended, 80, 24),
        ("demo", AgentTable::default(), 80, 24),
        ("waiting", live_table(vec![]), 80, 24),
        (
            "unsupported",
            snapshot(
                AppMode::Demo,
                SourceStatus::UnsupportedProtocol,
                Some(SourceDiagnostic {
                    observed_protocol: 23,
                    supported_protocols: vec![17, 19, 20, 21, 22],
                    next_action: "upgrade Herdr, then retry".into(),
                }),
                vec![],
            ),
            80,
            24,
        ),
        (
            "fallback",
            live_table(vec![record("small", AgentState::Idle)]),
            79,
            23,
        ),
    ]
}

#[test]
fn fixed_input_scene_goldens_are_stable_and_committed() {
    for (name, table, width, height) in golden_cases() {
        crate::tui::golden::check(&format!("scene-{name}"), || {
            render(&table, width, height, 9)
        });
    }
}

#[test]
fn board_and_freezer_labels_fit_their_cells_without_cutting_off_runtime() {
    let mut ended = record("cook", AgentState::Ended);
    ended.name = "寿司屋の料理人🧑‍🍳一号".into();
    let mut table = AgentTable::default();
    table.apply(AgentStateEvent::Delta {
        version: 1,
        mode: AppMode::Live,
        operation: DeltaOperation::upsert(ended),
    });
    let entry = &table.board()[0];
    let line = board_line(entry, 22);
    assert_eq!(view::display_width(&line), 22);
    assert!(line.ends_with("01:01"));
    assert!(view::display_width(&spirit_label(&entry.name)) <= theme::SPIRIT_BAY_WIDTH.into());
    assert_eq!(split_line("寿司料理", 4), ("寿司", "料理"));
}

#[test]
fn freezer_scene_golden_keeps_locker_landmarks_and_spirits() {
    let event = serde_json::from_str::<AgentStateEvent>(include_str!(
        "../../../../protocol/fixtures/snapshot.v1.json"
    ))
    .unwrap();
    let agents = match &event {
        AgentStateEvent::Snapshot { agents, .. } => agents.clone(),
        _ => unreachable!(),
    };
    let mut table = AgentTable::default();
    table.apply(event);
    for mut agent in agents {
        agent.state = AgentState::Ended;
        table.apply(AgentStateEvent::Delta {
            version: 1,
            mode: AppMode::Live,
            operation: DeltaOperation::upsert(agent),
        });
    }
    for index in 0..BOARD_CAP - table.board().len() {
        table.apply(AgentStateEvent::Delta {
            version: 1,
            mode: AppMode::Live,
            operation: DeltaOperation::upsert(record(&format!("extra-{index}"), AgentState::Ended)),
        });
    }
    assert_eq!(table.board().len(), BOARD_CAP);
    let buffer = render_freezer(&table, 80, 24);
    crate::tui::golden::check("scene-freezer", || render_freezer(&table, 80, 24));
    assert!(text(&buffer).contains("WALK-IN FREEZER"));
    assert!(text(&buffer).contains("MISE — LIVE"));
    assert!(text(&buffer).contains("86 64/64"));
    assert!(text(&buffer).contains("FROZEN 4/64 · 60 HIDDEN · LATEST 64 RETAINED"));
    for name in ["COOK EX…-58", "COOK EX…-59", "COOK EX…-60", "COOK EX…-61"] {
        assert!(text(&buffer).contains(name));
    }
    let ids = table
        .board()
        .iter()
        .map(|entry| entry.id.as_str())
        .collect::<Vec<_>>();
    for (count, expected) in [(0, 0), (1, 1), (12, 4), (64, 4)] {
        assert_eq!(
            layout::compute_freezer_layout(80, 48, &ids[..count])
                .unwrap()
                .spirits
                .len(),
            expected
        );
    }
    assert_eq!(
        layout::compute_freezer_layout(110, 80, &ids[..12])
            .unwrap()
            .spirits
            .len(),
        12
    );

    let compact = text(&render_view(
        &table,
        79,
        23,
        9,
        None,
        SceneView::Kitchen,
        false,
    ));
    for newest in ["Cook extra-61", "Cook extra-60", "Cook extra-59"] {
        assert!(compact.contains(newest));
    }
    assert!(!compact.contains("Cook extra-58"));
    assert!(compact.contains("86 64/64"));

    let mut unsupported = AgentTable::default();
    unsupported.apply(
        serde_json::from_str(include_str!(
            "../../../../protocol/fixtures/snapshot-demo-unsupported.v1.json"
        ))
        .unwrap(),
    );
    let unsupported_buffer = render_freezer(&unsupported, 80, 24);
    let output = unsupported_buffer
        .content
        .chunks(80)
        .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
        .collect::<Vec<_>>()
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for expected in [
        "MISE — DEMO SERVICE",
        "Mock feed",
        "Herdr protocol is unsupported",
        "herdr-mise",
        "--diagnostic",
        "? help",
        "Nothing here",
        "FREEZER EMPTY · NO ENDED SESSIONS · LIMIT 64",
    ] {
        assert!(
            output.contains(expected),
            "missing {expected:?} in {output:?}"
        );
    }
    let warning = text(&render_view_with_warning(
        &table,
        80,
        24,
        9,
        None,
        SceneView::Freezer,
        false,
        Some("HTTP 127.0.0.1:8686 unavailable"),
    ));
    assert!(
        warning.contains("HTTP 127.0.0.1:8686 unavailable"),
        "{warning}"
    );
}

#[test]
fn busy_browser_port_keeps_the_warning_and_keys_complete() {
    let table = live_table(vec![record("cook", AgentState::Blocked)]);
    let warning = ":60238 busy";
    for (width, height) in [
        (20, 8),
        (26, 9),
        (32, 10),
        (40, 12),
        (60, 16),
        (79, 23),
        (80, 24),
        (100, 32),
        (120, 42),
    ] {
        for selected in [None, Some("cook")] {
            let output = text(&render_view_with_warning(
                &table,
                width,
                height,
                0,
                selected,
                SceneView::Kitchen,
                true,
                Some(warning),
            ));
            let close = if width < 26 {
                if selected.is_some() {
                    "Esc"
                } else {
                    "q quit"
                }
            } else if selected.is_some() {
                "Esc close"
            } else {
                "q / Esc quit"
            };
            assert!(
                output.contains(warning) && output.contains(close),
                "{width}x{height}: {output}"
            );
            if width >= 79 {
                for key in ["? help", "b next blocked", "86 0/64"] {
                    assert!(
                        output.contains(key),
                        "{width}x{height} missing {key}: {output}"
                    );
                }
            }
        }
    }
}

#[test]
fn snapshot_fixture_renders_two_tier_unclipped_hats() {
    let event = serde_json::from_str::<AgentStateEvent>(include_str!(
        "../../../../protocol/fixtures/snapshot.v1.json"
    ))
    .unwrap();
    let mut table = AgentTable::default();
    table.apply(event);

    let at_zero = render(&table, 80, 24, 0);
    let at_four = render(&table, 80, 24, 4);
    assert!(
        at_zero
            .content
            .iter()
            .filter(|cell| cell.fg == theme::COAT)
            .count()
            >= 10
    );
    assert!(
        at_four
            .content
            .iter()
            .filter(|cell| cell.fg == theme::COAT)
            .count()
            >= 10
    );

    let (_, done, width, height) = golden_cases()
        .into_iter()
        .find(|(name, ..)| *name == "done")
        .unwrap();
    let done = render(&done, width, height, 0);
    assert!(text(&done).contains("PLATED"));
}

#[test]
fn blocked_and_clear_frames_keep_neutral_outer_chrome_without_pulsing() {
    for table in [
        live_table(vec![record("idle", AgentState::Idle)]),
        live_table(vec![record("blocked", AgentState::Blocked)]),
    ] {
        let at_zero = render(&table, 80, 24, 0);
        let at_nine = render(&table, 80, 24, 9);
        for buffer in [&at_zero, &at_nine] {
            assert_eq!(buffer.cell((0, 0)).unwrap().fg, theme::FRAME);
            assert_eq!(buffer.cell((79, 0)).unwrap().fg, theme::FRAME);
        }
    }
}

#[test]
fn selected_blocked_station_keeps_alarm_chrome_and_table_status() {
    let table = live_table(vec![record("blocked", AgentState::Blocked)]);
    let buffer = render_selected(&table, 80, 24, 0, Some("blocked"));
    let output = text(&buffer);

    assert!(output.contains("Cook blocked"));
    assert!(output.contains("BLOCKED / AT THE PASS"));
    assert!(output.contains("‼ BLOCKED 00:00 ‼"));
    assert!(buffer
        .content
        .iter()
        .any(|cell| cell.symbol() == "╔" && cell.fg == theme::RED));
}

#[test]
fn state_specific_station_chrome_and_half_block_art_are_present() {
    let table = live_table(vec![
        record("idle", AgentState::Idle),
        record("work", AgentState::Working),
        record("blocked", AgentState::Blocked),
    ]);
    let buffer = render(&table, 80, 24, 2);
    let output = text(&buffer);
    for expected in ["PREP", "FIRE", "AT THE PASS", "‼ BLOCKED 00:00 ‼", "? help"] {
        assert!(output.contains(expected), "missing {expected:?}");
    }
    assert!(buffer.content.iter().any(|cell| cell.symbol() == "▀"));
    assert!(buffer
        .content
        .iter()
        .any(|cell| cell.symbol() == "╔" && cell.fg == theme::RED));
    let blocked_banner = buffer
        .content
        .iter()
        .find(|cell| cell.symbol() == "‼" && cell.bg == theme::RED_DIM)
        .expect("blocked station banner");
    assert_eq!(blocked_banner.fg, theme::TEXT);
    assert!(!blocked_banner.modifier.contains(Modifier::REVERSED));
}

#[test]
fn fixture_backed_responsive_composition_matrix() {
    let normalize = |fixture| {
        Normalizer::default()
            .normalize_snapshot_value(
                serde_json::from_str(fixture).unwrap(),
                "2026-08-13T12:00:00Z",
            )
            .unwrap()
    };
    let empty = normalize(include_str!(
        "../../../tests/fixtures/snapshot-protocol-19-empty-agents.json"
    ));
    let blocked = normalize(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.0-p19.json"
    ));
    let unknown = normalize(include_str!(
        "../../../tests/fixtures/snapshot-unknown-fields.json"
    ));
    let source = blocked.agents.first().unwrap();
    let table_for = |count: usize| {
        let agents = (0..count)
            .map(|index| {
                let mut agent = source.clone();
                agent.id = format!("fixture-{index:02}");
                agent.name = format!("Cook{index:02}");
                agent.accent_index = index as u8;
                agent
            })
            .collect();
        snapshot(AppMode::Live, SourceStatus::Connected, None, agents)
    };
    let empty_table = snapshot(AppMode::Live, SourceStatus::Connected, None, empty.agents);
    let unknown_table = snapshot(AppMode::Live, SourceStatus::Connected, None, unknown.agents);
    let unknown_output = text(&render_capability(&unknown_table, 160, 48, false));
    assert!(unknown_output.contains("1 unknown"));

    for (width, height) in [(80, 24), (110, 40), (160, 48)] {
        for count in [0, 1, 6, 12] {
            let table = if count == 0 {
                &empty_table
            } else {
                &table_for(count)
            };
            for scene_supported in [true, false] {
                let first = render_capability(table, width, height, scene_supported);
                let second = render_capability(table, width, height, scene_supported);
                assert_eq!(first, second, "{width}x{height}/{count}/{scene_supported}");
                let output = text(&first);
                let composition = compute_kitchen_composition(width, height, count);
                let fallback = !scene_supported || composition.is_none();
                assert!(output.contains("Kitchen status"));
                for required in ["MISE — LIVE", "86 0/64", "q / Esc quit"] {
                    assert!(
                        output.contains(required),
                        "{width}x{height}/{count}/{scene_supported} missing {required:?}"
                    );
                }
                if count > 0 {
                    assert!(output.contains(&format!("{count} blocked")));
                }
                assert!(!output.contains("tick "));

                if count == 0 {
                    assert!(output.contains("Waiting for agents"));
                } else if fallback {
                    assert!(output.contains("Connected to Herdr"));
                    for index in 0..count {
                        assert!(output.contains(&format!("Cook{index:02}")));
                    }
                    assert!(output.contains("BLOCKED / AT THE PASS"));
                    assert!(first
                        .content
                        .iter()
                        .any(|cell| cell.modifier.contains(Modifier::BOLD)));
                    assert!(!first
                        .content
                        .iter()
                        .any(|cell| cell.modifier.contains(Modifier::REVERSED)));
                } else {
                    assert!(output.contains("Connected to Herdr"));
                    let composition = composition.unwrap();
                    let layout = composition.layout;
                    assert_eq!(first.cell((0, 0)).unwrap().fg, theme::FRAME);
                    assert_eq!(
                        first
                            .cell((width - 1, composition.scene_height - 1))
                            .unwrap()
                            .fg,
                        theme::FRAME
                    );
                    assert_eq!(
                        first.cell((layout.board.x, layout.board.y / 2)).unwrap().fg,
                        theme::FRAME
                    );
                    if count > 0 {
                        assert!(output.contains("AT THE PASS"));
                        assert!(output.contains("‼ BLOCKED"));
                    }
                }
            }
        }
    }

    for count in [4, 16, 30] {
        let table = table_for(count);
        for scene_supported in [true, false] {
            let output = text(&render_capability(&table, 160, 48, scene_supported));
            assert!(output.contains(&format!("{count} blocked · Cook00")));
            assert!(!output.contains("HIDDEN 0"));
        }
    }

    let table = table_for(6);
    let mut terminal = Terminal::new(TestBackend::new(160, 48)).unwrap();
    let draw = |terminal: &mut Terminal<TestBackend>| {
        terminal
            .draw(|frame| {
                let nav = Navigation::default();
                let mut screen = Screen::sample(&table, &nav);
                screen.tick = 7;
                screen.capabilities.color_mode = ColorMode::Truecolor;
                screen.draw(frame);
            })
            .unwrap();
    };
    draw(&mut terminal);
    let large = terminal.backend().buffer().clone();
    terminal.backend_mut().resize(79, 23);
    draw(&mut terminal);
    assert!(text(terminal.backend().buffer()).contains("Kitchen status"));
    terminal.backend_mut().resize(160, 48);
    draw(&mut terminal);
    assert_eq!(terminal.backend().buffer(), &large);
}

#[test]
fn authoritative_done_fixture_stays_plated_until_the_source_is_empty() {
    let mut raw = serde_json::from_str::<serde_json::Value>(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
    ))
    .unwrap();
    raw["agents"][0]["agent_status"] = "done".into();
    let normalized = Normalizer::default()
        .normalize_snapshot_value(raw, "2026-08-13T12:00:00Z")
        .unwrap();
    let event = AgentStateEvent::Snapshot {
        version: 1,
        mode: AppMode::Live,
        source_status: SourceStatus::Connected,
        source_diagnostic: None,
        agents: normalized.agents,
        workspaces: Some(normalized.workspaces),
    };
    let mut table = AgentTable::default();
    table.apply(event.clone());
    table.apply(event);
    assert_eq!(table.agents().count(), 1);
    let output = text(&render(&table, 80, 24, 0));
    assert!(output.contains("PLATED"));
    assert!(!output.contains("Waiting for agents"));

    let empty = Normalizer::default()
        .normalize_snapshot_value(
            serde_json::from_str(include_str!(
                "../../../tests/fixtures/snapshot-protocol-19-empty-agents.json"
            ))
            .unwrap(),
            "2026-08-13T12:00:00Z",
        )
        .unwrap();
    let empty_table = snapshot(AppMode::Live, SourceStatus::Connected, None, empty.agents);
    assert!(text(&render(&empty_table, 80, 24, 0)).contains("Waiting for agents"));
}

#[test]
fn real_fixture_keeps_material_depth_and_state_chrome() {
    let value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.0-p19.json"
    ))
    .unwrap();
    let normalized = Normalizer::default()
        .normalize_snapshot_value(value, "2026-08-13T12:00:00Z")
        .unwrap();
    let table = snapshot(
        AppMode::Live,
        SourceStatus::Connected,
        None,
        normalized.agents,
    );

    let LayoutDecision::Scene(compact_layout) = compute_layout(80, 48, 1) else {
        panic!()
    };
    assert!(compact_layout.stations[0].height >= 24);
    let compact = render(&table, 80, 24, 0);
    let compact_text = text(&compact);
    assert!(compact_text.contains("‼ BLOCKED"));
    assert!(compact_text.contains("AT THE PASS"));
    assert!(compact.content.iter().any(|cell| cell.symbol() == "▀"));
    assert!(compact.content.iter().any(|cell| cell.fg == theme::COAT));
    for material in [
        theme::WALL,
        theme::FLOOR,
        theme::SEAM,
        theme::CONTACT_SHADOW,
        theme::STEEL,
    ] {
        assert!(
            compact
                .content
                .iter()
                .flat_map(|cell| [cell.fg, cell.bg])
                .any(|color| color == material),
            "missing material {material:?}"
        );
    }
    assert!(compact
        .content
        .iter()
        .any(|cell| cell.symbol() == "‼" && cell.bg == theme::RED_DIM));

    let LayoutDecision::Scene(tall_layout) = compute_layout(80, 120, 1) else {
        panic!()
    };
    assert_eq!(tall_layout.stations[0].height, 28);
    let tall = render(&table, 80, 60, 0);
    let tall_text = text(&tall);
    for expected in [
        "‼ BLOCKED",
        "AT THE PASS",
        "MISE — LIVE",
        "Connected to Herdr",
    ] {
        assert!(tall_text.contains(expected), "missing {expected:?}");
    }
    assert!(tall.content.iter().any(|cell| cell.symbol() == "▀"));
    assert!(tall.content.iter().any(|cell| cell.fg == theme::COAT));

    for (name, table, width, height) in golden_cases()
        .into_iter()
        .filter(|(name, ..)| matches!(*name, "demo" | "waiting" | "unsupported" | "fallback"))
    {
        let height = if name == "fallback" { height } else { 60 };
        let output = text(&render(&table, width, height, 0));
        let expected = match name {
            "demo" => &["MISE — DEMO SERVICE"][..],
            "waiting" => &["Waiting for agents"][..],
            "unsupported" => &["Herdr protocol is unsupported", "Mock feed"][..],
            "fallback" => &["Kitchen status"][..],
            _ => unreachable!(),
        };
        for expected in expected {
            assert!(output.contains(expected), "{name} missing {expected:?}");
        }
    }
}

#[test]
fn working_flames_alternate_but_static_states_do_not() {
    let working = live_table(vec![record("work", AgentState::Working)]);
    let even = render(&working, 110, 40, 0);
    let odd = render(&working, 110, 40, 1);
    assert_ne!(even, odd);
    for buffer in [&even, &odd] {
        assert!(buffer
            .content
            .iter()
            .flat_map(|cell| [cell.fg, cell.bg])
            .any(|color| color == theme::FIRE));
        assert!(buffer
            .content
            .iter()
            .flat_map(|cell| [cell.fg, cell.bg])
            .any(|color| color == theme::FIRE_HI));
    }
    let blocked = live_table(vec![record("blocked", AgentState::Blocked)]);
    // Motion changes, so compare the sprite's known center region only.
    let a = render(&blocked, 110, 40, 0);
    let b = render(&blocked, 110, 40, 9);
    assert_eq!(a, b);
}

#[test]
fn working_sprite_wins_ticket_overlap_at_minimum_station_width() {
    let working = live_table(
        (0..3)
            .map(|i| record(&i.to_string(), AgentState::Working))
            .collect(),
    );
    let buffer = render(&working, 80, 24, 0);
    assert!(buffer
        .content
        .iter()
        .any(|cell| cell.fg == theme::COAT || cell.bg == theme::COAT));
}

#[test]
fn stats_table_selection_keeps_scene_geometry_and_blocked_cues() {
    let value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.0-p19.json"
    ))
    .unwrap();
    let normalized = Normalizer::default()
        .normalize_snapshot_value(value, "2026-08-13T12:00:00Z")
        .unwrap();
    let table = snapshot(
        AppMode::Live,
        SourceStatus::Connected,
        None,
        normalized.agents,
    );
    let draw = |selected: Option<&str>| {
        let mut terminal = Terminal::new(TestBackend::new(110, 40)).unwrap();
        let mut hits = Vec::new();
        terminal
            .draw(|frame| {
                hits = {
                    let nav = Navigation {
                        selected: selected.map(str::to_owned),
                        ..Default::default()
                    };
                    Screen::sample(&table, &nav).draw(frame).1
                };
            })
            .unwrap();
        (terminal.backend().buffer().clone(), hits)
    };
    let (plain, plain_hits) = draw(None);
    let (selected, selected_hits) = draw(Some("fictional-terminal-19"));
    assert_eq!(
        plain_hits.iter().map(|hit| hit.area).collect::<Vec<_>>(),
        selected_hits.iter().map(|hit| hit.area).collect::<Vec<_>>()
    );
    for buffer in [&plain, &selected] {
        let output = text(buffer);
        assert!(output.contains("Kitchen status"));
        assert!(output.contains("‼ BLOCKED"));
        assert!(buffer
            .content
            .iter()
            .any(|cell| cell.symbol() == "╔" && cell.fg == theme::RED));
        assert!(!buffer
            .content
            .iter()
            .any(|cell| cell.modifier.contains(Modifier::REVERSED)));
    }
}

#[test]
fn station_click_selects_corresponding_stats_row() {
    let value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
    ))
    .unwrap();
    let normalized = Normalizer::default()
        .normalize_snapshot_value(value, "2026-08-13T12:00:00Z")
        .unwrap();
    let table = snapshot(
        AppMode::Live,
        SourceStatus::Connected,
        None,
        normalized.agents,
    );
    let mut terminal = Terminal::new(TestBackend::new(110, 40)).unwrap();
    let mut hits = Vec::new();
    terminal
        .draw(|frame| {
            hits = {
                let nav = Navigation::default();
                Screen::sample(&table, &nav).draw(frame).1
            };
        })
        .unwrap();
    let station = hits.iter().find(|hit| !hit.table_row).unwrap();
    assert!(hits
        .iter()
        .any(|hit| hit.table_row && hit.agent_id == station.agent_id));
    let mut selected = None;
    super::super::handle_mouse(
        MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: station.area.x,
            row: station.area.y,
            modifiers: KeyModifiers::NONE,
        },
        &hits,
        &mut selected,
        false,
    );
    assert_eq!(selected.as_deref(), Some(station.agent_id.as_str()));
}

#[test]
fn real_herdr_help_scroll_exposes_complete_locators_at_20x12() {
    let value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
    ))
    .unwrap();
    let mut normalized = Normalizer::default()
        .normalize_snapshot_value(value, "2026-08-13T12:00:00Z")
        .unwrap();
    let pane = format!("pane{}", "abcdefghijklmnop".repeat(5));
    let workspace = format!("/work/{}", "qrstuvwxyzabcdef".repeat(5));
    normalized.agents[0].pane_id = Some(pane.clone());
    normalized.agents[0].workspace = workspace.clone();
    let selected = normalized.agents[0].id.clone();
    let table = snapshot(
        AppMode::Live,
        SourceStatus::Connected,
        None,
        normalized.agents,
    );

    let mut scroll = 0;
    let mut visible_lines = String::new();
    for _ in 0..60 {
        let mut terminal = Terminal::new(TestBackend::new(20, 12)).unwrap();
        terminal
            .draw(|frame| {
                let nav = Navigation {
                    selected: Some(selected.clone()),
                    overlay: Overlay::Help(scroll),
                    ..Default::default()
                };
                Screen::sample(&table, &nav).draw(frame);
            })
            .unwrap();
        let top_line = (1..19)
            .map(|x| terminal.backend().buffer().cell((x, 1)).unwrap().symbol())
            .collect::<String>();
        visible_lines.push_str(top_line.trim_end());
        super::super::scroll_help(crossterm::event::KeyCode::Down, &mut scroll);
    }
    assert!(visible_lines.contains(&pane), "pane locator was clipped");
    assert!(visible_lines.contains(&workspace), "workspace was clipped");
}

#[test]
fn demo_and_error_states_render_concrete_next_step() {
    // Real protocol-20 fixture through the Normalizer, rendered by TestBackend.
    let value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
    ))
    .unwrap();
    let normalized = Normalizer::default()
        .normalize_snapshot_value(value, "2026-08-13T12:00:00Z")
        .unwrap();
    let live = snapshot(
        AppMode::Live,
        SourceStatus::Connected,
        None,
        normalized.agents,
    );

    let connected = text(&render(&live, 120, 40, 0));
    assert!(connected.contains("Connected to Herdr"), "{connected}");
    let connected_help = text(&render_help(&live, 120, 40, 0, None));
    assert!(
        connected_help.contains("Source: Connected to Herdr"),
        "{connected_help}"
    );
    // The generic first-connection guide remains after recovery.
    assert!(
        connected_help.contains("First connection: start Herdr"),
        "{connected_help}"
    );
    // ...while the stale source-specific recovery copy is gone.
    for stale in [
        "HERDR_SOCKET_PATH",
        "herdr-mise --diagnostic",
        "observed 23",
    ] {
        assert!(
            !connected_help.contains(stale),
            "stale {stale:?} after recovery: {connected_help}"
        );
    }

    let mut unsupported = AgentTable::default();
    unsupported.apply(
        serde_json::from_str::<AgentStateEvent>(include_str!(
            "../../../../protocol/fixtures/snapshot-demo-unsupported.v1.json"
        ))
        .unwrap(),
    );
    let status = text(&render(&unsupported, 120, 40, 0));
    assert!(status.contains("Herdr protocol is unsupported"), "{status}");
    assert!(status.contains("run herdr-mise --diagnostic"), "{status}");
    assert!(status.contains("? help"), "{status}");
    for moved in ["observed 23", "supported: 17, 19, 20, 21, 22"] {
        assert!(
            !status.contains(moved),
            "status kept help text {moved:?}: {status}"
        );
    }
    let help = text(&render_help(&unsupported, 140, 48, 0, None));
    for expected in [
        "observed 23",
        "supported: 17, 19, 20, 21, 22",
        "upgrade or downgrade Herdr to a tested release, then retry",
        "herdr-mise --diagnostic",
    ] {
        assert!(help.contains(expected), "help missing {expected:?}: {help}");
    }
    let malformed = snapshot(
        AppMode::Demo,
        SourceStatus::IncompatibleResponse,
        Some(SourceDiagnostic {
            observed_protocol: 20,
            supported_protocols: vec![20],
            next_action: "ensure terminal identities are unique\u{1b}, then retry".into(),
        }),
        vec![],
    );
    let help = text(&render_help(&malformed, 140, 48, 0, None));
    assert!(
        help.contains("ensure terminal identities are unique, then retry"),
        "{help}"
    );
    assert!(
        !help.contains('\u{1b}') && !help.contains("observed 20"),
        "{help}"
    );

    // Every source status pairs its condition with a concrete next step.
    for (source_status, step) in [
        (SourceStatus::UnavailableSocket, "start Herdr"),
        (SourceStatus::Timeout, "retry"),
        (
            SourceStatus::UnsupportedProtocol,
            "run herdr-mise --diagnostic",
        ),
        (
            SourceStatus::IncompatibleResponse,
            "run herdr-mise --diagnostic",
        ),
    ] {
        let table = snapshot(AppMode::Demo, source_status.clone(), None, vec![]);
        let status = text(&render(&table, 120, 40, 0));
        assert!(
            status.contains(step),
            "{source_status:?} missing {step:?}: {status}"
        );
        assert!(
            status.contains("? help"),
            "{source_status:?} missing help key: {status}"
        );
        assert!(status.contains("DEMO SERVICE"), "{status}");
        assert!(status.contains("Nothing here is real"), "{status}");
        let help = text(&render_help(&table, 140, 48, 0, None));
        assert!(help.contains("herdr-mise --diagnostic"), "{help}");
        let advice = match source_status {
            SourceStatus::UnavailableSocket => "HERDR_SOCKET_PATH",
            SourceStatus::Timeout => "running and responding",
            SourceStatus::UnsupportedProtocol => "supported release",
            SourceStatus::IncompatibleResponse => "incompatible response",
            SourceStatus::Connected => unreachable!(),
        };
        assert!(help.contains(advice), "{help}");
        if source_status == SourceStatus::IncompatibleResponse {
            assert!(!help.contains("did not respond in time"), "{help}");
        }
    }

    unsupported.apply(AgentStateEvent::Snapshot {
        version: 1,
        mode: AppMode::Live,
        source_status: SourceStatus::Connected,
        source_diagnostic: None,
        agents: live.agents().cloned().collect(),
        workspaces: None,
    });
    let recovered = text(&render_help(&unsupported, 140, 48, 0, None));
    for stale in [
        "observed 23",
        "supported:",
        "unsupported",
        "herdr-mise --diagnostic",
        "upgrade or downgrade",
    ] {
        assert!(!recovered.contains(stale), "{recovered}");
    }

    // Empty live recovery drops the stale source copy and keeps the guide.
    let empty = snapshot(AppMode::Live, SourceStatus::Connected, None, vec![]);
    let status = text(&render(&empty, 120, 40, 0));
    assert!(
        status.contains("Waiting for agents — start one in herdr · ? help"),
        "{status}"
    );
    let help = text(&render_help(&empty, 120, 40, 0, None));
    assert!(help.contains("First connection: start Herdr"), "{help}");
    for stale in [
        "HERDR_SOCKET_PATH",
        "herdr-mise --diagnostic",
        "Herdr socket unavailable",
    ] {
        assert!(
            !help.contains(stale),
            "stale {stale:?} after recovery: {help}"
        );
    }
}

#[test]
fn compact_help_scroll_retains_locators_and_guides_recovery() {
    let value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
    ))
    .unwrap();
    let mut normalized = Normalizer::default()
        .normalize_snapshot_value(value, "2026-08-13T12:00:00Z")
        .unwrap();
    let pane = format!("pane{}", "abcdefghijklmnop".repeat(5));
    let workspace = format!("/work/{}", "qrstuvwxyzabcdef".repeat(5));
    normalized.agents[0].pane_id = Some(pane.clone());
    normalized.agents[0].workspace = workspace.clone();
    normalized.agents[0].state = AgentState::Blocked;
    let selected = normalized.agents[0].id.clone();
    let mut table = snapshot(
        AppMode::Demo,
        SourceStatus::UnavailableSocket,
        None,
        normalized.agents,
    );

    let mut scroll = 0_u16;
    let mut visible = String::new();
    for _ in 0..80 {
        let buffer = render_help(&table, 20, 12, scroll, Some(&selected));
        let top_line = (1..19)
            .map(|x| buffer.cell((x, 1)).unwrap().symbol())
            .collect::<String>();
        visible.push_str(top_line.trim_end());
        super::super::scroll_help(KeyCode::Down, &mut scroll);
    }
    let flat = visible.replace(' ', "");
    assert!(flat.contains(&pane), "pane locator was clipped: {visible}");
    assert!(
        flat.contains(&workspace),
        "workspace locator was clipped: {visible}"
    );
    // The recovery command wraps at 20 columns; its tokens stay reachable.
    assert!(
        flat.contains("herdr-mise--diagnostic")
            && flat.contains("HERDR_SOCKET_PATH")
            && flat.contains("StartHerdr"),
        "recovery command was not reachable: {visible}"
    );
    let wide = text(&render_help(&table, 120, 24, 0, Some(&selected)));
    assert!(
        wide.contains("herdr-mise --diagnostic"),
        "help lost the recovery command: {wide}"
    );

    // Keyboard close returns to the blocked station status.
    let mut nav = super::super::Navigation {
        selected: Some(selected.clone()),
        overlay: super::super::Overlay::Help(scroll),
        ..Default::default()
    };
    assert!(!nav.key(KeyCode::Esc, &table, &CancellationToken::new()));
    assert!(nav.help_scroll().is_none());
    assert_eq!(nav.selection(), Some(selected.as_str()));
    let closed = text(&render(&table, 20, 12, 0));
    assert!(closed.contains("BLOCKED"), "{closed}");
    assert!(closed.contains("Herdr socket unavailable"), "{closed}");

    table.apply(AgentStateEvent::Snapshot {
        version: 1,
        mode: AppMode::Live,
        source_status: SourceStatus::Connected,
        source_diagnostic: None,
        agents: table.agents().cloned().collect(),
        workspaces: None,
    });
    let mut recovered = String::new();
    scroll = 0;
    for _ in 0..80 {
        let buffer = render_help(&table, 20, 12, scroll, Some(&selected));
        let row = (1..19)
            .map(|x| buffer.cell((x, 1)).unwrap().symbol())
            .collect::<String>();
        recovered.push_str(row.trim_end());
        super::super::scroll_help(KeyCode::Down, &mut scroll);
    }
    let recovered = recovered.replace(' ', "");
    assert!(
        recovered.contains(&pane) && recovered.contains(&workspace),
        "{recovered}"
    );
    assert!(
        recovered.contains("Firstconnection:startHerdr"),
        "{recovered}"
    );
    for stale in [
        "HERDR_SOCKET_PATH",
        "herdr-mise--diagnostic",
        "socketunavailable",
    ] {
        assert!(!recovered.contains(stale), "{recovered}");
    }
    let closed = text(&render(&table, 20, 12, 0));
    assert!(
        closed.contains("BLO") && closed.contains("Connected to Herdr"),
        "{closed}"
    );
}

#[test]
fn responsive_boundaries_and_compact_fallback_are_rendered() {
    let three = live_table(
        (0..3)
            .map(|i| record(&i.to_string(), AgentState::Working))
            .collect(),
    );
    let minimum = text(&render(&three, 80, 24, 0));
    assert_eq!(minimum.matches("· FIRE").count(), 3);
    let six = live_table(
        (0..6)
            .map(|i| record(&i.to_string(), AgentState::Idle))
            .collect(),
    );
    let full = text(&render(&six, 110, 40, 0));
    assert_eq!(full.matches("· PREP").count(), 6);
    let fallback = text(&render(&three, 79, 24, 0));
    assert!(fallback.contains("Kitchen status"));
    let fallback = text(&render(&three, 80, 23, 0));
    assert!(fallback.contains("Kitchen status"));
    assert!(!fallback.contains("· FIRE"));
}

#[test]
fn xterm_scene_emits_only_indexed_handoff_colors_and_rendered_accent_pairs() {
    let agents = (0..6)
        .map(|index| {
            let mut agent = record(&index.to_string(), AgentState::Idle);
            agent.accent_index = index;
            agent
        })
        .collect();
    let buffer = render(&live_table(agents), 110, 40, 0);
    assert!(buffer.content.iter().all(|cell| {
        matches!(cell.fg, Color::Reset | Color::Indexed(_))
            && matches!(cell.bg, Color::Reset | Color::Indexed(_))
    }));
    let emitted = buffer
        .content
        .iter()
        .flat_map(|cell| [cell.fg, cell.bg])
        .collect::<Vec<_>>();
    for expected in theme::ACCENTS[..6].iter().chain(&theme::ACCENT_DIMS[..6]) {
        assert!(emitted.contains(expected), "missing rendered {expected:?}");
    }
    for expected in [
        theme::BG,
        theme::PANEL,
        theme::FRAME,
        theme::TEXT,
        theme::DIM,
        theme::STEEL_LO,
        theme::WALL,
        theme::FLOOR,
        theme::SEAM,
        theme::CONTACT_SHADOW,
        theme::COAT,
        theme::SKIN,
        theme::PANTS,
        theme::BOOT,
        theme::BRASS,
        theme::BOARD,
    ] {
        assert!(emitted.contains(&expected), "missing rendered {expected:?}");
    }
}

#[test]
fn ended_moves_to_board_and_truthful_status_survives() {
    let mut table = live_table(vec![record("a", AgentState::Done)]);
    table.apply(AgentStateEvent::Delta {
        version: 1,
        mode: AppMode::Live,
        operation: DeltaOperation::upsert(record("a", AgentState::Ended)),
    });
    let output = text(&render(&table, 80, 24, 4));
    assert!(output.contains("86 BOARD"));
    assert!(output.contains("COOK A"));
    assert!(output.contains("Waiting for agents"));

    let fixture = serde_json::from_str::<AgentStateEvent>(include_str!(
        "../../../../protocol/fixtures/snapshot.v1.json"
    ))
    .unwrap();
    let mut fixture_agent = match &fixture {
        AgentStateEvent::Snapshot { agents, .. } => agents[0].clone(),
        _ => unreachable!(),
    };
    let mut fixture_table = AgentTable::default();
    fixture_table.apply(fixture);
    fixture_agent.state = AgentState::Ended;
    fixture_table.apply(AgentStateEvent::Delta {
        version: 1,
        mode: AppMode::Live,
        operation: DeltaOperation::upsert(fixture_agent.clone()),
    });
    let buffer = render(&fixture_table, 80, 24, 4);
    let rows = buffer
        .content
        .chunks(80)
        .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
        .collect::<Vec<_>>();
    assert_eq!(
        rows[4].chars().skip(54).take(22).collect::<String>(),
        "COOK         MISE TIME"
    );
    assert_eq!(
        rows[5].chars().skip(54).take(22).collect::<String>(),
        "REFACTOR-AGE     15:01"
    );

    fixture_agent.id = "zero-runtime".into();
    fixture_agent.name = "zero".into();
    fixture_agent.session.runtime_ms = 0;
    fixture_agent.session.tickets = 0;
    fixture_table.apply(AgentStateEvent::Delta {
        version: 1,
        mode: AppMode::Live,
        operation: DeltaOperation::upsert(fixture_agent),
    });
    let buffer = render(&fixture_table, 80, 24, 4);
    let zero_row = buffer.content.chunks(80).nth(5).unwrap();
    assert_eq!(
        zero_row
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>()
            .chars()
            .skip(54)
            .take(22)
            .collect::<String>(),
        "ZERO                 —"
    );

    let mut demo = AgentTable::default();
    demo.apply(AgentStateEvent::Snapshot {
        version: 1,
        mode: AppMode::Demo,
        source_status: SourceStatus::UnsupportedProtocol,
        source_diagnostic: Some(SourceDiagnostic {
            observed_protocol: 23,
            supported_protocols: vec![17, 19, 20, 21, 22],
            next_action: "upgrade Herdr, then retry".into(),
        }),
        agents: vec![],
        workspaces: None,
    });
    let output = text(&render(&demo, 110, 40, 0));
    assert!(output.contains("MISE — DEMO SERVICE"));
    assert!(output.contains("Mock feed"));
    assert!(output.contains("Nothing here is real"));
}

#[test]
fn scene_strips_c0_c1_del_from_herdr_strings() {
    let mut fixture = serde_json::from_str::<AgentStateEvent>(include_str!(
        "../../../../protocol/fixtures/snapshot.v1.json"
    ))
    .unwrap();
    let tainted = "\x1b[31m\u{9b}\x7fSAFE";
    let AgentStateEvent::Snapshot {
        source_status,
        source_diagnostic,
        agents,
        ..
    } = &mut fixture
    else {
        unreachable!()
    };
    *source_status = SourceStatus::UnsupportedProtocol;
    *source_diagnostic = Some(SourceDiagnostic {
        observed_protocol: 23,
        supported_protocols: vec![20],
        next_action: tainted.into(),
    });
    agents[0].name = tainted.into();
    agents[0].model = tainted.into();
    agents[0].workspace = format!("/work/{tainted}");
    agents[0].state = AgentState::Blocked;
    let ended = agents[0].clone();
    let mut table = AgentTable::default();
    table.apply(fixture);

    let output = text(&render_selected(&table, 110, 40, 0, Some("agent-01")));
    assert!(output.contains("[31mSAFE"));
    assert!(['\x1b', '\u{9b}', '\x7f']
        .into_iter()
        .all(|character| !output.contains(character)));

    let mut ended = ended;
    ended.state = AgentState::Ended;
    table.apply(AgentStateEvent::Delta {
        version: 1,
        mode: AppMode::Live,
        operation: DeltaOperation::upsert(ended),
    });
    let output = text(&render(&table, 80, 24, 0));
    assert!(output.contains("[31MS"));
    assert!(['\x1b', '\u{9b}', '\x7f']
        .into_iter()
        .all(|character| !output.contains(character)));

    let output = text(&render_freezer(&table, 80, 24));
    assert!(output.contains("[31MSAFE"));
    assert!(['\x1b', '\u{9b}', '\x7f']
        .into_iter()
        .all(|character| !output.contains(character)));
}

#[test]
fn kitchen_and_freezer_stay_separate_and_respect_reduced_motion() {
    let event = serde_json::from_str::<AgentStateEvent>(include_str!(
        "../../../../protocol/fixtures/snapshot.v1.json"
    ))
    .unwrap();
    let agents = match &event {
        AgentStateEvent::Snapshot { agents, .. } => agents.clone(),
        _ => unreachable!(),
    };
    let mut table = AgentTable::default();
    table.apply(event);

    for (width, height) in [(160, 24), (80, 48)] {
        let buffer = render_view(&table, width, height, 9, None, SceneView::Kitchen, false);
        let output = text(&buffer);
        assert!(output.contains("MISE — LIVE"));
        assert!(!output.contains("WALK-IN FREEZER"));
    }

    let kitchen_zero = render_view(&table, 80, 24, 0, None, SceneView::Kitchen, true);
    let kitchen_nine = render_view(&table, 80, 24, 9, None, SceneView::Kitchen, true);
    assert_eq!(kitchen_zero, kitchen_nine);
    assert_eq!(
        render_view(&table, 79, 23, 0, None, SceneView::Kitchen, true),
        render_view(&table, 79, 23, 9, None, SceneView::Kitchen, true)
    );

    let freezer_zero = render_view(&table, 80, 24, 0, None, SceneView::Freezer, false);
    let freezer_nine = render_view(&table, 80, 24, 9, None, SceneView::Freezer, false);
    assert_ne!(freezer_zero, freezer_nine);
    let ids = table
        .board()
        .iter()
        .map(|entry| entry.id.as_str())
        .collect::<Vec<_>>();
    let freezer_layout = compute_freezer_layout(80, 48, &ids).unwrap();
    let snow_x = theme::FREEZER_SNOW_X_INSET;
    let snow_top = theme::FREEZER_RACK_MARGIN_Y / 2;
    let snow_bottom = freezer_layout.floor.y.div_ceil(2);
    for (index, (at_zero, at_nine)) in freezer_zero
        .content
        .iter()
        .zip(&freezer_nine.content)
        .enumerate()
    {
        if at_zero != at_nine {
            let x = index as u16 % 80;
            let y = index as u16 / 80;
            assert!(x >= snow_x && x < 80 - snow_x);
            assert!(y >= snow_top && y < snow_bottom);
        }
    }
    assert_eq!(
        render_view(&table, 80, 24, 0, None, SceneView::Freezer, true),
        render_view(&table, 80, 24, 9, None, SceneView::Freezer, true)
    );

    let mut blocked = agents[0].clone();
    blocked.state = AgentState::Blocked;
    let blocked = live_table(vec![blocked]);
    let output = text(&render_view(
        &blocked,
        160,
        48,
        9,
        Some("agent-01"),
        SceneView::Kitchen,
        false,
    ));
    assert!(output.contains("BLOCKED"));
    assert!(output.contains("Workspace:"));
}

#[test]
fn tui_sanitizes_external_strings_without_obscuring_status() {
    let event = serde_json::from_str::<AgentStateEvent>(include_str!(
        "../../../../protocol/fixtures/snapshot.v1.json"
    ))
    .unwrap();
    let mut agents = match event {
        AgentStateEvent::Snapshot { agents, .. } => agents,
        _ => unreachable!(),
    };
    agents[0].id.push('\u{1b}');
    agents[0].name.push_str("\u{1b}live");
    agents[0].model.push('\u{1b}');
    agents[0].workspace.push('\u{1b}');
    agents[0].workspace.push_str(&"/料理🥘".repeat(100));
    agents[0]
        .pane_id
        .as_mut()
        .unwrap()
        .push_str(&"-料理🥘".repeat(100));
    agents[0].state = AgentState::Blocked;
    agents[1].id.push('\u{1b}');
    agents[1].name.push_str("\u{1b}ended");
    agents[1].model.push('\u{1b}');
    agents[1].workspace.push('\u{1b}');
    agents[1].state = AgentState::Ended;
    let selected_id = agents[0].id.clone();
    let mut table = AgentTable::default();
    table.apply(AgentStateEvent::Snapshot {
        version: 1,
        mode: AppMode::Demo,
        source_status: SourceStatus::UnsupportedProtocol,
        source_diagnostic: Some(SourceDiagnostic {
            observed_protocol: 23,
            supported_protocols: vec![19, 20],
            next_action: "upgrade\u{1b} now".into(),
        }),
        agents,
        workspaces: None,
    });

    for (width, height, scene_view) in [
        (79, 23, SceneView::Kitchen),
        (80, 24, SceneView::Kitchen),
        (160, 24, SceneView::Kitchen),
        (80, 24, SceneView::Freezer),
    ] {
        let buffer = render_view_with_warning(
            &table,
            width,
            height,
            9,
            Some(&selected_id),
            scene_view,
            false,
            Some("bind\u{1b} warning"),
        );
        assert!(buffer
            .content
            .iter()
            .all(|cell| !cell.symbol().chars().any(char::is_control)));
        let output = text(&buffer);
        assert!(output.contains("MISE — DEMO SERVICE"), "{output}");
        assert!(output.contains("Herdr protocol is unsupported"), "{output}");

        assert!(
            output.contains("herdr-mise") && output.contains("--diagnostic"),
            "{output}"
        );
    }
}
