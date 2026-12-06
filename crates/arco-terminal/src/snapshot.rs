//! a snapshot of the mirror: what a client writes into an empty terminal of the same size to show what the
//! session's terminal shows (spec/terminal.md, Snapshots). like xterm's serializer: the normal screen with its
//! scrollback, then the alternate screen when it is active, then the modes.

use alacritty_terminal::grid::{Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::vte::ansi::{Color, NamedColor};

use crate::xterm::Xterm;

/// the attributes a snapshot writes.
const SHOWN: Flags = Flags::BOLD
    .union(Flags::DIM)
    .union(Flags::ITALIC)
    .union(Flags::ALL_UNDERLINES)
    .union(Flags::INVERSE)
    .union(Flags::HIDDEN)
    .union(Flags::STRIKEOUT);

/// the snapshot of `normal` (with up to `scrollback` lines above the screen) and, when it is shown, `alt`.
pub(crate) fn write(normal: &Grid<Cell>, alt: Option<&Grid<Cell>>, scrollback: usize, xterm: &Xterm) -> String {
    let mut out = String::from("\x1b[0m");
    lines(&mut out, normal, scrollback);
    if let Some(alt) = alt {
        // where the normal screen's cursor is, so leaving the alternate screen puts it back there.
        cursor(&mut out, normal);
        out.push_str("\x1b[?1049h\x1b[H");
        lines(&mut out, alt, 0);
    }
    out.push_str("\x1b[0m");
    cursor(&mut out, alt.unwrap_or(normal));
    out.push_str(&xterm.modes_for_snapshot());
    out
}

fn cursor(out: &mut String, grid: &Grid<Cell>) {
    let p = grid.cursor.point;
    out.push_str(&format!("\x1b[{};{}H", p.line.0 + 1, p.column.0 + 1));
}

/// the attributes text is written with.
#[derive(Clone, Copy, PartialEq)]
struct Pen {
    fg: Color,
    bg: Color,
    flags: Flags,
}

const PLAIN: Pen =
    Pen { fg: Color::Named(NamedColor::Foreground), bg: Color::Named(NamedColor::Background), flags: Flags::empty() };

impl Pen {
    fn of(cell: &Cell) -> Pen {
        Pen { fg: plain_color(cell.fg, PLAIN.fg), bg: plain_color(cell.bg, PLAIN.bg), flags: cell.flags & SHOWN }
    }

    fn sgr(self) -> String {
        let mut p = vec!["0".to_string()];
        let f = self.flags;
        let attrs = [
            (Flags::BOLD, "1"),
            (Flags::DIM, "2"),
            (Flags::ITALIC, "3"),
            (Flags::UNDERLINE, "4"),
            (Flags::DOUBLE_UNDERLINE, "21"),
            (Flags::UNDERCURL, "4:3"),
            (Flags::DOTTED_UNDERLINE, "4:4"),
            (Flags::DASHED_UNDERLINE, "4:5"),
            (Flags::INVERSE, "7"),
            (Flags::HIDDEN, "8"),
            (Flags::STRIKEOUT, "9"),
        ];
        for (flag, code) in attrs {
            if f.contains(flag) {
                p.push(code.into());
            }
        }
        p.extend(color_code(self.fg, 30));
        p.extend(color_code(self.bg, 40));
        format!("\x1b[{}m", p.join(";"))
    }
}

/// a colour as a snapshot writes it: the named ones other than the 16 (the defaults, dim and bright variants
/// a renderer works out) as `default`.
fn plain_color(c: Color, default: Color) -> Color {
    match c {
        Color::Named(n) if (n as usize) < 16 => c,
        Color::Named(_) => default,
        other => other,
    }
}

/// the SGR parameter for a colour: `base` 30 for text, 40 for the background; none for the default.
fn color_code(c: Color, base: usize) -> Option<String> {
    match c {
        Color::Named(n) if (n as usize) < 8 => Some((base + n as usize).to_string()),
        Color::Named(n) if (n as usize) < 16 => Some((base + 60 + n as usize - 8).to_string()),
        Color::Named(_) => None,
        Color::Indexed(i) => Some(format!("{};5;{i}", base + 8)),
        Color::Spec(rgb) => Some(format!("{};2;{};{};{}", base + 8, rgb.r, rgb.g, rgb.b)),
    }
}

/// whether a cell shows anything: a character, a background, or a line through or under it.
fn shows(cell: &Cell) -> bool {
    (cell.c != ' ' && cell.c != '\t')
        || plain_color(cell.bg, PLAIN.bg) != PLAIN.bg
        || cell.flags.intersects(Flags::INVERSE | Flags::ALL_UNDERLINES | Flags::STRIKEOUT)
        || cell.zerowidth().is_some()
}

/// the rows from `scrollback` lines above the screen to its bottom, as a program would print them.
fn lines(out: &mut String, grid: &Grid<Cell>, scrollback: usize) {
    let cols = grid.columns();
    let above = i32::try_from(grid.history_size().min(scrollback)).unwrap_or(0);
    let last = i32::try_from(grid.screen_lines()).unwrap_or(1) - 1;
    let mut pen = PLAIN;
    let mut continues = false;
    for l in -above..=last {
        let row = &grid[Line(l)];
        let wrapped = cols > 0 && row[Column(cols - 1)].flags.contains(Flags::WRAPLINE);
        // a wrapped row is written to its end, so the next one continues it as the program wrote it; the row
        // after it writes at least one cell, which moves the cursor onto it.
        let shown = (0..cols).rev().find(|&c| shows(&row[Column(c)])).map_or(0, |c| c + 1);
        let end = if wrapped { cols } else { shown.max(usize::from(continues).min(cols)) };
        continues = wrapped;
        for c in 0..end {
            let cell = &row[Column(c)];
            if cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                continue;
            }
            let next = Pen::of(cell);
            if next != pen {
                out.push_str(&next.sgr());
                pen = next;
            }
            out.push(if cell.c == '\t' { ' ' } else { cell.c });
            if let Some(extra) = cell.zerowidth() {
                out.extend(extra);
            }
        }
        if l != last && !wrapped {
            // a new line takes the background it is scrolled in with: it starts plain.
            if pen != PLAIN {
                out.push_str("\x1b[0m");
                pen = PLAIN;
            }
            out.push_str("\r\n");
        }
    }
    if pen != PLAIN {
        out.push_str("\x1b[0m");
    }
}
