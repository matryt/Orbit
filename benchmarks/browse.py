"""Time to open a folder while three files are transferred over a slow link.

    browse.py OUT.jsonl LABEL [--reps 3] [--mode browse|browse2] [--mbit 8,20] [--seconds 45]

LABEL names the measured version in OUT.jsonl. Each case has its own slow_relay, account folder and
SSH connection: they run at the same time, the processor being almost idle. Every transferred file
is checked with SHA-256. `browse2` lists from a second SSH connection."""
import argparse, concurrent.futures as cf, hashlib, json, os, pathlib, random, shutil
import socket, statistics as st, subprocess, time

ROOT, HERE = pathlib.Path(os.environ["BENCH_ROOT"]), pathlib.Path(__file__).parent
HARNESS = os.environ.get("ORBIT_BENCH", str(ROOT / "run/orbit-bench"))
RELAY, RTT_MS = ROOT / "run/slow_relay", 30


def dataset(mbit, seconds):
    """Three files that keep the link busy for `seconds`."""
    folder = ROOT / "src" / f"slow-{mbit}-{seconds}"
    if not folder.exists():
        folder.mkdir()
        rng = random.Random(mbit)
        for i in range(3):
            (folder / f"file-{i}.bin").write_bytes(rng.randbytes(mbit * 125_000 * seconds // 3))
        os.system(f"chmod -R a+rX {folder}")
    return folder


def digests(folder):
    return {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in folder.iterdir()}


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def one(label, mode, mbit, direction, rep, seconds):
    src, up = dataset(mbit, seconds), direction == "up"
    work = f"browse-{mbit}-{direction}-{rep}"
    remote_dir, dst = ROOT / "remote" / work, ROOT / "dst" / work
    for d in (remote_dir, dst):
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir()
        shutil.chown(d, "bench", "bench")
    port = free_port()
    relay = subprocess.Popen([RELAY, str(port), os.environ["SFTP_PORT"], str(mbit), str(RTT_MS)])
    try:
        time.sleep(0.3)
        local, remote = (src, remote_dir / "up") if up else (dst / "down", src)
        out = subprocess.run([HARNESS, mode, str(port), direction, local, f"{remote}{'' if up else '/'}"],
                             capture_output=True, text=True)
        if out.returncode:
            raise RuntimeError(out.stderr[-800:])
        if digests(remote if up else local) != digests(src):
            raise RuntimeError("integrity check failed")
    finally:
        relay.kill()
        relay.wait()
        for d in (remote_dir, dst):
            shutil.rmtree(d)
    size = sum(f.stat().st_size for f in src.iterdir())
    r = json.loads(out.stdout)
    return dict(label=label, mode=mode, mbit=mbit, rtt=RTT_MS, dir=direction, rep=rep, bytes=size,
                link_use=round(size * 8 / r["transfer_s"] / mbit / 1e6, 3), **r)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("label")
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--mode", default="browse", choices=["browse", "browse2"])
    ap.add_argument("--mbit", default="8,20")
    ap.add_argument("--seconds", type=int, default=45)
    a = ap.parse_args()
    if not RELAY.exists():
        subprocess.run(["rustc", "--edition", "2024", "-O", HERE / "slow_relay.rs", "-o", RELAY], check=True)
    rates = [int(m) for m in a.mbit.split(",")]
    for mbit in rates:
        dataset(mbit, a.seconds)
    cases = [(a.label, a.mode, m, d, r, a.seconds)
             for m in rates for d in ("up", "down") for r in range(1, a.reps + 1)]
    with cf.ThreadPoolExecutor(len(cases)) as pool:
        rows = list(pool.map(lambda c: one(*c), cases))
    with open(a.out, "a") as f:
        f.writelines(json.dumps(r) + "\n" for r in rows)
    for mbit in rates:
        for d in ("up", "down"):
            group = [r for r in rows if (r["mbit"], r["dir"]) == (mbit, d)]
            times = [t for r in group for t in r["listings_s"]]
            shown = f"{st.median(times):.2f} s [{min(times):.2f} - {max(times):.2f}], {len(times)} listings" \
                if times else "no listing finished"
            use = st.median(r["link_use"] for r in group)
            print(f"{a.label} {a.mode} {mbit} Mbit/s {d}: {shown}, link used at {use:.0%}")


if __name__ == "__main__":
    main()
