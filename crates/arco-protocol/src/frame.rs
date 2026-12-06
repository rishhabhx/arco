//! Frames: a 4-byte big-endian length (of the type byte and the body), a type byte, and the body.

use crate::message::Message;

/// A frame holding one message, as UTF-8 JSON.
pub const FRAME_JSON: u8 = 1;
/// A frame holding a 4-byte big-endian channel number and raw terminal bytes.
pub const FRAME_DATA: u8 = 2;
/// The longest a frame's type byte and body may be together: 64 MiB.
pub const MAX_FRAME: usize = 64 * 1024 * 1024;

/// One whole frame.
#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    /// A message.
    Json(Message),
    /// Terminal bytes on a channel: a session's output to a client, or a client's keys to a session.
    Data {
        /// The channel `session.attach` gave.
        channel: u32,
        /// The bytes, as they are: any bytes, possibly none.
        data: Vec<u8>,
    },
}

/// A frame that can't be read or written. Reading one is a protocol error: close the connection.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    /// The length was below 1 or above [`MAX_FRAME`].
    #[error("arco protocol: bad frame length {0}")]
    BadLength(usize),
    /// A JSON frame's body didn't parse, or a message couldn't be written as JSON.
    #[error("arco protocol: {0}")]
    Json(#[from] serde_json::Error),
    /// A DATA frame's body was shorter than its 4-byte channel.
    #[error("arco protocol: a DATA frame of {0} bytes is shorter than its channel")]
    ShortData(usize),
    /// A frame to send is longer than [`MAX_FRAME`].
    #[error("arco protocol: a frame of {0} bytes is longer than the limit")]
    TooLong(usize),
}

/// A message as a JSON frame.
pub fn encode_json(msg: &Message) -> Result<Vec<u8>, FrameError> {
    let body = serde_json::to_vec(msg)?;
    frame(FRAME_JSON, &[&body])
}

/// Terminal bytes on a channel as a DATA frame.
pub fn encode_data(channel: u32, data: &[u8]) -> Result<Vec<u8>, FrameError> {
    frame(FRAME_DATA, &[&channel.to_be_bytes(), data])
}

fn frame(kind: u8, parts: &[&[u8]]) -> Result<Vec<u8>, FrameError> {
    let len = 1 + parts.iter().map(|p| p.len()).sum::<usize>();
    let header = u32::try_from(len).ok().filter(|_| len <= MAX_FRAME).ok_or(FrameError::TooLong(len))?;
    let mut out = Vec::with_capacity(4 + len);
    out.extend_from_slice(&header.to_be_bytes());
    out.push(kind);
    for p in parts {
        out.extend_from_slice(p);
    }
    Ok(out)
}

/// Reads frames from a stream that arrives in pieces of any size.
#[derive(Debug, Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
}

impl FrameDecoder {
    /// A decoder at the start of a stream.
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes the next piece of the stream and returns the frames it completes, in order. Frames of a type this
    /// protocol version doesn't know are skipped. After an error the stream can't be read further.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Frame>, FrameError> {
        self.buf.extend_from_slice(chunk);
        let mut frames = Vec::new();
        let mut used = 0;
        while let Some((frame, size)) = next_frame(self.buf.get(used..).unwrap_or_default())? {
            frames.extend(frame);
            used += size;
        }
        self.buf.drain(..used);
        Ok(frames)
    }
}

/// The frame at the start of `bytes` (none if its type is unknown) and how many bytes it took, or nothing yet if
/// it isn't all there.
fn next_frame(bytes: &[u8]) -> Result<Option<(Option<Frame>, usize)>, FrameError> {
    let Some(&[a, b, c, d, kind]) = bytes.get(..5) else {
        return Ok(None);
    };
    let len = usize::try_from(u32::from_be_bytes([a, b, c, d])).unwrap_or(usize::MAX);
    if !(1..=MAX_FRAME).contains(&len) {
        return Err(FrameError::BadLength(len));
    }
    let Some(body) = bytes.get(5..4 + len) else {
        return Ok(None);
    };
    let frame = match kind {
        FRAME_JSON => Some(Frame::Json(Message::from(serde_json::from_slice::<serde_json::Value>(body)?))),
        FRAME_DATA => {
            let Some((channel, data)) = body.split_first_chunk::<4>() else {
                return Err(FrameError::ShortData(body.len()));
            };
            Some(Frame::Data { channel: u32::from_be_bytes(*channel), data: data.to_vec() })
        }
        _ => None,
    };
    Ok(Some((frame, 4 + len)))
}
