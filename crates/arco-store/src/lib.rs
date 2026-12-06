//! the daemon's SQLite store (`<ARCO_HOME>/arco.db`), as `spec/store.md` describes it: the schema is the shared
//! migrations in `spec/store/`, so this store and the TypeScript daemon's open the same file.

mod backup;
mod rows;

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension};

pub use rows::{AccountInfo, ProjectInfo, SessionInfo};

/// the schema, one migration per file, in order: the same files the TypeScript daemon applies.
pub const MIGRATIONS: [&str; 3] = [
    include_str!("../../../spec/store/001-sessions-accounts-events.sql"),
    include_str!("../../../spec/store/002-projects.sql"),
    include_str!("../../../spec/store/003-account-gateways.sql"),
];

/// a store that can't be opened or read.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// the file was last used by an arco that knows more migrations than this one.
    #[error(
        "{file} was last used by a newer arco (database version {version}; this arco knows {known}). Update arco, or go back to a copy saved before that arco changed it ({backups})."
    )]
    Newer {
        /// the store's file.
        file: String,
        /// its version.
        version: i64,
        /// the newest version this arco knows.
        known: usize,
        /// where the copies made before migrations are.
        backups: String,
    },
    /// SQLite failed.
    #[error("{0}")]
    Sqlite(#[from] rusqlite::Error),
    /// the file or its folder couldn't be made.
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

impl StoreError {
    /// the protocol's error reason for it.
    pub fn reason(&self) -> &'static str {
        match self {
            StoreError::Newer { .. } => "database_newer",
            StoreError::Sqlite(_) | StoreError::Io(_) => "internal_error",
        }
    }
}

/// the open store.
pub struct Store {
    db: Connection,
    file: PathBuf,
}

impl Store {
    /// opens (or makes) the store at `file` and brings it to the newest migration, copying it first if it holds
    /// data from an older one.
    pub fn open(file: &Path) -> Result<Store, StoreError> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let db = Connection::open(file)?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.busy_timeout(Duration::from_millis(3000))?;
        db.pragma_update(None, "foreign_keys", "ON")?;
        let mut store = Store { db, file: file.to_path_buf() };
        store.migrate()?;
        Ok(store)
    }

    /// the store's version: how many migrations it has had.
    pub fn version(&self) -> Result<i64, StoreError> {
        Ok(self.db.query_row("PRAGMA user_version", [], |r| r.get(0))?)
    }

    fn migrate(&mut self) -> Result<(), StoreError> {
        let version = self.version()?;
        let known = MIGRATIONS.len();
        let backups = self.file.parent().unwrap_or(Path::new(".")).join("backups");
        if usize::try_from(version).map_or(true, |v| v > known) {
            return Err(StoreError::Newer {
                file: self.file.display().to_string(),
                version,
                known,
                backups: backups.display().to_string(),
            });
        }
        let from = usize::try_from(version).unwrap_or(0);
        if from > 0 && from < known {
            backup::copy_before_migrating(&self.db, &self.file, &backups, from)?;
        }
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(from) {
            let tx = self.db.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", i64::try_from(i + 1).unwrap_or(i64::MAX))?;
            tx.commit()?;
        }
        Ok(())
    }

    /// every session, newest first.
    pub fn list_sessions(&self) -> Result<Vec<SessionInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM sessions ORDER BY created_at DESC")?;
        let rows = q.query_map([], SessionInfo::from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// one session, by its id.
    pub fn get_session(&self, id: &str) -> Result<Option<SessionInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM sessions WHERE id = ?1")?;
        Ok(q.query_row([id], SessionInfo::from_row).optional()?)
    }

    /// saves a new session.
    pub fn insert_session(&self, s: &SessionInfo) -> Result<(), StoreError> {
        self.db.execute(
            "INSERT INTO sessions (id, title, kind, agent, account_id, repo_path, worktree_path, branch, base_ref,
               status, attention, done, agent_session_id, pid, exit_code, prompt, parent_id, created_at, updated_at,
               last_activity_at, cols, rows, meta)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21,
               ?22, ?23)",
            rusqlite::params![
                s.id,
                s.title,
                s.kind,
                s.agent,
                s.account_id,
                s.repo_path,
                s.worktree_path,
                s.branch,
                s.base_ref,
                s.status,
                s.attention,
                i64::from(s.done),
                s.agent_session_id,
                s.pid,
                s.exit_code,
                s.prompt,
                s.parent_id,
                s.created_at,
                s.updated_at,
                s.last_activity_at,
                s.cols,
                s.rows,
                s.meta.to_string()
            ],
        )?;
        Ok(())
    }

    /// writes a session as it is now (every column but its id and when it was made).
    pub fn save_session(&self, s: &SessionInfo) -> Result<(), StoreError> {
        self.db.execute(
            "UPDATE sessions SET title = ?2, kind = ?3, agent = ?4, account_id = ?5, repo_path = ?6, worktree_path = ?7,
               branch = ?8, base_ref = ?9, status = ?10, attention = ?11, done = ?12, agent_session_id = ?13,
               pid = ?14, exit_code = ?15, prompt = ?16, parent_id = ?17, updated_at = ?18,
               last_activity_at = ?19, cols = ?20, rows = ?21, meta = ?22
             WHERE id = ?1",
            rusqlite::params![
                s.id,
                s.title,
                s.kind,
                s.agent,
                s.account_id,
                s.repo_path,
                s.worktree_path,
                s.branch,
                s.base_ref,
                s.status,
                s.attention,
                i64::from(s.done),
                s.agent_session_id,
                s.pid,
                s.exit_code,
                s.prompt,
                s.parent_id,
                s.updated_at,
                s.last_activity_at,
                s.cols,
                s.rows,
                s.meta.to_string()
            ],
        )?;
        Ok(())
    }

    /// notes something that happened to a session.
    pub fn add_event(&self, session_id: &str, kind: &str, data: &serde_json::Value, at: i64) -> Result<(), StoreError> {
        self.db.execute(
            "INSERT INTO events (session_id, ts, type, data) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![session_id, at, kind, data.to_string()],
        )?;
        Ok(())
    }

    /// every account, by provider, oldest first.
    pub fn list_accounts(&self) -> Result<Vec<AccountInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM accounts ORDER BY provider, created_at")?;
        let rows = q.query_map([], AccountInfo::from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// saves an account.
    pub fn insert_account(&self, a: &AccountInfo) -> Result<(), StoreError> {
        self.db.execute(
            "INSERT INTO accounts (id, provider, label, profile_dir, is_default, created_at, gateway) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![a.id, a.provider, a.label, a.profile_dir, i64::from(a.is_default), a.created_at, a.gateway],
        )?;
        Ok(())
    }

    /// every saved project, oldest first.
    pub fn list_projects(&self) -> Result<Vec<ProjectInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM projects ORDER BY created_at")?;
        let rows = q.query_map([], ProjectInfo::from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// saves a project.
    pub fn insert_project(&self, p: &ProjectInfo) -> Result<(), StoreError> {
        self.db.execute(
            "INSERT INTO projects (id, name, path, created_at, opened_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![p.id, p.name, p.path, p.created_at, p.opened_at],
        )?;
        Ok(())
    }

    /// changes a project's name, or when it was last opened, or both.
    pub fn update_project(&self, id: &str, name: Option<&str>, opened_at: Option<i64>) -> Result<(), StoreError> {
        if let Some(name) = name {
            self.db.execute("UPDATE projects SET name = ?1 WHERE id = ?2", rusqlite::params![name, id])?;
        }
        if let Some(at) = opened_at {
            self.db.execute("UPDATE projects SET opened_at = ?1 WHERE id = ?2", rusqlite::params![at, id])?;
        }
        Ok(())
    }

    /// forgets a project (its folder is untouched).
    pub fn delete_project(&self, id: &str) -> Result<(), StoreError> {
        self.db.execute("DELETE FROM projects WHERE id = ?1", [id])?;
        Ok(())
    }
}
