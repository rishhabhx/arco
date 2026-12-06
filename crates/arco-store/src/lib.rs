//! The daemon's SQLite store (`<ARCO_HOME>/arco.db`), as `spec/store.md` describes it: the schema is the shared
//! migrations in `spec/store/`, so this store and the TypeScript daemon's open the same file.

mod backup;
mod rows;

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension};

pub use rows::{AccountInfo, ProjectInfo, SessionInfo};

/// The schema, one migration per file, in order: the same files the TypeScript daemon applies.
pub const MIGRATIONS: [&str; 3] = [
    include_str!("../../../spec/store/001-sessions-accounts-events.sql"),
    include_str!("../../../spec/store/002-projects.sql"),
    include_str!("../../../spec/store/003-account-gateways.sql"),
];

/// A store that can't be opened or read.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// The file was last used by an arco that knows more migrations than this one.
    #[error(
        "{file} was last used by a newer arco (database version {version}; this arco knows {known}). Update arco, or go back to a copy saved before that arco changed it ({backups})."
    )]
    Newer {
        /// The store's file.
        file: String,
        /// Its version.
        version: i64,
        /// The newest version this arco knows.
        known: usize,
        /// Where the copies made before migrations are.
        backups: String,
    },
    /// SQLite failed.
    #[error("{0}")]
    Sqlite(#[from] rusqlite::Error),
    /// The file or its folder couldn't be made.
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

impl StoreError {
    /// The protocol's error reason for it.
    pub fn reason(&self) -> &'static str {
        match self {
            StoreError::Newer { .. } => "database_newer",
            StoreError::Sqlite(_) | StoreError::Io(_) => "internal_error",
        }
    }
}

/// The open store.
pub struct Store {
    db: Connection,
    file: PathBuf,
}

impl Store {
    /// Opens (or makes) the store at `file` and brings it to the newest migration, copying it first if it holds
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

    /// The store's version: how many migrations it has had.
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

    /// Every session, newest first.
    pub fn list_sessions(&self) -> Result<Vec<SessionInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM sessions ORDER BY created_at DESC")?;
        let rows = q.query_map([], SessionInfo::from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// One session, by its id.
    pub fn get_session(&self, id: &str) -> Result<Option<SessionInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM sessions WHERE id = ?1")?;
        Ok(q.query_row([id], SessionInfo::from_row).optional()?)
    }

    /// Every account, by provider, oldest first.
    pub fn list_accounts(&self) -> Result<Vec<AccountInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM accounts ORDER BY provider, created_at")?;
        let rows = q.query_map([], AccountInfo::from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Every saved project, oldest first.
    pub fn list_projects(&self) -> Result<Vec<ProjectInfo>, StoreError> {
        let mut q = self.db.prepare("SELECT * FROM projects ORDER BY created_at")?;
        let rows = q.query_map([], ProjectInfo::from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}
