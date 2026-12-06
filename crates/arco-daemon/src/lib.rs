//! the arco daemon, moving here from `packages/core/src/daemon.ts` area by area. clients reach it over the
//! protocol in `spec/protocol.md`, and the TypeScript end-to-end tests are its specification
//! (`ARCO_DAEMON_COMMAND` runs them against it).
//!
//! so far it answers the requests in `METHODS`: the daemon's own, projects and accounts from the store the
//! TypeScript daemon shares, and shell sessions in their terminals.
//!
//!   config        where it keeps its state and listens
//!   server        the socket or named pipe, and its connections
//!   handlers      one function per request, by area
//!   coordination  the logic sessions and projects share, with no daemon state
//!   projects      projects as shown: their repositories, found and cached
//!   accounts      accounts as the daemon keeps them
//!   sessions      its sessions: their terminals, the clients attached, their status and their end
//!   git           the git questions sessions ask

mod accounts;
mod config;
mod coordination;
mod git;
mod handlers;
mod js;
mod projects;
mod server;
mod sessions;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use arco_protocol::{Message, encode_data, encode_json};
use arco_store::{Store, StoreError};
use arco_terminal::{PtyEvent, TerminalColors};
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
    /// arco's sessions and the clients attached to them.
    sessions: Mutex<sessions::Sessions>,
    /// what sessions' processes do, from their threads to the daemon's.
    pty_events: mpsc::UnboundedSender<(String, PtyEvent)>,
    pty_received: Mutex<Option<mpsc::UnboundedReceiver<(String, PtyEvent)>>>,
    /// the user's terminal colours, as clients reported them.
    colors: Mutex<Option<TerminalColors>>,
    /// Microsoft's ConPTY, when it was found (Windows).
    conpty: Option<std::path::PathBuf>,
}

impl Daemon {
    /// opens the store; nothing listens yet.
    pub fn open(config: Config) -> Result<Daemon, DaemonError> {
        let store = Store::open(&config.db())?;
        accounts::ensure_default_accounts(&store)?;
        let conpty = if cfg!(windows) { config.conpty_dir() } else { None };
        #[cfg(windows)]
        if let Some(dir) = &conpty {
            // sessions' terminals load conpty.dll by name: from this folder, with its OpenConsole.exe beside it.
            arco_os::prefer_dll_directory(dir);
        }
        let colors = load_colors(&config.colors_file());
        let (pty_events, pty_received) = mpsc::unbounded_channel();
        let daemon = Daemon {
            config,
            started_at: now_ms(),
            store: Mutex::new(store),
            conns: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            stop: Mutex::new(None),
            stopping: Notify::new(),
            repo_scans: Mutex::new(HashMap::new()),
            sessions: Mutex::new(sessions::Sessions::default()),
            pty_events,
            pty_received: Mutex::new(Some(pty_received)),
            colors: Mutex::new(colors),
            conpty,
        };
        let restored = sessions::restore(&daemon);
        *daemon.sessions() = restored;
        Ok(daemon)
    }

    fn sessions(&self) -> MutexGuard<'_, sessions::Sessions> {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn colors(&self) -> MutexGuard<'_, Option<TerminalColors>> {
        self.colors.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// sends terminal bytes on a channel to one connection; one that has gone is skipped.
    fn send_data(&self, conn: u64, channel: u32, data: &[u8]) {
        let Ok(frame) = encode_data(channel, data) else { return };
        if let Some(c) = self.conns().get(&conn) {
            let _sent = c.out.send(frame);
        }
    }

    /// which terminals sessions run on: Microsoft's ConPTY, Windows' own console, or a POSIX pseudo-terminal.
    fn pty_backend(&self) -> &'static str {
        if !cfg!(windows) {
            "posix"
        } else if self.conpty.is_some() {
            "conpty"
        } else {
            "windows-console"
        }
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
        let (sessions, live) = {
            let s = self.sessions();
            (s.runtimes.len(), sessions::live(&s))
        };
        json!({
            "version": VERSION,
            "pid": std::process::id(),
            "startedAt": self.started_at,
            "socket": self.config.socket,
            "home": self.config.home.to_string_lossy(),
            "sessions": sessions,
            "live": live,
            "clients": self.conns().len(),
            "pty": self.pty_backend(),
            "colorsKnown": self.colors().is_some(),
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

/// the colours a client reported before, if any (`loadColors`).
fn load_colors(file: &std::path::Path) -> Option<TerminalColors> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    let palette: Option<Vec<Option<&str>>> =
        v.get("palette").and_then(Value::as_array).map(|a| a.iter().map(Value::as_str).collect());
    let text = |key: &str| v.get(key).and_then(Value::as_str);
    TerminalColors::parse(palette.as_deref(), text("foreground"), text("background"))
}

/// colours as `colors.json` and `colors.set` write them.
fn colors_json(c: &TerminalColors) -> Value {
    json!({ "palette": c.palette, "foreground": c.foreground, "background": c.background })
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
