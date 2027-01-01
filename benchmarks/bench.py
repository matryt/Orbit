"""Throughput, CPU and memory of each client (tables 1 to 3 of the report).

    bench.py OUT.jsonl [--reps 5] [--only REGEX]

One JSON line per run; runs already in OUT.jsonl are skipped, so it can be resumed.
Clients are shuffled inside each repetition. Every transferred file is checked with SHA-256.
Elapsed time covers the whole operation, connection included, for every client."""
import argparse, hashlib, json, os, pathlib, random, re, shutil, subprocess, sys, time
from common import *

RCLONE, KEY = os.environ["RCLONE"], ROOT / "run/id"
HARNESS = os.environ.get("ORBIT_BENCH", str(ROOT / "run/orbit-bench"))
SFTP_CLIENTS = ["orbit", "filezilla", "sftp", "rclone-1", "rclone"]
S3_CLIENTS = ["orbit", "rclone-1", "rclone"]
# (protocol, data, round trip). Smaller data with latency, to keep the campaign short.
SCENARIOS = [
    ("sftp", "big-1024.bin", 0), ("sftp", "big-256.bin", 30), ("sftp", "big-256.bin", 100),
    ("sftp", "small-5000", 0), ("sftp", "small-300", 30), ("sftp", "small-100", 100),
    ("s3", "big-1024.bin", 0), ("s3", "big-256.bin", 30), ("s3", "big-256.bin", 100),
]
ENV = {**os.environ, "RCLONE_CONFIG": "/dev/null"}
for k in list(ENV):
    if k.lower() in ("http_proxy", "https_proxy", "all_proxy", "no_proxy"):
        del ENV[k]


def rclone_env(port, s3=False):
    if s3:
        opts = dict(TYPE="s3", PROVIDER="SeaweedFS", ACCESS_KEY_ID="orbit-access", REGION="us-east-1",
                    SECRET_ACCESS_KEY="orbit-secret", ENDPOINT=f"http://127.0.0.1:{port}")
    else:
        # Neither Orbit, FileZilla nor sftp hashes the files over SSH after a transfer.
        opts = dict(TYPE="sftp", HOST="127.0.0.1", PORT=port, USER="bench", KEY_FILE=KEY,
                    DISABLE_HASHCHECK="true")
    return {**ENV, **{f"RCLONE_CONFIG_R_{k}": str(v) for k, v in opts.items()}}


def sha(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


_expected = {}
def check(data, result):
    src = ROOT / "src" / data
    if data not in _expected:
        _expected[data] = {f.name: sha(f) for f in (src.iterdir() if src.is_dir() else [src])}
    want = _expected[data]
    got = ({f.name: sha(f) for f in result.iterdir()} if src.is_dir()
           else {data: sha(result)})
    if got != want:
        raise RuntimeError(f"integrity check failed: {len(got)} files, {len(want)} expected")


def fz_run(port, up, local, remote, src, parallel=3):
    files = sorted(src.iterdir()) if src.is_dir() else [src]
    fz_config(port, [(up, local, remote, f.name, f.stat().st_size) for f in files], parallel)
    dest = pathlib.Path(remote if up else local)
    dest.mkdir(parents=True, exist_ok=True)
    shutil.chown(dest, "bench", "bench")
    p = subprocess.Popen(as_bench(["filezilla"], FZ_HOME), stderr=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL)
    try:
        win = wait_window("^FileZilla$")
        time.sleep(1.5)
        mon = Monitor(p.pid)
        xdo("windowfocus", "--sync", win)
        t = time.perf_counter()
        xdo("key", "ctrl+p")
        size, last = files[-1].stat().st_size, None
        limit = t + 600
        while time.perf_counter() < limit:
            names = os.listdir(dest)
            if len(names) == len(files) and all(
                    (dest / n).stat().st_size == size for n in names):
                break
            time.sleep(0.02)
        else:
            raise TimeoutError("FileZilla did not finish")
        dt = time.perf_counter() - t
        return dt, *mon.finish(), {}
    finally:
        for pid in tree(p.pid):
            subprocess.run(["kill", str(pid)], stderr=subprocess.DEVNULL)
        p.wait()


def cli_run(cmd, env, stdin=None):
    t = time.perf_counter()
    p = subprocess.Popen(list(map(str, cmd)), env=env, stdout=subprocess.PIPE, text=True,
                         stdin=subprocess.PIPE, stderr=subprocess.PIPE)
    if stdin:
        p.stdin.write(stdin)
    p.stdin.close()
    mon = Monitor(p.pid, 0.05)
    # Zombie until wait4: its end is seen as soon as it closes its output.
    out = p.stdout.read()
    err = p.stderr.read()
    _, status, usage = os.wait4(p.pid, 0)
    dt = time.perf_counter() - t
    p.returncode = status
    sampled, peak, detail = mon.finish()
    if status:
        raise RuntimeError(f"{cmd[0]} failed: {err[-800:]}")
    cpu = max(sampled, usage.ru_utime + usage.ru_stime)
    extra = json.loads(out) if out.startswith("{") else {}
    return dt, round(cpu, 2), peak, detail, extra


def one(proto, data, rtt, direction, client, fz_parallel=3):
    s3, up = proto == "s3", direction == "up"
    port = (9000 if s3 else 2200) + rtt
    src = ROOT / "src" / data
    folder = src.is_dir()
    work = f"{proto}-{data}-{rtt}"
    dst = ROOT / "dst" / work
    remote_dir = ROOT / "remote" / work
    for d in (dst, remote_dir):
        shutil.rmtree(d, ignore_errors=True)
    dst.mkdir()
    remote_dir.mkdir()
    shutil.chown(remote_dir, "bench", "bench")
    renv = rclone_env(port, s3)
    bucket = "bench-up" if up else "bench-src"
    if s3:
        admin = rclone_env(9000, True)
        if up:  # deleting the bucket frees its space at once
            subprocess.run([RCLONE, "purge", "R:bench-up"], env=admin, capture_output=True)
            subprocess.run([RCLONE, "mkdir", "R:bench-up"], env=admin, check=True)
        elif not subprocess.run([RCLONE, "lsf", f"R:bench-src/{data}"], env=admin,
                                capture_output=True).stdout:
            subprocess.run([RCLONE, "copyto", src, f"R:bench-src/{data}"], env=admin, check=True)
        remote = f"/{data}"
    else:
        remote = str((remote_dir if up else ROOT / "src") / data)
    local = src if up else dst / data

    if client == "orbit":
        cmd = [HARNESS, proto, port, direction, local, remote + ("/" if folder and not up else "")]
        r = cli_run(cmd, {**ENV, "BENCH_BUCKET": bucket})
    elif client.startswith("rclone"):
        r_remote = f"R:{bucket}{remote}" if s3 else f"R:{remote}"
        flags = ["--transfers", 3]
        if client == "rclone-1":  # one stream per file, like Orbit
            flags += ["--multi-thread-streams", 0]
            if s3:
                flags += ["--s3-upload-concurrency", 1, "--s3-chunk-size", "8M"]
        pair = (local, r_remote) if up else (r_remote, local)
        r = cli_run([RCLONE, "copy" if folder else "copyto", *flags, *pair], renv)
    elif client == "sftp":
        opts = ["-q", "-b", "-", "-P", port, "-i", KEY, "-o", "StrictHostKeyChecking=no",
                "-o", "UserKnownHostsFile=/dev/null", "bench@127.0.0.1"]
        flag = "-r " if folder else ""
        batch = f"put {flag}{local} {remote}\n" if up else f"get {flag}{remote} {local}\n"
        r = cli_run(["sftp", *opts], ENV, batch)
    else:
        # Its queue names a folder and a file: point it at the folders that hold the files.
        base = lambda p: str(p) if folder else str(pathlib.Path(p).parent)
        if not up:
            shutil.chown(dst, "bench", "bench")
        r = fz_run(port, up, base(local), base(remote), src, fz_parallel)

    if s3 and up:
        subprocess.run([RCLONE, "copyto", f"R:bench-up{remote}", dst / data],
                       env=rclone_env(9000, True), check=True)
        check(data, dst / data)
    else:
        check(data, pathlib.Path(remote) if up else local)
    for d in (dst, remote_dir):
        shutil.rmtree(d)
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--reps", type=int, default=5)
    ap.add_argument("--only", default=".")
    a = ap.parse_args()
    out = pathlib.Path(a.out)
    done = {json.loads(l)["id"] for l in out.open()} if out.exists() else set()
    rng = random.Random(42)
    failures = 0
    for rep in range(1, a.reps + 1):
        plan = []
        for proto, data, rtt in SCENARIOS:
            for direction in ("up", "down"):
                clients = SFTP_CLIENTS if proto == "sftp" else S3_CLIENTS
                if data.startswith("small"):  # no difference between the two rclone modes
                    clients = [c for c in clients if c != "rclone-1"]
                plan += [(proto, data, rtt, direction, c) for c in rng.sample(clients, len(clients))]
        for s in plan:
            key = " ".join(map(str, s))
            if f"{key} #{rep}" in done or not re.search(a.only, key):
                continue
            try:
                dt, cpu, pss, detail, extra = one(*s)
            except Exception as e:
                failures += 1
                print("FAILED", key, rep, repr(e), flush=True)
                continue
            src = ROOT / "src" / s[1]
            files = len(list(src.iterdir())) if src.is_dir() else 1
            size = sum(f.stat().st_size for f in src.iterdir()) if src.is_dir() else src.stat().st_size
            row = dict(id=f"{key} #{rep}", proto=s[0], data=s[1], rtt=s[2], dir=s[3], client=s[4],
                       rep=rep, seconds=round(dt, 3), files=files, bytes=size, cpu_s=cpu,
                       peak_pss_mib=pss, pss_detail=detail, sha256_ok=True, **extra)
            with out.open("a") as f:
                f.write(json.dumps(row) + "\n")
            print(f"{key} #{rep}: {dt:.2f}s {size / dt / 2**20:.1f} MiB/s cpu {cpu} pss {pss}", flush=True)
    sys.exit(failures > 0)


if __name__ == "__main__":
    main()
