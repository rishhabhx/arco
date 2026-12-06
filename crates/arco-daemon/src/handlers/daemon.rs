//! the daemon's own requests: who it is, stopping it, and subscribing to its events (`packages/core/src/daemon.ts`).

use arco_protocol::PROTOCOL_VERSION;
use serde_json::{Value, json};

use super::{Answer, flag};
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
    Ok(json!({ "sessions": super::sessions::list(d)?, "conflicts": [] }))
}
