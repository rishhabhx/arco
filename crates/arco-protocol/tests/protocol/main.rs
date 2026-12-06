//! arco-protocol's tests: the spec's golden vectors, and the decoder on anything a peer could send.
#![allow(clippy::unwrap_used, reason = "a test stops at the first surprise")]

mod decoder;
mod vectors;

use arco_protocol::Frame;
use serde_json::{Value, json};

/// a file of `spec/vectors/`.
pub(crate) fn spec(file: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../spec/vectors").join(file);
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

pub(crate) fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// a decoded frame as the vectors write it.
pub(crate) fn plain(f: &Frame) -> Value {
    match f {
        Frame::Json(m) => json!({ "message": m }),
        Frame::Data { channel, data } => json!({ "channel": channel, "data": hex(data) }),
    }
}
