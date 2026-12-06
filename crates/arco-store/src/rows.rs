//! The store's rows as the protocol carries them: camelCase fields, flags as booleans, `meta` parsed.

use rusqlite::Row;
use serde::Serialize;
use serde_json::{Map, Value};

/// A session, as `session.list` returns it (`SessionInfo` in packages/core/src/types.ts).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    /// Its id.
    pub id: String,
    /// What it's called.
    pub title: String,
    /// task, review, shell, login or external.
    pub kind: String,
    /// The agent that runs in it.
    pub agent: String,
    /// The account it runs on.
    pub account_id: Option<String>,
    /// The repository it belongs to.
    pub repo_path: Option<String>,
    /// Where it works.
    pub worktree_path: String,
    /// Its branch.
    pub branch: Option<String>,
    /// What its branch started from.
    pub base_ref: Option<String>,
    /// starting, working, waiting, ...
    pub status: String,
    /// What it needs from the user while waiting.
    pub attention: Option<String>,
    /// Marked done.
    pub done: bool,
    /// The agent's own id for the conversation.
    pub agent_session_id: Option<String>,
    /// Its process, while it runs.
    pub pid: Option<i64>,
    /// How its process ended.
    pub exit_code: Option<i64>,
    /// What it was first asked.
    pub prompt: Option<String>,
    /// The session it came from (a review's author, a sub-agent's parent).
    pub parent_id: Option<String>,
    /// When it was made (ms since the epoch).
    pub created_at: i64,
    /// When it last changed.
    pub updated_at: i64,
    /// When its agent last did something.
    pub last_activity_at: Option<i64>,
    /// How many clients are attached to its terminal: none in the store.
    pub attached: u32,
    /// Its terminal's size.
    pub cols: i64,
    /// Its terminal's size.
    pub rows: i64,
    /// Everything else, as a JSON object.
    pub meta: Value,
}

impl SessionInfo {
    pub(crate) fn from_row(r: &Row<'_>) -> rusqlite::Result<SessionInfo> {
        Ok(SessionInfo {
            id: r.get("id")?,
            title: r.get("title")?,
            kind: r.get("kind")?,
            agent: r.get("agent")?,
            account_id: r.get("account_id")?,
            repo_path: r.get("repo_path")?,
            worktree_path: r.get("worktree_path")?,
            branch: r.get("branch")?,
            base_ref: r.get("base_ref")?,
            status: r.get("status")?,
            attention: r.get("attention")?,
            done: r.get::<_, i64>("done")? == 1,
            agent_session_id: r.get("agent_session_id")?,
            pid: r.get("pid")?,
            exit_code: r.get("exit_code")?,
            prompt: r.get("prompt")?,
            parent_id: r.get("parent_id")?,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
            last_activity_at: r.get("last_activity_at")?,
            attached: 0,
            cols: r.get("cols")?,
            rows: r.get("rows")?,
            meta: json_object(&r.get::<_, String>("meta")?),
        })
    }
}

/// An account (`AccountInfo` in types.ts).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    /// `<provider>:<label>`.
    pub id: String,
    /// The agent it's for.
    pub provider: String,
    /// Its name.
    pub label: String,
    /// Its profile folder; none for the user's normal login.
    pub profile_dir: Option<String>,
    /// When it was added.
    pub created_at: i64,
    /// New sessions of its provider get it.
    pub is_default: bool,
    /// The gateway it goes through, if any.
    pub gateway: Option<String>,
}

impl AccountInfo {
    pub(crate) fn from_row(r: &Row<'_>) -> rusqlite::Result<AccountInfo> {
        Ok(AccountInfo {
            id: r.get("id")?,
            provider: r.get("provider")?,
            label: r.get("label")?,
            profile_dir: r.get("profile_dir")?,
            created_at: r.get("created_at")?,
            is_default: r.get::<_, i64>("is_default")? == 1,
            gateway: r.get("gateway")?,
        })
    }
}

/// A saved project (`ProjectInfo` in types.ts).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    /// Its id.
    pub id: String,
    /// What it's called.
    pub name: String,
    /// Its folder.
    pub path: String,
    /// When it was saved.
    pub created_at: i64,
    /// When its dashboard was last opened.
    pub opened_at: Option<i64>,
}

impl ProjectInfo {
    pub(crate) fn from_row(r: &Row<'_>) -> rusqlite::Result<ProjectInfo> {
        Ok(ProjectInfo {
            id: r.get("id")?,
            name: r.get("name")?,
            path: r.get("path")?,
            created_at: r.get("created_at")?,
            opened_at: r.get("opened_at")?,
        })
    }
}

/// A JSON object column: `{}` when it's empty or not an object.
fn json_object(text: &str) -> Value {
    match serde_json::from_str::<Value>(text) {
        Ok(v @ Value::Object(_)) => v,
        _ => Value::Object(Map::new()),
    }
}
