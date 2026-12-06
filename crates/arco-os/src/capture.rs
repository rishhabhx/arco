//! running a command for its output, with a time limit (`packages/core/src/platform/capture.ts`).
//!
//! on Windows an npm shim (cmd.exe) runs the real program as its own child. killing the shim at the limit leaves
//! that child holding the output open, and a read that waits for the end of the output waits as long as the
//! child lives. so at the limit the whole process tree is ended, and once the command has exited its output is
//! waited on only briefly: what's still open belongs to a process it left behind.

use std::io;
use std::path::Path;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Child;
use tokio::sync::Notify;

/// what a command printed, and how it ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Captured {
    /// its exit code; on Unix, one ended by a signal gets 128 plus the signal's number, as a shell reports it.
    pub code: i32,
    /// its stdout, as UTF-8 (invalid bytes replaced).
    pub out: String,
    /// its stderr, likewise.
    pub err: String,
    /// it was ended at the time limit.
    pub timed_out: bool,
}

/// how long output may stay open after the command exits.
const AFTER_EXIT: Duration = Duration::from_millis(2000);

/// runs `argv` (already resolved) with stdin closed and exactly the environment `env`; fails only if it can't
/// be started.
pub async fn capture(
    argv: &[String],
    cwd: Option<&Path>,
    env: &[(String, String)],
    limit: Duration,
) -> io::Result<Captured> {
    let Some(mut cmd) = crate::command(argv, cwd, env) else {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "no command to run"));
    };
    let mut child = cmd.spawn()?;
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let exited = Notify::new();
    let mut timed_out = false;

    let waiting = async {
        let status = match tokio::time::timeout(limit, child.wait()).await {
            Ok(status) => status,
            Err(_) => {
                timed_out = true;
                end_tree(&mut child, env).await;
                child.wait().await
            }
        };
        exited.notify_one();
        status
    };
    let reading = async {
        let both = async { tokio::join!(drain(stdout, &mut out), drain(stderr, &mut err)) };
        tokio::select! {
            _ = both => {}
            () = async {
                exited.notified().await;
                tokio::time::sleep(AFTER_EXIT).await;
            } => {}
        }
    };
    let (status, ()) = tokio::join!(waiting, reading);
    Ok(Captured {
        code: exit_code(&status?),
        out: String::from_utf8_lossy(&out).into_owned(),
        err: String::from_utf8_lossy(&err).into_owned(),
        timed_out,
    })
}

/// reads a stream to its end, into `into`; a read error ends it.
async fn drain(stream: Option<impl AsyncRead + Unpin>, into: &mut Vec<u8>) {
    if let Some(mut s) = stream {
        let mut chunk = [0u8; 8192];
        while let Ok(n @ 1..) = s.read(&mut chunk).await {
            into.extend_from_slice(&chunk[..n]);
        }
    }
}

/// ends a process and, on Windows, every process it started (`taskkill /T`, run with the command's environment).
async fn end_tree(child: &mut Child, env: &[(String, String)]) {
    // elsewhere the process alone is asked to end, as the TypeScript daemon does it.
    #[cfg(not(windows))]
    let _only_on_windows = env;
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let argv = ["taskkill", "/pid", &pid.to_string(), "/T", "/F"].map(String::from);
        if let Some(mut kill) = crate::command(&argv, None, env)
            && let Ok(mut k) = kill.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn()
        {
            let _waited = tokio::time::timeout(Duration::from_secs(3), k.wait()).await;
        }
    }
    terminate(child);
}

/// asks the process to end: SIGTERM on Unix, as Bun's `kill()` sends; on Windows it is ended outright.
fn terminate(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(|p| rustix::process::Pid::from_raw(p.cast_signed())) {
        let _sent = rustix::process::kill_process(pid, rustix::process::Signal::TERM);
        return;
    }
    let _sent = child.start_kill();
}

fn exit_code(status: &std::process::ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    status.code().unwrap_or(-1)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "a test stops at the first surprise")]

    use std::time::Instant;

    use super::*;

    /// this process's environment: what the daemon would pass on.
    fn env() -> Vec<(String, String)> {
        std::env::vars().collect()
    }

    fn argv(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| (*s).to_string()).collect()
    }

    #[tokio::test]
    async fn output_and_exit_code_are_captured() {
        let r = capture(&argv(&["git", "--version"]), None, &env(), Duration::from_secs(20)).await.unwrap();
        assert_eq!((r.code, r.timed_out), (0, false));
        assert!(r.out.starts_with("git version"), "{r:?}");
        let r = capture(&argv(&["git", "no-such-command"]), None, &env(), Duration::from_secs(20)).await.unwrap();
        assert_ne!(r.code, 0);
        assert!(!r.err.is_empty());
    }

    #[tokio::test]
    async fn a_command_that_can_t_start_fails() {
        let e = capture(&argv(&["no-such-program-arco"]), None, &env(), Duration::from_secs(5)).await;
        assert!(e.is_err());
    }

    /// a command whose child outlives it, or that runs past the limit, ends at the limit with its tree.
    #[tokio::test]
    async fn the_limit_ends_the_whole_tree() {
        let cmd: &[&str] = if cfg!(windows) {
            // cmd.exe runs ping as its own child, as an npm shim runs node.
            &["cmd.exe", "/d", "/c", "ping -n 30 127.0.0.1 > nul"]
        } else {
            &["sh", "-c", "sleep 30; echo late"]
        };
        let t0 = Instant::now();
        let r = capture(&argv(cmd), None, &env(), Duration::from_millis(800)).await.unwrap();
        assert!(r.timed_out);
        assert_ne!(r.code, 0);
        assert!(t0.elapsed() < Duration::from_secs(8), "took {:?}", t0.elapsed());
        assert!(!r.out.contains("late"));
    }
}
