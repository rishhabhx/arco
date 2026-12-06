//! how arco starts processes, in one place: no console window on Windows, a cleaned environment, and time
//! limits that end the whole process tree. every process the daemon starts outside a terminal goes through
//! `command` (clippy's `disallowed-methods` sends the rest here).
//!
//!   env       the environment a process gets: what ties arco to the session that launched it is left out
//!   capture   running a command for its output, with a time limit
//!   signal    signals on Unix, for processes another crate started (a terminal's)

mod capture;
mod env;

use std::path::Path;
use std::process::Stdio;

pub use capture::{Captured, capture};
pub use env::clean_inherited_env;

/// a signal for `signal` to send.
#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    /// ask the process to end.
    Term,
    /// its terminal hung up: what ends an interactive shell, which ignores SIGTERM.
    Hup,
    /// end it now.
    Kill,
}

/// sends a signal to a process; whether it was delivered.
#[cfg(unix)]
pub fn signal(pid: u32, sig: Signal) -> bool {
    use rustix::process::{Pid, Signal as S, kill_process};
    let Some(pid) = Pid::from_raw(pid.cast_signed()) else { return false };
    let sig = match sig {
        Signal::Term => S::TERM,
        Signal::Hup => S::HUP,
        Signal::Kill => S::KILL,
    };
    kill_process(pid, sig).is_ok()
}

/// a command for `argv` (already resolved) in `cwd`, with exactly the environment `env`: stdin closed,
/// stdout and stderr piped, and on Windows no console window.
pub fn command(argv: &[String], cwd: Option<&Path>, env: &[(String, String)]) -> Option<tokio::process::Command> {
    let (program, args) = argv.split_first()?;
    #[expect(clippy::disallowed_methods, reason = "this is the one place processes are made")]
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).env_clear().envs(env.iter().map(|(k, v)| (k, v)));
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: a console program started by the daemon (which has no console) would get a window.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    Some(cmd)
}
