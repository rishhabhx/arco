//! arco's own sessions as the daemon runs them (`packages/core/src/daemon/processes.ts`, `daemon/restore.ts` and
//! the session state of `daemon.ts`): each one's terminal, the clients attached to it, its status and its end.
//! so far a shell's; agents come with their adapters.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Arc;

use arco_protocol::{ErrorBody, Message};
use arco_store::SessionInfo;
use arco_terminal::{ColorQueries, Mirror, PtyEvent, PtyOptions, PtyProcess};
use serde_json::{Value, json};

use crate::handlers::{error, internal};
use crate::{Daemon, now_ms};

/// statuses in which a session's agent is running (`LIVE_STATUSES` in types.ts).
pub(crate) const LIVE_STATUSES: [&str; 3] = ["starting", "working", "waiting"];

/// how much of a session's last output log a restarted daemon replays into its screen.
const REPLAY_TAIL: u64 = 256 * 1024;

/// a session the daemon has: its record, its screen, and its process while it runs.
pub(crate) struct Runtime {
    pub info: SessionInfo,
    pub mirror: Mirror,
    pub pty: Option<Arc<PtyProcess>>,
    /// the channels clients attached through.
    pub channels: Vec<u32>,
    /// colour queries in its output, answered with the user's colours.
    pub colors: ColorQueries,
    /// what its process is: "agent" (here, the shell), or none before the first starts.
    pub phase: Option<&'static str>,
    /// it was asked to stop: its end is "stopped", not "failed".
    pub stop_requested: bool,
}

/// a client attached to a session's terminal.
pub(crate) struct Channel {
    pub id: u32,
    pub conn: u64,
    pub session: String,
    /// it types and sizes the terminal (a preview only watches).
    pub interactive: bool,
    pub cols: u16,
    pub rows: u16,
    /// when it last typed or asked for the terminal: the latest claim sizes it. 0: never.
    pub claimed_at: i64,
}

/// every session and attached client.
#[derive(Default)]
pub(crate) struct Sessions {
    pub runtimes: HashMap<String, Runtime>,
    pub channels: HashMap<u32, Channel>,
    next_channel: u32,
    /// the daemon is shutting down: a process that ends now is detached, not stopped.
    pub stopping: bool,
}

fn attached(channels: &HashMap<u32, Channel>, rt: &Runtime) -> u32 {
    let n = rt.channels.iter().filter(|c| channels.get(c).is_some_and(|ch| ch.interactive)).count();
    u32::try_from(n).unwrap_or(u32::MAX)
}

impl Sessions {
    /// a session as clients see it: with how many clients are attached.
    pub fn view(&self, id: &str) -> Option<SessionInfo> {
        let rt = self.runtimes.get(id)?;
        Some(SessionInfo { attached: attached(&self.channels, rt), ..rt.info.clone() })
    }

    /// every session, newest first.
    pub fn list(&self) -> Vec<SessionInfo> {
        let mut all: Vec<SessionInfo> = self.runtimes.keys().filter_map(|id| self.view(id)).collect();
        all.sort_by_key(|s| std::cmp::Reverse(s.created_at));
        all
    }

    /// a session's id from its id or the start of it (`rt` in daemon.ts).
    pub fn find(&self, id: &str) -> Result<String, ErrorBody> {
        if self.runtimes.contains_key(id) {
            return Ok(id.to_string());
        }
        let mut ids: Vec<&String> = self.runtimes.keys().filter(|k| k.starts_with(id)).collect();
        ids.sort_by_key(|k| std::cmp::Reverse(self.runtimes.get(*k).map_or(0, |r| r.info.created_at)));
        ids.first()
            .map(|k| (*k).clone())
            .ok_or_else(|| error("not_found", format!("No session {id}."), Some("arco ls")))
    }

    /// the channel that sizes a session's terminal: the interactive one that claimed it last.
    pub fn owner(&self, id: &str) -> Option<u32> {
        let rt = self.runtimes.get(id)?;
        rt.channels
            .iter()
            .filter_map(|c| self.channels.get(c))
            .filter(|ch| ch.interactive && ch.claimed_at > 0)
            .max_by_key(|ch| ch.claimed_at)
            .map(|ch| ch.id)
    }
}

/// changes a session, saves it, notes `event` (with its data) when given, and tells subscribed clients.
pub(crate) fn patch(
    d: &Daemon,
    s: &mut Sessions,
    id: &str,
    change: impl FnOnce(&mut SessionInfo),
    event: Option<(&str, Value)>,
) {
    let Some(rt) = s.runtimes.get_mut(id) else { return };
    change(&mut rt.info);
    rt.info.updated_at = now_ms();
    let store = d.store();
    if let Err(e) = store.save_session(&rt.info) {
        tracing::warn!("session {id}: not saved: {e}");
    }
    if let Some((kind, data)) = event
        && let Err(e) = store.add_event(id, kind, &data, rt.info.updated_at)
    {
        tracing::warn!("session {id}: event {kind} not saved: {e}");
    }
    drop(store);
    emit_updated(d, s, id);
}

fn emit_updated(d: &Daemon, s: &Sessions, id: &str) {
    if let Some(view) = s.view(id)
        && let Ok(data) = serde_json::to_value(view)
    {
        d.broadcast("session.updated", data, false);
    }
}

/// the sessions the store has, as a new daemon finds them: their screens from their last output, and those
/// still marked live (a daemon ended without stopping them) detached.
pub(crate) fn restore(d: &Daemon) -> Sessions {
    let mut s = Sessions { next_channel: 1, ..Sessions::default() };
    let stored = d.store().list_sessions().unwrap_or_default();
    for mut info in stored {
        let mut mirror = Mirror::new(clamp(info.cols, 1000), clamp(info.rows, 500));
        if let Some(tail) = read_tail(&d.config.session_dir(&info.id).join("output.log"), REPLAY_TAIL) {
            mirror.replay(&tail);
        }
        if LIVE_STATUSES.contains(&info.status.as_str()) {
            let continuation = json!({
                "from": info.status,
                "attention": info.attention,
                "inSetup": info.meta.get("phase").and_then(Value::as_str) == Some("setup"),
                "at": now_ms(),
                "cause": "lost",
            });
            info.status = "detached".into();
            info.pid = None;
            info.attention = None;
            if let Value::Object(meta) = &mut info.meta {
                meta.insert("continuation".into(), continuation);
            }
            let store = d.store();
            let _saved = store.save_session(&info);
            let _noted = store.add_event(
                &info.id,
                "detached",
                &json!({ "reason": "daemon ended without stopping it" }),
                now_ms(),
            );
        }
        let note = if info.status != "detached" {
            format!("session {}", info.status)
        } else if info.meta.get("continuation").is_some_and(|c| !c.is_null()) {
            "process ended when arco restarted".to_string()
        } else {
            "process ended when arco restarted; resume to continue".to_string()
        };
        let _answers = mirror.write(format!("\r\n\x1b[0m\x1b[2m[arco] {note}\x1b[0m\r\n").as_bytes());
        let id = info.id.clone();
        s.runtimes.insert(id, runtime(info, mirror));
    }
    s
}

fn runtime(info: SessionInfo, mirror: Mirror) -> Runtime {
    Runtime {
        info,
        mirror,
        pty: None,
        channels: Vec::new(),
        colors: ColorQueries::default(),
        phase: None,
        stop_requested: false,
    }
}

fn clamp(n: i64, max: u16) -> u16 {
    u16::try_from(n.clamp(1, i64::from(max))).unwrap_or(1)
}

/// the last `max` bytes of a file, if it has any.
fn read_tail(file: &Path, max: u64) -> Option<Vec<u8>> {
    let mut f = std::fs::File::open(file).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(max))).ok()?;
    let mut out = Vec::new();
    f.read_to_end(&mut out).ok()?;
    (!out.is_empty()).then_some(out)
}

/// what a new shell session is made from (`CreateSessionParams`, the parts a shell uses).
pub(crate) struct NewSession {
    pub title: String,
    pub kind: String,
    pub worktree_path: String,
    pub repo_path: Option<String>,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub prompt: Option<String>,
    pub parent_id: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub meta: Value,
}

/// saves a new session, starts its shell, and returns it as clients see it.
pub(crate) fn create(d: &Arc<Daemon>, s: &mut Sessions, n: NewSession) -> Result<SessionInfo, ErrorBody> {
    let mut id = crate::short_id();
    while s.runtimes.contains_key(&id) {
        id = crate::short_id();
    }
    let now = now_ms();
    let info = SessionInfo {
        id: id.clone(),
        title: n.title,
        kind: n.kind,
        agent: "shell".into(),
        account_id: None,
        repo_path: n.repo_path,
        worktree_path: n.worktree_path,
        branch: n.branch,
        base_ref: n.base_ref,
        status: "starting".into(),
        attention: None,
        done: false,
        agent_session_id: None,
        pid: None,
        exit_code: None,
        prompt: n.prompt,
        parent_id: n.parent_id,
        created_at: now,
        updated_at: now,
        last_activity_at: None,
        attached: 0,
        cols: i64::from(n.cols),
        rows: i64::from(n.rows),
        meta: n.meta,
    };
    {
        let store = d.store();
        store.insert_session(&info).map_err(internal)?;
        let created =
            json!({ "agent": "shell", "accountId": null, "worktreePath": info.worktree_path, "branch": info.branch });
        let _noted = store.add_event(&id, "created", &created, now);
    }
    s.runtimes.insert(id.clone(), runtime(info, Mirror::new(n.cols, n.rows)));
    emit_updated(d, s, &id);
    launch_shell(d, s, &id);
    s.view(&id).ok_or_else(|| internal("the session went missing"))
}

/// the shell a session runs (the `shell` adapter): pwsh or Windows PowerShell on Windows, the login shell
/// elsewhere.
fn shell_argv(d: &Daemon) -> Vec<String> {
    if cfg!(windows) {
        let program = arco_os::which("pwsh", &d.config.env)
            .map_or_else(|| "powershell.exe".into(), |p| p.to_string_lossy().into_owned());
        return vec![program, "-NoLogo".into()];
    }
    let shell = d.config.var("SHELL").filter(|s| !s.is_empty()).unwrap_or("/bin/sh");
    vec![shell.to_string(), "-l".into()]
}

/// starts a session's shell in its terminal.
fn launch_shell(d: &Arc<Daemon>, s: &mut Sessions, id: &str) {
    let argv = shell_argv(d);
    let Some(rt) = s.runtimes.get_mut(id) else { return };
    rt.phase = Some("agent");
    rt.stop_requested = false;
    let mut env = d.config.env.clone();
    env.extend([
        ("ARCO_SESSION_ID".to_string(), id.to_string()),
        ("ARCO_SOCKET".to_string(), d.config.socket.clone()),
        ("ARCO_HOME".to_string(), d.config.home.to_string_lossy().into_owned()),
    ]);
    let dir = d.config.session_dir(id);
    let _made = std::fs::create_dir_all(&dir);
    let (cols, rows) = rt.mirror.size();
    let opts = PtyOptions {
        argv: argv.clone(),
        cwd: rt.info.worktree_path.clone().into(),
        env,
        cols,
        rows,
        log_file: Some(dir.join("output.log")),
    };
    let events = d.pty_events.clone();
    let session = id.to_string();
    match PtyProcess::spawn(opts, move |e| {
        let _sent = events.send((session.clone(), e));
    }) {
        Ok(pty) => {
            let pid = pty.pid().map(i64::from);
            rt.pty = Some(Arc::new(pty));
            tracing::info!("session {id}: started pid {}: {}", pid.unwrap_or(0), argv.join(" "));
            patch(
                d,
                s,
                id,
                |i| {
                    i.status = "starting".into();
                    i.attention = None;
                    i.exit_code = None;
                    i.pid = pid;
                    if let Value::Object(m) = &mut i.meta {
                        m.insert("phase".into(), Value::Null);
                        m.insert("notContinued".into(), Value::Null);
                    }
                },
                Some(("started", json!({ "status": "starting", "attention": null, "exitCode": null }))),
            );
        }
        Err(e) => {
            let program = argv.first().map_or("", String::as_str);
            let _answers =
                rt.mirror.write(format!("\r\n\x1b[31m[arco] could not start {program}: {e}\x1b[0m\r\n").as_bytes());
            patch(d, s, id, |i| i.status = "failed".into(), Some(("spawn_failed", json!({ "status": "failed" }))));
        }
    }
}

/// what a session's process did, on the daemon's thread.
pub(crate) fn on_pty_event(d: &Daemon, id: &str, event: PtyEvent) {
    let mut guard = d.sessions();
    let s = &mut *guard;
    match event {
        PtyEvent::Data(data) => on_output(d, s, id, &data),
        PtyEvent::Exit(code) => on_exit(d, s, id, code),
    }
}

fn on_output(d: &Daemon, s: &mut Sessions, id: &str, data: &[u8]) {
    let Some(rt) = s.runtimes.get_mut(id) else { return };
    // the terminal's answers: colour queries with the user's colours, then the mirror's reports.
    let colors = d.colors();
    let mut answers = rt.colors.answer(data, colors.as_ref()).into_bytes();
    drop(colors);
    answers.extend(rt.mirror.write(data));
    if let Some(pty) = &rt.pty {
        pty.write(&answers);
    }
    for ch in rt.channels.iter().filter_map(|c| s.channels.get(c)) {
        d.send_data(ch.conn, ch.id, data);
    }
    rt.info.last_activity_at = Some(now_ms());
    // a shell says nothing about its work: once it shows something, it's waiting for the user.
    if rt.phase == Some("agent") && rt.info.status == "starting" {
        patch(d, s, id, |i| i.status = "waiting".into(), None);
    }
}

fn on_exit(d: &Daemon, s: &mut Sessions, id: &str, code: i32) {
    let stopping = s.stopping;
    let Some(rt) = s.runtimes.get_mut(id) else { return };
    rt.pty = None;
    let status = if stopping {
        "detached"
    } else if rt.stop_requested {
        "stopped"
    } else if code == 0 {
        "exited"
    } else {
        "failed"
    };
    let _answers = rt.mirror.write(format!("\r\n\x1b[0m\x1b[2m[arco] process exited ({code})\x1b[0m\r\n").as_bytes());
    let channels: Vec<(u64, u32)> =
        rt.channels.iter().filter_map(|c| s.channels.get(c)).map(|ch| (ch.conn, ch.id)).collect();
    patch(
        d,
        s,
        id,
        |i| {
            i.status = status.into();
            i.exit_code = Some(i64::from(code));
            i.pid = None;
            i.attention = None;
        },
        Some(("exited", json!({ "status": status, "exitCode": code, "pid": null, "attention": null }))),
    );
    for (conn, channel) in channels {
        let data = json!({ "id": id, "channel": channel, "code": code, "daemonStopping": stopping });
        d.send(conn, &Message::Event { event: "session.exit".into(), data });
    }
    tracing::info!("session {id}: exited {code}");
}

/// keys a client typed on its channel.
pub(crate) fn on_input(d: &Daemon, conn: u64, channel: u32, data: &[u8]) {
    let mut guard = d.sessions();
    let s = &mut *guard;
    let Some(ch) = s.channels.get(&channel).filter(|ch| ch.conn == conn && ch.interactive) else { return };
    let id = ch.session.clone();
    let Some(pty) = s.runtimes.get(&id).and_then(|rt| rt.pty.clone()).filter(|p| !p.exited()) else { return };
    claim(d, s, channel);
    pty.write(data);
}

/// a channel asks for the terminal: it sizes it from now on.
fn claim(d: &Daemon, s: &mut Sessions, channel: u32) {
    let Some(ch) = s.channels.get_mut(&channel) else { return };
    let id = ch.session.clone();
    let before = s.owner(&id);
    if let Some(ch) = s.channels.get_mut(&channel) {
        ch.claimed_at = now_ms();
    }
    if before != Some(channel) {
        apply_size(d, s, &id);
    }
}

/// the terminal takes its owner's size (within 2..1000 columns and 2..500 rows).
pub(crate) fn apply_size(d: &Daemon, s: &mut Sessions, id: &str) {
    let Some(owner) = s.owner(id).and_then(|o| s.channels.get(&o)) else { return };
    let (cols, rows) = (owner.cols.clamp(2, 1000), owner.rows.clamp(2, 500));
    let Some(rt) = s.runtimes.get_mut(id) else { return };
    if i64::from(cols) == rt.info.cols && i64::from(rows) == rt.info.rows {
        return;
    }
    rt.mirror.resize(cols, rows);
    if let Some(pty) = &rt.pty {
        pty.resize(cols, rows);
    }
    patch(
        d,
        s,
        id,
        |i| {
            i.cols = i64::from(cols);
            i.rows = i64::from(rows);
        },
        None,
    );
}

/// attaches a client's connection to a session: its channel, and the snapshot that starts what it's sent.
pub(crate) fn attach(
    d: &Daemon,
    s: &mut Sessions,
    conn: u64,
    id: &str,
    size: (Option<u16>, Option<u16>),
    interactive: bool,
    claim: Option<bool>,
) -> Result<(Value, Vec<u8>), ErrorBody> {
    let id = s.find(id)?;
    let channel = s.next_channel;
    s.next_channel = s.next_channel.wrapping_add(1).max(1);
    let Some(rt) = s.runtimes.get_mut(&id) else { return Err(internal("the session went missing")) };
    let cols = size.0.unwrap_or_else(|| clamp(rt.info.cols, 1000));
    let rows = size.1.unwrap_or_else(|| clamp(rt.info.rows, 500));
    rt.channels.push(channel);
    let owned = s.owner(&id).is_some();
    let claimed_at = if interactive && (claim != Some(false) || !owned) { now_ms() } else { 0 };
    s.channels.insert(channel, Channel { id: channel, conn, session: id.clone(), interactive, cols, rows, claimed_at });
    apply_size(d, s, &id);
    let Some(rt) = s.runtimes.get_mut(&id) else { return Err(internal("the session went missing")) };
    let snapshot = format!("\x1b[0m\x1b[H\x1b[2J{}", rt.mirror.snapshot(500)).into_bytes();
    let view = s.view(&id).ok_or_else(|| internal("the session went missing"))?;
    let result = json!({ "channel": channel, "session": view, "answersQueries": true });
    Ok((result, snapshot))
}

/// a channel goes: its session is sized by whoever owns it now.
pub(crate) fn drop_channel(d: &Daemon, s: &mut Sessions, channel: u32) {
    let Some(ch) = s.channels.get(&channel) else { return };
    let id = ch.session.clone();
    let was_owner = s.owner(&id) == Some(channel);
    s.channels.remove(&channel);
    if let Some(rt) = s.runtimes.get_mut(&id) {
        rt.channels.retain(|c| *c != channel);
    }
    if was_owner {
        apply_size(d, s, &id);
    }
    emit_updated(d, s, &id);
}

/// a connection closed: its channels go.
pub(crate) fn drop_conn(d: &Daemon, conn: u64) {
    let mut guard = d.sessions();
    let s = &mut *guard;
    let gone: Vec<u32> = s.channels.values().filter(|ch| ch.conn == conn).map(|ch| ch.id).collect();
    for channel in gone {
        drop_channel(d, s, channel);
    }
}

/// the daemon is going: live sessions are kept as they are, to continue in the next daemon, and their
/// processes end. returns how many were running.
pub(crate) fn shutdown(d: &Daemon) -> usize {
    let mut guard = d.sessions();
    let s = &mut *guard;
    s.stopping = true;
    let mut running = 0;
    for rt in s.runtimes.values_mut() {
        if LIVE_STATUSES.contains(&rt.info.status.as_str()) {
            let continuation = json!({
                "from": rt.info.status,
                "attention": rt.info.attention,
                "inSetup": rt.phase == Some("setup"),
                "at": now_ms(),
                "cause": "stopped",
            });
            if let Value::Object(meta) = &mut rt.info.meta {
                meta.insert("continuation".into(), continuation);
            }
            rt.info.status = "detached".into();
            rt.info.pid = None;
            rt.info.attention = None;
            let store = d.store();
            let _saved = store.save_session(&rt.info);
            let _noted = store.add_event(&rt.info.id, "detached", &json!({ "reason": "daemon stopped" }), now_ms());
        }
        if let Some(pty) = rt.pty.as_ref().filter(|p| !p.exited()) {
            pty.kill(true);
            running += 1;
        }
    }
    running
}

/// sessions whose process still runs.
pub(crate) fn live(s: &Sessions) -> usize {
    s.runtimes.values().filter(|rt| rt.pty.as_ref().is_some_and(|p| !p.exited())).count()
}
