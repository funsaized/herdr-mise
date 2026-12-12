use ratatui::{
    buffer::CellWidth,
    layout::{Constraint, Layout, Rect},
    style::{Modifier, Style},
    text::Line,
    widgets::{Block, Borders, Cell, Paragraph, Row, Table, Wrap},
    Frame,
};
use time::{format_description::well_known::Rfc3339, macros::format_description, UtcDateTime};
use unicode_segmentation::UnicodeSegmentation;

use super::{
    scene::Screen,
    state::{AgentTable, BoardEntry, BOARD_CAP},
    theme, HitRegion, Scope, KEY_ALL, KEY_ESC_CLOSE, KEY_QUIT, KEY_SCOPE,
};
use crate::protocol::{AgentRecord, AgentState, AppMode, SourceDiagnostic, SourceStatus};

pub(super) fn sanitize_external(value: &str) -> String {
    value
        .chars()
        .filter(|character| !character.is_control())
        .collect()
}

/// Skip shortcuts that do not fit so a shorter one can still be shown.
pub(super) fn push_shortcut(line: &mut String, remaining: &mut usize, key: &str) {
    let separator = if line.is_empty() { "" } else { " · " };
    let size = separator.chars().count() + display_width(key);
    if size <= *remaining {
        line.push_str(separator);
        line.push_str(key);
        *remaining -= size;
    }
}

pub(crate) fn draw_service_recap(
    frame: &mut Frame<'_>,
    table: &AgentTable,
    scope: &Scope,
    now_ms: i64,
    offset: usize,
) -> usize {
    let selected = scope.label.as_ref().map(|_| scope.id.as_deref());
    let (summary, rows) = table.recap().evaluate(selected, now_ms);
    let label = match (scope.id.as_deref(), scope.label.as_deref()) {
        (Some(id), Some(label)) => workspace_label(
            id,
            label,
            table
                .recap_workspaces()
                .iter()
                .map(|workspace| workspace.label.as_str()),
        ),
        (None, Some(_)) => "Unavailable identity".into(),
        _ => "All".into(),
    };
    let area = frame.area();
    let width = area.width.saturating_sub(2).max(1) as usize;
    let title = status_title(&table.mode(), table.source_status());
    let mut lines = vec![format!(
        "{title} · {}",
        compact_text(&label, width.saturating_sub(display_width(title) + 3))
    )];
    if table.mode() != AppMode::Live || table.disconnected() || table.agents().next().is_none() {
        lines.push(source_condition(
            &table.mode(),
            table.source_status(),
            table.source_diagnostic(),
            table.agents().count(),
        ));
    }
    let wait = |value: Option<u64>| value.map_or_else(|| "—".into(), format_duration);
    let median = |ms: Option<f64>| wait(ms.map(|value| value as u64));
    lines.extend([
        format!(
            "Observed time blocked: {}",
            format_duration(summary.blocked_ms)
        ),
        "Across cooks · Cause unverified".into(),
        format!(
            "Working {} · Median {} · Worst {}",
            format_duration(summary.working_ms),
            median(summary.median_wait_ms),
            wait(summary.worst_wait_ms),
        ),
        format!(
            "Waits {} · Plated {} · 86'd {}",
            summary.blocked_occurrences, summary.plated_count, summary.ended_count
        ),
        format!(
            "Started {}",
            summary
                .start_ms
                .and_then(format_recap_start)
                .unwrap_or_else(|| "Unavailable".into())
        ),
    ]);
    if summary.partial {
        lines.push("Partial / provisional".into());
    }
    if summary.interrupted {
        lines.push("Interrupted gap".into());
    }
    if summary.truncated {
        lines.push("Retained window truncated".into());
    }

    // Leave room for at least two scrollable lines. Use named values when
    // even the table heading would scroll off the screen.
    let available = area.height.saturating_sub(2) as usize;
    let mut lines: Vec<_> = lines
        .iter()
        .flat_map(|line| wrap_text(line, width))
        .collect();
    let columns = " Blocked  Working   Median    Worst  Waits Plated  86'd";
    let name_width = width.saturating_sub(columns.len());
    let wide = name_width >= 20 && lines.len() + 3 <= available;
    if wide {
        lines.push(format!("{:<name_width$}{columns}", "Cook · ID"));
    }
    let pinned = lines.len().min(available.saturating_sub(2).max(1));
    let mut rendered_rows = lines.split_off(pinned);
    let available = available.saturating_sub(pinned);
    let mixed = rows.iter().any(|row| !row.summary.partial);
    for row in rows {
        let name = sanitize_external(&row.name);
        let id = sanitize_external(&row.id);
        let stats = row.summary;
        let partial = if mixed && stats.partial {
            " · partial"
        } else {
            ""
        };
        let blocked = format_duration(stats.blocked_ms);
        let working = format_duration(stats.working_ms);
        let (budget, detail) = if wide {
            let budget = name_width.saturating_sub(display_width(&id) + 3 + display_width(partial));
            let detail = format!(
                "{blocked:>8} {working:>8} {:>8} {:>8} {:>6} {:>6} {:>5}",
                median(stats.median_wait_ms),
                wait(stats.worst_wait_ms),
                stats.blocked_occurrences,
                stats.plated_count,
                stats.ended_count
            );
            (if budget == 0 { name_width / 2 } else { budget }, detail)
        } else {
            (width / 2, format!("Blocked {blocked} · Working {working}"))
        };
        let name = compact_text(&name, budget.max(1));
        let identity = format!("{name} · {id}{partial}");
        let room = width.saturating_sub(display_width(&identity));
        let detail = detail.trim_start();
        if detail.chars().count() < room {
            rendered_rows.push(format!("{identity}{detail:>room$}"));
        } else {
            rendered_rows.extend(wrap_text(&identity, width));
            rendered_rows.extend(wrap_text(&format!("{detail:>width$}"), width));
        }
    }
    // Scroll rendered lines, not agents: a single identity can exceed the viewport.
    let offset = offset.min(rendered_rows.len().saturating_sub(available.max(1)));
    lines.extend(rendered_rows.into_iter().skip(offset).take(available));
    let text = lines.into_iter().map(Line::from).collect::<Vec<_>>();
    let mut footer = String::new();
    let mut remaining = width;
    for key in [KEY_ESC_CLOSE, "↑↓ scroll", KEY_SCOPE, KEY_ALL, KEY_QUIT] {
        push_shortcut(&mut footer, &mut remaining, key);
    }
    frame.render_widget(
        Paragraph::new(text).block(
            Block::default()
                .title(" SERVICE RECAP ")
                .title_bottom(footer)
                .borders(Borders::ALL),
        ),
        frame.area(),
    );
    offset
}

fn format_recap_start(ms: i64) -> Option<String> {
    let timestamp = UtcDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000).ok()?;
    let format =
        format_description!("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z");
    timestamp.format(format).ok()
}

#[cfg(test)]
mod recap_view_tests {
    use super::*;
    use crate::protocol::{
        AgentRecord, AgentState, AgentStateEvent, AppMode, SessionStats, SourceStatus,
    };
    use ratatui::{backend::TestBackend, Terminal};

    pub(super) fn check_recap_view() {
        let agent = AgentRecord {
            id: "id\u{1b}".into(),
            name: "cook\nALERT".into(),
            state: AgentState::Blocked,
            state_known: None,
            state_entered_at: "2026-01-01T00:00:00Z".into(),
            workspace_id: Some("ws".into()),
            workspace: "/secret/full/path\nroot".into(),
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
        let mut table = AgentTable::default();
        table.apply_at(
            AgentStateEvent::Snapshot {
                version: 1,
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                source_diagnostic: None,
                agents: vec![agent],
                workspaces: Some(vec![crate::protocol::WorkspaceRecord {
                    id: "ws".into(),
                    label: "C:\\secret\\kitchen\nALERT".into(),
                }]),
            },
            1250,
        );
        let scope = Scope {
            id: Some("ws".into()),
            label: Some("C:\\secret\\kitchen\nALERT".into()),
        };
        for width in [36, 100] {
            let mut terminal = Terminal::new(TestBackend::new(width, 18)).unwrap();
            terminal
                .draw(|frame| {
                    draw_service_recap(frame, &table, &scope, 2000, 0);
                })
                .unwrap();
            let buffer = terminal.backend().buffer();
            let text = buffer
                .content()
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>();
            assert!(text.contains("Observed time blocked"));
            assert!(text.contains("Cause unverified"));
            assert!(text.contains("Started 1970-01-01T00:00:01.250Z"), "{text}");
            assert!(text.contains("Partial / provisional"));
            assert!(!text.contains("secret"));
            assert!(!text.contains("\n"));
            assert!(!text.contains("\u{1b}"));
        }
        table.gap_at(3000);
        let mut narrow = Terminal::new(TestBackend::new(36, 18)).unwrap();
        narrow
            .draw(|frame| {
                draw_service_recap(frame, &table, &scope, 4000, 0);
            })
            .unwrap();
        let text = narrow
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(text.contains("Interrupted gap"), "{text}");
        assert!(text.contains("Cause unverified"), "{text}");
        assert!(text.contains("Partial / provisional"), "{text}");

        let mut duplicate = AgentTable::default();
        duplicate.apply_at(
            AgentStateEvent::Snapshot {
                version: 1,
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                source_diagnostic: None,
                agents: vec![],
                workspaces: Some(vec![
                    crate::protocol::WorkspaceRecord {
                        id: "pantry-a".into(),
                        label: "/a/pantry".into(),
                    },
                    crate::protocol::WorkspaceRecord {
                        id: "pantry-b".into(),
                        label: "/b/pantry".into(),
                    },
                ]),
            },
            1000,
        );
        let mut first = table.agents().next().unwrap().clone();
        first.id = "first".into();
        first.name = "first".into();
        first.workspace_id = Some("pantry-a".into());
        let mut second = first.clone();
        second.id = "second".into();
        second.name = "second".into();
        second.workspace_id = Some("pantry-b".into());
        duplicate.apply_at(
            AgentStateEvent::Snapshot {
                version: 1,
                mode: AppMode::Live,
                source_status: SourceStatus::Connected,
                source_diagnostic: None,
                agents: vec![first, second],
                workspaces: Some(vec![
                    crate::protocol::WorkspaceRecord {
                        id: "pantry-a".into(),
                        label: "/a/pantry".into(),
                    },
                    crate::protocol::WorkspaceRecord {
                        id: "pantry-b".into(),
                        label: "/b/pantry".into(),
                    },
                ]),
            },
            2000,
        );
        for (id, expected) in [("pantry-a", "first"), ("pantry-b", "second")] {
            let mut terminal = Terminal::new(TestBackend::new(80, 18)).unwrap();
            terminal
                .draw(|frame| {
                    draw_service_recap(
                        frame,
                        &duplicate,
                        &Scope {
                            id: Some(id.into()),
                            label: Some(format!("/{id}/pantry")),
                        },
                        3000,
                        0,
                    );
                })
                .unwrap();
            let text = terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>();
            assert!(text.contains(&format!("pantry ({id})")), "{text}");
            assert!(text.contains(expected), "{text}");
            assert!(
                !text.contains(if id == "pantry-a" { "second" } else { "first" }),
                "{text}"
            );
            assert!(!text.contains("/pantry"), "{text}");
        }

        let render_status = |mode, source_status, source_diagnostic, width| {
            let mut table = AgentTable::default();
            table.apply_at(
                AgentStateEvent::Snapshot {
                    version: 1,
                    mode,
                    source_status,
                    source_diagnostic,
                    agents: vec![],
                    workspaces: None,
                },
                1000,
            );
            let mut terminal = Terminal::new(TestBackend::new(width, 18)).unwrap();
            terminal
                .draw(|frame| {
                    draw_service_recap(frame, &table, &Scope::default(), 2000, 0);
                })
                .unwrap();
            terminal
                .backend()
                .buffer()
                .content()
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>()
        };
        for width in [36, 160] {
            let demo = render_status(AppMode::Demo, SourceStatus::UnavailableSocket, None, width);
            assert!(demo.contains("DEMO SERVICE"));
            assert!(demo.contains("Mock feed"));
            assert!(demo.contains("Nothing here is real"));
            assert!(demo.contains("Herdr socket unavailable"), "{demo}");
            let failed = render_status(AppMode::Live, SourceStatus::Timeout, None, width);
            assert!(failed.contains("Herdr did not respond in time"));
        }
        let empty = render_status(AppMode::Live, SourceStatus::Connected, None, 160);
        assert!(empty.contains("Waiting for agents — start one in herdr"));
        let unsupported = render_status(
            AppMode::Live,
            SourceStatus::UnsupportedProtocol,
            Some(crate::protocol::SourceDiagnostic {
                observed_protocol: 42,
                supported_protocols: vec![1, 2],
                next_action: "Upgrade Herdr".into(),
            }),
            160,
        );
        for expected in [
            "Herdr protocol is unsupported",
            "observed 42",
            "supported: 1, 2",
            "Upgrade Herdr",
        ] {
            assert!(
                unsupported.contains(expected),
                "missing {expected}: {unsupported}"
            );
        }
    }

    #[test]
    fn recap_agent_identity_survives_churn_and_scrolling() {
        let record = |id: &str, state: AgentState| AgentRecord {
            id: id.into(),
            name: "shared\u{1b}name-that-wraps-across-lines".into(),
            state,
            state_known: Some(true),
            state_entered_at: "2026-01-01T00:00:00Z".into(),
            workspace_id: Some("ws".into()),
            workspace: "/private/kitchen".into(),
            pane_id: None,
            agent_kind: None,
            progress: None,
            accent_index: 0,
            model: String::new(),
            session: SessionStats {
                runtime_ms: 0,
                tickets: 0,
                tickets_available: None,
            },
        };
        let snapshot = |agents: Vec<AgentRecord>| AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents,
            workspaces: Some(vec![crate::protocol::WorkspaceRecord {
                id: "ws".into(),
                label: "Kitchen".into(),
            }]),
        };
        let mut table = AgentTable::default();
        table.apply_at(
            snapshot(vec![
                record("dup\u{1b}00", AgentState::Blocked),
                record("dup\u{1b}01", AgentState::Working),
                record("dup\u{1b}02", AgentState::Blocked),
            ]),
            1_000,
        );
        table.apply_at(
            snapshot(vec![
                record("dup\u{1b}01", AgentState::Working),
                record("dup\u{1b}02", AgentState::Blocked),
                record("dup\u{1b}03", AgentState::Blocked),
            ]),
            1_100,
        );
        table.apply_at(
            snapshot(vec![
                record("dup\u{1b}01", AgentState::Working),
                record("dup\u{1b}02", AgentState::Blocked),
                record("dup\u{1b}03", AgentState::Blocked),
                record("dup\u{1b}04", AgentState::Blocked),
            ]),
            1_200,
        );
        let render_rows = |table: &AgentTable, width: u16, height: u16, offset: usize| {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            terminal
                .draw(|frame| {
                    draw_service_recap(frame, table, &Scope::default(), 2_000, offset);
                })
                .unwrap();
            let buffer = terminal.backend().buffer();
            let content = buffer
                .content()
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>();
            content
                .chars()
                .collect::<Vec<_>>()
                .chunks(width as usize)
                .map(|row| {
                    let inner = row.get(1..row.len().saturating_sub(1)).unwrap_or_default();
                    inner.iter().collect::<String>().trim_end().to_string()
                })
                .collect::<Vec<_>>()
        };
        let flatten = |rows: &[String]| {
            rows.join("")
                .chars()
                .filter(|character| !character.is_whitespace())
                .collect::<String>()
        };
        for width in 20..=80 {
            let lines = render_rows(&table, width, 12, 0);
            let footer = lines.last().unwrap().trim_matches(['─', ' ']);
            assert!(footer.contains("Esc"), "{width}: {footer}");
            for key in footer.split(" · ") {
                assert!(
                    matches!(
                        key,
                        "↑↓ scroll" | "Esc close" | "w scope" | "a all" | "q quit"
                    ),
                    "{width}: {footer}"
                );
            }
        }
        // A short pane must not spend its entire height on recap headings.
        let compact = flatten(&render_rows(&table, 50, 12, 0));
        assert!(compact.contains("dup00"), "{compact}");
        assert!(
            compact.contains("Blocked") || compact.contains("blocked"),
            "{compact}"
        );
        let last = flatten(&render_rows(&table, 50, 12, usize::MAX));
        assert!(last.contains("dup04"), "{last}");
        let mut short_table = AgentTable::default();
        let short = ["28", "32", "38"].map(|id| AgentRecord {
            name: "Codex".into(),
            ..record(id, AgentState::Blocked)
        });
        short_table.apply_at(snapshot(short.into()), 1_000);
        let short = render_rows(&short_table, 50, 12, 0);
        for id in ["28", "32", "38"] {
            assert!(
                short
                    .iter()
                    .any(|line| line.contains(&format!("Codex · {id}"))
                        && line.contains("Blocked 1s")
                        && line.contains("Working 0s")),
                "{short:?}"
            );
        }
        let sanitized_name = "sharedname-that-wraps-across-lines";
        // The full roster fits at the old height. Exercise scrolling with
        // only four content lines remaining below the compact summary.
        let all = render_rows(&table, 100, 18, 0);
        assert!(flatten(&all).contains("dup04"));
        assert!(flatten(&all).contains("dup00"));
        let wide = flatten(&render_rows(&table, 100, 14, 0));
        for id in ["dup00", "dup01", "dup02", "dup03"] {
            assert!(wide.contains(id), "missing {id}: {wide}");
        }
        assert!(!wide.contains("dup04"), "{wide}");
        assert!(wide.contains(sanitized_name), "{wide}");
        let wide_scrolled = flatten(&render_rows(&table, 100, 14, 2));
        assert!(!wide_scrolled.contains("dup00"), "{wide_scrolled}");
        assert!(wide_scrolled.contains("dup04"), "{wide_scrolled}");
        let narrow = flatten(&render_rows(&table, 40, 13, 0));
        assert!(narrow.contains("dup00"), "{narrow}");
        assert!(narrow.contains("dup01"), "{narrow}");
        assert!(!narrow.contains("dup02"), "{narrow}");
        let narrow_scrolled = flatten(&render_rows(&table, 40, 13, 1));
        assert!(narrow_scrolled.contains("dup01"), "{narrow_scrolled}");
        assert!(!narrow_scrolled.contains("dup00"), "{narrow_scrolled}");

        // A stable id wider than the layout must survive wrapping, narrow and wide.
        let long_id = format!("stable\u{1b}identity-{}", "x".repeat(120));
        let sanitized_long_id = format!("stableidentity-{}", "x".repeat(120));
        let mut long_table = AgentTable::default();
        long_table.apply_at(snapshot(vec![record(&long_id, AgentState::Blocked)]), 1_000);
        for width in [40_u16, 100] {
            let rendered = flatten(&render_rows(&long_table, width, 30, 0));
            assert!(
                rendered.contains(&sanitized_long_id),
                "width {width}: {rendered}"
            );
            assert!(!rendered.contains('\u{1b}'), "width {width}: {rendered}");
        }
        // Wrapped IDs get their own lines. Values stay under the same headings.
        let wide = render_rows(&long_table, 100, 30, 0);
        let heading = wide
            .iter()
            .find(|line| line.starts_with("Cook · ID"))
            .unwrap();
        let column_end = heading.find("Blocked").unwrap() + "Blocked".len();
        assert!(
            wide.iter()
                .any(|line| line.get(..column_end).is_some_and(|s| s.trim() == "1s")),
            "{wide:?}"
        );
        // A row taller than the viewport still shows its head instead of vanishing.
        let cramped = flatten(&render_rows(&long_table, 40, 13, 0));
        assert!(cramped.contains(&sanitized_long_id[..24]), "{cramped}");
        let full_rows = render_rows(&long_table, 40, 30, 0);
        let observation_start = full_rows
            .iter()
            .position(|row| row.contains("stableidentity"))
            .unwrap();
        let expected_lines = &full_rows[observation_start..]
            .iter()
            .take_while(|row| !row.is_empty() && !row.contains('└'))
            .cloned()
            .collect::<Vec<_>>();
        let mut inspected = Vec::new();
        let last_offset = expected_lines.len().saturating_sub(4);
        for offset in 0..=8 {
            let rows = render_rows(&long_table, 40, 13, offset);
            let visible = &rows[observation_start..rows.len() - 1];
            assert!(
                visible.iter().any(|line| !line.is_empty()),
                "offset {offset}: {rows:?}"
            );
            let start = offset.min(last_offset);
            assert_eq!(visible, &expected_lines[start..start + 4]);
            for line in visible {
                assert!(!line.chars().any(char::is_control), "{line}");
            }
            if offset < last_offset {
                inspected.push(visible[0].clone());
            }
            if offset == last_offset {
                inspected.extend_from_slice(visible);
            }
        }
        assert!(
            flatten(&inspected).contains(&sanitized_long_id),
            "{inspected:?}"
        );
        assert!(
            inspected.iter().any(|line| line.contains("Blocked")),
            "{inspected:?}"
        );
        assert_eq!(
            render_rows(&long_table, 40, 13, 8),
            render_rows(&long_table, 40, 13, usize::MAX)
        );
        let mut terminal = Terminal::new(TestBackend::new(40, 13)).unwrap();
        let mut offset = usize::MAX;
        terminal
            .draw(|frame| {
                offset = draw_service_recap(frame, &long_table, &Scope::default(), 2_000, offset);
            })
            .unwrap();
        assert_eq!(offset, last_offset);
        terminal
            .draw(|frame| {
                offset = draw_service_recap(
                    frame,
                    &long_table,
                    &Scope::default(),
                    2_000,
                    offset.saturating_sub(1),
                );
            })
            .unwrap();
        assert_eq!(offset, last_offset.saturating_sub(1));
        for rows in [
            render_rows(&table, 100, 14, 0),
            render_rows(&table, 100, 14, 2),
            render_rows(&table, 40, 13, 0),
            render_rows(&table, 40, 13, 1),
            render_rows(&long_table, 100, 30, 0),
            render_rows(&long_table, 40, 30, 0),
        ] {
            assert!(
                !rows
                    .iter()
                    .flat_map(|row| row.chars())
                    .any(char::is_control),
                "{rows:?}"
            );
        }
    }
}

pub(super) fn workspace_display_name(workspace: &str) -> &str {
    let value = workspace.trim();
    let bytes = value.as_bytes();
    let windows_root = bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2..].iter().all(|byte| matches!(byte, b'/' | b'\\'));
    if windows_root {
        return "Unavailable";
    }
    value
        .split(['/', '\\'])
        .rfind(|part| !part.is_empty())
        .unwrap_or("Unavailable")
}

fn workspace_label<'a>(id: &str, label: &str, others: impl Iterator<Item = &'a str>) -> String {
    let name = workspace_display_name(label);
    let duplicate = matches!(name, "All" | "Unavailable identity")
        || others
            .filter(|other| workspace_display_name(other) == name)
            .nth(1)
            .is_some();
    if duplicate {
        format!("{} ({})", sanitize_external(name), sanitize_external(id))
    } else {
        sanitize_external(name)
    }
}

fn available(value: Option<&str>) -> String {
    value
        .filter(|value| !value.trim().is_empty())
        .map(sanitize_external)
        .unwrap_or_else(|| "Unavailable".into())
}

/// Measure the same whole symbols and cells as ratatui, including joined emoji.
pub(super) fn display_width(value: &str) -> usize {
    value
        .graphemes(true)
        .map(|g| usize::from(g.cell_width()))
        .sum()
}

pub(super) fn take_width(value: &str, max_width: usize, from_end: bool) -> &str {
    let mut width = 0;
    let fits = |symbol: &&str| {
        width += usize::from(symbol.cell_width());
        width <= max_width
    };
    let symbols = value.graphemes(true);
    if from_end {
        let bytes: usize = symbols.rev().take_while(fits).map(str::len).sum();
        &value[value.len() - bytes..]
    } else {
        let bytes: usize = symbols.take_while(fits).map(str::len).sum();
        &value[..bytes]
    }
}

fn compact_text(value: &str, max_width: usize) -> String {
    if display_width(value) <= max_width {
        return value.into();
    }
    if max_width <= 1 {
        return take_width(value, max_width, true).into();
    }
    let content_width = max_width - 1;
    let head_width = content_width / 2;
    format!(
        "{}…{}",
        take_width(value, head_width, false),
        take_width(value, content_width - head_width, true)
    )
}

fn wrap_text(value: &str, width: usize) -> Vec<String> {
    let width = width.max(1);
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut used = 0_usize;
    for symbol in value.graphemes(true) {
        let cells = usize::from(symbol.cell_width());
        if used > 0 && used + cells > width {
            lines.push(std::mem::take(&mut current));
            used = 0;
        }
        current.push_str(symbol);
        used += cells;
    }
    lines.push(current);
    lines
}

pub(super) fn station_display_name(
    agent: &AgentRecord,
    agents: &[&AgentRecord],
    max_width: usize,
) -> String {
    let name = sanitize_external(&agent.name);
    let key = name.to_uppercase();
    let mut peers = agents
        .iter()
        .filter(|other| {
            other.id != agent.id && sanitize_external(&other.name).to_uppercase() == key
        })
        .peekable();
    if peers.peek().is_none() {
        return compact_text(&name, max_width);
    }

    let workspace = |a: &AgentRecord| sanitize_external(workspace_display_name(&a.workspace));
    let label = workspace(agent);
    let base = format!("{name} · {label}");
    let key = label.to_uppercase();
    if !peers.any(|other| workspace(other).to_uppercase() == key) {
        return compact_text(&base, max_width);
    }

    // If names still collide, the pane is more useful than fragments of both labels.
    let pane = sanitize_external(agent.pane_id.as_deref().unwrap_or(&agent.id));
    let suffix_width = 3 + display_width(&pane);
    for label in [base, name] {
        if display_width(&label) + suffix_width <= max_width {
            return format!("{label} · {pane}");
        }
    }
    compact_text(&pane, max_width)
}

pub(super) fn freezer_inspect_paragraph(
    entry: &BoardEntry,
    ordinal: usize,
    total: usize,
) -> Paragraph<'static> {
    let tickets = entry.session.tickets_text();
    Paragraph::new(vec![
        Line::from(format!("Retained session: {ordinal} of {total}")),
        Line::from(format!(
            "{} · {}",
            sanitize_external(&entry.name),
            entry.final_state.as_ref().map_or("UNKNOWN", state_label)
        )),
        Line::from(format!(
            "Mise runtime: {} · Tickets: {tickets}",
            format_duration(entry.session.runtime_ms)
        )),
    ])
    .wrap(Wrap { trim: false })
}

pub(super) fn freezer_inspect_height(
    entry: &BoardEntry,
    ordinal: usize,
    total: usize,
    width: u16,
) -> u16 {
    u16::try_from(freezer_inspect_paragraph(entry, ordinal, total).line_count(width.max(1)))
        .unwrap_or(u16::MAX)
}

pub(super) fn format_duration(milliseconds: u64) -> String {
    let seconds = milliseconds / 1_000;
    let minutes = seconds / 60;
    let hours = minutes / 60;
    if hours > 0 {
        format!("{hours}h {}m", minutes % 60)
    } else if minutes > 0 {
        format!("{minutes}m {}s", seconds % 60)
    } else {
        format!("{seconds}s")
    }
}

pub(super) fn elapsed_ms(agent: &AgentRecord, now: UtcDateTime) -> Option<u64> {
    let entered = UtcDateTime::parse(&agent.state_entered_at, &Rfc3339).ok()?;
    Some((now - entered).whole_milliseconds().max(0) as u64)
}

pub(super) fn service_lines(screen: &Screen<'_>) -> (String, String) {
    let table = screen.table;
    let scope = screen.navigation.scope.id.as_deref();
    if table.disconnected() {
        return ("Last known state · retrying".into(), String::new());
    }
    let summary = table.service_summary(scope);
    let attention = if let Some(oldest) = summary.blocked.first() {
        let name = compact_text(&sanitize_external(&oldest.name), 16);
        let pane = oldest
            .pane_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .map(|id| format!(" · {}", compact_text(&sanitize_external(id), 20)))
            .unwrap_or_default();
        let age = elapsed_ms(oldest, screen.now).map_or_else(|| "—".into(), format_duration);
        format!("{} blocked · {name}{pane} · {age}", summary.blocked.len())
    } else if table.blocked_elsewhere(scope) > 0 {
        "a all · b next blocked".into()
    } else {
        String::new()
    };
    let counts = [
        (summary.working, "working"),
        (summary.idle, "idle"),
        (summary.plated, "plated"),
        (summary.unknown, "unknown"),
    ]
    .into_iter()
    .filter(|(count, _)| *count > 0)
    .map(|(count, label)| format!("{count} {label}"))
    .collect::<Vec<_>>()
    .join(" · ");
    (attention, counts)
}

pub(super) fn service_line(screen: &Screen<'_>) -> String {
    let (attention, counts) = service_lines(screen);
    [attention, counts]
        .into_iter()
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

fn state_label(state: &AgentState) -> &'static str {
    match state {
        AgentState::Idle => "IDLE / PREPPING",
        AgentState::Working => "WORKING / ON THE FIRE",
        AgentState::Blocked => "BLOCKED / AT THE PASS",
        AgentState::Done => "DONE / PLATED",
        AgentState::Ended => "86'D / SESSION ENDED",
    }
}

fn record_state_label(agent: &AgentRecord) -> &'static str {
    agent
        .observed_state()
        .map_or("UNKNOWN / AT PREP", state_label)
}

fn source_status_text(status: &SourceStatus) -> &'static str {
    match status {
        SourceStatus::UnavailableSocket => "Herdr socket unavailable",
        SourceStatus::Timeout => "Herdr did not respond in time",
        SourceStatus::UnsupportedProtocol => "Herdr protocol is unsupported",
        SourceStatus::IncompatibleResponse => "Herdr returned an incompatible response",
        SourceStatus::Connected => "Connected to Herdr",
    }
}

fn status_title(mode: &AppMode, status: &SourceStatus) -> &'static str {
    match mode {
        AppMode::Demo => "MISE — DEMO SERVICE",
        AppMode::Live if *status == SourceStatus::Connected => "MISE — LIVE",
        AppMode::Live => "MISE — DISCONNECTED",
    }
}

fn status_lines(
    mode: AppMode,
    source_status: &SourceStatus,
    agent_count: usize,
) -> (String, String) {
    let title = status_title(&mode, source_status);
    let mut status = source_condition(&mode, source_status, None, agent_count);
    if let Some(step) = recovery_step(source_status) {
        status.push_str(&format!(" · {step} · ? help"));
    } else if mode == AppMode::Live && agent_count == 0 {
        status.push_str(" · ? help");
    }
    (title.into(), status)
}

fn diagnostic_text(status: &SourceStatus, diagnostic: Option<&SourceDiagnostic>) -> Option<String> {
    let diagnostic = diagnostic?;
    let action = sanitize_external(&diagnostic.next_action);
    match status {
        SourceStatus::UnsupportedProtocol => Some(format!(
            "observed {}; supported: {}; {action}",
            diagnostic.observed_protocol,
            diagnostic
                .supported_protocols
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", "),
        )),
        SourceStatus::IncompatibleResponse => Some(action),
        _ => None,
    }
}

/// Full factual source condition for surfaces without a help overlay (the
/// service recap). The concise status line drops detail that help carries.
fn source_condition(
    mode: &AppMode,
    source_status: &SourceStatus,
    diagnostic: Option<&SourceDiagnostic>,
    agent_count: usize,
) -> String {
    if *mode == AppMode::Live && source_status == &SourceStatus::Connected && agent_count == 0 {
        return "Waiting for agents — start one in herdr".into();
    }
    let status = source_status_text(source_status);
    let condition = diagnostic_text(source_status, diagnostic)
        .map_or_else(|| status.into(), |detail| format!("{status} — {detail}"));
    if *mode == AppMode::Demo {
        format!("Mock feed — Nothing here is real. {condition}")
    } else {
        condition
    }
}

/// The concrete next step shown with a concise source status. The full
/// source-specific advice lives in `source_help_lines` behind `?`, and the
/// step reuses the shipped `--diagnostic` command instead of a new entry point.
fn recovery_step(source_status: &SourceStatus) -> Option<&'static str> {
    match source_status {
        SourceStatus::UnavailableSocket => Some("start Herdr"),
        SourceStatus::Timeout => Some("retry"),
        SourceStatus::UnsupportedProtocol | SourceStatus::IncompatibleResponse => {
            Some("run herdr-mise --diagnostic")
        }
        SourceStatus::Connected => None,
    }
}

const DIAGNOSTIC_ADVICE: &str = "Run herdr-mise --diagnostic for a bounded local probe.";

/// Full source-specific advice for the help overlay: the paths, fallbacks, and
/// observed/supported detail that would crowd the status line.
pub(crate) fn source_help_lines(
    source_status: &SourceStatus,
    diagnostic: Option<&SourceDiagnostic>,
) -> Vec<String> {
    let source = format!("Source: {}", source_status_text(source_status));
    let fallback = match source_status {
        SourceStatus::Connected => return vec![source],
        SourceStatus::UnavailableSocket => {
            "Start Herdr. If you set HERDR_SOCKET_PATH, unset it or point it at the running socket."
        }
        SourceStatus::Timeout => "Confirm Herdr is running and responding, then retry.",
        SourceStatus::UnsupportedProtocol => {
            "Upgrade or downgrade Herdr to a supported release, then retry."
        }
        SourceStatus::IncompatibleResponse => {
            "Check terminal identities and Herdr configuration, then retry."
        }
    };
    let advice = diagnostic_text(source_status, diagnostic)
        .map_or_else(|| fallback.into(), |detail| format!("{detail}."));
    vec![source, advice, DIAGNOSTIC_ADVICE.into()]
}

pub(super) fn scoped_header(table: &AgentTable, scope: &Scope) -> (String, String) {
    let (title, status) = status_lines(table.mode(), table.source_status(), table.agents().count());
    let workspace = scope_summary(table, scope);
    if scope.id.is_some()
        && table.mode() == AppMode::Live
        && !table.disconnected()
        && table.agents().next().is_some()
    {
        (title, workspace)
    } else {
        (title, format!("{status} · {workspace}"))
    }
}

fn scope_summary(table: &AgentTable, scope: &Scope) -> String {
    let Some(id) = scope.id.as_deref() else {
        return "Workspace: All".into();
    };
    let current = table.workspace(id);
    let label = current
        .map(|workspace| workspace.label.as_str())
        .or(scope.label.as_deref())
        .filter(|label| !label.trim().is_empty())
        .unwrap_or(id);
    let name = workspace_label(
        id,
        label,
        table.workspaces().iter().map(|w| w.label.as_str()),
    );
    let mut summary = format!("Workspace: {}", compact_text(&name, 40));
    if current.is_none() {
        summary.push_str(" (unavailable)");
    } else if table.scoped_agents(Some(id)).next().is_none() {
        summary.push_str(" (empty)");
    }
    let blocked = table.blocked_elsewhere(Some(id));
    if blocked > 0 {
        summary.push_str(&format!(" · {blocked} blocked elsewhere"));
    }
    summary
}

fn stats_hit_regions(area: Rect, visible: &[&AgentRecord]) -> Vec<HitRegion> {
    visible
        .iter()
        .enumerate()
        .map(|(row, agent)| HitRegion {
            area: Rect::new(
                area.x + 1,
                area.y + 2 + row as u16,
                area.width.saturating_sub(2),
                1,
            ),
            agent_id: agent.id.clone(),
            table_row: true,
        })
        .collect()
}

pub(super) fn render_stats_table(
    frame: &mut Frame<'_>,
    area: Rect,
    agents: &[&AgentRecord],
    selected_id: Option<&str>,
    requested_offset: usize,
    now: UtcDateTime,
) -> (usize, Vec<HitRegion>) {
    let capacity = usize::from(area.height.saturating_sub(3));
    let mut offset = requested_offset.min(agents.len().saturating_sub(capacity));
    if capacity == 0 {
        offset = 0;
    } else if let Some(index) =
        selected_id.and_then(|id| agents.iter().position(|agent| agent.id == id))
    {
        if index < offset {
            offset = index;
        } else if index >= offset + capacity {
            offset = index + 1 - capacity;
        }
    }
    let end = (offset + capacity).min(agents.len());
    let visible = &agents[offset..end];
    let inner_width = area.width.saturating_sub(2);
    let (kind_width, mut pane_width, mut workspace_width, state_width, elapsed_width) =
        if inner_width >= theme::KITCHEN_TABLE_WIDE_COLUMNS_MIN_WIDTH {
            (11, 11, 16, 21, 9)
        } else if inner_width >= theme::KITCHEN_TABLE_MEDIUM_COLUMNS_MIN_WIDTH {
            (7, 7, 9, 21, 9)
        } else if inner_width >= theme::KITCHEN_TABLE_NARROW_COLUMNS_MIN_WIDTH {
            (7, 8, 9, 7, 7)
        } else if inner_width >= theme::KITCHEN_TABLE_COMPACT_COLUMNS_MIN_WIDTH {
            (5, 7, 5, 7, 7)
        } else if inner_width >= theme::KITCHEN_TABLE_PANE_MIN_WIDTH {
            (0, 7, 0, 7, 0)
        } else {
            (0, 0, 0, 7, 0)
        };
    let show_elapsed = inner_width >= theme::KITCHEN_TABLE_ELAPSED_MIN_WIDTH;
    let mut show_tickets = inner_width >= theme::KITCHEN_TABLE_TICKETS_MIN_WIDTH;
    let mut show_runtime = inner_width >= theme::KITCHEN_TABLE_RUNTIME_MIN_WIDTH;
    if inner_width >= theme::KITCHEN_TABLE_FULL_LOCATORS_MIN_WIDTH {
        // Give the roster's actual locators room before spending spare width on names.
        // The budget depends on the viewport and roster, never the selected row.
        let required_pane = agents
            .iter()
            .map(|agent| display_width(&available(agent.pane_id.as_deref())) as u16)
            .max()
            .unwrap_or(pane_width)
            .max(pane_width);
        let required_workspace = agents
            .iter()
            .map(|agent| display_width(&available(Some(&agent.workspace))) as u16)
            .max()
            .unwrap_or(workspace_width)
            .max(workspace_width);
        let fixed = 2 + kind_width + state_width + 5 + 12 + elapsed_width + 1;
        if fixed + required_pane + required_workspace + 8 + 10 > inner_width {
            show_runtime = false;
        }
        if fixed + required_pane + required_workspace + 8 > inner_width {
            show_tickets = false;
        }
        let locator_budget = inner_width.saturating_sub(
            fixed + if show_tickets { 8 } else { 0 } + if show_runtime { 10 } else { 0 },
        );
        pane_width = required_pane.min(locator_budget.saturating_sub(workspace_width));
        workspace_width = required_workspace.min(locator_budget.saturating_sub(pane_width));
    }
    let details = [
        ("KIND", kind_width),
        ("PANE", pane_width),
        (
            if workspace_width < 9 {
                "SPACE"
            } else {
                "WORKSPACE"
            },
            workspace_width,
        ),
        ("STATE", state_width),
        ("ELAPSED", if show_elapsed { elapsed_width } else { 0 }),
        ("TICKETS", if show_tickets { 7 } else { 0 }),
        ("MISE", if show_runtime { 9 } else { 0 }),
    ];
    // Each column other than the name needs one separator. Zero-width
    // columns don't take a separator or a cell.
    let fixed = details
        .iter()
        .filter(|(_, width)| *width > 0)
        .map(|(_, width)| width + 1)
        .sum::<u16>();
    let agent_width = inner_width.saturating_sub(3 + fixed).max(1);
    let columns = || [("", 2), ("AGENT", agent_width)].into_iter().chain(details);
    let value = |text: Option<&str>, width: u16| {
        if width < 11 && text.is_none_or(|s| s.trim().is_empty()) {
            "—".to_owned()
        } else {
            compact_text(&available(text), width.into())
        }
    };
    let rows = visible.iter().copied().map(|agent| {
        let selected = selected_id == Some(agent.id.as_str());
        let elapsed = elapsed_ms(agent, now).unwrap_or(0);
        let state = record_state_label(agent);
        let state = if state.len() > usize::from(state_width) {
            state.split_once(" / ").map_or(state, |(word, _)| word)
        } else {
            state
        };
        let workspace = if inner_width >= theme::KITCHEN_TABLE_FULL_LOCATORS_MIN_WIDTH {
            &agent.workspace
        } else {
            workspace_display_name(&agent.workspace)
        };
        let cells = [
            Cell::from(format!(
                "{}{}",
                if selected { '>' } else { ' ' },
                if agent.is_blocked() { '!' } else { ' ' }
            )),
            Cell::from(compact_text(
                &sanitize_external(&agent.name),
                agent_width.into(),
            ))
            .style(Style::default().fg(theme::accent(agent.accent_index))),
            Cell::from(value(agent.agent_kind.as_deref(), kind_width)),
            Cell::from(value(agent.pane_id.as_deref(), pane_width)),
            Cell::from(value(Some(workspace), workspace_width)),
            Cell::from(state).style(Style::default().fg(theme::state_color(&agent.state))),
            Cell::from(format_duration(elapsed)),
            Cell::from(
                agent
                    .session
                    .observed_tickets()
                    .map_or_else(|| "—".into(), |n| n.to_string()),
            ),
            Cell::from(format_duration(agent.session.runtime_ms)),
        ]
        .into_iter()
        .zip(columns())
        .filter_map(|(cell, (_, width))| (width > 0).then_some(cell));
        let mut style = if selected {
            Style::default().fg(theme::TEXT).bg(theme::PANEL2)
        } else {
            Style::default()
        };
        if agent.is_blocked() {
            style = style.add_modifier(Modifier::BOLD);
        }
        Row::new(cells).style(style)
    });
    let shown = columns().filter(|(_, w)| *w > 0);
    let widths = shown.clone().map(|(_, width)| Constraint::Length(width));
    let headings = shown.map(|(title, _)| title);
    let blocked_count = agents.iter().filter(|agent| agent.is_blocked()).count();
    let range_start = offset + usize::from(!visible.is_empty());
    frame.render_widget(
        Table::new(rows, widths)
            .header(Row::new(headings).style(Style::default().add_modifier(Modifier::BOLD)))
            .column_spacing(1)
            .block(Block::default().borders(Borders::ALL).title(format!(
                "Kitchen status · {range_start}-{}/{} · {blocked_count} blocked",
                end,
                agents.len()
            ))),
        area,
    );
    // With no rows on screen (e.g. mid-resize), preserve the scroll position.
    let offset = if visible.is_empty() {
        requested_offset
    } else {
        offset
    };
    (offset, stats_hit_regions(area, visible))
}

fn table_header(screen: &Screen<'_>) -> Paragraph<'static> {
    let (title, source) = scoped_header(screen.table, &screen.navigation.scope);
    Paragraph::new(vec![
        Line::styled(title, Style::default().add_modifier(Modifier::BOLD)),
        Line::from(source),
        Line::from(service_line(screen)),
    ])
    .wrap(Wrap { trim: true })
}

pub(super) fn draw_table(
    frame: &mut Frame<'_>,
    screen: &Screen<'_>,
    agents: &[&AgentRecord],
) -> (usize, Vec<HitRegion>) {
    let Screen {
        table,
        navigation,
        now,
        ..
    } = *screen;
    let table_offset = navigation.offset;
    let selected_id = navigation.selection();
    let compact = frame.area().height < 20;
    let mut header = table_header(screen);
    let header_content_height =
        u16::try_from(header.line_count(frame.area().width)).unwrap_or(u16::MAX);
    if !compact {
        header = header.block(Block::default().borders(Borders::BOTTOM));
    }
    let header_height = if compact {
        header_content_height.max(2)
    } else {
        header_content_height.saturating_add(1).max(4)
    };
    let header_height = if agents.is_empty() {
        header_height
    } else {
        header_height.min(frame.area().height.saturating_sub(5).max(1))
    };
    // The freezer keeps every retained visit. Its preview uses only space left
    // over after the live table, including in a short split pane.
    let available = frame
        .area()
        .height
        .saturating_sub(header_height.saturating_add(1));
    let live_height = available.min(
        u16::try_from(agents.len())
            .unwrap_or(u16::MAX)
            .saturating_add(3),
    );
    let preview_height = (available - live_height).min(table.board().len().min(3) as u16 + 2);
    let areas = Layout::vertical([
        Constraint::Length(header_height),
        Constraint::Length(live_height),
        Constraint::Length(preview_height),
        Constraint::Min(0),
        Constraint::Length(1),
    ])
    .split(frame.area());
    frame.render_widget(header, areas[0]);
    let (offset, hits) =
        render_stats_table(frame, areas[1], agents, selected_id, table_offset, now);
    if preview_height >= 3 {
        let board_rows = table.board().iter().rev().take(3).map(|entry| {
            Row::new([format!(
                "{} · mise {} · FINAL {}",
                sanitize_external(&entry.name),
                format_duration(entry.session.runtime_ms),
                entry.final_state.as_ref().map_or("UNKNOWN", state_label)
            )])
        });
        frame.render_widget(
            Table::new(board_rows, [Constraint::Min(1)])
                .style(
                    Style::default()
                        .fg(theme::COMPACT_CHALK)
                        .bg(theme::COMPACT_BOARD),
                )
                .block(Block::default().borders(Borders::ALL).title("86 BOARD")),
            areas[2],
        );
    }
    frame.render_widget(Paragraph::new(screen.footer(areas[4].width)), areas[4]);
    (offset, hits)
}

pub(super) fn draw_freezer_table(frame: &mut Frame<'_>, screen: &Screen<'_>) {
    let table = screen.table;
    let selected_id = screen.navigation.selection();
    let total = table.board().len();
    let selected = selected_id.and_then(|id| table.board_entry(id));
    let inspect_height = selected
        .map(|(index, entry)| freezer_inspect_height(entry, index + 1, total, frame.area().width))
        .unwrap_or(0);
    let header = table_header(screen);
    let header_height =
        u16::try_from(header.line_count(frame.area().width.max(1))).unwrap_or(u16::MAX);
    let areas = Layout::vertical([
        Constraint::Length(header_height),
        Constraint::Min(3),
        Constraint::Length(inspect_height),
        Constraint::Length(1),
    ])
    .split(frame.area());
    frame.render_widget(header, areas[0]);

    let capacity = usize::from(areas[1].height.saturating_sub(3)).max(1);
    let selected_newest_index = selected.map(|(index, _)| total - index - 1);
    let offset = selected_newest_index
        .map(|index| index.saturating_sub(capacity - 1))
        .unwrap_or(0);
    let rows = table
        .board()
        .iter()
        .enumerate()
        .rev()
        .skip(offset)
        .take(capacity)
        .map(|(index, entry)| {
            let is_selected = selected_id == Some(entry.lifetime_id.as_str());
            Row::new([
                if is_selected {
                    format!("> {} of {total}", index + 1)
                } else {
                    format!("{} of {total}", index + 1)
                },
                sanitize_external(&entry.name),
                entry
                    .final_state
                    .as_ref()
                    .map_or("UNKNOWN", state_label)
                    .into(),
                format_duration(entry.session.runtime_ms),
                entry.session.tickets_text(),
            ])
            .style(if is_selected {
                Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED)
            } else {
                Style::default()
            })
        });
    let title = if total == 0 {
        format!("Freezer empty · no ended sessions · retention limit {BOARD_CAP}")
    } else {
        format!("Ended sessions · {total} inspectable · latest {BOARD_CAP} retained")
    };
    frame.render_widget(
        Table::new(
            rows,
            [
                Constraint::Length(theme::FREEZER_TABLE_RETAINED_WIDTH),
                Constraint::Min(theme::FREEZER_TABLE_CHEF_MIN_WIDTH),
                Constraint::Length(theme::FREEZER_TABLE_FINAL_WIDTH),
                Constraint::Length(theme::FREEZER_TABLE_MISE_WIDTH),
                Constraint::Length(theme::FREEZER_TABLE_TICKETS_WIDTH),
            ],
        )
        .header(Row::new(["RETAINED", "CHEF", "FINAL", "MISE", "TICKETS"]))
        .block(Block::default().borders(Borders::ALL).title(title)),
        areas[1],
    );
    if let Some((index, entry)) = selected {
        frame.render_widget(freezer_inspect_paragraph(entry, index + 1, total), areas[2]);
    }
    frame.render_widget(Paragraph::new(screen.footer(areas[3].width)), areas[3]);
}

#[cfg(test)]
mod tests {
    #[test]
    fn service_recap_renders_observed_waits_and_compact_disclosures() {
        super::recap_view_tests::check_recap_view();
    }
    #[test]
    fn shared_provenance_fixture_distinguishes_unavailable_from_zero() {
        let event: crate::protocol::AgentStateEvent = serde_json::from_str(include_str!(
            "../../../protocol/fixtures/snapshot-provenance.v1.json"
        ))
        .unwrap();
        let crate::protocol::AgentStateEvent::Snapshot { agents, .. } = event else {
            panic!("snapshot")
        };
        assert_eq!(super::record_state_label(&agents[0]), "UNKNOWN / AT PREP");
        assert_eq!(agents[0].session.tickets_text(), "Unavailable");
        assert_eq!(agents[1].session.tickets_text(), "0");
    }
    use super::super::{
        handle_mouse, reconcile_scope, retain_board_selection, retain_selection, scene,
        scene::tests::navigation, Navigation, Overlay, SceneView, HELP_LINES, KEY_ESC_KITCHEN,
    };
    use super::*;
    use crate::adapter::Normalizer;
    use crate::feed::Feed;
    use crate::protocol::{
        AgentRecord, AgentStateEvent, DeltaOperation, SessionStats, SourceDiagnostic, SourceStatus,
        WorkspaceRecord,
    };
    use crossterm::event::{KeyCode, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
    use ratatui::{backend::TestBackend, buffer::Buffer, Terminal};
    use tokio_util::sync::CancellationToken;

    fn draw_scoped(
        frame: &mut Frame<'_>,
        table: &AgentTable,
        warning: Option<&str>,
        now: UtcDateTime,
        selected: Option<&str>,
        scope: &Scope,
    ) {
        let nav = Navigation {
            selected: selected.map(str::to_owned),
            scope: scope.clone(),
            ..Default::default()
        };
        let mut screen = Screen {
            warning,
            now,
            ..Screen::sample(table, &nav)
        };
        screen.capabilities.scene_supported = false;
        screen.draw(frame);
    }

    #[tokio::test]
    async fn fixture_backed_inspection_identity_is_unambiguous() {
        let kind_fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/snapshot-working-idle-accents.json"
        ))
        .unwrap();
        let agent_kind = kind_fixture["result"]["snapshot"]["agents"][0]["agent"]
            .as_str()
            .unwrap();
        let mut source: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/snapshot-herdr-0.8.0-p19.json"
        ))
        .unwrap();
        source["agents"][0]["agent"] = agent_kind.into();
        source["agents"][0]["name"] = "same chef".into();
        source["agents"][0]["pane_id"] =
            "fictional-pane-料理🥘-with-a-long-shared-prefix-19".into();
        source["workspaces"][0]["label"] = "/work/one/example-pantry".into();
        let mut duplicate = source["agents"][0].clone();
        duplicate["terminal_id"] = "fictional-terminal-20".into();
        duplicate["pane_id"] = "fictional-pane-料理🥘-with-a-long-shared-prefix-20".into();
        duplicate["workspace_id"] = "fictional-pantry-two".into();
        source["agents"].as_array_mut().unwrap().push(duplicate);
        source["workspaces"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({
                "workspace_id": "fictional-pantry-two",
                "label": "/work/two/example-pantry"
            }));

        let mut normalizer = Normalizer::default();
        let normalized = normalizer
            .normalize_snapshot_value(source.clone(), "2026-08-13T12:00:00Z")
            .unwrap();
        let normalized_agents = normalized.agents.iter().collect::<Vec<_>>();
        let labels = normalized_agents
            .iter()
            .map(|agent| station_display_name(agent, &normalized_agents, 18))
            .collect::<Vec<_>>();
        assert!(labels.iter().all(|label| display_width(label) <= 18));
        assert!(labels[0].ends_with("-19"));
        assert!(labels[1].ends_with("-20"));

        let mut short = normalized.agents.clone();
        short[0].pane_id = Some("pane-28".into());
        short[1].pane_id = Some("pane-32".into());
        let peers = short.iter().collect::<Vec<_>>();
        assert_eq!(station_display_name(peers[0], &peers, 10), "pane-28");
        assert_eq!(
            station_display_name(peers[1], &peers, 19),
            "same chef · pane-32"
        );

        let mut distinct_workspaces = source.clone();
        distinct_workspaces["workspaces"][1]["label"] = "/work/two/different-pantry".into();
        let distinct = Normalizer::default()
            .normalize_snapshot_value(distinct_workspaces, "2026-08-13T12:00:00Z")
            .unwrap();
        let distinct_agents = distinct.agents.iter().collect::<Vec<_>>();
        assert_eq!(
            distinct_agents
                .iter()
                .map(|agent| station_display_name(agent, &distinct_agents, 80))
                .collect::<Vec<_>>(),
            ["same chef · example-pantry", "same chef · different-pantry"]
        );
        let mut long_agents = normalized.agents.clone();
        long_agents[0].workspace = format!("/work/{}/example-pantry", "料理🥘/".repeat(20));
        long_agents[0]
            .pane_id
            .as_mut()
            .unwrap()
            .push_str(&"-料理🥘".repeat(20));
        let long_feed = crate::feed::Feed::fixed(AppMode::Live, long_agents).await;
        let mut long_table = AgentTable::default();
        long_table.apply(long_feed.snapshot().await);
        let narrow = render_scene(
            &long_table,
            80,
            24,
            Some("fictional-terminal-19"),
            SceneView::Kitchen,
            false,
        );
        assert!(narrow.contains("BLOCKED / AT THE PASS"), "{narrow}");
        assert!(narrow.contains("Kitchen status"), "{narrow}");
        assert!(narrow.contains("codex"), "{narrow}");
        let narrow_freezer = render_scene(
            &long_table,
            80,
            24,
            Some("fictional-terminal-19"),
            SceneView::Freezer,
            false,
        );
        assert!(
            narrow_freezer.contains("FREEZER EMPTY · NO ENDED SESSIONS · LIMIT 64"),
            "{narrow_freezer}"
        );
        assert!(!narrow_freezer.contains("Agent kind:"), "{narrow_freezer}");

        let feed = crate::feed::Feed::fixed(AppMode::Live, normalized.agents).await;
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        let selected_id = "fictional-terminal-19";
        let mut terminal = Terminal::new(TestBackend::new(60, 18)).unwrap();
        let now = time::macros::utc_datetime!(2026-08-13 12:00:00);
        terminal
            .draw(|frame| draw_scoped(frame, &table, None, now, None, &Scope::default()))
            .unwrap();
        let fallback = buffer_text(&terminal);
        assert!(fallback.contains("-19"));
        assert!(fallback.contains("-20"));
        let initial = render_scene(
            &table,
            100,
            30,
            Some(selected_id),
            SceneView::Kitchen,
            false,
        );
        assert!(initial.contains("2 blocked · same chef · "), "{initial}");
        assert!(initial.contains("-19"));
        assert!(initial.contains("-20"));
        assert!(initial.contains("example-pantry"));
        assert!(initial.contains("codex"));
        assert!(initial.contains("prefix-19"));
        let (wide, wide_hits) = render_with_hits(&table, 160, 48, Some(selected_id));
        let wide_text = |buffer: &Buffer| {
            (0..buffer.area.height)
                .map(|y| {
                    (0..buffer.area.width)
                        .map(|x| buffer[(x, y)].symbol())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        let wide_output = wide_text(&wide);
        assert!(
            wide_output.contains("/work/one/example-pantry"),
            "{wide_output}"
        );
        let (other, other_hits) = render_with_hits(&table, 160, 48, Some("fictional-terminal-20"));
        assert_eq!(wide_hits, other_hits);
        assert!(wide_text(&other).contains("/work/two/example-pantry"));
        let compact = render_scene(&table, 60, 18, Some(selected_id), SceneView::Kitchen, false);
        assert!(compact.contains("codex"));
        assert!(compact.contains("-19"), "{compact}");

        let mut invalid = source.clone();
        invalid["agents"][0]["pane_id"] = "fictional-pane\nmoved".into();
        assert!(normalizer
            .normalize_snapshot_value(invalid, "2026-08-13T12:00:01Z")
            .is_err());

        source["agents"][0]["pane_id"] = "fictional-pane-moved".into();
        let moved = normalizer
            .normalize_snapshot_value(source, "2026-08-13T12:00:01Z")
            .unwrap();
        let selected = moved
            .agents
            .iter()
            .find(|agent| agent.id == selected_id)
            .unwrap()
            .clone();
        feed.publish(selected).await;
        table.apply(feed.snapshot().await);
        let moved = render_scene(
            &table,
            100,
            30,
            Some(selected_id),
            SceneView::Kitchen,
            false,
        );
        assert!(moved.contains("moved"));
        let freezer = render_scene(
            &table,
            100,
            30,
            Some(selected_id),
            SceneView::Freezer,
            false,
        );
        assert!(freezer.contains("FREEZER EMPTY"));
        assert!(!freezer.contains("Agent kind: codex"));
    }

    fn record(id: &str, state: AgentState) -> AgentRecord {
        AgentRecord {
            state_known: None,
            id: id.into(),
            pane_id: None,
            agent_kind: None,
            name: format!("Cook {id}"),
            state,
            progress: None,
            state_entered_at: "2026-08-13T12:00:00Z".into(),
            accent_index: 2,
            model: "gpt-5.6-sol".into(),
            workspace: "/work/customer-api".into(),
            workspace_id: None,
            session: SessionStats {
                tickets_available: None,
                runtime_ms: 3_661_000,
                tickets: 7,
            },
        }
    }

    fn apply_upsert(table: &mut AgentTable, agent: AgentRecord) {
        table.apply(AgentStateEvent::Delta {
            version: 1,
            mode: AppMode::Live,
            operation: DeltaOperation::upsert(agent),
        });
    }

    fn buffer_text(terminal: &Terminal<TestBackend>) -> String {
        terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect()
    }

    fn render_scene(
        table: &AgentTable,
        width: u16,
        height: u16,
        selected_id: Option<&str>,
        scene_view: SceneView,
        help_open: bool,
    ) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        let now = time::macros::utc_datetime!(2026-08-13 12:00:00);
        terminal
            .draw(|frame| {
                let mut nav = navigation(scene_view, selected_id);
                if help_open {
                    nav.overlay = Overlay::Help(0);
                }
                let mut screen = Screen::sample(table, &nav);
                screen.now = now;
                screen.draw(frame);
            })
            .unwrap();
        buffer_text(&terminal)
    }

    fn fixture(name: &str) -> AgentStateEvent {
        let text = std::fs::read_to_string(format!(
            "{}/../protocol/fixtures/{name}",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        serde_json::from_str(&text).unwrap()
    }

    fn check_screen(name: &str, table: &AgentTable, warning: Option<&str>) {
        crate::tui::golden::check(&format!("tui-{name}"), || {
            let backend = TestBackend::new(110, 24);
            let mut terminal = Terminal::new(backend).unwrap();
            let now = time::macros::utc_datetime!(2026-08-13 12:02:05);
            terminal
                .draw(|frame| draw_scoped(frame, table, warning, now, None, &Scope::default()))
                .unwrap();
            terminal.backend().buffer().clone()
        });
    }

    #[test]
    fn workspace_labels_match_client_behavior() {
        for (workspace, expected) in [
            ("/work/customer-api", "customer-api"),
            ("/work/customer-api/", "customer-api"),
            (r"C:\work\customer-api", "customer-api"),
            ("customer-api", "customer-api"),
            ("", "Unavailable"),
            ("/", "Unavailable"),
            (r"C:\", "Unavailable"),
        ] {
            assert_eq!(workspace_display_name(workspace), expected);
        }
    }

    #[tokio::test]
    async fn freezer_real_fixture_traverses_all_retained_sessions_and_escape_layers() {
        let raw = serde_json::from_str(include_str!("../../tests/fixtures/snapshot-working.json"))
            .unwrap();
        let normalized = Normalizer::default()
            .normalize_snapshot_value(raw, "2026-08-13T12:00:00Z")
            .unwrap();
        let feed = Feed::fixed(AppMode::Live, normalized.agents).await;
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        let mut lifetime = table.agents().next().unwrap().clone();
        for ordinal in 1..=BOARD_CAP {
            lifetime.name = format!("Fixture lifetime {ordinal}");
            lifetime.state = AgentState::Working;
            apply_upsert(&mut table, lifetime.clone());
            lifetime.state = AgentState::Ended;
            lifetime.session.runtime_ms = ordinal as u64 * 1_000;
            lifetime.session.tickets = ordinal as u64;
            lifetime.session.tickets_available = Some(true);
            apply_upsert(&mut table, lifetime.clone());
        }
        assert_eq!(table.board().len(), BOARD_CAP);
        assert_eq!(
            table
                .board()
                .iter()
                .map(|entry| &entry.lifetime_id)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            BOARD_CAP
        );

        let newest = table.board().last().unwrap().lifetime_id.clone();
        let mut fallback = Terminal::new(TestBackend::new(80, 24)).unwrap();
        fallback
            .draw(|frame| {
                let nav = navigation(SceneView::Freezer, Some(&newest));
                let mut screen = Screen::sample(&table, &nav);
                screen.now = UtcDateTime::now();
                screen.capabilities.scene_supported = false;
                screen.capabilities.reduced_motion = true;
                screen.draw(frame);
            })
            .unwrap();
        let fallback = buffer_text(&fallback);
        assert!(fallback.contains("MISE — LIVE"), "{fallback}");
        assert!(
            fallback.contains(&format!("Retained session: {BOARD_CAP} of {BOARD_CAP}")),
            "{fallback}"
        );

        for (width, height) in [(80, 24), (110, 40)] {
            let mut nav = Navigation {
                view: SceneView::Freezer,
                ..Default::default()
            };
            let shutdown = CancellationToken::new();
            for newest_index in 0..BOARD_CAP {
                assert!(!nav.key(KeyCode::Tab, &table, &shutdown));
                let ordinal = BOARD_CAP - newest_index;
                let output = render_scene(&table, width, height, nav.selection(), nav.view, false);
                assert!(
                    output.contains(&format!("Retained session: {ordinal} of {BOARD_CAP}")),
                    "{width}x{height} selected {:?}: {output:?}",
                    nav.selection()
                );
                assert!(output.contains(&format!("Fixture lifetime {ordinal}")));
                let facts = format!(
                    "Mise runtime: {} · Tickets: {ordinal}",
                    format_duration(ordinal as u64 * 1_000)
                );
                assert!(output.contains(&facts), "missing {facts:?} in {output:?}");
            }
            assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
            assert_eq!(nav.selection(), None);
            assert_eq!(nav.view, SceneView::Freezer);
            assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
            assert_eq!(nav.view, SceneView::Kitchen);
        }

        let oldest = table.board()[0].lifetime_id.clone();
        let mut selected = Some(oldest);
        lifetime.state = AgentState::Working;
        apply_upsert(&mut table, lifetime.clone());
        lifetime.state = AgentState::Ended;
        apply_upsert(&mut table, lifetime);
        retain_board_selection(&mut selected, &table);
        assert_eq!(selected, None);
    }

    #[tokio::test]
    async fn protocol_21_and_22_fixtures_flow_through_feed_to_tui() {
        let mut normalizer = Normalizer::default();
        let protocol21 = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../../tests/fixtures/snapshot-herdr-0.8.2-p21.json"
                ))
                .unwrap(),
                "2026-09-01T19:45:00Z",
            )
            .unwrap();
        let feed = Feed::fixed(AppMode::Live, protocol21.agents).await;
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        assert!(
            render_scene(&table, 80, 24, None, SceneView::Kitchen, false).contains("example-baker")
        );

        let protocol22 = normalizer
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../../tests/fixtures/snapshot-herdr-0.9.0-p22.json"
                ))
                .unwrap(),
                "2026-09-06T00:00:00Z",
            )
            .unwrap();
        feed.apply_live(protocol22).await;
        table.apply(feed.snapshot().await);
        let agent = table.agents().next().unwrap();
        assert_eq!(agent.id, "fictional-terminal-current");
        assert_eq!(agent.pane_id.as_deref(), Some("fictional-pane-22"));
        assert_eq!(
            agent.workspace_id.as_deref(),
            Some("fictional-workspace-22")
        );
        let rendered = render_scene(&table, 80, 24, None, SceneView::Kitchen, false);
        assert!(rendered.contains("example-reviewer"), "{rendered}");
        assert!(!rendered.contains("example-baker"), "{rendered}");
    }

    #[tokio::test]
    async fn blocked_fixture_selection_tracks_current_pane_locator() {
        let mut source: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
        ))
        .unwrap();
        // Derived scenarios, not captured upstream events.
        source["agents"][0]["agent_status"] = "blocked".into();
        let mut normalizer = Normalizer::default();
        let blocked = normalizer
            .normalize_snapshot_value(source.clone(), "2026-08-13T12:00:00Z")
            .unwrap();
        let feed = Feed::fixed(AppMode::Live, vec![]).await;
        feed.apply_live(blocked).await;
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        let mut nav = Navigation::default();
        let shutdown = CancellationToken::new();
        assert!(!nav.key(KeyCode::Char('b'), &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("fictional-terminal-20"));

        let moved_locator = "fictional-moved-pane-20-current-locator";
        source["agents"][0]["pane_id"] = moved_locator.into();
        let moved = normalizer
            .normalize_snapshot_value(source.clone(), "2026-08-13T12:00:01Z")
            .unwrap();
        feed.apply_live(moved).await;
        table.apply(feed.snapshot().await);
        retain_selection(&mut nav.selected, &table, &Scope::default());
        assert_eq!(nav.selected.as_deref(), Some("fictional-terminal-20"));
        assert_eq!(
            table.agents().next().unwrap().pane_id.as_deref(),
            Some(moved_locator)
        );
        let inspection = render_scene(
            &table,
            160,
            40,
            nav.selected.as_deref(),
            SceneView::Kitchen,
            false,
        );
        assert!(inspection.contains(moved_locator), "{inspection}");
        let help = render_scene(
            &table,
            100,
            40,
            nav.selected.as_deref(),
            SceneView::Kitchen,
            true,
        );
        assert!(help.contains(moved_locator), "{help}");
        assert!(!help.contains("fictional-pane-20"), "{help}");

        source["agents"] = serde_json::json!([]);
        let absent = normalizer
            .normalize_snapshot_value(source, "2026-08-13T12:00:02Z")
            .unwrap();
        feed.apply_live(absent).await;
        table.apply(feed.snapshot().await);
        retain_selection(&mut nav.selected, &table, &Scope::default());
        assert_eq!(nav.selected, None);
    }

    #[test]
    fn real_herdr_snapshot_drives_keyboard_inspection_lifecycle() {
        let raw = serde_json::from_str(include_str!(
            "../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
        ))
        .unwrap();
        let normalized = Normalizer::default()
            .normalize_snapshot_value(raw, "2026-08-13T12:00:00Z")
            .unwrap();
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: normalized.agents,
            workspaces: Some(normalized.workspaces),
        });
        let shutdown = CancellationToken::new();
        let mut nav = Navigation::default();
        assert!(!nav.key(KeyCode::Tab, &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("fictional-terminal-20"));

        let backend = TestBackend::new(80, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        let now = time::macros::utc_datetime!(2026-08-13 12:00:00);
        terminal
            .draw(|frame| {
                let mut screen = Screen::sample(&table, &nav);
                screen.now = now;
                screen.draw(frame);
            })
            .unwrap();
        let strip = terminal
            .backend()
            .buffer()
            .content
            .chunks(80)
            .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
            .filter(|row| {
                row.contains("example-cook")
                    || row.contains("Workspace:")
                    || row.contains("Agent kind:")
            })
            .collect::<Vec<_>>()
            .join(" ");

        for expected in ["example-cook", "WORKING / ON THE FIRE", "Exam…chen"] {
            assert!(
                strip.contains(expected),
                "missing {expected:?} in {strip:?}"
            );
        }
        assert_eq!(strip.matches("—").count(), 1);
        assert!(!terminal
            .backend()
            .buffer()
            .content
            .iter()
            .any(|cell| cell.modifier.contains(Modifier::REVERSED)));
        let lower = strip.to_ascii_lowercase();
        for absent in [
            "elapsed", "progress", "runtime", "history", "health", "owner", "attach", "open",
            "copy",
        ] {
            assert!(
                !lower.contains(absent),
                "unexpected {absent:?} in {strip:?}"
            );
        }

        let mut compact = Terminal::new(TestBackend::new(79, 23)).unwrap();
        compact
            .draw(|frame| {
                let mut screen = Screen::sample(&table, &nav);
                screen.now = now;
                screen.draw(frame);
            })
            .unwrap();
        assert!(buffer_text(&compact).contains(">  example-cook"));

        assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
        assert_eq!(nav.selected, None);
        assert!(!shutdown.is_cancelled());
        assert!(!nav.key(KeyCode::Tab, &table, &shutdown));
        table.apply(AgentStateEvent::Delta {
            version: 1,
            mode: AppMode::Live,
            operation: DeltaOperation::Remove {
                agent_id: "fictional-terminal-20".into(),
            },
        });
        retain_selection(&mut nav.selected, &table, &Scope::default());
        assert_eq!(nav.selected, None);
        assert!(nav.key(KeyCode::Esc, &table, &shutdown));
        assert!(shutdown.is_cancelled());
    }

    #[test]
    fn real_herdr_fixtures_keep_fallback_rows_reachable() {
        let normalize = |fixture| {
            Normalizer::default()
                .normalize_snapshot_value(
                    serde_json::from_str(fixture).unwrap(),
                    "2026-08-13T12:00:00Z",
                )
                .unwrap()
                .agents
                .into_iter()
                .next()
                .unwrap()
        };
        let working = normalize(include_str!(
            "../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
        ));
        let blocked = normalize(include_str!(
            "../../tests/fixtures/snapshot-herdr-0.8.0-p19.json"
        ));
        assert_eq!(blocked.state, AgentState::Blocked);
        let agents = (0..30)
            .map(|index| {
                let mut agent = if index == 29 {
                    blocked.clone()
                } else {
                    working.clone()
                };
                agent.id = format!("fixture-{index:02}");
                agent.name = format!("Cook{index:02}");
                agent
            })
            .collect();
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents,
            workspaces: None,
        });
        let now = time::macros::utc_datetime!(2026-08-13 12:00:00);
        let render = |width, height, selected: Option<&str>, offset: &mut usize| {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            terminal
                .draw(|frame| {
                    let nav = Navigation {
                        selected: selected.map(str::to_owned),
                        offset: *offset,
                        ..Default::default()
                    };
                    let mut screen = Screen::sample(&table, &nav);
                    screen.now = now;
                    *offset = screen.draw(frame).0;
                })
                .unwrap();
            buffer_text(&terminal)
        };
        let shutdown = CancellationToken::new();

        for (width, height) in [(60, 12), (80, 24)] {
            let mut offset = 0;

            let initial = render(width, height, None, &mut offset);
            assert!(
                initial.contains("/30 · 1 blocked"),
                "{width}x{height}: {initial:?}"
            );
            assert!(!initial.contains("│Cook29"));

            let mut nav = Navigation::default();
            for index in 0..30 {
                assert!(!nav.key(KeyCode::Tab, &table, &shutdown));
                let output = render(width, height, nav.selected.as_deref(), &mut offset);
                assert!(
                    output.contains(&format!(
                        ">{} Cook{index:02}",
                        if index == 29 { '!' } else { ' ' }
                    )),
                    "{width}x{height} could not show {:?}: {output:?}",
                    nav.selected
                );
            }

            nav.selected = None;
            assert!(!nav.key(KeyCode::BackTab, &table, &shutdown));
            assert_eq!(nav.selected.as_deref(), Some("fixture-29"));
            assert!(
                render(width, height, nav.selected.as_deref(), &mut offset).contains(">! Cook29")
            );

            nav.selected = None;
            assert!(!nav.key(KeyCode::Char('b'), &table, &shutdown));
            assert_eq!(nav.selected.as_deref(), Some("fixture-29"));
            assert!(
                render(width, height, nav.selected.as_deref(), &mut offset).contains(">! Cook29")
            );
        }

        let selected = Some("fixture-29".to_owned());
        let mut offset = 0;
        render(60, 12, selected.as_deref(), &mut offset);
        let narrow_offset = offset;
        let resized = render(80, 24, selected.as_deref(), &mut offset);
        assert_eq!(selected.as_deref(), Some("fixture-29"));
        assert!(resized.contains(">! Cook29"));
        assert!(offset < narrow_offset);
        assert!(resized.contains(&format!("{}-30/30", offset + 1)));
    }

    #[test]
    fn real_herdr_snapshot_drives_scene_help_lifecycle() {
        let raw = serde_json::from_str(include_str!(
            "../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
        ))
        .unwrap();
        let normalized = Normalizer::default()
            .normalize_snapshot_value(raw, "2026-08-13T12:00:00Z")
            .unwrap();
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: normalized.agents,
            workspaces: Some(normalized.workspaces),
        });
        let shutdown = CancellationToken::new();
        let mut nav = Navigation::default();

        assert!(!nav.key(KeyCode::Char('?'), &table, &shutdown));
        assert!(nav.help_scroll().is_some());
        for code in [
            KeyCode::Tab,
            KeyCode::BackTab,
            KeyCode::Char('b'),
            KeyCode::Char('f'),
        ] {
            assert!(!nav.key(code, &table, &shutdown));
        }
        assert_eq!(nav.selected, None);
        assert_eq!(nav.view, SceneView::Kitchen);

        let compact = render_scene(&table, 79, 23, None, nav.view, nav.help_scroll().is_some());
        let narrow = render_scene(&table, 20, 12, None, nav.view, nav.help_scroll().is_some());
        assert!(!narrow.contains(HELP_LINES[1]));
        for wrapped in [
            "scroll details",
            "Esc close",
            "First connection",
            "start Herdr",
        ] {
            assert!(
                narrow.contains(wrapped),
                "missing wrapped help text {wrapped:?} in {narrow:?}"
            );
        }

        assert!(!nav.key(KeyCode::Char('?'), &table, &shutdown));
        assert!(!nav.key(KeyCode::Tab, &table, &shutdown));
        assert_eq!(nav.selected.as_deref(), Some("fictional-terminal-20"));
        assert!(!nav.key(KeyCode::Char('?'), &table, &shutdown));
        let kitchen = render_scene(
            &table,
            80,
            24,
            nav.selected.as_deref(),
            nav.view,
            nav.help_scroll().is_some(),
        );
        assert!(kitchen.contains("R recap"));
        assert!(!nav.key(KeyCode::Char('?'), &table, &shutdown));
        assert!(!nav.key(KeyCode::Char('f'), &table, &shutdown));
        assert_eq!(nav.view, SceneView::Freezer);
        assert!(!nav.key(KeyCode::Char('?'), &table, &shutdown));
        for code in [
            KeyCode::Tab,
            KeyCode::BackTab,
            KeyCode::Char('b'),
            KeyCode::Char('f'),
        ] {
            assert!(!nav.key(code, &table, &shutdown));
        }
        assert_eq!(nav.selected.as_deref(), Some("fictional-terminal-20"));
        assert_eq!(nav.view, SceneView::Freezer);

        let freezer = render_scene(
            &table,
            80,
            24,
            nav.selection(),
            nav.view,
            nav.help_scroll().is_some(),
        );
        let freezer_fallback = render_scene(&table, 79, 23, nav.selection(), nav.view, false);
        assert!(freezer_fallback.contains("Freezer empty · no ended sessions"));
        assert!(!freezer_fallback.contains("example-cook"));
        assert!(!freezer_fallback.contains("tick "));
        for output in [&kitchen, &freezer, &compact] {
            for line in HELP_LINES {
                assert!(output.contains(line), "missing {line:?} in {output:?}");
            }
            let lower = output.to_ascii_lowercase();
            for absent in ["approve", "kill", "prompt"] {
                assert!(
                    !lower.contains(absent),
                    "unexpected {absent:?} in {output:?}"
                );
            }
        }
        assert!(
            kitchen.contains("example-cook"),
            "missing example-cook in {kitchen:?}"
        );
        assert_eq!(
            record_state_label(table.agents().next().unwrap()),
            "WORKING / ON THE FIRE"
        );

        assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
        assert!(!nav.help_scroll().is_some());
        assert!(nav.selected.is_some());
        assert_eq!(nav.view, SceneView::Freezer);
        assert!(!shutdown.is_cancelled());
        assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
        assert_eq!(nav.view, SceneView::Kitchen);
        assert_eq!(nav.selection(), Some("fictional-terminal-20"));
        assert!(!nav.key(KeyCode::Esc, &table, &shutdown));
        assert_eq!(nav.selection(), None);
        assert!(nav.key(KeyCode::Esc, &table, &shutdown));
        assert!(shutdown.is_cancelled());

        let quit = CancellationToken::new();
        nav.key(KeyCode::Char('?'), &table, &quit);
        assert!(nav.key(KeyCode::Char('q'), &table, &quit));
        assert!(quit.is_cancelled());
        assert!(nav.help_scroll().is_some());
    }

    #[test]
    fn compact_and_wrapped_names_keep_whole_terminal_symbols() {
        assert_eq!(compact_text("🧑‍🍳abcdef", 5), "🧑‍🍳…ef");
        assert_eq!(compact_text("abcdef🧑‍🍳", 5), "ab…🧑‍🍳");
        assert_eq!(wrap_text("焼🧑‍🍳e\u{301}x", 2), ["焼", "🧑‍🍳", "e\u{301}x"]);
    }

    #[test]
    fn durations_and_state_words_are_readable() {
        assert_eq!(format_duration(0), "0s");
        assert_eq!(format_duration(59_999), "59s");
        assert_eq!(format_duration(60_000), "1m 0s");
        assert_eq!(format_duration(3_661_000), "1h 1m");
        assert_eq!(state_label(&AgentState::Blocked), "BLOCKED / AT THE PASS");
        assert_eq!(state_label(&AgentState::Ended), "86'D / SESSION ENDED");
    }

    #[test]
    fn status_copy_is_truthful_for_live_demo_and_source_failures() {
        assert_eq!(
            status_lines(AppMode::Live, &SourceStatus::Connected, 1),
            ("MISE — LIVE".into(), "Connected to Herdr".into())
        );
        assert_eq!(
            status_lines(AppMode::Live, &SourceStatus::Connected, 0),
            (
                "MISE — LIVE".into(),
                "Waiting for agents — start one in herdr · ? help".into()
            )
        );
        assert_eq!(
            status_lines(AppMode::Demo, &SourceStatus::Timeout, 2),
            (
                "MISE — DEMO SERVICE".into(),
                "Mock feed — Nothing here is real. Herdr did not respond in time · retry · ? help"
                    .into()
            )
        );
        let diagnostic = SourceDiagnostic {
            observed_protocol: 23,
            supported_protocols: vec![17, 19, 20, 21, 22],
            next_action: "upgrade Herdr, then retry".into(),
        };
        assert_eq!(
            status_lines(
                AppMode::Demo,
                &SourceStatus::UnsupportedProtocol,
                0,
            ),
            (
                "MISE — DEMO SERVICE".into(),
                "Mock feed — Nothing here is real. Herdr protocol is unsupported · run herdr-mise --diagnostic · ? help".into()
            )
        );
        let unsupported_help =
            source_help_lines(&SourceStatus::UnsupportedProtocol, Some(&diagnostic)).join(" ");
        for expected in [
            "observed 23",
            "supported: 17, 19, 20, 21, 22",
            "upgrade Herdr, then retry",
            "herdr-mise --diagnostic",
        ] {
            assert!(unsupported_help.contains(expected), "missing {expected}");
        }
        let incompatible = SourceDiagnostic {
            observed_protocol: 20,
            supported_protocols: vec![17, 19, 20, 21, 22],
            next_action: "ensure terminal identities are unique, then retry".into(),
        };
        assert_eq!(
            status_lines(AppMode::Live, &SourceStatus::IncompatibleResponse, 0,),
            (
                "MISE — DISCONNECTED".into(),
                "Herdr returned an incompatible response · run herdr-mise --diagnostic · ? help"
                    .into()
            )
        );
        let incompatible_help =
            source_help_lines(&SourceStatus::IncompatibleResponse, Some(&incompatible)).join(" ");
        assert!(incompatible_help.contains("ensure terminal identities are unique"));
        let fallback_help = source_help_lines(&SourceStatus::UnsupportedProtocol, None).join(" ");
        assert!(fallback_help.contains("Upgrade or downgrade Herdr"));
        assert!(fallback_help.contains("herdr-mise --diagnostic"));
    }

    #[test]
    fn full_surface_renders_columns_blocked_salience_and_board() {
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![record("blocked", AgentState::Blocked)],
            workspaces: None,
        });
        apply_upsert(&mut table, record("ended", AgentState::Ended));
        let backend = TestBackend::new(110, 24);
        let mut terminal = Terminal::new(backend).unwrap();
        let now = time::macros::utc_datetime!(2026-08-13 12:02:05);
        terminal
            .draw(|frame| draw_scoped(frame, &table, None, now, None, &Scope::default()))
            .unwrap();
        let text = buffer_text(&terminal);
        for expected in [
            "MISE — LIVE",
            "Connected to Herdr",
            "AGENT",
            "STATE",
            "ELAPSED",
            "WORKSPACE",
            "TICKETS",
            "MISE",
            "Cook blocked",
            "BLOCKED / AT THE PASS",
            "2m 5s",
            "customer-api",
            "1h 1m",
            "86 BOARD",
            "Cook ended",
        ] {
            assert!(text.contains(expected), "missing {expected:?} in {text:?}");
        }
        let reversed_cells = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .filter(|cell| cell.modifier.contains(ratatui::style::Modifier::REVERSED))
            .count();
        assert_eq!(reversed_cells, 0);
        assert!(terminal
            .backend()
            .buffer()
            .content
            .iter()
            .any(|cell| cell.modifier.contains(Modifier::BOLD)));
    }

    #[test]
    fn workspace_scope_compact_header_filters_and_marks_unavailable() {
        let mut here = record("here", AgentState::Working);
        here.workspace_id = Some("ws-1".into());
        let mut elsewhere = record("elsewhere", AgentState::Blocked);
        elsewhere.workspace_id = Some("ws-2".into());
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![here, elsewhere],
            workspaces: Some(vec![WorkspaceRecord {
                id: "ws-1".into(),
                label: "/srv/Kitchen One".into(),
            }]),
        });
        let now = time::macros::utc_datetime!(2026-08-13 12:02:05);
        let mut terminal = Terminal::new(TestBackend::new(110, 24)).unwrap();
        let scope = Scope {
            id: Some("ws-1".into()),
            label: Some("/srv/Kitchen One".into()),
        };
        terminal
            .draw(|frame| draw_scoped(frame, &table, None, now, None, &scope))
            .unwrap();
        let output = buffer_text(&terminal);
        assert!(output.contains("Workspace: Kitchen One · 1 blocked elsewhere"));
        assert!(output.contains("Cook here"));
        assert!(!output.contains("Cook elsewhere"));

        let mut narrow = Terminal::new(TestBackend::new(20, 24)).unwrap();
        narrow
            .draw(|frame| draw_scoped(frame, &table, None, now, None, &scope))
            .unwrap();
        let narrow_output = buffer_text(&narrow);
        for expected in ["Workspace:", "Kitchen", "One", "blocked", "elsewhere"] {
            assert!(
                narrow_output.contains(expected),
                "missing {expected:?} in {narrow_output:?}"
            );
        }

        let unavailable = Scope {
            id: Some("removed".into()),
            label: Some("Gone".into()),
        };
        terminal
            .draw(|frame| draw_scoped(frame, &table, None, now, None, &unavailable))
            .unwrap();
        assert!(buffer_text(&terminal).contains("Workspace: Gone (unavailable)"));
        assert!(!buffer_text(&terminal).contains("Waiting for agents"));
    }

    #[tokio::test]
    async fn workspace_scope_fixture_flows_through_feed_keys_and_test_backend() {
        let mut normalizer = Normalizer::default();
        let mut raw: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/snapshot-workspace-scope.json"
        ))
        .unwrap();
        let feed = Feed::fixed(AppMode::Live, vec![]).await;
        let (mut changes, _) = feed.subscribe_snapshot().await;
        feed.apply_live(
            normalizer
                .normalize_snapshot_value(raw.clone(), "2026-08-13T12:00:00Z")
                .unwrap(),
        )
        .await;
        let mut table = AgentTable::default();
        table.apply(changes.recv().await.unwrap());
        let shutdown = CancellationToken::new();
        let mut nav = Navigation::default();

        for expected in ["scope-workspace-empty", "scope-workspace-one"] {
            assert!(!nav.key(KeyCode::Char('w'), &table, &shutdown));
            assert_eq!(nav.scope.id.as_deref(), Some(expected));
        }
        assert_eq!(table.blocked_elsewhere(nav.scope.id.as_deref()), 1);

        let now = time::macros::utc_datetime!(2026-08-13 12:02:05);
        let mut scene_terminal = Terminal::new(TestBackend::new(110, 40)).unwrap();
        scene_terminal
            .draw(|frame| {
                let mut screen = Screen::sample(&table, &nav);
                screen.now = now;
                screen.draw(frame);
            })
            .unwrap();
        let scene_output = buffer_text(&scene_terminal);
        assert!(scene_output
            .contains("Workspace: duplicate (scope-workspace-one) · 1 blocked elsewhere"));
        assert!(scene_output.contains("scope-working"));
        assert!(scene_output.contains("a all · b next blocked"));
        assert!(!scene_output.contains("scope-blocked"));

        let mut terminal = Terminal::new(TestBackend::new(110, 24)).unwrap();
        terminal
            .draw(|frame| draw_scoped(frame, &table, None, now, None, &nav.scope))
            .unwrap();
        let output = buffer_text(&terminal);
        assert!(output.contains("Workspace: duplicate (scope-workspace-one) · 1 blocked elsewhere"));
        assert!(output.contains("scope-work"));
        assert!(!output.contains("scope-blocked"));

        raw["workspaces"][0]["label"] = "renamed".into();
        feed.apply_live(
            normalizer
                .normalize_snapshot_value(raw.clone(), "2026-08-13T12:00:01Z")
                .unwrap(),
        )
        .await;
        table.apply(changes.recv().await.unwrap());
        reconcile_scope(&mut nav.scope, &table);
        assert_eq!(nav.scope.label.as_deref(), Some("renamed"));

        raw["workspaces"] = serde_json::json!([
            raw["workspaces"][1].clone(),
            raw["workspaces"][2].clone(),
            { "workspace_id": "scope-workspace-new", "label": "renamed" }
        ]);
        raw["agents"] = serde_json::json!([
            raw["agents"][1].clone(),
            {
                "terminal_id": "scope-terminal-new",
                "pane_id": "scope-pane-new",
                "workspace_id": "scope-workspace-new",
                "display_agent": "scope-new",
                "agent_status": "working"
            }
        ]);
        feed.apply_live(
            normalizer
                .normalize_snapshot_value(raw, "2026-08-13T12:00:02Z")
                .unwrap(),
        )
        .await;
        table.apply(changes.recv().await.unwrap());
        table.apply(changes.recv().await.unwrap());
        reconcile_scope(&mut nav.scope, &table);
        terminal
            .draw(|frame| draw_scoped(frame, &table, None, now, None, &nav.scope))
            .unwrap();
        let output = buffer_text(&terminal);
        assert!(output.contains("Workspace: renamed (unavailable) · 1 blocked elsewhere"));
        assert!(!output.contains("scope-new"));

        assert!(!nav.key(KeyCode::Char('a'), &table, &shutdown));
        assert_eq!(nav.scope, Scope::default());
        assert_eq!(table.scoped_agents(None).count(), 2);
    }

    #[test]
    fn deterministic_complete_buffer_goldens() {
        let mut demo = AgentTable::default();
        demo.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Demo,
            source_status: SourceStatus::UnavailableSocket,
            source_diagnostic: None,
            agents: vec![record("demo", AgentState::Working)],
            workspaces: None,
        });
        demo.apply(AgentStateEvent::Delta {
            version: 1,
            mode: AppMode::Demo,
            operation: DeltaOperation::upsert(record("finished", AgentState::Ended)),
        });
        check_screen("demo", &demo, Some(":8686 busy"));

        let mut live = AgentTable::default();
        live.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![record("blocked", AgentState::Blocked)],
            workspaces: None,
        });
        check_screen("live-blocked", &live, None);

        let mut waiting = AgentTable::default();
        waiting.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![],
            workspaces: None,
        });
        check_screen("waiting", &waiting, None);

        let mut unsupported = AgentTable::default();
        unsupported.apply(fixture("snapshot-demo-unsupported.v1.json"));
        check_screen("unsupported", &unsupported, None);
    }

    #[test]
    fn fixed_inputs_render_status_surface() {
        let backend = TestBackend::new(60, 12);
        let mut terminal = Terminal::new(backend).unwrap();
        let now = time::macros::utc_datetime!(2026-01-01 00:00:00);
        terminal
            .draw(|frame| {
                draw_scoped(
                    frame,
                    &AgentTable::default(),
                    Some("bind warning"),
                    now,
                    None,
                    &Scope::default(),
                )
            })
            .unwrap();
        let rendered = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(rendered.contains("MISE — DEMO SERVICE"));
        assert!(rendered.contains("bind warning"));
        assert!(rendered.contains("q / Esc quit"));
        assert!(!rendered.contains("tick "));
    }

    #[test]
    fn unsupported_source_treatment_stays_actionable_at_narrow_sizes() {
        let mut table = AgentTable::default();
        table.apply(fixture("snapshot-demo-unsupported.v1.json"));
        let now = time::macros::utc_datetime!(2026-01-01 00:00:00);

        for (width, height) in [(80, 24), (60, 12)] {
            let backend = TestBackend::new(width, height);
            let mut terminal = Terminal::new(backend).unwrap();
            terminal
                .draw(|frame| draw_scoped(frame, &table, None, now, None, &Scope::default()))
                .unwrap();
            let rendered = terminal
                .backend()
                .buffer()
                .content
                .chunks(usize::from(width))
                .map(|row| row.iter().map(|cell| cell.symbol()).collect::<String>())
                .collect::<Vec<_>>()
                .join(" ");
            let rendered = rendered.split_whitespace().collect::<Vec<_>>().join(" ");
            for expected in [
                "MISE — DEMO SERVICE",
                "Mock feed",
                "unsupported",
                "run herdr-mise --diagnostic",
                "Nothing here is real",
                "q / Esc quit",
            ] {
                assert!(
                    rendered.contains(expected),
                    "{width}x{height} missing {expected:?} in {rendered:?}"
                );
            }
            for moved in [
                "observed 23",
                "supported: 17, 19, 20, 21, 22",
                "upgrade or downgrade Herdr to a tested release, then retry",
            ] {
                assert!(
                    !rendered.contains(moved),
                    "{width}x{height} status kept help text {moved:?} in {rendered:?}"
                );
            }

            let mut freezer = Terminal::new(TestBackend::new(width, height)).unwrap();
            let nav = navigation(SceneView::Freezer, None);
            let mut screen = Screen::sample(&table, &nav);
            screen.capabilities.scene_supported = false;
            freezer
                .draw(|frame| {
                    screen.draw(frame);
                })
                .unwrap();
            let freezer = freezer
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect::<String>()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            for expected in [
                "Mock feed",
                "herdr-mise",
                "--diagnostic",
                "Nothing here is real",
                KEY_ESC_KITCHEN,
            ] {
                assert!(
                    freezer.contains(expected),
                    "freezer {width}x{height} missing {expected:?} in {freezer:?}"
                );
            }
        }

        let advice = source_help_lines(
            &SourceStatus::UnsupportedProtocol,
            table.source_diagnostic(),
        )
        .join(" ");
        for expected in [
            "observed 23",
            "supported: 17, 19, 20, 21, 22",
            "upgrade or downgrade Herdr to a tested release, then retry",
            "herdr-mise --diagnostic",
        ] {
            assert!(advice.contains(expected), "advice missing {expected:?}");
        }
    }

    #[test]
    fn compact_view_strips_c0_c1_del_from_herdr_strings() {
        let mut event = fixture("snapshot.v1.json");
        let tainted = "\x1b[31m\u{9b}\x7fSAFE";
        let AgentStateEvent::Snapshot {
            source_status,
            source_diagnostic,
            agents,
            ..
        } = &mut event
        else {
            unreachable!()
        };
        *source_status = SourceStatus::UnsupportedProtocol;
        *source_diagnostic = Some(SourceDiagnostic {
            observed_protocol: 23,
            supported_protocols: vec![20],
            next_action: tainted.into(),
        });
        for agent in agents.iter_mut() {
            agent.name = tainted.into();
            agent.model = tainted.into();
            agent.workspace = format!("/work/{tainted}");
        }
        let mut ended = agents[0].clone();
        ended.state = AgentState::Ended;
        let mut table = AgentTable::default();
        table.apply(event);
        apply_upsert(&mut table, ended);

        let mut terminal = Terminal::new(TestBackend::new(79, 23)).unwrap();
        terminal
            .draw(|frame| {
                draw_scoped(
                    frame,
                    &table,
                    None,
                    UtcDateTime::now(),
                    Some("agent-02"),
                    &Scope::default(),
                )
            })
            .unwrap();
        let output = buffer_text(&terminal);
        assert!(output.contains("[31mSAFE"));
        assert!(['\x1b', '\u{9b}', '\x7f']
            .into_iter()
            .all(|character| !output.contains(character)));
    }

    fn normalized_table(fixture: &str) -> AgentTable {
        let raw = std::fs::read_to_string(format!(
            "{}/tests/fixtures/{fixture}",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap();
        let normalized = Normalizer::default()
            .normalize_snapshot_value(serde_json::from_str(&raw).unwrap(), "2026-08-13T12:00:00Z")
            .unwrap();
        let mut table = AgentTable::default();
        table.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: normalized.agents,
            workspaces: Some(normalized.workspaces),
        });
        table
    }

    #[test]
    fn statistics_table_preserves_workspace_identity_across_scopes() {
        let mut table = normalized_table("snapshot-workspace-scope.json");
        let render = |table: &AgentTable, scope: &Scope, width, height| {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let mut hits = Vec::new();
            terminal
                .draw(|frame| {
                    hits = scene::tests::draw_scoped_fixture(
                        frame,
                        table,
                        None,
                        scope,
                        time::macros::utc_datetime!(2026-08-13 12:00:00),
                    );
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
            (buffer_text(&terminal), rows)
        };
        let all = Scope::default();
        let one = Scope {
            id: Some("scope-workspace-one".into()),
            label: Some("duplicate".into()),
        };
        let empty = Scope {
            id: Some("scope-workspace-empty".into()),
            label: Some("Empty".into()),
        };
        for (width, height) in [(79, 23), (120, 42)] {
            let (_, rows) = render(&table, &all, width, height);
            assert_eq!(rows.len(), 2);
            assert!(rows.iter().all(|row| row.contains("duplicate")), "{rows:?}");
            let (header, rows) = render(&table, &one, width, height);
            assert!(header.contains("1 blocked elsewhere"), "{header}");
            assert_eq!(rows.len(), 1);
            assert!(rows[0].contains("duplicate"), "{:?}", rows);
            let (header, rows) = render(&table, &empty, width, height);
            assert!(header.contains("(empty)"), "{header}");
            assert!(header.contains("1 blocked elsewhere"), "{header}");
            assert!(rows.is_empty());
        }
        let agents = table.agents().cloned().collect();
        table.apply(AgentStateEvent::Snapshot {
            version: 2,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents,
            workspaces: Some(vec![]),
        });
        let (header, rows) = render(&table, &empty, 120, 42);
        assert!(
            header.contains("Workspace: Empty (unavailable) · 1 blocked elsewhere"),
            "{header}"
        );
        assert!(rows.is_empty());
    }

    fn render_with_hits(
        table: &AgentTable,
        width: u16,
        height: u16,
        selected: Option<&str>,
    ) -> (Buffer, Vec<super::super::HitRegion>) {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        let mut hits = Vec::new();
        terminal
            .draw(|frame| {
                hits = scene::tests::draw_scoped_fixture(
                    frame,
                    table,
                    selected,
                    &Scope::default(),
                    time::macros::utc_datetime!(2026-08-13 12:00:00),
                );
            })
            .unwrap();
        (terminal.backend().buffer().clone(), hits)
    }

    #[tokio::test]
    async fn real_herdr_statistics_table_selection_is_spatially_stable() {
        let normalized = Normalizer::default()
            .normalize_snapshot_value(
                serde_json::from_str(include_str!(
                    "../../tests/fixtures/snapshot-herdr-0.8.2-p20.json"
                ))
                .unwrap(),
                "2026-08-13T12:00:00Z",
            )
            .unwrap();
        let feed = Feed::fixed(AppMode::Live, normalized.agents).await;
        let mut table = AgentTable::default();
        table.apply(feed.snapshot().await);
        let mut nav = Navigation::default();
        assert!(!nav.key(KeyCode::Tab, &table, &CancellationToken::new()));
        for (width, height) in [(120, 42), (80, 24), (79, 23), (66, 18), (60, 12)] {
            let (plain, plain_hits) = render_with_hits(&table, width, height, None);
            let (selected_buffer, selected_hits) =
                render_with_hits(&table, width, height, nav.selected.as_deref());
            assert_eq!(plain_hits, selected_hits, "{width}x{height}");
            for hit in plain_hits.iter().filter(|hit| hit.table_row) {
                for x in hit.area.x + 2..hit.area.right() {
                    assert_eq!(
                        plain[(x, hit.area.y)].symbol(),
                        selected_buffer[(x, hit.area.y)].symbol(),
                        "{width}x{height} ({x}, {})",
                        hit.area.y
                    );
                }
            }
            assert!(selected_buffer
                .content
                .iter()
                .any(|cell| cell.symbol() == ">"));
        }
        nav.key(KeyCode::BackTab, &table, &CancellationToken::new());
        assert!(nav.selected.is_some());
    }

    #[test]
    fn real_herdr_statistics_table_mouse_tracks_visible_rows() {
        let table = normalized_table("snapshot-workspace-scope.json");
        let (buffer, hits) = render_with_hits(&table, 60, 18, None);
        let rows = hits.iter().filter(|hit| hit.table_row).collect::<Vec<_>>();
        assert_eq!(rows.len(), 2);
        let line = |y| (0..60).map(|x| buffer[(x, y)].symbol()).collect::<String>();
        assert!(line(rows[0].area.y - 1).contains("AGENT"));
        assert!(line(rows[0].area.y).contains("scope…orking"));
        assert!(line(rows[1].area.y).contains("scope…locked"));
        let mut selected = None;
        let click = |hit: &super::super::HitRegion| MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: hit.area.x,
            row: hit.area.y,
            modifiers: KeyModifiers::NONE,
        };
        handle_mouse(click(rows[1]), &hits, &mut selected, false);
        assert_eq!(selected.as_deref(), Some("scope-terminal-two"));
        handle_mouse(
            MouseEvent {
                row: rows[0].area.y.saturating_sub(1),
                ..click(rows[0])
            },
            &hits,
            &mut selected,
            false,
        );
        assert_eq!(selected.as_deref(), Some("scope-terminal-two"));
        handle_mouse(click(rows[0]), &hits, &mut selected, true);
        assert_eq!(selected.as_deref(), Some("scope-terminal-two"));
        handle_mouse(
            MouseEvent {
                kind: MouseEventKind::ScrollDown,
                ..click(rows[0])
            },
            &hits,
            &mut selected,
            false,
        );
        assert_eq!(selected.as_deref(), Some("scope-terminal-two"));
        let (_, scene_hits) = render_with_hits(&table, 120, 42, None);
        let scene_row = scene_hits.iter().find(|hit| hit.table_row).unwrap();
        handle_mouse(click(scene_row), &scene_hits, &mut selected, false);
        assert_eq!(selected.as_deref(), Some(scene_row.agent_id.as_str()));
        let mut empty = normalized_table("snapshot-workspace-scope.json");
        for id in table.agents().map(|agent| agent.id.clone()) {
            empty.apply(AgentStateEvent::Delta {
                version: 2,
                mode: AppMode::Live,
                operation: DeltaOperation::Remove { agent_id: id },
            });
        }
        let (_, cleared) = render_with_hits(&empty, 120, 42, None);
        handle_mouse(click(scene_row), &cleared, &mut selected, false);
        assert_eq!(selected.as_deref(), Some(scene_row.agent_id.as_str()));
    }

    #[test]
    fn live_rows_take_priority_over_the_recent_endings_preview() {
        let mut table = normalized_table("snapshot-herdr-0.8.0-p19.json");
        for id in ["old", "older", "oldest"] {
            apply_upsert(&mut table, record(id, AgentState::Ended));
        }
        let selected = table.agents().next().unwrap().id.as_str();
        for (width, height) in [(182, 10), (50, 10), (60, 12), (110, 24)] {
            let (buffer, hits) = render_with_hits(&table, width, height, Some(selected));
            let row = hits
                .iter()
                .find(|hit| hit.table_row && hit.agent_id == selected)
                .unwrap_or_else(|| panic!("no live row at {width}x{height}: {buffer:?}"));
            let text = (0..width)
                .map(|x| buffer[(x, row.area.y)].symbol())
                .collect::<String>();
            assert!(
                text.contains(">!") && text.contains("BLOCKED"),
                "{width}x{height}: {text}"
            );
        }
    }

    #[test]
    fn narrow_table_has_readable_names_panes_and_complete_status_words() {
        let mut table = normalized_table("snapshot-herdr-0.8.2-p20.json");
        let mut cook = table.agents().next().unwrap().clone();
        cook.pane_id = Some("pane-28".into());
        cook.agent_kind = None;
        cook.name = "Codex".into();
        apply_upsert(&mut table, cook);
        for width in 20..=80 {
            let (buffer, hits) = render_with_hits(&table, width, 18, None);
            let row = hits.iter().find(|hit| hit.table_row).unwrap().area.y;
            let text = (0..width)
                .map(|x| buffer[(x, row)].symbol())
                .collect::<String>();
            let headings = (0..width)
                .map(|x| buffer[(x, row - 1)].symbol())
                .collect::<String>();
            if width >= 26 {
                assert!(text.contains("pane-28"), "{width}: {text}");
            }
            for field in ["Codex", "WORKING"] {
                assert!(text.contains(field), "{width}: {text}");
            }
            assert!(
                !text.contains("WORKING /") || text.contains("WORKING / ON THE FIRE"),
                "{width}: {text}"
            );
            assert!(
                !text.contains("Una…") && !text.contains("U…le"),
                "{width}: {text}"
            );
            assert!(
                !headings.contains("ELAP") || headings.contains("ELAPSED"),
                "{width}: {headings}"
            );
        }
    }

    #[test]
    fn real_herdr_statistics_table_compact_layout_preserves_core_values() {
        let table = normalized_table("snapshot-herdr-0.8.2-p20.json");
        let (buffer, _) = render_with_hits(&table, 60, 18, Some("fictional-terminal-20"));
        let output: String = buffer.content.iter().map(|cell| cell.symbol()).collect();
        for expected in [
            "AGENT",
            "KIND",
            "PANE",
            "WORKSPACE",
            "STATE",
            "example-cook",
            "WORKING",
            "ELAPSED",
        ] {
            assert!(
                output.contains(expected),
                "missing {expected:?} in {output:?}"
            );
        }
        assert!(!output.contains("TICKETS"));
        let blocked = normalized_table("snapshot-herdr-0.8.0-p19.json");
        let (blocked_buffer, _) = render_with_hits(
            &blocked,
            60,
            18,
            blocked.agents().next().map(|agent| agent.id.as_str()),
        );
        let blocked_text: String = blocked_buffer
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(blocked_text.contains(">! "), "{blocked_text}");
        assert!(blocked_text.contains("BLOCKED"));
        assert!(!blocked_text.contains("BLOCKED /"));
        assert!(blocked_text.contains("ELAPSED"));

        let mut first = table.agents().next().unwrap().clone();
        first.name = "Ada".into();
        first.state = AgentState::Blocked;
        first.state_entered_at = "2026-08-13T11:59:50Z".into();
        let mut second = first.clone();
        second.id = "second-blocked".into();
        second.name = "Bea".into();
        second.state_entered_at = "2026-08-13T11:59:40Z".into();
        let mut two_blocked = AgentTable::default();
        two_blocked.apply(AgentStateEvent::Snapshot {
            version: 1,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: vec![first, second],
            workspaces: None,
        });
        for width in [
            51, 52, 55, 56, 60, 71, 72, 91, 92, 97, 98, 109, 110, 141, 142,
        ] {
            let (buffer, hits) = render_with_hits(&two_blocked, width, 18, None);
            let rows = hits.iter().filter(|hit| hit.table_row).collect::<Vec<_>>();
            assert_eq!(rows.len(), 2);
            for (hit, name, elapsed) in [(rows[0], "Ada", "10s"), (rows[1], "Bea", "20s")] {
                let text = (0..width)
                    .map(|x| buffer[(x, hit.area.y)].symbol())
                    .collect::<String>();
                assert!(
                    text.contains(name) && text.contains("BLOCKED") && text.contains(elapsed),
                    "{width}x18: {text}"
                );
            }
        }
        let (narrow, hits) = render_with_hits(&two_blocked, 42, 18, None);
        assert_eq!(hits.iter().filter(|hit| hit.table_row).count(), 2);
        for (hit, name) in hits.iter().filter(|hit| hit.table_row).zip(["Ada", "Bea"]) {
            let row = (0..42)
                .map(|x| narrow[(x, hit.area.y)].symbol())
                .collect::<String>();
            assert!(row.contains(name) && row.contains("BLOCKED"), "{row}");
        }
    }

    #[test]
    fn real_herdr_stats_table_retains_selection_across_locator_changes() {
        let mut table = normalized_table("snapshot-herdr-0.8.2-p20.json");
        let selected = "fictional-terminal-20";
        let mut long_agent = table
            .agents()
            .find(|agent| agent.id == selected)
            .unwrap()
            .clone();
        long_agent.pane_id = Some("fictional-pane-with-a-long-shared-prefix-20".into());
        long_agent.workspace = "/work/example-kitchen-with-a-long-label".into();
        apply_upsert(&mut table, long_agent);
        let before = render_with_hits(&table, 160, 48, Some(selected)).0;
        let inspection = render_scene(&table, 80, 24, Some(selected), SceneView::Kitchen, true);
        assert!(inspection.contains("fictional-pane-with-a-long-shared-prefix-20"));
        assert!(inspection.contains("/work/example-kitchen-with-a-long-label"));
        let moved = normalized_table("snapshot-herdr-0.8.2-p20-moved.json");
        table.apply(AgentStateEvent::Snapshot {
            version: 2,
            mode: AppMode::Live,
            source_status: SourceStatus::Connected,
            source_diagnostic: None,
            agents: moved.agents().cloned().collect(),
            workspaces: Some(moved.workspaces().to_vec()),
        });
        let after = render_with_hits(&table, 160, 48, Some(selected)).0;
        let text = |buffer: &Buffer| {
            (0..buffer.area.height)
                .map(|y| {
                    (0..buffer.area.width)
                        .map(|x| buffer[(x, y)].symbol())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        assert!(text(&before).contains("fictional-pane-with-a-long-shared-prefix-20"));
        assert!(text(&before).contains("/work/example-kitchen-with-a-long-label"));
        assert!(!text(&before).contains("moved"));
        assert!(text(&after).contains("moved"));
        assert!(text(&after).contains(">"));
    }

    #[test]
    fn freezer_preserves_an_unknown_final_state_and_unavailable_tickets_through_replay() {
        let mut table = AgentTable::default();
        table.apply(fixture("snapshot-provenance.v1.json"));
        let mut ended = table
            .agents()
            .find(|a| a.id == "fictional-unknown")
            .unwrap()
            .clone();
        ended.state = AgentState::Ended;
        apply_upsert(&mut table, ended.clone());
        apply_upsert(&mut table, ended);
        assert_eq!(table.board().len(), 1);
        let text = render_scene(
            &table,
            79,
            23,
            Some(&table.board()[0].lifetime_id),
            SceneView::Freezer,
            false,
        );
        assert!(!text.contains("IDLE / PREPPING"), "{text}");
        assert!(text.contains("UNKNOWN"), "{text}");
        assert!(text.contains("Tickets: Unavailable"), "{text}");
    }

    #[test]
    fn stats_table_preserves_truthful_modes_without_color() {
        let mut table = AgentTable::default();
        table.apply(fixture("snapshot-provenance.v1.json"));
        let mut terminal = Terminal::new(TestBackend::new(110, 24)).unwrap();
        terminal
            .draw(|frame| {
                draw_scoped(
                    frame,
                    &table,
                    None,
                    UtcDateTime::now(),
                    Some("fictional-unknown"),
                    &Scope::default(),
                )
            })
            .unwrap();
        let output = buffer_text(&terminal);
        assert!(output.contains("UNKNOWN / AT PREP"));
        assert!(output.contains("Unavailable"), "{output}");
        assert!(output.contains(">"));
        assert!(!terminal
            .backend()
            .buffer()
            .content
            .iter()
            .any(|cell| cell.modifier.contains(Modifier::REVERSED)));
    }
}
