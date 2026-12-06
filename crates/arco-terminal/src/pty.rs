//! one process in a terminal (`PtyProcess` in packages/core/src/terminal/pty.ts): ConPTY on Windows (the
//! conpty.dll beside the executable when there is one, else Windows' own), a pseudo-terminal elsewhere. what it
//! writes goes to a callback as it arrives and to the session's log; its end comes last, after its output.

use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};

/// a log grows to this size, then starts again (the old one kept as `<log>.1`).
const LOG_CAP: u64 = 8 * 1024 * 1024;

/// how long the log may hold output before writing it.
const LOG_EVERY: Duration = Duration::from_millis(500);

/// how long output may keep arriving once the process has ended: what's still open then belongs to a process it
/// left behind.
const AFTER_EXIT: Duration = Duration::from_millis(1500);

/// once the process has ended, output this long quiet is taken as all of it (Windows' console host keeps the
/// output open until the terminal closes).
const QUIET_AFTER_EXIT: Duration = Duration::from_millis(200);

/// what to run, where, and in what size of terminal.
#[derive(Debug, Clone)]
pub struct PtyOptions {
    /// the program and its arguments, already resolved.
    pub argv: Vec<String>,
    /// where it starts.
    pub cwd: PathBuf,
    /// its whole environment (cleaned by the caller); `TERM` and `COLORTERM` are set here.
    pub env: Vec<(String, String)>,
    /// the terminal's size.
    pub cols: u16,
    /// the terminal's size.
    pub rows: u16,
    /// where its output is kept, if anywhere.
    pub log_file: Option<PathBuf>,
}

/// what a process in a terminal does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtyEvent {
    /// it wrote this.
    Data(Vec<u8>),
    /// it ended, with this code (-1 when there is none); nothing follows.
    Exit(i32),
}

/// a running process in a terminal.
pub struct PtyProcess {
    pid: Option<u32>,
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    /// typing, handed to a thread of its own: a program that doesn't read its input never holds up the caller.
    writer: Arc<Mutex<Option<mpsc::Sender<Vec<u8>>>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    exited: Arc<AtomicBool>,
}

impl PtyProcess {
    /// starts the process; what it does arrives at `on_event`, from other threads, ending with one `Exit`.
    pub fn spawn(opts: PtyOptions, on_event: impl FnMut(PtyEvent) + Send + 'static) -> io::Result<PtyProcess> {
        let pty = native_pty_system()
            .openpty(PtySize { rows: opts.rows.max(1), cols: opts.cols.max(1), pixel_width: 0, pixel_height: 0 })
            .map_err(io::Error::other)?;
        let Some((program, args)) = opts.argv.split_first() else {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "no command to run"));
        };
        let mut cmd = CommandBuilder::new(program);
        cmd.args(args);
        cmd.cwd(&opts.cwd);
        cmd.env_clear();
        for (k, v) in &opts.env {
            cmd.env(k, v);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        let mut child = pty.slave.spawn_command(cmd).map_err(io::Error::other)?;
        // the terminal's other end belongs to the process now.
        drop(pty.slave);
        let pid = child.process_id();
        let reader = pty.master.try_clone_reader().map_err(io::Error::other)?;
        let writer = pty.master.take_writer().map_err(io::Error::other)?;
        let killer = child.clone_killer();
        let master = Arc::new(Mutex::new(Some(pty.master)));
        let (typed, typing) = mpsc::channel::<Vec<u8>>();
        std::thread::Builder::new().name("pty-write".into()).spawn(move || write_input(writer, &typing))?;
        let writer = Arc::new(Mutex::new(Some(typed)));
        let exited = Arc::new(AtomicBool::new(false));

        let on_event = Arc::new(Mutex::new(on_event));
        let (read_done, output_ended) = mpsc::channel::<()>();
        // chunks read so far: how the end of the process tells output that has gone quiet.
        let chunks = Arc::new(AtomicU64::new(0));
        let (events, counted) = (Arc::clone(&on_event), Arc::clone(&chunks));
        let log = opts.log_file.clone();
        std::thread::Builder::new().name("pty-read".into()).spawn(move || {
            read_output(reader, log, |data| {
                lock(&events)(PtyEvent::Data(data));
                counted.fetch_add(1, Ordering::Relaxed);
            });
            let _ended = read_done.send(());
        })?;

        let (closing, closing_writer) = (Arc::clone(&master), Arc::clone(&writer));
        let done = Arc::clone(&exited);
        std::thread::Builder::new().name("pty-wait".into()).spawn(move || {
            let code = match child.wait() {
                Ok(status) if status.signal().is_none() => i32::try_from(status.exit_code()).unwrap_or(-1),
                _ => -1,
            };
            // the last output: until it ends, goes quiet, or AFTER_EXIT passes. then the terminal closes, which
            // ends the output a process it left behind still holds.
            let end = Instant::now() + AFTER_EXIT;
            let (mut seen, mut quiet_since) = (chunks.load(Ordering::Relaxed), Instant::now());
            let mut ended = false;
            while Instant::now() < end && quiet_since.elapsed() < QUIET_AFTER_EXIT {
                if output_ended.recv_timeout(Duration::from_millis(25)).is_ok() {
                    ended = true;
                    break;
                }
                let now = chunks.load(Ordering::Relaxed);
                if now != seen {
                    (seen, quiet_since) = (now, Instant::now());
                }
            }
            lock(&closing_writer).take();
            lock(&closing).take();
            if !ended {
                let _ended = output_ended.recv_timeout(AFTER_EXIT);
            }
            done.store(true, Ordering::SeqCst);
            lock(&on_event)(PtyEvent::Exit(code));
        })?;

        Ok(PtyProcess { pid, master, writer, killer: Mutex::new(killer), exited })
    }

    /// its process id.
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// it has ended.
    pub fn exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    /// types into it; after it has ended, nothing happens.
    pub fn write(&self, data: &[u8]) {
        if self.exited() {
            return;
        }
        if data.is_empty() {
            return;
        }
        let mut writer = self.writer.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(w) = writer.as_ref()
            && w.send(data.to_vec()).is_err()
        {
            *writer = None;
        }
    }

    /// a new terminal size.
    pub fn resize(&self, cols: u16, rows: u16) {
        if self.exited() || cols == 0 || rows == 0 {
            return;
        }
        if let Some(m) = self.master.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
            let _resized = m.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
        }
    }

    /// ends it. on Windows it is ended at once. elsewhere it is asked to (SIGTERM), and an interactive shell,
    /// which ignores that, gets a hangup 1.5 s later, as when its terminal closes; `force` ends it now.
    pub fn kill(&self, force: bool) {
        if self.exited() {
            return;
        }
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            if force {
                let _sent = arco_os::signal(pid, arco_os::Signal::Kill);
                return;
            }
            let _sent = arco_os::signal(pid, arco_os::Signal::Term);
            let exited = Arc::clone(&self.exited);
            let _hangup = std::thread::Builder::new().name("pty-hangup".into()).spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                if !exited.load(Ordering::SeqCst) {
                    let _sent = arco_os::signal(pid, arco_os::Signal::Hup);
                }
            });
            return;
        }
        #[cfg(not(unix))]
        let _ended_either_way = force;
        let _killed = self.killer.lock().unwrap_or_else(PoisonError::into_inner).kill();
    }
}

/// writes what is typed, in order, until the terminal closes or the sender goes.
fn write_input(mut writer: Box<dyn Write + Send>, typing: &mpsc::Receiver<Vec<u8>>) {
    while let Ok(data) = typing.recv() {
        if writer.write_all(&data).and_then(|()| writer.flush()).is_err() {
            break;
        }
    }
}

fn lock<T: ?Sized>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// reads a terminal's output to its end, passing it on and writing it to the log.
fn read_output(mut reader: Box<dyn Read + Send>, log_file: Option<PathBuf>, mut on_data: impl FnMut(Vec<u8>)) {
    let mut log = log_file.map(Log::new);
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if let Some(l) = &mut log {
                    l.add(&buf[..n]);
                }
                on_data(buf[..n].to_vec());
            }
        }
    }
    if let Some(l) = &mut log {
        l.flush();
    }
}

/// a session's output log, written every half second; best effort: the live stream and the mirror are what
/// count.
struct Log {
    file: PathBuf,
    held: Vec<u8>,
    since: Instant,
}

impl Log {
    fn new(file: PathBuf) -> Log {
        Log { file, held: Vec::new(), since: Instant::now() }
    }

    fn add(&mut self, data: &[u8]) {
        self.held.extend_from_slice(data);
        if self.since.elapsed() >= LOG_EVERY {
            self.flush();
        }
    }

    fn flush(&mut self) {
        self.since = Instant::now();
        if self.held.is_empty() {
            return;
        }
        let held = std::mem::take(&mut self.held);
        if std::fs::metadata(&self.file).is_ok_and(|m| m.len() > LOG_CAP) {
            let mut old = self.file.clone().into_os_string();
            old.push(".1");
            let _moved = std::fs::rename(&self.file, old);
        }
        let file: io::Result<File> = OpenOptions::new().create(true).append(true).open(&self.file);
        if let Ok(f) = file {
            let mut w = BufWriter::new(f);
            let _written = w.write_all(&held).and_then(|()| w.flush());
        }
    }
}
