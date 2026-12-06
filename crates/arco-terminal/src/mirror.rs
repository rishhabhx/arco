//! a session's screen, kept from every byte its programs write (`Mirror` in packages/core/src/terminal/pty.ts),
//! so a client that attaches later gets the current screen in one snapshot instead of a replay that may start
//! mid-sequence, and the agent's questions to the terminal get answers whether or not anyone is watching.

use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::{Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::Parser;
use alacritty_terminal::vte::ansi::{Color, Processor};

use crate::scan::{Query, Scan, ScanState, Stop};

/// how many lines scroll off the top and are kept.
const SCROLLBACK: usize = 2000;

/// a terminal size, as the emulator takes it.
struct Size {
    cols: usize,
    rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

/// the headless screen model for a session; it outlives each process that writes to it (setup, then agent).
pub struct Mirror {
    term: Term<VoidListener>,
    parser: Processor,
    scanner: Parser,
    state: ScanState,
    /// the normal screen while the alternate one is shown (the emulator keeps it out of reach until then).
    normal: Option<Grid<Cell>>,
    /// replaying a past process's output: its questions were answered then.
    replaying: bool,
}

impl Mirror {
    /// an empty screen of this size.
    pub fn new(cols: u16, rows: u16) -> Mirror {
        let (cols, rows) = (usize::from(cols.max(1)), usize::from(rows.max(1)));
        let config = Config { scrolling_history: SCROLLBACK, ..Config::default() };
        Mirror {
            term: Term::new(config, &Size { cols, rows }, VoidListener),
            parser: Processor::new(),
            scanner: Parser::new(),
            state: ScanState::new(rows),
            normal: None,
            replaying: false,
        }
    }

    /// reads what a program wrote; returns what the terminal answers it.
    pub fn write(&mut self, data: &[u8]) -> Vec<u8> {
        let mut replies = Vec::new();
        let mut at = 0;
        while at < data.len() {
            let mut scan = Scan::new(&mut self.state);
            let read = self.scanner.advance_until_terminated(&mut scan, &data[at..]);
            let stop = scan.stop.take();
            if read == 0 {
                self.feed(&data[at..]);
                break;
            }
            let end = at + read;
            match stop {
                Some(Stop::AltScreen { on, older }) => {
                    // up to the sequence's last byte nothing on screen changes: the normal screen is kept as
                    // it is before that byte switches screens.
                    self.feed(&data[at..end - 1]);
                    if on && !self.alt_screen() {
                        self.normal = Some(self.term.grid().clone());
                    }
                    self.feed(&data[end - 1..end]);
                    // xterm.js swaps screens on 47 and 1047 as on 1049: the alternate one starts empty, and
                    // leaving it puts the cursor back.
                    if older && on != self.alt_screen() {
                        self.feed(if on { b"\x1b[?1049h" } else { b"\x1b[?1049l" });
                    }
                }
                Some(Stop::Query(q)) => {
                    self.feed(&data[at..end]);
                    if !self.replaying {
                        replies.extend_from_slice(self.answer(&q).as_bytes());
                    }
                }
                None => self.feed(&data[at..end]),
            }
            at = end;
        }
        if !self.alt_screen() {
            self.normal = None;
        }
        replies
    }

    /// restores a screen from output an earlier process wrote (its last log); nothing is answered.
    pub fn replay(&mut self, data: &[u8]) {
        self.replaying = true;
        let _answers = self.write(data);
        self.replaying = false;
    }

    /// a new size; the same size again changes nothing.
    pub fn resize(&mut self, cols: u16, rows: u16) {
        let (cols, rows) = (usize::from(cols), usize::from(rows));
        if cols == 0 || rows == 0 || (cols == self.term.columns() && rows == self.term.screen_lines()) {
            return;
        }
        self.term.resize(Size { cols, rows });
        self.state.xterm.resize(rows);
        if let Some(normal) = &mut self.normal {
            normal.resize::<Color>(true, rows, cols);
        }
    }

    /// the size: columns, rows.
    pub fn size(&self) -> (u16, u16) {
        let narrow = |n: usize| u16::try_from(n).unwrap_or(u16::MAX);
        (narrow(self.term.columns()), narrow(self.term.screen_lines()))
    }

    /// pastes should be bracketed (DECSET 2004).
    pub fn bracketed_paste(&self) -> bool {
        self.state.xterm.modes.bracketed_paste
    }

    /// the visible screen as plain text, one line per row without trailing spaces, for status heuristics and
    /// previews.
    pub fn screen_text(&self) -> String {
        let grid = self.term.grid();
        (0..grid.screen_lines()).map(|r| row_text(grid, r)).collect::<Vec<_>>().join("\n")
    }

    /// the screen, up to `scrollback` lines above it, and the modes, as one blob a client writes into an empty
    /// terminal of the same size (spec/terminal.md, Snapshots).
    pub fn snapshot(&mut self, scrollback: usize) -> String {
        let alt = self.alt_screen();
        let active = self.term.grid();
        let normal = if alt { self.normal.as_ref().unwrap_or(active) } else { active };
        crate::snapshot::write(normal, alt.then_some(active), scrollback, &self.state.xterm)
    }

    /// reads bytes into the screen; a synchronized update (DEC mode 2026) is applied at once, as xterm.js does.
    fn feed(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.term, bytes);
        if self.parser.sync_bytes_count() > 0 {
            self.parser.stop_sync(&mut self.term);
        }
    }

    fn alt_screen(&self) -> bool {
        self.term.mode().contains(TermMode::ALT_SCREEN)
    }

    /// the answer to a question, from the terminal as it is now.
    fn answer(&self, q: &Query) -> String {
        let x = &self.state.xterm;
        match q {
            Query::PrimaryAttributes => "\x1b[?1;2c".into(),
            Query::SecondaryAttributes => "\x1b[>0;276;0c".into(),
            Query::Status => "\x1b[0n".into(),
            Query::CursorPosition { private } => {
                let cursor = &self.term.grid().cursor;
                let row = usize::try_from(cursor.point.line.0).unwrap_or(0) + 1;
                // a line filled to its last column reports the column after it until the next character wraps.
                let col = cursor.point.column.0 + 1 + usize::from(cursor.input_needs_wrap);
                format!("\x1b[{}{row};{col}R", if *private { "?" } else { "" })
            }
            Query::Mode { private, mode } => {
                let state = x.mode_state(*private, *mode, self.alt_screen());
                format!("\x1b[{}{mode};{state}$y", if *private { "?" } else { "" })
            }
            Query::Setting(name) => x.setting(name),
        }
    }
}

/// one row of a grid as text: wide characters once, tabs as spaces, trailing spaces dropped.
pub(crate) fn row_text(grid: &Grid<Cell>, row: usize) -> String {
    let line = &grid[Line(i32::try_from(row).unwrap_or(i32::MAX))];
    let mut text = String::new();
    for c in 0..grid.columns() {
        let cell = &line[Column(c)];
        if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
            continue;
        }
        text.push(if cell.c == '\t' || cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER) { ' ' } else { cell.c });
        if let Some(extra) = cell.zerowidth() {
            text.extend(extra);
        }
    }
    text.truncate(text.trim_end_matches(' ').len());
    text
}
