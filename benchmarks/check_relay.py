"""Checks that relay.rs applies the latency, and only the latency.
Prints the measured round trip and the throughput of one stream, for 0, 30 and 100 ms."""
import json, os, socket, statistics, subprocess, threading, time
relay = os.path.join(os.environ["BENCH_ROOT"], "run/relay")

def serve(sock):
    while True:
        c, _ = sock.accept()
        c.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        def handle(c=c):
            if c.recv(1) == b"e":                       # echo
                while d := c.recv(64): c.sendall(d)
            else:                                       # sink, then acknowledge
                buf = bytearray(1 << 20)
                while n := c.recv_into(buf):
                    if buf[n - 1] == 1: c.sendall(b"k"); break
        threading.Thread(target=handle, daemon=True).start()

s = socket.create_server(("127.0.0.1", 0)); target = s.getsockname()[1]
threading.Thread(target=serve, args=(s,), daemon=True).start()
MIB = 2048
for i, rtt in enumerate((None, 0, 30, 100)):
    port, p = target, None
    if rtt is not None:
        port = 23900 + i
        p = subprocess.Popen([relay, str(port), str(target), str(rtt)]); time.sleep(.3)
    c = socket.create_connection(("127.0.0.1", port)); c.setsockopt(6, 1, 1); c.sendall(b"e")
    times = []
    for _ in range(20):
        t = time.perf_counter(); c.sendall(b"x"); c.recv(1); times.append((time.perf_counter() - t) * 1e3)
    c = socket.create_connection(("127.0.0.1", port)); c.sendall(b"s")
    block = bytes(1 << 20); t = time.perf_counter()
    for _ in range(MIB): c.sendall(block)
    c.sendall(b"\1"); c.recv(1); dt = time.perf_counter() - t
    print(json.dumps({"relay": "none" if rtt is None else f"{rtt} ms",
        "rtt_median_ms": round(statistics.median(times[1:]), 2), "rtt_max_ms": round(max(times[1:]), 2),
        "throughput_MiB_s": round(MIB / dt)}))
    if p: p.kill()
