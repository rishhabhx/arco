//! one function per request the daemon answers, by area, as `packages/core/src/daemon/handlers/` has them.
//!
//!   daemon      hello, daemon.info, daemon.stop, subscribe, colors.set
//!   sessions    session.list, session.get, session.create (shells), attach, detach, resize, claim, send, stop,
//!               screen
//!   projects    project.list, project.add, project.rename, project.remove, project.open
//!   accounts    account.list

mod accounts;
mod daemon;
mod projects;
mod sessions;

use std::sync::Arc;

use arco_protocol::ErrorBody;
use serde_json::Value;

use crate::Daemon;

/// what a request comes to: its result, or the error it failed with.
pub(crate) type Answer = Result<Value, ErrorBody>;

/// what is done once a request's answer has gone out (a terminal's snapshot follows the answer to attaching).
pub(crate) type After = Box<dyn FnOnce(&Daemon) + Send>;

/// the requests answered so far, in the order `answer` takes them.
pub const METHODS: [&str; 21] = [
    "hello",
    "daemon.info",
    "daemon.stop",
    "subscribe",
    "colors.set",
    "session.list",
    "session.get",
    "session.create",
    "session.attach",
    "session.detach",
    "session.resize",
    "session.claim",
    "session.send",
    "session.stop",
    "session.screen",
    "project.list",
    "project.add",
    "project.rename",
    "project.remove",
    "project.open",
    "account.list",
];

/// answers one request from connection `conn`; what must follow the answer goes in `after`.
pub(crate) async fn answer(d: &Arc<Daemon>, conn: u64, method: &str, params: &Value, after: &mut Vec<After>) -> Answer {
    match method {
        "hello" => daemon::hello(d, conn, params),
        "daemon.info" => Ok(d.info()),
        "daemon.stop" => daemon::stop(d, params),
        "subscribe" => daemon::subscribe(d, conn),
        "colors.set" => daemon::set_colors(d, params),
        "session.list" => sessions::list(d),
        "session.get" => sessions::get(d, params),
        "session.create" => sessions::create(d, params).await,
        "session.attach" => sessions::attach(d, conn, params, after),
        "session.detach" => sessions::detach(d, conn, params),
        "session.resize" => sessions::resize(d, conn, params),
        "session.claim" => sessions::claim(d, conn, params),
        "session.send" => sessions::send(d, params).await,
        "session.stop" => sessions::stop(d, params),
        "session.screen" => sessions::screen(d, params),
        "project.list" => projects::list(d),
        "project.add" => projects::add(d, params),
        "project.rename" => projects::rename(d, params),
        "project.remove" => projects::remove(d, params),
        "project.open" => projects::open(d, params),
        "account.list" => accounts::list(d, params),
        _ => Err(error("unknown_method", format!("Unknown method {method}"), None)),
    }
}

/// a parameter that is truthy, as `p.key` in an `if`.
pub(crate) fn flag(params: &Value, key: &str) -> bool {
    crate::js::truthy(params.get(key))
}

/// an error with its stable reason and, at most, one exact next command.
pub(crate) fn error(reason: &str, message: String, next: Option<&str>) -> ErrorBody {
    ErrorBody { reason: reason.into(), message, next: next.map(Into::into) }
}

/// a failure the client can't do anything about, logged.
pub(crate) fn internal(e: impl std::fmt::Display) -> ErrorBody {
    tracing::error!("handler error: {e}");
    error("internal_error", e.to_string(), None)
}

/// a result as JSON.
pub(crate) fn json(v: impl serde::Serialize) -> Answer {
    serde_json::to_value(v).map_err(internal)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "a test stops at the first surprise")]

    use super::METHODS;

    /// every method listed is one the TypeScript daemon answers too: the protocol only grows by addition.
    #[test]
    fn the_methods_are_the_protocols() {
        let spec: serde_json::Value = serde_json::from_str(include_str!("../../../spec/methods.json")).unwrap();
        let known: Vec<&str> = spec["methods"]
            .as_object()
            .unwrap()
            .values()
            .flat_map(|v| v.as_array().unwrap())
            .filter_map(|m| m.as_str())
            .collect();
        for m in METHODS {
            assert!(known.contains(&m), "{m} isn't in spec/methods.json");
        }
    }
}
