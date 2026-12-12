pub mod layout;
pub mod particles;
pub mod sprites;

use ratatui::{
    layout::Rect,
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Borders, Clear, Paragraph, Wrap},
    Frame,
};
use time::UtcDateTime;

use self::layout::{compute_freezer_layout, compute_kitchen_composition, PixelRect, SceneLayout};
use super::{
    canvas::{rgb_to_xterm256, ColorMode, PixelCanvas},
    state::{AgentTable, BoardEntry, BOARD_CAP},
    theme, view, HitRegion, Navigation, SceneView, TerminalCapabilities, HELP_LINES, KEY_ALL,
    KEY_BLOCKED, KEY_ESC_CLOSE, KEY_ESC_KITCHEN, KEY_FREEZER, KEY_HELP, KEY_INSPECT, KEY_KITCHEN,
    KEY_QUIT, KEY_QUIT_ESC, KEY_SCOPE, KEY_SELECT,
};
use crate::protocol::{AgentRecord, AgentState, AppMode, SourceStatus};

fn mapped(color: Color, mode: ColorMode) -> Color {
    match (mode, color) {
        (ColorMode::Xterm256, Color::Rgb(red, green, blue)) => {
            Color::Indexed(rgb_to_xterm256(red, green, blue))
        }
        _ => color,
    }
}

fn pixel_color(key: u8, agent: &AgentRecord) -> Option<Color> {
    match key {
        b'H' | b'C' => Some(theme::COAT),
        b'h' | b'c' => Some(theme::COAT_LO),
        b'S' | b'K' => Some(theme::SKIN),
        b'e' => Some(theme::EYE),
        b'a' => Some(theme::accent(agent.accent_index)),
        b'A' => Some(theme::accent_dim(agent.accent_index)),
        b'D' => Some(theme::PANTS),
        b'B' => Some(theme::BOOT),
        b'k' => Some(theme::STEEL),
        b'W' => Some(theme::PLATE),
        b'G' => Some(theme::GREEN),
        b'R' => Some(theme::SKIN_MAD),
        b'b' => Some(theme::BROW_MAD),
        b'o' => Some(theme::BAND),
        b'Z' => Some(theme::STEAM_HI),
        b'z' => Some(theme::STEAM),
        _ => None,
    }
}

fn cell_rect(rect: PixelRect) -> Rect {
    Rect::new(rect.x, rect.y / 2, rect.width, rect.height.div_ceil(2))
}

fn pane_rect(area: Rect, rect: Rect) -> Rect {
    Rect::new(area.x + rect.x, area.y + rect.y, rect.width, rect.height)
}

fn put_inside(canvas: &mut PixelCanvas, station: PixelRect, x: i32, y: i32, color: Color) {
    if x > i32::from(station.x)
        && x < i32::from(station.right().saturating_sub(1))
        && y > i32::from(station.y)
        && y < i32::from(station.bottom().saturating_sub(1))
    {
        canvas.put(x, y, color);
    }
}

fn motion_tick(tick: u64, reduced_motion: bool) -> u64 {
    if reduced_motion {
        0
    } else {
        tick
    }
}

fn draw_sprite(canvas: &mut PixelCanvas, station: PixelRect, agent: &AgentRecord, tick: u64) {
    let sprite = sprites::cook_sprite(&agent.state, tick);
    if sprite.rows.is_empty()
        || station.width < sprites::SPRITE_WIDTH as u16 + 2
        || station.height < 8
    {
        return;
    }
    let working = agent.state == AgentState::Working;
    let avail_h = station.height.saturating_sub(2).max(1);
    let avail_w = station.width.saturating_sub(2).max(1);
    let row_step = (sprites::SPRITE_HALF_ROWS as u16).div_ceil(avail_h).max(1);
    let col_step = (sprites::SPRITE_WIDTH as u16).div_ceil(avail_w).max(1);
    let drawn_h = (sprites::SPRITE_HALF_ROWS as u16).div_ceil(row_step);
    let drawn_w = (sprites::SPRITE_WIDTH as u16).div_ceil(col_step);
    let centered = station.x + station.width.saturating_sub(drawn_w) / 2;
    let sprite_x = i32::from(centered.saturating_sub(u16::from(working) * theme::WORKING_SHIFT));
    let sprite_y = i32::from(station.y + station.height.saturating_sub(drawn_h) / 2);
    if working && station.width >= theme::TICKET_MIN_STATION_WIDTH {
        let ticket_x = i32::from(station.x) + theme::TICKET_X_INSET;
        let ticket_y = i32::from(station.y) + theme::TICKET_Y_INSET;
        for row in 0..theme::TICKET_HEIGHT {
            for column in 0..theme::TICKET_WIDTH {
                put_inside(
                    canvas,
                    station,
                    ticket_x + column,
                    ticket_y + row,
                    theme::PLATE,
                );
            }
        }
        for column in theme::TICKET_PIN_START..=theme::TICKET_PIN_END {
            put_inside(
                canvas,
                station,
                ticket_x + column,
                ticket_y + theme::TICKET_PIN_Y,
                theme::STEEL_LO,
            );
        }
        for column in 0..theme::TICKET_MARK_W {
            put_inside(
                canvas,
                station,
                ticket_x + column,
                ticket_y + theme::TICKET_MARK_Y1,
                theme::STEAM,
            );
            put_inside(
                canvas,
                station,
                ticket_x + column,
                ticket_y + theme::TICKET_MARK_Y2,
                theme::STEAM,
            );
        }
        for column in 0..theme::TICKET_MARK3_W {
            put_inside(
                canvas,
                station,
                ticket_x + column,
                ticket_y + theme::TICKET_MARK_Y3,
                theme::STEAM,
            );
        }
    }

    for (row_index, row) in sprite.rows.iter().enumerate() {
        if !(row_index as u16).is_multiple_of(row_step) {
            continue;
        }
        let dy = row_index as u16 / row_step;
        for (column, key) in row.bytes().enumerate() {
            if !(column as u16).is_multiple_of(col_step) {
                continue;
            }
            if let Some(color) = pixel_color(key, agent) {
                put_inside(
                    canvas,
                    station,
                    sprite_x + i32::from(column as u16 / col_step),
                    sprite_y + i32::from(dy),
                    color,
                );
            }
        }
    }

    if !working || station.width < theme::TICKET_MIN_STATION_WIDTH {
        return;
    }

    let pot_x = sprite_x + theme::POT_X_OFFSET;
    let pot_y = sprite_y + theme::POT_Y_OFFSET;
    for column in 0..theme::POT_WIDTH {
        put_inside(canvas, station, pot_x + column, pot_y, theme::POT_HI);
        put_inside(canvas, station, pot_x + column, pot_y + 1, theme::POT);
        put_inside(
            canvas,
            station,
            pot_x + column,
            pot_y + theme::POT_BODY_ROWS,
            theme::POT,
        );
    }
    put_inside(
        canvas,
        station,
        pot_x + theme::POT_SPOUT_X,
        pot_y + theme::POT_SPOUT_Y,
        theme::POT_HI,
    );
    let (left_fire, right_fire) = if tick.is_multiple_of(2) {
        (theme::FIRE_HI, theme::FIRE)
    } else {
        (theme::FIRE, theme::FIRE_HI)
    };
    put_inside(
        canvas,
        station,
        pot_x + theme::FIRE_LEFT_X,
        pot_y + theme::FIRE_Y,
        left_fire,
    );
    put_inside(
        canvas,
        station,
        pot_x + theme::FIRE_RIGHT_X,
        pot_y + theme::FIRE_Y,
        right_fire,
    );

    for particle in particles::steam_at_tick(
        tick,
        (pot_x + theme::POT_WIDTH / 2) as i16,
        (pot_y - 1) as i16,
    ) {
        put_inside(
            canvas,
            station,
            i32::from(particle.x),
            i32::from(particle.y),
            if particle.shade == 0 {
                theme::STEAM_HI
            } else {
                theme::STEAM
            },
        );
    }
}

fn draw_spirit(canvas: &mut PixelCanvas, slot: PixelRect, pose: u8) {
    let sprite = sprites::spirit_sprite(pose);
    let x = slot.x + slot.width.saturating_sub(sprite.width() as u16) / 2;
    let y = slot.y;
    for (row, pixels) in sprite.rows.iter().enumerate() {
        for (column, key) in pixels.bytes().enumerate() {
            let color = match key {
                b'H' | b'C' | b'S' | b'K' | b'a' => Some(theme::SPIRIT),
                b'h' | b'c' | b'A' | b'D' | b'B' => Some(theme::SPIRIT_DIM),
                b'X' | b'e' => Some(theme::EYE),
                b't' => Some(theme::SKIN_MAD),
                b'o' => Some(theme::BAND),
                _ => None,
            };
            if let Some(color) = color {
                canvas.put(
                    i32::from(x) + column as i32,
                    i32::from(y) + row as i32,
                    color,
                );
            }
        }
    }
}

fn draw_ice_cubes(canvas: &mut PixelCanvas, floor: PixelRect) {
    let size = theme::ICE_CUBE_SIZE;
    let origin_x = i32::from(floor.x.saturating_add(theme::ICE_CUBE_X_INSET));
    let origin_y = i32::from(floor.bottom().saturating_sub(theme::ICE_CUBE_Y_INSET));
    for (col, height) in theme::ICE_CUBE_STACKS {
        for level in 0..height {
            canvas.fill_rect(
                origin_x + col * (size + 1),
                origin_y - level * (size + 1),
                size,
                size,
                if level % 2 == 0 {
                    theme::STEAM_HI
                } else {
                    theme::ICE
                },
            );
        }
    }
}

fn draw_gravestone(canvas: &mut PixelCanvas, floor: PixelRect) {
    let x = i32::from(floor.right().saturating_sub(theme::GRAVE_X_INSET));
    let y = i32::from(floor.bottom().saturating_sub(theme::GRAVE_Y_INSET));
    canvas.fill_rect(
        x,
        y + theme::GRAVE_BODY_Y,
        theme::GRAVE_W,
        theme::GRAVE_H,
        theme::STEEL,
    );
    canvas.fill_rect(
        x + theme::GRAVE_CAP_X,
        y,
        theme::GRAVE_CAP_W,
        theme::GRAVE_CAP_H,
        theme::ICE_LO,
    );
}

fn draw_icicles_and_puddles(canvas: &mut PixelCanvas, area: Rect, floor: PixelRect) {
    for x in (theme::ICICLE_MARGIN..area.width.saturating_sub(theme::ICICLE_MARGIN))
        .step_by(theme::ICICLE_STEP)
    {
        canvas.fill_rect(
            i32::from(x),
            theme::ICICLE_Y,
            1,
            i32::from(theme::ICICLE_BASE_H + x % theme::ICICLE_H_MOD),
            theme::ICE,
        );
    }
    canvas.fill_rect(
        i32::from(floor.x.saturating_add(theme::PUDDLE_NEAR_X)),
        i32::from(floor.bottom().saturating_sub(theme::PUDDLE_NEAR_Y)),
        theme::PUDDLE_NEAR_W,
        theme::PUDDLE_NEAR_H,
        theme::STEAM_HI,
    );
    canvas.fill_rect(
        i32::from(floor.x.saturating_add(theme::PUDDLE_FAR_X)),
        i32::from(floor.bottom().saturating_sub(theme::PUDDLE_FAR_Y)),
        theme::PUDDLE_FAR_W,
        theme::PUDDLE_FAR_H,
        theme::ICE,
    );
}

fn render_line(frame: &mut Frame<'_>, area: Rect, x: u16, y: u16, width: u16, line: Line<'_>) {
    if x >= area.width || y >= area.height || width == 0 {
        return;
    }
    frame.render_widget(
        Paragraph::new(line),
        Rect::new(area.x + x, area.y + y, width.min(area.width - x), 1),
    );
}

fn format_runtime(milliseconds: u64) -> String {
    let seconds = milliseconds / 1_000;
    format!("{:02}:{:02}", seconds / 60, seconds % 60)
}

fn split_line(text: &str, width: usize) -> (&str, &str) {
    let prefix = view::take_width(text, width, false);
    if prefix.len() == text.len() {
        return (text, "");
    }
    let split = prefix.rfind(char::is_whitespace).unwrap_or(prefix.len());
    (&text[..split], text[split..].trim_start())
}

/// The 86 board takes up part of the second header row in the kitchen.
fn draw_lines(
    frame: &mut Frame<'_>,
    area: Rect,
    mut y: u16,
    widths: &[u16],
    mut text: &str,
    style: Style,
) -> u16 {
    for (index, &width) in widths.iter().enumerate() {
        if text.is_empty() {
            break;
        }
        let (line, rest) = if index + 1 == widths.len() {
            (text, "")
        } else {
            split_line(text, width.into())
        };
        render_line(
            frame,
            area,
            theme::KITCHEN_GUTTER,
            y,
            width,
            Line::styled(line, style),
        );
        text = rest;
        y += 1;
    }
    y
}

fn board_line(entry: &BoardEntry, width: usize) -> String {
    let runtime = if entry.session.runtime_ms == 0 {
        "—".into()
    } else {
        format_runtime(entry.session.runtime_ms)
    };
    board_columns(
        &view::sanitize_external(&entry.name).to_uppercase(),
        &runtime,
        width,
    )
}

fn spirit_label(name: &str) -> String {
    let name = view::sanitize_external(name).to_uppercase();
    let width = usize::from(theme::SPIRIT_BAY_WIDTH);
    if view::display_width(&name) <= width {
        return name;
    }
    format!(
        "{}…{}",
        view::take_width(&name, width - 4, false),
        view::take_width(&name, 3, true)
    )
}

fn board_columns(name: &str, mise: &str, width: usize) -> String {
    let facts = theme::BOARD_FACT_WIDTH.max(view::display_width(mise)) + 1;
    if width <= facts {
        return view::take_width(name, width, false).into();
    }
    let name = view::take_width(name, width - facts, false);
    let padding = width - view::display_width(name);
    format!("{name}{mise:>padding$}")
}

fn draw_help(
    frame: &mut Frame<'_>,
    table: &AgentTable,
    color_mode: ColorMode,
    selected: Option<&AgentRecord>,
    scroll: u16,
) {
    let area = frame.area();
    let mut lines = vec![Line::from("↑/↓ scroll details · Esc close")];
    if let Some(agent) = selected {
        lines.push(Line::from(format!(
            "Pane locator: {}",
            agent
                .pane_id
                .as_deref()
                .map(view::sanitize_external)
                .unwrap_or_else(|| "Unavailable".into())
        )));
        lines.push(Line::from(format!(
            "Workspace: {}",
            view::sanitize_external(&agent.workspace)
        )));
    }
    lines.extend(
        view::source_help_lines(table.source_status(), table.source_diagnostic())
            .into_iter()
            .map(Line::from),
    );
    lines.push(Line::from(
        "First connection: start Herdr, then run herdr-mise --tui",
    ));
    lines.extend(HELP_LINES.map(Line::from));
    let width = lines
        .iter()
        .map(|line| line.width() as u16)
        .max()
        .unwrap_or_default()
        .saturating_add(4)
        .min(area.width);
    let line_width = width.saturating_sub(2).max(1);
    let paragraph = Paragraph::new(lines).wrap(Wrap { trim: false }).block(
        Block::default().borders(Borders::ALL).style(
            Style::default()
                .fg(mapped(theme::TEXT, color_mode))
                .bg(mapped(theme::PANEL2, color_mode)),
        ),
    );
    let content_height = u16::try_from(paragraph.line_count(line_width)).unwrap_or(u16::MAX);
    let height = content_height.saturating_add(2).min(area.height);
    let overlay = Rect::new(
        area.x + area.width.saturating_sub(width) / 2,
        area.y + area.height.saturating_sub(height) / 2,
        width,
        height,
    );
    frame.render_widget(Clear, overlay);
    frame.render_widget(
        paragraph.scroll((
            scroll.min(content_height.saturating_sub(height.saturating_sub(2))),
            0,
        )),
        overlay,
    );
}

/// Everything used to paint one frame. The roster and navigation are borrowed
/// so the scene, table and help card all see the same selection and scope.
pub(super) struct Screen<'a> {
    pub table: &'a AgentTable,
    pub navigation: &'a Navigation,
    pub warning: Option<&'a str>,
    pub capabilities: TerminalCapabilities,
    pub now: UtcDateTime,
    pub tick: u64,
}

impl Screen<'_> {
    fn draw_header(&self, frame: &mut Frame<'_>, area: Rect, widths: &[u16]) -> u16 {
        let (title, source) = view::scoped_header(self.table, &self.navigation.scope);
        let mode = self.capabilities.color_mode;
        render_line(
            frame,
            area,
            theme::KITCHEN_GUTTER,
            1,
            widths[0],
            Line::styled(
                title,
                Style::default()
                    .fg(mapped(theme::TEXT, mode))
                    .add_modifier(Modifier::BOLD),
            ),
        );
        draw_lines(
            frame,
            area,
            2,
            widths,
            &source,
            Style::default().fg(mapped(theme::DIM, mode)),
        )
    }

    // Both presentations use the same whole hints. Keep the web warning and
    // the way out visible before spending space on optional shortcuts.
    pub(super) fn footer(&self, width: u16) -> String {
        let selected = self.navigation.selection().is_some();
        let board = format!("86 {}/{BOARD_CAP}", self.table.board().len());
        let mut status = self
            .warning
            .map(view::sanitize_external)
            .unwrap_or_default();
        let mut remaining = usize::from(width).saturating_sub(view::display_width(&status));
        let (primary, short) = match (selected, self.navigation.view) {
            (true, _) => (KEY_ESC_CLOSE, "Esc"),
            (false, SceneView::Kitchen) => (KEY_QUIT_ESC, KEY_QUIT),
            (false, SceneView::Freezer) => (KEY_ESC_KITCHEN, "Esc"),
        };
        let needed = primary.len() + if status.is_empty() { 0 } else { 3 };
        let close = if remaining >= needed { primary } else { short };
        if !status.is_empty() && remaining >= needed + "Web ".len() {
            status.insert_str(0, "Web ");
            remaining -= "Web ".len();
        }
        let mut hint = |key: &str| view::push_shortcut(&mut status, &mut remaining, key);
        hint(close);
        if !self.table.disconnected()
            && self
                .table
                .scoped_agents(self.navigation.scope.id.as_deref())
                .any(AgentRecord::is_blocked)
        {
            hint(KEY_BLOCKED);
        }
        hint(KEY_HELP);
        hint(&board);
        if self.navigation.view == SceneView::Kitchen {
            hint(KEY_FREEZER);
            hint(KEY_SCOPE);
            hint(KEY_ALL);
            hint("R recap");
            hint(KEY_SELECT);
        } else {
            hint(KEY_INSPECT);
            hint(KEY_KITCHEN);
            hint(KEY_QUIT);
        }
        status
    }

    fn draw_footer(&self, frame: &mut Frame<'_>, area: Rect) {
        let gutter = theme::KITCHEN_GUTTER;
        let width = area.width.saturating_sub(2 * gutter);
        let style = Style::default().fg(mapped(theme::DIM, self.capabilities.color_mode));
        render_line(
            frame,
            area,
            gutter,
            area.height.saturating_sub(1),
            width,
            Line::styled(self.footer(width), style),
        );
    }

    pub fn draw(&self, frame: &mut Frame<'_>) -> (usize, Vec<HitRegion>) {
        let nav = self.navigation;
        let area = frame.area();
        let selected_id = nav.selection();
        let (offset, hits) = match nav.view {
            SceneView::Freezer => {
                draw_freezer(frame, self);
                (nav.offset, Vec::new())
            }
            SceneView::Kitchen => {
                let agents = self
                    .table
                    .scoped_agents(nav.scope.id.as_deref())
                    .collect::<Vec<_>>();
                let composition = self
                    .capabilities
                    .scene_supported
                    .then(|| compute_kitchen_composition(area.width, area.height, agents.len()))
                    .flatten();
                if let Some(composition) = composition {
                    let kitchen_area =
                        Rect::new(area.x, area.y, area.width, composition.scene_height);
                    let table_area = Rect::new(
                        area.x,
                        kitchen_area.bottom(),
                        area.width,
                        composition.table_height,
                    );
                    let mut hits =
                        draw_kitchen(frame, kitchen_area, self, &composition.layout, &agents);
                    let (offset, rows) = view::render_stats_table(
                        frame,
                        table_area,
                        &agents,
                        selected_id,
                        nav.offset,
                        self.now,
                    );
                    hits.extend(rows);
                    (offset, hits)
                } else {
                    view::draw_table(frame, self, &agents)
                }
            }
        };
        if let Some(scroll) = nav.help_scroll() {
            let selected = self
                .table
                .scoped_agents(nav.scope.id.as_deref())
                .find(|agent| Some(agent.id.as_str()) == selected_id);
            draw_help(
                frame,
                self.table,
                self.capabilities.color_mode,
                selected,
                scroll,
            );
            return (nav.offset, Vec::new());
        }
        (offset, hits)
    }
}

pub(crate) fn draw_recap(
    frame: &mut Frame<'_>,
    table: &AgentTable,
    scope: &super::Scope,
    now: UtcDateTime,
    offset: usize,
) -> usize {
    view::draw_service_recap(frame, table, scope, super::unix_millis(now), offset)
}

fn draw_kitchen(
    frame: &mut Frame<'_>,
    area: Rect,
    screen: &Screen<'_>,
    layout: &SceneLayout,
    agents: &[&AgentRecord],
) -> Vec<HitRegion> {
    let Screen {
        table,
        now,
        tick,
        navigation,
        capabilities,
        ..
    } = *screen;
    let TerminalCapabilities {
        color_mode,
        reduced_motion,
        ..
    } = capabilities;
    let selected_id = navigation.selection();
    let mut canvas = PixelCanvas::new(
        area.width,
        area.height.saturating_mul(2),
        theme::WALL,
        color_mode,
    );
    let floor_y = theme::KITCHEN_HEADER_BAND.saturating_add(theme::KITCHEN_PASS_BAND);
    canvas.fill_rect(
        0,
        floor_y.into(),
        area.width.into(),
        theme::KITCHEN_FLOOR_SEAM_HEIGHT.into(),
        theme::SEAM,
    );
    let floor_start = floor_y.saturating_add(theme::KITCHEN_FLOOR_SEAM_HEIGHT);
    canvas.fill_rect(
        0,
        floor_start.into(),
        area.width.into(),
        i32::from(area.height.saturating_mul(2).saturating_sub(floor_start)),
        theme::FLOOR,
    );
    canvas.fill_rect(
        layout.board.x.into(),
        layout.board.y.into(),
        layout.board.width.into(),
        layout.board.height.into(),
        theme::BOARD,
    );
    canvas.fill_rect(
        i32::from(layout.pass.x + theme::KITCHEN_PASS_SHADOW_OFFSET),
        i32::from(layout.pass.y + theme::KITCHEN_PASS_SHADOW_OFFSET),
        layout.pass.width.into(),
        layout.pass.height.into(),
        theme::CONTACT_SHADOW,
    );
    canvas.fill_rect(
        layout.pass.x.into(),
        layout.pass.y.into(),
        layout.pass.width.into(),
        theme::KITCHEN_PASS_EDGE_HEIGHT.into(),
        theme::STEEL,
    );
    canvas.fill_rect(
        layout.pass.x.into(),
        i32::from(layout.pass.y + theme::KITCHEN_PASS_EDGE_HEIGHT),
        layout.pass.width.into(),
        theme::KITCHEN_PASS_EDGE_HEIGHT.into(),
        theme::STEEL_LO,
    );
    for (station, agent) in layout.stations.iter().copied().zip(agents) {
        canvas.fill_rect(
            i32::from(station.x + theme::KITCHEN_STATION_SHADOW_X_INSET),
            i32::from(station.y + theme::KITCHEN_STATION_SHADOW_Y_INSET),
            i32::from(
                station
                    .width
                    .saturating_sub(theme::KITCHEN_STATION_SHADOW_X_INSET),
            ),
            i32::from(
                station
                    .height
                    .saturating_sub(theme::KITCHEN_STATION_SHADOW_Y_INSET),
            ),
            theme::CONTACT_SHADOW,
        );
        canvas.fill_rect(
            i32::from(station.x + 1),
            i32::from(station.y + 2),
            i32::from(station.width.saturating_sub(2)),
            i32::from(station.height.saturating_sub(4)),
            theme::PANEL,
        );
        if agent.state == AgentState::Done && station.height >= 6 {
            canvas.fill_rect(
                i32::from(station.x + 1),
                i32::from(station.bottom().saturating_sub(6)),
                i32::from(station.width.saturating_sub(2)),
                2,
                theme::GREEN,
            );
        }
        draw_sprite(
            &mut canvas,
            station,
            agent,
            motion_tick(tick, reduced_motion),
        );
    }
    frame.render_widget(&canvas, area);

    // Always-neutral room frame; escalation stays local to blocked stations.
    frame.render_widget(
        Block::default()
            .borders(Borders::ALL)
            .border_style(Style::default().fg(mapped(theme::FRAME, color_mode))),
        area,
    );

    let padding = 2 * theme::KITCHEN_GUTTER;
    let service_width = layout.board.x.saturating_sub(padding);
    screen.draw_header(
        frame,
        area,
        &[area.width.saturating_sub(padding), service_width],
    );
    let (attention, counts) = view::service_lines(screen);
    draw_lines(
        frame,
        area,
        5,
        &[service_width; 2],
        &counts,
        Style::default().fg(mapped(theme::TEXT, color_mode)),
    );

    let board_area = cell_rect(layout.board);
    frame.render_widget(
        Block::default()
            .borders(Borders::ALL)
            .title(Span::styled(
                " 86 BOARD ",
                Style::default()
                    .fg(mapped(theme::BRASS, color_mode))
                    .add_modifier(Modifier::BOLD),
            ))
            .border_style(Style::default().fg(mapped(theme::FRAME, color_mode))),
        pane_rect(area, board_area),
    );
    if !table.board().is_empty() {
        let width = usize::from(board_area.width.saturating_sub(4));
        render_line(
            frame,
            area,
            board_area.x + 2,
            board_area.y + 1,
            board_area.width.saturating_sub(4),
            Line::styled(
                board_columns("COOK", "MISE TIME", width),
                Style::default()
                    .fg(mapped(theme::CHALK, color_mode))
                    .bg(mapped(theme::BOARD, color_mode)),
            ),
        );
        for (row, entry) in table.board().iter().rev().take(3).enumerate() {
            render_line(
                frame,
                area,
                board_area.x + 2,
                board_area.y + 2 + row as u16,
                board_area.width.saturating_sub(4),
                Line::styled(
                    board_line(entry, width),
                    Style::default()
                        .fg(mapped(theme::CHALK, color_mode))
                        .bg(mapped(theme::BOARD, color_mode)),
                ),
            );
        }
    }

    let urgent = !table.disconnected() && agents.iter().any(|agent| agent.is_blocked());
    let style = if urgent {
        Style::default()
            .fg(mapped(theme::RED_HI, color_mode))
            .bg(mapped(theme::PANEL2, color_mode))
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(mapped(theme::TEXT, color_mode))
    };
    render_line(
        frame,
        area,
        theme::KITCHEN_GUTTER + 2,
        layout.pass.y / 2,
        layout.pass.width.saturating_sub(2),
        Line::styled(attention, style),
    );

    let mut hits = Vec::with_capacity(agents.len());
    for (station, agent) in layout.stations.iter().copied().zip(agents.iter().copied()) {
        let station_area = cell_rect(station);
        hits.push(HitRegion {
            area: pane_rect(area, station_area),
            agent_id: agent.id.clone(),
            table_row: false,
        });
        let blocked = agent.is_blocked() && !table.disconnected();
        let selected = selected_id == Some(agent.id.as_str());
        frame.render_widget(
            Block::default()
                .borders(Borders::ALL)
                .border_type(if blocked || selected {
                    BorderType::Double
                } else {
                    BorderType::Plain
                })
                .border_style(Style::default().fg(mapped(
                    if blocked {
                        theme::RED
                    } else if selected {
                        theme::BRASS
                    } else {
                        theme::STEEL_LO
                    },
                    color_mode,
                ))),
            pane_rect(area, station_area),
        );

        let chip = agent
            .session
            .observed_tickets()
            .map_or_else(|| " ?T ".to_owned(), |n| format!(" {n}T "));
        let chip_width = chip.chars().count() as u16;
        render_line(
            frame,
            area,
            station_area.right().saturating_sub(chip_width + 1),
            station_area.y,
            chip_width,
            Line::styled(
                chip,
                Style::default()
                    .fg(mapped(theme::BG, color_mode))
                    .bg(mapped(theme::accent(agent.accent_index), color_mode))
                    .add_modifier(Modifier::BOLD),
            ),
        );

        if blocked && station_area.height >= 3 {
            let banner = format!(
                "‼ BLOCKED {} ‼",
                format_runtime(view::elapsed_ms(agent, now).unwrap_or(0))
            );
            let banner_width = banner.chars().count() as u16;
            let banner_x = station_area
                .x
                .saturating_add(station_area.width.saturating_sub(banner_width) / 2);
            render_line(
                frame,
                area,
                banner_x,
                station_area.bottom().saturating_sub(2),
                banner_width.min(station_area.width),
                Line::styled(
                    banner,
                    Style::default()
                        .fg(mapped(theme::TEXT, color_mode))
                        .bg(mapped(theme::RED_DIM, color_mode))
                        .add_modifier(Modifier::BOLD),
                ),
            );
        }

        let (mut word, word_color, word_bold) = match agent.state {
            AgentState::Idle => ("PREP", theme::DIM, false),
            AgentState::Working => ("FIRE", theme::FIRE, false),
            AgentState::Blocked => ("AT THE PASS", theme::RED_HI, true),
            AgentState::Done => ("PLATED ✓", theme::GREEN, false),
            AgentState::Ended => unreachable!("ended agents are not active stations"),
        };
        if agent.state_known == Some(false) {
            word = "UNKNOWN";
        }
        let available = station_area.width.saturating_sub(4);
        let suffix = format!("· {word} ");
        let maximum_name = usize::from(available)
            .saturating_sub(view::display_width(&suffix) + 2)
            .max(1);
        let display_name = view::station_display_name(agent, agents, maximum_name);
        render_line(
            frame,
            area,
            station_area.x + 2,
            station_area.bottom().saturating_sub(1),
            available,
            Line::from(vec![
                Span::styled(
                    format!(" {display_name} "),
                    Style::default()
                        .fg(mapped(theme::TEXT, color_mode))
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    suffix,
                    Style::default()
                        .fg(mapped(word_color, color_mode))
                        .add_modifier(if word_bold {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ),
            ]),
        );
    }

    if table.agents().next().is_none()
        && table.mode() == AppMode::Live
        && table.source_status() == &SourceStatus::Connected
    {
        let waiting = "Waiting for agents — start one in herdr";
        render_line(
            frame,
            area,
            area.width.saturating_sub(waiting.chars().count() as u16) / 2,
            area.height / 2,
            waiting.chars().count() as u16,
            Line::styled(waiting, Style::default().fg(mapped(theme::DIM, color_mode))),
        );
    }

    screen.draw_footer(frame, area);
    hits
}

fn draw_freezer(frame: &mut Frame<'_>, screen: &Screen<'_>) {
    let Screen {
        table,
        tick,
        navigation,
        capabilities,
        ..
    } = *screen;
    let TerminalCapabilities {
        color_mode,
        reduced_motion,
        scene_supported,
    } = capabilities;
    let selected_id = navigation.selection();
    let area = frame.area();
    let layout = scene_supported
        .then(|| {
            let ids = table
                .board()
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>();
            compute_freezer_layout(area.width, area.height.saturating_mul(2), &ids)
        })
        .flatten();
    let Some(layout) = layout else {
        view::draw_freezer_table(frame, screen);
        return;
    };
    let mut canvas = PixelCanvas::new(
        area.width,
        area.height.saturating_mul(2),
        theme::STEEL_LO,
        color_mode,
    );
    canvas.fill_rect(
        theme::FREEZER_SHELL_INSET,
        theme::FREEZER_SHELL_INSET,
        i32::from(area.width) - theme::FREEZER_SHELL_INSET * 2,
        i32::from(area.height.saturating_mul(2)) - theme::FREEZER_SHELL_INSET * 2,
        theme::STEEL,
    );
    canvas.fill_rect(
        layout.floor.x.into(),
        layout.floor.y.into(),
        layout.floor.width.into(),
        layout.floor.height.into(),
        theme::FREEZER_FLOOR,
    );
    for (rack_index, rack) in layout.racks.into_iter().enumerate() {
        canvas.fill_rect(
            rack.x.into(),
            rack.y.into(),
            rack.width.into(),
            rack.height.into(),
            theme::STEEL_LO,
        );
        for shelf in 1..theme::FREEZER_SHELF_DIVISIONS {
            let y = rack.y + rack.height * shelf / theme::FREEZER_SHELF_DIVISIONS;
            canvas.fill_rect(
                rack.x.into(),
                y.into(),
                rack.width.into(),
                theme::FREEZER_SHELF_THICKNESS.into(),
                theme::COAT_LO,
            );
            let bin_w = i32::from(rack.width / theme::FREEZER_BIN_FRACTION);
            let bins = [
                (
                    i32::from(rack.x + theme::FREEZER_BIN_X_INSET),
                    if shelf.is_multiple_of(2) {
                        theme::SKIN_MAD
                    } else {
                        theme::GREEN
                    },
                ),
                (i32::from(rack.x) + bin_w + 1, theme::COAT),
                (
                    i32::from(
                        rack.right()
                            .saturating_sub(bin_w as u16 + theme::FREEZER_BIN_X_INSET),
                    ),
                    if shelf.is_multiple_of(2) {
                        theme::ICE
                    } else {
                        theme::SKIN_MAD
                    },
                ),
            ];
            for (bin_index, (x, color)) in bins.into_iter().enumerate() {
                if (rack_index + shelf as usize + bin_index)
                    .is_multiple_of(theme::FREEZER_STOCK_CADENCE)
                {
                    continue;
                }
                for layer in 0..theme::FREEZER_BIN_STACK {
                    canvas.fill_rect(
                        x + i32::from(layer),
                        i32::from(y)
                            - i32::from(theme::FREEZER_BIN_HEIGHT)
                            - i32::from(layer * theme::FREEZER_BIN_STACK_LIFT),
                        bin_w,
                        i32::from(theme::FREEZER_BIN_HEIGHT),
                        color,
                    );
                }
            }
        }
    }
    canvas.fill_rect(
        layout.door.x.into(),
        layout.door.y.into(),
        layout.door.width.into(),
        layout.door.height.into(),
        theme::STEEL_LO,
    );
    canvas.fill_rect(
        i32::from(layout.door.x + theme::FREEZER_DOOR_FRAME),
        i32::from(layout.door.y + theme::FREEZER_DOOR_FRAME),
        i32::from(layout.door.width - theme::FREEZER_DOOR_FRAME * 2),
        i32::from(layout.door.height - theme::FREEZER_DOOR_FRAME * 2),
        theme::STEEL,
    );
    canvas.fill_rect(
        i32::from(layout.door.x + layout.door.width - theme::FREEZER_DOOR_FRAME * 2),
        i32::from(layout.door.y + layout.door.height / 2),
        i32::from(theme::FREEZER_HANDLE_WIDTH),
        i32::from(theme::FREEZER_HANDLE_HEIGHT),
        theme::COAT_LO,
    );
    for y in [
        layout.door.y + theme::FREEZER_DOOR_FRAME,
        layout.door.bottom() - theme::FREEZER_DOOR_FRAME * 2,
    ] {
        canvas.fill_rect(
            layout.door.x.into(),
            y.into(),
            1,
            theme::FREEZER_HINGE_HEIGHT.into(),
            theme::COAT_LO,
        );
    }
    for frost in &layout.frost {
        canvas.fill_rect(
            frost.x.into(),
            frost.y.into(),
            frost.width.into(),
            frost.height.into(),
            theme::STEAM_HI,
        );
    }
    draw_icicles_and_puddles(&mut canvas, area, layout.floor);
    draw_ice_cubes(&mut canvas, layout.floor);
    for x in (2..area.width.saturating_sub(2)).step_by(theme::FREEZER_RIVET_STEP.into()) {
        canvas.put(i32::from(x), 1, theme::COAT_LO);
        canvas.put(
            i32::from(x),
            i32::from(layout.room.height - 2),
            theme::COAT_LO,
        );
    }
    let snow_tick = motion_tick(tick, reduced_motion);
    let snow_x = theme::FREEZER_SNOW_X_INSET;
    let snow_y = theme::FREEZER_RACK_MARGIN_Y;
    let snow_width = area.width.saturating_sub(snow_x.saturating_mul(2));
    let snow_height = layout.floor.y.saturating_sub(snow_y);
    for particle in particles::snow_at_tick(
        snow_tick,
        snow_width.min(i16::MAX as u16) as i16,
        snow_height.min(i16::MAX as u16) as i16,
    ) {
        canvas.put(
            i32::from(snow_x) + i32::from(particle.x),
            i32::from(snow_y) + i32::from(particle.y),
            if particle.shade == 0 {
                theme::ICE
            } else {
                theme::ICE_LO
            },
        );
    }
    if !reduced_motion {
        draw_gravestone(&mut canvas, layout.floor);
    }
    let visible_board = &table.board()[table.board().len() - layout.spirits.len()..];
    for (slot, pose) in &layout.spirits {
        draw_spirit(&mut canvas, *slot, *pose);
    }
    frame.render_widget(&canvas, area);
    frame.render_widget(
        Block::default()
            .borders(Borders::ALL)
            .title(Span::styled(
                " WALK-IN FREEZER ",
                Style::default()
                    .fg(mapped(theme::STEAM_HI, color_mode))
                    .add_modifier(Modifier::BOLD),
            ))
            .border_style(Style::default().fg(mapped(theme::STEEL, color_mode))),
        area,
    );
    let source_width = area.width.saturating_sub(2 * theme::KITCHEN_GUTTER);
    let service_y = screen.draw_header(frame, area, &[source_width; 3]).max(4);
    render_line(
        frame,
        area,
        theme::KITCHEN_GUTTER,
        service_y,
        source_width,
        Line::styled(
            view::service_line(screen),
            Style::default().fg(mapped(theme::TEXT, color_mode)),
        ),
    );
    for (entry, (slot, _)) in visible_board.iter().zip(&layout.spirits) {
        let name = spirit_label(&entry.name);
        render_line(
            frame,
            area,
            slot.x + slot.width.saturating_sub(view::display_width(&name) as u16) / 2,
            slot.bottom().saturating_sub(theme::SPIRIT_LABEL_Y_INSET) / 2,
            slot.width,
            Line::styled(
                name,
                Style::default()
                    .fg(mapped(theme::TEXT, color_mode))
                    .add_modifier(if selected_id == Some(entry.lifetime_id.as_str()) {
                        Modifier::BOLD | Modifier::REVERSED
                    } else {
                        Modifier::BOLD
                    }),
            ),
        );
    }
    let shown = layout.spirits.len();
    let total = table.board().len();
    let caption = if total == 0 {
        format!("FREEZER EMPTY · NO ENDED SESSIONS · LIMIT {BOARD_CAP}")
    } else {
        format!(
            "FROZEN {shown}/{total} · {} HIDDEN · LATEST {BOARD_CAP} RETAINED",
            total - shown
        )
    };
    render_line(
        frame,
        area,
        layout.status.x,
        layout.status.y / 2,
        layout.status.width,
        Line::styled(
            caption,
            Style::default().fg(mapped(theme::TEXT, color_mode)),
        ),
    );
    if let Some((index, entry)) = selected_id.and_then(|id| table.board_entry(id)) {
        let width = area.width.saturating_sub(4);
        let height = view::freezer_inspect_height(entry, index + 1, total, width);
        frame.render_widget(
            view::freezer_inspect_paragraph(entry, index + 1, total).style(
                Style::default()
                    .fg(mapped(theme::TEXT, color_mode))
                    .bg(mapped(theme::PANEL2, color_mode))
                    .add_modifier(Modifier::BOLD),
            ),
            Rect::new(
                area.x.saturating_add(2),
                area.y + area.height.saturating_sub(height.saturating_add(1)),
                width,
                height,
            ),
        );
    }
    screen.draw_footer(frame, area);
}

#[cfg(test)]
pub(crate) mod tests;
