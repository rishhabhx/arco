//! the agent's output read for what the terminal must answer or keep: queries, mode changes, the scroll region,
//! the cursor style and resets. the emulator reads the same bytes for the screen; the mirror feeds it up to each
//! point the scan stops at, so an answer describes the terminal where the question was asked.

use alacritty_terminal::vte::{Params, Perform};

use crate::xterm::Xterm;

/// a question the agent asked the terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Query {
    /// DA1.
    PrimaryAttributes,
    /// DA2.
    SecondaryAttributes,
    /// DSR 5.
    Status,
    /// CPR, or DECXCPR when private.
    CursorPosition { private: bool },
    /// DECRQM.
    Mode { private: bool, mode: u16 },
    /// DECRQSS, with the setting's name.
    Setting(Vec<u8>),
}

/// where the scan stops.
#[derive(Debug)]
pub(crate) enum Stop {
    /// a question to answer, once the emulator has read up to it.
    Query(Query),
    /// the alternate screen is entered (`on`) or left: the sequence's last byte is the one just read. `older`:
    /// by DECSET 47 or 1047, which xterm.js treats as 1049 (the emulator knows only 1049).
    AltScreen { on: bool, older: bool },
}

/// what the scan keeps between chunks.
#[derive(Debug)]
pub(crate) struct ScanState {
    pub xterm: Xterm,
    /// a setting request (DECRQSS) being read: the name so far.
    setting: Option<Vec<u8>>,
}

impl ScanState {
    pub fn new(rows: usize) -> ScanState {
        ScanState { xterm: Xterm::new(rows), setting: None }
    }
}

/// one pass of the scan over a chunk, up to where it stops.
pub(crate) struct Scan<'a> {
    state: &'a mut ScanState,
    pub stop: Option<Stop>,
}

impl<'a> Scan<'a> {
    pub fn new(state: &'a mut ScanState) -> Scan<'a> {
        Scan { state, stop: None }
    }
}

/// the longest setting name kept: every one answered is two bytes.
const SETTING_MAX: usize = 16;

impl Perform for Scan<'_> {
    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: char) {
        if ignore {
            return;
        }
        let ps: Vec<u16> = params.iter().map(|p| p.first().copied().unwrap_or(0)).collect();
        let p0 = ps.first().copied().unwrap_or(0);
        let x = &mut self.state.xterm;
        let query = match (intermediates, action) {
            ([], 'c') if p0 == 0 => Some(Query::PrimaryAttributes),
            ([b'>'], 'c') if p0 == 0 => Some(Query::SecondaryAttributes),
            ([], 'n') if p0 == 5 => Some(Query::Status),
            ([], 'n') if p0 == 6 => Some(Query::CursorPosition { private: false }),
            ([b'?'], 'n') if p0 == 6 => Some(Query::CursorPosition { private: true }),
            ([b'$'], 'p') => Some(Query::Mode { private: false, mode: p0 }),
            ([b'?', b'$'], 'p') => Some(Query::Mode { private: true, mode: p0 }),
            ([b'?'], 'h' | 'l') => {
                let on = action == 'h';
                for m in &ps {
                    x.set_private(*m, on);
                }
                if ps.iter().any(|m| matches!(m, 47 | 1047 | 1049)) {
                    let older = !ps.contains(&1049);
                    self.stop = Some(Stop::AltScreen { on, older });
                }
                None
            }
            ([], 'h' | 'l') => {
                for m in &ps {
                    x.set_ansi(*m, action == 'h');
                }
                None
            }
            ([], 'r') => {
                x.set_scroll_region(p0, ps.get(1).copied());
                None
            }
            ([b' '], 'q') => {
                x.set_cursor_style(p0);
                None
            }
            ([b'"'], 'q') => {
                x.set_protected(p0);
                None
            }
            ([b'!'], 'p') => {
                x.soft_reset();
                None
            }
            _ => None,
        };
        if let Some(q) = query {
            self.stop = Some(Stop::Query(q));
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], _ignore: bool, byte: u8) {
        if intermediates.is_empty() && byte == b'c' {
            self.state.xterm.reset();
        }
    }

    fn hook(&mut self, _params: &Params, intermediates: &[u8], _ignore: bool, action: char) {
        self.state.setting = (intermediates == b"$" && action == 'q').then(Vec::new);
    }

    fn put(&mut self, byte: u8) {
        if let Some(name) = &mut self.state.setting
            && name.len() < SETTING_MAX
        {
            name.push(byte);
        }
    }

    fn unhook(&mut self) {
        if let Some(name) = self.state.setting.take() {
            self.stop = Some(Stop::Query(Query::Setting(name)));
        }
    }

    fn terminated(&self) -> bool {
        self.stop.is_some()
    }
}
