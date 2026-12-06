//! The daemon's named pipe on Windows (spec/protocol.md, Transport).

use crate::wyhash;

/// The pipe for a user and an arco home: `\\.\pipe\arco-<user>-<hash>`, one per home, so a test's daemon never
/// meets the user's.
///
/// `<user>` has every character outside `A-Z a-z 0-9 _ -` replaced by `_`, once per UTF-16 unit as the
/// TypeScript implementation does. `<hash>` is the first 8 hex digits of the home's hash as `Bun.hash` computes
/// it (wyhash, seed 0, over the UTF-8 bytes).
pub fn pipe_name(user: &str, home: &str) -> String {
    let user: String = user
        .chars()
        .flat_map(|c| {
            let keep = c.is_ascii_alphanumeric() || c == '_' || c == '-';
            let (c, n) = if keep { (c, 1) } else { ('_', c.len_utf16()) };
            std::iter::repeat_n(c, n)
        })
        .collect();
    let hash = format!("{:x}", wyhash::hash(0, home.as_bytes()));
    let short = hash.get(..8).unwrap_or(&hash);
    format!(r"\\.\pipe\arco-{user}-{short}")
}
