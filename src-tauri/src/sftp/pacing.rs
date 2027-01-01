//! Limits the data that the transfers keep on their way to what the link can carry.
//!
//! On a slow link, everything requested in advance piles up in front of the folder listings.
//! [`PacedStream`] sits between the SFTP client and its channel, times the reply to each read and
//! write, and holds the next ones back while the replies show that a queue is building up.

use std::collections::HashMap;
use std::pin::Pin;
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// Queue accepted on the link, as a delay. Enough to keep the link busy between two replies; a
/// folder listing waits about this long for each of its requests.
const TARGET_QUEUE: Duration = Duration::from_millis(100);

const INITIAL_LIMIT: usize = 512 * 1024;
const MIN_LIMIT: usize = 64 * 1024;
const MAX_LIMIT: usize = 16 * 1024 * 1024;

/// How often the reply time of the idle link is measured again: the network may have changed.
const BASE_LIFETIME: Duration = Duration::from_secs(30);

struct Request {
    is_read: bool,
    handle: Vec<u8>,
    offset: u64,
    /// Bytes it carries or asks for.
    size: usize,
}

/// Decides how much data can be on its way.
struct Pacer {
    /// Bytes allowed on their way.
    limit: usize,
    in_flight: usize,
    /// Requests waiting for their reply, by identifier, and when they left.
    requests: HashMap<u32, (Instant, Request)>,
    /// Offset and size of a read that brought less than asked, for each file handle. Either the
    /// end of the file, or a server that wants smaller reads: the next ones are then smaller.
    short_reads: HashMap<Vec<u8>, (u64, usize)>,
    /// Shortest reply time seen, close to the one of the idle link, and since when.
    base: Option<Duration>,
    base_since: Instant,
    /// Last change of `limit`: only the requests sent since then show its effect.
    updated: Instant,
    /// A request was held back since then: without it, a higher limit would mean nothing.
    held_back: bool,
    /// Limit to restore once `base` is measured again on an emptied link.
    probing: Option<usize>,
}

impl Pacer {
    fn new(now: Instant) -> Self {
        Self {
            limit: INITIAL_LIMIT,
            in_flight: 0,
            requests: HashMap::new(),
            short_reads: HashMap::new(),
            base: None,
            base_since: now,
            updated: now,
            held_back: false,
            probing: None,
        }
    }

    /// Whether a request can leave now. The last one can exceed the limit: with large requests,
    /// the link would otherwise be idle between two of them.
    fn admits(&mut self, request: &Request) -> bool {
        // Not one of the reads that the client sends in advance past the end of the file.
        let past_end = request.is_read
            && self
                .short_reads
                .get(&request.handle)
                .is_some_and(|&(offset, size)| request.offset > offset && request.size >= size);
        if past_end {
            return true;
        }
        let admitted = self.in_flight < self.limit;
        self.held_back |= !admitted;
        admitted
    }

    fn sent(&mut self, id: u32, request: Request, now: Instant) {
        self.in_flight += request.size;
        self.requests.insert(id, (now, request));
    }

    /// `len` is the length of the reply.
    fn replied(&mut self, id: u32, len: usize, now: Instant) {
        let Some((sent, request)) = self.requests.remove(&id) else {
            return;
        };
        self.in_flight -= request.size;
        // Reads around the end of a file bring little or no data: they are answered faster than
        // the link carries the others, and say nothing about it.
        let is_short = request.is_read && len < request.size;
        if is_short {
            self.short_reads
                .insert(request.handle, (request.offset, request.size));
        } else if request.is_read {
            // It was not the end of the file.
            self.short_reads.remove(&request.handle);
        }
        if is_short || sent < self.updated {
            return;
        }
        let time = now - sent;
        if let Some(limit) = self.probing.take() {
            self.limit = limit;
            self.base = Some(time);
            self.base_since = now;
            self.updated = now;
            return;
        }
        let base = self.base.map_or(time, |base| base.min(time));
        self.base = Some(base);
        if now - self.base_since > BASE_LIFETIME {
            self.probing = Some(self.limit);
            self.limit = MIN_LIMIT;
            self.updated = now;
            return;
        }
        // The queue is proportional to the limit: this brings it to the target.
        let wanted = (base + TARGET_QUEUE).as_secs_f64() / time.as_secs_f64().max(1e-6);
        if wanted < 1.0 || self.held_back {
            let limit = self.limit as f64 * wanted.clamp(0.5, 2.0);
            self.limit = (limit as usize).clamp(MIN_LIMIT, MAX_LIMIT);
        }
        self.held_back = false;
        self.updated = now;
    }
}

/// Finds the identifier and the length of each reply in the bytes received.
#[derive(Default)]
struct ReplyParser {
    /// Start of the packet: length, type, identifier.
    header: [u8; 9],
    header_len: usize,
    /// Bytes left after the header.
    left: usize,
}

impl ReplyParser {
    fn feed(&mut self, mut data: &[u8], mut on_reply: impl FnMut(u32, usize)) {
        while !data.is_empty() {
            if self.header_len < 9 {
                let n = data.len().min(9 - self.header_len);
                self.header[self.header_len..][..n].copy_from_slice(&data[..n]);
                self.header_len += n;
                data = &data[n..];
                if self.header_len < 9 {
                    return;
                }
                self.left = (be_u32(&self.header) as usize).saturating_sub(5);
            }
            let n = data.len().min(self.left);
            self.left -= n;
            data = &data[n..];
            if self.left == 0 {
                self.header_len = 0;
                on_reply(be_u32(&self.header[5..]), be_u32(&self.header) as usize);
            }
        }
    }
}

fn be_u32(bytes: &[u8]) -> u32 {
    u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

/// What an outgoing packet means for the pacing.
enum Outgoing {
    Data(u32, Request),
    Close(Vec<u8>),
    Other,
}

impl Outgoing {
    fn parse(packet: &[u8]) -> Self {
        Self::parse_fields(packet).unwrap_or(Self::Other)
    }

    /// Length, type, identifier, handle, then for reads and writes an offset and a length.
    fn parse_fields(packet: &[u8]) -> Option<Self> {
        const CLOSE: u8 = 4;
        const READ: u8 = 5;
        const WRITE: u8 = 6;
        let kind = *packet.get(4)?;
        if !matches!(kind, CLOSE | READ | WRITE) {
            return None;
        }
        let id = be_u32(packet.get(5..9)?);
        let (handle, rest) = packet
            .get(13..)?
            .split_at_checked(be_u32(packet.get(9..13)?) as usize)?;
        let handle = handle.to_vec();
        if kind == CLOSE {
            return Some(Self::Close(handle));
        }
        let (offset, rest) = rest.split_first_chunk::<8>()?;
        let request = Request {
            is_read: kind == READ,
            handle,
            offset: u64::from_be_bytes(*offset),
            size: be_u32(rest.get(..4)?) as usize,
        };
        Some(Self::Data(id, request))
    }
}

/// Channel of an SFTP session whose reads and writes are paced. Each `write_all` of the client
/// must carry one packet, which is how russh-sftp writes.
pub struct PacedStream<S> {
    inner: S,
    pacer: Pacer,
    replies: ReplyParser,
    /// Bytes of the current outgoing packet that are still to be written.
    packet_left: usize,
    waiting: Option<Waker>,
}

impl<S> PacedStream<S> {
    pub fn new(inner: S) -> Self {
        Self {
            inner,
            pacer: Pacer::new(Instant::now()),
            replies: ReplyParser::default(),
            packet_left: 0,
            waiting: None,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for PacedStream<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let result = Pin::new(&mut this.inner).poll_read(cx, buf);
        let now = Instant::now();
        let (pacer, waiting) = (&mut this.pacer, &mut this.waiting);
        this.replies.feed(&buf.filled()[before..], |id, len| {
            pacer.replied(id, len, now);
            if let Some(waker) = waiting.take() {
                waker.wake();
            }
        });
        result
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for PacedStream<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        let packet = if this.packet_left == 0 {
            Outgoing::parse(buf)
        } else {
            Outgoing::Other
        };
        if let Outgoing::Data(_, request) = &packet {
            if !this.pacer.admits(request) {
                this.waiting = Some(cx.waker().clone());
                return Poll::Pending;
            }
        }
        let result = Pin::new(&mut this.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(written)) = result {
            match packet {
                Outgoing::Data(id, request) => this.pacer.sent(id, request, Instant::now()),
                Outgoing::Close(handle) => {
                    this.pacer.short_reads.remove(&handle);
                }
                Outgoing::Other => {}
            }
            this.packet_left = buf.len() - written;
        }
        result
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const MIB: f64 = 1024.0 * 1024.0;
    /// Length of the reply to a write.
    const STATUS: usize = 24;

    fn write(size: usize) -> Request {
        Request {
            is_read: false,
            handle: Vec::new(),
            offset: 0,
            size,
        }
    }

    fn read(offset: u64, size: usize) -> Request {
        Request {
            is_read: true,
            handle: b"file".to_vec(),
            offset,
            size,
        }
    }

    /// Link simulated without waiting. An endless transfer of 32 KiB writes goes through it.
    struct Link {
        pacer: Pacer,
        start: Instant,
        /// Seconds since `start`.
        now: f64,
        free_at: f64,
        replies: VecDeque<(f64, u32)>,
        next_id: u32,
    }

    impl Link {
        const SIZE: usize = 32 * 1024;

        fn new() -> Self {
            let start = Instant::now();
            Self {
                pacer: Pacer::new(start),
                start,
                now: 0.0,
                free_at: 0.0,
                replies: VecDeque::new(),
                next_id: 0,
            }
        }

        /// Returns the share of the link used, and the longest queue in the last second.
        fn run(&mut self, seconds: f64, bytes_per_s: f64, rtt: f64) -> (f64, f64) {
            let (begin, end) = (self.now, self.now + seconds);
            let (mut bytes, mut queue) = (0, 0f64);
            while self.now < end {
                while self.pacer.admits(&write(Self::SIZE)) {
                    let at = self.start + Duration::from_secs_f64(self.now);
                    self.pacer.sent(self.next_id, write(Self::SIZE), at);
                    self.free_at = self.free_at.max(self.now) + Self::SIZE as f64 / bytes_per_s;
                    self.replies.push_back((self.free_at + rtt, self.next_id));
                    self.next_id += 1;
                    if self.now > end - 1.0 {
                        queue = queue.max(self.free_at - self.now);
                    }
                }
                let (at, id) = self.replies.pop_front().unwrap();
                self.now = self.now.max(at);
                let at = self.start + Duration::from_secs_f64(self.now);
                self.pacer.replied(id, STATUS, at);
                bytes += Self::SIZE;
            }
            (bytes as f64 / (self.now - begin) / bytes_per_s, queue)
        }
    }

    #[test]
    fn a_slow_link_stays_busy_with_a_short_queue() {
        for (mbit, rtt) in [(8.0, 0.03), (20.0, 0.03), (8.0, 0.2), (50.0, 0.1)] {
            let mut link = Link::new();
            link.run(5.0, mbit * 125_000.0, rtt);
            let (used, queue) = link.run(60.0, mbit * 125_000.0, rtt);
            assert!(used > 0.97, "{mbit} Mbit/s, {rtt} s: used at {used}");
            assert!(queue < 0.2, "{mbit} Mbit/s, {rtt} s: queue of {queue} s");
        }
    }

    #[test]
    fn a_fast_distant_link_is_not_slowed_down() {
        let mut link = Link::new();
        link.run(2.0, 50.0 * MIB, 0.1);
        let (used, _) = link.run(60.0, 50.0 * MIB, 0.1);
        assert!(used > 0.97, "used at {used}");
    }

    #[test]
    fn the_limit_follows_a_link_that_changes() {
        let mut link = Link::new();
        link.run(40.0, 50.0 * MIB, 0.02);
        // Slower and farther: the reply time of the idle link has to be measured again.
        link.run(60.0, 1.0 * MIB, 0.4);
        let (used, queue) = link.run(60.0, 1.0 * MIB, 0.4);
        assert!(used > 0.95, "used at {used}");
        assert!(queue < 0.3, "queue of {queue} s");
    }

    #[test]
    fn the_limit_does_not_grow_while_it_is_not_reached() {
        let start = Instant::now();
        let mut pacer = Pacer::new(start);
        for id in 0..100 {
            let at = start + Duration::from_millis(50 * id);
            assert!(pacer.admits(&write(10_000)));
            pacer.sent(id as u32, write(10_000), at);
            pacer.replied(id as u32, STATUS, at + Duration::from_millis(30));
        }
        assert_eq!(pacer.limit, INITIAL_LIMIT);
        assert_eq!(pacer.in_flight, 0);
    }

    #[test]
    fn reads_past_the_end_of_a_file_are_neither_held_back_nor_learnt_from() {
        let start = Instant::now();
        let later = start + Duration::from_millis(1);
        let mut pacer = Pacer::new(start);
        let size = 256 * 1024;
        pacer.sent(1, read(0, size), start);
        pacer.sent(2, read(size as u64, size), start);
        pacer.sent(3, write(INITIAL_LIMIT), start);
        assert!(!pacer.admits(&read(2 * size as u64, size)));
        pacer.replied(2, 1000, later); // the end of the file
        assert!(pacer.admits(&read(2 * size as u64, size)));
        assert!(!pacer.admits(&read(0, size)), "other parts are paced");
        assert_eq!((pacer.limit, pacer.base), (INITIAL_LIMIT, None));

        // More data after it: it was not the end.
        pacer.sent(4, read(2 * size as u64, size), start);
        pacer.replied(4, size + 9, later);
        assert!(pacer.short_reads.is_empty());
    }

    #[test]
    fn a_server_that_wants_small_reads_is_paced() {
        let start = Instant::now();
        let mut pacer = Pacer::new(start);
        pacer.sent(1, read(0, 256 * 1024), start);
        pacer.replied(1, 32 * 1024 + 9, start + Duration::from_millis(30));
        pacer.sent(2, write(INITIAL_LIMIT), start);
        assert!(!pacer.admits(&read(32 * 1024, 32 * 1024)));
    }

    #[test]
    fn replies_are_found_however_they_are_split() {
        let mut bytes = Vec::new();
        for (id, len) in [(1u32, 0usize), (2, 1000), (3, 4)] {
            bytes.extend((5 + len as u32).to_be_bytes());
            bytes.push(103);
            bytes.extend(id.to_be_bytes());
            bytes.extend(vec![0xff; len]);
        }
        for step in [1, 7, 10, bytes.len()] {
            let (mut parser, mut ids) = (ReplyParser::default(), Vec::new());
            for part in bytes.chunks(step) {
                parser.feed(part, |id, len| ids.push((id, len)));
            }
            assert_eq!(ids, [(1, 5), (2, 1005), (3, 9)], "by {step}");
        }
    }

    fn write_packet(id: u32, len: usize) -> Vec<u8> {
        let handle = b"file";
        let mut packet = vec![0; 4];
        packet.push(6);
        packet.extend(id.to_be_bytes());
        packet.extend((handle.len() as u32).to_be_bytes());
        packet.extend(handle);
        packet.extend(0u64.to_be_bytes());
        packet.extend((len as u32).to_be_bytes());
        packet.resize(packet.len() + len, 0);
        let len = packet.len() as u32 - 4;
        packet[..4].copy_from_slice(&len.to_be_bytes());
        packet
    }

    #[tokio::test]
    async fn a_reply_releases_the_request_held_back() {
        let (client, mut server) = tokio::io::duplex(4 * 1024 * 1024);
        let (mut rd, mut wr) = tokio::io::split(PacedStream::new(client));
        wr.write_all(&write_packet(1, INITIAL_LIMIT)).await.unwrap();
        let mut second = tokio::spawn(async move {
            wr.write_all(&write_packet(2, 1000)).await.unwrap();
        });
        let held = tokio::time::timeout(Duration::from_millis(50), &mut second).await;
        assert!(held.is_err(), "sent beyond the limit");

        let reply = [&5u32.to_be_bytes()[..], &[101], &1u32.to_be_bytes()].concat();
        server.write_all(&reply).await.unwrap();
        rd.read_exact(&mut [0; 9]).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), second)
            .await
            .expect("not released")
            .unwrap();
    }
}
