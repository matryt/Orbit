//! TCP relay that delays data without limiting throughput.
//!
//!     relay LISTEN_PORT TARGET_PORT RTT_MS [quickack]
//!
//! Every chunk is forwarded RTT/2 after it was read, in each direction. The bytes "on the wire"
//! are only bounded by MAX_IN_FLIGHT, far above what the measured clients keep in flight.
//! The first bytes of a connection wait one more RTT, the cost of a TCP handshake.
//! `quickack` (used by small_files.py) acknowledges received data at once, to tell apart the
//! effect of delayed ACKs.
//! Not simulated: TCP slow start, congestion window, packet loss.
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::{Duration, Instant};

unsafe extern "C" {
    fn setsockopt(fd: i32, level: i32, name: i32, value: *const i32, len: u32) -> i32;
}

/// TCP_QUICKACK, which Linux resets by itself: to be set again after each read.
fn ack_now(socket: &TcpStream) {
    if std::env::args().nth(4).as_deref() == Some("quickack") {
        unsafe { setsockopt(socket.as_raw_fd(), 6, 12, &1, 4) };
    }
}

const MAX_IN_FLIGHT: usize = 512 * 1024 * 1024;

fn pump(mut from: TcpStream, mut to: TcpStream, one_way: Duration, not_before: Instant) {
    let (tx, rx) = mpsc::channel::<(Instant, Vec<u8>)>();
    let budget = Arc::new((Mutex::new(0usize), Condvar::new()));
    let reader_budget = budget.clone();
    let reader_side = from.try_clone().unwrap();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 256 * 1024];
        ack_now(&from);
        while let Ok(n) = from.read(&mut buf) {
            ack_now(&from);
            if n == 0 {
                break;
            }
            let (used, freed) = &*reader_budget;
            let mut used = used.lock().unwrap();
            while *used > MAX_IN_FLIGHT {
                used = freed.wait(used).unwrap();
            }
            *used += n;
            drop(used);
            let due = (Instant::now() + one_way).max(not_before);
            if tx.send((due, buf[..n].to_vec())).is_err() {
                break;
            }
        }
    });
    for (due, data) in rx {
        let now = Instant::now();
        if due > now {
            std::thread::sleep(due - now);
        }
        if to.write_all(&data).is_err() {
            let _ = reader_side.shutdown(Shutdown::Both);
            break;
        }
        let (used, freed) = &*budget;
        *used.lock().unwrap() -= data.len();
        freed.notify_one();
    }
    let _ = to.shutdown(Shutdown::Write);
}

fn main() {
    let args: Vec<u64> = std::env::args()
        .skip(1)
        .take(3)
        .map(|a| a.parse().unwrap())
        .collect();
    let (listen, target, rtt) = (
        args[0] as u16,
        args[1] as u16,
        Duration::from_millis(args[2]),
    );
    let listener = TcpListener::bind(("127.0.0.1", listen)).unwrap();
    for client in listener.incoming().flatten() {
        let accepted = Instant::now();
        let Ok(server) = TcpStream::connect(("127.0.0.1", target)) else {
            continue;
        };
        client.set_nodelay(true).unwrap();
        server.set_nodelay(true).unwrap();
        let (c2, s2) = (client.try_clone().unwrap(), server.try_clone().unwrap());
        let up_from = accepted + rtt + rtt / 2;
        let down_from = if rtt.is_zero() {
            accepted
        } else {
            accepted + rtt
        };
        std::thread::spawn(move || pump(client, server, rtt / 2, up_from));
        std::thread::spawn(move || pump(s2, c2, rtt / 2, down_from));
    }
}
