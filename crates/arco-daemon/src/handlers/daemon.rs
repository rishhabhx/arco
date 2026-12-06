//! the daemon's own requests: who it is, stopping it, subscribing to its events, and the user's terminal colours
//! (`packages/core/src/daemon.ts`).

use arco_protocol::PROTOCOL_VERSION;
use serde_json::{Value, json};

use arco_terminal::TerminalColors;

use super::{Answer, error, flag};
use crate::{Daemon, VERSION};

/// a client says what it is; the daemon says what it is.
pub(super) fn hello(d: &Daemon, conn: u64, params: &Value) -> Answer {
    let client = params.get("client").and_then(Value::as_str).unwrap_or("unknown").to_string();
    if let Some(c) = d.conns().get_mut(&conn) {
        c.client = client;
    }
    Ok(
        json!({ "version": VERSION, "protocol": PROTOCOL_VERSION, "pid": std::process::id(), "startedAt": d.started_at }),
    )
}

/// stops once the answer has gone out; `restart` says a new daemon follows.
pub(super) fn stop(d: &Daemon, params: &Value) -> Answer {
    d.request_stop(flag(params, "restart"));
    Ok(json!({ "stopping": true }))
}

/// the connection gets events from now on, starting from the sessions as they are.
pub(super) fn subscribe(d: &Daemon, conn: u64) -> Answer {
    if let Some(c) = d.conns().get_mut(&conn) {
        c.subscribed = true;
    }
    Ok(json!({ "sessions": d.sessions().list(), "conflicts": [] }))
}

/// the user's terminal colours, so programs that ask for them get them (merged with what's known), kept in
/// `colors.json`.
pub(super) fn set_colors(d: &Daemon, params: &Value) -> Answer {
    let palette: Option<Vec<Option<&str>>> =
        params.get("palette").and_then(Value::as_array).map(|a| a.iter().map(Value::as_str).collect());
    let text = |key: &str| params.get(key).and_then(Value::as_str);
    let Some(next) = TerminalColors::parse(palette.as_deref(), text("foreground"), text("background")) else {
        return Err(error(
            "invalid_arguments",
            "No colours given: send palette, foreground or background as #rrggbb.".into(),
            None,
        ));
    };
    let mut known = d.colors();
    let merged = TerminalColors::merged(known.as_ref(), next);
    let saved = crate::colors_json(&merged);
    *known = Some(merged);
    drop(known);
    // best effort: the colours apply now either way.
    let _written = std::fs::write(d.config.colors_file(), format!("{saved}\n"));
    Ok(json!({ "colors": saved }))
}
