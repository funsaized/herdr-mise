use ratatui::{
    buffer::{Buffer, CellDiffOption},
    style::Color,
};
use std::fmt::Write;

/// Keep the whole screen readable, followed by runs of identically styled cells.
fn dump(buffer: &Buffer) -> String {
    let width = usize::from(buffer.area.width);
    let mut text = format!("AREA {width}x{}\n", buffer.area.height);
    let mut styles = String::new();
    for (y, row) in buffer.content.chunks(width).enumerate() {
        let line = row.iter().map(|cell| cell.symbol()).collect::<String>();
        writeln!(&mut text, "TEXT {y:02} {line:?}").unwrap();
        let mut x = 0;
        for run in row.chunk_by(|a, b| a.style() == b.style() && a.diff_option == b.diff_option) {
            let cell = &run[0];
            let start = x;
            x += run.len();
            if cell.fg == Color::Reset
                && cell.bg == Color::Reset
                && cell.modifier.is_empty()
                && cell.diff_option == CellDiffOption::None
            {
                continue;
            }
            writeln!(
                &mut styles,
                "STYLE {y:02} {start:03}..{x:03} fg={:?} bg={:?} mod={:?} diff={:?}",
                cell.fg, cell.bg, cell.modifier, cell.diff_option
            )
            .unwrap();
        }
    }
    text + &styles
}

pub(super) fn check(name: &str, render: impl Fn() -> Buffer) {
    let first = render();
    assert_eq!(first, render(), "inconsistent rendering of {name}");
    let actual = dump(&first);
    let path = format!("{}/tests/goldens/{name}.txt", env!("CARGO_MANIFEST_DIR"));
    if std::env::var_os("UPDATE_SCENE_GOLDENS").is_some() {
        std::fs::write(&path, &actual).unwrap();
    }
    let expected = std::fs::read_to_string(&path).unwrap();
    assert_eq!(actual, expected, "golden mismatch: {path}");
}
