//! the wire protocol between the arco daemon and its clients, as `spec/protocol.md` describes it: frames (a
//! length, a type and a body), the messages a JSON frame holds, error bodies, and the Windows pipe name.
//!
//! no IO: callers push the bytes they read into a [`FrameDecoder`] and write the bytes the encoders return.
//! nothing a peer sends can make it panic. `tests/protocol` holds it to `spec/vectors/`, which the TypeScript
//! implementation is held to as well.
#![deny(clippy::indexing_slicing, clippy::panic)]

mod frame;
mod message;
mod pipe;
mod wyhash;

pub use frame::{FRAME_DATA, FRAME_JSON, Frame, FrameDecoder, FrameError, MAX_FRAME, encode_data, encode_json};
pub use message::{ErrorBody, Message};
pub use pipe::pipe_name;

/// in `hello`'s answer. raised only by a change that an older client or daemon can't safely ignore.
pub const PROTOCOL_VERSION: u32 = 1;
