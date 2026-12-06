//! where the daemon keeps its state and listens, read from the environment once, at startup
//! (spec/environment.md).

use std::path::{Path, PathBuf};

/// what the daemon needs to know about where it runs.
#[derive(Debug, Clone)]
pub struct Config {
    /// `ARCO_HOME`: the store, sessions, logs.
    pub home: PathBuf,
    /// the endpoint clients connect to: `ARCO_SOCKET`, else the pipe or socket for `home`.
    pub socket: String,
}

impl Config {
    /// from the environment, as the TypeScript daemon reads it.
    #[expect(clippy::disallowed_methods, reason = "the environment is read here, once, at startup")]
    pub fn from_env() -> Config {
        let set = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
        let home = set("ARCO_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::home_dir().unwrap_or_default().join(".arco"));
        let user = set("USERNAME").or_else(|| set("USER")).unwrap_or_else(|| "user".into());
        let socket = set("ARCO_SOCKET").unwrap_or_else(|| default_socket(&home, &user));
        Config { home, socket }
    }

    /// the store's file.
    pub fn db(&self) -> PathBuf {
        self.home.join("arco.db")
    }

    /// where the daemon writes its process id.
    pub fn pid_file(&self) -> PathBuf {
        self.home.join("arcod.pid")
    }
}

/// a named pipe on Windows, a Unix socket in the home elsewhere (spec/protocol.md, Transport).
fn default_socket(home: &Path, user: &str) -> String {
    if cfg!(windows) {
        arco_protocol::pipe_name(user, &home.to_string_lossy())
    } else {
        home.join("arcod.sock").to_string_lossy().into_owned()
    }
}
