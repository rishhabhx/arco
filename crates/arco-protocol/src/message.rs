//! the three messages a JSON frame holds, told apart by `t`, and the body of an error.

use serde::ser::{Serialize, SerializeMap, Serializer};
use serde::{Deserialize, Serialize as DeriveSerialize};
use serde_json::{Map, Value};

/// what a failed request answers.
#[derive(Debug, Clone, PartialEq, Eq, DeriveSerialize, Deserialize)]
pub struct ErrorBody {
    /// a stable identifier programs branch on: `not_found`, `invalid_arguments`, ...
    pub reason: String,
    /// a sentence for people.
    pub message: String,
    /// at most one exact command that helps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
}

/// one message. it encodes with its fields in the order the spec gives them, `t` first.
#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    /// a client asks: `{"t": "req", "id", "method", "params"?}`.
    Request {
        /// chosen by the client; its response carries it back.
        id: u64,
        /// what is asked, from the daemon's methods.
        method: String,
        /// left out when there are none; the daemon then takes `{}`.
        params: Option<Value>,
    },
    /// the daemon answers a request that succeeded: `{"t": "res", "id", "ok": true, "result"}`.
    Success {
        /// the request's id.
        id: u64,
        /// `null` when there's nothing to return.
        result: Value,
    },
    /// the daemon answers a request that failed: `{"t": "res", "id", "ok": false, "error"}`.
    Failure {
        /// the request's id.
        id: u64,
        /// why it failed.
        error: ErrorBody,
    },
    /// the daemon tells a client something happened: `{"t": "evt", "event", "data"}`.
    Event {
        /// what happened: `session.updated`, `daemon.stopping`, ...
        event: String,
        /// what it's about.
        data: Value,
    },
    /// any other JSON value. the spec has it ignored; it's kept so it can be logged.
    Other(Value),
}

impl From<Value> for Message {
    fn from(v: Value) -> Self {
        let Value::Object(mut m) = v else {
            return Message::Other(v);
        };
        let id = m.get("id").and_then(Value::as_u64);
        let ok = m.get("ok").and_then(Value::as_bool);
        let has_string = |m: &Map<String, Value>, k: &str| m.get(k).is_some_and(Value::is_string);
        match (m.get("t").and_then(Value::as_str), id, ok) {
            (Some("req"), Some(id), _) if has_string(&m, "method") => {
                let method = take_string(&mut m, "method");
                Message::Request { id, method, params: m.remove("params") }
            }
            (Some("res"), Some(id), Some(true)) => {
                Message::Success { id, result: m.remove("result").unwrap_or(Value::Null) }
            }
            (Some("res"), Some(id), Some(false)) => {
                match m.get("error").cloned().map(serde_json::from_value::<ErrorBody>) {
                    Some(Ok(error)) => Message::Failure { id, error },
                    _ => Message::Other(Value::Object(m)),
                }
            }
            (Some("evt"), _, _) if has_string(&m, "event") => {
                let event = take_string(&mut m, "event");
                Message::Event { event, data: m.remove("data").unwrap_or(Value::Null) }
            }
            _ => Message::Other(Value::Object(m)),
        }
    }
}

fn take_string(m: &mut Map<String, Value>, key: &str) -> String {
    match m.remove(key) {
        Some(Value::String(s)) => s,
        _ => String::new(),
    }
}

impl Serialize for Message {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        if let Message::Other(v) = self {
            return v.serialize(s);
        }
        let mut m = s.serialize_map(None)?;
        match self {
            Message::Request { id, method, params } => {
                m.serialize_entry("t", "req")?;
                m.serialize_entry("id", id)?;
                m.serialize_entry("method", method)?;
                if let Some(p) = params {
                    m.serialize_entry("params", p)?;
                }
            }
            Message::Success { id, result } => {
                m.serialize_entry("t", "res")?;
                m.serialize_entry("id", id)?;
                m.serialize_entry("ok", &true)?;
                m.serialize_entry("result", result)?;
            }
            Message::Failure { id, error } => {
                m.serialize_entry("t", "res")?;
                m.serialize_entry("id", id)?;
                m.serialize_entry("ok", &false)?;
                m.serialize_entry("error", error)?;
            }
            Message::Event { event, data } => {
                m.serialize_entry("t", "evt")?;
                m.serialize_entry("event", event)?;
                m.serialize_entry("data", data)?;
            }
            Message::Other(_) => {}
        }
        m.end()
    }
}
