//! TCP proxy placed in front of a test server to break a transfer at a chosen point.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Fault {
    /// Every connection is closed and new ones are refused, like a lost network.
    Cut,
    /// Connections stay open but nothing goes through: the transfer waits in mid-air.
    Stall,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Link {
    Up,
    /// Breaks once this many more bytes (both directions) went through.
    Armed(Fault, u64),
    Broken(Fault),
}

pub struct FaultProxy {
    pub port: u16,
    link: Arc<watch::Sender<Link>>,
    forwarded: Arc<AtomicU64>,
    accept_task: tokio::task::JoinHandle<()>,
}

impl FaultProxy {
    pub async fn start(upstream_port: u16) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let link = Arc::new(watch::channel(Link::Up).0);
        let forwarded = Arc::new(AtomicU64::new(0));
        let accept_task = tokio::spawn({
            let (link, forwarded) = (link.clone(), forwarded.clone());
            async move {
                while let Ok((client, _)) = listener.accept().await {
                    if *link.borrow() == Link::Broken(Fault::Cut) {
                        continue; // drops the connection
                    }
                    let (link, forwarded) = (link.clone(), forwarded.clone());
                    tokio::spawn(async move {
                        let Ok(server) = TcpStream::connect(("127.0.0.1", upstream_port)).await
                        else {
                            return;
                        };
                        let (client_rx, client_tx) = client.into_split();
                        let (server_rx, server_tx) = server.into_split();
                        let mut state = link.subscribe();
                        // Dropping the four halves closes both connections.
                        tokio::select! {
                            _ = state.wait_for(|l| *l == Link::Broken(Fault::Cut)) => {}
                            _ = async {
                                tokio::join!(
                                    pump(client_rx, server_tx, &link, &forwarded),
                                    pump(server_rx, client_tx, &link, &forwarded),
                                )
                            } => {}
                        }
                    });
                }
            }
        });
        Self {
            port,
            link,
            forwarded,
            accept_task,
        }
    }

    /// Triggers `fault` once `bytes` more bytes went through.
    pub fn break_after(&self, bytes: u64, fault: Fault) {
        self.link.send_replace(Link::Armed(fault, bytes));
    }

    pub async fn wait_broken(&self) {
        let mut state = self.link.subscribe();
        state
            .wait_for(|l| matches!(l, Link::Broken(_)))
            .await
            .unwrap();
    }

    pub fn restore(&self) {
        self.link.send_replace(Link::Up);
    }

    /// Bytes forwarded so far, both directions.
    pub fn forwarded(&self) -> u64 {
        self.forwarded.load(Ordering::SeqCst)
    }
}

impl Drop for FaultProxy {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

async fn pump(
    mut from: impl AsyncRead + Unpin,
    mut to: impl AsyncWrite + Unpin,
    link: &watch::Sender<Link>,
    forwarded: &AtomicU64,
) {
    let mut state = link.subscribe();
    let mut buffer = vec![0u8; 16 * 1024];
    while let Ok(n) = from.read(&mut buffer).await {
        if n == 0 {
            break;
        }
        // Held back while the link is broken; a cut drops this task.
        if state
            .wait_for(|l| !matches!(l, Link::Broken(_)))
            .await
            .is_err()
            || to.write_all(&buffer[..n]).await.is_err()
        {
            break;
        }
        forwarded.fetch_add(n as u64, Ordering::SeqCst);
        link.send_if_modified(|l| {
            if let Link::Armed(fault, left) = *l {
                *l = match left.saturating_sub(n as u64) {
                    0 => Link::Broken(fault),
                    left => Link::Armed(fault, left),
                };
                true
            } else {
                false
            }
        });
    }
    let _ = to.shutdown().await;
}
