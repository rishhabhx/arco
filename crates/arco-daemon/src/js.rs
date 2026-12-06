//! JavaScript's own rules, where a ported handler's answer depends on them: how `String(…)` writes a value, which
//! values are truthy, and what `trim()` takes off. a client may send any JSON; the TypeScript daemon read it with
//! these rules, so this one does too.

use serde_json::Value;

/// a value as `String(value)` writes it.
pub(crate) fn string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number(n),
        // an array joins its items with commas, null ones written as nothing.
        Value::Array(items) => {
            items.iter().map(|i| if i.is_null() { String::new() } else { string(i) }).collect::<Vec<_>>().join(",")
        }
        Value::Object(_) => "[object Object]".into(),
    }
}

/// a number as JavaScript writes it: whole numbers without a decimal point.
fn number(n: &serde_json::Number) -> String {
    match n.as_f64() {
        Some(0.0) => "0".into(),
        Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{f:.0}"),
        _ => n.to_string(),
    }
}

/// a parameter as `String(p.key ?? "")` reads it: absent or null is empty.
pub(crate) fn param(params: &Value, key: &str) -> String {
    match params.get(key) {
        None | Some(Value::Null) => String::new(),
        Some(v) => string(v),
    }
}

/// whether `if (value)` takes a value as true.
pub(crate) fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// whether `trim()` takes a character off: Unicode's white space and the byte order mark, but not U+0085.
pub(crate) fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `s.trim()`.
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// whether a regular expression's `^` and `$` see a line end at `c` (`\n`, `\r`, U+2028 and U+2029).
pub(crate) fn is_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn values_are_written_as_string_writes_them() {
        let cases = [
            (json!("a b"), "a b"),
            (json!(5), "5"),
            (json!(5.0), "5"),
            (json!(1.5), "1.5"),
            (json!(-0.0), "0"),
            (json!(true), "true"),
            (json!(null), "null"),
            (json!(["a", null, 2]), "a,,2"),
            (json!({ "a": 1 }), "[object Object]"),
        ];
        for (v, s) in cases {
            assert_eq!(string(&v), s, "{v}");
        }
        assert_eq!(param(&json!({}), "id"), "");
        assert_eq!(param(&json!({ "id": null }), "id"), "");
    }

    #[test]
    fn truthiness_and_trim_follow_javascript() {
        let p = json!({ "zero": 0, "one": 1, "empty": "", "text": "x", "list": [], "no": false });
        let t = |k: &str| truthy(p.get(k));
        assert_eq!(
            [t("zero"), t("one"), t("empty"), t("text"), t("list"), t("no"), t("absent")],
            [false, true, false, true, true, false, false]
        );
        assert_eq!(trim("\u{feff} name\u{a0}\t"), "name");
        assert_eq!(trim("\u{85}name"), "\u{85}name");
    }
}
