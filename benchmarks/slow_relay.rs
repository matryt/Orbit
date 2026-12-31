//! TCP relay that simulates a slow link: limited throughput and latency.
//!
//!     slow_relay LISTEN_PORT TARGET_PORT MBIT_PER_S RTT_MS [QUEUE_KIB]
//!
//! All the connections share the link, as behind a home router: each direction has one queue of
//! QUEUE_KIB (128) served in arrival order at MBIT_PER_S. A second connection therefore competes
//! with the first one for the throughput, but does not wait behind the data that the first one
//! keeps in its own socket.
//! Not simulated: packet loss, TCP slow start, congestion window.
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::sync::mpsc::{Receiver, Sender, SyncSender, channel, sync_channel};
use std::time::{Duration, Instant};

/// About one Ethernet frame.
const PACKET: usize = 1460;

unsafe extern "C" {
    fn setsockopt(fd: i32, level: i32, name: i32, value: *const i32, len: u32) -> i32;
}

/// SO_RCVBUF: without it, the kernel would hold megabytes on the relay's side, a queue that a
/// real link does not have.
fn small_receive_buffer(fd: i32) {
    unsafe { setsockopt(fd, 1, 8, &(32 * 1024), 4) };
}

/// Packet and the way out of its connection. Empty: end of the stream.
type Packet = (Vec<u8>, Sender<(Instant, Vec<u8>)>);

/// Serves the queue of one direction at the speed of the link.
fn link(queue: Receiver<Packet>, bytes_per_s: f64, one_way: Duration) {
    let mut free_at = Instant::now();
    for (data, out) in queue {
        free_at =
            free_at.max(Instant::now()) + Duration::from_secs_f64(data.len() as f64 / bytes_per_s);
        // Short waits are grouped: sleeping is not precise enough for one packet.
        let ahead = free_at.saturating_duration_since(Instant::now());
        if ahead > Duration::from_millis(2) {
            std::thread::sleep(ahead);
        }
        let _ = out.send((free_at + one_way, data));
    }
}

fn pump(mut from: TcpStream, mut to: TcpStream, queue: SyncSender<Packet>) {
    let (tx, rx) = channel::<(Instant, Vec<u8>)>();
    let source = from.try_clone().unwrap();
    std::thread::spawn(move || {
        let mut buf = [0u8; PACKET];
        loop {
            let n = from.read(&mut buf).unwrap_or(0);
            if queue.send((buf[..n].to_vec(), tx.clone())).is_err() || n == 0 {
                break;
            }
        }
    });
    for (due, data) in rx {
        std::thread::sleep(due.saturating_duration_since(Instant::now()));
        if data.is_empty() || to.write_all(&data).is_err() {
            break;
        }
    }
    let _ = to.shutdown(Shutdown::Write);
    let _ = source.shutdown(Shutdown::Read);
}

fn main() {
    let args: Vec<f64> = std::env::args()
        .skip(1)
        .map(|a| a.parse().unwrap())
        .collect();
    let (listen, target) = (args[0] as u16, args[1] as u16);
    let bytes_per_s = args[2] * 1e6 / 8.0;
    let one_way = Duration::from_secs_f64(args[3] / 2000.0);
    let packets = args.get(4).copied().unwrap_or(128.0) as usize * 1024 / PACKET;
    let [up, down] = [(), ()].map(|()| {
        let (tx, rx) = sync_channel(packets);
        std::thread::spawn(move || link(rx, bytes_per_s, one_way));
        tx
    });
    let listener = TcpListener::bind(("127.0.0.1", listen)).unwrap();
    small_receive_buffer(listener.as_raw_fd());
    for client in listener.incoming().flatten() {
        let Ok(server) = TcpStream::connect(("127.0.0.1", target)) else {
            continue;
        };
        small_receive_buffer(server.as_raw_fd());
        client.set_nodelay(true).unwrap();
        server.set_nodelay(true).unwrap();
        let (c2, s2) = (client.try_clone().unwrap(), server.try_clone().unwrap());
        let (up, down) = (up.clone(), down.clone());
        std::thread::spawn(move || pump(client, server, up));
        std::thread::spawn(move || pump(s2, c2, down));
    }
}
