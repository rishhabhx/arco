//! the daemon's requests about accounts (`packages/core/src/daemon/handlers/accounts.ts`).

use serde_json::{Value, json};

use super::{Answer, flag, internal};
use crate::{Daemon, now_ms};

/// every account, with the agents running on it and any sign-in in progress; with `status`, who it's signed in
/// as. this daemon doesn't ask the agents yet, so that is reported unknown, with why.
pub(super) fn list(d: &Daemon, params: &Value) -> Answer {
    let accounts = d.store().list_accounts().map_err(internal)?;
    let with_status = flag(params, "status");
    let rows = accounts.into_iter().map(|a| {
        let mut row = serde_json::to_value(&a).map_err(internal)?;
        if let Value::Object(fields) = &mut row {
            // agents and sign-ins run in terminals, which this daemon doesn't have yet: none are running.
            fields.insert("running".into(), 0.into());
            fields.insert("signingIn".into(), Value::Null);
            if with_status {
                fields.insert("status".into(), unknown_status());
            }
        }
        Ok(row)
    });
    Ok(Value::Array(rows.collect::<Result<_, _>>()?))
}

/// a status arco can't tell (`AccountStatus` in types.ts, with `signedIn: null`).
fn unknown_status() -> Value {
    json!({
        "signedIn": null,
        "method": null,
        "email": null,
        "plan": null,
        "org": null,
        "source": "not asked: this daemon doesn't run agents yet",
        "checkedAt": now_ms(),
    })
}
