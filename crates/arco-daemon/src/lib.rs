//! The arco daemon, moving here from `packages/core/src/daemon.ts` area by area. Clients reach it over the
//! protocol in `spec/protocol.md`, and the TypeScript end-to-end tests are its specification
//! (`ARCO_DAEMON_COMMAND` runs them against it).
//!
//! So far it answers the requests that need no terminals: `hello`, `daemon.info`, `daemon.stop`, `subscribe`,
//! `session.list` and `session.get`, from the store the TypeScript daemon shares.
//!
//!   config      where it keeps its state and listens
//!   server      the socket or named pipe, and its connections
//!   handlers    one function per request

mod config;
mod handlers;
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

/// arco's version: the crates are kept at it.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The daemon couldn't start or stopped on an error.
#[derive(Debug, thiserror::Error)]
pub enum DaemonError {
    /// The store couldn't be opened.
    #[error("{0}")]
    Store(#[from] StoreError),
    /// The endpoint couldn't be listened on, or a file couldn't be written.
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

/// A connected client.
struct Conn {
    /// Frames to write to it, in order.
    out: mpsc::UnboundedSender<Vec<u8>>,
    /// It gets events.
    subscribed: bool,
    /// What it said it is in `hello`.
    client: String,
}

/// The daemon's state, shared by its connections.
pub struct Daemon {
    config: Config,
    started_at: u64,
    store: Mutex<Store>,
    conns: Mutex<HashMap<u64, Conn>>,
    next_conn: AtomicU64,
    /// Set when `daemon.stop` asks it to; `restart` says a new daemon follows.
    stop: Mutex<Option<bool>>,
    stopping: Notify,
}

impl Daemon {
    /// Opens the store; nothing listens yet.
    pub fn open(config: Config) -> Result<Daemon, DaemonError> {
        let store = Store::open(&config.db())?;
        Ok(Daemon {
            config,
            started_at: now_ms(),
            store: Mutex::new(store),
            conns: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            stop: Mutex::new(None),
            stopping: Notify::new(),
        })
    }

    fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn conns(&self) -> MutexGuard<'_, HashMap<u64, Conn>> {
        self.conns.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn add_conn(&self, out: mpsc::UnboundedSender<Vec<u8>>) -> u64 {
        let id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        self.conns().insert(id, Conn { out, subscribed: false, client: "unknown".into() });
        id
    }

    fn drop_conn(&self, id: u64) {
        self.conns().remove(&id);
    }

    /// Sends a message to one connection; one that has gone is skipped.
    fn send(&self, conn: u64, msg: &Message) {
        let Ok(frame) = encode_json(msg) else { return };
        if let Some(c) = self.conns().get(&conn) {
            // A closed connection is dropped by its own task.
            let _sent = c.out.send(frame);
        }
    }

    /// Sends an event to every connection that subscribed (`all`: to every connection).
    fn broadcast(&self, event: &str, data: Value, all: bool) {
        let Ok(frame) = encode_json(&Message::Event { event: event.into(), data }) else { return };
        for c in self.conns().values().filter(|c| all || c.subscribed) {
            let _sent = c.out.send(frame.clone());
        }
    }

    /// Asks the daemon to stop, once its answer to the request has gone out.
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

/// Runs the daemon until a client stops it or the process is interrupted.
pub async fn run(config: Config) -> Result<(), DaemonError> {
    let daemon = std::sync::Arc::new(Daemon::open(config)?);
    std::fs::create_dir_all(&daemon.config.home)?;
    server::serve(daemon).await
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}
