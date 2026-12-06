//! The same frames, streams, refusals and pipe names as the TypeScript implementation (spec/vectors/).

use crate::{hex, plain, spec, unhex};
use arco_protocol::{FrameDecoder, Message, encode_data, encode_json, pipe_name};
use serde_json::{Value, json};

#[test]
fn json_frames_decode_to_their_messages_and_encode_back_to_the_same_bytes() {
    for v in spec("frames.json")["json"].as_array().unwrap() {
        let bytes = unhex(v["bytes"].as_str().unwrap());
        let frames = FrameDecoder::new().push(&bytes).unwrap();
        let got: Vec<Value> = frames.iter().map(plain).collect();
        assert_eq!(got, vec![json!({ "message": v["message"] })], "{}", v["name"]);
        let message = Message::from(v["message"].clone());
        assert_eq!(hex(&encode_json(&message).unwrap()), v["bytes"].as_str().unwrap(), "{}", v["name"]);
    }
}

#[test]
fn data_frames_decode_to_their_channel_and_bytes_and_encode_back() {
    for v in spec("frames.json")["data"].as_array().unwrap() {
        let bytes = unhex(v["bytes"].as_str().unwrap());
        let got: Vec<Value> = FrameDecoder::new().push(&bytes).unwrap().iter().map(plain).collect();
        assert_eq!(got, vec![json!({ "channel": v["channel"], "data": v["data"] })], "{}", v["name"]);
        let channel = u32::try_from(v["channel"].as_u64().unwrap()).unwrap();
        let data = unhex(v["data"].as_str().unwrap());
        assert_eq!(hex(&encode_data(channel, &data).unwrap()), v["bytes"].as_str().unwrap(), "{}", v["name"]);
    }
}

#[test]
fn streams_decode_the_same_however_the_bytes_arrive() {
    for v in spec("frames.json")["streams"].as_array().unwrap() {
        let mut decoder = FrameDecoder::new();
        let mut got = Vec::new();
        for chunk in v["chunks"].as_array().unwrap() {
            got.extend(decoder.push(&unhex(chunk.as_str().unwrap())).unwrap().iter().map(plain));
        }
        assert_eq!(Value::Array(got), v["frames"], "{}", v["name"]);
    }
}

#[test]
fn invalid_frames_are_refused() {
    for v in spec("frames.json")["invalid"].as_array().unwrap() {
        let bytes = unhex(v["bytes"].as_str().unwrap());
        assert!(FrameDecoder::new().push(&bytes).is_err(), "{} was accepted", v["name"]);
    }
}

#[test]
fn windows_pipe_names_match() {
    for v in spec("pipes.json")["pipes"].as_array().unwrap() {
        let (user, home) = (v["user"].as_str().unwrap(), v["home"].as_str().unwrap());
        assert_eq!(pipe_name(user, home), v["pipe"].as_str().unwrap(), "user {user:?}, home {home:?}");
    }
}
