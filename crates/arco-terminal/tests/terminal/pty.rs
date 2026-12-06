//! real processes in real terminals (ConPTY on Windows): output, exit codes, typing, the environment given
//! exactly, the log, and ending them.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use arco_terminal::{Mirror, PtyEvent, PtyOptions, PtyProcess};

/// this process's environment without `drop`, plus `add`: what a session would be given.
fn env(drop: &[&str], add: &[(&str, &str)]) -> Vec<(String, String)> {
    let mut e: Vec<(String, String)> =
        std::env::vars().filter(|(k, _)| !drop.iter().any(|d| d.eq_ignore_ascii_case(k))).collect();
    e.extend(add.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())));
    e
}

fn shell(script: &str) -> Vec<String> {
    if cfg!(windows) {
        ["cmd.exe", "/d", "/q", "/c", script].map(String::from).to_vec()
    } else {
        ["sh", "-c", script].map(String::from).to_vec()
    }
}

/// a process started in a terminal, and what it does. its output goes through a mirror, whose answers go
/// back to it, as in the daemon: ConPTY asks where the cursor is before it runs anything.
struct Run {
    pty: PtyProcess,
    events: mpsc::Receiver<PtyEvent>,
    mirror: Mirror,
    output: Vec<u8>,
    exit: Option<i32>,
}

fn start(argv: Vec<String>, env: Vec<(String, String)>, log: Option<std::path::PathBuf>) -> Run {
    let (tx, events) = mpsc::channel();
    let opts = PtyOptions { argv, cwd: std::env::temp_dir(), env, cols: 100, rows: 30, log_file: log };
    let pty = PtyProcess::spawn(opts, move |e| {
        let _sent = tx.send(e);
    })
    .unwrap();
    Run { pty, events, mirror: Mirror::new(100, 30), output: Vec::new(), exit: None }
}

impl Run {
    /// waits until `done` says so of the output (or the process ends), for at most `limit`.
    fn until(&mut self, limit: Duration, done: impl Fn(&str) -> bool) -> bool {
        let end = Instant::now() + limit;
        while Instant::now() < end {
            if done(&String::from_utf8_lossy(&self.output)) {
                return true;
            }
            match self.events.recv_timeout(Duration::from_millis(50)) {
                Ok(PtyEvent::Data(d)) => {
                    let answers = self.mirror.write(&d);
                    self.pty.write(&answers);
                    self.output.extend(d);
                }
                Ok(PtyEvent::Exit(code)) => {
                    self.exit = Some(code);
                    return done(&String::from_utf8_lossy(&self.output));
                }
                Err(_) => {}
            }
        }
        false
    }

    fn wait_exit(&mut self, limit: Duration) -> Option<i32> {
        let _seen = self.until(limit, |_| false);
        self.exit
    }

    fn screen(&self) -> String {
        self.mirror.screen_text()
    }
}

#[test]
fn output_reaches_the_mirror_and_the_exit_code_comes_last() {
    let mut r = start(shell("echo arco-pty-test"), env(&[], &[]), None);
    assert_eq!(r.wait_exit(Duration::from_secs(20)), Some(0));
    assert!(r.screen().contains("arco-pty-test"), "{:?}", r.screen());
    let mut r = start(shell("exit 3"), env(&[], &[]), None);
    assert_eq!(r.wait_exit(Duration::from_secs(20)), Some(3));
    assert!(r.pty.exited());
}

#[test]
fn the_process_gets_exactly_the_environment_given_with_term_set() {
    let (script, want) = if cfg!(windows) {
        ("echo [%ARCO_PTY_FOO%][%TERM%][%COLORTERM%][%USERPROFILE%]", "[bar][xterm-256color][truecolor][%USERPROFILE%]")
    } else {
        ("echo \"[$ARCO_PTY_FOO][$TERM][$COLORTERM][${HOME-unset}]\"", "[bar][xterm-256color][truecolor][unset]")
    };
    let mut r = start(shell(script), env(&["HOME", "USERPROFILE", "TERM"], &[("ARCO_PTY_FOO", "bar")]), None);
    assert_eq!(r.wait_exit(Duration::from_secs(20)), Some(0));
    assert!(r.screen().contains(want), "{:?}", r.screen());
}

#[test]
fn typing_reaches_the_process() {
    let argv = if cfg!(windows) {
        ["cmd.exe", "/d", "/q", "/k", "prompt $G"].map(String::from).to_vec()
    } else {
        shell("read line; echo \"got:$line\"")
    };
    let mut r = start(argv, env(&[], &[]), None);
    if cfg!(windows) {
        assert!(r.until(Duration::from_secs(20), |o| o.contains('>')), "no prompt: {:?}", r.screen());
        r.pty.write(b"echo got:hello\r");
        assert!(r.until(Duration::from_secs(20), |o| o.contains("got:hello\r\n")), "{:?}", r.screen());
        r.pty.write(b"exit\r");
    } else {
        r.pty.write(b"hello\r");
    }
    assert!(r.until(Duration::from_secs(20), |o| o.contains("got:hello")), "{:?}", r.screen());
    assert_eq!(r.wait_exit(Duration::from_secs(20)), Some(0));
    // after it has ended, typing and resizing do nothing.
    r.pty.write(b"more\r");
    r.pty.resize(80, 24);
}

#[test]
fn output_is_logged() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("output.log");
    let mut r = start(shell("echo logged-line"), env(&[], &[]), Some(log.clone()));
    assert_eq!(r.wait_exit(Duration::from_secs(20)), Some(0));
    let text = String::from_utf8_lossy(&std::fs::read(&log).unwrap()).into_owned();
    assert!(text.contains("logged-line"), "{text:?}");
}

#[test]
fn a_process_can_be_ended() {
    let argv = if cfg!(windows) { shell("ping -n 60 127.0.0.1") } else { shell("sleep 60") };
    let mut r = start(argv, env(&[], &[]), None);
    std::thread::sleep(Duration::from_millis(500));
    assert!(r.pty.pid().is_some());
    let t0 = Instant::now();
    r.pty.kill(false);
    assert!(r.wait_exit(Duration::from_secs(15)).is_some(), "still running");
    assert!(t0.elapsed() < Duration::from_secs(10), "took {:?}", t0.elapsed());
}
