//! arcod: the arco daemon. clients start it themselves when nothing answers (`ARCO_DAEMON_COMMAND` points them
//! here); its log goes to stderr, which they send to `<ARCO_HOME>/logs/daemon.log`.
//!
//! `arcod --methods` prints the requests it answers, as JSON, and exits (`scripts/parity.ts` reads it).

use std::process::ExitCode;

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("--methods") {
        #[expect(clippy::print_stdout, reason = "the list is the command's output")]
        {
            println!("{}", serde_json::json!(arco_daemon::METHODS));
        }
        return ExitCode::SUCCESS;
    }
    tracing_subscriber::fmt().with_writer(std::io::stderr).with_ansi(false).with_target(false).init();
    let config = arco_daemon::Config::from_env();
    // one thread: the daemon waits on clients and files, and keeps its footprint small.
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            tracing::error!("arcod could not start: {e}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(arco_daemon::run(config)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            tracing::error!("arcod stopped: {e}");
            ExitCode::FAILURE
        }
    }
}
