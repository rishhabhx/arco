//! what the terminal reports about itself, as xterm.js reports it (the TypeScript daemon's mirror): its modes,
//! cursor style and scroll region, kept from the agent's output, and the answers built from them. the screen
//! itself is the emulator's; this is only what the reports need that the emulator doesn't say the same way.
//! `spec/vectors/replies.json` is the contract.

/// mouse reports a program asked for (DECSET 9, 1000, 1002, 1003).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum MouseProtocol {
    #[default]
    None,
    X10,
    Vt200,
    Drag,
    Any,
}

/// how mouse reports are encoded, as xterm.js knows it (DECSET 1006, 1016; 1005 and 1015 aren't supported).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum MouseEncoding {
    #[default]
    Default,
    Sgr,
    SgrPixels,
}

/// the cursor's shape (DECSCUSR).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum CursorShape {
    #[default]
    Block,
    Underline,
    Bar,
}

/// the modes xterm.js resets on a full or soft reset (its `DEFAULT_DEC_PRIVATE_MODES` and `DEFAULT_MODES`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CoreModes {
    pub app_cursor: bool,
    pub app_keypad: bool,
    pub bracketed_paste: bool,
    pub origin: bool,
    pub reverse_wraparound: bool,
    pub send_focus: bool,
    pub wraparound: bool,
    pub insert: bool,
}

impl Default for CoreModes {
    fn default() -> CoreModes {
        CoreModes {
            app_cursor: false,
            app_keypad: false,
            bracketed_paste: false,
            origin: false,
            reverse_wraparound: false,
            send_focus: false,
            wraparound: true,
            insert: false,
        }
    }
}

/// the terminal's state as its reports describe it.
#[derive(Debug, Clone)]
pub(crate) struct Xterm {
    pub modes: CoreModes,
    pub cursor_hidden: bool,
    pub mouse: MouseProtocol,
    pub encoding: MouseEncoding,
    /// settings that outlive a reset (they are options in xterm.js): the cursor's shape and blinking, and
    /// whether a line feed also returns the carriage (LNM).
    pub cursor_shape: CursorShape,
    pub cursor_blink: bool,
    pub convert_eol: bool,
    /// the scroll region, as rows from 0, inclusive.
    pub scroll_top: usize,
    pub scroll_bottom: usize,
    /// characters are written protected (DECSCA).
    pub protected: bool,
    /// the mouse encoding a snapshot ends with (the TypeScript Mirror's `mouseEncoding`): the last of 1005,
    /// 1006, 1015 and 1016 set and not reset since.
    pub snapshot_encoding: Option<u16>,
    rows: usize,
}

impl Xterm {
    pub fn new(rows: usize) -> Xterm {
        Xterm {
            modes: CoreModes::default(),
            cursor_hidden: false,
            mouse: MouseProtocol::None,
            encoding: MouseEncoding::Default,
            cursor_shape: CursorShape::Block,
            cursor_blink: false,
            convert_eol: false,
            scroll_top: 0,
            scroll_bottom: rows.saturating_sub(1),
            protected: false,
            snapshot_encoding: None,
            rows,
        }
    }

    /// a full reset (RIS): everything but the settings.
    pub fn reset(&mut self) {
        *self = Xterm {
            cursor_shape: self.cursor_shape,
            cursor_blink: self.cursor_blink,
            convert_eol: self.convert_eol,
            ..Xterm::new(self.rows)
        };
    }

    /// a soft reset (DECSTR).
    pub fn soft_reset(&mut self) {
        self.cursor_hidden = false;
        self.scroll_top = 0;
        self.scroll_bottom = self.rows.saturating_sub(1);
        self.protected = false;
        self.modes = CoreModes::default();
    }

    /// the terminal has a new size: the scroll region becomes the whole screen.
    pub fn resize(&mut self, rows: usize) {
        self.rows = rows;
        self.scroll_top = 0;
        self.scroll_bottom = rows.saturating_sub(1);
    }

    /// DECSET (`on`) or DECRST of a private mode.
    pub fn set_private(&mut self, mode: u16, on: bool) {
        let m = &mut self.modes;
        match mode {
            1 => m.app_cursor = on,
            6 => m.origin = on,
            7 => m.wraparound = on,
            9 | 1000 | 1002 | 1003 if !on => self.mouse = MouseProtocol::None,
            9 => self.mouse = MouseProtocol::X10,
            1000 => self.mouse = MouseProtocol::Vt200,
            1002 => self.mouse = MouseProtocol::Drag,
            1003 => self.mouse = MouseProtocol::Any,
            12 => self.cursor_blink = on,
            25 => self.cursor_hidden = !on,
            45 => m.reverse_wraparound = on,
            66 => m.app_keypad = on,
            1004 => m.send_focus = on,
            1006 => self.encoding = if on { MouseEncoding::Sgr } else { MouseEncoding::Default },
            1016 => self.encoding = if on { MouseEncoding::SgrPixels } else { MouseEncoding::Default },
            2004 => m.bracketed_paste = on,
            _ => {}
        }
        if matches!(mode, 1005 | 1006 | 1015 | 1016) {
            if on {
                self.snapshot_encoding = Some(mode);
            } else if self.snapshot_encoding == Some(mode) {
                self.snapshot_encoding = None;
            }
        }
    }

    /// SM (`on`) or RM of an ANSI mode.
    pub fn set_ansi(&mut self, mode: u16, on: bool) {
        match mode {
            4 => self.modes.insert = on,
            20 => self.convert_eol = on,
            _ => {}
        }
    }

    /// DECSTBM, with its parameters as given (0 where absent).
    pub fn set_scroll_region(&mut self, top: u16, bottom: Option<u16>) {
        let top = usize::from(top.max(1));
        let bottom = match bottom.map(usize::from) {
            Some(b) if b != 0 && b <= self.rows => b,
            _ => self.rows,
        };
        if bottom > top {
            self.scroll_top = top - 1;
            self.scroll_bottom = bottom - 1;
        }
    }

    /// DECSCUSR: 0 counts as 1; odd values blink.
    pub fn set_cursor_style(&mut self, style: u16) {
        let style = if style == 0 { 1 } else { style };
        match style {
            1 | 2 => self.cursor_shape = CursorShape::Block,
            3 | 4 => self.cursor_shape = CursorShape::Underline,
            5 | 6 => self.cursor_shape = CursorShape::Bar,
            _ => {}
        }
        self.cursor_blink = style % 2 == 1;
    }

    /// DECSCA.
    pub fn set_protected(&mut self, p: u16) {
        match p {
            1 => self.protected = true,
            0 | 2 => self.protected = false,
            _ => {}
        }
    }

    /// what DECRQM reports for a mode: 0 not recognized, 1 set, 2 reset, 3 permanently set, 4 permanently reset.
    pub fn mode_state(&self, private: bool, mode: u16, alt_screen: bool) -> u8 {
        let d = |on: bool| if on { 1 } else { 2 };
        let m = &self.modes;
        if !private {
            return match mode {
                2 => 4,
                4 => d(m.insert),
                12 => 3,
                20 => d(self.convert_eol),
                _ => 0,
            };
        }
        match mode {
            1 => d(m.app_cursor),
            6 => d(m.origin),
            7 => d(m.wraparound),
            8 => 3,
            1048 => 1,
            9 => d(self.mouse == MouseProtocol::X10),
            12 => d(self.cursor_blink),
            25 => d(!self.cursor_hidden),
            45 => d(m.reverse_wraparound),
            66 => d(m.app_keypad),
            67 | 1005 | 1015 => 4,
            1000 => d(self.mouse == MouseProtocol::Vt200),
            1002 => d(self.mouse == MouseProtocol::Drag),
            1003 => d(self.mouse == MouseProtocol::Any),
            1004 => d(m.send_focus),
            1006 => d(self.encoding == MouseEncoding::Sgr),
            1016 => d(self.encoding == MouseEncoding::SgrPixels),
            47 | 1047 | 1049 => d(alt_screen),
            2004 => d(m.bracketed_paste),
            _ => 0,
        }
    }

    /// what DECRQSS reports for a setting: `DCS 1 $ r … ST`, or `DCS 0 $ r ST` for one it doesn't know.
    pub fn setting(&self, name: &[u8]) -> String {
        let known = match name {
            b"\"q" => Some(format!("{}\"q", u8::from(self.protected))),
            b"\"p" => Some("61;1\"p".to_string()),
            b"r" => Some(format!("{};{}r", self.scroll_top + 1, self.scroll_bottom + 1)),
            b"m" => Some("0m".to_string()),
            b" q" => {
                let base = match self.cursor_shape {
                    CursorShape::Block => 2,
                    CursorShape::Underline => 4,
                    CursorShape::Bar => 6,
                };
                Some(format!("{} q", base - u8::from(self.cursor_blink)))
            }
            _ => None,
        };
        match known {
            Some(v) => format!("\x1bP1$r{v}\x1b\\"),
            None => "\x1bP0$r\x1b\\".to_string(),
        }
    }

    /// the modes a client needs to send the right input, as xterm's serializer writes them, then the mouse
    /// encoding.
    pub fn modes_for_snapshot(&self) -> String {
        let m = &self.modes;
        let mut out = String::new();
        let flags = [
            (m.app_cursor, "\x1b[?1h"),
            (m.app_keypad, "\x1b[?66h"),
            (m.bracketed_paste, "\x1b[?2004h"),
            (m.insert, "\x1b[4h"),
            (m.origin, "\x1b[?6h"),
            (m.reverse_wraparound, "\x1b[?45h"),
            (m.send_focus, "\x1b[?1004h"),
            (!m.wraparound, "\x1b[?7l"),
        ];
        for (on, seq) in flags {
            if on {
                out.push_str(seq);
            }
        }
        out.push_str(match self.mouse {
            MouseProtocol::None => "",
            MouseProtocol::X10 => "\x1b[?9h",
            MouseProtocol::Vt200 => "\x1b[?1000h",
            MouseProtocol::Drag => "\x1b[?1002h",
            MouseProtocol::Any => "\x1b[?1003h",
        });
        if let Some(e) = self.snapshot_encoding {
            out.push_str(&format!("\x1b[?{e}h"));
        }
        out
    }
}
