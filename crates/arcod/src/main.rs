//! arcod: the arco daemon. clients start it themselves when nothing answers (`ARCO_DAEMON_COMMAND` points them
//! here); its log goes to stderr, which they send to `<ARCO_HOME>/logs/daemon.log`.

use std::process::ExitCode;

fn main() -> ExitCode {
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
