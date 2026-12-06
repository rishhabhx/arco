//! the endpoint clients connect to (a Unix socket, or a named pipe on Windows), each connection, and stopping.

use std::sync::{Arc, PoisonError};
use std::time::Duration;

use arco_protocol::{Frame, FrameDecoder, Message};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use crate::{Daemon, DaemonError, VERSION, handlers, sessions};

/// how long sessions' processes get to end (and their logs to be written) when the daemon stops.
const SESSIONS_END: Duration = Duration::from_millis(3000);

/// listens until a client stops the daemon or the process is interrupted, then tells every client.
pub(crate) async fn serve(d: Arc<Daemon>) -> Result<(), DaemonError> {
    let mut listener = Listener::bind(&d.config.socket)?;
    std::fs::write(d.config.pid_file(), std::process::id().to_string())?;
    tracing::info!("arcod {VERSION} listening on {} (pid {})", d.config.socket, std::process::id());
    let mut pty_events = d
        .pty_received
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take()
        .ok_or_else(|| std::io::Error::other("the daemon is already serving"))?;
    let mut conns = JoinSet::new();
    let interrupted = interrupted();
    tokio::pin!(interrupted);
    let restart = loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(stream) => {
                    conns.spawn(connection(Arc::clone(&d), stream));
                }
                Err(e) => tracing::warn!("accept failed: {e}"),
            },
            Some((id, event)) = pty_events.recv() => sessions::on_pty_event(&d, &id, event),
            () = d.stopping.notified() => {
                break d.stop.lock().unwrap_or_else(PoisonError::into_inner).take().unwrap_or(false);
            }
            () = &mut interrupted => break false,
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
        }
    };
    // the answer to `daemon.stop` goes out first; then every client hears that the daemon is going, and with
    // `restart` waits for the next one instead of giving up.
    tokio::time::sleep(Duration::from_millis(50)).await;
    tracing::info!("{}", if restart { "shutting down to restart" } else { "shutting down" });
    d.broadcast("daemon.stopping", json!({ "restart": restart }), true);
    // sessions are kept to continue in the next daemon; their processes end, and their last output is logged.
    if sessions::shutdown(&d) > 0 {
        let end = tokio::time::Instant::now() + SESSIONS_END;
        while sessions::live(&d.sessions()) > 0 {
            match tokio::time::timeout_at(end, pty_events.recv()).await {
                Ok(Some((id, event))) => sessions::on_pty_event(&d, &id, event),
                _ => break,
            }
        }
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    listener.close();
    conns.shutdown().await;
    Ok(())
}

/// one client: frames in, answers out, until either side closes.
async fn connection<S: AsyncRead + AsyncWrite + Send + 'static>(d: Arc<Daemon>, stream: S) {
    let (mut rd, mut wr) = tokio::io::split(stream);
    let (out, mut queued) = mpsc::unbounded_channel::<Vec<u8>>();
    let conn = d.add_conn(out);
    let writer = async move {
        while let Some(frame) = queued.recv().await {
            if wr.write_all(&frame).await.is_err() {
                break;
            }
        }
        let _closed = wr.shutdown().await;
    };
    let reader = async {
        let mut requests = JoinSet::new();
        let mut decoder = FrameDecoder::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = match rd.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            let frames = match decoder.push(buf.get(..n).unwrap_or_default()) {
                Ok(frames) => frames,
                Err(e) => {
                    // the stream can't be read further: the connection goes (spec/protocol.md, Frames).
                    tracing::warn!("protocol error: {e}");
                    break;
                }
            };
            for frame in frames {
                match frame {
                    // a client's keys, on the channel it attached with.
                    Frame::Data { channel, data } => sessions::on_input(&d, conn, channel, &data),
                    Frame::Json(Message::Request { id, method, params }) => {
                        let params =
                            params.filter(|p| !p.is_null()).unwrap_or_else(|| Value::Object(Default::default()));
                        // requests are answered side by side: one that waits (typing, git) holds up no other.
                        requests.spawn(request(Arc::clone(&d), conn, id, method, params));
                    }
                    Frame::Json(_) => {}
                }
            }
            while requests.try_join_next().is_some() {}
        }
        while requests.join_next().await.is_some() {}
        sessions::drop_conn(&d, conn);
        // its queue closes with it: the writer sends what's left, then ends.
        d.drop_conn(conn);
    };
    tokio::join!(reader, writer);
}

/// one request: its answer, then what follows it.
async fn request(d: Arc<Daemon>, conn: u64, id: u64, method: String, params: Value) {
    let mut after = Vec::new();
    let reply = match handlers::answer(&d, conn, &method, &params, &mut after).await {
        Ok(result) => Message::Success { id, result },
        Err(error) => Message::Failure { id, error },
    };
    d.send(conn, &reply);
    for then in after {
        then(&d);
    }
}

/// Ctrl+C, or on Unix a request to terminate.
async fn interrupted() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
            return;
        }
    }
    tokio::signal::ctrl_c().await.ok();
}

#[cfg(unix)]
struct Listener {
    inner: tokio::net::UnixListener,
    path: String,
}

#[cfg(unix)]
impl Listener {
    /// a socket file left by a daemon that's gone is replaced.
    fn bind(path: &str) -> std::io::Result<Listener> {
        if std::path::Path::new(path).exists() {
            std::fs::remove_file(path)?;
        }
        Ok(Listener { inner: tokio::net::UnixListener::bind(path)?, path: path.into() })
    }

    async fn accept(&mut self) -> std::io::Result<tokio::net::UnixStream> {
        self.inner.accept().await.map(|(stream, _)| stream)
    }

    fn close(self) {
        drop(self.inner);
        let _removed = std::fs::remove_file(&self.path);
    }
}

#[cfg(windows)]
struct Listener {
    name: String,
    next: tokio::net::windows::named_pipe::NamedPipeServer,
}

#[cfg(windows)]
impl Listener {
    /// the first instance of the pipe: another daemon already listening on it makes this fail.
    fn bind(name: &str) -> std::io::Result<Listener> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let next = ServerOptions::new().first_pipe_instance(true).create(name)?;
        Ok(Listener { name: name.into(), next })
    }

    /// the instance a client connected to; a new one waits for the next client.
    async fn accept(&mut self) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
        use tokio::net::windows::named_pipe::ServerOptions;
        self.next.connect().await?;
        let waiting = ServerOptions::new().create(&self.name)?;
        Ok(std::mem::replace(&mut self.next, waiting))
    }

    fn close(self) {
        drop(self.next);
    }
}
