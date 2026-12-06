//! the environment a process gets (`cleanInheritedEnv` in packages/core/src/platform/paths.ts).
//!
//! some variables tie a process to the session of whatever launched it: an agent's own session ids and
//! sockets, an editor's integrated-terminal hooks. inherited by arco's daemon, they make every agent it starts
//! look like a child of that session (Claude Code then saves no transcript, so the conversation can't be
//! resumed). user configuration (API keys, config dirs, model settings) stays.

/// whether a variable ties a process to the session that launched it (`INHERITED_SESSION_VARS`).
fn ties_to_a_session(name: &str) -> bool {
    const EXACT: [&str; 11] = [
        "CLAUDECODE",
        "CLAUDE_PID",
        "CLAUDE_EFFORT",
        "CODEX_THREAD_ID",
        "OPENCODE",
        "ARCO_SESSION_ID",
        "TERM_PROGRAM",
        "TERM_PROGRAM_VERSION",
        // colour switches describe the terminal arco was started from. a session's terminal is always a
        // full-colour terminal (TERM and COLORTERM are set for it), so agents draw their real colours.
        "NO_COLOR",
        "FORCE_COLOR",
        "CLICOLOR",
    ];
    const CLAUDE_CODE: [&str; 9] = [
        "CHILD_SESSION",
        "CHILD_NOTES_DIR",
        "SESSION_ID",
        "SESSION_ATTENDED",
        "MESSAGING_SOCKET",
        "MESSAGING_TOKEN",
        "ENTRYPOINT",
        "EXECPATH",
        "SSE_PORT",
    ];
    const OPENCODE: [&str; 7] = ["_PID", "_CALLER", "_SESSION_ID", "_CLIENT", "_PTY_HANDOFF", "_TUI_CHANNEL", "_ROUTE"];
    EXACT.contains(&name)
        || name == "CLICOLOR_FORCE"
        || name == "OPENCODE_TERMINAL"
        || name.strip_prefix("CLAUDE_CODE_").is_some_and(|rest| CLAUDE_CODE.contains(&rest))
        || name.starts_with("CODEX_SANDBOX")
        || name.starts_with("CODEX_MANAGED_BY_")
        || name.starts_with("OPENCODE_SERVER")
        || name.strip_prefix("OPENCODE").is_some_and(|rest| OPENCODE.contains(&rest))
        || name.starts_with("VSCODE_")
}

/// `env` without what ties a process to the session that launched it. on Windows, where names ignore case,
/// one entry per name: the last given, as in a ConPTY environment block.
pub fn clean_inherited_env<I, K, V>(env: I) -> Vec<(String, String)>
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    let mut out: Vec<(String, String)> = Vec::new();
    for (k, v) in env {
        let (k, v) = (k.into(), v.into());
        if ties_to_a_session(&k) {
            continue;
        }
        // editor git prompts only work inside that editor's terminal.
        if k == "GIT_ASKPASS" && v.to_lowercase().contains("code") {
            continue;
        }
        if cfg!(windows) {
            out.retain(|(before, _)| !before.eq_ignore_ascii_case(&k));
        }
        out.push((k, v));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_launching_session_s_variables_are_left_out_and_the_user_s_kept() {
        let env = clean_inherited_env([
            ("CLAUDECODE", "1"),
            ("CLAUDE_CODE_SESSION_ID", "s"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("CODEX_SANDBOX_NETWORK_DISABLED", "1"),
            ("CODEX_HOME", "/c"),
            ("OPENCODE", "1"),
            ("OPENCODE_SERVER_URL", "u"),
            ("OPENCODE_CONFIG", "/o"),
            ("VSCODE_PID", "9"),
            ("TERM_PROGRAM", "vscode"),
            ("NO_COLOR", "1"),
            ("CLICOLOR_FORCE", "1"),
            ("GIT_ASKPASS", "C:/Code/askpass.sh"),
            ("ANTHROPIC_API_KEY", "k"),
        ]);
        let names: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(names, ["CLAUDE_CODE_USE_BEDROCK", "CODEX_HOME", "OPENCODE_CONFIG", "ANTHROPIC_API_KEY"]);
    }

    #[test]
    fn one_entry_per_name_on_windows() {
        let env = clean_inherited_env([("Path", "old"), ("A", "1"), ("PATH", "new"), ("ARCO_SESSION_ID", "x")]);
        let pairs: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        if cfg!(windows) {
            assert_eq!(pairs, [("A", "1"), ("PATH", "new")]);
        } else {
            assert_eq!(pairs, [("Path", "old"), ("A", "1"), ("PATH", "new")]);
        }
    }
}
