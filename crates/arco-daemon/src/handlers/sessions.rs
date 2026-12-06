//! the daemon's requests about sessions (`packages/core/src/daemon/handlers/sessions.ts`).

use serde_json::Value;

use super::{Answer, error, internal, json};
use crate::{Daemon, js};

/// every session, newest first.
pub(super) fn list(d: &Daemon) -> Answer {
    json(d.store().list_sessions().map_err(internal)?)
}

/// a session by its id, or the first whose id starts with it (newest first).
pub(super) fn get(d: &Daemon, params: &Value) -> Answer {
    // read as `startsWith(p.id)` reads it: an absent id is "undefined".
    let id = params.get("id").map_or_else(|| "undefined".into(), js::string);
    let list = d.store().list_sessions().map_err(internal)?;
    let found = list.iter().find(|s| s.id == id).or_else(|| list.iter().find(|s| s.id.starts_with(&id)));
    match found {
        Some(s) => json(s),
        None => Err(error("not_found", format!("No session {id}."), Some("arco ls"))),
    }
}
