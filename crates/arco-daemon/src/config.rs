//! where the daemon keeps its state and listens, and the environment it passes on, read from the environment
//! once, at startup (spec/environment.md).

use std::path::{Path, PathBuf};

/// the version of Microsoft's ConPTY arco uses (`CONPTY_VERSION` in packages/core/src/terminal/conpty.ts).
pub const CONPTY_VERSION: &str = "1.25.261109001";

/// what the daemon needs to know about where it runs.
#[derive(Debug, Clone)]
pub struct Config {
    /// `ARCO_HOME`: the store, sessions, logs.
    pub home: PathBuf,
    /// the endpoint clients connect to: `ARCO_SOCKET`, else the pipe or socket for `home`.
    pub socket: String,
    /// the environment the daemon was started with, without what ties it to the session that launched it: what
    /// its processes get.
    pub env: Vec<(String, String)>,
    /// the folder of the daemon's executable.
    pub exe_dir: Option<PathBuf>,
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
        let env = arco_os::clean_inherited_env(std::env::vars());
        let exe_dir = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf));
        Config { home, socket, env, exe_dir }
    }

    /// the store's file.
    pub fn db(&self) -> PathBuf {
        self.home.join("arco.db")
    }

    /// where the daemon writes its process id.
    pub fn pid_file(&self) -> PathBuf {
        self.home.join("arcod.pid")
    }

    /// a session's folder: its output log and the files its agent is given.
    pub fn session_dir(&self, id: &str) -> PathBuf {
        self.home.join("sessions").join(id)
    }

    /// the user's terminal colours, as clients reported them.
    pub fn colors_file(&self) -> PathBuf {
        self.home.join("colors.json")
    }

    /// a variable of the environment the daemon passes on.
    pub fn var(&self, name: &str) -> Option<&str> {
        self.env.iter().rev().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    /// the folder with Microsoft's ConPTY (conpty.dll and OpenConsole.exe) for this machine, as the TypeScript
    /// daemon finds it: beside the executable, where an arco executable unpacked its own copy, or the
    /// repository's `vendor/conpty` when running from a build of it.
    pub fn conpty_dir(&self) -> Option<PathBuf> {
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            _ => return None,
        };
        let has = |dir: &Path| ["conpty.dll", "OpenConsole.exe"].iter().all(|f| dir.join(f).is_file());
        let mut places: Vec<PathBuf> = Vec::new();
        if let Some(exe) = &self.exe_dir {
            places.push(exe.clone());
            // target/<profile>/arcod: the repository is two folders up.
            places.push(exe.join("..").join("..").join("vendor").join("conpty").join(CONPTY_VERSION).join(arch));
        }
        places.push(self.home.join("conpty").join(CONPTY_VERSION).join(arch));
        places.into_iter().find(|p| has(p))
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
