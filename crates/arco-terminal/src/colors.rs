//! colour queries in a session's output, answered with the user's terminal colours (`ColorQueries` in
//! packages/core/src/terminal/replies.ts): OSC 4 palette entries and OSC 10/11, the default text colour and
//! background. unknown colours get no answer, as from a terminal that doesn't report them. a query split across
//! chunks is answered when it completes.

/// the user's terminal colours as "#rrggbb", none where unknown.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TerminalColors {
    /// the 256 palette entries (only the first are usually known).
    pub palette: Vec<Option<String>>,
    /// the default text colour.
    pub foreground: Option<String>,
    /// the default background.
    pub background: Option<String>,
}

/// "#rrggbb" as xterm reports it: rgb:rrrr/gggg/bbbb.
fn xterm_spec(hex: &str) -> String {
    let part = |i: usize| hex.get(i..i + 2).unwrap_or("00").repeat(2);
    format!("rgb:{}/{}/{}", part(1), part(3), part(5))
}

/// the longest unfinished query kept for the next chunk.
const CARRY_MAX: usize = 512;

/// colour queries, read across chunks.
#[derive(Debug, Default)]
pub struct ColorQueries {
    carry: Vec<u8>,
}

impl ColorQueries {
    /// the answers to the colour queries `chunk` completes, given what's known of the colours.
    pub fn answer(&mut self, chunk: &[u8], colors: Option<&TerminalColors>) -> String {
        if self.carry.is_empty() && !may_hold_osc(chunk) {
            return String::new();
        }
        let mut text = std::mem::take(&mut self.carry);
        text.extend_from_slice(chunk);
        if text.last() == Some(&0x1b) {
            self.carry = vec![0x1b];
        }
        if !text.windows(2).any(|w| w == b"\x1b]") {
            return String::new();
        }
        let mut replies = String::new();
        let mut end = 0;
        let mut i = 0;
        while let Some(found) = find_osc(&text, i) {
            end = found.end;
            i = found.end;
            if let Some(colors) = colors {
                replies.push_str(&reply(found.code, &found.params, found.st, colors));
            }
        }
        // an OSC still open at the end of the chunk may be a query that continues in the next one.
        if let Some(open) = text.windows(2).rposition(|w| w == b"\x1b]")
            && open >= end
            && text.len() - open < CARRY_MAX
        {
            self.carry = text[open..].to_vec();
        }
        replies
    }
}

/// whether a chunk has an OSC start (ESC ]) or ends in an ESC that may begin one.
fn may_hold_osc(b: &[u8]) -> bool {
    b.iter().enumerate().any(|(i, &c)| c == 0x1b && (i == b.len() - 1 || b[i + 1] == b']'))
}

/// one complete OSC: `ESC ] code ; params (BEL | ESC \)`.
struct Osc<'a> {
    code: u32,
    params: Vec<&'a [u8]>,
    st: &'static str,
    end: usize,
}

/// the first complete OSC at or after `from`, as `/\x1b\](\d+);([^\x07\x1b]*)(\x07|\x1b\\)/g` finds it.
fn find_osc(text: &[u8], from: usize) -> Option<Osc<'_>> {
    let mut start = from;
    while let Some(off) = text.get(start..)?.windows(2).position(|w| w == b"\x1b]") {
        let at = start + off;
        if let Some(osc) = osc_at(text, at) {
            return Some(osc);
        }
        start = at + 1;
    }
    None
}

fn osc_at(text: &[u8], at: usize) -> Option<Osc<'_>> {
    let mut i = at + 2;
    let digits = text[i..].iter().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || text.get(i + digits) != Some(&b';') {
        return None;
    }
    let code = std::str::from_utf8(&text[i..i + digits]).ok()?.parse().ok()?;
    i += digits + 1;
    let body = text[i..].iter().take_while(|&&b| b != 0x07 && b != 0x1b).count();
    let params = text[i..i + body].split(|&b| b == b';').collect();
    let after = i + body;
    let (st, end) = match (text.get(after), text.get(after + 1)) {
        (Some(0x07), _) => ("\x07", after + 1),
        (Some(0x1b), Some(b'\\')) => ("\x1b\\", after + 2),
        _ => return None,
    };
    Some(Osc { code, params, st, end })
}

/// a palette index as `Number(…)` reads one; none when it isn't a whole number.
fn index(p: &[u8]) -> Option<usize> {
    let s = std::str::from_utf8(p).ok()?.trim();
    if s.is_empty() {
        return Some(0);
    }
    let n: f64 = s.parse().ok()?;
    (n.fract() == 0.0 && (0.0..65536.0).contains(&n)).then(|| format!("{n:.0}").parse().ok()).flatten()
}

fn reply(code: u32, params: &[&[u8]], st: &str, colors: &TerminalColors) -> String {
    let mut out = String::new();
    if code == 4 {
        let (pairs, _odd) = params.as_chunks::<2>();
        for [entry, asked] in pairs {
            let Some(i) = index(entry) else { continue };
            if *asked == b"?"
                && let Some(Some(hex)) = colors.palette.get(i)
            {
                out.push_str(&format!("\x1b]4;{i};{}{st}", xterm_spec(hex)));
            }
        }
    } else if code == 10 || code == 11 {
        // OSC 10;?;? asks for 10 and then 11.
        for (n, p) in params.iter().enumerate() {
            let which = code as usize + n;
            let hex = match (*p == b"?", which) {
                (true, 10) => colors.foreground.as_deref(),
                (true, 11) => colors.background.as_deref(),
                _ => None,
            };
            if let Some(hex) = hex {
                out.push_str(&format!("\x1b]{which};{}{st}", xterm_spec(hex)));
            }
        }
    }
    out
}

/// "#rgb", "#rrggbb" or an X11 "rgb:r/g/b" spec (1–4 hex digits per channel) as "#rrggbb" (`normalizeColor`).
pub fn normalize_color(spec: &str) -> Option<String> {
    let s = spec.trim().to_lowercase();
    let hex = |part: &str| !part.is_empty() && part.chars().all(|c| c.is_ascii_hexdigit());
    if let Some(digits) = s.strip_prefix('#') {
        return match digits.len() {
            6 if hex(digits) => Some(s.clone()),
            3 if hex(digits) => Some(format!("#{}", digits.chars().flat_map(|c| [c, c]).collect::<String>())),
            _ => None,
        };
    }
    let parts: Vec<&str> = s.strip_prefix("rgb:")?.split('/').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.len() > 4 || !hex(p)) {
        return None;
    }
    let scale = |p: &str| -> Option<String> {
        let value = f64::from(u32::from_str_radix(p, 16).ok()?);
        let max = f64::from(16u32.pow(u32::try_from(p.len()).ok()?) - 1);
        Some(format!("{:02x}", (value / max * 255.0).round() as u8))
    };
    Some(format!("#{}{}{}", scale(parts[0])?, scale(parts[1])?, scale(parts[2])?))
}

impl TerminalColors {
    /// known colours from an untrusted report (`parseColors`): none when it names none. the palette is at most
    /// 256 entries; anything that isn't a colour is unknown.
    pub fn parse(palette: Option<&[Option<&str>]>, foreground: Option<&str>, background: Option<&str>) -> Option<Self> {
        let colors = TerminalColors {
            palette: palette.unwrap_or_default().iter().take(256).map(|c| c.and_then(normalize_color)).collect(),
            foreground: foreground.and_then(normalize_color),
            background: background.and_then(normalize_color),
        };
        (colors.foreground.is_some() || colors.background.is_some() || colors.palette.iter().any(Option::is_some))
            .then_some(colors)
    }

    /// `next` over `self` (`mergeColors`): what a report says replaces what was known, the rest stays.
    pub fn merged(prev: Option<&TerminalColors>, next: TerminalColors) -> TerminalColors {
        let mut palette = prev.map(|p| p.palette.clone()).unwrap_or_default();
        for (i, c) in next.palette.into_iter().enumerate() {
            if let Some(c) = c {
                if palette.len() <= i {
                    palette.resize(i + 1, None);
                }
                palette[i] = Some(c);
            }
        }
        TerminalColors {
            palette,
            foreground: next.foreground.or_else(|| prev.and_then(|p| p.foreground.clone())),
            background: next.background.or_else(|| prev.and_then(|p| p.background.clone())),
        }
    }
}
