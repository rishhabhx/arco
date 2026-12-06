//! one function per request the daemon answers, as `packages/core/src/daemon.ts` and
//! `daemon/handlers/sessions.ts` answer them.

use arco_protocol::{ErrorBody, PROTOCOL_VERSION};
use serde_json::{Value, json};

use crate::{Daemon, VERSION};

/// what a request comes to: its result, or the error it failed with.
pub(crate) type Answer = Result<Value, ErrorBody>;

/// answers one request from connection `conn`.
pub(crate) fn answer(d: &Daemon, conn: u64, method: &str, params: &Value) -> Answer {
    match method {
        "hello" => hello(d, conn, params),
        "daemon.info" => Ok(d.info()),
        "daemon.stop" => {
            d.request_stop(params.get("restart").and_then(Value::as_bool).unwrap_or(false));
            Ok(json!({ "stopping": true }))
        }
        "subscribe" => subscribe(d, conn),
        "session.list" => sessions(d),
        "session.get" => session(d, params),
        _ => Err(error("unknown_method", format!("Unknown method {method}"), None)),
    }
}

fn hello(d: &Daemon, conn: u64, params: &Value) -> Answer {
    let client = params.get("client").and_then(Value::as_str).unwrap_or("unknown").to_string();
    if let Some(c) = d.conns().get_mut(&conn) {
        c.client = client;
    }
    Ok(
        json!({ "version": VERSION, "protocol": PROTOCOL_VERSION, "pid": std::process::id(), "startedAt": d.started_at }),
    )
}

fn subscribe(d: &Daemon, conn: u64) -> Answer {
    if let Some(c) = d.conns().get_mut(&conn) {
        c.subscribed = true;
    }
    Ok(json!({ "sessions": sessions(d)?, "conflicts": [] }))
}

fn sessions(d: &Daemon) -> Answer {
    let list = d.store().list_sessions().map_err(internal)?;
    serde_json::to_value(list).map_err(internal)
}

/// a session by its id, or the one its id starts with.
fn session(d: &Daemon, params: &Value) -> Answer {
    let id = params.get("id").and_then(Value::as_str).unwrap_or_default();
    let list = d.store().list_sessions().map_err(internal)?;
    let found =
        list.iter().find(|s| s.id == id).or_else(|| list.iter().find(|s| !id.is_empty() && s.id.starts_with(id)));
    match found {
        Some(s) => serde_json::to_value(s).map_err(internal),
        None => Err(error("not_found", format!("No session {id}."), Some("arco ls"))),
    }
}

fn error(reason: &str, message: String, next: Option<&str>) -> ErrorBody {
    ErrorBody { reason: reason.into(), message, next: next.map(Into::into) }
}

fn internal(e: impl std::fmt::Display) -> ErrorBody {
    tracing::error!("handler error: {e}");
    error("internal_error", e.to_string(), None)
}
