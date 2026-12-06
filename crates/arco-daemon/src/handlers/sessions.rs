//! the daemon's requests about sessions (`packages/core/src/daemon/handlers/sessions.ts`). so far shell sessions:
//! made, attached to, typed into, sized, read and stopped.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};

use super::{After, Answer, error, internal, json};
use crate::sessions::{self, NewSession};
use crate::{Daemon, git, js};

/// every session, newest first.
pub(super) fn list(d: &Daemon) -> Answer {
    json(d.sessions().list())
}

/// a session by its id, or the first whose id starts with it (newest first).
pub(super) fn get(d: &Daemon, params: &Value) -> Answer {
    // read as `startsWith(p.id)` reads it: an absent id is "undefined".
    let id = params.get("id").map_or_else(|| "undefined".into(), js::string);
    let s = d.sessions();
    let found = s.find(&id)?;
    json(s.view(&found))
}

/// a number parameter that fits a terminal's size.
fn size(params: &Value, key: &str) -> Option<u16> {
    params.get(key).and_then(Value::as_f64).filter(|n| *n >= 1.0).map(|n| n.min(f64::from(u16::MAX)) as u16)
}

/// a new session (`createSession` in daemon/processes.ts): here, a shell in the folder given.
pub(super) async fn create(d: &Arc<Daemon>, p: &Value) -> Answer {
    let agent = p.get("agent").and_then(Value::as_str).filter(|a| !a.is_empty());
    if agent != Some("shell") {
        return Err(error(
            "not_supported",
            "This daemon runs shell sessions only so far: pass --agent shell, or use the TypeScript daemon.".into(),
            None,
        ));
    }
    if p.get("transport").and_then(Value::as_str) == Some("acp") {
        return Err(error("invalid_arguments", "A shell has no ACP mode.".into(), None));
    }
    let cwd = crate::coordination::projects::resolve(Path::new(&js::param(p, "cwd")));
    let cwd_text = cwd.to_string_lossy().into_owned();
    if !cwd.exists() {
        return Err(error("not_found", format!("Directory {cwd_text} does not exist."), None));
    }
    let env = d.config.env.clone();
    let repo_root = git::main_repo_root(&cwd, &env).await;
    if p.get("worktree").and_then(Value::as_bool) == Some(true) {
        if repo_root.is_none() {
            return Err(error(
                "not_a_repo",
                format!("{cwd_text} is not inside a git repository, so arco can't create a worktree."),
                Some("git init"),
            ));
        }
        return Err(error(
            "not_supported",
            "This daemon can't make worktrees yet: pass --no-worktree, or use the TypeScript daemon.".into(),
            None,
        ));
    }
    let worktree_path = git::worktree_root(&cwd, &env).await.unwrap_or_else(|| cwd_text.clone());
    let branch = match &repo_root {
        Some(_) => git::current_branch(Path::new(&worktree_path), &env).await,
        None => None,
    };
    let given = |key: &str| p.get(key).and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_string);
    let base_ref = given("baseRef").or_else(|| repo_root.as_ref().and(branch.clone()));
    let prompt = if given("resumeAgentSessionId").is_some() { None } else { given("prompt") };
    let first_line = prompt.as_deref().and_then(|t| t.split('\n').next()).filter(|l| !l.is_empty());
    let title: String = given("title").as_deref().or(first_line).unwrap_or("Shell session").chars().take(80).collect();
    let mut meta = serde_json::Map::new();
    meta.insert("statusSource".into(), json!("none"));
    for key in ["model", "effort", "taskType", "pipeline"] {
        if let Some(v) = given(key) {
            meta.insert(key.into(), json!(v));
        }
    }
    let n = NewSession {
        title,
        kind: given("kind").unwrap_or_else(|| "shell".into()),
        worktree_path,
        repo_path: repo_root,
        branch,
        base_ref,
        prompt,
        parent_id: given("parentId"),
        cols: size(p, "cols").unwrap_or(120).min(1000),
        rows: size(p, "rows").unwrap_or(32).min(500),
        meta: Value::Object(meta),
    };
    let mut s = d.sessions();
    json(sessions::create(d, &mut s, n)?)
}

/// a client's terminal on a session: its channel now, then (once the answer has gone) the screen as it is and
/// everything after.
pub(super) fn attach(d: &Daemon, conn: u64, p: &Value, after: &mut Vec<After>) -> Answer {
    let id = js::param(p, "id");
    let interactive = p.get("interactive") != Some(&Value::Bool(false));
    let claim = p.get("claim").and_then(Value::as_bool);
    let mut guard = d.sessions();
    let s = &mut *guard;
    let (result, snapshot) = sessions::attach(d, s, conn, &id, (size(p, "cols"), size(p, "rows")), interactive, claim)?;
    let channel = result["channel"].as_u64().and_then(|c| u32::try_from(c).ok()).unwrap_or(0);
    let session = result["session"]["id"].as_str().unwrap_or_default().to_string();
    after.push(Box::new(move |d: &Daemon| {
        d.send_data(conn, channel, &snapshot);
        let s = d.sessions();
        if let Some(view) = s.view(&session)
            && let Ok(data) = serde_json::to_value(view)
        {
            d.broadcast("session.updated", data, false);
        }
    }));
    Ok(result)
}

/// the channel's id, when it is this connection's.
fn channel_of(s: &sessions::Sessions, conn: u64, p: &Value) -> Option<u32> {
    let id = p.get("channel").and_then(Value::as_u64).and_then(|c| u32::try_from(c).ok())?;
    s.channels.get(&id).filter(|ch| ch.conn == conn).map(|ch| ch.id)
}

pub(super) fn detach(d: &Daemon, conn: u64, p: &Value) -> Answer {
    let mut guard = d.sessions();
    let s = &mut *guard;
    if let Some(channel) = channel_of(s, conn, p) {
        sessions::drop_channel(d, s, channel);
    }
    Ok(json!({ "ok": true }))
}

/// a client's terminal changed size; it sizes the session's when it owns it.
pub(super) fn resize(d: &Daemon, conn: u64, p: &Value) -> Answer {
    let mut guard = d.sessions();
    let s = &mut *guard;
    let Some(channel) = channel_of(s, conn, p) else { return Ok(json!({ "ok": false })) };
    let Some(ch) = s.channels.get_mut(&channel) else { return Ok(json!({ "ok": false })) };
    ch.cols = size(p, "cols").unwrap_or(ch.cols);
    ch.rows = size(p, "rows").unwrap_or(ch.rows);
    if p.get("claim").and_then(Value::as_bool) == Some(true) {
        ch.claimed_at = crate::now_ms();
    }
    let id = ch.session.clone();
    if s.owner(&id) == Some(channel) {
        sessions::apply_size(d, s, &id);
    }
    let (cols, rows) = s.runtimes.get(&id).map_or((0, 0), |rt| (rt.info.cols, rt.info.rows));
    Ok(json!({ "ok": true, "cols": cols, "rows": rows }))
}

/// a client asks for the terminal: it sizes it from now on.
pub(super) fn claim(d: &Daemon, conn: u64, p: &Value) -> Answer {
    let mut guard = d.sessions();
    let s = &mut *guard;
    if let Some(channel) = channel_of(s, conn, p)
        && let Some(ch) = s.channels.get_mut(&channel)
    {
        if let Some(c) = size(p, "cols") {
            ch.cols = c;
        }
        if let Some(r) = size(p, "rows") {
            ch.rows = r;
        }
        ch.claimed_at = crate::now_ms();
        let id = ch.session.clone();
        sessions::apply_size(d, s, &id);
    }
    Ok(json!({ "ok": true }))
}

/// text typed into a session (pasted, then Enter unless `submit` is false), or exact keys (`raw`).
pub(super) async fn send(d: &Arc<Daemon>, p: &Value) -> Answer {
    let (id, pty, bracketed) = {
        let s = d.sessions();
        let id = s.find(&js::param(p, "id"))?;
        let rt = s.runtimes.get(&id).ok_or_else(|| internal("the session went missing"))?;
        (id.clone(), rt.pty.clone().filter(|pty| !pty.exited()), rt.mirror.bracketed_paste())
    };
    let Some(pty) = pty else {
        let next = format!("arco resume {id}");
        return Err(error("not_running", format!("Session {id} is not running."), Some(&next)));
    };
    if let Some(raw) = p.get("raw").and_then(Value::as_str) {
        pty.write(raw.as_bytes());
        return Ok(json!({ "ok": true }));
    }
    let text = js::param(p, "text");
    if bracketed {
        pty.write(format!("\x1b[200~{text}\x1b[201~").as_bytes());
    } else {
        pty.write(text.replace("\r\n", "\r").replace('\n', "\r").as_bytes());
    }
    if p.get("submit") != Some(&Value::Bool(false)) {
        // Codex takes an Enter that closely follows pasted text as part of the paste; 800 ms after, it doesn't.
        tokio::time::sleep(Duration::from_millis(800)).await;
        pty.write(b"\r");
    }
    Ok(json!({ "ok": true }))
}

/// ends a session's process; one that isn't running is marked stopped.
pub(super) fn stop(d: &Daemon, p: &Value) -> Answer {
    let mut guard = d.sessions();
    let s = &mut *guard;
    let id = s.find(&js::param(p, "id"))?;
    let force = p.get("force").and_then(Value::as_bool).unwrap_or(false);
    let Some(rt) = s.runtimes.get_mut(&id) else { return Err(internal("the session went missing")) };
    rt.stop_requested = true;
    match rt.pty.clone() {
        Some(pty) => pty.kill(force),
        None => sessions::patch(d, s, &id, |i| i.status = "stopped".into(), None),
    }
    Ok(json!({ "ok": true }))
}

/// the session's screen as text.
pub(super) fn screen(d: &Daemon, p: &Value) -> Answer {
    let s = d.sessions();
    let id = s.find(&js::param(p, "id"))?;
    let text = s.runtimes.get(&id).map(|rt| rt.mirror.screen_text()).unwrap_or_default();
    Ok(json!({ "text": text }))
}
