//! the mirror against spec/vectors/replies.json (what the TypeScript daemon's terminal answers), its snapshots
//! written back into an empty mirror, and processes in real terminals (pty).
#![allow(clippy::unwrap_used, reason = "a test stops at the first surprise")]

mod pty;

use arco_terminal::{ColorQueries, Mirror, TerminalColors};
use serde_json::Value;

fn vectors() -> Value {
    serde_json::from_str(include_str!("../../../../spec/vectors/replies.json")).unwrap()
}

fn chunks(case: &Value) -> Vec<String> {
    case["chunks"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().to_string()).collect()
}

/// what an 80x24 mirror answers to these chunks, written one after another.
fn answers(chunks: &[String]) -> String {
    let mut m = Mirror::new(80, 24);
    let mut got = Vec::new();
    for c in chunks {
        got.extend(m.write(c.as_bytes()));
    }
    String::from_utf8(got).unwrap()
}

#[test]
fn reports_are_the_typescript_daemon_s() {
    let v = vectors();
    let mut wrong = vec![];
    for case in v["reports"].as_array().unwrap() {
        let got = answers(&chunks(case));
        let want = case["reply"].as_str().unwrap();
        if got != want {
            wrong.push(format!("{}: got {got:?}, want {want:?}", case["name"]));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn mode_reports_are_the_typescript_daemon_s() {
    let v = vectors();
    let mut wrong = vec![];
    for (kind, prefix) in [("private", "?"), ("ansi", "")] {
        for m in v["modes"][kind].as_array().unwrap() {
            let mode = m["mode"].as_u64().unwrap();
            for (when, setup) in [("unset", String::new()), ("set", format!("\x1b[{prefix}{mode}h"))] {
                let got = answers(&[format!("{setup}\x1b[{prefix}{mode}$p")]);
                let want = format!("\x1b[{prefix}{mode};{}$y", m[when]);
                if got != want {
                    wrong.push(format!("{kind} {mode} {when}: got {got:?}, want {want:?}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn colour_answers_are_the_typescript_daemon_s() {
    let v = vectors();
    let c = &v["colours"]["colors"];
    let hex = |x: &Value| x.as_str().map(str::to_string);
    let colors = TerminalColors {
        palette: c["palette"].as_array().unwrap().iter().map(hex).collect(),
        foreground: hex(&c["foreground"]),
        background: hex(&c["background"]),
    };
    for case in v["colours"]["cases"].as_array().unwrap() {
        let mut q = ColorQueries::default();
        let got: String = chunks(case).iter().map(|ch| q.answer(ch.as_bytes(), Some(&colors))).collect();
        assert_eq!(got, case["reply"].as_str().unwrap(), "{}", case["name"]);
        // unknown colours: no answer at all.
        let mut q = ColorQueries::default();
        assert_eq!(chunks(case).iter().map(|ch| q.answer(ch.as_bytes(), None)).collect::<String>(), "");
    }
}

#[test]
fn a_replayed_past_gets_no_answers_but_sets_the_state() {
    let mut m = Mirror::new(80, 24);
    m.replay(b"\x1b[?2004h\x1b[c\x1b[6n");
    assert!(m.bracketed_paste());
    assert_eq!(m.write(b"\x1b[?2004$p"), b"\x1b[?2004;1$y");
}

/// a snapshot written into an empty mirror of the same size shows the same screen.
fn round_trip(m: &mut Mirror) -> Mirror {
    let (cols, rows) = m.size();
    let mut copy = Mirror::new(cols, rows);
    let _answers = copy.write(m.snapshot(500).as_bytes());
    copy
}

#[test]
fn a_snapshot_shows_the_screen_with_its_colours_wide_characters_and_wrapped_lines() {
    let mut m = Mirror::new(20, 5);
    let _a = m.write(
        "\x1b[1;31mred\x1b[0m plain \x1b[44mblue bg\x1b[0m\r\n世界 wide\r\n0123456789012345678901234 wraps\r\n\x1b[38;2;1;2;3mrgb\x1b[0m".as_bytes(),
    );
    let mut copy = round_trip(&mut m);
    assert_eq!(copy.screen_text(), m.screen_text());
    // the same cells: a second snapshot of the copy is the first one.
    assert_eq!(copy.snapshot(500), m.snapshot(500));
}

#[test]
fn a_snapshot_has_the_scrollback_and_the_modes_a_client_needs() {
    let mut m = Mirror::new(10, 3);
    for i in 0..8 {
        let _a = m.write(format!("line {i}\r\n").as_bytes());
    }
    let _a = m.write(b"\x1b[?1h\x1b[?2004h\x1b[?1002h\x1b[?1006h");
    let snap = m.snapshot(500);
    assert!(snap.contains("line 0") && snap.contains("line 7"), "{snap:?}");
    assert!(snap.ends_with("\x1b[?1h\x1b[?2004h\x1b[?1002h\x1b[?1006h"), "{snap:?}");
    assert!(!m.snapshot(2).contains("line 0"));
    assert_eq!(round_trip(&mut m).screen_text(), m.screen_text());
}

#[test]
fn under_the_alternate_screen_the_normal_one_is_kept_for_the_snapshot() {
    let mut m = Mirror::new(20, 4);
    let _a = m.write(b"$ ls\r\nfile.txt\r\n$ vim");
    let normal = m.screen_text();
    let _a = m.write(b"\x1b[?1049h\x1b[H\x1b[2Jediting");
    assert_eq!(m.screen_text(), "editing\n\n\n");
    let mut copy = round_trip(&mut m);
    assert_eq!(copy.screen_text(), m.screen_text());
    // leaving the alternate screen, the copy shows the normal screen as it was.
    let _a = m.write(b"\x1b[?1049l");
    let _a = copy.write(b"\x1b[?1049l");
    assert_eq!(m.screen_text(), normal);
    assert_eq!(copy.screen_text(), normal);
}

#[test]
fn a_synchronized_update_is_on_screen_at_once() {
    let mut m = Mirror::new(20, 3);
    let _a = m.write(b"\x1b[?2026hframe one");
    assert_eq!(m.screen_text().lines().next(), Some("frame one"));
    assert_eq!(m.write(b"\x1b[6n"), b"\x1b[1;10R");
}

#[test]
fn resizing_keeps_the_screen_and_resets_the_scroll_region() {
    let mut m = Mirror::new(20, 5);
    let _a = m.write(b"\x1b[2;4rhello");
    m.resize(30, 6);
    assert_eq!(m.size(), (30, 6));
    assert_eq!(m.screen_text().lines().next(), Some("hello"));
    assert_eq!(m.write(b"\x1bP$qr\x1b\\"), b"\x1bP1$r1;6r\x1b\\");
}

#[test]
fn decset_47_and_1047_swap_screens_as_1049_does() {
    for mode in [47, 1047] {
        let mut m = Mirror::new(20, 3);
        let _a = m.write(b"normal");
        let _a = m.write(format!("\x1b[?{mode}hother").as_bytes());
        assert_eq!(m.screen_text().lines().next(), Some("      other"), "{mode}");
        assert_eq!(m.write(format!("\x1b[?{mode}$p").as_bytes()), format!("\x1b[?{mode};1$y").as_bytes());
        let _a = m.write(format!("\x1b[?{mode}l").as_bytes());
        assert_eq!(m.screen_text().lines().next(), Some("normal"), "{mode}");
        assert_eq!(m.write(b"\x1b[6n"), b"\x1b[1;7R", "{mode}");
    }
}

#[test]
fn a_wrapped_line_followed_by_an_empty_one_keeps_every_line_in_a_snapshot() {
    let mut m = Mirror::new(10, 5);
    // a line that wraps onto the next, which is then cleared; then a line below it.
    let _a = m.write(b"0123456789x\x1b[2;1H\x1b[2K\x1b[3;1Hafter");
    assert_eq!(m.screen_text(), "0123456789\n\nafter\n\n");
    assert_eq!(round_trip(&mut m).screen_text(), m.screen_text());
}

#[test]
fn colours_are_read_as_the_typescript_daemon_reads_them() {
    use arco_terminal::normalize_color as n;
    assert_eq!(n("#ccc").as_deref(), Some("#cccccc"));
    assert_eq!(n(" #A0B1C2 ").as_deref(), Some("#a0b1c2"));
    assert_eq!(n("rgb:1010/2020/3030").as_deref(), Some("#102030"));
    assert_eq!(n("rgb:f/8/0").as_deref(), Some("#ff8800"));
    assert_eq!(n("rgb:12345/0/0"), None);
    assert_eq!(n("red"), None);
    assert_eq!(TerminalColors::parse(Some(&[]), None, Some("nope")), None);
    let first = TerminalColors::parse(Some(&[None, Some("#aa0000")]), None, Some("rgb:1010/2020/3030")).unwrap();
    let second = TerminalColors::parse(None, Some("#ccc"), None).unwrap();
    let merged = TerminalColors::merged(Some(&first), second);
    assert_eq!(merged.foreground.as_deref(), Some("#cccccc"));
    assert_eq!(merged.background.as_deref(), Some("#102030"));
    assert_eq!(merged.palette, [None, Some("#aa0000".to_string())]);
}
