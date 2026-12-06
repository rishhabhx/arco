//! the decoder on anything a peer could send: it never panics, and a stream reads the same however it's cut.

use arco_protocol::{Frame, FrameDecoder, Message, encode_data, encode_json};
use proptest::prelude::*;
use serde_json::json;

proptest! {
    #[test]
    fn any_bytes_in_any_pieces_never_panic(bytes in proptest::collection::vec(any::<u8>(), 0..512), cut in 0usize..512) {
        let mut decoder = FrameDecoder::new();
        let (a, b) = bytes.split_at(cut.min(bytes.len()));
        if decoder.push(a).is_ok() {
            // refused or read, the second piece must not panic either.
            let _rest = decoder.push(b);
        }
    }

    #[test]
    fn frames_read_back_whole_wherever_the_stream_is_cut(
        data in proptest::collection::vec(any::<u8>(), 0..300),
        channel in any::<u32>(),
        text in ".{0,40}",
        cuts in proptest::collection::vec(0usize..1000, 0..6),
    ) {
        let message = Message::Event { event: "session.updated".into(), data: json!({ "title": text }) };
        let mut stream = encode_json(&message).unwrap();
        stream.extend(encode_data(channel, &data).unwrap());
        let mut cuts: Vec<usize> = cuts.into_iter().map(|c| c % (stream.len() + 1)).collect();
        cuts.sort_unstable();
        let mut decoder = FrameDecoder::new();
        let mut got = Vec::new();
        let mut from = 0;
        for cut in cuts.into_iter().chain([stream.len()]) {
            got.extend(decoder.push(&stream[from..cut]).unwrap());
            from = cut;
        }
        prop_assert_eq!(got, vec![Frame::Json(message), Frame::Data { channel, data }]);
    }
}
