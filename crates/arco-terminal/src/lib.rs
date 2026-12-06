//! a session's terminal (`packages/core/src/terminal/`): the screen mirror every byte goes through, its
//! snapshots for clients that attach, and its answers to what the agent asks the terminal, held to
//! `spec/terminal.md` and `spec/vectors/replies.json`.
//!
//!   mirror     the screen (alacritty_terminal's emulator), its text, snapshots and answers
//!   scan       the output read for questions and for what the answers need
//!   xterm      the terminal's modes and settings, reported as xterm.js reports them
//!   snapshot   the screen as one blob a client writes into an empty terminal
//!   colors     colour queries, answered with the user's colours
//!   pty        one process in a terminal: ConPTY on Windows, a pseudo-terminal elsewhere

mod colors;
mod mirror;
mod pty;
mod scan;
mod snapshot;
mod xterm;

pub use colors::{ColorQueries, TerminalColors, normalize_color};
pub use mirror::Mirror;
pub use pty::{PtyEvent, PtyOptions, PtyProcess};
