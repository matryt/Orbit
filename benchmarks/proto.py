"""Estimates the gain of possible improvements with the prototypes of orbit-bench/src/proto.rs.

    proto.py OUT.jsonl [--reps 5] [--only REGEX]

`today` calls Orbit's real provider; the other variants are prototypes, not Orbit's behaviour."""
import argparse, json, pathlib, random, re, shutil, subprocess, sys
from common import *
from bench import ENV, HARNESS, RCLONE, check, cli_run, rclone_env

# name -> requests in flight, write packet (KiB), SSH channel window (KiB), cipher
SFTP = {
    "same settings":        (16, 32, 2048, "default"),
    "64 requests":          (64, 32, 2048, "default"),
    "64 req, 255K writes":  (64, 255, 2048, "default"),
    "64 req, 16M window":   (64, 32, 16384, "default"),
    "128 req, 32M window":  (128, 32, 32768, "default"),
    "aes-gcm":              (16, 32, 2048, "aes-gcm"),
    "64 req, 16M, aes-gcm": (64, 32, 16384, "aes-gcm"),
}
S3 = {f"{n} parts": n for n in (1, 2, 4, 8, 16)}


def one(proto, rtt, direction, variant):
    up = direction == "up"
    data = "big-256.bin" if rtt else "big-1024.bin"
    port = (2200 if proto == "sftp" else 9000) + rtt
    src, work = ROOT / "src" / data, ROOT / f"dst/proto-{proto}-{rtt}"
    remote_dir = ROOT / f"remote/proto-{proto}-{rtt}"
    for d in (work, remote_dir):
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir()
    shutil.chown(remote_dir, "bench", "bench")
    admin, bucket = rclone_env(9000, True), "bench-proto" if up else "bench-src"
    if proto == "s3":
        if up:
            subprocess.run([RCLONE, "purge", "R:bench-proto"], env=admin, capture_output=True)
        subprocess.run([RCLONE, "mkdir", f"R:{bucket}"], env=admin, check=True)
        if not up:
            subprocess.run([RCLONE, "copyto", src, f"R:bench-src/{data}"], env=admin, check=True)
        remote = f"/{data}"
    else:
        remote = str((remote_dir if up else ROOT / "src") / data)
    local = src if up else work / data
    cmd = [HARNESS, proto if variant == "today" else f"proto-{proto}", port, direction, local, remote]
    if variant != "today":
        cmd += SFTP[variant] if proto == "sftp" else [S3[variant]]
    dt, cpu, pss, _, extra = cli_run(cmd, {**ENV, "BENCH_BUCKET": bucket})
    if proto == "s3" and up:
        subprocess.run([RCLONE, "copyto", f"R:{bucket}{remote}", work / data], env=admin, check=True)
        check(data, work / data)
    else:
        check(data, pathlib.Path(remote) if up else local)
    for d in (work, remote_dir):
        shutil.rmtree(d)
    return dict(seconds=round(dt, 3), bytes=src.stat().st_size, cpu_s=cpu, peak_pss_mib=pss, **extra)


ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("--reps", type=int, default=5)
ap.add_argument("--only", default=".")
a = ap.parse_args()
out, rng, failures = pathlib.Path(a.out), random.Random(42), 0
seen = {json.loads(l)["id"] for l in out.open()} if out.exists() else set()
plan = [(p, rtt, d, v) for p, variants in (("sftp", SFTP), ("s3", S3)) for rtt in (0, 30, 100)
        for d in ("up", "down") for v in ("today", *variants)
        if rtt == 0 or "aes" not in v]  # the cipher only matters when the processor is the limit
for rep in range(1, a.reps + 1):
    for s in rng.sample(plan, len(plan)):
        key = " | ".join(map(str, s))
        if f"{key} #{rep}" in seen or not re.search(a.only, key):
            continue
        try:
            row = dict(id=f"{key} #{rep}", scenario=s, rep=rep, **one(*s))
        except Exception as e:
            failures += 1
            print("FAILED", key, rep, repr(e), flush=True)
            continue
        with out.open("a") as f:
            f.write(json.dumps(row) + "\n")
        print(f"{key} #{rep}: {row['bytes'] / row['seconds'] / 2**20:.1f} MiB/s", flush=True)
sys.exit(failures > 0)
