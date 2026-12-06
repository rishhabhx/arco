//! arco-hook: what agents run on every prompt, turn and notification, as a small native program. it does what
//! `arco hook` does (`packages/cli/src/hook.ts`): reads the hook's input, sends one `hook` request to the daemon,
//! and exits, so the agent waits a few milliseconds instead of arco's own start-up. it stays silent on stdout
//! (Claude Code adds a hook's stdout to its context), never exits non-zero, and never starts the daemon.
//!
//!   arco-hook hook <agent> <event> [arg] [--external]      the arguments `arco hook` takes

use std::collections::HashMap;
use std::io::{IsTerminal, Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use arco_protocol::{Frame, FrameDecoder, Message, encode_json};
use serde_json::{Map, Value, json};

/// past this the report is dropped: a daemon that takes the connection but never answers, or input that never
/// ends, must not hold the agent up (well inside the agents' own hook time limits).
const LIMIT: Duration = Duration::from_secs(5);

/// how long a daemon busy with other connections may keep its pipe from this one (Windows).
const PIPE_BUSY: Duration = Duration::from_secs(1);

fn main() -> ExitCode {
    // whatever happens, the agent is let go within LIMIT, and with success.
    let _watchdog = std::thread::Builder::new().spawn(|| {
        std::thread::sleep(LIMIT);
        std::process::exit(0);
    });
    std::panic::set_hook(Box::new(|_| {}));
    let _reported = std::panic::catch_unwind(|| {
        let argv: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
        let env = Env::read();
        let Some(params) = request(&parse_args(&argv), &env, read_stdin) else { return };
        if let Some(endpoint) = endpoint(&env) {
            let _sent = report(&endpoint, params);
        }
    });
    ExitCode::SUCCESS
}

/// the environment a hook reads, once.
#[derive(Debug, Default, Clone)]
struct Env {
    /// `ARCO_SESSION_ID`: set inside arco's own sessions (possibly empty).
    session_id: Option<String>,
    /// `ARCO_HELPER`: a run arco made for itself (naming a task) isn't a session to report.
    helper: bool,
    /// `ARCO_SOCKET`: where the daemon listens, when not the default.
    socket: Option<String>,
    /// `ARCO_HOME`, and the user's home: the default endpoint depends on them.
    arco_home: Option<String>,
    user_home: Option<PathBuf>,
    /// the user's name, which the Windows pipe's name holds.
    user: Option<String>,
    /// `TERM_PROGRAM` and `CLAUDE_CODE_ENTRYPOINT`: where an agent arco didn't start runs.
    term_program: Option<String>,
    entrypoint: Option<String>,
}

impl Env {
    #[expect(clippy::disallowed_methods, reason = "the environment is read here, once")]
    fn read() -> Env {
        let var = |name: &str| std::env::var(name).ok();
        let set = |name: &str| var(name).filter(|v| !v.is_empty());
        Env {
            session_id: var("ARCO_SESSION_ID"),
            helper: set("ARCO_HELPER").is_some(),
            socket: set("ARCO_SOCKET"),
            arco_home: set("ARCO_HOME"),
            user_home: std::env::home_dir(),
            user: set(if cfg!(windows) { "USERNAME" } else { "USER" }),
            term_program: var("TERM_PROGRAM"),
            entrypoint: var("CLAUDE_CODE_ENTRYPOINT"),
        }
    }

    /// a session id that counts as one (JavaScript's truthiness: not empty).
    fn in_session(&self) -> bool {
        self.session_id.as_deref().is_some_and(|s| !s.is_empty())
    }
}

/// a flag's value, as `parseArgs` keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Flag {
    On(bool),
    Text(String),
}

/// the arguments, read as `parseArgs` in packages/cli/src/args.ts reads them (no flag takes a value).
#[derive(Debug, Default)]
struct Args {
    positionals: Vec<String>,
    flags: HashMap<String, Flag>,
}

impl Args {
    /// whether a flag is set to something truthy.
    fn flag(&self, name: &str) -> bool {
        match self.flags.get(name) {
            Some(Flag::On(on)) => *on,
            Some(Flag::Text(t)) => !t.is_empty(),
            None => false,
        }
    }
}

fn parse_args(argv: &[String]) -> Args {
    let mut args = Args::default();
    for (i, a) in argv.iter().enumerate() {
        if a == "--" {
            args.positionals.extend(argv.iter().skip(i + 1).cloned());
            break;
        }
        if let Some(name) = a.strip_prefix("--") {
            if let Some((name, value)) = name.split_once('=').filter(|(n, _)| !n.is_empty()) {
                args.flags.insert(name.to_string(), Flag::Text(value.to_string()));
            } else if let Some(name) = name.strip_prefix("no-") {
                args.flags.insert(name.to_string(), Flag::On(false));
            } else {
                args.flags.insert(name.to_string(), Flag::On(true));
            }
        } else if a.len() > 1 && a.starts_with('-') && !a[1..].starts_with(|c: char| c.is_ascii_digit()) {
            args.flags.insert(a[1..].to_string(), Flag::On(true));
        } else {
            args.positionals.push(a.clone());
        }
    }
    args
}

/// the hook's input on stdin; none when it is a terminal.
fn read_stdin() -> String {
    let mut stdin = std::io::stdin();
    if stdin.is_terminal() {
        return String::new();
    }
    let mut bytes = Vec::new();
    let _read = stdin.read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

/// the `hook` request's parameters, or none when this hook reports nothing (`runHook`).
fn request(args: &Args, env: &Env, stdin: impl FnOnce() -> String) -> Option<Value> {
    let start = args.positionals.iter().position(|p| p == "hook").map_or(0, |i| i + 1);
    let rest = args.positionals.get(start..).unwrap_or_default();
    let (agent, event) = (rest.first().filter(|a| !a.is_empty())?, rest.get(1).filter(|e| !e.is_empty())?);
    if env.helper {
        return None;
    }
    // global hooks (`arco hooks install`) also fire inside arco's own sessions, which report through their
    // per-session hooks already.
    if args.flag("external") && env.in_session() {
        return None;
    }
    // agy's and grok's hooks are global (arco's entries in their config): only arco's sessions report.
    if (agent == "antigravity" || agent == "grok") && !env.in_session() {
        return None;
    }
    let raw = if agent == "codex" && event == "notify" { rest.get(2).cloned().unwrap_or_default() } else { stdin() };
    let mut payload = if raw.is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "raw": utf16_prefix(&raw, 2000) }))
    };
    if !env.in_session()
        && let Value::Object(fields) = &mut payload
    {
        let vscode = env.term_program.as_deref() == Some("vscode")
            || env.entrypoint.as_deref().is_some_and(|e| e.contains("vscode"));
        if vscode {
            fields.insert("__where".into(), json!("VS Code"));
        }
    }
    Some(json!({
        "sessionId": env.session_id,
        "agent": agent,
        "event": event,
        "payload": payload,
    }))
}

/// the first `max` UTF-16 units of `s`, as JavaScript's `slice(0, max)` takes them (whole characters only).
fn utf16_prefix(s: &str, max: usize) -> String {
    let mut units = 0;
    s.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= max
        })
        .collect()
}

/// where the daemon listens (`socketPath`): `ARCO_SOCKET`, else the Windows pipe or the Unix socket for the home.
fn endpoint(env: &Env) -> Option<String> {
    if let Some(socket) = &env.socket {
        return Some(socket.clone());
    }
    let home = match &env.arco_home {
        Some(h) => PathBuf::from(h),
        None => env.user_home.as_ref()?.join(".arco"),
    };
    if cfg!(windows) {
        Some(arco_protocol::pipe_name(env.user.as_deref().unwrap_or("user"), &home.to_string_lossy()))
    } else {
        Some(home.join("arcod.sock").to_string_lossy().into_owned())
    }
}

/// sends `hello` and the hook in one write, then waits for the hook's answer or the daemon closing.
fn report(endpoint: &str, params: Value) -> Option<()> {
    let mut conn = connect(endpoint)?;
    let hello = Message::Request {
        id: 1,
        method: "hello".into(),
        params: Some(json!({ "client": "hook", "pid": std::process::id() })),
    };
    let hook = Message::Request { id: 2, method: "hook".into(), params: Some(params) };
    let mut frames = encode_json(&hello).ok()?;
    frames.extend(encode_json(&hook).ok()?);
    conn.write_all(&frames).ok()?;
    conn.flush().ok()?;
    let mut decoder = FrameDecoder::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = conn.read(&mut buf).ok()?;
        if n == 0 {
            return Some(());
        }
        for frame in decoder.push(buf.get(..n)?).ok()? {
            if let Frame::Json(Message::Success { id: 2, .. } | Message::Failure { id: 2, .. }) = frame {
                return Some(());
            }
        }
    }
}

/// the daemon's named pipe; one busy serving others is tried again for a moment. none when no daemon listens.
#[cfg(windows)]
fn connect(name: &str) -> Option<std::fs::File> {
    const ERROR_PIPE_BUSY: i32 = 231;
    let until = Instant::now() + PIPE_BUSY;
    loop {
        match std::fs::OpenOptions::new().read(true).write(true).open(name) {
            Ok(pipe) => return Some(pipe),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => return None,
        }
    }
}

/// the daemon's Unix socket; none when no daemon listens. a path longer than a socket address holds (104 bytes on
/// macOS, 108 on Linux) is reached from its folder, by its name alone, as arco reaches it.
#[cfg(unix)]
fn connect(path: &str) -> Option<std::os::unix::net::UnixStream> {
    use std::os::unix::net::UnixStream;
    let _unused = (Instant::now(), PIPE_BUSY);
    match UnixStream::connect(path) {
        Ok(stream) => Some(stream),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
            let path = std::path::Path::new(path);
            std::env::set_current_dir(path.parent()?).ok()?;
            UnixStream::connect(path.file_name()?).ok()
        }
        Err(_) => None,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "a test stops at the first surprise")]

    use super::*;

    fn argv(a: &[&str]) -> Args {
        parse_args(&a.iter().map(|s| (*s).to_string()).collect::<Vec<_>>())
    }

    fn in_session(id: &str) -> Env {
        Env { session_id: Some(id.into()), ..Env::default() }
    }

    #[test]
    fn arguments_read_as_parse_args_reads_them() {
        let a = argv(&["hook", "claude", "Stop", "--external"]);
        assert_eq!(a.positionals, ["hook", "claude", "Stop"]);
        assert!(a.flag("external"));
        assert!(!argv(&["--no-external"]).flag("external"));
        assert!(!argv(&["--external="]).flag("external"));
        assert!(argv(&["-external"]).flag("external"));
        assert_eq!(argv(&["hook", "x", "--", "--y"]).positionals, ["hook", "x", "--y"]);
        assert_eq!(argv(&["-5"]).positionals, ["-5"]);
    }

    #[test]
    fn a_hook_reports_its_input_with_its_session() {
        let r = request(&argv(&["hook", "claude", "Stop"]), &in_session("ab12cd"), || r#"{"a":1}"#.into()).unwrap();
        assert_eq!(r, json!({ "sessionId": "ab12cd", "agent": "claude", "event": "Stop", "payload": { "a": 1 } }));
        // without "hook" in front, as `arco-hook claude Stop`.
        let r = request(&argv(&["claude", "Stop"]), &in_session("x"), String::new).unwrap();
        assert_eq!(r["payload"], json!({}));
    }

    #[test]
    fn some_hooks_report_nothing() {
        let none = Env::default();
        let helper = Env { helper: true, ..in_session("x") };
        assert!(request(&argv(&["hook", "claude"]), &none, String::new).is_none());
        assert!(request(&argv(&["hook", "claude", "Stop"]), &helper, String::new).is_none());
        assert!(request(&argv(&["hook", "claude", "Stop", "--external"]), &in_session("x"), String::new).is_none());
        assert!(request(&argv(&["hook", "claude", "Stop", "--external"]), &none, String::new).is_some());
        assert!(request(&argv(&["hook", "grok", "Stop"]), &none, String::new).is_none());
        assert!(request(&argv(&["hook", "antigravity", "Stop"]), &in_session(""), String::new).is_none());
        assert!(request(&argv(&["hook", "grok", "Stop"]), &in_session("x"), String::new).is_some());
    }

    #[test]
    fn payloads_as_the_typescript_hook_makes_them() {
        let none = Env::default();
        let notify = request(&argv(&["hook", "codex", "notify", r#"{"type":"agent-turn-complete"}"#]), &none, || {
            unreachable!("codex's notify passes its payload as an argument")
        })
        .unwrap();
        assert_eq!(notify["payload"], json!({ "type": "agent-turn-complete" }));
        assert_eq!(notify["sessionId"], Value::Null);
        let bad = request(&argv(&["hook", "claude", "Stop"]), &none, || "not json".into()).unwrap();
        assert_eq!(bad["payload"], json!({ "raw": "not json" }));
        let long = "é".repeat(3000);
        let cut = request(&argv(&["hook", "claude", "Stop"]), &none, || long.clone()).unwrap();
        assert_eq!(cut["payload"]["raw"].as_str().unwrap().chars().count(), 2000);
        let vscode = Env { term_program: Some("vscode".into()), ..Env::default() };
        let r = request(&argv(&["hook", "claude", "Stop"]), &vscode, || "{}".into()).unwrap();
        assert_eq!(r["payload"], json!({ "__where": "VS Code" }));
        let in_vscode = Env { term_program: Some("vscode".into()), ..in_session("x") };
        assert_eq!(
            request(&argv(&["hook", "claude", "Stop"]), &in_vscode, || "{}".into()).unwrap()["payload"],
            json!({})
        );
        let empty_id = request(&argv(&["hook", "claude", "Stop"]), &in_session(""), String::new).unwrap();
        assert_eq!(empty_id["sessionId"], json!(""));
    }

    /// a daemon whose socket path is longer than an address holds still gets the hook.
    #[cfg(unix)]
    #[test]
    fn a_socket_path_too_long_for_an_address_is_reached_from_its_folder() {
        let base = std::env::temp_dir().join(format!("arco-hook-long-{}", std::process::id()));
        let dir = base.join("x".repeat(60)).join("y".repeat(40));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("arcod.sock");
        assert!(path.as_os_str().len() > 108);
        let here = std::env::current_dir().unwrap();
        // bound from inside its folder, as a daemon binds a long path.
        std::env::set_current_dir(&dir).unwrap();
        let listener = std::os::unix::net::UnixListener::bind("arcod.sock").unwrap();
        std::env::set_current_dir(&here).unwrap();
        let reached = connect(path.to_str().unwrap()).is_some();
        std::env::set_current_dir(&here).unwrap();
        drop(listener);
        let _removed = std::fs::remove_dir_all(&base);
        assert!(reached);
    }

    #[test]
    fn the_endpoint_is_the_typescript_clients() {
        let socket = Env { socket: Some("/tmp/s.sock".into()), ..Env::default() };
        assert_eq!(endpoint(&socket).as_deref(), Some("/tmp/s.sock"));
        let home = Env { arco_home: Some("/h/.arco".into()), user: Some("ada".into()), ..Env::default() };
        let want =
            if cfg!(windows) { arco_protocol::pipe_name("ada", "/h/.arco") } else { "/h/.arco/arcod.sock".into() };
        assert_eq!(endpoint(&home).unwrap(), want);
        assert!(endpoint(&Env::default()).is_none());
    }
}
