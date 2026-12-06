//! the arco daemon, moving here from `packages/core/src/daemon.ts` area by area. clients reach it over the
//! protocol in `spec/protocol.md`, and the TypeScript end-to-end tests are its specification
//! (`ARCO_DAEMON_COMMAND` runs them against it).
//!
//! so far it answers the requests that need no terminals or agents (`METHODS`), from the store the TypeScript
//! daemon shares.
//!
//!   config        where it keeps its state and listens
//!   server        the socket or named pipe, and its connections
//!   handlers      one function per request, by area
//!   coordination  the logic sessions and projects share, with no daemon state
//!   projects      projects as shown: their repositories, found and cached
//!   accounts      accounts as the daemon keeps them

mod accounts;
mod config;
mod coordination;
mod handlers;
mod js;
mod projects;
mod server;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use arco_protocol::{Message, encode_json};
use arco_store::{Store, StoreError};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};

pub use config::Config;
pub use handlers::METHODS;

/// arco's version: the crates are kept at it.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// the daemon couldn't start or stopped on an error.
#[derive(Debug, thiserror::Error)]
pub enum DaemonError {
    /// the store couldn't be opened.
    #[error("{0}")]
    Store(#[from] StoreError),
    /// the endpoint couldn't be listened on, or a file couldn't be written.
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

/// a connected client.
struct Conn {
    /// frames to write to it, in order.
    out: mpsc::UnboundedSender<Vec<u8>>,
    /// it gets events.
    subscribed: bool,
    /// what it said it is in `hello`.
    client: String,
}

/// the daemon's state, shared by its connections.
pub struct Daemon {
    config: Config,
    started_at: i64,
    store: Mutex<Store>,
    conns: Mutex<HashMap<u64, Conn>>,
    next_conn: AtomicU64,
    /// set when `daemon.stop` asks it to; `restart` says a new daemon follows.
    stop: Mutex<Option<bool>>,
    stopping: Notify,
    /// each project folder's repositories, by the folder.
    repo_scans: Mutex<HashMap<String, projects::RepoScan>>,
}

impl Daemon {
    /// opens the store; nothing listens yet.
    pub fn open(config: Config) -> Result<Daemon, DaemonError> {
        let store = Store::open(&config.db())?;
        accounts::ensure_default_accounts(&store)?;
        Ok(Daemon {
            config,
            started_at: now_ms(),
            store: Mutex::new(store),
            conns: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            stop: Mutex::new(None),
            stopping: Notify::new(),
            repo_scans: Mutex::new(HashMap::new()),
        })
    }

    fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn conns(&self) -> MutexGuard<'_, HashMap<u64, Conn>> {
        self.conns.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn repo_scans(&self) -> MutexGuard<'_, HashMap<String, projects::RepoScan>> {
        self.repo_scans.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn add_conn(&self, out: mpsc::UnboundedSender<Vec<u8>>) -> u64 {
        let id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        self.conns().insert(id, Conn { out, subscribed: false, client: "unknown".into() });
        id
    }

    fn drop_conn(&self, id: u64) {
        self.conns().remove(&id);
    }

    /// sends a message to one connection; one that has gone is skipped.
    fn send(&self, conn: u64, msg: &Message) {
        let Ok(frame) = encode_json(msg) else { return };
        if let Some(c) = self.conns().get(&conn) {
            // a closed connection is dropped by its own task.
            let _sent = c.out.send(frame);
        }
    }

    /// sends an event to every connection that subscribed (`all`: to every connection).
    fn broadcast(&self, event: &str, data: Value, all: bool) {
        let Ok(frame) = encode_json(&Message::Event { event: event.into(), data }) else { return };
        for c in self.conns().values().filter(|c| all || c.subscribed) {
            let _sent = c.out.send(frame.clone());
        }
    }

    /// asks the daemon to stop, once its answer to the request has gone out.
    fn request_stop(&self, restart: bool) {
        *self.stop.lock().unwrap_or_else(PoisonError::into_inner) = Some(restart);
        self.stopping.notify_one();
    }

    fn info(&self) -> Value {
        let sessions = self.store().list_sessions().map_or(0, |l| l.len());
        json!({
            "version": VERSION,
            "pid": std::process::id(),
            "startedAt": self.started_at,
            "socket": self.config.socket,
            "home": self.config.home.to_string_lossy(),
            "sessions": sessions,
            "live": 0,
            "clients": self.conns().len(),
            "pty": "none",
            "colorsKnown": false,
            "awake": { "held": false, "how": null, "error": null },
        })
    }
}

/// runs the daemon until a client stops it or the process is interrupted.
pub async fn run(config: Config) -> Result<(), DaemonError> {
    let daemon = std::sync::Arc::new(Daemon::open(config)?);
    std::fs::create_dir_all(&daemon.config.home)?;
    server::serve(daemon).await
}

/// milliseconds since the epoch, as the store keeps times.
fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// a new six-character id from 0-9 and a-z, as `shortId` makes them.
fn short_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    // a fresh random key for each call, from the operating system's randomness.
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u128(SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos()));
    let mut n = hasher.finish();
    (0..6)
        .map(|_| {
            let digit = u32::try_from(n % 36).unwrap_or(0);
            n /= 36;
            char::from_digit(digit, 36).unwrap_or('0')
        })
        .collect()
}
